/**
 * 升级脚本仓储：文件落盘 + 元数据入库。
 *
 * 设计要点：
 *   - 上传走流式解析（busboy），不把整文件读进内存，避免大脚本打爆内存
 *   - 落盘文件名为 <uuid>__<原名>，"__" 前是随机前缀，因此用户提供什么名字都无法穿越目录
 *   - 语句切分在做预览/执行时按需计算。大文件用"分块续扫"的方式统计语句数：
 *     按行分批喂给切分器并累积，既不用整文件进内存，也不会把一条语句从中间切断
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import Busboy from 'busboy';

import config from '../config.js';
import { all, get, run } from '../db/meta.js';
import { dialectForType, inspectSql } from '../core/sql-splitter.js';

/** 允许上传的扩展名（不同数据库的升级脚本形态不同） */
export const ALLOWED_EXTENSIONS = ['.sql', '.ddl', '.dml', '.js', '.json', '.mongodb', '.txt'];
export const MAX_FILE_BYTES = 100 * 1024 * 1024; // 单文件 100MB
/** 编辑器直接提交的正文上限；Express JSON 请求体上限为 2MB。 */
export const MAX_INLINE_SCRIPT_BYTES = 1024 * 1024;
const CHUNK_BYTES = 2 * 1024 * 1024; // 统计语句数时的分块大小

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** 清洗原始文件名：去掉路径部分与危险字符，仅用于展示与后缀判断 */
export function sanitizeFileName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  return cleaned || 'unnamed.sql';
}

export function fileExtension(name) {
  const index = String(name).lastIndexOf('.');
  return index === -1 ? '' : String(name).slice(index).toLowerCase();
}

/** 存储文件名：随机前缀保证唯一，同时保留可读原名 */
export function buildStoredName(originalName) {
  return `${crypto.randomUUID()}__${sanitizeFileName(originalName)}`;
}

/**
 * 脚本文件的路径标记：`<data>/scripts/xxx.sql`
 *
 * 为什么不直接存相对项目根的路径：`data/` 目录是可以通过 RUNBOOK_DATA_DIR
 * 搬到别处的（例如 D:\local-storage\db-runbook），一旦搬走，库里记的
 * `data/scripts/xxx.sql` 就会指向一个已经不存在的旧位置，所有脚本引用失效。
 * 用 `<data>` 标记把"数据目录"这一层抽象出来，搬迁后无需改库即可继续使用。
 */
export const DATA_PATH_MARKER = '<data>';

/** 绝对路径 -> 可移植的存储路径（数据目录内用标记，目录外用项目相对路径兜底） */
export function toStoredPath(absolute) {
  const resolved = path.resolve(absolute);
  const relativeToData = path.relative(config.dataDir, resolved);
  const insideData =
    relativeToData !== '' &&
    !relativeToData.startsWith('..') &&
    !path.isAbsolute(relativeToData);

  if (insideData) {
    return `${DATA_PATH_MARKER}/${relativeToData.split(path.sep).join('/')}`;
  }
  return path.relative(config.projectRoot, resolved).split(path.sep).join('/');
}

/**
 * 把"可能含数据目录路径"的用户输入规范化为可移植的存储形式。
 *
 * 用途：SQLite 这类本地文件库的连接配置里会带文件路径，
 * 如果直接存绝对路径，数据目录一搬迁（RUNBOOK_DATA_DIR）这个连接就失效了。
 * 因此位于数据目录内的路径统一改写成 <data>/... 形式，与脚本路径同一套机制。
 *
 * 注意：只对 SQLite 这类"路径即数据库"的连接有意义，其它类型原样返回。
 */
export function normalizeDataPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return raw;
  if (raw === ':memory:' || raw.startsWith('file::memory:')) return raw;
  if (raw.startsWith(`${DATA_PATH_MARKER}/`)) return raw;
  if (!path.isAbsolute(raw)) return raw;

  const resolved = path.resolve(raw);
  const relativeToData = path.relative(config.dataDir, resolved);
  const insideData =
    relativeToData !== '' && !relativeToData.startsWith('..') && !path.isAbsolute(relativeToData);

  if (insideData) {
    return `${DATA_PATH_MARKER}/${relativeToData.split(path.sep).join('/')}`;
  }
  return resolved;
}

/** 存储路径 -> 绝对路径（兼容历史数据：相对项目根的旧格式也能解析） */
export function toAbsolutePath(storedPath) {
  const raw = String(storedPath ?? '');
  if (raw.startsWith(`${DATA_PATH_MARKER}/`)) {
    return path.join(config.dataDir, raw.slice(DATA_PATH_MARKER.length + 1).split('/').join(path.sep));
  }
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(config.projectRoot, raw);
}

/** 存储路径是否指向数据目录内（迁移脚本据此判断是否需要改写） */
export const isDataMarkerPath = (storedPath) =>
  String(storedPath ?? '').startsWith(`${DATA_PATH_MARKER}/`);

const toAbsolute = toAbsolutePath;

// ---------- 流式解析上传 ----------

/**
 * 解析 multipart/form-data 上传。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {object} [options]
 * @param {string} [options.scriptsDir]
 * @param {number} [options.maxFileBytes]
 * @param {(file: object) => void} [options.onFile] 每完成一个文件回调（用于落库）
 * @returns {Promise<{files: object[], fields: object, skipped: object[]}>}
 */
export function handleUpload(req, options = {}) {
  const scriptsDir = options.scriptsDir ?? config.scriptsDir;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const allowed = options.allowedExtensions ?? ALLOWED_EXTENSIONS;

  return new Promise((resolve, reject) => {
    let busboy;
    try {
      busboy = Busboy({
        headers: req.headers,
        limits: { fileSize: maxFileBytes, files: 50, fields: 50, fieldSize: 64 * 1024 },
      });
    } catch (err) {
      reject(Object.assign(new Error(`无法解析上传请求：${err.message}`), { status: 400 }));
      return;
    }

    const files = [];
    const skipped = [];
    const fields = {};
    const pending = [];
    let failed = null;

    const onFile = (info) => {
      const { originalName, size, storedPath, sha256, clientName, fieldName } = info;
      const record = {
        originalName,
        clientName,
        fieldName,
        sizeBytes: size,
        storedPath,
        sha256,
      };

      if (typeof options.onFile === 'function') {
        // 落库是同步的（node:sqlite），失败时清理已写文件
        try {
          record.saved = options.onFile(record);
        } catch (err) {
          try {
            fs.unlinkSync(storedPath);
          } catch {
            /* ignore */
          }
          record.error = err.message;
          failed = err;
        }
      }
      files.push(record);
    };

    busboy.on('field', (name, value) => {
      fields[name] = value;
    });

    busboy.on('file', (fieldName, stream, info) => {
      const clientName = sanitizeFileName(info.filename);
      const extension = fileExtension(clientName);

      if (allowed.length > 0 && !allowed.includes(extension)) {
        skipped.push({ name: clientName, reason: `不支持的文件类型：${extension || '无扩展名'}` });
        stream.resume();
        return;
      }

      const storedName = buildStoredName(clientName);
      const storedPath = path.join(scriptsDir, storedName);
      fs.mkdirSync(scriptsDir, { recursive: true });

      const hash = crypto.createHash('sha256');
      let size = 0;
      let truncated = false;

      stream.on('data', (chunk) => {
        size += chunk.length;
        hash.update(chunk);
      });
      stream.on('limit', () => {
        truncated = true;
      });

      const writeStream = fs.createWriteStream(storedPath);
      const task = pipeline(stream, writeStream)
        .then(() => {
          if (truncated) {
            try {
              fs.unlinkSync(storedPath);
            } catch {
              /* ignore */
            }
            skipped.push({
              name: clientName,
              reason: `文件超过大小上限（${Math.round(maxFileBytes / 1024 / 1024)}MB）`,
            });
            return;
          }
          if (size === 0) {
            try {
              fs.unlinkSync(storedPath);
            } catch {
              /* ignore */
            }
            skipped.push({ name: clientName, reason: '文件内容为空' });
            return;
          }
          onFile({
            originalName: clientName,
            fieldName,
            size,
            storedPath,
            sha256: hash.digest('hex'),
          });
        })
        .catch((err) => {
          skipped.push({ name: clientName, reason: `写入失败：${err.message}` });
        });

      pending.push(task);
    });

    busboy.on('error', (err) => {
      reject(Object.assign(new Error(`上传解析失败：${err.message}`), { status: 400 }));
    });

    busboy.on('close', async () => {
      await Promise.all(pending);
      if (failed) {
        reject(failed);
        return;
      }
      resolve({ files, fields, skipped });
    });

    req.pipe(busboy);
  });
}

// ---------- 元数据 CRUD ----------

const SELECT_FIELDS = `id, name, version, description, db_type, original_name, stored_path,
  size_bytes, sha256, statement_count, tags, uploaded_at, archived_at,
  backup_script_id, rollback_script_id`;

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    version: row.version ?? '',
    description: row.description ?? '',
    dbType: row.db_type ?? 'any',
    originalName: row.original_name ?? '',
    storedPath: row.stored_path,
    sizeBytes: row.size_bytes ?? 0,
    sha256: row.sha256 ?? '',
    statementCount: row.statement_count ?? null,
    tags: row.tags ? String(row.tags).split(',').filter(Boolean) : [],
    uploadedAt: row.uploaded_at,
    archivedAt: row.archived_at ?? null,
    archived: Boolean(row.archived_at),
    backupScriptId: row.backup_script_id ?? null,
    rollbackScriptId: row.rollback_script_id ?? null,
  };
}

export function listScripts() {
  return all(`SELECT ${SELECT_FIELDS} FROM script ORDER BY uploaded_at DESC, id DESC`).map(toPublic);
}

export function getScript(id) {
  return toPublic(get(`SELECT ${SELECT_FIELDS} FROM script WHERE id = ?`, [Number(id)]));
}

export function findBySha256(sha256) {
  return toPublic(get(`SELECT ${SELECT_FIELDS} FROM script WHERE sha256 = ?`, [String(sha256)]));
}

export function countScripts() {
  return get('SELECT count(*) AS c FROM script').c;
}

/**
 * 登记一个已落盘的脚本。
 * statementCount 传入 null 表示"尚未统计"，由 inspectScript 按需补算并写回。
 */
export function insertScript(record) {
  const result = run(
    `INSERT INTO script
      (name, version, description, db_type, original_name, stored_path, size_bytes, sha256, statement_count, tags, uploaded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      record.name,
      record.version ?? null,
      record.description ?? null,
      record.dbType ?? 'any',
      record.originalName ?? null,
      record.storedPath,
      record.sizeBytes ?? 0,
      record.sha256 ?? null,
      record.statementCount ?? null,
      record.tags ?? null,
      now(),
    ],
  );
  return getScript(result.lastInsertRowid);
}

/**
 * 从页面编辑器直接创建脚本：写文件 -> 登记元数据 -> 统计语句数。
 * 与文件上传使用同一套存储格式和 SHA256，因此后续预览、任务执行完全一致。
 */
export function createScriptFromText({
  name,
  sql,
  dbType = 'any',
  version = '',
  description = '',
  tags = [],
} = {}) {
  const scriptName = String(name ?? '').trim();
  const content = String(sql ?? '');
  if (!scriptName) {
    throw Object.assign(new Error('脚本名称不能为空'), { status: 400 });
  }
  if (!content.trim()) {
    throw Object.assign(new Error('SQL 脚本内容不能为空'), { status: 400 });
  }

  const sizeBytes = Buffer.byteLength(content, 'utf8');
  if (sizeBytes > MAX_INLINE_SCRIPT_BYTES) {
    throw Object.assign(
      new Error(`编辑器脚本不能超过 ${Math.round(MAX_INLINE_SCRIPT_BYTES / 1024)}KB`),
      { status: 400 },
    );
  }

  const hasExtension = /\.(sql|ddl|dml|js|json|mongodb|txt)$/i.test(scriptName);
  const originalName = sanitizeFileName(hasExtension ? scriptName : `${scriptName}.sql`);
  const absolutePath = path.join(config.scriptsDir, buildStoredName(originalName));
  fs.mkdirSync(config.scriptsDir, { recursive: true });
  fs.writeFileSync(absolutePath, content, { encoding: 'utf8', mode: 0o600 });

  try {
    let record = insertScript({
      name: scriptName,
      version: String(version ?? '').trim() || null,
      description: String(description ?? '').trim() || null,
      dbType,
      originalName,
      storedPath: toStoredPath(absolutePath),
      sizeBytes,
      sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
      tags: Array.isArray(tags) ? tags.join(',') : (tags ?? null),
    });

    try {
      const summary = inspectScript(record, { head: 0 });
      if (Number.isInteger(summary.count)) {
        record = updateScript(record.id, { statementCount: summary.count });
      }
    } catch {
      /* 统计失败不阻止创建，详情页会按需补算 */
    }
    return record;
  } catch (err) {
    try {
      fs.unlinkSync(absolutePath);
    } catch {
      /* 落库失败时尽量清理已写文件 */
    }
    throw err;
  }
}

export function updateScript(id, patch) {
  const current = getScript(id);
  if (!current) return null;

  const relationValue = (key) => {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) return current[key];
    return patch[key] === null || patch[key] === '' || patch[key] === undefined ? null : Number(patch[key]);
  };

  run(
    `UPDATE script SET name = ?, version = ?, description = ?, db_type = ?, statement_count = ?, tags = ?,
       backup_script_id = ?, rollback_script_id = ?
     WHERE id = ?`,
    [
      patch.name ?? current.name,
      patch.version ?? current.version,
      patch.description ?? current.description,
      patch.dbType ?? current.dbType,
      patch.statementCount ?? current.statementCount,
      Array.isArray(patch.tags) ? patch.tags.join(',') : (patch.tags ?? current.tags.join(',')),
      relationValue('backupScriptId'),
      relationValue('rollbackScriptId'),
      Number(id),
    ],
  );
  return getScript(id);
}

/** 归档/取消归档。归档只影响新任务选择，不删除文件和已有任务引用。 */
export function setScriptArchived(id, archived) {
  const script = getScript(id);
  if (!script) return null;
  run('UPDATE script SET archived_at = ? WHERE id = ?', [archived ? now() : null, Number(id)]);
  return getScript(id);
}

/** 删除记录并清理磁盘文件 */
export function deleteScript(id) {
  const script = getScript(id);
  if (!script) return false;
  // 兼容未启用外键级联的旧库，确保删除脚本后不再留下悬空关联。
  run('UPDATE script SET backup_script_id = NULL WHERE backup_script_id = ?', [Number(id)]);
  run('UPDATE script SET rollback_script_id = NULL WHERE rollback_script_id = ?', [Number(id)]);
  run('DELETE FROM script WHERE id = ?', [Number(id)]);
  try {
    fs.unlinkSync(toAbsolute(script.storedPath));
  } catch {
    /* 文件可能已被手工删除 */
  }
  return true;
}

// ---------- 文件读取与切分 ----------

export function scriptFilePath(script) {
  return toAbsolute(script.storedPath);
}

export function readScriptContent(script, { maxBytes = MAX_FILE_BYTES } = {}) {
  const file = scriptFilePath(script);
  const stat = fs.statSync(file);
  if (stat.size > maxBytes) {
    return { truncated: true, size: stat.size, text: '' };
  }
  return { truncated: false, size: stat.size, text: fs.readFileSync(file, 'utf8') };
}

/** 按行读取预览（offset 为 0 起） */
export function previewLines(script, { offset = 0, limit = 200 } = {}) {
  const file = scriptFilePath(script);
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const slice = lines.slice(offset, offset + limit);
  return {
    totalLines: lines.length,
    offset,
    limit,
    lines: slice,
    hasMore: offset + limit < lines.length,
  };
}

/**
 * 分块切分全文，统计语句数与分类。
 * 逐行累积到 CHUNK_BYTES 再交给切分器，保证不会把一条语句从中间切断。
 */
export function analyzeScript(script, { dialect } = {}) {
  const file = scriptFilePath(script);
  const resolvedDialect = dialect ?? dialectForType(script.dbType);
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(CHUNK_BYTES);

  let carry = '';
  let count = 0;
  const byKind = {};
  let bytes = 0;
  let lines = 0;
  let samples = null;

  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, CHUNK_BYTES, null);
      if (read === 0) break;
      bytes += read;
      const text = carry + buffer.subarray(0, read).toString('utf8');

      const lastNewline = text.lastIndexOf('\n');
      const complete = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1);
      carry = lastNewline === -1 ? text : text.slice(lastNewline + 1);
      if (!complete) continue;

      const result = inspectSql(complete, { dialect: resolvedDialect, head: 20, tail: 0 });
      count += result.count;
      lines += result.stats.lines;
      for (const [kind, value] of Object.entries(result.stats.byKind)) {
        byKind[kind] = (byKind[kind] ?? 0) + value;
      }
      // 只保留第一批语句作为预览样本，避免大文件把内存吃满
      if (!samples) samples = result.head;
    }

    if (carry.trim()) {
      const result = inspectSql(carry, { dialect: resolvedDialect, head: 20, tail: 0 });
      count += result.count;
      lines += 1;
      for (const [kind, value] of Object.entries(result.stats.byKind)) {
        byKind[kind] = (byKind[kind] ?? 0) + value;
      }
      if (!samples) samples = result.head;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    dialect: resolvedDialect,
    count,
    bytes,
    lines,
    byKind,
    head: samples ?? [],
  };
}

/**
 * 脚本详情 + 切分摘要。首次调用会补算并写回 statement_count。
 * @param {object} script
 * @param {object} [options]
 * @param {number} [options.head] 预览条数
 */
export function inspectScript(script, options = {}) {
  const { head = 20, maxBytes = MAX_FILE_BYTES } = options;

  let summary;
  try {
    const { text, truncated, size } = readScriptContent(script, { maxBytes });
    if (truncated) {
      summary = {
        dialect: dialectForType(script.dbType),
        count: null,
        bytes: size,
        lines: null,
        byKind: {},
        head: [],
        note: `文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB，已跳过语句统计（执行时仍会逐条切分）`,
      };
    } else {
      const result = inspectSql(text, { dialect: dialectForType(script.dbType), head, tail: 0 });
      summary = {
        dialect: result.dialect,
        count: result.count,
        bytes: result.stats.bytes,
        lines: result.stats.lines,
        byKind: result.stats.byKind,
        head: result.head,
        unterminated: result.stats.unterminated,
        multipleStatementsOnSameLine: result.stats.multipleStatementsOnSameLine,
      };
    }
  } catch (err) {
    summary = { error: err.message, count: null, head: [], byKind: {} };
  }

  if (summary.count !== null && summary.count !== script.statementCount) {
    updateScript(script.id, { statementCount: summary.count });
  }

  return summary;
}

export default {
  listScripts,
  getScript,
  findBySha256,
  countScripts,
  insertScript,
  updateScript,
  setScriptArchived,
  deleteScript,
  handleUpload,
  inspectScript,
  analyzeScript,
  previewLines,
  readScriptContent,
  scriptFilePath,
  sanitizeFileName,
  buildStoredName,
  toStoredPath,
  normalizeDataPath,
  toAbsolutePath,
  isDataMarkerPath,
  DATA_PATH_MARKER,
  ALLOWED_EXTENSIONS,
  MAX_FILE_BYTES,
};

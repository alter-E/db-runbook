/**
 * 升级脚本接口：上传、列表、详情、预览、重新切分、删除。
 *
 * 上传后的处理顺序：先落盘 -> 再做文件级校验 -> 最后登记元数据。
 * 因此"文件在磁盘上但库里没有记录"这种脏状态不会出现（落库失败会删文件）。
 */
import { Router } from 'express';

import { DIALECT_BY_TYPE, dialectForType, inspectSql } from '../core/sql-splitter.js';
import { DRIVER_TYPES } from '../drivers/index.js';
import { requireToken } from '../security/local-token.js';
import {
  ALLOWED_EXTENSIONS,
  MAX_INLINE_SCRIPT_BYTES,
  MAX_FILE_BYTES,
  countScripts,
  createScriptFromText,
  deleteScript,
  findBySha256,
  getScript,
  handleUpload,
  inspectScript,
  insertScript,
  listScripts,
  previewLines,
  readScriptContent,
  setScriptArchived,
  toStoredPath,
  updateScript,
} from '../services/script-store.js';

const router = Router();
const SCRIPT_DB_TYPES = new Set(['any', ...DRIVER_TYPES]);

/** 上传后即时统计语句数的大小上限：超过此值留给查看详情时按需统计 */
const EAGER_INSPECT_MAX_BYTES = 2 * 1024 * 1024;

/** 根据文件名猜一个默认名称（去掉扩展名与版本号前缀） */
function defaultName(originalName) {
  return String(originalName)
    .replace(/\.[^.]+$/, '')
    .slice(0, 120) || '未命名脚本';
}

// ---- 列表 ----
router.get('/scripts', (req, res) => {
  const data = listScripts();
  res.json({
    ok: true,
    data,
    total: countScripts(),
    meta: {
      allowedExtensions: ALLOWED_EXTENSIONS,
      maxFileBytes: MAX_FILE_BYTES,
      maxInlineScriptBytes: MAX_INLINE_SCRIPT_BYTES,
      dbTypes: ['any', ...DRIVER_TYPES],
      dialects: DIALECT_BY_TYPE,
    },
  });
});

// ---- 上传 ----
// 说明：不用 express.json() 之类中间件，直接让 busboy 消费请求流
// 文件字段名同时接受 files 与 file，便于前端逐个上传或一次性多选
router.post('/scripts/upload', requireToken, async (req, res, next) => {
  try {
    const inserted = [];
    const result = await handleUpload(req, {
      onFile: (file) => {
        // multipart 表单字段在这里读取（fields 在 close 时才完整，
        // 因此 name/version/description 一律支持"上传后修改"，这里只做默认值）
        const record = insertScript({
          name: defaultName(file.originalName),
          dbType: 'any',
          originalName: file.originalName,
          storedPath: toStoredPath(file.storedPath),
          sizeBytes: file.sizeBytes,
          sha256: file.sha256,
        });

        // 上传后立刻统计语句数：让列表页马上能看到"这个脚本多少条语句"。
        // 但大文件统计要读全文，批量上传时会明显拖慢，
        // 因此只对小文件即时统计，大文件留给查看详情时按需补算（前端会显示"待统计"）。
        if (file.sizeBytes <= EAGER_INSPECT_MAX_BYTES) {
          try {
            const summary = inspectScript(record, { head: 0 });
            Object.assign(record, { statementCount: summary.count });
          } catch {
            /* 统计失败不影响上传本身 */
          }
        }

        inserted.push(record);
        return record;
      },
    });

    // 表单字段（可选）：统一覆盖到刚上传的脚本上
    const patch = {};
    if (result.fields.name) patch.name = String(result.fields.name).trim();
    if (result.fields.version) patch.version = String(result.fields.version).trim();
    if (result.fields.description) patch.description = String(result.fields.description).trim();
    if (result.fields.dbType) patch.dbType = String(result.fields.dbType).trim().toLowerCase();
    if (result.fields.tags) {
      patch.tags = String(result.fields.tags).split(',').map((t) => t.trim()).filter(Boolean);
    }
    if (Object.keys(patch).length > 0) {
      for (const script of inserted) {
        // 多个文件时名称加序号后缀，避免同名
        const namePatch = inserted.length > 1 && patch.name ? { ...patch, name: `${patch.name}-${script.id}` } : patch;
        Object.assign(script, updateScript(script.id, namePatch));
      }
    }

    const duplicates = inserted
      .map((script) => ({ script, existing: findBySha256(script.sha256) }))
      .filter((item) => item.existing && item.existing.id !== item.script.id)
      .map((item) => ({ id: item.script.id, name: item.script.name, existingId: item.existing.id, existingName: item.existing.name }));

    res.status(inserted.length > 0 ? 201 : 400).json({
      ok: inserted.length > 0,
      data: inserted,
      uploaded: inserted.length,
      skipped: result.skipped,
      duplicates,
      error: inserted.length === 0 ? (result.skipped[0]?.reason ?? '没有可用的上传文件') : undefined,
    });
  } catch (err) {
    if (err.status === 400) {
      res.status(400).json({ ok: false, error: err.message });
      return;
    }
    next(err);
  }
});

// ---- 从页面编辑器直接创建脚本 ----
router.post('/scripts', requireToken, (req, res, next) => {
  try {
    const body = req.body ?? {};
    const name = String(body.name ?? '').trim();
    const dbType = String(body.dbType ?? 'any').trim().toLowerCase();
    const sql = String(body.sql ?? '');

    if (!name) return res.status(400).json({ ok: false, error: '脚本名称不能为空' });
    if (name.length > 120) {
      return res.status(400).json({ ok: false, error: '脚本名称不能超过 120 个字符' });
    }
    if (!SCRIPT_DB_TYPES.has(dbType)) {
      return res.status(400).json({ ok: false, error: `不支持的数据库类型：${dbType}` });
    }
    if (!sql.trim()) return res.status(400).json({ ok: false, error: 'SQL 脚本内容不能为空' });

    const tags = Array.isArray(body.tags)
      ? body.tags.map((tag) => String(tag).trim()).filter(Boolean)
      : String(body.tags ?? '')
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean);
    const script = createScriptFromText({
      name,
      sql,
      dbType,
      version: body.version,
      description: body.description,
      tags,
    });
    const duplicate = findBySha256(script.sha256);
    const duplicateInfo =
      duplicate && duplicate.id !== script.id
        ? { id: duplicate.id, name: duplicate.name }
        : null;
    return res.status(201).json({ ok: true, data: script, duplicate: duplicateInfo });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ ok: false, error: err.message });
    return next(err);
  }
});

// ---- 详情（含切分摘要）----
router.get('/scripts/:id', (req, res) => {
  const script = getScript(req.params.id);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });

  const summary = inspectScript(script, { head: Number(req.query.head) || 20 });
  return res.json({ ok: true, data: getScript(script.id), summary });
});

// ---- 内容预览 ----
router.get('/scripts/:id/content', (req, res) => {
  const script = getScript(req.params.id);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });

  try {
    if (req.query.statements === '1') {
      const { text, truncated } = readScriptContent(script);
      if (truncated) {
        return res.status(413).json({ ok: false, error: '文件过大，无法按语句预览，请使用按行预览' });
      }
      const result = inspectSql(text, {
        dialect: dialectForType(script.dbType),
        head: Number(req.query.head) || 50,
        tail: 0,
      });
      return res.json({
        ok: true,
        mode: 'statements',
        dialect: result.dialect,
        count: result.count,
        statements: result.head,
        truncated: result.count > result.head.length,
      });
    }

    const offset = Math.max(0, Number(req.query.offset) || 0);
    const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 200));
    const preview = previewLines(script, { offset, limit });
    return res.json({ ok: true, mode: 'lines', ...preview });
  } catch (err) {
    return res.status(500).json({ ok: false, error: `读取脚本失败：${err.message}` });
  }
});

// ---- 修改元数据 ----
router.put('/scripts/:id', requireToken, (req, res) => {
  const script = getScript(req.params.id);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });

  const body = req.body ?? {};
  if (body.name !== undefined && !String(body.name).trim()) {
    return res.status(400).json({ ok: false, error: '脚本名称不能为空' });
  }
  const patch = {
    name: body.name === undefined ? undefined : String(body.name).trim(),
    version: body.version,
    description: body.description,
    dbType: body.dbType,
    tags: body.tags,
  };

  for (const [field, label] of [
    ['backupScriptId', '备份脚本'],
    ['rollbackScriptId', '回滚脚本'],
  ]) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const raw = body[field];
    if (raw === null || raw === '') {
      patch[field] = null;
      continue;
    }
    const relatedId = Number(raw);
    if (!Number.isInteger(relatedId) || relatedId <= 0) {
      return res.status(400).json({ ok: false, error: `${label} ID 不合法：${raw}` });
    }
    if (relatedId === script.id) {
      return res.status(400).json({ ok: false, error: '不能把脚本自身关联为备份或回滚脚本' });
    }
    if (!getScript(relatedId)) {
      return res.status(400).json({ ok: false, error: `关联的${label}不存在：${relatedId}` });
    }
    patch[field] = relatedId;
  }

  const updated = updateScript(script.id, patch);
  return res.json({ ok: true, data: updated });
});

// ---- 重新切分（比如上传后修改了适用数据库类型）----
router.post('/scripts/:id/reanalyze', requireToken, (req, res) => {
  const script = getScript(req.params.id);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });
  const summary = inspectScript(script, { head: Number(req.body?.head) || 20 });
  return res.json({ ok: true, data: getScript(script.id), summary });
});

// ---- 归档 / 取消归档 ----
// 归档是可逆操作：保留文件和已有任务引用，仅阻止其进入新任务。
router.post('/scripts/:id/archive', requireToken, (req, res) => {
  const script = setScriptArchived(req.params.id, true);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });
  return res.json({ ok: true, data: script });
});

router.post('/scripts/:id/unarchive', requireToken, (req, res) => {
  const script = setScriptArchived(req.params.id, false);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });
  return res.json({ ok: true, data: script });
});

// ---- 删除 ----
router.delete('/scripts/:id', requireToken, (req, res) => {
  const script = getScript(req.params.id);
  if (!script) return res.status(404).json({ ok: false, error: `脚本不存在：${req.params.id}` });
  deleteScript(script.id);
  res.json({ ok: true, deleted: script.id, name: script.name });
});

export default router;

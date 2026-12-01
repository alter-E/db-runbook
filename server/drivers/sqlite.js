/**
 * SQLite 驱动（基于 Node 内置 node:sqlite）。
 *
 * 定位：本地文件型数据库，无需任何外部服务即可使用 ——
 * 因此它既是受支持的托管类型，也是本项目端到端自测的天然目标库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';

const meta = {
  type: 'sqlite',
  label: 'SQLite',
  description: '本地文件数据库，无需服务端；适合作为升级脚本的验证目标',
  defaultPort: null,
  dialect: 'standard',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: true, canListDatabases: false },
  fields: [
    {
      key: 'database',
      label: '数据库文件路径',
      type: 'text',
      required: true,
      width: 12,
      placeholder: 'D:\\data\\app.db 或 ./data/app.db',
      hint: '不存在时会在执行升级脚本时自动创建（父目录需已存在）',
    },
  ],
};

/** 相对路径以数据目录为基准解析，避免受启动工作目录影响 */
function resolveFile(config) {
  const raw = String(pickConfigValue(config, 'database') ?? '').trim();
  if (!raw) throw new Error('未配置数据库文件路径');
  // SQLite 的内存库写法，必须原样传给驱动，否则会被当成文件名去创建
  if (raw === ':memory:' || raw.startsWith('file::memory:')) return raw;
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(process.cwd(), raw);
}

/** 统一的错误翻译，便于前端直接展示 */
function translateError(err, file) {
  const code = err?.code || '';
  const message = err?.message || String(err);
  if (code === 'SQLITE_CANTOPEN' || /unable to open database/i.test(message)) {
    return `无法打开数据库文件：${file}（父目录不存在或没有权限）`;
  }
  if (code === 'SQLITE_NOTADB' || /file is not a database/i.test(message)) {
    return `文件不是有效的 SQLite 数据库：${file}`;
  }
  if (code === 'SQLITE_BUSY') return `数据库被占用（可能有其他进程正在写入）：${file}`;
  return message;
}

const driver = {
  ...meta,

  async connect(config) {
    const file = resolveFile(config);
    const inMemory = file === ':memory:' || file.startsWith('file::memory:');
    const dir = inMemory ? null : path.dirname(file);
    if (dir && !fs.existsSync(dir)) {
      throw new Error(`数据库文件所在目录不存在：${dir}`);
    }

    const db = new DatabaseSync(file);
    // WAL 对升级场景友好：执行期间仍可被读取
    try {
      db.exec('PRAGMA journal_mode = WAL');
    } catch {
      /* 某些只读场景下不允许切换，忽略 */
    }
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');

    return {
      driver: 'sqlite',
      file,
      async ping() {
        const started = Date.now();
        const row = db.prepare('SELECT sqlite_version() AS version').get();
        return {
          latencyMs: Date.now() - started,
          details: { path: file, version: row?.version ?? null },
        };
      },
      async getVersion() {
        return db.prepare('SELECT sqlite_version() AS version').get()?.version ?? null;
      },
      async getDatabases() {
        return { supported: false, reason: 'SQLite 为单文件数据库，无库名列表概念' };
      },
      async execute(sql) {
        const started = Date.now();
        const statement = db.prepare(sql);

        // 注意：node:sqlite 的 StatementSync 上 all/run/get 都是**方法**，
        // 因此不能用 `statement.all.length` 之类判断（那取到的是函数形参个数）。
        // 有结果集的语句（SELECT / PRAGMA / RETURNING）调 run() 会抛错，据此区分。
        try {
          const result = statement.run();
          return statementResult({
            rowsAffected: Number(result.changes ?? 0),
            durationMs: Date.now() - started,
          });
        } catch (err) {
          if (!/statement returns|does not return|use .* instead/i.test(err.message)) throw err;
          const rows = statement.all();
          return statementResult({
            rowsAffected: null,
            raw: { rows: rows.length, readOnly: true },
            durationMs: Date.now() - started,
          });
        }
      },
      async query(sql) {
        const started = Date.now();
        const rows = db.prepare(sql).all();
        return { rows, columns: rows.length > 0 ? Object.keys(rows[0]) : [], durationMs: Date.now() - started };
      },
      async close() {
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {
          /* ignore */
        }
        db.close();
      },
    };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await driver.connect(config);
      const { latencyMs, details } = await connection.ping();
      return healthResult({
        ok: true,
        serverVersion: `SQLite ${details.version ?? ''}`.trim(),
        latencyMs,
        message: '连接成功',
        extra: details,
      });
    } catch (err) {
      return healthResult({ ok: false, latencyMs: 0, message: translateError(err, safeFile(config)) });
    } finally {
      await connection?.close().catch(() => {});
    }
  },
};

function safeFile(config) {
  try {
    return resolveFile(config);
  } catch {
    return String(pickConfigValue(config, 'database') ?? '');
  }
}

export default driver;

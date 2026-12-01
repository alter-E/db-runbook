/**
 * 元数据库访问层。
 *
 * 使用 Node 内置的 node:sqlite（Node >= 22.5），好处：
 *   - 零原生编译，任何机器 `npm i` 都不会因为 better-sqlite3 编译失败
 *   - 同步 API，与 Express 请求处理配合足够简单（单机工具，写入量极小）
 * 所有 SQL 均使用参数绑定，不做字符串拼接。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import config from '../config.js';
import { createLogger } from '../util/logger.js';
import { getUserVersion, migrate, LATEST_VERSION } from './schema.js';

const logger = createLogger('meta');

let handle = null;

/** 打开（并初始化）元数据库 */
export function openMetaDb() {
  if (handle) return handle;

  fs.mkdirSync(path.dirname(config.metaDbPath), { recursive: true });
  handle = new DatabaseSync(config.metaDbPath);

  // WAL：任务执行时会写日志，同时前端在轮询读取，避免读被写阻塞
  handle.exec('PRAGMA journal_mode = WAL');
  handle.exec('PRAGMA synchronous = NORMAL');
  handle.exec('PRAGMA foreign_keys = ON');
  handle.exec('PRAGMA busy_timeout = 5000');

  migrate(handle, logger);
  logger.info(`元数据库就绪：${config.metaDbPath}`);
  return handle;
}

export function getDb() {
  return handle ?? openMetaDb();
}

export function closeMetaDb() {
  if (!handle) return;
  try {
    handle.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    /* ignore */
  }
  try {
    handle.close();
  } catch {
    /* ignore */
  }
  handle = null;
}

export const schemaVersion = () => LATEST_VERSION;

/** 查询多行 */
export function all(sql, params = []) {
  return getDb().prepare(sql).all(...params);
}

/** 查询单行，无结果返回 undefined */
export function get(sql, params = []) {
  return getDb().prepare(sql).get(...params);
}

/** 便捷统计：SELECT count(*) ... */
export function count(sql, params = []) {
  const row = get(sql, params);
  if (!row) return 0;
  return Number(Object.values(row)[0] ?? 0);
}

/** 执行写入，返回 { changes, lastInsertRowid } */
export function run(sql, params = []) {
  const result = getDb().prepare(sql).run(...params);
  return {
    changes: Number(result.changes ?? 0),
    lastInsertRowid: Number(result.lastInsertRowid ?? 0),
  };
}

/** 事务包装（同步回调） */
export function transaction(fn) {
  const db = getDb();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/** 健康检查用：返回表数量等基础信息 */
export function metaStats() {
  const tables = all(
    `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  ).map((row) => row.name);

  return {
    path: config.metaDbPath,
    schemaVersion: LATEST_VERSION,
    userVersion: getUserVersion(getDb()),
    tables,
  };
}

const meta = { openMetaDb, getDb, closeMetaDb, all, get, run, count, transaction, metaStats, schemaVersion };
export default meta;

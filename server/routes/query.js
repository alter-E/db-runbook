/**
 * 指定数据库直接执行只读 SQL，并提供执行日志查询。
 *
 * 安全边界：
 *   - 所有执行请求必须携带本地访问令牌；
 *   - 仅接受单条 SELECT / WITH ... SELECT；
 *   - 拒绝 DML、DDL、事务控制、SELECT INTO、FOR UPDATE 等写入或加锁语法；
 *   - 建议目标数据库使用只读账号，应用层校验不是数据库权限的替代品。
 */
import { Router } from 'express';

import { getDriver } from '../drivers/index.js';
import { requireToken } from '../security/local-token.js';
import { getConnectionWithSecrets, toDriverConfig } from '../services/connection-store.js';
import { createQueryLog, getQueryLog, listQueryLogs } from '../services/query-log-store.js';
import { validateReadonlyQuery } from '../core/readonly-query.js';

const router = Router();
const MAX_RESULT_ROWS = 500;

/** 把驱动返回值转换为 JSON 安全结构（BigInt/Buffer/Date/循环引用都不会让响应序列化失败）。 */
function toJsonSafe(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { type: 'Buffer', base64: value.toString('base64') };
  if (value instanceof Uint8Array) {
    return { type: 'Buffer', base64: Buffer.from(value).toString('base64') };
  }
  if (depth >= 8) return '[Max depth]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => toJsonSafe(item, seen, depth + 1));
    const output = {};
    for (const [key, item] of Object.entries(value)) output[key] = toJsonSafe(item, seen, depth + 1);
    return output;
  }
  return String(value);
}

function normalizeRows(rows) {
  return Array.isArray(rows) ? rows.map((row) => toJsonSafe(row)) : [];
}

function deriveColumns(providedColumns, rows) {
  const provided = Array.isArray(providedColumns)
    ? providedColumns.map((column) => String(column)).filter(Boolean)
    : [];
  if (provided.length > 0) return [...new Set(provided)];

  const columns = [];
  const seen = new Set();
  for (const row of rows.slice(0, 50)) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

function parseConnectionId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ---- 执行只读查询 ----
router.post('/query/execute', requireToken, async (req, res) => {
  const connectionId = parseConnectionId(req.body?.connectionId);
  if (!connectionId) {
    return res.status(400).json({ ok: false, code: 'INVALID_CONNECTION', error: '请选择有效的数据库连接。' });
  }

  const connection = getConnectionWithSecrets(connectionId);
  if (!connection) {
    return res.status(404).json({ ok: false, code: 'CONNECTION_NOT_FOUND', error: `连接不存在：${connectionId}` });
  }

  const sql = String(req.body?.sql ?? '');
  const validation = validateReadonlyQuery(sql, {
    type: connection.type,
    options: connection.options ?? {},
  });

  if (!validation.ok) {
    const log = createQueryLog({
      connectionId: connection.id,
      connectionName: connection.name,
      connectionType: connection.type,
      sqlText: sql.slice(0, 100_000),
      status: 'rejected',
      errorMessage: validation.error,
    });
    return res.status(400).json({
      ok: false,
      code: validation.code,
      error: validation.error,
      logId: log?.id ?? null,
    });
  }

  if (!connection.enabled) {
    const error = '该数据库连接已停用，请先在「数据库连接」页面启用。';
    const log = createQueryLog({
      connectionId: connection.id,
      connectionName: connection.name,
      connectionType: connection.type,
      sqlText: validation.sql,
      status: 'rejected',
      errorMessage: error,
    });
    return res.status(409).json({ ok: false, code: 'CONNECTION_DISABLED', error, logId: log?.id ?? null });
  }

  let connectionHandle = null;
  const startedAt = Date.now();
  try {
    const driver = getDriver(connection.type);
    connectionHandle = await driver.connect(toDriverConfig(connection));
    const result = await connectionHandle.query(validation.sql);
    const allRows = normalizeRows(result?.rows);
    const columns = deriveColumns(result?.columns, allRows);
    const truncated = allRows.length > MAX_RESULT_ROWS;
    const rows = allRows.slice(0, MAX_RESULT_ROWS);
    const durationMs = Math.max(0, Number(result?.durationMs ?? Date.now() - startedAt));
    const log = createQueryLog({
      connectionId: connection.id,
      connectionName: connection.name,
      connectionType: connection.type,
      sqlText: validation.sql,
      status: 'success',
      rowCount: allRows.length,
      durationMs,
      columns,
      truncated,
    });

    return res.json({
      ok: true,
      data: {
        logId: log?.id ?? null,
        connection: { id: connection.id, name: connection.name, type: connection.type },
        sql: validation.sql,
        columns,
        rows,
        rowCount: allRows.length,
        displayedRowCount: rows.length,
        truncated,
        durationMs,
        executedAt: log?.executedAt ?? new Date().toISOString(),
      },
    });
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const message = err?.message || String(err);
    const log = createQueryLog({
      connectionId: connection.id,
      connectionName: connection.name,
      connectionType: connection.type,
      sqlText: validation.sql,
      status: 'error',
      durationMs,
      errorMessage: message,
    });
    return res.status(502).json({
      ok: false,
      code: 'QUERY_EXECUTION_FAILED',
      error: `查询执行失败：${message}`,
      logId: log?.id ?? null,
    });
  } finally {
    if (connectionHandle) await connectionHandle.close().catch(() => {});
  }
});

// ---- 执行日志 ----
router.get('/query/logs', requireToken, (req, res) => {
  const result = listQueryLogs({
    connectionId: req.query.connectionId,
    status: req.query.status,
    limit: req.query.limit,
    offset: req.query.offset,
  });
  res.json({ ok: true, ...result, maxResultRows: MAX_RESULT_ROWS });
});

router.get('/query/logs/:id', requireToken, (req, res) => {
  const log = getQueryLog(req.params.id);
  if (!log) return res.status(404).json({ ok: false, error: `查询日志不存在：${req.params.id}` });
  return res.json({ ok: true, data: log });
});

export default router;

/**
 * 直接 SQL 查询的执行日志。
 *
 * 日志保存连接快照与 SQL 原文，不保存结果集。连接删除后历史仍然可查。
 */
import { all, count, get, run } from '../db/meta.js';

const STATUSES = new Set(['success', 'error', 'rejected']);

function parseColumns(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    connectionId: row.connection_id ?? null,
    connectionName: row.connection_name,
    connectionType: row.connection_type,
    sqlText: row.sql_text,
    status: row.status,
    rowCount: row.row_count ?? null,
    durationMs: row.duration_ms ?? null,
    columns: parseColumns(row.columns_json),
    truncated: row.truncated === 1,
    errorMessage: row.error_message ?? '',
    executedAt: row.executed_at,
  };
}

export function getQueryLog(id) {
  return toPublic(get('SELECT * FROM query_log WHERE id = ?', [Number(id)]));
}

export function createQueryLog({
  connectionId = null,
  connectionName,
  connectionType,
  sqlText,
  status,
  rowCount = null,
  durationMs = null,
  columns = [],
  truncated = false,
  errorMessage = null,
}) {
  const normalizedStatus = STATUSES.has(status) ? status : 'error';
  const result = run(
    `INSERT INTO query_log
       (connection_id, connection_name, connection_type, sql_text, status, row_count,
        duration_ms, columns_json, truncated, error_message, executed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      connectionId === null ? null : Number(connectionId),
      connectionName,
      connectionType,
      sqlText,
      normalizedStatus,
      rowCount === null ? null : Number(rowCount),
      durationMs === null ? null : Math.max(0, Math.round(Number(durationMs))),
      JSON.stringify(Array.isArray(columns) ? columns : []),
      truncated ? 1 : 0,
      errorMessage ? String(errorMessage) : null,
      new Date().toISOString(),
    ],
  );
  return getQueryLog(result.lastInsertRowid);
}

function buildFilters({ connectionId, status } = {}) {
  const clauses = [];
  const params = [];

  if (Number.isInteger(Number(connectionId)) && Number(connectionId) > 0) {
    clauses.push('connection_id = ?');
    params.push(Number(connectionId));
  }
  if (status && STATUSES.has(String(status))) {
    clauses.push('status = ?');
    params.push(String(status));
  }

  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export function listQueryLogs({ connectionId, status, limit = 30, offset = 0 } = {}) {
  const { where, params } = buildFilters({ connectionId, status });
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 30));
  const skip = Math.max(0, Number.parseInt(offset, 10) || 0);
  const rows = all(
    `SELECT * FROM query_log ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, skip],
  );
  const total = count(`SELECT count(*) AS c FROM query_log ${where}`, params);
  return { data: rows.map(toPublic), total, limit: pageSize, offset: skip };
}

export default { createQueryLog, getQueryLog, listQueryLogs };

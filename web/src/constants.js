// 前端展示用的共享常量与工具函数

export const APP_NAME = 'DB-Runbook';

/** 连接状态 -> 展示信息 */
export const STATUS_META = {
  online: { label: '在线', tone: 'ok' },
  offline: { label: '离线', tone: 'err' },
  error: { label: '配置异常', tone: 'warn' },
  unknown: { label: '未检测', tone: 'idle' },
};

export const statusMeta = (status) => STATUS_META[status] ?? STATUS_META.unknown;

export const JOB_STATUS_META = {
  pending: { label: '待执行', tone: 'idle' },
  running: { label: '执行中', tone: 'warn' },
  success: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  cancelled: { label: '已停止', tone: 'idle' },
  interrupted: { label: '已中断', tone: 'warn' },
};

export const jobStatusMeta = (status) => JOB_STATUS_META[status] ?? JOB_STATUS_META.pending;

/** 任务单元（脚本 × 目标库）状态 */
export const TASK_STATUS_META = {
  pending: { label: '待执行', tone: 'idle' },
  running: { label: '执行中', tone: 'warn' },
  success: { label: '成功', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  skipped: { label: '已跳过', tone: 'idle' },
  cancelled: { label: '已停止', tone: 'idle' },
  interrupted: { label: '已中断', tone: 'warn' },
};

export const taskStatusMeta = (status) => TASK_STATUS_META[status] ?? TASK_STATUS_META.pending;

/** 语句类型标签 */
export const KIND_LABEL = {
  ddl: 'DDL',
  dml: 'DML',
  query: '查询',
  plsql: 'PL/SQL',
  transaction: '事务',
  command: '命令',
  empty: '空',
};

/** 任务是否处于终态（可以再次启动/删除） */
export const isJobSettled = (status) => ['success', 'failed', 'cancelled', 'interrupted'].includes(status);

/** 耗时显示 */
export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 1000) return `${value} ms`;
  if (value < 60000) return `${(value / 1000).toFixed(2)} s`;
  const minutes = Math.floor(value / 60000);
  const seconds = Math.round((value % 60000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

/**
 * 把服务端返回的时间戳解析为 Date。
 *
 * 服务端统一存 UTC，但格式不是 ISO 8601：
 *   SQLite 的 datetime('now') 产出 "2026-09-24 06:00:39"（空格分隔、无时区标记）。
 * 而 new Date("2026-09-24T06:00:39") 会按**本地时间**解释它 ——
 * 于是 UTC 的 06:00 被当成东八区的 06:00，显示出来就成了"8 小时前"。
 * 因此这里必须显式补上 Z 按 UTC 解析。
 */
export function parseServerTime(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;

  const text = String(value).trim();
  if (!text) return null;

  // 已带时区标记（Z 或 ±HH:MM）时按原样解析
  const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** 时间显示：UTC 存储 -> 本地时间展示 */
export function formatTime(value) {
  const date = parseServerTime(value);
  if (!date) return value ? String(value) : '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

/** 相对时间：用于"最近检测" */
export function fromNow(value) {
  const date = parseServerTime(value);
  if (!date) return value ? '—' : '从未';

  const seconds = Math.round((Date.now() - date.getTime()) / 1000);
  if (seconds < 10) return '刚刚';
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}

/** 两个服务端时间戳之间的时长（毫秒）；任一无效时返回 null */
export function serverTimeDiff(from, to) {
  const start = parseServerTime(from);
  const end = parseServerTime(to);
  if (!start || !end) return null;
  return end.getTime() - start.getTime();
}

export function formatBytes(bytes) {
  const value = Number(bytes ?? 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

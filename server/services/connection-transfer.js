/**
 * 数据库连接配置的导入/导出格式与校验。
 *
 * 导出文件是可读 JSON，便于人工检查与跨机器迁移。密码默认不导出；
 * 页面在用户确认风险后可以显式要求包含密码。
 */
import config from '../config.js';
import { isMasked } from '../drivers/base.js';
import { DRIVER_TYPES } from '../drivers/index.js';
import { importConnectionConfigs, listConnectionConfigs } from './connection-store.js';

export const CONNECTION_EXPORT_FORMAT = 'db-runbook.connections';
export const CONNECTION_EXPORT_FORMAT_VERSION = 1;
export const IMPORT_STRATEGIES = ['skip', 'overwrite', 'rename'];

const MAX_IMPORT_CONNECTIONS = 2000;

export class ConnectionTransferError extends Error {
  constructor(message, { errors = [], status = 400 } = {}) {
    super(message);
    this.name = 'ConnectionTransferError';
    this.status = status;
    this.errors = errors;
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function normalizeConnection(raw, index) {
  const prefix = `第 ${index + 1} 条连接`;
  const errors = [];

  if (!isPlainObject(raw)) {
    return { errors: [`${prefix}必须是对象`] };
  }

  const name = String(raw.name ?? '').trim();
  const type = String(raw.type ?? '').trim().toLowerCase();
  const host = raw.host === undefined || raw.host === null ? '' : raw.host;
  const username = raw.username === undefined || raw.username === null ? '' : raw.username;
  const database = raw.database === undefined || raw.database === null ? '' : raw.database;
  const groupName = raw.groupName === undefined || raw.groupName === null ? '' : raw.groupName;
  const remark = raw.remark === undefined || raw.remark === null ? '' : raw.remark;

  if (!name) errors.push(`${prefix}缺少连接名称`);
  else if (name.length > 64) errors.push(`${prefix}名称超过 64 个字符`);
  if (!type) errors.push(`${prefix}缺少数据库类型`);
  else if (!DRIVER_TYPES.includes(type)) errors.push(`${prefix}使用了不支持的类型：${type}`);

  if (typeof host !== 'string') errors.push(`${prefix}的主机必须是字符串`);
  if (typeof username !== 'string') errors.push(`${prefix}的用户名必须是字符串`);
  if (typeof database !== 'string') errors.push(`${prefix}的数据库字段必须是字符串`);
  if (typeof groupName !== 'string') errors.push(`${prefix}的分组必须是字符串`);
  if (typeof remark !== 'string') errors.push(`${prefix}的备注必须是字符串`);

  let port = null;
  if (raw.port !== undefined && raw.port !== null && raw.port !== '') {
    port = Number(raw.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`${prefix}的端口必须是 1-65535 之间的整数`);
    }
  }

  const options = raw.options === undefined || raw.options === null ? {} : raw.options;
  if (!isPlainObject(options)) errors.push(`${prefix}的 options 必须是对象`);

  if (raw.password !== undefined && isMasked(raw.password)) {
    errors.push(`${prefix}包含脱敏密码占位符，请使用包含真实密码的导出文件，或删除 password 字段后手动补填`);
  }

  if (errors.length > 0) return { errors };

  return {
    errors: [],
    connection: {
      name,
      type,
      host: host.trim(),
      port,
      username: username.trim(),
      password: raw.password,
      database: database.trim(),
      options,
      groupName: groupName.trim() || null,
      enabled: raw.enabled !== false,
      remark: remark || null,
    },
  };
}

function parseImportFile(file) {
  if (!isPlainObject(file)) {
    throw new ConnectionTransferError('导入内容必须是 JSON 对象');
  }
  if (file.format !== CONNECTION_EXPORT_FORMAT) {
    throw new ConnectionTransferError(`不是 DB-Runbook 连接配置文件（format=${file.format ?? '缺失'}）`);
  }
  if (Number(file.formatVersion) !== CONNECTION_EXPORT_FORMAT_VERSION) {
    throw new ConnectionTransferError(
      `不支持的连接配置格式版本：${file.formatVersion ?? '缺失'}（当前支持 v${CONNECTION_EXPORT_FORMAT_VERSION}）`,
    );
  }
  if (!Array.isArray(file.connections)) {
    throw new ConnectionTransferError('导入文件缺少 connections 数组');
  }
  if (file.connections.length === 0) {
    throw new ConnectionTransferError('导入文件中没有连接配置');
  }
  if (file.connections.length > MAX_IMPORT_CONNECTIONS) {
    throw new ConnectionTransferError(`单次最多导入 ${MAX_IMPORT_CONNECTIONS} 个连接`);
  }

  const errors = [];
  const connections = [];
  const seenNames = new Set();
  file.connections.forEach((raw, index) => {
    const normalized = normalizeConnection(raw, index);
    errors.push(...normalized.errors);
    if (normalized.connection) {
      if (seenNames.has(normalized.connection.name)) {
        errors.push(`第 ${index + 1} 条连接与文件内其它连接重名：${normalized.connection.name}`);
      } else {
        seenNames.add(normalized.connection.name);
        connections.push(normalized.connection);
      }
    }
  });

  if (errors.length > 0) {
    throw new ConnectionTransferError(`导入文件校验失败：${errors.slice(0, 8).join('；')}`, { errors });
  }

  return {
    connections,
    appVersion: String(file.appVersion ?? ''),
    exportedAt: String(file.exportedAt ?? ''),
    passwordIncluded: file.passwordIncluded === true || connections.some((item) => item.password !== undefined),
  };
}

export function createConnectionExport({ includePasswords = false } = {}) {
  const connections = listConnectionConfigs({ includePasswords });
  return {
    format: CONNECTION_EXPORT_FORMAT,
    formatVersion: CONNECTION_EXPORT_FORMAT_VERSION,
    appVersion: config.version,
    exportedAt: new Date().toISOString(),
    passwordIncluded: includePasswords,
    connectionCount: connections.length,
    connections,
  };
}

export function importConnectionFile(file, { strategy = 'skip' } = {}) {
  if (!IMPORT_STRATEGIES.includes(strategy)) {
    throw new ConnectionTransferError(`不支持的同名连接处理策略：${strategy}`);
  }

  const parsed = parseImportFile(file);
  const summary = importConnectionConfigs(parsed.connections, { strategy });
  return {
    summary,
    strategy,
    appVersion: parsed.appVersion,
    exportedAt: parsed.exportedAt,
    passwordIncluded: parsed.passwordIncluded,
  };
}

export default {
  CONNECTION_EXPORT_FORMAT,
  CONNECTION_EXPORT_FORMAT_VERSION,
  IMPORT_STRATEGIES,
  ConnectionTransferError,
  createConnectionExport,
  importConnectionFile,
};

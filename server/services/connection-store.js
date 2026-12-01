/**
 * 数据库连接配置的持久化。
 *
 * 密码存储策略：
 *   - 默认（未配置 RUNBOOK_SECRET）：单个数据库连接密码内部不做混淆
 *   - 但为了让"打开 meta.db 就能看到明文密码"这件事不成立，默认仍做一次可逆处理，
 *     并用 password_enc 标记处理方式：0=明文 1=AES-256-GCM 2=可逆混淆
 *   - 配置 RUNBOOK_SECRET 后使用 AES-256-GCM（密钥由 secret 派生）
 *
 * 对外返回时一律把密码替换成 SECRET_MASK，避免明文出现在接口响应与页面里。
 */
import crypto from 'node:crypto';

import config from '../config.js';
import { all, get, run, transaction } from '../db/meta.js';
import { SECRET_MASK, isMasked } from '../drivers/base.js';
import { isFileBasedType } from '../drivers/index.js';
import { normalizeDataPath, toAbsolutePath } from './script-store.js';

/**
 * 按连接类型处理 database 字段。
 *
 * 只有 SQLite 这类本地文件库的 database 是**文件路径**，需要做
 * "可移植存储 / 还原绝对路径"；MySQL、PostgreSQL 等填的是**库名**，绝不能被当成路径 —
 * 否则 'example_db' 会被解析成 '<项目根>\example_db'，
 * 送到服务端就是 "Access denied ... to database 'd:\...\example_db'"。
 */
function databaseForStorage(connection) {
  if (!isFileBasedType(connection.type)) return connection.database;
  return normalizeDataPath(connection.database);
}

function databaseForDriver(connection) {
  if (!isFileBasedType(connection.type)) return connection.database;
  return toAbsolutePath(connection.database);
}

const ENC_NONE = 0;
const ENC_AES = 1;
const ENC_OBFUSCATE = 2;

const OBFUSCATE_KEY = crypto.createHash('sha256').update('db-runbook-local-obfuscation-v1').digest();

function aesKey() {
  return crypto.createHash('sha256').update(config.secret).digest();
}

function obfuscate(text) {
  const input = Buffer.from(String(text), 'utf8');
  const out = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i += 1) {
    out[i] = input[i] ^ OBFUSCATE_KEY[i % OBFUSCATE_KEY.length];
  }
  return out.toString('base64');
}

function deobfuscate(text) {
  const input = Buffer.from(String(text), 'base64');
  const out = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i += 1) {
    out[i] = input[i] ^ OBFUSCATE_KEY[i % OBFUSCATE_KEY.length];
  }
  return out.toString('utf8');
}

function encryptAes(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString('base64');
}

function decryptAes(payload) {
  const buffer = Buffer.from(String(payload), 'base64');
  const iv = buffer.subarray(0, 12);
  const tag = buffer.subarray(12, 28);
  const data = buffer.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** @returns {{value: string|null, mode: number}} */
export function protectPassword(password) {
  if (password === undefined || password === null || password === '') {
    return { value: null, mode: ENC_NONE };
  }
  if (config.secret) return { value: encryptAes(password), mode: ENC_AES };
  return { value: obfuscate(password), mode: ENC_OBFUSCATE };
}

/** 还原密码；解密失败时返回空串，避免因为密钥变更导致整表不可用 */
export function revealPassword(stored, mode) {
  if (!stored) return '';
  try {
    if (mode === ENC_AES) {
      if (!config.secret) return '';
      return decryptAes(stored);
    }
    if (mode === ENC_OBFUSCATE) return deobfuscate(stored);
    return String(stored);
  } catch {
    return '';
  }
}

function parseOptions(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

/** 行 -> 领域对象（密码已脱敏） */
function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    host: row.host ?? '',
    port: row.port ?? null,
    username: row.username ?? '',
    password: row.password ? SECRET_MASK : '',
    hasPassword: Boolean(row.password),
    database: row.database_name ?? '',
    options: parseOptions(row.options_json),
    groupName: row.group_name ?? '',
    enabled: row.enabled === 1,
    remark: row.remark ?? '',
    status: row.status ?? 'unknown',
    statusMessage: row.status_message ?? '',
    serverVersion: row.server_version ?? null,
    latencyMs: row.latency_ms ?? null,
    lastCheckedAt: row.last_checked_at ?? null,
    lastSuccessAt: row.last_success_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const SELECT_FIELDS = `id, name, type, host, port, username, password, password_enc, database_name,
  options_json, group_name, enabled, remark, status, status_message, server_version, latency_ms,
  last_checked_at, last_success_at, created_at, updated_at`;

export function listConnections() {
  return all(`SELECT ${SELECT_FIELDS} FROM connection ORDER BY group_name IS NULL, group_name, name`).map(toPublic);
}

/**
 * 导出连接配置。与列表接口不同，这里可选择带上解密后的密码，
 * 仅供受本地令牌保护的导入/导出接口使用，不能在普通页面接口中复用。
 */
export function listConnectionConfigs({ includePasswords = true } = {}) {
  return all(`SELECT ${SELECT_FIELDS} FROM connection ORDER BY group_name IS NULL, group_name, name`).map((row) => {
    const item = {
      name: row.name,
      type: row.type,
      host: row.host ?? '',
      port: row.port ?? null,
      username: row.username ?? '',
      database: row.database_name ?? '',
      options: parseOptions(row.options_json),
      groupName: row.group_name ?? '',
      enabled: row.enabled === 1,
      remark: row.remark ?? '',
    };
    if (includePasswords) item.password = revealPassword(row.password, row.password_enc);
    return item;
  });
}

/** 只列出启用的连接（供状态监测轮询使用，避免把密码带出来） */
export function listEnabledForCheck() {
  return all(
    `SELECT id, name, type, status, last_checked_at FROM connection
      WHERE enabled = 1 ORDER BY id`,
  );
}

export function getConnection(id) {
  return toPublic(get(`SELECT ${SELECT_FIELDS} FROM connection WHERE id = ?`, [Number(id)]));
}

export function findByName(name) {
  return toPublic(get(`SELECT ${SELECT_FIELDS} FROM connection WHERE name = ?`, [String(name)]));
}

export function countConnections() {
  return get('SELECT count(*) AS c FROM connection').c;
}

/** 取驱动可直接使用的完整配置（密码已解密），仅内部使用，不得直接返回给前端 */
export function getConnectionWithSecrets(id) {
  const row = get(`SELECT ${SELECT_FIELDS} FROM connection WHERE id = ?`, [Number(id)]);
  if (!row) return null;
  const connection = {
    ...toPublic(row),
    password: revealPassword(row.password, row.password_enc),
  };
  // 交给驱动之前按类型还原 database 字段：
  // 文件型库把 <data>/... 还原成绝对路径；其它类型是库名，必须原样传递
  connection.database = databaseForDriver(connection);
  return connection;
}

/** 把领域对象转换成驱动层需要的 config 结构 */
export function toDriverConfig(connection) {
  return {
    host: connection.host,
    port: connection.port,
    username: connection.username,
    password: connection.password,
    database: connection.database,
    options: connection.options ?? {},
  };
}

export function createConnection(input) {
  const password = protectPassword(input.password);
  const timestamp = now();
  const result = run(
    `INSERT INTO connection
      (name, type, host, port, username, password, password_enc, database_name, options_json,
       group_name, enabled, remark, status, status_message, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      input.name,
      input.type,
      input.host ?? '',
      input.port ?? null,
      input.username ?? '',
      password.value,
      password.mode,
      // 数据目录内的路径存成 <data>/... 形式，数据目录搬迁后连接不失效；
      // 非文件型数据库的库名原样保存
      databaseForStorage({ type: input.type, database: input.database }),
      JSON.stringify(input.options ?? {}),
      input.groupName ?? null,
      input.enabled === false ? 0 : 1,
      input.remark ?? null,
      'unknown',
      null,
      timestamp,
      timestamp,
    ],
  );
  return getConnection(result.lastInsertRowid);
}

/**
 * 更新连接。密码字段传入掩码或空值时表示"不修改密码"。
 */
export function updateConnection(id, input) {
  const current = get(`SELECT password, password_enc FROM connection WHERE id = ?`, [Number(id)]);
  if (!current) return null;

  const { value, mode } = isMasked(input.password) || input.password === undefined || input.password === null
    ? { value: current.password, mode: current.password_enc }
    : protectPassword(input.password);

  run(
    `UPDATE connection SET
       name = ?, type = ?, host = ?, port = ?, username = ?, password = ?, password_enc = ?,
       database_name = ?, options_json = ?, group_name = ?, enabled = ?, remark = ?, updated_at = ?
     WHERE id = ?`,
    [
      input.name,
      input.type,
      input.host ?? '',
      input.port ?? null,
      input.username ?? '',
      value,
      mode,
      // 与 createConnection 一致：文件型库的路径存成可移植形式，库名原样保存
      databaseForStorage({ type: input.type, database: input.database }),
      JSON.stringify(input.options ?? {}),
      input.groupName ?? null,
      input.enabled === false ? 0 : 1,
      input.remark ?? null,
      now(),
      Number(id),
    ],
  );
  return getConnection(id);
}

export function deleteConnection(id) {
  return run('DELETE FROM connection WHERE id = ?', [Number(id)]).changes > 0;
}

/**
 * 写回健康检查结果。
 * 状态取值：online / offline / error / unknown
 */
export function updateConnectionStatus(id, { status, message, serverVersion, latencyMs }) {
  const timestamp = now();
  run(
    `UPDATE connection SET
       status = ?, status_message = ?, server_version = ?, latency_ms = ?, last_checked_at = ?,
       last_success_at = CASE WHEN ? = 'online' THEN ? ELSE last_success_at END
     WHERE id = ?`,
    [
      status,
      message ?? null,
      serverVersion ?? null,
      latencyMs ?? null,
      timestamp,
      status,
      timestamp,
      Number(id),
    ],
  );
  return getConnection(id);
}

/** 把运行状态重置为 unknown（用于删除后重建、导入覆盖或结构变更时） */
export function resetStatus(id) {
  run(
    `UPDATE connection SET
       status = 'unknown', status_message = NULL, server_version = NULL, latency_ms = NULL,
       last_checked_at = NULL, last_success_at = NULL
     WHERE id = ?`,
    [Number(id)],
  );
}

/** 为导入时选择“重命名”策略的连接生成不冲突的名称 */
function nextImportName(baseName) {
  const first = `${baseName} (导入)`;
  if (!findByName(first)) return first;
  let index = 2;
  while (findByName(`${baseName} (导入 ${index})`)) index += 1;
  return `${baseName} (导入 ${index})`;
}

/**
 * 批量导入已经过校验的连接配置。
 * 整批放在一个事务中，任何一条写入失败都会整体回滚。
 */
export function importConnectionConfigs(connections, { strategy = 'skip' } = {}) {
  const summary = { total: connections.length, created: 0, updated: 0, skipped: 0, renamed: 0 };

  transaction(() => {
    for (const connection of connections) {
      const existing = findByName(connection.name);
      if (existing && strategy === 'skip') {
        summary.skipped += 1;
        continue;
      }

      if (existing && strategy === 'overwrite') {
        updateConnection(existing.id, connection);
        resetStatus(existing.id);
        summary.updated += 1;
        continue;
      }

      const name = existing && strategy === 'rename' ? nextImportName(connection.name) : connection.name;
      createConnection({ ...connection, name });
      summary.created += 1;
      if (name !== connection.name) summary.renamed += 1;
    }
  });

  return summary;
}

export const encryptionMode = () => (config.secret ? 'aes-256-gcm' : 'obfuscated');
export const ENCRYPTION = { ENC_NONE, ENC_AES, ENC_OBFUSCATE };

export default {
  listConnections,
  listConnectionConfigs,
  listEnabledForCheck,
  getConnection,
  getConnectionWithSecrets,
  findByName,
  countConnections,
  toDriverConfig,
  createConnection,
  updateConnection,
  deleteConnection,
  updateConnectionStatus,
  resetStatus,
  importConnectionConfigs,
  protectPassword,
  revealPassword,
  encryptionMode,
};

/**
 * 运行时配置。
 *
 * 分层（后者覆盖前者）：
 *   1. 代码内默认值
 *   2. data/config.json（可选，由 pages 或使用者手工维护）
 *   3. 环境变量 RUNBOOK_*（含 .env 文件）
 *   4. 命令行参数（仅 --port / --host，由 server/index.js 处理后 setRuntimeOverride）
 *
 * 项目仅面向本地运行，因此默认 host 固定 127.0.0.1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const projectRoot = path.resolve(HERE, '..');
export const packageJsonPath = path.join(projectRoot, 'package.json');

/** 读取 package.json（不缓存，便于版本热改） */
export function readPackageJson() {
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  } catch {
    return { name: 'db-runbook', version: '0.0.0' };
  }
}

/** 解析 .env（不覆盖已存在的进程环境变量） */
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    const key = text.slice(0, eq).trim();
    let value = text.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.join(projectRoot, '.env'));

const toBool = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(text)) return true;
  if (['0', 'false', 'no', 'off', 'n'].includes(text)) return false;
  return fallback;
};

const toInt = (value, fallback) => {
  const num = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) ? num : fallback;
};

function readJsonIfExists(file) {
  if (!file || !fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) ?? {};
  } catch (err) {
    console.error(`[config] 配置文件解析失败，已忽略：${file} (${err.message})`);
    return {};
  }
}

const dataDir = path.resolve(
  process.env.RUNBOOK_DATA_DIR || path.join(projectRoot, 'data'),
);

const configFile = path.resolve(
  process.env.RUNBOOK_CONFIG_FILE || path.join(dataDir, 'config.json'),
);
const fileConfig = readJsonIfExists(configFile);

/** 深合并：仅一层嵌套，够用且可预测 */
function pick(envKey, filePath, fallback) {
  const envValue = process.env[envKey];
  if (envValue !== undefined && envValue !== '') return envValue;
  let cursor = fileConfig;
  for (const key of filePath.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || !(key in cursor)) {
      cursor = undefined;
      break;
    }
    cursor = cursor[key];
  }
  return cursor === undefined ? fallback : cursor;
}

export const config = {
  projectRoot,
  version: readPackageJson().version,
  appName: readPackageJson().name ?? 'db-runbook',

  host: String(pick('RUNBOOK_HOST', 'server.host', '127.0.0.1')),
  port: toInt(pick('RUNBOOK_PORT', 'server.port', 8787), 8787),

  dataDir,
  configFile,
  metaDbPath: path.join(dataDir, 'meta.db'),
  scriptsDir: path.join(dataDir, 'scripts'),
  logsDir: path.join(dataDir, 'logs'),
  pidFile: path.join(dataDir, 'runbook.pid'),
  localTokenFile: path.join(dataDir, 'local-token'),
  webDistDir: path.join(projectRoot, 'web', 'dist'),

  logLevel: String(pick('RUNBOOK_LOG_LEVEL', 'log.level', 'info')),

  monitor: {
    enabled: toBool(pick('RUNBOOK_MONITOR_ENABLED', 'monitor.enabled', true), true),
    intervalMs: Math.max(5000, toInt(pick('RUNBOOK_MONITOR_INTERVAL_MS', 'monitor.intervalMs', 30000), 30000)),
  },

  job: {
    concurrency: Math.max(1, toInt(pick('RUNBOOK_CONCURRENCY', 'job.concurrency', 1), 1)),
    /** 单条语句超时（毫秒），0 表示不限制 */
    statementTimeoutMs: Math.max(
      0,
      toInt(pick('RUNBOOK_STATEMENT_TIMEOUT_MS', 'job.statementTimeoutMs', 600000), 600000),
    ),
  },

  /** 设置后启用密码加密与写接口 token 校验 */
  secret: (() => {
    const value = pick('RUNBOOK_SECRET', 'security.secret', '');
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  })(),
};

/** 命令行覆盖（--port 8787 / --host 127.0.0.1） */
export function setRuntimeOverride({ port, host } = {}) {
  if (port !== undefined && Number.isFinite(Number(port))) config.port = Number(port);
  if (host) config.host = String(host);
}

/** 确保运行期目录存在 */
export function ensureDataDirs() {
  for (const dir of [config.dataDir, config.scriptsDir, config.logsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export const paths = {
  metaDb: () => config.metaDbPath,
  scripts: () => config.scriptsDir,
  logs: () => config.logsDir,
  pid: () => config.pidFile,
  webDist: () => config.webDistDir,
};

export default config;

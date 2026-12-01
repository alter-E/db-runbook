/**
 * 极简日志器：带时间戳、级别、可选 scope（模块名）。
 * 刻意不引入 pino/winston —— 本地单机工具不需要日志框架。
 */
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const COLORS = { debug: '\x1b[90m', info: '\x1b[36m', warn: '\x1b[33m', error: '\x1b[31m' };
const RESET = '\x1b[0m';

const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

let currentLevel = LEVELS[(process.env.RUNBOOK_LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

/**
 * 文件日志句柄。
 * 后台运行时使用者主要看 data/logs/server.log，因此由服务自己同步写入，
 * 不依赖 stdout 重定向 —— 既保证 UTF-8 编码正确，也保证顺序与即时可见。
 */
let fileHandle = null;

export function enableFileLogging(file) {
  if (!file || fileHandle) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fileHandle = fs.openSync(file, 'a');
  } catch (err) {
    console.error(`[logger] 无法写入日志文件 ${file}：${err.message}`);
    fileHandle = null;
  }
}

export function disableFileLogging() {
  if (fileHandle === null) return;
  try {
    fs.closeSync(fileHandle);
  } catch {
    /* ignore */
  }
  fileHandle = null;
}

const pad = (text, width) => String(text).padEnd(width, ' ');

function emit(level, scope, message, extra) {
  if (LEVELS[level] < currentLevel) return;

  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const tag = useColor ? `${COLORS[level]}${pad(level.toUpperCase(), 5)}${RESET}` : pad(level.toUpperCase(), 5);
  const plainTag = pad(level.toUpperCase(), 5);
  const head = `${ts} ${tag} ${scope ? `[${scope}] ` : ''}`;

  let tail = '';
  if (extra !== undefined) {
    if (extra instanceof Error) {
      tail = ` ${extra.stack || extra.message}`;
    } else if (typeof extra === 'object') {
      try {
        tail = ` ${JSON.stringify(extra)}`;
      } catch {
        tail = ` ${String(extra)}`;
      }
    } else {
      tail = ` ${String(extra)}`;
    }
  }

  const sink = level === 'error' || level === 'warn' ? console.error : console.log;
  sink(`${head}${tail}`);

  if (fileHandle !== null) {
    const plainHead = `${ts} ${plainTag} ${scope ? `[${scope}] ` : ''}`;
    try {
      fs.writeSync(fileHandle, `${plainHead}${message}${tail}\n`);
    } catch {
      /* 文件写入失败不应影响服务运行 */
    }
  }
}

export function createLogger(scope = '') {
  return {
    debug: (msg, extra) => emit('debug', scope, msg, extra),
    info: (msg, extra) => emit('info', scope, msg, extra),
    warn: (msg, extra) => emit('warn', scope, msg, extra),
    error: (msg, extra) => emit('error', scope, msg, extra),
    child: (childScope) => createLogger(scope ? `${scope}:${childScope}` : childScope),
  };
}

export function setLogLevel(level) {
  const next = LEVELS[String(level).toLowerCase()];
  if (next !== undefined) currentLevel = next;
}

export const log = createLogger('app');
export default log;

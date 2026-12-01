/**
 * 本地访问令牌。
 *
 * 用途：本项目只监听 127.0.0.1，但本机上的**任意网页**都能向 localhost 发请求。
 * 因此对所有会改变状态或执行脚本的接口，要求携带令牌，防止浏览器里的
 * 其他页面误打（CSRF/端口扫描类风险）。
 *
 * 令牌落盘在 data/local-token，仅本机可读；CLI 与前端各自读取。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import config from '../config.js';
import { createLogger } from '../util/logger.js';

const logger = createLogger('token');

export const TOKEN_HEADER = 'x-runbook-token';

let cached = null;

/** 当前令牌；不存在则生成并落盘（0600） */
export function getLocalToken() {
  if (cached) return cached;

  const file = config.localTokenFile;
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing.length >= 32) {
        cached = existing;
        return cached;
      }
    }
  } catch (err) {
    logger.warn(`读取令牌文件失败，将重新生成：${err.message}`);
  }

  cached = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${cached}\n`, { encoding: 'utf8', mode: 0o600 });
  logger.info(`已生成本地访问令牌：${file}`);
  return cached;
}

export function tokenFileExists() {
  return fs.existsSync(config.localTokenFile);
}

/** 从请求头或查询参数提取令牌并做恒定时间比较 */
export function tokenMatches(req) {
  const expected = getLocalToken();
  const provided =
    req.get?.(TOKEN_HEADER) ||
    req.headers?.[TOKEN_HEADER] ||
    req.query?.token ||
    '';

  const a = Buffer.from(String(provided));
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** Express 中间件：校验令牌 */
export function requireToken(req, res, next) {
  if (tokenMatches(req)) return next();
  res.status(401).json({
    ok: false,
    error: '缺少或无效的本地访问令牌（请求头 x-runbook-token）。',
    hint: '前端会自动携带；命令行可使用 data/local-token 中的令牌。',
    code: 'INVALID_TOKEN',
  });
  return undefined;
}

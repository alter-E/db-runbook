/**
 * 系统级接口：版本信息、本地令牌下发提示、优雅停止服务。
 *
 * 为什么不靠信号：Windows 上 process.kill(pid, 'SIGTERM'/'SIGINT') 由 libuv 直接
 * 终止进程，**不会**触发 Node 的 'SIGTERM'/'SIGINT' 处理器，导致元数据库收尾、
 * PID 文件清理等优雅退出逻辑被跳过。所以停止动作改由本机 HTTP 接口驱动。
 */
import { Router } from 'express';

import { readPackageJson } from '../config.js';
import { APP_STARTED_AT } from '../runtime.js';
import { TOKEN_HEADER, getLocalToken, requireToken } from '../security/local-token.js';

const pkg = readPackageJson();

/**
 * @param {object} deps
 * @param {(reason: string) => void} deps.onShutdown 请求优雅停止
 */
export function createSystemRouter({ onShutdown } = {}) {
  const router = Router();

  // 会话信息：把本地令牌下发给同源页面。
  // 说明：这是本机单用户工具的取舍 —— 令牌的作用是挡住"其它站点/其它程序"对本服务的
  // 盲发请求，而不是防本机使用者本人。同源页面本来就有权操作本服务，因此下发不降低实际安全性。
  router.get('/session', (req, res) => {
    res.json({
      ok: true,
      service: pkg.name,
      version: pkg.version,
      pid: process.pid,
      startedAt: APP_STARTED_AT,
      tokenRequired: true,
      tokenHeader: TOKEN_HEADER,
      token: getLocalToken(),
      tokenFile: 'data/local-token',
    });
  });

  router.post('/system/shutdown', requireToken, (req, res) => {
    const reason = String(req.body?.reason || 'api').slice(0, 200);
    res.json({
      ok: true,
      graceful: true,
      pid: process.pid,
      message: '服务正在优雅停止：关闭元数据库、清理 PID 文件后退出。',
      reason,
    });

    // 等响应真正发出后再停止，避免客户端看到连接被重置
    res.on('finish', () => {
      setTimeout(() => onShutdown?.(`api:${reason}`), 30);
    });
  });

  return router;
}

export default createSystemRouter;

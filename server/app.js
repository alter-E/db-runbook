/**
 * Express 应用装配。
 * 只负责"把路由与静态资源接起来"，不负责监听端口（见 index.js）。
 */
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

import config from './config.js';
import { createLogger } from './util/logger.js';
import healthRouter from './routes/health.js';
import connectionsRouter from './routes/connections.js';
import scriptsRouter from './routes/scripts.js';
import jobsRouter from './routes/jobs.js';
import queryRouter from './routes/query.js';
import { createSystemRouter } from './routes/system.js';

const logger = createLogger('http');

/**
 * @param {object} [deps]
 * @param {(reason: string, meta?: object) => void} [deps.onShutdown] 优雅停止回调（由 index.js 注入）
 */
export function createApp({ onShutdown } = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: false }));

  // 访问日志：只在非静态资源请求上打印，避免刷屏
  app.use((req, res, next) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      if (!req.path.startsWith('/api')) return;
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      logger.debug(`${req.method} ${req.originalUrl} ${res.statusCode} ${ms.toFixed(1)}ms`);
    });
    next();
  });

  // ---- API ----
  app.use('/api', healthRouter);
  app.use('/api', connectionsRouter);
  app.use('/api', scriptsRouter);
  app.use('/api', jobsRouter);
  app.use('/api', queryRouter);
  app.use('/api', createSystemRouter({ onShutdown }));

  app.use('/api', (req, res) => {
    res.status(404).json({ ok: false, error: `接口不存在：${req.method} ${req.originalUrl}` });
  });

  // ---- 前端静态资源 ----
  const distDir = config.webDistDir;
  const indexFile = path.join(distDir, 'index.html');

  if (fs.existsSync(indexFile)) {
    app.use(express.static(distDir, { index: false }));
    // 单页应用：非 /api 的其余路径统一返回 index.html（hash 路由由前端处理）
    app.get(/^\/(?!api\/).*/, (req, res, next) => {
      res.sendFile(indexFile, (err) => (err ? next(err) : undefined));
    });
  } else {
    // 兜底页：构建产物缺失时也要给出可读的说明，而不是白屏
    app.get('/', (req, res) => {
      res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>DB-Runbook</title>
<style>body{font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;margin:60px auto;max-width:640px;line-height:1.7;color:#222}
code{background:#f4f4f5;padding:2px 6px;border-radius:4px}</style></head>
<body><h2>前端资源尚未构建</h2>
<p>服务本身已正常启动，但没有找到 <code>web/dist/index.html</code>。</p>
<p>请执行以下任一操作：</p>
<ul><li>运行 <code>npm run build</code> 构建前端后刷新本页</li>
<li>或在开发模式下运行 <code>npm run dev</code>（Vite 开发服务器会提供页面）</li></ul>
<p>接口可用性可访问 <a href="/api/health">/api/health</a> 验证。</p>
</body></html>`);
    });
    logger.warn(`未找到前端构建产物：${indexFile}（将返回提示页，接口不受影响）`);
  }

  // ---- 错误处理 ----
  app.use((req, res) => {
    res.status(404).json({ ok: false, error: `资源不存在：${req.method} ${req.originalUrl}` });
  });

  // eslint-disable-next-line no-unused-vars -- Express 靠 4 个参数识别错误中间件
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) logger.error(`请求处理失败 ${req.method} ${req.originalUrl}`, err);
    else logger.warn(`请求被拒绝 ${req.method} ${req.originalUrl}：${err.message}`);
    res.status(status).json({ ok: false, error: err.message || '服务器内部错误' });
  });

  return app;
}

export default createApp;

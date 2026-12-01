/**
 * 服务自身健康检查。M1 起即可用，前端与 CLI 都依赖它判断服务是否就绪。
 */
import { Router } from 'express';

import config, { readPackageJson } from '../config.js';
import { metaStats } from '../db/meta.js';
import { APP_STARTED_AT } from '../runtime.js';

const router = Router();
const pkg = readPackageJson();

router.get('/health', (req, res) => {
  let meta = null;
  let metaError = null;
  try {
    meta = metaStats();
  } catch (err) {
    metaError = err.message;
  }

  res.json({
    ok: metaError === null,
    service: {
      name: pkg.name,
      version: pkg.version,
      pid: process.pid,
      node: process.version,
      startedAt: APP_STARTED_AT,
      uptimeSeconds: Math.round(process.uptime()),
      host: config.host,
      port: config.port,
    },
    meta,
    metaError,
    time: new Date().toISOString(),
  });
});

export default router;

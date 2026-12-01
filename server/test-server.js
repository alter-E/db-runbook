#!/usr/bin/env node
/**
 * 仅用于测试的启动入口：与 server/index.js 相同的装配方式，
 * 但不注册信号处理器，也不强制 process.exit，便于在测试进程内观察优雅停止行为。
 *
 * 端口通过 RUNBOOK_PORT 或 --port 指定，避免占用默认端口。
 */
import { createApp } from './app.js';
import config, { ensureDataDirs } from './config.js';
import { closeMetaDb, openMetaDb } from './db/meta.js';
import { createShutdown } from './index.js';
import { getLocalToken } from './security/local-token.js';
import { createLogger, enableFileLogging } from './util/logger.js';

const logger = createLogger('test-server');

ensureDataDirs();
if (process.env.RUNBOOK_LOG_FILE) enableFileLogging(process.env.RUNBOOK_LOG_FILE);
openMetaDb();
getLocalToken();

let server;
const app = createApp({
  onShutdown: (reason) => {
    logger.info(`测试实例收到停止请求：${reason}`);
    void createShutdown({ server, logger })('api');
  },
});

// 注意：这里**不写 PID 文件**。
// 测试实例与其它实例可能共用数据目录，如果测试实例也去写/删 PID 文件，
// 它退出时会把正在服务的实例的 PID 文件一并删掉，
// 使那个实例变成"无法被 npm run stop 停止"的孤儿进程（已实际踩过这个坑）。
server = app.listen(config.port, config.host, () => {
  console.log(`TEST_SERVER_READY http://${config.host}:${config.port} pid=${process.pid} dataDir=${config.dataDir}`);
});

export { app, server, closeMetaDb };

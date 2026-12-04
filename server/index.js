#!/usr/bin/env node
/**
 * 服务入口。
 *
 * 职责：加载配置 -> 初始化元数据库 -> 启动 HTTP 服务 -> 注册优雅退出。
 * 监听地址默认 127.0.0.1（本地工具，不对外网暴露）。
 */
import { createApp } from './app.js';
import config, { ensureDataDirs, setRuntimeOverride } from './config.js';
import { closeMetaDb, openMetaDb } from './db/meta.js';
import { shutdownEngine } from './core/job-engine.js';
import { markInterruptedJobs } from './services/job-store.js';
import { APP_STARTED_AT } from './runtime.js';
import { getLocalToken } from './security/local-token.js';
import { startMonitor, stopMonitor } from './services/connection-monitor.js';
import { createLogger, disableFileLogging, enableFileLogging } from './util/logger.js';
import { removePidFile, writePidFile } from './util/daemon.js';

const logger = createLogger('server');

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') options.port = argv[++i];
    else if (arg.startsWith('--port=')) options.port = arg.slice(7);
    else if (arg === '--host') options.host = argv[++i];
    else if (arg.startsWith('--host=')) options.host = arg.slice(6);
  }
  return options;
}

let shuttingDown = false;

/**
 * 优雅停止：停止接收新请求 -> 关闭元数据库 -> 清理 PID 文件 -> 退出。
 *
 * 触发途径：
 *   1. POST /api/system/shutdown（推荐，Windows 上也可靠）
 *   2. SIGINT/SIGTERM 处理器（Linux/macOS 的 Ctrl+C 与 kill 有效；
 *      Windows 上 process.kill 不会触发 JS 处理器，故仅作兜底）
 */
export function createShutdown({ server, logger: loggerRef }) {
  return async function shutdown(reason = 'unknown') {
    if (shuttingDown) return;
    shuttingDown = true;
    loggerRef.info(`开始优雅停止（来源：${reason}）…`);

    // 停止接收新连接；桌面模式由 WebView2 持有 keep-alive，快速释放即可退出。
    const closeTimeoutMs = process.env.RUNBOOK_DESKTOP === '1' ? 1000 : 5000;
    const forceTimer = setTimeout(() => {
      loggerRef.warn('仍有连接未释放，强制断开');
      server.closeAllConnections?.();
    }, closeTimeoutMs);
    forceTimer.unref?.();

    await new Promise((resolve) => server.close(() => resolve()));

    stopMonitor();

    // 先中止在跑的任务，让它们有机会把状态与日志落库，再关数据库
    try {
      await shutdownEngine();
    } catch (err) {
      loggerRef.warn(`中止执行中的任务时出错：${err.message}`);
    }

    try {
      closeMetaDb();
    } catch (err) {
      loggerRef.warn(`关闭元数据库时出错：${err.message}`);
    }

    removePidFile();
    loggerRef.info('服务已停止');
    disableFileLogging();
    process.exit(0);
  };
}

function registerSignalHandlers(shutdown, loggerRef) {
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    loggerRef.error('未捕获异常，服务即将退出', err);
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    loggerRef.error('未处理的 Promise 拒绝', reason instanceof Error ? reason : String(reason));
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  setRuntimeOverride(options);

  ensureDataDirs();

  // 后台运行时由本进程直接写日志文件，保证 UTF-8 与顺序
  if (process.env.RUNBOOK_LOG_FILE) enableFileLogging(process.env.RUNBOOK_LOG_FILE);

  openMetaDb();

  // 上次进程被强杀时会把任务留在 running，这里统一纠正为 interrupted
  const interrupted = markInterruptedJobs();
  if (interrupted.length > 0) {
    logger.warn(`发现 ${interrupted.length} 个上次未正常结束的任务，已标记为「已中断」：${interrupted.join(', ')}`);
  }

  const shutdownRef = { fn: null, reason: null };
  const app = createApp({
    onShutdown: (reason) => {
      if (shutdownRef.fn) void shutdownRef.fn(shutdownRef.reason ?? reason);
    },
  });

  const server = app.listen(config.port, config.host);

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`端口 ${config.port} 已被占用，服务无法启动。`);
      logger.error('处理方式：npm run stop 停止已有实例，或 npm start -- --port 8790 换端口启动。');
    } else if (err.code === 'EACCES') {
      logger.error(`没有权限监听 ${config.host}:${config.port}。`);
    } else {
      logger.error('HTTP 服务启动失败', err);
    }
    process.exit(1);
  });

  await new Promise((resolve) => server.once('listening', resolve));

  try {
    writePidFile(process.pid);
  } catch (err) {
    logger.error(`无法写入 PID 文件：${err.message}`);
    server.close();
    process.exit(1);
  }

  // 启动即确保令牌存在，CLI 的停止命令需要直接读取该文件
  getLocalToken();

  const shutdown = createShutdown({ server, logger });
  shutdownRef.fn = shutdown;
  registerSignalHandlers(shutdown, logger);

  startMonitor();

  const url = `http://${config.host}:${config.port}`;
  logger.info(`DB-Runbook v${config.version} 已启动`);
  logger.info(`  访问地址：${url}`);
  logger.info(`  PID     ：${process.pid}（${config.pidFile}）`);
  logger.info(`  数据目录：${config.dataDir}`);
  logger.info(`  启动时间：${APP_STARTED_AT}`);
  if (process.env.RUNBOOK_DAEMON === '1') {
    logger.info('  运行模式：后台（npm run stop 停止）');
  } else {
    logger.info('  运行模式：前台（推荐 npm run stop 停止；Ctrl+C 在 Windows 上为强制退出）');
  }
}

main().catch((err) => {
  logger.error('服务启动失败', err);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * 服务自身的启停命令行。
 *
 *   node server/cli.js start [-d] [--port 8787] [--host 127.0.0.1]
 *   node server/cli.js stop
 *   node server/cli.js status
 *   node server/cli.js restart [-d]
 *
 * npm 脚本：npm start（前台） / npm run start:bg（后台） / npm run stop / npm run status / npm run restart
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import config from './config.js';
import {
  getStatus,
  isProcessAlive,
  probeService,
  removePidFile,
  serviceLogFile,
  sleep,
  stopService,
} from './util/daemon.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, 'index.js');
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning'];

function parseArgs(argv) {
  const options = { command: argv[0] || 'status', daemon: false, force: false, port: null, host: null };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-d' || arg === '--daemon') options.daemon = true;
    else if (arg === '--force' || arg === '-f') options.force = true;
    else if (arg === '--port') options.port = argv[++i];
    else if (arg.startsWith('--port=')) options.port = arg.slice(7);
    else if (arg === '--host') options.host = argv[++i];
    else if (arg.startsWith('--host=')) options.host = arg.slice(7);
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

function printHelp() {
  console.log(`DB-Runbook 服务管理

用法：node server/cli.js <命令> [选项]

命令：
  start        前台启动（等价于 npm start）
  start -d     后台启动（等价于 npm run start:bg），日志写入 data/logs/
  stop         停止服务
  status       查看运行状态
  restart -d   重启服务

选项：
  -d, --daemon   后台运行
  --port <端口>  覆盖监听端口（默认 ${config.port}）
  --host <地址>  覆盖监听地址（默认 ${config.host}）
  -f, --force    端口/实例冲突时强制继续
`);
}

async function waitForReady(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeService();
    if (probe.up) return probe.body;
    await sleep(200);
  }
  return null;
}

async function cmdStart(options) {
  // 已有实例在跑则直接退出，避免两个进程同时写元数据库
  const running = await getStatus();
  if (running.serviceUp) {
    const pidText = running.service?.pid ?? running.pid ?? '未知';
    console.log(`服务已在运行：${running.url}（PID ${pidText}）`);
    console.log('如需重启请执行：npm run restart');
    return 0;
  }
  if (running.stalePidFile && !options.force) {
    console.log(`发现残留 PID 文件（进程 ${running.pid} 已不存在），已自动清理。`);
    removePidFile();
  }

  const args = [...NODE_FLAGS, ENTRY];
  if (options.port) args.push('--port', String(options.port));
  if (options.host) args.push('--host', String(options.host));

  if (!options.daemon) {
    // 前台：直接接管当前终端，输出保持彩色
    const child = spawn(process.execPath, args, { cwd: config.projectRoot, stdio: 'inherit' });
    const code = await new Promise((resolve) => child.on('exit', (c) => resolve(c ?? 0)));
    return code;
  }

  // 后台：脱离父进程；日志由服务进程自己写入（UTF-8、顺序可靠）
  fs.mkdirSync(config.logsDir, { recursive: true });
  const logFile = serviceLogFile();

  const child = spawn(process.execPath, args, {
    cwd: config.projectRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, RUNBOOK_DAEMON: '1', RUNBOOK_LOG_FILE: logFile },
  });
  child.unref();

  const ready = await waitForReady();
  if (!ready) {
    console.error(`后台启动失败：${config.host}:${config.port} 在 20 秒内未就绪。`);
    console.error(`请查看日志：${logFile}`);
    if (isProcessAlive(child.pid)) {
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    return 1;
  }

  console.log('服务已后台启动');
  console.log(`  地址   ：http://${config.host}:${config.port}`);
  console.log(`  PID    ：${ready.service?.pid ?? child.pid}`);
  console.log(`  日志   ：${logFile}`);
  console.log(`  停止   ：npm run stop`);
  return 0;
}

async function cmdStop() {
  const result = await stopService();
  if (result.stopped) {
    const how =
      result.method === 'graceful'
        ? '优雅停止'
        : result.method === 'force'
          ? '强制终止'
          : '信号停止';
    console.log(`服务已停止（PID ${result.pid}，方式：${how}）`);
    if (result.note) console.log(`  说明：${result.note}`);
    return 0;
  }
  console.log(`未停止任何进程：${result.reason}`);
  if (result.hint) console.log(`  提示：${result.hint}`);
  return 0;
}

async function cmdStatus() {
  const status = await getStatus();
  const pid = status.service?.pid ?? status.pid;

  if (status.serviceUp) {
    console.log('状态    ：运行中');
    console.log(`地址    ：${status.url}`);
    console.log(`PID     ：${pid}`);
    if (status.service) {
      console.log(`版本    ：v${status.service.version}（${status.service.node}）`);
      console.log(`已运行  ：${status.service.uptimeSeconds} 秒`);
    }
  } else if (status.pidAlive) {
    console.log('状态    ：进程存在但接口无响应（可能正在启动或已卡死）');
    console.log(`PID     ：${status.pid}`);
    console.log(`地址    ：${status.url}`);
  } else {
    console.log('状态    ：未运行');
    console.log(`地址    ：${status.url}（未监听）`);
    if (status.stalePidFile) console.log(`提示    ：残留 PID 文件（${status.pid}），执行 npm start 会自动清理`);
  }
  console.log(`PID 文件：${status.pidFile}`);
  return 0;
}

async function cmdRestart(options) {
  const status = await getStatus();
  if (status.serviceUp || status.pidAlive) {
    const target = status.service?.pid ?? status.pid;
    const result = await stopService();
    if (!result.stopped) {
      console.error(`重启中止：旧实例（PID ${target}）未能停止 —— ${result.reason}`);
      if (result.hint) console.error(`  提示：${result.hint}`);
      return 1;
    }
    console.log(`已停止旧实例（PID ${result.pid}，方式：${result.method === 'graceful' ? '优雅停止' : result.method}）`);
  } else {
    console.log('当前没有运行中的实例，直接启动。');
  }

  // 等待端口真正释放，否则新实例会以 EADDRINUSE 失败
  const deadline = Date.now() + 5000;
  let released = false;
  while (Date.now() < deadline) {
    const probe = await probeService({ timeoutMs: 500 });
    if (!probe.up) {
      released = true;
      break;
    }
    await sleep(150);
  }
  if (!released) {
    console.error('重启中止：旧实例端口仍未释放，新实例无法监听。');
    return 1;
  }

  return cmdStart({ ...options, daemon: true });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  switch (options.command) {
    case 'start':
      return cmdStart(options);
    case 'stop':
      return cmdStop();
    case 'status':
      return cmdStatus();
    case 'restart':
      return cmdRestart(options);
    default:
      console.error(`未知命令：${options.command}\n`);
      printHelp();
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`命令执行失败：${err.stack || err.message}`);
    process.exit(1);
  });

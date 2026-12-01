#!/usr/bin/env node
/**
 * 一键启动。
 *
 * 把"启动前该确认的事"全部自动处理掉，让使用者只需双击 start.bat（或 start.vbs 静默启动）：
 *   1. 检查 Node 版本是否满足要求
 *   2. 依赖未装则自动 npm install（前端产物缺失时一并构建）
 *   3. 服务已在运行则直接打开页面，不重复启动
 *   4. 后台启动并等待健康检查通过
 *   5. 自动打开浏览器
 *
 * 每一项失败都给出可操作的中文提示，而不是把栈丢给使用者。
 *
 * 用法：
 *   node scripts/start.mjs                 后台启动 + 打开浏览器
 *   node scripts/start.mjs --no-browser    不打开浏览器
 *   node scripts/start.mjs --foreground    前台运行（Ctrl+C 停止，输出更详细）
 *   node scripts/start.mjs --port 8790     指定端口
 *   node scripts/start.mjs --force-install 强制重装依赖
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- 输出 ----------
const useColor = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const c = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const bold = (t) => c('1', t);
const dim = (t) => c('90', t);
const green = (t) => c('32', t);
const yellow = (t) => c('33', t);
const red = (t) => c('31', t);

const log = (msg = '') => console.log(msg);
const ok = (msg) => log(`  ${green('✓')} ${msg}`);
const warn = (msg) => log(`  ${yellow('!')} ${msg}`);
const bad = (msg) => log(`  ${red('✗')} ${msg}`);
const step = (n, total, msg) => log(`\n${bold(`[${n}/${total}]`)} ${bold(msg)}`);

/**
 * 出错时给出可操作提示。
 * 注意：不在这里尝试"按回车关闭" —— 双击 .bat 运行时窗口的暂停由 bat 负责
 * （脚本内无法可靠地读取父进程的 stdin）。
 */
function fail(message, hint) {
  log('');
  bad(message);
  if (hint) log(`    ${hint}`);
  log('');
  process.exit(1);
}

// ---------- 参数 ----------
function parseArgs(argv) {
  const options = { browser: true, foreground: false, port: null, forceInstall: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-browser') options.browser = false;
    else if (arg === '--foreground' || arg === '-f') options.foreground = true;
    else if (arg === '--port') options.port = argv[++i];
    else if (arg.startsWith('--port=')) options.port = arg.slice(7);
    else if (arg === '--force-install') options.forceInstall = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const TOTAL_STEPS = 4;

if (options.help) {
  log(`${bold('DB-Runbook 一键启动')}

  node scripts/start.mjs [选项]

  --no-browser     启动后不自动打开浏览器
  --foreground     前台运行（Ctrl+C 停止；默认后台运行）
  --port <端口>    指定监听端口（默认读 .env 或 8787）
  --force-install  强制重新安装依赖
`);
  process.exit(0);
}

log(bold('\n DB-Runbook 数据库升级脚本管理平台'));
log(dim(` 项目目录：${projectRoot}`));

// ---------- 步骤 1：Node 版本 ----------
step(1, TOTAL_STEPS, '检查运行环境');

const MIN_NODE = [22, 5, 0];
const current = process.versions.node.split('.').map(Number);
const versionOk =
  current[0] > MIN_NODE[0] ||
  (current[0] === MIN_NODE[0] &&
    (current[1] > MIN_NODE[1] || (current[1] === MIN_NODE[1] && current[2] >= MIN_NODE[2])));

if (!versionOk) {
  fail(
    `Node.js 版本过低：当前 v${process.versions.node}，需要 v${MIN_NODE.join('.')} 及以上`,
    '请到 https://nodejs.org 下载 LTS 版本安装后重试',
  );
}
ok(`Node.js v${process.versions.node}`);

// 读取 .env 里的端口（如果存在），仅用于展示与健康检查
let configuredPort = 8787;
const envFile = path.join(projectRoot, '.env');
if (fs.existsSync(envFile)) {
  const match = fs.readFileSync(envFile, 'utf8').match(/^\s*RUNBOOK_PORT\s*=\s*(\d+)/m);
  if (match) configuredPort = Number(match[1]);
  const dataDirMatch = fs.readFileSync(envFile, 'utf8').match(/^\s*RUNBOOK_DATA_DIR\s*=\s*(.+)$/m);
  if (dataDirMatch) ok(`数据目录：${dataDirMatch[1].trim()}（来自 .env）`);
}
const port = options.port ? Number(options.port) : configuredPort;
const baseUrl = `http://127.0.0.1:${port}`;
ok(`监听端口：${port}`);

// ---------- 步骤 2：依赖与前端产物 ----------
step(2, TOTAL_STEPS, '检查依赖与前端资源');

const nodeModules = path.join(projectRoot, 'node_modules');
const expressEntry = path.join(nodeModules, 'express', 'package.json');
const webIndex = path.join(projectRoot, 'web', 'dist', 'index.html');

const needInstall = options.forceInstall || !fs.existsSync(expressEntry);
if (needInstall) {
  warn(options.forceInstall ? '按要求强制重新安装依赖' : '依赖未安装，开始安装（首次约需 1-2 分钟）');
  // 启动服务只依赖生产包；前端产物已随发布包提供，避免 Lite 用户下载 Electron/Vite 等开发依赖。
  const result = spawnSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd: projectRoot,
    stdio: 'inherit',
    shell: true,
  });
  if (result.status !== 0) {
    fail('依赖安装失败', '可手动执行 npm install --omit=dev 查看完整错误；若为网络问题，可尝试 npm config set registry https://registry.npmmirror.com');
  }
  ok('依赖安装完成');
} else {
  ok('依赖已就绪');
}

if (fs.existsSync(webIndex)) {
  ok('前端资源已就绪');
} else {
  warn('未找到前端构建产物，开始构建…');
  const result = spawnSync(process.execPath, [path.join(projectRoot, 'scripts', 'build-web.mjs')], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
  if (result.status !== 0 || !fs.existsSync(webIndex)) {
    fail('前端构建失败', '可手动执行 npm run build 查看完整错误');
  }
  ok('前端资源构建完成');
}

// ---------- 步骤 3：服务是否已在运行 ----------
step(3, TOTAL_STEPS, '检查服务状态');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probe(timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
    return true;
  } catch {
    return false;
  }
}

const already = await probe();
if (already) {
  ok(`服务已在运行（PID ${already.service?.pid}）`);
  log(`\n${green(bold('就绪'))}  访问地址：${bold(baseUrl)}`);
  if (options.browser) {
    log(dim('  正在打开浏览器…'));
    log(openBrowser(baseUrl) ? dim('  已调用系统默认浏览器') : `  ${yellow('未能自动打开，请手动访问上面的地址')}`);
  }
  process.exit(0);
}
ok('服务未运行，准备启动');

// ---------- 步骤 4：启动 ----------
step(4, TOTAL_STEPS, options.foreground ? '前台启动（Ctrl+C 停止）' : '后台启动');

const nodeFlags = ['--disable-warning=ExperimentalWarning'];
const cliArgs = [path.join(projectRoot, 'server', 'cli.js'), 'start'];
if (options.port) cliArgs.push('--port', String(options.port));
if (!options.foreground) cliArgs.push('-d');

if (options.foreground) {
  log(dim('  日志会实时输出，按 Ctrl+C 停止服务\n'));
  const child = spawn(process.execPath, [...nodeFlags, ...cliArgs], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
  const code = await new Promise((resolve) => child.on('exit', (value) => resolve(value ?? 0)));
  process.exit(code);
}

const child = spawn(process.execPath, [...nodeFlags, ...cliArgs], {
  cwd: projectRoot,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (d) => (output += d.toString()));
child.stderr.on('data', (d) => (output += d.toString()));

const childExit = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve('timeout'), 90000);
  child.on('exit', (code) => {
    clearTimeout(timer);
    resolve(code ?? 0);
  });
});

const health = await probe(3000);

if (!health) {
  log('');
  bad('服务启动失败');
  if (output.trim()) {
    log(dim('--- 启动输出 ---'));
    log(output.trim());
    log(dim('----------------'));
  }
  fail(
    '未能通过健康检查',
    '可执行 npm run status 查看状态；若端口被占用，可用 --port 8790 换个端口，或 npm run stop 停止已有实例。',
  );
}

if (childExit !== 'timeout' && childExit !== 0) {
  warn(`启动进程退出码为 ${childExit}，但服务已可用，继续。`);
}

const dataDir = health.meta?.path ? path.dirname(health.meta.path) : null;
ok(`服务已启动（PID ${health.service?.pid}）`);
if (dataDir) {
  log(dim(`  数据目录：${dataDir}`));
  log(dim(`  日志文件：${path.join(dataDir, 'logs', 'server.log')}`));
}

log(`\n${green(bold('就绪'))}  访问地址：${bold(baseUrl)}`);
log(dim('  停止服务：npm run stop    （双击 stop.bat 也可以）'));

if (options.browser) {
  await sleep(400);
  log(openBrowser(baseUrl) ? dim('\n  已调用系统默认浏览器打开页面') : `\n  ${yellow('未能自动打开浏览器，请手动访问上面的地址')}`);
}

log('');
process.exit(0);

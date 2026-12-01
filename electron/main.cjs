/**
 * DB-Runbook Electron 主进程。
 *
 * 设计要点：
 *   - 浏览器窗口只加载 127.0.0.1 上的现有 Vue 页面
 *   - Express 后端作为 Electron 的 Node 子进程启动，端口随机分配
 *   - 关闭应用时先调用现有优雅停止接口，确保任务与元数据库正常收尾
 */
const { app, BrowserWindow, dialog, Menu, session, shell } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const APP_ID = 'com.db-runbook.desktop';
const SMOKE_TEST = process.argv.includes('--smoke-test');
const APP_ROOT = path.resolve(__dirname, '..');

// 仅供自动化验证和高级部署覆盖 Electron 的 userData 根目录；
// 正常使用时数据仍在系统用户目录下，不随程序所在目录变化。
const userDataOverride = String(process.env.RUNBOOK_DESKTOP_USER_DATA_DIR ?? '').trim();
if (userDataOverride) app.setPath('userData', path.resolve(userDataOverride));

let mainWindow = null;
let backend = null;
let backendUrl = null;
let backendExit = null;
let backendLogFile = null;
let desktopLog = null;
let quitting = false;
let shutdownStarted = false;

app.setAppUserModelId(APP_ID);

function writeLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    desktopLog?.write(`${line}\n`);
  } catch {
    /* ignore */
  }
}

function readDotEnvValue(key) {
  const file = path.join(APP_ROOT, '.env');
  if (!fs.existsSync(file)) return '';
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const match = text.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'm'));
    if (!match) return '';
    return match[1].trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  } catch {
    return '';
  }
}

function resolveDataDir() {
  const configured = String(process.env.RUNBOOK_DATA_DIR ?? '').trim();
  if (configured) return path.resolve(configured);

  const forceUserData = process.env.RUNBOOK_DESKTOP_FORCE_USER_DATA === '1';
  if (!app.isPackaged && !forceUserData) {
    const fromEnvFile = readDotEnvValue('RUNBOOK_DATA_DIR');
    if (fromEnvFile) return path.resolve(APP_ROOT, fromEnvFile);
  }

  // 安装版与便携版默认都使用用户数据目录。这样升级、替换 EXE 或切换
  // 便携包位置时仍会继续使用同一份元数据库、脚本和日志。
  return path.join(app.getPath('userData'), 'data');
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function assertDataDirAvailable(dataDir) {
  const pidFile = path.join(dataDir, 'runbook.pid');
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (pidIsAlive(pid) && pid !== process.pid) {
    throw new Error(
      `数据目录正在被另一个 DB-Runbook 进程使用（PID ${pid}）：${dataDir}\n` +
        '请先停止已有服务，或通过 RUNBOOK_DATA_DIR 指定另一个数据目录。',
    );
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function waitForHealth(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (backendExit) {
      throw new Error(`本地服务启动失败（退出码 ${backendExit.code ?? backendExit.signal ?? '未知'}）`);
    }
    try {
      const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const body = await response.json();
        if (body?.ok) return body;
      }
    } catch {
      /* 服务可能仍在启动 */
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error(`本地服务在 ${Math.round(timeoutMs / 1000)} 秒内未就绪`);
}

async function startBackend() {
  const dataDir = resolveDataDir();
  assertDataDirAvailable(dataDir);

  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  desktopLog = fs.createWriteStream(path.join(logsDir, 'desktop.log'), { flags: 'a' });
  desktopLog.on('error', () => {});

  backendLogFile = path.join(logsDir, 'desktop-server.log');
  const port = await findFreePort();
  backendUrl = `http://127.0.0.1:${port}`;
  backendExit = null;

  const serverEntry = path.join(APP_ROOT, 'server', 'index.js');
  if (!fs.existsSync(serverEntry)) throw new Error(`后端入口不存在：${serverEntry}`);

  writeLog(`启动本地服务：${backendUrl}`);
  writeLog(`数据目录：${dataDir}`);

  backend = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverEntry], {
    cwd: APP_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      RUNBOOK_DESKTOP: '1',
      RUNBOOK_HOST: '127.0.0.1',
      RUNBOOK_PORT: String(port),
      RUNBOOK_DATA_DIR: dataDir,
      RUNBOOK_LOG_FILE: backendLogFile,
    },
  });

  backend.stdout?.on('data', (chunk) => writeLog(`[server] ${String(chunk).trimEnd()}`));
  backend.stderr?.on('data', (chunk) => writeLog(`[server:err] ${String(chunk).trimEnd()}`));
  backend.once('error', (err) => {
    backendExit = { error: err.message };
    writeLog(`本地服务进程错误：${err.message}`);
  });
  backend.once('exit', (code, signal) => {
    backendExit = { code, signal };
    writeLog(`本地服务已退出（code=${code ?? '-'}, signal=${signal ?? '-'}）`);
  });

  const health = await waitForHealth(backendUrl);
  writeLog(`本地服务就绪：v${health.service?.version ?? '?'} PID ${health.service?.pid ?? '?'}`);
  return { dataDir, url: backendUrl };
}

async function getRunningJobCount() {
  if (!backendUrl) return 0;
  try {
    const response = await fetch(`${backendUrl}/api/jobs`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return 0;
    const body = await response.json();
    return (body.data ?? []).filter((job) => job.running || job.status === 'running').length;
  } catch {
    return 0;
  }
}

async function confirmClose() {
  if (SMOKE_TEST) return true;
  const runningJobs = await getRunningJobCount();
  if (runningJobs === 0) return true;
  const result = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning',
    title: '确认退出',
    message: `还有 ${runningJobs} 个升级任务正在执行`,
    detail: '退出会停止本地服务并中断正在执行的任务。确定继续退出吗？',
    buttons: ['取消', '停止任务并退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return result === 1;
}

async function stopBackend() {
  const child = backend;
  if (!child) return;

  const url = backendUrl;
  if (url && child.exitCode === null) {
    try {
      const sessionBody = await fetch(`${url}/api/session`, { signal: AbortSignal.timeout(1500) }).then((r) => r.json());
      const token = sessionBody?.token ?? '';
      if (token) {
        await fetch(`${url}/api/system/shutdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-runbook-token': token },
          body: '{}',
          signal: AbortSignal.timeout(3000),
        }).catch(() => {});
      }
    } catch {
      /* 走强制终止兜底 */
    }
  }

  const exited = await waitForChildExit(child, 10000);
  if (!exited) {
    writeLog('本地服务未在 10 秒内退出，执行强制终止');
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await waitForChildExit(child, 3000);
  }

  backend = null;
  backendUrl = null;
}

async function beginQuit() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  quitting = true;
  writeLog('应用正在退出');
  await stopBackend();
  try {
    desktopLog?.end();
  } catch {
    /* ignore */
  }
  app.quit();
}

function createWindow(url) {
  const iconFile = path.join(APP_ROOT, 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    show: false,
    backgroundColor: '#f5f6f8',
    title: 'DB-Runbook',
    autoHideMenuBar: true,
    icon: fs.existsSync(iconFile) ? iconFile : undefined,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith(url)) {
      void mainWindow?.loadURL(target);
    } else if (/^https?:\/\//i.test(target)) {
      void shell.openExternal(target);
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (!target.startsWith(url)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(target)) void shell.openExternal(target);
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  mainWindow.once('ready-to-show', () => {
    if (!SMOKE_TEST) mainWindow?.show();
  });
  mainWindow.webContents.once('did-finish-load', async () => {
    if (!SMOKE_TEST) return;
    try {
      const title = await mainWindow.webContents.executeJavaScript('document.title');
      const okLine = `DESKTOP_SMOKE_OK ${url}`;
      const titleLine = `DESKTOP_SMOKE_TITLE ${title}`;
      console.log(okLine);
      console.log(titleLine);
      writeLog(okLine);
      writeLog(titleLine);
    } catch (err) {
      console.error(`DESKTOP_SMOKE_FAIL ${err.message}`);
      writeLog(`DESKTOP_SMOKE_FAIL ${err.message}`);
      process.exitCode = 1;
    } finally {
      void beginQuit();
    }
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    writeLog(`页面加载失败：${code} ${description}`);
    if (!quitting) {
      dialog.showErrorBox('DB-Runbook 启动失败', `无法加载本地页面：${description}`);
      void beginQuit();
    }
  });

  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    void confirmClose().then((allowed) => {
      if (allowed) void beginQuit();
    });
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(url).catch((err) => writeLog(`loadURL 失败：${err.message}`));
}

async function startDesktop() {
  try {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    Menu.setApplicationMenu(null);
    const runtime = await startBackend();
    createWindow(runtime.url);
  } catch (err) {
    writeLog(`应用启动失败：${err.stack || err.message}`);
    dialog.showErrorBox(
      'DB-Runbook 启动失败',
      `${err.message}\n\n日志：${backendLogFile ?? path.join(resolveDataDir(), 'logs', 'desktop.log')}`,
    );
    process.exitCode = 1;
    await beginQuit();
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.on('window-all-closed', () => {
    if (!quitting) void beginQuit();
  });

  app.on('before-quit', (event) => {
    if (!quitting && backend) {
      event.preventDefault();
      void beginQuit();
    }
  });

  app.whenReady().then(startDesktop);
}

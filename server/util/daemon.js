/**
 * 进程与 PID 文件工具：服务自身启停（npm start / stop / status / restart）共用。
 * 跨平台：Windows 上 SIGTERM 由 libuv 直接终止进程，POSIX 上是正常信号。
 */
import fs from 'node:fs';
import path from 'node:path';

import config from '../config.js';

export function readPidFile() {
  const file = config.pidFile;
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8').trim();
  const pid = Number.parseInt(raw, 10);
  if (!Number.isFinite(pid) || pid <= 0) return null;
  return pid;
}

export function writePidFile(pid = process.pid) {
  fs.mkdirSync(config.dataDir, { recursive: true });

  // 防覆盖保护：如果 PID 文件已被另一个存活进程占用，拒绝覆盖。
  // 否则后启动的实例会把正在服务的实例"顶掉"，导致 PID 文件指向错误的进程
  // （测试实例与正式服务共用数据目录时特别容易踩到）。
  const existing = readPidFile();
  if (existing !== null && existing !== pid && isProcessAlive(existing)) {
    const error = new Error(
      `PID 文件已被存活进程 ${existing} 占用，拒绝写入（本进程 ${pid}）。` +
        `如确认该进程已无意义，请删除 ${config.pidFile} 后重试。`,
    );
    error.code = 'PID_FILE_BUSY';
    throw error;
  }

  fs.writeFileSync(
    config.pidFile,
    `${pid}\n${new Date().toISOString()}\n${config.host}:${config.port}\n`,
    'utf8',
  );
}

export function removePidFile() {
  try {
    fs.unlinkSync(config.pidFile);
  } catch {
    /* 文件不存在时忽略 */
  }
}

/**
 * 判断进程是否存在。
 * Windows 上 process.kill(pid, 0) 对无权限的进程会抛 EPERM，此时进程其实存在。
 */
export function isProcessAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 服务日志文件路径（后台模式由服务进程自己写入） */
export const serviceLogFile = () => path.join(config.logsDir, 'server.log');

/** 探测服务是否响应（默认要求 /api/health 返回 200） */
export async function probeService({ timeoutMs = 1500 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${config.host}:${config.port}/api/health`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return { up: false, status: res.status };
    const body = await res.json().catch(() => null);
    return { up: true, status: res.status, body };
  } catch (err) {
    return { up: false, error: err.name === 'AbortError' ? 'timeout' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

/** 当前实例信息：PID 文件 + 端口探测 双重判断 */
export async function getStatus({ verify = true } = {}) {
  const pid = readPidFile();
  const alive = pid !== null && isProcessAlive(pid);
  const probe = verify ? await probeService() : { up: false };
  return {
    pid,
    pidFile: config.pidFile,
    pidAlive: alive,
    serviceUp: probe.up,
    service: probe.body?.service ?? null,
    url: `http://${config.host}:${config.port}`,
    stalePidFile: pid !== null && !alive,
  };
}

/**
 * 通过本机接口请求优雅停止。
 *
 * 这是首选停止方式：Windows 上 process.kill(pid, 'SIGTERM') 由 libuv 直接终止进程，
 * 不会触发 Node 的 SIGTERM 处理器，元数据库收尾与 PID 文件清理都会被跳过。
 */
export async function requestGracefulShutdown({ pid, reason = 'cli' } = {}) {
  let token = '';
  try {
    token = fs.readFileSync(config.localTokenFile, 'utf8').trim();
  } catch {
    return { ok: false, error: `无法读取令牌文件：${config.localTokenFile}` };
  }
  if (!token) return { ok: false, error: '令牌文件为空' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`http://${config.host}:${config.port}/api/system/shutdown`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-runbook-token': token },
      body: JSON.stringify({ reason }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, status: res.status, error: body?.error || `HTTP ${res.status}` };
    if (pid && body?.pid && body.pid !== pid) {
      return { ok: false, error: `响应来自其他实例（PID ${body.pid}），本实例 PID ${pid}` };
    }
    return { ok: true, body };
  } catch (err) {
    return { ok: false, error: err.name === 'AbortError' ? '请求超时' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 停止由 PID 文件记录的服务实例，等待其真正退出。
 * 顺序：接口优雅停止 -> 信号 -> 强制终止，逐级兜底。
 */
export async function stopService({ timeoutMs = 10000 } = {}) {
  const pid = readPidFile();

  if (pid === null) {
    const probe = await probeService();
    if (probe.up) {
      return {
        stopped: false,
        reason: '端口上有服务在运行，但没有 PID 文件。',
        hint: `可能是其他程序占用或手工启动。可用 taskkill /PID ${probe.body?.service?.pid} /T /F 强制结束。`,
      };
    }
    return { stopped: false, reason: '没有正在运行的服务实例。' };
  }

  if (!isProcessAlive(pid)) {
    removePidFile();
    return { stopped: false, reason: `PID 文件记录的进程 ${pid} 已不存在，已清理残留 PID 文件。` };
  }

  // 1) 优雅：走本机接口
  const graceful = await requestGracefulShutdown({ pid, reason: 'cli-stop' });
  const method = graceful.ok ? 'graceful' : 'signal';

  const waitGone = async (ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      await sleep(150);
      if (!isProcessAlive(pid)) return true;
    }
    return !isProcessAlive(pid);
  };

  if (graceful.ok && (await waitGone(timeoutMs))) {
    removePidFile();
    return { stopped: true, pid, method, graceful: true };
  }

  // 2) 兜底：信号（POSIX 上有效；Windows 上等同于强制终止）
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err.code !== 'ESRCH') {
      return { stopped: false, reason: `发送停止信号失败：${err.message}` };
    }
  }
  if (await waitGone(3000)) {
    removePidFile();
    return {
      stopped: true,
      pid,
      method,
      graceful: false,
      note: graceful.ok ? '接口停止超时，已由信号终止' : `接口停止不可用（${graceful.error}），已由信号终止`,
    };
  }

  // 3) 最后手段
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* ignore */
  }
  const gone = await waitGone(2000);
  if (gone) removePidFile();
  return {
    stopped: gone,
    pid,
    method: 'force',
    forced: true,
    reason: gone ? `进程 ${pid} 未响应，已强制终止。` : `无法终止进程 ${pid}。`,
  };
}

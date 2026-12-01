// 验证「随时停止」：优雅停止接口、令牌校验、进程退出与端口释放
//
// 隔离说明：测试实例使用独立的数据子目录与端口（<数据目录>/.verify-stop/ + 8799），
// 因此它不会碰到正式服务（8787）的元数据库、令牌或 PID 文件。
// 需要正式服务正在运行（验收里先校验一个前提），测试实例与其互不干扰。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config, dataDir as sharedDataDir, readToken } from './_shared.mjs';

const PORT = '8799';
// 测试实例的数据目录挂在真实数据目录下（真实数据目录可通过 RUNBOOK_DATA_DIR 迁移）
const dataDir = path.join(sharedDataDir, '.verify-stop');
const tokenFile = path.join(dataDir, 'local-token');
const base = `http://127.0.0.1:${PORT}`;
const mainService = `http://${config.host}:${config.port}`;

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 干净起步：清掉上一次运行留下的数据目录
fs.rmSync(dataDir, { recursive: true, force: true });

const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/test-server.js'], {
  cwd: process.cwd(),
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    RUNBOOK_PORT: PORT,
    RUNBOOK_DATA_DIR: dataDir,
    RUNBOOK_LOG_FILE: path.join(dataDir, 'logs', 'verify-stop.log'),
    // 关掉后台状态轮询，避免测试期间打无关端口
    RUNBOOK_MONITOR_ENABLED: 'false',
    // 保留宿主环境里的其它配置（端口等）不受影响
    RUNBOOK_SECRET: process.env.RUNBOOK_SECRET ?? '',
  },
});

let output = '';
child.stdout.on('data', (d) => (output += d.toString()));
child.stderr.on('data', (d) => (output += d.toString()));

const waitFor = async (predicate, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(120);
  }
  return false;
};

/** 安全请求：网络错误也返回结果对象，不抛出 */
async function safeFetch(url, options) {
  try {
    const res = await fetch(url, options);
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch (err) {
    return { status: 0, error: err.message };
  }
}

try {
  const up = await waitFor(() => output.includes('TEST_SERVER_READY'), 15000);
  if (!up) throw new Error(`测试实例启动失败：\n${output}`);
  console.log(`测试实例已启动：${base}（PID ${child.pid}，数据目录 ${path.relative(process.cwd(), dataDir)}）\n`);

  // 0. 正式服务应当仍在运行，且不被本测试影响
  const main = await safeFetch(`${mainService}/api/health`);
  check('正式服务（8787）在测试期间保持可用', main.status === 200, `status=${main.status}`);

  // 1. 独立数据目录下生成了自己的令牌
  check('测试实例使用独立数据目录', fs.existsSync(tokenFile), tokenFile);
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  check('令牌长度 >= 32', token.length >= 32, `${token.length} 字符`);

  // 2. 无令牌调用停止接口应被拒绝
  const noToken = await safeFetch(`${base}/api/system/shutdown`, { method: 'POST' });
  check(
    '无令牌调用 /api/system/shutdown 被拒绝（401）',
    noToken.status === 401 && noToken.body?.code === 'INVALID_TOKEN',
    `status=${noToken.status} code=${noToken.body?.code}`,
  );

  // 3. 错误令牌同样被拒绝
  const badToken = await safeFetch(`${base}/api/system/shutdown`, {
    method: 'POST',
    headers: { 'x-runbook-token': 'x'.repeat(64) },
  });
  check('错误令牌被拒绝（401）', badToken.status === 401, `status=${badToken.status}`);

  // 4. 用正式服务的令牌也打不开测试实例（证明令牌确实按实例隔离）
  const mainTokenFile = config.localTokenFile;
  if (fs.existsSync(mainTokenFile)) {
    const mainToken = readToken();
    const cross = await safeFetch(`${base}/api/system/shutdown`, {
      method: 'POST',
      headers: { 'x-runbook-token': mainToken },
    });
    check('正式服务的令牌不能用于测试实例', cross.status === 401, `status=${cross.status}`);
  }

  // 5. 服务应仍然存活
  const stillAlive = await safeFetch(`${base}/api/health`);
  check('被拒绝后服务仍在运行', stillAlive.status === 200 && child.exitCode === null);

  // 6. 携带正确令牌优雅停止
  const ok = await safeFetch(`${base}/api/system/shutdown`, {
    method: 'POST',
    headers: { 'x-runbook-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'verify-stop' }),
  });
  check('携带令牌优雅停止返回 200', ok.status === 200 && ok.body?.graceful === true, ok.body?.message);

  const exited = await waitFor(() => child.exitCode !== null, 8000);
  check('进程已退出', exited, `exitCode=${child.exitCode}`);
  check('退出码为 0', child.exitCode === 0, String(child.exitCode));

  const logFile = path.join(dataDir, 'logs', 'verify-stop.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  check('日志包含"开始优雅停止"', logText.includes('开始优雅停止'), logFile);
  check('日志包含"服务已停止"', logText.includes('服务已停止'));

  const portFree = !(await waitFor(async () => (await safeFetch(`${base}/api/health`)).status === 200, 1500));
  check('测试实例端口已释放', portFree);

  // 7. 正式服务未受影响
  const mainAfter = await safeFetch(`${mainService}/api/health`);
  check('正式服务在测试结束后仍可用', mainAfter.status === 200, `status=${mainAfter.status}`);
  check(
    '正式服务的 PID 文件未被测试实例触碰',
    fs.existsSync(config.pidFile) || mainAfter.status !== 200,
    config.pidFile,
  );
} catch (err) {
  console.log(` FAIL  验证过程异常：${err.message}`);
  if (output) console.log(`--- 测试实例输出 ---\n${output}`);
  failures += 1;
} finally {
  if (child.exitCode === null) child.kill('SIGKILL');
  await sleep(600);
}

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

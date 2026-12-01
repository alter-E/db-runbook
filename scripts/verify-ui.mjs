// 前端真实渲染验证：用本机 Chrome/Edge 的 headless 模式 + CDP 协议
//
// 为什么要做这一步：前面的验收只能证明"接口可用、产物被托管"，
// 证明不了"页面在浏览器里真的渲染出来了、控制台没有报错"。
// 这里直接启动浏览器加载页面，收集控制台报错并断言页面上出现了预期文案。
//
// 用法：node scripts/verify-ui.mjs [baseUrl]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] || process.env.RUNBOOK_BASE || 'http://127.0.0.1:8787';
const DEBUG_PORT = 9333;

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browserPath = CANDIDATES.find((p) => fs.existsSync(p));
if (!browserPath) {
  console.log(' FAIL  未找到可用的 Chrome/Edge，无法做渲染验证');
  console.log('       可通过环境变量 CHROME_PATH 指定浏览器可执行文件路径');
  process.exit(1);
}
console.log(`浏览器：${browserPath}`);
console.log(`目标  ：${BASE}\n`);

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runbook-ui-'));
const browser = spawn(
  browserPath,
  [
    '--headless=new',
    `--remote-debugging-port=${DEBUG_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-gpu',
    'about:blank',
  ],
  { stdio: 'ignore', windowsHide: true },
);

const cleanup = () => {
  try {
    browser.kill('SIGKILL');
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(profileDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
};
process.on('exit', cleanup);

/** 等 CDP 端点就绪 */
async function waitForCdp(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) return await res.json();
    } catch {
      /* 还没起来 */
    }
    await sleep(200);
  }
  return null;
}

/** 极简 CDP 会话：只用到 Page / Runtime / Log 三个域 */
class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.error) entry.reject(new Error(message.error.message));
          else entry.resolve(message.result);
        }
        return;
      }
      for (const listener of this.listeners) listener(message);
    });
  }

  on(listener) {
    this.listeners.push(listener);
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, 20000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const version = await waitForCdp();
if (!version) {
  console.log(' FAIL  浏览器调试端口未就绪');
  cleanup();
  process.exit(1);
}
check('浏览器已启动（CDP 可用）', true, version.Browser);

const target = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve, { once: true });
  ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
});

const session = new CdpSession(ws);
const consoleErrors = [];
const pageErrors = [];
const failedRequests = [];

session.on((message) => {
  if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    consoleErrors.push(message.params.args.map((a) => a.value ?? a.description ?? a.type).join(' '));
  }
  if (message.method === 'Runtime.exceptionThrown') {
    const d = message.params.exceptionDetails;
    pageErrors.push(d.exception?.description ?? d.text);
  }
  if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
    consoleErrors.push(message.params.entry.text);
  }
  if (message.method === 'Network.loadingFailed') {
    failedRequests.push(`${message.params.type}: ${message.params.errorText}`);
  }
});

await session.send('Page.enable');
await session.send('Runtime.enable');
await session.send('Log.enable');
await session.send('Network.enable');

/**
 * 打开一个 hash 路由并等待渲染完成。
 * @returns {Promise<{text: string, html: string}>}
 */
async function visit(hash, { settleMs = 1500 } = {}) {
  const url = `${BASE}/${hash}`;
  await session.send('Page.navigate', { url });
  // 等待真实 DOM 挂载，而不是只等固定时间；避免页面尚未加载就切到下一页。
  await sleep(Math.min(settleMs, 300));
  const deadline = Date.now() + 10000;
  let snapshot = { text: '', html: '' };
  while (Date.now() < deadline) {
    try {
      snapshot = await evaluate(`(() => {
        const app = document.getElementById('app');
        return {
          ready: document.readyState,
          text: app ? app.innerText : '',
          html: app ? app.innerHTML : '',
        };
      })()`);
      const text = String(snapshot?.text ?? '');
      if (snapshot?.ready === 'complete' && text.trim().length > 20 && !/正在加载|加载中/.test(text)) {
        return { text: snapshot.text, html: snapshot.html };
      }
    } catch {
      /* 页面切换过程中 CDP 可能短暂失败 */
    }
    await sleep(150);
  }
  return { text: snapshot?.text ?? '', html: snapshot?.html ?? '' };
}

async function evaluate(expression) {
  const { result } = await session.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  return result.value;
}

async function clickByText(selector, text) {
  return evaluate(`(() => {
    const target = ${JSON.stringify(text)};
    const element = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((node) => String(node.textContent || '').includes(target));
    if (!element) return false;
    element.click();
    return true;
  })()`);
}

const fixturePrefix = 'UI-VERIFY-';
const fixtureSuffix = Date.now().toString(36);
const fixtureGroupA = `${fixturePrefix}分组A-${fixtureSuffix}`;
const fixtureGroupB = `${fixturePrefix}分组B-${fixtureSuffix}`;
const fixtureConnectionNames = [
  `${fixturePrefix}连接A1-${fixtureSuffix}`,
  `${fixturePrefix}连接A2-${fixtureSuffix}`,
  `${fixturePrefix}连接B1-${fixtureSuffix}`,
];
const fixtureScriptName = `${fixturePrefix}脚本-${fixtureSuffix}`;
const fixtureArchivedScriptName = `${fixturePrefix}已归档脚本-${fixtureSuffix}`;
const fixtureJobName = `${fixturePrefix}任务-${fixtureSuffix}`;
let fixtureToken = '';
const fixtureConnectionIds = [];
const fixtureScriptIds = [];
const fixtureJobIds = [];

async function apiCall(method, apiPath, body) {
  const headers = { accept: 'application/json', 'x-runbook-token': fixtureToken };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}/api${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) throw new Error(payload?.error || `${method} ${apiPath} HTTP ${response.status}`);
  return payload;
}

async function cleanupFixtures() {
  if (!fixtureToken) return;
  const jobs = await fetch(`${BASE}/api/jobs`, { signal: AbortSignal.timeout(5000) })
    .then((res) => res.json())
    .catch(() => ({ data: [] }));
  for (const job of jobs.data ?? []) {
    if (String(job.name).startsWith(fixturePrefix)) {
      await apiCall('DELETE', `/jobs/${job.id}`).catch(() => {});
    }
  }
  const connections = await fetch(`${BASE}/api/connections`, { signal: AbortSignal.timeout(5000) })
    .then((res) => res.json())
    .catch(() => ({ data: [] }));
  for (const connection of connections.data ?? []) {
    if (String(connection.name).startsWith(fixturePrefix)) {
      await apiCall('DELETE', `/connections/${connection.id}`).catch(() => {});
    }
  }
  const scripts = await fetch(`${BASE}/api/scripts`, { signal: AbortSignal.timeout(5000) })
    .then((res) => res.json())
    .catch(() => ({ data: [] }));
  for (const script of scripts.data ?? []) {
    if (String(script.name).startsWith(fixturePrefix)) {
      await apiCall('DELETE', `/scripts/${script.id}`).catch(() => {});
    }
  }
}

async function setupFixtures() {
  const sessionBody = await fetch(`${BASE}/api/session`, { signal: AbortSignal.timeout(5000) }).then((res) => res.json());
  fixtureToken = sessionBody?.token ?? '';
  if (!fixtureToken) throw new Error('无法获取本地访问令牌');
  await cleanupFixtures();

  const specs = [
    { name: fixtureConnectionNames[0], groupName: fixtureGroupA },
    { name: fixtureConnectionNames[1], groupName: fixtureGroupA },
    { name: fixtureConnectionNames[2], groupName: fixtureGroupB },
  ];
  for (const spec of specs) {
    const body = await apiCall('POST', '/connections', {
      name: spec.name,
      type: 'sqlite',
      database: ':memory:',
      groupName: spec.groupName,
      enabled: true,
      remark: '浏览器分组验收临时数据',
    });
    fixtureConnectionIds.push(body.data.id);
  }

  const scriptBody = await apiCall('POST', '/scripts', {
    name: fixtureScriptName,
    dbType: 'any',
    version: 'ui-verify',
    description: '浏览器任务向导验收临时脚本',
    sql: "CREATE TABLE ui_verify (id INTEGER PRIMARY KEY);\nINSERT INTO ui_verify (id) VALUES (1);",
  });
  fixtureScriptIds.push(scriptBody.data.id);

  const archivedScriptBody = await apiCall('POST', '/scripts', {
    name: fixtureArchivedScriptName,
    dbType: 'any',
    version: 'ui-verify-archived',
    description: '浏览器归档验收临时脚本',
    sql: 'SELECT 1;',
  });
  fixtureScriptIds.push(archivedScriptBody.data.id);
  await apiCall('POST', `/scripts/${archivedScriptBody.data.id}/archive`, {});

  const jobBody = await apiCall('POST', '/jobs', {
    name: fixtureJobName,
    description: '浏览器任务动作验收临时任务',
    scriptIds: [scriptBody.data.id],
    connectionIds: [fixtureConnectionIds[0]],
  });
  fixtureJobIds.push(jobBody.data.job.id);
}

try {
  await setupFixtures();

  // ---------- 1. 仪表盘 ----------
  const dashboard = await visit('#/dashboard');
  check('仪表盘渲染出内容', dashboard.text.length > 50, `${dashboard.text.length} 字符`);
  check('仪表盘显示服务状态', /运行中|异常/.test(dashboard.text));
  check('仪表盘显示连接总览', /连接总览|已连通数据库/.test(dashboard.text));
  check('仪表盘已接入真实统计（不是静态里程碑）', /元数据库|结构版本/.test(dashboard.text));

  // ---------- 2. 数据库连接 ----------
  const connections = await visit('#/connections');
  check('连接页渲染出标题', /数据库连接/.test(connections.text));
  check('连接页显示新增按钮', /新增连接/.test(connections.text));
  check('连接页展示连接状态徽标', /在线|离线|未检测|配置异常/.test(connections.text), '状态徽标');
  check('连接页显示驱动类型说明', /OceanBase/.test(connections.text));
  const transferOpened = await clickByText('button', '导入 / 导出');
  await sleep(250);
  const transferText = await evaluate('document.body.innerText');
  check(
    '连接页可打开导入导出面板',
    transferOpened && /导入 \/ 导出连接配置/.test(transferText) && /同名连接处理/.test(transferText),
  );
  await evaluate(`document.querySelector('[aria-label="导入导出连接配置"] button[title="关闭"]')?.click()`);
  await sleep(150);
  const createOpened = await clickByText('button', '新增连接');
  await sleep(250);
  const createFormText = await evaluate('document.body.innerText');
  check(
    '新增连接支持从命令/YAML快速识别',
    createOpened && /从连接配置快速识别/.test(createFormText) && /识别并填入/.test(createFormText),
  );
  const quickConfig = `datasource:
  oceanbase:
    url: jdbc:oceanbase://192.0.2.20:2883/appdb?serverTimezone=UTC
    username: app_user@tenant#cluster
    password: ui-pass-123
    driver-class-name: com.oceanbase.jdbc.Driver`;
  const pasted = await evaluate(`(() => {
    const textarea = document.querySelector('.drawer .quick-input');
    if (!textarea) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(textarea, ${JSON.stringify(quickConfig)});
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const parsedClick = await clickByText('button', '识别并填入');
  await sleep(450);
  const parsedValues = await evaluate(`(() => {
    const drawer = document.querySelector('.drawer');
    return drawer ? [...drawer.querySelectorAll('input, select, textarea')].map((node) => node.value) : [];
  })()`);
  const valueSet = new Set(parsedValues);
  check(
    '快速识别结果正确回填 OceanBase 表单',
    pasted && parsedClick && valueSet.has('oceanbase') && valueSet.has('192.0.2.20') &&
      valueSet.has('2883') && valueSet.has('app_user@tenant#cluster') &&
      valueSet.has('ui-pass-123') && valueSet.has('appdb') && valueSet.has('oracle'),
  );
  await evaluate(`document.querySelector('.drawer-mask button[title="关闭"]')?.click()`);
  await sleep(150);
  check('连接页按分组展示', connections.text.includes(fixtureGroupA) && connections.text.includes(fixtureGroupB));
  check('连接分组可折叠控制', /全部折叠|全部展开/.test(connections.text));
  const beforeCollapse = await evaluate(`(() => {
    const group = [...document.querySelectorAll('.group-section')]
      .find((node) => String(node.textContent || '').includes(${JSON.stringify(fixtureGroupA)}));
    return group ? group.innerText : '';
  })()`);
  const clickedCollapse = await clickByText('.group-head', fixtureGroupA);
  await sleep(250);
  const afterCollapse = await evaluate(`(() => {
    const group = [...document.querySelectorAll('.group-section')]
      .find((node) => String(node.textContent || '').includes(${JSON.stringify(fixtureGroupA)}));
    return group ? group.innerText : '';
  })()`);
  check(
    '连接分组可展开和折叠',
    clickedCollapse && beforeCollapse.includes(fixtureConnectionNames[0]) && !afterCollapse.includes(fixtureConnectionNames[0]),
  );

  // ---------- 3. SQL 查询 ----------
  const sqlQuery = await visit('#/query');
  check('SQL 查询页渲染出标题', /SQL 查询/.test(sqlQuery.text));
  check('SQL 查询页显示执行入口', /执行查询/.test(sqlQuery.text));
  check('SQL 查询页显示只读提示', /只允许单条/.test(sqlQuery.text));
  check('SQL 查询页显示执行历史', /执行历史/.test(sqlQuery.text));

  // ---------- 4. 升级脚本 ----------
  const scripts = await visit('#/scripts');
  check('脚本页渲染出标题', /升级脚本/.test(scripts.text));
  check('脚本页显示上传区', /拖到这里|选择文件上传/.test(scripts.text));
  check('脚本页显示统计', /脚本总数|语句总数/.test(scripts.text));
  check('脚本页提供直接编辑入口', /新建脚本/.test(scripts.text));
  check('脚本页提供归档操作', /归档/.test(scripts.text));
  check('脚本页默认不显示已归档脚本', !scripts.text.includes(fixtureArchivedScriptName));
  const detailOpened = await clickByText('.link', fixtureScriptName);
  await sleep(250);
  const detailText = await evaluate('document.body.innerText');
  check(
    '脚本详情可补充备份/回滚脚本关联',
    detailOpened && /关联脚本/.test(detailText) && /备份脚本/.test(detailText) && /回滚脚本/.test(detailText),
  );
  await evaluate(`document.querySelector('.drawer-mask button[title="关闭"]')?.click()`);
  await sleep(150);
  const switchedArchivedFilter = await evaluate(`(() => {
    const select = [...document.querySelectorAll('.toolbar select')]
      .find((node) => [...node.options].some((option) => option.value === 'archived'));
    if (!select) return false;
    select.value = 'archived';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  const archivedScriptsText = await evaluate('document.body.innerText');
  check(
    '脚本页可筛选查看已归档脚本',
    switchedArchivedFilter && archivedScriptsText.includes(fixtureArchivedScriptName) && /已归档/.test(archivedScriptsText),
  );
  const editorClicked = await clickByText('button', '新建脚本');
  await sleep(250);
  const editorText = await evaluate('document.body.innerText');
  check('SQL 脚本编辑器可打开', editorClicked && /新建 SQL 脚本/.test(editorText) && /SQL 内容/.test(editorText));
  await evaluate(`document.querySelector('[aria-label="新建 SQL 脚本"] button[title="关闭"]')?.click()`);

  // ---------- 5. 升级任务 ----------
  const jobs = await visit('#/jobs');
  check('任务页渲染出标题', /升级任务/.test(jobs.text));
  check('任务页显示新建入口', /新建任务/.test(jobs.text));
  check('任务页显示执行引擎状态', /执行引擎/.test(jobs.text));
  check('任务页提供升级、备份和回滚按钮', /升级/.test(jobs.text) && /备份/.test(jobs.text) && /回滚/.test(jobs.text));
  const backupClicked = await clickByText('button', '备份');
  await sleep(250);
  const missingBackupText = await evaluate('document.body.innerText');
  check(
    '缺少备份脚本时页面显示错误提示',
    backupClicked && /未关联备份脚本/.test(missingBackupText),
  );
  // 该请求刻意返回 400，浏览器会把失败的 HTTP 请求记为控制台错误。
  const expected400 = consoleErrors.findIndex((entry) => /status of 400|400 \(Bad Request\)/.test(entry));
  if (expected400 >= 0) consoleErrors.splice(expected400, 1);
  const wizardOpened = await clickByText('button', '新建任务');
  await sleep(350);
  check('新建任务向导可打开', wizardOpened && /新建升级任务/.test(await evaluate('document.body.innerText')));
  await clickByText('button', '下一步');
  await sleep(250);
  const pickedScript = await evaluate(`(() => {
    const label = [...document.querySelectorAll('.pick-main')]
      .find((node) => String(node.textContent || '').includes(${JSON.stringify(fixtureScriptName)}));
    if (!label) return false;
    label.querySelector('input')?.click();
    return true;
  })()`);
  const scriptStepText = await evaluate('document.body.innerText');
  await clickByText('button', '下一步');
  await sleep(300);
  check(
    '任务向导不展示已归档脚本',
    scriptStepText.includes(fixtureScriptName) && !scriptStepText.includes(fixtureArchivedScriptName),
  );
  const connectionStepText = await evaluate('document.body.innerText');
  check(
    '任务向导按分组展示目标库',
    pickedScript && connectionStepText.includes(fixtureGroupA) && connectionStepText.includes(fixtureGroupB),
  );
  const groupBulkSelected = await evaluate(`(() => {
    const group = [...document.querySelectorAll('.conn-group')]
      .find((node) => String(node.textContent || '').includes(${JSON.stringify(fixtureGroupA)}));
    if (!group) return null;
    const button = [...group.querySelectorAll('button')]
      .find((node) => String(node.textContent || '').includes('全选本组'));
    button?.click();
    return group.innerText;
  })()`);
  await sleep(250);
  const groupAfterSelect = await evaluate(`(() => {
    const group = [...document.querySelectorAll('.conn-group')]
      .find((node) => String(node.textContent || '').includes(${JSON.stringify(fixtureGroupA)}));
    return group ? group.innerText : '';
  })()`);
  check(
    '任务向导支持按分组批量选择',
    Boolean(groupBulkSelected) && /已选 2 \/ 2/.test(groupAfterSelect),
    groupAfterSelect.replace(/\s+/g, ' ').slice(0, 100),
  );

  // ---------- 6. 深链接（SPA 回退）----------
  const deep = await visit('#/jobs');
  check('hash 路由可直接深链接', deep.text.length > 50);

  // ---------- 7. 控制台健康度 ----------
  check('页面无未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
  check('页面无控制台报错', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  check(
    '无资源加载失败',
    failedRequests.filter((r) => !/favicon/i.test(r) && !/ERR_ABORTED/i.test(r)).length === 0,
    failedRequests.slice(0, 3).join(' | '),
  );
  check(
    '侧边栏导航可见',
    /仪表盘/.test(dashboard.html) && /SQL 查询/.test(dashboard.html) && /升级任务/.test(dashboard.html),
  );
} catch (err) {
  console.log(` FAIL  渲染验证异常：${err.message}`);
  failures += 1;
} finally {
  await cleanupFixtures();
  session.close();
  cleanup();
}

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

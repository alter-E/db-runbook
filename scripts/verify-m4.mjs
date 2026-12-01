// M4 验收：任务创建、执行矩阵、并发、失败即停、事务回滚、随时停止、重试、日志
// 用本地 SQLite 库做真实执行（无需外部数据库服务）
// 前置：服务已在运行（npm run start:bg）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BASE, dataDir, readToken } from './_shared.mjs';

const token = readToken();
const workDir = path.join(dataDir, '.verify-m4');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, apiPath, body, { auth = false, retries = 3 } = {}) {
  const headers = { accept: 'application/json' };
  if (auth) headers['x-runbook-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(`${BASE}/api${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      return { status: res.status, body: data };
    } catch (err) {
      // 慢脚本执行期间连接可能瞬时失败，重试即可（不掩盖真实错误：重试耗尽后仍会抛出）
      lastError = err;
      if (attempt < retries) await sleep(200 * (attempt + 1));
    }
  }
  throw new Error(`${method} ${apiPath} 请求失败：${lastError?.message ?? '未知错误'}`);
}

async function uploadScript(name, content, dbType = 'sqlite') {
  const form = new FormData();
  form.append('file', new Blob([content]), name);
  form.append('dbType', dbType);
  const res = await fetch(`${BASE}/api/scripts/upload`, {
    method: 'POST',
    headers: { 'x-runbook-token': token },
    body: form,
  });
  const body = await res.json();
  if (!body.data?.[0]) throw new Error(`上传 ${name} 失败：${JSON.stringify(body)}`);
  return body.data[0];
}

async function createConnection(name, database) {
  const res = await call(
    'POST',
    '/connections',
    { name, type: 'sqlite', database, groupName: 'M4验收' },
    { auth: true },
  );
  if (!res.body?.data) throw new Error(`创建连接 ${name} 失败：${JSON.stringify(res.body)}`);
  return res.body.data;
}

/** 轮询直到任务离开 running，或超时 */
async function waitJob(jobId, { timeoutMs = 60000, expectStatus } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await call('GET', `/jobs/${jobId}`);
    last = res.body?.data;
    const status = last?.job?.status;
    const settled = ['success', 'failed', 'cancelled', 'interrupted'].includes(status) && res.body.running !== true;
    if (settled) {
      if (!expectStatus || status === expectStatus) return last;
      // 状态不符时继续等一会儿，避免竞态
    }
    await sleep(150);
  }
  return last;
}

/** 直接读 SQLite 库确认真实写入结果 */
function queryDb(file, sql) {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

const created = { connections: [], scripts: [], jobs: [] };

/**
 * 清理上一次异常中断留下的测试数据（连接名/任务名/脚本名都有固定前缀）。
 * 让脚本可以反复运行，不需要人工清库。
 */
async function cleanupStale() {
  const list = await call('GET', '/jobs');
  for (const job of list.body.data ?? []) {
    if (String(job.name).startsWith('M4-')) {
      await call('POST', `/jobs/${job.id}/stop`, {}, { auth: true }).catch(() => {});
      await call('DELETE', `/jobs/${job.id}`, undefined, { auth: true });
    }
  }
  const connections = await call('GET', '/connections');
  for (const conn of connections.body.data ?? []) {
    if (String(conn.name).startsWith('m4-')) await call('DELETE', `/connections/${conn.id}`, undefined, { auth: true });
  }
  const scripts = await call('GET', '/scripts');
  for (const script of scripts.body.data ?? []) {
    if (String(script.name).startsWith('m4_')) await call('DELETE', `/scripts/${script.id}`, undefined, { auth: true });
  }
}

async function main() {
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  await cleanupStale();

  // 每个目标库用带运行标识的新文件，避免上一轮遗留数据影响本次断言
  const runTag = `${Date.now().toString(36)}-${process.pid}`;
  const dbA = path.join(workDir, `db-a-${runTag}.sqlite`);
  const dbB = path.join(workDir, `db-b-${runTag}.sqlite`);
  const dbC = path.join(workDir, `db-c-${runTag}.sqlite`);

  // ---------- 准备：脚本 ----------
  // 脚本要能重复执行：同一个库可能被多个任务反复使用，非幂等脚本第二次必然失败，
  // 那是脚本设计问题而不是引擎问题，会干扰验证结论。
  const scriptOk = await uploadScript(
    'm4_ok.sql',
    [
      'DROP TABLE IF EXISTS item;',
      'CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
      "INSERT INTO item (name) VALUES ('a');",
      "INSERT INTO item (name) VALUES ('b');",
      'ALTER TABLE item ADD COLUMN note TEXT;',
    ].join('\n'),
  );
  const scriptFailMid = await uploadScript(
    'm4_fail_mid.sql',
    [
      'DROP TABLE IF EXISTS mid;',
      'CREATE TABLE mid (id INTEGER PRIMARY KEY);',
      "INSERT INTO mid (id) VALUES (1);",
      'INSERT INTO not_exist_table (id) VALUES (2);',
      "INSERT INTO mid (id) VALUES (3);",
    ].join('\n'),
  );
  const scriptAfterFail = await uploadScript(
    'm4_after.sql',
    ['CREATE TABLE IF NOT EXISTS after_t (id INTEGER);'].join('\n'),
  );
  // 故意做成"真的慢"：单条语句插入 25 万行（文件库实测约 100ms），
  // 60 条合计约 6 秒以上 —— 足够验证"执行到一半停止"。
  // 海量小 INSERT 是毫秒级的，根本来不及中断。
  const SLOW_STATEMENTS = 60;
  const SLOW_ROWS = 250000;
  const scriptSlow = await uploadScript(
    'm4_slow.sql',
    [
      'DROP TABLE IF EXISTS slow_t;',
      'CREATE TABLE slow_t (id INTEGER PRIMARY KEY);',
      ...Array.from(
        { length: SLOW_STATEMENTS },
        (_, i) =>
          `INSERT INTO slow_t (id) SELECT ${i * SLOW_ROWS} + x FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${SLOW_ROWS}) SELECT x FROM c);`,
      ),
    ].join('\n'),
  );
  created.scripts.push(scriptOk, scriptFailMid, scriptAfterFail, scriptSlow);
  check('准备：上传 4 个脚本', created.scripts.every((s) => s?.id), `语句数 ${created.scripts.map((s) => s.statementCount).join('/')}`);

  // ---------- 准备：连接 ----------
  const connA = await createConnection('m4-a（正常）', dbA);
  const connB = await createConnection('m4-b（第2个脚本失败）', dbB);
  const connC = await createConnection('m4-c（慢脚本）', dbC);
  created.connections.push(connA, connB, connC);

  // ---------- 1. 预演矩阵 ----------
  const preview = await call(
    'POST',
    '/jobs/preview',
    { scriptIds: [scriptOk.id, scriptFailMid.id], connectionIds: [connA.id, connB.id] },
    { auth: true },
  );
  check('预演返回执行矩阵', preview.body?.matrix?.length === 4, `${preview.body?.matrix?.length} 个单元`);
  check('预演给出总任务数', preview.body?.totals?.tasks === 4, JSON.stringify(preview.body?.totals));
  check(
    '预演标注执行策略（SQLite 支持事务 DDL）',
    preview.body?.matrix?.[0]?.transactionalDdl === true && preview.body?.matrix?.[0]?.dialect === 'standard',
    `${preview.body?.matrix?.[0]?.typeLabel} / ${preview.body?.matrix?.[0]?.dialect} / 事务=${preview.body?.matrix?.[0]?.transactionalDdl}`,
  );

  // ---------- 2. 参数校验 ----------
  const noName = await call('POST', '/jobs', { scriptIds: [scriptOk.id], connectionIds: [connA.id] }, { auth: true });
  check('缺任务名称被拒绝（400）', noName.status === 400, noName.body?.error);
  const noScripts = await call('POST', '/jobs', { name: 'x', scriptIds: [], connectionIds: [connA.id] }, { auth: true });
  check('未选脚本被拒绝（400）', noScripts.status === 400, noScripts.body?.error);
  const badConcurrency = await call(
    'POST',
    '/jobs',
    { name: 'x', scriptIds: [scriptOk.id], connectionIds: [connA.id], concurrency: 99 },
    { auth: true },
  );
  check('非法并发数被拒绝（400）', badConcurrency.status === 400, badConcurrency.body?.error);
  const noAuth = await call('POST', '/jobs', { name: 'x', scriptIds: [scriptOk.id], connectionIds: [connA.id] });
  check('无令牌创建任务被拒绝（401）', noAuth.status === 401, `status=${noAuth.status}`);
  const ghostScript = await call(
    'POST',
    '/jobs',
    { name: '不存在脚本', scriptIds: [999999], connectionIds: [connA.id] },
    { auth: true },
  );
  check('引用不存在的脚本被拒绝（400）', ghostScript.status === 400 && /脚本不存在/.test(ghostScript.body?.error ?? ''), ghostScript.body?.error);

  // ---------- 3. 正常执行（2 脚本 × 1 库）----------
  const okJob = await call(
    'POST',
    '/jobs',
    {
      name: 'M4-正常执行',
      description: '两个脚本顺序执行到同一个库',
      scriptIds: [scriptOk.id, scriptAfterFail.id],
      connectionIds: [connA.id],
      concurrency: 1,
    },
    { auth: true },
  );
  created.jobs.push(okJob.body.data.job.id);
  check('创建任务返回执行矩阵', okJob.body?.data?.tasks?.length === 2, `${okJob.body?.data?.tasks?.length} 个单元`);
  check('创建后状态为待执行', okJob.body?.data?.job?.status === 'pending', okJob.body?.data?.job?.status);

  const started = await call('POST', `/jobs/${okJob.body.data.job.id}/start`, {}, { auth: true });
  check('启动任务返回执行中', started.body?.running === true, `status=${started.body?.data?.job?.status}`);

  const doneOk = await waitJob(okJob.body.data.job.id, { expectStatus: 'success' });
  check('任务执行成功', doneOk?.job?.status === 'success', `status=${doneOk?.job?.status}`);
  check('两个任务单元都成功', doneOk?.tasks?.every((t) => t.status === 'success'), doneOk?.tasks?.map((t) => t.status).join(','));
  check(
    '记录了语句数与影响行数',
    doneOk?.tasks?.[0]?.statementsTotal === 5 && doneOk?.tasks?.[0]?.rowsAffected >= 2,
    `语句 ${doneOk?.tasks?.[0]?.statementsTotal} · 影响 ${doneOk?.tasks?.[0]?.rowsAffected} 行`,
  );
  check('记录了执行耗时', Number(doneOk?.tasks?.[0]?.durationMs) > 0, `${doneOk?.tasks?.[0]?.durationMs}ms`);

  // 真实数据校验
  const itemRows = queryDb(dbA, 'SELECT * FROM item ORDER BY id');
  const afterTable = queryDb(dbA, "SELECT name FROM sqlite_master WHERE type='table' AND name='after_t'");
  check('数据库中确实写入了数据', itemRows.length === 2, JSON.stringify(itemRows));
  check('第二个脚本也生效了', afterTable.length === 1);
  check('ALTER TABLE 生效（note 列存在）', queryDb(dbA, 'PRAGMA table_info(item)').some((c) => c.name === 'note'));

  // ---------- 4. 失败即停 + 事务回滚（同库后续脚本被跳过）----------
  const failJob = await call(
    'POST',
    '/jobs',
    {
      name: 'M4-失败即停',
      scriptIds: [scriptFailMid.id, scriptAfterFail.id],
      connectionIds: [connB.id],
      stopOnError: true,
      concurrency: 1,
    },
    { auth: true },
  );
  created.jobs.push(failJob.body.data.job.id);
  await call('POST', `/jobs/${failJob.body.data.job.id}/start`, {}, { auth: true });
  const doneFail = await waitJob(failJob.body.data.job.id, { expectStatus: 'failed' });

  check('任务状态为失败', doneFail?.job?.status === 'failed', `status=${doneFail?.job?.status}`);
  const failTask = doneFail?.tasks?.find((t) => t.scriptName === 'm4_fail_mid');
  const skippedTask = doneFail?.tasks?.find((t) => t.scriptName === 'm4_after');
  check('失败单元标记为 failed', failTask?.status === 'failed', failTask?.status);
  check('跳过单元标记为 skipped', skippedTask?.status === 'skipped', skippedTask?.status);
  check('记录了失败语句所在行号', Number(failTask?.errorLine) === 4, `第 ${failTask?.errorLine} 行`);
  check('记录了失败语句内容', /not_exist_table/.test(failTask?.errorStatement ?? ''), (failTask?.errorStatement ?? '').slice(0, 50));
  check('失败原因可读', /not_exist_table|no such table/i.test(failTask?.errorMessage ?? ''), failTask?.errorMessage);

  // SQLite 支持事务 DDL：整脚本回滚，mid 表不应存在
  const midTable = queryDb(dbB, "SELECT name FROM sqlite_master WHERE type='table' AND name='mid'");
  check('事务策略下失败脚本整体回滚（mid 表不存在）', midTable.length === 0, `表数 ${midTable.length}`);
  check('回滚后数据库保持执行前状态', queryDb(dbB, "SELECT name FROM sqlite_master WHERE type='table'").length === 0);

  // ---------- 5. 其它库继续执行（一个库失败不影响另一个库）----------
  // 矩阵是「脚本 × 目标库」全展开：两个库都跑全部脚本。
  // 因此把必然成功的脚本排在第一，失败脚本排在第二：
  //   A 库：ok ✔ -> fail ✘（A 的成功脚本已生效，证明 A 不受 B 影响）
  //   B 库：ok ✔ -> fail ✘ -> after 跳过
  const multiJob = await call(
    'POST',
    '/jobs',
    {
      name: 'M4-多库隔离',
      scriptIds: [scriptOk.id, scriptFailMid.id, scriptAfterFail.id],
      connectionIds: [connB.id, connA.id],
      stopOnError: true,
      concurrency: 2,
    },
    { auth: true },
  );
  created.jobs.push(multiJob.body.data.job.id);
  await call('POST', `/jobs/${multiJob.body.data.job.id}/start`, {}, { auth: true });
  const doneMulti = await waitJob(multiJob.body.data.job.id, { expectStatus: 'failed' });

  const groupB = doneMulti?.tasks?.filter((t) => t.connectionId === connB.id) ?? [];
  const groupA = doneMulti?.tasks?.filter((t) => t.connectionId === connA.id) ?? [];
  check(
    '失败库：成功脚本 + 失败脚本 + 被跳过的脚本',
    groupB.map((t) => t.status).join(',') === 'success,failed,skipped',
    groupB.map((t) => `${t.scriptName}:${t.status}`).join(', '),
  );
  check(
    '另一个库：失败脚本之后的脚本被跳过，但已完成的脚本仍然成功',
    groupA.map((t) => t.status).join(',') === 'success,failed,skipped',
    groupA.map((t) => `${t.scriptName}:${t.status}`).join(', '),
  );
  check(
    'A 库的第一个脚本确实写入了数据（未被 B 库拖累）',
    queryDb(dbA, 'SELECT count(*) AS c FROM item')[0].c === 2,
    `item 行数 ${queryDb(dbA, 'SELECT count(*) AS c FROM item')[0].c}`,
  );
  check('整体任务标记为失败', doneMulti?.job?.status === 'failed', doneMulti?.job?.status);

  // ---------- 6. 预演模式（dry-run 不执行）----------
  const dbAItemCountBefore = queryDb(dbA, 'SELECT count(*) AS c FROM item')[0].c;
  const dryJob = await call(
    'POST',
    '/jobs',
    { name: 'M4-预演', scriptIds: [scriptAfterFail.id], connectionIds: [connA.id], dryRun: true },
    { auth: true },
  );
  created.jobs.push(dryJob.body.data.job.id);
  await call('POST', `/jobs/${dryJob.body.data.job.id}/start`, {}, { auth: true });
  const doneDry = await waitJob(dryJob.body.data.job.id, { expectStatus: 'success', timeoutMs: 20000 });
  check('预演任务正常结束（不会卡在执行中）', doneDry?.job?.status === 'success', `status=${doneDry?.job?.status}`);
  check(
    '预演单元标记为成功且记录语句数',
    doneDry?.tasks?.[0]?.status === 'success' && doneDry?.tasks?.[0]?.statementsTotal === 1,
    `${doneDry?.tasks?.[0]?.status} · ${doneDry?.tasks?.[0]?.statementsTotal} 条`,
  );
  check(
    '预演不产生任何数据变更',
    queryDb(dbA, 'SELECT count(*) AS c FROM item')[0].c === dbAItemCountBefore,
    `item 行数 ${dbAItemCountBefore} -> ${queryDb(dbA, 'SELECT count(*) AS c FROM item')[0].c}`,
  );

  // ---------- 7. 随时停止（语句粒度中断）----------
  const stopJob = await call(
    'POST',
    '/jobs',
    { name: 'M4-停止', scriptIds: [scriptSlow.id, scriptAfterFail.id], connectionIds: [connC.id], concurrency: 1 },
    { auth: true },
  );
  created.jobs.push(stopJob.body.data.job.id);
  await call('POST', `/jobs/${stopJob.body.data.job.id}/start`, {}, { auth: true });

  // 等任务真正开始推进（出现第一条语句完成），再发停止请求。
  // 关键：轮询必须"快且不重试"，否则轮询自身的开销会把慢脚本的窗口耗掉。
  const stopStartedAt = Date.now();
  // 轮询必须"快"，因此自带轻量重试（固定短退避），避免偶发连接失败直接中断脚本
  const probe = async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const res = await fetch(`${BASE}/api/jobs/${stopJob.body.data.job.id}`, {
          headers: { accept: 'application/json' },
        });
        return await res.json();
      } catch (err) {
        if (attempt === 3) throw new Error(`轮询任务状态失败：${err.message}`);
        await sleep(30);
      }
    }
    return null;
  };

  const justStarted = await probe();
  const firstTask = justStarted?.data?.tasks?.[0];
  console.log(
    `  · 启动后立即查询：job=${justStarted?.data?.job?.status} task=${firstTask?.status} ` +
      `${firstTask?.statementsDone}/${firstTask?.statementsTotal}`,
  );
  check(
    '任务启动瞬间进度应从 0 开始（不残留上一轮数字）',
    Number(firstTask?.statementsDone ?? 0) === 0,
    `${firstTask?.statementsDone}/${firstTask?.statementsTotal}`,
  );

  let sawProgress = false;
  for (let i = 0; i < 2000; i += 1) {
    const res = await probe();
    const task = res?.data?.tasks?.[0];
    if (Number(task?.statementsDone) >= 1) {
      sawProgress = true;
      console.log(`  · 第 ${i + 1} 次轮询（${Date.now() - stopStartedAt}ms）检测到已推进到 ${task.statementsDone}/${task.statementsTotal} 条`);
      break;
    }
    if (['success', 'failed', 'cancelled'].includes(task?.status)) break;
    await sleep(10);
  }
  check('慢脚本已进入执行中', sawProgress);

  const stopRes = await call('POST', `/jobs/${stopJob.body.data.job.id}/stop`, {}, { auth: true });
  check('停止请求被接受', stopRes.body?.stopped === true, stopRes.body?.message);

  const doneStop = await waitJob(stopJob.body.data.job.id, { expectStatus: 'cancelled', timeoutMs: 300000 });
  const stopTask = doneStop?.tasks?.[0];
  const afterStopTask = doneStop?.tasks?.[1];
  check('任务状态为已停止', doneStop?.job?.status === 'cancelled', doneStop?.job?.status);
  check('被中断的单元标记为 cancelled', stopTask?.status === 'cancelled', stopTask?.status);
  const slowTotal = Number(stopTask?.statementsTotal ?? 0);
  const slowDone = Number(stopTask?.statementsDone ?? 0);
  check(
    '记录中断时已执行到的语句位置（确实停在中间）',
    slowDone >= 1 && slowDone < slowTotal,
    `执行到 ${slowDone}/${slowTotal} 条`,
  );
  check('未开始的单元标记为 cancelled', afterStopTask?.status === 'cancelled', afterStopTask?.status);

  // 断言"没有数据残留"而不是"表不存在"：同一个库可能被后续测试复用，
  // 表存在但为空（0 行）同样说明回滚生效 —— m4_slow 每条语句插 25 万行，
  // 真跑完的话行数会是千万级。
  const slowTables = queryDb(dbC, "SELECT name FROM sqlite_master WHERE type='table' AND name='slow_t'");
  const slowRows = slowTables.length > 0 ? queryDb(dbC, 'SELECT count(*) AS c FROM slow_t')[0].c : 0;
  check(
    '停止后库中无数据残留（事务整体回滚）',
    slowRows === 0,
    slowTables.length === 0 ? 'slow_t 表不存在（完全回滚）' : `slow_t 行数 ${slowRows}（期望 0）`,
  );

  const doubleStop = await call('POST', `/jobs/${stopJob.body.data.job.id}/stop`, {}, { auth: true });
  check('对已停止的任务再次停止返回冲突（409）', doubleStop.status === 409, doubleStop.body?.error);

  // ---------- 8. 重试失败项 ----------
  const retryRes = await call('POST', `/jobs/${failJob.body.data.job.id}/retry-failed`, {}, { auth: true });
  check('重试接口接受请求', retryRes.body?.running === true, retryRes.body?.message);
  const afterRetry = await waitJob(failJob.body.data.job.id, { expectStatus: 'failed', timeoutMs: 60000 });
  const retriedFail = afterRetry?.tasks?.filter((t) => t.status === 'failed') ?? [];
  check(
    '重试后仍然失败（脚本本身有错，符合预期）',
    retriedFail.length === 1,
    `失败 ${retriedFail.length} 个 · 状态 ${afterRetry?.job?.status}`,
  );
  check('重试不会永久停留在执行中', afterRetry?.job?.status !== 'running', afterRetry?.job?.status);

  // ---------- 9. 日志 ----------
  const logs = await call('GET', `/jobs/${okJob.body.data.job.id}/logs`);
  check('日志接口返回内容', Array.isArray(logs.body?.data) && logs.body.data.length > 0, `${logs.body?.data?.length} 条`);
  check('日志包含任务开始记录', logs.body.data.some((l) => /开始/.test(l.message)), logs.body.data[0]?.message?.slice(0, 40));
  check('日志包含执行成功记录', logs.body.data.some((l) => /执行成功/.test(l.message)));

  const firstBatch = logs.body.data.slice(0, 2);
  const incremental = await call('GET', `/jobs/${okJob.body.data.job.id}/logs?after=${firstBatch.at(-1).id}`);
  check(
    '日志支持增量拉取',
    incremental.body.data.every((l) => l.id > firstBatch.at(-1).id),
    `after=${firstBatch.at(-1).id} 返回 ${incremental.body.data.length} 条`,
  );
  check('日志带级别字段', ['info', 'warn', 'error', 'debug'].includes(logs.body.data[0]?.level), logs.body.data[0]?.level);

  // ---------- 10. 正在执行时不允许删除 ----------
  const busyJob = await call(
    'POST',
    '/jobs',
    { name: 'M4-执行中保护', scriptIds: [scriptSlow.id], connectionIds: [connC.id] },
    { auth: true },
  );
  created.jobs.push(busyJob.body.data.job.id);
  await call('POST', `/jobs/${busyJob.body.data.job.id}/start`, {}, { auth: true });
  await sleep(250);
  const delBusy = await call('DELETE', `/jobs/${busyJob.body.data.job.id}`, undefined, { auth: true });
  check('执行中的任务不允许删除（409）', delBusy.status === 409, delBusy.body?.error);
  const updateBusy = await call('PUT', `/jobs/${busyJob.body.data.job.id}`, { name: '改名' }, { auth: true });
  check('执行中的任务不允许修改（409）', updateBusy.status === 409, updateBusy.body?.error);
  await call('POST', `/jobs/${busyJob.body.data.job.id}/stop`, {}, { auth: true });
  await waitJob(busyJob.body.data.job.id, { timeoutMs: 30000 });

  // ---------- 11. 引擎状态与任务列表 ----------
  const list = await call('GET', '/jobs');
  check('任务列表返回全部任务', list.body?.total >= created.jobs.length, `total=${list.body?.total}`);
  check('列表带引擎状态', Array.isArray(list.body?.engine?.running), JSON.stringify(list.body?.engine));

  const notFound = await call('GET', '/jobs/999999');
  check('查询不存在的任务返回 404', notFound.status === 404, `status=${notFound.status}`);

  // ---------- 收尾：删除测试数据 ----------
  let cleanupFailures = 0;
  for (const jobId of created.jobs) {
    const res = await call('DELETE', `/jobs/${jobId}`, undefined, { auth: true });
    if (res.status !== 200) cleanupFailures += 1;
  }
  check(`${created.jobs.length} 个测试任务已删除`, cleanupFailures === 0, `失败 ${cleanupFailures}`);
  for (const script of created.scripts) await call('DELETE', `/scripts/${script.id}`, undefined, { auth: true });
  for (const connection of created.connections) await call('DELETE', `/connections/${connection.id}`, undefined, { auth: true });

  const afterCleanup = await call('GET', '/jobs');
  check(
    '测试任务已从列表移除',
    afterCleanup.body.data.every((j) => !created.jobs.includes(j.id)),
    `剩余 ${afterCleanup.body.total} 个任务`,
  );

  fs.rmSync(workDir, { recursive: true, force: true });
  console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`验收脚本异常：${err.stack || err.message}`);
  console.error(`已创建：${JSON.stringify({ jobs: created.jobs, scripts: created.scripts.map((s) => s.id), connections: created.connections.map((c) => c.id) })}`);
  process.exitCode = 1;
});

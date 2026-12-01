// M6 端到端验收：模拟使用者的完整使用流程
//
// 与 verify-m2/3/4 的区别：那些是"按模块验收"，这个是"按用户操作顺序走一遍"，
// 并且每一步都用直连数据库的方式核对真实结果（而不是只看接口返回）。
//
// 流程：准备一个真实库 -> 建连接 -> 上传升级脚本 -> 测试连接 ->
//       建任务（含矩阵预览）-> 执行 -> 核对数据 -> 停止一次 -> 重试 -> 清理
//
// 用法：node scripts/verify-e2e.mjs    （服务需在运行）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { BASE, dataDir, readToken, workDir } from './_shared.mjs';

const token = readToken();
const workPath = workDir('.verify-e2e');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (text) => console.log(`\n${text}`);

async function call(method, apiPath, body, { auth = true, retries = 3 } = {}) {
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
      lastError = err;
      if (attempt < retries) await sleep(200);
    }
  }
  throw new Error(`${method} ${apiPath} 失败：${lastError?.message}`);
}

async function uploadScript(name, content) {
  const form = new FormData();
  form.append('file', new Blob([content]), name);
  form.append('dbType', 'sqlite');
  const res = await fetch(`${BASE}/api/scripts/upload`, {
    method: 'POST',
    headers: { 'x-runbook-token': token },
    body: form,
  });
  const body = await res.json();
  return body.data?.[0];
}

const query = (file, sql) => {
  const db = new DatabaseSync(file);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};

async function waitJob(jobId, { timeoutMs = 120000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let detail = null;
  while (Date.now() < deadline) {
    const res = await call('GET', `/jobs/${jobId}`);
    detail = res.body?.data;
    if (['success', 'failed', 'cancelled', 'interrupted'].includes(detail?.job?.status) && res.body.running !== true) {
      return detail;
    }
    await sleep(120);
  }
  return detail;
}

const created = { connection: null, scripts: [], jobs: [] };

/** 清理上一次异常中断留下的验收数据，让脚本可以反复运行 */
async function cleanupStale() {
  const jobs = await call('GET', '/jobs');
  for (const job of jobs.body.data ?? []) {
    if (String(job.name).startsWith('e2e-')) {
      await call('POST', `/jobs/${job.id}/stop`, {}, { retries: 0 }).catch(() => {});
      await call('DELETE', `/jobs/${job.id}`);
    }
  }
  const connections = await call('GET', '/connections');
  for (const conn of connections.body.data ?? []) {
    if (String(conn.name).startsWith('e2e-')) await call('DELETE', `/connections/${conn.id}`);
  }
  const scripts = await call('GET', '/scripts');
  for (const script of scripts.body.data ?? []) {
    if (String(script.name).startsWith('e2e_')) await call('DELETE', `/scripts/${script.id}`);
  }
}

async function main() {
  fs.rmSync(workPath, { recursive: true, force: true });
  fs.mkdirSync(workPath, { recursive: true });
  await cleanupStale();

  // 目标库：一个带初始数据的 SQLite 库（模拟"已有业务系统"）
  const dbFile = path.join(workPath, `app-${Date.now().toString(36)}.sqlite`);
  const seed = new DatabaseSync(dbFile);
  seed.exec(`
    CREATE TABLE customer (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      city TEXT
    );
    INSERT INTO customer (name, city) VALUES ('张三', '重庆'), ('李四', '成都');
  `);
  seed.close();

  // ---------- 步骤 1：配置数据库连接 ----------
  step('步骤 1：配置数据库连接');
  const created1 = await call('POST', '/connections', {
    name: 'e2e-业务库',
    type: 'sqlite',
    database: dbFile,
    groupName: '端到端验收',
    remark: '模拟已有业务库',
    testAfterCreate: true,
  });
  created.connection = created1.body.data;
  check('创建连接成功', created1.status === 201, `id=${created.connection?.id}`);
  check('创建时即完成连通性测试', created1.body.tested === true);
  check('连接状态为在线', created.connection?.status === 'online', created.connection?.statusMessage);
  check('显示服务端版本', /SQLite/.test(created.connection?.serverVersion ?? ''), created.connection?.serverVersion);

  // ---------- 步骤 2：上传升级脚本 ----------
  step('步骤 2：上传升级脚本');
  const upgrade = await uploadScript(
    'e2e_升级_加会员等级.sql',
    [
      '-- 需求：客户表增加会员等级与积分，并给存量客户补默认值',
      'ALTER TABLE customer ADD COLUMN level TEXT;',
      'ALTER TABLE customer ADD COLUMN points INTEGER DEFAULT 0;',
      "UPDATE customer SET level = '普通', points = 100 WHERE level IS NULL;",
      'CREATE TABLE IF NOT EXISTS upgrade_log (version TEXT, applied_at TEXT);',
      "INSERT OR REPLACE INTO upgrade_log VALUES ('2.0.0', datetime('now','localtime'));",
    ].join('\n'),
  );
  created.scripts.push(upgrade);
  check('上传成功', Boolean(upgrade?.id), `id=${upgrade?.id}`);
  check(
    '上传后即时统计出语句数（小文件不等查看详情）',
    upgrade?.statementCount === 5,
    `${upgrade?.statementCount} 条`,
  );

  const detail = await call('GET', `/scripts/${upgrade.id}`);
  check('切分方言识别为 standard（SQLite）', detail.body.summary?.dialect === 'standard', detail.body.summary?.dialect);
  check('语句分类统计正确', detail.body.summary?.byKind?.ddl === 3 && detail.body.summary?.byKind?.dml === 2, JSON.stringify(detail.body.summary?.byKind));

  // ---------- 步骤 3：测试连接（页面上那个按钮）----------
  step('步骤 3：在连接页测试连通性');
  const tested = await call('POST', `/connections/${created.connection.id}/test`, {});
  check('测试连接返回在线', tested.body?.data?.status === 'online', `${tested.body?.data?.latencyMs}ms`);

  // ---------- 步骤 4：创建升级任务 ----------
  step('步骤 4：创建升级任务');
  const preview = await call('POST', '/jobs/preview', {
    scriptIds: [upgrade.id],
    connectionIds: [created.connection.id],
  });
  check('执行矩阵预览可用', preview.body?.matrix?.length === 1, `${preview.body?.totals?.tasks} 个执行单元`);
  check('预演标注该库支持事务回滚', preview.body?.matrix?.[0]?.transactionalDdl === true, preview.body?.matrix?.[0]?.typeLabel);

  const jobRes = await call('POST', '/jobs', {
    name: 'e2e-业务库升级到 v2.0.0',
    description: '端到端验收：客户表增加会员等级与积分',
    scriptIds: [upgrade.id],
    connectionIds: [created.connection.id],
    concurrency: 1,
    stopOnError: true,
  });
  created.jobs.push(jobRes.body.data.job.id);
  check('任务创建成功', jobRes.status === 201, `id=${jobRes.body.data.job.id}`);
  check('任务初始状态为待执行', jobRes.body.data.job.status === 'pending');

  // ---------- 步骤 5：执行并观察进度 ----------
  step('步骤 5：执行任务');
  const beforeAlter = query(dbFile, 'PRAGMA table_info(customer)').map((c) => c.name);
  check('执行前 customer 表只有 3 列', beforeAlter.length === 3, beforeAlter.join(','));

  const started = await call('POST', `/jobs/${jobRes.body.data.job.id}/start`, {});
  check('启动请求立即返回', started.status === 200 && started.body.running === true, `任务状态 ${started.body?.data?.job?.status}`);

  const finished = await waitJob(jobRes.body.data.job.id);
  check('任务执行成功', finished.job.status === 'success', finished.job.status);
  check('执行单元状态为成功', finished.tasks[0].status === 'success', finished.tasks[0].status);
  check('记录了 5 条语句全部完成', finished.tasks[0].statementsDone === 5 && finished.tasks[0].statementsTotal === 5, `${finished.tasks[0].statementsDone}/${finished.tasks[0].statementsTotal}`);
  check('记录了影响行数', Number(finished.tasks[0].rowsAffected) > 0, `${finished.tasks[0].rowsAffected} 行`);
  check('记录了执行耗时', Number(finished.tasks[0].durationMs) >= 0, `${finished.tasks[0].durationMs}ms`);

  // ---------- 步骤 6：核对真实数据变更 ----------
  step('步骤 6：直接查库核对升级结果');
  const columns = query(dbFile, 'PRAGMA table_info(customer)').map((c) => c.name);
  check('新增列 level 已生效', columns.includes('level'), columns.join(','));
  check('新增列 points 已生效', columns.includes('points'));

  const rows = query(dbFile, 'SELECT name, level, points FROM customer ORDER BY id');
  check('存量数据已补齐会员等级', rows.every((r) => r.level === '普通'), JSON.stringify(rows));
  check('存量数据已补齐积分', rows.every((r) => r.points === 100), JSON.stringify(rows.map((r) => r.points)));

  const log = query(dbFile, 'SELECT version FROM upgrade_log');
  check('升级版本号已写入业务库', log[0]?.version === '2.0.0', JSON.stringify(log));

  const logs = await call('GET', `/jobs/${jobRes.body.data.job.id}/logs`);
  check('执行日志完整', logs.body.data.some((l) => /执行成功/.test(l.message)), `${logs.body.data.length} 条日志`);

  // ---------- 步骤 7：升级脚本重复执行（幂等性提示）----------
  step('步骤 7：重复执行同一脚本（验证失败被如实报告）');
  const repeat = await call('POST', '/jobs', {
    name: 'e2e-重复执行',
    scriptIds: [upgrade.id],
    connectionIds: [created.connection.id],
  });
  created.jobs.push(repeat.body.data.job.id);
  await call('POST', `/jobs/${repeat.body.data.job.id}/start`, {});
  const repeated = await waitJob(repeat.body.data.job.id);

  check('重复执行被如实标记为失败', repeated.job.status === 'failed', repeated.job.status);
  const repeatTask = repeated.tasks[0];
  check('失败原因可读（列已存在）', /duplicate column|already exists/i.test(repeatTask.errorMessage ?? ''), repeatTask.errorMessage);
  check('记录了失败语句行号', Number(repeatTask.errorLine) > 0, `第 ${repeatTask.errorLine} 行`);
  check('记录了失败语句内容', /ALTER TABLE customer/.test(repeatTask.errorStatement ?? ''), (repeatTask.errorStatement ?? '').slice(0, 60));
  check('事务策略下已整体回滚（无半成品变更）', (() => {
    const cols = query(dbFile, 'PRAGMA table_info(customer)').map((c) => c.name);
    return cols.filter((c) => c === 'level').length === 1;
  })(), 'level 列仍只有一份');

  // ---------- 步骤 8：随时停止 ----------
  step('步骤 8：随时停止（构造一个长任务）');
  const longStatements = [
    'CREATE TABLE IF NOT EXISTS e2e_bulk (id INTEGER PRIMARY KEY);',
    ...Array.from(
      { length: 60 },
      (_, i) =>
        `INSERT INTO e2e_bulk (id) SELECT ${i * 250000} + x FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 250000) SELECT x FROM c);`,
    ),
  ].join('\n');
  const longScript = await uploadScript('e2e_长任务.sql', longStatements);
  created.scripts.push(longScript);

  const stopRes = await call('POST', '/jobs', {
    name: 'e2e-停止验证',
    scriptIds: [longScript.id],
    connectionIds: [created.connection.id],
  });
  created.jobs.push(stopRes.body.data.job.id);
  await call('POST', `/jobs/${stopRes.body.data.job.id}/start`, {});

  // 等引擎真的推进起来
  let progressed = 0;
  for (let i = 0; i < 300; i += 1) {
    const probe = await call('GET', `/jobs/${stopRes.body.data.job.id}`, undefined, { retries: 1 });
    progressed = Number(probe.body?.data?.tasks?.[0]?.statementsDone ?? 0);
    if (progressed >= 1) break;
    await sleep(50);
  }
  const stopStartedAt = Date.now();
  const stopped = await call('POST', `/jobs/${stopRes.body.data.job.id}/stop`, {});
  check('停止请求被接受', stopped.body?.stopped === true, stopped.body?.message);
  const stoppedDetail = await waitJob(stopRes.body.data.job.id);
  check('停止响应及时（未等脚本跑完）', Date.now() - stopStartedAt < 10000, `${Date.now() - stopStartedAt}ms`);
  check('任务状态为已停止', stoppedDetail.job.status === 'cancelled', stoppedDetail.job.status);
  check(
    '记录中断位置（确实停在中间）',
    Number(stoppedDetail.tasks[0].statementsDone) >= 1 && Number(stoppedDetail.tasks[0].statementsDone) < 61,
    `执行到 ${stoppedDetail.tasks[0].statementsDone}/61 条`,
  );
  // 表可能压根没建出来（回滚成功），因此先确认表存在再计行数
  const bulkTables = query(dbFile, "SELECT name FROM sqlite_master WHERE name='e2e_bulk'");
  const bulkRows = bulkTables.length > 0 ? query(dbFile, 'SELECT count(*) AS c FROM e2e_bulk')[0].c : 0;
  check('停止后无数据残留（事务回滚）', bulkRows === 0, bulkTables.length === 0 ? 'e2e_bulk 表不存在' : `e2e_bulk 行数 ${bulkRows}`);

  // ---------- 步骤 9：清理 ----------
  step('步骤 9：清理验收数据');
  let cleanupFailures = 0;
  for (const jobId of created.jobs) {
    const res = await call('DELETE', `/jobs/${jobId}`);
    if (res.status !== 200) cleanupFailures += 1;
  }
  for (const script of created.scripts) await call('DELETE', `/scripts/${script.id}`);
  await call('DELETE', `/connections/${created.connection.id}`);
  check('测试数据已清理', cleanupFailures === 0, `失败 ${cleanupFailures}`);

  const finalJobs = await call('GET', '/jobs');
  check('任务列表已无本次测试数据', finalJobs.body.data.every((j) => !created.jobs.includes(j.id)), `剩余 ${finalJobs.body.total} 个任务`);

  fs.rmSync(workPath, { recursive: true, force: true });

  console.log(`\n${'='.repeat(60)}`);
  console.log(`端到端验收：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  console.log(`${'='.repeat(60)}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch(async (err) => {
  console.error(`\n验收脚本异常：${err.stack || err.message}`);
  console.error(`已创建的数据：${JSON.stringify({
    connection: created.connection?.id,
    scripts: created.scripts.map((s) => s?.id),
    jobs: created.jobs,
  })}`);
  process.exitCode = 1;
});

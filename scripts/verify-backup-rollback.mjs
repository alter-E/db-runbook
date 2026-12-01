// 备份/回滚脚本关联与任务动作验收。
// 前置：服务已在运行（npm run start:bg）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { BASE, dataDir, readToken } from './_shared.mjs';

const token = readToken();
const suffix = Date.now().toString(36);
const sqliteFile = path.join(dataDir, `verify-backup-rollback-${suffix}.sqlite`);

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function call(method, apiPath, body, { auth = false } = {}) {
  const headers = { accept: 'application/json' };
  if (auth) headers['x-runbook-token'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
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
}

function queryDb(sql) {
  const db = new DatabaseSync(sqliteFile);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

async function waitJob(jobId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await call('GET', `/jobs/${jobId}`);
    const job = res.body?.data?.job;
    if (job && ['success', 'failed', 'cancelled', 'interrupted'].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return null;
}

const createdJobs = [];
const createdScripts = [];
let connectionId = null;

async function main() {
  const upgrade = await call(
    'POST',
    '/scripts',
    {
      name: `verify-related-upgrade-${suffix}`,
      dbType: 'sqlite',
      sql: `CREATE TABLE product (id INTEGER PRIMARY KEY, name TEXT);\nINSERT INTO product (id, name) VALUES (1, 'upgraded');`,
    },
    { auth: true },
  );
  const backup = await call(
    'POST',
    '/scripts',
    {
      name: `verify-related-backup-${suffix}`,
      dbType: 'sqlite',
      sql: `CREATE TABLE backup_marker (source TEXT, created_at TEXT);\nINSERT INTO backup_marker VALUES ('upgrade', datetime('now'));`,
    },
    { auth: true },
  );
  const rollback = await call(
    'POST',
    '/scripts',
    {
      name: `verify-related-rollback-${suffix}`,
      dbType: 'sqlite',
      sql: `DROP TABLE IF EXISTS product;\nCREATE TABLE rollback_marker (source TEXT, created_at TEXT);\nINSERT INTO rollback_marker VALUES ('upgrade', datetime('now'));`,
    },
    { auth: true },
  );

  for (const [label, res] of [['升级', upgrade], ['备份', backup], ['回滚', rollback]]) {
    check(`创建${label}脚本`, res.status === 201 && Boolean(res.body?.data?.id), res.body?.error);
    if (res.body?.data?.id) createdScripts.push(res.body.data.id);
  }

  const upgradeId = upgrade.body?.data?.id;
  const backupId = backup.body?.data?.id;
  const rollbackId = rollback.body?.data?.id;

  const selfRelation = await call(
    'PUT',
    `/scripts/${upgradeId}`,
    { backupScriptId: upgradeId },
    { auth: true },
  );
  check('脚本不能关联自身', selfRelation.status === 400 && /自身/.test(selfRelation.body?.error ?? ''), selfRelation.body?.error);

  const linked = await call(
    'PUT',
    `/scripts/${upgradeId}`,
    { backupScriptId: backupId, rollbackScriptId: rollbackId },
    { auth: true },
  );
  check(
    '可后续补充备份/回滚脚本关联',
    linked.body?.data?.backupScriptId === backupId && linked.body?.data?.rollbackScriptId === rollbackId,
    JSON.stringify(linked.body?.data),
  );

  const connection = await call(
    'POST',
    '/connections',
    { name: `verify-related-conn-${suffix}`, type: 'sqlite', database: sqliteFile },
    { auth: true },
  );
  connectionId = connection.body?.data?.id;
  check('创建 SQLite 验收连接', Boolean(connectionId), connection.body?.error);

  const source = await call(
    'POST',
    '/jobs',
    { name: `verify-related-job-${suffix}`, scriptIds: [upgradeId], connectionIds: [connectionId] },
    { auth: true },
  );
  const sourceJobId = source.body?.data?.job?.id;
  if (sourceJobId) createdJobs.push(sourceJobId);
  check('创建升级任务', Boolean(sourceJobId), source.body?.error);

  // 本用例先补充关联，因此这里用新任务验证缺失提示。
  const bareUpgrade = await call(
    'POST',
    '/scripts',
    { name: `verify-related-bare-${suffix}`, dbType: 'sqlite', sql: 'SELECT 1;' },
    { auth: true },
  );
  const bareScriptId = bareUpgrade.body?.data?.id;
  if (bareScriptId) createdScripts.push(bareScriptId);
  const bareJob = await call(
    'POST',
    '/jobs',
    { name: `verify-related-bare-job-${suffix}`, scriptIds: [bareScriptId], connectionIds: [connectionId] },
    { auth: true },
  );
  const bareJobId = bareJob.body?.data?.job?.id;
  if (bareJobId) createdJobs.push(bareJobId);
  const bareBackup = await call('POST', `/jobs/${bareJobId}/backup`, {}, { auth: true });
  const bareRollback = await call('POST', `/jobs/${bareJobId}/rollback`, {}, { auth: true });
  check(
    '缺少备份脚本时给出明确错误',
    bareBackup.status === 400 && /未关联备份脚本/.test(bareBackup.body?.error ?? ''),
    bareBackup.body?.error,
  );
  check(
    '缺少回滚脚本时给出明确错误',
    bareRollback.status === 400 && /未关联回滚脚本/.test(bareRollback.body?.error ?? ''),
    bareRollback.body?.error,
  );
  const backupAction = await call('POST', `/jobs/${sourceJobId}/backup`, {}, { auth: true });
  const backupJobId = backupAction.body?.data?.job?.id;
  if (backupJobId) createdJobs.push(backupJobId);
  check('备份按钮创建并启动备份任务', backupAction.status === 200 && Boolean(backupJobId), backupAction.body?.error);
  const backupDone = backupJobId ? await waitJob(backupJobId) : null;
  check('备份任务执行成功', backupDone?.status === 'success', backupDone?.status);
  check('备份脚本已生效', queryDb(`SELECT count(*) AS c FROM backup_marker`)[0]?.c === 1);

  const upgradeStart = await call('POST', `/jobs/${sourceJobId}/start`, {}, { auth: true });
  check('升级任务启动成功', upgradeStart.status === 200, upgradeStart.body?.error);
  const upgradeDone = sourceJobId ? await waitJob(sourceJobId) : null;
  check('升级任务执行成功', upgradeDone?.status === 'success', upgradeDone?.status);
  check('升级脚本已生效', queryDb(`SELECT count(*) AS c FROM product`)[0]?.c === 1);

  const rollbackAction = await call('POST', `/jobs/${sourceJobId}/rollback`, {}, { auth: true });
  const rollbackJobId = rollbackAction.body?.data?.job?.id;
  if (rollbackJobId) createdJobs.push(rollbackJobId);
  check('回滚按钮创建并启动回滚任务', rollbackAction.status === 200 && Boolean(rollbackJobId), rollbackAction.body?.error);
  const rollbackDone = rollbackJobId ? await waitJob(rollbackJobId) : null;
  check('回滚任务执行成功', rollbackDone?.status === 'success', rollbackDone?.status);
  check(
    '回滚脚本已删除升级表并写入回滚标记',
    queryDb("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='product'")[0]?.c === 0 &&
      queryDb('SELECT count(*) AS c FROM rollback_marker')[0]?.c === 1,
  );

  console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

async function cleanup() {
  for (const jobId of [...new Set(createdJobs)]) {
    await call('DELETE', `/jobs/${jobId}`, undefined, { auth: true }).catch(() => {});
  }
  if (connectionId) await call('DELETE', `/connections/${connectionId}`, undefined, { auth: true }).catch(() => {});
  for (const scriptId of [...new Set(createdScripts)]) {
    await call('DELETE', `/scripts/${scriptId}`, undefined, { auth: true }).catch(() => {});
  }
  for (const file of [sqliteFile, `${sqliteFile}-wal`, `${sqliteFile}-shm`]) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
  }
}

try {
  await main();
} catch (err) {
  console.error(`验收脚本异常：${err.stack || err.message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}

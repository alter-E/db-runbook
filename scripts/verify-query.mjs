// 只读 SQL 查询验收：真实创建 SQLite 库与连接，验证执行、拒绝、失败日志和日志留存。
//
// 用法：先启动服务，再执行 node scripts/verify-query.mjs
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { BASE, readToken, workDir } from './_shared.mjs';

const token = readToken();
const workPath = workDir('.verify-query');
const connectionName = `verify-query-${Date.now().toString(36)}`;
let connectionId = null;
let failures = 0;

const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function call(method, apiPath, body) {
  const headers = { accept: 'application/json', 'x-runbook-token': token };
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

async function cleanupStale() {
  const list = await call('GET', '/connections');
  for (const connection of list.body?.data ?? []) {
    if (String(connection.name).startsWith('verify-query-')) {
      await call('DELETE', `/connections/${connection.id}`).catch(() => {});
    }
  }
}

try {
  fs.rmSync(workPath, { recursive: true, force: true });
  fs.mkdirSync(workPath, { recursive: true });
  await cleanupStale();

  const dbFile = path.join(workPath, 'query-target.sqlite');
  const seed = new DatabaseSync(dbFile);
  seed.exec(`
    CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT, city TEXT);
    INSERT INTO customer (id, name, city) VALUES (1, '张三', '重庆'), (2, '李四', '成都');
  `);
  seed.close();

  const created = await call('POST', '/connections', {
    name: connectionName,
    type: 'sqlite',
    database: dbFile,
    enabled: true,
    remark: '只读 SQL 查询验收',
  });
  connectionId = created.body?.data?.id ?? null;
  check('创建 SQLite 测试连接', created.status === 201 && Boolean(connectionId), `id=${connectionId}`);

  const selected = await call('POST', '/query/execute', {
    connectionId,
    sql: 'SELECT id, name, city FROM customer ORDER BY id',
  });
  check('执行 SELECT 成功', selected.status === 200 && selected.body?.ok === true, `status=${selected.status}`);
  check('返回正确行数', selected.body?.data?.rowCount === 2, `rows=${selected.body?.data?.rowCount}`);
  check(
    '返回列与数据正确',
    selected.body?.data?.columns?.join(',') === 'id,name,city' &&
      selected.body?.data?.rows?.[0]?.name === '张三',
  );

  const cte = await call('POST', '/query/execute', {
    connectionId,
    sql: 'WITH x(n) AS (VALUES (1), (2)) SELECT n FROM x ORDER BY n',
  });
  check('执行 WITH ... SELECT 成功', cte.status === 200 && cte.body?.data?.rowCount === 2);

  const rejected = await call('POST', '/query/execute', {
    connectionId,
    sql: 'UPDATE customer SET city = \'非法写入\' WHERE id = 1',
  });
  check(
    '拒绝非查询语句',
    rejected.status === 400 &&
      ['ONLY_SELECT_ALLOWED', 'WRITE_KEYWORD_REJECTED'].includes(rejected.body?.code),
    rejected.body?.error,
  );

  const multiple = await call('POST', '/query/execute', {
    connectionId,
    sql: 'SELECT 1; DELETE FROM customer',
  });
  check('拒绝多语句', multiple.status === 400 && multiple.body?.code === 'MULTIPLE_STATEMENTS');

  const failed = await call('POST', '/query/execute', {
    connectionId,
    sql: 'SELECT * FROM table_that_does_not_exist',
  });
  check('数据库执行错误返回 502', failed.status === 502 && failed.body?.code === 'QUERY_EXECUTION_FAILED');

  const logs = await call('GET', `/query/logs?connectionId=${connectionId}&limit=20`);
  const statuses = (logs.body?.data ?? []).map((item) => item.status);
  check('查询日志可读取', logs.status === 200 && logs.body?.total >= 5, `total=${logs.body?.total}`);
  check(
    '成功、失败、拒绝三类日志均已记录',
    statuses.includes('success') && statuses.includes('error') && statuses.includes('rejected'),
    statuses.join(','),
  );

  const deleted = await call('DELETE', `/connections/${connectionId}`);
  check('删除测试连接', deleted.status === 200);
  connectionId = null;

  const retained = await call('GET', `/query/logs?connectionId=${created.body.data.id}&limit=20`);
  check('连接删除后执行日志仍保留', retained.status === 200 && retained.body?.total >= 5);
} catch (err) {
  check('验收脚本未抛异常', false, err.message);
} finally {
  if (connectionId) await call('DELETE', `/connections/${connectionId}`).catch(() => {});
  fs.rmSync(workPath, { recursive: true, force: true });
}

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

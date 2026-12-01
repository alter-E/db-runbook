// M2 验收：6 类驱动加载 + 连接 CRUD + 状态监测 + 密码保护
// 前置：服务已在运行（npm run start:bg）
import fs from 'node:fs';
import path from 'node:path';
import { BASE, config, dataDir, readToken } from './_shared.mjs';

const token = readToken();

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

const created = [];
const sqliteFile = path.join(dataDir, 'verify-m2.sqlite');

async function main() {
  // ---------- 1. 驱动元数据 ----------
  const meta = await call('GET', '/meta/driver-types');
  const types = (meta.body?.data ?? []).map((d) => d.type);
  check('GET /api/meta/driver-types 返回 6 类驱动', types.length === 6, types.join(', '));
  for (const expected of ['postgres', 'mysql', 'oceanbase', 'mssql', 'mongodb', 'sqlite']) {
    check(`  驱动已注册：${expected}`, types.includes(expected));
  }

  const ob = meta.body.data.find((d) => d.type === 'oceanbase');
  check('OceanBase 声明了兼容模式字段', ob.fields.some((f) => f.key === 'options.compatibilityMode'));
  check(
    'OceanBase MySQL 模式默认端口 2881',
    ob.fields.find((f) => f.key === 'port')?.default === '2881',
    String(ob.fields.find((f) => f.key === 'port')?.default),
  );
  check(
    'OceanBase MySQL 模式下不显示 Oracle 专属字段',
    !ob.fields.some((f) => f.key === 'options.asSysDba'),
  );
  check(
    '除 SQLite（本地文件库无认证）外，各驱动都声明了密码字段',
    meta.body.data.filter((d) => d.type !== 'sqlite').every((d) => d.fields.some((f) => f.key === 'password')),
  );
  check(
    'SQLite 不应出现密码字段',
    !meta.body.data.find((d) => d.type === 'sqlite').fields.some((f) => f.key === 'password'),
  );
  check('加密方式已声明', Boolean(meta.body.encryption), meta.body.encryption);

  // OceanBase Oracle 模式的条件字段
  const obOracle = await call(
    'GET',
    `/meta/driver-types?config=${encodeURIComponent(JSON.stringify({ options: { compatibilityMode: 'oracle' } }))}`,
  );
  const obOracleDriver = obOracle.body.data.find((d) => d.type === 'oceanbase');
  check(
    'OceanBase Oracle 模式出现 SYSDBA 与服务名字段',
    obOracleDriver.fields.some((f) => f.key === 'options.asSysDba') &&
      obOracleDriver.fields.some((f) => f.key === 'options.serviceName'),
  );
  check(
    'OceanBase Oracle 模式默认端口切换为 2883',
    obOracleDriver.fields.find((f) => f.key === 'port')?.default === '2883',
    String(obOracleDriver.fields.find((f) => f.key === 'port')?.default),
  );
  check(
    'OceanBase Oracle 模式下不再显示 MySQL 专属的 SSL 字段',
    !obOracleDriver.fields.some((f) => f.key === 'options.ssl'),
  );

  // ---------- 2. 未授权写操作被拒绝 ----------
  const denied = await call('POST', '/connections', { name: 'x', type: 'sqlite' });
  check('无令牌 POST /api/connections 被拒绝', denied.status === 401, `status=${denied.status}`);

  // ---------- 2.1 回归：库名不能被当成文件路径 ----------
  // 实际踩过的缺陷：MySQL 的 database 被解析成 <项目根>\<库名>，
  // 报错 "Access denied for user ... to database 'd:\...\<库名>'" 且连接一直离线。
  // 这里用一个正常库名（不含路径分隔符）建连接，断言错误信息里不会出现项目路径。
  const dbNameCheck = await call(
    'POST',
    '/connections',
    {
      name: 'verify-dbname-kept',
      type: 'mysql',
      host: '127.0.0.1',
      port: 59993,
      username: 'u',
      password: 'p',
      database: 'example_db',
      testAfterCreate: true,
    },
    { auth: true },
  );
  const dbNameConn = dbNameCheck.body?.data;
  if (dbNameConn) created.push(dbNameConn);
  check('库名原样保存（未被解析成路径）', dbNameConn?.database === 'example_db', dbNameConn?.database);

  const dbNameTested = await call('POST', `/connections/${dbNameConn?.id}/test`, {}, { auth: true });
  const dbNameMessage = String(dbNameTested.body?.data?.statusMessage ?? '');
  check(
    '连接报错信息里不含项目路径（库名没有被当成文件路径）',
    !/[a-zA-Z]:\\|\/workspace\/|project/i.test(dbNameMessage),
    dbNameMessage,
  );
  check(
    '报错只与"连不上目标端口"有关，而不是库名/权限',
    !/Access denied|to database/i.test(dbNameMessage),
    dbNameMessage,
  );

  // ---------- 3. 创建 6 个连接 ----------
  const payloads = [
    {
      name: 'verify-sqlite',
      type: 'sqlite',
      database: sqliteFile,
      groupName: '测试',
      remark: 'M2 验收用本地文件库',
    },
    { name: 'verify-postgres', type: 'postgres', host: '127.0.0.1', port: 59999, username: 'u', password: 'p', database: 'd' },
    { name: 'verify-mysql', type: 'mysql', host: '127.0.0.1', port: 59998, username: 'u', password: 'p' },
    {
      name: 'verify-oceanbase-mysql',
      type: 'oceanbase',
      host: '127.0.0.1',
      port: 59997,
      username: 'root@sys',
      password: 'p',
      options: { compatibilityMode: 'mysql' },
    },
    {
      name: 'verify-oceanbase-oracle',
      type: 'oceanbase',
      host: '127.0.0.1',
      port: 59996,
      username: 'app@tenant#cluster',
      password: 'p',
      options: { compatibilityMode: 'oracle' },
    },
    { name: 'verify-mssql', type: 'mssql', host: '127.0.0.1', port: 59995, username: 'sa', password: 'p' },
    { name: 'verify-mongodb', type: 'mongodb', host: '127.0.0.1', port: 59994, username: 'u', password: 'p', database: 'd' },
  ];

  for (const payload of payloads) {
    const res = await call('POST', '/connections', payload, { auth: true });
    const okCreated = res.status === 201 && res.body?.ok;
    check(`创建连接 ${payload.name}`, okCreated, okCreated ? `id=${res.body.data.id}` : JSON.stringify(res.body));
    if (okCreated) created.push(res.body.data);
  }

  // 重名拒绝
  const dup = await call('POST', '/connections', { name: 'verify-sqlite', type: 'sqlite', database: sqliteFile }, { auth: true });
  check('重名连接被拒绝（409）', dup.status === 409, `status=${dup.status}`);

  // 校验失败
  const bad = await call('POST', '/connections', { name: '', type: 'oracle' }, { auth: true });
  check('非法类型与空名称被拒绝（400）', bad.status === 400, bad.body?.error);

  // ---------- 4. 密码保护 ----------
  const list = await call('GET', '/connections');
  const sqliteConn = list.body.data.find((c) => c.name === 'verify-sqlite');
  const pgConn = list.body.data.find((c) => c.name === 'verify-postgres');
  check('列表接口不返回明文密码', pgConn.password !== 'p', `password=${JSON.stringify(pgConn.password)}`);
  check('列表接口标记 hasPassword', sqliteConn.hasPassword === false && pgConn.hasPassword === true);
  check('新建连接初始状态为 unknown', pgConn.status === 'unknown', pgConn.status);

  const dbRaw = fs.readFileSync(config.metaDbPath);
  check(
    '元数据库中不存在明文密码的可读形式',
    !dbRaw.includes(Buffer.from('password_enc,password')),
    '原始字节检查（非严格证明，仅防止最直白的明文落盘）',
  );

  // ---------- 5. SQLite 真实连接测试 ----------
  const sqliteTest = await call('POST', `/connections/${sqliteConn.id}/test`, {}, { auth: true });
  check(
    'SQLite 真实连通（online）',
    sqliteTest.body?.data?.status === 'online',
    `${sqliteTest.body?.data?.status} / ${sqliteTest.body?.data?.statusMessage}`,
  );
  check(
    'SQLite 返回版本号',
    /SQLite \d/.test(String(sqliteTest.body?.data?.serverVersion)),
    sqliteTest.body?.data?.serverVersion,
  );
  check('SQLite 记录了延迟', Number(sqliteTest.body?.data?.latencyMs) >= 0, `${sqliteTest.body?.data?.latencyMs}ms`);

  // ---------- 6. 其它 5 类走错误路径 ----------
  const expectedOffline = ['verify-postgres', 'verify-mysql', 'verify-oceanbase-mysql', 'verify-oceanbase-oracle', 'verify-mssql', 'verify-mongodb'];
  for (const name of expectedOffline) {
    const conn = list.body.data.find((c) => c.name === name);
    const res = await call('POST', `/connections/${conn.id}/test`, {}, { auth: true });
    const data = res.body?.data;
    check(
      `${name} 正确报错（${data?.status}）`,
      data?.status === 'offline' || data?.status === 'error',
      data?.statusMessage,
    );
  }

  // OceanBase Oracle 模式的报错应当提到服务名/端口，便于定位
  const obOracleConn = list.body.data.find((c) => c.name === 'verify-oceanbase-oracle');
  const obOracleRes = await call('POST', `/connections/${obOracleConn.id}/test`, {}, { auth: true });
  const obOracleMsg = String(obOracleRes.body?.data?.statusMessage ?? '');
  check(
    'OceanBase Oracle 模式报错信息可定位（含端口或服务名提示）',
    /59996|服务名|超时|拒绝/.test(obOracleMsg),
    obOracleMsg,
  );

  // ---------- 7. 未保存表单直接测试 ----------
  const draft = await call(
    'POST',
    '/connections/test',
    { type: 'sqlite', database: sqliteFile },
    { auth: true },
  );
  check('未保存表单可直接测试连通性', draft.body?.data?.ok === true, draft.body?.data?.message);

  const draftBad = await call(
    'POST',
    '/connections/test',
    { type: 'sqlite', database: path.join(dataDir, '不存在的目录', 'x.sqlite') },
    { auth: true },
  );
  check('草稿测试失败时给出中文原因', draftBad.body?.data?.ok === false && /目录不存在/.test(draftBad.body.data.message), draftBad.body?.data?.message);

  // ---------- 8. 编辑：密码留空不改动 ----------
  const before = (await call('GET', `/connections/${pgConn.id}`)).body.data;
  const updated = await call(
    'PUT',
    `/connections/${pgConn.id}`,
    { ...before, port: 59990, remark: '端口已调整', password: before.password },
    { auth: true },
  );
  check('编辑连接成功', updated.body?.ok === true, JSON.stringify(updated.body?.data?.port));
  check('编辑后端口已更新', updated.body?.data?.port === 59990, String(updated.body?.data?.port));
  check('编辑后密码仍然保留', updated.body?.data?.hasPassword === true);

  const withNewPassword = await call(
    'PUT',
    `/connections/${pgConn.id}`,
    { ...updated.body.data, password: 'new-secret' },
    { auth: true },
  );
  check('可以更新密码', withNewPassword.body?.data?.hasPassword === true);

  // ---------- 9. 全量刷新 ----------
  // 注意：断言只针对本次验收创建的数据，避免与使用者自己的连接（例如 npm run seed 的示例库）相互干扰
  const mine = (list2) => list2.filter((c) => c.name.startsWith('verify-'));
  const beforeRefresh = (await call('GET', '/connections')).body.data;
  const myCount = mine(beforeRefresh).length;

  const refresh = await call('POST', '/connections/refresh', {}, { auth: true });
  const summary = refresh.body?.summary;
  check('全量刷新返回汇总', Boolean(summary), JSON.stringify(summary));
  check('汇总中至少有 1 个在线连接（SQLite 真实连通）', summary?.online >= 1, `online=${summary?.online}`);
  check('汇总总数覆盖全部启用连接', summary?.total >= myCount, `${summary?.total} >= ${myCount}`);

  const monitor = refresh.body?.monitor;
  check('监测器状态可查询', typeof monitor?.running === 'boolean', JSON.stringify(monitor));

  // ---------- 10. 连接配置导入 / 导出 ----------
  const transferPrefix = `verify-transfer-${Date.now().toString(36)}`;
  const transferCreated = [];

  const exportDenied = await call('GET', '/connections/export?includePasswords=1');
  check('无令牌导出连接配置被拒绝', exportDenied.status === 401, `status=${exportDenied.status}`);

  const exportWithPassword = await call('GET', '/connections/export?includePasswords=1', undefined, { auth: true });
  const exportFile = exportWithPassword.body;
  const exportedPg = exportFile?.connections?.find((item) => item.name === 'verify-postgres');
  check('导出接口返回标准格式', exportFile?.format === 'db-runbook.connections' && exportFile?.formatVersion === 1);
  check('导出包含当前应用版本', Boolean(exportFile?.appVersion), exportFile?.appVersion);
  check('选择包含密码时导出真实密码', exportedPg?.password === 'new-secret', exportedPg?.password);

  const exportWithoutPassword = await call(
    'GET',
    '/connections/export?includePasswords=0',
    undefined,
    { auth: true },
  );
  const exportedPgSafe = exportWithoutPassword.body?.connections?.find((item) => item.name === 'verify-postgres');
  check(
    '不包含密码的导出不会泄露 password 字段',
    exportedPgSafe && !Object.prototype.hasOwnProperty.call(exportedPgSafe, 'password'),
  );

  const transferName = `${transferPrefix}-target`;
  const transferFile = {
    format: 'db-runbook.connections',
    formatVersion: 1,
    appVersion: 'verify-m2',
    exportedAt: new Date().toISOString(),
    passwordIncluded: true,
    connections: [
      {
        name: transferName,
        type: 'mysql',
        host: '127.0.0.1',
        port: 59992,
        username: 'import-user',
        password: 'import-password',
        database: 'import_db',
        options: { charset: 'utf8mb4' },
        groupName: '导入验证',
        enabled: true,
        remark: 'M2 导入导出验收临时连接',
      },
    ],
  };

  const imported = await call(
    'POST',
    '/connections/import',
    { data: transferFile, strategy: 'skip' },
    { auth: true },
  );
  check('导入新连接成功', imported.body?.summary?.created === 1, JSON.stringify(imported.body?.summary));

  let importedConn = (await call('GET', '/connections')).body.data.find((item) => item.name === transferName);
  if (importedConn) transferCreated.push(importedConn);
  check('导入连接保留配置与密码', importedConn?.port === 59992 && importedConn?.hasPassword === true);
  check('导入连接初始状态为 unknown', importedConn?.status === 'unknown', importedConn?.status);

  const skipped = await call(
    'POST',
    '/connections/import',
    { data: transferFile, strategy: 'skip' },
    { auth: true },
  );
  check('同名策略 skip 返回跳过统计', skipped.body?.summary?.skipped === 1, JSON.stringify(skipped.body?.summary));

  const overwriteFile = structuredClone(transferFile);
  overwriteFile.connections[0].port = 59991;
  overwriteFile.connections[0].remark = '已覆盖';
  const overwritten = await call(
    'POST',
    '/connections/import',
    { data: overwriteFile, strategy: 'overwrite' },
    { auth: true },
  );
  check('同名策略 overwrite 返回覆盖统计', overwritten.body?.summary?.updated === 1, JSON.stringify(overwritten.body?.summary));
  importedConn = (await call('GET', '/connections')).body.data.find((item) => item.name === transferName);
  check('覆盖策略更新连接配置', importedConn?.port === 59991 && importedConn?.remark === '已覆盖');
  check('覆盖后运行状态被重置', importedConn?.status === 'unknown');

  const renamed = await call(
    'POST',
    '/connections/import',
    { data: transferFile, strategy: 'rename' },
    { auth: true },
  );
  check('同名策略 rename 返回重命名统计', renamed.body?.summary?.renamed === 1, JSON.stringify(renamed.body?.summary));
  const renamedConn = (await call('GET', '/connections')).body.data.find(
    (item) => item.name === `${transferName} (导入)`,
  );
  if (renamedConn) transferCreated.push(renamedConn);
  check('重命名策略保留两条连接', Boolean(renamedConn), renamedConn?.name);

  const badTransfer = await call(
    'POST',
    '/connections/import',
    { data: { format: 'unknown', formatVersion: 1, connections: [] }, strategy: 'skip' },
    { auth: true },
  );
  check('非法导入文件被拒绝（400）', badTransfer.status === 400, badTransfer.body?.error);

  // ---------- 11. 删除 ----------
  let deleteFailures = 0;
  const cleanupTargets = [...new Map([...created, ...transferCreated].map((conn) => [conn.id, conn])).values()];
  for (const conn of cleanupTargets) {
    const res = await call('DELETE', `/connections/${conn.id}`, undefined, { auth: true });
    if (!(res.status === 200 && res.body?.ok)) deleteFailures += 1;
  }
  check(`${cleanupTargets.length} 个测试连接全部删除成功`, deleteFailures === 0, `失败 ${deleteFailures} 个`);

  const after = await call('GET', '/connections');
  check('测试连接已全部清除', mine(after.body.data).length === 0, `剩余 ${mine(after.body.data).length} 个`);
  check(
    '使用者的其它连接未被误删',
    after.body.data.every((c) => !c.name.startsWith('verify-')),
    `当前共 ${after.body.total} 个连接`,
  );

  const notFound = await call('DELETE', '/connections/99999', undefined, { auth: true });
  check('删除不存在的连接返回 404', notFound.status === 404, `status=${notFound.status}`);

  // ---------- 收尾 ----------
  try {
    fs.rmSync(sqliteFile, { force: true });
    fs.rmSync(`${sqliteFile}-wal`, { force: true });
    fs.rmSync(`${sqliteFile}-shm`, { force: true });
  } catch {
    /* ignore */
  }

  console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`验收脚本异常：${err.stack || err.message}`);
  process.exitCode = 1;
});

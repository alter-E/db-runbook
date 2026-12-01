// M3 验收：脚本上传、切分、预览、改名重切分、删除、安全校验
// 前置：服务已在运行（npm run start:bg）
import fs from 'node:fs';
import path from 'node:path';
import { BASE, config, dataDir, readToken } from './_shared.mjs';
import { toAbsolutePath } from '../server/services/script-store.js';

const token = readToken();
const tmpDir = path.join(dataDir, 'tmp-verify-m3');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail !== undefined ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function call(method, apiPath, body, { auth = false, raw = false } = {}) {
  const headers = { accept: 'application/json' };
  if (auth) headers['x-runbook-token'] = token;
  if (body !== undefined && !(body instanceof FormData)) headers['content-type'] = 'application/json';

  const res = await fetch(`${BASE}/api${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  if (raw) return res;
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, body: data };
}

async function upload(files, fields = {}) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  for (const file of files) {
    if (typeof file.content === 'string' && file.content.length > 1024 * 1024) {
      // 大文件构造 Blob 更省内存
      form.append('files', new Blob([file.content]), file.name);
    } else {
      form.append('files', new Blob([file.content]), file.name);
    }
  }
  return call('POST', '/scripts/upload', form, { auth: true });
}

const SAMPLE_PG = `-- 订单表升级脚本
-- 版本 1.2.0
CREATE TABLE demo_customer (
  id        BIGSERIAL PRIMARY KEY,
  name      TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT now()
);

/* 说明：函数体里含有分号
   不应该被切分 */
CREATE FUNCTION bump() RETURNS trigger AS $$
BEGIN
  NEW.created_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

INSERT INTO demo_customer (name) VALUES ('a;b');
INSERT INTO demo_customer (name) VALUES ('it''s fine');
ALTER TABLE demo_customer ADD COLUMN email TEXT;
`;

const SAMPLE_MYSQL = `DROP PROCEDURE IF EXISTS p_demo;
DELIMITER $$
CREATE PROCEDURE p_demo()
BEGIN
  SELECT 1;
  SELECT 2;
END$$
DELIMITER ;
CREATE TABLE t_demo (id INT PRIMARY KEY, name VARCHAR(50));
INSERT INTO t_demo VALUES (1, 'x');
`;

const SAMPLE_MSSQL = `CREATE TABLE t_demo (id INT IDENTITY PRIMARY KEY, name NVARCHAR(50));
GO
CREATE PROCEDURE p_demo AS
BEGIN
  SELECT 1;
  SELECT 2;
END
GO
SELECT * FROM t_demo;
`;

async function main() {
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  // ---------- 1. 上传前的基线 ----------
  const before = await call('GET', '/scripts');
  check('GET /api/scripts 返回列表', before.status === 200 && Array.isArray(before.body.data));
  check('列表接口带出上传限制说明', Boolean(before.body.meta?.allowedExtensions?.length), before.body.meta?.allowedExtensions?.join(','));
  check('列表接口带出编辑器大小限制', before.body.meta?.maxInlineScriptBytes > 0, before.body.meta?.maxInlineScriptBytes);

  // ---------- 2. 未授权上传被拒绝 ----------
  const denied = await call('POST', '/scripts/upload', new FormData(), { auth: false });
  check('无令牌上传被拒绝（401）', denied.status === 401, `status=${denied.status}`);

  const deniedInline = await call('POST', '/scripts', {
    name: 'unauthorized-editor',
    dbType: 'sqlite',
    sql: 'SELECT 1;',
  });
  check('无令牌创建编辑器脚本被拒绝（401）', deniedInline.status === 401, `status=${deniedInline.status}`);

  // ---------- 2.1 编辑器直接创建脚本 ----------
  const inlineSql = `CREATE TABLE editor_demo (id INTEGER PRIMARY KEY, name TEXT);
INSERT INTO editor_demo (id, name) VALUES (1, 'editor');
UPDATE editor_demo SET name = 'saved' WHERE id = 1;`;
  const inline = await call(
    'POST',
    '/scripts',
    {
      name: `inline_editor_${Date.now().toString(36)}`,
      dbType: 'sqlite',
      version: '1.0.0',
      description: '编辑器直接创建',
      tags: ['editor', 'verify'],
      sql: inlineSql,
    },
    { auth: true },
  );
  const inlineScript = inline.body?.data;
  check('编辑器创建脚本成功（201）', inline.status === 201 && inline.body?.ok === true, `status=${inline.status}`);
  check('编辑器脚本名称与标签已保存', inlineScript?.name?.startsWith('inline_editor_') && inlineScript?.tags?.includes('editor'));
  check('编辑器脚本自动统计语句数', inlineScript?.statementCount === 3, `count=${inlineScript?.statementCount}`);
  const inlineDetail = await call('GET', `/scripts/${inlineScript.id}`);
  check(
    '编辑器脚本可按方言重新切分',
    inlineDetail.body?.summary?.dialect === 'standard' && inlineDetail.body?.summary?.count === 3,
    `dialect=${inlineDetail.body?.summary?.dialect} count=${inlineDetail.body?.summary?.count}`,
  );
  const inlineStoredPath = toAbsolutePath(inlineScript.storedPath);
  check('编辑器脚本已写入 scripts 目录', fs.existsSync(inlineStoredPath) && inlineStoredPath.startsWith(config.scriptsDir), inlineStoredPath);
  const inlineContent = await call('GET', `/scripts/${inlineScript.id}/content?limit=10`);
  check('编辑器脚本正文可读取', inlineContent.body?.lines?.join('\n').includes("VALUES (1, 'editor')"));

  // ---------- 2.2 脚本归档 ----------
  const archiveDenied = await call('POST', `/scripts/${inlineScript.id}/archive`, {}, { auth: false });
  check('无令牌归档脚本被拒绝（401）', archiveDenied.status === 401, `status=${archiveDenied.status}`);
  const archived = await call('POST', `/scripts/${inlineScript.id}/archive`, {}, { auth: true });
  check('归档脚本成功', archived.status === 200 && archived.body?.data?.archived === true, JSON.stringify(archived.body?.data));
  check('归档记录带归档时间', Boolean(archived.body?.data?.archivedAt), archived.body?.data?.archivedAt);
  const archivedInList = (await call('GET', '/scripts')).body.data.find((item) => item.id === inlineScript.id);
  check('脚本列表返回归档状态', archivedInList?.archived === true, JSON.stringify(archivedInList?.archived));

  const archiveConn = await call(
    'POST',
    '/connections',
    { name: `verify-archive-conn-${Date.now().toString(36)}`, type: 'sqlite', database: ':memory:' },
    { auth: true },
  );
  const archivedJob = await call(
    'POST',
    '/jobs',
    { name: '归档脚本不可创建任务', scriptIds: [inlineScript.id], connectionIds: [archiveConn.body?.data?.id] },
    { auth: true },
  );
  check(
    '归档脚本不能创建升级任务',
    archivedJob.status === 400 && /已归档/.test(archivedJob.body?.error ?? ''),
    archivedJob.body?.error,
  );
  await call('DELETE', `/connections/${archiveConn.body?.data?.id}`, undefined, { auth: true });

  const unarchived = await call('POST', `/scripts/${inlineScript.id}/unarchive`, {}, { auth: true });
  check('取消归档成功', unarchived.status === 200 && unarchived.body?.data?.archived === false, JSON.stringify(unarchived.body?.data));

  const emptyInline = await call('POST', '/scripts', { name: 'empty-editor', dbType: 'sqlite', sql: '   ' }, { auth: true });
  check('编辑器拒绝空 SQL', emptyInline.status === 400 && /不能为空/.test(emptyInline.body?.error ?? ''), emptyInline.body?.error);
  const badInlineType = await call('POST', '/scripts', { name: 'bad-type', dbType: 'unknown', sql: 'SELECT 1;' }, { auth: true });
  check('编辑器拒绝未知数据库类型', badInlineType.status === 400 && /不支持/.test(badInlineType.body?.error ?? ''), badInlineType.body?.error);

  // ---------- 3. 单文件上传（PostgreSQL 方言）----------
  const pg = await upload([{ name: 'V1.2.0__order_upgrade.sql', content: SAMPLE_PG }], {
    dbType: 'postgres',
    version: '1.2.0',
    description: '订单模块升级',
    tags: '订单,核心',
  });
  check('上传 PostgreSQL 脚本成功（201）', pg.status === 201 && pg.body.uploaded === 1, `status=${pg.status}`);
  const pgScript = pg.body.data?.[0];
  check('默认名称取自文件名', pgScript?.name === 'V1.2.0__order_upgrade', pgScript?.name);
  check('版本号已保存', pgScript?.version === '1.2.0', pgScript?.version);
  check('适用数据库类型已保存', pgScript?.dbType === 'postgres', pgScript?.dbType);
  check('标签已拆分保存', Array.isArray(pgScript?.tags) && pgScript.tags.length === 2, JSON.stringify(pgScript?.tags));
  check('记录了文件大小', pgScript?.sizeBytes > 0, `${pgScript?.sizeBytes} B`);
  check('记录了 SHA-256', /^[0-9a-f]{64}$/.test(pgScript?.sha256 ?? ''), (pgScript?.sha256 ?? '').slice(0, 16) + '…');

  // ---------- 4. 切分摘要（PostgreSQL 边界）----------
  // 该样本共 5 条语句：CREATE TABLE / CREATE FUNCTION / INSERT / INSERT / ALTER TABLE
  const EXPECTED_PG_STATEMENTS = 5;
  const pgDetail = await call('GET', `/scripts/${pgScript.id}`);
  const pgSummary = pgDetail.body.summary;
  check('切分方言为 postgres', pgSummary?.dialect === 'postgres', pgSummary?.dialect);
  check(
    `PostgreSQL 美元引用函数体未被切开（${EXPECTED_PG_STATEMENTS} 条语句）`,
    pgSummary?.count === EXPECTED_PG_STATEMENTS,
    `实际 ${pgSummary?.count} 条`,
  );
  check('语句分类统计正确（含 ddl/plsql/dml）', Object.keys(pgSummary?.byKind ?? {}).length >= 3, JSON.stringify(pgSummary?.byKind));
  check('PL/SQL 函数被识别为 plsql 类型', pgSummary?.byKind?.plsql === 1, JSON.stringify(pgSummary?.byKind));
  check('前导注释未混入语句内容', !String(pgSummary?.head?.[0]?.preview ?? '').includes('订单表升级脚本'), pgSummary?.head?.[0]?.preview?.slice(0, 40));
  check('语句带起始行号', Number(pgSummary?.head?.[0]?.startLine) > 0, `startLine=${pgSummary?.head?.[0]?.startLine}`);

  // 字符串里的分号：确认两条 INSERT 完整且未被拆开
  const insertStatements = pgSummary.head.filter((s) => s.kind === 'dml');
  check(
    '字符串里的分号未导致误切分',
    insertStatements.length === 2 && insertStatements.some((s) => s.preview.includes("'a;b'")),
    insertStatements.map((s) => s.preview.slice(0, 46)).join(' | '),
  );
  check(
    "字符串内的转义单引号处理正确（it''s）",
    insertStatements.some((s) => s.preview.includes("it''s fine")),
    insertStatements.map((s) => s.preview.slice(0, 46)).join(' | '),
  );

  // ---------- 5. 按行预览与按语句预览 ----------
  const lines = await call('GET', `/scripts/${pgScript.id}/content?limit=5`);
  check('按行预览返回 5 行', lines.body?.lines?.length === 5, `共 ${lines.body?.totalLines} 行`);
  const statementsView = await call('GET', `/scripts/${pgScript.id}/content?statements=1&head=3`);
  check('按语句预览最多返回 3 条', statementsView.body?.statements?.length === 3, `count=${statementsView.body?.count}`);

  // ---------- 6. MySQL 方言（DELIMITER）----------
  const my = await upload([{ name: 'mysql_proc.sql', content: SAMPLE_MYSQL }], { dbType: 'mysql' });
  const myScript = my.body.data?.[0];
  const myDetail = await call('GET', `/scripts/${myScript.id}`);
  check(
    'MySQL DELIMITER 存储过程未被切开（4 条语句）',
    myDetail.body.summary?.count === 4,
    `实际 ${myDetail.body.summary?.count} 条，期望 4（DROP + PROCEDURE + CREATE TABLE + INSERT）`,
  );
  check('MySQL 方言识别正确', myDetail.body.summary?.dialect === 'mysql', myDetail.body.summary?.dialect);

  // ---------- 7. SQL Server 方言（GO 分批 + BEGIN/END 保护）----------
  const ms = await upload([{ name: 'mssql_proc.sql', content: SAMPLE_MSSQL }], { dbType: 'mssql' });
  const msScript = ms.body.data?.[0];
  const msDetail = await call('GET', `/scripts/${msScript.id}`);
  check(
    'SQL Server 批处理与 BEGIN/END 切分正确（3 条）',
    msDetail.body.summary?.count === 3,
    `实际 ${msDetail.body.summary?.count} 条，期望 3`,
  );
  check('SQL Server 方言识别正确', msDetail.body.summary?.dialect === 'mssql', msDetail.body.summary?.dialect);

  // ---------- 8. 改类型后重新切分 ----------
  const reanalyzed = await call(
    'POST',
    `/scripts/${msScript.id}/reanalyze`,
    { head: 5 },
    { auth: true },
  );
  check('重新切分接口可用', reanalyzed.body?.summary?.count === 3, `count=${reanalyzed.body?.summary?.count}`);

  const switched = await call('PUT', `/scripts/${msScript.id}`, { dbType: 'mysql' }, { auth: true });
  check('修改适用数据库类型', switched.body?.data?.dbType === 'mysql', switched.body?.data?.dbType);
  const afterSwitch = await call('POST', `/scripts/${msScript.id}/reanalyze`, {}, { auth: true });
  check(
    '改成 MySQL 方言后切分结果随之变化（GO 不再是分隔符）',
    afterSwitch.body?.summary?.dialect === 'mysql' && afterSwitch.body?.summary?.count !== 3,
    `dialect=${afterSwitch.body?.summary?.dialect} count=${afterSwitch.body?.summary?.count}`,
  );
  await call('PUT', `/scripts/${msScript.id}`, { dbType: 'mssql' }, { auth: true });

  // ---------- 9. 批量上传 ----------
  const batch = await upload([
    { name: 'a.sql', content: 'SELECT 1;\nSELECT 2;' },
    { name: 'b.sql', content: 'SELECT 3;' },
    { name: 'c.sql', content: 'SELECT 4;\nSELECT 5;\nSELECT 6;' },
  ]);
  check('批量上传 3 个文件', batch.body?.uploaded === 3, `uploaded=${batch.body?.uploaded}`);
  check('批量上传时名称自动加序号避免重复', new Set(batch.body.data.map((s) => s.name)).size === 3, batch.body.data.map((s) => s.name).join(' / '));

  // ---------- 10. 重复内容检测 ----------
  const dup = await upload([{ name: 'b-copy.sql', content: 'SELECT 3;' }]);
  check('重复内容被识别并提示', Array.isArray(dup.body?.duplicates) && dup.body.duplicates.length === 1, JSON.stringify(dup.body?.duplicates?.[0]));

  // ---------- 11. 非法输入 ----------
  const badExt = await upload([{ name: 'evil.exe', content: 'binary' }]);
  check('不支持的文件类型被拒绝', badExt.status === 400 && /不支持的文件类型/.test(badExt.body?.error ?? ''), badExt.body?.error);

  const empty = await upload([{ name: 'empty.sql', content: '' }]);
  check('空文件被拒绝', empty.status === 400 && /为空/.test(empty.body?.error ?? ''), empty.body?.error);

  const traversal = await upload([{ name: '../../../../evil.sql', content: 'SELECT 1;' }]);
  const traversalScript = traversal.body?.data?.[0];
  check('路径穿越的文件名被清洗', Boolean(traversalScript) && !traversalScript.originalName.includes('/'), traversalScript?.originalName);
  if (traversalScript) {
    // storedPath 现在可能是 <data>/scripts/... 形式（数据目录可搬迁），
    // 必须先按同一套规则解析成绝对路径再做目录归属判断
    const storedAbs = toAbsolutePath(traversalScript.storedPath);
    check(
      '文件落在数据目录的 scripts 子目录内',
      storedAbs.startsWith(config.scriptsDir),
      `${traversalScript.storedPath}  ->  ${storedAbs}`,
    );
    check('文件确实存在于磁盘', fs.existsSync(storedAbs), storedAbs);
    await call('DELETE', `/scripts/${traversalScript.id}`, undefined, { auth: true });
  }

  // ---------- 12. 大文件（约 3MB，跨分块边界）----------
  const bigStatements = [];
  for (let i = 0; i < 6000; i += 1) {
    bigStatements.push(`INSERT INTO big_table (id, name, note) VALUES (${i}, 'name_${i}', '这是一条用于填充体积的中文注释 ${i}');`);
  }
  const bigContent = bigStatements.join('\n');
  const big = await upload([{ name: 'big_6000.sql', content: bigContent }], { dbType: 'postgres' });
  const bigScript = big.body?.data?.[0];
  check('大文件上传成功', big.body?.uploaded === 1, `${(bigScript?.sizeBytes / 1024 / 1024).toFixed(2)} MB`);
  const bigDetail = await call('GET', `/scripts/${bigScript.id}`);
  check(
    `大文件语句数统计准确（应为 6000）`,
    bigDetail.body.summary?.count === 6000,
    `实际 ${bigDetail.body.summary?.count}`,
  );

  // ---------- 13. 删除清理 ----------
  // 断言只针对本次验收创建的脚本：使用者自己的脚本数量不受影响即可，
  // 不能要求"删完列表为空"（别人的数据不该被我们的测试牵连）
  const baselineIds = new Set(before.body.data.map((s) => s.id));
  const createdIds = [
    ...pg.body.data,
    ...my.body.data,
    ...ms.body.data,
    ...batch.body.data,
    ...dup.body.data,
    inlineScript,
    bigScript,
  ].map((s) => s.id);
  check('本次创建的脚本都不在基线中', createdIds.every((id) => !baselineIds.has(id)), `${createdIds.length} 个`);

  let deleteFailures = 0;
  for (const id of createdIds) {
    const res = await call('DELETE', `/scripts/${id}`, undefined, { auth: true });
    if (res.status !== 200) deleteFailures += 1;
  }
  check(`${createdIds.length} 个测试脚本全部删除`, deleteFailures === 0, `失败 ${deleteFailures}`);

  const afterDelete = (await call('GET', '/scripts')).body;
  const afterIds = new Set(afterDelete.data.map((s) => s.id));
  check('创建的脚本已全部消失', createdIds.every((id) => !afterIds.has(id)));
  check('使用者原有的脚本未被误删', [...baselineIds].every((id) => afterIds.has(id)), `基线 ${baselineIds.size} 个`);

  const orphan = [...pg.body.data, ...my.body.data, ...ms.body.data, ...batch.body.data, ...dup.body.data, inlineScript, bigScript].filter(
    (s) => fs.existsSync(toAbsolutePath(s.storedPath)),
  );
  check('磁盘文件已随记录一起清理', orphan.length === 0, orphan.map((s) => s.storedPath).join(', '));

  const notFound = await call('DELETE', '/scripts/99999', undefined, { auth: true });
  check('删除不存在的脚本返回 404', notFound.status === 404, `status=${notFound.status}`);

  // 收尾
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`验收脚本异常：${err.stack || err.message}`);
  process.exitCode = 1;
});

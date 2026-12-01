/**
 * SQL 切分器单元测试。
 *
 * 这是执行引擎的地基，切错一条语句就可能在真实库上执行出错误结果，
 * 因此各数据库的边界情况都要有明确用例。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DIALECT, classifyStatement, dialectForType, inspectSql, splitSql } from '../server/core/sql-splitter.js';

const contents = (text, options) => splitSql(text, options).statements.map((s) => s.content);

// ---------- 通用 SQL ----------

test('标准 SQL：按分号切分，忽略空语句', () => {
  // 用行数组显式构造，避免模板字符串的换行影响行号断言
  const lines = [
    'CREATE TABLE t1 (id INT);', // 第 1 行
    'INSERT INTO t1 VALUES (1);', // 第 2 行
    ';', // 第 3 行：空语句，不产出
    'SELECT * FROM t1;', // 第 4 行
  ];
  const sql = lines.join('\n');
  const result = splitSql(sql, { dialect: DIALECT.standard });

  assert.equal(result.count, 3, '空语句不应计入');
  assert.deepEqual(contents(sql, { dialect: DIALECT.standard }), [
    'CREATE TABLE t1 (id INT)',
    'INSERT INTO t1 VALUES (1)',
    'SELECT * FROM t1',
  ]);
  assert.deepEqual(
    result.statements.map((s) => s.startLine),
    [1, 2, 4],
    '行号应指向语句真正开始的那一行，空语句不能造成漂移',
  );
  // startOffset 必须能定位回原文
  for (const statement of result.statements) {
    assert.equal(sql.slice(statement.startOffset, statement.startOffset + statement.length), statement.content);
  }
});

test('标准 SQL：多行语句的 startLine / endLine 覆盖其行范围', () => {
  const sql = ['SELECT 1;', 'INSERT INTO t (a,', '  b)', 'VALUES (1,', '  2);'].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.standard });
  assert.equal(result.count, 2);
  assert.equal(result.statements[0].startLine, 1);
  assert.equal(result.statements[0].endLine, 1);
  assert.equal(result.statements[1].startLine, 2);
  assert.equal(result.statements[1].endLine, 5, '多行语句应覆盖到结束那行');
});

test('标准 SQL：字符串里的分号不切分', () => {
  const sql = `INSERT INTO t VALUES ('a;b;c'); SELECT 'x';`;
  const list = contents(sql, { dialect: DIALECT.standard });
  assert.equal(list.length, 2);
  assert.equal(list[0], "INSERT INTO t VALUES ('a;b;c')");
});

test('标准 SQL：转义的引号不破坏字符串边界', () => {
  const sql = `INSERT INTO t VALUES ('it''s ok; really'); SELECT 1;`;
  const list = contents(sql, { dialect: DIALECT.standard });
  assert.equal(list.length, 2, '多余的切分说明转义处理有误');
  assert.match(list[0], /really/);
});

test('标准 SQL：行注释与块注释里的分号不切分', () => {
  const sql = `
-- 注释里有分号; 不应切分
SELECT 1;
/* 块注释
   跨行 ; 也不应切分
*/
SELECT 2;
`;
  const list = contents(sql, { dialect: DIALECT.standard });
  assert.equal(list.length, 2);
  assert.ok(!list[0].includes('不应切分'));
});

test('标准 SQL：不带结束符的结尾语句也会产出并被标记', () => {
  const sql = `SELECT 1;\nSELECT 2`;
  const result = splitSql(sql, { dialect: DIALECT.standard });
  assert.equal(result.count, 2);
  assert.equal(result.statements[1].content, 'SELECT 2');
  assert.equal(result.stats.unterminated, true, '应提示末尾语句缺少结束符');
});

test('标准 SQL：双引号标识符内的分号不切分', () => {
  const sql = `CREATE TABLE "a;b" (id INT); SELECT 1;`;
  assert.equal(contents(sql, { dialect: DIALECT.standard }).length, 2);
});

test('纯注释文件不产出语句', () => {
  const sql = `-- 只有注释\n/* 还有块注释 */\n`;
  assert.equal(splitSql(sql, { dialect: DIALECT.standard }).count, 0);
});

// ---------- PostgreSQL ----------

test('PostgreSQL：$$ 美元引用内的分号不切分', () => {
  const sql = `
CREATE FUNCTION f() RETURNS void AS $$
BEGIN
  INSERT INTO t VALUES (1);
  INSERT INTO t VALUES (2);
END;
$$ LANGUAGE plpgsql;
SELECT f();
`;
  const list = contents(sql, { dialect: DIALECT.postgres });
  assert.equal(list.length, 2, `实际切出 ${list.length} 条，函数体被误切`);
  assert.match(list[0], /LANGUAGE plpgsql/);
  assert.equal(list[1], 'SELECT f()');
});

test('PostgreSQL：带标签的 $tag$ 美元引用', () => {
  const sql = `
CREATE FUNCTION g() RETURNS void AS $body$
  SELECT 1; SELECT 2;
$body$ LANGUAGE sql;
SELECT 3;
`;
  const list = contents(sql, { dialect: DIALECT.postgres });
  assert.equal(list.length, 2);
  assert.match(list[0], /\$body\$ LANGUAGE sql/);
});

test('PostgreSQL：反斜杠转义的引号', () => {
  const sql = `SELECT 'a\\'b; c'; SELECT 2;`;
  assert.equal(contents(sql, { dialect: DIALECT.postgres }).length, 2);
});

// ---------- MySQL ----------

test('MySQL：DELIMITER 指令切换结束符（存储过程）', () => {
  const sql = `
DROP PROCEDURE IF EXISTS p;
DELIMITER $$
CREATE PROCEDURE p()
BEGIN
  SELECT 1;
  SELECT 2;
END$$
DELIMITER ;
SELECT 3;
`;
  const list = contents(sql, { dialect: DIALECT.mysql });
  assert.equal(list.length, 3, `实际 ${list.length} 条：${JSON.stringify(list.map((s) => s.slice(0, 30)))}`);
  assert.equal(list[0], 'DROP PROCEDURE IF EXISTS p');
  assert.match(list[1], /CREATE PROCEDURE p\(\)/);
  assert.match(list[1], /END$/);
  assert.equal(list[2], 'SELECT 3');
});

test('MySQL：DELIMITER 指令本身不产出语句', () => {
  const sql = `DELIMITER ;;\nSELECT 1;;\n`;
  const result = splitSql(sql, { dialect: DIALECT.mysql });
  assert.equal(result.count, 1);
  assert.equal(result.statements[0].content, 'SELECT 1');
  assert.equal(result.stats.directives, 1);
});

test('MySQL：# 行注释与反引号标识符', () => {
  const sql = `
# 注释里的分号 ;
SELECT ` + '`col;name`' + ` FROM t; -- 尾注释
SELECT 2;
`;
  const list = contents(sql, { dialect: DIALECT.mysql });
  assert.equal(list.length, 2);
  assert.match(list[0], /col;name/);
});

// ---------- SQL Server ----------

test('SQL Server：GO 作为批处理分隔符', () => {
  const sql = `
CREATE TABLE t1 (id INT);
GO
CREATE PROCEDURE p AS
BEGIN
  SELECT 1;
END
GO
SELECT 2;
`;
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 3, `实际 ${result.count} 条`);
  assert.equal(result.statements[0].content, 'CREATE TABLE t1 (id INT)');
  assert.match(result.statements[1].content, /CREATE PROCEDURE p/);
  assert.equal(result.statements[2].content, 'SELECT 2');
  assert.equal(result.stats.batches, 2);
});

test('SQL Server：多行块注释跨行时 GO 判定与行号仍然准确', () => {
  const sql = [
    'SELECT 1;',
    '/* 说明',
    '   GO 出现在注释里不能被当成批处理分隔符',
    '*/',
    'SELECT 2;',
  ].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 2, `实际 ${result.count} 条，注释里的 GO 被误判`);
  assert.equal(result.statements[1].startLine, 5, `startLine=${result.statements[1].startLine}`);
});

test('SQL Server：GO 前后带空白与注释也被识别', () => {
  const sql = `SELECT 1\n   go   -- 执行一次\nSELECT 2`;
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 2);
  assert.equal(result.statements[0].content, 'SELECT 1');
  assert.equal(result.statements[1].content, 'SELECT 2');
});

test('SQL Server：GO 出现在字符串或标识符里时不切分', () => {
  const sql = `INSERT INTO t VALUES ('GO');\nSELECT 1;`;
  const list = contents(sql, { dialect: DIALECT.mssql });
  assert.equal(list.length, 2, '字符串里的 GO 被误判为批处理分隔符');
});

test('SQL Server：BEGIN...END 块内的分号不是语句边界（存储过程常见写法）', () => {
  const sql = [
    'CREATE PROCEDURE p AS', // 1
    'BEGIN', // 2
    '  SELECT 1;', // 3
    '  SELECT 2;', // 4
    'END', // 5
    'GO', // 6
    'SELECT 3;', // 7
  ].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 2, `实际 ${result.count} 条，BEGIN...END 块被切开了`);
  assert.match(result.statements[0].content, /SELECT 2;[\s\S]*END$/);
  assert.equal(result.statements[0].startLine, 1);
  assert.equal(result.statements[0].endLine, 5);
  assert.equal(result.statements[1].content, 'SELECT 3');
  assert.equal(result.statements[1].startLine, 7);
});

test('SQL Server：BEGIN TRANSACTION / BEGIN TRY 不当作块开始', () => {
  const sql = ['BEGIN TRANSACTION;', 'INSERT INTO t VALUES (1);', 'COMMIT;'].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 3, `实际 ${result.count} 条，事务语句被误判成块`);
  assert.equal(result.statements[1].content, 'INSERT INTO t VALUES (1)');
});

test('SQL Server：IF ... BEGIN ... END 内的分号同样受保护', () => {
  const sql = ['IF EXISTS (SELECT 1 FROM t)', 'BEGIN', '  UPDATE t SET a = 1;', '  DELETE FROM u;', 'END', 'GO', 'SELECT 9;'].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.mssql });
  assert.equal(result.count, 2, `实际 ${result.count} 条`);
  assert.match(result.statements[0].content, /DELETE FROM u/);
  assert.equal(result.statements[1].content, 'SELECT 9');
});

test('SQL Server：嵌套块注释', () => {
  const sql = `SELECT 1 /* 外层 /* 内层 ; */ 仍是注释 */;\nSELECT 2;`;
  const list = contents(sql, { dialect: DIALECT.mssql });
  assert.equal(list.length, 2);
});

test('SQL Server：方括号标识符内的分号不切分', () => {
  const sql = `SELECT [a;b] FROM t;\nSELECT 2;`;
  assert.equal(contents(sql, { dialect: DIALECT.mssql }).length, 2);
});

// ---------- Oracle ----------

test('Oracle：PL/SQL 块用 / 结束，块内分号不切分', () => {
  const sql = `
CREATE TABLE t1 (id NUMBER);
/
CREATE OR REPLACE PROCEDURE p AS
BEGIN
  INSERT INTO t1 VALUES (1);
  INSERT INTO t1 VALUES (2);
END;
/
SELECT 1 FROM dual;
`;
  const list = contents(sql, { dialect: DIALECT.oracle });
  assert.equal(list.length, 3, `实际 ${list.length} 条：${JSON.stringify(list.map((s) => s.slice(0, 40)))}`);
  assert.match(list[0], /CREATE TABLE t1/);
  assert.match(list[1], /CREATE OR REPLACE PROCEDURE p/);
  assert.match(list[1], /END;$/);
  assert.equal(list[2], 'SELECT 1 FROM dual');
});

test('Oracle：块注释里的换行不影响行首 / 判定与行号', () => {
  const sql = [
    '/* 说明', // 1
    '   跨行块注释', // 2
    '*/', // 3
    'CREATE TABLE t1 (id NUMBER);', // 4
    '/', // 5
    'SELECT 1 FROM dual;', // 6
  ].join('\n');
  const result = splitSql(sql, { dialect: DIALECT.oracle });
  assert.equal(result.count, 2, `实际 ${result.count} 条`);
  assert.deepEqual(
    result.statements.map((s) => s.startLine),
    [4, 6],
    '块注释整体被丢弃后，行号仍要指向真实行',
  );
  assert.ok(
    result.statements.every((s) => !s.content.includes('跨行块注释')),
    '前导注释不应混入语句内容',
  );
});
test('Oracle：匿名 BEGIN 块用 / 结束', () => {
  const sql = `BEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual;`;
  const list = contents(sql, { dialect: DIALECT.oracle });
  assert.equal(list.length, 2);
  assert.match(list[0], /^BEGIN/);
});

test('Oracle：普通语句里的 / 不当成结束符', () => {
  const sql = `SELECT 3 / 2 FROM dual;\nSELECT 1 FROM dual;`;
  const list = contents(sql, { dialect: DIALECT.oracle });
  assert.equal(list.length, 2);
  assert.match(list[0], /3 \/ 2/);
});

// ---------- MongoDB ----------

test('MongoDB：按行切分，JSON 命令与简化指令都支持', () => {
  const script = `
// 建索引
{"createIndexes":"users","indexes":[{"key":{"email":1},"name":"email_1"}]}
createCollection(orders)
dropIndex(users, email_1)
# 最后一行注释
`;
  const result = splitSql(script, { dialect: DIALECT.mongo });
  assert.equal(result.count, 3, `实际 ${result.count} 条`);
  assert.equal(result.statements[0].kind, 'ddl');
  assert.equal(result.statements[1].content, 'createCollection(orders)');
  assert.equal(result.statements[2].content, 'dropIndex(users, email_1)');
});

// ---------- 语句分类 ----------

test('语句分类：DDL / DML / 查询 / 事务 / PL/SQL', () => {
  assert.equal(classifyStatement('CREATE TABLE t (id INT)'), 'ddl');
  assert.equal(classifyStatement('  ALTER TABLE t ADD COLUMN c INT'), 'ddl');
  assert.equal(classifyStatement('-- 注释在前\nDROP TABLE t'), 'ddl');
  assert.equal(classifyStatement('INSERT INTO t VALUES (1)'), 'dml');
  assert.equal(classifyStatement('UPDATE t SET a = 1'), 'dml');
  assert.equal(classifyStatement('SELECT * FROM t'), 'query');
  assert.equal(classifyStatement('WITH x AS (SELECT 1) SELECT * FROM x'), 'query');
  assert.equal(classifyStatement('BEGIN'), 'plsql');
  assert.equal(classifyStatement('DECLARE x NUMBER;'), 'plsql');
  assert.equal(classifyStatement('CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END;'), 'plsql');
  assert.equal(classifyStatement('CREATE OR REPLACE PACKAGE BODY pkg AS END;'), 'plsql');
  assert.equal(classifyStatement('SET search_path = public'), 'transaction');
  assert.equal(classifyStatement('VACUUM ANALYZE'), 'command');
});

test('语句分类：普通表不能被误判成 PL/SQL', () => {
  assert.equal(classifyStatement('CREATE TABLE procedure_log (id INT)'), 'ddl');
  assert.equal(classifyStatement('CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW SELECT 1'), 'plsql');
});

// ---------- 数据库类型 -> 方言 ----------

test('数据库类型映射到方言', () => {
  assert.equal(dialectForType('postgres'), DIALECT.postgres);
  assert.equal(dialectForType('mysql'), DIALECT.mysql);
  assert.equal(dialectForType('oceanbase'), DIALECT.mysql);
  assert.equal(dialectForType('oceanbase', { compatibilityMode: 'oracle' }), DIALECT.oracle);
  assert.equal(dialectForType('mssql'), DIALECT.mssql);
  assert.equal(dialectForType('mongodb'), DIALECT.mongo);
  assert.equal(dialectForType('sqlite'), DIALECT.standard);
  assert.equal(dialectForType('unknown-type'), DIALECT.standard);
});

test('通过 type 直接切分（与 dialect 等价）', () => {
  const sql = `SELECT 1;\nSELECT 2;`;
  assert.equal(splitSql(sql, { type: 'mysql' }).count, 2);
  assert.equal(splitSql(sql, { type: 'oceanbase', compatibilityMode: 'oracle' }).dialect, DIALECT.oracle);
});

// ---------- 摘要与统计 ----------

test('inspectSql：返回条数、分类统计与首尾预览', () => {
  const statements = Array.from({ length: 30 }, (_, i) => `INSERT INTO t VALUES (${i});`);
  const sql = ['CREATE TABLE t (id INT);', ...statements].join('\n');

  const summary = inspectSql(sql, { dialect: DIALECT.standard, head: 5, tail: 2 });
  assert.equal(summary.count, 31);
  assert.equal(summary.head.length, 5);
  assert.equal(summary.tail.length, 2);
  assert.equal(summary.truncated, true);
  assert.equal(summary.stats.byKind.ddl, 1);
  assert.equal(summary.stats.byKind.dml, 30);
  assert.equal(summary.head[0].kind, 'ddl');
  assert.match(summary.head[0].preview, /CREATE TABLE/);
});

test('inspectSql：长语句预览被截断', () => {
  const sql = `SELECT '${'x'.repeat(500)}';`;
  const summary = inspectSql(sql, { dialect: DIALECT.standard });
  assert.ok(summary.head[0].preview.length <= 161);
  assert.match(summary.head[0].preview, /…$/);
});

test('统计：统计行数、字节数与同类多语句提示', () => {
  const result = splitSql(`SELECT 1; SELECT 2;\nSELECT 3;`, { dialect: DIALECT.standard });
  assert.equal(result.count, 3);
  assert.equal(result.stats.lines, 2);
  assert.equal(result.stats.multipleStatementsOnSameLine, true);
  assert.ok(result.stats.bytes > 0);
});

test('空输入与空白输入不报错', () => {
  assert.equal(splitSql('', { dialect: DIALECT.standard }).count, 0);
  assert.equal(splitSql('   \n\t\n', { dialect: DIALECT.standard }).count, 0);
  assert.equal(splitSql(null, { dialect: DIALECT.standard }).count, 0);
});

test('未闭合的字符串不会抛异常（脚本损坏时也要能给出结果）', () => {
  const result = splitSql(`SELECT 'abc`, { dialect: DIALECT.standard });
  assert.equal(result.count, 1);
  assert.match(result.statements[0].content, /abc/);
});

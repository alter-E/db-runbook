/**
 * 直接 SQL 查询只读校验单测。
 *
 * 重点是拒绝“看起来像 SELECT、实际会写入/加锁”的语法，同时避免把字符串与注释里的
 * 关键字误判为危险操作。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAX_READONLY_SQL_LENGTH, validateReadonlyQuery } from '../server/core/readonly-query.js';

const validate = (sql, type = 'mysql') => validateReadonlyQuery(sql, { type });

test('允许普通 SELECT 和 WITH 查询', () => {
  assert.equal(validate('SELECT id, name FROM customer').ok, true);
  assert.equal(validate('-- 查询客户\nSELECT * FROM customer;').ok, true);
  assert.equal(validate('WITH recent AS (SELECT * FROM customer) SELECT * FROM recent').ok, true);
  assert.equal(validate('SELECT 1 AS ok', 'sqlite').ok, true);
});

test('不会把字符串、注释、引号标识符里的关键字误判为写入', () => {
  assert.equal(validate("SELECT 'DELETE FROM customer' AS sample").ok, true);
  assert.equal(validate('SELECT 1 /* UPDATE customer */ AS ok').ok, true);
  assert.equal(validate('SELECT `delete`, "update" FROM customer').ok, true);
  assert.equal(validate("SELECT $$DROP TABLE customer$$ AS sample", 'postgres').ok, true);
});

test('拒绝 DML、DDL 和事务控制语句', () => {
  for (const sql of [
    'UPDATE customer SET name = 1',
    'DELETE FROM customer',
    'INSERT INTO customer(name) VALUES (1)',
    'DROP TABLE customer',
    'ALTER TABLE customer ADD COLUMN x INT',
    'BEGIN',
    'COMMIT',
  ]) {
    assert.equal(validate(sql).ok, false, sql);
  }
});

test('拒绝 CTE 中夹带写入、SELECT INTO 和 FOR UPDATE', () => {
  assert.equal(
    validate('WITH changed AS (DELETE FROM customer RETURNING *) SELECT * FROM changed').ok,
    false,
  );
  assert.equal(validate('SELECT * INTO customer_backup FROM customer').ok, false);
  assert.equal(validate('SELECT * FROM customer FOR UPDATE').ok, false);
  assert.equal(validate('SELECT * FROM customer LOCK IN SHARE MODE').ok, false);
});

test('只允许单条语句', () => {
  const result = validate('SELECT 1; DELETE FROM customer');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MULTIPLE_STATEMENTS');
});

test('拒绝非 SELECT 查询、空 SQL 和 MongoDB', () => {
  assert.equal(validate('EXPLAIN SELECT 1').ok, false);
  assert.equal(validate('  -- only comment\n').code, 'EMPTY_SQL');
  assert.equal(validate('SELECT 1', 'mongodb').code, 'UNSUPPORTED_DATABASE');
});

test('拒绝超长 SQL', () => {
  const result = validate(`SELECT '${'x'.repeat(MAX_READONLY_SQL_LENGTH)}'`);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SQL_TOO_LONG');
});

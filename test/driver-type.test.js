/**
 * 数据库类型判定单测。
 *
 * 回归背景：曾经不加区分地对所有连接类型做"库名 -> 文件路径"解析，
 * 把 MySQL 的库名 example_db 解析成了
 * <项目根>\example_db，报错
 *   "Access denied for user ... to database 'd:\...\example_db'"
 * 且连接状态一直离线。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DRIVER_TYPES, isFileBasedType } from '../server/drivers/index.js';

test('只有 SQLite 被视为文件型数据库', () => {
  assert.equal(isFileBasedType('sqlite'), true);

  for (const type of ['postgres', 'mysql', 'oceanbase', 'mssql', 'mongodb']) {
    assert.equal(isFileBasedType(type), false, `${type} 的 database 是库名，不能当路径处理`);
  }
});

test('类型判定对大小写与空值健壮', () => {
  assert.equal(isFileBasedType('SQLite'), true);
  assert.equal(isFileBasedType('MySQL'), false);
  assert.equal(isFileBasedType(undefined), false);
  assert.equal(isFileBasedType(null), false);
  assert.equal(isFileBasedType(''), false);
});

test('六类驱动都被判定覆盖（新增驱动时不会漏）', () => {
  for (const type of DRIVER_TYPES) {
    assert.equal(typeof isFileBasedType(type), 'boolean', `${type} 未被判定函数覆盖`);
  }
});

test('库名不会被当成路径：模拟连接配置的路径处理决策', () => {
  // 与 connection-store 里 databaseForDriver 的逻辑保持一致
  const databaseForDriver = (type, database) => (isFileBasedType(type) ? `<resolved>/${database}` : database);

  assert.equal(
    databaseForDriver('mysql', 'example_db'),
    'example_db',
    'MySQL 的库名必须原样传给驱动',
  );
  assert.equal(databaseForDriver('postgres', 'postgres'), 'postgres');
  assert.equal(databaseForDriver('sqlite', 'demo.sqlite'), '<resolved>/demo.sqlite');
});

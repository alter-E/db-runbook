/**
 * 元数据库结构单测。
 *
 * 用 node:sqlite 内存库直接跑迁移，不依赖 data/ 目录与 HTTP 服务，
 * 因此可以独立验证「建表是否完整、迁移是否幂等、约束是否生效」。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { LATEST_VERSION, getUserVersion, migrate, migrations } from '../server/db/schema.js';

const silentLogger = { info() {}, warn() {}, error() {} };

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db, silentLogger);
  return db;
}

test('迁移后 user_version 为最新版本', () => {
  const db = freshDb();
  assert.equal(getUserVersion(db), LATEST_VERSION);
  db.close();
});

/**
 * 回归：时间列默认值必须写 UTC。
 *
 * 曾经的缺陷是列默认值用 datetime('now','localtime')（本地时间），
 * 而应用层写的是 UTC，同一库里两种时间混用；前端再把 UTC 串按本地时间解析，
 * 于是「最近检测时间」在东八区永远显示成 8 小时前。
 */
test('时间列默认值写入 UTC（不是本地时间）', () => {
  const db = freshDb();
  db.prepare('INSERT INTO connection (name, type) VALUES (?, ?)').run('tz-check', 'sqlite');
  const row = db.prepare('SELECT created_at FROM connection WHERE name = ?').get('tz-check');

  const storedAsUtc = db.prepare(`SELECT datetime(?, 'utc') AS v`).get(row.created_at).v;
  const dbNowUtc = db.prepare(`SELECT datetime('now') AS v`).get().v;

  // 默认值应当已经接近"当前 UTC"，而不是"当前本地时间"
  const diffSeconds = Math.abs(
    (new Date(`${dbNowUtc.replace(' ', 'T')}Z`) - new Date(`${row.created_at.replace(' ', 'T')}Z`)) / 1000,
  );
  assert.ok(diffSeconds < 30, `默认值与当前 UTC 相差 ${diffSeconds} 秒，说明默认值写的不是 UTC`);

  // 再确认它确实是 UTC：按本地时区解释会得到一个明显偏离的时间（东八区差 8 小时）
  const localNow = db.prepare(`SELECT datetime('now','localtime') AS v`).get().v;
  if (localNow !== dbNowUtc) {
    assert.notEqual(
      storedAsUtc,
      row.created_at,
      '值经 datetime(...,\'utc\') 后发生了变化，说明它被当成本地时间，即默认值写的是本地时间',
    );
  }
  db.close();
});

test('迁移后时间列不再带 localtime 默认值', () => {
  const db = freshDb();
  for (const table of ['connection', 'script', 'job', 'job_log']) {
    const ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name = ?`).get(table)?.sql ?? '';
    assert.ok(!/localtime/i.test(ddl), `${table} 表定义里仍有 localtime：${ddl.slice(0, 120)}`);
  }
  db.close();
});

test('8 张业务表全部创建', () => {
  const db = freshDb();
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => row.name);

  assert.deepEqual(tables, [
    'connection',
    'job',
    'job_db',
    'job_log',
    'job_script',
    'job_task',
    'query_log',
    'script',
  ]);
  db.close();
});

test('query_log 保存直接查询执行记录', () => {
  const db = freshDb();
  db.prepare(
    `INSERT INTO query_log
       (connection_id, connection_name, connection_type, sql_text, status, row_count,
        duration_ms, columns_json, truncated, error_message)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(1, '业务库', 'mysql', 'SELECT 1', 'success', 1, 12, '["ok"]', 0, null);

  const row = db.prepare('SELECT * FROM query_log').get();
  assert.equal(row.connection_name, '业务库');
  assert.equal(row.status, 'success');
  assert.equal(row.row_count, 1);
  assert.equal(row.columns_json, '["ok"]');
  assert.ok(row.executed_at, 'executed_at 应自动填充');
  db.close();
});

test('重复迁移是幂等的，不报错也不重复建表', () => {
  const db = freshDb();
  const result = migrate(db, silentLogger);
  assert.deepEqual(result.applied, [], '第二次迁移不应再执行任何步骤');
  assert.equal(getUserVersion(db), LATEST_VERSION);
  db.close();
});

test('已有 v2 数据库可增量升级到最新版并保留业务数据', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrations[0](db);
  migrations[1](db);
  db.exec('PRAGMA user_version = 2');
  db.prepare(`INSERT INTO connection (name, type) VALUES (?, ?)`).run('升级前连接', 'sqlite');

  const result = migrate(db, silentLogger);
  assert.deepEqual(result.applied, [3, 4, 5]);
  assert.equal(getUserVersion(db), LATEST_VERSION);
  assert.equal(db.prepare('SELECT count(*) AS c FROM connection').get().c, 1);
  assert.ok(
    db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='query_log'`).get(),
    'v3 应创建 query_log 表',
  );
  assert.ok(
    db.prepare(`SELECT name FROM pragma_table_info('script') WHERE name='archived_at'`).get(),
    'v4 应为 script 表增加 archived_at',
  );
  assert.ok(
    db.prepare(`SELECT name FROM pragma_table_info('script') WHERE name='backup_script_id'`).get(),
    'v5 应为 script 表增加 backup_script_id',
  );
  assert.ok(
    db.prepare(`SELECT name FROM pragma_table_info('script') WHERE name='rollback_script_id'`).get(),
    'v5 应为 script 表增加 rollback_script_id',
  );
  db.close();
});

test('script 归档字段默认为空且可写入/清除', () => {
  const db = freshDb();
  db.prepare('INSERT INTO script (name, stored_path) VALUES (?, ?)').run('archive-check', '<data>/scripts/x.sql');
  const before = db.prepare('SELECT archived_at FROM script WHERE name = ?').get('archive-check');
  assert.equal(before.archived_at, null);

  db.prepare(`UPDATE script SET archived_at = datetime('now') WHERE name = ?`).run('archive-check');
  const archived = db.prepare('SELECT archived_at FROM script WHERE name = ?').get('archive-check');
  assert.ok(archived.archived_at);

  db.prepare('UPDATE script SET archived_at = NULL WHERE name = ?').run('archive-check');
  const restored = db.prepare('SELECT archived_at FROM script WHERE name = ?').get('archive-check');
  assert.equal(restored.archived_at, null);
  db.close();
});

test('script 备份/回滚关联默认为空且可互相引用', () => {
  const db = freshDb();
  const insert = db.prepare('INSERT INTO script (name, stored_path) VALUES (?, ?)');
  insert.run('upgrade', '<data>/scripts/upgrade.sql');
  insert.run('backup', '<data>/scripts/backup.sql');
  insert.run('rollback', '<data>/scripts/rollback.sql');
  const ids = Object.fromEntries(
    db.prepare('SELECT id, name FROM script').all().map((row) => [row.name, row.id]),
  );

  db.prepare('UPDATE script SET backup_script_id = ?, rollback_script_id = ? WHERE id = ?').run(
    ids.backup,
    ids.rollback,
    ids.upgrade,
  );
  const row = db.prepare('SELECT backup_script_id, rollback_script_id FROM script WHERE id = ?').get(ids.upgrade);
  assert.equal(row.backup_script_id, ids.backup);
  assert.equal(row.rollback_script_id, ids.rollback);

  db.prepare('DELETE FROM script WHERE id = ?').run(ids.backup);
  const afterDelete = db.prepare('SELECT backup_script_id FROM script WHERE id = ?').get(ids.upgrade);
  assert.equal(afterDelete.backup_script_id, null, '删除备份脚本后关联应自动置空');
  db.close();
});

test('connection 表可写入默认状态并建立唯一名称约束', () => {
  const db = freshDb();
  db.prepare(`INSERT INTO connection (name, type, host, port) VALUES (?,?,?,?)`).run(
    'local-sqlite',
    'sqlite',
    '',
    null,
  );

  const row = db.prepare('SELECT * FROM connection WHERE name = ?').get('local-sqlite');
  assert.equal(row.status, 'unknown', '默认连接状态应为 unknown');
  assert.equal(row.enabled, 1);
  assert.equal(row.password_enc, 0);
  assert.equal(row.options_json, '{}');
  assert.ok(row.created_at, 'created_at 应自动填充');

  assert.throws(
    () =>
      db
        .prepare(`INSERT INTO connection (name, type) VALUES (?,?)`)
        .run('local-sqlite', 'mysql'),
    /UNIQUE/i,
    '同名连接应被唯一索引拒绝',
  );
  db.close();
});

test('job_task 随 job 级联删除', () => {
  const db = freshDb();
  db.prepare(`INSERT INTO job (name, total_tasks) VALUES (?,?)`).run('发布 v1.2.0', 1);
  const jobId = db.prepare('SELECT id FROM job WHERE name = ?').get('发布 v1.2.0').id;

  db.prepare(
    `INSERT INTO job_task (job_id, connection_id, script_id, script_name) VALUES (?,?,?,?)`,
  ).run(jobId, 1, 1, '001_init.sql');

  assert.equal(db.prepare('SELECT count(*) AS c FROM job_task').get().c, 1);
  db.prepare('DELETE FROM job WHERE id = ?').run(jobId);
  assert.equal(
    db.prepare('SELECT count(*) AS c FROM job_task').get().c,
    0,
    '删除任务后其 task 应被级联清理',
  );
  db.close();
});

test('job_log 支持按 job 增量读取（id 递增）', () => {
  const db = freshDb();
  db.prepare(`INSERT INTO job (name) VALUES (?)`).run('增量日志任务');
  const jobId = db.prepare('SELECT id FROM job WHERE name = ?').get('增量日志任务').id;

  const insert = db.prepare(`INSERT INTO job_log (job_id, level, message) VALUES (?,?,?)`);
  insert.run(jobId, 'info', '开始执行');
  insert.run(jobId, 'info', '第 1 条语句完成');
  insert.run(jobId, 'error', '第 2 条语句失败');

  const all = db.prepare('SELECT id, level, message FROM job_log WHERE job_id = ? ORDER BY id').all(jobId);
  assert.equal(all.length, 3);
  assert.ok(all[1].id > all[0].id);

  const incremental = db
    .prepare('SELECT id, level, message FROM job_log WHERE job_id = ? AND id > ? ORDER BY id')
    .all(jobId, all[0].id);
  assert.equal(incremental.length, 2, '增量拉取应只返回新日志');
  assert.equal(incremental[1].level, 'error');
  db.close();
});

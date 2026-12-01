/**
 * 元数据库（SQLite）表结构与迁移。
 *
 * 约定：数组下标 + 1 == 目标 user_version。
 * 新增一次结构变更 = 在数组末尾追加一个函数，禁止修改已发布的迁移。
 */

export const migrations = [
  // ---- v1: 初始结构 ----
  (db) => {
    db.exec(`
      -- 数据库连接配置
      CREATE TABLE connection (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT    NOT NULL,
        type              TEXT    NOT NULL,
        host              TEXT,
        port              INTEGER,
        username          TEXT,
        password          TEXT,
        password_enc      INTEGER NOT NULL DEFAULT 0,
        database_name     TEXT,
        options_json      TEXT    NOT NULL DEFAULT '{}',
        group_name        TEXT,
        enabled           INTEGER NOT NULL DEFAULT 1,
        remark            TEXT,
        status            TEXT    NOT NULL DEFAULT 'unknown',
        status_message    TEXT,
        server_version    TEXT,
        latency_ms        INTEGER,
        last_checked_at   TEXT,
        last_success_at   TEXT,
        created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE UNIQUE INDEX idx_connection_name ON connection(name);
      CREATE INDEX idx_connection_type ON connection(type);

      -- 升级脚本
      CREATE TABLE script (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT    NOT NULL,
        version           TEXT,
        description       TEXT,
        db_type           TEXT    NOT NULL DEFAULT 'any',
        original_name     TEXT,
        stored_path       TEXT    NOT NULL,
        size_bytes        INTEGER NOT NULL DEFAULT 0,
        sha256            TEXT,
        statement_count   INTEGER,
        tags              TEXT,
        uploaded_at       TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX idx_script_db_type ON script(db_type);
      CREATE INDEX idx_script_sha256 ON script(sha256);

      -- 升级任务
      CREATE TABLE job (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT    NOT NULL,
        description       TEXT,
        status            TEXT    NOT NULL DEFAULT 'pending',
        total_tasks       INTEGER NOT NULL DEFAULT 0,
        done_tasks        INTEGER NOT NULL DEFAULT 0,
        failed_tasks      INTEGER NOT NULL DEFAULT 0,
        concurrency       INTEGER NOT NULL DEFAULT 1,
        stop_on_error     INTEGER NOT NULL DEFAULT 1,
        dry_run           INTEGER NOT NULL DEFAULT 0,
        cron_expr         TEXT,
        created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
        started_at        TEXT,
        finished_at       TEXT,
        error_message     TEXT
      );
      CREATE INDEX idx_job_status ON job(status);

      -- 任务包含的脚本（有序）
      CREATE TABLE job_script (
        job_id            INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
        script_id         INTEGER NOT NULL REFERENCES script(id) ON DELETE CASCADE,
        seq               INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, script_id)
      );

      -- 任务目标库
      CREATE TABLE job_db (
        job_id            INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
        connection_id     INTEGER NOT NULL REFERENCES connection(id) ON DELETE CASCADE,
        seq               INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (job_id, connection_id)
      );

      -- 执行矩阵展开后的最小单元：脚本 × 目标库
      CREATE TABLE job_task (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id            INTEGER NOT NULL REFERENCES job(id) ON DELETE CASCADE,
        connection_id     INTEGER NOT NULL,
        connection_name   TEXT,
        script_id         INTEGER NOT NULL,
        script_name       TEXT,
        seq               INTEGER NOT NULL DEFAULT 0,
        status            TEXT    NOT NULL DEFAULT 'pending',
        statements_total  INTEGER NOT NULL DEFAULT 0,
        statements_done   INTEGER NOT NULL DEFAULT 0,
        rows_affected     INTEGER NOT NULL DEFAULT 0,
        duration_ms       INTEGER,
        error_message     TEXT,
        error_statement   TEXT,
        error_line        INTEGER,
        started_at        TEXT,
        finished_at       TEXT
      );
      CREATE INDEX idx_job_task_job ON job_task(job_id);
      CREATE INDEX idx_job_task_status ON job_task(job_id, status);

      -- 执行日志
      CREATE TABLE job_log (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id            INTEGER NOT NULL,
        task_id           INTEGER,
        level             TEXT    NOT NULL DEFAULT 'info',
        message           TEXT    NOT NULL,
        created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
      );
      CREATE INDEX idx_job_log_job ON job_log(job_id, id);
    `);
  },

  // ---- v2: 时间戳统一为 UTC ----
  //
  // 问题背景：应用层用 new Date().toISOString() 写的是 UTC，
  // 而 v1 的列默认值用的是 datetime('now','localtime')（本地时间），
  // 同一个库里两种时间混用；前端再按本地时间解析 UTC 字符串，
  // 于是「最近检测时间」总是显示成 8 小时前（东八区）。
  //
  // 本次修正：所有时间列统一存 UTC（与 SQLite 的 datetime('now') 一致），
  // 显示时再由前端换算成本地时间。已有行里由默认值写入的本地时间也一并转换。
  //
  // 注意：SQLite 3.50 仍不支持 ALTER COLUMN SET DEFAULT，
  // 只能重建表；而 DROP TABLE 会触发外键的 ON DELETE CASCADE，
  // 把 job_script / job_db 里的关联行删掉（已实测：child 行数 1 -> 0），
  // 因此重建期间必须临时关闭外键检查。
  (db) => {
    const timestampColumns = {
      connection: ['created_at', 'updated_at', 'last_checked_at', 'last_success_at'],
      script: ['uploaded_at'],
      job: ['created_at', 'started_at', 'finished_at'],
      job_task: ['started_at', 'finished_at'],
      job_log: ['created_at'],
    };

    db.exec('PRAGMA foreign_keys = OFF');
    try {
      for (const [table, columns] of Object.entries(timestampColumns)) {
        for (const column of columns) {
          // v1 里这些列写的是本地时间，转成等价的 UTC：
          // datetime(值, 'utc') 把该值按本地时区解释，再折算成 UTC
          db.exec(
            `UPDATE ${table} SET ${column} = datetime(${column}, 'utc')
              WHERE ${column} IS NOT NULL AND ${column} NOT LIKE '%Z' AND ${column} NOT LIKE '%+%'`,
          );
        }
      }

      db.exec(`
        CREATE TABLE connection_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          name              TEXT    NOT NULL,
          type              TEXT    NOT NULL,
          host              TEXT,
          port              INTEGER,
          username          TEXT,
          password          TEXT,
          password_enc      INTEGER NOT NULL DEFAULT 0,
          database_name     TEXT,
          options_json      TEXT    NOT NULL DEFAULT '{}',
          group_name        TEXT,
          enabled           INTEGER NOT NULL DEFAULT 1,
          remark            TEXT,
          status            TEXT    NOT NULL DEFAULT 'unknown',
          status_message    TEXT,
          server_version    TEXT,
          latency_ms        INTEGER,
          last_checked_at   TEXT,
          last_success_at   TEXT,
          created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
          updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO connection_new SELECT * FROM connection;
        DROP TABLE connection;
        ALTER TABLE connection_new RENAME TO connection;
        CREATE UNIQUE INDEX idx_connection_name ON connection(name);
        CREATE INDEX idx_connection_type ON connection(type);

        CREATE TABLE script_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          name              TEXT    NOT NULL,
          version           TEXT,
          description       TEXT,
          db_type           TEXT    NOT NULL DEFAULT 'any',
          original_name     TEXT,
          stored_path       TEXT    NOT NULL,
          size_bytes        INTEGER NOT NULL DEFAULT 0,
          sha256            TEXT,
          statement_count   INTEGER,
          tags              TEXT,
          uploaded_at       TEXT    NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO script_new SELECT * FROM script;
        DROP TABLE script;
        ALTER TABLE script_new RENAME TO script;
        CREATE INDEX idx_script_db_type ON script(db_type);
        CREATE INDEX idx_script_sha256 ON script(sha256);

        CREATE TABLE job_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          name              TEXT    NOT NULL,
          description       TEXT,
          status            TEXT    NOT NULL DEFAULT 'pending',
          total_tasks       INTEGER NOT NULL DEFAULT 0,
          done_tasks        INTEGER NOT NULL DEFAULT 0,
          failed_tasks      INTEGER NOT NULL DEFAULT 0,
          concurrency       INTEGER NOT NULL DEFAULT 1,
          stop_on_error     INTEGER NOT NULL DEFAULT 1,
          dry_run           INTEGER NOT NULL DEFAULT 0,
          cron_expr         TEXT,
          created_at        TEXT    NOT NULL DEFAULT (datetime('now')),
          started_at        TEXT,
          finished_at       TEXT,
          error_message     TEXT
        );
        INSERT INTO job_new SELECT * FROM job;
        DROP TABLE job;
        ALTER TABLE job_new RENAME TO job;
        CREATE INDEX idx_job_status ON job(status);

        CREATE TABLE job_log_new (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id            INTEGER NOT NULL,
          task_id           INTEGER,
          level             TEXT    NOT NULL DEFAULT 'info',
          message           TEXT    NOT NULL,
          created_at        TEXT    NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO job_log_new SELECT * FROM job_log;
        DROP TABLE job_log;
        ALTER TABLE job_log_new RENAME TO job_log;
        CREATE INDEX idx_job_log_job ON job_log(job_id, id);
      `);
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  },

  // ---- v3: 直接 SQL 查询执行日志 ----
  (db) => {
    db.exec(`
      CREATE TABLE query_log (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        connection_id     INTEGER,
        connection_name   TEXT    NOT NULL,
        connection_type   TEXT    NOT NULL,
        sql_text          TEXT    NOT NULL,
        status            TEXT    NOT NULL,
        row_count         INTEGER,
        duration_ms       INTEGER,
        columns_json      TEXT    NOT NULL DEFAULT '[]',
        truncated         INTEGER NOT NULL DEFAULT 0,
        error_message     TEXT,
        executed_at       TEXT    NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_query_log_time ON query_log(id DESC);
      CREATE INDEX idx_query_log_connection ON query_log(connection_id, id DESC);
      CREATE INDEX idx_query_log_status ON query_log(status, id DESC);
    `);
  },

  // ---- v4: 升级脚本归档 ----
  (db) => {
    db.exec(`
      ALTER TABLE script ADD COLUMN archived_at TEXT;
      CREATE INDEX idx_script_archived ON script(archived_at);
    `);
  },

  // ---- v5: 升级脚本关联备份/回滚脚本 ----
  (db) => {
    db.exec(`
      ALTER TABLE script ADD COLUMN backup_script_id INTEGER REFERENCES script(id) ON DELETE SET NULL;
      ALTER TABLE script ADD COLUMN rollback_script_id INTEGER REFERENCES script(id) ON DELETE SET NULL;
      CREATE INDEX idx_script_backup ON script(backup_script_id);
      CREATE INDEX idx_script_rollback ON script(rollback_script_id);
    `);
  },
];

export const LATEST_VERSION = migrations.length;

/**
 * 读取 user_version。
 * 注意：node:sqlite 没有 better-sqlite3 的 db.pragma() 方法，
 * PRAGMA 赋值用 exec，读值用 prepare(...).get()。
 */
export function getUserVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row?.user_version ?? 0);
}

/**
 * 增量执行迁移。SQLite 不支持 DDL 事务的部分场景，故按版本逐个提交，
 * 单个迁移内部自身包裹事务，失败即中断并保留 user_version 不变。
 */
export function migrate(db, logger = console) {
  const current = getUserVersion(db);
  if (current >= LATEST_VERSION) {
    return { from: current, to: current, applied: [] };
  }

  const applied = [];
  for (let version = current + 1; version <= LATEST_VERSION; version += 1) {
    const step = migrations[version - 1];
    db.exec('BEGIN');
    try {
      step(db);
      db.exec(`PRAGMA user_version = ${version}`);
      db.exec('COMMIT');
      applied.push(version);
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw new Error(`元数据库迁移失败（目标版本 v${version}）：${err.message}`);
    }
  }

  if (applied.length > 0) {
    logger.info?.(`元数据库结构已升级：v${current} -> v${LATEST_VERSION}`);
  }
  return { from: current, to: LATEST_VERSION, applied };
}

export default { migrations, migrate, getUserVersion, LATEST_VERSION };

/**
 * 升级任务的持久化。
 *
 * 数据模型（三层）：
 *   job       一次升级任务
 *   job_script 任务包含哪些脚本（有序）
 *   job_db     任务目标哪些库
 *   job_task   展开后的执行矩阵单元（脚本 × 目标库），执行状态记录在这一层
 *   job_log    执行日志（按 id 递增，支持前端增量拉取）
 *
 * 关键取舍：job_task 里冗余保存 connection_name / script_name 快照，
 * 因为这两个表可能被删除，而执行历史必须保持可读 —— 因此 job_task 刻意不加外键。
 */
import { all, get, run, transaction } from '../db/meta.js';

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

const JOB_FIELDS = `id, name, description, status, total_tasks, done_tasks, failed_tasks,
  concurrency, stop_on_error, dry_run, cron_expr, created_at, started_at, finished_at, error_message`;

const TASK_FIELDS = `id, job_id, connection_id, connection_name, script_id, script_name, seq, status,
  statements_total, statements_done, rows_affected, duration_ms, error_message, error_statement,
  error_line, started_at, finished_at`;

function toJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    status: row.status,
    totalTasks: row.total_tasks,
    doneTasks: row.done_tasks,
    failedTasks: row.failed_tasks,
    concurrency: row.concurrency,
    stopOnError: row.stop_on_error === 1,
    dryRun: row.dry_run === 1,
    cronExpr: row.cron_expr ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    errorMessage: row.error_message ?? null,
  };
}

function toTask(row) {
  if (!row) return null;
  return {
    id: row.id,
    jobId: row.job_id,
    connectionId: row.connection_id,
    connectionName: row.connection_name ?? `#${row.connection_id}`,
    scriptId: row.script_id,
    scriptName: row.script_name ?? `#${row.script_id}`,
    seq: row.seq,
    status: row.status,
    statementsTotal: row.statements_total,
    statementsDone: row.statements_done,
    rowsAffected: row.rows_affected,
    durationMs: row.duration_ms,
    errorMessage: row.error_message ?? null,
    errorStatement: row.error_statement ?? null,
    errorLine: row.error_line ?? null,
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
  };
}

// ---------- 查询 ----------

export function listJobs() {
  return all(`SELECT ${JOB_FIELDS} FROM job ORDER BY created_at DESC, id DESC`).map(toJob);
}

export function getJob(id) {
  return toJob(get(`SELECT ${JOB_FIELDS} FROM job WHERE id = ?`, [Number(id)]));
}

export function countJobs() {
  return get('SELECT count(*) AS c FROM job').c;
}

export function listTasks(jobId) {
  return all(`SELECT ${TASK_FIELDS} FROM job_task WHERE job_id = ? ORDER BY seq, id`, [Number(jobId)]).map(toTask);
}

export function getTask(id) {
  return toTask(get(`SELECT ${TASK_FIELDS} FROM job_task WHERE id = ?`, [Number(id)]));
}

export function getJobScripts(jobId) {
  return all(
    `SELECT s.id, s.name, s.version, s.db_type AS dbType, s.stored_path AS storedPath,
            s.size_bytes AS sizeBytes, s.statement_count AS statementCount,
            s.backup_script_id AS backupScriptId, s.rollback_script_id AS rollbackScriptId,
            bs.name AS backupScriptName, rs.name AS rollbackScriptName, js.seq
       FROM job_script js
       JOIN script s ON s.id = js.script_id
       LEFT JOIN script bs ON bs.id = s.backup_script_id
       LEFT JOIN script rs ON rs.id = s.rollback_script_id
      WHERE js.job_id = ? ORDER BY js.seq, s.id`,
    [Number(jobId)],
  );
}

export function getJobConnections(jobId) {
  return all(
    `SELECT c.id, c.name, c.type, c.host, c.port, c.database_name AS database, c.options_json AS optionsJson,
            c.enabled, c.status, jd.seq
       FROM job_db jd JOIN connection c ON c.id = jd.connection_id
      WHERE jd.job_id = ? ORDER BY jd.seq, c.id`,
    [Number(jobId)],
  );
}

/** 任务详情（含脚本、目标库、矩阵单元） */
export function getJobDetail(id) {
  const job = getJob(id);
  if (!job) return null;
  return {
    job,
    scripts: getJobScripts(job.id),
    connections: getJobConnections(job.id).map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      host: row.host,
      port: row.port,
      database: row.database,
      options: safeParseJson(row.optionsJson),
      enabled: row.enabled === 1,
      status: row.status,
      seq: row.seq,
    })),
    tasks: listTasks(job.id),
  };
}

function safeParseJson(text) {
  try {
    return JSON.parse(text ?? '{}');
  } catch {
    return {};
  }
}

// ---------- 写入 ----------

/**
 * 创建任务：写入 job / job_script / job_db，并展开执行矩阵到 job_task。
 * @param {object} input
 * @param {string} input.name
 * @param {number[]} input.scriptIds 有序脚本
 * @param {number[]} input.connectionIds 目标库
 * @param {number} [input.concurrency]
 * @param {boolean} [input.stopOnError]
 * @param {boolean} [input.dryRun]
 */
export function createJob(input) {
  return transaction(() => {
    const timestamp = now();
    const { lastInsertRowid: jobId } = run(
      `INSERT INTO job (name, description, status, concurrency, stop_on_error, dry_run, cron_expr, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        input.name,
        input.description ?? null,
        'pending',
        Math.max(1, Number(input.concurrency) || 1),
        input.stopOnError === false ? 0 : 1,
        input.dryRun ? 1 : 0,
        input.cronExpr ?? null,
        timestamp,
      ],
    );

    const scripts = [];
    input.scriptIds.forEach((scriptId, index) => {
      const script = get('SELECT id, name, db_type, archived_at FROM script WHERE id = ?', [Number(scriptId)]);
      if (!script) throw new Error(`脚本不存在：${scriptId}`);
      if (script.archived_at) throw new Error(`脚本已归档，不能用于创建任务：${script.name}`);
      run(`INSERT INTO job_script (job_id, script_id, seq) VALUES (?,?,?)`, [jobId, script.id, index]);
      scripts.push(script);
    });

    const connections = [];
    input.connectionIds.forEach((connectionId, index) => {
      const connection = get('SELECT id, name FROM connection WHERE id = ?', [Number(connectionId)]);
      if (!connection) throw new Error(`数据库连接不存在：${connectionId}`);
      run(`INSERT INTO job_db (job_id, connection_id, seq) VALUES (?,?,?)`, [jobId, connection.id, index]);
      connections.push(connection);
    });

    // 展开执行矩阵：同一目标库内的脚本按 seq 串行，因此 seq 用脚本序号
    let taskSeq = 0;
    for (const connection of connections) {
      for (const script of scripts) {
        run(
          `INSERT INTO job_task (job_id, connection_id, connection_name, script_id, script_name, seq, status)
           VALUES (?,?,?,?,?,?, 'pending')`,
          [jobId, connection.id, connection.name, script.id, script.name, taskSeq],
        );
        taskSeq += 1;
      }
    }

    run(`UPDATE job SET total_tasks = ? WHERE id = ?`, [taskSeq, jobId]);
    return getJobDetail(jobId);
  });
}

export function deleteJob(id) {
  const job = getJob(id);
  if (!job) return false;
  transaction(() => {
    run('DELETE FROM job_log WHERE job_id = ?', [Number(id)]);
    run('DELETE FROM job_task WHERE job_id = ?', [Number(id)]);
    run('DELETE FROM job_script WHERE job_id = ?', [Number(id)]);
    run('DELETE FROM job_db WHERE job_id = ?', [Number(id)]);
    run('DELETE FROM job WHERE id = ?', [Number(id)]);
  });
  return true;
}

export function updateJob(id, patch) {
  const job = getJob(id);
  if (!job) return null;
  run(
    `UPDATE job SET name = ?, description = ?, concurrency = ?, stop_on_error = ?, dry_run = ?, cron_expr = ?
     WHERE id = ?`,
    [
      patch.name ?? job.name,
      patch.description ?? job.description,
      patch.concurrency === undefined ? job.concurrency : Math.max(1, Number(patch.concurrency) || 1),
      patch.stopOnError === undefined ? (job.stopOnError ? 1 : 0) : patch.stopOnError ? 1 : 0,
      patch.dryRun === undefined ? (job.dryRun ? 1 : 0) : patch.dryRun ? 1 : 0,
      patch.cronExpr === undefined ? job.cronExpr : patch.cronExpr,
      Number(id),
    ],
  );
  return getJob(id);
}

export function setJobStatus(id, status, { errorMessage } = {}) {
  const jobId = Number(id);
  const timestamp = now();

  switch (status) {
    case 'running':
      // 保留首次开始时间，便于"重试失败项"时不重置整体耗时语义
      run(`UPDATE job SET status = 'running', started_at = COALESCE(started_at, ?), finished_at = NULL, error_message = NULL WHERE id = ?`, [
        timestamp,
        jobId,
      ]);
      break;
    case 'pending':
      run(`UPDATE job SET status = 'pending', started_at = NULL, finished_at = NULL, error_message = ? WHERE id = ?`, [
        errorMessage ?? null,
        jobId,
      ]);
      break;
    case 'success':
    case 'failed':
    case 'cancelled':
    case 'interrupted':
      run(`UPDATE job SET status = ?, finished_at = ?, error_message = ? WHERE id = ?`, [
        status,
        timestamp,
        errorMessage ?? null,
        jobId,
      ]);
      break;
    default:
      run(`UPDATE job SET status = ?, error_message = ? WHERE id = ?`, [status, errorMessage ?? null, jobId]);
  }
  return getJob(jobId);
}

/** 依据 task 状态重算任务计数与总体状态 */
export function refreshJobCounters(id) {
  const jobId = Number(id);
  const rows = all('SELECT status, count(*) AS c FROM job_task WHERE job_id = ? GROUP BY status', [jobId]);
  const counts = Object.fromEntries(rows.map((r) => [r.status, Number(r.c)]));
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);

  const done = (counts.success ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0) + (counts.cancelled ?? 0);
  const failed = (counts.failed ?? 0) + (counts.skipped ?? 0);

  run('UPDATE job SET total_tasks = ?, done_tasks = ?, failed_tasks = ? WHERE id = ?', [
    total,
    done,
    failed,
    jobId,
  ]);

  const job = getJob(jobId);
  if (!job) return null;

  // 只有所有 task 都收官时才切换终态，避免并发执行中途误判
  if (job.status === 'running' && done >= total) {
    if ((counts.running ?? 0) > 0 || (counts.pending ?? 0) > 0) return job;
    if ((counts.cancelled ?? 0) > 0 && (counts.failed ?? 0) === 0) setJobStatus(jobId, 'cancelled');
    else if ((counts.failed ?? 0) > 0 || (counts.skipped ?? 0) > 0) setJobStatus(jobId, 'failed');
    else setJobStatus(jobId, 'success');
  }
  return getJob(jobId);
}

/**
 * 把任务单元置为执行中。
 * 必须把上一轮的进度字段全部清零：否则"重试失败项"或重复执行时，
 * 界面会在任务刚启动的瞬间就显示上一次跑完的语句数（已实际踩到）。
 */
export function setTaskRunning(id) {
  run(
    `UPDATE job_task SET status = 'running', started_at = ?, error_message = NULL, error_statement = NULL,
       error_line = NULL, statements_total = 0, statements_done = 0, rows_affected = 0, duration_ms = NULL
     WHERE id = ?`,
    [now(), Number(id)],
  );
}

export function setTaskResult(id, result) {
  run(
    `UPDATE job_task SET status = ?, statements_total = ?, statements_done = ?, rows_affected = ?,
       duration_ms = ?, error_message = ?, error_statement = ?, error_line = ?, finished_at = ?
     WHERE id = ?`,
    [
      result.status,
      result.statementsTotal ?? 0,
      result.statementsDone ?? 0,
      result.rowsAffected ?? 0,
      result.durationMs ?? null,
      result.error ?? null,
      result.errorStatement ?? null,
      result.errorLine ?? null,
      now(),
      Number(id),
    ],
  );
}

export function setTaskStatus(id, status, message) {
  run('UPDATE job_task SET status = ?, error_message = ?, finished_at = ? WHERE id = ?', [
    status,
    message ?? null,
    now(),
    Number(id),
  ]);
}

/** 把还没跑的任务标成 skipped（用于 stop_on_error 时跳过同库的后续脚本） */
export function skipPendingTasks(jobId, { connectionId, reason }) {
  if (connectionId === undefined) {
    return run(
      `UPDATE job_task SET status = 'skipped', error_message = ?, finished_at = ?
        WHERE job_id = ? AND status IN ('pending','running')`,
      [reason ?? null, now(), Number(jobId)],
    ).changes;
  }
  return run(
    `UPDATE job_task SET status = 'skipped', error_message = ?, finished_at = ?
      WHERE job_id = ? AND connection_id = ? AND status = 'pending'`,
    [reason ?? null, now(), Number(jobId), Number(connectionId)],
  ).changes;
}

/** 重试失败项：把 failed / skipped / cancelled 复位为 pending */
export function resetFailedTasks(jobId) {
  const changed = run(
    `UPDATE job_task SET status = 'pending', statements_done = 0, rows_affected = 0, duration_ms = NULL,
       error_message = NULL, error_statement = NULL, error_line = NULL, started_at = NULL, finished_at = NULL
     WHERE job_id = ? AND status IN ('failed','skipped','cancelled')`,
    [Number(jobId)],
  ).changes;
  run('UPDATE job SET failed_tasks = 0, error_message = NULL WHERE id = ?', [Number(jobId)]);
  return changed;
}

// ---------- 日志 ----------

export function appendLog(jobId, { level = 'info', taskId = null, message }) {
  return run('INSERT INTO job_log (job_id, task_id, level, message, created_at) VALUES (?,?,?,?,?)', [
    Number(jobId),
    taskId === null || taskId === undefined ? null : Number(taskId),
    level,
    String(message).slice(0, 4000),
    now(),
  ]).lastInsertRowid;
}

export function listLogs(jobId, { after = 0, limit = 500 } = {}) {
  return all(
    `SELECT id, job_id AS jobId, task_id AS taskId, level, message, created_at AS createdAt
       FROM job_log WHERE job_id = ? AND id > ? ORDER BY id LIMIT ?`,
    [Number(jobId), Number(after) || 0, Math.min(2000, Math.max(1, Number(limit) || 500))],
  );
}

export function countLogs(jobId) {
  return get('SELECT count(*) AS c FROM job_log WHERE job_id = ?', [Number(jobId)]).c;
}

/**
 * 启动时清理"僵尸任务"。
 *
 * 进程被强杀（Windows 上 Ctrl+C 即如此）时，job 会停留在 running，
 * 重启后必须把它标记为 interrupted，否则界面上永远显示"执行中"。
 */
export function markInterruptedJobs() {
  const stale = all(`SELECT id, name FROM job WHERE status = 'running'`);
  if (stale.length === 0) return [];

  const timestamp = now();
  for (const job of stale) {
    run(
      `UPDATE job_task SET status = 'interrupted', error_message = '服务重启，执行被中断', finished_at = ?
        WHERE job_id = ? AND status IN ('pending','running')`,
      [timestamp, job.id],
    );
    run(`UPDATE job SET status = 'interrupted', finished_at = ? WHERE id = ?`, [timestamp, job.id]);
    appendLog(job.id, {
      level: 'warn',
      message: '服务重启：该任务上次执行未正常结束，已标记为「已中断」。可点击「重试失败项」继续。',
    });
  }
  return stale.map((job) => job.id);
}

export default {
  listJobs,
  getJob,
  getJobDetail,
  getTask,
  listTasks,
  countJobs,
  createJob,
  updateJob,
  deleteJob,
  setJobStatus,
  refreshJobCounters,
  setTaskRunning,
  setTaskResult,
  setTaskStatus,
  skipPendingTasks,
  resetFailedTasks,
  appendLog,
  listLogs,
  countLogs,
  markInterruptedJobs,
};

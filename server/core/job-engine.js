/**
 * 升级任务编排引擎。
 *
 * 执行模型：
 *   - 一个任务展开成「脚本 × 目标库」的执行矩阵（job_task）
 *   - **同一目标库内串行**：数据库升级必须保序，同库的脚本按 seq 依次执行
 *   - **不同目标库之间按 concurrency 并发**（默认 1，即完全串行）
 *   - 每个目标库对应一个"会话"：连接建立一次，按序跑完该库的所有脚本再关闭，
 *     既避免为每个脚本重复建连，也保证同一库的脚本共用同一个连接上下文
 *
 * 随时停止：
 *   stop(jobId) 只置一次取消标志，执行器在**每条语句之前**检查，
 *   因此停止是语句粒度生效的；支持事务的库会把当前脚本整体回滚，
 *   不支持的库则如实记录已执行到第几条。
 *
 * 失败处理：
 *   stop_on_error=true（默认）时，某库失败后该库的后续脚本标记 skipped，
 *   但**其它库继续执行** —— 一台机器的问题不应该阻断其它机器的升级。
 */
import fs from 'node:fs';

import config from '../config.js';
import { executeScript, resolveExecutionProfile } from './runner.js';
import { createLogger } from '../util/logger.js';
import { getConnectionWithSecrets } from '../services/connection-store.js';
import { getScript, scriptFilePath } from '../services/script-store.js';
import {
  appendLog,
  createJob,
  getJob,
  getJobDetail,
  listTasks,
  refreshJobCounters,
  resetFailedTasks,
  setJobStatus,
  setTaskResult,
  setTaskRunning,
  setTaskStatus,
  skipPendingTasks,
} from '../services/job-store.js';

const logger = createLogger('job-engine');

/** jobId -> { controller, startedAt, dryRun } */
const running = new Map();

export const isJobRunning = (jobId) => running.has(Number(jobId));
export const runningJobs = () => [...running.keys()];

/** 有界并发执行器：最多同时跑 limit 个任务，逐个补位 */
async function runWithConcurrency(items, limit, worker) {
  const queue = [...items];
  const size = Math.max(1, Math.min(limit, queue.length || 1));

  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      await worker(item);
    }
  });

  await Promise.all(runners);
}

/** 每个目标库一个会话：连接一次，按序跑完该库全部脚本 */
async function runConnectionSession({ jobId, connectionId, tasks, context }) {
  const { controller, dryRun, stopOnError, log } = context;
  const connection = getConnectionWithSecrets(connectionId);

  if (!connection) {
    for (const task of tasks) {
      setTaskStatus(task.id, 'failed', '数据库连接已不存在');
    }
    await log('error', `目标库 #${connectionId} 的连接配置已不存在，跳过其全部脚本`, tasks[0]?.id);
    return;
  }

  const profile = resolveExecutionProfile(connection);
  await log(
    'info',
    `▶ 目标库「${connection.name}」开始执行：${tasks.length} 个脚本 · ${profile.typeLabel} · ` +
      `${profile.transactionalDdl ? '整脚本事务（失败可回滚）' : '逐条执行（DDL 不可回滚）'}`,
    tasks[0]?.id,
  );

  let abortedByFailure = false;

  for (const task of tasks) {
    if (controller.aborted) {
      setTaskStatus(task.id, 'cancelled', '任务已停止，未开始执行');
      await log('warn', `■ 「${connection.name}」收到停止请求，剩余脚本不再执行`, task.id);
      continue;
    }
    if (abortedByFailure) {
      setTaskStatus(task.id, 'skipped', '同一目标库中前一个脚本失败，已跳过');
      await log('warn', `⏭ 跳过「${connection.name}」的脚本 ${task.scriptName}（前序脚本失败）`, task.id);
      continue;
    }

    setTaskRunning(task.id);
    await log('info', `── 执行脚本「${task.scriptName}」→「${connection.name}」`, task.id);

    let buffer;
    try {
      const scriptPath = resolveScriptPath(task.scriptId);
      if (!scriptPath) {
        setTaskResult(task.id, {
          status: 'failed',
          error: '脚本文件已不存在（可能已被删除）',
          durationMs: 0,
        });
        await log('error', `脚本「${task.scriptName}」的文件已不存在`, task.id);
        abortedByFailure = stopOnError;
        continue;
      }
      buffer = fs.readFileSync(scriptPath, 'utf8');
    } catch (err) {
      setTaskResult(task.id, { status: 'failed', error: `读取脚本失败：${err.message}`, durationMs: 0 });
      await log('error', `读取脚本「${task.scriptName}」失败：${err.message}`, task.id);
      abortedByFailure = stopOnError;
      continue;
    }

    let lastLogged = 0;
    const startedAt = Date.now();

    const result = await executeScript({
      connection,
      sql: buffer,
      signal: controller.signal,
      dryRun,
      statementTimeoutMs: config.job.statementTimeoutMs,
      onEvent: (event) => {
        if (event.type === 'log') {
          void log(event.level ?? 'info', event.message, task.id);
          return;
        }
        if (event.type === 'statement') {
          // 逐条刷库会产生大量写入，这里按进度节流：每达到 10% 或每 50 条记一次
          const step = Math.max(1, Math.floor(event.total / 10));
          if (event.index - lastLogged >= step || event.index === event.total) {
            lastLogged = event.index;
            void log(
              'debug',
              `  ${connection.name} · ${task.scriptName}：第 ${event.index}/${event.total} 条完成` +
                `${event.rowsAffected === null ? '' : `（影响 ${event.rowsAffected} 行）`}`,
              task.id,
            );
          }
          // 执行过程中同步刷新进度，前端轮询即可看到实时推进
          setTaskResult(task.id, {
            status: 'running',
            statementsTotal: event.total,
            statementsDone: event.index,
            rowsAffected: null,
            durationMs: Date.now() - startedAt,
          });
        }
      },
    });

    const summary = {
      status: result.status,
      statementsTotal: result.statementsTotal,
      statementsDone: result.statementsDone,
      rowsAffected: result.rowsAffected,
      durationMs: result.durationMs,
      error: result.error,
      errorStatement: result.errorStatement,
      errorLine: result.errorLine,
      dryRun: result.dryRun === true,
    };
    setTaskResult(task.id, summary);

    const seconds = (result.durationMs / 1000).toFixed(2);
    if (result.dryRun) {
      await log(
        'info',
        `◎ 「${connection.name}」脚本「${task.scriptName}」预演完成：切分 ${result.statementsTotal} 条语句（未执行）· ${seconds}s`,
        task.id,
      );
    } else if (result.status === 'success') {
      await log(
        'info',
        `✔ 「${connection.name}」脚本「${task.scriptName}」执行成功：` +
          `${result.statementsDone}/${result.statementsTotal} 条 · ${seconds}s` +
          `${result.rowsAffected ? ` · 影响 ${result.rowsAffected} 行` : ''}`,
        task.id,
      );
    } else if (result.status === 'cancelled') {
      await log(
        'warn',
        `■ 「${connection.name}」脚本「${task.scriptName}」已停止：执行到 ${result.statementsDone}/${result.statementsTotal} 条` +
          `${result.rolledBack ? '（已回滚，未产生变更）' : '（已执行的语句保持提交）'}`,
        task.id,
      );
    } else {
      abortedByFailure = stopOnError;
      await log(
        'error',
        `✘ 「${connection.name}」脚本「${task.scriptName}」失败（第 ${result.errorLine ?? '?'} 行）：${result.error}` +
          `${result.rolledBack ? ' —— 已回滚' : ''}`,
        task.id,
      );
    }
  }

  await log(
    'info',
    `◀ 目标库「${connection.name}」执行结束${abortedByFailure ? '（存在失败，后续脚本已跳过）' : ''}`,
    tasks[0]?.id,
  );
}

/** 通过 scriptId 找到磁盘文件路径（脚本可能在任务创建后被删除） */
function resolveScriptPath(scriptId) {
  const script = getScript(scriptId);
  if (!script) return null;
  const file = scriptFilePath(script);
  return fs.existsSync(file) ? file : null;
}

const RELATED_ACTIONS = {
  backup: { label: '备份', relationField: 'backupScriptId' },
  rollback: { label: '回滚', relationField: 'rollbackScriptId' },
};

/**
 * 基于现有升级任务创建并启动备份/回滚任务。
 * 使用原任务的目标库、并发和失败策略；脚本取升级脚本当前关联的备份/回滚脚本。
 */
export async function startRelatedJob(jobId, mode) {
  const action = RELATED_ACTIONS[mode];
  if (!action) throw Object.assign(new Error(`不支持的任务操作：${mode}`), { status: 400 });

  const id = Number(jobId);
  const detail = getJobDetail(id);
  if (!detail) throw Object.assign(new Error(`任务不存在：${jobId}`), { status: 404 });
  if (running.has(id)) {
    throw Object.assign(new Error(`任务正在执行，无法发起${action.label}：${detail.job.name}`), { status: 409 });
  }

  const missing = [];
  const invalid = [];
  const scriptIds = [];
  const seen = new Set();

  for (const script of detail.scripts) {
    const relatedId = Number(script[action.relationField]) || null;
    if (!relatedId) {
      missing.push(script.name);
      continue;
    }
    const related = getScript(relatedId);
    if (!related) {
      invalid.push(`${script.name}（关联记录不存在）`);
      continue;
    }
    if (related.archived) {
      invalid.push(`${script.name} → ${related.name}（已归档）`);
      continue;
    }
    if (!seen.has(related.id)) {
      seen.add(related.id);
      scriptIds.push(related.id);
    }
  }

  if (missing.length > 0 || invalid.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`未关联${action.label}脚本：${missing.join('、')}`);
    if (invalid.length > 0) parts.push(`关联脚本不可用：${invalid.join('、')}`);
    throw Object.assign(
      new Error(`无法发起${action.label}：${parts.join('；')}。请先在脚本详情中补充或修复关联。`),
      { status: 400 },
    );
  }

  const sourceName = detail.job.name;
  const relatedJob = createJob({
    name: `${sourceName} · ${action.label}任务`.slice(0, 80),
    description: `由任务「${sourceName}」发起，按原目标库执行关联的${action.label}脚本`,
    scriptIds,
    connectionIds: detail.connections.map((connection) => connection.id),
    concurrency: detail.job.concurrency,
    stopOnError: detail.job.stopOnError,
    dryRun: false,
  });

  const started = await startJob(relatedJob.job.id);
  return { sourceJobId: id, action: mode, label: action.label, data: started };
}

/**
 * 启动任务执行。
 * @param {number} jobId
 * @param {object} [options]
 * @param {boolean} [options.dryRun] 仅切分不执行
 * @param {boolean} [options.retryFailed] 先把失败/跳过的任务复位再执行
 */
export async function startJob(jobId, options = {}) {
  const id = Number(jobId);
  const job = getJob(id);
  if (!job) throw Object.assign(new Error(`任务不存在：${jobId}`), { status: 404 });
  if (running.has(id)) throw Object.assign(new Error(`任务已在执行中：${job.name}`), { status: 409 });

  const controller = new AbortController();
  const log = (level, message, taskId = null) => {
    appendLog(id, { level, message, taskId });
    return Promise.resolve();
  };

  if (options.retryFailed) {
    const reset = resetFailedTasks(id);
    if (reset > 0) await log('info', `重试准备：已复位 ${reset} 个失败/跳过/停止的任务单元`);
  }

  const dryRun = options.dryRun ?? job.dryRun;
  running.set(id, { controller, startedAt: Date.now(), dryRun });
  setJobStatus(id, 'running');
  await log(
    'info',
    `=== 任务「${job.name}」开始${dryRun ? '（预演模式：只切分不执行）' : ''} ` +
      `并发 ${job.concurrency} · 失败${job.stopOnError ? '即停' : '继续'} ===`,
  );

  // 后台执行：API 立刻返回，前端轮询进度。
  //
  // 这里用 setTimeout(0) 而不是 setImmediate，区别很关键：
  // SQLite 驱动的 execute() 是同步 API（node:sqlite），await 切换不出事件循环。
  // setImmediate 的回调在事件循环的 check 阶段执行，排在 I/O 轮询**之前**，
  // 于是同步执行会抢在 HTTP 响应写入 socket 之前发生，请求会被阻塞到脚本跑完
  // （实测：6 秒的脚本让 POST /jobs/:id/start 耗时 5628ms）。
  // setTimeout(0) 先经过 timers 阶段，给 I/O 一个机会把响应真正发出去。
  setTimeout(() => {
    void (async () => {
    try {
      const tasks = listTasks(id).filter((task) => task.status === 'pending' || task.status === 'running');
      if (tasks.length === 0) {
        await log('warn', '没有待执行的任务单元（可能已全部完成）');
        refreshJobCounters(id);
        return;
      }

      // 按目标库分组，组内保持 seq 顺序
      const groups = new Map();
      for (const task of tasks) {
        if (!groups.has(task.connectionId)) groups.set(task.connectionId, []);
        groups.get(task.connectionId).push(task);
      }
      await log(
        'info',
        `执行矩阵：${groups.size} 个目标库 × ${tasks.length} 个任务单元（同库串行、跨库并发 ${job.concurrency}）`,
      );

      const context = { controller, dryRun, stopOnError: job.stopOnError, log };
      await runWithConcurrency([...groups.entries()], job.concurrency, ([connectionId, groupTasks]) =>
        runConnectionSession({ jobId: id, connectionId, tasks: groupTasks, context }),
      );

      const finalJob = refreshJobCounters(id);
      await log(
        finalJob?.status === 'success' ? 'info' : 'warn',
        `=== 任务「${job.name}」执行结束：${finalJob?.status} ` +
          `（成功 ${(finalJob?.totalTasks ?? 0) - (finalJob?.failedTasks ?? 0)} / 失败或跳过 ${finalJob?.failedTasks ?? 0}） ===`,
      );
    } catch (err) {
      logger.error(`任务 ${id} 执行异常`, err);
      appendLog(id, { level: 'error', message: `执行过程异常：${err.message}` });
      setJobStatus(id, 'failed', { errorMessage: err.message });
      } finally {
        running.delete(id);
        refreshJobCounters(id);
      }
    })();
  });

  return getJobDetail(id);
}

/** 请求停止；返回是否确实发出了停止信号 */
export function stopJob(jobId) {
  const id = Number(jobId);
  const entry = running.get(id);
  if (!entry) {
    const job = getJob(id);
    if (!job) throw Object.assign(new Error(`任务不存在：${jobId}`), { status: 404 });
    if (job.status !== 'running') {
      throw Object.assign(new Error(`任务当前不是执行中状态（${job.status}），无需停止`), { status: 409 });
    }
    // 状态是 running 但没有执行句柄：说明是重启前的残留，直接纠正状态
    setJobStatus(id, 'cancelled', { errorMessage: '执行句柄已丢失（服务可能重启过）' });
    return { stopped: false, corrected: true };
  }

  entry.controller.abort();
  appendLog(id, { level: 'warn', message: '收到停止请求，将在当前语句执行完成后中断' });
  return { stopped: true };
}

/** 进程退出时中止所有在跑的任务（供优雅停止调用） */
export async function shutdownEngine() {
  const ids = [...running.keys()];
  if (ids.length === 0) return;
  logger.warn(`服务正在停止，中止 ${ids.length} 个执行中的任务`);
  for (const id of ids) {
    running.get(id)?.controller.abort();
  }
  // 给执行器一点时间把状态与日志落库
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const id of ids) {
    const job = getJob(id);
    if (job?.status === 'running') setJobStatus(id, 'interrupted', { errorMessage: '服务停止，执行被中断' });
  }
}

/** 引擎当前状态（供 /api/health 与诊断接口展示） */
export function engineStatus() {
  return {
    running: [...running.entries()].map(([jobId, entry]) => ({
      jobId,
      dryRun: entry.dryRun,
      elapsedMs: Date.now() - entry.startedAt,
    })),
    concurrencyDefault: config.job.concurrency,
  };
}

export default {
  startJob,
  startRelatedJob,
  stopJob,
  isJobRunning,
  runningJobs,
  shutdownEngine,
  engineStatus,
  resolveExecutionProfile,
};

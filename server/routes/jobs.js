/**
 * 升级任务接口。
 *
 * 创建 -> 启动 -> 轮询进度/日志 -> 停止 / 重试失败项 / 删除
 * 启动是"后台执行 + 立即返回"，因此前端靠轮询 /api/jobs/:id 拿进度。
 */
import { Router } from 'express';

import { requireToken } from '../security/local-token.js';
import { engineStatus, isJobRunning, startJob, startRelatedJob, stopJob } from '../core/job-engine.js';
import { resolveExecutionProfile } from '../core/runner.js';
import {
  countJobs,
  createJob,
  deleteJob,
  getJobDetail,
  getJobScripts,
  getJobConnections,
  listJobs,
  listLogs,
  listTasks,
  updateJob,
} from '../services/job-store.js';
import { getConnection, getConnectionWithSecrets } from '../services/connection-store.js';
import { getScript } from '../services/script-store.js';

const router = Router();

/** 预演：不执行，只算出每个"脚本 × 目标库"的切分规模与执行策略 */
function buildPreview({ scriptIds, connectionIds }) {
  const matrix = [];
  for (const connectionId of connectionIds) {
    const connection = getConnectionWithSecrets(connectionId) ?? getConnection(connectionId);
    if (!connection) {
      matrix.push({ connectionId, error: '数据库连接不存在' });
      continue;
    }
    const profile = resolveExecutionProfile(connection);
    for (const scriptId of scriptIds) {
      const script = getScript(scriptId);
      if (!script) {
        matrix.push({ connectionId, scriptId, error: '脚本不存在' });
        continue;
      }
      if (script.archived) {
        matrix.push({ connectionId, scriptId, scriptName: script.name, error: '脚本已归档，不能用于创建任务' });
        continue;
      }
      matrix.push({
        connectionId: connection.id,
        connectionName: connection.name,
        connectionStatus: connection.status,
        connectionEnabled: connection.enabled,
        typeLabel: profile.typeLabel,
        dialect: profile.dialect,
        transactionalDdl: profile.transactionalDdl,
        scriptId: script.id,
        scriptName: script.name,
        scriptDbType: script.dbType,
        statementCount: script.statementCount,
        sizeBytes: script.sizeBytes,
      });
    }
  }
  return matrix;
}

function validatePayload(body, { partial = false } = {}) {
  const errors = [];
  if (!partial || body.name !== undefined) {
    if (!String(body.name ?? '').trim()) errors.push('任务名称不能为空');
    else if (String(body.name).length > 80) errors.push('任务名称不能超过 80 个字符');
  }
  if (!partial || body.scriptIds !== undefined) {
    if (!Array.isArray(body.scriptIds) || body.scriptIds.length === 0) errors.push('至少选择一个升级脚本');
  }
  if (!partial || body.connectionIds !== undefined) {
    if (!Array.isArray(body.connectionIds) || body.connectionIds.length === 0) errors.push('至少选择一个目标数据库');
  }
  if (body.concurrency !== undefined) {
    const value = Number(body.concurrency);
    if (!Number.isInteger(value) || value < 1 || value > 16) errors.push('并发数必须是 1-16 的整数');
  }
  return errors;
}

// ---- 列表 ----
router.get('/jobs', (req, res) => {
  res.json({
    ok: true,
    data: listJobs().map((job) => ({ ...job, running: isJobRunning(job.id) })),
    total: countJobs(),
    engine: engineStatus(),
  });
});

// ---- 创建（含矩阵预演）----
router.post('/jobs/preview', requireToken, (req, res) => {
  const { scriptIds = [], connectionIds = [] } = req.body ?? {};
  const matrix = buildPreview({
    scriptIds: scriptIds.map(Number),
    connectionIds: connectionIds.map(Number),
  });
  res.json({
    ok: true,
    matrix,
    totals: {
      scripts: scriptIds.length,
      connections: connectionIds.length,
      tasks: scriptIds.length * connectionIds.length,
      statements: matrix.reduce((sum, item) => sum + (item.statementCount ?? 0), 0),
    },
  });
});

router.post('/jobs', requireToken, async (req, res) => {
  const body = req.body ?? {};
  const errors = validatePayload(body);
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('；'), errors });

  try {
    const detail = createJob({
      name: String(body.name).trim(),
      description: body.description ? String(body.description) : null,
      scriptIds: body.scriptIds.map(Number),
      connectionIds: body.connectionIds.map(Number),
      concurrency: body.concurrency,
      stopOnError: body.stopOnError !== false,
      dryRun: body.dryRun === true,
      cronExpr: body.cronExpr ? String(body.cronExpr) : null,
    });

    if (body.autoStart === true) {
      const started = await startJob(detail.job.id);
      return res.status(201).json({ ok: true, data: started, started: true });
    }
    return res.status(201).json({ ok: true, data: detail, started: false });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

// ---- 详情 ----
router.get('/jobs/:id', (req, res) => {
  const detail = getJobDetail(req.params.id);
  if (!detail) return res.status(404).json({ ok: false, error: `任务不存在：${req.params.id}` });
  res.json({ ok: true, data: detail, running: isJobRunning(detail.job.id) });
});

// ---- 日志（增量拉取）----
router.get('/jobs/:id/logs', (req, res) => {
  const detail = getJobDetail(req.params.id);
  if (!detail) return res.status(404).json({ ok: false, error: `任务不存在：${req.params.id}` });
  const after = Number(req.query.after) || 0;
  const limit = Number(req.query.limit) || 500;
  res.json({
    ok: true,
    data: listLogs(detail.job.id, { after, limit }),
    after,
    jobStatus: detail.job.status,
    running: isJobRunning(detail.job.id),
  });
});

// ---- 修改（仅未执行过的任务可改）----
router.put('/jobs/:id', requireToken, (req, res) => {
  const detail = getJobDetail(req.params.id);
  if (!detail) return res.status(404).json({ ok: false, error: `任务不存在：${req.params.id}` });
  if (isJobRunning(detail.job.id)) {
    return res.status(409).json({ ok: false, error: '任务正在执行，无法修改' });
  }
  if (detail.job.status === 'running') {
    return res.status(409).json({ ok: false, error: '任务状态异常（执行中），请先停止或重启服务' });
  }

  const body = req.body ?? {};
  const errors = validatePayload({ ...detail.job, ...body }, { partial: true });
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('；'), errors });

  const updated = updateJob(detail.job.id, body);
  return res.json({ ok: true, data: { job: updated, scripts: getJobScripts(updated.id), connections: getJobConnections(updated.id), tasks: listTasks(updated.id) } });
});

// ---- 启动 / 停止 / 重试 ----
router.post('/jobs/:id/start', requireToken, async (req, res) => {
  try {
    const detail = await startJob(req.params.id, {
      dryRun: req.body?.dryRun,
      retryFailed: req.body?.retryFailed === true,
    });
    res.json({ ok: true, data: detail, running: true });
  } catch (err) {
    res.status(err.status ?? 500).json({ ok: false, error: err.message });
  }
});

router.post('/jobs/:id/backup', requireToken, async (req, res) => {
  try {
    const result = await startRelatedJob(req.params.id, 'backup');
    res.json({ ok: true, ...result, message: `已创建并启动备份任务「${result.data.job.name}」` });
  } catch (err) {
    res.status(err.status ?? 500).json({ ok: false, error: err.message });
  }
});

router.post('/jobs/:id/rollback', requireToken, async (req, res) => {
  try {
    const result = await startRelatedJob(req.params.id, 'rollback');
    res.json({ ok: true, ...result, message: `已创建并启动回滚任务「${result.data.job.name}」` });
  } catch (err) {
    res.status(err.status ?? 500).json({ ok: false, error: err.message });
  }
});

router.post('/jobs/:id/stop', requireToken, (req, res) => {
  try {
    const outcome = stopJob(req.params.id);
    res.json({
      ok: true,
      ...outcome,
      message: outcome.stopped
        ? '已发送停止请求，将在当前语句执行完成后中断'
        : '没有活动的执行句柄，已把任务状态纠正为已停止',
      data: getJobDetail(req.params.id),
    });
  } catch (err) {
    res.status(err.status ?? 500).json({ ok: false, error: err.message });
  }
});

router.post('/jobs/:id/retry-failed', requireToken, async (req, res) => {
  try {
    const detail = await startJob(req.params.id, { retryFailed: true });
    res.json({ ok: true, data: detail, running: true, message: '已复位失败/跳过的任务单元并重新开始执行' });
  } catch (err) {
    res.status(err.status ?? 500).json({ ok: false, error: err.message });
  }
});

// ---- 删除 ----
router.delete('/jobs/:id', requireToken, (req, res) => {
  const detail = getJobDetail(req.params.id);
  if (!detail) return res.status(404).json({ ok: false, error: `任务不存在：${req.params.id}` });
  if (isJobRunning(detail.job.id)) {
    return res.status(409).json({ ok: false, error: '任务正在执行，请先停止再删除' });
  }
  deleteJob(detail.job.id);
  return res.json({ ok: true, deleted: detail.job.id, name: detail.job.name });
});

export default router;

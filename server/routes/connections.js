/**
 * 数据库连接管理接口。
 *
 * 权限约定：读取接口不要求令牌（方便浏览器直接看状态），
 * 所有会改变状态或**会主动连接目标库**的接口都要求 x-runbook-token。
 */
import { Router } from 'express';

import { DRIVER_TYPES, driverMeta, listDriverTypes, testConnection } from '../drivers/index.js';
import { requireToken } from '../security/local-token.js';
import config from '../config.js';
import {
  countConnections,
  createConnection,
  deleteConnection,
  encryptionMode,
  findByName,
  getConnection,
  getConnectionWithSecrets,
  listConnections,
  toDriverConfig,
  updateConnection,
} from '../services/connection-store.js';
import {
  ConnectionTransferError,
  createConnectionExport,
  importConnectionFile,
} from '../services/connection-transfer.js';
import { checkAll, checkConnection, checkDraft, monitorStatus } from '../services/connection-monitor.js';

const router = Router();

/** 表单校验，返回中文错误信息（前端可直接展示） */
function validatePayload(body, { partial = false } = {}) {
  const errors = [];
  const name = String(body?.name ?? '').trim();
  const type = String(body?.type ?? '').trim().toLowerCase();

  if (!partial || body?.name !== undefined) {
    if (!name) errors.push('连接名称不能为空');
    else if (name.length > 64) errors.push('连接名称不能超过 64 个字符');
  }
  if (!partial || body?.type !== undefined) {
    if (!type) errors.push('数据库类型不能为空');
    else if (!DRIVER_TYPES.includes(type)) {
      errors.push(`不支持的数据库类型：${type}（可选：${DRIVER_TYPES.join(' / ')}）`);
    }
  }

  const port = body?.port;
  if (port !== undefined && port !== null && port !== '') {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      errors.push('端口必须是 1-65535 之间的整数');
    }
  }

  if (body?.host !== undefined && typeof body.host !== 'string') errors.push('主机必须是字符串');
  if (body?.options !== undefined && (typeof body.options !== 'object' || body.options === null)) {
    errors.push('options 必须是对象');
  }

  return { errors, name, type };
}

/** 表单 -> 存储结构 */
function normalizePayload(body, { existing } = {}) {
  return {
    name: String(body.name).trim(),
    type: String(body.type).trim().toLowerCase(),
    host: String(body.host ?? '').trim(),
    port: body.port === '' || body.port === undefined || body.port === null ? null : Number(body.port),
    username: String(body.username ?? '').trim(),
    // 掩码值交由存储层判断为"不修改密码"
    password: body.password,
    database: String(body.database ?? '').trim(),
    options: body.options ?? {},
    groupName: body.groupName ? String(body.groupName).trim() : null,
    enabled: body.enabled !== false,
    remark: body.remark ? String(body.remark) : null,
    ...(existing ? { id: existing.id } : {}),
  };
}

// ---- 驱动元数据（前端动态表单依赖） ----
router.get('/meta/driver-types', (req, res) => {
  const config_hint = req.query.config ? JSON.parse(String(req.query.config)) : {};
  res.json({
    ok: true,
    data: listDriverTypes(config_hint),
    encryption: encryptionMode(),
    secretConfigured: Boolean(config.secret),
  });
});

// ---- 连接列表 ----
router.get('/connections', (req, res) => {
  res.json({
    ok: true,
    data: listConnections(),
    total: countConnections(),
    monitor: monitorStatus(),
  });
});

// ---- 导入 / 导出连接配置 ----
// 导出接口必须放在 /connections/:id 之前，否则 "export" 会被当成连接 ID。
router.get('/connections/export', requireToken, (req, res) => {
  const includePasswords = ['1', 'true', 'yes'].includes(String(req.query.includePasswords ?? '').toLowerCase());
  const payload = createConnectionExport({ includePasswords });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const filename = `db-runbook-connections-${stamp}.json`;

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(`${JSON.stringify(payload, null, 2)}\n`);
});

router.post('/connections/import', requireToken, (req, res) => {
  try {
    const body = req.body ?? {};
    const result = importConnectionFile(body.data ?? body.file ?? body, { strategy: body.strategy });
    return res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof ConnectionTransferError) {
      return res.status(err.status).json({ ok: false, error: err.message, errors: err.errors });
    }
    throw err;
  }
});

router.get('/connections/:id', (req, res) => {
  const connection = getConnection(req.params.id);
  if (!connection) return res.status(404).json({ ok: false, error: `连接不存在：${req.params.id}` });
  return res.json({
    ok: true,
    data: connection,
    // 该连接的驱动字段（含条件字段解析结果），供编辑表单渲染
    fields: driverMeta(connection.type, connection).fields,
  });
});

// ---- 新增 ----
router.post('/connections', requireToken, async (req, res) => {
  const body = req.body ?? {};
  const { errors, name, type } = validatePayload(body);
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('；'), errors });

  if (findByName(name)) {
    return res.status(409).json({ ok: false, error: `连接名称已存在：${name}` });
  }

  const created = createConnection(normalizePayload({ ...body, name, type }));

  // 可选：创建后立即测试一次，让页面直接看到状态
  if (body.testAfterCreate === true) {
    try {
      const checked = await checkConnection(created.id);
      return res.status(201).json({ ok: true, data: checked, tested: true });
    } catch (err) {
      return res.status(201).json({ ok: true, data: created, tested: false, testError: err.message });
    }
  }

  return res.status(201).json({ ok: true, data: created, tested: false });
});

// ---- 修改 ----
router.put('/connections/:id', requireToken, async (req, res) => {
  const existing = getConnection(req.params.id);
  if (!existing) return res.status(404).json({ ok: false, error: `连接不存在：${req.params.id}` });

  const body = { ...existing, ...req.body };
  const { errors, name, type } = validatePayload(body);
  if (errors.length > 0) return res.status(400).json({ ok: false, error: errors.join('；'), errors });

  const duplicate = findByName(name);
  if (duplicate && duplicate.id !== existing.id) {
    return res.status(409).json({ ok: false, error: `连接名称已存在：${name}` });
  }

  const updated = updateConnection(existing.id, normalizePayload({ ...body, name, type }, { existing }));

  if (body.testAfterUpdate === true) {
    try {
      const checked = await checkConnection(updated.id);
      return res.json({ ok: true, data: checked, tested: true });
    } catch (err) {
      return res.json({ ok: true, data: updated, tested: false, testError: err.message });
    }
  }

  return res.json({ ok: true, data: updated, tested: false });
});

// ---- 删除 ----
router.delete('/connections/:id', requireToken, (req, res) => {
  const existing = getConnection(req.params.id);
  if (!existing) return res.status(404).json({ ok: false, error: `连接不存在：${req.params.id}` });
  deleteConnection(existing.id);
  res.json({ ok: true, deleted: existing.id, name: existing.name });
});

// ---- 测试连接 ----
/** 未保存的表单数据：直接测，不写库 */
router.post('/connections/test', requireToken, async (req, res) => {
  const body = req.body ?? {};
  const type = String(body.type ?? '').trim().toLowerCase();
  if (!DRIVER_TYPES.includes(type)) {
    return res.status(400).json({ ok: false, error: `不支持的数据库类型：${body.type}` });
  }
  const result = await checkDraft({ ...body, type });
  return res.json({ ok: true, data: result });
});

/** 已保存的连接：测完把状态写回库 */
router.post('/connections/:id/test', requireToken, async (req, res) => {
  try {
    const updated = await checkConnection(req.params.id);
    return res.json({ ok: true, data: updated });
  } catch (err) {
    return res.status(err.message?.includes('不存在') ? 404 : 500).json({ ok: false, error: err.message });
  }
});

/** 全量刷新 */
router.post('/connections/refresh', requireToken, async (req, res) => {
  const outcome = await checkAll({ source: 'api' });
  res.json({
    ok: true,
    skipped: outcome.skipped === true,
    reason: outcome.reason,
    summary: outcome.summary,
    monitor: monitorStatus(),
    data: listConnections(),
  });
});

export default router;

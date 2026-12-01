/**
 * 连接状态监测。
 *
 * 两种触发方式：
 *   1. 手动：页面上点"测试连接"或"刷新全部状态"
 *   2. 后台轮询：按 RUNBOOK_MONITOR_INTERVAL_MS 定时检查所有启用的连接
 *
 * 设计取舍：
 *   - 状态写入统一走这里，避免多处 UPDATE 造成状态漂移
 *   - 每次检查都是"新建连接 -> ping -> 关闭"，不做长连接池，
 *     因为连接配置随时会被编辑，缓存连接会让状态显示与真实配置不一致
 *   - 并发受限（默认 3），避免几十个连接同时超时拖垮页面刷新
 */
import { testConnection } from '../drivers/index.js';
import config from '../config.js';
import { createLogger } from '../util/logger.js';
import {
  getConnectionWithSecrets,
  listEnabledForCheck,
  toDriverConfig,
  updateConnectionStatus,
} from './connection-store.js';

const logger = createLogger('monitor');

const state = {
  timer: null,
  running: false,
  lastRunAt: null,
  lastDurationMs: null,
  lastSummary: null,
  nextRunAt: null,
};

/** 把驱动返回结果翻译成连接状态 */
function toStatus(result) {
  if (result.ok) return 'online';
  const message = String(result.message ?? '');
  // 认证/权限类问题说明网络是通的，但配置不对 —— 单独标成 error 以区别于 offline
  if (/认证失败|用户名或密码|登录失败|权限|authSource|ORA-01017|ER_ACCESS_DENIED/i.test(message)) {
    return 'error';
  }
  return 'offline';
}

/** 检查单个连接并写回状态 */
export async function checkConnection(id) {
  const connection = getConnectionWithSecrets(id);
  if (!connection) throw new Error(`连接不存在：${id}`);
  if (!connection.enabled) {
    return { ...connection, status: 'unknown', statusMessage: '连接已停用，跳过检查' };
  }

  const result = await testConnection(connection.type, toDriverConfig(connection));
  const status = toStatus(result);
  return updateConnectionStatus(id, {
    status,
    message: result.message,
    serverVersion: result.serverVersion,
    latencyMs: result.latencyMs,
  });
}

/** 用未保存的表单数据测试（不写库） */
export async function checkDraft({ type, ...form }) {
  return testConnection(type, {
    host: form.host,
    port: form.port,
    username: form.username,
    password: form.password,
    database: form.database,
    options: form.options ?? {},
  });
}

/** 有限并发地检查一批连接 */
async function checkMany(ids, { concurrency = 3 } = {}) {
  const queue = [...ids];
  const results = [];

  const worker = async () => {
    while (queue.length > 0) {
      const id = queue.shift();
      try {
        results.push(await checkConnection(id));
      } catch (err) {
        logger.warn(`检查连接 ${id} 失败：${err.message}`);
        results.push({ id, status: 'error', statusMessage: err.message });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length || 1) }, worker));
  return results;
}

/**
 * 检查全部启用连接。
 * @param {object} [options]
 * @param {boolean} [options.force] 即使已有检查在跑也排队执行（默认跳过，防止重复打击目标库）
 */
export async function checkAll({ concurrency = 3, source = 'manual' } = {}) {
  if (state.running) {
    return { skipped: true, reason: '上一次状态检查尚未结束', summary: state.lastSummary };
  }

  state.running = true;
  const started = Date.now();
  try {
    const targets = listEnabledForCheck();
    if (targets.length === 0) {
      state.lastSummary = { total: 0, online: 0, offline: 0, error: 0, unknown: 0 };
      return { skipped: false, summary: state.lastSummary, results: [] };
    }

    const results = await checkMany(
      targets.map((t) => t.id),
      { concurrency },
    );

    const summary = results.reduce(
      (acc, item) => {
        acc.total += 1;
        const status = item?.status ?? 'unknown';
        if (status in acc) acc[status] += 1;
        return acc;
      },
      { total: 0, online: 0, offline: 0, error: 0, unknown: 0 },
    );

    state.lastRunAt = new Date().toISOString();
    state.lastDurationMs = Date.now() - started;
    state.lastSummary = summary;
    logger.debug(`状态检查完成（${source}）：${JSON.stringify(summary)}，耗时 ${state.lastDurationMs}ms`);
    return { skipped: false, summary, results };
  } finally {
    state.running = false;
  }
}

/** 启动后台轮询 */
export function startMonitor() {
  if (state.timer) return false;
  if (!config.monitor.enabled) {
    logger.info('连接状态监测已关闭（RUNBOOK_MONITOR_ENABLED=false）');
    return false;
  }

  const interval = config.monitor.intervalMs;
  const scheduleNext = () => {
    state.nextRunAt = new Date(Date.now() + interval).toISOString();
  };

  scheduleNext();
  // 启动后稍等再首轮检查，避免和应用启动抢资源
  setTimeout(() => void checkAll({ source: 'startup' }), 2000).unref?.();

  state.timer = setInterval(() => {
    scheduleNext();
    void checkAll({ source: 'interval' });
  }, interval);
  state.timer.unref?.();

  logger.info(`连接状态监测已启动：每 ${Math.round(interval / 1000)} 秒检查一次`);
  return true;
}

export function stopMonitor() {
  if (!state.timer) return false;
  clearInterval(state.timer);
  state.timer = null;
  state.nextRunAt = null;
  logger.info('连接状态监测已停止');
  return true;
}

export function monitorStatus() {
  return {
    enabled: config.monitor.enabled,
    running: Boolean(state.timer),
    checking: state.running,
    intervalMs: config.monitor.intervalMs,
    lastRunAt: state.lastRunAt,
    lastDurationMs: state.lastDurationMs,
    lastSummary: state.lastSummary,
    nextRunAt: state.nextRunAt,
  };
}

export default { startMonitor, stopMonitor, checkConnection, checkAll, checkDraft, monitorStatus };

<script setup>
/**
 * 仪表盘：服务状态 + 资源总览（连接 / 脚本 / 任务）+ 最近执行记录。
 * 全部数据来自后端，不做任何写死的统计。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import api from '../api.js';
import { formatDuration, formatTime, fromNow, jobStatusMeta, serverTimeDiff, statusMeta } from '../constants.js';

const health = ref(null);
const connections = ref([]);
const scripts = ref([]);
const jobs = ref([]);
const monitor = ref(null);
const error = ref('');
const loading = ref(true);
let timer = null;

const summary = computed(() => {
  const base = { total: connections.value.length, online: 0, offline: 0, error: 0, unknown: 0 };
  for (const item of connections.value) if (item.status in base) base[item.status] += 1;
  return base;
});

const onlineList = computed(() => connections.value.filter((c) => c.status === 'online'));

const scriptStats = computed(() => ({
  count: scripts.value.length,
  statements: scripts.value.reduce((sum, s) => sum + (s.statementCount ?? 0), 0),
}));

const jobStats = computed(() => {
  const base = { total: jobs.value.length, running: 0, success: 0, failed: 0, pending: 0, cancelled: 0, interrupted: 0 };
  for (const job of jobs.value) if (job.status in base) base[job.status] += 1;
  return base;
});

const recentJobs = computed(() => jobs.value.slice(0, 6));

async function load() {
  try {
    const [healthBody, connBody, scriptBody, jobBody] = await Promise.all([
      api.health(),
      api.listConnections(),
      api.listScripts(),
      api.listJobs(),
    ]);
    health.value = healthBody;
    connections.value = connBody.data;
    monitor.value = connBody.monitor;
    scripts.value = scriptBody.data;
    jobs.value = jobBody.data;
    error.value = '';
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

/** 任务耗时（起止时间是 UTC 存储，必须按 UTC 解析后再相减） */
function jobDuration(job) {
  const diff = serverTimeDiff(job.startedAt, job.finishedAt);
  return diff === null ? null : formatDuration(diff);
}

onMounted(() => {
  load();
  timer = setInterval(load, 15000);
});

onUnmounted(() => clearInterval(timer));
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>仪表盘</h1>
        <p class="muted">数据库升级脚本管理平台 · 仅本机运行</p>
      </div>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load">刷新</button>
        <a class="btn primary" href="#/jobs">新建升级任务</a>
      </div>
    </header>

    <p v-if="error" class="alert err">{{ error }}</p>

    <div class="stat-row">
      <a class="stat-link" href="#/connections">
        <div class="stat-value">{{ summary.online }}<span class="stat-total">/{{ summary.total }}</span></div>
        <div class="stat-label">数据库连接（在线/总数）</div>
        <div class="stat-foot">
          <span v-if="summary.offline > 0" class="err-text">{{ summary.offline }} 个离线</span>
          <span v-else-if="summary.total > 0" class="ok-text">全部可探测</span>
          <span v-else class="muted">尚未配置</span>
        </div>
      </a>

      <a class="stat-link" href="#/scripts">
        <div class="stat-value">{{ scriptStats.count }}</div>
        <div class="stat-label">升级脚本</div>
        <div class="stat-foot muted">共 {{ scriptStats.statements }} 条语句</div>
      </a>

      <a class="stat-link" href="#/jobs">
        <div class="stat-value">{{ jobStats.total }}</div>
        <div class="stat-label">升级任务</div>
        <div class="stat-foot">
          <span v-if="jobStats.running > 0" class="warn-text">{{ jobStats.running }} 个执行中</span>
          <span v-else-if="jobStats.failed > 0" class="err-text">{{ jobStats.failed }} 个失败</span>
          <span v-else class="muted">当前空闲</span>
        </div>
      </a>

      <div class="stat-link plain">
        <div class="stat-value">
          <span class="badge" :class="health?.ok ? 'ok' : 'err'">
            <i class="dot"></i>{{ health?.ok ? '正常' : '异常' }}
          </span>
        </div>
        <div class="stat-label">服务状态</div>
        <div class="stat-foot muted">
          <template v-if="health">
            v{{ health.service.version }} · PID {{ health.service.pid }} ·
            {{ Math.floor((health.service.uptimeSeconds ?? 0) / 60) }} 分钟
          </template>
        </div>
      </div>
    </div>

    <div class="cards">
      <article class="card">
        <h2>服务与存储</h2>
        <p v-if="loading" class="muted">正在加载…</p>
        <dl v-else-if="health" class="kv">
          <dt>访问地址</dt>
          <dd class="mono">http://{{ health.service.host }}:{{ health.service.port }}</dd>
          <dt>运行环境</dt>
          <dd class="mono">{{ health.service.node }}</dd>
          <dt>元数据库</dt>
          <dd class="mono">{{ health.meta?.tables?.length ?? 0 }} 张表 · 结构版本 v{{ health.meta?.schemaVersion }}</dd>
          <dt>连接监测</dt>
          <dd>
            {{ monitor?.running ? `每 ${Math.round((monitor.intervalMs ?? 0) / 1000)} 秒自动探测` : '已关闭' }}
            <span v-if="monitor?.lastRunAt" class="muted">· 上次 {{ fromNow(monitor.lastRunAt) }}（{{ monitor.lastDurationMs }}ms）</span>
          </dd>
        </dl>
      </article>

      <article class="card">
        <h2>任务执行概况</h2>
        <div class="mini-stats">
          <div><span class="mini-value ok">{{ jobStats.success }}</span><span class="mini-label">成功</span></div>
          <div><span class="mini-value err">{{ jobStats.failed }}</span><span class="mini-label">失败</span></div>
          <div><span class="mini-value warn">{{ jobStats.running }}</span><span class="mini-label">执行中</span></div>
          <div><span class="mini-value dim">{{ jobStats.pending }}</span><span class="mini-label">待执行</span></div>
          <div><span class="mini-value dim">{{ jobStats.cancelled + jobStats.interrupted }}</span><span class="mini-label">停止/中断</span></div>
        </div>
        <p v-if="jobs.length === 0" class="muted small">还没有任务。到「升级任务」页选择脚本与目标库即可创建。</p>
      </article>
    </div>

    <article class="card">
      <h2>最近执行记录</h2>
      <p v-if="recentJobs.length === 0" class="muted">暂无执行记录。</p>
      <table v-else class="table">
        <thead>
          <tr>
            <th>任务</th>
            <th>状态</th>
            <th class="num">进度</th>
            <th>时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="job in recentJobs" :key="job.id">
            <td>
              <a href="#/jobs">{{ job.name }}</a>
              <span v-if="job.dryRun" class="chip warn">预演</span>
            </td>
            <td>
              <span class="badge" :class="jobStatusMeta(job.status).tone">
                <i class="dot"></i>{{ jobStatusMeta(job.status).label }}
              </span>
            </td>
            <td class="num mono">
              {{ job.doneTasks }}/{{ job.totalTasks }}
              <span v-if="job.failedTasks > 0" class="err-text">（失败 {{ job.failedTasks }}）</span>
            </td>
            <td class="muted small">
              {{ formatTime(job.startedAt ?? job.createdAt) }}
              <span v-if="jobDuration(job)">· {{ jobDuration(job) }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </article>

    <article class="card">
      <h2>已连通数据库</h2>
      <p v-if="onlineList.length === 0" class="muted">
        暂无在线连接。到「数据库连接」新增并测试连通性后即可在此看到。
      </p>
      <table v-else class="table">
        <thead>
          <tr>
            <th>名称</th>
            <th>类型</th>
            <th>地址</th>
            <th>版本</th>
            <th class="num">延迟</th>
            <th>最近检测</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in onlineList" :key="item.id">
            <td>
              <span class="badge" :class="statusMeta(item.status).tone"><i class="dot"></i></span>
              {{ item.name }}
            </td>
            <td class="mono">{{ item.type }}</td>
            <td class="mono">{{ item.type === 'sqlite' ? item.database : `${item.host}:${item.port}` }}</td>
            <td class="mono">{{ item.serverVersion || '—' }}</td>
            <td class="num">{{ item.latencyMs ?? '—' }} ms</td>
            <td class="muted small">{{ fromNow(item.lastCheckedAt) }}</td>
          </tr>
        </tbody>
      </table>
    </article>
  </section>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
  flex-wrap: wrap;
}

.page-head h1 {
  margin: 0 0 4px;
  font-size: 20px;
}

.page-head p {
  margin: 0;
  font-size: 13px;
}

.head-actions {
  display: flex;
  gap: 8px;
}

.stat-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}

.stat-link {
  display: block;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  color: inherit;
  text-decoration: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.stat-link:hover {
  border-color: #c9ced6;
  box-shadow: var(--shadow);
  text-decoration: none;
}

.stat-link.plain,
.stat-link.plain:hover {
  cursor: default;
  border-color: var(--border);
  box-shadow: none;
}

.stat-value {
  font-size: 24px;
  font-weight: 600;
  line-height: 1.25;
}

.stat-total {
  font-size: 14px;
  color: var(--text-dim);
  font-weight: 400;
}

.stat-label {
  font-size: 12px;
  color: var(--text-dim);
  margin-top: 2px;
}

.stat-foot {
  font-size: 11px;
  margin-top: 6px;
}

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}

.kv {
  display: grid;
  grid-template-columns: 92px 1fr;
  gap: 6px 12px;
  margin: 0;
  font-size: 13px;
}

.kv dt {
  color: var(--text-dim);
}

.kv dd {
  margin: 0;
  word-break: break-all;
}

.mini-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(72px, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}

.mini-stats > div {
  display: flex;
  flex-direction: column;
}

.mini-value {
  font-size: 20px;
  font-weight: 600;
}

.mini-value.ok {
  color: var(--ok);
}
.mini-value.err {
  color: var(--err);
}
.mini-value.warn {
  color: var(--warn);
}
.mini-value.dim {
  color: var(--text-dim);
}

.mini-label {
  font-size: 11px;
  color: var(--text-dim);
}

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.table th {
  text-align: left;
  color: var(--text-dim);
  font-weight: 500;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

.table td {
  padding: 7px 8px;
  border-bottom: 1px solid #f1f3f6;
}

.num {
  text-align: right;
}

.chip {
  font-size: 11px;
  background: #fef3c7;
  color: #92400e;
  border-radius: 999px;
  padding: 1px 8px;
  margin-left: 6px;
}

.ok-text {
  color: var(--ok);
}

.err-text {
  color: var(--err);
}

.warn-text {
  color: var(--warn);
}

.small {
  font-size: 12px;
}

.alert {
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 13px;
}

.alert.err {
  background: #fdeaea;
  color: #7f1d1d;
}
</style>

<script setup>
/**
 * 升级任务页：任务列表 + 创建向导 + 执行详情。
 *
 * 列表在有任务执行时会自动刷新，因此"开始执行"之后可以直接看到状态流转。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import api from '../api.js';
import { formatDuration, formatTime, isJobSettled, jobStatusMeta, serverTimeDiff } from '../constants.js';
import JobCreateWizard from '../components/JobCreateWizard.vue';
import JobDetail from '../components/JobDetail.vue';

const jobs = ref([]);
const engine = ref(null);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const busyId = ref(null);
const keyword = ref('');
const statusFilter = ref('all');

const wizardOpen = ref(false);
const detailJobId = ref(null);
let pollTimer = null;

const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase();
  return jobs.value.filter((job) => {
    if (statusFilter.value !== 'all' && job.status !== statusFilter.value) return false;
    if (!key) return true;
    return [job.name, job.description].filter(Boolean).some((t) => String(t).toLowerCase().includes(key));
  });
});

const stats = computed(() => {
  const base = { total: jobs.value.length, running: 0, success: 0, failed: 0, pending: 0, cancelled: 0, interrupted: 0 };
  for (const job of jobs.value) if (job.status in base) base[job.status] += 1;
  return base;
});

const hasRunning = computed(() => jobs.value.some((job) => job.running || job.status === 'running'));

/** 任务耗时（UTC 存储，需按 UTC 解析后再相减） */
function jobDuration(job) {
  return serverTimeDiff(job.startedAt, job.finishedAt);
}

async function load({ silent = false } = {}) {
  if (!silent) loading.value = true;
  try {
    const body = await api.listJobs();
    jobs.value = body.data;
    engine.value = body.engine;
    error.value = '';
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

function syncPolling() {
  if (hasRunning.value && !pollTimer) {
    pollTimer = setInterval(() => void load({ silent: true }), 1500);
  } else if (!hasRunning.value && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function act(job, action) {
  busyId.value = job.id;
  error.value = '';
  notice.value = '';
  try {
    if (action === 'start') {
      await api.startJob(job.id);
      notice.value = `任务「${job.name}」已开始升级执行`;
    } else if (action === 'backup') {
      const body = await api.runJobBackup(job.id);
      notice.value = body.message;
    } else if (action === 'rollback') {
      const body = await api.runJobRollback(job.id);
      notice.value = body.message;
    } else if (action === 'stop') {
      const body = await api.stopJob(job.id);
      notice.value = body.message;
    } else if (action === 'retry') {
      await api.retryJob(job.id);
      notice.value = `任务「${job.name}」已重新开始执行（失败项已复位）`;
    } else if (action === 'delete') {
      const confirmed = window.confirm(
        `确定删除任务「${job.name}」吗？\n只会删除执行记录与日志，不会影响目标数据库。`,
      );
      if (!confirmed) {
        busyId.value = null;
        return;
      }
      await api.deleteJob(job.id);
      notice.value = `已删除任务「${job.name}」`;
    }
    await load({ silent: true });
  } catch (err) {
    error.value = err.message;
  } finally {
    busyId.value = null;
    syncPolling();
  }
}

async function onCreated(detail) {
  wizardOpen.value = false;
  notice.value = `任务「${detail.job.name}」已创建`;
  detailJobId.value = detail.job.id;
  await load({ silent: true });
  syncPolling();
}

function onDetailChanged() {
  void load({ silent: true }).then(syncPolling);
}

onMounted(async () => {
  await load();
  syncPolling();
});

onUnmounted(() => {
  if (pollTimer) clearInterval(pollTimer);
});
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>升级任务</h1>
        <p class="muted">把若干脚本编排成任务，在选定的数据库上按序执行；可随时停止</p>
      </div>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load()">刷新</button>
        <button class="btn primary" @click="wizardOpen = true">新建任务</button>
      </div>
    </header>

    <div class="stat-row">
      <div class="stat">
        <span class="stat-value">{{ stats.total }}</span>
        <span class="stat-label">任务总数</span>
      </div>
      <div class="stat">
        <span class="stat-value warn">{{ stats.running }}</span>
        <span class="stat-label">执行中</span>
      </div>
      <div class="stat">
        <span class="stat-value ok">{{ stats.success }}</span>
        <span class="stat-label">成功</span>
      </div>
      <div class="stat">
        <span class="stat-value err">{{ stats.failed }}</span>
        <span class="stat-label">失败</span>
      </div>
      <div class="stat">
        <span class="stat-value dim">{{ stats.cancelled + stats.interrupted }}</span>
        <span class="stat-label">停止/中断</span>
      </div>
    </div>

    <p v-if="engine" class="muted small engine-line">
      执行引擎：{{ engine.running.length > 0 ? `正在执行 ${engine.running.length} 个任务` : '空闲' }}
      · 默认并发 {{ engine.concurrencyDefault }}
      <span v-if="hasRunning"> · 界面每 1.5 秒自动刷新</span>
    </p>

    <div class="toolbar">
      <input v-model="keyword" class="input search" placeholder="搜索任务名称 / 说明" />
      <select v-model="statusFilter" class="input">
        <option value="all">全部状态</option>
        <option value="running">执行中</option>
        <option value="pending">待执行</option>
        <option value="success">成功</option>
        <option value="failed">失败</option>
        <option value="cancelled">已停止</option>
        <option value="interrupted">已中断</option>
      </select>
    </div>

    <p v-if="error" class="alert err">{{ error }}</p>
    <p v-if="notice" class="alert ok">{{ notice }}</p>

    <p v-if="loading" class="muted">正在加载任务…</p>

    <div v-else-if="jobs.length === 0" class="empty">
      <p>还没有创建过升级任务。</p>
      <button class="btn primary" @click="wizardOpen = true">创建第一个任务</button>
    </div>

    <p v-else-if="filtered.length === 0" class="muted">没有符合条件的任务。</p>

    <table v-else class="table">
      <thead>
        <tr>
          <th>任务</th>
          <th>状态</th>
          <th class="num">进度</th>
          <th>创建时间</th>
          <th>结束时间</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="job in filtered" :key="job.id">
          <td>
            <button class="link" @click="detailJobId = job.id">{{ job.name }}</button>
            <div v-if="job.description" class="muted small">{{ job.description }}</div>
            <div class="tags">
              <span v-if="job.dryRun" class="chip warn">预演</span>
              <span v-if="job.running" class="chip run">执行中</span>
            </div>
          </td>
          <td>
            <span class="badge" :class="jobStatusMeta(job.status).tone">
              <i class="dot"></i>{{ jobStatusMeta(job.status).label }}
            </span>
          </td>
          <td class="num">
            <div class="mini-progress">
              <span
                :style="{ width: `${job.totalTasks ? Math.round((job.doneTasks / job.totalTasks) * 100) : 0}%` }"
                :class="{ err: job.failedTasks > 0 }"
              ></span>
            </div>
            <span class="muted small mono">
              {{ job.doneTasks }}/{{ job.totalTasks }}
              <template v-if="job.failedTasks > 0"> （失败 {{ job.failedTasks }}）</template>
            </span>
          </td>
          <td class="muted small">{{ formatTime(job.createdAt) }}</td>
          <td class="muted small">
            {{ job.finishedAt ? formatTime(job.finishedAt) : '—' }}
            <template v-if="jobDuration(job) !== null">
              <br /><span class="mono">{{ formatDuration(jobDuration(job)) }}</span>
            </template>
          </td>
          <td class="actions">
            <button v-if="!job.running && !['running'].includes(job.status)" class="btn small primary" :disabled="busyId === job.id" @click="act(job, 'start')">升级</button>
            <button v-if="!job.running && !['running'].includes(job.status)" class="btn small" :disabled="busyId === job.id" @click="act(job, 'backup')">备份</button>
            <button v-if="!job.running && !['running'].includes(job.status)" class="btn small" :disabled="busyId === job.id" @click="act(job, 'rollback')">回滚</button>
            <button v-if="job.running || job.status === 'running'" class="btn small danger" :disabled="busyId === job.id" @click="act(job, 'stop')">停止</button>
            <button v-if="job.failedTasks > 0 && !job.running" class="btn small" :disabled="busyId === job.id" @click="act(job, 'retry')">重试失败项</button>
            <button class="btn small" @click="detailJobId = job.id">详情</button>
            <button class="btn small danger" :disabled="busyId === job.id || job.running" @click="act(job, 'delete')">删除</button>
          </td>
        </tr>
      </tbody>
    </table>

    <JobCreateWizard v-if="wizardOpen" @close="wizardOpen = false" @created="onCreated" />
    <JobDetail v-if="detailJobId" :job-id="detailJobId" @close="detailJobId = null" @changed="onDetailChanged" />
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
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}

.stat {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
}

.stat-value {
  font-size: 22px;
  font-weight: 600;
}

.stat-value.ok {
  color: var(--ok);
}
.stat-value.err {
  color: var(--err);
}
.stat-value.warn {
  color: var(--warn);
}
.stat-value.dim {
  color: var(--text-dim);
}

.stat-label {
  font-size: 12px;
  color: var(--text-dim);
}

.engine-line {
  margin: 0 0 12px;
}

.toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
}

.input {
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 13px;
  font-family: inherit;
  outline: none;
}

.input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.search {
  flex: 1;
}

.table {
  width: 100%;
  border-collapse: collapse;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  overflow: hidden;
  font-size: 13px;
}

.table th {
  text-align: left;
  font-weight: 500;
  color: var(--text-dim);
  padding: 10px 12px;
  background: #fcfcfd;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

.table td {
  padding: 10px 12px;
  border-bottom: 1px solid #f1f3f6;
  vertical-align: top;
}

.table tr:last-child td {
  border-bottom: none;
}

.num {
  text-align: right;
}

.actions {
  text-align: right;
  min-width: 250px;
}

.actions .btn {
  margin: 2px 0 2px 4px;
}

.link {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.link:hover {
  text-decoration: underline;
}

.mini-progress {
  height: 5px;
  background: #eef2ff;
  border-radius: 999px;
  overflow: hidden;
  margin-bottom: 4px;
  min-width: 90px;
}

.mini-progress span {
  display: block;
  height: 100%;
  background: var(--accent);
}

.mini-progress span.err {
  background: var(--err);
}

.tags {
  display: flex;
  gap: 4px;
  margin-top: 4px;
}

.chip {
  font-size: 11px;
  background: #eef2ff;
  color: #3730a3;
  border-radius: 999px;
  padding: 1px 8px;
}

.chip.warn {
  background: #fef3c7;
  color: #92400e;
}

.chip.run {
  background: #dcfce7;
  color: #166534;
}

.empty {
  text-align: center;
  padding: 44px 20px;
  background: #fff;
  border: 1px dashed var(--border);
  border-radius: 12px;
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

.alert.ok {
  background: #e7f6ec;
  color: #14532d;
}

.small {
  font-size: 12px;
}
</style>

<script setup>
/**
 * 任务详情抽屉：执行矩阵、实时进度、日志、失败定位。
 *
 * 执行中会自动轮询（进度 + 增量日志），任务进入终态后停止轮询。
 * 矩阵视图按「目标库 × 脚本」着色，一眼看出哪个库的哪个脚本出了问题。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import api from '../api.js';
import { formatDuration, formatTime, jobStatusMeta, taskStatusMeta } from '../constants.js';

const props = defineProps({
  jobId: { type: Number, required: true },
});
const emit = defineEmits(['close', 'changed']);

const detail = ref(null);
const running = ref(false);
const logs = ref([]);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const tab = ref('matrix');

let pollTimer = null;

const job = computed(() => detail.value?.job ?? null);
const tasks = computed(() => detail.value?.tasks ?? []);

/** 进度百分比：以"已完成的任务单元"为主 */
const progress = computed(() => {
  if (!job.value || job.value.totalTasks === 0) return 0;
  return Math.round((job.value.doneTasks / job.value.totalTasks) * 100);
});

/** 按目标库分组，用于矩阵视图 */
const matrix = computed(() => {
  const groups = new Map();
  for (const task of tasks.value) {
    if (!groups.has(task.connectionId)) {
      groups.set(task.connectionId, { connectionId: task.connectionId, name: task.connectionName, tasks: [] });
    }
    groups.get(task.connectionId).tasks.push(task);
  }
  return [...groups.values()];
});

/** 脚本列（按 seq 排序后去重） */
const scriptColumns = computed(() => {
  const seen = new Map();
  for (const task of [...tasks.value].sort((a, b) => a.seq - b.seq)) {
    if (!seen.has(task.scriptId)) seen.set(task.scriptId, { id: task.scriptId, name: task.scriptName });
  }
  return [...seen.values()];
});

const taskAt = (connectionId, scriptId) =>
  tasks.value.find((t) => t.connectionId === connectionId && t.scriptId === scriptId);

const failedTasks = computed(() => tasks.value.filter((t) => t.status === 'failed'));

async function load({ withLogs = true } = {}) {
  try {
    const body = await api.getJob(props.jobId);
    detail.value = body.data;
    running.value = body.running === true;
    if (withLogs) await loadLogs();
    // 终态后停止轮询
    if (!running.value && ['success', 'failed', 'cancelled', 'interrupted'].includes(body.data.job.status)) {
      stopPolling();
    }
  } catch (err) {
    error.value = err.message;
  }
}

async function loadLogs() {
  const lastId = logs.value.at(-1)?.id ?? 0;
  try {
    const body = await api.jobLogs(props.jobId, lastId);
    if (body.data.length > 0) logs.value = [...logs.value, ...body.data];
  } catch (err) {
    /* 执行期间偶发失败不打断界面 */
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => void load(), 900);
}

function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

async function act(action) {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    if (action === 'start') {
      const body = await api.startJob(props.jobId);
      detail.value = body.data;
      running.value = true;
      startPolling();
      notice.value = '已开始升级执行';
    } else if (action === 'backup') {
      const body = await api.runJobBackup(props.jobId);
      notice.value = body.message;
    } else if (action === 'rollback') {
      const body = await api.runJobRollback(props.jobId);
      notice.value = body.message;
    } else if (action === 'stop') {
      const body = await api.stopJob(props.jobId);
      notice.value = body.message;
      startPolling();
    } else if (action === 'retry') {
      const body = await api.retryJob(props.jobId);
      detail.value = body.data;
      logs.value = [];
      running.value = true;
      startPolling();
      notice.value = body.message;
    }
    emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  await load();
  if (running.value || job.value?.status === 'running') startPolling();
});

onUnmounted(stopPolling);
</script>

<template>
  <div class="drawer-mask" @click.self="emit('close')">
    <aside class="drawer">
      <header class="drawer-head">
        <div>
          <h2>
            {{ job?.name ?? '任务详情' }}
            <span v-if="job" class="badge" :class="jobStatusMeta(job.status).tone">
              <i class="dot"></i>{{ jobStatusMeta(job.status).label }}
            </span>
            <span v-if="job?.dryRun" class="badge idle">预演</span>
          </h2>
          <p class="muted">
            <span v-if="job">创建于 {{ formatTime(job.createdAt) }} · 并发 {{ job.concurrency }} · </span>
            <span v-if="job">失败{{ job.stopOnError ? '即停' : '继续' }}</span>
          </p>
        </div>
        <button class="icon-btn" title="关闭" @click="emit('close')">✕</button>
      </header>

      <div v-if="!detail" class="drawer-body muted">正在加载任务…</div>

      <div v-else class="drawer-body">
        <p v-if="error" class="alert err">{{ error }}</p>
        <p v-if="notice" class="alert ok">{{ notice }}</p>

        <!-- 进度 -->
        <div class="progress-block">
          <div class="progress-head">
            <span>
              已完成 <strong>{{ job.doneTasks }}</strong> / {{ job.totalTasks }} 个执行单元
              <span v-if="job.failedTasks > 0" class="err-text">· 失败或跳过 {{ job.failedTasks }}</span>
            </span>
            <span class="muted small">{{ progress }}%</span>
          </div>
          <div class="progress"><span :style="{ width: `${progress}%` }" :class="{ err: job.failedTasks > 0 }"></span></div>
          <p class="muted small">
            <template v-if="job.startedAt">开始 {{ formatTime(job.startedAt) }}</template>
            <template v-if="job.finishedAt"> · 结束 {{ formatTime(job.finishedAt) }}</template>
          </p>
        </div>

        <div class="tabs">
          <button class="tab" :class="{ active: tab === 'matrix' }" @click="tab = 'matrix'">执行矩阵</button>
          <button class="tab" :class="{ active: tab === 'logs' }" @click="tab = 'logs'">
            日志（{{ logs.length }}）
          </button>
          <button v-if="failedTasks.length > 0" class="tab" :class="{ active: tab === 'errors' }" @click="tab = 'errors'">
            失败详情（{{ failedTasks.length }}）
          </button>
        </div>

        <!-- 矩阵 -->
        <div v-if="tab === 'matrix'" class="matrix-wrap">
          <table class="matrix">
            <thead>
              <tr>
                <th class="corner">目标库 \ 脚本</th>
                <th v-for="script in scriptColumns" :key="script.id">{{ script.name }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="group in matrix" :key="group.connectionId">
                <th class="row-head">{{ group.name }}</th>
                <td v-for="script in scriptColumns" :key="script.id">
                  <div v-if="taskAt(group.connectionId, script.id)" class="cell" :class="taskStatusMeta(taskAt(group.connectionId, script.id).status).tone">
                    <span class="cell-status">{{ taskStatusMeta(taskAt(group.connectionId, script.id).status).label }}</span>
                    <span class="cell-meta">
                      <template v-if="taskAt(group.connectionId, script.id).statementsTotal > 0">
                        {{ taskAt(group.connectionId, script.id).statementsDone }}/{{ taskAt(group.connectionId, script.id).statementsTotal }} 条
                      </template>
                      <template v-if="taskAt(group.connectionId, script.id).durationMs">
                        · {{ formatDuration(taskAt(group.connectionId, script.id).durationMs) }}
                      </template>
                      <template v-if="taskAt(group.connectionId, script.id).rowsAffected">
                        · {{ taskAt(group.connectionId, script.id).rowsAffected }} 行
                      </template>
                    </span>
                  </div>
                  <span v-else class="muted">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- 日志 -->
        <div v-else-if="tab === 'logs'" class="logs">
          <p v-if="logs.length === 0" class="muted">暂无日志。</p>
          <div v-for="log in logs" :key="log.id" class="log-line" :class="log.level">
            <span class="log-time mono">{{ formatTime(log.createdAt).slice(-8) }}</span>
            <span class="log-level">{{ log.level }}</span>
            <span class="log-message">{{ log.message }}</span>
          </div>
        </div>

        <!-- 失败详情 -->
        <div v-else class="errors">
          <article v-for="task in failedTasks" :key="task.id" class="fail-card">
            <header>
              <strong>{{ task.connectionName }}</strong>
              <span class="muted">· {{ task.scriptName }}</span>
              <span v-if="task.errorLine" class="badge err">第 {{ task.errorLine }} 行</span>
            </header>
            <p class="fail-message">{{ task.errorMessage }}</p>
            <pre v-if="task.errorStatement" class="sql mono">{{ task.errorStatement }}</pre>
            <p class="muted small">
              已执行 {{ task.statementsDone }}/{{ task.statementsTotal }} 条语句
              <template v-if="task.statementsDone > 0"> · 该库为逐句提交，已执行的语句保持生效</template>
            </p>
          </article>
        </div>
      </div>

      <footer class="drawer-foot">
        <button v-if="!running" class="btn primary" :disabled="busy" @click="act('start')">升级</button>
        <button v-if="!running" class="btn" :disabled="busy" @click="act('backup')">备份</button>
        <button v-if="!running" class="btn" :disabled="busy" @click="act('rollback')">回滚</button>
        <button v-else class="btn danger" :disabled="busy" @click="act('stop')">停止</button>
        <button v-if="job?.failedTasks > 0 && !running" class="btn" :disabled="busy" @click="act('retry')">
          重试失败项
        </button>
        <span class="spacer"></span>
        <button class="btn" @click="emit('close')">关闭</button>
      </footer>
    </aside>
  </div>
</template>

<style scoped>
.drawer-mask {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.35);
  display: flex;
  justify-content: flex-end;
  z-index: 50;
}

.drawer {
  width: min(900px, 100%);
  background: #fff;
  display: flex;
  flex-direction: column;
  box-shadow: -4px 0 24px rgba(15, 23, 42, 0.12);
}

.drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 20px;
  border-bottom: 1px solid var(--border);
}

.drawer-head h2 {
  margin: 0;
  font-size: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.drawer-head p {
  margin: 2px 0 0;
  font-size: 12px;
}

.drawer-body {
  padding: 18px 20px;
  overflow-y: auto;
  flex: 1;
}

.drawer-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 20px;
  border-top: 1px solid var(--border);
  background: #fcfcfd;
}

.spacer {
  flex: 1;
}

.progress-block {
  margin-bottom: 16px;
}

.progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  margin-bottom: 6px;
}

.progress {
  height: 8px;
  background: #eef2ff;
  border-radius: 999px;
  overflow: hidden;
}

.progress span {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.3s;
}

.progress span.err {
  background: var(--err);
}

.progress-block p {
  margin: 6px 0 0;
}

.tabs {
  display: flex;
  gap: 4px;
  background: #f4f5f7;
  border-radius: 8px;
  padding: 3px;
  margin-bottom: 14px;
  width: fit-content;
}

.tab {
  border: none;
  background: transparent;
  padding: 5px 14px;
  border-radius: 6px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
  color: var(--text-dim);
}

.tab.active {
  background: #fff;
  color: var(--text);
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.08);
}

.matrix-wrap {
  overflow-x: auto;
}

.matrix {
  border-collapse: separate;
  border-spacing: 6px;
  font-size: 12px;
}

.matrix th {
  font-weight: 500;
  color: var(--text-dim);
  text-align: left;
  padding: 4px 8px;
  white-space: nowrap;
}

.matrix .row-head {
  background: #f8f9fb;
  border-radius: 6px;
  color: var(--text);
  font-weight: 500;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.matrix .corner {
  font-size: 11px;
}

.cell {
  min-width: 130px;
  border-radius: 8px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  background: #f1f3f6;
  color: #4b5563;
}

.cell.ok {
  background: #e7f6ec;
  color: #14532d;
}
.cell.err {
  background: #fdeaea;
  color: #7f1d1d;
}
.cell.warn {
  background: #fef3c7;
  color: #92400e;
}

.cell-status {
  font-weight: 600;
}

.cell-meta {
  font-size: 11px;
  opacity: 0.85;
}

.logs {
  background: #fcfcfd;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  max-height: 460px;
  overflow-y: auto;
  font-size: 12px;
}

.log-line {
  display: flex;
  gap: 8px;
  padding: 2px 0;
  line-height: 1.6;
}

.log-line.error .log-message {
  color: var(--err);
}

.log-line.warn .log-message {
  color: var(--warn);
}

.log-time {
  color: #9ca3af;
  flex-shrink: 0;
}

.log-level {
  flex-shrink: 0;
  width: 44px;
  color: var(--text-dim);
  text-transform: uppercase;
  font-size: 10px;
  padding-top: 2px;
}

.log-message {
  word-break: break-word;
}

.fail-card {
  border: 1px solid #f3c9c9;
  background: #fffafa;
  border-radius: 8px;
  padding: 12px 14px;
  margin-bottom: 10px;
}

.fail-card header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.fail-message {
  margin: 0 0 8px;
  font-size: 13px;
  color: #7f1d1d;
}

.sql {
  margin: 0 0 8px;
  padding: 8px 10px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
}

.err-text {
  color: var(--err);
}

.alert {
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  margin: 0 0 12px;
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

.icon-btn {
  border: none;
  background: transparent;
  font-size: 15px;
  cursor: pointer;
  color: var(--text-dim);
  padding: 4px 8px;
  border-radius: 6px;
}
</style>

<script setup>
/**
 * 数据库连接管理页：列表、状态灯、测试、新增/编辑/删除、全量刷新。
 * 状态含义：
 *   online  在线
 *   offline 离线（网络不通/端口拒绝）
 *   error   配置异常（认证失败、库不存在等，说明网络是通的）
 *   unknown 未检测
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import api from '../api.js';
import { formatTime, fromNow, statusMeta } from '../constants.js';
import ConnectionForm from '../components/ConnectionForm.vue';
import ConnectionTransfer from '../components/ConnectionTransfer.vue';

const connections = ref([]);
const monitor = ref(null);
const loading = ref(true);
const refreshing = ref(false);
const busyId = ref(null);
const error = ref('');
const notice = ref('');
const keyword = ref('');
const statusFilter = ref('all');
const collapsedGroups = ref({});

const drawer = ref({ open: false, connection: null });
const transferOpen = ref(false);
let pollTimer = null;

const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase();
  return connections.value.filter((item) => {
    if (statusFilter.value !== 'all' && item.status !== statusFilter.value) return false;
    if (!key) return true;
    return [item.name, item.host, item.database, item.groupName, item.remark, item.type]
      .filter(Boolean)
      .some((text) => String(text).toLowerCase().includes(key));
  });
});

const grouped = computed(() => {
  const groups = new Map();
  for (const item of filtered.value) {
    const name = String(item.groupName ?? '').trim() || '未分组';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  return [...groups.entries()]
    .map(([name, items]) => ({
      name,
      items,
      online: items.filter((item) => item.status === 'online').length,
    }))
    .sort((a, b) => {
      if (a.name === '未分组') return 1;
      if (b.name === '未分组') return -1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
});

const allCollapsed = computed(
  () => grouped.value.length > 0 && grouped.value.every((group) => collapsedGroups.value[group.name]),
);

const summary = computed(() => {
  const base = { total: connections.value.length, online: 0, offline: 0, error: 0, unknown: 0 };
  for (const item of connections.value) {
    if (item.status in base) base[item.status] += 1;
  }
  return base;
});

async function load({ silent = false } = {}) {
  if (!silent) loading.value = true;
  try {
    const body = await api.listConnections();
    connections.value = body.data;
    monitor.value = body.monitor;
    error.value = '';
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

async function refreshAll() {
  refreshing.value = true;
  error.value = '';
  notice.value = '';
  try {
    const body = await api.refreshConnections();
    connections.value = body.data;
    monitor.value = body.monitor;
    notice.value = body.skipped
      ? `上一次检查尚未结束：${body.reason}`
      : `刷新完成：在线 ${body.summary.online} / 离线 ${body.summary.offline} / 异常 ${body.summary.error}`;
  } catch (err) {
    error.value = err.message;
  } finally {
    refreshing.value = false;
  }
}

async function testOne(connection) {
  busyId.value = connection.id;
  error.value = '';
  notice.value = '';
  try {
    const body = await api.testConnection(connection.id);
    const index = connections.value.findIndex((c) => c.id === connection.id);
    if (index >= 0) connections.value[index] = body.data;
    notice.value = `${connection.name}：${body.data.statusMessage}`;
  } catch (err) {
    error.value = `${connection.name}：${err.message}`;
  } finally {
    busyId.value = null;
  }
}

async function remove(connection) {
  const confirmed = window.confirm(
    `确定删除连接「${connection.name}」吗？\n该操作只删除本地配置，不影响目标数据库。`,
  );
  if (!confirmed) return;
  busyId.value = connection.id;
  try {
    await api.deleteConnection(connection.id);
    notice.value = `已删除连接「${connection.name}」`;
    await load({ silent: true });
  } catch (err) {
    error.value = err.message;
  } finally {
    busyId.value = null;
  }
}

function openCreate() {
  drawer.value = { open: true, connection: null };
}

function openEdit(connection) {
  drawer.value = { open: true, connection };
}

function onSaved() {
  drawer.value = { open: false, connection: null };
  load({ silent: true });
}

function onImported(summary) {
  const parts = [`新增 ${summary.created}`];
  if (summary.updated) parts.push(`覆盖 ${summary.updated}`);
  if (summary.skipped) parts.push(`跳过 ${summary.skipped}`);
  if (summary.renamed) parts.push(`重命名 ${summary.renamed}`);
  notice.value = `连接配置导入完成：${parts.join('，')}`;
  load({ silent: true });
}

function toggleGroup(name) {
  collapsedGroups.value = {
    ...collapsedGroups.value,
    [name]: !collapsedGroups.value[name],
  };
}

function toggleAllGroups() {
  const next = {};
  if (!allCollapsed.value) {
    for (const group of grouped.value) next[group.name] = true;
  }
  collapsedGroups.value = next;
}

watch([keyword, statusFilter], () => {
  // 搜索/筛选时自动展开，避免用户以为没有结果
  collapsedGroups.value = {};
});

onMounted(() => {
  load();
  // 列表轻量轮询，让状态灯跟着后台监测走
  pollTimer = setInterval(() => {
    if (!drawer.value.open && !transferOpen.value && !refreshing.value) load({ silent: true });
  }, 10000);
});

onUnmounted(() => clearInterval(pollTimer));
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>数据库连接</h1>
        <p class="muted">
          支持 PostgreSQL、MySQL/MariaDB、OceanBase（MySQL/Oracle 双模式）、SQL Server、MongoDB、SQLite
        </p>
      </div>
      <div class="head-actions">
        <button class="btn" @click="transferOpen = true">导入 / 导出</button>
        <button class="btn" :disabled="refreshing" @click="refreshAll">
          {{ refreshing ? '刷新中…' : '刷新全部状态' }}
        </button>
        <button class="btn primary" @click="openCreate">新增连接</button>
      </div>
    </header>

    <div class="stat-row">
      <div class="stat">
        <span class="stat-value">{{ summary.total }}</span>
        <span class="stat-label">连接总数</span>
      </div>
      <div class="stat">
        <span class="stat-value ok">{{ summary.online }}</span>
        <span class="stat-label">在线</span>
      </div>
      <div class="stat">
        <span class="stat-value err">{{ summary.offline }}</span>
        <span class="stat-label">离线</span>
      </div>
      <div class="stat">
        <span class="stat-value warn">{{ summary.error }}</span>
        <span class="stat-label">配置异常</span>
      </div>
      <div class="stat">
        <span class="stat-value dim">{{ summary.unknown }}</span>
        <span class="stat-label">未检测</span>
      </div>
    </div>

    <p v-if="monitor" class="monitor-line muted">
      自动监测：{{ monitor.running ? `每 ${Math.round(monitor.intervalMs / 1000)} 秒检查一次` : '已关闭' }}
      <template v-if="monitor.lastRunAt">
        · 上次检查 {{ fromNow(monitor.lastRunAt) }}（耗时 {{ monitor.lastDurationMs }} ms）
      </template>
      <template v-if="monitor.checking"> · 正在检查…</template>
    </p>

    <div class="toolbar">
      <input v-model="keyword" class="input search" placeholder="搜索名称 / 主机 / 库名 / 分组" />
      <select v-model="statusFilter" class="input">
        <option value="all">全部状态</option>
        <option value="online">仅在线</option>
        <option value="offline">仅离线</option>
        <option value="error">仅配置异常</option>
        <option value="unknown">仅未检测</option>
      </select>
      <button v-if="grouped.length > 0" class="btn" @click="toggleAllGroups">
        {{ allCollapsed ? '全部展开' : '全部折叠' }}
      </button>
    </div>

    <p v-if="error" class="alert err">{{ error }}</p>
    <p v-if="notice" class="alert ok">{{ notice }}</p>

    <p v-if="loading" class="muted">正在加载连接…</p>

    <div v-else-if="connections.length === 0" class="empty">
      <p>还没有配置任何数据库连接。</p>
      <button class="btn primary" @click="openCreate">新增第一个连接</button>
    </div>

    <p v-else-if="filtered.length === 0" class="muted">没有符合条件的连接。</p>

    <div v-else class="group-list">
      <section v-for="group in grouped" :key="group.name" class="group-section">
        <button class="group-head" type="button" @click="toggleGroup(group.name)">
          <span class="group-arrow" :class="{ collapsed: collapsedGroups[group.name] }">⌄</span>
          <strong class="group-name">{{ group.name }}</strong>
          <span class="group-count">{{ group.items.length }} 个连接</span>
          <span class="group-online">在线 {{ group.online }}</span>
          <span class="spacer"></span>
          <span class="muted small">{{ collapsedGroups[group.name] ? '展开' : '折叠' }}</span>
        </button>

        <div v-if="!collapsedGroups[group.name]" class="cards">
          <article v-for="item in group.items" :key="item.id" class="conn-card" :class="{ disabled: !item.enabled }">
        <header class="conn-head">
          <div class="conn-title">
            <span class="badge" :class="statusMeta(item.status).tone">
              <i class="dot"></i>{{ statusMeta(item.status).label }}
            </span>
            <h3>{{ item.name }}</h3>
            <span v-if="item.groupName" class="chip">{{ item.groupName }}</span>
            <span v-if="!item.enabled" class="chip warn">已停用</span>
          </div>
          <span class="type-tag">{{ item.type }}</span>
        </header>

        <dl class="conn-body">
          <div>
            <dt>地址</dt>
            <dd class="mono">
              {{ item.type === 'sqlite' ? item.database || '（未配置文件）' : `${item.host || '-'}:${item.port ?? '-'}` }}
            </dd>
          </div>
          <div>
            <dt>数据库</dt>
            <dd class="mono">{{ item.database || '—' }}</dd>
          </div>
          <div>
            <dt>版本</dt>
            <dd class="mono">{{ item.serverVersion || '—' }}</dd>
          </div>
          <div>
            <dt>最近检测</dt>
            <dd>
              {{ fromNow(item.lastCheckedAt) }}
              <span v-if="item.latencyMs !== null" class="muted">· {{ item.latencyMs }} ms</span>
            </dd>
          </div>
        </dl>

        <p v-if="item.statusMessage" class="conn-message" :class="statusMeta(item.status).tone">
          {{ item.statusMessage }}
        </p>

        <footer class="conn-foot">
          <span class="muted small">{{ formatTime(item.updatedAt) }} 更新</span>
          <span class="spacer"></span>
          <button class="btn small" :disabled="busyId === item.id" @click="testOne(item)">
            {{ busyId === item.id ? '测试中…' : '测试' }}
          </button>
          <button class="btn small" :disabled="busyId === item.id" @click="openEdit(item)">编辑</button>
          <button class="btn small danger" :disabled="busyId === item.id" @click="remove(item)">删除</button>
        </footer>
          </article>
        </div>
      </section>
    </div>

    <ConnectionForm
      v-if="drawer.open"
      :connection="drawer.connection"
      @close="drawer = { open: false, connection: null }"
      @saved="onSaved"
    />

    <ConnectionTransfer
      v-if="transferOpen"
      :connection-count="connections.length"
      @close="transferOpen = false"
      @imported="onImported"
    />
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
  flex-wrap: wrap;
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
  line-height: 1.2;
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

.monitor-line {
  margin: 0 0 12px;
  font-size: 12px;
}

.toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
}

.group-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.group-section {
  border: 1px solid var(--border);
  border-radius: 12px;
  background: #fafbfc;
  overflow: hidden;
}

.group-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 11px 14px;
  border: none;
  border-bottom: 1px solid var(--border);
  background: #fff;
  color: var(--text);
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}

.group-head:hover {
  background: #f8fafc;
}

.group-arrow {
  display: inline-block;
  width: 18px;
  color: var(--text-dim);
  transition: transform 0.16s;
}

.group-arrow.collapsed {
  transform: rotate(-90deg);
}

.group-name {
  font-size: 14px;
}

.group-count,
.group-online {
  font-size: 11px;
  color: var(--text-dim);
  background: #f3f5f8;
  border-radius: 999px;
  padding: 1px 8px;
}

.group-online {
  color: #15803d;
  background: #e7f6ec;
}

.group-section .cards {
  padding: 12px;
}

.input {
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 13px;
  font-family: inherit;
  background: #fff;
  outline: none;
}

.input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.search {
  flex: 1;
}

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(360px, 1fr));
  gap: 14px;
}

.conn-card {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.conn-card.disabled {
  opacity: 0.72;
}

.conn-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}

.conn-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.conn-title h3 {
  margin: 0;
  font-size: 15px;
}

.type-tag {
  font-size: 11px;
  color: var(--text-dim);
  background: #f4f5f7;
  border-radius: 6px;
  padding: 2px 8px;
  white-space: nowrap;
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

.conn-body {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px 14px;
  margin: 0;
}

.conn-body div {
  min-width: 0;
}

.conn-body dt {
  font-size: 11px;
  color: var(--text-dim);
}

.conn-body dd {
  margin: 0;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conn-message {
  margin: 0;
  font-size: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: #f8f9fb;
  color: var(--text-dim);
  word-break: break-all;
}

.conn-message.err {
  background: #fdeaea;
  color: #7f1d1d;
}
.conn-message.warn {
  background: #fef3c7;
  color: #92400e;
}
.conn-message.ok {
  background: #e7f6ec;
  color: #14532d;
}

.conn-foot {
  display: flex;
  align-items: center;
  gap: 6px;
  border-top: 1px solid var(--border);
  padding-top: 10px;
}

.spacer {
  flex: 1;
}

.small {
  font-size: 12px;
}

.empty {
  text-align: center;
  padding: 48px 20px;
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
</style>

<script setup>
/**
 * 指定数据库直接执行只读 SQL，并展示执行历史。
 *
 * 前端只负责交互与提示；真正的“仅 SELECT”安全校验在服务端强制完成。
 */
import { computed, onMounted, ref } from 'vue';
import api from '../api.js';
import { formatDuration, formatTime, statusMeta } from '../constants.js';

const SQL_TYPES = new Set(['postgres', 'mysql', 'oceanbase', 'mssql', 'sqlite']);
const LOG_STATUS = {
  success: { label: '成功', tone: 'ok' },
  error: { label: '失败', tone: 'err' },
  rejected: { label: '已拒绝', tone: 'warn' },
};

const connections = ref([]);
const logs = ref([]);
const logTotal = ref(0);
const selectedId = ref('');
const sql = ref('');
const result = ref(null);
const executing = ref(false);
const loadingConnections = ref(true);
const loadingLogs = ref(false);
const error = ref('');
const historyError = ref('');
const notice = ref('');
const historyStatus = ref('');
const historyConnection = ref('all');
const editorRef = ref(null);

const sqlConnections = computed(() => connections.value.filter((item) => SQL_TYPES.has(item.type)));
const selectedConnection = computed(
  () => sqlConnections.value.find((item) => String(item.id) === String(selectedId.value)) ?? null,
);
const canExecute = computed(
  () => Boolean(sql.value.trim()) && Boolean(selectedConnection.value?.enabled) && !executing.value,
);
const resultColumns = computed(() => {
  if (!result.value) return [];
  if (Array.isArray(result.value.columns) && result.value.columns.length > 0) return result.value.columns;
  const first = result.value.rows?.[0];
  if (first && typeof first === 'object' && !Array.isArray(first)) return Object.keys(first);
  return result.value.rows?.length ? ['结果'] : [];
});

function logStatus(status) {
  return LOG_STATUS[status] ?? { label: status || '未知', tone: 'idle' };
}

function formatCell(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function cellValue(row, column, index) {
  if (Array.isArray(row)) return row[index];
  if (row && typeof row === 'object') return row[column];
  return resultColumns.value.length === 1 ? row : null;
}

function sqlPreview(text, max = 100) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

async function loadConnections() {
  loadingConnections.value = true;
  try {
    const body = await api.listConnections();
    connections.value = body.data ?? [];
    const enabled = sqlConnections.value.filter((item) => item.enabled);
    const preferred = enabled.find((item) => item.status === 'online') ?? enabled[0] ?? sqlConnections.value[0];
    if (preferred && !selectedConnection.value) selectedId.value = String(preferred.id);
  } catch (err) {
    error.value = `加载数据库连接失败：${err.message}`;
  } finally {
    loadingConnections.value = false;
  }
}

async function loadLogs({ silent = false } = {}) {
  if (!silent) loadingLogs.value = true;
  historyError.value = '';
  try {
    const body = await api.queryLogs({
      connectionId: historyConnection.value === 'all' ? undefined : historyConnection.value,
      status: historyStatus.value,
      limit: 50,
    });
    logs.value = body.data ?? [];
    logTotal.value = body.total ?? logs.value.length;
  } catch (err) {
    historyError.value = `加载执行日志失败：${err.message}`;
  } finally {
    loadingLogs.value = false;
  }
}

async function runQuery() {
  if (!canExecute.value) return;
  executing.value = true;
  error.value = '';
  notice.value = '';
  result.value = null;
  try {
    const body = await api.executeQuery({
      connectionId: selectedConnection.value.id,
      sql: sql.value,
    });
    result.value = body.data;
    const suffix = body.data.truncated ? `，仅展示前 ${body.data.displayedRowCount} 行` : '';
    notice.value = `查询成功：返回 ${body.data.rowCount} 行，耗时 ${formatDuration(body.data.durationMs)}${suffix}`;
    await loadLogs({ silent: true });
  } catch (err) {
    error.value = err.message;
    await loadLogs({ silent: true });
  } finally {
    executing.value = false;
  }
}

function insertExample() {
  sql.value = 'SELECT 1 AS ok';
  result.value = null;
  error.value = '';
  notice.value = '';
  editorRef.value?.focus();
}

function clearEditor() {
  sql.value = '';
  result.value = null;
  error.value = '';
  notice.value = '';
  editorRef.value?.focus();
}

function loadFromHistory(log) {
  const connection = sqlConnections.value.find((item) => item.id === log.connectionId);
  if (connection) selectedId.value = String(connection.id);
  sql.value = log.sqlText;
  result.value = null;
  error.value = '';
  notice.value = `已载入查询日志 #${log.id}`;
  editorRef.value?.focus();
}

onMounted(async () => {
  await Promise.all([loadConnections(), loadLogs()]);
});
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>SQL 查询</h1>
        <p class="muted">在指定数据库上执行只读查询，并保留每次执行记录。</p>
      </div>
      <span class="badge warn"><i class="dot"></i>只允许单条 SELECT / WITH SELECT</span>
    </header>

    <div class="safety-tip">
      <strong>只读保护</strong>
      <span>服务端会拒绝 INSERT、UPDATE、DELETE、DDL、事务控制、SELECT INTO、FOR UPDATE 等语法。生产库仍建议使用只读账号。</span>
    </div>

    <article class="card editor-card">
      <div class="toolbar">
        <label class="field connection-field">
          <span>目标数据库</span>
          <select v-model="selectedId" :disabled="loadingConnections || executing">
            <option v-if="loadingConnections" value="">加载中…</option>
            <option v-else-if="sqlConnections.length === 0" value="">暂无可用连接</option>
            <option
              v-for="item in sqlConnections"
              :key="item.id"
              :value="String(item.id)"
              :disabled="!item.enabled"
            >
              {{ item.name }} · {{ item.type }}{{ item.enabled ? '' : '（已停用）' }}
            </option>
          </select>
        </label>

        <div v-if="selectedConnection" class="connection-meta">
          <span class="badge" :class="statusMeta(selectedConnection.status).tone">
            <i class="dot"></i>{{ statusMeta(selectedConnection.status).label }}
          </span>
          <span class="mono muted">
            {{ selectedConnection.type === 'sqlite'
              ? selectedConnection.database
              : `${selectedConnection.host}:${selectedConnection.port}` }}
          </span>
        </div>

        <div class="toolbar-actions">
          <button class="btn" :disabled="executing" @click="insertExample">示例</button>
          <button class="btn" :disabled="executing" @click="clearEditor">清空</button>
          <button class="btn primary" :disabled="!canExecute" @click="runQuery">
            {{ executing ? '执行中…' : '执行查询' }}
          </button>
        </div>
      </div>

      <textarea
        ref="editorRef"
        v-model="sql"
        class="sql-editor"
        spellcheck="false"
        autocomplete="off"
        placeholder="SELECT * FROM your_table WHERE ..."
        @keydown.ctrl.enter.prevent="runQuery"
        @keydown.meta.enter.prevent="runQuery"
      ></textarea>
      <div class="editor-foot">
        <span>Ctrl / Cmd + Enter 执行</span>
        <span>{{ sql.length.toLocaleString() }} 字符</span>
      </div>
    </article>

    <div v-if="error" class="alert err">{{ error }}</div>
    <div v-if="notice" class="alert ok">{{ notice }}</div>

    <article v-if="result" class="card result-card">
      <div class="section-head">
        <div>
          <h2>查询结果</h2>
          <p class="muted small">
            {{ result.connection.name }} · {{ result.rowCount }} 行 · {{ formatDuration(result.durationMs) }}
          </p>
        </div>
        <span v-if="result.truncated" class="badge warn">
          结果过大，仅展示前 {{ result.displayedRowCount }} 行
        </span>
      </div>

      <div v-if="result.rows.length === 0" class="empty-state">查询执行成功，没有返回数据行。</div>
      <div v-else class="table-scroll result-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th class="row-index">#</th>
              <th v-for="column in resultColumns" :key="column">{{ column }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in result.rows" :key="rowIndex">
              <td class="row-index mono">{{ rowIndex + 1 }}</td>
              <td
                v-for="(column, columnIndex) in resultColumns"
                :key="column"
                class="mono result-cell"
                :class="{ nullish: cellValue(row, column, columnIndex) === null }"
              >
                {{ formatCell(cellValue(row, column, columnIndex)) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>

    <article class="card history-card">
      <div class="section-head history-head">
        <div>
          <h2>执行历史</h2>
          <p class="muted small">共 {{ logTotal }} 条记录，包含成功、执行失败和被安全校验拒绝的查询。</p>
        </div>
        <div class="history-filters">
          <select v-model="historyConnection" @change="loadLogs">
            <option value="all">全部连接</option>
            <option v-for="item in sqlConnections" :key="item.id" :value="String(item.id)">
              {{ item.name }}
            </option>
          </select>
          <select v-model="historyStatus" @change="loadLogs">
            <option value="">全部状态</option>
            <option value="success">成功</option>
            <option value="error">失败</option>
            <option value="rejected">已拒绝</option>
          </select>
          <button class="btn" :disabled="loadingLogs" @click="loadLogs">
            {{ loadingLogs ? '刷新中…' : '刷新' }}
          </button>
        </div>
      </div>

      <div v-if="historyError" class="alert err">{{ historyError }}</div>
      <div v-else-if="loadingLogs" class="empty-state">加载中…</div>
      <div v-else-if="logs.length === 0" class="empty-state">暂无查询执行记录。</div>
      <div v-else class="table-scroll history-scroll">
        <table class="data-table history-table">
          <thead>
            <tr>
              <th>执行时间</th>
              <th>连接</th>
              <th>状态</th>
              <th class="num">行数</th>
              <th class="num">耗时</th>
              <th>SQL</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in logs" :key="log.id">
              <td class="muted small nowrap">{{ formatTime(log.executedAt) }}</td>
              <td>
                <strong>{{ log.connectionName }}</strong>
                <span class="muted small mono"> · {{ log.connectionType }}</span>
              </td>
              <td>
                <span class="badge" :class="logStatus(log.status).tone">
                  <i class="dot"></i>{{ logStatus(log.status).label }}
                </span>
              </td>
              <td class="num mono">{{ log.rowCount ?? '—' }}</td>
              <td class="num mono">{{ log.durationMs === null ? '—' : formatDuration(log.durationMs) }}</td>
              <td class="sql-preview" :title="log.errorMessage || log.sqlText">
                {{ sqlPreview(log.sqlText) }}
                <div v-if="log.errorMessage" class="err-text small">{{ log.errorMessage }}</div>
              </td>
              <td><button class="btn tiny" @click="loadFromHistory(log)">载入</button></td>
            </tr>
          </tbody>
        </table>
      </div>
    </article>
  </section>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 14px;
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

.safety-tip {
  display: flex;
  gap: 10px;
  align-items: baseline;
  padding: 10px 12px;
  margin-bottom: 12px;
  border: 1px solid #fde68a;
  background: #fffbeb;
  color: #92400e;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;
}

.safety-tip strong {
  white-space: nowrap;
}

.editor-card {
  padding-bottom: 12px;
}

.toolbar {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-dim);
}

.connection-field {
  min-width: 320px;
}

.field select,
.history-filters select {
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text);
  padding: 7px 10px;
  font-size: 13px;
}

.connection-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 7px;
  min-width: 0;
}

.connection-meta .mono {
  max-width: 330px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}

.toolbar-actions {
  display: flex;
  gap: 8px;
  margin-left: auto;
}

.sql-editor {
  width: 100%;
  min-height: 220px;
  resize: vertical;
  border: 1px solid #d9dee7;
  border-radius: 9px;
  background: #fbfcfe;
  padding: 14px 16px;
  color: #111827;
  font-family: ui-monospace, SFMono-Regular, Consolas, 'Courier New', monospace;
  font-size: 13px;
  line-height: 1.65;
  tab-size: 2;
  outline: none;
}

.sql-editor:focus {
  border-color: #93c5fd;
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
  background: #fff;
}

.editor-foot {
  display: flex;
  justify-content: space-between;
  color: var(--text-dim);
  font-size: 11px;
  padding: 6px 2px 0;
}

.alert {
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 13px;
  margin-bottom: 12px;
}

.alert.err {
  background: #fdeaea;
  color: #7f1d1d;
  border: 1px solid #fecaca;
}

.alert.ok {
  background: #e7f6ec;
  color: #166534;
  border: 1px solid #bbf7d0;
}

.section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.section-head h2 {
  margin-bottom: 2px;
}

.section-head p {
  margin: 0;
}

.table-scroll {
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.result-scroll {
  max-height: 460px;
}

.history-scroll {
  max-height: 430px;
}

.data-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 12px;
}

.data-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: #f8fafc;
  color: var(--text-dim);
  text-align: left;
  font-weight: 500;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

.data-table td {
  padding: 8px 10px;
  border-bottom: 1px solid #f1f3f6;
  vertical-align: top;
}

.data-table tbody tr:last-child td {
  border-bottom: none;
}

.data-table tbody tr:hover td {
  background: #fbfcfe;
}

.row-index {
  width: 44px;
  color: var(--text-dim);
  text-align: right;
  background: #fbfcfe;
}

.result-cell {
  max-width: 420px;
  min-width: 100px;
  white-space: pre-wrap;
  word-break: break-word;
}

.nullish {
  color: #9ca3af;
  font-style: italic;
}

.num {
  text-align: right;
}

.nowrap {
  white-space: nowrap;
}

.sql-preview {
  min-width: 240px;
  max-width: 460px;
}

.history-head {
  align-items: center;
}

.history-filters {
  display: flex;
  gap: 8px;
  align-items: center;
}

.btn.tiny {
  padding: 3px 9px;
  font-size: 11px;
}

.empty-state {
  padding: 24px;
  text-align: center;
  color: var(--text-dim);
  background: #fafbfc;
  border: 1px dashed var(--border);
  border-radius: 8px;
  font-size: 13px;
}

.err-text {
  color: var(--err);
}

@media (max-width: 900px) {
  .connection-field {
    min-width: 100%;
  }

  .toolbar-actions {
    margin-left: 0;
  }

  .history-filters {
    flex-wrap: wrap;
  }
}
</style>

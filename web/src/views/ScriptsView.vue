<script setup>
/**
 * 升级脚本页：拖拽/选择上传、脚本列表、切分预览、删除。
 *
 * 上传按"逐个文件"发送：既能逐个显示进度与失败原因，
 * 又避免一次性大请求在单文件出错时全军覆没。
 */
import { computed, onMounted, ref } from 'vue';
import api from '../api.js';
import { formatBytes, formatTime } from '../constants.js';
import ScriptDetail from '../components/ScriptDetail.vue';
import ScriptEditor from '../components/ScriptEditor.vue';

const scripts = ref([]);
const meta = ref(null);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const keyword = ref('');
const typeFilter = ref('all');
const archiveFilter = ref('active');
const busyId = ref(null);

const dragging = ref(false);
const uploading = ref(false);
const progress = ref({ current: 0, total: 0, name: '' });
const uploadResults = ref([]);

const drawer = ref({ open: false, script: null });
const editorOpen = ref(false);

const DB_TYPES = [
  { value: 'any', label: '通用（标准 SQL）' },
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'mysql', label: 'MySQL / MariaDB' },
  { value: 'oceanbase', label: 'OceanBase' },
  { value: 'mssql', label: 'SQL Server' },
  { value: 'mongodb', label: 'MongoDB' },
  { value: 'sqlite', label: 'SQLite' },
];

const filtered = computed(() => {
  const key = keyword.value.trim().toLowerCase();
  return scripts.value.filter((item) => {
    if (archiveFilter.value === 'active' && item.archived) return false;
    if (archiveFilter.value === 'archived' && !item.archived) return false;
    if (typeFilter.value !== 'all' && item.dbType !== typeFilter.value) return false;
    if (!key) return true;
    return [item.name, item.version, item.description, item.originalName, item.tags.join(' ')]
      .filter(Boolean)
      .some((text) => String(text).toLowerCase().includes(key));
  });
});

const totalStatements = computed(() =>
  scripts.value.reduce((sum, item) => sum + (item.statementCount ?? 0), 0),
);
const activeCount = computed(() => scripts.value.filter((item) => !item.archived).length);
const archivedCount = computed(() => scripts.value.filter((item) => item.archived).length);

async function load({ silent = false } = {}) {
  if (!silent) loading.value = true;
  try {
    const body = await api.listScripts();
    scripts.value = body.data;
    meta.value = body.meta;
    error.value = '';
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

onMounted(load);

// ---- 上传 ----

const ALLOWED = ['.sql', '.ddl', '.dml', '.js', '.json', '.mongodb', '.txt'];

function pickFiles() {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.accept = ALLOWED.join(',');
  input.onchange = () => uploadFiles([...input.files]);
  input.click();
}

function onDrop(event) {
  dragging.value = false;
  uploadFiles([...event.dataTransfer.files]);
}

async function uploadFiles(files) {
  if (files.length === 0) return;

  uploading.value = true;
  error.value = '';
  notice.value = '';
  uploadResults.value = [];
  progress.value = { current: 0, total: files.length, name: '' };

  const results = [];
  for (const file of files) {
    progress.value = { current: progress.value.current + 1, total: files.length, name: file.name };
    // 让浏览器有机会重绘进度
    await new Promise((resolve) => setTimeout(resolve, 30));
    try {
      const body = await api.uploadScript(file);
      const script = body.data?.[0];
      results.push({ name: file.name, ok: true, script, duplicates: body.duplicates ?? [] });
    } catch (err) {
      results.push({ name: file.name, ok: false, message: err.message });
    }
  }

  uploadResults.value = results;
  uploading.value = false;
  progress.value = { current: 0, total: 0, name: '' };

  const okCount = results.filter((r) => r.ok).length;
  notice.value = `上传完成：成功 ${okCount} 个${okCount < results.length ? `，失败 ${results.length - okCount} 个` : ''}`;
  await load({ silent: true });
}

// ---- 操作 ----

async function remove(script) {
  const confirmed = window.confirm(
    `确定删除脚本「${script.name}」吗？\n磁盘上的脚本文件也会被删除，已创建任务中的引用会随之失效。`,
  );
  if (!confirmed) return;
  try {
    await api.deleteScript(script.id);
    notice.value = `已删除「${script.name}」`;
    await load({ silent: true });
  } catch (err) {
    error.value = err.message;
  }
}

function openDetail(script) {
  drawer.value = { open: true, script };
}

function onEditorSaved({ script, duplicate }) {
  editorOpen.value = false;
  notice.value = duplicate
    ? `已创建「${script.name}」，内容与已有脚本「${duplicate.name}」相同`
    : `已创建脚本「${script.name}」，识别到 ${script.statementCount ?? 0} 条语句`;
  load({ silent: true });
}

async function saveDbType(script, dbType) {
  try {
    const body = await api.updateScript(script.id, { dbType });
    const index = scripts.value.findIndex((s) => s.id === script.id);
    if (index >= 0) scripts.value[index] = body.data;
    notice.value = `「${script.name}」适用类型已改为 ${dbType}，重新切分后语句数会更新`;
  } catch (err) {
    error.value = err.message;
  }
}

async function toggleArchive(script) {
  busyId.value = script.id;
  error.value = '';
  notice.value = '';
  try {
    const body = script.archived
      ? await api.unarchiveScript(script.id)
      : await api.archiveScript(script.id);
    const index = scripts.value.findIndex((item) => item.id === script.id);
    if (index >= 0) scripts.value[index] = body.data;
    notice.value = body.data.archived
      ? `已归档「${script.name}」，归档脚本不会出现在新任务的脚本选择列表中`
      : `已取消归档「${script.name}」，现在可用于创建新任务`;
  } catch (err) {
    error.value = err.message;
  } finally {
    busyId.value = null;
  }
}

const typeLabel = (value) => DB_TYPES.find((t) => t.value === value)?.label ?? value;
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>升级脚本</h1>
        <p class="muted">上传 SQL 升级脚本，系统会按目标数据库方言切分为可执行语句</p>
      </div>
      <div class="head-actions">
        <button class="btn" :disabled="loading" @click="load()">刷新</button>
        <button class="btn" :disabled="uploading" @click="editorOpen = true">新建脚本</button>
        <button class="btn primary" :disabled="uploading" @click="pickFiles">选择文件上传</button>
      </div>
    </header>

    <div
      class="dropzone"
      :class="{ active: dragging, busy: uploading }"
      @dragover.prevent="dragging = true"
      @dragleave.prevent="dragging = false"
      @drop.prevent="onDrop"
    >
      <template v-if="uploading">
        <p class="drop-title">正在上传 {{ progress.current }} / {{ progress.total }}</p>
        <p class="muted small mono">{{ progress.name }}</p>
        <div class="progress"><span :style="{ width: `${(progress.current / Math.max(1, progress.total)) * 100}%` }"></span></div>
      </template>
      <template v-else>
        <p class="drop-title">把 SQL 脚本拖到这里，或点击右上角「选择文件上传」</p>
        <p class="muted small">
          也可以点击「新建脚本」直接打开编辑器编写 ·
          支持 {{ (meta?.allowedExtensions ?? ALLOWED).join('  ') }} ·
          单文件不超过 {{ Math.round((meta?.maxFileBytes ?? 104857600) / 1024 / 1024) }}MB · 可多选
        </p>
      </template>
    </div>

    <div v-if="uploadResults.length > 0" class="upload-results">
      <div v-for="item in uploadResults" :key="item.name" class="upload-item" :class="item.ok ? 'ok' : 'err'">
        <strong>{{ item.ok ? '成功' : '失败' }}</strong>
        <span class="mono">{{ item.name }}</span>
        <span v-if="item.ok">
          {{ item.script?.name }} · {{ formatBytes(item.script?.sizeBytes) }}
          <span v-if="item.duplicates?.length" class="dup">内容与已有脚本「{{ item.duplicates[0].existingName }}」相同</span>
        </span>
        <span v-else>{{ item.message }}</span>
      </div>
    </div>

    <div class="stat-row">
      <div class="stat">
        <span class="stat-value">{{ scripts.length }}</span>
        <span class="stat-label">脚本总数</span>
      </div>
      <div class="stat">
        <span class="stat-value ok">{{ activeCount }}</span>
        <span class="stat-label">有效脚本</span>
      </div>
      <div class="stat">
        <span class="stat-value warn">{{ archivedCount }}</span>
        <span class="stat-label">已归档</span>
      </div>
      <div class="stat">
        <span class="stat-value">{{ totalStatements }}</span>
        <span class="stat-label">语句总数</span>
      </div>
      <div class="stat">
        <span class="stat-value dim">{{ formatBytes(scripts.reduce((s, i) => s + i.sizeBytes, 0)) }}</span>
        <span class="stat-label">占用空间</span>
      </div>
    </div>

    <div class="toolbar">
      <input v-model="keyword" class="input search" placeholder="搜索脚本名称 / 版本 / 说明 / 标签" />
      <select v-model="typeFilter" class="input">
        <option value="all">全部适用类型</option>
        <option v-for="type in DB_TYPES" :key="type.value" :value="type.value">{{ type.label }}</option>
      </select>
      <select v-model="archiveFilter" class="input">
        <option value="active">有效脚本</option>
        <option value="archived">已归档</option>
        <option value="all">全部状态</option>
      </select>
    </div>

    <p v-if="error" class="alert err">{{ error }}</p>
    <p v-if="notice" class="alert ok">{{ notice }}</p>

    <p v-if="loading" class="muted">正在加载脚本…</p>

    <div v-else-if="scripts.length === 0" class="empty">
      <p>还没有升级脚本，可以导入文件或直接在线编写。</p>
      <div class="empty-actions">
        <button class="btn" @click="pickFiles">上传第一个脚本</button>
        <button class="btn primary" @click="editorOpen = true">新建脚本</button>
      </div>
    </div>

    <p v-else-if="filtered.length === 0" class="muted">没有符合条件的脚本。</p>

    <table v-else class="table">
      <thead>
        <tr>
          <th>名称</th>
          <th>版本</th>
          <th>适用类型</th>
          <th class="num">大小</th>
          <th class="num">语句数</th>
          <th>上传时间</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in filtered" :key="item.id" :class="{ 'archived-row': item.archived }">
          <td>
            <button class="link" @click="openDetail(item)">{{ item.name }}</button>
            <span v-if="item.archived" class="chip archived-chip">已归档</span>
            <div v-if="item.description" class="muted small">{{ item.description }}</div>
            <div v-if="item.tags.length" class="tags">
              <span v-for="tag in item.tags" :key="tag" class="chip">{{ tag }}</span>
            </div>
          </td>
          <td class="mono">{{ item.version || '—' }}</td>
          <td>
            <select
              class="inline-select"
              :value="item.dbType"
              :disabled="item.archived"
              @change="saveDbType(item, $event.target.value)"
            >
              <option v-for="type in DB_TYPES" :key="type.value" :value="type.value">
                {{ typeLabel(type.value) }}
              </option>
            </select>
          </td>
          <td class="num mono">{{ formatBytes(item.sizeBytes) }}</td>
          <td class="num mono">{{ item.statementCount ?? '待统计' }}</td>
          <td class="muted">{{ formatTime(item.uploadedAt) }}</td>
          <td class="actions">
            <button class="btn small" @click="openDetail(item)">预览</button>
            <button class="btn small" :disabled="busyId === item.id" @click="toggleArchive(item)">
              {{ busyId === item.id ? '处理中…' : item.archived ? '取消归档' : '归档' }}
            </button>
            <button class="btn small danger" @click="remove(item)">删除</button>
          </td>
        </tr>
      </tbody>
    </table>

    <ScriptDetail
      v-if="drawer.open"
      :script="drawer.script"
      @close="drawer = { open: false, script: null }"
      @changed="load({ silent: true })"
    />

    <ScriptEditor
      v-if="editorOpen"
      :max-bytes="meta?.maxInlineScriptBytes ?? 1048576"
      @close="editorOpen = false"
      @saved="onEditorSaved"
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
}

.dropzone {
  border: 1.5px dashed var(--border);
  border-radius: 12px;
  background: #fff;
  padding: 26px 20px;
  text-align: center;
  margin-bottom: 14px;
  transition: border-color 0.15s, background 0.15s;
}

.dropzone.active {
  border-color: var(--accent);
  background: #f5f8ff;
}

.dropzone.busy {
  border-style: solid;
  border-color: var(--accent);
}

.drop-title {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 500;
}

.progress {
  height: 6px;
  background: #eef2ff;
  border-radius: 999px;
  overflow: hidden;
  max-width: 420px;
  margin: 10px auto 0;
}

.progress span {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s;
}

.upload-results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.upload-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}

.upload-item.ok {
  background: #e7f6ec;
  color: #14532d;
}

.upload-item.err {
  background: #fdeaea;
  color: #7f1d1d;
}

.dup {
  color: var(--warn);
}

.stat-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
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
  font-size: 20px;
  font-weight: 600;
}

.stat-value.dim {
  color: var(--text-dim);
}

.stat-value.ok {
  color: var(--ok);
}

.stat-value.warn {
  color: var(--warn);
}

.stat-label {
  font-size: 12px;
  color: var(--text-dim);
}

.toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 14px;
  flex-wrap: wrap;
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
  border-bottom: 1px solid var(--border);
  background: #fcfcfd;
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

.table tr.archived-row td {
  background: #fafafa;
}

.num {
  text-align: right;
}

.actions {
  text-align: right;
  white-space: nowrap;
}

.link {
  border: none;
  background: none;
  padding: 0;
  color: var(--accent);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}

.link:hover {
  text-decoration: underline;
}

.inline-select {
  border: 1px solid transparent;
  background: #f8f9fb;
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.inline-select:hover {
  border-color: var(--border);
}

.inline-select:disabled {
  color: var(--text-dim);
  cursor: not-allowed;
  opacity: 0.75;
}

.tags {
  display: flex;
  gap: 4px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.chip {
  font-size: 11px;
  background: #eef2ff;
  color: #3730a3;
  border-radius: 999px;
  padding: 1px 8px;
}

.archived-chip {
  display: inline-block;
  margin-left: 6px;
  background: #f1f3f6;
  color: #6b7280;
}

.empty {
  text-align: center;
  padding: 44px 20px;
  background: #fff;
  border: 1px dashed var(--border);
  border-radius: 12px;
}

.empty-actions {
  display: flex;
  justify-content: center;
  gap: 8px;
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

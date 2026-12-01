<script setup>
/**
 * 创建升级任务向导。
 *
 * 三段式：任务信息 -> 选择脚本（可排序）-> 选择目标库
 * 关键一步是"执行矩阵预览"：确认前把「哪个脚本在哪个库上执行」逐一列出来，
 * 因为升级脚本一旦执行很难撤销，多看一眼比事后补救便宜得多。
 */
import { computed, onMounted, ref } from 'vue';
import api from '../api.js';
import { statusMeta } from '../constants.js';

const emit = defineEmits(['close', 'created']);

const step = ref(1);
const scripts = ref([]);
const archivedScriptCount = ref(0);
const connections = ref([]);
const loading = ref(true);
const error = ref('');

const form = ref({
  name: '',
  description: '',
  scriptIds: [],
  connectionIds: [],
  concurrency: 1,
  stopOnError: true,
  dryRun: false,
  autoStart: false,
});

const preview = ref(null);
const previewing = ref(false);
const submitting = ref(false);

const selectedScripts = computed(() => form.value.scriptIds.map((id) => scripts.value.find((s) => s.id === id)).filter(Boolean));
const selectedConnections = computed(() => form.value.connectionIds.map((id) => connections.value.find((c) => c.id === id)).filter(Boolean));

const connectionGroups = computed(() => {
  const groups = new Map();
  for (const connection of connections.value) {
    const name = String(connection.groupName ?? '').trim() || '未分组';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(connection);
  }
  return [...groups.entries()]
    .map(([name, items]) => ({ name, items }))
    .sort((a, b) => {
      if (a.name === '未分组') return 1;
      if (b.name === '未分组') return -1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
});

/** 离线/停用的库默认不允许勾选，但可以显式强制 */
const blockedConnections = computed(() => selectedConnections.value.filter((c) => !c.enabled || c.status !== 'online'));

const canNext = computed(() => {
  if (step.value === 1) return form.value.name.trim().length > 0;
  if (step.value === 2) return form.value.scriptIds.length > 0;
  if (step.value === 3) return form.value.connectionIds.length > 0;
  return true;
});

onMounted(async () => {
  try {
    const [scriptBody, connBody] = await Promise.all([api.listScripts(), api.listConnections()]);
    archivedScriptCount.value = scriptBody.data.filter((script) => script.archived).length;
    // 归档脚本仅保留历史引用，不再进入新任务的候选列表。
    scripts.value = scriptBody.data.filter((script) => !script.archived);
    connections.value = connBody.data;
    form.value.name = `升级任务 ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
});

function toggleScript(id) {
  const index = form.value.scriptIds.indexOf(id);
  if (index >= 0) form.value.scriptIds.splice(index, 1);
  else form.value.scriptIds.push(id);
  preview.value = null;
}

function move(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= form.value.scriptIds.length) return;
  const list = form.value.scriptIds;
  [list[index], list[target]] = [list[target], list[index]];
  preview.value = null;
}

function toggleConnection(id) {
  const index = form.value.connectionIds.indexOf(id);
  if (index >= 0) form.value.connectionIds.splice(index, 1);
  else form.value.connectionIds.push(id);
  preview.value = null;
}

function selectedInGroup(group) {
  return group.items.filter((connection) => form.value.connectionIds.includes(connection.id)).length;
}

function isGroupFullySelected(group) {
  return selectedInGroup(group) === group.items.length;
}

function toggleConnectionGroup(group) {
  const groupIds = group.items.map((connection) => connection.id);
  if (isGroupFullySelected(group)) {
    const remove = new Set(groupIds);
    form.value.connectionIds = form.value.connectionIds.filter((id) => !remove.has(id));
  } else {
    const selected = new Set(form.value.connectionIds);
    for (const id of groupIds) selected.add(id);
    form.value.connectionIds = [...selected];
  }
  preview.value = null;
}

function selectAllConnections() {
  form.value.connectionIds = connections.value.map((connection) => connection.id);
  preview.value = null;
}

function clearConnections() {
  form.value.connectionIds = [];
  preview.value = null;
}

async function loadPreview() {
  previewing.value = true;
  error.value = '';
  try {
    const body = await api.previewJob({
      scriptIds: form.value.scriptIds,
      connectionIds: form.value.connectionIds,
    });
    preview.value = body;
    step.value = 4;
  } catch (err) {
    error.value = err.message;
  } finally {
    previewing.value = false;
  }
}

async function submit() {
  submitting.value = true;
  error.value = '';
  try {
    const body = await api.createJob({
      name: form.value.name.trim(),
      description: form.value.description.trim() || undefined,
      scriptIds: form.value.scriptIds,
      connectionIds: form.value.connectionIds,
      concurrency: Number(form.value.concurrency),
      stopOnError: form.value.stopOnError,
      dryRun: form.value.dryRun,
      autoStart: form.value.autoStart,
    });
    emit('created', body.data);
  } catch (err) {
    error.value = err.message;
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="drawer-mask" @click.self="emit('close')">
    <aside class="drawer">
      <header class="drawer-head">
        <div>
          <h2>新建升级任务</h2>
          <p class="muted">
            步骤 {{ step }} / 4 ·
            {{ ['任务信息', '选择脚本', '选择目标库', '确认执行矩阵'][step - 1] }}
          </p>
        </div>
        <button class="icon-btn" title="关闭" @click="emit('close')">✕</button>
      </header>

      <div v-if="loading" class="drawer-body muted">正在加载脚本与连接…</div>

      <div v-else class="drawer-body">
        <!-- 步骤 1 -->
        <section v-if="step === 1" class="grid">
          <div class="field field-wide">
            <label class="field-label">任务名称 <span class="required">*</span></label>
            <input v-model="form.name" class="input" placeholder="例如：订单模块 v1.2.0 升级" />
          </div>
          <div class="field field-wide">
            <label class="field-label">任务说明</label>
            <textarea v-model="form.description" class="input" rows="3" placeholder="可选，例如：变更单号、负责人、回滚预案"></textarea>
          </div>
          <div class="field">
            <label class="field-label">并发目标库数</label>
            <input v-model="form.concurrency" class="input" type="number" min="1" max="16" />
            <p class="field-hint">同一目标库内脚本始终按顺序串行执行，这里限制的是"同时执行几个库"</p>
          </div>
          <div class="field">
            <label class="field-label">执行选项</label>
            <label class="switch-row">
              <input v-model="form.stopOnError" type="checkbox" />
              <span>某个库失败后，跳过该库的后续脚本</span>
            </label>
            <label class="switch-row">
              <input v-model="form.dryRun" type="checkbox" />
              <span>预演模式（只切分不执行，用于核对语句）</span>
            </label>
            <label class="switch-row">
              <input v-model="form.autoStart" type="checkbox" />
              <span>创建后立即开始执行</span>
            </label>
          </div>
        </section>

        <!-- 步骤 2 -->
        <section v-else-if="step === 2">
          <p class="muted small">勾选要执行的脚本，并用 ↑↓ 调整顺序（顺序即同一库内的执行顺序）</p>
          <div v-if="scripts.length === 0" class="empty-inline">
            {{
              archivedScriptCount > 0
                ? '没有可选择的脚本，已归档脚本不可用于创建新任务。'
                : '还没有上传任何脚本，请先到「升级脚本」页上传。'
            }}
          </div>
          <ul v-else class="pick-list">
            <li v-for="script in scripts" :key="script.id" :class="{ picked: form.scriptIds.includes(script.id) }">
              <label class="pick-main">
                <input type="checkbox" :checked="form.scriptIds.includes(script.id)" @change="toggleScript(script.id)" />
                <span class="pick-name">{{ script.name }}</span>
                <span class="chip">{{ script.dbType }}</span>
                <span class="muted small">{{ script.statementCount ?? '待统计' }} 条语句</span>
              </label>
              <span v-if="form.scriptIds.includes(script.id)" class="order-controls">
                <button class="btn small" @click="move(form.scriptIds.indexOf(script.id), -1)">↑</button>
                <button class="btn small" @click="move(form.scriptIds.indexOf(script.id), 1)">↓</button>
                <span class="muted small">{{ form.scriptIds.indexOf(script.id) + 1 }}</span>
              </span>
            </li>
          </ul>
        </section>

        <!-- 步骤 3 -->
        <section v-else-if="step === 3">
          <div class="select-tools">
            <p class="muted small">
              按分组批量勾选目标库，也可展开后单独选择；已选 {{ form.connectionIds.length }} / {{ connections.length }} 个
            </p>
            <div>
              <button class="btn small" @click="selectAllConnections">全选所有</button>
              <button class="btn small" :disabled="form.connectionIds.length === 0" @click="clearConnections">清空</button>
            </div>
          </div>

          <div class="conn-groups">
            <section v-for="group in connectionGroups" :key="group.name" class="conn-group">
              <header class="group-head">
                <label class="group-pick">
                  <input
                    type="checkbox"
                    :checked="isGroupFullySelected(group)"
                    :indeterminate="selectedInGroup(group) > 0 && !isGroupFullySelected(group)"
                    @change="toggleConnectionGroup(group)"
                  />
                  <strong>{{ group.name }}</strong>
                  <span class="group-count">已选 {{ selectedInGroup(group) }} / {{ group.items.length }}</span>
                </label>
                <button class="btn small" @click="toggleConnectionGroup(group)">
                  {{ isGroupFullySelected(group) ? '取消本组' : '全选本组' }}
                </button>
              </header>

              <ul class="pick-list group-list">
                <li v-for="conn in group.items" :key="conn.id" :class="{ picked: form.connectionIds.includes(conn.id) }">
                  <label class="pick-main">
                    <input type="checkbox" :checked="form.connectionIds.includes(conn.id)" @change="toggleConnection(conn.id)" />
                    <span class="badge" :class="statusMeta(conn.status).tone"><i class="dot"></i>{{ statusMeta(conn.status).label }}</span>
                    <span class="pick-name">{{ conn.name }}</span>
                    <span class="chip">{{ conn.type }}</span>
                    <span class="muted small mono">
                      {{ conn.type === 'sqlite' ? conn.database : `${conn.host}:${conn.port}` }}
                    </span>
                  </label>
                </li>
              </ul>
            </section>
          </div>
          <p v-if="connections.length === 0" class="empty-inline">还没有配置数据库连接。</p>
        </section>

        <!-- 步骤 4：执行矩阵预览 -->
        <section v-else>
          <div v-if="preview" class="preview-summary">
            <span class="badge warn">{{ preview.totals.tasks }} 个执行单元</span>
            <span class="muted small">
              {{ preview.totals.scripts }} 个脚本 × {{ preview.totals.connections }} 个目标库
            </span>
            <span v-if="preview.totals.statements" class="muted small">预计语句数 {{ preview.totals.statements }}</span>
          </div>

          <p v-if="blockedConnections.length > 0" class="alert warn">
            注意：{{ blockedConnections.map((c) => c.name).join('、') }}
            当前{{ blockedConnections.some((c) => !c.enabled) ? '已停用' : '未连通' }}，执行时可能直接失败。
          </p>

          <table v-if="preview" class="table">
            <thead>
              <tr>
                <th>目标库</th>
                <th>脚本</th>
                <th>方言 / 策略</th>
                <th class="num">语句数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(row, index) in preview.matrix" :key="index">
                <td>
                  <span class="badge" :class="statusMeta(row.connectionStatus ?? 'unknown').tone"><i class="dot"></i></span>
                  {{ row.connectionName }}
                </td>
                <td>{{ row.scriptName }}</td>
                <td class="mono small">
                  {{ row.dialect }}
                  <span :class="row.transactionalDdl ? 'ok-text' : 'warn-text'">
                    {{ row.transactionalDdl ? '· 可整体回滚' : '· 逐句执行' }}
                  </span>
                </td>
                <td class="num mono">{{ row.statementCount ?? '待统计' }}</td>
              </tr>
            </tbody>
          </table>

          <p class="muted small">
            执行顺序：同一目标库内按上面脚本的顺序串行执行；不同目标库之间最多 {{ form.concurrency }} 个并发。
          </p>
        </section>

        <p v-if="error" class="alert err">{{ error }}</p>
      </div>

      <footer class="drawer-foot">
        <button v-if="step > 1" class="btn" @click="step -= 1">上一步</button>
        <span class="spacer"></span>
        <button class="btn" @click="emit('close')">取消</button>
        <button v-if="step < 3" class="btn primary" :disabled="!canNext" @click="step += 1">下一步</button>
        <button v-else-if="step === 3" class="btn primary" :disabled="!canNext || previewing" @click="loadPreview">
          {{ previewing ? '生成中…' : '预览执行矩阵' }}
        </button>
        <button v-else class="btn primary" :disabled="submitting" @click="submit">
          {{ submitting ? '创建中…' : form.autoStart ? '创建并执行' : '创建任务' }}
        </button>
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
  width: min(760px, 100%);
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

.grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 14px;
}

.field {
  grid-column: span 6;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-wide {
  grid-column: 1 / -1;
}

.field-label {
  font-size: 12px;
  color: var(--text-dim);
}

.required {
  color: var(--err);
}

.input {
  width: 100%;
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

.field-hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-dim);
}

.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 3px 0;
  cursor: pointer;
}

.switch-row input {
  accent-color: var(--accent);
  width: 16px;
  height: 16px;
}

.pick-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.select-tools {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 2px 0 12px;
  flex-wrap: wrap;
}

.select-tools p {
  margin: 0;
}

.select-tools > div {
  display: flex;
  gap: 6px;
}

.conn-groups {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.conn-group {
  border: 1px solid var(--border);
  border-radius: 9px;
  overflow: hidden;
  background: #fafbfc;
}

.group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  background: #fff;
  border-bottom: 1px solid var(--border);
}

.group-pick {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-size: 13px;
}

.group-pick input {
  accent-color: var(--accent);
  width: 15px;
  height: 15px;
}

.group-count {
  font-size: 11px;
  color: var(--text-dim);
}

.group-list {
  margin: 0;
  padding: 8px;
  gap: 5px;
}

.pick-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 12px;
}

.pick-list li.picked {
  border-color: var(--accent);
  background: #f5f8ff;
}

.pick-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  cursor: pointer;
  min-width: 0;
}

.pick-main input {
  accent-color: var(--accent);
  width: 15px;
  height: 15px;
}

.pick-name {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.order-controls {
  display: flex;
  align-items: center;
  gap: 4px;
}

.preview-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}

.table th {
  text-align: left;
  font-weight: 500;
  color: var(--text-dim);
  padding: 8px 10px;
  background: #fcfcfd;
  border-bottom: 1px solid var(--border);
}

.table td {
  padding: 8px 10px;
  border-bottom: 1px solid #f1f3f6;
}

.num {
  text-align: right;
}

.ok-text {
  color: var(--ok);
}

.warn-text {
  color: var(--warn);
}

.empty-inline {
  padding: 20px;
  text-align: center;
  border: 1px dashed var(--border);
  border-radius: 8px;
  color: var(--text-dim);
  font-size: 13px;
}

.alert {
  padding: 9px 11px;
  border-radius: 8px;
  font-size: 12px;
  margin: 12px 0 0;
}

.alert.err {
  background: #fdeaea;
  color: #7f1d1d;
}

.alert.warn {
  background: #fef3c7;
  color: #92400e;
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

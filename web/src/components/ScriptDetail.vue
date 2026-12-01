<script setup>
/**
 * 脚本详情抽屉：元数据 + 切分摘要 + SQL 预览。
 * 预览有两种视角，切换查看：
 *   - 按语句：显示切分后的语句边界、类型、行号（用于核对执行粒度）
 *   - 按行  ：显示原始文本（用于核对内容与格式）
 */
import { computed, onMounted, ref } from 'vue';
import api from '../api.js';
import { formatBytes, formatTime } from '../constants.js';

const props = defineProps({
  script: { type: Object, required: true },
});
const emit = defineEmits(['close', 'changed']);

const detail = ref(null);
const summary = ref(null);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const relationSaving = ref(false);

const allScripts = ref([]);
const backupScriptId = ref(null);
const rollbackScriptId = ref(null);

const mode = ref('statements');
const statements = ref([]);
const statementsTruncated = ref(false);
const lineView = ref({ lines: [], offset: 0, totalLines: 0, hasMore: false, limit: 200 });

const KIND_META = {
  ddl: { label: 'DDL', tone: 'ddl' },
  dml: { label: 'DML', tone: 'dml' },
  query: { label: '查询', tone: 'query' },
  plsql: { label: 'PL/SQL', tone: 'plsql' },
  transaction: { label: '事务', tone: 'tx' },
  command: { label: '命令', tone: 'cmd' },
  empty: { label: '空', tone: 'cmd' },
};

const kindList = computed(() =>
  Object.entries(summary.value?.byKind ?? {}).map(([kind, count]) => ({
    kind,
    count,
    label: KIND_META[kind]?.label ?? kind,
    tone: KIND_META[kind]?.tone ?? 'cmd',
  })),
);

const relationOptions = computed(() => allScripts.value.filter((item) => item.id !== props.script.id));

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const [body, listBody] = await Promise.all([api.getScript(props.script.id, 30), api.listScripts()]);
    detail.value = body.data;
    summary.value = body.summary;
    statements.value = body.summary?.head ?? [];
    allScripts.value = listBody.data;
    backupScriptId.value = body.data.backupScriptId ?? null;
    rollbackScriptId.value = body.data.rollbackScriptId ?? null;
    await loadLines();
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

async function loadLines() {
  try {
    lineView.value = await api.scriptLines(props.script.id, 0, 200);
  } catch (err) {
    error.value = err.message;
  }
}

async function loadMoreLines() {
  try {
    const next = await api.scriptLines(props.script.id, lineView.value.offset + lineView.value.limit, lineView.value.limit);
    lineView.value = { ...next, lines: [...lineView.value.lines, ...next.lines] };
  } catch (err) {
    error.value = err.message;
  }
}

async function reanalyze() {
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const body = await api.reanalyzeScript(props.script.id);
    detail.value = body.data;
    summary.value = body.summary;
    statements.value = body.summary?.head ?? [];
    notice.value = `已按 ${body.summary?.dialect} 方言重新切分：${body.summary?.count} 条语句`;
    emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}

async function loadAllStatements() {
  busy.value = true;
  try {
    const body = await api.scriptStatements(props.script.id, 500);
    statements.value = body.statements ?? [];
    statementsTruncated.value = body.truncated === true;
    notice.value = `已加载前 ${statements.value.length} 条语句（共 ${body.count} 条）`;
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}

async function saveRelations() {
  relationSaving.value = true;
  error.value = '';
  notice.value = '';
  try {
    const body = await api.updateScript(props.script.id, {
      backupScriptId: backupScriptId.value || null,
      rollbackScriptId: rollbackScriptId.value || null,
    });
    detail.value = body.data;
    backupScriptId.value = body.data.backupScriptId ?? null;
    rollbackScriptId.value = body.data.rollbackScriptId ?? null;
    allScripts.value = (await api.listScripts()).data;
    notice.value = '备份/回滚脚本关联已保存';
    emit('changed');
  } catch (err) {
    error.value = err.message;
  } finally {
    relationSaving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="drawer-mask" @click.self="emit('close')">
    <aside class="drawer">
      <header class="drawer-head">
        <div>
          <h2>{{ detail?.name ?? script.name }}</h2>
          <p class="muted mono">{{ detail?.originalName ?? script.originalName }}</p>
        </div>
        <button class="icon-btn" title="关闭" @click="emit('close')">✕</button>
      </header>

      <div v-if="loading" class="drawer-body muted">正在读取脚本并切分…</div>

      <div v-else class="drawer-body">
        <p v-if="error" class="alert err">{{ error }}</p>
        <p v-if="notice" class="alert ok">{{ notice }}</p>

        <dl class="kv">
          <dt>适用类型</dt>
          <dd class="mono">{{ detail?.dbType }}<span class="muted"> （切分方言：{{ summary?.dialect }}）</span></dd>
          <dt>版本</dt>
          <dd>{{ detail?.version || '—' }}</dd>
          <dt>文件大小</dt>
          <dd>{{ formatBytes(detail?.sizeBytes) }} · {{ summary?.lines ?? '—' }} 行</dd>
          <dt>语句数</dt>
          <dd>
            <strong>{{ summary?.count ?? '—' }}</strong>
            <span v-if="summary?.unterminated" class="warn-tag">末条语句缺少结束符</span>
          </dd>
          <dt>SHA-256</dt>
          <dd class="mono tiny">{{ detail?.sha256 }}</dd>
          <dt>上传时间</dt>
          <dd>{{ formatTime(detail?.uploadedAt) }}</dd>
          <dt>存储路径</dt>
          <dd class="mono tiny">{{ detail?.storedPath }}</dd>
        </dl>

        <section class="relations">
          <div class="relations-head">
            <div>
              <h3>关联脚本</h3>
              <p class="muted small">可选。后续可在升级任务页直接发起备份或回滚。</p>
            </div>
            <button class="btn small" :disabled="relationSaving" @click="saveRelations">
              {{ relationSaving ? '保存中…' : '保存关联' }}
            </button>
          </div>
          <div class="relation-grid">
            <label class="relation-field">
              <span>备份脚本</span>
              <select v-model="backupScriptId" class="input">
                <option :value="null">未关联</option>
                <option v-for="item in relationOptions" :key="item.id" :value="item.id">
                  {{ item.name }}{{ item.archived ? '（已归档）' : '' }}
                </option>
              </select>
            </label>
            <label class="relation-field">
              <span>回滚脚本</span>
              <select v-model="rollbackScriptId" class="input">
                <option :value="null">未关联</option>
                <option v-for="item in relationOptions" :key="item.id" :value="item.id">
                  {{ item.name }}{{ item.archived ? '（已归档）' : '' }}
                </option>
              </select>
            </label>
          </div>
        </section>

        <div v-if="kindList.length > 0" class="kinds">
          <span v-for="item in kindList" :key="item.kind" class="kind" :class="item.tone">
            {{ item.label }} × {{ item.count }}
          </span>
        </div>

        <p v-if="summary?.note" class="alert warn">{{ summary.note }}</p>

        <div class="preview-head">
          <div class="tabs">
            <button class="tab" :class="{ active: mode === 'statements' }" @click="mode = 'statements'">
              按语句（{{ summary?.count ?? 0 }}）
            </button>
            <button class="tab" :class="{ active: mode === 'lines' }" @click="mode = 'lines'">
              按行（{{ lineView.totalLines }}）
            </button>
          </div>
          <button class="btn small" :disabled="busy" @click="reanalyze">
            {{ busy ? '处理中…' : '重新切分' }}
          </button>
        </div>

        <div v-if="mode === 'statements'" class="statements">
          <article v-for="item in statements" :key="item.index" class="statement">
            <header>
              <span class="kind" :class="KIND_META[item.kind]?.tone">{{ KIND_META[item.kind]?.label ?? item.kind }}</span>
              <span class="muted small">#{{ item.index }} · 第 {{ item.startLine }}{{ item.endLine !== item.startLine ? `-${item.endLine}` : '' }} 行 · {{ item.length }} 字符</span>
            </header>
            <pre class="sql mono">{{ item.preview }}</pre>
          </article>
          <button
            v-if="statements.length < (summary?.count ?? 0)"
            class="btn small"
            :disabled="busy"
            @click="loadAllStatements"
          >
            加载更多语句（当前显示 {{ statements.length }} / {{ summary?.count }}）
          </button>
        </div>

        <div v-else class="lines">
          <pre class="sql mono"><span
            v-for="(line, index) in lineView.lines"
            :key="index"
            class="line"
          ><span class="ln">{{ lineView.offset + index + 1 }}</span>{{ line }}
</span></pre>
          <button v-if="lineView.hasMore" class="btn small" :disabled="busy" @click="loadMoreLines">加载更多行</button>
        </div>
      </div>

      <footer class="drawer-foot">
        <span class="muted small">升级任务在执行时会用同样的规则切分并逐条执行</span>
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
  width: min(820px, 100%);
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

.tiny {
  font-size: 11px;
}

.relations {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
}

.relations-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 9px;
}

.relations-head h3 {
  margin: 0;
  font-size: 13px;
}

.relations-head p {
  margin: 2px 0 0;
}

.relation-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.relation-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--text-dim);
}

.relation-field .input {
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  outline: none;
}

.relation-field .input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
}

.kinds {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin: 12px 0;
}

.kind {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 9px;
  background: #f1f3f6;
  color: #4b5563;
}

.kind.ddl {
  background: #e0e7ff;
  color: #3730a3;
}
.kind.dml {
  background: #dcfce7;
  color: #166534;
}
.kind.query {
  background: #e0f2fe;
  color: #075985;
}
.kind.plsql {
  background: #fae8ff;
  color: #86198f;
}
.kind.tx {
  background: #fef3c7;
  color: #92400e;
}

.preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 16px 0 10px;
  border-top: 1px solid var(--border);
  padding-top: 14px;
}

.tabs {
  display: flex;
  gap: 4px;
  background: #f4f5f7;
  border-radius: 8px;
  padding: 3px;
}

.tab {
  border: none;
  background: transparent;
  padding: 5px 12px;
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

.statements {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.statement {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}

.statement header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: #fcfcfd;
  border-bottom: 1px solid #f1f3f6;
}

.sql {
  margin: 0;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  color: #1f2933;
  background: #fff;
}

.lines .sql {
  background: #fcfcfd;
  max-height: 460px;
  overflow: auto;
}

.line {
  display: block;
}

.ln {
  display: inline-block;
  width: 44px;
  color: #9ca3af;
  user-select: none;
  text-align: right;
  padding-right: 10px;
}

.warn-tag {
  margin-left: 8px;
  font-size: 11px;
  background: #fef3c7;
  color: #92400e;
  border-radius: 999px;
  padding: 1px 8px;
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

.alert.warn {
  background: #fef3c7;
  color: #92400e;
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

.icon-btn:hover {
  background: #f1f3f6;
}

.small {
  font-size: 12px;
}

@media (max-width: 620px) {
  .relation-grid {
    grid-template-columns: 1fr;
  }
}
</style>

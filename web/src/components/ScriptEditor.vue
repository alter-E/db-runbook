<script setup>
/**
 * 直接编写 SQL 升级脚本。
 *
 * 保存时由后端落盘、计算 SHA256 并按所选方言统计语句数，后续预览与任务执行
 * 与导入文件完全一致。
 */
import { computed, onMounted, ref } from 'vue';
import api from '../api.js';
import { formatBytes } from '../constants.js';

const props = defineProps({
  maxBytes: { type: Number, default: 1024 * 1024 },
});
const emit = defineEmits(['close', 'saved']);

const DB_TYPES = [
  { value: 'any', label: '通用（标准 SQL）' },
  { value: 'postgres', label: 'PostgreSQL' },
  { value: 'mysql', label: 'MySQL / MariaDB' },
  { value: 'oceanbase', label: 'OceanBase' },
  { value: 'mssql', label: 'SQL Server' },
  { value: 'mongodb', label: 'MongoDB' },
  { value: 'sqlite', label: 'SQLite' },
];

const nameInput = ref(null);
const saving = ref(false);
const error = ref('');
const form = ref({
  name: '',
  dbType: 'any',
  version: '',
  description: '',
  tags: '',
  sql: '',
});

const encoder = new TextEncoder();
const byteCount = computed(() => encoder.encode(form.value.sql).length);
const canSave = computed(
  () => form.value.name.trim().length > 0 && form.value.sql.trim().length > 0 && !saving.value,
);

onMounted(() => nameInput.value?.focus());

function close() {
  if (!saving.value) emit('close');
}

async function save() {
  error.value = '';
  if (!form.value.name.trim()) {
    error.value = '请输入脚本名称。';
    return;
  }
  if (!form.value.sql.trim()) {
    error.value = '请输入 SQL 脚本内容。';
    return;
  }
  if (byteCount.value > props.maxBytes) {
    error.value = `脚本大小 ${formatBytes(byteCount.value)} 超过编辑器上限 ${formatBytes(props.maxBytes)}。`;
    return;
  }

  saving.value = true;
  try {
    const body = await api.createScript({
      name: form.value.name.trim(),
      dbType: form.value.dbType,
      version: form.value.version.trim(),
      description: form.value.description.trim(),
      tags: form.value.tags,
      sql: form.value.sql,
    });
    emit('saved', { script: body.data, duplicate: body.duplicate ?? null });
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="editor-mask" @click.self="close">
    <section class="editor-dialog" role="dialog" aria-modal="true" aria-label="新建 SQL 脚本">
      <header class="editor-head">
        <div>
          <h2>新建 SQL 脚本</h2>
          <p class="muted small">直接在页面编写内容，保存后可按方言预览和用于升级任务。</p>
        </div>
        <button class="icon-btn" type="button" title="关闭" @click="close">✕</button>
      </header>

      <form class="editor-form" @submit.prevent="save">
        <div class="meta-grid">
          <label class="field field-name">
            <span>脚本名称 <b class="required">*</b></span>
            <input ref="nameInput" v-model="form.name" class="input" maxlength="120" placeholder="例如：订单模块 v1.3.0" />
          </label>
          <label class="field">
            <span>适用类型</span>
            <select v-model="form.dbType" class="input">
              <option v-for="type in DB_TYPES" :key="type.value" :value="type.value">{{ type.label }}</option>
            </select>
          </label>
          <label class="field">
            <span>版本</span>
            <input v-model="form.version" class="input" placeholder="例如：1.3.0" />
          </label>
          <label class="field field-desc">
            <span>说明</span>
            <input v-model="form.description" class="input" placeholder="可选，例如：变更单号或目标说明" />
          </label>
          <label class="field field-tags">
            <span>标签</span>
            <input v-model="form.tags" class="input" placeholder="逗号分隔，例如：订单,核心" />
          </label>
        </div>

        <label class="sql-field">
          <span>SQL 内容 <b class="required">*</b></span>
          <textarea
            v-model="form.sql"
            class="sql-input"
            spellcheck="false"
            autocomplete="off"
            placeholder="-- 在这里输入升级脚本，例如：&#10;ALTER TABLE customer ADD COLUMN remark TEXT;&#10;UPDATE customer SET remark = 'migrated';"
            @keydown.ctrl.enter.prevent="save"
            @keydown.meta.enter.prevent="save"
          ></textarea>
        </label>

        <div class="editor-meta">
          <span>Ctrl / Cmd + Enter 保存</span>
          <span :class="{ overflow: byteCount > maxBytes }">{{ formatBytes(byteCount) }} / {{ formatBytes(maxBytes) }}</span>
        </div>

        <p v-if="error" class="alert err">{{ error }}</p>

        <footer class="editor-foot">
          <span class="muted small">保存后会立即进行语法切分统计；文件实际写入本地 data/scripts。</span>
          <span class="spacer"></span>
          <button class="btn" type="button" :disabled="saving" @click="close">取消</button>
          <button class="btn primary" type="submit" :disabled="!canSave">
            {{ saving ? '保存中…' : '保存脚本' }}
          </button>
        </footer>
      </form>
    </section>
  </div>
</template>

<style scoped>
.editor-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgba(15, 23, 42, 0.42);
}

.editor-dialog {
  width: min(920px, 100%);
  max-height: calc(100vh - 32px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 14px;
  background: #fff;
  box-shadow: 0 24px 80px rgba(15, 23, 42, 0.25);
}

.editor-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  padding: 17px 20px;
  border-bottom: 1px solid var(--border);
}

.editor-head h2 {
  margin: 0;
  font-size: 17px;
}

.editor-head p {
  margin: 3px 0 0;
}

.icon-btn {
  border: none;
  background: transparent;
  color: var(--text-dim);
  font-size: 15px;
  cursor: pointer;
  padding: 4px 8px;
  border-radius: 6px;
}

.icon-btn:hover {
  background: #f4f6f9;
}

.editor-form {
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding: 18px 20px;
  overflow-y: auto;
}

.meta-grid {
  display: grid;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

.field {
  grid-column: span 5;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--text-dim);
}

.field-name {
  grid-column: span 7;
}

.field-desc {
  grid-column: span 8;
}

.field-tags {
  grid-column: span 4;
}

.input,
.sql-input {
  width: 100%;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text);
  font-size: 13px;
  font-family: inherit;
  outline: none;
}

.input {
  padding: 7px 10px;
}

.input:focus,
.sql-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
}

.sql-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-dim);
}

.sql-input {
  min-height: 330px;
  resize: vertical;
  padding: 13px 15px;
  font-family: ui-monospace, SFMono-Regular, Consolas, 'Courier New', monospace;
  line-height: 1.65;
  tab-size: 2;
  background: #fbfcfe;
}

.required {
  color: var(--err);
}

.editor-meta {
  display: flex;
  justify-content: space-between;
  padding: 6px 2px 0;
  font-size: 11px;
  color: var(--text-dim);
}

.editor-meta .overflow {
  color: var(--err);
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

.editor-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 14px;
  margin-top: 12px;
  border-top: 1px solid var(--border);
}

.spacer {
  flex: 1;
}

.small {
  font-size: 12px;
}

@media (max-width: 700px) {
  .field,
  .field-name,
  .field-desc,
  .field-tags {
    grid-column: 1 / -1;
  }

  .sql-input {
    min-height: 260px;
  }
}
</style>

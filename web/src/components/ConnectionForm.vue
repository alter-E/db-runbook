<script setup>
/**
 * 连接新增 / 编辑表单。
 *
 * 表单字段完全由后端驱动元数据渲染（drivers/*.js 里的 fields 声明），
 * 切换数据库类型时重新拉取字段定义，因此支持 OceanBase 这类"条件字段"驱动。
 */
import { computed, onMounted, ref, watch } from 'vue';
import api from '../api.js';
import ConnectionConfigImport from './ConnectionConfigImport.vue';
import DynamicField from './DynamicField.vue';

const props = defineProps({
  connection: { type: Object, default: null },
});
const emit = defineEmits(['close', 'saved']);

const isEdit = computed(() => Boolean(props.connection?.id));

const driverTypes = ref([]);
const fields = ref([]);
const loadingMeta = ref(true);
const saving = ref(false);
const testing = ref(false);
const error = ref('');
const notice = ref('');
const testResult = ref(null);

const form = ref({
  name: '',
  type: '',
  host: '',
  port: '',
  username: '',
  password: '',
  database: '',
  groupName: '',
  remark: '',
  enabled: true,
  options: {},
});

const selectedDriver = computed(() => driverTypes.value.find((d) => d.type === form.value.type) ?? null);
const capabilities = computed(() => selectedDriver.value?.capabilities ?? {});

// ---- 点号路径读写 ----
function getPath(source, keyPath) {
  return String(keyPath)
    .split('.')
    .reduce((cursor, part) => (cursor === null || cursor === undefined ? undefined : cursor[part]), source);
}

function setPath(target, keyPath, value) {
  const parts = String(keyPath).split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (typeof cursor[part] !== 'object' || cursor[part] === null) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = value;
}

const valueOf = (key) => getPath(form.value, key);
const onChange = (key, value) => setPath(form.value, key, value);

/** 按当前配置解析字段（含条件显示与动态默认值） */
async function loadFields({ keepValues = true } = {}) {
  const body = await api.driverTypes({ options: form.value.options, port: form.value.port });
  driverTypes.value = body.data;

  const driver = body.data.find((d) => d.type === form.value.type);
  fields.value = driver?.fields ?? [];

  if (keepValues) {
    for (const field of fields.value) {
      const current = valueOf(field.key);
      const empty = current === undefined || current === null || current === '';
      // 动态默认值（如 OceanBase 端口随兼容模式变化）优先于空值
      if (field.dynamicDefault && field.default !== undefined && field.default !== '') {
        const otherModeDefault = String(field.default) === '2881' || String(field.default) === '2883';
        if (empty || otherModeDefault) onChange(field.key, field.default);
      } else if (empty && field.default !== undefined && field.default !== '') {
        onChange(field.key, field.default);
      }
      if (field.type === 'switch' && valueOf(field.key) === undefined) {
        onChange(field.key, field.default === 'true');
      }
    }
  }
}

async function onTypeChange() {
  // 换类型等于换了一套连接参数，清空驱动相关字段，只保留名称等元信息
  form.value.host = '';
  form.value.port = '';
  form.value.username = '';
  form.value.password = '';
  form.value.database = '';
  form.value.options = {};
  testResult.value = null;
  await loadFields({ keepValues: true });
}

async function applyParsedConfig(parsed) {
  error.value = '';
  notice.value = '';
  testResult.value = null;

  try {
    form.value.type = parsed.type;
    form.value.host = parsed.host ?? '';
    form.value.port = parsed.port ?? '';
    form.value.username = parsed.username ?? '';
    form.value.password = parsed.password ?? '';
    form.value.database = parsed.database ?? '';
    form.value.options = { ...(parsed.options ?? {}) };
    if (!form.value.name.trim() && parsed.suggestedName) form.value.name = parsed.suggestedName;

    await loadFields({ keepValues: true });
    notice.value = `已识别为 ${parsed.typeLabel}，请核对连接信息后测试。`;
  } catch (err) {
    error.value = `配置已识别，但加载表单字段失败：${err.message}`;
  }
}

onMounted(async () => {
  try {
    if (isEdit.value) {
      const detail = await api.getConnection(props.connection.id);
      const data = detail.data;
      form.value = {
        name: data.name,
        type: data.type,
        host: data.host ?? '',
        port: data.port ?? '',
        username: data.username ?? '',
        password: data.password ?? '',
        database: data.database ?? '',
        groupName: data.groupName ?? '',
        remark: data.remark ?? '',
        enabled: data.enabled,
        options: { ...(data.options ?? {}) },
      };
      fields.value = detail.fields ?? [];
      const body = await api.driverTypes({ options: form.value.options, port: form.value.port });
      driverTypes.value = body.data;
      const driver = body.data.find((d) => d.type === form.value.type);
      if (driver) fields.value = driver.fields;
    } else {
      const body = await api.driverTypes();
      driverTypes.value = body.data;
      const first = body.data.find((d) => d.type === 'postgres') ?? body.data[0];
      form.value.type = first.type;
      await loadFields({ keepValues: true });
    }
  } catch (err) {
    error.value = err.message;
  } finally {
    loadingMeta.value = false;
  }
});

// 兼容模式等选项变化时重新解析字段（条件字段与动态默认值都会跟着变）
let optionReloadTimer = null;
watch(
  () => JSON.stringify(form.value.options),
  (next, previous) => {
    if (loadingMeta.value || next === previous || !form.value.type) return;
    clearTimeout(optionReloadTimer);
    optionReloadTimer = setTimeout(() => void loadFields({ keepValues: true }), 0);
  },
);

const payload = () => ({
  name: form.value.name.trim(),
  type: form.value.type,
  host: form.value.host,
  port: form.value.port === '' ? null : Number(form.value.port),
  username: form.value.username,
  password: form.value.password,
  database: form.value.database,
  options: form.value.options ?? {},
  groupName: form.value.groupName,
  remark: form.value.remark,
  enabled: form.value.enabled,
});

async function testConnection() {
  testing.value = true;
  error.value = '';
  notice.value = '';
  testResult.value = null;
  try {
    const body = await api.testDraftConnection(payload());
    testResult.value = body.data;
  } catch (err) {
    error.value = err.message;
  } finally {
    testing.value = false;
  }
}

async function submit() {
  if (!form.value.name.trim()) {
    error.value = '请填写连接名称';
    return;
  }
  saving.value = true;
  error.value = '';
  notice.value = '';
  try {
    const body = isEdit.value
      ? await api.updateConnection(props.connection.id, { ...payload(), testAfterUpdate: true })
      : await api.createConnection({ ...payload(), testAfterCreate: true });
    notice.value = body.tested
      ? `保存成功，连接状态：${body.data.statusMessage || '已更新'}`
      : `保存成功${body.testError ? `（连接测试失败：${body.testError}）` : ''}`;
    emit('saved', body.data);
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div class="drawer-mask" @click.self="emit('close')">
    <aside class="drawer">
      <header class="drawer-head">
        <div>
          <h2>{{ isEdit ? '编辑数据库连接' : '新增数据库连接' }}</h2>
          <p class="muted">{{ isEdit ? connection.name : '选择数据库类型后按提示填写连接信息' }}</p>
        </div>
        <button class="icon-btn" title="关闭" @click="emit('close')">✕</button>
      </header>

      <div v-if="loadingMeta" class="drawer-body muted">正在加载驱动信息…</div>

      <div v-else class="drawer-body">
        <ConnectionConfigImport :initial-open="!isEdit" @apply="applyParsedConfig" />

        <div class="grid">
          <div class="field">
            <label class="field-label">数据库类型 <span class="required">*</span></label>
            <select v-model="form.type" class="input" @change="onTypeChange">
              <option v-for="driver in driverTypes" :key="driver.type" :value="driver.type">
                {{ driver.label }}
              </option>
            </select>
            <p v-if="selectedDriver?.description" class="field-hint">{{ selectedDriver.description }}</p>
          </div>

          <div class="field">
            <label class="field-label">连接名称 <span class="required">*</span></label>
            <input v-model="form.name" class="input" placeholder="例如：生产库-订单" />
            <p class="field-hint">名称唯一，任务里用它区分目标库</p>
          </div>

          <DynamicField
            v-for="field in fields"
            :key="field.key"
            :field="field"
            :model-value="valueOf(field.key)"
            @update:model-value="(value) => onChange(field.key, value)"
          />

          <div class="field">
            <label class="field-label">分组</label>
            <input v-model="form.groupName" class="input" placeholder="例如：生产 / 测试" />
          </div>

          <div class="field">
            <label class="field-label">是否启用</label>
            <label class="switch-row">
              <input v-model="form.enabled" type="checkbox" />
              <span>{{ form.enabled ? '启用（参与状态监测与任务执行）' : '停用' }}</span>
            </label>
          </div>

          <div class="field field-wide">
            <label class="field-label">备注</label>
            <input v-model="form.remark" class="input" placeholder="可选" />
          </div>
        </div>

        <div v-if="capabilities.transactionalDdl !== undefined" class="capability">
          <span class="badge" :class="capabilities.transactionalDdl ? 'ok' : 'warn'">
            {{ capabilities.transactionalDdl ? '失败可整体回滚' : '不支持失败回滚（逐句提交）' }}
          </span>
          <span class="muted">升级脚本执行失败时的行为取决于该数据库的 DDL 事务能力</span>
        </div>

        <div v-if="testResult" class="test-result" :class="testResult.ok ? 'ok' : 'err'">
          <strong>{{ testResult.ok ? '连接成功' : '连接失败' }}</strong>
          <span>{{ testResult.message }}</span>
          <span v-if="testResult.ok" class="muted">{{ testResult.latencyMs }} ms</span>
        </div>

        <p v-if="error" class="alert err">{{ error }}</p>
        <p v-if="notice" class="alert ok">{{ notice }}</p>
      </div>

      <footer class="drawer-foot">
        <button class="btn" :disabled="testing || saving" @click="testConnection">
          {{ testing ? '测试中…' : '测试连接' }}
        </button>
        <span class="spacer"></span>
        <button class="btn" :disabled="saving" @click="emit('close')">取消</button>
        <button class="btn primary" :disabled="saving" @click="submit">
          {{ saving ? '保存中…' : isEdit ? '保存修改' : '创建连接' }}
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
  width: min(620px, 100%);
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
  min-width: 0;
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
  background: #fff;
  color: var(--text);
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
  line-height: 1.5;
}

.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 5px 0;
  cursor: pointer;
}

.switch-row input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}

.capability {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px dashed var(--border);
  font-size: 12px;
  flex-wrap: wrap;
}

.test-result {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  flex-wrap: wrap;
}

.test-result.ok {
  background: #e7f6ec;
  color: #14532d;
}

.test-result.err {
  background: #fdeaea;
  color: #7f1d1d;
}

.alert {
  margin: 14px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
}

.alert.err {
  background: #fdeaea;
  color: #7f1d1d;
}

.alert.ok {
  background: #e7f6ec;
  color: #14532d;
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
</style>

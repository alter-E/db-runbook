<script setup>
/**
 * 新增连接时的配置快速识别面板。
 * 解析在浏览器本地完成，识别结果通过 apply 事件回填到父表单。
 */
import { ref } from 'vue';
import { parseConnectionConfig } from '../utils/connection-config-parser.js';

const props = defineProps({
  initialOpen: { type: Boolean, default: true },
});
const emit = defineEmits(['apply']);

const open = ref(props.initialOpen);
const input = ref('');
const fileName = ref('');
const parsing = ref(false);
const error = ref('');
const notice = ref('');
const detected = ref(null);
const fileInput = ref(null);

function clearResult() {
  error.value = '';
  notice.value = '';
  detected.value = null;
}

function onInput() {
  clearResult();
  fileName.value = '';
}

function parseAndApply() {
  clearResult();
  parsing.value = true;
  try {
    const parsed = parseConnectionConfig(input.value, { filename: fileName.value });
    detected.value = parsed;
    notice.value = '识别成功，已填入表单；请核对后测试连接。';
    emit('apply', parsed);
  } catch (err) {
    error.value = err.message;
  } finally {
    parsing.value = false;
  }
}

function openFilePicker() {
  fileInput.value?.click();
}

async function onFileChange(event) {
  const file = event.target.files?.[0] ?? null;
  event.target.value = '';
  if (!file) return;
  clearResult();

  if (file.size > 512 * 1024) {
    error.value = '配置文件超过 512 KB，请粘贴需要识别的片段';
    return;
  }

  try {
    input.value = await file.text();
    fileName.value = file.name;
    parseAndApply();
  } catch (err) {
    error.value = `读取文件失败：${err.message}`;
  }
}
</script>

<template>
  <section class="quick-config">
    <button class="quick-head" type="button" :aria-expanded="open" @click="open = !open">
      <span class="quick-mark">识别</span>
      <span class="quick-title">
        <strong>从连接配置快速识别</strong>
        <span class="muted small">支持 obclient / mysql / psql 命令、JDBC URL、YAML</span>
      </span>
      <span class="quick-toggle">{{ open ? '收起' : '展开' }}</span>
    </button>

    <div v-if="open" class="quick-body">
      <textarea
        v-model="input"
        class="quick-input mono"
        spellcheck="false"
        placeholder="粘贴示例：&#10;obclient -h192.0.2.10 -P2883 -uapp_user@tenant#cluster -p'password' -Ac&#10;&#10;或 Spring YAML：&#10;datasource:&#10;  oceanbase:&#10;    url: jdbc:oceanbase://192.0.2.20:2883/appdb?serverTimezone=UTC&#10;    username: app_user@tenant#cluster&#10;    password: your-password"
        @input="onInput"
      ></textarea>

      <input
        ref="fileInput"
        class="file-input"
        type="file"
        accept=".yaml,.yml,.txt,.properties,.conf,.env,application/json,text/plain"
        @change="onFileChange"
      />

      <div class="quick-actions">
        <button class="btn" type="button" @click="openFilePicker">选择 YAML / 文本文件</button>
        <span class="spacer"></span>
        <button class="btn primary" type="button" :disabled="parsing || !input.trim()" @click="parseAndApply">
          {{ parsing ? '识别中…' : '识别并填入' }}
        </button>
      </div>

      <p v-if="fileName" class="muted small file-name">文件：{{ fileName }}</p>
      <p v-if="error" class="quick-alert err">{{ error }}</p>
      <p v-if="notice" class="quick-alert ok">{{ notice }}</p>

      <div v-if="detected" class="detected">
        <span class="badge ok">{{ detected.typeLabel }}</span>
        <span class="mono">{{ detected.host }}:{{ detected.port ?? '-' }}</span>
        <span v-if="detected.database">数据库 {{ detected.database }}</span>
        <span v-if="detected.username" class="ellipsis">用户 {{ detected.username }}</span>
        <span v-if="detected.options?.compatibilityMode" class="chip">
          {{ detected.options.compatibilityMode === 'oracle' ? 'Oracle 模式' : 'MySQL 模式' }}
        </span>
        <span v-if="detected.hasPassword" class="badge warn">已识别密码（不展示）</span>
      </div>

      <p class="privacy-hint">识别仅在本机浏览器内完成，不会为了解析把密码发送到后端。</p>
    </div>
  </section>
</template>

<style scoped>
.quick-config {
  margin-bottom: 16px;
  border: 1px solid #dbe3ef;
  border-radius: 11px;
  background: linear-gradient(135deg, #f8fbff 0%, #fff 70%);
  overflow: hidden;
}

.quick-head {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 13px;
  border: none;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.quick-head:hover {
  background: rgba(37, 99, 235, 0.035);
}

.quick-mark {
  flex: none;
  padding: 2px 7px;
  border-radius: 6px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.08em;
}

.quick-title {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.quick-title strong {
  font-size: 13px;
}

.quick-toggle {
  margin-left: auto;
  flex: none;
  font-size: 11px;
  color: var(--accent);
}

.quick-body {
  padding: 0 13px 13px;
  border-top: 1px solid #e6edf7;
}

.quick-input {
  width: 100%;
  min-height: 150px;
  margin-top: 12px;
  padding: 10px 11px;
  resize: vertical;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  color: var(--text);
  font-size: 12px;
  line-height: 1.6;
  outline: none;
}

.quick-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
}

.file-input {
  display: none;
}

.quick-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 9px;
}

.spacer {
  flex: 1;
}

.file-name {
  margin: 7px 0 0;
}

.quick-alert {
  margin: 9px 0 0;
  padding: 8px 10px;
  border-radius: 7px;
  font-size: 12px;
}

.quick-alert.err {
  background: #fdeaea;
  color: #7f1d1d;
}

.quick-alert.ok {
  background: #e7f6ec;
  color: #14532d;
}

.detected {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin-top: 9px;
  padding: 9px 10px;
  border-radius: 8px;
  background: #f5f8fc;
  font-size: 11px;
  color: var(--text-dim);
}

.chip {
  padding: 2px 7px;
  border-radius: 999px;
  background: #eef2ff;
  color: #3730a3;
}

.ellipsis {
  max-width: 230px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.privacy-hint {
  margin: 8px 0 0;
  font-size: 10px;
  color: var(--text-dim);
}

@media (max-width: 520px) {
  .quick-head {
    align-items: flex-start;
  }

  .quick-actions {
    flex-wrap: wrap;
  }

  .quick-actions .btn {
    width: 100%;
  }

  .spacer {
    display: none;
  }
}
</style>

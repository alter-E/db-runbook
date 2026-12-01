<script setup>
/**
 * 连接配置导入 / 导出。
 *
 * 导出必须走后端接口：普通列表接口里的密码始终是掩码，
 * 只有受本地令牌保护的导出接口能按用户选择输出真实密码。
 */
import { computed, ref } from 'vue';
import api from '../api.js';

const props = defineProps({
  connectionCount: { type: Number, default: 0 },
});
const emit = defineEmits(['close', 'imported']);

const includePasswords = ref(true);
const exporting = ref(false);
const importing = ref(false);
const error = ref('');
const notice = ref('');
const strategy = ref('skip');

const fileInput = ref(null);
const selectedFile = ref(null);
const importFile = ref(null);
const importPreview = ref(null);

const hasConnections = computed(() => props.connectionCount > 0);

function clearMessages() {
  error.value = '';
  notice.value = '';
}

function exportFilename(response) {
  const disposition = response.headers.get('content-disposition') ?? '';
  const utf8 = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (utf8) {
    try {
      return decodeURIComponent(utf8);
    } catch {
      /* fall through */
    }
  }
  const plain = disposition.match(/filename="?([^";]+)"?/i)?.[1];
  if (plain) return plain;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `db-runbook-connections-${stamp}.json`;
}

async function exportConfig() {
  if (!hasConnections.value) {
    error.value = '当前没有可导出的连接';
    return;
  }
  if (
    includePasswords.value &&
    !window.confirm('导出的 JSON 将包含数据库密码明文。请只在可信设备间传输，并妥善保管该文件。继续导出？')
  ) {
    return;
  }

  clearMessages();
  exporting.value = true;
  try {
    const response = await api.exportConnections(includePasswords.value);
    if (!response.ok) {
      let message = `导出失败（HTTP ${response.status}）`;
      try {
        const body = await response.json();
        message = body.error || message;
      } catch {
        /* ignore */
      }
      throw new Error(message);
    }

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = exportFilename(response);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notice.value = `已导出 ${props.connectionCount} 个连接${includePasswords.value ? '（含密码）' : '（不含密码）'}`;
  } catch (err) {
    error.value = err.message;
  } finally {
    exporting.value = false;
  }
}

function openFilePicker() {
  fileInput.value?.click();
}

async function onFileChange(event) {
  const file = event.target.files?.[0] ?? null;
  event.target.value = '';
  if (!file) return;

  clearMessages();
  selectedFile.value = file;
  importFile.value = null;
  importPreview.value = null;

  if (file.size > 2 * 1024 * 1024) {
    error.value = '文件超过 2 MB，无法导入';
    return;
  }

  try {
    const parsed = JSON.parse(await file.text());
    if (parsed?.format !== 'db-runbook.connections') {
      throw new Error('不是 DB-Runbook 连接配置文件');
    }
    if (Number(parsed?.formatVersion) !== 1) {
      throw new Error(`不支持的文件版本：${parsed?.formatVersion ?? '缺失'}`);
    }
    if (!Array.isArray(parsed?.connections) || parsed.connections.length === 0) {
      throw new Error('文件中没有连接配置');
    }

    importFile.value = parsed;
    importPreview.value = {
      count: parsed.connections.length,
      appVersion: parsed.appVersion || '未知',
      exportedAt: parsed.exportedAt || '',
      passwordIncluded:
        parsed.passwordIncluded === true || parsed.connections.some((item) => item.password !== undefined),
    };
  } catch (err) {
    error.value = `读取失败：${err.message}`;
  }
}

async function importConfig() {
  if (!importFile.value) {
    error.value = '请先选择有效的连接配置文件';
    return;
  }

  clearMessages();
  importing.value = true;
  try {
    const body = await api.importConnections({
      data: importFile.value,
      strategy: strategy.value,
    });
    const summary = body.summary;
    const parts = [
      `新增 ${summary.created}`,
      summary.updated ? `覆盖 ${summary.updated}` : '',
      summary.skipped ? `跳过 ${summary.skipped}` : '',
      summary.renamed ? `重命名 ${summary.renamed}` : '',
    ].filter(Boolean);
    notice.value = `导入完成：${parts.join('，')}。导入连接的运行状态已重置，请按需测试。`;
    emit('imported', summary);
  } catch (err) {
    error.value = err.message;
  } finally {
    importing.value = false;
  }
}
</script>

<template>
  <div class="transfer-mask" @click.self="emit('close')">
    <section class="transfer-dialog" role="dialog" aria-modal="true" aria-label="导入导出连接配置">
      <header class="transfer-head">
        <div>
          <h2>导入 / 导出连接配置</h2>
          <p class="muted">用于备份连接配置，或迁移到另一台运行 DB-Runbook 的机器。</p>
        </div>
        <button class="icon-btn" title="关闭" @click="emit('close')">✕</button>
      </header>

      <div class="transfer-body">
        <p v-if="error" class="alert err">{{ error }}</p>
        <p v-if="notice" class="alert ok">{{ notice }}</p>

        <div class="transfer-grid">
          <section class="transfer-panel">
            <div class="panel-title">
              <span class="step-no">01</span>
              <div>
                <h3>导出配置</h3>
                <p class="muted">把一个或多个连接保存为 JSON 文件。</p>
              </div>
            </div>

            <label class="password-option">
              <input v-model="includePasswords" type="checkbox" />
              <span>包含数据库密码（便于直接迁移）</span>
            </label>
            <p class="hint" :class="{ danger: includePasswords }">
              {{
                includePasswords
                  ? '密码会以明文写入 JSON，请勿通过聊天、邮件或公共网盘传输。'
                  : '不包含密码；导入后需要逐个编辑连接并补填密码。'
              }}
            </p>

            <button class="btn primary wide" :disabled="exporting || !hasConnections" @click="exportConfig">
              {{ exporting ? '正在导出…' : `导出 ${connectionCount} 个连接` }}
            </button>
            <p v-if="!hasConnections" class="hint">当前没有可导出的连接。</p>
          </section>

          <section class="transfer-panel">
            <div class="panel-title">
              <span class="step-no">02</span>
              <div>
                <h3>导入配置</h3>
                <p class="muted">选择由 DB-Runbook 导出的 JSON 文件。</p>
              </div>
            </div>

            <input
              ref="fileInput"
              class="file-input"
              type="file"
              accept="application/json,.json"
              @change="onFileChange"
            />
            <button class="file-picker" type="button" @click="openFilePicker">
              <span>{{ selectedFile?.name || '选择连接配置文件' }}</span>
              <span class="muted small">{{ selectedFile ? '重新选择' : '.json' }}</span>
            </button>

            <div v-if="importPreview" class="preview">
              <span><strong>{{ importPreview.count }}</strong> 个连接</span>
              <span>来源版本 v{{ importPreview.appVersion }}</span>
              <span :class="importPreview.passwordIncluded ? 'danger' : 'muted'">
                {{ importPreview.passwordIncluded ? '包含密码' : '不含密码' }}
              </span>
            </div>

            <label class="strategy-label">同名连接处理</label>
            <select v-model="strategy" class="input">
              <option value="skip">跳过：保留本机已有配置</option>
              <option value="overwrite">覆盖：用导入文件更新已有配置</option>
              <option value="rename">重命名：保留两者，新连接追加“（导入）”</option>
            </select>

            <button class="btn primary wide" :disabled="importing || !importFile" @click="importConfig">
              {{ importing ? '正在导入…' : '开始导入' }}
            </button>
            <p class="hint">导入成功后状态会重置为「未检测」，不会自动执行任何任务。</p>
          </section>
        </div>
      </div>

      <footer class="transfer-foot">
        <span class="muted small">文件仅在本机生成和处理，不会上传到外部服务。</span>
        <button class="btn" @click="emit('close')">关闭</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.transfer-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: 22px;
  background: rgba(15, 23, 42, 0.42);
}

.transfer-dialog {
  width: min(780px, 100%);
  max-height: min(760px, 92vh);
  display: flex;
  flex-direction: column;
  background: #fff;
  border-radius: 14px;
  box-shadow: 0 24px 70px rgba(15, 23, 42, 0.24);
  overflow: hidden;
}

.transfer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 22px 16px;
  border-bottom: 1px solid var(--border);
}

.transfer-head h2 {
  margin: 0;
  font-size: 18px;
}

.transfer-head p {
  margin: 3px 0 0;
  font-size: 12px;
}

.transfer-body {
  padding: 18px 22px 22px;
  overflow-y: auto;
}

.transfer-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.transfer-panel {
  display: flex;
  flex-direction: column;
  gap: 11px;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: linear-gradient(180deg, #fff 0%, #fbfcfd 100%);
}

.panel-title {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.panel-title h3 {
  margin: 0;
  font-size: 14px;
}

.panel-title p {
  margin: 1px 0 0;
  font-size: 11px;
}

.step-no {
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: 9px;
  background: #eef2ff;
  color: #3730a3;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.password-option {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  cursor: pointer;
}

.password-option input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
}

.hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-dim);
}

.hint.danger,
.danger {
  color: #b45309;
}

.wide {
  width: 100%;
  margin-top: auto;
}

.file-input {
  display: none;
}

.file-picker {
  width: 100%;
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 12px;
  border: 1px dashed #c7ccd5;
  border-radius: 9px;
  background: #fff;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.file-picker:hover {
  border-color: var(--accent);
  background: #f8faff;
}

.preview {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  padding: 9px 10px;
  border-radius: 8px;
  background: #f4f6f9;
  font-size: 11px;
  color: var(--text-dim);
}

.strategy-label {
  font-size: 12px;
  color: var(--text-dim);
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

.transfer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 13px 22px;
  border-top: 1px solid var(--border);
  background: #fcfcfd;
}

.alert {
  margin: 0 0 12px;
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

@media (max-width: 700px) {
  .transfer-mask {
    padding: 0;
    align-items: end;
  }

  .transfer-dialog {
    max-height: 94vh;
    border-radius: 14px 14px 0 0;
  }

  .transfer-grid {
    grid-template-columns: 1fr;
  }

  .transfer-head,
  .transfer-body,
  .transfer-foot {
    padding-left: 16px;
    padding-right: 16px;
  }

  .transfer-foot {
    align-items: flex-start;
  }
}
</style>

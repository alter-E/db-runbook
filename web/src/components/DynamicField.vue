<script setup>
/**
 * 按驱动声明的字段元数据渲染表单项。
 * 支持类型：text / number / password / select / switch / textarea
 * 值通过 modelValue 双向绑定，使用点号路径写入（如 options.compatibilityMode）。
 */
const props = defineProps({
  field: { type: Object, required: true },
  modelValue: { type: [String, Number, Boolean, null], default: '' },
  disabled: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue']);

function onInput(event) {
  const target = event.target;
  emit('update:modelValue', target.type === 'number' ? target.value : target.value);
}

function onSelect(event) {
  emit('update:modelValue', event.target.value);
}

function onSwitch(event) {
  emit('update:modelValue', event.target.checked);
}
</script>

<template>
  <div class="field" :class="{ 'field-wide': field.width === 12 }">
    <label class="field-label">
      {{ field.label }}
      <span v-if="field.required" class="required">*</span>
    </label>

    <select
      v-if="field.type === 'select'"
      class="input"
      :value="modelValue ?? field.default ?? ''"
      :disabled="disabled"
      @change="onSelect"
    >
      <option v-for="option in field.options" :key="option.value" :value="option.value">
        {{ option.label }}
      </option>
    </select>

    <label v-else-if="field.type === 'switch'" class="switch-row">
      <input
        type="checkbox"
        :checked="modelValue === true"
        :disabled="disabled"
        @change="onSwitch"
      />
      <span>{{ modelValue === true ? '已启用' : '未启用' }}</span>
    </label>

    <textarea
      v-else-if="field.type === 'textarea'"
      class="input"
      rows="3"
      :value="modelValue ?? ''"
      :placeholder="field.placeholder"
      :disabled="disabled"
      @input="onInput"
    ></textarea>

    <input
      v-else
      class="input"
      :type="field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'"
      :value="modelValue ?? ''"
      :placeholder="field.placeholder || field.default || ''"
      :disabled="disabled"
      @input="onInput"
    />

    <p v-if="field.hint" class="field-hint">{{ field.hint }}</p>
  </div>
</template>

<style scoped>
.field {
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
  margin-left: 2px;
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

.input:disabled {
  background: #f9fafb;
  color: var(--text-dim);
}

.switch-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 0;
  font-size: 13px;
  cursor: pointer;
}

.switch-row input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
  cursor: pointer;
}

.field-hint {
  margin: 0;
  font-size: 11px;
  color: var(--text-dim);
  line-height: 1.5;
}
</style>

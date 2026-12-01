/**
 * 驱动适配层契约。
 *
 * 新增一种数据库 = 新增一个 xx.js 文件并在 drivers/index.js 注册，不需要改动其他代码。
 * 所有驱动都实现同一组方法，上层（连接管理、状态监测、任务引擎）只依赖本契约。
 */

/**
 * @typedef {object} FieldOption
 * @property {string} value
 * @property {string} label
 * @property {string} [description]
 *
 * @typedef {object} DriverField
 * @property {string} key            存储字段名（host / port / username / password / database / options.xxx）
 * @property {string} label          中文标签
 * @property {'text'|'password'|'number'|'select'|'switch'|'textarea'} [type]
 * @property {boolean} [required]
 * @property {string} [placeholder]
 * @property {string} [hint]         表单下方的说明文字
 * @property {string} [default]
 * @property {FieldOption[]} [options]
 * @property {string} [showWhen]     条件显示表达式，如 "compatibilityMode=oracle"
 * @property {number} [width]        表单栅格宽度（12 为整行）
 */

/** 密码字段被读取时返回的占位符（避免明文出网） */
export const SECRET_MASK = '••••••••';

/** 掩码替换时的判断：任一形式都视为"未修改密码" */
export const MASK_VALUES = new Set([SECRET_MASK, '******', '********']);

export const isMasked = (value) => typeof value === 'string' && MASK_VALUES.has(value);

/**
 * 从连接配置中读取值，支持 "options.foo" 形式的点号路径。
 * 表单提交的是扁平结构（host/port/... + options 子对象），这里统一取值方式。
 */
export function pickConfigValue(config, keyPath) {
  const parts = String(keyPath).split('.');
  let cursor = config;
  for (const part of parts) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

/** 按点号路径写入值，自动创建中间对象 */
export function setConfigValue(target, keyPath, value) {
  const parts = String(keyPath).split('.');
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (typeof cursor[part] !== 'object' || cursor[part] === null) cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = value;
  return target;
}

/**
 * 判断 showWhen 表达式。
 * 表达式左边是**字段 key**（与 fields 里声明的一致，含 options. 前缀），
 * 因此这里直接用 pickConfigValue 取值，不能再走一次 resolve。
 * 例："options.compatibilityMode=oracle"
 */
export function testShowWhen(expr, config) {
  if (!expr) return true;
  const match = String(expr).match(/^([\w.]+)\s*(=|!=)\s*(.+)$/);
  if (!match) return true;
  const [, key, operator, expected] = match;
  const actual = String(pickConfigValue(config, key) ?? '');
  return operator === '=' ? actual === expected : actual !== expected;
}

/**
 * 按当前连接配置解析出应当展示的字段列表。
 * 支持三种动态能力（OceanBase 兼容模式切换会全部用到）：
 *   - hint：函数时按配置动态生成提示文字
 *   - showWhen：条件显示
 *   - value：按配置动态给出默认值（仅在该字段当前没有值时生效）
 */
export function resolveFields(driver, config = {}) {
  const helpers = { pick: pickConfigValue, resolve: pickConfigValue };
  const result = [];

  for (const field of driver.fields ?? []) {
    if (field.showWhen && !testShowWhen(field.showWhen, config)) continue;

    const resolved = { ...field };
    if (typeof field.hint === 'function') {
      try {
        resolved.hint = field.hint(config, helpers);
      } catch {
        resolved.hint = undefined;
      }
    }
    if (typeof field.value === 'function') {
      const current = pickConfigValue(config, field.key);
      // 字段变换默认值：前端在用户切换相关选项时也会重新应用（见 dynamicDefault 标记）
      resolved.dynamicDefault = true;
      try {
        resolved.default = field.value(config, helpers);
      } catch {
        /* 保持原样 */
      }
      resolved.current = current ?? null;
    }
    result.push(resolved);
  }

  const patcher = driver.patchFields;
  return typeof patcher === 'function'
    ? result.map((field) => ({ ...field, ...(patcher(field, config) ?? {}) }))
    : result;
}

/**
 * 统一的健康检查结果。
 * @param {object} patch
 * @returns {{ok: boolean, serverVersion?: string|null, latencyMs: number, message: string, extra?: object}}
 */
export function healthResult(patch) {
  return {
    ok: false,
    serverVersion: null,
    latencyMs: 0,
    message: '',
    extra: {},
    ...patch,
  };
}

/**
 * 归一化的语句执行结果。
 * @param {object} patch
 * @returns {{rowsAffected: number|null, raw: unknown, durationMs: number, warnings: string[], notices: string[]}}
 */
export function statementResult(patch = {}) {
  return {
    rowsAffected: null,
    raw: null,
    durationMs: 0,
    warnings: [],
    notices: [],
    ...patch,
  };
}

/** 驱动声明的能力，供上层决定行为（例如是否支持事务、是否支持列出库名） */
export const DEFAULT_CAPABILITIES = {
  transactionalDdl: false,
  supportsMultipleStatements: false,
  canListDatabases: false,
  statementKind: 'sql',
};

export default {
  SECRET_MASK,
  isMasked,
  pickConfigValue,
  setConfigValue,
  healthResult,
  statementResult,
  resolveFields,
};

/**
 * OceanBase 驱动（双兼容模式）。
 *
 * OceanBase 对外提供两种协议，连接方式与默认端口都不同：
 *   - MySQL 模式（默认）：端口 2881，用户名形如 user@tenant 或 user@tenant#cluster
 *   - Oracle 模式      ：端口 2883，用户名形如 user@tenant#cluster，服务名同用户名
 *
 * 实现策略：MySQL 模式直接复用 mysql2 连接层；Oracle 模式复用 oracledb（thin 模式，
 * 无需安装 Oracle Instant Client）。两种模式的差异只体现在"连接建立方式"上，
 * 建立之后统一暴露同一套接口给上层。
 */
import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';
import mysqlDriver from './mysql.js';

const MODE_MYSQL = 'mysql';
const MODE_ORACLE = 'oracle';

const meta = {
  type: 'oceanbase',
  label: 'OceanBase',
  description: 'OceanBase 分布式数据库，支持 MySQL / Oracle 两种兼容模式',
  defaultPort: 2881,
  /** 注意：实际切分方言取决于兼容模式，由执行引擎 resolveExecutionProfile 决定 */
  dialect: 'mysql',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: true, canListDatabases: true },
  fields: [
    {
      key: 'options.compatibilityMode',
      label: '兼容模式',
      type: 'select',
      required: true,
      width: 12,
      default: MODE_MYSQL,
      options: [
        { value: MODE_MYSQL, label: 'MySQL 模式（端口 2881）', description: '租户使用 MySQL 协议' },
        { value: MODE_ORACLE, label: 'Oracle 模式（端口 2883）', description: '租户使用 Oracle 协议' },
      ],
      hint: '必须与租户实际的兼容模式一致，否则会连接失败或行为异常',
    },
    { key: 'host', label: '主机', type: 'text', required: true, width: 8, placeholder: '127.0.0.1' },
    {
      key: 'port',
      label: '端口',
      type: 'number',
      width: 4,
      // 两种兼容模式端口不同；由前端在用户切换模式时跟随更新（dynamicDefault 标记）
      value: (config, { pick }) => {
        const mode = pick(config, 'options.compatibilityMode') === MODE_ORACLE ? MODE_ORACLE : MODE_MYSQL;
        const target = mode === MODE_ORACLE ? '2883' : '2881';
        const current = String(pick(config, 'port') ?? '');
        // 用户手填过的端口不覆盖；只有空值或另一个模式的默认端口才跟随切换
        return current === '' || current === '2881' || current === '2883' ? target : current;
      },
    },
    {
      key: 'username',
      label: '用户名',
      type: 'text',
      required: true,
      width: 6,
      placeholder: 'root@sys',
      hint: (config, { resolve }) =>
        resolve(config, 'options.compatibilityMode') === MODE_ORACLE
          ? '格式：用户名@租户名#集群名，例如 app_user@obtenant#obcluster'
          : '格式：用户名@租户名，例如 root@sys 或 app_user@obtenant',
    },
    { key: 'password', label: '密码', type: 'password', width: 6 },
    {
      key: 'database',
      label: '数据库名',
      type: 'text',
      width: 6,
      hint: (config, { resolve }) =>
        resolve(config, 'options.compatibilityMode') === MODE_ORACLE ? 'Oracle 模式下为 Schema 名，可留空' : '可留空',
    },
    {
      key: 'options.serviceName',
      label: '服务名 (Service Name)',
      type: 'text',
      width: 6,
      showWhen: 'options.compatibilityMode=oracle',
      placeholder: '与用户名相同，例如 app_user@obtenant#obcluster',
      hint: '留空则自动使用用户名作为服务名',
    },
    {
      key: 'options.asSysDba',
      label: '以 SYSDBA 连接',
      type: 'switch',
      width: 6,
      showWhen: 'options.compatibilityMode=oracle',
    },
    {
      key: 'options.clusterName',
      label: '集群名',
      type: 'text',
      width: 6,
      showWhen: 'options.compatibilityMode=mysql',
      hint: '仅在用户名未包含 #集群名 时需要填写，主要用于状态展示',
    },
    {
      key: 'options.ssl',
      label: '启用 SSL',
      type: 'switch',
      width: 6,
      showWhen: 'options.compatibilityMode=mysql',
    },
  ],
};

/** 租户信息从用户名里解析出来，便于前端核实"连的是哪个租户" */
export function parseObUser(config) {
  const raw = String(pickConfigValue(config, 'username') ?? '').trim();
  const [user, rest = ''] = raw.split('@');
  const [tenant = '', cluster = ''] = rest.split('#');
  return { user, tenant, cluster: cluster || String(pickConfigValue(config, 'options.clusterName') ?? '') };
}

export function obMode(config) {
  return String(pickConfigValue(config, 'options.compatibilityMode') ?? MODE_MYSQL) === MODE_ORACLE
    ? MODE_ORACLE
    : MODE_MYSQL;
}

/**
 * MySQL 模式：把配置转换为 mysql2 参数。
 * 必需 mysql2 而非 oracledb；用户名里的 @租户 原样传给服务端（OceanBase 依赖它路由到租户）。
 */
function buildMysqlModeConfig(config) {
  const mode = { ...config, options: { ...(config.options ?? {}) } };
  delete mode.options.compatibilityMode;
  // OceanBase 默认端口 2881
  if (!pickConfigValue(mode, 'port')) mode.port = 2881;
  return mode;
}

/** 建立 OceanBase 连接（按兼容模式分派） */
async function connect(config) {
  return obMode(config) === MODE_ORACLE ? connectOracle(config) : connectMysqlMode(config);

  async function connectMysqlMode(cfg) {
    const inner = await mysqlDriver.connect(buildMysqlModeConfig(cfg));
    const { tenant, cluster, user } = parseObUser(cfg);
    const modeLabel = 'MySQL 模式';

    return {
      ...inner,
      driver: 'oceanbase',
      async ping() {
        const started = Date.now();
        const details = { mode: modeLabel, user, tenant, cluster: cluster || null };
        try {
          const rows = await inner.query('SELECT ob_version() AS v, DATABASE() AS db, @@version AS ver');
          const row = rows.rows?.[0] ?? {};
          details.version = row.v ?? null;
          details.compatibilityMode = 'mysql';
          details.database = row.db ?? null;
          details.serverVersion = row.ver ?? null;
        } catch {
          const rows = await inner.query('SELECT VERSION() AS v, DATABASE() AS db');
          const row = rows.rows?.[0] ?? {};
          details.version = row.v ?? null;
          details.database = row.db ?? null;
        }
        return { latencyMs: Date.now() - started, details };
      },
      async getVersion() {
        try {
          const rows = await inner.query('SELECT ob_version() AS v');
          return rows.rows?.[0]?.v ?? null;
        } catch {
          const rows = await inner.query('SELECT VERSION() AS v');
          return rows.rows?.[0]?.v ?? null;
        }
      },
      async getDatabases() {
        try {
          return await inner.getDatabases();
        } catch (err) {
          return { supported: false, reason: err.message };
        }
      },
      async execute(sql) {
        return inner.execute(sql);
      },
      async query(sql) {
        return inner.query(sql);
      },
      async close() {
        return inner.close();
      },
    };
  }

  async function connectOracle(cfg) {
    const oracledb = await import('oracledb');
    oracledb.default.outFormat = oracledb.default.OUT_FORMAT_OBJECT;
    oracledb.default.fetchAsString = [oracledb.default.CLOB, oracledb.default.NUMBER];

    const host = String(pickConfigValue(cfg, 'host') ?? '127.0.0.1');
    const port = Number(pickConfigValue(cfg, 'port')) || 2883;
    const { user, tenant, cluster } = parseObUser(cfg);
    // OceanBase Oracle 模式的服务名通常就是登录用户串本身（用户名@租户#集群）
    const serviceName =
      String(pickConfigValue(cfg, 'options.serviceName') ?? '').trim() ||
      [user, tenant && `@${tenant}`, cluster && `#${cluster}`].filter(Boolean).join('');
    const connectString = `${host}:${port}/${serviceName}`;

    let connection;
    try {
      connection = await oracledb.default.getConnection({
        user: String(pickConfigValue(cfg, 'username') ?? ''),
        password: String(pickConfigValue(cfg, 'password') ?? ''),
        connectString,
        ...(pickConfigValue(cfg, 'options.asSysDba') === true
          ? { privilege: oracledb.default.SYSDBA }
          : {}),
      });
    } catch (err) {
      throw new Error(translateOracleError(err, { host, port, serviceName }));
    }

    const modeLabel = 'Oracle 模式';
    const schema = pickConfigValue(cfg, 'database') || undefined;

    if (schema) {
      try {
        await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${schema}`);
      } catch {
        /* schema 不存在时不影响连接本身，报错会体现在后续语句上 */
      }
    }

    return {
      driver: 'oceanbase',
      async ping() {
        const started = Date.now();
        const details = { mode: modeLabel, user, tenant, cluster: cluster || null, schema: schema ?? null };

        // OceanBase Oracle 模式提供 ob_version()，标准 Oracle 没有
        try {
          const result = await connection.execute('SELECT ob_version() AS v FROM dual');
          details.version = result.rows?.[0]?.V ?? result.rows?.[0]?.v ?? null;
        } catch {
          /* 继续尝试标准方式 */
        }
        try {
          const result = await connection.execute(
            `SELECT banner AS v FROM v$version WHERE ROWNUM = 1`,
          );
          details.banner = result.rows?.[0]?.V ?? result.rows?.[0]?.v ?? null;
        } catch {
          /* 权限不足时忽略 */
        }
        if (!details.version && !details.banner) {
          const result = await connection.execute('SELECT 1 AS v FROM dual');
          details.version = result.rows?.length ? `Oracle 兼容模式（${serviceName}）` : null;
        }
        return { latencyMs: Date.now() - started, details };
      },
      async getVersion() {
        try {
          const result = await connection.execute('SELECT ob_version() AS v FROM dual');
          return result.rows?.[0]?.V ?? result.rows?.[0]?.v ?? null;
        } catch {
          return null;
        }
      },
      async getDatabases() {
        const result = await connection.execute(
          `SELECT username AS name FROM all_users WHERE common = 'NO' OR common IS NULL ORDER BY username`,
        );
        return { supported: true, databases: (result.rows ?? []).map((r) => r.NAME ?? r.name) };
      },
      async execute(sql) {
        const started = Date.now();
        try {
          const result = await connection.execute(sql, [], { autoCommit: true });
          return statementResult({
            rowsAffected: typeof result.rowsAffected === 'number' ? result.rowsAffected : null,
            raw: { rowsAffected: result.rowsAffected, warnings: result.warning },
            durationMs: Date.now() - started,
          });
        } catch (err) {
          throw new Error(translateOracleError(err, { host, port, serviceName }));
        }
      },
      async query(sql) {
        const started = Date.now();
        const result = await connection.execute(sql);
        const rows = result.rows ?? [];
        return {
          rows,
          columns: result.metaData?.map((m) => m.name) ?? (rows.length > 0 ? Object.keys(rows[0]) : []),
          durationMs: Date.now() - started,
        };
      },
      async close() {
        await connection.close().catch(() => {});
      },
    };
  }
}

export function translateOracleError(err, { host, port, serviceName } = {}) {
  const message = err?.message || String(err);
  const code = err?.code || err?.errorNum || '';

  if (/NJS-503|connection request timed out|NJS-040/i.test(message)) {
    return `连接 ${host}:${port} 超时（网络不通、端口不对或租户不可用）`;
  }
  if (/NJS-511|ECONNREFUSED/i.test(message)) return `无法连接 ${host}:${port}：目标端口拒绝连接`;
  if (/ORA-01017|invalid username\/password|NJS-510/i.test(message)) {
    return `认证失败：用户名或密码错误，或租户名/服务名不正确（ORA-01017）`;
  }
  if (/ORA-12514|NJS-518/i.test(message)) {
    return `服务名不存在：${serviceName}（OceanBase Oracle 模式下服务名通常是 用户名@租户名#集群名）`;
  }
  if (/ORA-00942/.test(message)) return `表或视图不存在：${message}（可能是权限不足或 Schema 不对）`;
  if (/ORA-00933/.test(message)) return `SQL 语法与 Oracle 模式不匹配：${message}`;
  if (code) return `[${code}] ${message}`;
  return message;
}

const driver = {
  ...meta,

  connect,
  // 暴露给上层：OceanBase 的 MySQL 模式沿用 mysql 的事务语义，Oracle 模式支持事务 DDL
  capabilitiesFor(config) {
    return obMode(config) === MODE_ORACLE
      ? { ...meta.capabilities, transactionalDdl: true }
      : { ...meta.capabilities, transactionalDdl: false };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await connect(config);
      const { latencyMs, details } = await connection.ping();
      const parts = [
        `OceanBase ${details.mode}`,
        details.version ? `版本 ${details.version}` : null,
        details.tenant ? `租户 ${details.tenant}` : null,
        details.cluster ? `集群 ${details.cluster}` : null,
      ].filter(Boolean);
      return healthResult({
        ok: true,
        serverVersion: details.version ?? details.banner ?? null,
        latencyMs,
        message: parts.join(' · '),
        extra: details,
      });
    } catch (err) {
      return healthResult({ ok: false, message: err.message });
    } finally {
      await connection?.close().catch(() => {});
    }
  },
};

export { meta as oceanbaseMeta, MODE_MYSQL, MODE_ORACLE };
export default driver;

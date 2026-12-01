/**
 * PostgreSQL 驱动（pg）。
 *
 * 优势：DDL 支持事务，升级脚本可以整体包在一个事务里，失败即整体回滚。
 */
import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';

const meta = {
  type: 'postgres',
  label: 'PostgreSQL',
  description: 'PostgreSQL / 兼容协议数据库（DDL 支持事务）',
  defaultPort: 5432,
  /** 切分方言：执行引擎据此选择语句切分规则（见 core/sql-splitter.js） */
  dialect: 'postgres',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: true, canListDatabases: true },
  fields: [
    { key: 'host', label: '主机', type: 'text', required: true, width: 8, placeholder: '127.0.0.1' },
    { key: 'port', label: '端口', type: 'number', width: 4, default: '5432' },
    { key: 'username', label: '用户名', type: 'text', required: true, width: 6, placeholder: 'postgres' },
    { key: 'password', label: '密码', type: 'password', width: 6 },
    { key: 'database', label: '数据库名', type: 'text', width: 6, placeholder: 'postgres' },
    { key: 'options.schema', label: 'Schema', type: 'text', width: 6, placeholder: 'public', hint: '留空则使用 search_path 默认值' },
    { key: 'options.ssl', label: '启用 SSL', type: 'switch', width: 6, hint: '内网自签证书场景下不校验证书链' },
    {
      key: 'options.statementTimeoutMs',
      label: '语句超时(ms)',
      type: 'number',
      width: 6,
      default: '0',
      hint: '0 表示不限制；大批量升级脚本建议设置以兜底',
    },
  ],
};

const toInt = (value, fallback = 0) => {
  const num = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(num) ? num : fallback;
};

export function buildPgConfig(config) {
  const statementTimeout = toInt(pickConfigValue(config, 'options.statementTimeoutMs'), 0);
  const schema = String(pickConfigValue(config, 'options.schema') ?? '').trim();

  const clientConfig = {
    host: String(pickConfigValue(config, 'host') ?? '127.0.0.1'),
    port: toInt(pickConfigValue(config, 'port'), 5432),
    user: String(pickConfigValue(config, 'username') ?? ''),
    password: pickConfigValue(config, 'password') ?? undefined,
    database: pickConfigValue(config, 'database') || undefined,
    connectionTimeoutMillis: 8000,
    application_name: 'db-runbook',
  };

  if (pickConfigValue(config, 'options.ssl') === true) {
    clientConfig.ssl = { rejectUnauthorized: false };
  }
  if (statementTimeout > 0) {
    clientConfig.statement_timeout = statementTimeout;
  }
  if (schema) {
    clientConfig.options = `-c search_path=${schema}`;
  }
  return clientConfig;
}

export function translatePgError(err, config) {
  const code = err?.code || '';
  const host = pickConfigValue(config, 'host');
  const port = toInt(pickConfigValue(config, 'port'), 5432);

  const byNetwork = {
    ECONNREFUSED: `无法连接 ${host}:${port}：目标端口拒绝连接（服务未启动或端口不对）`,
    ETIMEDOUT: `连接 ${host}:${port} 超时（网络不通或被防火墙拦截）`,
    ENOTFOUND: `主机名无法解析：${host}`,
    EHOSTUNREACH: `主机不可达：${host}`,
  };
  if (byNetwork[code]) return byNetwork[code];

  const byPgCode = {
    '28P01': '认证失败：用户名或密码错误',
    '3D000': `数据库不存在：${pickConfigValue(config, 'database')}`,
    '28000': '认证失败：该主机/用户不被允许连接（检查 pg_hba.conf）',
    '57014': '语句执行超时（statement_timeout）',
    '42501': '权限不足，无法执行该语句',
  };
  if (byPgCode[code]) return `${byPgCode[code]}（${err.message}）`;

  return err?.message || String(err);
}

const driver = {
  ...meta,

  async connect(config) {
    const pg = await import('pg');
    const client = new pg.default.Client(buildPgConfig(config));

    try {
      await client.connect();
    } catch (err) {
      await client.end().catch(() => {});
      throw new Error(translatePgError(err, config));
    }

    const notices = [];
    client.on('notice', (n) => notices.push(n?.message ?? String(n)));

    return {
      driver: 'postgres',
      async ping() {
        const started = Date.now();
        const result = await client.query(
          'SELECT version() AS version, current_database() AS db, current_user AS usr, current_schema() AS schema',
        );
        const row = result.rows[0] ?? {};
        return {
          latencyMs: Date.now() - started,
          details: {
            version: String(row.version ?? '').split(' ').slice(0, 2).join(' '),
            fullVersion: row.version,
            database: row.db,
            user: row.usr,
            schema: row.schema,
          },
        };
      },
      async getVersion() {
        const result = await client.query('SHOW server_version');
        return result.rows[0]?.server_version ?? null;
      },
      async getDatabases() {
        const result = await client.query(
          `SELECT datname AS name FROM pg_database
            WHERE datistemplate = false AND datallowconn = true
            ORDER BY datname`,
        );
        return { supported: true, databases: result.rows.map((r) => r.name) };
      },
      async execute(sql) {
        const started = Date.now();
        try {
          const result = await client.query(sql);
          const results = Array.isArray(result) ? result : [result];
          const last = results.at(-1) ?? {};
          return statementResult({
            rowsAffected: typeof last.rowCount === 'number' ? last.rowCount : null,
            raw: { command: last.command, rowCount: last.rowCount },
            durationMs: Date.now() - started,
            notices: notices.splice(0),
          });
        } catch (err) {
          throw new Error(translatePgError(err, config));
        }
      },
      async query(sql) {
        const started = Date.now();
        const result = await client.query(sql);
        return {
          rows: result.rows ?? [],
          columns: result.fields?.map((f) => f.name) ?? [],
          durationMs: Date.now() - started,
        };
      },
      async close() {
        await client.end().catch(() => {});
      },
    };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await driver.connect(config);
      const { latencyMs, details } = await connection.ping();
      const parts = [details.version, details.database && `库 ${details.database}`, details.user && `用户 ${details.user}`]
        .filter(Boolean)
        .join(' · ');
      return healthResult({
        ok: true,
        serverVersion: details.fullVersion ?? details.version ?? null,
        latencyMs,
        message: parts || '连接成功',
        extra: details,
      });
    } catch (err) {
      return healthResult({ ok: false, message: err.message });
    } finally {
      await connection?.close().catch(() => {});
    }
  },
};

export { meta as postgresMeta };
export default driver;

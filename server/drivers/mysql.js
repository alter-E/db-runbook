/**
 * MySQL / MariaDB 驱动（mysql2）。
 *
 * 关键差异：MySQL 的 DDL 会隐式提交，无法整体回滚，
 * 因此任务引擎在失败时的策略是"立即停止 + 记录已完成语句边界"，而不是回滚。
 */
import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';

const meta = {
  type: 'mysql',
  label: 'MySQL / MariaDB',
  description: 'MySQL 协议数据库',
  defaultPort: 3306,
  dialect: 'mysql',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: false, canListDatabases: true },
  fields: [
    { key: 'host', label: '主机', type: 'text', required: true, width: 8, placeholder: '127.0.0.1' },
    { key: 'port', label: '端口', type: 'number', width: 4, default: '3306' },
    { key: 'username', label: '用户名', type: 'text', required: true, width: 6, placeholder: 'root' },
    { key: 'password', label: '密码', type: 'password', width: 6 },
    { key: 'database', label: '数据库名', type: 'text', width: 6, placeholder: 'app_db', hint: '升级脚本默认在该库执行' },
    { key: 'options.charset', label: '字符集', type: 'text', width: 6, default: 'utf8mb4' },
    {
      key: 'options.ssl',
      label: '启用 SSL',
      type: 'switch',
      width: 6,
      hint: '内网自签证书场景下不校验证书链',
    },
    { key: 'options.timezone', label: '时区', type: 'text', width: 6, placeholder: 'local' },
  ],
};

export function buildMysqlOptions(config) {
  const options = {
    host: String(pickConfigValue(config, 'host') ?? '127.0.0.1'),
    port: Number(pickConfigValue(config, 'port')) || 3306,
    user: String(pickConfigValue(config, 'username') ?? ''),
    password: pickConfigValue(config, 'password') ?? undefined,
    database: pickConfigValue(config, 'database') || undefined,
    charset: pickConfigValue(config, 'options.charset') || 'utf8mb4',
    timezone: pickConfigValue(config, 'options.timezone') || 'local',
    connectTimeout: 8000,
    // 允许一个连接里放多条语句由我们自己切分控制，这里保持关闭更安全
    multipleStatements: false,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: false,
    decimalNumbers: false,
  };

  if (pickConfigValue(config, 'options.ssl') === true) {
    options.ssl = { rejectUnauthorized: false };
  }
  return options;
}

/** MySQL 错误信息中文化，便于前端直接展示 */
export function translateMysqlError(err, config) {
  const code = err?.code || '';
  const host = pickConfigValue(config, 'host');
  const port = Number(pickConfigValue(config, 'port')) || 3306;
  switch (code) {
    case 'ECONNREFUSED':
      return `无法连接 ${host}:${port}：目标端口拒绝连接（服务未启动或端口不对）`;
    case 'ETIMEDOUT':
    case 'PROTOCOL_SEQUENCE_TIMEOUT':
      return `连接 ${host}:${port} 超时（网络不通或被防火墙拦截）`;
    case 'ER_ACCESS_DENIED_ERROR':
      return `认证失败：用户名或密码错误（${err.message}）`;
    case 'ER_BAD_DB_ERROR':
      return `数据库不存在：${pickConfigValue(config, 'database')}`;
    case 'ENOTFOUND':
      return `主机名无法解析：${host}`;
    case 'HANDSHAKE_SSL_ERROR':
    case 'ER_SECURE_TRANSPORT_REQUIRED':
      return `SSL 握手失败，请检查是否启用了正确的 SSL 配置`;
    default:
      return err?.message || String(err);
  }
}

const driver = {
  ...meta,

  async connect(config) {
    const mysql = await import('mysql2/promise');
    const options = buildMysqlOptions(config);
    let connection;
    try {
      connection = await mysql.createConnection(options);
    } catch (err) {
      throw new Error(translateMysqlError(err, config));
    }

    const captured = { warnings: [], notices: [] };
    connection.on?.('warning', (w) => captured.warnings.push(String(w?.message ?? w)));

    return {
      driver: 'mysql',
      async ping() {
        const started = Date.now();
        const [rows] = await connection.query(
          'SELECT VERSION() AS version, DATABASE() AS db, @@character_set_server AS charset',
        );
        const row = rows?.[0] ?? {};
        return {
          latencyMs: Date.now() - started,
          details: { version: row.version, database: row.db, charset: row.charset },
        };
      },
      async getVersion() {
        const [rows] = await connection.query('SELECT VERSION() AS version');
        return rows?.[0]?.version ?? null;
      },
      async getDatabases() {
        const [rows] = await connection.query(
          `SELECT schema_name AS name FROM information_schema.schemata
            WHERE schema_name NOT IN ('information_schema','performance_schema','mysql','sys')
            ORDER BY schema_name`,
        );
        return { supported: true, databases: rows.map((r) => r.name) };
      },
      async execute(sql) {
        const started = Date.now();
        try {
          const [result, fields] = await connection.query(sql);
          if (Array.isArray(result)) {
            return statementResult({
              rowsAffected: null,
              raw: { rows: result.length, columns: fields?.map((f) => f.name) ?? [] },
              durationMs: Date.now() - started,
            });
          }
          return statementResult({
            rowsAffected: Number(result?.affectedRows ?? 0),
            raw: { insertId: result?.insertId, info: result?.info },
            durationMs: Date.now() - started,
            warnings: captured.warnings.splice(0),
          });
        } catch (err) {
          throw new Error(translateMysqlError(err, config));
        }
      },
      async query(sql) {
        const started = Date.now();
        const [rows, fields] = await connection.query(sql);
        return {
          rows: Array.isArray(rows) ? rows : [],
          columns: fields?.map((f) => f.name) ?? [],
          durationMs: Date.now() - started,
        };
      },
      async close() {
        await connection.end().catch(() => connection.destroy());
      },
    };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await driver.connect(config);
      const { latencyMs, details } = await connection.ping();
      const parts = [`MySQL ${details.version ?? ''}`.trim()];
      if (details.charset) parts.push(`字符集 ${details.charset}`);
      return healthResult({
        ok: true,
        serverVersion: details.version ?? null,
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

export { meta as mysqlMeta };
export default driver;

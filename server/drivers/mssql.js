/**
 * SQL Server 驱动（mssql / tedious）。
 *
 * 优势：DDL 支持事务，脚本可整体回滚。
 * 注意：SQL Server 用 GO 分批，不属于 T-SQL 语句，由 SQL 切分器负责处理。
 */
import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';

const meta = {
  type: 'mssql',
  label: 'SQL Server',
  description: 'Microsoft SQL Server（DDL 支持事务，脚本使用 GO 分批）',
  defaultPort: 1433,
  dialect: 'mssql',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: true, canListDatabases: true },
  fields: [
    { key: 'host', label: '主机', type: 'text', required: true, width: 8, placeholder: '127.0.0.1' },
    { key: 'port', label: '端口', type: 'number', width: 4, default: '1433' },
    { key: 'username', label: '用户名', type: 'text', required: true, width: 6, placeholder: 'sa' },
    { key: 'password', label: '密码', type: 'password', width: 6 },
    { key: 'database', label: '数据库名', type: 'text', width: 6, placeholder: 'master' },
    { key: 'options.instanceName', label: '实例名', type: 'text', width: 6, hint: '命名实例才需要填，填了则忽略端口' },
    {
      key: 'options.encrypt',
      label: '加密连接',
      type: 'switch',
      width: 6,
      default: 'true',
      hint: 'SQL Server 2019+ 默认要求加密，自签证书时不校验证书链',
    },
    { key: 'options.trustServerCertificate', label: '信任服务器证书', type: 'switch', width: 6, default: 'true' },
  ],
};

export function buildMssqlConfig(config) {
  const trustCert = pickConfigValue(config, 'options.trustServerCertificate');
  const encrypt = pickConfigValue(config, 'options.encrypt');
  const instanceName = String(pickConfigValue(config, 'options.instanceName') ?? '').trim();

  return {
    server: String(pickConfigValue(config, 'host') ?? '127.0.0.1'),
    port: Number(pickConfigValue(config, 'port')) || 1433,
    user: String(pickConfigValue(config, 'username') ?? ''),
    password: pickConfigValue(config, 'password') ?? '',
    database: pickConfigValue(config, 'database') || undefined,
    connectionTimeout: 8000,
    requestTimeout: 0,
    pool: { max: 2, min: 0, idleTimeoutMillis: 5000 },
    options: {
      encrypt: encrypt !== false,
      trustServerCertificate: trustCert !== false,
      enableArithAbort: true,
      ...(instanceName ? { instanceName } : {}),
    },
  };
}

export function translateMssqlError(err, config) {
  const code = err?.code || '';
  const host = pickConfigValue(config, 'host');
  const port = Number(pickConfigValue(config, 'port')) || 1433;

  if (code === 'ESOCKET' || code === 'ECONNREFUSED') {
    return `无法连接 ${host}:${port}：${err.message}`;
  }
  if (code === 'ETIMEOUT' || code === 'ETIMEDOUT') {
    return `连接 ${host}:${port} 超时（网络不通、端口不对或实例名错误）`;
  }
  if (code === 'ELOGIN') {
    return `登录失败：用户名或密码错误（${err.message}）`;
  }
  if (code === 'ENOTFOUND') return `主机名无法解析：${host}`;
  if (code === 'EINSTLOOKUP') return `找不到 SQL Server 实例：${pickConfigValue(config, 'options.instanceName')}`;
  // SQL Server 的语法/权限错误带 number
  if (err?.number) return `[${err.number}] ${err.message}`;
  return err?.message || String(err);
}

const driver = {
  ...meta,

  async connect(config) {
    const mssql = await import('mssql');
    let pool;
    try {
      pool = await new mssql.default.ConnectionPool(buildMssqlConfig(config)).connect();
    } catch (err) {
      throw new Error(translateMssqlError(err, config));
    }

    return {
      driver: 'mssql',
      async ping() {
        const started = Date.now();
        const result = await pool.request().query(
          `SELECT @@VERSION AS version, DB_NAME() AS db, SUSER_NAME() AS usr, @@SERVERNAME AS instance`,
        );
        const row = result.recordset?.[0] ?? {};
        const versionLine = String(row.version ?? '').split('\n')[0].trim();
        return {
          latencyMs: Date.now() - started,
          details: { version: versionLine, database: row.db, user: row.usr, instance: row.instance },
        };
      },
      async getVersion() {
        const result = await pool.request().query('SELECT SERVERPROPERTY(\'ProductVersion\') AS v');
        return result.recordset?.[0]?.v ?? null;
      },
      async getDatabases() {
        const result = await pool
          .request()
          .query(`SELECT name FROM sys.databases WHERE state = 0 AND database_id > 4 ORDER BY name`);
        return { supported: true, databases: result.recordset.map((r) => r.name) };
      },
      async execute(sql) {
        const started = Date.now();
        try {
          const request = pool.request();
          const notices = [];
          request.on?.('info', (info) => {
            if (info?.message) notices.push(info.message);
          });
          const result = await request.batch(sql);
          return statementResult({
            rowsAffected: Array.isArray(result.rowsAffected)
              ? result.rowsAffected.reduce((sum, n) => sum + (n || 0), 0)
              : (result.rowsAffected ?? null),
            raw: { rowsAffected: result.rowsAffected, recordsets: result.recordsets?.length ?? 0 },
            durationMs: Date.now() - started,
            notices,
          });
        } catch (err) {
          throw new Error(translateMssqlError(err, config));
        }
      },
      async query(sql) {
        const started = Date.now();
        const result = await pool.request().query(sql);
        const rows = result.recordset ?? [];
        return {
          rows,
          columns: rows.length > 0 ? Object.keys(rows[0]) : [],
          durationMs: Date.now() - started,
        };
      },
      async close() {
        await pool.close().catch(() => {});
      },
    };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await driver.connect(config);
      const { latencyMs, details } = await connection.ping();
      const parts = [details.version, details.database && `库 ${details.database}`].filter(Boolean).join(' · ');
      return healthResult({
        ok: true,
        serverVersion: details.version ?? null,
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

export { meta as mssqlMeta };
export default driver;

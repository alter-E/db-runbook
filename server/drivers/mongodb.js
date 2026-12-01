/**
 * MongoDB 驱动。
 *
 * 与关系型数据库的差异：
 *   - 升级脚本是「每行一条命令」的形式（drop / createIndex / runCommand / JS 片段），
 *     由 SQL 切分器的 mongo 模式按行拆分，本驱动只负责逐条执行。
 *   - 没有 DDL 事务概念，失败即停止，不做回滚。
 */
import { DEFAULT_CAPABILITIES, healthResult, pickConfigValue, statementResult } from './base.js';

const meta = {
  type: 'mongodb',
  label: 'MongoDB',
  description: '文档数据库；升级脚本按「每行一条命令」执行',
  defaultPort: 27017,
  dialect: 'mongo',
  capabilities: { ...DEFAULT_CAPABILITIES, transactionalDdl: false, canListDatabases: true },
  fields: [
    { key: 'host', label: '主机', type: 'text', required: true, width: 8, placeholder: '127.0.0.1' },
    { key: 'port', label: '端口', type: 'number', width: 4, default: '27017' },
    { key: 'username', label: '用户名', type: 'text', width: 6, hint: '留空表示免认证连接' },
    { key: 'password', label: '密码', type: 'password', width: 6 },
    { key: 'database', label: '数据库名', type: 'text', required: true, width: 6, placeholder: 'app_db' },
    {
      key: 'options.authSource',
      label: '认证库',
      type: 'text',
      width: 6,
      placeholder: 'admin',
      hint: '用户创建在哪个库就填哪个；常见为 admin',
    },
    {
      key: 'options.authMechanism',
      label: '认证机制',
      type: 'select',
      width: 6,
      default: '',
      options: [
        { value: '', label: '自动协商（默认）' },
        { value: 'SCRAM-SHA-1', label: 'SCRAM-SHA-1' },
        { value: 'SCRAM-SHA-256', label: 'SCRAM-SHA-256' },
        { value: 'MONGODB-X509', label: 'X.509' },
      ],
    },
    { key: 'options.replicaSet', label: '副本集名', type: 'text', width: 6 },
    { key: 'options.tls', label: '启用 TLS', type: 'switch', width: 6 },
    {
      key: 'options.commandTimeoutMs',
      label: '命令超时(ms)',
      type: 'number',
      width: 6,
      default: '0',
      hint: '0 表示不限制',
    },
  ],
};

export function buildMongoUri(config) {
  const host = String(pickConfigValue(config, 'host') ?? '127.0.0.1').trim();
  const port = Number(pickConfigValue(config, 'port')) || 27017;
  const username = String(pickConfigValue(config, 'username') ?? '').trim();
  const password = pickConfigValue(config, 'password') ?? '';
  const authSource = String(pickConfigValue(config, 'options.authSource') ?? '').trim();
  const replicaSet = String(pickConfigValue(config, 'options.replicaSet') ?? '').trim();
  const authMechanism = String(pickConfigValue(config, 'options.authMechanism') ?? '').trim();
  const tls = pickConfigValue(config, 'options.tls') === true;

  const params = new URLSearchParams();
  if (authSource) params.set('authSource', authSource);
  if (authMechanism) params.set('authMechanism', authMechanism);
  if (replicaSet) params.set('replicaSet', replicaSet);
  if (tls) params.set('tls', 'true');
  params.set('directConnection', replicaSet ? 'false' : 'true');

  const credentials = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : '';
  const query = params.toString();
  return `mongodb://${credentials}${host}:${port}/${query ? `?${query}` : ''}`;
}

export function translateMongoError(err, config) {
  const host = pickConfigValue(config, 'host');
  const port = Number(pickConfigValue(config, 'port')) || 27017;
  const name = err?.name || '';
  const message = err?.message || String(err);

  if (name === 'MongoServerSelectionError') {
    return `无法连接 ${host}:${port}：${message.split('\n')[0]}`;
  }
  if (name === 'MongoAuthenticationError' || /Authentication failed/i.test(message)) {
    return `认证失败：用户名/密码错误，或认证库（authSource）填错`;
  }
  if (name === 'MongoParseError') return `连接串解析失败：${message}`;
  return message;
}

const driver = {
  ...meta,

  async connect(config) {
    const { MongoClient } = await import('mongodb');
    const database = String(pickConfigValue(config, 'database') ?? '').trim();
    if (!database) throw new Error('未配置数据库名');

    const timeout = Number(pickConfigValue(config, 'options.commandTimeoutMs')) || 0;
    const client = new MongoClient(buildMongoUri(config), {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
      ...(timeout > 0 ? { socketTimeoutMS: timeout } : {}),
    });

    try {
      await client.connect();
      // 先取一次 buildInfo，确保真的是可用连接而不是只建立了 TCP
      await client.db(database).command({ ping: 1 });
    } catch (err) {
      await client.close().catch(() => {});
      throw new Error(translateMongoError(err, config));
    }

    const db = client.db(database);

    const runCommand = async (line) => {
      const text = String(line).trim();
      if (!text || text.startsWith('//') || text.startsWith('#')) {
        return statementResult({ rowsAffected: 0, raw: { skipped: 'comment' } });
      }

      const started = Date.now();

      // 1) JSON 形式的命令对象，例如：{"createIndexes":"users","indexes":[{"key":{"a":1},"name":"a_1"}]}
      if (text.startsWith('{')) {
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (err) {
          throw new Error(`命令不是合法 JSON：${err.message}`);
        }
        const result = await db.command(parsed);
        return statementResult({ rowsAffected: 1, raw: result, durationMs: Date.now() - started });
      }

      // 2) 简化指令：createCollection / dropCollection / createIndex / dropIndex / dropDatabase / renameCollection
      const match = text.match(/^(\w+)\s*(?:\((.*)\))?$/s);
      if (match) {
        const [, command, rawArgs] = match;
        const args = rawArgs ? splitArgs(rawArgs) : [];
        switch (command) {
          case 'createCollection':
            await db.createCollection(args[0]);
            return statementResult({ rowsAffected: 1, raw: { created: args[0] }, durationMs: Date.now() - started });
          case 'dropCollection':
            await db.collection(args[0]).drop();
            return statementResult({ rowsAffected: 1, raw: { dropped: args[0] }, durationMs: Date.now() - started });
          case 'createIndex': {
            const spec = JSON.parse(args[1] ?? '{}');
            const name = await db.collection(args[0]).createIndex(spec.key ?? spec, spec.options ?? undefined);
            return statementResult({ rowsAffected: 1, raw: { index: name }, durationMs: Date.now() - started });
          }
          case 'dropIndex':
            await db.collection(args[0]).dropIndex(args[1]);
            return statementResult({ rowsAffected: 1, raw: { dropped: args[1] }, durationMs: Date.now() - started });
          case 'dropDatabase':
            await db.dropDatabase();
            return statementResult({ rowsAffected: 1, raw: { dropped: database }, durationMs: Date.now() - started });
          case 'renameCollection': {
            await db.renameCollection(args[0], args[1]);
            return statementResult({ rowsAffected: 1, raw: { renamed: [args[0], args[1]] }, durationMs: Date.now() - started });
          }
          default:
            throw new Error(`不支持的命令：${command}（可用：createCollection/dropCollection/createIndex/dropIndex/dropDatabase/renameCollection，或直接写 JSON 命令对象）`);
        }
      }

      throw new Error(`无法识别的命令：${text.slice(0, 80)}`);
    };

    /** 拆分 foo(a, b) 的参数，尊重引号与括号嵌套 */
    function splitArgs(text) {
      const parts = [];
      let current = '';
      let depth = 0;
      let quote = null;
      for (const char of text) {
        if (quote) {
          current += char;
          if (char === quote) quote = null;
          continue;
        }
        if (char === '"' || char === "'") {
          quote = char;
          current += char;
          continue;
        }
        if (char === '{' || char === '[' || char === '(') depth += 1;
        if (char === '}' || char === ']' || char === ')') depth -= 1;
        if (char === ',' && depth === 0) {
          parts.push(unquote(current.trim()));
          current = '';
          continue;
        }
        current += char;
      }
      if (current.trim()) parts.push(unquote(current.trim()));
      return parts;
    }

    const unquote = (value) =>
      (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
        ? value.slice(1, -1)
        : value;

    return {
      driver: 'mongodb',
      async ping() {
        const started = Date.now();
        const build = await db.admin().command({ buildInfo: 1 });
        return {
          latencyMs: Date.now() - started,
          details: { version: build.version, database, topology: describeTopology(client) },
        };
      },
      async getVersion() {
        const build = await db.admin().command({ buildInfo: 1 });
        return build.version ?? null;
      },
      async getDatabases() {
        const result = await db.admin().command({ listDatabases: 1, nameOnly: true });
        return { supported: true, databases: (result.databases ?? []).map((d) => d.name) };
      },
      async execute(line) {
        return runCommand(line);
      },
      async query(line) {
        const started = Date.now();
        const text = String(line).trim();
        if (text.startsWith('{')) {
          const result = await db.command(JSON.parse(text));
          const rows = Array.isArray(result?.cursor?.firstBatch) ? result.cursor.firstBatch : [result];
          return { rows, columns: rows.length > 0 ? Object.keys(rows[0]) : [], durationMs: Date.now() - started };
        }
        throw new Error('MongoDB 查询请使用 JSON 命令形式');
      },
      async close() {
        await client.close().catch(() => {});
      },
    };
  },

  async test(config) {
    let connection = null;
    try {
      connection = await driver.connect(config);
      const { latencyMs, details } = await connection.ping();
      return healthResult({
        ok: true,
        serverVersion: `MongoDB ${details.version ?? ''}`.trim(),
        latencyMs,
        message: `MongoDB ${details.version ?? ''} · 库 ${details.database}`.trim(),
        extra: details,
      });
    } catch (err) {
      return healthResult({ ok: false, message: err.message });
    } finally {
      await connection?.close().catch(() => {});
    }
  },
};

function describeTopology(client) {
  try {
    const description = client.topology?.description;
    if (!description) return null;
    if (description.type) return description.type;
    return null;
  } catch {
    return null;
  }
}

export { meta as mongodbMeta };
export default driver;

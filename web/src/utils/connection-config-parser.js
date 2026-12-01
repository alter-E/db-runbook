/**
 * 从常见连接配置中提取 DB-Runbook 连接字段。
 *
 * 解析完全在前端完成，密码只会回填到当前表单，不会为了“识别”额外发送到后端。
 * 支持：
 *   - obclient / mysql / mariadb / psql / sqlcmd / mongosh 命令行
 *   - JDBC URL、数据库连接 URI
 *   - Spring Boot YAML 中的 datasource / jdbc-url 配置
 *   - key=value 形式的 properties 配置
 */
import { parse as parseYamlText } from 'yaml';

const TYPE_LABELS = {
  postgres: 'PostgreSQL',
  mysql: 'MySQL / MariaDB',
  oceanbase: 'OceanBase',
  mssql: 'SQL Server',
  mongodb: 'MongoDB',
  sqlite: 'SQLite',
};

const DEFAULT_PORTS = {
  postgres: 5432,
  mysql: 3306,
  oceanbase: 2881,
  mssql: 1433,
  mongodb: 27017,
};

const COMMAND_TYPES = {
  obclient: 'oceanbase',
  mysql: 'mysql',
  mariadb: 'mysql',
  psql: 'postgres',
  sqlcmd: 'mssql',
  mongosh: 'mongodb',
  mongo: 'mongodb',
  sqlite3: 'sqlite',
};

export class ConnectionConfigParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConnectionConfigParseError';
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const cleanValue = (value) => {
  let text = String(value ?? '').trim();
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"'))
  ) {
    text = text.slice(1, -1);
  }
  return text.trim();
};

const decodeUrlPart = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

function numberValue(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(String(value).replace(/,$/, ''));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function boolValue(value) {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'required', 'require'].includes(text)) return true;
  if (['0', 'false', 'no', 'off', 'disable', 'disabled'].includes(text)) return false;
  return undefined;
}

function detectType(hint) {
  const text = String(hint ?? '').toLowerCase();
  if (/oceanbase|\bobclient\b/.test(text)) return 'oceanbase';
  if (/postgres(?:ql)?|\bpsql\b/.test(text)) return 'postgres';
  if (/mysql|mariadb/.test(text)) return 'mysql';
  if (/sqlserver|mssql|\bsqlcmd\b/.test(text)) return 'mssql';
  if (/mongodb|mongosh|\bmongo\b/.test(text)) return 'mongodb';
  if (/sqlite/.test(text)) return 'sqlite';
  return null;
}

function optionsFromQuery(type, params) {
  const get = (...keys) => {
    for (const key of keys) {
      const value = params.get(key);
      if (value !== null && value !== '') return value;
    }
    return null;
  };
  const options = {};

  if (type === 'mysql' || type === 'oceanbase') {
    const charset = get('charset', 'characterEncoding', 'characterSet');
    const timezone = get('serverTimezone', 'timezone');
    if (charset) options.charset = charset;
    if (timezone) options.timezone = timezone;
    if (boolValue(get('ssl', 'useSSL', 'requireSSL')) === true) options.ssl = true;
  } else if (type === 'postgres') {
    const schema = get('currentSchema', 'schema', 'searchpath');
    if (schema) options.schema = schema;
    const sslMode = String(get('sslmode', 'ssl') ?? '').toLowerCase();
    if (sslMode && !['disable', 'false', '0', 'off'].includes(sslMode)) options.ssl = true;
  } else if (type === 'mongodb') {
    const authSource = get('authSource');
    const replicaSet = get('replicaSet');
    if (authSource) options.authSource = authSource;
    if (replicaSet) options.replicaSet = replicaSet;
    if (boolValue(get('tls', 'ssl')) === true) options.tls = true;
  }

  return options;
}

function parseAuthorityUrl(raw, type) {
  let url;
  try {
    url = new URL(cleanValue(raw));
  } catch {
    throw new ConnectionConfigParseError(`连接地址格式不正确：${raw}`);
  }

  const isMongoSrv = url.protocol === 'mongodb+srv:';
  const path = decodeUrlPart(url.pathname.replace(/^\/+/, ''));
  return {
    type,
    host: decodeUrlPart(url.hostname),
    port: numberValue(url.port) ?? (isMongoSrv ? null : DEFAULT_PORTS[type] ?? null),
    username: decodeUrlPart(url.username),
    password: decodeUrlPart(url.password),
    database: path,
    options: optionsFromQuery(type, url.searchParams),
  };
}

function parseSqlServerJdbc(raw) {
  const rest = raw.replace(/^jdbc:sqlserver:\/\//i, '');
  const firstSemicolon = rest.indexOf(';');
  const authority = firstSemicolon >= 0 ? rest.slice(0, firstSemicolon) : rest;
  const propertiesText = firstSemicolon >= 0 ? rest.slice(firstSemicolon + 1) : '';
  const [hostPart, instanceName = ''] = authority.split('\\');

  let host = hostPart;
  let port = null;
  const bracketMatch = hostPart.match(/^\[([^\]]+)\](?::(\d+))?$/);
  const hostMatch = hostPart.match(/^(.+?):(\d+)$/);
  if (bracketMatch) {
    host = bracketMatch[1];
    port = numberValue(bracketMatch[2]);
  } else if (hostMatch) {
    host = hostMatch[1];
    port = numberValue(hostMatch[2]);
  }

  const properties = {};
  for (const item of propertiesText.split(';')) {
    const eq = item.indexOf('=');
    if (eq <= 0) continue;
    properties[item.slice(0, eq).trim().toLowerCase()] = item.slice(eq + 1).trim();
  }

  const options = {};
  if (instanceName) options.instanceName = decodeUrlPart(instanceName);
  if (properties.encrypt !== undefined) options.encrypt = boolValue(properties.encrypt);
  if (properties.trustservercertificate !== undefined) {
    options.trustServerCertificate = boolValue(properties.trustservercertificate);
  }

  return {
    type: 'mssql',
    host: decodeUrlPart(host),
    port: port ?? DEFAULT_PORTS.mssql,
    username: '',
    password: '',
    database: decodeUrlPart(properties.databasename ?? properties.database ?? ''),
    options,
  };
}

function parseConnectionUrl(raw) {
  const url = cleanValue(raw);
  const lower = url.toLowerCase();

  if (lower.startsWith('jdbc:sqlserver:')) return parseSqlServerJdbc(url);
  if (lower.startsWith('jdbc:sqlite:')) {
    const database = cleanValue(url.slice('jdbc:sqlite:'.length));
    if (!database) throw new ConnectionConfigParseError('SQLite JDBC 地址缺少数据库文件路径');
    return { type: 'sqlite', host: '', port: null, username: '', password: '', database, options: {} };
  }

  if (lower.startsWith('jdbc:oceanbase:')) {
    const mode = lower.match(/^jdbc:oceanbase:(oracle|mysql):\/\//)?.[1] ?? '';
    const normalized = url.replace(/^jdbc:oceanbase:(?:oracle|mysql):\/\//i, 'jdbc:oceanbase://');
    const body = normalized.replace(/^jdbc:oceanbase:\/\//i, 'oceanbase://');
    const parsed = parseAuthorityUrl(body, 'oceanbase');
    if (mode) parsed.options.compatibilityMode = mode;
    return parsed;
  }

  const jdbcMatch = url.match(/^jdbc:([a-z0-9+.-]+):\/\/(.*)$/i);
  if (jdbcMatch) {
    const scheme = jdbcMatch[1].toLowerCase();
    const type =
      scheme === 'mariadb'
        ? 'mysql'
        : scheme === 'postgresql'
          ? 'postgres'
          : scheme === 'mongodb'
            ? 'mongodb'
            : scheme;
    if (!DEFAULT_PORTS[type]) throw new ConnectionConfigParseError(`暂不支持 JDBC 类型：${scheme}`);
    return parseAuthorityUrl(`${scheme}://${jdbcMatch[2]}`, type);
  }

  const scheme = url.match(/^([a-z0-9+.-]+):\/\//i)?.[1].toLowerCase();
  if (!scheme) throw new ConnectionConfigParseError('未识别到连接地址');
  const type =
    scheme === 'postgresql' || scheme === 'postgres'
      ? 'postgres'
      : scheme === 'mariadb'
        ? 'mysql'
        : scheme === 'mongodb+srv'
          ? 'mongodb'
          : scheme;
  if (!DEFAULT_PORTS[type]) throw new ConnectionConfigParseError(`暂不支持连接协议：${scheme}`);
  return parseAuthorityUrl(url, type);
}

function tokenizeShell(input) {
  const text = String(input).replace(/\\\r?\n/g, ' ');
  const tokens = [];
  let current = '';
  let quote = '';
  let escaped = false;
  let started = false;

  for (const char of text) {
    if (escaped) {
      current += char;
      escaped = false;
      started = true;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      started = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      else current += char;
      started = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (escaped) current += '\\';
  if (started) tokens.push(current);
  return tokens;
}

function parseCommandConfig(raw) {
  const tokens = tokenizeShell(raw);
  const commandIndex = tokens.findIndex((token) => COMMAND_TYPES[String(token).split(/[\\/]/).pop().toLowerCase()]);
  if (commandIndex < 0) throw new ConnectionConfigParseError('未识别到支持的数据库客户端命令');

  const command = String(tokens[commandIndex]).split(/[\\/]/).pop().toLowerCase();
  const type = COMMAND_TYPES[command];
  const values = { host: '', port: null, username: '', password: '', database: '', options: {} };
  const shortKeys =
    type === 'postgres'
      ? { h: 'host', p: 'port', U: 'username', d: 'database' }
      : type === 'mssql'
        ? { S: 'server', U: 'username', P: 'password', d: 'database' }
        : type === 'sqlite'
          ? {}
          : { h: 'host', P: 'port', u: 'username', p: 'password', D: 'database' };
  const longKeys = {
    host: 'host',
    port: 'port',
    user: 'username',
    username: 'username',
    password: 'password',
    database: 'database',
    dbname: 'database',
  };

  for (let index = commandIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.startsWith('jdbc:') || /^[a-z0-9+.-]+:\/\//i.test(token)) {
      const parsedUrl = parseConnectionUrl(token);
      return finalizeParsed({ ...parsedUrl, type: parsedUrl.type || type });
    }
    if (token === '--') break;

    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = token.slice(2, eq >= 0 ? eq : undefined).toLowerCase();
      const key = longKeys[name];
      if (!key) continue;
      let value = eq >= 0 ? token.slice(eq + 1) : tokens[index + 1];
      if (eq < 0 && value && !value.startsWith('-')) index += 1;
      else if (eq < 0) value = '';
      values[key === 'server' ? 'host' : key] = cleanValue(value);
      continue;
    }

    if (token.startsWith('-') && token.length > 1) {
      const flag = token[1];
      const key = shortKeys[flag];
      if (!key) continue;
      let value = token.slice(2);
      if (!value && tokens[index + 1] && !tokens[index + 1].startsWith('-')) {
        value = tokens[++index];
      }
      if (key === 'server') {
        const address = cleanValue(value).replace(/^tcp:/i, '');
        const match = address.match(/^([^,]+)(?:,(\d+))?$/);
        if (match) {
          values.host = match[1];
          if (match[2]) values.port = numberValue(match[2]);
        }
      } else {
        values[key] = cleanValue(value);
      }
      continue;
    }

    if (type === 'sqlite' && !values.database) values.database = cleanValue(token);
    else if (!values.database && !token.startsWith('-')) values.database = cleanValue(token);
  }

  if (type === 'mongodb') {
    throw new ConnectionConfigParseError('mongosh 请直接粘贴 mongodb:// 或 mongodb+srv:// 连接地址');
  }
  return finalizeParsed({ type, ...values });
}

function quoteYamlTemplates(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(
        /^(\s*(?:-\s+)?[^:\r\n]+:\s*)(\{\{.*\}\}|\$\{[^}\r\n]+\}|#\{[^}\r\n]+\})(\s*(?:#.*)?)$/,
      );
      if (!match) return line;
      const escaped = match[2].replace(/'/g, "''");
      return `${match[1]}'${escaped}'${match[3] ?? ''}`;
    })
    .join('\n');
}

function pickValue(object, keys) {
  if (!isPlainObject(object)) return undefined;
  const entries = Object.entries(object);
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) return object[key];
    const found = entries.find(([name]) => name.toLowerCase() === key.toLowerCase());
    if (found && found[1] !== undefined && found[1] !== null) return found[1];
  }
  return undefined;
}

const URL_KEYS = ['url', 'jdbcUrl', 'jdbc-url', 'connectionString', 'connection-string'];
const USERNAME_KEYS = ['username', 'user', 'userName'];
const PASSWORD_KEYS = ['password', 'passwd', 'pwd'];
const HOST_KEYS = ['host', 'server', 'hostname', 'address'];
const DATABASE_KEYS = ['database', 'databaseName', 'dbname', 'schema', 'serviceName'];
const DRIVER_KEYS = ['driver-class-name', 'driverClassName', 'driver', 'type'];

function findDatasourceCandidate(root) {
  const candidates = [];

  const visit = (node, path, depth) => {
    if (!isPlainObject(node) || depth > 12) return;
    const hasUrl = URL_KEYS.some((key) => typeof pickValue(node, [key]) === 'string');
    const hasHost = HOST_KEYS.some((key) => pickValue(node, [key]) !== undefined);
    const hasUser = USERNAME_KEYS.some((key) => pickValue(node, [key]) !== undefined);
    const hasPassword = PASSWORD_KEYS.some((key) => pickValue(node, [key]) !== undefined);
    const hasDriver = DRIVER_KEYS.some((key) => pickValue(node, [key]) !== undefined);

    if (hasUrl || (hasHost && (hasUser || hasPassword))) {
      const pathText = path.join('.');
      let score = (hasUrl ? 6 : 0) + (hasHost ? 3 : 0) + (hasUser ? 2 : 0) + (hasPassword ? 1 : 0) + (hasDriver ? 1 : 0);
      if (/datasource/i.test(pathText)) score += 2;
      if (detectType(`${pathText} ${DRIVER_KEYS.map((key) => pickValue(node, [key]) ?? '').join(' ')}`)) score += 2;
      candidates.push({ node, path, score });
    }

    for (const [key, value] of Object.entries(node)) {
      if (isPlainObject(value)) visit(value, [...path, key], depth + 1);
    }
  };

  visit(root, [], 0);
  candidates.sort((a, b) => b.score - a.score || b.path.length - a.path.length);
  return candidates[0] ?? null;
}

function normalizeCandidate(candidate) {
  const { node, path } = candidate;
  const url = cleanValue(pickValue(node, URL_KEYS) ?? '');
  const driverHint = DRIVER_KEYS.map((key) => pickValue(node, [key]) ?? '').join(' ');
  const explicitOptions = pickValue(node, ['options']);
  const typeHint = `${path.join('.')} ${driverHint} ${url}`;

  let urlData = null;
  let urlError = null;
  if (url) {
    try {
      urlData = parseConnectionUrl(url);
    } catch (err) {
      urlError = err;
    }
  }

  const hintedType = detectType(typeHint);
  const type = hintedType === 'oceanbase' ? 'oceanbase' : urlData?.type ?? hintedType;
  if (!type) {
    if (urlError) throw urlError;
    throw new ConnectionConfigParseError('无法判断数据库类型，请确认配置中包含 url、OceanBase/MySQL 等类型关键字或 driver-class-name');
  }

  const host = cleanValue(pickValue(node, HOST_KEYS) ?? urlData?.host ?? '');
  const port = numberValue(pickValue(node, ['port']) ?? urlData?.port);
  const username = cleanValue(pickValue(node, USERNAME_KEYS) ?? urlData?.username ?? '');
  const password = String(pickValue(node, PASSWORD_KEYS) ?? urlData?.password ?? '');
  const database = cleanValue(
    pickValue(node, DATABASE_KEYS) ?? urlData?.database ?? '',
  );
  const options = {
    ...(urlData?.options ?? {}),
    ...(isPlainObject(explicitOptions) ? explicitOptions : {}),
  };

  const compatibilityMode = pickValue(node, ['compatibilityMode']);
  if (compatibilityMode) options.compatibilityMode = String(compatibilityMode).toLowerCase();

  return finalizeParsed({ type, host, port, username, password, database, options });
}

function parseYamlConfig(raw) {
  let document;
  try {
    document = parseYamlText(quoteYamlTemplates(raw));
  } catch (err) {
    throw new ConnectionConfigParseError(`YAML 解析失败：${err.message.split('\n')[0]}`);
  }
  if (!isPlainObject(document)) throw new ConnectionConfigParseError('YAML 根节点必须是对象');
  const candidate = findDatasourceCandidate(document);
  if (!candidate) throw new ConnectionConfigParseError('YAML 中没有找到包含 url / host / username 的数据源配置');
  return normalizeCandidate(candidate);
}

function parsePropertiesConfig(raw) {
  const values = {};
  for (const line of String(raw).split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#') || text.startsWith('!')) continue;
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    const key = text.slice(0, eq).trim();
    const value = text.slice(eq + 1).trim();
    values[key] = value;
    const leaf = key.split('.').pop();
    if (values[leaf] === undefined) values[leaf] = value;
  }
  return normalizeCandidate({ node: values, path: ['properties'] });
}

function looksLikeYaml(text) {
  return /^\s*[\w.-]+\s*:/m.test(text) && /\n/.test(text);
}

function finalizeParsed(input) {
  let type = String(input.type ?? '').toLowerCase();
  if (type === 'postgresql') type = 'postgres';
  if (type === 'mariadb') type = 'mysql';
  if (!TYPE_LABELS[type]) throw new ConnectionConfigParseError(`暂不支持的数据库类型：${input.type}`);

  let host = cleanValue(input.host ?? '');
  let port = numberValue(input.port);
  let options = isPlainObject(input.options) ? { ...input.options } : {};
  const username = cleanValue(input.username ?? '');
  const password = String(input.password ?? '');
  let database = cleanValue(input.database ?? '');

  if (type === 'sqlite') {
    if (!database) throw new ConnectionConfigParseError('SQLite 配置缺少数据库文件路径');
    return {
      type,
      typeLabel: TYPE_LABELS[type],
      host: '',
      port: null,
      username: '',
      password: '',
      database,
      options,
      hasPassword: false,
      suggestedName: `sqlite-${database.split(/[\\/]/).pop() || 'database'}`.slice(0, 64),
    };
  }

  if (!host) throw new ConnectionConfigParseError('未识别到数据库主机地址');

  if (type === 'oceanbase') {
    const explicitMode = String(options.compatibilityMode ?? '').toLowerCase();
    const mode =
      explicitMode === 'oracle' || explicitMode === 'mysql'
        ? explicitMode
        : port === 2883
          ? 'oracle'
          : 'mysql';
    options.compatibilityMode = mode;
    port = port ?? (mode === 'oracle' ? 2883 : 2881);
  } else {
    port = port ?? DEFAULT_PORTS[type];
  }

  const suggestedBasis = database || username.split('@')[0] || host;
  return {
    type,
    typeLabel: TYPE_LABELS[type],
    host,
    port,
    username,
    password,
    database,
    options,
    hasPassword: Boolean(password),
    suggestedName: `${type}-${suggestedBasis}`.slice(0, 64),
  };
}

/**
 * @param {string} text 用户粘贴的命令、URL、YAML 或 properties
 * @param {{filename?: string}} [options]
 */
export function parseConnectionConfig(text, { filename = '' } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new ConnectionConfigParseError('请粘贴连接配置或选择配置文件');

  const isYamlFile = /\.ya?ml$/i.test(String(filename));
  if (isYamlFile) return parseYamlConfig(raw);
  if (/^(jdbc:|[a-z0-9+.-]+:\/\/)/i.test(raw)) return finalizeParsed(parseConnectionUrl(raw));

  const tokens = tokenizeShell(raw);
  const hasCommand = tokens.some((token) => COMMAND_TYPES[String(token).split(/[\\/]/).pop().toLowerCase()]);
  const urlToken = tokens.find((token) => /^jdbc:/i.test(token) || /^[a-z0-9+.-]+:\/\//i.test(token));
  if (hasCommand) return parseCommandConfig(raw);
  if (urlToken && tokens.length <= 3) return finalizeParsed(parseConnectionUrl(urlToken));
  if (looksLikeYaml(raw)) return parseYamlConfig(raw);
  if (/\n/.test(raw) && /^\s*[^=\s]+\s*=/m.test(raw)) return parsePropertiesConfig(raw);

  throw new ConnectionConfigParseError(
    '未识别配置格式。支持 obclient/mysql/psql/sqlcmd 命令、JDBC/数据库 URI、YAML 或 key=value 配置',
  );
}

export default {
  ConnectionConfigParseError,
  parseConnectionConfig,
};

/**
 * 只读查询校验。
 *
 * 直接执行入口只接受单条查询语句。这里不依赖数据库自身的只读权限作为唯一防线：
 * 先做方言感知的语句切分，再扫描字符串/注释之外的 token，拒绝 DML、DDL、事务控制、
 * SELECT INTO、FOR UPDATE 等可能产生写入或锁的语法。
 *
 * 注意：任何应用层校验都不能替代数据库账号的最小权限。生产库仍应使用只读账号。
 */
import { dialectForType, splitSql } from './sql-splitter.js';

export const MAX_READONLY_SQL_LENGTH = 100_000;

/** 当前直接查询入口支持的关系型数据库。MongoDB 不是 SQL，明确排除。 */
export const READONLY_QUERY_TYPES = new Set(['postgres', 'mysql', 'oceanbase', 'mssql', 'sqlite']);

const FORBIDDEN_KEYWORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT', 'LOAD',
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'GRANT', 'REVOKE',
  'BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE',
  'SET', 'USE', 'CALL', 'EXEC', 'EXECUTE', 'DO', 'COPY', 'VACUUM', 'ANALYZE',
  'ATTACH', 'DETACH', 'PRAGMA', 'REFRESH', 'LOCK', 'UNLOCK',
  'INTO', 'OUTFILE', 'DUMPFILE', 'INFILE',
]);

/**
 * 提取字符串、注释、引号标识符之外的 SQL 单词 token。
 * 目的不是完整解析 SQL，而是让关键字判断不被字面量或注释误导。
 */
export function collectSqlTokens(text, { type, options = {} } = {}) {
  const source = String(text ?? '');
  const dialect = dialectForType(type, options);
  const tokens = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '-' && source[i + 1] === '-') {
      const end = source.indexOf('\n', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }

    if (ch === '#' && dialect === 'mysql') {
      const end = source.indexOf('\n', i + 1);
      i = end === -1 ? source.length : end + 1;
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\' && dialect === 'mysql') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          if (source[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '[' && dialect === 'mssql') {
      i += 1;
      while (i < source.length) {
        if (source[i] === ']') {
          if (source[i + 1] === ']') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (ch === '$' && dialect === 'postgres') {
      const match = source.slice(i).match(/^(\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$)/);
      if (match) {
        const delimiter = match[1];
        const end = source.indexOf(delimiter, i + delimiter.length);
        i = end === -1 ? source.length : end + delimiter.length;
        continue;
      }
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && /[A-Za-z0-9_$#]/.test(source[i])) i += 1;
      tokens.push(source.slice(start, i).toUpperCase());
      continue;
    }

    i += 1;
  }

  return { dialect, tokens };
}

/**
 * @returns {{ok: true, sql: string, dialect: string} | {ok: false, code: string, error: string}}
 */
export function validateReadonlyQuery(sql, { type, options = {} } = {}) {
  const text = String(sql ?? '');
  if (!text.trim()) {
    return { ok: false, code: 'EMPTY_SQL', error: '请输入要执行的查询 SQL。' };
  }
  if (!READONLY_QUERY_TYPES.has(String(type ?? '').toLowerCase())) {
    return {
      ok: false,
      code: 'UNSUPPORTED_DATABASE',
      error: '直接 SQL 查询仅支持 PostgreSQL、MySQL/OceanBase、SQL Server 和 SQLite；MongoDB 不支持 SQL 查询。',
    };
  }
  if (text.length > MAX_READONLY_SQL_LENGTH) {
    return {
      ok: false,
      code: 'SQL_TOO_LONG',
      error: `SQL 长度不能超过 ${MAX_READONLY_SQL_LENGTH} 个字符。`,
    };
  }

  let parsed;
  try {
    parsed = splitSql(text, { type, ...options });
  } catch (err) {
    return { ok: false, code: 'INVALID_SQL', error: `SQL 解析失败：${err.message}` };
  }

  if (parsed.count === 0) {
    return { ok: false, code: 'EMPTY_SQL', error: 'SQL 中没有可执行的查询语句。' };
  }
  if (parsed.count !== 1) {
    return {
      ok: false,
      code: 'MULTIPLE_STATEMENTS',
      error: '只允许执行一条查询语句，请勿一次提交多条 SQL。',
    };
  }

  const { dialect, tokens } = collectSqlTokens(text, { type, options });
  const first = tokens[0] ?? '';
  if (first !== 'SELECT' && first !== 'WITH') {
    return {
      ok: false,
      code: 'ONLY_SELECT_ALLOWED',
      error: '只允许执行 SELECT 查询（支持 WITH ... SELECT）。',
    };
  }
  if (first === 'WITH' && !tokens.includes('SELECT')) {
    return {
      ok: false,
      code: 'ONLY_SELECT_ALLOWED',
      error: 'WITH 语句的主体必须是 SELECT 查询。',
    };
  }

  const forbidden = tokens.find((token) => FORBIDDEN_KEYWORDS.has(token));
  if (forbidden) {
    return {
      ok: false,
      code: 'WRITE_KEYWORD_REJECTED',
      error: `只允许只读查询，检测到不允许的关键字：${forbidden}。`,
    };
  }

  return { ok: true, sql: text.trim(), dialect };
}

export default { validateReadonlyQuery, collectSqlTokens, READONLY_QUERY_TYPES, MAX_READONLY_SQL_LENGTH };

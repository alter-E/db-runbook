/**
 * 方言感知的 SQL 切分器。
 *
 * 这是执行引擎的地基：把上传的脚本切成可逐条执行的语句，并保留行号、偏移量、
 * 语句类型等信息，供执行进度、错误定位与幂等判断使用。
 *
 * 各数据库的切分规则差异很大，逐个说明：
 *   - 通用 SQL   ：分号结尾，需正确处理注释 / 引号 / 转义
 *   - PostgreSQL ：额外支持 $$..$$ 与 $tag$..$tag$ 美元引用（函数体里可以随便写分号）
 *   - MySQL      ：额外支持 # 行注释，以及 DELIMITER $$ 指令（存储过程必需）
 *   - SQL Server ：GO 是客户端批处理分隔符而非 T-SQL 语句，按行识别并切批
 *   - Oracle     ：PL/SQL 块（DECLARE/BEGIN/CREATE PROCEDURE...）用单独一行的 / 结束
 *   - MongoDB    ：不是 SQL，按「每行一条命令」切分
 *
 * 实现方式：单次线性扫描的状态机。不引入 SQL parser 依赖 —— 升级脚本的形态是
 * 可控的（我们自己切分、逐条发送），完备的语法分析器只会带来体积与升级成本。
 */

/** 统计文本中的换行数（用于把字符偏移换算成行号偏移） */
export function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1;
  }
  return count;
}

/** 各数据库类型使用的切分方言。数据库类型到方言的映射见 DIALECT_BY_TYPE */
export const DIALECT = {
  standard: 'standard',
  postgres: 'postgres',
  mysql: 'mysql',
  mssql: 'mssql',
  oracle: 'oracle',
  mongo: 'mongo',
};

/** connection.type / script.db_type -> 方言 */
export const DIALECT_BY_TYPE = {
  postgres: DIALECT.postgres,
  mysql: DIALECT.mysql,
  oceanbase: DIALECT.mysql, // OceanBase Oracle 模式的连接会在运行期改用 oracle 方言
  mssql: DIALECT.mssql,
  mongodb: DIALECT.mongo,
  sqlite: DIALECT.standard,
  any: DIALECT.standard,
};

export function dialectForType(type, options = {}) {
  if (type === 'oceanbase' && options.compatibilityMode === 'oracle') return DIALECT.oracle;
  return DIALECT_BY_TYPE[String(type ?? '').toLowerCase()] ?? DIALECT.standard;
}

const DIALECT_RULES = {
  [DIALECT.standard]: { lineComment: ['--'], blockComment: true, hashComment: false, dollarQuote: false, goBatch: false, slashTerminator: false, delimiterDirective: false, lineBased: false, beginEndBlocks: false },
  [DIALECT.postgres]: { lineComment: ['--'], blockComment: true, hashComment: false, dollarQuote: true, goBatch: false, slashTerminator: false, delimiterDirective: false, lineBased: false, beginEndBlocks: false },
  [DIALECT.mysql]: { lineComment: ['--', '#'], blockComment: true, hashComment: true, dollarQuote: false, goBatch: false, slashTerminator: false, delimiterDirective: true, lineBased: false, beginEndBlocks: false },
  // SQL Server：批处理里 CREATE PROCEDURE ... BEGIN ... END 是常见写法，
  // 块内的分号不能当成语句边界（块之间用 GO 分隔）
  [DIALECT.mssql]: { lineComment: ['--'], blockComment: true, hashComment: false, dollarQuote: false, goBatch: true, slashTerminator: false, delimiterDirective: false, lineBased: false, beginEndBlocks: true },
  // Oracle：裸 BEGIN ... END 匿名块同样需要保护块内分号
  [DIALECT.oracle]: { lineComment: ['--'], blockComment: true, hashComment: false, dollarQuote: false, goBatch: false, slashTerminator: true, delimiterDirective: false, lineBased: false, beginEndBlocks: true },
  [DIALECT.mongo]: { lineComment: ['//', '#'], blockComment: false, hashComment: true, dollarQuote: false, goBatch: false, slashTerminator: false, delimiterDirective: false, lineBased: true, beginEndBlocks: false },
};

/**
 * 统计一段 SQL 里 BEGIN 块尚未闭合的层数。
 *
 * 用于 SQL Server / Oracle 的裸 BEGIN...END 块：块内分号不是语句边界。
 * 需要跳过字符串、注释与带引号的标识符，避免把字面量里的 END 当关键字。
 * CASE ... END 表达式是配对的，BEGIN TRANSACTION / BEGIN TRY 不是块开始，
 * 这里都显式排除，保证计数不会因它们漂移。
 */
export function openBlockDepth(text) {
  const source = String(text ?? '');
  const NON_BLOCK_AFTER_BEGIN = new Set(['TRAN', 'TRANSACTION', 'TRY', 'CATCH', 'WORK', 'DISTRIBUTED']);

  let depth = 0;
  let i = 0;

  while (i < source.length) {
    const char = source[i];

    // 行注释
    if (char === '-' && source[i + 1] === '-') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    // 块注释
    if (char === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    // 字符串与带引号标识符
    if (char === "'" || char === '"' || char === '`') {
      const quote = char;
      i += 1;
      while (i < source.length) {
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
    if (char === '[') {
      const end = source.indexOf(']', i + 1);
      i = end === -1 ? source.length : end + 1;
      continue;
    }

    if (/[A-Za-z_]/.test(char)) {
      let start = i;
      while (i < source.length && /[\w$]/.test(source[i])) i += 1;
      const word = source.slice(start, i).toUpperCase();

      // END IF / END LOOP / END CASE 是整体关键字，不能各算一次增减
      const rest = source.slice(i).match(/^\s+(\w+)/);
      const nextWord = rest ? rest[1].toUpperCase() : '';
      const isCompoundEnd = word === 'END' && ['IF', 'LOOP', 'CASE', 'WHILE', 'REPEAT'].includes(nextWord);

      if (word === 'BEGIN') {
        const after = source.slice(i).match(/^\s+(\w+)/);
        const afterWord = after ? after[1].toUpperCase() : '';
        if (!NON_BLOCK_AFTER_BEGIN.has(afterWord)) depth += 1;
      } else if (word === 'END' && !isCompoundEnd) {
        depth -= 1;
      }
      continue;
    }

    i += 1;
  }

  return Math.max(0, depth);
}

// ---- 语句分类 ----

const DDL_KEYWORDS = new Set([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'COMMENT', 'GRANT', 'REVOKE',
]);
const DML_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT', 'LOAD']);
const QUERY_KEYWORDS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'PRAGMA', 'WITH', 'VALUES']);
const TX_KEYWORDS = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'SET', 'USE', 'DECLARE']);
const PLSQL_OBJECTS = new Set([
  'PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'PACKAGE BODY', 'LIBRARY', 'JAVA',
]);

/** 去掉开头的注释与空白，返回语句的有效起始文本（用于分类） */
function leadingCode(text) {
  let i = 0;
  const length = text.length;
  while (i < length) {
    const char = text[i];
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === '\f' || char === '\v') {
      i += 1;
      continue;
    }
    if (char === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? length : end + 1;
      continue;
    }
    if (char === '#') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? length : end + 1;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? length : end + 2;
      continue;
    }
    break;
  }
  return text.slice(i);
}

/** 判断语句种类：ddl / dml / query / transaction / plsql / command */
export function classifyStatement(text) {
  const code = leadingCode(text).trim();
  if (!code) return 'empty';

  const words = code.split(/[\s(]+/).filter(Boolean).map((w) => w.toUpperCase());
  const first = words[0] ?? '';

  if (first === 'CREATE' || first === 'ALTER' || first === 'DROP') {
    // CREATE OR REPLACE PROCEDURE / CREATE PACKAGE BODY ...
    const rest = words.slice(1).filter((w) => w !== 'OR' && w !== 'REPLACE' && w !== 'UNIQUE' && w !== 'TEMPORARY');
    const objectKind = rest[0] ?? '';
    const secondKind = rest[1] ?? '';
    if (PLSQL_OBJECTS.has(objectKind) || PLSQL_OBJECTS.has(`${objectKind} ${secondKind}`)) return 'plsql';
    if (first === 'CREATE' && (objectKind === 'TRIGGER')) return 'plsql';
  }

  if (first === 'DECLARE' || first === 'BEGIN') return 'plsql';
  if (DDL_KEYWORDS.has(first)) return 'ddl';
  if (DML_KEYWORDS.has(first)) return 'dml';
  if (QUERY_KEYWORDS.has(first)) return 'query';
  if (TX_KEYWORDS.has(first)) return 'transaction';
  return 'command';
}

/** PL/SQL 块（用 / 结束而不是分号） */
function isPlsqlBlock(text) {
  const code = leadingCode(text).trimStart();
  if (/^(DECLARE|BEGIN)\b/i.test(code)) return true;
  if (/^CREATE\s+(OR\s+REPLACE\s+)?(EDITIONABLE\s+|NONEDITIONABLE\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE|LIBRARY|JAVA)\b/i.test(code)) {
    return true;
  }
  return false;
}

/** MongoDB：一行一条命令 */
function classifyMongoLine(text) {
  const code = leadingCode(text).trim();
  if (!code) return 'empty';
  if (code.startsWith('{')) {
    const match = code.match(/"\s*(\w+)\s*"/);
    const command = match ? match[1] : '';
    if (['createIndexes', 'dropIndexes', 'drop', 'create', 'renameCollection', 'collMod'].includes(command)) return 'ddl';
    return 'command';
  }
  const match = code.match(/^(\w+)/);
  const command = match ? match[1] : '';
  if (['createCollection', 'createIndex', 'dropIndex', 'dropCollection', 'renameCollection'].includes(command)) return 'ddl';
  if (command === 'dropDatabase') return 'ddl';
  return 'command';
}

// ---- 扫描器 ----

class Scanner {
  constructor(text, dialect) {
    this.text = String(text ?? '');
    this.length = this.text.length;
    this.dialect = dialect;
    this.rules = DIALECT_RULES[dialect] ?? DIALECT_RULES[DIALECT.standard];
    this.pos = 0;
    this.line = 1;
    this.statements = [];
    this.statementStartPos = 0;
    this.statementStartLine = 1;
    this.delimiter = ';';
    this.stats = { comments: 0, strings: 0, directives: 0, batches: 0 };
  }

  /**
   * 逐字符推进，同时维护行号。
   *
   * 关键点：扫描主循环经常只前进 1 个字符，因此这里必须对每个被消费的字符判断换行，
   * 不能只按"整段跳过"的方式处理。
   * 约定：this.line 表示当前 pos 尚未被消费的那个字符所在的行号（1 起）。
   */
  advance(count = 1) {
    for (let i = 0; i < count && this.pos < this.length; i += 1) {
      if (this.text[this.pos] === '\n') this.line += 1;
      this.pos += 1;
    }
  }

  slice(start, end) {
    return this.text.slice(start, end);
  }

  /** 取当前行剩余内容（不含换行符） */
  currentLineRest() {
    const end = this.text.indexOf('\n', this.pos);
    return this.slice(this.pos, end === -1 ? this.length : end);
  }

  /** 当前是否位于行首（前面只有空白） */
  atLineStart() {
    let i = this.pos - 1;
    while (i >= 0) {
      const char = this.text[i];
      if (char === '\n') return true;
      if (char !== ' ' && char !== '\t' && char !== '\r') return false;
      i -= 1;
    }
    return true;
  }

  // ---- 跳过各类非代码片段，返回 true 表示已消费 ----
  // 注意：一律通过 advance() 消费，保证行号计数准确（跳过内容里往往含换行）

  /**
   * 丢弃"语句真正开始之前"的注释与空白，使语句内容的起始行号准确、
   * 且不会把前导注释当成语句正文（否则执行日志里每条语句前面都挂着一堆注释）。
   *
   * 只在注释位于行首时丢弃：`SELECT 1 /* 说明 *\/ GO` 这种行内注释要留在原地。
   */
  dropLeadingComments() {
    for (;;) {
      const start = this.pos;
      if (!this.atPhysicalLineStart()) return;
      if (!this.skipComments()) return;
      if (start === this.pos) return;

      // 丢掉注释后，若其后是空白则一并丢掉
      while (this.pos < this.length && /[ \t\r\n]/.test(this.text[this.pos])) this.advance(1);

      // 只有在尚未积累到语句正文时才把这些内容排除在语句之外
      if (this.slice(this.statementStartPos, start).trim() === '') {
        this.statementStartPos = this.pos;
        this.statementStartLine = this.line;
      }
    }
  }

  /** 物理行首（前面只有空白，且不关心上一个语句的残留） */
  atPhysicalLineStart() {
    let i = this.pos - 1;
    while (i >= 0) {
      const char = this.text[i];
      if (char === '\n') return true;
      if (char !== ' ' && char !== '\t' && char !== '\r') return false;
      i -= 1;
    }
    return true;
  }

  /** 消费从当前位置开始、可由 matcher 判定的片段 */
  consume(matcher) {
    const text = matcher(this.pos);
    if (!text) return false;
    this.advance(text.length);
    return true;
  }

  skipLineComment(prefix) {
    if (!this.text.startsWith(prefix, this.pos)) return false;
    // 标准 SQL 中 "--" 后面必须跟空白或行尾才是注释；这里放宽为总是注释，符合主流客户端行为
    this.consume((pos) => {
      const end = this.text.indexOf('\n', pos);
      return this.slice(pos, end === -1 ? this.length : end);
    });
    this.stats.comments += 1;
    return true;
  }

  skipBlockComment() {
    if (this.text[this.pos] !== '/' || this.text[this.pos + 1] !== '*') return false;

    // SQL Server 支持嵌套块注释；其它方言遇到第一个 */ 即结束
    const nested = this.dialect === DIALECT.mssql;
    this.consume((pos) => {
      let depth = 1;
      let i = pos + 2;
      while (i < this.length) {
        if (nested && this.text[i] === '/' && this.text[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (this.text[i] === '*' && this.text[i + 1] === '/') {
          depth -= 1;
          i += 2;
          if (depth === 0) break;
          continue;
        }
        i += 1;
      }
      return this.slice(pos, Math.min(i, this.length));
    });
    this.stats.comments += 1;
    return true;
  }

  /** 单引号字符串；MySQL / PostgreSQL 支持反斜杠转义，SQL Server 用 '' 转义 */
  skipSingleQuote() {
    if (this.text[this.pos] !== "'") return false;
    const backslashEscape = this.dialect === DIALECT.mysql || this.dialect === DIALECT.postgres;

    this.consume((pos) => {
      let i = pos + 1;
      while (i < this.length) {
        const char = this.text[i];
        if (backslashEscape && char === '\\') {
          i += 2;
          continue;
        }
        if (char === "'") {
          if (this.text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      return this.slice(pos, Math.min(i, this.length));
    });
    this.stats.strings += 1;
    return true;
  }

  /** 双引号 / 反引号 / 方括号标识符 */
  skipQuotedIdentifier(open, close) {
    if (this.text[this.pos] !== open) return false;

    this.consume((pos) => {
      let i = pos + 1;
      while (i < this.length) {
        if (this.text[i] === close) {
          if (this.text[i + 1] === close && open === close) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      return this.slice(pos, Math.min(i, this.length));
    });
    return true;
  }

  /** PostgreSQL 美元引用：$$...$$ 或 $tag$...$tag$ */
  skipDollarQuote() {
    if (this.text[this.pos] !== '$') return false;

    const matched = this.consume((pos) => {
      const match = this.slice(pos).match(/^\$([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*)?\$/);
      if (!match) return '';
      const tag = match[0];
      const end = this.text.indexOf(tag, pos + tag.length);
      return this.slice(pos, end === -1 ? this.length : end + tag.length);
    });
    if (matched) this.stats.strings += 1;
    return matched;
  }

  /** MySQL 的 DELIMITER 指令：切换语句结束符 */
  tryDelimiterDirective() {
    if (!this.rules.delimiterDirective || !this.atLineStart()) return false;
    const rest = this.currentLineRest();
    const match = rest.match(/^(\s*)DELIMITER\s+(\S+)\s*$/i);
    if (!match) return false;
    this.delimiter = match[2];
    this.stats.directives += 1;
    this.consumeDirectiveLine(rest);
    return true;
  }

  /**
   * 消费掉一行指令（DELIMITER / GO / /）的剩余部分，并把语句话头对齐到下一行。
   * 顺序很关键：必须先把换行消费掉再对齐行号，否则下一条语句会少算一行。
   */
  consumeDirectiveLine(rest) {
    this.advance(rest.length);
    this.markStatementStart();
  }

  /** SQL Server 的 GO 批处理分隔符：整行只有 GO（可带次数） */
  tryGoBatch() {
    if (!this.rules.goBatch || !this.atLineStart()) return false;
    const rest = this.currentLineRest();
    const match = rest.match(/^\s*GO\s*(\d+)?\s*(?:--.*)?$/i);
    if (!match) return false;

    this.emitStatement(this.pos, { forced: true, batch: true });
    this.stats.batches += 1;
    this.consumeDirectiveLine(rest);
    return true;
  }

  /** Oracle 的 / 结束符：单独一行，用于结束 PL/SQL 块 */
  trySlashTerminator() {
    if (!this.rules.slashTerminator || !this.atLineStart()) return false;
    const rest = this.currentLineRest();
    if (!/^\s*\/\s*$/.test(rest)) return false;

    const pending = this.slice(this.statementStartPos, this.pos);
    // 不是 PL/SQL 块却有 /：SQL*Plus 语义下这是重新执行缓冲区，这里按语句边界处理
    if (isPlsqlBlock(pending) || pending.trim()) {
      this.emitStatement(this.pos);
    }
    this.consumeDirectiveLine(rest);
    return true;
  }

  /** 判断当前位置是否命中当前语句结束符 */
  matchTerminator() {
    if (this.delimiter === ';') {
      return this.text[this.pos] === ';' ? 1 : 0;
    }
    return this.text.startsWith(this.delimiter, this.pos) ? this.delimiter.length : 0;
  }

  // ---- 产出语句 ----

  /**
   * 产出一条语句。
   *
   * 副作用：把语句话头移到 endPos。行号**不在这里更新** ——
   * 调用方往往紧接着还要消费语句结束符（分号、GO 行、/ 行），
   * 若这里就把行号推进到结束符之后，下一条语句的行号会整体偏移。
   * 因此统一由调用方在消费完结束符后调用 markStatementStart()。
   */
  emitStatement(endPos, { forced = false } = {}) {
    const raw = this.slice(this.statementStartPos, endPos);
    const leading = raw.length - raw.trimStart().length;
    const startPos = this.statementStartPos + leading;

    this.statementStartPos = endPos;

    const content = raw.trim();
    if (!content) return;
    // 纯注释块不产生语句
    if (!leadingCode(content).trim()) return;

    // 行号直接从内容反推，不依赖循环里维护的 line 计数器 ——
    // 计数器在"语句结束符之后、下一条语句正文之前"这段是滞后的（换行尚未消费），
    // 用它记录起始行号会整体偏移一行。
    const baseLine = this.statementStartLine;
    const startLine = baseLine + countNewlines(raw.slice(0, leading));
    const endLine = startLine + countNewlines(content);

    this.statements.push({
      index: this.statements.length + 1,
      content,
      raw: raw.trimEnd(),
      startLine,
      endLine,
      startOffset: startPos,
      kind: this.dialect === DIALECT.mongo ? classifyMongoLine(content) : classifyStatement(content),
      dialect: this.dialect,
      forced,
      length: content.length,
    });
  }

  /** 把语句话头对齐到当前位置（在消费完语句结束符之后调用） */
  markStatementStart() {
    this.statementStartPos = this.pos;
    this.statementStartLine = this.line;
  }

  /**
   * 统一跳过注释。
   * 必须放在扫描循环最前面：多行块注释会跨越换行，如果留到后面处理，
   * 行首判定（GO / DELIMITER / /）就会在注释中间误触发。
   */
  skipComments() {
    if (this.skipBlockComment()) return true;
    for (const prefix of this.rules.lineComment) {
      if (this.skipLineComment(prefix)) return true;
    }
    return false;
  }

  /** MongoDB 模式：按行切分 */
  scanLineBased() {
    while (this.pos < this.length) {
      // 丢弃行首注释与空白，避免多行注释把行边界与行号搅乱
      this.dropLeadingComments();

      const char = this.text[this.pos];
      if (char === '\n') {
        if (this.slice(this.statementStartPos, this.pos).trim()) {
          this.emitStatement(this.pos);
        }
        this.advance(1);
        this.markStatementStart();
        continue;
      }
      this.advance(1);
    }
    this.emitStatement(this.length);
  }

  scan() {
    if (this.rules.lineBased) {
      this.scanLineBased();
      return this.statements;
    }

    while (this.pos < this.length) {
      // 前导注释先剥离，保证行首指令判定看到的是真实代码，且语句内容不含前导注释
      this.dropLeadingComments();
      if (this.pos >= this.length) break;

      // 行首的指令（DELIMITER / GO / /），它们必须独占一行
      if (this.tryDelimiterDirective()) continue;
      if (this.tryGoBatch()) continue;
      if (this.trySlashTerminator()) continue;

      // 块注释 / 行注释（非行首的情况在这里消费）
      if (this.skipComments()) continue;

      if (this.rules.dollarQuote && this.skipDollarQuote()) continue;
      if (this.skipSingleQuote()) continue;
      if (this.dialect === DIALECT.mysql && this.skipQuotedIdentifier('`', '`')) continue;
      if (this.skipQuotedIdentifier('"', '"')) continue;
      if (this.dialect === DIALECT.mssql && this.skipQuotedIdentifier('[', ']')) continue;

      const terminatorLength = this.matchTerminator();
      if (terminatorLength > 0) {
        const pending = this.slice(this.statementStartPos, this.pos);
        // Oracle：PL/SQL 块内的分号不是语句结束（块用 / 结束）
        const insidePlsql = this.dialect === DIALECT.oracle && isPlsqlBlock(pending);
        // SQL Server / Oracle：裸 BEGIN...END 块内的分号同样不是边界
        const insideBlock = this.rules.beginEndBlocks && openBlockDepth(pending) > 0;

        if (!insidePlsql && !insideBlock) {
          this.emitStatement(this.pos);
          // 先消费结束符（可能含换行）再对齐行号，保证下一条语句行号正确
          this.advance(terminatorLength);
          this.markStatementStart();
          continue;
        }
      }

      this.advance(1);
    }

    // 结尾没有结束符的残余内容也要产出（并标记，便于提示用户）
    this.emitStatement(this.length);
    return this.statements;
  }
}

/**
 * 切分 SQL 脚本。
 *
 * @param {string} text 脚本内容
 * @param {object} [options]
 * @param {string} [options.dialect] 方言，见 DIALECT
 * @param {string} [options.type]    数据库类型（与 dialect 二选一，type 会被映射为方言）
 * @returns {{dialect: string, statements: object[], count: number, stats: object}}
 */
export function splitSql(text, options = {}) {
  const dialect = options.dialect ?? dialectForType(options.type, options);
  const scanner = new Scanner(text, dialect);
  const statements = scanner.scan();

  const byKind = {};
  const byLine = {};
  for (const statement of statements) {
    byKind[statement.kind] = (byKind[statement.kind] ?? 0) + 1;
    byLine[statement.startLine] = (byLine[statement.startLine] ?? 0) + 1;
  }

  return {
    dialect,
    statements,
    count: statements.length,
    stats: {
      ...scanner.stats,
      lines: String(text ?? '').split('\n').length,
      bytes: Buffer.byteLength(String(text ?? ''), 'utf8'),
      byKind,
      // 同一行出现多条语句的情况，提示用户脚本可能是压缩格式
      multipleStatementsOnSameLine: Object.values(byLine).some((n) => n > 1),
      unterminated: statements.some((s) => s.forced === false && !/[;\n]/.test(s.raw.slice(-1))),
    },
  };
}

/**
 * 生成用于界面预览与执行记录的摘要。
 * @param {string} text
 * @param {object} options
 * @param {number} [options.head] 开头展示多少条
 * @param {number} [options.tail] 结尾展示多少条
 */
export function inspectSql(text, options = {}) {
  const { head = 20, tail = 5 } = options;
  const result = splitSql(text, options);

  const preview = (statement) => ({
    index: statement.index,
    kind: statement.kind,
    startLine: statement.startLine,
    endLine: statement.endLine,
    length: statement.length,
    preview: statement.content.length > 160 ? `${statement.content.slice(0, 160)}…` : statement.content,
  });

  return {
    dialect: result.dialect,
    count: result.count,
    stats: result.stats,
    head: result.statements.slice(0, head).map(preview),
    tail: tail > 0 && result.count > head ? result.statements.slice(-tail).map(preview) : [],
    truncated: result.count > head + tail,
  };
}

export default { splitSql, inspectSql, classifyStatement, dialectForType, DIALECT, DIALECT_BY_TYPE };

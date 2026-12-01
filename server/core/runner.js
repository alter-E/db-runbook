/**
 * 单个脚本在单个目标库上的执行器。
 *
 * 两种执行策略，取决于目标数据库的 DDL 事务能力：
 *
 *   transactional（PostgreSQL / SQL Server / SQLite / OceanBase-Oracle 模式）
 *     整个脚本包在一个事务里：任一条语句失败 -> 整体回滚 -> 数据库回到脚本执行前的状态。
 *     表现：语句统计数仍是切分总数，但实际生效的语句为 0，会明确提示"已回滚"。
 *
 *   statement-by-statement（MySQL / OceanBase-MySQL 模式 / MongoDB）
 *     逐条执行并提交，失败即停止。因为 DDL 会隐式提交，无法回滚，
 *     只能如实记录"已执行到第几条"，由使用者决定如何补救。
 *
 * 取消：每条语句之前检查取消信号，因此"随时停止"是语句粒度生效的。
 */
import { splitSql } from './sql-splitter.js';
import { getDriver } from '../drivers/index.js';

export const EXECUTION_STRATEGY = {
  transactional: 'transactional',
  single: 'single',
};

/**
 * 解析一个连接应使用的切分方言与执行策略。
 * OceanBase 需要看兼容模式：MySQL 模式不支持 DDL 事务，Oracle 模式支持。
 */
export function resolveExecutionProfile(connection) {
  const type = String(connection.type ?? '').toLowerCase();
  const compatibilityMode = connection.options?.compatibilityMode;
  const driver = getDriver(type);

  const capabilities =
    typeof driver.capabilitiesFor === 'function'
      ? driver.capabilitiesFor({
          host: connection.host,
          port: connection.port,
          username: connection.username,
          database: connection.database,
          options: connection.options ?? {},
        })
      : (driver.capabilities ?? {});

  const dialect =
    type === 'oceanbase' && compatibilityMode === 'oracle'
      ? 'oracle'
      : type === 'oceanbase'
        ? 'mysql'
        : (driver.dialect ?? driver.type);

  const transactionalDdl = capabilities.transactionalDdl === true;
  const typeLabel =
    type === 'oceanbase'
      ? `OceanBase（${compatibilityMode === 'oracle' ? 'Oracle' : 'MySQL'} 模式）`
      : (driver.label ?? type);

  return {
    type,
    typeLabel,
    dialect,
    transactionalDdl,
    strategy: transactionalDdl ? EXECUTION_STRATEGY.transactional : EXECUTION_STRATEGY.single,
    // OceanBase 用 mysql2 建连时仍要带上兼容模式，因此传回完整 options
    driverConfig: {
      host: connection.host,
      port: connection.port,
      username: connection.username,
      password: connection.password,
      database: connection.database,
      options: connection.options ?? {},
    },
  };
}

/** 把超时包装成 Promise，避免单条语句永久挂住 */
function withTimeout(promise, timeoutMs, label) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超过 ${timeoutMs}ms 未返回，已放弃等待`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 让出一次事件循环。
 *
 * 为什么必须有：SQLite 驱动（node:sqlite）是**同步** API，await 切换不出事件循环，
 * 执行脚本期间整个服务都无法响应任何请求 —— 实测一个 5.4 秒的脚本会让服务
 * 5.4 秒内不处理任何 HTTP 请求，结果是"停止"按钮点了也没用
 * （请求要等服务跑完才能被处理，那时任务已经结束了）。
 *
 * 服务端数据库驱动（pg/mysql2/mssql/mongodb）本身是异步的，不依赖这个让出，
 * 但统一加上没有代价：每条语句多一次 setImmediate 而已。
 */
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** 兼容 async 生成器：让 driver.execute 返回值可以是 promise */
const awaitValue = (value) => (value && typeof value.then === 'function' ? value : Promise.resolve(value));

/**
 * 执行一个脚本。
 *
 * @param {object} options
 * @param {object} options.connection      连接（含明文密码）
 * @param {string} options.sql             脚本全文
 * @param {AbortSignal|{aborted:boolean}} [options.signal] 取消信号
 * @param {number} [options.statementTimeoutMs] 单条语句超时
 * @param {(event: object) => void} [options.onEvent] 事件回调（语句完成、日志、进度）
 * @returns {Promise<object>} 结构化执行结果
 */
export async function executeScript(options) {
  const {
    connection,
    sql,
    signal,
    statementTimeoutMs = 0,
    onEvent = () => {},
    dryRun = false,
  } = options;

  const profile = resolveExecutionProfile(connection);
  const startedAt = Date.now();

  const emit = (type, payload = {}) => {
    try {
      onEvent({ type, ...payload });
    } catch {
      /* 事件回调不应影响执行 */
    }
  };

  const isAborted = () => signal?.aborted === true;

  const split = splitSql(sql, { dialect: profile.dialect });
  const statements = split.statements;

  const result = {
    connectionId: connection.id,
    connectionName: connection.name,
    type: profile.type,
    typeLabel: profile.typeLabel,
    dialect: profile.dialect,
    strategy: profile.strategy,
    transactional: profile.transactionalDdl,
    statementsTotal: statements.length,
    statementsDone: 0,
    rowsAffected: 0,
    durationMs: 0,
    status: 'success',
    dryRun: false,
    error: null,
    errorStatement: null,
    errorLine: null,
    failedStatementIndex: null,
    rolledBack: false,
    byKind: split.stats.byKind,
  };

  emit('split', { total: statements.length, dialect: profile.dialect, strategy: profile.strategy });

  if (dryRun) {
    // 注意：预演的 status 保持为 success。
    // 任务状态的汇总逻辑只认 success/failed/cancelled/skipped 这几种终态，
    // 若这里返回 'dry-run'，任务会永远停留在"执行中"。
    // "这是预演"通过独立的 dryRun 字段表达。
    result.status = 'success';
    result.dryRun = true;
    result.statementsDone = statements.length;
    result.durationMs = Date.now() - startedAt;
    emit('log', {
      level: 'info',
      message: `预演模式：脚本切分为 ${statements.length} 条语句（方言 ${profile.dialect}），未连接目标库、未执行任何语句`,
    });
    return result;
  }

  if (statements.length === 0) {
    result.durationMs = Date.now() - startedAt;
    emit('log', { level: 'warn', message: '脚本切分后没有任何可执行语句' });
    return result;
  }

  const driver = getDriver(profile.type);
  let session = null;

  try {
    session = await driver.connect(profile.driverConfig);
    emit('log', { level: 'debug', message: `已连接 ${profile.typeLabel}，切分方言 ${profile.dialect}` });
  } catch (err) {
    result.status = 'failed';
    result.error = `连接失败：${err.message}`;
    result.durationMs = Date.now() - startedAt;
    return result;
  }

  const runOne = async (statement, index) => {
    const label = `第 ${index + 1} 条语句（第 ${statement.startLine} 行）`;
    let value;
    try {
      value = await withTimeout(awaitValue(session.execute(statement.content)), statementTimeoutMs, label);
    } catch (err) {
      // 把"哪条语句失败"记在错误对象上：失败时 statementsDone 还没 +1，
      // 上层若靠计数器反推会定位到上一条甚至是空，这里直接带上准确位置
      err.statementIndex = index;
      err.statement = statement;
      throw err;
    }
    const rows = Number(value?.rowsAffected ?? 0);
    if (Number.isFinite(rows)) result.rowsAffected += rows;
    result.statementsDone = index + 1;
    emit('statement', {
      index: index + 1,
      total: statements.length,
      kind: statement.kind,
      startLine: statement.startLine,
      rowsAffected: Number.isFinite(rows) ? rows : null,
      durationMs: value?.durationMs ?? null,
    });
    return value;
  };

  try {
    if (profile.transactionalDdl) {
      // --- 事务策略：整体成功或整体回滚 ---
      await awaitValue(session.execute('BEGIN'));
      for (let i = 0; i < statements.length; i += 1) {
        // 先让出事件循环，再检查取消标志：
        // 这样停止请求（同步驱动下也要靠事件循环）才有机会被处理到
        await yieldToEventLoop();
        if (isAborted()) {
          await awaitValue(session.execute('ROLLBACK')).catch(() => {});
          result.status = 'cancelled';
          result.rolledBack = true;
          emit('log', {
            level: 'warn',
            message: `收到停止请求，已在第 ${i} 条语句后回滚（该库不支持部分生效）`,
          });
          break;
        }
        await runOne(statements[i], i);
      }

      if (result.status === 'success') {
        await awaitValue(session.execute('COMMIT'));
        emit('log', { level: 'info', message: `事务提交成功，共 ${statements.length} 条语句` });
      }
    } else {
      // --- 逐句策略：失败即停，已执行的无法回滚 ---
      for (let i = 0; i < statements.length; i += 1) {
        await yieldToEventLoop();
        if (isAborted()) {
          result.status = 'cancelled';
          emit('log', {
            level: 'warn',
            message: `收到停止请求，已停止在第 ${i} 条语句之前（已执行的 ${i} 条已提交，无法回滚）`,
          });
          break;
        }
        await runOne(statements[i], i);
      }
    }
  } catch (err) {
    // 优先使用执行器回填的准确位置；兼容其它驱动未回填的情况
    const failedIndex = Number.isInteger(err.statementIndex)
      ? err.statementIndex
      : Math.min(Math.max(result.statementsDone, 0), statements.length - 1);
    const statement = err.statement ?? statements[failedIndex];

    result.status = 'failed';
    result.error = err.message;
    result.errorStatement = statement?.content ? statement.content.slice(0, 2000) : null;
    result.errorLine = statement?.startLine ?? null;
    result.failedStatementIndex = Number.isInteger(err.statementIndex) ? err.statementIndex + 1 : null;
    emit('log', { level: 'error', message: `执行失败：${err.message}` });
    if (statement) {
      emit('log', {
        level: 'error',
        message: `失败语句位于第 ${statement.startLine} 行（第 ${statement.index} 条，类型 ${statement.kind}）`,
      });
    }

    if (profile.transactionalDdl) {
      try {
        await awaitValue(session.execute('ROLLBACK'));
        result.rolledBack = true;
        emit('log', { level: 'info', message: '已在事务中回滚，数据库保持执行前的状态' });
      } catch (rollbackError) {
        emit('log', { level: 'error', message: `回滚失败：${rollbackError.message}` });
      }
    } else {
      emit('log', {
        level: 'warn',
        message: `${profile.typeLabel} 的 DDL 无法回滚，已生效的 ${result.statementsDone} 条语句保持提交状态`,
      });
    }
  } finally {
    if (session) {
      try {
        await session.close();
      } catch (err) {
        emit('log', { level: 'debug', message: `关闭连接时出错：${err.message}` });
      }
    }
  }

  result.durationMs = Date.now() - startedAt;
  return result;
}

export default { executeScript, resolveExecutionProfile, EXECUTION_STRATEGY };

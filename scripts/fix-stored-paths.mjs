#!/usr/bin/env node
/**
 * 就地修正元数据库里指向"旧数据目录"的路径（不搬迁文件）。
 *
 * 使用场景：数据目录已经搬到新位置，但库里还有按旧位置记录的绝对路径
 * （例如 SQLite 连接的 database_name、脚本的 stored_path），导致连接显示离线。
 *
 * 用法：
 *   node scripts/fix-stored-paths.mjs --from "D:\project\tools\db-runbook\data"          # 预演
 *   node scripts/fix-stored-paths.mjs --from "D:\project\tools\db-runbook\data" --apply  # 实际修正
 *
 * --from 省略时，会尝试从库中的路径本身推断（取出现次数最多的公共父目录）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_MARKER = '<data>';

function parseArgs(argv) {
  const options = { apply: false, from: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--from') options.from = argv[++i];
    else if (arg.startsWith('--from=')) options.from = arg.slice(7);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const log = (msg) => console.log(`[fix-paths] ${msg}`);

// 数据目录以 .env / 环境变量为准（与服务端同一套配置）
const { default: config } = await import('../server/config.js');
const dataDir = config.dataDir;
const dbFile = config.metaDbPath;

log(`当前数据目录：${dataDir}`);
log(`元数据库    ：${dbFile}`);
log(`模式        ：${options.apply ? '实际修正' : '预演（加 --apply 才写库）'}`);

if (!fs.existsSync(dbFile)) {
  console.error(`未找到元数据库：${dbFile}`);
  process.exit(1);
}

// 服务运行中改库容易与 WAL 打架，因此要求先停服务
if (fs.existsSync(config.pidFile)) {
  const pid = Number.parseInt(fs.readFileSync(config.pidFile, 'utf8').trim().split(/\s+/)[0], 10);
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch {
    /* 已退出 */
  }
  if (alive) {
    console.error(`服务仍在运行（PID ${pid}），请先执行：npm run stop`);
    process.exit(1);
  }
}

const oldDir = options.from ? path.resolve(options.from) : null;
if (options.from && !oldDir) {
  console.error('--from 参数无效');
  process.exit(1);
}
log(`旧数据目录  ：${oldDir ?? '（未指定，将按库中路径推断）'}`);

/** 把指向旧目录的绝对路径改写为 <data>/... */
function planFor(rawValue) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return null;
  if (raw === ':memory:' || raw.startsWith('file::memory:')) return null;
  if (raw.startsWith(`${DATA_MARKER}/`)) return null;
  if (!path.isAbsolute(raw)) return null;

  const resolved = path.resolve(raw);
  // 已经在新数据目录内：只需要换成标记形式
  const relativeToNew = path.relative(dataDir, resolved);
  if (relativeToNew && !relativeToNew.startsWith('..') && !path.isAbsolute(relativeToNew)) {
    return `${DATA_MARKER}/${relativeToNew.split(path.sep).join('/')}`;
  }
  if (!oldDir) return null;
  const relativeToOld = path.relative(oldDir, resolved);
  if (!relativeToOld || relativeToOld.startsWith('..') || path.isAbsolute(relativeToOld)) return null;
  return `${DATA_MARKER}/${relativeToOld.split(path.sep).join('/')}`;
}

const db = new DatabaseSync(dbFile);
const plan = [];
try {
  for (const table of [
    { name: 'connection', key: 'database_name', label: '连接' },
    { name: 'script', key: 'stored_path', label: '脚本' },
  ]) {
    const rows = db.prepare(`SELECT id, ${table.key} AS value FROM ${table.name}`).all();
    for (const row of rows) {
      const to = planFor(row.value);
      if (!to) continue;
      plan.push({ table: table.name, key: table.key, id: row.id, label: table.label, from: row.value, to });
    }
  }

  if (plan.length === 0) {
    // 不指定 --from 时无法推断旧目录，此时至少要把"可疑的库外绝对路径"报出来，
    // 否则使用者会以为一切正常。
    const suspicious = [];
    for (const table of [
      { name: 'connection', key: 'database_name', label: '连接' },
      { name: 'script', key: 'stored_path', label: '脚本' },
    ]) {
      for (const row of db.prepare(`SELECT id, ${table.key} AS value FROM ${table.name}`).all()) {
        const raw = String(row.value ?? '').trim();
        if (!raw || raw.startsWith(`${DATA_MARKER}/`)) continue;
        if (raw === ':memory:' || raw.startsWith('file::memory:')) continue;
        if (!path.isAbsolute(raw)) continue;
        const relativeToNew = path.relative(dataDir, path.resolve(raw));
        if (relativeToNew && !relativeToNew.startsWith('..') && !path.isAbsolute(relativeToNew)) continue;
        suspicious.push({ label: table.label, id: row.id, value: raw, exists: fs.existsSync(raw) });
      }
    }

    if (suspicious.length === 0) {
      log('\n没有发现需要修正的路径 —— 库中路径都已指向当前数据目录。');
    } else {
      log(`\n没有可直接修正的路径，但发现 ${suspicious.length} 条指向数据目录之外的绝对路径：`);
      for (const item of suspicious) {
        console.log(`  ${item.label} #${item.id}  ${item.exists ? '（文件存在）' : '（文件不存在）'}`);
        console.log(`      ${item.value}`);
      }
      console.log('');
      log('若这些路径指向的是"迁移前的旧数据目录"，请显式指定它再执行：');
      log(`  node scripts/fix-stored-paths.mjs --from "<旧数据目录>" --apply`);
      log('若确实指向数据目录之外的正常文件，则无需处理。');
    }
  } else {
    log(`\n发现 ${plan.length} 条需要修正的路径：`);
    for (const item of plan) {
      console.log(`  ${item.label} #${item.id}`);
      console.log(`      ${item.from}`);
      console.log(`   -> ${item.to}`);
      const target = path.join(dataDir, item.to.slice(DATA_MARKER.length + 1).split('/').join(path.sep));
      if (!fs.existsSync(target)) console.log(`      ! 目标文件不存在：${target}`);
    }
  }

  if (options.apply && plan.length > 0) {
    db.exec('BEGIN');
    try {
      for (const item of plan) {
        db.prepare(`UPDATE ${item.table} SET ${item.key} = ? WHERE id = ?`).run(item.to, item.id);
      }
      db.exec('COMMIT');
      log(`\n已修正 ${plan.length} 条路径`);
    } catch (err) {
      db.exec('ROLLBACK');
      console.error(`修正失败，已回滚：${err.message}`);
      process.exitCode = 1;
    }
  } else if (!options.apply && plan.length > 0) {
    log('\n预演结束，未写库。确认无误后加 --apply 执行。');
  }
} finally {
  db.close();
}

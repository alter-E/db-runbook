#!/usr/bin/env node
/**
 * 数据目录迁移脚本：把 data/ 搬到新位置，并就地修正元数据库里的脚本路径。
 *
 * 为什么需要专门处理路径：script.stored_path 记录的是脚本文件位置。
 * 老版本存"相对项目根"的路径（data/scripts/xxx.sql），一旦 data/ 被搬走，
 * 这些引用就会指向已不存在的旧位置，所有脚本预览/执行都会失败。
 * 现在存储格式改为 <data>/scripts/xxx.sql，本脚本负责把历史数据改写成新格式。
 *
 * 用法：
 *   node scripts/migrate-data-dir.mjs --to D:\local-storage\db-runbook            # 预演
 *   node scripts/migrate-data-dir.mjs --to D:\local-storage\db-runbook --apply    # 实际执行
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_MARKER = '<data>';

function parseArgs(argv) {
  const options = { apply: false, to: null, keepOld: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--keep-old') options.keepOld = true;
    else if (arg === '--to') options.to = argv[++i];
    else if (arg.startsWith('--to=')) options.to = arg.slice(5);
  }
  return options;
}

const log = (msg) => console.log(`[migrate] ${msg}`);
const step = (msg) => console.log(`\n--- ${msg} ---`);

const options = parseArgs(process.argv.slice(2));
if (!options.to) {
  console.error('缺少目标目录：node scripts/migrate-data-dir.mjs --to <目录> [--apply] [--keep-old]');
  process.exit(1);
}

const sourceDir = path.resolve(projectRoot, 'data');
const targetDir = path.resolve(options.to);

log(`项目根目录：${projectRoot}`);
log(`源数据目录：${sourceDir}`);
log(`目标目录  ：${targetDir}`);
log(`模式      ：${options.apply ? '实际执行' : '预演（加 --apply 才会真的搬）'}`);

if (sourceDir === targetDir) {
  log('源目录与目标目录相同，无需迁移。');
  process.exit(0);
}
if (!fs.existsSync(sourceDir)) {
  log(`源数据目录不存在（${sourceDir}），无需迁移。`);
  process.exit(0);
}

// ---------- 1. 检查服务是否已停止 ----------
step('1. 检查服务状态');
const pidFile = path.join(sourceDir, 'runbook.pid');
let running = false;
if (fs.existsSync(pidFile)) {
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/)[0], 10);
  if (Number.isFinite(pid)) {
    try {
      process.kill(pid, 0);
      running = true;
      log(`检测到服务仍在运行（PID ${pid}）`);
    } catch {
      log(`PID 文件记录的进程 ${pid} 已不存在，视为已停止`);
    }
  }
}
if (running) {
  console.error('请先停止服务：npm run stop');
  process.exit(1);
}
log('服务已停止，可以安全迁移');

// ---------- 2. 规划文件搬迁 ----------
step('2. 规划文件搬迁');
fs.mkdirSync(targetDir, { recursive: true });

/** 递归列出源目录下所有文件（相对路径） */
function listFiles(root, current = '') {
  const result = [];
  for (const entry of fs.readdirSync(path.join(root, current), { withFileTypes: true })) {
    const relative = current ? path.join(current, entry.name) : entry.name;
    if (entry.isDirectory()) result.push(...listFiles(root, relative));
    else result.push(relative);
  }
  return result;
}

const files = listFiles(sourceDir);
let totalBytes = 0;
const conflicts = [];
for (const relative of files) {
  totalBytes += fs.statSync(path.join(sourceDir, relative)).size;
  if (fs.existsSync(path.join(targetDir, relative))) conflicts.push(relative);
}
log(`待搬迁文件：${files.length} 个，共 ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
log(`其中脚本文件：${files.filter((f) => f.startsWith('scripts' + path.sep)).length} 个`);

if (conflicts.length > 0) {
  console.error(`目标目录已存在同名文件，为避免覆盖已中止：`);
  for (const item of conflicts.slice(0, 10)) console.error(`  ${item}`);
  console.error('请先清理目标目录，或换一个目录。');
  process.exit(1);
}
log('目标目录无同名文件冲突');

// ---------- 3. 检查库里的路径类字段 ----------
step('3. 检查元数据库里的路径');
const sourceDb = path.join(sourceDir, 'meta.db');
let pathPlan = [];
let connectionPlan = [];
if (fs.existsSync(sourceDb)) {
  const db = new DatabaseSync(sourceDb);
  try {
    // WAL 里可能还有未落主库的数据，迁移前先合并回主库
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      log('已执行 WAL checkpoint，把预写日志合并回主库');
    } catch (err) {
      log(`WAL checkpoint 跳过：${err.message}`);
    }

    /** 把一条路径改写为标记形式；无法归属到数据目录时返回 null（保持不变） */
    const planPath = (stored) => {
      const raw = String(stored ?? '');
      if (!raw) return null;
      if (raw === ':memory:' || raw.startsWith('file::memory:')) return null;
      if (raw.startsWith(`${DATA_MARKER}/`)) return null;
      const absolute = path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw);
      const relative = path.relative(sourceDir, absolute);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
      return `${DATA_MARKER}/${relative.split(path.sep).join('/')}`;
    };

    // --- 3.1 脚本文件路径 ---
    const scripts = db.prepare('SELECT id, name, stored_path FROM script').all();
    log(`script 表共 ${scripts.length} 条记录`);
    pathPlan = scripts.map((row) => {
      const to = planPath(row.stored_path);
      return { id: row.id, name: row.name, from: row.stored_path, to: to ?? row.stored_path, changed: Boolean(to) };
    });
    for (const item of pathPlan) {
      if (!item.changed) continue;
      console.log(`  script #${item.id} ${item.name}`);
      console.log(`      ${item.from}`);
      console.log(`   -> ${item.to}`);
    }
    if (pathPlan.every((item) => !item.changed)) log('  没有需要改写的脚本路径');

    // --- 3.2 连接里的数据库文件路径（SQLite 等本地文件库）---
    const connections = db.prepare('SELECT id, name, type, database_name FROM connection').all();
    log(`connection 表共 ${connections.length} 条记录`);
    connectionPlan = connections
      .map((row) => {
        const to = planPath(row.database_name);
        return {
          id: row.id,
          name: row.name,
          type: row.type,
          from: row.database_name,
          to: to ?? row.database_name,
          changed: Boolean(to),
        };
      })
      .filter((item) => item.changed);
    for (const item of connectionPlan) {
      console.log(`  connection #${item.id} ${item.name} (${item.type})`);
      console.log(`      ${item.from}`);
      console.log(`   -> ${item.to}`);
    }
    if (connectionPlan.length === 0) log('  没有需要改写的连接路径');

    // --- 3.3 核对目标文件是否都存在 ---
    let missing = 0;
    for (const item of [...pathPlan, ...connectionPlan]) {
      if (!item.changed) continue;
      const target = path.join(sourceDir, item.to.slice(DATA_MARKER.length + 1).split('/').join(path.sep));
      if (!fs.existsSync(target)) {
        missing += 1;
        console.log(`      ! 源文件不存在：${target}`);
      }
    }
    log(missing === 0 ? '所有引用到的文件都在，可安全迁移' : `有 ${missing} 个文件缺失（迁移仍会继续，缺失的引用会在使用时提示）`);
  } finally {
    db.close();
  }
} else {
  log('未找到 meta.db，跳过路径检查');
}

if (!options.apply) {
  step('预演结束');
  log('未做任何改动。确认无误后加 --apply 实际执行：');
  log(`  node scripts/migrate-data-dir.mjs --to "${targetDir}" --apply`);
  process.exit(0);
}

// ---------- 4. 搬迁文件 ----------
step('4. 搬迁文件');
for (const relative of files) {
  const from = path.join(sourceDir, relative);
  const to = path.join(targetDir, relative);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}
log(`已移动 ${files.length} 个文件到 ${targetDir}`);

// WAL 文件已 checkpoint，残留的 -wal/-shm 随文件一起搬走也无影响；清理掉避免误读
for (const suffix of ['-wal', '-shm']) {
  const stale = path.join(targetDir, `meta.db${suffix}`);
  if (fs.existsSync(stale) && fs.statSync(stale).size === 0) {
    fs.rmSync(stale, { force: true });
    log(`清理空文件 meta.db${suffix}`);
  }
}

// 旧实例的 PID 文件不应带到新位置（新实例会自己写）
const stalePid = path.join(targetDir, 'runbook.pid');
if (fs.existsSync(stalePid)) {
  fs.rmSync(stalePid, { force: true });
  log('已删除旧实例的 runbook.pid');
}

// ---------- 5. 改写库里的路径 ----------
step('5. 改写元数据库里的路径');
const targetDb = path.join(targetDir, 'meta.db');
const needsRewrite = pathPlan.some((item) => item.changed) || connectionPlan.length > 0;
if (needsRewrite) {
  const db = new DatabaseSync(targetDb);
  try {
    db.exec('BEGIN');
    const updateScript = db.prepare('UPDATE script SET stored_path = ? WHERE id = ?');
    const updateConnection = db.prepare('UPDATE connection SET database_name = ? WHERE id = ?');
    let changed = 0;
    for (const item of pathPlan) {
      if (!item.changed) continue;
      updateScript.run(item.to, item.id);
      changed += 1;
    }
    for (const item of connectionPlan) {
      updateConnection.run(item.to, item.id);
      changed += 1;
    }
    db.exec('COMMIT');
    log(`已改写 ${changed} 条记录（脚本 ${pathPlan.filter((i) => i.changed).length} 条、连接 ${connectionPlan.length} 条）`);
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    console.error(`改写失败：${err.message}`);
    db.close();
    process.exit(1);
  } finally {
    db.close();
  }
} else {
  log('没有需要改写的记录');
}

// ---------- 6. 写入 .env ----------
step('6. 写入项目 .env');
const envFile = path.join(projectRoot, '.env');
const line = `RUNBOOK_DATA_DIR=${targetDir}`;
if (fs.existsSync(envFile)) {
  const content = fs.readFileSync(envFile, 'utf8');
  if (/^RUNBOOK_DATA_DIR=/m.test(content)) {
    fs.writeFileSync(envFile, content.replace(/^RUNBOOK_DATA_DIR=.*$/m, line), 'utf8');
    log(`已更新 .env 中的 RUNBOOK_DATA_DIR=${targetDir}`);
  } else {
    fs.writeFileSync(envFile, `${content.trimEnd()}\n\n# 数据目录\n${line}\n`, 'utf8');
    log(`已向 .env 追加 RUNBOOK_DATA_DIR=${targetDir}`);
  }
} else {
  fs.writeFileSync(
    envFile,
    `# DB-Runbook 本地配置（该文件已被 git 忽略）\n\n# 数据目录：元数据库、上传的脚本、日志、令牌都在这里\n${line}\n`,
    'utf8',
  );
  log(`已创建 .env 并写入 RUNBOOK_DATA_DIR=${targetDir}`);
}

// ---------- 7. 清理旧目录 ----------
step('7. 清理旧目录');
const leftovers = fs.existsSync(sourceDir) ? fs.readdirSync(sourceDir) : [];
if (leftovers.length === 0) {
  fs.rmSync(sourceDir, { recursive: true, force: true });
  log('旧 data/ 目录已删除');
} else if (options.keepOld) {
  log(`保留了旧目录，其中还有 ${leftovers.length} 项：${leftovers.join(', ')}`);
} else {
  fs.rmSync(sourceDir, { recursive: true, force: true });
  log(`旧 data/ 目录已删除（含 ${leftovers.length} 项残留）`);
}

step('迁移完成');
log(`数据现在位于：${targetDir}`);
log('下一步：npm run start:bg  然后访问 http://127.0.0.1:8787 确认连接与脚本都还在');
log('若确认无误，可提交 .env.example 的记录性改动（.env 本身不会进 git）');

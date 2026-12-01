// 在临时环境里验证迁移脚本的路径改写逻辑（不触碰真实数据）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const projectRoot = path.resolve('.');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'runbook-migrate-test-'));
const srcData = path.join(base, 'data');
const dstData = path.join(base, 'new-storage');

const log = (msg) => console.log(`  ${msg}`);
let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

// 构造：一个带脚本记录的数据目录，stored_path 用**老格式**（相对项目根）
fs.mkdirSync(path.join(srcData, 'scripts'), { recursive: true });
const scriptFiles = [
  '073c21a9-4e27-4fa9-9f20-8381db429d83__order_upgrade.sql',
  'abc12345-0000-0000-0000-000000000000__big_script.sql',
];
for (const file of scriptFiles) {
  fs.writeFileSync(path.join(srcData, 'scripts', file), 'SELECT 1;\n', 'utf8');
}

const db = new DatabaseSync(path.join(srcData, 'meta.db'));
db.exec(`
  CREATE TABLE script (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    db_type TEXT DEFAULT 'any',
    stored_path TEXT NOT NULL,
    size_bytes INTEGER DEFAULT 0,
    sha256 TEXT
  );
  CREATE TABLE connection (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, type TEXT);
`);
const insert = db.prepare('INSERT INTO script (name, db_type, stored_path, size_bytes) VALUES (?,?,?,?)');
// 老格式：相对项目根
insert.run('老格式脚本', 'postgres', `data/scripts/${scriptFiles[0]}`, 9);
// 老格式但用反斜杠（Windows 上可能出现）
insert.run('老格式反斜杠', 'mysql', `data\\scripts\\${scriptFiles[1]}`, 9);
// 已经是新格式（模拟重复迁移）
insert.run('已迁移脚本', 'mssql', `<data>/scripts/${scriptFiles[0]}`, 9);
// 目录外的绝对路径（不应被改写）
const outsideFile = path.join(base, 'outside.sql');
fs.writeFileSync(outsideFile, 'SELECT 2;\n', 'utf8');
insert.run('目录外脚本', 'sqlite', outsideFile, 9);
db.prepare('INSERT INTO connection (name, type) VALUES (?,?)').run('演示连接', 'sqlite');
db.close();

log(`临时环境：${base}`);
log(`构造了 4 条脚本记录（老格式 / 老格式反斜杠 / 新格式 / 目录外绝对路径）`);

// 运行迁移（项目根参数通过 cwd 传递，脚本内部用自身位置推项目根，
// 因此这里用一个薄包装：把脚本复制到临时项目结构下的 scripts/ 里执行）
const fakeProject = path.join(base, 'project');
fs.mkdirSync(path.join(fakeProject, 'scripts'), { recursive: true });
fs.cpSync(path.join(projectRoot, 'scripts', 'migrate-data-dir.mjs'), path.join(fakeProject, 'scripts', 'migrate-data-dir.mjs'));
// 迁移脚本按 __dirname/.. 作为项目根，因此要把源 data 放到 fakeProject 下
fs.cpSync(srcData, path.join(fakeProject, 'data'), { recursive: true });

console.log('\n--- 执行迁移（--apply）---');
const result = spawnSync(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', path.join(fakeProject, 'scripts', 'migrate-data-dir.mjs'), '--to', dstData, '--apply'],
  { cwd: fakeProject, encoding: 'utf8' },
);
const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
console.log(output.split('\n').filter((l) => l.trim()).map((l) => `  ${l}`).join('\n'));

console.log('\n--- 校验结果 ---');
check('迁移命令退出码为 0', result.status === 0, String(result.status));

const migratedDb = path.join(dstData, 'meta.db');
check('元数据库已搬到新位置', fs.existsSync(migratedDb), migratedDb);

const verify = new DatabaseSync(migratedDb, { readOnly: true });
const rows = verify.prepare('SELECT id, name, stored_path FROM script ORDER BY id').all();
verify.close();

const byName = Object.fromEntries(rows.map((r) => [r.name, r.stored_path]));
check('老格式（相对项目根）已改写为标记路径', byName['老格式脚本'] === `<data>/scripts/${scriptFiles[0]}`, byName['老格式脚本']);
check(
  '老格式反斜杠也已正确改写',
  byName['老格式反斜杠'] === `<data>/scripts/${scriptFiles[1]}`,
  byName['老格式反斜杠'],
);
check('新格式保持不变（可重复迁移）', byName['已迁移脚本'] === `<data>/scripts/${scriptFiles[0]}`, byName['已迁移脚本']);
check('目录外的绝对路径未被改动', byName['目录外脚本'] === outsideFile, byName['目录外脚本']);

check('脚本文件已随目录搬迁', fs.existsSync(path.join(dstData, 'scripts', scriptFiles[0])));
check('连接数据仍在', (() => {
  const d = new DatabaseSync(migratedDb, { readOnly: true });
  const count = d.prepare('SELECT count(*) AS c FROM connection').get().c;
  d.close();
  return count === 1;
})());
check('.env 已写入 RUNBOOK_DATA_DIR', (() => {
  const envFile = path.join(fakeProject, '.env');
  return fs.existsSync(envFile) && fs.readFileSync(envFile, 'utf8').includes(`RUNBOOK_DATA_DIR=${dstData}`);
})());
check('旧 data 目录已清理', !fs.existsSync(path.join(fakeProject, 'data')));

// 关键：用新的存储格式能否解析回真实文件
console.log('\n--- 校验路径解析（<data> 标记 -> 绝对路径）---');
process.env.RUNBOOK_DATA_DIR = dstData;
const { toAbsolutePath, isDataMarkerPath } = await import(
  `file://${path.join(projectRoot, 'server', 'services', 'script-store.js').replace(/\\/g, '/')}`
);
for (const [, stored] of Object.entries(byName)) {
  if (!isDataMarkerPath(stored)) continue;
  const resolved = toAbsolutePath(stored);
  check(`标记路径可解析到真实文件`, fs.existsSync(resolved), resolved.replace(dstData, '<新数据目录>'));
}

fs.rmSync(base, { recursive: true, force: true });
console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

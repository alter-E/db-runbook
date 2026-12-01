// 准备一个本地 SQLite 演示库 + 一条示例连接，方便第一次打开页面就能看到"在线"状态。
// 用法：npm run seed        （服务需已在运行）
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BASE, dataDir, readToken, tokenFile } from './_shared.mjs';

const dbFile = path.join(dataDir, 'demo-local.sqlite');

const log = (msg) => console.log(`[seed] ${msg}`);

// 1. 建演示库（幂等）
const db = new DatabaseSync(dbFile);
db.exec(`
  CREATE TABLE IF NOT EXISTS schema_version (
    version    TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS demo_order (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no   TEXT NOT NULL UNIQUE,
    amount     REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
`);
db.prepare(
  `INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, datetime('now','localtime'))`,
).run('1.0.0');
db.close();
log(`演示数据库已就绪：${dbFile}`);

// 2. 建示例连接（已存在则跳过）
if (!fs.existsSync(tokenFile)) {
  log(`未找到访问令牌：${tokenFile} —— 请先启动服务（npm run start:bg）`);
  process.exit(1);
}
const token = readToken();

const call = async (method, apiPath, body) => {
  const res = await fetch(`${BASE}/api${apiPath}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-runbook-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const existing = await fetch(`${BASE}/api/connections`).then((r) => r.json());
if (existing.data.some((c) => c.name === '本地演示库')) {
  log('示例连接「本地演示库」已存在，跳过创建');
} else {
  const created = await call('POST', '/connections', {
    name: '本地演示库',
    type: 'sqlite',
    database: dbFile,
    groupName: '示例',
    remark: '脚手架自带的本地 SQLite 库，可直接用于验证升级脚本',
    testAfterCreate: true,
  });
  if (created.status !== 201) {
    log(`创建示例连接失败：${created.body?.error}`);
    process.exit(1);
  }
  log(`示例连接已创建：id=${created.body.data.id}，状态=${created.body.data.status}（${created.body.data.statusMessage}）`);
}

log(`打开 ${BASE} 即可看到连接列表`);

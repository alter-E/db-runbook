#!/usr/bin/env node
/**
 * 构建前端。
 *
 * 既作为 `npm run build` 的入口，也被 `npm run prepare`（npm install 之后自动执行）
 * 调用，因此必须"可失败但退出码为 0"：本地工具场景下，
 * `npm i --omit=dev`（不带 devDependencies）不应该因为缺少 vite 而让整个安装失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const isPrepare = process.env.npm_lifecycle_event === 'prepare';
const indexFile = path.join(root, 'web', 'dist', 'index.html');

const log = (msg) => console.log(`[build-web] ${msg}`);

/** 优雅跳过：prepare 阶段失败不阻断安装 */
function skip(reason) {
  if (isPrepare && fs.existsSync(indexFile)) {
    log(`${reason}；已存在历史构建产物 web/dist，跳过构建（安装继续）。`);
    process.exit(0);
  }
  if (isPrepare) {
    log(`跳过前端构建：${reason}`);
    log('服务端仍可启动，页面会提示"前端资源尚未构建"。需要页面时执行：npm run build');
    process.exit(0);
  }
  log(`构建失败：${reason}`);
  process.exit(1);
}

const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
if (!fs.existsSync(viteBin)) {
  skip('未安装 vite（可能是 npm i --omit=dev）');
}

log('开始构建前端（vite build）…');
const started = Date.now();
// 注意：vite 从 cwd 查找 vite.config.js，因此必须以 web/ 为工作目录执行。
const result = spawnSync(process.execPath, [viteBin, 'build'], {
  cwd: path.join(root, 'web'),
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production' },
});

if (result.error) skip(`无法执行 vite：${result.error.message}`);
if (result.status !== 0) skip(`vite build 退出码 ${result.status}`);

if (!fs.existsSync(indexFile)) skip('构建结束但未生成 web/dist/index.html');

const size = (function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSize(full) : fs.statSync(full).size;
  }
  return total;
})(path.join(root, 'web', 'dist'));

log(`构建完成：web/dist（${(size / 1024).toFixed(1)} KB，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);

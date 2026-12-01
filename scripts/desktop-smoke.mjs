#!/usr/bin/env node
/**
 * Electron 桌面壳冒烟测试。
 * 使用临时数据目录启动隐藏窗口，验证后端子进程、页面加载和优雅退出。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronExe = require('electron');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-runbook-desktop-'));
const desktopEnv = {
  ...process.env,
  RUNBOOK_DESKTOP_USER_DATA_DIR: dataDir,
  RUNBOOK_DESKTOP_FORCE_USER_DATA: '1',
};
delete desktopEnv.RUNBOOK_DATA_DIR;

const child = spawn(electronExe, ['.', '--smoke-test'], {
  cwd: root,
  windowsHide: true,
  env: desktopEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});

let output = '';
let errorOutput = '';
child.stdout.on('data', (chunk) => {
  const text = String(chunk);
  output += text;
  process.stdout.write(text);
});
child.stderr.on('data', (chunk) => {
  const text = String(chunk);
  errorOutput += text;
  process.stderr.write(text);
});

const timeout = setTimeout(() => {
  console.error('桌面冒烟测试超时');
  child.kill();
}, 60000);

child.on('exit', (code) => {
  clearTimeout(timeout);
  const ok = code === 0 && output.includes('DESKTOP_SMOKE_OK');
  console.log(`\n桌面冒烟测试：${ok ? '通过' : '失败'}`);
  if (!ok && errorOutput) console.error(errorOutput.trim());
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exitCode = ok ? 0 : 1;
});

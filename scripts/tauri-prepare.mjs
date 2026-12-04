#!/usr/bin/env node
/** Prepare production resources for the Tauri desktop bundle. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resourceRoot = path.join(root, 'src-tauri', 'resources');
const appRoot = path.join(resourceRoot, 'app');

const log = (message) => console.log(`[tauri-prepare] ${message}`);

if (!resourceRoot.startsWith(root + path.sep)) {
  throw new Error(`Unsafe resource directory: ${resourceRoot}`);
}

fs.rmSync(appRoot, { recursive: true, force: true });
fs.mkdirSync(appRoot, { recursive: true });

for (const item of ['server', 'web/dist', 'package.json', 'package-lock.json']) {
  const source = path.join(root, ...item.split('/'));
  const target = path.join(appRoot, ...item.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
}

log('Installing production dependencies');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const installed = spawnSync(npm, ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd: appRoot,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (installed.status !== 0) throw new Error(`npm ci failed with exit code ${installed.status}`);

function pruneNodeModules(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (['test', 'tests', 'docs', 'examples', '__tests__'].includes(entry.name)) {
        fs.rmSync(full, { recursive: true, force: true });
      } else if (path.relative(path.join(appRoot, 'node_modules'), full) === '@types') {
        fs.rmSync(full, { recursive: true, force: true });
      } else {
        pruneNodeModules(full);
      }
      continue;
    }
    if (/\.(map|d\.ts|ts)$/i.test(entry.name)) fs.rmSync(full, { force: true });
  }
}

pruneNodeModules(path.join(appRoot, 'node_modules'));

const oracleRelease = path.join(appRoot, 'node_modules', 'oracledb', 'build', 'Release');
if (fs.existsSync(oracleRelease)) {
  for (const entry of fs.readdirSync(oracleRelease)) {
    if (/-(darwin|linux)-/.test(entry)) fs.rmSync(path.join(oracleRelease, entry), { force: true });
  }
}

const nodeTarget = path.join(resourceRoot, 'node.exe');
fs.copyFileSync(process.execPath, nodeTarget);
log(`Prepared ${resourceRoot}`);

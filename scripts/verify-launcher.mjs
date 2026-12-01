// 一键启动脚本验收：文件格式、入口可执行性、幂等性
//
// 为什么这些细节要专门验收：双击入口是使用者最先接触的东西，
// 而 .bat/.vbs 对文件格式极其敏感，踩过的坑：
//   - .bat 用 LF 换行 -> cmd.exe 只认首行，后续命令被当成路径（报一堆"不是内部或外部命令"）
//   - .vbs 含非 ASCII -> Windows Script Host 按 ANSI 码页读取，报"未终止的字符串常量"
// 这两类问题在编辑器里看不出来，只有实际执行才暴露，所以用断言固化下来。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const bytes = (file) => fs.readFileSync(path.join(projectRoot, file));

/** 统计换行：返回 { crlf, loneLf } */
function lineEndings(buffer) {
  let crlf = 0;
  let loneLf = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 10) {
      if (i > 0 && buffer[i - 1] === 13) crlf += 1;
      else loneLf += 1;
    }
  }
  return { crlf, loneLf };
}

const countNonAscii = (buffer) => buffer.reduce((sum, byte) => sum + (byte > 127 ? 1 : 0), 0);

// ---------- 1. 文件存在 ----------
for (const file of ['start.bat', 'start.vbs', 'stop.bat', 'scripts/start.mjs']) {
  check(`${file} 存在`, fs.existsSync(path.join(projectRoot, file)));
}

// ---------- 2. 换行符 ----------
console.log('\n--- 文件格式 ---');
for (const file of ['start.bat', 'stop.bat', 'start.vbs']) {
  const endings = lineEndings(bytes(file));
  check(
    `${file} 使用 CRLF 换行`,
    endings.crlf > 0 && endings.loneLf === 0,
    `CRLF=${endings.crlf} 单独LF=${endings.loneLf}`,
  );
}

// ---------- 3. .vbs 必须是纯 ASCII ----------
const vbsBytes = bytes('start.vbs');
const nonAscii = countNonAscii(vbsBytes);
check('start.vbs 为纯 ASCII（避免 WSH 按 ANSI 码页读取出错）', nonAscii === 0, `非 ASCII 字节 ${nonAscii}`);

// ---------- 4. .bat 必须能真正执行（而不只是存在）----------
console.log('\n--- 入口可执行性 ---');
const help = spawnSync('cmd', ['/c', 'start.bat', '--help'], {
  cwd: projectRoot,
  encoding: 'utf8',
});
const helpOutput = `${help.stdout ?? ''}${help.stderr ?? ''}`;
check('start.bat --help 正常返回', help.status === 0, `退出码 ${help.status}`);
check(
  'start.bat 完整解析了脚本（没有"不是内部或外部命令"这类 cmd 解析错误）',
  !/不是内部或外部命令|is not recognized as an internal/i.test(helpOutput),
  helpOutput.split('\n').find((l) => /not recognized|不是内部/.test(l)) ?? '',
);
check('start.bat 输出了帮助信息', /一键启动|--no-browser/.test(helpOutput));

const vbs = spawnSync('cscript', ['//nologo', 'start.vbs'], {
  cwd: projectRoot,
  encoding: 'utf8',
  timeout: 120000,
});
const vbsOutput = `${vbs.stdout ?? ''}${vbs.stderr ?? ''}`;
check(
  'start.vbs 可被 cscript 解析执行（无脚本错误）',
  !/Microsoft VBScript|Script Error|错误/i.test(vbsOutput),
  vbsOutput.split('\n').filter(Boolean)[0] ?? '',
);

// ---------- 5. 幂等性：服务已在运行时重复启动不应报错 ----------
console.log('\n--- 幂等性（服务已在运行时）---');
const health = await fetch('http://127.0.0.1:8787/api/health')
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);

if (!health) {
  check('服务未运行，跳过重复启动检查（提示：先执行 npm run launch）', true, '已跳过');
} else {
  const again = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/start.mjs', '--no-browser'], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 60000,
  });
  const output = `${again.stdout ?? ''}${again.stderr ?? ''}`;
  check('重复一键启动退出码为 0', again.status === 0, `退出码 ${again.status}`);
  check('识别出服务已在运行', /服务已在运行/.test(output), '复用已有实例');
  check('未重复拉起新实例', !/服务已启动（PID/.test(output));

  const after = await fetch('http://127.0.0.1:8787/api/health').then((r) => r.json());
  check('原实例 PID 未变化', after.service?.pid === health.service?.pid, `${health.service?.pid} -> ${after.service?.pid}`);
}

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

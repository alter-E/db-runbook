// 前端页面冒烟检查：确认 HTML 引用的构建产物可访问，且产物包含各视图代码
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.RUNBOOK_BASE || 'http://127.0.0.1:8787';
let failures = 0;
const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const html = await (await fetch(`${BASE}/`)).text();
const jsPath = html.match(/src="([^"]+\.js)"/)?.[1];
const cssPath = html.match(/href="([^"]+\.css)"/)?.[1];

check('页面引用了构建产物', Boolean(jsPath && cssPath), `${jsPath} / ${cssPath}`);

const js = jsPath ? await (await fetch(`${BASE}${jsPath}`)).text() : '';
const css = cssPath ? await (await fetch(`${BASE}${cssPath}`)).text() : '';

// 页面上的关键文案应当出现在产物里（说明对应视图确实被打包）
const expectedTexts = [
  '数据库连接',
  '升级脚本',
  '升级任务',
  '仪表盘',
  '刷新全部状态',
  '导入 / 导出',
  '从连接配置快速识别',
  '执行矩阵',
  '重试失败项',
  '预演',
  '按语句',
  '归档',
  '关联脚本',
];
for (const text of expectedTexts) {
  check(`产物包含文案「${text}」`, js.includes(text));
}

// 驱动相关文案来自后端元数据而非前端硬编码 —— 从接口验证
const driverTypes = await (await fetch(`${BASE}/api/meta/driver-types`)).json();
const driverJson = JSON.stringify(driverTypes);
check('接口下发 OceanBase 驱动', driverJson.includes('OceanBase'));
check(
  '接口下发兼容模式选项（2881 / 2883）',
  driverJson.includes('兼容模式') && driverJson.includes('2881') && driverJson.includes('2883'),
);

// 六类驱动的表单占位（来自驱动元数据的动态渲染，这里只验证前端不硬编码类型）
check('前端未硬编码驱动列表（由接口下发）', js.includes('/meta/driver-types'), '调用驱动元数据接口');

// 样式产物应当包含布局相关类
check('样式产物包含布局类', css.includes('sidebar') || css.includes('layout'));

// 与本地磁盘上的构建产物比对，避免服务器还在托管旧版本
const distDir = path.resolve('web/dist');
const localJs = fs.existsSync(distDir)
  ? fs.readdirSync(path.join(distDir, 'assets')).filter((f) => f.endsWith('.js'))
  : [];
check(
  '服务托管的产物与本地构建一致',
  localJs.length === 0 || localJs.includes(path.basename(jsPath ?? '')),
  localJs.join(', '),
);

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exitCode = failures === 0 ? 0 : 1;

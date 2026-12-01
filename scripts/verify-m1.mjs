// M1 验收脚本：验证服务接口与前端静态资源可访问
// 用法：node scripts/verify-m1.mjs [baseUrl]
const base = process.argv[2] || 'http://127.0.0.1:8787';
let failures = 0;

const check = (label, ok, detail) => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? `  ${detail}` : ''}`);
  if (!ok) failures += 1;
};

async function main() {
  console.log(`验收目标：${base}\n`);

  // 1. 健康检查
  const healthRes = await fetch(`${base}/api/health`);
  const health = await healthRes.json();
  check('GET /api/health 返回 200', healthRes.status === 200, `status=${healthRes.status}`);
  check('ok=true（元数据库可读）', health.ok === true, `metaError=${health.metaError}`);
  check(
    '元数据库结构已迁移到最新版本且表已建齐',
    // 不写死版本号：迁移会随版本增加，写死会让每次加迁移都误报
    health.meta?.userVersion === health.meta?.schemaVersion && health.meta?.tables?.length === 7,
    `user_version=${health.meta?.userVersion}, schemaVersion=${health.meta?.schemaVersion}, tables=${health.meta?.tables?.join(',')}`,
  );

  // 2. 首页
  const indexRes = await fetch(`${base}/`);
  const html = await indexRes.text();
  check('GET / 返回前端页面', indexRes.status === 200 && html.includes('<div id="app">'), `${html.length}B`);

  const jsPath = html.match(/src="([^"]+\.js)"/)?.[1];
  const cssPath = html.match(/href="([^"]+\.css)"/)?.[1];
  check('页面引用了构建产物 js/css', Boolean(jsPath && cssPath), `${jsPath} / ${cssPath}`);

  for (const asset of [jsPath, cssPath].filter(Boolean)) {
    const res = await fetch(`${base}${asset}`);
    const buf = await res.arrayBuffer();
    check(`静态资源可访问 ${asset}`, res.status === 200 && buf.byteLength > 0, `${buf.byteLength}B`);
  }

  // 3. 前端构建产物确实包含 Vue 应用代码
  if (jsPath) {
    const code = await (await fetch(`${base}${jsPath}`)).text();
    check('构建产物包含应用代码（DB-Runbook 文案）', code.includes('DB-Runbook'));
  }

  // 4. SPA 回退
  const spaRes = await fetch(`${base}/jobs/123`);
  const spaHtml = await spaRes.text();
  check('SPA 回退返回 index.html', spaRes.status === 200 && spaHtml.includes('<div id="app">'));

  // 5. 未知接口返回 JSON 404
  const nfRes = await fetch(`${base}/api/not-exist`);
  const nfBody = await nfRes.json().catch(() => null);
  check(
    '未知接口返回 JSON 404',
    nfRes.status === 404 && nfBody?.ok === false,
    JSON.stringify(nfBody),
  );

  // 6. 仅监听本地回环
  check('监听地址为本机回环', ['127.0.0.1', 'localhost', '::1'].includes(health.service.host), health.service.host);

  console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
  // 不使用 process.exit()：Windows 上在 undici 句柄关闭过程中强制退出会触发 libuv 断言。
  // 设置退出码后让事件循环自然结束。
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`验收脚本执行失败：${err.message}`);
  process.exit(1);
});

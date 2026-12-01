// 用 Vue 官方编译器定位模板语法错误（比在浏览器里猜快得多）
import fs from 'node:fs';
import path from 'node:path';
import { parse, compileTemplate } from 'vue/compiler-sfc';

const roots = ['web/src/views', 'web/src/components'];
let bad = 0;

for (const root of roots) {
  for (const file of fs.readdirSync(root)) {
    if (!file.endsWith('.vue')) continue;
    const full = path.join(root, file);
    const source = fs.readFileSync(full, 'utf8');
    const { descriptor, errors } = parse(source, { filename: full });

    if (errors.length > 0) {
      bad += 1;
      console.log(`✖ ${full}`);
      for (const err of errors) console.log(`   解析错误: ${err.message} (行 ${err.loc?.start?.line})`);
      continue;
    }

    const result = compileTemplate({
      source: descriptor.template.content,
      filename: full,
      id: file,
    });
    if (result.errors.length > 0) {
      bad += 1;
      console.log(`✖ ${full}`);
      for (const err of result.errors) {
        console.log(`   模板错误: ${err.message ?? err} (行 ${err.loc?.start?.line ?? '?'})`);
      }
    } else {
      console.log(`✔ ${full}`);
    }
  }
}

console.log(bad === 0 ? '\n全部 SFC 模板编译通过 ✅' : `\n${bad} 个文件有模板错误 ❌`);
process.exitCode = bad === 0 ? 0 : 1;

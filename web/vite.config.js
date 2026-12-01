import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const webRoot = path.dirname(fileURLToPath(import.meta.url));

// 开发态（npm run dev）：前端跑在 5180，/api 代理到后端 8787
// 生产态（npm start）：后端直接托管本配置构建出的 web/dist
export default defineConfig({
  root: webRoot,
  plugins: [vue()],
  build: {
    outDir: path.join(webRoot, 'dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: false,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.RUNBOOK_PORT || 8787}`,
        changeOrigin: false,
      },
    },
  },
});

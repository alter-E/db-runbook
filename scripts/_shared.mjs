/**
 * 验收脚本共用的路径解析。
 *
 * 不能硬编码 `data/`：数据目录可以通过 RUNBOOK_DATA_DIR 搬走
 * （例如 D:\local-storage\db-runbook），硬编码会让所有验收脚本在迁移后全部失效。
 * 这里直接复用服务端的配置模块，保证与运行中的服务看到同一个目录。
 */
import fs from 'node:fs';
import path from 'node:path';

import config from '../server/config.js';

export const BASE = process.env.RUNBOOK_BASE || `http://${config.host}:${config.port}`;

/** 数据目录（与运行中的服务一致） */
export const dataDir = config.dataDir;

/** 本地访问令牌文件 */
export const tokenFile = config.localTokenFile;

/** 读取本地访问令牌；文件不存在时给出可操作的提示 */
export function readToken() {
  if (!fs.existsSync(tokenFile)) {
    throw new Error(
      `未找到本地访问令牌：${tokenFile}\n` +
        '请先启动服务（npm run start:bg）；若刚迁移过数据目录，请确认 .env 里的 RUNBOOK_DATA_DIR 正确。',
    );
  }
  return fs.readFileSync(tokenFile, 'utf8').trim();
}

/** 数据目录下的临时工作目录（验收脚本用完即删） */
export const workDir = (name) => path.join(dataDir, name);

export { config };
export default { BASE, dataDir, tokenFile, readToken, workDir };

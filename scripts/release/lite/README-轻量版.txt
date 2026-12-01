DB-Runbook 轻量版
=================

轻量版只包含项目源码、锁文件、构建产物和启动脚本，不包含 Node.js 与 node_modules。

运行要求
--------
- Windows x64
- Node.js 22.5 或更高版本
- npm（随 Node.js 一起安装）
- 首次安装依赖时需要可访问 npm 仓库的网络

快速开始
--------
1. 将整个 ZIP 解压到一个可写目录，例如 D:\Tools\DB-Runbook。
2. 双击 start.bat。
3. 首次启动会自动执行 npm install --omit=dev 安装生产依赖，然后启动服务并打开浏览器。
4. 也可以先在当前目录打开命令行手动执行 npm install --omit=dev，再双击 start.bat。
5. 如需无控制台窗口启动，双击 start.vbs。
6. 停止服务请双击 stop.bat；查看状态请双击 status.bat。
7. 默认访问地址：http://127.0.0.1:8787

重要说明
--------
- 运行数据保存在程序目录下的 data 文件夹，升级时请保留。
- 本压缩包不包含开发机的 .env 和任何本地数据库连接信息。
- 如需修改端口或数据目录，可将 .env.example 复制为 .env 后按需修改。
- 如果 8787 端口被占用，可在命令行运行：start.bat --port 8790
- 若 npm install 失败，请检查 Node.js 版本、网络和 npm registry 配置。
- 请始终先完整解压再运行，不要直接在 ZIP 预览窗口中双击。

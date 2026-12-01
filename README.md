# DB-Runbook

数据库升级脚本管理平台：集中管理多类型数据库连接、上传升级脚本、编排升级任务并执行，全程留痕。
**仅在本机运行**（默认只监听 `127.0.0.1`）。

---

## 快速开始

### 方式一：一键启动（推荐，双击即可）

Windows 下直接双击项目根目录的 **`start.bat`**，它会自动完成：

```
[1/4] 检查运行环境       Node 版本、数据目录、端口
[2/4] 检查依赖与前端资源  缺失则自动 npm install / 构建前端
[3/4] 检查服务状态       已在运行则直接打开页面，不重复启动
[4/4] 后台启动           等待健康检查通过
就绪  访问地址：http://127.0.0.1:8787   （自动打开浏览器）
```

| 入口 | 用途 |
|---|---|
| `start.bat` | 一键启动，显示完整过程（排错时用它） |
| `start.vbs` | 一键启动，**不显示控制台窗口**；可右键"发送到 → 桌面快捷方式" |
| `stop.bat` | 优雅停止服务 |

启动参数（可选，直接双击时不需要）：

```bat
start.bat --no-browser      :: 不自动打开浏览器
start.bat --foreground      :: 前台运行，Ctrl+C 停止
start.bat --port 8790       :: 指定端口
start.bat --force-install   :: 强制重装依赖
```

等价的命令行方式：`npm run launch`

### 方式二：命令行

```bash
git clone <repo>            # 或直接使用本地目录
cd db-runbook
npm install                 # 装完会自动构建前端（prepare 钩子）
npm start                   # 前台启动，浏览器打开 http://127.0.0.1:8787
```

就这两步。想后台常驻运行：

```bash
npm run start:bg            # 后台启动，日志写 <数据目录>/logs/server.log
npm run stop                # 优雅停止
npm run status              # 查看运行状态
npm run restart             # 重启
```

第一次使用可以先灌一条示例连接（本地 SQLite 库，开箱即在线）：

```bash
npm run seed                # 需要服务已在运行
```

### 方式三：Electron 桌面应用

Electron 模式启动后看到的是独立桌面窗口，不再出现浏览器地址栏。应用内部仍会启动一个仅监听 `127.0.0.1` 的本地服务，但端口自动分配并由桌面进程管理。

```bash
npm install
npm run desktop        # 构建前端并启动桌面应用
npm run desktop:smoke  # 无界面冒烟测试：后端子进程、页面加载、优雅退出
npm run package:desktop
```

桌面应用的数据目录规则：

- 安装版和便携版默认都使用 Electron 用户数据目录下的 `data`（Windows 通常为 `%APPDATA%\db-runbook\data`），因此升级、替换 EXE 或移动便携包后数据不会跟着丢失。
- 显式设置 `RUNBOOK_DATA_DIR` 时始终以该目录为准；开发模式也会读取项目 `.env`。
- 桌面进程会检查 `runbook.pid`，避免和另一个使用同一数据目录的实例同时写元数据库。

关闭窗口时会先请求后端优雅停止；若仍有任务执行，会弹窗确认后再停止任务并退出。

**环境要求**：Node.js ≥ 22.5（元数据库使用内置 `node:sqlite`，无需任何原生编译）。
本机实测 Node v24.9.0 通过。六类数据库驱动均已验证**无需原生编译**即可安装
（Oracle 使用 `oracledb` 的 thin 模式，不需要 Oracle Instant Client）。

### 启动方式的几个保障

| 场景 | 命令 | 说明 |
|---|---|---|
| 一键启动（Windows） | 双击 `start.bat` | 自动检查环境、装依赖、启动、开浏览器 |
| 静默启动 | 双击 `start.vbs` | 同上，但不显示控制台窗口 |
| 只跑服务 | `npm start` | 单进程，同时提供 API 与前端页面，**不需要**单独起前端 |
| 前端没构建过 | `npm start` | 启动时若检测到 `web/dist` 缺失会自动构建一次再启动 |
| 前端改代码 | `npm run dev` | 一条命令并行起后端 + Vite（HMR），`/api` 自动代理到后端 |
| 忘装 devDependencies | `npm install --omit=dev` | 服务照常启动，页面会提示执行 `npm run build` |

前端构建产物 `web/dist` **已提交进 git**，因此拉取代码后即使不装前端工具链也能直接看到页面。

---

## 功能一览

| 页面 | 能做什么 |
|---|---|
| **仪表盘** | 服务状态、连接/脚本/任务总览、最近执行记录、已连通数据库列表 |
| **数据库连接** | 六类数据库的新增/编辑/删除、命令/YAML 快速识别、按分组折叠展示、单个测试、全量刷新、状态自动监测、配置导入/导出 |
| **SQL 查询** | 指定数据库执行只读查询、表格展示结果、记录成功/失败/拒绝日志 |
| **升级脚本** | 文件拖拽/多选上传、在线编辑器直接编写 SQL、按方言切分预览、关联备份/回滚脚本、修改适用类型、归档/取消归档、删除 |
| **升级任务** | 四步创建向导（目标库支持按分组批量选择）、执行矩阵预览、升级/备份/回滚、停止/重试、实时日志 |

典型使用流程：**配置连接 → 上传脚本 → 新建任务（选脚本 + 选目标库）→ 开始执行 → 看进度/日志**。

---

## 支持的数据库

| 类型 | 驱动 | 默认端口 | 失败可回滚 | 说明 |
|---|---|---|---|---|
| PostgreSQL | `pg` | 5432 | ✅ | DDL 支持事务，脚本可整体回滚 |
| MySQL / MariaDB | `mysql2` | 3306 | ❌ | DDL 隐式提交，失败即停止并记录边界 |
| **OceanBase** | `mysql2` / `oracledb` | **2881 / 2883** | 视模式 | **双兼容模式**，见下 |
| SQL Server | `mssql` | 1433 | ✅ | 脚本按 `GO` 分批 |
| MongoDB | `mongodb` | 27017 | ❌ | 脚本按「每行一条命令」执行 |
| SQLite | 内置 `node:sqlite` | — | ✅ | 本地文件库，无需服务端 |

### OceanBase 双兼容模式

| 兼容模式 | 默认端口 | 用户名字段 | 底层驱动 |
|---|---|---|---|
| **MySQL 模式** | 2881 | `用户名@租户名`（如 `root@sys`） | `mysql2` |
| **Oracle 模式** | 2883 | `用户名@租户名#集群名` | `oracledb`（thin，免 Instant Client） |

切换兼容模式时端口会**自动跟随切换**（2881 ↔ 2883）；手填过其它端口则不会被覆盖。
测试连接后会显示兼容模式、OB 版本、租户名与集群名，便于确认连对了租户。

---

## 数据库连接管理

**连接状态刻意分四态**，因为它决定排障方向：

| 状态 | 含义 |
|---|---|
| `online` 在线 | 连接与认证均成功，显示服务端版本与往返延迟 |
| `offline` 离线 | 网络不通 / 端口拒绝 / 超时 |
| `error` 配置异常 | 认证失败、库不存在等 —— **网络是通的**，配置要改 |
| `unknown` 未检测 | 刚创建或已停用，尚未检测 |

**自动监测**：默认每 30 秒后台探测所有启用连接并写回状态，页面每 10 秒同步一次。
可关闭或调整间隔（见配置表）。

**分组折叠**：连接列表按 `groupName` 分组展示，没有分组的连接归入「未分组」；每组显示连接数与在线数，
支持单组折叠/展开以及一键全部折叠。搜索或筛选时会自动展开结果所在分组。

**新增一种数据库类型**：在 `server/drivers/` 新增一个文件并在 `drivers/index.js` 注册一行即可，
连接表单、状态监测、任务引擎都会自动适配（表单字段由驱动声明驱动渲染）。
若是**文件型**数据库（像 SQLite 那样用文件路径当库），还要在 `drivers/index.js` 的
`FILE_BASED_TYPES` 里登记，否则它的"库名"会被错误地当成文件路径处理。

### 导入 / 导出连接配置

连接页右上角的 **「导入 / 导出」** 可以把全部连接配置保存为 JSON，再导入到另一台机器，
适合换机、备份或批量初始化测试环境。

- 导出时可选择是否包含数据库密码。包含密码可做到“导入后直接测试”，但 JSON 中会是**明文密码**，
  只应通过可信介质传输；不包含密码时，导入后需要逐个编辑补填。
- 导出接口要求本地访问令牌，不会把密码暴露给普通连接列表接口。
- 导入支持三种同名连接策略：**跳过**（保留本机已有配置）、**覆盖**（用文件更新已有配置）、
  **重命名**（保留两者，新连接名追加“（导入）”）。整批导入在同一事务中完成，失败会整体回滚。
- 导入只迁移连接配置，不迁移运行状态；导入/覆盖后的连接状态统一重置为「未检测」，需要时可手工测试。
- SQLite 连接如果指向数据目录内的文件，仍使用 `<data>/...` 可移植路径；但 JSON 不包含数据库文件本身，
  跨机器迁移时要另行复制对应的 `.sqlite` 文件。

### 从命令或 YAML 快速识别连接

新增连接时，表单顶部可以直接粘贴连接配置，或选择 `.yaml` / `.yml` / `.txt` / `.properties` 文件：

```bash
obclient -h192.0.2.10 -P2883 -uapp_user@tenant#cluster -p'your-password' -Ac
```

```yaml
datasource:
  oceanbase:
    url: jdbc:oceanbase://192.0.2.20:2883/appdb?serverTimezone=UTC
    username: app_user@tenant#cluster
    password: your-password
    driver-class-name: com.oceanbase.jdbc.Driver
```

点击「识别并填入」后会自动回填数据库类型、主机、端口、用户名、密码、库名和兼容模式：

- 支持 `obclient`、`mysql` / `mariadb`、`psql`、`sqlcmd`、`mongosh` 命令行参数。
- 支持 `jdbc:oceanbase://`、`jdbc:mysql://`、`jdbc:postgresql://`、`jdbc:sqlserver://`、`jdbc:sqlite:` 等 JDBC URL。
- 支持 `postgresql://`、`mysql://`、`mongodb://` 等连接 URI，以及 Spring Boot `datasource` 嵌套 YAML。
- OceanBase 端口为 `2883`、或配置明确指定 oracle 兼容模式时，会自动选择 Oracle 模式；`2881` 默认按 MySQL 模式处理。
- 识别在浏览器本地完成，密码仅回填到当前表单，不会为了解析额外发送到后端。

---

## 只读 SQL 查询

「SQL 查询」页面可选择一个已配置的关系型数据库连接，直接执行查询并查看结果。

- 仅允许**单条 `SELECT`** 或 **`WITH ... SELECT`**。
- 服务端会拒绝 `INSERT`、`UPDATE`、`DELETE`、DDL、事务控制、`SELECT INTO`、
  `FOR UPDATE`、多语句提交等可能写入或加锁的语法。
- 每次执行都会写入元数据库 `query_log` 表，记录连接快照、SQL、状态、行数、耗时和错误信息；
  被安全校验拒绝、目标库执行失败也会留痕。
- 执行历史中可筛选连接和状态，并把历史 SQL 重新载入编辑器。
- 单次结果最多返回并展示 500 行，避免超大结果拖垮页面。
- MongoDB 不是 SQL 数据库，因此不在该功能中开放。

> 应用层只读校验是防线之一，不是数据库权限的替代品。建议为目标库配置仅具备查询权限的账号，
> 不要在能执行 DDL/DML 的高权限账号下使用直接查询功能。

---

## 升级脚本与 SQL 切分

脚本会按所选数据库类型切分为**可逐条执行的语句**——这是执行引擎的地基，
切错一条语句就可能在真实库上执行出错误结果，因此各数据库的差异都单独处理：

| 方言 | 特殊规则 |
|---|---|
| 通用 / SQLite | 分号结尾；正确处理 `--`、`/* */` 注释、`'...'` 转义、`"..."` 标识符 |
| PostgreSQL | 额外支持 `$$...$$` 与 `$tag$...$tag$` 美元引用（函数体里的分号不会被切开） |
| MySQL / MariaDB | 额外支持 `#` 注释、反引号标识符、`DELIMITER $$` 指令（存储过程必需） |
| SQL Server | `GO` 是客户端批处理分隔符（按行识别，字符串/注释里的 GO 不算）；`BEGIN...END` 块内的分号不是边界 |
| Oracle | PL/SQL 块与裸 `BEGIN...END` 不按分号切分，改用单独一行的 `/` 结束 |
| MongoDB | 非 SQL，按「每行一条命令」切分；支持 `{"createIndexes":...}` 与 `createCollection(x)` 两种写法 |

切分结果记录：语句序号、类型（DDL/DML/查询/PL/SQL/事务/命令）、起止行号、字符偏移量。
前导注释会被剥离（不混进语句正文），行号可直接用于定位执行失败的语句。

**改错了适用类型？** 列表里可直接改「适用类型」，切分结果会重新计算
（例如 SQL Server 的 `GO` 在 MySQL 方言下不再是分隔符）。

**直接在线编写**：点击「新建脚本」可打开 SQL 编辑器，填写名称、版本、说明、标签和适用类型后保存。
编辑器内容与上传文件使用同一套落盘、SHA-256、语句切分和任务执行链路，单次正文上限 1MB。

**归档脚本**：脚本列表提供「归档」操作，归档后脚本仍保留文件和历史任务引用，但不会出现在新建升级任务的脚本选择列表中。
通过列表上方的状态筛选可以查看已归档脚本，并随时「取消归档」恢复使用。

**备份与回滚脚本**：脚本详情中可以为一个升级脚本关联备份脚本和回滚脚本，两者都可以留空，后续再补充。
在升级任务列表中，除了「升级」按钮，还可以直接发起「备份」和「回滚」：

- 系统会基于原任务的目标库、并发数和失败策略创建一个新的备份/回滚任务并立即执行。
- 备份/回滚任务与普通升级任务一样保留执行矩阵、进度和日志。
- 只要有一个升级脚本缺少对应的备份/回滚脚本，操作就会失败并明确列出缺失关联的脚本名称。

### 上传限制

- 允许的扩展名：`.sql` `.ddl` `.dml` `.js` `.json` `.mongodb` `.txt`
- 单文件上限 100MB；文件流式落盘，不整文件进内存
- 在线编辑器正文上限 1MB；保存后立即统计语句数
- 存储文件名为 `<uuid>__<原名>`，原始文件名经过清洗，无法穿越目录
- 相同 SHA-256 的内容会提示"与已有脚本相同"，但不阻止上传（便于同一脚本挂不同版本号）

### 大文件怎么处理

语句数统计采用**分块续扫**：按行累积到 2MB 再交给切分器，因此既不用把整文件读进内存，
也不会把一条语句从中间切断（已验证 6000 条语句、跨分块边界的脚本计数准确）。

---

## 升级任务

### 执行模型

任务展开成「脚本 × 目标库」的**执行矩阵**：

- **同一目标库内串行**：数据库升级必须保序，同库的脚本按你排定的顺序依次执行
- **不同目标库之间按并发数并行**（默认 1，即完全串行）
- 每个目标库对应一个连接会话，跑完该库的全部脚本再关闭

创建任务时可以先看**执行矩阵预览**：明确列出哪个脚本会跑到哪个库上，以及每个库是"可整体回滚"还是"逐句执行"。
选择目标库时按连接分组展示，可全选本组、取消本组，也可以一键全选或清空所有连接。

### 两种执行策略（自动选择）

| 策略 | 适用 | 失败或停止时的行为 |
|---|---|---|
| 事务策略 | PostgreSQL / SQL Server / SQLite / OceanBase-Oracle | 整脚本包在一个事务里，任一句失败或中途停止 → **整体回滚**，数据库回到执行前 |
| 逐句策略 | MySQL / OceanBase-MySQL / MongoDB | 逐条提交，失败即停，**如实记录已执行到第几条**（DDL 隐式提交无法回滚） |

### 失败与停止

- **失败**：某库失败后只跳过**该库**的后续脚本，其它库继续执行 —— 一台机器的问题不应阻断其它机器的升级
- **随时停止**：语句粒度生效。支持事务的库回滚当前脚本；不支持的库记录已完成边界
- **重试失败项**：把失败/跳过/停止的单元复位后重新执行
- **预演模式**：只切分不执行，用于执行前核对语句规模（不会连接目标库、不产生任何变更）
- **执行中保护**：正在执行的任务不允许修改或删除
- **中断自愈**：进程被强杀（Windows 上 Ctrl+C 即如此）后重启，会把残留的"执行中"任务标记为「已中断」并提示可重试

---

## 配置

默认零配置即可运行。需要调整时，复制 `.env.example` 为 `.env` 修改，或使用环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `RUNBOOK_PORT` | `8787` | 监听端口 |
| `RUNBOOK_HOST` | `127.0.0.1` | 监听地址（本地工具，不建议改） |
| `RUNBOOK_DATA_DIR` | `<项目>/data` | 数据目录（元数据库、脚本、日志、令牌）。搬迁见下节 |
| `RUNBOOK_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `RUNBOOK_MONITOR_ENABLED` | `true` | 是否定时探测数据库连接状态 |
| `RUNBOOK_MONITOR_INTERVAL_MS` | `30000` | 探测间隔 |
| `RUNBOOK_CONCURRENCY` | `1` | 任务默认并发执行的目标库数量 |
| `RUNBOOK_STATEMENT_TIMEOUT_MS` | `600000` | 单条语句超时（0 表示不限制） |
| `RUNBOOK_SECRET` | 空 | 设置后用 AES-256-GCM 加密连接密码 |

命令行覆盖：`npm start -- --port 8790`

## 数据目录

默认在 `<项目根>/data`，可通过 `RUNBOOK_DATA_DIR` 搬到别处（本项目实际使用
`D:\local-storage\db-runbook`，已写入 `.env`）：

```
<数据目录>/
├── meta.db         # 元数据库（连接配置、脚本元数据、任务、日志），SQLite WAL 模式
├── scripts/        # 上传的升级脚本原件
├── local-token     # 本地访问令牌（仅本机可读）
├── runbook.pid     # 运行中实例的 PID
├── config.json     # 可选，JSON 形式的配置
└── logs/server.log # 后台模式的日志
```

`data/` 已被 git 忽略；`.env` 同样被忽略，因此搬迁配置不会进版本库。
删除数据目录等于恢复出厂设置（连接配置与执行历史都会丢失），要备份就整个目录拷走。

### 搬迁数据目录

**用迁移脚本，不要手工剪切目录**——库里记录着脚本文件与 SQLite 连接的文件路径，
手工搬迁会让这些引用全部失效（连接变离线、脚本打不开）。

```bash
npm run stop
node scripts/migrate-data-dir.mjs --to "D:\local-storage\db-runbook"            # 预演
node scripts/migrate-data-dir.mjs --to "D:\local-storage\db-runbook" --apply    # 执行
npm run start:bg
```

脚本会：检查服务已停止 → 规划文件搬迁并检测冲突 → 把库里指向旧目录的路径改写成
可移植的 `<data>/...` 形式 → 写入 `.env` 的 `RUNBOOK_DATA_DIR` → 清理旧目录。

如果数据目录之前已被手工搬走，用另一个脚本就地修正库里的旧路径：

```bash
node scripts/fix-stored-paths.mjs --from "<旧数据目录>"            # 预演
node scripts/fix-stored-paths.mjs --from "<旧数据目录>" --apply    # 修正
```

> 为什么要有 `<data>/` 这层抽象：脚本路径和 SQLite 连接的文件路径如果存绝对路径，
> 数据目录一搬就全废；存相对项目根的路径，`data/` 一搬也全废。
> 用 `<data>/` 标记把"数据目录"这一层独立出来，搬迁后无需改库即可继续使用。
>
> 注意：这层处理**只对文件型数据库（SQLite）生效**。MySQL、PostgreSQL 等的 `database`
> 是库名（如 `example_db`），必须原样传给驱动；早期版本不加区分地做了路径解析，
> 导致报错 `Access denied for user ... to database 'd:\...\example_db'`。

### 时间戳一律存 UTC

元数据库里所有时间列都存 **UTC**（SQLite 的 `datetime('now')`），显示时由前端换算成本地时间。
这曾经是个坑：应用层写 UTC，而列默认值写本地时间（`datetime('now','localtime')`），
两种时间混用；前端再把 UTC 串按本地时间解析，于是东八区看到的「最近检测时间」
永远是 **8 小时前**。schema v2 迁移已统一为 UTC，并附了回归单测。

自己写脚本查库时请记得：`datetime('now')` 得到的是 UTC，要显示本地时间需 `datetime(x,'localtime')`。

## 安全设计

- **只监听回环地址**，局域网内其他机器无法访问。
- **本地访问令牌**：所有会改变状态或**会主动连接目标库**的接口都要求请求头 `x-runbook-token`。
  原因很实际——本机上的任意网页都能向 `localhost` 发请求，没有令牌的话一个恶意页面就可能触发升级脚本执行。
  令牌存在 `data/local-token`（权限 0600），前端启动时通过 `/api/session` 取用。
- **连接密码不以明文进入常规页面接口**：
  - 接口响应里密码一律是掩码 `••••••••`，编辑时留空即表示"不修改密码"
  - 未配置 `RUNBOOK_SECRET` 时，密码在元数据库里做可逆混淆并在表中标记 `password_enc=2`
  - 配置 `RUNBOOK_SECRET` 后改用 AES-256-GCM（`password_enc=1`）
  - 导出连接配置时可按用户明确选择输出明文密码，用于迁移；导出接口同样要求本地访问令牌，
    生成的 JSON 需要按敏感文件保管
- **不执行脚本内容以外的任何东西**：上传的 SQL 只会作为 SQL 发送给目标数据库。
- **直接 SQL 查询强制只读**：仅接受单条 `SELECT` / `WITH ... SELECT`，关键字扫描拒绝写入、
  DDL、事务控制、`SELECT INTO` 与锁表语法；仍建议目标库使用只读账号。

## 停止服务为什么不用 Ctrl+C

Windows 上 `process.kill(pid, 'SIGTERM'/'SIGINT')`（以及 Ctrl+C 触发的等价路径）由 libuv **直接终止进程**，
不会触发 Node 的信号处理器，元数据库收尾与 PID 文件清理都会被跳过（已实测确认）。

因此停止服务统一走 **`npm run stop`**：它调用本机接口 `POST /api/system/shutdown`，
服务端完成"中止执行中的任务 → 关闭数据库连接 → 元数据库收尾 → 清理 PID 文件 → 退出"后返回，退出码为 0。
若接口不可用（进程卡死），才逐级降级为信号 → 强制终止，并在输出中说明实际使用的方式。

> 一个实测得出的设计约束：SQLite 驱动是同步 API，执行脚本期间会占住事件循环。
> 为此执行器在**每条语句之间让出一次事件循环**，否则"停止"按钮点了不会被响应
> （请求要等脚本跑完才轮到处理）。服务端数据库驱动本身是异步的，不受此影响。

---

## 常用脚本

```bash
npm run launch      # 一键启动（等价于双击 start.bat）
npm start           # 前台启动
npm run start:bg    # 后台启动
npm run stop        # 优雅停止
npm run status      # 运行状态
npm run restart     # 重启
npm run seed        # 灌入示例 SQLite 连接（首次体验用）
npm run data:migrate     # 搬迁数据目录（配 --to <目录> 使用）
npm run data:fix-paths   # 就地修正库里的旧路径（配 --from <旧目录> 使用）
npm run dev         # 开发模式（后端 + Vite HMR）
npm run build       # 仅构建前端
npm run desktop     # 以 Electron 桌面应用启动
npm run desktop:smoke # Electron 桌面壳冒烟测试
npm run package:desktop # 构建 Windows 桌面安装包和便携版
npm run check:sfc   # 校验所有 Vue 单文件组件的模板语法
npm run verify      # 全部验收脚本
npm test            # 单元测试
```

## 打包发布

服务端打包脚本支持两种模式，Electron 桌面应用使用独立打包命令：

| 模式 | 压缩包 | 内容 | 目标机器要求 |
|---|---|---|---|
| **Full** | `db-runbook-<版本>-win-x64.zip` | Node.js、生产依赖、构建产物、启动脚本 | 解压即用，无需安装 Node.js |
| **Lite** | `db-runbook-<版本>-lite.zip` | 源码、锁文件、构建产物、启动脚本 | Node.js >=22.5 和 npm，首次启动自动 `npm install --omit=dev` |
| **Desktop** | `db-runbook-<版本>-desktop-x64.exe` / `...-desktop-x64.zip` | Electron 运行时、后端、前端、应用图标 | Windows x64，安装版直接安装；便携版解压一次后启动 |

```powershell
npm run package:full
npm run package:lite
npm run package:desktop

# 也可以直接调用脚本
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-windows.ps1 -Mode Full
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-windows.ps1 -Mode Lite
```

两种模式都会先重新构建前端，并输出 ZIP 与 SHA256 校验文件到 `release/`。
Lite 包不包含 `node_modules` 和 `runtime/node.exe`，首次双击 `start.bat` 时会自动安装生产依赖；
也可以在解压目录先执行 `npm install --omit=dev`，再启动服务。
桌面应用输出到 `release/desktop/`，同时生成 NSIS 安装程序和便携 ZIP。便携 ZIP 解压一次后直接双击 `DB-Runbook.exe`，不再使用每次启动都要自解压的单文件 EXE。
当前默认未配置代码签名证书，Windows 首次运行安装包或便携版时可能显示“未知发布者”，这属于系统 SmartScreen 提示。

## 验收脚本

```bash
npm run start:bg
npm run verify
```

| 脚本 | 验证内容 |
|---|---|
| `verify-m1.mjs` | 服务接口、元数据库结构、前端资源托管、SPA 回退、仅回环监听 |
| `verify-web.mjs` | 构建产物完整性、驱动元数据下发、服务托管产物与本地构建一致 |
| `verify-m2.mjs` | 六类驱动注册、连接 CRUD、密码保护、状态流转、错误路径中文提示 |
| `verify-m3.mjs` | 文件上传、在线编辑器创建、脚本归档、备份/回滚关联、六种方言切分、大文件分块统计、路径穿越与类型校验 |
| `verify-m4.mjs` | 执行矩阵、真实执行与落库校验、失败即停与事务回滚、多库隔离、语句粒度停止、重试、日志增量 |
| `verify-backup-rollback.mjs` | 备份/回滚关联、缺失脚本错误、备份/升级/回滚任务真实执行与数据库结果校验 |
| `verify-query.mjs` | **只读 SQL 查询**：SELECT/CTE、写入拒绝、失败日志、连接删除后日志留存 |
| `verify-ui.mjs` | **真实浏览器交互**：五个视图、连接分组折叠、脚本编辑器、任务向导分组批选、hash 深链接与控制台健康度 |
| `desktop-smoke.mjs` | **Electron 桌面壳**：内部后端随机端口启动、页面加载、隐藏窗口冒烟与优雅退出 |
| `verify-e2e.mjs` | **产品级端到端**：按使用者操作顺序走完整流程，并直连数据库核对真实变更 |
| `verify-stop.mjs` | 优雅停止、令牌隔离、PID 文件保护（使用独立数据目录与端口） |

所有验收脚本只清理自己创建的数据，可反复运行，不会污染你的配置。
`verify-m2/3/4` 会创建带固定前缀（`verify-` / `m4_`）的临时数据并在结束时删除。

---

## 技术选型

| 部分 | 选择 | 原因 |
|---|---|---|
| 运行时 | Node.js + ESM | 与内置 `node:sqlite` 配合，零原生编译 |
| Web 框架 | Express 5 | 通用、依赖少 |
| 元数据库 | `node:sqlite` 内置模块 | 免编译，`npm i` 在任何机器都能成功 |
| 目标库驱动 | `pg` / `mysql2` / `mssql` / `mongodb` / `oracledb`(thin) | 覆盖六类目标库，全部免原生编译 |
| 上传解析 | `busboy` | 流式解析，大文件不进内存 |
| 前端 | Vue 3 + Vite（无 UI 框架，自写样式） | 有组件化收益，又不引入重型主题依赖 |
| 浏览器验证 | CDP + Node 内置 WebSocket | 不引入 puppeteer/playwright，复用本机浏览器 |

## 目录结构

```
server/
├── index.js            服务入口：初始化、中断任务自愈、监听、优雅退出
├── cli.js              start / stop / status / restart 命令
├── app.js              Express 装配（API + 前端静态资源）
├── config.js           配置分层解析（默认值 → config.json → 环境变量 → 命令行）
├── runtime.js          进程级运行时信息
├── routes/             health / connections / scripts / jobs / query / system
├── core/               sql-splitter（方言切分）、readonly-query（只读校验）、runner、job-engine
├── drivers/            六类数据库驱动 + 注册表
├── services/           connection-store / connection-monitor / script-store / job-store / query-log-store
├── security/           local-token.js 本地令牌与鉴权中间件
├── db/                 meta.js（访问层）、schema.js（表结构与迁移）
└── util/               logger.js、daemon.js（PID 与进程控制）
web/                    Vue 前端（src 源码，dist 构建产物已入库）
scripts/                构建、校验与验收脚本
test/                   node:test 单元测试
```

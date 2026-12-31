# SMS-Lab 部署文档 (`v1.15.0`)

本文档说明如何在 **离线发布包**、**Windows 服务器**、**Linux (systemd / RHEL 7/8/9)**、**Nginx 反向代理** 以及 **Docker 容器** 环境中构建与部署 SMS-Lab（包含 **全功能多核并行压测模式** 与 **纯运营商挡板 / 多核 Worker 隔离模式**），并给出对接真实三大运营商网关时的网络与防火墙配置规范。

> 从 v1.14.0 或更早版本升级至 v1.15.0 时，请先阅读 [升级指南](UPGRADE.md)，并在隔离环境演练。

---

## v1.15.0 首次启动检查

1. 校验压缩包后解压到空目录。核对 `BUILD_INFO.json`，保留随包的共享模块、前端资源、报告字体和生产依赖。部署工作台请使用完整模式。
2. 先确定管理端的监听范围。单机可显式设置 `SMS_LAB_ADMIN_HOST=127.0.0.1`。多人使用先配置管理口令、来源限制和 HTTPS，再对外开放。Compose 文件要求从运行环境提供 `SMS_LAB_AUTH_TOKEN`，未设置时会在创建容器前报错。
3. 优先读取非空的 `SMS_LAB_AUTH_TOKEN`。否则使用 `SMS_LAB_AUTH_TOKEN_FILE` 指定的文件，未指定时检查 SQLite 所在目录的 `admin.token`。请用服务账号确认文件可读且仅含一行非空口令。不要把文件放进前端、代码仓库、镜像或发布包。
4. 在浏览器登录后检查顶部在线状态、九个入口和「测试交付」。用受控任务生成预览，核对第 4 节漏斗及第 5 节核验数据，分别打开 Word、PDF 验证中文、编号和分页。见[封版验收](ACCEPTANCE-1.15.md)。

## v1.15.0 交付工作台部署

| 对象 | 部署与验收要求 |
| --- | --- |
| 完整服务 | 推荐 Node.js 24。使用同一构建的前端、后端、共享模块、生产依赖、`backend/assets`。不需要 Office、浏览器或 Python 生成报告。纯挡板模式不挂载工作台。 |
| 数据与定稿 | 继续使用 SQLite。完整模式初始化 `lab_` 前缀表，保存项目、成员摘要、通道快照、任务编排、核验清单、监测数据和归档内容。服务账号需能写库及其目录。旧任务保留原统计，旧记录缺少的新采样不会回填。 |
| 访问控制 | 配置 `SMS_LAB_AUTH_TOKEN` 或受限管理口令文件再创建成员。未配置时管理接口仅允许回环监听，不能签发项目成员。成员按通道集合授权，复用通道会共享历史。 |
| 反向代理 | 保留 `Authorization`、`Content-Type` 与下载响应的 `Content-Disposition`。允许 `POST /api/studio/*`，禁止缓存工作台响应。请求体上限按 JSON 编码后 2 MiB 规划。代理的管理入口与业务回调分别控制。 |
| 资源采集 | 可选。把离线包的 `scripts/report-resources.mjs` 复制到被测主机，使用独立采集口令和 Node.js 24。仅向管理服务出站上报，远程使用 HTTPS。无需开放被测主机入站端口。 |

### 采集脚本

先在「测试交付 → 项目权限」创建项目并签发采集口令。通过进程管理器的受控环境提供 `SMS_LAB_AGENT_TOKEN`，不要在命令历史里输入明文。下列地址与通道均为示例。

```sh
export SMS_LAB_ENDPOINT=https://lab.example.invalid
export SMS_LAB_CHANNEL=ch-test
export SMS_LAB_VOLUME=/var
node scripts/report-resources.mjs
```

Windows 可在同一个 PowerShell 会话使用 `$env:SMS_LAB_ENDPOINT`、`$env:SMS_LAB_CHANNEL` 和 `$env:SMS_LAB_VOLUME`，然后执行相同的 Node 命令。脚本默认采样当前目录所在卷。等待两个采样周期，在「监测告警」核对主机使用率和通道。出现 401 或 403 时脚本会退出，请核对授权后再启动。

### 离线交付验收

1. 解压后检查 `backend/assets/LICENSE`、中文 WOFF 字库、`scripts/report-resources.mjs`、`docs/samples` 下的两份报告和本版图文手册。容器服务包含字库，采集脚本应部署在被测机。
2. 启动完整服务，确认版本、原通道、历史任务和回执数量。管理员打开 `/#studio`，核对七个工作台标签。选择一份已完成任务，预览后分别下载 Word、PDF。验证中文、图表、报告编号及保密等级。
3. 在隔离环境创建定稿，刷新后重新下载。用查看成员验证不能签发口令、操作编排或保存定稿。启用推送模式时分别核查状态和上行回调。操作细节见[工作台手册](DELIVERY-1.14.md)。

## 存储与进程部署

1. 推荐 Node.js 24。离线包应整包解压，保留 `backend/dist/db/storage-worker.js`、共享模块和前端资源。只复制主入口会导致数据库线程无法启动。启动前校验同目录 SHA256SUMS.txt。
2. 生产使用本机可写的 SQLite 文件。服务账号需要对数据目录及 WAL、SHM 文件有读写权限。一个数据库只运行一个服务实例。容器挂载整个数据目录，避免多个副本同时消费推送任务。内存库仅适合临时测试。
3. 旧配置可直接沿用。默认不清理历史波形和重复轨迹。需要清理时先备份并在副本验证，再按实际留存要求设置下表参数。systemd 可用 `systemctl edit sms-lab` 在 `[Service]` 中逐项配置 Environment，Compose 使用服务的 environment 区域，Windows 写入服务进程环境。调整后重启并核对「系统性能」下的生效值。
4. 可靠推送只面向 Plain 和 Techown，需在各实例分别启用。核对目标、账号与接收端幂等能力后再打开。队列含业务信息，应限制数据库与备份的访问权限。管理 API 与回调监听继续分开。

| 新参数 | 缺省 | 部署说明 |
|---|---|---|
| `SMS_LAB_DB_DRIVER` | sqlite | 当前只支持 sqlite。mysql 仅预留接口，选择它会中止启动 |
| `SMS_LAB_WAVE_DAYS` | 未设置 | 1～3650 天。已结束任务的旧波形按分钟降采样 |
| `SMS_LAB_TRACE_DAYS` | 未设置 | 1～3650 天。清理符合条件的已关联重复轨迹，保留计数和冲突决策 |

## v1.15.0 界面部署与验收

- 使用同一版本的前端、后端、共享模块和生产依赖。沿用原管理端口、业务回调端口和数据库路径。新增页面复用管理接口，无需开放新端口或增加中间件。
- 从 v1.9.0 或更早版本迁移时会在原文件库增建 `push_overrides`、`push_attempts`、`push_dispatch` 和索引。运行账号需要对数据库及所在目录拥有读写权限。不要对存量回执重新导入。
- 反向代理需保留查询参数及原鉴权头。批量确认使用 `POST /api/receipts/resolve-batch`，推送控制和重推使用 `/api/system/push/` 下的 POST 接口。不要把这些管理接口映射为短信回调。
- 接入管理台后逐项打开 `/#dashboard/channels`、`/#dashboard/failures`、`/#dashboard/performance`、`/#dashboard/push`。没有 Plain 或 Techown 实例时仅显示全局设置。确认任务筛选、回执分类和通知中心可读。

- 登录后直达 `/#dashboard/performance`。确认数据库大小、磁盘可用量和读写线程正常，隔离通道验证一条回执后核对写入量和收件箱。使用鉴权时未授权的 `GET /api/system/performance` 应返回 401。不要在现场试点暂停推送或批量重推。


- 从 v1.8.0 升级时保留原配置和数据目录。首次启动会建立回执汇总、部分索引及推送队列表。首次打开大库请预留磁盘与初始化时间，避免健康检查超时后循环重启。部署前保存表单草稿，按[升级指南](UPGRADE.md)停压并备份。安装到独立目录，整包切换，避免新旧前端和服务端混用。
- 管理端使用站点根路径。浏览器处理 `/#receipts` 和 `/#mock/instances` 等片段，服务器收到的是对 `/` 的请求。无需为片段新增代理或端口。保留 `/assets/`、`/api/` 和 `/ws` 的访问与鉴权规则，勿将管理页面暴露到短信回调端口。
- 使用反向代理或 CDN 时，确保入口 HTML 每次重新验证，带内容摘要的 JS 和 CSS 可长期缓存。先部署静态资源再切换入口，切换期间保留上一版资源，避免打开中的页面引用失效。遇到白屏先查资源状态码和 MIME 类型。
- 验收完整模式时，确认 /api/health 返回 1.15.0。管理员登录后应有九个导航入口，最右为「测试交付」，按 Alt+8 检查回执中心。直接访问 `/#mock/messages` 并刷新，应留在「短信收发」。测试窄屏菜单、通道筛选和压测分区定位。现网检查使用只读操作，发信验证放在隔离通道。

## 回执策略上线检查

1. 暂停上游重推并排空活动任务。停服备份整个数据目录，确认新实例挂载原 SQLite 所在的可写目录。只启动一个实例迁移该库。从 v1.6.0 或更早版本跨级升级时，系统在 delivery_receipts 补齐 corrections、pendingId、latestTime，并自动创建 receipt_changes 及索引。首次报告保存在主表，后续重推时再写入轨迹。无需另建数据库或运行迁移脚本。
2. 管理端启用访问控制。反向代理需允许同源管理界面读取 `GET /api/receipts/{receiptId}/history`、提交 `POST /api/receipts/{receiptId}/resolve`，保留认证头和 JSON 请求体。仅向网关开放所需回调路径，勿将管理 API 发布到回调端口。检查匿名管理请求被拒绝。
3. 逐通道核准默认的「最新状态为准」与时间排序，需保持旧行为的选「首次状态为准」。先用隔离测试通道验证失败、成功、相同成功三次推送，默认策略下最终送达 1、冲突 1、修正 1、重复 1，计费与首次一致。再验证人工确认及过期操作拦截。通过后逐通道恢复推送。

参考[回执覆盖与核对指南](RECEIPT_POLICIES.md)和[升级与回滚](UPGRADE.md)。预留重推轨迹和备份所需容量，限制数据库、导出与备份访问权限。

## Plain 和 Techown 的网络规划

这两种挡板按需创建，空库默认不监听下列端口。端口可改，跨机器联调时应按实际配置放行。全功能模式可运行压测和常驻接收器，纯挡板模式只负责模拟网关。

| 方向 | Plain 示例 | Techown 示例 | 允许来源 |
|---|---|---|---|
| 压测端向挡板提交或拉取 | 8090，`/plain/SmsMt.php` | 8091，`/techown/mt.php` | 指定压测机 |
| 网关向压测端推送 DR 和 MO | 18090，`/plain/callback` | 18091，`/techown/callback` | 指定网关出口 |

1. 选择推送或拉取。拉取模式无需开放接收端口，请为每条通道准备独立测试账号。推送模式需配置通道本地监听地址和端口，打开空闲接收，保存后确认通道已上线。两个接收器不能占用同一监听端口。
2. 跨机时本地绑定实际网卡 IP 或 `0.0.0.0`。网关使用压测机可达的 IP，例如 `http://192.0.2.15:18090/plain/callback`，请替换示例地址。管理站点的 3100 端口与推送端口独立。不要把通配地址、远端网关自己的回环地址或容器内网地址发布给外部网关。
3. Compose 中按需启用对应端口映射。默认注释示例只允许宿主机访问，跨机应改为绑定受控内网接口，并在容器中监听所有接口。若使用反向代理，请原样转发路径、查询参数、表单和 JSON，保留 HTTP 状态码及纯文本应答。禁止在访问日志记录带凭据的完整 URL。
4. 在管理端设置 `SMS_LAB_AUTH_TOKEN`。该令牌不保护独立协议监听端口。Plain 接收器不会校验推送账号密码，外部联调需配置来源限制和受保护的传输链路。挡板端使用严格鉴权及合成账号。
5. 挂载可写且持久的数据库目录，包含 SQLite 的 WAL 和 SHM 文件。确保账号可建表、写索引。按提交量和留存任务数规划空间。消息 ID、完整号码和挡板凭据可能落盘，限制数据库和备份的文件权限。

部署后用一条合成消息核对 MT、DR、MO。验证收件箱接口、带令牌访问和断开重连步骤见[运维手册](OPERATIONS.md)。具体协议及样例见[联调指南](HTTP_PLAIN_TECHOWN.md)。

## 选择交付方式

| 目标 | 选择 | 先确认 |
|---|---|---|
| 内网 Linux 服务器 | TAR.GZ 离线包，单机脚本或 systemd | Node.js、运行账号、数据目录写权限、开放范围 |
| Windows 单机 | ZIP 离线包，PowerShell 或批处理 | Node.js、空闲端口、数据库路径和校验值 |
| 源码或容器 | Git 标签 `v1.15.0` | 使用对应锁文件，容器将 `/app/backend/data` 挂到持久卷 |
| 已有服务 | [升级与回滚](UPGRADE.md) | 先做一致性备份，不覆盖运行目录 |

封版环境为 Node.js 24.3.0。先执行 `node -v` 和 `node -e "require('node:sqlite')"`。SQLite 实验性提示不等同于加载失败。离线包已含前端及运行依赖，解压后直接启动，勿在其中执行 `npm ci`。本次离线验收在 Windows 完成，其他环境需执行第 9 节。

管理端无口令时仅绑定 127.0.0.1，不要通过反向代理转发免口令的本机服务。配置口令后管理端默认监听所有网卡，可通过 SMS_LAB_ADMIN_HOST 限制监听地址。SMS_LAB_MOCK_HOST 仅控制挡板。独立回调监听不受管理口令影响。多用户访问请限制网络来源并通过 HTTPS 访问，使用项目成员口令分权。

先读取环境变量 SMS_LAB_AUTH_TOKEN，未设置时读取 SMS_LAB_AUTH_TOKEN_FILE 指定的文件，未指定路径时尝试 SQLite 数据库同目录的 admin.token。使用随机生成的单行高强度口令，限制文件仅服务账号可读，避免纳入分发包和共享备份。显式路径不可读、空文件或多行口令会阻止启动。更新口令后重启，在登录页重新输入。未认证的健康检查仅返回可用性与版本，获取网关明细需携带管理员 Bearer 口令。

## 目录

1. [软硬件与环境要求](#1-软硬件与环境要求)
2. [端口规划与环境变量](#2-端口规划与环境变量)
3. [方案一：离线发布包一键部署（推荐生产交付）](#3-方案一离线发布包一键部署推荐生产交付)
4. [方案二：Windows 服务器源码部署](#4-方案二windows-服务器源码部署)
5. [方案三：Linux (systemd) 源码生产部署](#5-方案三linux-systemd-源码生产部署)
6. [方案四：Nginx 反向代理与 HTTPS/WSS 配置](#6-方案四nginx-反向代理与-httpswss-配置)
7. [方案五：Docker 与 Docker Compose 容器部署](#7-方案五docker-与-docker-compose-容器部署)
8. [对接外部真实运营商网关的网络配置](#8-对接外部真实运营商网关的网络配置)
9. [部署验收检查清单](#9-部署验收检查清单)

---

## 1. 软硬件与环境要求

- **Node.js**：**v22.13+ 或 v24+**（推荐 Node.js v24 LTS）。平台使用 Node 原生内置 `node:sqlite` 模块，**无需 Python / C++ 编译环境（无需 `node-gyp` 或 Visual Studio Build Tools）**。
- **npm**：v10+（仅源码编译安装时使用；离线发布包开箱即用，只需安装 Node.js 运行时即可）。
- **操作系统**：Windows 10 / 11 / Server 2019+、Linux（Ubuntu 22.04+ / RHEL 8+ / Debian 12+ / Alpine 3.19+）、macOS。
- **资源建议**：
  - 常规开发与功能验证：2 vCPU / 2 GB RAM / 1 GB 可用磁盘。
  - 中高并发压测（1,000 ~ 5,000+ TPS）：4+ vCPU / 4+ GB RAM / SSD 磁盘。

---

## 2. 端口规划与环境变量

### 2.1 默认端口清单

| 端口 | 协议 | 默认绑定地址 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **`3100`** | HTTP / WS | 无口令 `127.0.0.1`，有口令默认 `0.0.0.0` | Web 控制台、REST API (`/api/*`)、WebSocket (`/ws`)、Prometheus 指标 (`/metrics`) |
| **`7890`** | TCP | `0.0.0.0` | 内置 **中国移动 CMPP 2.0** 运营商挡板（ISMG） |
| **`7891`** | TCP | `0.0.0.0` | 内置 **中国移动 CMPP 3.0** 运营商挡板（ISMG） |
| **`8801`** | TCP | `0.0.0.0` | 内置 **中国联通 SGIP 1.2** 运营商挡板（SMG，反向回执默认 `auto` 自动回连客户端来源 IP） |
| **`8802`** | TCP | 按通道配置 | 压测端 **SGIP 1.2 回调服务器**（按通道配置动态启停，接收 `SGIP_REPORT` / `SGIP_DELIVER`） |
| **`8890`** | TCP | `0.0.0.0` | 内置 **中国电信 SMGP 3.0** 运营商挡板（SMGW） |
| `2775` / `8088` | TCP / HTTP | 按实例 | 可选 SMPP 3.4 与 HTTP GW 挡板 |
| `8089` | HTTP | 自测套件创建时默认 0.0.0.0 | HTTP V3 挡板，按需创建 |
| `9090` | HTTP | 按接收器配置 | V3 常驻回调接收器默认端口，启动后以界面为准 |
| `5173` | HTTP | `localhost` | 仅 `npm run dev` 开发模式下 Vite 前端热更新端口 |

> **安全提示**：自 `v1.1.0` 起，内置四大协议端口默认绑定 `0.0.0.0` 以便局域网/测试网内其他压测客户端（JMeter / Java / Go SDK）开箱直连。请务必在防火墙限制仅允许内网测试网段访问，或在控制台开启 **「严格鉴权模式」+ SP IP 白名单**；若只需本机回环压测，设置 `SMS_LAB_MOCK_HOST=127.0.0.1` 或在「运营商挡板」页点击「切回本机」即可。

### 2.2 环境变量与命令行参数

| 变量名 / 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3100` | Web API、WebSocket、`/metrics` 与静态控制台监听端口 |
| `SMS_LAB_DB_PATH` | `<工作目录>/backend/data/sms-lab.db` | SQLite 数据库文件路径；设为 `:memory:` 时使用纯内存模式（重启不保留数据） |
| `SMS_LAB_MOCK_HOST` | `0.0.0.0` | 覆盖全部运营商挡板默认监听网卡地址（如设为 `127.0.0.1` 仅限本机） |
| `SMS_LAB_MODE` / `--stub-only` | `full` | 设为 `stub` 或传入 `--stub-only` 以纯运营商挡板模式运行（`/api/health` 返回 `"mode":"stub"`） |
| `SMS_LAB_STUB_WORKERS` / `--no-stub-workers` | `1`（默认开启） | 自 `v1.2.0` 起默认开启每实例独立 `worker_threads` 线程隔离以充分发挥多核 CPU；如需回退单进程模式，设置 `SMS_LAB_STUB_WORKERS=0` 或传入 `--no-stub-workers` |
| `SMS_LAB_ADMIN_HOST` | 无口令时 127.0.0.1，有口令时 0.0.0.0 | 仅控制管理端监听地址。未配置口令时拒绝对外监听。 |
| `SMS_LAB_AUTH_TOKEN_FILE` | 数据库同目录的 admin.token（存在时） | 从单行文件读取管理口令，环境口令优先。 |
| `SMS_LAB_AUTH_TOKEN` | 空 | 可选管理台访问口令。配置后所有受控 REST API（除 `/api/health`、`/api/auth/status`）、`/metrics` 与 WebSocket `/ws` 均验证口令。浏览器使用 WebSocket 子协议 `sms-lab.auth.v1` 发送首帧口令，5 秒内未通过则断开。旧客户端仍兼容原方式，建议改用授权请求头或首帧，避免地址记录口令 |
| `SMS_LAB_METRICS_PUBLIC` | `0`（受口令保护） | 设为 `1` 时，即使配置了 `SMS_LAB_AUTH_TOKEN` 也允许无认证抓取 `/metrics`（适用于仅在内网通过防火墙隔离 Prometheus 的场景） |
| `SMS_LAB_TRUST_PROXY` | `0`（仅信直连 IP） | 设为 `1` 时，审计日志记录来源 IP 会信任反向代理传入的 `X-Forwarded-For` 首跳地址（仅在置于可信 Nginx/LB 之后时开启） |
| `SMS_LAB_TELEMETRY_WINDOW_SEC` | `3600`（1 小时） | 运营商挡板遥测环形缓冲区保留秒数（范围 `120..86400`，默认保留 1 小时，支持前端 `1m/5m/15m/30m/1h` 点选） |
| `SMS_LAB_MAX_RUNS` | `200` | SQLite 历史压测任务保留上限。任务终态落库时在事务内自动淘汰超出上限的非活跃旧记录及秒级快照，并执行非阻塞 `wal_checkpoint(PASSIVE)` |

---

## 3. 方案一：离线发布包一键部署（推荐生产交付）

发布包中已预编译 `shared/dist`、`backend/dist`、`frontend/dist` 与全部精简生产运行时依赖（不含开发依赖），**目标服务器无需联网执行 `npm install`**。

### 3.1 打包生成发布包（在构建机执行）

```bash
npm ci
npx playwright install chromium
# 全量构建、后端和浏览器测试、双包解压启动检查。生成 release/sms-lab-ant-edition-v1.15.0.tar.gz、.zip 及 SHA256SUMS.txt
npm run release
```

### 3.2 Linux 离线解压启动（后台守护 & systemd 服务）

Linux 交互终端中，默认以独立后台进程启动并记录 PID 与日志。在 systemd 或容器中通常以前台模式运行，调试时可显式传入 --foreground。

```bash
# 1. 校验压缩包 SHA-256
grep -F '  sms-lab-ant-edition-v1.15.0.tar.gz' SHA256SUMS.txt | sha256sum -c - || exit 1

# 2. 解压至部署目录并授予脚本可执行权限
tar -xzf sms-lab-ant-edition-v1.15.0.tar.gz -C /opt
cd /opt/sms-lab-ant-edition-v1.15.0
chmod +x start.sh start-high-perf.sh stop.sh restart.sh status.sh install-service.sh

# 3. 在服务账号可写目录中启动。此示例仅对本机开放内置挡板
export SMS_LAB_MOCK_HOST=127.0.0.1
export SMS_LAB_DB_PATH=/var/lib/sms-lab/sms-lab.db
: "${SMS_LAB_AUTH_TOKEN:?请先通过服务环境注入管理口令}"
./start.sh
./status.sh
tail -n 50 logs/sms-lab.log
```

提前为运行账号准备 `/var/lib/sms-lab`，并保证安装目录中的 `logs` 和 `run` 可写。`./stop.sh` 停机，`./restart.sh` 重启。重启前重新载入原环境，避免切换端口、数据库或丢失鉴权。前台调试使用 `./start.sh --foreground`。纯挡板模式可用 `./start.sh --stub-only`，各模式只选一个启动。

**systemd 托管**。生产服务建议采用第 5 节的独立账号和环境文件，将 WorkingDirectory 及 ExecStart 换成上面的实际解压路径。也可使用包内 `install-service.sh`，该脚本会注册并启动服务，读取 RUN_USER、RUN_GROUP、PORT、SMS_LAB_DB_PATH、SMS_LAB_MOCK_HOST 等环境变量。请确认 sudo 传入的环境。管理口令传给该脚本后会写入服务单元，优先采用独立受限环境文件。切换前停止已有的独立进程。使用 `systemctl status sms-lab`、`journalctl -u sms-lab -n 100` 检查。卸载脚本为 `sudo ./install-service.sh --uninstall`。

### 3.3 Windows 离线解压启动

在包含 ZIP 和校验清单的目录打开 PowerShell，使用已注入口令的服务环境。首次安装在独立目录下操作，升级时参阅升级手册。

```powershell
$pkg = 'sms-lab-ant-edition-v1.15.0'
$zip = "$pkg.zip"
$entry = Get-Content -LiteralPath .\SHA256SUMS.txt | Where-Object { $_.EndsWith("  $zip") }
if (-not $entry -or (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne ($entry -split '\s+')[0]) { throw '校验失败' }
if (-not $env:SMS_LAB_AUTH_TOKEN) { throw '请先注入服务口令' }
Expand-Archive -LiteralPath $zip -DestinationPath C:\opt
Set-Location "C:\opt\$pkg"
$env:SMS_LAB_MOCK_HOST = '127.0.0.1'
$env:SMS_LAB_DB_PATH = 'C:\ProgramData\SMS-Lab\sms-lab.db'
.\start.bat
```

确保服务账号可以写数据目录。也可以执行 `.\start.ps1`。启动后保持窗口打开，另开窗口执行 `Invoke-RestMethod http://127.0.0.1:3100/api/health`，按 Ctrl+C 停机。需要常驻时参阅 4.3。

## 4. 方案二：Windows 服务器源码部署

### 4.1 构建与启动

```powershell
cd C:\opt\sms-lab
npm ci
npm run build
npm test
$env:PORT = "3100"
npm start
```

### 4.2 Windows 防火墙放行

```powershell
# 放行 Web 控制台端口（建议限定内网网段）
New-NetFirewallRule -DisplayName "SMS-Lab Web Console" -Direction Inbound -Protocol TCP -LocalPort 3100 -RemoteAddress <管理网段CIDR> -Action Allow

# 对接外部真实联通网关时，放行 SGIP 回调端口并限定源 IP
New-NetFirewallRule -DisplayName "SMS-Lab SGIP Callback" -Direction Inbound -Protocol TCP -LocalPort 8802 -RemoteAddress <联通网关IP> -Action Allow
```

### 4.3 后台常驻运行（PM2 或 NSSM）

```powershell
# 方式 A：PM2
npm install -g pm2
pm2 start backend/dist/index.js --name sms-lab --cwd C:\opt\sms-lab
pm2 save
```

> **方式 B：NSSM 服务**：下载 `nssm.exe`，`nssm install sms-lab`，将 `Path` 指向 `node.exe`，`Startup directory` 设为项目（或解压）根目录，`Arguments` 填 `backend/dist/index.js`，随后执行 `nssm start sms-lab`。

---

## 5. 方案三：Linux (systemd) 源码生产部署

```bash
# 1. 部署并编译测试
cd /opt/sms-lab
npm ci
npm run build
npm test

# 2. 创建低权限专用账户
sudo useradd -r -s /usr/sbin/nologin smslab || true
sudo mkdir -p /opt/sms-lab/backend/data
sudo chown -R smslab:smslab /opt/sms-lab
```

执行 `sudo install -d -o smslab -g smslab -m 0750 /var/lib/sms-lab`。使用受限管理工具创建仅 root 可读的 `/etc/sms-lab.env`，写入非空的 `SMS_LAB_AUTH_TOKEN` 环境赋值。用 `command -v node` 确认实际 Node 路径。创建 `/etc/systemd/system/sms-lab.service`：

```ini
[Unit]
Description=SMS-Lab China 3-Carrier SMS Protocol Load Testing Platform
After=network.target

[Service]
Type=simple
User=smslab
Group=smslab
WorkingDirectory=/opt/sms-lab
Environment=NODE_ENV=production
Environment=PORT=3100
Environment=SMS_LAB_DB_PATH=/var/lib/sms-lab/sms-lab.db
Environment=SMS_LAB_MOCK_HOST=127.0.0.1
EnvironmentFile=/etc/sms-lab.env
ExecStart=/usr/bin/node /opt/sms-lab/backend/dist/index.js
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

> 说明：服务内置 `SIGINT` / `SIGTERM` 优雅停机处理，收到停止信号后会自动停压、关闭 Mock 网关、刷新 SQLite WAL 并退出。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sms-lab
sudo systemctl status sms-lab
```

---

## 6. 方案四：Nginx 反向代理与 HTTPS/WSS 配置

SMS-Lab 的监控大盘、报文流和 Mock MT/MO 收件箱依赖 `/ws` WebSocket 长连接，通过 Nginx 暴露服务时**必须配置 WebSocket Upgrade 头**并建议启用访问控制：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name sms-lab.example.com;

    ssl_certificate     /etc/nginx/ssl/sms-lab.crt;
    ssl_certificate_key /etc/nginx/ssl/sms-lab.key;

    # 按现场管理网段配置允许列表。应用 Bearer 口令与 Basic Auth 共用 Authorization 头，不应叠加。
    # allow 10.0.0.0/8;
    # allow 192.168.0.0/16;
    # deny all;

    client_max_body_size 5m;

    location /ws {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        access_log off;  # WebSocket URL 可能包含访问令牌，若需审计请另设不记录查询串的格式
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

> 如需由 Prometheus Server 跨机采集指标，确保 `/metrics` 端点可由内网 Prometheus 实例访问（建议在 Nginx 上仅对监控网段放行 `location = /metrics`）；若已配置 `SMS_LAB_AUTH_TOKEN`，请在 Prometheus `scrape_configs` 中配置 `authorization.credentials` 或显式设置 `SMS_LAB_METRICS_PUBLIC=1`。若希望审计日志记录客户端真实 IP，可在 Nginx 后端进程中开启 `SMS_LAB_TRUST_PROXY=1`。

---

## 7. 方案五：Docker 与 Docker Compose 容器部署

Git 源码根目录提供 `Dockerfile`、`docker-compose.yml` 与 `.dockerignore`，镜像已包含多阶段编译、生产精简依赖、`/api/health` 健康检查探针，并默认暴露 `3100`（控制台）及 `7890 / 7891 / 8801 / 8802 / 8890`（四大运营商协议挡板端口，`SMS_LAB_MOCK_HOST=0.0.0.0`）。

```bash
# 先通过部署环境注入 SMS_LAB_AUTH_TOKEN，Compose 已配置必填检查
# 按需把端口绑定改为 127.0.0.1:3100:3100 等，检查可选 V3 端口映射
docker compose config --quiet
# 1. 构建并后台启动容器（SQLite 数据持久化至宿主机 ./data 目录）
docker compose up -d --build

# 2. 查看健康状态与日志
docker compose ps
docker compose logs -f sms-lab
```

### 7.1 纯运营商挡板与多核 Worker 隔离模式

如果将服务独立部署为纯运营商挡板机（供跨机 JMeter / Java / Go SDK 等外部压测端接入，支撑数万 TPS 压测），建议同时开启 `stub` 模式与 **Worker 线程隔离模式**：

```bash
SMS_LAB_MODE=stub SMS_LAB_STUB_WORKERS=1 SMS_LAB_MOCK_HOST=0.0.0.0 node backend/dist/index.js
# 或
node backend/dist/index.js --stub-only --stub-workers
```

---

## 8. 对接外部真实运营商网关的网络配置

1. **CMPP 2.0 / CMPP 3.0 / SMGP 3.0（单向长连接复用）**：
   - 状态报告与上行短信直接复用压测端主动建立的 TCP 长连接回推。
   - 仅需放行本机出站访问网关 `IP:Port`，且本机出口 IP 已加入运营商网关白名单。
2. **SGIP 1.2（双向 TCP 连接 — 关键注意）**：
   - 下行：压测端主动连接联通网关 `IP:Port` 发送 `SGIP_BIND(1)` 与 `SGIP_SUBMIT`。
   - 回执/上行：联通网关主动向通道配置中的 `sgipCallbackHost:sgipCallbackPort`（默认 `8802`）发起反向 TCP 连接，发送 `SGIP_BIND(2)` 及 `SGIP_REPORT` / `SGIP_DELIVER`。
   - 对接外部真实网关时，请将 `sgipCallbackHost` 设为 `0.0.0.0`（监听全网卡）或本机可达内网 IP，确保 NAT/防火墙放行联通网关 IP 入站访问该端口；若仅测 Submit 不收回调，可将 `sgipCallbackPort` 设为 `0`。
3. **号码规范化与扩展码**：
   - 联通 SGIP 等部分真实网关要求被叫号码带 `86` 前缀，可在通道配置勾选 **「被叫号码自动补全 86 前缀 (`autoPrefix86`)」**；需测试子端口时填写 **「扩展码后缀 (`extCode`)」**。

---

## 9. 部署验收检查清单

```bash
# 1. 健康探针与版本核验
curl -s http://127.0.0.1:3100/api/health
# 预期返回: {"ok":true,"version":"1.15.0","mode":"full",...,"mockGateways":[{"id":"mock-cmpp2","protocol":"cmpp2","running":true,"host":"0.0.0.0","port":7890},...]}

# 2. 使用与服务端相同的管理口令，在受控终端检查接口
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" http://127.0.0.1:3100/api/stub/telemetry | head -c 240
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" http://127.0.0.1:3100/metrics | grep sms_lab_stub_ | head
curl -fsSI http://127.0.0.1:3100/
```

确认实际模式、各挡板 host/port、控制台在线状态和页面静态资源。在启用管理口令的环境中，无口令访问 `/api/channels` 应返回 401。先排除已改指向的内置通道，再对一个已核实回环目标单发测试，核对提交、送达和重组。导入旧库时同时核对通道、账号、方案、历史报告和留存策略。任何目标不明时暂停实发。

## 10. Linux RHEL 7 / 8 / 9 兼容性与 30,000+ PDU/s 高并发部署指南

SMS-Lab 后端仅依赖纯 JavaScript 运行时依赖（`express` / `ws` / `zod` / `iconv-lite`）以及 Node.js 原生内置模块（`node:sqlite` / `node:worker_threads` / `node:net`），**零原生 C++ Addon 编译依赖**，但不同 RHEL 大版本的 `glibc` 版本对 Node.js 22.13+/24+ 运行方式有明确差异：

### 10.1 RHEL 7 / 8 / 9 兼容矩阵

| 操作系统 | 系统 `glibc` | 推荐运行方式 | 注意事项 |
| :--- | :--- | :--- | :--- |
| **RHEL 9 / Rocky 9 / Alma 9** | `glibc 2.34` | 直接运行官方 Node.js 22.13+ / 24+ 或 Podman/Docker | 部署后验证 `start-high-perf.sh` 与离线压缩包 |
| **RHEL 8 / Rocky 8 / CentOS Stream 8** | `glibc 2.28` | 直接运行官方 Node.js 22.13+ / 24+ 或 Podman/Docker | 满足官方 Node.js 22+/24+ 最低 `glibc 2.28` 要求 |
| **RHEL 7 / CentOS 7** | `glibc 2.17` | **首选 Docker 容器 (`--network host`)**；无容器环境使用 Node 22 `linux-x64-glibc-217` 社区构建 | 官方 Node 22+ 二进制会报 `GLIBC_2.28 not found`；Docker 镜像内自带独立 glibc，可直接在 RHEL 7 (Kernel 3.10+) 无痛运行 |

> **RHEL 7 容器化高并发启动示例（推荐 `--network host` 避免 NAT 损耗）**：
> ```bash
> docker run -d --name sms-lab --restart unless-stopped \
>   --network host \
>   --ulimit nofile=65535:65535 \
>   -e SMS_LAB_STUB_WORKERS=1 \
>   -e SMS_LAB_DB_PATH=/app/backend/data/sms-lab.db \
>   -v /opt/sms-lab/data:/app/backend/data \
>   sms-lab:latest
> ```
> **RHEL 7 非容器宿主机方案**：从 `https://unofficial-builds.nodejs.org/download/release/` 下载 `node-v22.x.x-linux-x64-glibc-217.tar.xz` 解压加入 `PATH`，即可直接执行 `./start-high-perf.sh`。

### 10.2 RHEL 防火墙与 SELinux

先检查活动区域和现行策略，仅允许管理网段访问控制台，挡板及回调只允许已授权测试来源。无需跨机访问时维持本机绑定。以下命令只读取当前配置。

```bash
sudo firewall-cmd --get-active-zones
sudo firewall-cmd --list-all
getenforce
```

反代失败时检查 SELinux 拒绝记录和代理日志，按现场策略授予所需转发权限。勿通过关闭全部访问控制排障。

### 10.3 30,000+ PDU/s 系统内核与 `systemd` 调优

```bash
# /etc/sysctl.d/99-sms-lab.conf
net.core.somaxconn = 4096
net.core.netdev_max_backlog = 16384
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_local_port_range = 10240 65000
```

执行 `sudo sysctl --system` 生效，并在 `systemd` 服务单元的 `[Service]` 中确保配置：

```ini
LimitNOFILE=65535
Environment=SMS_LAB_STUB_WORKERS=1
```

在 Web 控制台 **「压测编排」** 中开启 **「关闭抓包 (高速)」**（或按比例抽样 `1/1000`），将 **「发压多核并行引擎」** 设为 `自动` 或 `4~8 核并行 Worker`，每通道连接数设为 `4~8`、滑动窗口设为 `256~512`，同时在 **「运营商挡板」** 开启 **「一键高速挡板模式」** 并将模拟延迟设为 `0ms`，再分档记录实际吞吐和延迟。**30,000 PDU/s 是压测目标，实际容量取决于硬件、回执与报文长度**。

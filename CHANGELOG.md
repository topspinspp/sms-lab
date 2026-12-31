# 更新日志 (Changelog)

本文件记录 **SMS-Lab · Ant Edition（运营商短信协议压力测试与挡板服务平台 · 定制版）** 各版本的核心变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

---

## [1.15.0] - 2027-01-01

- 工作台统一导航、登录、主题、表格与图表。大盘优先显示四项关键指标，窄屏按可用空间折叠。交付页新增随表单更新的封面与章节目录。
- 客户报告增加端到端成功率及独立门槛，分别显示回收与送达口径。增加业务漏斗、补记对照，明确历史快照和缺失证据。修正批量分母、阈值舍入和错误码脱敏归类。
- 调整 Word 和 PDF 的封面、验收矩阵、曲线及明细。更新配套样稿和图文手册。
- 管理端无口令时仅监听本机。支持指定口令文件及数据库同目录的 admin.token，收紧匿名健康探针和管理连接认证。升级前请检查反向代理、容器和服务启动环境。
- [封版验收和样稿数据](docs/ACCEPTANCE-1.15.md)与[缺陷记录](docs/BUGS.md)。

## [1.14.0] - 2026-12-31

本次按四阶段合并开发，操作步骤见[测试交付工作台](docs/DELIVERY-1.14.md)。以下阶段为功能范围，未单独发布中间包。

- **1.11.0**　回执与外部清单逐条关联，核对状态转换、路由、内容摘要、计费单位和金额。提供静态通道检查及四策略内存演练。
- **1.12.0**　计划顺序、重复、定时、失败策略、按通道并行、自动容量复测、种子数据集和上行专项。服务重启后中断编排。
- **1.13.0**　HTTP 分段采样、被测主机资源上报、后台告警与恢复、历史基线、Word 和 PDF 交付报告。支持六项验收指标、预览变化检查和定稿归档。
- **1.14.0**　HTTP GW 字段和应答映射、项目环境和成员角色、通道版本与恢复。增加 SQLite 表及运行时字库资源。

## [1.10.0] - 2026-12-31

### 操作保护和统计修复

- 分实例保留挡板草稿，保护原始清单输入。区分标准压测与极限性能的追踪设置，完整业务验证强制抓包与追踪。
- 启动前展示回调、通道占用、目标和估算口径。巡检区分全部、筛选与勾选范围。无样本报告显示横线。
- 回执支持上下翻页、轨迹、批量确认和筛选导出。候选变化时整批回退，历史统计按原规则修正，首次计费保留。

### 监控和工作区

- 监控大盘增加通道监控、失败分析和推送监控，系统性能支持四档趋势、任务时间对齐和持续超限提示。
- 可靠推送增加实例暂停、独立限速、恢复继承、发送中标记与近期投递摘要。沿用原有全局接口。
- 历史任务支持服务端条件查询和分页。增加场景分片跳转、报文候选对比、通道分组、快捷导航与通知中心。
- 更新 29 页图文手册及 31 张截图。完整清单见 [v1.10.0 验收记录](docs/UI-1.10.md)。

## [1.9.0] - 2026-12-30

### 新增

- 监控大盘新增「系统性能」，展示资源、队列、数据库线程、连接与推送情况，支持按类型暂停、限速及失败重推。
- Plain 和 Techown 挡板可启用文件库可靠推送，支持重启恢复、自动退避和目标变更保护。
- 标准压测、完整业务验证、极限性能三种模式。新增异步存储接口、Prometheus 指标与本机对比脚本。

### 调整与修复

- 隔离 SQLite 高频读写，批量提交目标和回执，引入队列背压。HTTP 回调在写入成功后确认，多发送 Worker 共用接收端。
- 回执增量统计、部分索引、游标分页，统一历史补记、状态修正与计费核对。
- 压缩新波形，可选按天降采样和清理重复轨迹。旧版回退需恢复升级前备份。
- 新增架构及测试报告，更新部署、值守、升级和接口说明，重拍图文手册 21 张截图。

## [1.8.0] - 2026-12-30

### 新增

- 独立回执中心（Alt+8），按分类和接收协议组合查询，保留历史报告中的任务回执入口。
- 挡板工作台拆分七个可收藏的子页。编排与通道编辑新增分区定位，通道、实例、场景和历史任务支持筛选或搜索。
- 更新图文操作手册，15 页、17 张新版截图，增加窄屏使用说明。

### 修复

- 修正无采样比率显示、窄屏按钮遮挡、长方案名溢出、图表缩放和刷新子页定位问题。抓包筛选可单独重置。
- 从 v1.7.0 升级不改变数据结构、协议、回执覆盖与计费。详见[升级与回滚](docs/UPGRADE.md)。

---

## [1.7.0] - 2026-12-29

### 新增

- 按通道选择最新、首次、成功优先或手动确认，默认优先比较网关报告时间。收件箱支持冲突、待确认和已修正筛选，展示变更轨迹并提供确认与保留操作。
- 增加轨迹查询与候选确认接口、回执核对指南、图文手册和离线包回归检查。

### 修复与升级

- 区分重复、冲突和实际修正。覆盖同步修正活动任务和历史报告的送达、失败、分类及错误码，保留唯一数和首次计费。重复确认或过期确认无法再次生效。
- 旧库首次启动自动迁移，已知冲突从重复次数中拆出。旧通道未配置时也采用最新策略。恢复推送前核对[升级指南](docs/UPGRADE.md)。

---

## [1.6.0] - 2026-12-29

### 新增

- Plain 与 Techown 双端适配，包含短信提交、状态报告、上行、推送和拉取。支持 Plain 批量报告、独立推送凭据及 Techown 上行解码。
- 状态报告收件箱支持按通道、任务、消息 ID、号码和状态查询。新增 `GET /api/receipts` 与 `POST /api/receipts/associate`。
- SQLite 持久化受理索引，按原任务补记迟到回执。旧任务可导入逐号码受理清单，CSV、HTML 和报告详情显示补记数。

### 修复与升级影响

- 公共监听地址不再用作推送目标。修正 Plain 应答判断、长 ID 精度及 Techown 同批多号码去重。重复和冲突单列，送达率分母改为唯一回执。
- 升级会建表和索引。删除任务时同时清理关联数据。升级前备份数据库，迁移及回滚见 [UPGRADE.md](docs/UPGRADE.md)。
- 验收覆盖 142 项后端测试、57 项浏览器测试及离线双包烟测。现场验证数据只记录汇总，见 [BUGS.md](docs/BUGS.md)。

## [1.5.3] - 2026-12-28

- 修复多 Worker 固定总量、低速预算、号码池切分、重复回执、待回执超时与任务异常终态。补充协议连接生命周期、导入及报告删除校验。
- 内置通道按真实端点匹配运行中的本机挡板。V3 预设保留目标选择，外部发送要求确认，服务端复核已确认的快照。
- 增强抽屉防误关、敏感字段遮罩、导出与删除确认、草稿恢复和失败重试。修复历史查询竞态、报告联动、抓包快照和键盘定位。
- 七个主页面增加九种窗口的浏览器回归。更新部署、升级、运维及图文用户手册，补充[缺陷记录](docs/BUGS.md)。
- 本地正式封版增加全量浏览器测试和双归档解压启动检查。发布包仅带本版图文手册。

## [1.5.2] - 2026-12-11 (Ant Edition HTTP V3 双端实时连接监控与挡板真实 TCP 会话追踪 Release)

### 新增与优化 (Added & Improved)
- **客户端监控大盘 HTTP V3 双端实时连接观测 (`DashboardPage.tsx` / `App.tsx` / `Layout.tsx`)**：
  - 监控示波器顶栏实时显示 HTTP V3 活跃 Socket 与挡板 TCP 连接数；新增「HTTP V3 双端实时连接」状态条（并排展示客户端发压侧活跃/空闲/排队/上限 Socket 与挡板接入侧真实 TCP 连接/在途请求/异步回调 Socket）。
  - 左下明细区升级为「发压通道连接 / 挡板接入连接」双标签页（空闲态可回退展示已就绪 HTTP V3 通道连接池）；顶栏「挡板」状态胶囊悬停提示补充逐实例连接数并在连接 > 0 时显示实时连接徽标。
- **挡板侧真实底层 TCP Socket 追踪与会话控制 (`http-v3/mock-server.ts` / `http-gw/mock-server.ts` / `http-v3/callback-receiver.ts` / `mock-manager.ts`)**：
  - HTTP V3 / HTTP GW 挡板与固定端口回调接收器均接入真实 `net.Socket` 生命周期跟踪，实时上报 `activeTcpConnections`、`inFlightRequests`、`callbackActiveSockets`、`callbackFreeSockets` 与会话级 `tcpConnections`，客户端断连瞬间立即归零并自动清理 60s 以上无连接虚拟会话。
  - `kickSession`/`kickAccount` 升级为真正关闭/RST 底层 TCP 连接；挡板遥测汇总 `totalTcpConnections`、`totalInFlightRequests` 与 `HTTP / HTTP V3 网关` 运营商视图。
- **运营商挡板监控面板与网关卡片升级 (`StubMonitorPanel.tsx` / `MockGatewayPage.tsx`)**：
  - 多网对比折线图补齐 `HTTP / HTTP V3` 与 `SMPP` 曲线，右侧遥测栏新增 `HTTP V3 实时连接` 指示，分网卡片/实例表/活跃会话行与网关卡片全面展示实时 TCP 连接、在途请求与回调连接池状态；修复单线程压测最终快照及空闲通道池状态保留 HTTP V3 Socket 统计。

### 验证 (Verified)
- `backend/src/__tests__/http-v3.test.ts` 新增第 5 项测试校验 HTTP V3 挡板 `activeTcpConnections`、会话 `tcpConnections`、遥测 `totalTcpConnections`、回调接收器连接数及客户端断开即归零；全量构建、后端 16 套件 90 项测试与 Playwright 13 项 E2E 全部通过。

---

## [1.5.1] - 2026-12-11 (Ant Edition 公网高并发优化：HTTP V3 2,000 Socket 连接池、TLS 会话复用、慢启动爬坡与实时 Socket 遥测 Release)

### 新增与优化 (Added & Improved)
- **突破 HTTP V3 公网 RTT 并发上限（单通道支持 `1 ~ 2,000` Keep-Alive Socket）**：
  - `HttpV3Client` 引入环境与目标感知的动态 `SharedAgent`：`computeHttpV3MaxSockets()` **仅在 Windows 本机回环 (`win32 && isLoopbackHost`) 保留 `SOMAXCONN=200` 保护**，面向 Linux 压测机或远端公网客户主机彻底解除 `64/24` 硬编码天花板，支持高延迟公网环境（20–50ms RTT）稳定拉满 30,000 SMS/s 目标。
  - **单 Worker 单实例复用连接池 + `windowSize = effectiveMaxSockets`**：无论 `connections` 配置为 100 还是 2,000，每个 Worker 对每条 `http_v3` 通道只建 1 个客户端实例（杜绝上千次 `/querySmsTemplate` 握手风暴），并将滑动窗口与连接池容量精确对齐，消除 `http.Agent` 内部隐性排队假延迟；同时为 `https.Agent` 启用 `maxCachedSessions` TLS 会话复用与 `SO_KEEPALIVE(15s)` 长连接保活。
  - **高并发建连慢启动与多核 Worker 分片解放**：单通道请求并发超过 64 且持续时长 ≥10s 时自动启用最高 3s 线性慢启动（防瞬间 SYN/TLS 洪峰打爆客户 SLB/WAF）；多核分片对 `http_v3` 采用 $O(W)$ 均摊算法（跨核心上限放宽至 16 核），并修正全局 `httpCallbackUrl` 配置下仍被 `httpCallbackPort > 0` 锁死在单核的限制。
  - **常驻空闲池精准隔离**：HTTP V3 空闲常驻状态仅维持 1 条轻量心跳会话，不再按 1,500 并发建立无效常驻连接。
- **全链路真实 HTTP Socket 实时监控与公网 RTT 配比助手**：
  - `MetricsSnapshot.channelMetrics` 新增 `httpActiveSockets`、`httpFreeSockets`、`httpQueuedRequests`、`httpMaxSockets`，监控大盘实时呈现 `已建/上限 · 活跃/空闲 · Agent 排队告警`。
  - 通道管理与压测编排按协议智能切换限额（HTTP V3 支持 `1..2000` 并附带 64~2000 快捷档位与利特尔法则 RTT 推荐计算、12/16 核 Worker 下拉项，非 HTTP V3 严格保持 `1..200`）。

### 验证 (Verified)
- `http-v3.test.ts` 新增公网/回环 `maxSockets` 矩阵、1..2000 API 协议分档校验与 120 连接 4 Worker Socket 遥测端到端测试；全量构建、后端 16 套件 89 项测试与 Playwright 13 项 E2E 全部通过。

---

## [1.5.0] - 2026-12-11 (Ant Edition 定制版封版：HTTP V3 新短信平台全栈、20,000 条/s 混合压测方案与前沿 UI 全局重构 Release)

### 新增与升级 (Added & Improved)
- **项目定制化重命名与品牌升级 (`SMS-Lab · Ant Edition`)**：
  - 控制台顶栏、页面标题、访问解锁浮窗、HTML 压测报告、服务端日志及离线封版包统一升级为 **`SMS-Lab · Ant Edition`**（产物命名 `sms-lab-ant-edition-v1.5.0.{tar.gz,zip}`）。
- **HTTP V3 新短信平台协议全栈客户端与服务端挡板 (`http_v3`, `:8089`)**：
  - 完整实现 `/inter/sms/V3/send`（模板发送）、`/inter/sms/V3/sendPersonality`（个性化群发，单请求支持 1~1000 号码与每号码动态变量 `{{phone}}`/`{{rand6}}`/`{{seq}}`）、`/inter/sms/V3/querySmsTemplate`、`/inter/sms/V3/querySmsTemplateByCode` 及状态报告 / 上行 MO JSONArray 异步回调（严格校验 `SUCCESS` 响应）。
  - 支持 `HMAC-SHA1` 多编码（`hex` / `hex_upper` / `base64`）、双时间戳格式（13 位 UNIX 毫秒 / 14 位 `yyyyMMddHHmmss`）、代理前缀 `httpBasePath`、自签名 HTTPS 放行 `httpAllowInsecureTls`、纯净请求头模式 `httpV3StrictHeaders`、长短信 ≤1000 字整包直发 `httpV3NoSplitLongSms` 与 `bizProperties` 原样透传。
  - 通道管理新增 **一键部署 HTTP V3 自测套件** 与 **4 标签 HTTP V3 客户联调工作台**（一键签名探测 & 实时 curl 生成、远端模板拉取与回填、`requestId` 幂等重放与定时校验、独立固定端口常驻回调接收器）。
- **万级高并发 HTTP V3 性能深度调优（本机环回 0 错误跑满 20,000+ 条/s）**：
  - 客户端引入线程级共享 Keep-Alive 连接池（单 Worker 上限 24 连接适配 Windows `SOMAXCONN=200` 约束）、`LIFO` 调度、`TCP_NODELAY`、陈旧连接瞬断 1 次透明重试、无抓包零序列化快路径及毫秒级 HMAC 签名缓存。
  - 挡板侧修复多 Worker 回调 URL 覆盖问题，引入 500 条自适应 JSONArray 微批回调器、Socket 对端地址 `WeakMap` 缓存与高负载抓包/收件箱采样保护，回调延迟由 36s 降至 `10–35ms`、0 报错。
- **异构混合压测引擎、性能数据分析看板与 10 项达标自动验收矩阵**：
  - 新增 `rateLimitUnit: 'sms'`（按折合下发短信条/秒限速）与异构每场景 `batchSize`（`500 / 10 / 1` 批量/通知/验证码精确请求权重换算）；压测编排内置 4 套混合压测方案一键预设与 5 档 60 分钟阶梯加压开关，SLA 新增越界自动降速 50% 与最大回执积压熔断。
  - 新增 `PerformanceAnalysisPanel` 性能数据分析看板：涵盖速率性能、4 类失败剖析、Submit/回执延迟分布直方图与 CDF、成功率与每秒失败趋势、分业务类型统计（号码返回率 / 状态率 / 10s·30s 到达率 / 双代 `smsId` 去重重推率 / 计费 `cost`）及 10 项自动验收矩阵（同步导出至 CSV 与 HTML 报告）。
- **全站 7 大页面前沿 UI 与交互深度重构**：
  - 去除嵌套卡片冗余边框、修正切页滚动未复位、统一 `tabular-nums` 排版层次；重构监控大盘（首屏直显双口径速率）、压测编排（合并预设栏、4 列对称方案、去孤卡通道列表、2×2 基线对齐）、运营商挡板（2 层顶栏、4 列运营商卡片、2×3 等高网关卡片 + 奇数末尾通栏、规则引擎双行表单）、通道管理（6 格汇总、按协议分节抽屉、操作列对齐）、抓包审计（双行宽敞筛选 + 左右等高分屏）、历史报告与追溯面板（左侧 `sticky` 吸附 + 时间轴防重叠）；新增 `<768px` 移动端折叠导航菜单、全站弹窗 `Esc`/遮罩关闭及高危操作原地二次确认。

### 验证 (Verified)
- 后端 **16 套 / 88 项单元与集成测试**（含 `http-v3.test.ts`）全部通过；Playwright Chromium **2 套 / 13 项全栈 E2E** 全部通过（含 8 套主题无溢出校验）；桌面 `1440×900` 与移动端 `390×844` 双视口浏览器视觉复核全部通过；本地 4 场景 + 5 档阶梯 20,000 条/s 模拟压测 10/10 验收全部 PASS。

---

## [1.4.2] - 2026-12-08 (Linux 后台守护启动、SSH 断开保活与 systemd 一键服务化补丁 Release)

### 修复与增强 (Fixed & Improved)
- **彻底解决 SSH 客户端断开导致 `start.sh` 服务停止问题**：
  - **后端 `SIGHUP` 守护免疫**：`backend/src/index.ts` 新增 `installDaemonSignalGuard()`，当 `SMS_LAB_DAEMON=1`（非 Windows）时忽略 `SIGHUP` 终端挂断信号，仅响应 `SIGTERM` / `SIGINT` 优雅停机。
  - **离线包 `start.sh` 升级为智能双模守护启动器**：在 SSH / 交互终端中默认以脱离控制终端的后台守护模式启动（`nohup` + Node `detached: true` 新建独立会话 + `stdio` 重定向至 `logs/sms-lab.log` + PID/端口写入 `run/sms-lab.{pid,port}` + 防重复启动 + 15s `/api/health` 就绪探活），关闭 SSH 会话服务持续运行；在 `systemd`（`INVOCATION_ID`）、容器环境（`/.dockerenv` / `/run/.containerenv`）或显式传入 `--foreground` (`-f`) / `SMS_LAB_FOREGROUND=1` 时自动走前台 `exec` 模式。
  - **新增全套 Linux 离线包运维脚本**：随包自动生成 `stop.sh`（PID 校验 + `SIGTERM` 优雅停机 + 可选 `--force`）、`restart.sh`、`status.sh`（PID + 端口 + `/api/health` 存活与挡板状态探测）以及 **`install-service.sh`**（一键注册/卸载 `/etc/systemd/system/sms-lab.service`，彻底免疫 `systemd-logind` `KillUserProcesses=yes` 并实现开机自启与崩溃自动拉起）。
- **运维与升级文档同步完善**：更新 `docs/DEPLOYMENT.md`、`docs/UPGRADE.md`、`docs/OPERATIONS.md` 及 `v1.4.2` 图文操作手册。

### 验证 (Verified)
- `backend/src/__tests__/resilience-ws-db.test.ts` 新增 `installDaemonSignalGuard()` 单元测试；全量后端 **15 套 / 85 项测试**与 Playwright **2 套 / 13 项 E2E** 全部通过；6 个生成的 `.sh` 脚本均通过 `sh -n` 静态语法检查与 LF 行尾校验。

---

## [1.4.1] - 2026-12-08 (挡板数据留存追溯、状态推送 RESP 延迟曲线与 8 主题风格 UI Release)

### 新增 (Added)
- **运营商挡板 SQLite 数据持久留存与追溯体系**：
  - **MT / MO 短信明细无阻塞批量落库**：新增 `stub_inbox_records`（含长短信分片 UDH/Hex）与 `stub_mo_records`（区分挡板推送 `stub_push` 与客户端接收 `client_recv`）两张 SQLite 持久化表，按 1s/200 条批量事务异步写入，重启自动回填最新 200 条实时收件箱；清空实时收件箱默认不影响底层留存（支持 `?persisted=true` 显式清理）；支持按协议、方向、手机号、MsgId/内容/SP 关键字、起止时间分页检索与 CSV/JSON 导出。
  - **外部客户会话与关键事件审计流水 (`stub_events`)**：自动持久记录 `session_connect`、`session_disconnect`（含在线时长与收发计数）、`auth_failed`（含拒绝原因与源 IP，兼容多核 Worker 跨线程转发）、`session_kick`、`session_blackhole`、`alert_triggered`、`mo_push`、`snapshot_archived`、`stats_reset` 事件，支持多维筛选与 CSV/JSON 导出。
  - **挡板统计归档快照 (`stub_archives`) 与自动防丢保护**：支持手动一键归档当前统计（含自定义名称与备注）、统计清零前自动归档 (`auto_reset`) 与优雅停机前自动归档 (`auto_shutdown`)，完整留存运营商/SP 账号/错误码汇总与吞吐/延迟回放曲线，支持 JSON/CSV 导出。
  - **可配置留存与自动滚动裁剪策略 (`stub_retention_config`)**：`stub_telemetry_rollups` 新增每分钟增量计数（`delta_received` 等）并扩展至 **`6h / 24h / 7d / 30d`** 趋势查询与 CSV/JSON 导出；支持自定义各表留存天数与上限行数（默认遥测 30 天、MT/MO 14 天、审计事件 30 天、归档 90 天）、实时 SQLite 容量统计与一键清理过期数据。
  - **前端「数据留存与追溯」工作台**：新增 `StubTraceabilityPanel` 并同时挂载于「运营商挡板 → 数据留存与追溯」与「历史报告 → 挡板数据留存与追溯」。
- **全 6 协议状态推送 RESP 响应延迟监控曲线**：
  - 新增有界无泄漏的 `ReportRespLatencyTracker`（65,536 上限 + 60s 自动过期清理），在 **CMPP 2.0/3.0 (`DELIVER_RESP`)、SMGP 3.0 (`DELIVER_RESP`)、SGIP 1.2 (`REPORT_RESP`)、SMPP 3.4 (`DELIVER_SM_RESP`)、HTTP 网关（回调 POST 响应）** 全部 6 种协议及多核 Worker 隔离模式下实时统计客户端回复回执 RESP 的 **Avg / P95 / P99 / Max (ms)** 与待响应积压数。
  - 挡板监控面板新增独立 **「状态推送 RESP 响应延迟曲线 (ms)」**（支持 `Avg / P95 / P99` ↔ `分网均值对比` ↔ `6h/24h/7d/30d` 持久化趋势切换），归档快照同步回放该延迟曲线；Prometheus `/metrics` 新增 `sms_lab_stub_report_resp_latency_{avg,p95,max}_ms` 与 `sms_lab_stub_report_resp_pending` 指标；SQLite `stub_telemetry_rollups` 新增 `avg_report_resp_ms` / `p95_report_resp_ms` / `max_report_resp_ms`。
- **8 套主题风格 UI、主强调色解耦与环境警示顶栏**：
  - 在原有 **浅色工作台 (`light`)** / **深邃暗蓝 (`dark`)** 基础上新增 6 套专属配色：**曜石纯黑 (`black` OLED 纯黑)**、**NOC 终端青绿 (`cyber`)**、**琥珀示波器 (`amber`)**、**深空极光紫 (`midnight`)**、**暖纸柔光 (`paper`)** 与 **高对比投影 (`high-contrast`)**，叠加 **跟随系统 (`system`)** 共 9 项可选。
  - 顶部右上角升级为 **「主题风格工作室」** 控件，支持独立解耦覆盖 **主强调色**（随主题 / 经典蓝 / 通信绿 / 琥珀橙 / 极客紫 / 警示红）以及 **环境警示顶栏**（关闭 / 测试 / 联调 / 生产 + 自定义环境名，顶部 3px 彩条防多窗口误操作）。

### 验证 (Verified)
- 新增 `backend/src/__tests__/stub-persistence.test.ts`（覆盖重启恢复、手动/自动归档、6 协议多核 Worker 隔离模式下回执 RESP 延迟与 `auth_failed` 跨线程透传），后端扩展至 **15 套 / 85 项测试全部通过**；Playwright 扩展至 **2 套 / 13 项全栈 E2E 全部通过**（覆盖 8 套主题视觉无溢出校验、RESP 延迟曲线与数据留存追溯工作台）。

---

## [1.4.0] - 2026-12-07 (全场景企业级压测与挡板混沌工程 Release)

### 新增 (Added)
- **运营商挡板 6 项企业级治理与混沌工程能力**：
  1. **按 SP 账号独立流控/日配额与多维监控下钻**：SP 账号新增 `maxTps` 与 `dailyQuota` 独立配额限制（SQLite `stub_accounts` 自动幂等迁移）；挡板遥测新增 `byAccount` 账号级实时入站 TPS、受理率、今日用量、流控统计及 Prometheus `sms_lab_stub_account_*` 指标，监控面板支持按 SP 账号查看明细并一键踢断。
  2. **定向 MO 推送与批量 MO 压测发生器**：`POST /api/mock/:protocol/push-mo` 支持按 `targetAccount` / `targetSessionId` / `instanceId` 定向推送上行短信；新增后台批量 MO 压测发生器（`POST /api/stub/mo-batch/start`、`stop`、`GET /status`），支持 `{seq}/{phone}` 模板变量、自定义速率与实时进度监控。
  3. **会话级运维与混沌注入**：支持对任意活跃外部 TCP 会话执行优雅踢断 (`FIN`)、链路闪断 (`TCP RST`)、按账号批量踢断，以及会话级/实例级 **黑洞静音 (`blackholeMode`)**（只收不回包，用于压测客户端超时与重连逻辑）。
  4. **可选服务端主动心跳探活**：挡板实例支持配置 `serverHeartbeatEnabled`、`serverHeartbeatIntervalMs` 与 `serverHeartbeatMaxMissed`（默认关闭，不主动断开纯连接测试客户），开启后自动按协议发送 `ACTIVE_TEST` / `ENQUIRE_LINK` 并在连续失联超阈值后主动清理僵死会话。
  5. **真实多状态回执分布矩阵、长尾延迟与长短信分片故障注入**：支持自定义权重回执状态矩阵（如 92% `DELIVRD` / 4% `UNDELIV` / 2% `EXPIRED` / 1% `REJECTD` / 1% 静默丢弃 `DROP`）、长尾延迟乱序回执（`reportTailDelayPct` / `reportTailDelayMs`），以及针对长短信第 N 片（`failSegmentIndex` / `failSegmentAction`）的精准拒收、超时或回执失败注入。
  6. **SP 账号与挡板规则 JSON/CSV 批量导入导出**：新增 `/api/stub/accounts/export|import` 与 `/api/stub/rules/export|import`，内置 CSV 公式注入中和与 Zod/ReDoS 安全校验。
- **压测引擎 4 项高阶编排与零断连能力**：
  7. **多列 CSV 参数化数据池 (`phoneMode: 'csv'`)**：支持粘贴或上传多列 CSV，发压时按行轮询并在单核与多核 Worker 中自动展开任意 `{colName}` 模板占位符。
  8. **自定义多阶段曲线 (`loadMode: 'stages'`) 与不相交通道并行多任务**：支持可视化编排「预热爬坡 → 稳态巡航 → 峰值冲刺 → 平滑降载」线性分段曲线；压测引擎升级为通道级原子锁协调器，允许在不重叠的通道上同时运行多个压测任务（大盘自动提供任务切换条，重叠通道保持 400 互斥拦截）。
  9. **空闲常驻连接零断连借用 (`ChannelPoolManager.borrowClients` / `returnClients`)**：单线程压测且滑动窗口兼容时直接借用通道已有空闲常驻 TCP 连接发压并在结束后无感归还，对端挡板连接数全程不归零。
  10. **高并发伴随端到端正确性探针 (`probeConfig`)**：压测期间按周期发送带标识校验探针短信并验证无损还原与 `DELIVRD` 回执，实时在大盘与报告中输出 `probeStats` 通过率。
- **国际与互联网协议扩展及长周期可观测性**：
  11. **SMPP 3.4 (`smpp34`, `:2775`) 与 HTTP/HTTPS 短信网关 (`http_gw`, `:8088`) 全栈支持**：完整实现客户端、挡板服务端（含异步 Webhook 回执回调与 MO 推送）、抓包解码与通道/挡板一键预设创建（内置四大国内运营商挡板默认保持不变）。
  12. **SQLite 持久化 1 分钟聚合长周期趋势 (`6h / 24h / 7d`) 与挡板异常 Webhook 告警**：新增 `stub_telemetry_rollups` 7 天持久化聚合表（`GET /api/stub/telemetry/history?range=6h|24h|7d`）与 `stub_alert_config`（支持拒收率超限、背压丢包突增、限速飙升、客户端全部断连自动推送钉钉/企微/飞书/通用 Webhook 并带冷却去重）。

### 验证 (Verified)
- 新增全功能回归测试套件 `backend/src/__tests__/enterprise-v140.test.ts`，后端扩展至 **14 套 / 82 项测试全部通过**；Playwright **2 套 / 12 项全栈 E2E 全部通过**（明暗双主题零控制台错误与零水平溢出）。
- 同步更新全套 Markdown 文档与 `v1.4.0` 图文版 PDF/Word 操作手册。

---

## [1.3.2] - 2026-12-04 (通道空闲常驻连接池与 MO 直收 Release)

### 新增 (Added)
- **通道空闲常驻 TCP 连接池、心跳保活与免压测上行 MO 直收 (`ChannelPoolManager`)**：
  - 新增通道持久化字段 `keepConnected`（SQLite `channels.keep_connected` 自动幂等迁移）；开启后未启动压测的空闲状态下也会按通道配置连接数（`1..200`，20 条/批并发建连）常驻保持 TCP 长连接在线，自动发送协议心跳（CMPP/SMGP `ACTIVE_TEST` + TCP KeepAlive 30s + SGIP 回调服务常驻监听），并支持断链指数退避自动重连。
  - 常驻连接直接接入 `mockManager.recordMoMessage()` 与 `packetCapture.record()`，网关/挡板主动推送的上行短信 MO 与心跳帧无需启动压测即可实时入库与抓包查看。
  - **压测自动让渡与无缝恢复**：启动单核或多核压测时自动 `suspendChannels()` 释放目标通道空闲常驻连接，避免触发远端网关 `maxConnections` 限流；压测结束后在 `finally` 中自动 `resumeChannels()` 恢复常驻在线。
  - 新增 REST API：`GET /api/channels/pool-status`、`POST /api/channels/:id/connect`、`POST /api/channels/:id/disconnect`（同步写入 `audit_logs`）及 WebSocket `/ws` `channel_pool_status` 实时状态推送。
  - 前端「通道管理」页面新增顶部 **「常驻在线连接」** 汇总计数、行内实时连接状态徽标（`常驻在线 N/N` / `建连中` / `部分在线` / `压测接管中` / `常驻异常` / `按需建连`）、一键 **「常驻建连 / 断开常驻」** 按钮，以及通道抽屉内 **「空闲常驻在线」**、**「心跳间隔 (ms)」** 与 **「断链自动重连」** 配置项。

### 验证 (Verified)
- 新增后端集成测试 `backend/src/__tests__/channel-persistent-pool.test.ts`，后端扩展至 **13 套 / 77 项测试全部通过**；Playwright **2 套 / 12 项全栈 E2E 全部通过**。
- 同步更新全套 Markdown 文档与 `v1.3.2` 图文版 PDF/Word 操作手册。

---

## [1.3.1] - 2026-12-03 (补丁加固与 1 小时采样窗口 Release)

### 新增与升级 (Added & Improved)
- **监控图 1 小时（3,600 秒）采样窗口扩容与交互式多档切换**：
  - 后端挡板遥测重构为 O(1) 环形缓冲区，默认保留 **3,600 秒（1 小时）**（支持 `SMS_LAB_TELEMETRY_WINDOW_SEC` 最高扩至 `86400`），`GET /api/stub/telemetry` 支持 `?windowSec=` 裁剪；`GET /api/load-tests/active` 从内存有界环零 DB 返回活跃任务最近 3,600 秒快照。
  - 前端监控大盘、运营商挡板监控面板与历史报告回放统一接入 `TimeWindowSelector`（`1m / 5m / 15m / 30m / 1h` + `全部`），配备等比例无断崖保峰降采样（TPS 均值 / P95-P99 峰值保留）与 `mm:ss` 长窗口时间轴。

### 深度代码审查修复与安全加固 (Fixed & Hardened)
- **安全与鉴权闭环（P0）**：
  - 为 `/metrics` 端点补齐 `SMS_LAB_AUTH_TOKEN` 校验（支持 `SMS_LAB_METRICS_PUBLIC=1` 显式放行），且 Prometheus 抓取传 `includeSnapshots: false` 彻底消除同步全表 SQLite 扫描与 `JSON.parse` 阻塞；
  - 历史报告与抓包导出全面改用带 `Authorization: Bearer` 请求头的安全 `Blob` 下载，修复开启口令保护时导出 `401` 并杜绝 URL `?token=` 泄漏；
  - 前端升级为 `'checking' | 'locked' | 'unlocked'` 三态门控消除启动 401 风暴，WebSocket 遇 `4401` 立即清 token、锁屏并终止无限重连循环，后端 `WsHub` 维护独立已认证集合。
- **并发与协议稳定性（P1）**：
  - 修复多核 Worker (`loadWorkers >= 2`) 下 `weighted` / `equal` 分流比例受连接数与 SGIP 单桶影响失真/倒挂的数学缺陷，按全局目标占比精确计算各 Worker QPS 权重与内部通道权重；
  - CMPP / SGIP / SMGP 客户端与 SGIP 回调全部将 `socket.once('error')` 改为持久 `socket.on('error')` 防二次报错崩进程，`net.createConnection()` 后立即启动 8s 总超时覆盖 SYN 丢包与早关断；
  - 修复 `disconnectChannel()` / `stopRun()` 启动期竞态与多核连接数反弹，全部 200 连接批量断连改为 `Promise.allSettled` 并发执行避免 80s 串行卡顿；Worker 内 200 连接改为 20 条/批并发建连；热路径消除 `dispatchRing` 与 `clients.filter` 高频分配。
- **数据、前端与交互打磨（P2）**：
  - SQLite 启用 `PRAGMA busy_timeout = 5000`，`pruneOldTestRuns()` 事务包裹、排除活跃任务并改为非阻塞 `PASSIVE` checkpoint，`appendAuditLog()` 改用 `id <= lastInsertRowid - 500`；审计日志仅在 `SMS_LAB_TRUST_PROXY=1` 时信任 `X-Forwarded-For` 并防 CRLF 注入，补全 `PUT /channels/:id` 审计与 `channelIds` 去重；修复 `report-exporter.ts` 大快照导出 `Math.max(...)` 潜在爆栈；
  - 压测编排/一键体验/场景实验室全面自动剔除已停用/已删除幽灵通道；修复 `client.ts` `request()` 展开顺序、`App.tsx` O(1) 遥测尾部去重与 WS 在线免轮询、`MockGatewayPage` 免每秒二次重绘与三态 `混合监听` 展示、`DashboardPage` 速率输入框同步、`LoadTestConfigPage` `<label>` 嵌套与方案名保留。

### 验证 (Verified)
- 后端 **12 套 / 74 项测试全部通过**（新增 `/metrics` 鉴权校验与多核倒挂连接数 `4:1` 下 `1:4` 权重精确分流回归测试）。
- Playwright Chromium **2 套 / 12 项全栈 E2E 全部通过**（新增大盘与挡板时间窗口点选切换及场景页禁用通道验证）。

---

## [1.3.0] - 2026-12-03 (正式封版 Release)

### 新增 (Added)
- **通道独立「启用 / 停用」与即时连接释放 (`POST /api/channels/:id/enabled`)**：
  - 通道管理列表为每条通道提供独立的 **「启用」/「停用」** 操作按钮；停用后自动拦截握手、单条实发、合规验收与发压，并调用 `LoadRunner.disconnectChannel()` 立即释放断开单线程或多核 Worker 线程中该通道持有的全部 TCP 连接（若压测任务全部目标通道均被停用则自动优雅停压）。
- **每通道默认连接数配置 & 压测端连接上限提升至 200**：
  - 新增/编辑通道抽屉新增 `默认连接数 (1-200)` 持久化配置（SQLite `channels.connections` / `channels.enabled` 自动迁移兼容旧库）。
  - 全链路前后端连接数上限从 `32` 放宽至 **`200`**；单线程发压路径改为 **20 条/批并发建连 (`Promise.all`)**，大幅压缩高并发连接池冷启动耗时。
- **按通道独立连接数混压 & 平滑加权分流 (`useChannelConnections` / `channelDispatchMode`)**：
  - 压测编排新增 **「按通道配置」** 连接模式及 **「均匀轮询 (1:1) / 按连接数比例 / 自定义权重」** 三种多通道分流策略（基于 Smooth WRR 零分配调度环），精确复现生产三网流量配比。
- **可选管理台口令保护 (`SMS_LAB_AUTH_TOKEN`) & 运维审计日志 (`GET /api/audit-logs`)**：
  - 配置 `SMS_LAB_AUTH_TOKEN` 后自动启用常量时间 Token 校验，保护全部受控 REST API 与 WebSocket `/ws`（`/api/health` 与 `/api/auth/status` 保持放行），前端自动弹出简洁口令解锁浮窗。
  - 新增 `audit_logs` 持久化表，自动记录 `stub.bind_host`、`channel.enable/disable/delete`、`stub.rule.create` 等高危运维变更的来源 IP、时间与参数。
- **SQLite 历史记录自动淘汰 (`SMS_LAB_MAX_RUNS`) & 全协议 TCP `KeepAlive`**：
  - 压测终态落库后自动按 `SMS_LAB_MAX_RUNS`（默认 `200`）级联清理最旧历史任务与秒级快照并执行 `PRAGMA wal_checkpoint(TRUNCATE)`。
  - CMPP / SGIP / SMGP 全部客户端与挡板服务端统一开启 `socket.setKeepAlive(true, 30_000)`，防止跨网段/防火墙静默回收空闲长连接。

### 优化与体验升级 (Improved)
- **全站 UI/UX 精工重塑（基于 `/gemini-frontend-design` 规范）**：
  - 精简顶栏遥测胶囊为单框 `1px` 分隔条；Toast 提示条由右下角上移至顶栏下方（`top-[68px]`）彻底消除遮挡底部表单与 Webhook 输入框问题。
  - 修复运营商挡板页「已对外监听 0.0.0.0」状态/按钮歧义，拆分为只读态标识（`对外 0.0.0.0`）+ 显式 `切回本机` 按钮并增加二次确认弹窗防误断连。
  - 全站拆除多余内层卡片套框、清理全部 `transition-all` 残留、收敛 `font-mono` 到纯技术码流字段；抓包审计默认折叠通道多选筛选条释放垂直视口；场景实验室将结果输出移至右栏消除底部空白死区；历史双报告对比页顶部新增 3 格核心结论摘要带与百分比变化幅度。
- **前端 Vite 构建分包 (`manualChunks`)**：将 `react`、`recharts`、`lucide-react` 独立拆包（`vendor-react` / `vendor-charts` / `vendor-icons`），主业务包瘦身至 ~239 KB。

### 验证 (Verified)
- 后端扩展至 **12 个测试套件 / 73 项测试全部通过**（新增通道启停即时断连与 200 并发连接池、协议 1B 拆包/畸形帧 Fuzzing/乱序重组/网关闪断重连/多核 SLA 熔断、高吞吐长稳内存与事件循环延迟基准、按连接数/权重分流、Token 鉴权、审计日志与 SQLite 自动淘汰测试）。
- Playwright Chromium 扩展至 **2 个测试套件 / 12 项全栈 E2E 测试全部通过**（新增通道 50 连接配置与启停闭环、200 上限校验、挡板 `切回本机` 取消防误断连守卫、双报告对比摘要带及浅色/深色双主题零错零溢出遍历）。

---

## [1.2.0] - 2026-12-02 (正式封版 Release)

### 新增 (Added)
- **客户端报文抓包开关与按比例抽样 (`packetCaptureMode` / `packetSampleRate`)**：
  - 在「压测编排」页及 `POST /api/load-tests/start` API 新增客户端抓包模式控制，支持 `全量抓包 (all)`、`按比例抽样 (sample)`（内置 `10% (1/10)`、`1% (1/100)`、`0.1% (1/1000)` 预设与自定义 `1..10000` 帧间隔）及 `关闭抓包 (高速) (off)`，彻底消除极限吞吐场景下的客户端解码瓶颈。
- **多核 `worker_threads` 并行发压引擎 (`loadWorkers`)**：
  - 新增 [`load-worker.ts`](https://github.com/topspinspp/sms-lab/blob/v1.10.0/backend/src/engine/load-worker.ts)，支持 `自动`（高 QPS 自动开启）、`1`（主线程）、`2`、`4`、`8`（最高支持 `16`）核并行发压，自动将通道连接分片至多个工作线程并发编码与收发，SGIP 同回调端口通道自动归组避免 `EADDRINUSE`，并支持运行中按权重动态广播调速 (`setQps`)、SLA 自动熔断停压与抽样抓包/MO 回传。
  - 在「挡板开启高速模式 + 4/8 核 Worker 发压」组合下，本机全链路压测实测达成 **31,054 PDU/s（含全量异步回执，P95 0.87ms）** 至 **48,978 PDU/s（0.1% 抽样，P95 1.26ms）**。
- **默认开启挡板多核 Worker 隔离模式 (`SMS_LAB_STUB_WORKERS=1`)**：
  - `createSmsLabApp()`、Docker 镜像、Docker Compose 与离线打包 `start.sh` / `start-high-perf.sh` 默认开启挡板 Worker 隔离模式（可通过 `SMS_LAB_STUB_WORKERS=0` 或 `--no-stub-workers` 显式关闭）。
- **Linux RHEL 7 / 8 / 9 兼容性加固与图文版用户使用操作手册**：
  - 加固离线启动脚本 `start.sh`（POSIX `sh` 兼容、Node ≥ 22.13 与 RHEL 7 `glibc 2.17` 检查、`ulimit -n 65535` 自动放宽）并新增 `start-high-perf.sh`；在 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) 新增第 10 章 RHEL 7/8/9 兼容性与 30,000+ PDU/s 内核参数配置指南。
  - 新增基于真实控制台截图与架构拓扑图的离线 **PDF / Word (`.docx`) 图文版用户使用操作手册**（位于 `docs/`）。

### 性能优化 (Performance)
- **发压协议客户端热路径深度优化**：
  - `CmppClient` / `SgipClient` / `SmgpClient` 将每 PDU 独立 `setTimeout`/`clearTimeout` 替换为单连接 500ms 周期超时巡检，消除每秒数万次定时器开销；引入 O(1) `WaiterQueue` 替代数组 `shift()`，全面采用 `parser.pushInto` 零拷贝分帧、`socket.cork()/uncork()` 批写及仅在挂载 `onPacket` 时拷贝缓冲。
  - `codec-helper.ts` 新增 `prepareSmsSegmentsFast()` 与静态模板预编译 `materializePreparedSms()`，常规单条短信免 `Intl.Segmenter` 原生单次编码，静态模板发压零重复编码分配；`DynamicRateLimiter` 放开 `maxBurst` 至 `10,000` 并配合高频 `setImmediate` 调度。
  - `PacketCaptureBuffer` 重构为真正 O(1) 循环环形队列与轻量单调 ID，消除高负载下 500 元素数组 `unshift` 搬移与 UUID 生成开销。

### 修复 (Fixed)
- **多片长短信 PDU 限速扣牌计算 Bug**：修复 `load-runner.ts` 在 `rateLimitUnit: 'pdu'` 模式下多片短信提前 `break` 丢弃 `tryAcquire` 已预扣剩余令牌、导致实际 PDU 速率异常偏低的计算缺陷，并在 `MetricsSnapshot` 透传 `rateLimitUnit`。
- **压测编排跨页签配置重置与单位显示**：将 `LoadTestConfigPage` 表单草稿保留在 `App` 顶层引用中，切换至「运营商挡板」开关高速模式再切回后不再丢失 `底层 PDU/s` 及速率/场景参数；压测编排页与监控大盘目标速度单位随 `rateLimitUnit` 动态联动显示 `PDU/s` 或 `条/s`。
- **Worker 模式下 MO 推送竞态与心跳延迟**：修复 `triggerMockMo` 在缓存会话刚断开时抛异常未回退至临时接收客户端的边界竞态，并将 `stub-worker.ts` 遥测心跳间隔从 `250ms` 优化为 `150ms`。

### 验证 (Verified)
- 后端 **8 个测试套件 / 55 项单元测试与集成测试**（默认启用 Worker 隔离）全部通过（新增多片 PDU 控速精度与关闭/抽样抓包 + 多核 Worker 并发回归测试）。
- Playwright Chromium **8/8 全栈 E2E 测试** 全部通过（新增跨页签 `PDU/s` 保留、客户端抓包模式开关与多核引擎选择器验证）。

---

## [1.1.0] - 2026-12-01 (正式封版 Release)

### 新增 (Added)
- **完整规则运营商挡板服务（默认 `0.0.0.0` 对外开放）**：
  - 4 个内置模拟网关默认转为标准运营商挡板服务（CMPP 2.0 `:7890`、CMPP 3.0 `:7891`、SGIP 1.2 `:8801`、SMGP 3.0 `:8890`），支持多端口自定义实例 CRUD、一键切换全局监听地址、一键开关全量高速挡板模式 (`POST /api/stub/performance-mode`) 与 `SMS_LAB_MODE=stub` / `--stub-only` 纯挡板启动模式。
  - 新增 **SP 鉴权账号体系**（`/api/stub/accounts`），首次启动自动预置 `100001`/`100002`/`10003`/`100004` 默认账号，支持宽松放行 / 严格 MD5 与密码校验、来源 IP 白名单、单账号最大连接数限制以及 **SGIP 多账号独立回调地址路由**（默认 `auto` 自动回连对端来源 IP）。
  - 新增 **优先级响应规则引擎**（`/api/stub/rules`），支持按手机号（精确 / 前缀 / 正则）、内容关键词、SP 账号匹配，独立定制提交拒收错误码、提交超时不回包 (`timeout`)、回执失败状态码、静默丢弃回执 (`drop`) 及延迟抖动/慢响应毛刺，并支持 `/api/stub/inbox/search` 自动化测试断言检索。
- **运营商挡板总监控与分运营商专属监控面板**：
  - 后端新增 1 秒相位锁定 TPS 差值采样器、120 点环形遥测缓冲、`GET /api/stub/telemetry` 与 WebSocket `stub_telemetry` 实时广播。
  - 前端新增 `StubMonitorPanel`，覆盖 **总监控面板**（总吞吐波形 / 三网对比 / 双图并排 + 三网状态卡片与迷你折线图）及 **中国移动 / 中国联通 / 中国电信** 专属下钻监控（分端口实例表、协议拆解曲线、错误码分布、活跃外部客户端 TCP 会话明细）。
- **高性能万级 TPS 挡板引擎（方案 B）**：
  - 流式分帧器 `LengthPrefixedFrameParser` 重构为 $O(N)$ 游标零拷贝扫描 (`pushInto`)，消除高并发粘包下的 $O(N^2)$ Buffer 拷贝风暴。
  - 新增 10ms 分桶时间轮 `DelayWheel` + `socket.cork()` / `uncork()` 批量写合并，替代每帧独立 `setTimeout`。
  - 新增热路径快解码器（`decodeCmppSubmitFast` / `decodeSgipSubmitFast` / `decodeSmgpSubmitFast`）、零分配 `writeFixedString` 与秒/分钟级时间戳和 `Msg_Id` 前缀缓存，以及 `StubEngine` 规则预编译索引与 0 规则 $O(1)$ 快速短路。
  - 新增 **TCP 写缓冲背压保护**（`maxWriteBufferBytes`，默认 8MB）、**SGIP 多连接反向回调池**（`sgipCallbackPoolSize: 1..16`）与 **`SMS_LAB_STUB_WORKERS=1` / `--stub-workers` 多核 Worker 线程隔离模式**。
  - 新增真实 TCP 流水线压测基准脚本 `npm run bench:stub` 与 6 项 Prometheus `sms_lab_stub_*` 指标。
- **全站明暗双主题示波器与文档体系升级**：
  - 监控大盘、运营商挡板示波器、抓包解码器、历史报告回放、场景实验室 Hex 与代码块全面适配浅色/深色主题。
  - 新增独立升级文档 [`docs/UPGRADE.md`](docs/UPGRADE.md)，全面更新部署、运维、用户手册与发版打包脚本。

### 修复与安全加固 (Fixed & Security)
- **SGIP 多连接回调去重**：修复 `SgipCallbackServer` 在 `connectionsPerChannel > 1` 时将回执、MO 与抓包帧重复广播 `N×` 的缺陷，改为全局唯一序列号 + 归属客户端精确路由。
- **SGIP 反向回调池防死锁与防泄漏**：修复 `connectCallbackEntry` 在对端干净断链/解析异常时的 Promise 永久挂起问题、校验 `BIND_RESP` 结果码、清理停机/配置变更时的在途回调连接，并修正 `sgipCallbackPort: 0` 假值判断。
- **协议编解码与正则安全**：为三网登录与提交解码器（含快解码）补充严格帧长与载荷边界校验防止截断帧越界；为规则引擎 `/regex/` 增加 ReDoS 静态安全拦截（拒绝嵌套量词、反向引用与超长正则）及 `regexCache` 清理；修复 `maxTps` 流控被规则绕过的问题。
- **Worker 隔离与生命周期韧性**：为 Worker RPC 增加串行队列、`mutationEpoch` 防陈旧统计覆盖、15s 超时及任意退出状态清理；修复 `upsertStubInstance` 持久化残留运行时字段；加固 `PUT/POST /api/channels` 与 `/api/templates` 的内置资源保护；修复 Prometheus 多实例同协议指标标签冲突与标签值转义；修复服务启停竞态、Express 5 兜底 JSON 错误处理、`DelayWheel` 单调时钟 (`performance.now()`) 与跨平台发布脚本（Linux `.zip` 与 `start.sh` 可执行权限、CLI 参数透传）。
- **前端图表、状态与交互修复**：将 `DashboardPage` 吞吐图与 `StubMonitorPanel` 移动钻取图升级为 Recharts `<ComposedChart>` 使 `<Line>` 参考线正常渲染；修复 `<StrictMode>` 下抓包批量就地 `reverse()` 顺序反转、WS 重连覆盖暂停状态、遥测历史去重与零流量重置、异步请求竞态取消、`toggleCompare` 渲染期调用 `pushToast`、暗黑模式运营商标签对比度、`MockGatewayPage` 草稿合并与异步错误捕获以及抓包前后端按通道名搜索一致性。

### 验证 (Verified)
- 后端 **8 个测试套件 / 53 项单元测试与集成测试** 全部通过（含新增 `stub-gateway.test.ts`、`stub-performance.test.ts` 与审查回归用例）。
- Playwright Chromium **8/8 全栈 E2E 测试** 全部通过（含浅色/深色 `.scope-surface` 亮度断言与挡板规则/账号 CRUD）。
- 实测 `node backend/dist/scripts/bench-stub.js`（含完整异步回执）：CMPP 2.0 达 **65,816 TPS**（Worker 隔离）/ **38,378 TPS**（单进程），SMGP 3.0 达 **43,670 TPS**，SGIP 1.2 达 **39,676 TPS**。

---

## [1.0.0] - 2026-12-01 (初始正式封版)

### 新增 (Added)
- **三大运营商全双工二进制协议栈**：完整实现 CMPP 2.0 / 3.0、SGIP 1.2 与 SMGP 3.0；支持单包多收件人群发（`1..100`）、`+86` 前缀规范化与 `extCode` 扩展码拼接。
- **全场景编码与长短信无损拆分实验室**：`Intl.Segmenter` 字素簇切分、`6B/7B` UDH、商业计费条数估算、12 套内置场景、自定义模板 CRUD 与一键全场景合规验收。
- **企业级压测编排、SLA 熔断与 Webhook 告警**：`constant`/`step`/`burst`/`fixed_count` 四模式、动态调速、逻辑/PDU 双限速口径、号码池导入、压测方案复用、SLA 自动熔断、失败样本留样与钉钉/企微/飞书 Webhook。
- **内置 4 协议 Mock 网关、抓包审计、Prometheus 与运维打包**：MO 反向推送、500 帧抓包审计、多格式报告导出、`node:sqlite` WAL 持久化、`Dockerfile`/`docker-compose.yml` 与一键离线发布包。

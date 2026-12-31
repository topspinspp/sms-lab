# SMS-Lab · Ant Edition · 运营商与新短信平台协议压测及挡板平台 (`v1.15.0`)

**v1.15.0**　九个页面共用顶部导航。监控大盘先展示四项指标，测试交付提供实时封面预览。Word 和 PDF 补充端到端成功率、业务漏斗、结束快照与补记对照。请先阅读[升级与回滚](docs/UPGRADE.md)和[本版实测记录](docs/ACCEPTANCE-1.15.md)。

**v1.11.0 至 v1.14.0**　从「测试交付」进入业务核验、自动编排、专项与数据、监测告警、配置版本及项目权限。已结束任务支持生成 Word 和 PDF、保存定稿及按原内容重出。详见[客户报告与工作台手册](docs/DELIVERY-1.14.md)。

**v1.10.0**　[24 项界面与业务操作改动及验收记录](docs/UI-1.10.md)。监控大盘分为运行概览、通道监控、失败分析、系统性能和推送监控。可按实例控制可靠推送，在回执中心批量复核修正。

**v1.9.0**　从「监控大盘 → 系统性能」查看线程、回执队列、HTTP 连接和可靠推送。SQLite 仍是默认数据库，旧配置沿用标准压测。请先阅读[架构与运维说明](docs/ARCHITECTURE-1.9.md)及[测试对比](docs/PERFORMANCE-1.9.md)。

**升级前先备份。** 默认沿用 SQLite、原通道、已存方案和历史任务。安装至独立目录，保留原配置和数据库路径。回退按[升级指南](docs/UPGRADE.md)恢复升级前备份。实例限速、草稿和批量确认的使用方法见[用户手册](docs/USER_MANUAL.md)。

**v1.8.0**　按 `Alt+8` 打开独立[回执中心](docs/USER_MANUAL.md#63-状态报告收件箱)，核对迟到与冲突报告、查看轨迹并人工确认。运营商挡板分为[七个独立子页](docs/USER_MANUAL.md#4-运营商挡板服务工作台)，支持刷新与收藏。压测编排、通道编辑提供分区定位。已有[通道回执策略](docs/RECEIPT_POLICIES.md)和计费规则不变。首次从旧版迁移请先备份 SQLite，再按[升级指南](docs/UPGRADE.md)验证通道及历史数据。下载包请用同一发布目录中的 SHA256SUMS.txt 校验。

全功能、开箱即用、可独立部署的运营商短信协议压力测试、**全规则运营商挡板服务**、混沌故障仿真与客户实战联调平台（**Ant Edition 定制版**），完整支持：

- **中国移动**：CMPP 2.0 & CMPP 3.0
- **中国联通**：SGIP 1.2（含 SP 侧双向异步状态报告、多连接反向回调池与断链自动重建）
- **中国电信**：SMGP 3.0（含 TLV 长短信扩展与 10B 二进制 MsgID 回执）
- **[HTTP Plain 与 Techown](docs/HTTP_PLAIN_TECHOWN.md)** 支持接收和提交短信、推送和拉取状态报告与上行短信。按需创建挡板，建议端口分别为 `8090` 和 `8091`。
- **国际与互联网网关**：**SMPP 3.4** (`:2775`)、**HTTP/HTTPS 短信网关** (`:8088`) 与 **HTTP V3 新短信平台协议** (`:8089`，含客户联调工作台、20,000 条/s 异构混合压测与 10 项自动验收矩阵)

---

## 核心特性

1. **全场景编码、商业计费条数与长短信无损拆分**
   - 严格遵循 `140` 字节底层 PDU 上限，支持 `Auto` / `UCS-2 (UTF-16BE)` / `GB18030` / `GBK` / `ASCII`。
   - 基于 `Intl.Segmenter` 字素簇边界安全切分，支持 `6 字节 (IEI=0x00)` 与 `7 字节 (IEI=0x08)` UDH；7 字节 UDH 下 UCS-2 载荷自动对齐偶数 `132` 字节，杜绝半个 UTF-16 代理对或复合 Emoji (`👨‍👩‍👧‍👦`, `👍🏽`, `🇨🇳`, `1️⃣`, `❤️‍🔥`)、CJK 扩展 B/C 生僻字 (`𠮷𠀀𪚥`) 被拆裂。
   - 自动估算运营商商业计费条数（UCS-2 `70/67`、ASCII `140/134`），检测 GBK 不可映射字符、NUL/零宽字符及 `\r\n` 换行风险。
   - 支持 **自定义场景模板 CRUD 管理** 及 **一键全场景协议合规性自动化验收**。

2. **高并发多核压测引擎、200 并发连接池、权重分流与 SLA 自动熔断**
   - 支持恒定 (`constant`)、阶梯 (`step`)、脉冲 (`burst`)、**自定义多阶段曲线 (`stages`)**、固定总量 (`fixed_count`) 五种施压模式，支持运行中动态调速 (`POST /api/load-tests/qps`) 与 **不相交通道多任务并行发压**；传统运营商长连接通道上限 `200`，**HTTP V3 协议单通道支持 `1..2000` 并发 Keep-Alive Socket（动态适配公网高 RTT + TLS 会话复用 + 慢启动爬坡 + 实时 Socket/排队遥测）**，并支持多通道均匀轮询 / 按连接数比例 / 自定义权重 (Smooth WRR) 平滑分流。
   - **通道热启停、空闲常驻连接池、零断连借用与即时释放 (`POST /api/channels/:id/enabled` / `connect` / `disconnect`)**：支持对任意通道一键开启 **「空闲常驻在线」**（未压测时长期保持 `1..200` 条 TCP 长连接、协议心跳保活与免压测上行 MO 直收；单线程同窗口压测时支持 **零断连借用与无感归还**，多核压测自动让渡防撞 `maxConnections` 上限并在结束后恢复）；停用通道时立即释放断开全部常驻及发压长连接；全协议客户端与挡板统一开启 OS 级 `TCP KeepAlive (30s)` 保活防护。
   - **多核 `worker_threads` 并行发压引擎 (`loadWorkers`)**：支持 `自动`（高 QPS 或 HTTP V3 高并发自动开启）/ `1` / `2` / `4` / `8` / `12` / `16` 核并行发压，结合协议客户端单连接周期超时巡检（零每包 `setTimeout`）、O(1) `WaiterQueue`、批量 `socket.cork()/uncork()` 写包及无占位符模板预编译直编路径，本机多核实测可达 **31,000 ~ 48,900+ PDU/s**。
   - **客户端报文抓包开关与按比例抽样 (`packetCaptureMode`)**：支持 **全量抓包 (`all`) / 按比例抽样 (`sample`，preset `10%`/`1%`/`0.1%` 或 `1/N`) / 关闭抓包 (`off`)**，消除极限吞吐场景下逐帧解码 CPU 开销。
   - 支持 **限速口径切换**（逻辑短信、底层 PDU 或收件人数每秒）、**单包群发多号码**（`batchPhonesPerSubmit` 在 HTTP V3 下最多 1000 人，SMPP 仅限 1 人，其他协议最多 100 人）、被叫 **`+86` 前缀规范化**、SP **扩展码后缀拼接 (`extCode`)**、顺序/随机/自定义号码池/**多列 CSV 参数化数据池 (`{colName}` 占位符替换)**，以及 **高并发伴随端到端正确性探针 (`probeConfig`)**。
   - 内置 **压测方案 (`plans`) 保存与复用**、**历史报告一键复压**、**SLA 断言（最低成功率 / 最大 P99 延迟 / 最大连续失败）与自动熔断停压**、最近 100 条**失败与异常回执样本留样**，以及完成后自动推送 **Webhook 告警通知**（兼容钉钉、企业微信、飞书及通用 JSON）。

3. **企业级三大运营商协议挡板服务 & 分运营商实时监控面板**
   - 4 个内置网关默认以 **`0.0.0.0` 对外运营商挡板服务** 运行：CMPP 2.0 (`0.0.0.0:7890`)、CMPP 3.0 (`0.0.0.0:7891`)、SGIP 1.2 (`0.0.0.0:8801`，回调支持 `auto` 自动回连与多连接回调池 `sgipCallbackPoolSize: 1..16`)、SMGP 3.0 (`0.0.0.0:8890`)，并预置 4 组默认 SP 鉴权账号（`100001`、`100002`、`10003`、`100004`，密码 `mock-secret`），支持动态新增多端口挡板与 `SMS_LAB_MODE=stub` 纯挡板独立启动。
   - **完整规则引擎、SP 账号独立配额与混沌工程**：支持按 **手机号、内容关键词、SP 账号** 命中规则（内置 ReDoS 防护），支持 **SP 账号独立 `maxTps` 限速与 `dailyQuota` 日配额**、**按账号实时下钻监控**、**JSON/CSV 批量导入导出**、**定向 MO 推送与批量 MO 压测发生器**、**会话级踢断 (`FIN`/`RST`) 与黑洞静音**、**可选服务端主动心跳探活**、**真实多状态回执矩阵与长尾延迟**、**长短信第 N 片故障注入**，以及 **挡板异常 Webhook 告警**（钉钉/企微/飞书/通用 JSON）。
   - **运营商挡板全景监控、回执 RESP 延迟曲线与数据持久留存（实时 1 小时 + 30 天持久化 + 归档追溯）**：内置总监控示波器（支持 **`1m / 5m / 15m / 30m / 1h`** 实时窗口与 **`6h / 24h / 7d / 30d`** SQLite 1 分钟聚合持久化长周期趋势）、**全 6 协议状态推送 RESP 响应延迟曲线（Avg/P95/P99/待响应积压 + 分网对比）**、分运营商状态卡片、按 SP 账号实时流量与配额表、活跃外部客户端会话混沌操控台，以及 **数据留存与追溯工作台**（MT/MO 短信明细批量落库与重启回填、外部客户上下线/鉴权失败/踢断/告警审计流水、手动/清零前/停机前自动归档快照、可配置留存与自动裁剪策略、全量 CSV/JSON 导出）。
   - **高性能万级 TPS 引擎**：零拷贝游标分帧 ($O(N)$)、10ms 分桶时间轮 (`DelayWheel`) + `socket.cork()` 批量写、高速模式快解码与时间戳缓存、TCP 写缓冲背压保护 (`maxWriteBufferBytes`)，以及**默认开启的多核 Worker 线程隔离模式**（可通过 `SMS_LAB_STUB_WORKERS=0` 或 `--no-stub-workers` 显式关闭；本机实测 CMPP 2.0 单实例可达 **65,000+ TPS** 含完整异步回执）。

4. **全链路报文抓包审计、8 套主题风格工作室与安全加固**
    - 全站监控框、波形示波器、协议字段解码树与 Hex 视图全面适配 **8 套主题风格**（**浅色工作台 / 暖纸柔光 / 高对比投影 / 深邃暗蓝 / 曜石纯黑 OLED / NOC 终端青绿 / 琥珀示波器 / 深空极光紫** + 跟随系统），支持 **主强调色独立解耦切换** 与 **测试/联调/生产环境警示顶栏**。
    - 抓包环形缓冲（O(1) 循环队列，上限 500 帧）支持 **全链路关键词检索**（手机号 / MsgID / Sequence / 通道名 / 字段值 / Hex）、**按压测通道多选过滤 + 一键同步当前压测通道**、`↑/↓` 键盘切帧，以及 `JSON` / `TXT` 证据导出。
   - 暴露标准 `GET /metrics` Prometheus 指标端点（含 6 项 `sms_lab_stub_*` 挡板遥测指标，零 DB 扫描且支持 `SMS_LAB_AUTH_TOKEN` 保护 / `SMS_LAB_METRICS_PUBLIC=1` 放行）、双历史报告并排对比（支持 `1m / 5m / 15m / 30m / 1h / 全部` 历史波形回放）及 `JSON` / `CSV`（防公式注入 + UTF-8 BOM）/ 离线 `HTML`（XSS 转义 + 内嵌 SVG 曲线与 SLA 失败样本）安全鉴权 Blob 报告导出。
   - **管理台访问控制与操作审计**（无口令仅监听本机，局域网部署请先设置管理口令或受限文件，见 [部署手册](docs/DEPLOYMENT.md)）：支持通过 `SMS_LAB_AUTH_TOKEN` 为全量 REST API、`/metrics` 与 WebSocket `/ws` 开启访问口令保护（Web 端三态门控展示访问口令登录页，杜绝启动 401 风暴与 URL `?token=` 泄漏）；新增 `audit_logs` 持久化表与 `GET /api/audit-logs`，记录 `bind-host` 切换、通道启停/删除、规则变更等高危运维操作（默认取直连 Socket IP，可设 `SMS_LAB_TRUST_PROXY=1` 信任反向代理头）；SQLite 启用 `busy_timeout = 5000`，支持 `SMS_LAB_MAX_RUNS`（默认 200）事务化安全淘汰与非阻塞 `wal_checkpoint(PASSIVE)`。
   - 持久化基于 Node.js 原生 `node:sqlite`（WAL 模式），支持旧表结构无损自动迁移、`SIGINT`/`SIGTERM` 优雅停机及启动时宕机残留任务自动恢复。

---

## 快速启动

离线交付请下载同一批次的安装包和 SHA256SUMS.txt，按[部署手册](docs/DEPLOYMENT.md)校验、解压后启动。以下命令供源码目录使用。仅在受控测试网内运行，启动前配置管理口令并核对网关目标。

```bash
# 1. 安装依赖（要求 Node.js v22.13+ 或 v24+）
npm ci
npm run build

# 2. 运行后端全量单元测试、安全/韧性/并发/挡板性能与 HTTP V3 回归测试
npm test

# 3. 运行 Playwright 全栈 UI 端到端回归测试（首次运行需执行 npx playwright install chromium）
npm run test:e2e

# 或一键执行全部前后端测试
npm run test:all

# 4. 运行真实 TCP 流水线挡板吞吐基准测试（对比单进程与 Worker 多核隔离模式）
npm run bench:stub

# 5. 启动生产服务 (默认端口 http://127.0.0.1:3100，已默认启用挡板 Worker 多核隔离)
npm start

# 或仅启动纯运营商挡板模式（如需回退单进程模式可加 --no-stub-workers）
SMS_LAB_MODE=stub npm start

# 6. 一键校验构建、测试并封版生成离线发布包 (release/sms-lab-ant-edition-v1.15.0.tar.gz & .zip)
npm run release

# 或开发模式（同时启动后端热重载与 Vite 前端 dev server http://localhost:5173）
npm run dev
```

使用 Docker 一键启动：

```bash
docker compose up -d --build
```

---

## 文档导航

- [用户操作手册 (docs/USER_MANUAL.md)](docs/USER_MANUAL.md) — 控制台使用、通道空闲常驻连接与 MO 直收、全场景长短信/Emoji/生僻字与合规验收、运营商挡板工作台与三网 1 小时监控、SLA 压测编排、客户端抓包/抽样及全量 API/WS 速查
- 图文操作手册 [PDF](docs/SMS-Lab-v1.15.0-用户使用操作手册.pdf) 和 [Word](docs/SMS-Lab-v1.15.0-用户使用操作手册.docx)，共 43 页，含 45 张新版界面截图。回执中心和挡板子页入口见[操作说明](docs/USER_MANUAL.md#1-平台界面与主题总览)。
- 客户报告样稿 [Word](docs/samples/SMS-Lab-Techown-Sample.docx) 和 [PDF](docs/samples/SMS-Lab-Techown-Sample.pdf)，含实测验收矩阵、时延、回执、上行、对账和签署页。详见[验证记录](docs/ACCEPTANCE-1.15.md)。
- [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md) — 离线发布包部署（含 SSH 断开保活守护脚本与一键 `systemd` 服务安装）、Windows/Linux/Nginx/Docker/RHEL 7/8/9 部署与 30,000+ PDU 调优指南
- [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) — 从 v1.10.0 升级、早期版本迁移、停机备份与回滚。
- [运维文档 (docs/OPERATIONS.md)](docs/OPERATIONS.md) — 有界内存模型、通道常驻连接池、1 小时环形缓冲、多核 Worker 发压/挡板隔离架构、可选口令鉴权与审计日志、Prometheus `/metrics` 告警、SQLite 热备份与自动清理、3 万级 PDU 调优及三大运营商错误码 SOP
- [版本发布说明 (RELEASE_NOTES.md)](RELEASE_NOTES.md) — 本版行为变化、运行要求、交付物与校验方法。
- [缺陷修复与验收记录](docs/BUGS.md) — 交付报告、权限、核验与历次问题复测。
- [更新日志 (CHANGELOG.md)](CHANGELOG.md) — `v1.15.0` 至 `v1.0.0` 完整变更记录

---

## CI/CD 自动化流水线

仓库已配置 GitHub Actions 工作流：

- **持续集成 ([`.github/workflows/ci.yml`](https://github.com/topspinspp/sms-lab/blob/v1.15.0/.github/workflows/ci.yml))**：在推送 `main`/`master` 或提交 PR 时，自动执行 `npm run build`、`npm test`、Playwright 端到端冒烟回归（`npm run test:e2e`）及 `docker build` 镜像构建校验；失败时自动上传 `playwright-report/` 诊断报告。
- **自动发版 ([`.github/workflows/release.yml`](https://github.com/topspinspp/sms-lab/blob/v1.15.0/.github/workflows/release.yml))**：推送 `v*` 标签（如 `v1.1.0`）时，在全量测试与 E2E 通过后自动打包生成 `.tar.gz`、`.zip`、`SHA256SUMS.txt` 并发布 GitHub Release。

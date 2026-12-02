# 更新日志 (Changelog)

本文件记录 **SMS-Lab（中国三大运营商短信协议压力测试与挡板服务平台）** 各版本的核心变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

---

## [1.2.0] - 2026-12-02 (正式封版 Release)

### 新增 (Added)
- **客户端报文抓包开关与按比例抽样 (`packetCaptureMode` / `packetSampleRate`)**：
  - 在「压测编排」页及 `POST /api/load-tests/start` API 新增客户端抓包模式控制，支持 `全量抓包 (all)`、`按比例抽样 (sample)`（内置 `10% (1/10)`、`1% (1/100)`、`0.1% (1/1000)` 预设与自定义 `1..10000` 帧间隔）及 `关闭抓包 (高速) (off)`，彻底消除极限吞吐场景下的客户端解码瓶颈。
- **多核 `worker_threads` 并行发压引擎 (`loadWorkers`)**：
  - 新增 [`load-worker.ts`](backend/src/engine/load-worker.ts)，支持 `自动`（高 QPS 自动开启）、`1`（主线程）、`2`、`4`、`8`（最高支持 `16`）核并行发压，自动将通道连接分片至多个工作线程并发编码与收发，SGIP 同回调端口通道自动归组避免 `EADDRINUSE`，并支持运行中按权重动态广播调速 (`setQps`)、SLA 自动熔断停压与抽样抓包/MO 回传。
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

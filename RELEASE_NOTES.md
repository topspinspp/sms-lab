# SMS-Lab v1.1.0 正式发布说明 (Release Notes)

**发布版本**：`v1.1.0`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖）  
**构建入口**：`backend/dist/index.js`（已内嵌前端静态产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` 与共享编码库 `shared/dist`）

---

## 1. 版本亮点与能力矩阵

`v1.1.0` 在 `v1.0.0` 全链路短信压测平台基础上，正式交付 **企业级三大运营商协议挡板服务**、**总/分运营商实时监控大盘**、**全站明暗自适应示波器** 以及 **万级 TPS 挡板性能优化（含多核 Worker 线程隔离）**，并完成全项目深度代码审查与关键缺陷修复：

| 能力域 | v1.1.0 交付能力 |
| :--- | :--- |
| **三大运营商协议栈** | 中国移动 CMPP 2.0 / 3.0、中国联通 SGIP 1.2（双向长连接、多连接反向回调池与断链自愈）、中国电信 SMGP 3.0（TLV + 10B 二进制 MsgID）；严格帧长边界校验与多连接回调精确归属路由 |
| **运营商挡板工作台** | 4 个内置端口默认 `0.0.0.0` 对外提供挡板服务；支持多端口自定义实例扩展、`SMS_LAB_MODE=stub` 纯挡板模式；**优先级规则引擎**（精确/前缀/安全正则手机号、关键词、账号，支持拒收/超时不回包/回执失败/丢弃回执/延迟抖动）；**SP 鉴权账号与 IP 白名单**（预置 4 组默认账号，支持 SGIP 多客户端独立回调路由） |
| **分运营商挡板监控** | 1 秒相位锁定 TPS 采样 + 120 秒环形历史 + WebSocket `stub_telemetry` 实时推送；总监控示波器（总吞吐 / 三网对比 / 双图并排）+ 移动/联通/电信三网专属监控下钻（实例表、协议拆解曲线、错误码分布、外部 TCP 会话） |
| **万级 TPS 挡板引擎** | $O(N)$ 零拷贝游标分帧 (`pushInto`)、10ms 分桶时间轮 (`DelayWheel`) + `socket.cork()` 批写、高速快解码与时间戳/MsgID 缓存、规则预编译索引、TCP 写缓冲背压保护 (`maxWriteBufferBytes`)、SGIP 回调连接池 (`sgipCallbackPoolSize`) 与可选 **`SMS_LAB_STUB_WORKERS=1` 多核 Worker 线程隔离** |
| **明暗自适应监控主题** | 监控大盘、挡板监控示波器、抓包字段解码器与 Hex 转储、历史报告回放、场景实验室 Hex 与 API 代码块全面适配浅色/深色主题；吞吐图与分协议对比图升级 `<ComposedChart>` 确保目标线与拆解曲线准确渲染 |
| **压测、审计与运维** | 4 模式压测曲线、SLA 熔断与 Webhook、500 帧抓包全链路检索与导出、双报告对比、JSON/CSV/HTML 离线报告、14 项 Prometheus `/metrics` 指标、`node:sqlite` WAL 无损迁移与跨平台离线打包 |

---

## 2. 实测性能基准 (`npm run bench:stub`)

在同机本机环回环境下运行编译产物 `node backend/dist/scripts/bench-stub.js`（`performanceMode=ON`、`submitDelayMs=0`、`reportDelayMs=10`，**含完整 `SUBMIT_RESP` + 异步状态回执 `DELIVER`/`REPORT` + 客户端回执确认**）：

| 协议 | 运行模式 | 发送总量 | 实测吞吐 (Submit & Report TPS) | 耗时 | Resp P50 / P95 / P99 |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **CMPP 2.0** | `in-process`（单进程） | 20,000 | **38,378 TPS** | 521.1 ms | 28.66 / 44.77 / 54.14 ms |
| **CMPP 2.0** | `worker-isolated`（Worker 隔离） | 20,000 | **65,816 TPS** | 303.9 ms | 182.29 / 249.19 / 250.01 ms |
| **SMGP 3.0** | `in-process`（单进程） | 20,000 | **30,932 TPS** | 646.6 ms | 34.78 / 76.54 / 90.07 ms |
| **SMGP 3.0** | `worker-isolated`（Worker 隔离） | 20,000 | **43,670 TPS** | 458.0 ms | 64.55 / 436.56 / 437.51 ms |
| **SGIP 1.2** | `in-process`（双回调池） | 10,000 | **39,485 TPS** | 253.3 ms | 8.61 / 35.44 / 45.25 ms |
| **SGIP 1.2** | `worker-isolated`（双回调池） | 10,000 | **39,676 TPS** | 252.0 ms | 40.00 / 80.09 / 80.94 ms |

---

## 3. 发布包产物清单与校验

执行 `npm run release` 后，交付物统一生成在 `release/` 目录下：

| 文件名 | 用途说明 |
| :--- | :--- |
| `sms-lab-v1.1.0.tar.gz` | Linux / macOS 离线独立部署包（内置可执行 `start.sh`，支持透传 `--stub-only --stub-workers` 参数） |
| `sms-lab-v1.1.0.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.1.0.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 全面代码审查关键修复摘要

1. **SGIP 多连接并发回调精确路由**：消除 `connectionsPerChannel > 1` 时的回执/MO/抓包重复放大问题。
2. **SGIP 反向连接池健壮性**：修复对端提前关闭引起的 Promise 永久挂起、校验 `BIND_RESP` 结果码、停机彻底释放未完成握手套接字。
3. **协议与规则引擎安全基线**：补齐三网快/全解码帧长越界校验、规则 `/regex/` ReDoS 静态拦截、`maxTps` 流控优先执行、内置通道/模板 API 防覆盖保护、Prometheus 多实例标签防重与转义。
4. **Worker 与服务生命周期**：Worker RPC 串行化 + `epoch` 防陈旧遥测回写 + 超时保护；Express 5 兜底 JSON 错误中间件；`server.listen` 失败回滚与优雅停机即时释放保活连接。
5. **前端渲染与状态可靠性**：修复 `<AreaChart>` 内 `<Line>` 不渲染、`<StrictMode>` 就地反转、WS 重连覆盖暂停状态、异步竞态取消与暗黑主题对比度问题。

---

## 5. 升级与兼容性

从 `v1.0.0` 升级至 `v1.1.0` 时数据库表结构自动平滑迁移，请先阅读 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 了解默认监听地址切换为 `0.0.0.0`、预置 SP 账号及 Prometheus 指标标签变化。

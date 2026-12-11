# SMS-Lab · Ant Edition (`v1.5.2`) 正式发布说明 (Release Notes)

**发布版本**：`v1.5.2` (**Ant Edition**)  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.5.2 (Ant Edition) 核心升级亮点与能力矩阵

`v1.5.2 (Ant Edition)` 在 `v1.5.1` 公网 2,000 Socket 连接池基础上，全面补齐 **HTTP V3 客户端与挡板服务端双端实时 TCP / Socket 连接监控与真实会话控制**，实现全链路连接态势一屏可视与断连秒级感知：

| 能力域 | v1.5.2 (Ant Edition) 交付能力 |
| :--- | :--- |
| **HTTP V3 双端实时 TCP/Socket 连接监控** | 客户端监控大盘示波器顶栏与双端连接状态条实时展示发压侧活跃/空闲/排队/上限 Socket 与挡板侧真实 TCP 连接/在途请求/异步回调 Socket；HTTP V3 / HTTP GW 挡板与固定回调接收器接入真实 `net.Socket` 生命周期跟踪，支持断连即归零、`kickSession`/`kickAccount` 真实断链，`StubMonitorPanel` 与 `MockGatewayPage` 全面展示多网对比折线、实时 TCP 连接与回调池状态 |
| **HTTP V3 公网高并发连接池 (`1..2000`)** | 区分 Windows 回环安全上限与远端公网/Linux 压测环境，`http_v3` 通道单通道并发 Socket 上限放宽至 **2,000**、跨多核最高扩展至 **16 Worker**；单 Worker 单实例接管完整连接池避免握手风暴，`windowSize` 自动对齐有效并发池并启用 HTTPS `maxCachedSessions` TLS 会话复用与平滑慢启动爬坡 |
| **实时 HTTP Socket 遥测与 RTT 配比助手** | 实时监控与通道明细新增 `活跃 / 空闲 / 上限 / Agent 排队数` 观测；压测编排内置 `64 ~ 2000` 并发快捷档位、利特尔法则（`QPS × RTT`）并发估算与 `12/16` 核并行引擎选项；非 HTTP V3 通道严守 `1..200` 上限 |
| **品牌定制 (`Ant Edition`)** | 控制台顶栏、页面标题、HTML 导出报告、服务端启动标识与离线封版包统一采用 **`SMS-Lab · Ant Edition`**（`sms-lab-ant-edition-v1.5.2.{tar.gz,zip}`） |
| **HTTP V3 新短信平台全栈 (`:8089`)** | 同时提供客户端与服务端挡板，完整实现 `/send`、`/sendPersonality`（1~1000 号/请求 + 动态变量）、`/querySmsTemplate`、`/querySmsTemplateByCode` 及状态报告/MO 异步回调与 4 标签联调工作台 |
| **异构混合压测与 10 项验收矩阵** | 支持 `下发条/s` 限速口径、每场景异构 `batchSize`（`500 / 10 / 1`）、4 套混合场景一键预设 + 5 档 60 分钟阶梯加压、SLA 自动降速 50%、`PerformanceAnalysisPanel` 剖析看板及 10 项验收矩阵导出（CSV / HTML） |
| **全站 7 大页面前沿 UI 重构** | 双口径实时速率、4 列对称方案、2 层挡板顶栏、按协议分节抽屉、等高抓包审计分屏、移动端折叠导航与全站弹窗 `Esc`/遮罩关闭 |
| **全面自动化验证** | 后端 **16 套 / 90 项测试** + Playwright **2 套 / 13 项全栈 E2E**（含 8 套主题零溢出校验）全部通过 |

---

## 2. 实测性能基准

### 2.1 HTTP V3 20,000 条/s 混合压测方案本地模拟实测（`v1.5.0` 新增）

本地客户端 → 本机 HTTP V3 挡板（`97% DELIVRD / 2% UNDELIV / 1% UNKNOWN` 真实三态分布、`2ms` 提交延迟、`30ms` 回执延迟）：

| 压测场景 | 业务配比与单包规模 | 实测短信速率 | 实测请求速率 | 成功率 / 号码返回率 | 回执回收 / 重推率 | Submit Avg / P95 / P99 | 验收结论 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: |
| **场景一** | 100% 批量（500 号/req） | **19,812 条/s** | 39.6 req/s | 100% / 100% | 100% / 0% | 18.2 / 29.0 / 37.6 ms | **8/8 PASS** |
| **场景二** | 50% 批 + 50% 通知（10 号/req） | **19,521 条/s** | 975.2 req/s | 100% / 100% | 100% / 0% | 13.6 / 21.0 / 55.4 ms | **9/9 PASS** |
| **场景三（主容量）** | 50% 批 + 30% 通 + 20% 验（1 号/req） | **19,438 条/s** | 4,425 req/s | 100% / 100% | 100% / 0% | 110.9 / 214.2 / 237.3 ms | **10/10 PASS** |
| **场景四** | 40% 批 + 55% 通 + 5% 验 | **19,452 条/s** | 2,001 req/s | 100% / 100% | 100% / 0% | 16.4 / 31.1 / 85.5 ms | **10/10 PASS** |
| **场景三 5 档阶梯** | 2k → 5k → 10k → 15k → 20k 条/s | 峰值 **20,954 条/s** | 线性爬坡 | 100% / 100% | 100% / 0% | 满载 P95 100.2 / P99 143.0 ms | **10/10 PASS** |

### 2.2 三大运营商长连接全链路压测基准（v1.2.0+ 持续保持）

在本地开发机（挡板高速模式 `ON`、`submitDelayMs=0`、CMPP 2.0 + CMPP 3.0 + SMGP 3.0 三协议混压）下实测：

| 测试组合 | 抓包策略 | 异步状态回执 | 目标速率 | 实测全程平均吞吐 | 成功率 / 回执率 | Submit P95 |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: |
| **4 核并行 Worker**（4 连接/通道 × 512 窗口） | 关闭 (`off`) | 全量开启 | 40,000 PDU/s | **31,054 PDU/s** | `160,117 / 160,117` (100%) | **0.87 ms** |
| **8 核并行 Worker**（8 连接/通道 × 512 窗口） | 关闭 (`off`) | 全量开启 | 50,000 PDU/s | **38,777 PDU/s** | `200,361 / 200,361` (100%) | **1.86 ms** |
| **4 核并行 Worker**（4 连接/通道 × 512 窗口） | **抽样 `1/1000`** | 仅 Submit | 50,000 PDU/s | **48,978 PDU/s** | `200,124 / 200,124` (100%) | **1.26 ms** |

### 2.3 纯挡板服务端极限基准 (`npm run bench:stub`)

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
| `sms-lab-ant-edition-v1.5.2.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh`、`stop.sh`、`restart.sh`、`status.sh`、`install-service.sh` 及完整 `docs/` 文档） |
| `sms-lab-ant-edition-v1.5.2.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-ant-edition-v1.5.2.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` ~ `v1.4.2` 升级至 `v1.5.0 (Ant Edition)` 时数据库保持 100% 兼容并自动完成幂等迁移，无需人工介入；守护脚本、一键 `systemd` 服务安装及升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

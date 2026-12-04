# SMS-Lab v1.3.1 正式发布说明 (Release Notes)

**发布版本**：`v1.3.1`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.3.1 核心升级亮点与能力矩阵

`v1.3.1` 在 `v1.3.0` 高并发连接池与企业级安全运维治理基础上，新增 **全站 1 小时采样窗口与交互式多档窗口点选**，并一次性完成 **16 项深度对抗式代码审查加固（P0/P1/P2）** 与最新图文版手册同步：

| 能力域 | v1.3.1 交付能力 |
| :--- | :--- |
| **1 小时采样窗口与多档切换** | 监控大盘、运营商挡板（总览与三网下钻）及历史报告回放统一支持 **`1m / 5m / 15m / 30m / 1h`**（报告含 `全部`）窗口点选；后端升级为 O(1) 3,600 秒环形缓冲（`SMS_LAB_TELEMETRY_WINDOW_SEC` 最高支持 86,400 秒），前端内置无断崖保峰降采样与 `mm:ss` 时间轴 |
| **全链路鉴权闭环与零 DB 指标抓取** | `/metrics` 端点默认受 `SMS_LAB_AUTH_TOKEN` 保护（可配 `SMS_LAB_METRICS_PUBLIC=1` 放行）且 Prometheus 抓取零 SQLite 扫描；报告与抓包导出改用 `Authorization: Bearer` 安全 Blob 下载；前端三态鉴权门控 + WS `4401` 自动终止重连并锁屏 |
| **多核精准分流与 200 连接并发断连** | 修复多核 `loadWorkers >= 2` 下倒挂连接数的 `weighted`/`equal` 流量占比偏斜；全协议客户端与 SGIP 回调升级持久 `socket.on('error')` 与建连总超时；200 连接停用/停压改为 `Promise.allSettled` 并发释放，建连测试耗时由 1,542ms 缩短至 **858ms** |
| **数据库事务与审计安全加固** | SQLite 启用 `PRAGMA busy_timeout = 5000`，`pruneOldTestRuns()` 事务保护、跳过活跃任务并改为非阻塞 `PASSIVE` checkpoint；`X-Forwarded-For` 仅在 `SMS_LAB_TRUST_PROXY=1` 时信任并防 CRLF 注入；修复报告大快照 `Math.max` 潜在爆栈 |
| **通道独立启停、200 连接池 & 权重分流** | 保留并完善 `v1.3.0` 通道独立启停与即时断连、每通道 `1..200` 连接配置、按通道配置混压、Smooth WRR 权重分流、全站双主题精修与 Vite 拆包 |
| **全栈测试防线与最新图文手册** | 后端扩展至 **12 套 / 74 项测试**（新增 `/metrics` 鉴权与双 Worker 倒挂权重回归测试）；Playwright **2 套 / 12 项全栈 E2E** 全部通过；同步更新全套 Markdown 文档与 `v1.3.1` 图文版 PDF/Word 操作手册 |

---

## 2. 历史实测性能基准（v1.2.0+ 持续保持）

### 2.1 全链路压测基准（多核发压 Worker → 默认 Worker 隔离挡板）

在本地开发机（挡板高速模式 `ON`、`submitDelayMs=0`、CMPP 2.0 + CMPP 3.0 + SMGP 3.0 三协议混压）下实测：

| 测试组合 | 抓包策略 | 异步状态回执 | 目标速率 | 实测全程平均吞吐 | 成功率 / 回执率 | Submit P95 |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: |
| **4 核并行 Worker**（4 连接/通道 × 512 窗口） | 关闭 (`off`) | 全量开启 | 40,000 PDU/s | **31,054 PDU/s** | `160,117 / 160,117` (100%) | **0.87 ms** |
| **8 核并行 Worker**（8 连接/通道 × 512 窗口） | 关闭 (`off`) | 全量开启 | 50,000 PDU/s | **38,777 PDU/s** | `200,361 / 200,361` (100%) | **1.86 ms** |
| **4 核并行 Worker**（4 连接/通道 × 512 窗口） | **抽样 `1/1000`** | 仅 Submit | 50,000 PDU/s | **48,978 PDU/s** | `200,124 / 200,124` (100%) | **1.26 ms** |

### 2.2 纯挡板服务端极限基准 (`npm run bench:stub`)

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
| `sms-lab-v1.3.1.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh` 及完整 `docs/` 文档与 `v1.3.1` 图文手册） |
| `sms-lab-v1.3.1.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.3.1.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` / `v1.1.0` / `v1.2.0` / `v1.3.0` 升级至 `v1.3.1` 时数据库自动完成幂等迁移，无需人工介入；新增环境变量（`SMS_LAB_TELEMETRY_WINDOW_SEC`、`SMS_LAB_METRICS_PUBLIC`、`SMS_LAB_TRUST_PROXY`、`SMS_LAB_AUTH_TOKEN`、`SMS_LAB_MAX_RUNS`）与升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

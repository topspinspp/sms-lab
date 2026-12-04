# SMS-Lab v1.3.2 正式发布说明 (Release Notes)

**发布版本**：`v1.3.2`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.3.2 核心升级亮点与能力矩阵

`v1.3.2` 在 `v1.3.1` 1 小时采样窗口与 16 项全栈安全并发加固基础上，正式推出 **通道空闲常驻 TCP 连接池、协议心跳保活与免压测上行 MO 直收** 能力，完整覆盖真实 SP 客户端常驻在线联调与高并发压测双场景：

| 能力域 | v1.3.2 交付能力 |
| :--- | :--- |
| **通道空闲常驻连接池与 MO 直收（新增）** | 通道支持一键 **「常驻建连 / 断开常驻」** 及持久化 `keepConnected` 开关；未启动压测时也可按通道连接数（`1..200`）常驻保持长连接、心跳保活（`ACTIVE_TEST` + KeepAlive 30s）并直收网关主动下发的上行 MO；压测期间自动让渡防撞网关 `maxConnections` 上限，压测结束自动恢复常驻 |
| **1 小时采样窗口与多档切换** | 监控大盘、运营商挡板（总览与三网下钻）及历史报告回放统一支持 **`1m / 5m / 15m / 30m / 1h`**（报告含 `全部`）窗口点选；后端 O(1) 3,600 秒环形缓冲（`SMS_LAB_TELEMETRY_WINDOW_SEC` 最高 86,400 秒），前端无断崖保峰降采样与 `mm:ss` 时间轴 |
| **全链路鉴权闭环与零 DB 指标抓取** | `/metrics` 默认受 `SMS_LAB_AUTH_TOKEN` 保护（可配 `SMS_LAB_METRICS_PUBLIC=1` 放行）且 Prometheus 抓取零 SQLite 扫描；报告与抓包导出改用 `Authorization: Bearer` 安全 Blob 下载；前端三态鉴权门控 + WS `4401` 自动终止重连并锁屏 |
| **多核精准分流与 200 连接并发建连/断连** | 多核 `loadWorkers >= 2` 精确按全局权重分流；全协议客户端与 SGIP 回调升级持久 `socket.on('error')` 与建连总超时；200 连接停用/停压并发释放，压测全周期耗时缩短至 ~800ms |
| **数据库事务与审计安全加固** | SQLite 启用 `PRAGMA busy_timeout = 5000`，`pruneOldTestRuns()` 事务保护并改为非阻塞 `PASSIVE` checkpoint；`X-Forwarded-For` 仅在 `SMS_LAB_TRUST_PROXY=1` 时信任并防 CRLF 注入；通道常驻建连/断连、启停与规则变更全程记入 `audit_logs` |
| **全栈测试防线与最新图文手册** | 后端扩展至 **13 套 / 77 项测试**（新增常驻连接池、MO 直收、压测让渡恢复与停用释放集成测试）；Playwright **2 套 / 12 项全栈 E2E** 全部通过；同步更新全套 Markdown 文档与 `v1.3.2` 图文版 PDF/Word 操作手册 |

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
| `sms-lab-v1.3.2.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh` 及完整 `docs/` 文档与 `v1.3.2` 图文手册） |
| `sms-lab-v1.3.2.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.3.2.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` ~ `v1.3.1` 升级至 `v1.3.2` 时数据库自动完成 `channels.keep_connected` 等列幂等迁移，无需人工介入；新增能力、环境变量与升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

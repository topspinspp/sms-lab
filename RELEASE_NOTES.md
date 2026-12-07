# SMS-Lab v1.4.0 正式发布说明 (Release Notes)

**发布版本**：`v1.4.0`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.4.0 核心升级亮点与能力矩阵

`v1.4.0` 是一次覆盖 **运营商挡板治理与混沌工程、压测引擎高阶编排、国际/HTTP 协议扩展、长周期趋势与异常告警** 的里程碑版本，一次性交付 **12 项企业级核心能力**：

| 能力域 | v1.4.0 交付能力 |
| :--- | :--- |
| **SP 账号独立流控/配额与下钻监控** | SP 账号新增 `maxTps` 与 `dailyQuota` 独立配额限制；挡板监控面板新增「按 SP 账号」实时 TPS、受理率、今日用量与流控明细表及一键踢断，同步导出 Prometheus `sms_lab_stub_account_*` 指标 |
| **定向 MO 推送与批量 MO 发生器** | 上行 MO 推送支持指定 `targetAccount` / `targetSessionId` / `instanceId`；新增后台批量 MO 压测发生器（支持 `{seq}/{phone}` 变量、速率控频与实时进度停止） |
| **会话混沌注入与可选服务端主动心跳** | 支持对单个活跃会话执行优雅踢断 (`FIN`)、链路闪断 (`TCP RST`)、会话/实例级 **黑洞静音**；支持可选开启服务端主动心跳探活 (`ACTIVE_TEST`/`ENQUIRE_LINK`)，默认关闭不影响客户纯连接保活测试 |
| **回执矩阵、长尾延迟与分片故障注入** | 支持真实多状态回执权重分布矩阵（含静默丢弃 `DROP`）、长尾延迟乱序回执，以及长短信第 N 分片精准拒收/超时/回执失败注入；支持 SP 账号与挡板规则 JSON/CSV 批量导入导出 |
| **多阶段曲线、多列 CSV 与并行多任务** | 压测编排新增自定义 **多阶段线性爬坡/稳态/降载曲线 (`stages`)**、**多列 CSV 参数化数据池 (`{colName}`)**、**高并发伴随正确性探针 (`probeConfig`)**，以及不相交通道并行多任务与常驻空闲连接零断连借用 |
| **SMPP 3.4 & HTTP 网关 + 7 天趋势与告警** | 新增国际 **SMPP 3.4 (`:2775`)** 与 **HTTP/HTTPS 短信网关 (`:8088`)** 全栈协议支持；新增 SQLite 1 分钟持久化聚合（`6h / 24h / 7d` 趋势查询）与挡板异常 Webhook 告警（钉钉/企微/飞书/通用 JSON） |
| **全栈测试防线与最新图文手册** | 后端扩展至 **14 套 / 82 项测试**（新增 `enterprise-v140.test.ts` 全功能回归）；Playwright **2 套 / 12 项全栈 E2E** 全部通过；同步更新全套 Markdown 文档与 `v1.4.0` 图文版 PDF/Word 操作手册 |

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
| `sms-lab-v1.4.0.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh` 及完整 `docs/` 文档与 `v1.4.0` 图文手册） |
| `sms-lab-v1.4.0.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.4.0.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` ~ `v1.3.2` 升级至 `v1.4.0` 时数据库自动完成 `channels.extra_json`、`stub_accounts.max_tps` / `daily_quota` 以及 `stub_telemetry_rollups` / `kv_settings` 等表结构幂等迁移，无需人工介入；新增能力、环境变量与升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

# SMS-Lab v1.2.0 正式发布说明 (Release Notes)

**发布版本**：`v1.2.0`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌前端静态产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.2.0 核心升级亮点与能力矩阵

`v1.2.0` 在 `v1.1.0` 全规则运营商挡板与三网实时监控基础上，重点攻克 **单机 30,000+ PDU/s 高并发全链路发压性能瓶颈**、修复多片长短信 PDU 限速偏差与跨页签状态丢失缺陷、默认全面启用挡板多核 Worker 隔离，并交付 **Linux RHEL 7/8/9 兼容性方案** 与 **图文并茂的 PDF/Word 操作手册**：

| 能力域 | v1.2.0 交付能力 |
| :--- | :--- |
| **多核 `worker_threads` 并行发压引擎** | 支持 `自动` / `1` / `2` / `4` / `8` 核并行发压（[`load-worker.ts`](backend/src/engine/load-worker.ts)）；自动将 CMPP/SMGP 连接均匀分片并在同回调地址下安全合并 SGIP 分片；支持运行期按权重动态调速 (`setQps`) 与 SLA 熔断停压 |
| **客户端报文抓包开关与按比例抽样** | 「压测编排」支持 **全量抓包 / 按比例抽样 (`10%`, `1%`, `0.1%`, 自定义 `1/N`) / 关闭抓包 (高速)** 三模式切换；抓包缓冲重构为真 O(1) 环形队列 |
| **发压客户端热路径深度优化** | 协议客户端改用单连接 500ms 周期超时巡检（零每包 `setTimeout`）、O(1) `WaiterQueue`、`pushInto` 零拷贝分帧、`socket.cork()/uncork()` 批写；新增 `prepareSmsSegmentsFast()` 与静态模板预编译直编路径 |
| **默认多核挡板与 RHEL 7/8/9 兼容** | 服务入口、Docker、Compose 与 `start.sh` 默认启用 `SMS_LAB_STUB_WORKERS=1`（支持 `--no-stub-workers` 关闭）；新增 `start-high-perf.sh` 及完整 RHEL 7/8/9 防火墙/SELinux/内核调优指南 |
| **PDU 精准控速与体验修复** | 修复多片长短信 `rateLimitUnit: 'pdu'` 令牌预扣丢弃缺陷；实现跨页签草稿状态持久化（切去挡板页不再重置 `底层 PDU/s`）；动态呈现 `PDU/s` 与 `条/s` 单位 |
| **图文操作手册交付** | 在 `docs/` 新增 9 章、14 张高清图（2 张架构与协议时序图 + 12 张真实控制台运行截图）的 `PDF` 与 `Word (.docx)` 双格式离线用户手册 |

---

## 2. 实测性能基准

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
| `sms-lab-v1.2.0.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh` 及完整 `docs/` PDF/Word 手册） |
| `sms-lab-v1.2.0.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.2.0.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` 或 `v1.1.0` 升级至 `v1.2.0` 时数据库无需人工介入自动迁移，新增行为（默认开启 `SMS_LAB_STUB_WORKERS=1`、客户端抓包开关、RHEL 7/8/9 运行指引）详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

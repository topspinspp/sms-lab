# SMS-Lab v1.3.0 正式发布说明 (Release Notes)

**发布版本**：`v1.3.0`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.3.0 核心升级亮点与能力矩阵

`v1.3.0` 在 `v1.2.0` 多核 30,000+ PDU/s 高并发引擎基础上，全面强化 **高并发连接池治理、生产运维安全审计、全站通信精密仪器级 UI 体验与全栈自动化测试防线**：

| 能力域 | v1.3.0 交付能力 |
| :--- | :--- |
| **通道独立启停与即时断连** | 通道管理新增独立 **「启用 / 停用」** 按钮与 `POST /api/channels/:id/enabled` 接口；停用瞬间释放断开单线程及多核 Worker 持有的全部 TCP 连接，停用态全接口自动拦截 |
| **200 并发连接池 & 并发分批建连** | 每通道连接数上限由 `32` 放宽至 **`200`**，通道新增/编辑页支持配置 `默认连接数 (1-200)`；单线程路径升级为 **20 条/批并发建连**，并全协议启用 `TCP KeepAlive (30s)` |
| **按通道连接数混压 & 平滑权重分流** | 压测编排支持 **「按通道配置」** 与 **均匀轮询 / 按连接数比例 / 自定义权重 (Smooth WRR)** 三种多通道分流模式，精准复现生产三网配比 |
| **可选口令鉴权、审计日志与 DB 治理** | 新增 `SMS_LAB_AUTH_TOKEN` 可选 REST/WS 访问保护与前端解锁浮窗；新增 `audit_logs` 表及 `GET /api/audit-logs` 追踪高危变更；SQLite 按 `SMS_LAB_MAX_RUNS`（默认 200）自动淘汰旧报告并压缩 WAL |
| **全站 UI 精修 & Vite 拆包** | 修复挡板 `0.0.0.0` 状态胶囊歧义并增加切回本机二次确认；Toast 上移防遮挡表单；拆除多层卡片套框、折叠抓包通道栏、新增双报告对比摘要带与相对百分比；Vite 拆分 `vendor-react`/`vendor-charts`/`vendor-icons` |
| **全栈测试防线跃迁** | 后端扩展至 **12 套 / 73 项测试**（含 200 连接零泄漏、协议 Fuzzing、乱序重组、网关闪断重连、多核 SLA 熔断、高吞吐内存长稳 Soak 测试）；Playwright 扩展至 **2 套 / 12 项全栈 E2E** |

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
| `sms-lab-v1.3.0.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh` 及完整 `docs/` 文档与手册） |
| `sms-lab-v1.3.0.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.3.0.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` / `v1.1.0` / `v1.2.0` 升级至 `v1.3.0` 时数据库自动完成 `channels.connections`、`channels.enabled` 与 `audit_logs` 表幂等迁移，无需人工介入；新增环境变量（`SMS_LAB_AUTH_TOKEN`、`SMS_LAB_MAX_RUNS`）与升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

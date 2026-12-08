# SMS-Lab v1.4.2 正式发布说明 (Release Notes)

**发布版本**：`v1.4.2`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖；完整兼容 RHEL 8/9 及基于 Docker/`glibc-217` 的 RHEL 7）  
**构建入口**：`backend/dist/index.js`（已内嵌 Vite 分包前端产物 `frontend/dist`、Worker 线程模块 `backend/dist/mock/stub-worker.js` / `backend/dist/engine/load-worker.js` 与共享编码库 `shared/dist`）

---

## 1. v1.4.2 核心升级亮点与能力矩阵

`v1.4.2` 在 `v1.4.1`（挡板数据持久留存追溯、全 6 协议状态推送 RESP 延迟曲线、8 主题风格 UI）基础上，重点修复 **Linux 线上 SSH 断开导致 `start.sh` 服务停止问题** 并补齐离线包全套生产守护与 `systemd` 一键托管能力：

| 能力域 | v1.4.2 交付能力 |
| :--- | :--- |
| **SSH 断开保活与后台守护启动器 (`start.sh`)** | `start.sh` 在 SSH / 交互终端下**默认脱离控制终端后台守护启动**（`nohup` + `detached/setsid` + `SMS_LAB_DAEMON=1` 忽略 `SIGHUP` + 日志落盘 `logs/sms-lab.log` + PID 写入 `run/sms-lab.pid` + 15s `/api/health` 探活），关闭 SSH 会话服务持续运行；在 `systemd` / Docker 或 `--foreground` (`-f`) 下自动切换为前台 `exec` |
| **Linux 全套运维与 `systemd` 一键服务脚本** | 离线包新增 `stop.sh`（PID 校验 + `SIGTERM` 优雅停机）、`restart.sh`、`status.sh`（PID/端口/健康探针）以及 **`install-service.sh`**（一键注册/卸载 `/etc/systemd/system/sms-lab.service`，彻底免疫 `systemd-logind` `KillUserProcesses=yes` 并实现开机自启） |
| **挡板 MT / MO 短信明细持久留存** | 新增 `stub_inbox_records` / `stub_mo_records` SQLite 持久化表（1s/200 条批量事务无阻塞落库），重启自动回填最近 200 条实时收件箱；清空实时视图不破坏底层留存；支持按协议、方向、手机号、MsgId/内容/SP 关键字与时间范围分页检索及 CSV/JSON 导出 |
| **客户会话与事件审计流水 (`stub_events`)** | 自动持久记录外部客户端上线、断开（含在线时长与收发计数）、鉴权拒绝（含原因与源 IP，兼容多核 Worker 跨线程转发）、主动踢断、黑洞静音、告警触发、MO 推送与归档/清零事件，支持多条件检索与 CSV/JSON 导出 |
| **挡板归档快照与留存裁剪策略** | 支持 **手动一键归档**（自定义名称与客户备注）、**清零前自动归档 (`auto_reset`)** 与 **停机前自动归档 (`auto_shutdown`)**；支持自定义各表留存天数/行数上限（默认遥测 30 天、MT/MO 14 天、审计事件 30 天、归档 90 天）、小时级自动滚动裁剪与实时 SQLite 容量展示；同时挂载于「运营商挡板」与「历史报告」双入口 |
| **全 6 协议状态推送 RESP 响应延迟曲线** | 在 CMPP 2.0/3.0、SMGP 3.0、SGIP 1.2、SMPP 3.4、HTTP 网关（含 Worker 多核隔离模式）实时统计客户端回复回执 RESP 的 **Avg / P95 / P99 / Max (ms)** 与待响应积压数；示波器新增独立延迟曲线（支持 `Avg/P95/P99` ↔ `分网对比` ↔ `6h/24h/7d/30d` 持久化趋势与归档回放），Prometheus 新增 4 项 `sms_lab_stub_report_resp_*` 指标 |
| **8 套主题风格 UI 与环境警示顶栏** | 新增 **曜石纯黑 (`black`)、NOC 终端青绿 (`cyber`)、琥珀示波器 (`amber`)、深空极光紫 (`midnight`)、暖纸柔光 (`paper`)、高对比投影 (`high-contrast`)**，连同浅色/深色/跟随系统共 9 项主题；支持 **主强调色独立解耦切换** 与 **测试/联调/生产环境顶部 3px 警示彩条** |
| **全面全栈测试防线与最新图文手册** | 后端 **15 套 / 85 项测试**（含 `SIGHUP` 守护守卫、重启恢复与 6 协议 Worker 模式回执 RESP 延迟）；Playwright **2 套 / 13 项全栈 E2E**；6 个 Linux 脚本通过 `sh -n` 静态语法校验；同步更新全套 Markdown 文档与 `v1.4.2` 图文版 PDF/Word 操作手册 |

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
| `sms-lab-v1.4.2.tar.gz` | Linux / RHEL / macOS 离线独立部署包（内置 `start.sh`、`start-high-perf.sh`、`stop.sh`、`restart.sh`、`status.sh`、`install-service.sh` 及完整 `docs/` 文档与 `v1.4.2` 图文手册） |
| `sms-lab-v1.4.2.zip` | Windows 服务器离线独立部署包（解压后支持 `start.bat` / `start.ps1` 透传启动参数） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.4.2.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 4. 升级与兼容性

从 `v1.0.0` ~ `v1.4.1` 升级至 `v1.4.2` 时数据库保持 100% 兼容并自动完成幂等迁移，无需人工介入；新增守护脚本、一键 `systemd` 服务安装及升级步骤详见 [升级指南 (docs/UPGRADE.md)](docs/UPGRADE.md) 与 [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md)。

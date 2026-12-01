# SMS-Lab v1.0.0 正式发布说明 (Release Notes)

**发布版本**：`v1.0.0`  
**运行要求**：Node.js `v22.13+` / `v24+`（推荐使用 Node.js v24 LTS，零原生 C++ 编译依赖）  
**构建入口**：`backend/dist/index.js`（已内嵌前端静态产物 `frontend/dist` 与共享编码库 `shared/dist`）

---

## 1. 版本定位与能力矩阵

`v1.0.0` 为 SMS-Lab 首个正式封版版本，提供覆盖中国三大运营商主流短信接入协议的压测、调试、仿真与运维审计全闭环能力：

| 能力域 | v1.0.0 交付能力 |
| :--- | :--- |
| **三大运营商协议栈** | 中国移动 CMPP 2.0 / 3.0、中国联通 SGIP 1.2（双向长连接与回调重建）、中国电信 SMGP 3.0（TLV + 10B 二进制 MsgID）；支持单包群发（1..100）、`+86` 规范化、扩展码后缀拼接 |
| **编码与合规实验室** | `Auto` / `UCS-2` / `GB18030` / `GBK` / `ASCII`；6B / 7B UDH（UCS-2 偶对齐 132B）；商业计费条数估算；140B 分片刻度尺；12 套内置场景 + 自定义模板 CRUD + 一键全场景合规验收 |
| **高并发压测引擎** | `constant` / `step` / `burst` / `fixed_count` 四模式；逻辑短信/s 与底层 PDU/s 双口径限速；运行中动态调速；方案保存/复用；号码池粘贴与 `.txt`/`.csv` 导入；SLA 自动熔断 + 失败留样 + 钉钉/企微/飞书/通用 Webhook |
| **Mock 网关与 MO 仿真** | 4 协议开箱 Mock；热更新延迟、失败率、流控 `maxTps`；MT 收件箱（200 条）长短信重组；上行 MO 反向推送与长上行 UDH 重组 |
| **审计、监控与报告** | 500 帧报文捕获、全字段/Hex 检索、按压测通道过滤与联动、JSON/TXT 导出；双报告对比与一键复压；JSON / CSV（防注入+BOM）/ 离线 HTML 导出；Prometheus `GET /metrics` |
| **生产运维与容灾** | `node:sqlite` WAL 持久化与旧库自动迁移；`SIGINT`/`SIGTERM` 优雅停机；启动自动恢复宕机残留任务 (`recoverInterruptedRuns`)；`Dockerfile` 与 `docker-compose.yml` |

---

## 2. 发布包产物清单与校验

执行 `npm run release` 后，所有交付物统一生成在 `release/` 目录下：

| 文件名 | 用途说明 |
| :--- | :--- |
| `sms-lab-v1.0.0.tar.gz` | Linux / macOS / Docker 离线独立部署包（仅包含编译产物与生产运行依赖，不含源码测试与开发依赖） |
| `sms-lab-v1.0.0.zip` | Windows 服务器离线独立部署包（解压后双击 `start.bat` 或执行 `./start.ps1` 即刻启动） |
| `SHA256SUMS.txt` | 两个发布压缩包的 SHA-256 完整性校验摘要 |

### 完整性校验方法

**Linux / macOS：**
```bash
sha256sum -c SHA256SUMS.txt
```

**Windows PowerShell：**
```powershell
Get-FileHash sms-lab-v1.0.0.zip -Algorithm SHA256
Get-Content SHA256SUMS.txt
```

---

## 3. 安全、协议与稳定性关键加固记录

1. **CMPP SUBMIT 协议帧长严格对齐**：修正 CMPP 2.0 / 3.0 编码长度公式（`138 + 21*N + msgLen` / `163 + 32*N + msgLen`），消除尾部冗余零字节。
2. **异步滑动窗口并发锁严控**：三网客户端全面引入同步 `windowReserved` 槽位预留，彻底消除突发 `Promise.all` 并发越过 `windowSize` 的竞态。
3. **SGIP 并发监听与反向链路自愈**：`SgipCallbackServer.retain()` 并发去重防 `EADDRINUSE`，Mock 重启后反向回调连接自动重新 `BIND`。
4. **SLA 误报消除与长短信流控平滑**：SLA 成功率分母改为已完成 PDU 数，防止在途报文造成假熔断；`DynamicRateLimiter` 限制负令牌深度并按群发人数精确追踪待回执计数。
5. **全栈安全基线**：CSV 防公式注入、HTML 防 XSS 单引号转义、Webhook `http(s)://` 协议白名单、内置通道/模板 API 防删校验、畸形 JSON/TCP 帧优雅隔离、WebSocket 连接背压保护。

---

## 4. 升级兼容性说明

- 针对已有旧版 SQLite 数据库文件（`backend/data/sms-lab.db`），服务首次启动时会自动执行 `ensureColumn()` 补齐 `channels.auto_prefix_86`、`channels.ext_code`、`test_runs.failed_samples_json` 列并创建 `test_plans` 表，保留全部已有通道、模板与历史压测报告。
- 升级前仍建议按 [运维文档 (docs/OPERATIONS.md)](docs/OPERATIONS.md) 第 3.1 节执行在线热备份。

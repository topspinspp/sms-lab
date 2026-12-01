# SMS-Lab 运维手册 (`v1.0.0`)

本文档面向平台管理员与测试运维人员，涵盖 SMS-Lab 的架构与有界资源模型、Prometheus `/metrics` 监控与日常巡检、SQLite 数据库备份/迁移/容灾恢复、高并发调优、安全基线、三大运营商协议错误码及故障排查 SOP。

---

## 目录

1. [运行架构与有界资源边界](#1-运行架构与有界资源边界)
2. [日常巡检与 Prometheus 监控指标](#2-日常巡检与-prometheus-监控指标)
3. [SQLite 数据库维护、迁移与灾难恢复](#3-sqlite-数据库维护迁移与灾难恢复)
4. [高并发压测系统调优](#4-高并发压测系统调优)
5. [三大运营商协议错误码与常见故障排查](#5-三大运营商协议错误码与常见故障排查)
6. [安全基线、版本升级与回滚 SOP](#6-安全基线版本升级与回滚-sop)

---

## 1. 运行架构与有界资源边界

SMS-Lab 采用单进程 Node.js 事件驱动架构（`backend/dist/index.js`），所有核心缓冲区均做了严格的有界容量控制与背压保护，防止长稳高压压测发生 OOM 或磁盘写爆：

| 组件 | 内存 / 存储策略 | 说明 |
| :--- | :--- | :--- |
| **TCP 连接池与同步滑动窗口** | 按 `通道数 × 连接数 × 窗口大小` 严格限流（`pendingSubmits + windowReserved <= windowSize`） | 在途等待达到 `3 × 总窗口容量` 时发包循环自动让出调度，防止 Promise 队列无限膨胀 |
| **延迟分位数采样器** | Reservoir Sampling，上限 `4,096` 样本 | `O(1)` 恒定内存计算 `Min/Avg/P50/P90/P95/P99/Max` |
| **在途回执追踪 (`pendingReports`)** | 上限 `200,000` 条，超时 `60s~120s` 自动清理 | 支持单包多收件人按人数倒计数递减；压测结束排空后整体释放 |
| **Mock 长短信重组缓存** | 下行与上行 (`moReassembler`) 各上限 `5,000` 条未完成分片，TTL `120s` | 分片集齐后立即从缓存移除并转入收件箱 |
| **环形缓冲区集合** | MT 收件箱 `200` 条；MO 收件箱 `200` 条；抓包 `500` 帧；失败留样 `100` 条 | 满额自动淘汰最旧记录；WebSocket 每 `150ms` 节流推送且带 `bufferedAmount < 4MB` 背压保护 |
| **SQLite 持久化** | `WAL` 日志模式，`synchronous = NORMAL` | 压测期间**每秒仅写入 1 条**聚合快照 (`run_snapshots`)，绝不逐条短信落盘 |

---

## 2. 日常巡检与 Prometheus 监控指标

### 2.1 存活探针

建议监控系统每 30 秒探测 `/api/health`：

```bash
curl -sf http://127.0.0.1:3100/api/health
```

正常返回包含服务版本与 4 个 Mock 网关在线状态：
```json
{
  "ok": true,
  "version": "1.0.0",
  "timestamp": "2026-12-01T10:00:00.000Z",
  "runningLoadTest": false,
  "mockGateways": [
    { "protocol": "cmpp2", "running": true, "port": 7890 },
    { "protocol": "cmpp3", "running": true, "port": 7891 },
    { "protocol": "sgip12", "running": true, "port": 8801 },
    { "protocol": "smgp3", "running": true, "port": 8890 }
  ]
}
```

### 2.2 Prometheus `/metrics` 指标说明

平台原生暴露 OpenMetrics / Prometheus 文本端点 **`GET /metrics`**（`Content-Type: text/plain; version=0.0.4; charset=utf-8`）：

| 指标名 | 类型 | 标签 | 说明 |
| :--- | :--- | :--- | :--- |
| `sms_lab_mock_gateway_up` | `gauge` | `protocol`, `port` | Mock 网关运行状态（`1=运行`, `0=停止`） |
| `sms_lab_mock_received_total` | `counter` | `protocol` | Mock 网关累计接收 MT PDU 数量 |
| `sms_lab_mock_reports_sent_total` | `counter` | `protocol` | Mock 网关累计发送状态回执数量 |
| `sms_lab_loadtest_running` | `gauge` | — | 当前是否有压测任务在运行（`1/0`） |
| `sms_lab_active_pdu_tps` | `gauge` | — | 当前活跃任务实时 PDU 发送速率（仅运行中输出） |
| `sms_lab_active_logical_tps` | `gauge` | — | 当前活跃任务实时逻辑短信速率 |
| `sms_lab_active_submit_success_rate` | `gauge` | — | 当前活跃任务 Submit 提交成功率（`%`） |
| `sms_lab_active_submit_p95_ms` | `gauge` | — | 当前活跃任务 Submit P95 延迟（`ms`） |
| `sms_lab_active_submit_p99_ms` | `gauge` | — | 当前活跃任务 Submit P99 延迟（`ms`） |
| `sms_lab_active_total_pdu_sent` | `counter` | — | 当前活跃任务累计发送 PDU 总数 |
| `sms_lab_active_total_reports_delivered` | `counter` | — | 当前活跃任务累计送达回执总数 |

**Prometheus `scrape_configs` 示例：**

```yaml
scrape_configs:
  - job_name: sms-lab
    scrape_interval: 5s
    metrics_path: /metrics
    static_configs:
      - targets: ['127.0.0.1:3100']
```

### 2.3 系统层巡检项

- **进程内存 (RSS)**：空闲约 `80~150 MB`；高压发信期间通常稳定在 `250~600 MB`。
- **TCP Socket 与端口检查**：
  - Linux：`ss -tanp | grep -E '7890|7891|8801|8802|8890|3100'`
  - Windows：`netstat -ano | findstr "7890 7891 8801 8802 8890 3100"`
- **磁盘空间**：关注 `backend/data/` 下 `sms-lab.db` 及 `-wal` 体积。

---

## 3. SQLite 数据库维护、迁移与灾难恢复

数据库默认位于 `backend/data/sms-lab.db`（WAL 模式下同时存在 `-wal` 与 `-shm` 文件）。**切勿在服务运行期间只复制 `.db` 主文件而忽略 `-wal` 文件**。

### 3.1 安全在线热备份

```bash
node -e "
import('node:sqlite').then(async ({ DatabaseSync, backup }) => {
  const db = new DatabaseSync('backend/data/sms-lab.db');
  await backup(db, 'backend/data/backup-' + new Date().toISOString().slice(0,10) + '.db');
  db.close();
  console.log('SQLite online backup completed.');
});
"
```

### 3.2 旧库平滑迁移与异常关机自愈

- **旧库列迁移 (`ensureColumn`)**：新版启动时自动检查 `channels`、`test_runs`、`test_plans` 结构并执行增量 `ALTER TABLE`，不会破坏现有通道、自定义模板与历史报告。
- **宕机残留任务自愈 (`recoverInterruptedRuns`)**：若进程此前因断电或 `SIGKILL` 意外退出导致数据库内残留 `running` / `draining` 状态记录，服务重启后会自动提取该任务最后一条采样快照（将状态更新为 `failed`）并补全 `finished_at`，确保前端监控与报告列表不出现永久卡死状态。
- **优雅停机**：直接运行服务时响应 `SIGINT` / `SIGTERM`，自动停止压测任务、关闭 Mock 网关与监听套接字、刷新并关闭 SQLite 连接。

### 3.3 清理历史压测快照与空间回收 (`VACUUM`)

```bash
# 建议先停止 sms-lab 服务或确认无活跃压测任务
node -e "
import('node:sqlite').then(({ DatabaseSync }) => {
  const db = new DatabaseSync('backend/data/sms-lab.db');
  const cutoff = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
  db.exec('DELETE FROM run_snapshots WHERE run_id IN (SELECT id FROM test_runs WHERE started_at < \"' + cutoff + '\")');
  db.exec('DELETE FROM test_runs WHERE started_at < \"' + cutoff + '\"');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.exec('VACUUM;');
  db.close();
  console.log('Cleanup & VACUUM completed.');
});
"
```

### 3.4 灾难恢复

1. 停止 `sms-lab` 服务。
2. 移走损坏的 `sms-lab.db`、`sms-lab.db-wal`、`sms-lab.db-shm`。
3. 还原热备份文件为 `backend/data/sms-lab.db`（或直接删除损坏文件重启，系统将自动重建表结构及 4 条内置 Mock 通道、12 套内置场景模板）。

---

## 4. 高并发压测系统调优

### 4.1 并发容量与吞吐计算公式

压测端理论最大 PDU 吞吐满足 **Little's Law（利特尔法则）**：

$$\text{Max PDU TPS} \approx \frac{\text{通道数} \times \text{每通道连接数} \times \text{单连接滑动窗口}}{\text{网关平均响应延迟 } (\text{秒})}$$

若目标 QPS 达不到预期，请按此公式核查对端响应耗时或适当增大 `connectionsPerChannel` 与 `windowSize`（同时可对比「底层 PDU/s」与「逻辑短信/s」两种限速口径差异）。

### 4.2 Linux / Windows TCP 参数调优

- **Linux (`/etc/sysctl.d/99-sms-lab.conf`)**：提高 `fs.file-max = 2097152`、`net.ipv4.ip_local_port_range = 10240 65535`、`net.ipv4.tcp_tw_reuse = 1`、`net.core.somaxconn = 4096`，并以 `ulimit -n 65535` 启动服务。
- **Windows**：若高频短连接握手导致 `TIME_WAIT` 占用动态端口，管理员 PowerShell 执行 `netsh int ipv4 set dynamicport tcp start=10000 num=55535`。
- **Node 堆内存**：超大规模并发可设置 `NODE_OPTIONS="--max-old-space-size=4096"`。

---

## 5. 三大运营商协议错误码与常见故障排查

### 5.1 协议错误码速查

- **中国移动 CMPP 2.0 / 3.0**：
  - `Connect 2 / 3`：非法源地址或认证错，核对 `account`、`password` 及系统时钟同步。
  - `Submit 1`（消息结构错）：核对接入码、业务代码长度或编码字段。
  - `Submit 8`（**流量控制错**）：超速触发流控，需降低 QPS、调小窗口或提高 Mock `maxTps`。
  - `Submit 10 / 11`：核对 `spId`、`extCode` 与 `account` 是否符合开户规则。
- **中国联通 SGIP 1.2**：
  - `1`（非法登录）、`3`（连接过多，请减小 `connectionsPerChannel`）、`6`（非法手机号，可在通道开启 **自动补全 86 前缀** `autoPrefix86`）、`11`（节点忙/流控）。
- **中国电信 SMGP 3.0**：
  - `1`（系统忙/流控）、`2`（超过最大连接数）、`21`（认证错，核对 ClientID 与密钥）、`43` / `46`（非法 ServiceID / SrcTermID）。

### 5.2 常见故障排查 SOP

| 现象 | 可能原因与排查步骤 |
| :--- | :--- |
| **1. 启动报错 `EADDRINUSE`** | `3100` 或 Mock 端口 `7890/7891/8801/8890` 被占用，检查 `netstat`/`ss` 后释放端口或设置 `PORT=3200`。 |
| **2. SGIP 1.2 提交成功但收不到状态回执** | 检查通道 `sgipCallbackHost` 与 `sgipCallbackPort`（默认 `8802`）是否开放入站；可在抓包审计过滤 SGIP 观察是否有入站 `BIND(2)` 和 `REPORT`。 |
| **3. 压测触发 `SLA 熔断终止`** | 前往监控大盘「失败样本明细」或历史报告核查具体违例原因（成功率低于阈值 / P99 超时 / 连续失败超限）及失败采样详情。 |
| **4. 乱码或 `?` 替换** | 避免用 `gbk` / `ascii` 发送生僻字和复合 Emoji，请切换为 `auto` 或 `ucs2`；确认长短信 UDH 模式（`6byte` vs `7byte`）与对端一致。 |
| **5. 压测面板不刷新** | 经 Nginx 反代需正确配置 `/ws` 的 `Upgrade` / `Connection` 与长读超时。 |

---

## 6. 安全基线、版本升级与回滚 SOP

### 6.1 内置安全基线清单

- **导出防护**：CSV 导出自动中和公式注入字符（`=`、`+`、`-`、`@`、`\t`、`\r`）；HTML 导出全面转义 `<`、`>`、`&`、`"`、`'` 杜绝 XSS。
- **接口与 SSRF 基础校验**：Webhook URL 仅允许 `http://` 与 `https://`；拒绝通过 API 删除内置 Mock 通道或内置场景模板；畸形 JSON 请求体返回干净 HTTP `400` JSON（不泄露堆栈）；所有列表/导出 `limit` 严格有界（`1..500`）；未知 `/api/*` 路径返回 `404` JSON。
- **网络抗压**：所有协议长连接帧解析器拒绝 `< minLen` 或 `> 65536B` 畸形长度帧并安全断开坏连接；WebSocket 为每个客户端绑定 `error` 监听与 `4MB` 发送缓冲上限。

### 6.2 升级与回滚流程

1. 按第 3.1 节对 `backend/data/sms-lab.db` 做在线热备份。
2. 发送 `SIGTERM` 停止现有服务，确认进程退出干净（无活跃发压）。
3. 替换新版离线发布包（或源码 `git pull && npm run release`），确认 `SHA256SUMS.txt` 校验无误。
4. 启动新版服务并访问 `/api/health` 核对 `version` 字段与 Mock 状态；如遇异常，停服后切回旧版目录与备份 `.db` 即可秒级回滚。

---

## 7. CI/CD 自动化校验与 Playwright 全栈回归

### 7.1 本地全栈回归命令

每次发布或变更关键页面/协议链路前，建议在仓库根目录执行完整回归：

```bash
# 1. 编译前后端及共享协议层
npm run build

# 2. 后端 6 套 / 38 项单测与并发安全测试
npm test

# 3. 前端 + 后端真实浏览器 E2E 冒烟测试（使用独立端口 3310、内存库与 +19000 Mock 端口偏移，不干扰 3100 线上进程）
npm run test:e2e
```

Playwright 套件（[e2e/smoke.spec.ts](../e2e/smoke.spec.ts)）覆盖以下 7 条端到端关键路径：
1. 顶栏实时 WS 状态、Mock 4/4 状态胶囊、浅色/深色/跟随系统三态主题切换与 7 页签切换；
2. 通道管理全量握手巡检、外部通道新增/握手/删除及内置 Mock 防误删校验；
3. 场景实验室 Emoji/生僻字/长短信无损编码校验、单条实发与 12 项全场景自动化验收；
4. 压测编排默认零通道防误触校验、固定总量压测执行、监控大盘实时图表渲染与正常收敛；
5. 抓包审计按压测通道过滤、关键词搜索、解码树与 Hex 详情检查及 JSON/TXT 导出；
6. 模拟网关 MT 收件箱核验与上行 MO 反向推送入库；
7. 历史报告 JSON/CSV/HTML 下载校验与「以此配置复压」回填。

### 7.2 GitHub Actions 工作流

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)：监听 `main`/`master` 与 PR，串行验证 `npm run build` + `npm test` + `npm run test:e2e`，并行验证 `Dockerfile` 构建；E2E 失败时自动归档 `playwright-report/`。
- [`.github/workflows/release.yml`](../.github/workflows/release.yml)：监听 `v*` Git Tag，在全部单测、E2E 与 `SHA256SUMS.txt` 校验通过后自动上传 Release 压缩包。

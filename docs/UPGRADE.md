# SMS-Lab 升级指南 (`v1.0.0 ~ v1.4.1` → `v1.4.2`)

本文档面向已部署旧版本（`v1.0.0` ~ `v1.4.1`）的平台管理员与运维人员，说明如何安全平滑地升级至 **`v1.4.2`**，涵盖变更评估、数据库自动迁移、离线包/源码/Docker 升级步骤、验收清单与秒级回滚预案。

---

## 目录

1. [升级前必读：核心行为变化与兼容性](#1-升级前必读核心行为变化与兼容性)
2. [数据库自动迁移清单](#2-数据库自动迁移清单)
3. [升级前准备与在线热备份](#3-升级前准备与在线热备份)
4. [方式一：离线发布包升级（推荐生产环境）](#4-方式一离线发布包升级推荐生产环境)
5. [方式二：Docker / Docker Compose 升级](#5-方式二docker--docker-compose-升级)
6. [方式三：源码部署升级](#6-方式三源码部署升级)
7. [升级后验收检查清单](#7-升级后验收检查清单)
8. [异常回滚 SOP](#8-异常回滚-sop)

---

## 1. 升级前必读：核心行为变化与兼容性

`v1.4.2` 对历史通道、自定义场景模板、压测方案、历史报告与挡板留存数据保持 **100% 向下兼容**，以下是升级至 `v1.4.2` 需重点了解的新能力、行为变更与自动迁移项：

| 变更项 | 旧版行为 (`v1.0.0` ~ `v1.4.1`) | `v1.4.2` 行为 | 运维建议 |
| :--- | :--- | :--- | :--- |
| **Linux 后台守护启动与 `systemd` 一键安装** | `start.sh` 仅支持前台阻塞启动，关闭 SSH 会话后因收到 `SIGHUP` 停服 | `start.sh` 在 SSH 下默认脱离终端后台守护启动（`nohup` + `detached` + 忽略 `SIGHUP` + 15s 健康探活）；新增 `stop.sh` / `restart.sh` / `status.sh` 与 `install-service.sh` 一键注册 `systemd` 服务 | 线上直接 `./start.sh` 即可关窗不断服；开启 `KillUserProcesses=yes` 的主机推荐 `sudo ./install-service.sh` |
| **挡板数据持久留存与自动归档** | MT/MO 仅内存保留 200 条、无会话事件审计、清零/停机丢失周期统计 | 新增 `stub_inbox_records` / `stub_mo_records` / `stub_events` / `stub_archives` 四张表（批量事务无阻塞写入），默认开启清零前与停机前自动归档、支持可配置留存裁剪策略与 30 天遥测导出 | 启动即自动建表生效，清空实时收件箱不影响底层留存，可在「留存策略」页自定义天数与上限 |
| **状态推送 RESP 响应延迟监控曲线** | 挡板推送回执后未统计客户端 `DELIVER_RESP`/`REPORT_RESP` 耗时 | 全 6 协议（含 Worker 多核隔离模式）自动统计回执 RESP 延迟（Avg/P95/P99/Max/待响应积压），实时曲线、30 天 SQLite 趋势与 Prometheus 指标同步展示 | 零配置自动生效；待响应积压持续上升可直接定位外部客户端消费回执瓶颈 |
| **8 套主题风格 UI 与环境警示顶栏** | 仅支持浅色 / 深邃暗蓝 / 跟随系统 | 新增曜石纯黑、NOC 终端青绿、琥珀示波器、深空极光紫、暖纸柔光、高对比投影共 8 套主题 + 主强调色解耦 + 测试/联调/生产 3px 环境警示顶栏 | 偏好保存在浏览器 `localStorage`，老用户升级无缝保持原主题 |
| **挡板混沌工程、SP 独立配额与主动心跳** | 仅支持实例级限速与被动等待心跳 | 新增 SP 账号 `maxTps` / `dailyQuota` 独立配额与 `byAccount` 下钻、会话踢断 (`FIN`/`RST`)、黑洞静音、可选服务端主动心跳（默认关闭不主动断连）、回执矩阵/长尾延迟/分片故障及定向/批量 MO | 存量实例默认关闭主动心跳与黑洞，纯连接客户完全无感知 |
| **压测高阶编排与零断连借用** | 单次仅允许 1 路压测，空闲常驻连接压测时先断后连 | 新增多阶段线性曲线 (`stages`)、多列 CSV (`{colName}`)、正确性探针 (`probeConfig`)、不相交通道多任务并行与单线程空闲连接零断连借用 | 历史方案 100% 兼容；重叠通道仍严格返回 400 互斥保护 |
| **SMPP 3.4 & HTTP 网关 + 7 天趋势与告警** | 仅内置国内三网 4 协议；内存保留 1 小时遥测 | 新增 SMPP 3.4 (`:2775`) 与 HTTP 网关 (`:8088`) 按需创建；SQLite 自动落库 1 分钟聚合表保留 7 天 (`6h/24h/7d`)，新增挡板异常 Webhook 告警 | 默认 4 个国内内置挡板端口不变，升级零破坏 |
| **通道空闲常驻连接池与 MO 直收** | 通道仅在压测期间建连，空闲时连接数为 0 | 新增 `channels.keep_connected` 自动迁移（默认 `0` 保持兼容），开启后空闲也可长期挂着 `1..200` 条 TCP 长连接 + 心跳保活 + 直收上行 MO；压测自动让渡并在结束后恢复 | 需模拟常驻在线 SP 客户端的通道在「通道管理」点击「常驻建连」即可，零破坏性变更 |
| **监控采样窗口扩容至 1 小时** | 挡板历史仅保留 120 秒，前端固定窗口 | 压测大盘、挡板监控与历史回放统一支持 **`1m / 5m / 15m / 30m / 1h`** 窗口点选，默认保留 3,600 秒（`SMS_LAB_TELEMETRY_WINDOW_SEC` 最高 86,400 秒） | 无需改动配置即可生效；长时值守可按需调大该环境变量 |
| **`/metrics` 鉴权与零 DB 扫描** | 配置 `SMS_LAB_AUTH_TOKEN` 时 `/metrics` 仍可匿名访问 | 配置 `SMS_LAB_AUTH_TOKEN` 后 `/metrics` 默认同步受 Bearer Token 保护；抓取改用零 SQLite 扫描路径 | 若已启用口令保护，请在 Prometheus 配置 Bearer Token 或显式设置 `SMS_LAB_METRICS_PUBLIC=1` |
| **审计来源 IP 与安全 Blob 导出** | 审计直接信任 `X-Forwarded-For`；导出依赖链接直跳 | 默认记录直连 Socket IP（置于 Nginx 后请设 `SMS_LAB_TRUST_PROXY=1`）；报告/抓包导出改用 `Authorization: Bearer` 安全 Blob 下载 | 反向代理部署建议补充 `SMS_LAB_TRUST_PROXY=1` |
| **通道启停、独立连接数与 200 上限** | `v1.0~v1.2` 上限 32 且无启停；`v1.3.0` 起支持 200 连接与加权分流 | 修复多核 `loadWorkers >= 2` 权重分流偏斜；200 连接停用/停压改为并发断连；自动迁移 `connections=2, enabled=true` | 升级后存量通道零手工修改，多核加权分流更精准 |
| **SQLite 并发锁与自动清理** | 未设 `busy_timeout`，`TRUNCATE` checkpoint 可能短暂阻塞 | 开启 `PRAGMA busy_timeout = 5000`，淘汰旧报告改为 `BEGIN IMMEDIATE` 事务（跳过活跃任务）+ 非阻塞 `PASSIVE` checkpoint | 长期常驻压测更稳定，避免 `SQLITE_BUSY` |

---

## 2. 数据库自动迁移清单

服务首次以 `v1.4.2` 启动时，会自动对既有 `backend/data/sms-lab.db` 执行幂等迁移，**不会丢失任何旧数据**：

1. **既有表结构增量补列**：自动确保 `channels`（含 `extra_json` 等）、`stub_accounts`（含 `max_tps`、`daily_quota`）、`stub_telemetry_rollups`（含 `delta_*` 增量列与 `avg_report_resp_ms` / `p95_report_resp_ms` / `max_report_resp_ms`）、`test_runs`（含 `failed_samples_json`）完整存在。
2. **自动新建持久化表**：
   - `stub_inbox_records` / `stub_mo_records` / `stub_events` / `stub_archives`：持久化挡板 MT/MO 短信明细、外部客户会话与鉴权审计事件以及统计归档快照。
   - `stub_instances` / `stub_accounts` / `stub_rules`：持久化运营商挡板配置、SP 账号与规则引擎。
   - `stub_telemetry_rollups` / `kv_settings`：持久化 30 天 1 分钟粒度遥测聚合、留存策略与挡板异常 Webhook 告警配置。
   - `audit_logs`：持久化关键运维操作审计日志（自动保留最新 500 条）。
3. **宕机残留任务自愈**：自动调用 `recoverInterruptedRuns()` 清理任何异常停机残留的 `running` / `draining` 状态记录。

---

## 3. 升级前准备与在线热备份

1. 确认当前无正在运行的高并发压测任务（`GET /api/load-tests/active` 返回 `run: null`）。
2. 检查 Node.js 版本不低于 **`v22.13+`**（推荐 **`v24 LTS`**）：
   ```bash
   node -v
   ```
3. 对 SQLite 数据库执行**在线热备份**（切勿在运行期间仅复制 `.db` 主文件而忽略 `-wal`）：
   ```bash
   node -e "
   import('node:sqlite').then(async ({ DatabaseSync, backup }) => {
     const db = new DatabaseSync('backend/data/sms-lab.db');
     await backup(db, 'backend/data/backup-pre-v1.4.2-' + new Date().toISOString().slice(0,10) + '.db');
     db.close();
     console.log('Pre-upgrade SQLite backup completed.');
   });
   "
   ```

---

## 4. 方式一：离线发布包升级（推荐生产环境）

### Linux (systemd / 目录切换模式)

```bash
# 1. 校验新版压缩包 SHA-256
sha256sum -c SHA256SUMS.txt

# 2. 解压至新版本目录（保留旧版目录以便秒级回滚）
tar -xzf sms-lab-v1.4.2.tar.gz -C /opt
chmod +x /opt/sms-lab-v1.4.2/*.sh

# 3. 优雅停止旧版服务（等待 SQLite WAL 刷新与挡板自动归档）
sudo systemctl stop sms-lab   # 若以守护脚本运行则执行旧版目录的 ./stop.sh

# 4. 复制历史数据目录到新版（若数据库已外置至独立 SMS_LAB_DB_PATH 可跳过）
mkdir -p /opt/sms-lab-v1.4.2/backend/data
cp -a /opt/sms-lab-v1.4.1/backend/data/sms-lab.db* /opt/sms-lab-v1.4.2/backend/data/

# 5. 更新 systemd 服务指向新版目录（或直接执行 sudo ./install-service.sh 重新注册）
cd /opt/sms-lab-v1.4.2
sudo ./install-service.sh
# 若不使用 systemd，可直接执行 ./start.sh（默认后台守护运行，关闭 SSH 不会停服）
```

### Windows 服务器

1. 校验哈希：`Get-FileHash sms-lab-v1.4.2.zip -Algorithm SHA256` 并对照 `SHA256SUMS.txt`。
2. 停止旧版进程（`pm2 stop sms-lab` / `nssm stop sms-lab` 或 `Ctrl+C` 优雅退出）。
3. 解压 `sms-lab-v1.4.2.zip` 至新目录（如 `C:\opt\sms-lab-v1.4.2\`），将旧版 `backend\data\sms-lab.db*` 复制至新版 `backend\data\`。
4. 启动新版：`.\start.ps1`（默认已开启挡板 Worker 多核隔离；如需关闭可执行 `.\start.ps1 --no-stub-workers`）。

---

## 5. 方式二：Docker / Docker Compose 升级

```bash
# 1. 确认宿主机挂载目录 ./data 已做备份
# 2. 拉取最新代码并重建镜像（新版已内置 3100 及 7890/7891/8801/8802/8890 端口暴露）
git pull origin main
docker compose up -d --build

# 3. 检查容器健康状态与版本
docker compose ps
curl -s http://127.0.0.1:3100/api/health
```

> 如需在容器内开启多核 Worker 挡板隔离或纯挡板模式，在 `docker-compose.yml` 的 `environment` 中取消注释 `SMS_LAB_STUB_WORKERS: "1"` 或 `SMS_LAB_MODE: "stub"` 后重新 `docker compose up -d`。

---

## 6. 方式三：源码部署升级

```bash
# 1. 优雅停止服务
sudo systemctl stop sms-lab

# 2. 拉取 v1.4.2 代码并安装依赖
cd /opt/sms-lab
git fetch --tags
git checkout v1.4.2
npm ci

# 3. 编译并运行全量后端测试校验
npm run build
npm test

# 4. 重启服务
sudo systemctl start sms-lab
```

---

## 7. 升级后验收检查清单

```bash
# 1. 验证版本号为 1.4.2 且 4 个运营商挡板均在线
curl -s http://127.0.0.1:3100/api/health
# 预期: "ok":true, "version":"1.4.2", mockGateways 中 4 个端口 running:true

# 2. 验证挡板监控遥测与默认 SP 账号已就绪
curl -s http://127.0.0.1:3100/api/stub/telemetry | head -c 300
curl -s http://127.0.0.1:3100/api/stub/accounts

# 3. 验证新版 Prometheus 指标（含 sms_lab_stub_*）
curl -sf http://127.0.0.1:3100/metrics | grep sms_lab_stub_

# 4. 验证既有通道与历史压测报告完整保留
curl -s http://127.0.0.1:3100/api/channels | head -c 200
curl -s http://127.0.0.1:3100/api/load-tests | head -c 200
```

浏览器刷新控制台（建议 `Ctrl+F5` 强制清除旧版静态缓存），验证：
- 白色主题与暗黑主题切换正常，各页面监控框配色与主题一致；
- 监控大盘、运营商挡板监控面板与历史报告详情页均出现 `1m / 5m / 15m / 30m / 1h` 采样窗口切换栏且点选流畅；
- 进入 **「运营商挡板」** 页，总监控面板及移动/联通/电信三网监控面板均可正常展示实时曲线。

---

## 8. 异常回滚 SOP

如升级后出现网络策略不匹配或任何预期外异常，可按以下 4 步秒级回滚至上一稳定版本（如 `v1.3.1`）：

1. 停止 `v1.4.2` 服务进程（`sudo systemctl stop sms-lab`、`./stop.sh` 或 `docker compose down`）。
2. 将 `backend/data/sms-lab.db`、`-wal`、`-shm` 移走，并把第 3 节备份的 `backup-pre-v1.4.2-*.db` 还原为 `backend/data/sms-lab.db`。
3. 切回上一版本发布目录（或 `git checkout v1.3.1 && npm run build`）。
4. 重新启动服务并访问 `GET /api/health` 确认版本号与挡板在线状态恢复正常。

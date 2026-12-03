# SMS-Lab 升级指南 (`v1.0.0 ~ v1.2.0` → `v1.3.0`)

本文档面向已部署旧版本（`v1.0.0`、`v1.1.0`、`v1.2.0`）的平台管理员与运维人员，说明如何安全平滑地升级至 **`v1.3.0`**，涵盖变更评估、数据库自动迁移、离线包/源码/Docker 升级步骤、验收清单与秒级回滚预案。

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

`v1.3.0` 对历史通道、自定义场景模板、压测方案与历史报告保持 **100% 向下兼容**，以下是升级至 `v1.3.0` 需重点了解的新能力与自动迁移项：

| 变更项 | 旧版行为 (`v1.0.0` ~ `v1.2.0`) | `v1.3.0` 行为 | 运维建议 |
| :--- | :--- | :--- | :--- |
| **通道启停、独立连接数与 200 上限** | 通道无独立启停与连接数，压测每通道上限 `32` | 新增通道 `enabled` / `connections (1-200)` 自动迁移，压测每通道上限提升至 **`200`**，停用即释放断开全部连接；支持按连接数比例与自定义权重分流 | 升级后存量通道自动迁移为 `connections=2, enabled=true`，零手工修改 |
| **可选口令鉴权 & 操作审计日志** | 无访问认证与操作记录 | 支持设置 `SMS_LAB_AUTH_TOKEN` 保护全量 API/WS；自动记录 `bind-host`、通道启停、规则创建到 `audit_logs` | 生产公网/共享测试机建议配置 `SMS_LAB_AUTH_TOKEN` |
| **SQLite 自动清理与 TCP KeepAlive** | 无历史记录上限淘汰，未开启 KeepAlive | 默认按 `SMS_LAB_MAX_RUNS=200` 自动淘汰旧报告与快照并压缩 WAL；全协议开启 `TCP KeepAlive (30s)` | 长期常驻压测无需手动定期删库 |
| **Worker 挡板隔离默认开关** | `v1.2.0` 起默认开启 | 保持 **默认开启 (`true`)** | 仅调试单线程内存态时传 `SMS_LAB_STUB_WORKERS=0` 或 `--no-stub-workers` |

---

## 2. 数据库自动迁移清单

服务首次以 `v1.3.0` 启动时，会自动对既有 `backend/data/sms-lab.db` 执行幂等迁移，**不会丢失任何旧数据**：

1. **既有表结构增量补列**：自动确保 `channels`（含 `auto_prefix_86`、`ext_code`、`connections DEFAULT 2`、`enabled DEFAULT 1`）、`test_runs`（含 `failed_samples_json`）、`test_plans` 完整存在。
2. **自动新建挡板与审计持久化表**：
   - `stub_instances` / `stub_accounts` / `stub_rules`：持久化运营商挡板配置、SP 账号与规则引擎。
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
     await backup(db, 'backend/data/backup-pre-v1.1.0-' + new Date().toISOString().slice(0,10) + '.db');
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
tar -xzf sms-lab-v1.3.0.tar.gz -C /opt
chmod +x /opt/sms-lab-v1.3.0/start.sh /opt/sms-lab-v1.3.0/start-high-perf.sh

# 3. 优雅停止旧版服务（等待 SQLite WAL 刷新与连接关闭）
sudo systemctl stop sms-lab

# 4. 复制历史数据目录到新版（若数据库已外置至独立 SMS_LAB_DB_PATH 可跳过）
mkdir -p /opt/sms-lab-v1.3.0/backend/data
cp -a /opt/sms-lab-v1.2.0/backend/data/sms-lab.db* /opt/sms-lab-v1.3.0/backend/data/

# 5. 更新软链接或 systemd WorkingDirectory/ExecStart 指向 /opt/sms-lab-v1.3.0
sudo systemctl daemon-reload
sudo systemctl start sms-lab
```

### Windows 服务器

1. 校验哈希：`Get-FileHash sms-lab-v1.3.0.zip -Algorithm SHA256` 并对照 `SHA256SUMS.txt`。
2. 停止旧版进程（`pm2 stop sms-lab` / `nssm stop sms-lab` 或 `Ctrl+C` 优雅退出）。
3. 解压 `sms-lab-v1.3.0.zip` 至新目录（如 `C:\opt\sms-lab-v1.3.0\`），将旧版 `backend\data\sms-lab.db*` 复制至新版 `backend\data\`。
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

# 2. 拉取 v1.3.0 代码并安装依赖
cd /opt/sms-lab
git fetch --tags
git checkout v1.3.0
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
# 1. 验证版本号为 1.3.0 且 4 个运营商挡板均在线
curl -s http://127.0.0.1:3100/api/health
# 预期: "ok":true, "version":"1.3.0", mockGateways 中 4 个端口 running:true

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
- 进入 **「运营商挡板」** 页，总监控面板及移动/联通/电信三网监控面板均可正常展示实时曲线。

---

## 8. 异常回滚 SOP

如升级后出现网络策略不匹配或任何预期外异常，可按以下 4 步秒级回滚至 `v1.0.0`：

1. 停止 `v1.1.0` 服务进程（发送 `SIGTERM` 或执行 `docker compose down`）。
2. 将 `backend/data/sms-lab.db`、`-wal`、`-shm` 移走，并把第 3 节备份的 `backup-pre-v1.1.0-*.db` 还原为 `backend/data/sms-lab.db`。
3. 切回 `v1.0.0` 发布目录（或 `git checkout v1.0.0 && npm run build`）。
4. 重新启动服务并访问 `GET /api/health` 确认 `"version": "1.0.0"` 恢复正常。

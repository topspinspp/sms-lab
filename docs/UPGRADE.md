# SMS-Lab 升级指南 (`v1.0.0` → `v1.1.0`)

本文档面向已部署旧版本（`v1.0.0` 及早期版本）的平台管理员与运维人员，说明如何安全平滑地升级至 **`v1.1.0`**，涵盖变更评估、数据库自动迁移、离线包/源码/Docker 升级步骤、验收清单与秒级回滚预案。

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

`v1.1.0` 对历史通道、自定义场景模板、压测方案与历史报告保持 **100% 向下兼容**，但有以下几项默认运行行为变化需在升级前评估：

| 变更项 | `v1.0.0` 行为 | `v1.1.0` 行为 | 运维建议 |
| :--- | :--- | :--- | :--- |
| **内置挡板默认监听地址** | 仅监听 `127.0.0.1` | 默认监听 **`0.0.0.0`**（对外提供三大运营商协议挡板服务：`7890` / `7891` / `8801` / `8890`） | 如仅限本机访问，启动时设置 `SMS_LAB_MOCK_HOST=127.0.0.1` 或在控制台点击「切回本机」，并在防火墙控制来源 IP |
| **SGIP 默认回调目标** | `127.0.0.1:8802` | 默认 `sgipCallbackHost="auto"`（自动回连外部客户端来源 IP） | 本机压测时来源 IP 即 `127.0.0.1`，完全兼容；跨机外部压测端无需手填宿主机 IP |
| **默认 SP 鉴权账号** | 无内置 SP 账号表 | 首次启动自动预置 4 个默认 SP 账号（`100001`/`100002`/`10003`/`100004`，密码 `mock-secret`） | 仅在开启「严格鉴权模式 (`authMode=strict`)」时强制校验；生产外部接入建议修改默认密码并配置 IP 白名单 |
| **Prometheus 指标标签** | `sms_lab_mock_received_total{protocol}` 等 3 项指标仅含 `protocol` | 统一补充 `id` 与 `port` 标签并新增 6 项 `sms_lab_stub_*` 指标 | 若已有 Grafana 面板按 `sms_lab_mock_*` 聚合，请检查是否需要 `sum by (protocol)` 以兼容多端口挡板 |
| **Worker 多核隔离（可选）** | 仅单线程事件循环 | 可通过 `SMS_LAB_STUB_WORKERS=1` 或 `--stub-workers` 启用每实例独立 Worker 线程 | 默认关闭，按需在万级 TPS 纯挡板压测场景下开启 |

---

## 2. 数据库自动迁移清单

服务首次以 `v1.1.0` 启动时，会自动对既有 `backend/data/sms-lab.db` 执行幂等迁移，**不会丢失任何旧数据**：

1. **既有表结构兼容校验**：自动确保 `channels`（含 `auto_prefix_86`、`ext_code`）、`test_runs`（含 `failed_samples_json`）、`test_plans` 完整存在。
2. **自动新建 3 张运营商挡板持久化表**：
   - `stub_instances`：持久化内置与自定义多端口挡板配置（运行时计数器与 `workerIsolated` 标志不落盘污染）。
   - `stub_accounts`：持久化 SP 鉴权账号、IP 白名单、并发连接上限与 SGIP 账号级回调路由，空表时自动写入 4 条默认账号。
   - `stub_rules`：持久化按优先级排序的挡板响应规则引擎配置。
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
tar -xzf sms-lab-v1.1.0.tar.gz -C /opt
chmod +x /opt/sms-lab-v1.1.0/start.sh

# 3. 优雅停止旧版服务（等待 SQLite WAL 刷新与连接关闭）
sudo systemctl stop sms-lab

# 4. 复制历史数据目录到新版（若数据库已外置至独立 SMS_LAB_DB_PATH 可跳过）
mkdir -p /opt/sms-lab-v1.1.0/backend/data
cp -a /opt/sms-lab-v1.0.0/backend/data/sms-lab.db* /opt/sms-lab-v1.1.0/backend/data/

# 5. 更新软链接或 systemd WorkingDirectory/ExecStart 指向 /opt/sms-lab-v1.1.0
sudo systemctl daemon-reload
sudo systemctl start sms-lab
```

### Windows 服务器

1. 校验哈希：`Get-FileHash sms-lab-v1.1.0.zip -Algorithm SHA256` 并对照 `SHA256SUMS.txt`。
2. 停止旧版进程（`pm2 stop sms-lab` / `nssm stop sms-lab` 或 `Ctrl+C` 优雅退出）。
3. 解压 `sms-lab-v1.1.0.zip` 至新目录（如 `C:\opt\sms-lab-v1.1.0\`），将旧版 `backend\data\sms-lab.db*` 复制至新版 `backend\data\`。
4. 启动新版：`.\start.ps1`（如需启用多核挡板隔离，可执行 `.\start.ps1 --stub-workers`）。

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

# 2. 拉取 v1.1.0 代码并安装依赖
cd /opt/sms-lab
git fetch --tags
git checkout v1.1.0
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
# 1. 验证版本号为 1.1.0 且 4 个运营商挡板均在线
curl -s http://127.0.0.1:3100/api/health
# 预期: "ok":true, "version":"1.1.0", mockGateways 中 4 个端口 running:true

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

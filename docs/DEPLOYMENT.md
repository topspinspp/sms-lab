# SMS-Lab 部署文档 (`v1.4.2`)

本文档说明如何在 **离线发布包**、**Windows 服务器**、**Linux (systemd / RHEL 7/8/9)**、**Nginx 反向代理** 以及 **Docker 容器** 环境中构建与部署 SMS-Lab（包含 **全功能多核并行压测模式** 与 **纯运营商挡板 / 多核 Worker 隔离模式**），并给出对接真实三大运营商网关时的网络与防火墙配置规范。

> 若您正在从 `v1.0.0` ~ `v1.4.1` 升级至 `v1.4.2`，请先阅读 [升级指南 (UPGRADE.md)](UPGRADE.md)。

---

## 目录

1. [软硬件与环境要求](#1-软硬件与环境要求)
2. [端口规划与环境变量](#2-端口规划与环境变量)
3. [方案一：离线发布包一键部署（推荐生产交付）](#3-方案一离线发布包一键部署推荐生产交付)
4. [方案二：Windows 服务器源码部署](#4-方案二windows-服务器源码部署)
5. [方案三：Linux (systemd) 源码生产部署](#5-方案三linux-systemd-源码生产部署)
6. [方案四：Nginx 反向代理与 HTTPS/WSS 配置](#6-方案四nginx-反向代理与-httpswss-配置)
7. [方案五：Docker 与 Docker Compose 容器部署](#7-方案五docker-与-docker-compose-容器部署)
8. [对接外部真实运营商网关的网络配置](#8-对接外部真实运营商网关的网络配置)
9. [部署验收检查清单](#9-部署验收检查清单)

---

## 1. 软硬件与环境要求

- **Node.js**：**v22.13+ 或 v24+**（推荐 Node.js v24 LTS）。平台使用 Node 原生内置 `node:sqlite` 模块，**无需 Python / C++ 编译环境（无需 `node-gyp` 或 Visual Studio Build Tools）**。
- **npm**：v10+（仅源码编译安装时使用；离线发布包开箱即用，只需安装 Node.js 运行时即可）。
- **操作系统**：Windows 10 / 11 / Server 2019+、Linux（Ubuntu 22.04+ / RHEL 8+ / Debian 12+ / Alpine 3.19+）、macOS。
- **资源建议**：
  - 常规开发与功能验证：2 vCPU / 2 GB RAM / 1 GB 可用磁盘。
  - 中高并发压测（1,000 ~ 5,000+ TPS）：4+ vCPU / 4+ GB RAM / SSD 磁盘。

---

## 2. 端口规划与环境变量

### 2.1 默认端口清单

| 端口 | 协议 | 默认绑定地址 | 用途说明 |
| :--- | :--- | :--- | :--- |
| **`3100`** | HTTP / WS | `0.0.0.0` | Web 控制台、REST API (`/api/*`)、WebSocket (`/ws`)、Prometheus 指标 (`/metrics`) |
| **`7890`** | TCP | `0.0.0.0` | 内置 **中国移动 CMPP 2.0** 运营商挡板（ISMG） |
| **`7891`** | TCP | `0.0.0.0` | 内置 **中国移动 CMPP 3.0** 运营商挡板（ISMG） |
| **`8801`** | TCP | `0.0.0.0` | 内置 **中国联通 SGIP 1.2** 运营商挡板（SMG，反向回执默认 `auto` 自动回连客户端来源 IP） |
| **`8802`** | TCP | 按通道配置 | 压测端 **SGIP 1.2 回调服务器**（按通道配置动态启停，接收 `SGIP_REPORT` / `SGIP_DELIVER`） |
| **`8890`** | TCP | `0.0.0.0` | 内置 **中国电信 SMGP 3.0** 运营商挡板（SMGW） |
| `5173` | HTTP | `localhost` | 仅 `npm run dev` 开发模式下 Vite 前端热更新端口 |

> **安全提示**：自 `v1.1.0` 起，内置四大协议端口默认绑定 `0.0.0.0` 以便局域网/测试网内其他压测客户端（JMeter / Java / Go SDK）开箱直连。请务必在防火墙限制仅允许内网测试网段访问，或在控制台开启 **「严格鉴权模式」+ SP IP 白名单**；若只需本机回环压测，设置 `SMS_LAB_MOCK_HOST=127.0.0.1` 或在「运营商挡板」页点击「切回本机」即可。

### 2.2 环境变量与命令行参数

| 变量名 / 参数 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3100` | Web API、WebSocket、`/metrics` 与静态控制台监听端口 |
| `SMS_LAB_DB_PATH` | `<工作目录>/backend/data/sms-lab.db` | SQLite 数据库文件路径；设为 `:memory:` 时使用纯内存模式（重启不保留数据） |
| `SMS_LAB_MOCK_HOST` | `0.0.0.0` | 覆盖全部运营商挡板默认监听网卡地址（如设为 `127.0.0.1` 仅限本机） |
| `SMS_LAB_MODE` / `--stub-only` | `full` | 设为 `stub` 或传入 `--stub-only` 以纯运营商挡板模式运行（`/api/health` 返回 `"mode":"stub"`） |
| `SMS_LAB_STUB_WORKERS` / `--no-stub-workers` | `1`（默认开启） | 自 `v1.2.0` 起默认开启每实例独立 `worker_threads` 线程隔离以充分发挥多核 CPU；如需回退单进程模式，设置 `SMS_LAB_STUB_WORKERS=0` 或传入 `--no-stub-workers` |
| `SMS_LAB_AUTH_TOKEN` | 空（默认关闭） | 可选管理台访问口令。配置后所有受控 REST API（除 `/api/health`、`/api/auth/status`）、`/metrics` 与 WebSocket `/ws` 均要求 Bearer Token / `?token=` 校验，前端自动弹出解锁浮窗 |
| `SMS_LAB_METRICS_PUBLIC` | `0`（受口令保护） | 设为 `1` 时，即使配置了 `SMS_LAB_AUTH_TOKEN` 也允许无认证抓取 `/metrics`（适用于仅在内网通过防火墙隔离 Prometheus 的场景） |
| `SMS_LAB_TRUST_PROXY` | `0`（仅信直连 IP） | 设为 `1` 时，审计日志记录来源 IP 会信任反向代理传入的 `X-Forwarded-For` 首跳地址（仅在置于可信 Nginx/LB 之后时开启） |
| `SMS_LAB_TELEMETRY_WINDOW_SEC` | `3600`（1 小时） | 运营商挡板遥测环形缓冲区保留秒数（范围 `120..86400`，默认保留 1 小时，支持前端 `1m/5m/15m/30m/1h` 点选） |
| `SMS_LAB_MAX_RUNS` | `200` | SQLite 历史压测任务保留上限。任务终态落库时在事务内自动淘汰超出上限的非活跃旧记录及秒级快照，并执行非阻塞 `wal_checkpoint(PASSIVE)` |

---

## 3. 方案一：离线发布包一键部署（推荐生产交付）

发布包中已预编译 `shared/dist`、`backend/dist`、`frontend/dist` 与全部精简生产运行时依赖（不含开发依赖），**目标服务器无需联网执行 `npm install`**。

### 3.1 打包生成发布包（在构建机执行）

```bash
# 全量构建 + 运行全量后端测试 + 生成 release/sms-lab-v1.4.2.tar.gz、.zip 及 SHA256SUMS.txt
npm run release
```

### 3.2 Linux 离线解压启动（后台守护 & systemd 服务）

`start.sh` 在 SSH / 交互终端下**默认以脱离控制终端的后台守护模式启动**（`nohup` + `detached/setsid` + 忽略 `SIGHUP` + 标准流重定向至 `logs/sms-lab.log` + PID 写入 `run/sms-lab.pid` + 启动健康探活），**关闭 SSH 客户端窗口后服务持续运行不中断**；在 `systemd` / Docker 环境或显式传入 `--foreground` (`-f`) 时自动切换为前台 `exec` 模式。

```bash
# 1. 校验压缩包 SHA-256
sha256sum -c SHA256SUMS.txt

# 2. 解压至部署目录并授予脚本可执行权限
tar -xzf sms-lab-v1.4.2.tar.gz -C /opt
cd /opt/sms-lab-v1.4.2
chmod +x start.sh start-high-perf.sh stop.sh restart.sh status.sh install-service.sh

# 3. 后台守护启动（关闭 SSH 会话服务不会停掉；默认开启 SMS_LAB_STUB_WORKERS=1）
PORT=3100 ./start.sh
# 或使用高性能入口 / 纯挡板模式 / 显式前台调试
PORT=3100 ./start-high-perf.sh
./start.sh --stub-only
./start.sh --foreground

# 4. 日常运维管理
./status.sh          # 查看 PID、端口、健康状态与日志路径
./restart.sh         # 优雅停机后重新拉起
./stop.sh            # 发送 SIGTERM 优雅停机（自动归档挡板数据并刷盘 SQLite WAL）
tail -f logs/sms-lab.log
```

> **生产服务器强烈推荐（免疫 `systemd-logind` `KillUserProcesses=yes` 与开机自启）**：
> 若线上 Linux 主机在 `/etc/systemd/logind.conf` 中启用了 `KillUserProcesses=yes`，退出 SSH 时 `systemd-logind` 可能会清理该用户会话下的所有后台进程。离线包内置了一键系统服务安装脚本，直接注册为标准 `systemd` 服务即可彻底免疫并实现开机自启与崩溃自动拉起：
> ```bash
> sudo PORT=3100 ./install-service.sh
> # 查看状态与日志
> sudo systemctl status sms-lab
> sudo journalctl -u sms-lab -f
> # 如需卸载服务
> sudo ./install-service.sh --uninstall
> ```

### 3.3 Windows 离线解压启动

1. 验证哈希：`Get-FileHash sms-lab-v1.4.2.zip -Algorithm SHA256` 并对照 `SHA256SUMS.txt`。
2. 解压 `sms-lab-v1.4.2.zip` 至如 `C:\opt\sms-lab-v1.4.2\`。
3. 双击 **`start.bat`**，或在 PowerShell 中运行 **`.\start.ps1`**（支持透传参数如 `.\start.ps1 --stub-only` 或 `--no-stub-workers`）即可在 `http://127.0.0.1:3100` 启动服务。

---

## 4. 方案二：Windows 服务器源码部署

### 4.1 构建与启动

```powershell
cd C:\opt\sms-lab
npm install
npm test
npm run build
$env:PORT = "3100"
npm start
```

### 4.2 Windows 防火墙放行

```powershell
# 放行 Web 控制台端口（建议限定内网网段）
New-NetFirewallRule -DisplayName "SMS-Lab Web Console" -Direction Inbound -Protocol TCP -LocalPort 3100 -Action Allow

# 对接外部真实联通网关时，放行 SGIP 回调端口并限定源 IP
New-NetFirewallRule -DisplayName "SMS-Lab SGIP Callback" -Direction Inbound -Protocol TCP -LocalPort 8802 -RemoteAddress <联通网关IP> -Action Allow
```

### 4.3 后台常驻运行（PM2 或 NSSM）

```powershell
# 方式 A：PM2
npm install -g pm2
pm2 start backend/dist/index.js --name sms-lab --cwd C:\opt\sms-lab
pm2 save
```

> **方式 B：NSSM 服务**：下载 `nssm.exe`，`nssm install sms-lab`，将 `Path` 指向 `node.exe`，`Startup directory` 设为项目（或解压）根目录，`Arguments` 填 `backend/dist/index.js`，随后执行 `nssm start sms-lab`。

---

## 5. 方案三：Linux (systemd) 源码生产部署

```bash
# 1. 部署并编译测试
cd /opt/sms-lab
npm ci
npm run build
npm test

# 2. 创建低权限专用账户
sudo useradd -r -s /usr/sbin/nologin smslab || true
sudo mkdir -p /opt/sms-lab/backend/data
sudo chown -R smslab:smslab /opt/sms-lab
```

创建 `/etc/systemd/system/sms-lab.service`：

```ini
[Unit]
Description=SMS-Lab China 3-Carrier SMS Protocol Load Testing Platform
After=network.target

[Service]
Type=simple
User=smslab
Group=smslab
WorkingDirectory=/opt/sms-lab
Environment=NODE_ENV=production
Environment=PORT=3100
Environment=SMS_LAB_DB_PATH=/opt/sms-lab/backend/data/sms-lab.db
ExecStart=/usr/bin/node /opt/sms-lab/backend/dist/index.js
Restart=always
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=20
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

> 说明：服务内置 `SIGINT` / `SIGTERM` 优雅停机处理，收到停止信号后会自动停压、关闭 Mock 网关、刷新 SQLite WAL 并退出。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sms-lab
sudo systemctl status sms-lab
```

---

## 6. 方案四：Nginx 反向代理与 HTTPS/WSS 配置

SMS-Lab 的监控大盘、报文流和 Mock MT/MO 收件箱依赖 `/ws` WebSocket 长连接，通过 Nginx 暴露服务时**必须配置 WebSocket Upgrade 头**并建议启用访问控制：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name sms-lab.example.com;

    ssl_certificate     /etc/nginx/ssl/sms-lab.crt;
    ssl_certificate_key /etc/nginx/ssl/sms-lab.key;

    # 建议限制管理网段或开启 Basic Auth
    # allow 10.0.0.0/8;
    # allow 192.168.0.0/16;
    # deny all;
    # auth_basic "SMS-Lab Restricted";
    # auth_basic_user_file /etc/nginx/.htpasswd;

    client_max_body_size 5m;

    location /ws {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

> 如需由 Prometheus Server 跨机采集指标，确保 `/metrics` 端点可由内网 Prometheus 实例访问（建议在 Nginx 上仅对监控网段放行 `location = /metrics`）；若已配置 `SMS_LAB_AUTH_TOKEN`，请在 Prometheus `scrape_configs` 中配置 `authorization.credentials` 或显式设置 `SMS_LAB_METRICS_PUBLIC=1`。若希望审计日志记录客户端真实 IP，可在 Nginx 后端进程中开启 `SMS_LAB_TRUST_PROXY=1`。

---

## 7. 方案五：Docker 与 Docker Compose 容器部署

项目根目录已内置生产就绪的 [Dockerfile](../Dockerfile)、[docker-compose.yml](../docker-compose.yml) 与 [.dockerignore](../.dockerignore)，镜像已包含多阶段编译、生产精简依赖、`/api/health` 健康检查探针，并默认暴露 `3100`（控制台）及 `7890 / 7891 / 8801 / 8802 / 8890`（四大运营商协议挡板端口，`SMS_LAB_MOCK_HOST=0.0.0.0`）。

```bash
# 1. 构建并后台启动容器（SQLite 数据持久化至宿主机 ./data 目录）
docker compose up -d --build

# 2. 查看健康状态与日志
docker compose ps
docker compose logs -f sms-lab
```

### 7.1 纯运营商挡板与多核 Worker 隔离模式

如果将服务独立部署为纯运营商挡板机（供跨机 JMeter / Java / Go SDK 等外部压测端接入，支撑数万 TPS 压测），建议同时开启 `stub` 模式与 **Worker 线程隔离模式**：

```bash
SMS_LAB_MODE=stub SMS_LAB_STUB_WORKERS=1 SMS_LAB_MOCK_HOST=0.0.0.0 node backend/dist/index.js
# 或
node backend/dist/index.js --stub-only --stub-workers
```

---

## 8. 对接外部真实运营商网关的网络配置

1. **CMPP 2.0 / CMPP 3.0 / SMGP 3.0（单向长连接复用）**：
   - 状态报告与上行短信直接复用压测端主动建立的 TCP 长连接回推。
   - 仅需放行本机出站访问网关 `IP:Port`，且本机出口 IP 已加入运营商网关白名单。
2. **SGIP 1.2（双向 TCP 连接 — 关键注意）**：
   - 下行：压测端主动连接联通网关 `IP:Port` 发送 `SGIP_BIND(1)` 与 `SGIP_SUBMIT`。
   - 回执/上行：联通网关主动向通道配置中的 `sgipCallbackHost:sgipCallbackPort`（默认 `8802`）发起反向 TCP 连接，发送 `SGIP_BIND(2)` 及 `SGIP_REPORT` / `SGIP_DELIVER`。
   - 对接外部真实网关时，请将 `sgipCallbackHost` 设为 `0.0.0.0`（监听全网卡）或本机可达内网 IP，确保 NAT/防火墙放行联通网关 IP 入站访问该端口；若仅测 Submit 不收回调，可将 `sgipCallbackPort` 设为 `0`。
3. **号码规范化与扩展码**：
   - 联通 SGIP 等部分真实网关要求被叫号码带 `86` 前缀，可在通道配置勾选 **「被叫号码自动补全 86 前缀 (`autoPrefix86`)」**；需测试子端口时填写 **「扩展码后缀 (`extCode`)」**。

---

## 9. 部署验收检查清单

```bash
# 1. 健康探针与版本核验
curl -s http://127.0.0.1:3100/api/health
# 预期返回: {"ok":true,"version":"1.4.2","mode":"full",...,"mockGateways":[{"id":"mock-cmpp2","protocol":"cmpp2","running":true,"host":"0.0.0.0","port":7890},...]}

# 2. 验证挡板监控遥测与 Prometheus 指标端点
curl -sf http://127.0.0.1:3100/api/stub/telemetry | head -c 240
curl -sf http://127.0.0.1:3100/metrics | grep sms_lab_stub_ | head -n 10

# 3. 验证前端静态页面加载
curl -I http://127.0.0.1:3100/

# 4. 验证编解码预览与商业计费条数计算
curl -s -X POST http://127.0.0.1:3100/api/codec/preview \
  -H "Content-Type: application/json" \
  -d '{"content":"部署自检👨‍👩‍👧‍👦𠮷","encodingMode":"auto","udhMode":"6byte"}'
```

最后打开浏览器访问控制台，进入 **「场景实验室」**，对内置 4 个通道逐一点击 **「一键全场景合规验收」**，确认全场景模板均返回 `PASS`，即表示平台可正式投入使用。

---

## 10. Linux RHEL 7 / 8 / 9 兼容性与 30,000+ PDU/s 高并发部署指南

SMS-Lab 后端仅依赖纯 JavaScript 运行时依赖（`express` / `ws` / `zod` / `iconv-lite`）以及 Node.js 原生内置模块（`node:sqlite` / `node:worker_threads` / `node:net`），**零原生 C++ Addon 编译依赖**，但不同 RHEL 大版本的 `glibc` 版本对 Node.js 22.13+/24+ 运行方式有明确差异：

### 10.1 RHEL 7 / 8 / 9 兼容矩阵

| 操作系统 | 系统 `glibc` | 推荐运行方式 | 注意事项 |
| :--- | :--- | :--- | :--- |
| **RHEL 9 / Rocky 9 / Alma 9** | `glibc 2.34` | 直接运行官方 Node.js 22.13+ / 24+ 或 Podman/Docker | 原生完美支持 `start-high-perf.sh` 与离线压缩包 |
| **RHEL 8 / Rocky 8 / CentOS Stream 8** | `glibc 2.28` | 直接运行官方 Node.js 22.13+ / 24+ 或 Podman/Docker | 满足官方 Node.js 22+/24+ 最低 `glibc 2.28` 要求 |
| **RHEL 7 / CentOS 7** | `glibc 2.17` | **首选 Docker 容器 (`--network host`)**；无容器环境使用 Node 22 `linux-x64-glibc-217` 社区构建 | 官方 Node 22+ 二进制会报 `GLIBC_2.28 not found`；Docker 镜像内自带独立 glibc，可直接在 RHEL 7 (Kernel 3.10+) 无痛运行 |

> **RHEL 7 容器化高并发启动示例（推荐 `--network host` 避免 NAT 损耗）**：
> ```bash
> docker run -d --name sms-lab --restart unless-stopped \
>   --network host \
>   --ulimit nofile=65535:65535 \
>   -e SMS_LAB_STUB_WORKERS=1 \
>   -e SMS_LAB_DB_PATH=/app/backend/data/sms-lab.db \
>   -v /opt/sms-lab/data:/app/backend/data \
>   sms-lab:latest
> ```
> **RHEL 7 非容器宿主机方案**：从 `https://unofficial-builds.nodejs.org/download/release/` 下载 `node-v22.x.x-linux-x64-glibc-217.tar.xz` 解压加入 `PATH`，即可直接执行 `./start-high-perf.sh`。

### 10.2 RHEL 7 / 8 / 9 防火墙 (`firewalld`) 与 SELinux

```bash
# 1. 放行控制台与四大运营商协议端口（含 SGIP 反向回调端口 8802）
sudo firewall-cmd --permanent --add-port=3100/tcp
sudo firewall-cmd --permanent --add-port=7890-7891/tcp
sudo firewall-cmd --permanent --add-port=8801-8802/tcp
sudo firewall-cmd --permanent --add-port=8890/tcp
sudo firewall-cmd --reload

# 2. 若通过 Nginx 反向代理且启用了 SELinux Enforcing，放行 httpd 转发本地端口
sudo setsebool -P httpd_can_network_connect 1
```

### 10.3 30,000+ PDU/s 系统内核与 `systemd` 调优

```bash
# /etc/sysctl.d/99-sms-lab.conf
net.core.somaxconn = 4096
net.core.netdev_max_backlog = 16384
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.ipv4.tcp_max_syn_backlog = 8192
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_local_port_range = 10240 65000
```

执行 `sudo sysctl --system` 生效，并在 `systemd` 服务单元的 `[Service]` 中确保配置：

```ini
LimitNOFILE=65535
Environment=SMS_LAB_STUB_WORKERS=1
```

在 Web 控制台 **「压测编排」** 中开启 **「关闭抓包 (高速)」**（或按比例抽样 `1/1000`），将 **「发压多核并行引擎」** 设为 `自动` 或 `4~8 核并行 Worker`，每通道连接数设为 `4~8`、滑动窗口设为 `256~512`，同时在 **「运营商挡板」** 开启 **「一键高速挡板模式」** 并将模拟延迟设为 `0ms`，即可稳定冲击 **30,000+ PDU/s**。

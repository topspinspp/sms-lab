# SMS-Lab 部署文档 (`v1.0.0`)

本文档说明如何在 **离线发布包**、**Windows 服务器**、**Linux (systemd)**、**Nginx 反向代理** 以及 **Docker 容器** 环境中构建与部署 SMS-Lab，并给出对接真实三大运营商网关时的网络与防火墙配置规范。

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
| **`7890`** | TCP | `127.0.0.1` | 内置 **中国移动 CMPP 2.0** Mock 网关（ISMG） |
| **`7891`** | TCP | `127.0.0.1` | 内置 **中国移动 CMPP 3.0** Mock 网关（ISMG） |
| **`8801`** | TCP | `127.0.0.1` | 内置 **中国联通 SGIP 1.2** Mock 网关（SMG） |
| **`8802`** | TCP | `127.0.0.1` | 压测端 **SGIP 1.2 回调服务器**（按通道配置动态启停，接收 `SGIP_REPORT` / `SGIP_DELIVER`） |
| **`8890`** | TCP | `127.0.0.1` | 内置 **中国电信 SMGP 3.0** Mock 网关（SMGW） |
| `5173` | HTTP | `localhost` | 仅 `npm run dev` 开发模式下 Vite 前端热更新端口 |

> **安全提示**：内置 Mock 网关默认仅监听 `127.0.0.1` 回环地址，避免暴露到公网；对外仅需开放 `3100`（建议配合内网隔离或 Nginx IP 白名单 / Basic Auth）。

### 2.2 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` | `3100` | Web API、WebSocket、`/metrics` 与静态控制台监听端口 |
| `SMS_LAB_DB_PATH` | `<工作目录>/backend/data/sms-lab.db` | SQLite 数据库文件路径；设为 `:memory:` 时使用纯内存模式（重启不保留数据） |

---

## 3. 方案一：离线发布包一键部署（推荐生产交付）

发布包中已预编译 `shared/dist`、`backend/dist`、`frontend/dist` 与全部精简生产运行时依赖（不含开发依赖），**目标服务器无需联网执行 `npm install`**。

### 3.1 打包生成发布包（在构建机执行）

```bash
# 全量构建 + 运行全量 6 套测试 + 生成 release/sms-lab-v1.0.0.tar.gz、.zip 及 SHA256SUMS.txt
npm run release
```

### 3.2 Linux 离线解压启动

```bash
# 1. 校验压缩包 SHA-256
sha256sum -c SHA256SUMS.txt

# 2. 解压至部署目录并赋权执行
tar -xzf sms-lab-v1.0.0.tar.gz -C /opt
cd /opt/sms-lab-v1.0.0
chmod +x start.sh

# 3. 启动（可通过环境变量指定端口或数据库位置）
PORT=3100 ./start.sh
```

### 3.3 Windows 离线解压启动

1. 验证哈希：`Get-FileHash sms-lab-v1.0.0.zip -Algorithm SHA256` 并对照 `SHA256SUMS.txt`。
2. 解压 `sms-lab-v1.0.0.zip` 至如 `C:\opt\sms-lab-v1.0.0\`。
3. 双击 **`start.bat`**，或在 PowerShell 中运行 **`.\start.ps1`** 即可在 `http://127.0.0.1:3100` 启动服务。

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

> 如需由 Prometheus Server 跨机采集指标，确保 `/metrics` 端点可由内网 Prometheus 实例访问（建议在 Nginx 上仅对监控网段放行 `location = /metrics`）。

---

## 7. 方案五：Docker 与 Docker Compose 容器部署

项目根目录已内置生产就绪的 [Dockerfile](file:///c:/Users/lenovo/Documents/sms-lab/Dockerfile)、[docker-compose.yml](file:///c:/Users/lenovo/Documents/sms-lab/docker-compose.yml) 与 [.dockerignore](file:///c:/Users/lenovo/Documents/sms-lab/.dockerignore)，镜像已包含多阶段编译、生产精简依赖与 `/api/health` 健康检查探针。

```bash
# 1. 构建并后台启动容器（SQLite 数据持久化至宿主机 ./data 目录）
docker compose up -d --build

# 2. 查看健康状态与日志
docker compose ps
docker compose logs -f sms-lab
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
# 预期返回: {"ok":true,"version":"1.0.0",...,"mockGateways":[{"protocol":"cmpp2","running":true,"port":7890},...]}

# 2. 验证 Prometheus 指标端点
curl -sf http://127.0.0.1:3100/metrics | head -n 10

# 3. 验证前端静态页面加载
curl -I http://127.0.0.1:3100/

# 4. 验证编解码预览与商业计费条数计算
curl -s -X POST http://127.0.0.1:3100/api/codec/preview \
  -H "Content-Type: application/json" \
  -d '{"content":"部署自检👨‍👩‍👧‍👦𠮷","encodingMode":"auto","udhMode":"6byte"}'
```

最后打开浏览器访问控制台，进入 **「场景实验室」**，对内置 4 个通道逐一点击 **「一键全场景合规验收」**，确认全场景模板均返回 `PASS`，即表示平台可正式投入使用。

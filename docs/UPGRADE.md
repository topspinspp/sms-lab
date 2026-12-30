# SMS-Lab v1.9.0 升级与回滚

适用于从 v1.8.0 升级到 v1.9.0。早期版本请先用隔离的数据库副本演练。升级会重启服务，现场应预留验证和回滚时间。值班人员负责停压、备份和恢复，业务测试人员负责确认目标、核对回执和历史数据。

## v1.8.0 → v1.9.0

首次启动自动创建回执增量汇总、查询索引和可靠推送任务表。保留旧 JSON 波形读取能力，新快照改为压缩存储。已存在的通道策略、去重键及首次计费规则不变，无需重新导入清单或重推存量回执。

**回退必须使用升级前备份。** 旧版无法读取新增压缩快照，也不会维护新汇总。切回时先冻结新增业务，保存新版库、推送任务和切换期间的外部提交与回执清单，按消息 ID 和号码核对差额，避免把已接收的推送再次投递。不要把新版库直接交给旧程序。

升级前暂停上游流量并排空旧版内存推送与拉取队列。先在无外网访问、端口独立的副本演练，避免常驻通道连接真实网关。首次启用时沿用标准模式，可靠推送和分级清理保持关闭。核对「系统性能」、历史波形、待确认队列、通道计费和监控读写指标后再恢复接入。

1. 记录当前版本、通道数量、历史任务数、唯一回执、冲突、重复、待确认和计费。先保存未完成的方案与表单。按下文停压、备份，并在新目录解压程序。
2. 使用原配置及数据目录启动。核对探针、挡板、通道常驻状态和历史报告。对同一任务进行前后对账，区分切换期间新到回执。核对首屏八个入口及 `/#receipts`、`/#mock/instances`、`/#mock/messages` 的刷新与后退。
3. 原 `/#reports` 仍可进入收件箱，原 `/#mock` 打开实时监控。依赖旧页面结构的浏览器脚本需先切到「挡板实例」或「短信收发」。API 客户端无需变更。
4. 回滚前停止新实例并另存切换后数据，再恢复原程序、对应配置和备份。切勿让两个版本并发写同一库。回滚后核对静态资源与探针版本，按下文处理备份点以后的新增记录。

从 v1.7.0 跨级升级时还应核对新增的回执中心和挡板子页入口。回执中心与原收件箱使用同一套记录。

## 从 v1.6.0 或更早版本跨级升级

暂停网关重推、停压并备份旧库，在新目录首次启动。系统自动补列并建立变更轨迹表。按任务和业务分类核对迁移前后的统计，原重复次数应等于新重复次数加上拆出的已知冲突次数。当前状态、唯一数与计费保持不变。迁移不会重放历史报告。按[部署检查表](DEPLOYMENT.md#回执策略上线检查)验收，再恢复推送。

- 从 v1.6.0 以前的版本升级时，首次启动自动创建 `delivery_receipts` 表、按任务及消息查询的索引和清理触发器。无需手工执行 SQL。已有任务保留原汇总，新建且开启追踪的任务才会自动登记受理的逐条索引。旧版有原始清单时按[用户手册第 6.3 节](USER_MANUAL.md#63-状态报告收件箱)补关联。不要直接修改历史汇总 JSON。
- 如使用过早期 HTTP 接口测试版本，核查推送应答。Plain 状态报告要求 HTTP 200 且响应正文首字节是 ASCII `0`。旧的 `SUCCESS` 会被判失败。检查 Techown 的 `dc=8` 推送正文，确保是 UTF-16BE 十六进制。拉取解码选项不会覆盖此规则。
- 升级至支持覆盖策略的版本前，请备份 SQLite。未配置策略的已有通道与新通道均默认采用最新状态并启用报告时间排序。如需维持旧行为，请在恢复推送前选「首次状态为准」。升级保留当前状态和原有费用，旧版已知冲突从重复次数中分离。旧版没有保存的重推报文无法恢复。后续重推会新增轨迹，注意磁盘空间。回滚请恢复升级前备份。
- 送达率按送达数除以唯一回执数计算，重复推送单独统计。回执补记会更新历史汇总和后续导出，保留原始时序、延迟、SLA 与已发通知。CSV 汇总末尾增加回执字段，按列名读取。清理历史任务前确认不再等待网关重推。
- 上线验证时先查 `GET /api/receipts?limit=1`。首次空库应返回 200 和空列表，启用认证但未提供令牌时应为 401。选择测试任务验证同一条报告推送两次只计一次送达。若需回滚，先暂停上游重推，另存当前库和补记后的报告，再恢复旧程序与同一时间点的旧库。备份点之后的记录需在再次升级后通过清单与上游重放恢复。

## 1. 决定能否升级

1. 记录旧版本号、服务账号、启动方式、实际工作目录、Node.js 版本、端口、代理规则、挂载卷和环境文件位置。使用 `GET /api/health` 确认版本和各挡板状态。
2. 记录实际的 `SMS_LAB_DB_PATH`。留空时默认相对工作目录使用 `backend/data/sms-lab.db`。Compose 的默认宿主机路径是 `./data/sms-lab.db`。内存模式重启后不能恢复历史。
3. 记录通道、方案、模板、SP 账号、留存策略和最新报告的数量或标识，导出必要报告。浏览器中的临时编辑内容无法跨刷新恢复，先保存需要保留的方案和模板。
4. 先停发外部流量、批量上行和自动调度。在监控大盘逐一停止并行任务，等待排空。核实 `runningLoadTest=false`，并确认没有仍在使用的客户会话。通知外部客户端暂停重连。
5. 下载新包和同批 `SHA256SUMS.txt`。执行[部署手册](DEPLOYMENT.md)的校验步骤。若校验失败、备份不完整、目标未确认或回滚介质缺失，暂停切换。

## 2. 本版兼容性

| 对象 | 升级后检查 |
|---|---|
| 数据库 | v1.8.0 到本版沿用 SQLite 文件，新增汇总、索引与可靠推送表。更早版本按需建表、补列。保留迁移前完整备份，避免旧版直接打开已迁移数据库 |
| 早期版本 | 在副本上核对 channels 的 extra_json、keep_connected，test_runs 的失败样本，stub_instances、stub_accounts、stub_rules、stub_telemetry_rollups、stub_inbox_records、stub_mo_records、stub_events、stub_archives、audit_logs 与 kv_settings。保持原运行账号的读写权限 |
| 通道 | 原有凭据继续保留。新建外部通道默认空凭据。改指其他主机或端口的内置通道可能被标记为外部目标。检查旧通道的常驻建连配置 |
| 任务 | 旧任务沿用原有历史指标。异常中断遗留的运行任务会被标为失败。重新压测前核实批量、限速单位、号码池和模板 |
| 接口 | 原有客户端可沿用原请求。新增可选 expectedTargets 校验。号码、CSV、SMPP 批量、告警与导入数据验证趋严，旧脚本收到 400 时先修正输入 |
| 页面 | 升级后重新加载浏览器，保证前后端匹配。检查口令解锁、WebSocket、报告详情、回调和导出。直接调用接口的自动化不经过浏览器确认 |

## 3. 停机和备份

停止实际使用的服务。systemd 用 `sudo systemctl stop sms-lab`，独立守护进程用旧目录的 `./stop.sh`，Compose 用旧项目的 `docker compose stop sms-lab`。Windows 前台用 Ctrl+C，服务部署使用对应服务管理器。确认旧 PID 已退出，避免两个进程打开同一个库并占用同一端口。

在 Linux 上以能读取实际数据目录的账号执行。以下示例要求备份目录独立于数据目录，备份文件名每次唯一。复制整个目录保留可能存在的 WAL 和 SHM，另行备份环境文件和服务定义。

```bash
set -eu
umask 077
DATA=/var/lib/sms-lab
BACKUP=/var/backups/sms-lab/$(date +%Y%m%d-%H%M%S)
test -s "$DATA/sms-lab.db"
mkdir -p "$BACKUP"
cp -a "$DATA" "$BACKUP/data"
test -s "$BACKUP/data/sms-lab.db"
printf '备份目录 %s\n' "$BACKUP"
```

Windows PowerShell 对应示例。先替换实际目录和备份盘符。

```powershell
$ErrorActionPreference = 'Stop'
$data = 'C:\ProgramData\SMS-Lab'
$backup = Join-Path 'D:\SMS-Lab-backups' (Get-Date -Format yyyyMMdd-HHmmss)
if (-not (Test-Path -LiteralPath (Join-Path $data 'sms-lab.db') -PathType Leaf)) { throw '数据库路径有误' }
New-Item -ItemType Directory -Path $backup | Out-Null
Copy-Item -LiteralPath $data -Destination (Join-Path $backup 'data') -Recurse
Get-ChildItem -LiteralPath (Join-Path $backup 'data')
```

按[运维手册](OPERATIONS.md)在副本上执行完整性检查，并在隔离环境验证恢复。数据库可能包含凭据和业务正文，禁止存入代码仓库或发布目录。

## 4. 按原部署方式切换

| 部署方式 | 升级步骤 | 检查位置 |
|---|---|---|
| Linux 离线包 | 将 `sms-lab-ant-edition-v1.9.0.tar.gz` 解压到独立目录并赋予脚本执行权限。保留原目录，加载相同环境并指向已备份的外置库。运行 `./start.sh` | `./status.sh` 和 `logs/sms-lab.log` |
| systemd | 用 `systemctl cat sms-lab` 在受控终端查看路径。将 WorkingDirectory、ExecStart 指向同一新版本，保留 User、Group、环境文件和数据路径。运行 `sudo systemctl daemon-reload`、`sudo systemctl start sms-lab` | `systemctl status sms-lab`，`journalctl -u sms-lab -n 100` |
| Windows | ZIP 解压到新目录。服务管理器同步改启动目录和入口，确认 Node.js 路径与数据目录 ACL。前台用 `.\start.bat` 或 `.\start.ps1` | 管理口健康探针和服务日志 |
| Compose | 在同一项目和同一挂载目录中切换到对应标签的构建文件。记录旧镜像 ID 并保留旧镜像。执行 `docker compose config --quiet` 和 `docker compose up -d --build sms-lab` | `docker compose ps`、`docker compose logs --tail 100 sms-lab` |
| 源码 | 在独立目录执行 `git clone --branch v1.9.0 --single-branch https://github.com/topspinspp/sms-lab.git sms-lab-1.9.0`。进入目录执行 `npm ci`、`npm run build`。在测试机执行 `npx playwright install chromium` 和 `npm run test:all`。由原进程管理器启动新入口 | `backend/dist/index.js` 和 `frontend/dist/index.html` 均来自同次构建 |

如果数据库在旧安装目录内，首次启动前将已停止写入的整个数据目录复制到新目录，或显式指定独立绝对路径。不得把旧库覆盖到一个已经启动的新库上。严禁同时启动 systemd、手工脚本和容器来管理同一服务。

## 5. 验收与回滚

- 健康探针应返回 `ok=true`、`version=1.9.0` 及预期的 mode。逐一核对运行实例及端口。未授权的受控接口应返回 401。
- 核对升级前记录的通道和报告数据。若出现空历史，先检查实际路径、工作目录和挂载。不要向新建空库继续写入。
- 仅选一个真实匹配的本机挡板做单条验证。核对提交成功、送达回执、收件箱、抓包及报告导出。验证结束再逐步恢复外部接入。
- 若启动异常、数据不一致、持续鉴权失败或回调缺失，停止新版并隔离现场目录。保留新版日志、数据库和升级后产生的数据，记录需要补录的时间范围。
- 将升级前备份恢复到**新的空目录**，不混用新旧 WAL/SHM。恢复权限及原配置，切回旧版目录或镜像并指向恢复库。重新加载服务定义并启动旧版。再次检查版本、实例、业务数据及单条验证。确认后恢复调度并记录实际恢复时间。

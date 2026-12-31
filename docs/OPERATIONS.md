# SMS-Lab 运维手册 (`v1.15.0`)

本文档面向平台管理员与测试运维人员，涵盖 SMS-Lab 的多核并发架构与有界资源模型（含 **发压/挡板双侧 Worker 线程隔离**、`DelayWheel` 时间轮与客户端抓包抽样）、Prometheus `/metrics` 监控与日常巡检、SQLite 数据库备份/迁移/容灾恢复、30,000+ PDU/s 高并发调优、安全基线、三大运营商协议错误码及故障排查 SOP。

---

## 登录与报告故障排查

| 现象 | 排查和恢复 | 通过标准 |
| --- | --- | --- |
| 出现访问口令验证 | 核对网址、端口、进程及其启动环境。确认变量或口令文件的来源与读取权限。请勿打印口令或把变量名当作口令。失效时按变更流程轮换，重启后重新登录 | 管理员可读取受控详情，项目成员仅能查看授权任务 |
| 探针正常，页面显示断开 | 匿名健康探针不能证明鉴权成功。先查 REST 的 401 和代理的授权头，再查 `/ws` 升级与连接后的认证。确认代理未将管理路径转发到短信回调端口 | 登录后显示在线，采样持续更新 |
| 刷新后仍是旧界面 | 先保存草稿。检查入口 HTML 缓存与静态资源文件名，核对服务版本。确认新旧资源切换完成后再强制刷新 | 桌面可见「测试交付」，窄屏从当前页名展开 |
| 回收率满分但业务有缺口 | 记录任务 ID 和出具时间。对照提交号码人次、返回标识、去重回执及最终送达，先核查超时或拒绝是否真实受理 | 未返回标识的提交单独列出，未确认受理前不批量补发 |
| 补记后结果变动或导出返回 409 | 复核回执轨迹、覆盖策略、结束快照和当前任务汇总。回到预览，重新核验后导出。旧定稿从历史定稿下载，修订版提高文档版本 | 同次导出的 Word 与 PDF 编号、判定和单位数相同，重复回执不增加费用 |

切换班次时移交任务编号、报告编号、修订原因与签署文件的校验值。报告模板及数值口径见[交付说明](DELIVERY-1.14.md)。样稿用于复核格式，不能充当生产容量基线。

## v1.15.0 交付工作台值守

开班时检查「计划编排」等待和执行中的任务、剩余循环、目标地址与失败策略。交班记录任务 ID、起止时间、已发送数量、最近一次定稿编号和待确认回执。计划有独立通道、复测或重试时，按各次执行累计实际发送量。

| 现象 | 排查顺序 | 恢复确认 |
| --- | --- | --- |
| 升级后编排中止 | 检查是否在重启前已经发出部分短信。按每个阶段的运行 ID 汇总数量和计费单位 | 只补做缺失批次。重启后不会自动续发 |
| 目标变更或容量未确认 | 对照通道更新时间、计划版本、通道占用和每档实际速率。过短时长会放大排空影响 | 重新核实目标、额度与时段，再小流量复测。达到测试上限仅表示下限已验证 |
| 提交成功但回执失败 | 按通道、消息标识和号码查轨迹。核对账号转换规则和原始状态，如已配置的 SF:0122 | 校验预期转换结果、唯一回执、最终送达及单位数。保留状态变化前后的报告 |
| 上行专项无接收 | 检查客户端在线状态、接收账号、任务通道、挡板上行回调和监听端口。状态回调不代替上行回调 | 先验证一条，再看批次去重接收与重复数 |
| 清单导入失败 | 检查 CSV 表头、号码、前导零、重复业务键和请求体大小。按完整记录分批 | 复查已导入、未列入、缺失、差异四类数量。覆盖同键证据前先留原文件 |
| 无资源或网络数据 | 确认采集进程存活、通道正确、服务端接收时间落在任务内。HTTP 主进程以外的请求可能无阶段样本 | 观察两次新采样。连接复用时 DNS、TCP 或 TLS 缺项是正常现象 |
| 下载异常或预览失效 | HTTP 409 表示证据或统计有变化。其他错误查代理、字库、生产依赖和服务日志 | 重做预览并比对编号。调取旧版本使用历史定稿，缺字时复核 Word 字体及原文 |
| 项目成员无法访问 | 查看、分析、采集三种角色分别验证。检查任务的全部通道是否已授权及成员是否已被撤销 | 使用对应角色进行最小操作验证，不能用管理员令牌替代长期采集 |

### 告警、备份和归档

- 「监测告警」的服务端阈值每秒评估运行任务，CPU 条件使用最近 15 秒上报。检查告警和恢复事件，不能只看最新使用率。此功能只记录平台内事件，不会自动向外发送消息。
- 资源样本在后续上报时清理 90 天前的数据。告警保留最近 1000 条。系统性能页浏览器阈值与服务端阈值独立。按项目留存要求另行归档。
- 删除任务会删除其定稿、核验证据、上行批次和网络汇总。先导出签署件及必要证据，在受控目录保存并记录校验值。定稿内容重渲染时文件字节可能不同。定期备份完整 SQLite 数据和配置，勿只备份安装目录。
- 更换采集令牌时先创建新令牌，在受控环境切换并确认新样本，再撤销旧令牌。成员离岗及时撤销。通道版本恢复不包含密码和目标地址，恢复后需重连并验证单发。

## 存储和推送值守

登录「监控大盘 → 系统性能」。记录异常开始时间、任务、通道、写入积压与延迟。页面每 2 秒刷新，进程每秒采样，趋势最长保留本次启动以来的 60 分钟。切换 1、5、15 或 60 分钟窗口，核对任务开始时刻，指标范围仍是全进程。需要跨重启比较时在外部采集 `/metrics`，留意进程重启后累计指标会归零。

| 现象 | 核对与处置 | 恢复判据 |
|---|---|---|
| 写入条数持续积压 | 对照 `sms_lab_storage_queued`、`sms_lab_storage_commit_ms` 和磁盘余量。先降速，再查写入线程、磁盘延迟与其他进程锁库 | 积压和等待时长回落，写入继续增长 |
| 回调返回 503 或过载拒绝 | 查 `sms_lab_storage_failed_total` 和 `sms_lab_storage_rejected_total` 的增量。核对目录权限与磁盘，暂停加压。保留发送方原始回执，恢复后补推回执 | 用一条原回执验证应答和去重。不要重新发送短信 |
| 主线程 P99 持续升高 | 对照 `sms_lab_event_loop_p99_ms`、`sms_lab_process_cpu_percent`、HTTP 等待请求和各 Worker 利用率。区分网络等待与写盘等待 | 逐档恢复流量，同时观察提交 P99 和失败计数 |
| 可靠推送积压 | 核对是否暂停、限速、等待拉取或目标已变更。待拉取记录由对应账号消费。不要擅自把旧消息改投新地址 | 已验证接收方幂等，队列恢复消化，接收端记录一致 |

### 可靠推送故障处理

1. 打开「监控大盘 → 推送监控」，确认全局或具体实例，再区分状态报告和上行。全局暂停会覆盖所有实例，局部暂停仅影响该实例。实例的独立速率优先，恢复继承会同时清除该类型的局部开关与速率。0 表示不限速。首轮处置先记录原值与继承关系，暂停不会取消在途请求。
2. 可靠推送总计最多尝试 5 次。先核对回调的路由、认证、HTTP 状态和协议应答。目标变更导致的失败需核实原地址及归属。关闭实例的可靠模式只暂停原任务，不能用删除实例的方式清理队列。
3. 接收方可能已落库但应答丢失。先核查回执中心或上行记录，再重推一条，确认成功后按需处理本页（最多 100 条）。重推恢复排队，不代表投递已成功。核对成功与失败增量、唯一回执、计费和接收方上行去重。
4. 按原值恢复调度与限速，复核审计中的 `push.control`、`push.retry`。若是外部网关的队列，请由对应系统操作。

### 留存与备份

查看生效的波形降采样与轨迹清理天数。两者默认关闭，开启后启动时和每小时分批执行，各最多 2,000 行。自动裁剪历史任务会跳过待确认项，人工删除仍会连带清除相关数据。清理前导出所需轨迹和波形并备份数据库。恢复副本时先隔离外部网络，防止重启后再次发送待推送事件。详见[架构说明](ARCHITECTURE-1.9.md)。

### 实例队列与告警

- 队列分为待推送、发送中、等待拉取和失败。选择实例后优先检查最老任务、尝试次数和计划时间。默认最多展示 200 条，失败优先。账号或任务编号筛选只作用于当前展示范围。全局次数按投递尝试累计，不代表短信条数。
- 「最近投递记录」按实例展示最多 100 条摘要，后台滚动保留约 2000 条。记录包含耗时、尝试次数、协议判定和可用的 HTTP 状态码。若无 HTTP 码，核对网络、连接与超时情况。HTTP 200 仍需检查协议应答。接收方应按业务标识去重。
- 系统性能页按本机浏览器阈值判断持续超限。线程负载差与队列占用按百分比查看，磁盘按剩余 GiB 下限判断。切页或关闭浏览器会中断告警计算。长期值守应保留外部采集。
- 通知中心显示本次会话最近 50 条分类提示及最近 30 条操作审计摘要。依时间和动作排查 `receipts.batch`、`push.control`、`push.retry`，避免在交接材料中写入明文号码、密码和完整报文。

## v1.15.0 界面巡检

| 现象 | 排查与处置 |
|---|---|
| 九个入口不全，或无法打开测试交付 | 核对健康探针版本、实际程序目录和反向代理目标。保存编辑内容后刷新入口 HTML，核查 /assets/ 下 JS 和 CSS 均返回 200。回执中心地址为 `/#receipts` |
| 挡板页只看到图表 | 默认打开「实时监控」。端口与推送参数在「挡板实例」，上行模拟和 MT/MO 记录在「短信收发」。规则、鉴权、告警、留存均有单独入口 |
| 回执明细或报文为空 | 先重置筛选。回执中心按协议和通道核对，未匹配分类会清除所属任务。检查接收端是否在线。抓包页检查暂停、抽样和高速模式。不要用清空缓存代替重置筛选 |
| 通道或历史任务找不到 | 清除本机分组、日期、模式和协议等筛选。按任务 ID 在服务端查询，每页 50 条。检查历史保留上限及清理记录 |
| 批量确认返回 409 | 先刷新待确认分类。候选变化时整批回退，重新勾选并核对轨迹，勿自动重试 |
| 实例显示恢复但仍不推送 | 查全局暂停、局部配置、实例是否运行、可靠推送开关、回调地址及计划时间。等待拉取的任务需由对应账号消费 |
| 页面切换或按键无响应 | 先关闭对话框，将焦点移出输入控件。窄窗口点击当前页名打开菜单。检查浏览器快捷键冲突。刷新会丢弃未保存草稿 |

交班时记录待确认项、任务与通道，必要时导出脱敏证据。生产环境标记为视觉提示，不能代替实际目标地址、权限和回调范围核对。

## 回执巡检与历史补记

**每班检查**　确认运行版本、数据库路径、磁盘增长和通道常驻状态。任务结束后，对照网关已受理数、唯一回执、重复次数、未匹配和状态冲突。开启自动刷新时收件箱每 5 秒更新。完成任务后重新打开报告，核对补记时间和最新导出。

| 现象 | 检查和处理 |
|---|---|
| 网关连接拒绝或超时 | 核对网关日志中的实际 URL、网卡地址、路由和防火墙。用 Windows `Get-NetTCPConnection -State Listen -LocalPort 18090` 或 Linux `ss -lnt` 核对监听。配置库和分发缓存可能不同步，观察下一次实际请求的地址 |
| 空 GET 返回 400 和 1 | 已连到接收器，但缺少业务字段。完整合成报告应返回 200 和 0。404 时检查接收路径，413 时检查批次体积及代理限制 |
| 回执被网关判失败 | Plain 报告检查正文首字节，避免空白、BOM 或 SUCCESS。Techown 上行检查 dc=8、十六进制长度和编码。普通推送失败按账号拉取，重启前排空内存队列。可靠推送请查看失败任务并按下文核对后重推 |
| 日志成功，回收率仍低 | 对照任务、通道、协议、消息 ID 和接收号码。查未匹配、关闭追踪、过早断开或旧任务无索引。以实测分发延迟设置排空时间，长延迟场景保持接收器在线 |
| 重复或结果冲突 | 同一键只计费一次。相同状态记重复，状态冲突按通道策略处理，默认采用最新状态。核查网关报告时间、收件箱轨迹和待确认数，勿直接改库 |
| 磁盘持续增长 | 已受理但未回收的目标也占用存储。按任务清理会同时删除关联索引和回执，未匹配记录独立留存。定期核查数据库、WAL、备份及权限。不要在运行中删除 SQLite 文件 |

**提交失败和回执失败如何区分**

1. 在历史报告查看提交成功、提交失败、超时和回执失败四项。先按协议及错误码分组，再看失败样本。样本有数量上限，不能按样本比例推算全量原因。
2. `NET_ERR` 是提交阶段异常。若样本为 `socket hang up` 或 `connect ETIMEDOUT`，核对实际出口、代理、TCP 握手及服务端接入日志。若为响应无法识别，先对照协议和脱敏后的响应内容。不要把连接异常直接计作运营商送达失败。
3. 对齐两端时钟，按来源、提交路径和测试窗口统计 POST 请求，排除 HEAD 探测、拉取和回调。若实际受理数等于成功回执数，缺口在提交环节，重推回执无法恢复缺失的提交。连接中断时也可能已受理，重发前需核实原始受理清单，防止重复下发。
4. Windows 可用 `Find-NetRoute -RemoteIPAddress <网关地址>` 检查实际网络接口。Linux 上可在故障前后对比 `nstat -az` 中的 `TcpExtListenDrops`、`TcpExtListenOverflows` 与 `TcpExtPAWSPassive`。计数器覆盖整机，单次累计值无法确定某一批请求的丢包原因。先用 HEAD 验证连通性，再在授权范围内做对照测试。

**旧任务重推流程**

1. 停止该账号的其他压测，备份数据库和现有汇总。确认原报告已结束、开启追踪且原始回执为零。记录任务、通道、账号、网关时区和受理时间段。
2. 只取成功受理的逐号码 ID 和号码。与上游报告流水逐对核对，排除未受理及邻近任务。以文本保存长 ID，避免表格自动改写。号码清单仅保存在受限目录。
3. 在状态报告收件箱导入并核对新增关联数。导入不会要求上游重新发送。先验证单条及其重复，再在上游按同一账号和已核实范围重推。若出现错配、冲突或未匹配增长，暂停重推并检查来源。
4. 等待源端队列排空。正常情况下接收总数等于唯一数加重复次数加冲突次数（修正次数为冲突的子集），唯一数等于送达加失败。按原始清单逐对比对，检查待回收、计费、通道汇总和最新导出。重复导入相同清单应新增关联 0、补记 0。
5. 清理临时清单，保留脱敏验收记录和受保护的回滚备份。不要将号码明细、回调密码、数据库、审计日志或真实抓包附在发布包中。

接口查询示例（启用认证时从受保护的环境变量读取令牌）

```sh
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" \\
  'http://127.0.0.1:3100/api/receipts?state=unmatched&limit=30'
```

## 值班入口

按实际部署方式选择一个管理入口。先记录版本、模式、服务 PID、库路径、任务 ID 与故障起止时间，保护日志中的号码和口令。生产操作只针对已确认的实例。

| 方式 | 查看和跟踪 | 停止与恢复 |
|---|---|---|
| 独立 Linux 守护 | `./status.sh`，`tail -n 100 logs/sms-lab.log` | `./stop.sh`，重新载入原环境后 `./start.sh` |
| systemd | `systemctl status sms-lab`，`journalctl -u sms-lab --since "-15min"` | `sudo systemctl stop sms-lab`，`sudo systemctl start sms-lab` |
| Windows | `Invoke-RestMethod http://127.0.0.1:3100/api/health`，`Get-NetTCPConnection -LocalPort 3100` | 前台 Ctrl+C 后加载原环境运行 `.\start.bat`，托管服务使用对应服务管理器 |
| Compose | `docker compose ps`，`docker compose logs --tail 100 sms-lab` | `docker compose stop sms-lab` 和 `docker compose start sms-lab`，保留数据挂载 |

## 重推值班与交接

- 按通道筛选「待确认」「状态冲突」「已修正」，记录最早未处理候选的时间、任务和负责人。交接时核对待处理数量与上游队列。待确认期间仍按原结果统计，切换策略后也要检查遗留候选。
- 发现冲突激增，先暂停对应重推批次，核对网关状态转换规则、报告时间、时区、消息 ID 和掩码号码。查看轨迹后再决定是否覆盖。409 表示原决定已无法应用，刷新后核实最新候选，禁止自动重试确认。具体步骤见[核对指南](RECEIPT_POLICIES.md)。
- 修正后重开历史报告，检查送达、失败、错误码和分类统计，核对唯一数与计费未增加，再重新导出。运行期 SLA、时序、失败样本和已发通知保持当时记录。对外提供报告时注明导出时间。
- 监测 SQLite、WAL 和备份增长。删除任务会清理关联回执与轨迹，先确认上游队列已空、待确认项已核完并按权限留档。交接记录仅保留排查所需的脱敏信息。

## 日常巡检

每班检查健康探针、失联实例、活动任务、最近失败样本、待回执积压和数据盘剩余空间。每次变更都要验证口令、WebSocket 连接和一个受控回环目标。定期在隔离环境恢复最新备份，记录耗时和恢复点。

## 目录

1. [运行架构与有界资源边界](#1-运行架构与有界资源边界)
2. [日常巡检与 Prometheus 监控指标](#2-日常巡检与-prometheus-监控指标)
3. [SQLite 数据库维护、迁移与灾难恢复](#3-sqlite-数据库维护迁移与灾难恢复)
4. [高并发压测系统调优](#4-高并发压测系统调优)
5. [三大运营商协议错误码与常见故障排查](#5-三大运营商协议错误码与常见故障排查)
6. [安全基线、版本升级与回滚 SOP](#6-安全基线版本升级与回滚-sop)

---

## 1. 运行架构与有界资源边界

SMS-Lab 默认同时采用 **挡板多核 Worker 隔离（`SMS_LAB_STUB_WORKERS=1` 默认开启）** 与 **压测引擎自动/手动多核分片（`load-worker.ts`）**：挡板侧四个协议端口分别独占 `worker_threads` 线程事件循环，发压侧在高 QPS 下自动将 TCP 连接分布至多个 Worker 线程并发编码与 `socket.cork()` 批写，主线程仅负责 HTTP/WS/SQLite 与 500ms/150ms 轻量状态聚合。所有核心缓冲区均实施严格的有界容量控制与背压保护：

| 组件 | 内存 / 存储策略 | 说明 |
| :--- | :--- | :--- |
| **TCP 连接池、常驻保活与同步滑动窗口** | 按 `通道数 × 连接数(一般协议上限 200，HTTP V3 为 2000) × 窗口大小` 严格限流（`pendingSubmits + windowReserved <= windowSize`），20 条/批并发建连并全协议启用 `TCP KeepAlive (30s)`；`ChannelPoolManager` 支持空闲常驻在线与心跳保活 | 在途等待达到 `3 × 总窗口容量` 时发包循环自动让出调度；压测启动自动让渡空闲常驻连接，结束后自动恢复；停用通道立即释放断开全部常驻及发压 TCP 连接；SGIP 回调按全局唯一序列号精确路由防多连接重复计数 |
| **SQLite 历史保留与运维审计日志** | `PRAGMA busy_timeout = 5000`；`test_runs` 默认按 `SMS_LAB_MAX_RUNS=200` 在 `BEGIN IMMEDIATE` 事务内淘汰非活跃旧记录并执行非阻塞 `wal_checkpoint(PASSIVE)`；`audit_logs` 保留最近 500 条高危操作 | 防止长期运行磁盘无限膨胀与锁冲突；`bind-host` 切换、通道启停/删除、规则创建均记录来源 IP（支持 `SMS_LAB_TRUST_PROXY=1`）与参数，支持 `GET /api/audit-logs` 溯源 |
| **流式零拷贝分帧与批写** | $O(N)$ 游标扫描 (`pushInto`) + `socket.cork()` / `uncork()` | 消除突发粘包下的 $O(N^2)$ Buffer 分配与高频内核写 syscall |
| **分桶时间轮 (`DelayWheel`)** | 10ms 粗粒度时间轮，单调时钟 (`performance.now()`)，待调度上限 `250,000` 条 | 替代每条延迟响应/回执独立 `setTimeout`，空闲时自动停表零 CPU 占用 |
| **挡板 TCP 背压与 SGIP 回调池** | 单连接写缓冲上限 `maxWriteBufferBytes`（默认 `8 MB`），SGIP 回调连接池 `1..16` 轮询 | 当慢速外部客户端导致写缓冲超限时安全丢弃并计数 `totalBackpressureDropped` (`BACKPRESSURE_DROP`)，防止 OOM |
| **延迟分位数采样器** | Reservoir Sampling，上限 `4,096` 样本 | `O(1)` 恒定内存计算 `Min/Avg/P50/P90/P95/P99/Max` |
| **在途回执追踪 (`pendingReports`)** | 上限 `200,000` 条，超时 `60s~120s` 自动清理 | 支持单包多收件人按人数倒计数递减；压测结束排空后整体释放 |
| **Mock 长短信重组与规则索引** | 下行与上行各上限 `5,000` 条未完成分片（TTL `120s`）；规则按 `(instanceId, protocol)` 预编译缓存 | 0 规则实例走 $O(1)$ 快速短路；内置 ReDoS 正则安全拦截 |
| **客户端协议零定时器与环形抓包** | 客户端采用单连接 `500ms` 周期超时巡检 + O(1) `WaiterQueue`；`PacketCaptureBuffer` 为真 O(1) 循环队列（`500` 帧） | 消除每秒数万次 `setTimeout` 及 `unshift` 搬移；压测可设 `packetCaptureMode="off"` 或 `"sample"` |
| **环形缓冲区集合** | MT/MO 收件箱各 `200` 条；抓包 `500` 帧；失败留样 `100` 条；**压测活跃内存快照与挡板 O(1) 遥测环均默认保留 `3,600` 秒（1 小时）**（挡板可通过 `SMS_LAB_TELEMETRY_WINDOW_SEC` 扩至 `86400` 秒） | 满额 O(1) 覆盖最旧记录，零 DB 扫描返回实时曲线；WebSocket 仅向已鉴权客户端广播且带 `bufferedAmount < 4MB` 背压保护 |
| **SQLite 持久化** | `WAL` 日志模式，`synchronous = NORMAL` | 压测期间**每秒仅写入 1 条**聚合快照 (`run_snapshots`)；挡板规则/账号/实例配置持久化于 `stub_*` 三张表 |

---

## 2. 日常巡检与 Prometheus 监控指标

### 2.1 存活探针

建议监控系统每 30 秒探测 `/api/health`：

```bash
curl -sf http://127.0.0.1:3100/api/health
```

正常返回包含服务版本、运行模式（`full` / `stub`）与全部运营商挡板在线状态：
```json
{
  "ok": true,
  "version": "1.15.0",
  "mode": "full",
  "timestamp": "2026-12-01T10:00:00.000Z",
  "runningLoadTest": false,
  "mockGateways": [
    { "id": "mock-cmpp2", "protocol": "cmpp2", "running": true, "host": "0.0.0.0", "port": 7890 },
    { "id": "mock-cmpp3", "protocol": "cmpp3", "running": true, "host": "0.0.0.0", "port": 7891 },
    { "id": "mock-sgip12", "protocol": "sgip12", "running": true, "host": "0.0.0.0", "port": 8801 },
    { "id": "mock-smgp3", "protocol": "smgp3", "running": true, "host": "0.0.0.0", "port": 8890 }
  ]
}
```

探针成功仅代表管理服务可响应。应按期望清单核对 `mockGateways` 的端口、绑定地址及 running。若开启口令，以下命令需要在已加载口令的受控终端执行。不要输出全部环境或将令牌放入 URL。

```bash
BASE=http://127.0.0.1:3100
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" "$BASE/api/load-tests/active"
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" "$BASE/api/stub/telemetry"
curl -fsS -H "Authorization: Bearer $SMS_LAB_AUTH_TOKEN" "$BASE/metrics" | head
```

遇到疑似误发，先在大盘选定任务并停止，核对其他并行任务仍符合预期。若界面不可用，`POST /api/load-tests/stop` 的 JSON 体必须明确指定要停止的 `runId`，例如 `{"runId":"已核实的任务ID"}`。在途报文不能撤回，停止后仍应等待并核对回执。隔离目标通道时，停用操作还会影响使用此通道的任务和常驻连接。

### 2.2 Prometheus `/metrics` 指标说明

平台原生暴露 OpenMetrics / Prometheus 文本端点 **`GET /metrics`**（`Content-Type: text/plain; version=0.0.4; charset=utf-8`），采集路径采用零 SQLite 扫描模式（`includeSnapshots: false`）不影响高并发发压；开启 `SMS_LAB_AUTH_TOKEN` 后 `/metrics` 默认要求 Bearer Token 鉴权（可设 `SMS_LAB_METRICS_PUBLIC=1` 放行），所有挡板实例指标均带唯一标签 `{id, protocol, port}` 且已做标签值安全转义：

| 指标名 | 类型 | 标签 | 说明 |
| :--- | :--- | :--- | :--- |
| `sms_lab_mock_gateway_up` | `gauge` | `id`, `protocol`, `port` | 运营商挡板运行状态（`1=运行`, `0=停止`） |
| `sms_lab_mock_received_total` | `counter` | `id`, `protocol`, `port` | 挡板累计接收 MT PDU 总数 |
| `sms_lab_mock_reports_sent_total` | `counter` | `id`, `protocol`, `port` | 挡板累计发送状态回执总数 |
| `sms_lab_stub_inbound_submit_tps` | `gauge` | `id`, `protocol`, `port` | 挡板实时入站 `SUBMIT` TPS |
| `sms_lab_stub_outbound_report_tps` | `gauge` | `id`, `protocol`, `port` | 挡板实时出站 `REPORT/DELIVER` TPS |
| `sms_lab_stub_report_resp_latency_avg_ms` | `gauge` | `id`, `protocol`, `port` | 挡板状态推送客户端 `RESP` 响应均值延迟（`ms`） |
| `sms_lab_stub_report_resp_latency_p95_ms` | `gauge` | `id`, `protocol`, `port` | 挡板状态推送客户端 `RESP` 响应 P95 延迟（`ms`） |
| `sms_lab_stub_report_resp_latency_max_ms` | `gauge` | `id`, `protocol`, `port` | 挡板状态推送客户端 `RESP` 响应峰值延迟（`ms`） |
| `sms_lab_stub_report_resp_pending` | `gauge` | `id`, `protocol`, `port` | 挡板已推送回执中尚未收到客户端 `RESP` 的在途积压数 |
| `sms_lab_stub_active_sessions` | `gauge` | `id`, `protocol`, `port` | 挡板当前活跃外部客户端 TCP 会话数 |
| `sms_lab_stub_throttled_total` | `counter` | `id`, `protocol`, `port` | 挡板因 `maxTps` 触发流控拒收总数 |
| `sms_lab_stub_dropped_total` | `counter` | `id`, `protocol`, `port` | 挡板超时不回包/丢弃回执/背压丢弃总数 |
| `sms_lab_stub_backpressure_dropped_total` | `counter` | `id`, `protocol`, `port` | 挡板因 TCP 写缓冲超水线触发背压丢弃的帧数 |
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
    # 若服务端启用了 SMS_LAB_AUTH_TOKEN 且未设置 SMS_LAB_METRICS_PUBLIC=1，请取消下方注释
    # authorization:
    #   type: Bearer
    #   credentials: "<your-sms-lab-auth-token>"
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

维护窗口优先按[升级指南](UPGRADE.md)停写备份。在线备份可用下方 Node.js 24 脚本。源路径必须指向实际库，目标必须在独立、受限、已存在的目录。若当前 Node 不提供 backup，改用停机目录备份。将以下脚本保存为维护目录下的 `backup.mjs`，使用 `node backup.mjs 源库绝对路径 新备份绝对路径` 执行。

```js
import { DatabaseSync, backup } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
const [source, target] = process.argv.slice(2);
if (!source || !target || !statSync(source).size || existsSync(target)) {
  throw new Error('请检查源库和全新的目标文件名');
}
const src = new DatabaseSync(source, { readOnly: true });
try {
  await backup(src, target);
} finally {
  src.close();
}
const copy = new DatabaseSync(target, { readOnly: true });
try {
  const rows = copy.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0].integrity_check !== 'ok') throw new Error('备份完整性检查失败');
  console.log('备份完整性检查通过');
} finally {
  copy.close();
}
```

记录时间、源实例、版本、路径、文件大小及 SHA-256。在线备份仅包含该恢复点的 SQLite 数据。环境文件、反向代理、服务单元与外部证书需按各自权限另行备份。

### 3.2 旧库平滑迁移与异常关机自愈

- **旧库列迁移 (`ensureColumn`) 与挡板表自动建表**：新版启动时自动检查 `channels`、`test_runs`、`test_plans` 结构并执行增量 `ALTER TABLE`，同时自动创建 `stub_instances`、`stub_accounts`（空表自动写入 4 条默认 SP 账号）、`stub_rules` 三张表，不破坏现有数据。
- **宕机残留任务自愈 (`recoverInterruptedRuns`)**：若进程此前因断电或 `SIGKILL` 意外退出导致数据库内残留 `running` / `draining` 状态记录，服务重启后会自动提取该任务最后一条采样快照（将状态更新为 `failed`）并补全 `finished_at`，确保前端监控与报告列表不出现永久卡死状态。
- **优雅停机**：直接运行服务时响应 `SIGINT` / `SIGTERM`，自动停止压测任务、关闭 Mock 网关与监听套接字、刷新并关闭 SQLite 连接。

### 3.3 清理历史压测快照与空间回收

1. 在历史报告页按任务核对后导出。仅删除已结束、已确认不再留存的报告。系统按 `SMS_LAB_MAX_RUNS` 管理历史保留数量，默认 200。
2. 挡板数据在「数据留存与追溯」中配置。先保存策略，核对天数和条数，再单独确认清理。手动裁剪按已保存策略执行。清空实时收件箱和删除归档属于不同操作。
3. SQLite 释放记录后文件大小可能不变。计划回收物理空间时，先停机、备份并核验副本。确认剩余磁盘足够重写数据库，再由数据库维护人员对已核实的实际库执行 `VACUUM` 和 `PRAGMA integrity_check`。不要手工清除运行中的 WAL/SHM。

### 3.4 灾难恢复

先停止写入并保留损坏目录及日志。选择已验证备份，恢复至新目录，不把旧 WAL 和其他时间点的主库混用。核对库文件权限、版本、启动路径、持久化挂载和配置后启动。以 `PRAGMA integrity_check` 返回 ok、历史记录与基线一致、仅本机挡板的联调成功作为恢复条件。详细步骤见[回滚流程](UPGRADE.md)。

---

## 4. 高并发压测系统调优

### 4.1 并发容量与 30,000+ PDU/s 吞吐计算公式

压测端理论最大 PDU 吞吐满足 **Little's Law（利特尔法则）**：

$$\text{Max PDU TPS} \approx \frac{\text{通道数} \times \text{每通道连接数} \times \text{单连接滑动窗口}}{\text{网关平均响应延迟 } (\text{秒})}$$

若目标设为 `30,000 PDU/s`，而实测稳定在 `8,000 PDU/s` 左右，请立即按上式检查滑动窗口是否顶满（监控大盘显示 `inFlight = windowCapacity`）：
- 例如单通道 `8 连接 × 64 窗口 = 512 槽位`，若挡板设置了 `50ms` 模拟延迟（平均耗时 `~61ms`），物理极限即为 $512 / 0.061 \approx 8,390\text{ PDU/s}$。
- **突破方法**：将滑动窗口增大至 **`512`**（`4,096` 并发槽位）、或将测极限的挡板 `submitDelayMs` 设为 `0`，同时在 **「压测编排」** 关闭客户端抓包（或设为 `1/1000` 抽样）并选择 `4~8 核` 并行 Worker。

### 4.2 高吞吐运营商挡板专项调优与基准校验

面对外部压测机或本机发压引擎万级至数万级 TPS 冲击时，建议按以下清单配置：
1. **开启高速挡板模式 (`performanceMode=true`)**：点击控制台「一键高速挡板模式」或调用 `POST /api/stub/performance-mode`，跳过服务端逐帧抓包解码与收件箱重组。
2. **确认挡板多核 Worker 线程隔离已启用**：`v1.2.0` 默认开启（各卡片亮起 `Worker 隔离` 徽标），可按需显式切换 `SMS_LAB_STUB_WORKERS=0` 或 `--no-stub-workers`。
3. **调优 SGIP 反向回调连接池**：SGIP 1.2 回执高并发时，在挡板配置中将 `sgipCallbackPoolSize` 调大至 `2 ~ 8`，并发轮询回推 `SGIP_REPORT`。
4. **背压监控**：观察 `sms_lab_stub_backpressure_dropped_total` 指标；如出现非零增长，说明外部客户端读取 `DELIVER`/`REPORT` 过慢，可适当提高客户端消费能力或通过 API 调大 `maxWriteBufferBytes`（默认 `8388608` 字节 = 8 MB）。
5. **本机压测基准复现**：执行 `npm run bench:stub`（或发布包内 `npm run bench:stub` / `node backend/dist/scripts/bench-stub.js`）即可实时测得单进程与 Worker 隔离模式下三网完整 Submit + Report 吞吐与延迟分位。

### 4.3 Linux / Windows TCP 参数调优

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

| 现象 | 处理顺序与恢复判据 |
|---|---|
| 页面可访问但数据不刷新 | 检查 /ws 升级、口令和代理超时。重新解锁后检查在线状态与实时采样时间 |
| HTTP V3 连接池排队上升 | 区分发压侧在用、空闲、排队 Socket 与挡板真实连接、在途请求及回调池。先降速，核对 RTT、超时和回调消费，再评估连接上限。空闲连接存在不代表仍有发压 |
| 已提交但未送达 | 对照通道、消息 ID、分片序号、回调端口及签名状态。等待排空窗口，区分待回执、失败和重复回执，先核实实际送达再决定是否补发 |
| 固定总量未完成 | 查看任务终态、停用记录和 Worker 退出信息。保留报告与日志。异常退出后检查锁释放和连接恢复，禁止直接全量重放 |
| 目标已变化或模拟通道不可选 | 刷新通道和挡板列表，核实协议、地址、端口和运行状态。不要为绕过拦截改为全选 |
| 启动后历史为空 | 暂停写入，核对工作目录、SMS_LAB_DB_PATH 和容器挂载，确认没有误用新库后再恢复 |



| 现象 | 可能原因与排查步骤 |
| :--- | :--- |
| **1. 启动报错 `EADDRINUSE`** | `3100` 或 Mock 端口 `7890/7891/8801/8890` 被占用，检查 `netstat`/`ss` 后释放端口或设置 `PORT=3200`。 |
| **2. SGIP 1.2 提交成功但收不到状态回执** | 检查通道 `sgipCallbackHost` 与 `sgipCallbackPort`（默认 `8802`）是否开放入站；可在抓包审计过滤 SGIP 观察是否有入站 `BIND(2)` 和 `REPORT`。 |
| **3. 压测触发 `SLA 熔断终止`** | 前往监控大盘「失败样本明细」或历史报告核查具体违例原因（成功率低于阈值 / P99 超时 / 连续失败超限）及失败采样详情。 |
| **4. 乱码或 `?` 替换** | 避免用 `gbk` / `ascii` 发送生僻字和复合 Emoji，请切换为 `auto` 或 `ucs2`；确认长短信 UDH 模式（`6byte` vs `7byte`）与对端一致。 |
| **5. 压测面板不刷新** | 经 Nginx 反代需正确配置 `/ws` 的 `Upgrade` / `Connection` 与长读超时。 |
| **6. 关闭 SSH 客户端后服务停止** | 旧版 `start.sh` 为前台阻塞模式，关闭 SSH 会收到 `SIGHUP` 终止。请使用新版 `./start.sh`（默认脱离终端后台守护运行，配套 `./status.sh` / `./stop.sh` / `./restart.sh`）；若服务器 `/etc/systemd/logind.conf` 开启了 `KillUserProcesses=yes`，请直接执行 `sudo ./install-service.sh` 托管为 `systemd` 服务。 |

---

## 6. 安全基线、版本升级与回滚 SOP

### 6.1 内置安全基线清单

- **导出防护**：CSV 导出自动中和公式注入字符（`=`、`+`、`-`、`@`、`\t`、`\r`）；HTML 导出全面转义 `<`、`>`、`&`、`"`、`'` 杜绝 XSS。
- **接口与 SSRF 基础校验**：Webhook URL 仅允许 `http://` 与 `https://`；拒绝通过 API 删除内置 Mock 通道或内置场景模板；畸形 JSON 请求体返回干净 HTTP `400` JSON（不泄露堆栈）；抓包导出默认最多返回 500 帧；未知 `/api/*` 路径返回 `404` JSON。
- **网络与正则抗压**：所有协议长连接帧解析器拒绝 `< minLen` 或 `> 65536B` 畸形长度帧，且解码器严格校验载荷边界；规则引擎 `/regex/` 静态拦截嵌套量词、反向引用与超长正则防范 ReDoS；WebSocket 为每个客户端绑定 `error` 监听与 `4MB` 发送缓冲上限。

### 6.2 升级与回滚流程

按[升级指南](UPGRADE.md)执行。任何回滚都应恢复匹配版本的程序、数据库和运行配置。保留切换后产生的现场数据，确认新增数据的处理方式。

## 7. CI/CD 自动化校验与 Playwright 全栈回归

### 7.1 本地全栈回归命令

```bash
npm ci
npx playwright install chromium
npm run build
npm run test:all
node scripts/package-release.mjs
node scripts/verify-release.mjs
```

也可在依赖和浏览器已安装后执行 `npm run release`。Windows 需要 tar，Linux 需要 tar 和 unzip。只在构建机的 release 目录生成包，同版本暂存目录会重建，勿作为运行数据目录。校验程序在系统临时目录分别解压 ZIP 和 TAR.GZ，校验 SHA-256、版本、文档、认证、静态资源及挡板后关闭临时服务。默认使用挡板端口偏移 29000，可用 `RELEASE_TEST_OFFSET` 调整。

本版有 165 个后端用例和 83 个 Chromium 用例。浏览器回归使用内存库、管理端口 3310 和偏移 19000 的挡板。失败时查看 `test-results` 和 `playwright-report`。可通过 `npx playwright test e2e/responsive.spec.ts` 单独检查九种窗口。开发测试中注入 Worker 异常会产生预期错误日志，以对应断言和最终退出码为准。

### 7.2 GitHub Actions 工作流

- [`.github/workflows/ci.yml`](https://github.com/topspinspp/sms-lab/blob/v1.15.0/.github/workflows/ci.yml)：监听 `main`/`master` 与 PR，串行验证 `npm run build` + `npm test` + `npm run test:e2e`，并行验证 `Dockerfile` 构建；E2E 失败时自动归档 `playwright-report/`。
- [`.github/workflows/release.yml`](https://github.com/topspinspp/sms-lab/blob/v1.15.0/.github/workflows/release.yml)：监听 `v*` Git Tag，在全部单测、E2E 与 `SHA256SUMS.txt` 校验通过后自动上传 Release 压缩包。

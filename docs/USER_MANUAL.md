# SMS-Lab 用户操作手册 (`v1.4.2`)

欢迎使用 **SMS-Lab（运营商短信协议压力测试与挡板服务平台）**。本手册详细介绍控制台全部界面操作、**8 套主题风格工作室与环境警示顶栏**、通道空闲常驻连接与零断连借用、编码与合规验收、运营商挡板混沌工程与 **全 6 协议状态推送 RESP 响应延迟曲线**、**挡板数据 SQLite 持久留存与追溯工作台（MT/MO 留存、客户会话审计、自动/手动归档快照与留存裁剪策略）**、国际 SMPP 3.4 与 HTTP 短信网关、多阶段曲线与多列 CSV 参数化、不相交通道并行压测、伴随正确性探针，以及全量 REST / Prometheus / WebSocket 接口规范。

> 📘 **图文版离线操作手册下载**：
> - PDF 格式：[SMS-Lab-v1.4.2-用户使用操作手册.pdf](SMS-Lab-v1.4.2-用户使用操作手册.pdf)
> - Word 格式：[SMS-Lab-v1.4.2-用户使用操作手册.docx](SMS-Lab-v1.4.2-用户使用操作手册.docx)

---

## 目录

1. [平台界面与主题总览](#1-平台界面与主题总览)
2. [全场景实验室（编码 / 计费 / 模板 CRUD / 一键合规验收）](#2-全场景实验室)
3. [运营商通道管理（扩展码 / +86 规范化 / 批量巡检）](#3-运营商通道管理)
4. [运营商挡板服务工作台（三网监控 / 规则引擎 / SP 账号 / MO 模拟）](#4-运营商挡板服务工作台)
5. [压测任务编排与实时监控大盘](#5-压测任务编排与实时监控大盘)
6. [报文抓包审计（全链路检索 / 通道过滤 / 导出）与历史报告](#6-报文抓包审计与历史报告)
7. [REST API、Prometheus 与 WebSocket 接口速查](#7-rest-apiprometheus-与-websocket-接口速查)

---

## 1. 平台界面与主题总览

启动平台后，在浏览器访问控制台（生产模式 `http://127.0.0.1:3100`，开发模式 `http://localhost:5173`）。

- **顶部主导航栏（7 个核心视图）**：
  1. **监控大盘**：实时 TPS（含目标 QPS 参考线）/ P50-P95-P99 延迟示波器、**多档采样时间窗口切换（`1m / 5m / 15m / 30m / 1h`）**、**并行多压测任务切换栏**、SLA 达标与熔断徽标、**正确性探针通过率徽标**、动态调速、通道滑动窗口水位、错误码分布及**失败样本明细**实时切换。
  2. **压测编排**：保存/加载压测方案、目标通道选择（支持不相交通道并行多任务）、5 种施压曲线（含 **自定义多阶段线性爬坡/稳态/降载曲线 `stages`**）、限速口径切换、客户端抓包模式、多核并行引擎、单包群发人数、自定义号码池与 **多列 CSV 参数化数据池 (`{colName}`)**、SLA、**高并发伴随正确性探针** 与 Webhook 配置。
  3. **场景实验室**：12 套内置标准/极限场景、实时 140B 分片刻度尺与**商业计费条数**、自定义模板管理（新增/编辑/删除）、单条链路实发核验及**一键全场景合规验收**。
  4. **运营商挡板**：总监控示波器与分运营商监控（支持 **`1m..1h` 实时窗口 + `6h / 24h / 7d / 30d` SQLite 持久化长周期趋势**）、**全 6 协议状态推送 RESP 响应延迟监控曲线（Avg/P95/P99/待响应积压 + 分网均值对比）**、**按 SP 账号实时流量/流控/日配额下钻表**、**活跃会话混沌操作（优雅踢断 / TCP RST 闪断 / 黑洞静音）**、多端口实例管理（含 **SMPP 3.4 `:2775` / HTTP 网关 `:8088`** 一键预设）、规则引擎与 SP 账号 **JSON/CSV 批量导入导出**、**定向 MO 推送与批量 MO 压测发生器**、**异常 Webhook 告警配置**，以及 **「数据留存与追溯」工作台**（归档快照、MT/MO 留存检索、会话事件审计与留存裁剪策略）。
  5. **通道管理**：支持 CMPP 2.0/3.0、SGIP 1.2、SMGP 3.0、**SMPP 3.4** 与 **HTTP/HTTPS 短信网关**；支持 `connections (1-200)`、`extCode`、`autoPrefix86`、`keepConnected` 空闲常驻长连接（单线程同窗口压测时 **零断连借用与无感归还**）、一键常驻建连/断开、独立启用/停用与批量握手巡检。
  6. **抓包审计**：按协议 / 方向 / **压测通道多选过滤（支持一键同步压测通道）** / 全链路关键字检索、`↑/↓` 键盘切帧、`JSON/TXT` 安全鉴权证据导出与字段级 Hex/ASCII 解码器。
  7. **历史报告**：支持顶部切换 **「压测历史报告」**（历史波形 `1m..1h/全部` 回放、双报告并排对比、以此配置复压、`JSON/CSV/HTML` 导出）与 **「挡板数据留存与追溯」**（跨重启查询挡板归档快照、MT/MO 短信明细与客户会话审计事件）。
- **顶部状态、口令鉴权与主题风格工作室**：
  - 右上角提供 **8 套主题风格 + 跟随系统** 一键切换与色板直选：**浅色工作台 / 暖纸柔光 / 高对比投影 / 深邃暗蓝 / 曜石纯黑 (OLED) / NOC 终端青绿 / 琥珀示波器 / 深空极光紫**；同时支持 **主强调色独立解耦覆盖**（经典蓝/通信绿/琥珀橙/极客紫/警示红）以及 **环境警示顶栏**（测试/联调/生产 3px 顶部彩条与自定义标签，防多窗口误操作）。
  - 右侧实时显示运营商挡板在线数量（如 `运营商挡板 4/4`）与 `/ws` 实时流连接状态。
  - 当服务端配置 `SMS_LAB_AUTH_TOKEN` 后，进入控制台前会自动展示口令解锁浮窗；解锁后所有 REST API、WebSocket 推送及报告/抓包下载均自动携带 `Authorization: Bearer` 凭证，不会在浏览器 URL 中明文暴露 Token。

---

## 2. 全场景实验室

进入 **「场景实验室」**，可在压测前完整验证复杂文本在三大运营商协议下的编码、分片、计费与网关无损还原能力。

### 2.1 内置 12 套场景与自定义模板管理

- 页面顶部展示常用场景及 **「展开全部场景」** 分类面板（常规、长短信、Emoji、生僻字、特殊符号、边界长度）。
- 点击 **「模板管理」** 可打开模板抽屉：
  - 支持新建自定义模板、编辑已有模板正文/编码/UDH/分类、删除自定义模板（内置模板支持编辑，受保护不可删除）。
  - 支持动态占位符 `{seq}`、`{rand6}`、`{phone}`、`{time}`。

### 2.2 编码策略、UDH 与商业计费条数 (`billingUnits`)

- **字符编码 (`Msg_Fmt`)**：
  - `auto`（推荐）：纯 ASCII 自动选 `MsgFmt=0`，含中文/Emoji/生僻字自动切 `MsgFmt=8 (UCS-2 / UTF-16BE)`。
  - `ucs2`、`gb18030`（支持 CJK 扩展生僻字）、`gbk`（自动检出不可映射字符告警）、`ascii`。
- **长短信 UDH 头**：`6byte` (`05 00 03`，正文上限 `134B`) 或 `7byte` (`06 08 04`，UCS-2 下自动偶对齐 `132B`)。
- **商业计费条数显示**：预览标题栏与底部摘要卡片同步展示 `计费 X 条`（严格按运营商计费规则：UCS-2 70 字内计 1 条、超出按 67 字符/条向上取整；ASCII 140B 内计 1 条、超出按 134B/条向上取整）。

### 2.3 一键全场景合规验收 & 单条实发校验

- **单条实发**：选择通道与手机号点击 **「发送并核验」**，实时查看各分片 `MsgID`、`Submit_Resp` 耗时、异步回执状态与 Mock 重组原文一致率。
- **一键全场景合规验收**：点击顶部 **「一键全场景合规验收」**，平台会使用一条持久 TCP 会话顺序测试数据库中的**全部场景模板**，并在弹窗汇总每套场景的分片数、计费条数、提交延迟、回执状态、Mock 重组一致性及 `PASS / FAIL` 结论。

---

## 3. 运营商通道管理

进入 **「通道管理」**：
- 默认预置 4 条内置 Mock 通道（`ch-mock-cmpp2`、`ch-mock-cmpp3`、`ch-mock-sgip12`、`ch-mock-smgp3`），内置通道受保护不可删除。
- 点击 **「新增外部通道」** 或编辑现有通道可配置：
  - `host`、`port`、`account`、`password`、`spId`、`serviceId`、`windowSize`、`heartbeatIntervalMs`、`reconnectEnabled`。
  - **扩展码后缀 (`extCode`)**：发送时自动拼接到 `SPId` 之后（如 `10690001` + `888` = `10690001888`）。
  - **被叫号码自动补全 `86` 前缀 (`autoPrefix86`)**：开启后会自动将不含 `86` 的手机号规范为 `86138...`（如部分联通 SGIP 真实网关要求）。
  - **SGIP 1.2 专属参数**：`nodeId`、`sgipCallbackHost`、`sgipCallbackPort`。
- **空闲常驻连接池与心跳保活（`keepConnected`，`v1.3.2` 新增）**：
  - 通道列表提供一键 **「常驻建连 / 断开常驻」** 按钮（也可在通道编辑抽屉勾选 **「空闲常驻在线」** 并设置心跳间隔 `heartbeatIntervalMs` 与断链重连开关），开启后在未启动压测的空闲状态下也会长期保持 `connections (1-200)` 条 TCP 长连接与协议心跳（CMPP/SMGP `ACTIVE_TEST` + TCP KeepAlive 30s + SGIP 回调常驻监听），并直接接收网关主动推送的上行 MO 短信进入 MO 收件箱。
  - 启动压测时引擎自动临时让渡目标通道的空闲常驻连接（防止与远端网关单账号 `maxConnections` 限流冲突），压测结束后自动恢复常驻在线；停用或删除通道时立即并发释放全部常驻连接。
- 点击 **「测试握手」** 可验证单个通道连通与协议登录（测完即断），点击顶部 **「全部握手巡检」** 可一键并发巡检所有已启用通道。

---

## 4. 运营商挡板服务工作台

进入顶部 **「运营商挡板」**，内置四大运营商端口默认已作为 **`0.0.0.0` 对外运营商挡板服务** 运行，外部压测客户端（JMeter、Java/Go/Python CMPP/SGIP/SMGP SDK 等）无需额外切换即可跨主机直接连接：

- **总监控面板与分运营商专属监控**：
  - 页面顶部内置 **运营商挡板监控面板**（支持展开/收起）：
    - **1 小时采样窗口与多档点选**：顶部示波器工具栏提供 **`1m / 5m / 15m / 30m / 1h`** 时间窗口切换器，后台 O(1) 环形缓冲区默认保留最近 **3,600 秒（1 小时）** 遥测数据（可通过环境变量 `SMS_LAB_TELEMETRY_WINDOW_SEC` 最高扩至 `86400` 秒）；切换至 `5m` 及以上长窗口时自动启用等比例无断崖降采样，保证曲线流畅且不丢毛刺。
    - **总监控面板**：顶部示波器支持在「总吞吐波形 / 三网对比 / 双图并排」之间切换，右侧实时展示总入站 SUBMIT TPS、峰值 Peak、出站 REPORT TPS、受理成功率与活跃连接数；下方并排展示 **中国移动 (CMPP)**、**中国联通 (SGIP)**、**中国电信 (SMGP)** 三张独立卡片及迷你趋势曲线。
    - **分运营商专属监控**：点击顶部运营商标签或卡片右下角「进入专属监控」，可下钻查看该运营商在当前选中时间窗口下的实时入站/回执曲线（移动同时展示 `CMPP 2.0/s` 与 `CMPP 3.0/s` 拆解虚线）、分端口实例监控明细表、错误码分布与活跃外部客户端 TCP 会话清单。
- **默认监听端口与多端口扩展**：
  - 默认运行 `CMPP 2.0 (0.0.0.0:7890)`、`CMPP 3.0 (0.0.0.0:7891)`、`SGIP 1.2 (0.0.0.0:8801，回调默认 auto 自动回连对端来源 IP)`、`SMGP 3.0 (0.0.0.0:8890)` 4 个内置挡板，并可点击 **「+ 新增挡板端口」** 动态扩展多省分/多端口实例（自定义实例支持独立删除）。
  - 顶部栏明确展示当前监听状态标签（`对外 0.0.0.0` / `本机 127.0.0.1` / `混合监听`）与显式 **「切回本机 / 开启对外 0.0.0.0」** 按钮（切回本机带二次确认弹窗防止误断外部连接），并提供 **「一键高速挡板模式」** 开关；服务默认已开启挡板多核 Worker 线程隔离（可通过 `SMS_LAB_STUB_WORKERS=0` / `--no-stub-workers` 关闭），各挡板卡片默认亮起 `Worker 隔离` 徽标。
- **高速挡板模式 (`performanceMode`)、回调池与背压保护**：
  - 针对外部数千/数万 TPS 高并发压测，可点击顶部 **「一键高速挡板模式」** 或单实例开关，跳过逐帧解码抓包与收件箱重组并启用快解码路径以释放全部吞吐性能。
  - 支持调节 `Submit 延迟(ms)`、`延迟抖动 ±(ms)`、`Submit 失败率(%)`、`回执延迟(ms)`、`回执失败率(%)`、`限速上限(TPS)`，SGIP 挡板额外支持配置 **「回调连接池 (1-16)」** (`sgipCallbackPoolSize`) 并发回推状态报告；若发生 TCP 写缓冲背压丢弃，卡片顶部会实时提示 `背压丢弃` 计数。
- **响应规则引擎（按手机号 / 关键词 / 账号定制返回）**：
  - 切换至 **「响应规则引擎」** 标签，按优先级配置精确手机号、前缀（`1380001*`）或 `/regex/` 正则、短信关键词及 SP 账号匹配条件，独立控制提交阶段（`受理` / `自定义错误码拒收` / `故意不回包超时`）与回执阶段（`DELIVRD` / `自定义状态失败` / `静默丢弃回执`），实时统计每条规则命中次数。
- **默认 SP 鉴权账号、IP 白名单与 SGIP 多客户端路由**：
  - 系统首次启动自动预置 `100001` (CMPP2)、`100002` (CMPP3)、`10003` (SGIP1.2)、`100004` (SMGP3) 默认 SP 账号（密钥均默认 `mock-secret`）。
  - 在 **「SP 鉴权账号」** 可继续增删改外部客户端账号，支持在各挡板卡片一键切换 **「宽松全放行 / 严格鉴权模式」**，校验 MD5/密码、来源 IP 白名单、单账号最大并发连接数 (`maxConnections`)，并为每个 SGIP 外部账号绑定独立 `sgipCallbackHost:sgipCallbackPort`。
- **上行短信 (MO) 反向推送模拟与双收件箱**：
  - 在「上行短信 (MO) 反向推送模拟」卡片选择协议、填写主叫手机、特服号与正文（含 `TD退订`、`长上行拆分` 等快捷填充），点击 **「推送上行 MO」** 即可反向投递 `DELIVER`。
  - 在 **「下行收件箱 MT」** 与 **「上行 MO 记录」** 之间切换核验重组正文与各分片 UDH/Hex。

---

## 5. 压测任务编排与实时监控大盘

### 5.1 压测编排完整配置流程

1. **压测方案复用**：顶部栏支持加载已存压测方案、输入方案名点击 **「保存当前方案 / 更新方案」** 或删除旧方案。
2. **步骤 1 — 选择目标通道与多通道分流策略**：
   - **默认全部不勾选**防止误发生产通道，已停用通道自动置灰过滤；可手动多选或使用快捷按钮（全选 / 仅内置 Mock / 清空）。
   - 支持切换 **「统一连接数 (1-200)」** 与 **「按通道配置」**（复用各通道独立配置的 `connections`）。
   - 多通道混压时，支持选择 **均匀轮询 (1:1)**、**按连接数比例** 或 **自定义权重 (Smooth WRR)**；即使开启多核 `loadWorkers >= 2` 并行发压，引擎也会按全局目标权重精确分配各 Worker 速率与通道占比，不受单通道连接数倒挂影响。
3. **步骤 2 — 施压曲线与高阶参数**：
   - 施压模式：`恒定 (constant)`、`阶梯 (step)`、`脉冲 (burst)`、`总量 (fixed_count)`。
   - **限速控制口径**：可在 **「逻辑短信/s」** 与 **「底层 PDU/s」** 间切换（发送多片长短信时，选「底层 PDU/s」会按真实分片 PDU 数量严格控速；切换去「运营商挡板」等页签后再返回会自动保留原配置）。
   - **客户端报文抓包模式 & 多核并行引擎（冲击 30,000+ PDU/s 核心开关）**：
     - 抓包模式可选 `全量抓包`、`按比例抽样`（内置 `10% (1/10)`、`1% (1/100)`、`0.1% (1/1000)` 快捷按钮与自定义 `1..10000` 帧间隔）或 `关闭抓包 (高速)`。
     - 发压多核并行引擎支持 `自动`（目标 ≥ 2,000 时自动多核并行）、`1`（单核主线程）、`2 / 4 / 8 核并行 Worker`。
   - **单包群发人数 (`batchPhonesPerSubmit`)**：支持 `1..100`，单次 `SUBMIT` 携带多个被叫号码，按实际收件人数追踪状态回执。
   - **被叫号码生成**：支持顺序号段、随机号段或 **「自定义号码池」**（支持直接粘贴换行/逗号分隔号码，或点击 **「导入 TXT / CSV」** 本地读取）。
   - **SLA 自动熔断与 Webhook（可折叠展开）**：开启 SLA 断言后可设定「最低提交成功率(%)」、「最大 P99 延迟(ms)」、「最大连续失败次数」及是否越界自动停压；填写 Webhook URL（`http(s)://`，自动适配钉钉、企业微信、飞书及通用 JSON）后任务结束立即推送结果通知。
4. **步骤 3 — 场景混合权重矩阵**：勾选模板并调整权重比例，或点击右侧 **「一键选中全协议全场景混压」** 后启动。

### 5.2 实时监控大盘

- **1 小时采样窗口与多档切换**：顶部示波器工具栏提供 **`1m / 5m / 15m / 30m / 1h`** 采样窗口切换器（默认保留活跃任务最近 3,600 秒每秒快照），支持在「吞吐波形 / 延迟分位 / 双图并排」之间切换；在 `5m` 及以上长窗口自动启用无断崖保峰降采样（TPS 取桶均值、P95/P99 取桶峰值）并自动切换 `mm:ss` 时间轴刻度。
- **动态调速与热控制**：右侧可直接修改目标 QPS 并即时生效，运行中若在通道管理页停用某通道将立即并发释放该通道 TCP 连接。
- **SLA 与失败样本实时诊断**：启用 SLA 时，状态栏同步显示 **「SLA 达标」 / 「SLA 超限告警」 / 「SLA 熔断终止」** 徽标；右下角诊断面板支持在 **「错误码」** 与 **「失败样本 (最近 100 条)」** 标签间切换，实时排查失败/超时/异常回执对应的手机号、MsgID 与错误描述。

---

## 6. 报文抓包审计与历史报告

### 6.1 报文抓包审计

- **过滤与全链路追踪**：
  - 顶部第一行支持按 **协议**、**方向 (`OUT`/`IN`)**、**全链路搜索**（匹配命令字、摘要、手机号、MsgID、Sequence、字段值及原始 Hex）快速定位帧。
  - 第二行 **「压测通道过滤」** 支持多选具体通道及 **「运营商挡板帧」**，并自动依据「当前压测 → 压测编排已选 → 最近历史压测」提供一键 **「仅看当前/已选/最近压测通道」** 同步按钮。
- **切帧与证据导出**：点击列表行或直接按键盘 `↑ / ↓` 键切换帧，右侧实时展示解码字段树与 Hex/ASCII 转储；右上角 **「JSON」 / 「TXT」** 按钮可按当前筛选与通道过滤条件导出抓包证据文件。

### 6.2 历史压测报告

- **单报告波形窗口回放与一键复压**：单份报告详情页内置 **`1m / 5m / 15m / 30m / 1h / 全部`** 采样窗口选择器，支持回放长达数小时的历史曲线（自动适配 `mm:ss` 坐标轴与 Tooltip）；点击 **「以此配置复压」** 自动跳回压测编排页并完整回填该次任务的全部参数；若开启了 SLA 或产生失败采样，详情页直接展示 SLA 判定结果与 **「失败与异常回执样本明细」** 表格。
- **双报告对比**：勾选左侧任意两份报告，右侧自动切换为并排对比矩阵，顶部展示 3 格核心结论摘要带（实测吞吐、提交成功率、P99 延迟）及相对涨跌百分比。
- **三格式安全导出**：支持 `JSON`、`CSV`（含 UTF-8 BOM 及公式注入防护）与离线 `HTML`（内嵌矢量 SVG 曲线、分通道统计、SLA 结论与失败样本表）；开启 `SMS_LAB_AUTH_TOKEN` 时自动通过 `Authorization: Bearer` 请求头以 Blob 安全下载。

---

## 7. REST API、Prometheus 与 WebSocket 接口速查

所有 API 默认挂载于 `http://127.0.0.1:3100/api`，Prometheus 端点挂载于 `http://127.0.0.1:3100/metrics`。

### 7.1 全量 REST 接口清单

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/api/health` | 健康探针、平台版本号 (`v1.4.0`)、运行模式 (`mode`) 与全部挡板在线状态 |
| `GET` | `/api/auth/status` | 查询服务端是否启用 `SMS_LAB_AUTH_TOKEN` 及当前请求认证状态 |
| `GET` | `/api/audit-logs?limit=100` | 查询关键运维操作审计日志（`bind-host` 切换、通道启停/删除、规则变更等） |
| `GET` | `/metrics` | Prometheus OpenMetrics 指标输出 (`text/plain; version=0.0.4`)；启用 `SMS_LAB_AUTH_TOKEN` 时需携带 Bearer Token（可设 `SMS_LAB_METRICS_PUBLIC=1` 放行） |
| `GET` / `POST` | `/api/channels` | 查询通道列表 / 新增协议通道（支持 `connections: 1..200`、`enabled`、`keepConnected`） |
| `GET` | `/api/channels/pool-status` | 查询全部通道空闲常驻连接池实时状态（在线连接数 / 目标连接数 / 压测接管态 / 异常信息） |
| `PUT` / `DELETE` | `/api/channels/:id` | 更新通道 / 删除外部通道（内置 Mock 通道受保护返回 `400`） |
| `POST` | `/api/channels/:id/enabled` | 启用或停用指定通道（`{"enabled":true\|false}`）；停用时立即释放断开全部常驻及发压连接 |
| `POST` | `/api/channels/:id/connect` \| `disconnect` | 一键开启/关闭指定通道空闲常驻连接池（持久化 `keepConnected` 并立即并发建连或释放） |
| `POST` | `/api/channels/:id/test` | 测试指定通道 TCP 连接与协议登录鉴权耗时（测完即断） |
| `GET` / `POST` | `/api/templates` | 查询场景模板列表 / 新增自定义模板 |
| `PUT` / `DELETE` | `/api/templates/:id` | 更新模板 / 删除自定义模板（内置模板受保护返回 `400`） |
| `GET` / `POST` | `/api/plans` | 查询已保存压测方案 / 创建或覆盖保存压测方案 |
| `PUT` / `DELETE` | `/api/plans/:id` | 更新指定压测方案 / 删除压测方案 |
| `POST` | `/api/codec/preview` | 编码分片预览、UDH 头与商业计费条数 (`billingUnits`) 计算 |
| `POST` | `/api/send-single` | 单条（含超长分片）实发并校验回执及 Mock 重组一致性 |
| `POST` | `/api/conformance/run` | 在指定通道上串行回归全部场景模板并返回合规验收报告 |
| `GET` | `/api/load-tests/active` | 查询当前活跃压测任务与最新实时快照 |
| `GET` | `/api/load-tests/active/failures` | 查询当前活跃压测任务最新 100 条失败样本明细 |
| `POST` | `/api/load-tests/start` | 启动新压测任务（支持 `connectionsPerChannel: 1..200`、`useChannelConnections`、`channelDispatchMode`、`channelWeights`、`packetCaptureMode`/`loadWorkers`；并发双开互斥拒绝 `400`） |
| `POST` | `/api/load-tests/stop` | 优雅停止当前运行中的压测任务 |
| `POST` | `/api/load-tests/qps` | 运行中实时调整目标速率 (`{"targetQps": 200}`) |
| `GET` | `/api/load-tests` | 历史压测任务列表（最近 50 条） |
| `GET` / `DELETE` | `/api/load-tests/:id` | 获取报告详情（含每秒快照与失败样本）/ 删除报告 |
| `GET` | `/api/load-tests/:id/export?format=json\|csv\|html` | 导出指定格式离线报告 |
| `GET` | `/api/mock` | 查询 4 个 Mock 网关配置与累计收发统计 |
| `POST` | `/api/mock/:protocol/start` \| `stop` | 独立启动 / 停止 `cmpp2`/`cmpp3`/`sgip12`/`smgp3` Mock 网关 |
| `PUT` | `/api/mock/:protocol` | 热更新延迟、失败率、流控 `maxTps` 与回调端口等参数 |
| `GET` / `DELETE` | `/api/mock/inbox` | 查询（`?protocol=`）/ 清空 Mock MT 下行收件箱 |
| `POST` | `/api/mock/:protocol/push-mo` | 触发 Mock 网关向压测平台推送上行短信 (`DELIVER` / MO) |
| `GET` / `DELETE` | `/api/mo-inbox` | 查询（`?protocol=`）/ 清空上行 MO 记录收件箱 |
| `GET` / `POST` | `/api/stub/instances` | 查询全部挡板实例（含会话与 TPS 遥测）/ 新增自定义端口挡板 |
| `PUT` / `DELETE` | `/api/stub/instances/:id` | 更新挡板参数（`authMode`/`performanceMode`/`sgipCallbackPoolSize`/`maxWriteBufferBytes`/抖动等）/ 删除自定义挡板 |
| `POST` | `/api/stub/instances/:id/start` \| `stop` \| `reset-stats` | 启停指定挡板实例或清零其流量计数器 |
| `POST` | `/api/stub/bind-host` | 一键切换全部挡板监听地址（如 `{"host":"0.0.0.0"}`） |
| `POST` | `/api/stub/performance-mode` | 一键开关全部挡板高速压测模式（`{"enabled":true\|false}`） |
| `POST` | `/api/stub/reset-stats` | 一键清零全部挡板收发统计与规则命中计数 |
| `GET` | `/api/stub/telemetry?windowSec=3600` | 聚合与分实例/按 SP 账号 (`byAccount`) 实时 TPS、状态推送 RESP 延迟 (`reportRespAvgMs`/`P95`/`P99`)、会话与错误码统计（默认最多 3,600 秒） |
| `GET` | `/api/stub/telemetry/history?range=6h\|24h\|7d\|30d` | 查询 SQLite 1 分钟持久化长周期聚合趋势（含每分钟增量与回执 RESP 延迟；支持 `/export?format=csv\|json`） |
| `GET` / `POST` / `DELETE` | `/api/stub/archives` (`/:id`, `/:id/export`) | 挡板统计归档快照列表、手动创建归档、查看回放详情、导出 CSV/JSON 与删除 |
| `GET` | `/api/stub/records/inbox` & `/records/mo` (`.../export`) | 分页检索 SQLite 持久留存的 MT 收件箱与 MO 上行明细（按协议/方向/手机号/关键字/起止时间）并导出 CSV/JSON |
| `GET` | `/api/stub/events` (`/export`) | 分页检索客户上线/断开/鉴权拒绝/踢断/黑洞/告警/归档事件流水并导出 CSV/JSON |
| `GET` / `PUT` / `POST` | `/api/stub/retention` (`/prune`) | 查询/修改挡板数据留存天数与行数上限、自动归档开关、查看 SQLite 存储容量与一键清理过期数据 |
| `POST` | `/api/stub/instances/:id/sessions/:sessionId/kick` | 踢断指定活跃会话（`{"mode":"graceful"\|"rst"}`） |
| `POST` | `/api/stub/instances/:id/sessions/:sessionId/blackhole` | 切换单个会话黑洞静音（`{"enabled":true\|false}`） |
| `POST` | `/api/stub/instances/:id/accounts/:account/kick` | 按 SP 账号批量踢断全部在线连接 |
| `POST` / `GET` | `/api/stub/mo-batch/start` \| `stop` \| `status` | 批量 MO 上行压测发生器启停与实时进度查询 |
| `GET` / `PUT` / `POST` | `/api/stub/alert-config` (`.../test`) | 挡板异常 Webhook 告警策略读写与连通性测试 |
| `GET` / `POST` | `/api/stub/accounts/export\|import` & `/rules/export\|import` | SP 账号与挡板规则 JSON/CSV 批量导入导出（含 CSV 防公式注入与正则安全校验） |
| `GET` | `/api/stub/inbox/search` | 按 `?protocol=&phone=&keyword=&limit=` 检索挡板已收短信原文（用于自动化断言） |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/stub/accounts` (`/:id`) | SP 鉴权账号、IP 白名单、并发连接上限与 SGIP 回调路由 CRUD |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/stub/rules` (`/:id`) | 规则引擎（按手机号/关键词/账号定制拒收/超时/回执失败）CRUD |
| `POST` | `/api/stub/rules/reset-hits` | 清空规则引擎命中次数 |
| `GET` / `DELETE` | `/api/packets` | 查询抓包帧（支持 `protocol`/`direction`/`source`/`channelId`/`channelIds`/`q`/`limit`）/ 清空缓冲 |
| `GET` | `/api/packets/export?format=json\|txt` | 按同样过滤参数导出抓包审计证据文件 (`JSON` / `TXT`) |

### 7.2 常用命令行示例

```bash
# 1. 一键运行全场景合规性自动化验收
curl -X POST http://127.0.0.1:3100/api/conformance/run \
  -H "Content-Type: application/json" \
  -d '{"channelId":"ch-mock-cmpp2","phone":"13800138000"}'

# 2. 按多个压测通道检索抓包并导出 TXT 证据
curl "http://127.0.0.1:3100/api/packets?channelIds=ch-mock-cmpp2,ch-mock-sgip12&limit=100"
curl -o packets.txt "http://127.0.0.1:3100/api/packets/export?format=txt&channelIds=ch-mock-cmpp2"

# 3. 模拟推送一条电信 SMGP 3.0 上行长短信 MO
curl -X POST http://127.0.0.1:3100/api/mock/smgp3/push-mo \
  -H "Content-Type: application/json" \
  -d '{"srcPhone":"13300133001","destId":"10690004","content":"TD 退订测试"}'
```

### 7.3 WebSocket 实时事件 (`/ws`)

连接 `ws://127.0.0.1:3100/ws` 后，服务端推送 JSON 消息 `{ "type": "<event>", "payload": ... }`：
- `hello`：连接成功握手确认
- `metrics_tick`：压测期间每秒推送 `MetricsSnapshot`
- `run_state`：压测任务状态流转（`running` → `draining` → `completed` / `stopped` / `failed`）
- `mock_inbox`：Mock MT 下行收件箱新增或分片重组更新 (`MockInboxItem`)
- `mo_message`：收到网关上行 MO 短信或长上行重组更新 (`MoMessageItem`)
- `stub_telemetry`：运营商挡板每秒遥测快照推送（含总/分运营商 TPS、峰值、活跃会话与错误码分布）
- `channel_pool_status`：通道空闲常驻连接池实时状态变化推送（在线数、建连/异常/压测接管态）
- `packet_batch`：抓包缓冲批量推送（每 150ms 最多 40 帧）

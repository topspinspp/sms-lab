# 更新日志 (Changelog)

本文件记录 **SMS-Lab（中国三大运营商短信协议压力测试平台）** 各版本的核心变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

---

## [1.0.0] - 2026-12-01 (正式封版 Release)

### 新增 (Added)
- **三大运营商全双工二进制协议栈**：
  - 完整实现 **CMPP 2.0 / CMPP 3.0**、**SGIP 1.2**（含 SP 侧双向异步状态报告与上行 `DELIVER` 回调服务器）与 **SMGP 3.0**（TLV 扩展与 10B 二进制 MsgID 状态报告）。
  - 支持单包多收件人群发（`batchPhonesPerSubmit: 1..100`）、被叫号码自动补全 `86` 前缀（`autoPrefix86`）与接入码扩展码后缀拼接（`extCode`）。
- **全场景编码与长短信无损拆分实验室**：
  - 基于 `Intl.Segmenter` 的字素簇安全切分，支持 `Auto`、`UCS-2 (UTF-16BE)`、`GB18030`、`GBK`、`ASCII` 与 `6 字节 / 7 字节` UDH，实时 140B 分片刻度尺与商业计费条数 (`billingUnits`) 估算。
  - 新增自定义场景模板 CRUD（`POST` / `PUT` / `DELETE /api/templates`）与 **一键全场景协议合规性自动化验收**（`POST /api/conformance/run`）。
- **企业级压测编排、SLA 熔断与 Webhook 告警**：
  - 支持 `constant` / `step` / `burst` / `fixed_count` 四种施压模式及运行中动态调速（`POST /api/load-tests/qps`）。
  - 支持限速口径切换（`logical` 逻辑短信/s vs `pdu` 底层 PDU/s）、自定义号码池粘贴与 `.txt`/`.csv` 导入、压测方案保存/复用（`/api/plans`）与历史报告一键复压。
  - 新增实时 **SLA 断言与自动熔断**（成功率、P99 延迟、连续失败上限）、最近 100 条 **失败样本留样**（`GET /api/load-tests/active/failures`）与完成 **Webhook 告警**（钉钉 / 企业微信 / 飞书 / 通用 JSON）。
- **内置 4 协议 Mock 网关与上行 MO 反向模拟**：
  - 支持独立启停、延迟/失败率/TPS 限速注入，新增 **上行短信 (MO) 推送模拟**（`POST /api/mock/:protocol/push-mo`）与长上行 UDH 重组（`GET/DELETE /api/mo-inbox`、WebSocket `mo_message`）。
- **全链路报文抓包审计、Prometheus 监控与多格式报告**：
  - 抓包审计支持按手机号/MsgID/Seq/Hex 全链路检索、**按压测通道多选过滤与一键同步压测通道**、`↑/↓` 键盘切帧以及 `JSON` / `TXT` 证据导出（`/api/packets/export`）。
  - 历史报告支持双报告并排对比及 `JSON` / `CSV`（UTF-8 BOM）/ 离线 `HTML`（SVG 曲线）导出。
  - 新增 `GET /metrics` Prometheus 监控指标接口；`GET /api/health` 返回运行版本号 `version`。
- **生产运维、容灾与一键封版打包**：
  - 基于 `node:sqlite` (WAL) 持久化，支持旧版库自动列迁移（`ensureColumn`）、`SIGINT`/`SIGTERM` 优雅停机与宕机残留任务启动自愈（`recoverInterruptedRuns`）。
  - 提供根目录 `Dockerfile`、`docker-compose.yml` 与 `scripts/package-release.mjs`（一键输出仅含生产运行依赖的 `.tar.gz` / `.zip` 离线发布包、跨平台启动脚本及 `SHA256SUMS.txt`）。

### 修复与安全加固 (Fixed & Security)
- 修正 `CMPP_SUBMIT`（2.0 / 3.0）帧体精确字节长度计算，消除尾部多余零填充，避免对接真实移动 ISMG 时触发 `Result=1` 消息结构错。
- 修复三网协议客户端在突发高并发 `Promise.all` 下 `acquireWindow()` 与 `pendingSubmits.set()` 之间的微任务间隙导致的滑动窗口越界问题（引入同步 `windowReserved` 槽位预留）。
- 修复 `SgipCallbackServer.retain()` 并发握手时的 `EADDRINUSE` 端口监听竞态与重启后反向回调连接自动重建问题。
- 修正 `MetricsCollector` 将在途未响应报文计入成功率分母引起的 SLA 误报熔断，并支持单包多收件人场景下待回执计数器按人数精确递减与 Mock 收件箱唯一键隔离（`${protocol}:${msgId}:${phone}`）。
- 修正 `DynamicRateLimiter.consumeExtra` 长短信扣减负令牌上限，防止长时间发包停顿；为 `startRun` 增加同步互斥锁防止并发双开任务。
- 补充 `SGIP_DELIVER` 抓包解码字段与摘要；加固 CSV 导出公式注入防护、HTML 导出单引号/XSS 转义、Webhook `http(s)://` 协议白名单、内置 Mock 通道/模板 API 防删校验、WebSocket 连接异常与背压保护及 Express 畸形 JSON 400 处理。

### 验证 (Verified)
- 全量 6 个测试套件覆盖单元测试、编码边界、二进制协议编解码、安全与并发校验、WebSocket/数据库迁移、故障注入、容灾自愈与超长压力。

# SMS-Lab · 中国三大运营商短信协议压力测试平台 (`v1.0.0`)

全功能、开箱即用、可独立部署的中国三大运营商短信协议压力测试、全场景仿真与协议调试平台，完整支持：

- **中国移动**：CMPP 2.0 & CMPP 3.0
- **中国联通**：SGIP 1.2（含 SP 侧双向异步状态报告与上行短信回调服务器，支持回调断链自动重建）
- **中国电信**：SMGP 3.0（含 TLV 长短信扩展与 10B 二进制 MsgID 回执）

---

## 核心特性

1. **全场景编码、商业计费条数与长短信无损拆分**
   - 严格遵循 `140` 字节底层 PDU 上限，支持 `Auto` / `UCS-2 (UTF-16BE)` / `GB18030` / `GBK` / `ASCII`。
   - 基于 `Intl.Segmenter` 字素簇边界安全切分，支持 `6 字节 (IEI=0x00)` 与 `7 字节 (IEI=0x08)` UDH；7 字节 UDH 下 UCS-2 载荷自动对齐偶数 `132` 字节，杜绝半个 UTF-16 代理对或复合 Emoji (`👨‍👩‍👧‍👦`, `👍🏽`, `🇨🇳`, `1️⃣`, `❤️‍🔥`)、CJK 扩展 B/C 生僻字 (`𠮷𠀀𪚥`) 被拆裂。
   - 自动估算运营商商业计费条数（UCS-2 `70/67`、ASCII `140/134`），检测 GBK 不可映射字符、NUL/零宽字符及 `\r\n` 换行风险。
   - 支持 **自定义场景模板 CRUD 管理** 及 **一键全场景协议合规性自动化验收**。

2. **高并发压测引擎与 SLA 自动熔断**
   - 支持恒定 (`constant`)、阶梯 (`step`)、脉冲 (`burst`)、固定总量 (`fixed_count`) 四种施压模式，支持运行中动态调速 (`POST /api/load-tests/qps`)。
   - 支持 **限速口径切换**（逻辑短信/s vs 底层 PDU/s）、**单包群发多号码**（`batchPhonesPerSubmit: 1..100`）、被叫 **`+86` 前缀规范化**、SP **扩展码后缀拼接 (`extCode`)**，以及顺序/随机/**自定义号码池（粘贴 + `.txt`/`.csv` 导入）**。
   - 内置 **压测方案 (`plans`) 保存与复用**、**历史报告一键复压**、**SLA 断言（最低成功率 / 最大 P99 延迟 / 最大连续失败）与自动熔断停压**、最近 100 条**失败与异常回执样本留样**，以及完成后自动推送 **Webhook 告警通知**（兼容钉钉、企业微信、飞书及通用 JSON）。

3. **内置三大运营商 Mock 网关（含上行 MO 反向模拟）**
   - 开箱内置 CMPP 2.0 (`7890`)、CMPP 3.0 (`7891`)、SGIP 1.2 (`8801`，自动连接回调 `:8802`)、SMGP 3.0 (`8890`)。
   - 支持热调节 Submit/Report 延迟、失败率、流控 TPS 上限 (`maxTps`)；内置 MT 收件箱（上限 200 条）自动重组长短信。
   - 支持 **上行短信 (MO) 反向推送模拟**（支持长上行拆分与 UDH 重组），实时推送至 `moInbox` 与 `/ws`。

4. **全链路报文抓包审计、Prometheus 监控与安全加固**
   - 抓包环形缓冲（上限 500 帧）支持 **全链路关键词检索**（手机号 / MsgID / Sequence / 字段值 / Hex）、**按压测通道多选过滤 + 一键同步当前压测通道**、`↑/↓` 键盘切帧，以及 `JSON` / `TXT` 证据导出。
   - 暴露标准 `GET /metrics` Prometheus 指标端点，提供亮/暗/跟随系统主题切换、双历史报告并排对比及 `JSON` / `CSV`（防公式注入 + UTF-8 BOM）/ 离线 `HTML`（XSS 转义 + 内嵌 SVG 曲线与 SLA 失败样本）报告导出。
   - 持久化基于 Node.js 原生 `node:sqlite`（WAL 模式），支持旧表结构无损自动迁移（`ensureColumn`）、`SIGINT`/`SIGTERM` 优雅停机及启动时宕机残留任务自动恢复（`recoverInterruptedRuns`）。

---

## 快速启动

```bash
# 1. 安装依赖（要求 Node.js v22.13+ 或 v24+）
npm install

# 2. 运行后端全量单元测试、安全/韧性/并发集成测试 (6 个套件, 38 项测试)
npm test

# 3. 编译构建全部工作区 (shared + backend + frontend)
npm run build

# 4. 运行 Playwright 全栈 UI 端到端冒烟测试 (7 项端到端用例，首次运行需安装 Chromium: npx playwright install chromium)
npm run test:e2e

# 或一键执行全部前后端测试
npm run test:all

# 5. 启动生产服务 (默认端口 http://127.0.0.1:3100)
npm start

# 6. 一键校验构建、测试并封版生成离线发布包 (release/sms-lab-v1.0.0.tar.gz & .zip)
npm run release

# 或开发模式（同时启动后端热重载与 Vite 前端 dev server http://localhost:5173）
npm run dev
```

使用 Docker 一键启动：

```bash
docker compose up -d --build
```

---

## 文档导航

- [用户操作手册 (docs/USER_MANUAL.md)](docs/USER_MANUAL.md) — 控制台使用、全场景长短信/Emoji/生僻字与合规验收、方案保存与 SLA 压测编排、MO 上行、抓包通道过滤及全量 API/WS 速查
- [部署文档 (docs/DEPLOYMENT.md)](docs/DEPLOYMENT.md) — 离线发布包部署、Windows/Linux systemd/Nginx/Docker 部署与真实运营商网关网络配置
- [运维文档 (docs/OPERATIONS.md)](docs/OPERATIONS.md) — 有界内存模型、Prometheus `/metrics` 告警、SQLite 热备份与旧库迁移、高并发调优及三大运营商错误码 SOP
- [版本发布说明 (RELEASE_NOTES.md)](RELEASE_NOTES.md) — `v1.0.0` 封版能力清单、缺陷与安全修复汇总、验证报告与产物校验指引
- [更新日志 (CHANGELOG.md)](CHANGELOG.md) — `v1.0.0` 完整变更记录

---

## CI/CD 自动化流水线

仓库已配置 GitHub Actions 工作流：

- **持续集成 ([`.github/workflows/ci.yml`](.github/workflows/ci.yml))**：在推送 `main`/`master` 或提交 PR 时，自动执行 `npm run build`、`npm test`、Playwright 端到端冒烟回归（`npm run test:e2e`）及 `docker build` 镜像构建校验；失败时自动上传 `playwright-report/` 诊断报告。
- **自动发版 ([`.github/workflows/release.yml`](.github/workflows/release.yml))**：推送 `v*` 标签（如 `v1.0.0`）时，在全量测试与 E2E 通过后自动打包生成 `.tar.gz`、`.zip`、`SHA256SUMS.txt` 并发布 GitHub Release。

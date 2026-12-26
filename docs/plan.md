# RelayBench 开发记录与进度

更新：2026-12-26 · 仓库：`baipiaoshe/RelayBench` · 线上地址：https://ai.baipiaoshe.xyz/ · `[x]` 已完成，`[ ]` 待完成。

## 1. 基础架构与数据模型

- [x] Node.js + SQLite 本地服务（`local.js`、`db.js`）与 Cloudflare Workers + D1 构建入口（`build.js`、`cloudflare.config.ts`），生产运行时零第三方依赖。
- [x] 区分内存演示库（`CLEAN=0`）与本地持久库（`CLEAN=1`，`relay.sqlite`），提供套件、站点成绩和官方基准 JSON 示例。
- [x] 定义站点、套件、样本清单、评测批次、逐次请求、官方基准、用户账号、题库、抽题会话、前端自测与统计视图（`docs/schema.sql`）。
- [x] 补齐 HTTP 安全响应头（CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy`）、请求体上限与超时保护。

## 2. 站点申请、账号认证与发信

- [x] 站点申请支持名称、HTTPS Base URL、邮箱验证码与地址规范化去重，未审核站点不入榜。
- [x] 用户邮箱注册登录（PBKDF2-SHA256 + 7 天会话），账号每日提交限额与 IP 级频次/每日限流。
- [x] 管理员令牌（`ADMIN_TOKEN`）、普通用户会话（`user_sessions`）与 Ed25519 上传验签（`UPLOAD_PUBLIC_KEY`，兼容 Base64 SPKI / PEM / `ssh-ed25519`）三域权限隔离；管理员不设提交与 IP 限额。
- [x] 零依赖跨运行时 SMTP 客户端（`src/smtp.js` + `node-smtp.js`），支持 SMTPS（465）、STARTTLS（587）、`AUTH PLAIN` / `AUTH LOGIN`，兼容 Cloudflare Workers `cloudflare:sockets` 并保留可选 Resend 回退；已完成阿里云新加坡 SMTP 实测送达 Gmail。
- [ ] 定期清理过期限流记录与过期会话。

## 3. 评测、前端自测与防作弊

- [x] 四类状态统计与计分规则：`stop`/`end_turn` 判分，`length`/`max_tokens` 记截断计 0，其余异常结束与请求失败计 0；重试计入实际请求与 Token 消耗，缺失用量不伪造为 0。
- [x] 离线 EvalScope 题库导出与 `sha256` 去重校验脚本（`scripts/export_evalscope_bank.py`），内置 400 题公开题库（`data/question_bank.json`）及私有题库模板（`data/private_bank.example.json`）。
- [x] 纯 JS 同构评分器（`src/scorers.js`），与本地 EvalScope 容器实测结果抽样核对一致。
- [x] 浏览器直连自测与后端盲评：Key 仅留存在浏览器内存，测完即清；单次限抽 10–50 题且跨 5 维度自动均衡抽取；支持思考模型 `reasoning_content` / `thinking` 首字计时。
- [x] 多层防作弊引擎（`src/anticheat.js`）：私有题匿名混抽、选择题选项随机重排、参数化动态出题、3 轮上下文拆分探针、SHA-256 域分离 Merkle Tree 承诺与 `POST /admin/merkle-proof` 单题验证、并发会话防爬与动态弃考时限（`180s + 45s/题`，24h 弃考 3 次冷却）。
- [x] 先审后公开队列：支持「通过并入主榜」「发布为官方基准」「仅公开自测墙」「拒绝」，并支持管理员直接自测上报官方基准数据。
- [ ] 支持工具调用等非文本任务的结束原因细化与 P95 延迟统计。

## 4. 榜单与可视化

- [x] 双五维多边形雷达图：拆分为「中转站评测维度（服务质量与稳定性）」与「模型智能度维度（EvalScope 五维）」，蓝色中转站与黄色官方实测同图对比（官方按真实实测分绘制，不假定 100 分），支持「拆开看」分轴条对比与图例显隐切换。
- [x] 排行榜、筛选与搜索、异常预警弹窗、多站横向对比栏、历史走势叠加官方虚线、得分与 Token 消耗效率前沿散点图，以及全视图分页。
- [x] 深色/浅色主题切换。

## 5. 测试与上线

- [x] `npm run audit`、`npm test`（18 项单测）、`python3 docs/test_schema.py`、Chrome 冒烟测试与 `wrangler deploy --dry-run` 打包检查通过。
- [ ] 在 Cloudflare 生产环境创建 D1、初始化 `docs/schema.sql`、注入生产 Secrets 并导入公私题库。
- [ ] 确认开源许可证并配置 GitHub Actions CI。

## 相关入口

[使用说明](../README.md) · [数据库结构](schema.sql) · [导入示例](../examples/) · [后端接口](../src/api.js) · [前端代码](../src/app.js)

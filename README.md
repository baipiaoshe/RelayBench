# RelayBench

中转站 API 真实能力与稳定性评测榜，基于 Node.js + SQLite 开发，可直接部署到 Cloudflare Workers + D1。

- **在线地址**：https://ai.baipiaoshe.xyz/

公开站点只保存脱敏评测指标，不存储模型 API Key，后端也不代理或主动请求外部投稿地址。

## 功能概览

- **双五维多维对比图**：首页提供两张独立的五边形雷达图，支持 Top-5 站点切换和「拆开看」分轴条对比：
  - **中转站评测维度**：综合得分、正常完成率、防截断表现、结束规范率、请求可用率；
  - **模型智能度维度（EvalScope 五维）**：数学推理（GSM8K）、综合知识（MMLU）、中文理解（C-Eval）、逻辑科学（ARC）、指令遵循（IFEval）。
  - 蓝线为选中中转站实测，黄虚线为官方直连实测（按真实得分绘制，不假定官方为 100 分）。
- **排行榜、趋势与消耗分析**：支持按测试批次和模型切换榜单、搜索与异常筛选、多站横向对比、历史走势叠加官方对照虚线、得分与 Token 消耗散点图（标注效率前沿），以及主榜、历史明细和管理后台分页。
- **浏览器直连自测与后端盲评**：用户填入自有 API Key 后，由浏览器直接请求目标中转站；Key 在点击开始时即清空输入框，测完或中止立即从内存清除，绝不发往后端。后端仅接收回复正文与延迟/TTFT/Token/`finish_reason`，用纯 JS 评分器（[src/scorers.js](src/scorers.js)）判分后立即丢弃正文，只落库脱敏成绩。
- **多层防作弊机制**（[src/anticheat.js](src/anticheat.js)）：
  - **公私分离题库**：内置 400 题 EvalScope 公开题库（[data/question_bank.json](data/question_bank.json)），支持管理员独立维护私有防作弊题库（`visibility="private"`），按 `sha256` 去重防重复导入；
  - **选项随机重排**：对 MMLU / C-Eval / ARC 选择题在会话内随机打乱 A/B/C/D 顺序并重算正确答案（自动跳过“以上都是”等位置指代题）；
  - **参数化动态出题**：每次抽题实时生成随机数字与约束的数学、状态追踪或格式题，避免静态查表；
  - **3 轮拆分探针**：通过 3 轮连续对话拼装上下文条件，识别单轮指纹路由和暗中截断历史上下文的中转站（拆分探针单独计入防作弊核验，不污染标准 EvalScope 五维智能分）；
  - **Merkle Tree 承诺与举证**：公有库、私有库、抽题会话和盲评结果均生成域分离 SHA-256 Merkle Root，管理员可通过 `POST /admin/merkle-proof` 导出任意单题的 `O(log N)` 证明；
  - **动态弃考限制**：按 `180s + 45s/题`（10 题约 10.5 分钟，50 题封顶 40 分钟）计算提交时限；禁止普通账号并发开多个未提交会话（`409`）；24 小时内超时未交达到 2 次在后台标黄，达到 3 次冷却 24 小时（`429`）。
- **账号限流与权限隔离**：
  - 前端自测需先通过邮箱验证码注册并登录（PBKDF2-SHA256 密码哈希 + 7 天会话）；单次抽题限定 10–50 题，由后端从 5 个维度自动均衡抽取；
  - 普通账号默认每天最多提交 3 份自测（`USER_DAILY_SUBMIT_LIMIT`），并受 IP 级频次与每日上限约束（`IP_DAILY_SUBMIT_LIMIT`，默认 6 份/天）；
  - 管理员令牌（`ADMIN_TOKEN`）与普通用户会话、`POST /upload` 的 Ed25519 验签三域完全隔离；管理员不受提交配额、IP 限流和弃考冷却约束，且可直接发起「官方基准自测」上报至官方对照曲线。
- **通用 SMTP 发信**：零第三方依赖 SMTP 客户端（[src/smtp.js](src/smtp.js) + [node-smtp.js](node-smtp.js)），兼容 Node.js 与 Cloudflare Workers（`cloudflare:sockets`），支持 SMTPS（465）和 STARTTLS（587）、`AUTH PLAIN` / `AUTH LOGIN`，同时保留可选 Resend 回退。
- **先审后公开**：普通自测默认进入 `pending` 队列，管理员核验 `session_id`、返回模型名差异、防作弊分差、弃考记录与 Merkle Proof 后，可选择「通过并入主榜」「发布为官方基准」「仅公开自测墙」或「拒绝」。

## 快速开始

环境要求：Node.js 24 LTS（或 `>= 22.19.0`）。

```sh
npm ci
cp .env.example .env
```

本地启动：

```sh
# 演示模式（内存库，内置 6 家演示站点与 3 个模型，管理令牌默认 demo，演示账号 demo@relaybench.local / demo123456）
npm run dev

# 持久化模式（创建 relay.sqlite，不含演示数据）
CLEAN=1 npm run dev
```

访问 `http://127.0.0.1:8787`。本地空库启动时，[db.js](db.js) 会自动导入 [data/question_bank.json](data/question_bank.json)；若本机存在 `data/private_bank.json` 也会一并导入。未配置 `SMTP_HOST` 或 `RESEND_KEY` 时，验证码会打印在启动终端中。

## 环境变量说明

完整模板见 [.env.example](.env.example)，本地启动 [local.js](local.js) 会自动加载根目录 `.env`（命令行显式传入的环境变量优先级更高）。

| 变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `CLEAN` | `0` 使用内存演示库，`1` 使用持久化 `relay.sqlite` | `0` |
| `HOST` / `PORT` | 本地监听地址与端口 | `127.0.0.1` / `8787` |
| `ADMIN_TOKEN` | 管理员令牌（生产请使用高熵随机串） | 演示模式 `demo` |
| `CODE_SECRET` | 邮箱验证码哈希密钥（建议 32 字节以上随机串） | 启动随机生成 |
| `UPLOAD_PUBLIC_KEY` | `POST /upload` 验签用 Ed25519 公钥（支持 Base64 SPKI、PEM、`ssh-ed25519`） | 空 |
| `LOCAL_PUBLIC_ORIGIN` | 反向代理后的外部 HTTPS 源地址（用于 `/upload` 验签对齐） | `http://127.0.0.1:8787` |
| `SMTP_HOST` / `SMTP_PORT` | SMTP 服务器地址与端口（465 或 587；Workers 不支持 25 端口） | 空 / `465` |
| `SMTP_SECURE` / `SMTP_STARTTLS` | `465` 设为 `true`，`587` 设为 `false`（`auto` 自动升级 STARTTLS） | `true` / `auto` |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | SMTP 账号、密码/授权码、发件人地址 | 空 |
| `RESEND_KEY` / `FROM` | 可选回退：未配置 `SMTP_HOST` 时使用 Resend API 发信 | 空 |
| `USER_DAILY_SUBMIT_LIMIT` | 单账号每日自测提交上限 | `3` |
| `IP_DAILY_SUBMIT_LIMIT` | 单 IP 每日自测提交上限 | `6` |

## 题库导出、校验与导入

线上运行只依赖静态 JSON 题库与纯 JS 评分器，不依赖 Python 环境。每道题按 `sha256(utf8(dataset + "\0" + prompt.trim() + "\0" + scorer + "\0" + answer))` 计算唯一内容哈希，导入时校验哈希并自动跳过重复项。

### 1. 校验与维护题库

- 仓库内置 400 题公开题库 [data/question_bank.json](data/question_bank.json)（GSM8K / MMLU / C-Eval / ARC / IFEval 各 80 题）。
- 如需维护私有防作弊题库，复制 [data/private_bank.example.json](data/private_bank.example.json) 为 `data/private_bank.json`（已被 `.gitignore` 忽略，**切勿提交到公开仓库**），编辑后重算哈希并校验：

```sh
python3 scripts/export_evalscope_bank.py --rehash data/private_bank.json
python3 scripts/export_evalscope_bank.py --validate data/question_bank.json
```

如需从本机 EvalScope 环境重新导出公开题库，可直接运行 [scripts/export_evalscope_bank.py](scripts/export_evalscope_bank.py)：

```sh
python3 scripts/export_evalscope_bank.py \
  --datasets gsm8k,mmlu,ceval,arc,ifeval \
  --limit 80 --seed 42 \
  --output data/question_bank.json
```

### 2. 导入到数据库（含线上 Cloudflare D1）

可在管理后台直接上传 JSON，或通过命令行调用 `POST /import`：

```sh
curl -sS -X POST https://board.example/import \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @data/question_bank.json

curl -sS -X POST https://board.example/import \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @data/private_bank.json
```

管理后台同样支持导入标准化套件与成绩示例：[examples/suite.json](examples/suite.json)、[examples/run.json](examples/run.json)、[examples/official.json](examples/official.json)。

## 计分规则

- `stop` / `end_turn` 参与 0–1 判分；
- `length` / `max_tokens` 记为截断，计 0 分；
- 其他未知 `finish_reason` 记为结束异常，计 0 分；
- 请求超时、限流、网络或 HTTP 错误记为失败，计 0 分；
- 每题按末次尝试计分，全部请求（含重试）计入消耗与异常率；缺失或全 0 用量如实展示覆盖数，不伪造为 0。

## 主要接口

- **公开只读**：`GET /data`、`GET /runs`、`GET /selftests`、`GET /quiz/bank`、`GET /stations`、`GET /samples`、`GET /run`
- **认证与自测**：`POST /code`、`POST /apply`、`POST /auth/register`、`POST /auth/login`、`POST /auth/logout`、`GET /auth/me`、`POST /quiz/start`、`POST /quiz/submit`
- **管理员（`Authorization: Bearer $ADMIN_TOKEN`）**：`POST /admin`、`POST /review`、`POST /admin/selftests`、`POST /admin/selftests/review`、`POST /admin/merkle-proof`、`POST /import`
- **签名上传（Ed25519）**：`POST /upload`（仅接受 `type: "run"`，需携带 `x-relay-time` 与 `x-relay-signature`）

## 测试与检查

```sh
npm run audit                                                      # 依赖漏洞检查
npm test                                                           # 接口、评分器、SMTP 与防作弊单测
python3 docs/test_schema.py                                        # SQLite Schema 与视图校验
python3 scripts/export_evalscope_bank.py --validate data/question_bank.json
npm run smoke                                                      # 演示服务运行中用本机 Chrome 做页面冒烟测试
```

## 部署

### Cloudflare Workers + D1

配置文件见 [cloudflare.config.ts](cloudflare.config.ts)。

```sh
npx wrangler d1 create relaybench
npx wrangler d1 execute relaybench --remote --file=docs/schema.sql
npm run cf:build
npx wrangler deploy
```

部署前在 Cloudflare 注入 Secrets（`ADMIN_TOKEN`、`CODE_SECRET`、`UPLOAD_PUBLIC_KEY` 及 `SMTP_*`），部署后通过 `POST /import` 导入公开题库与私有防作弊题库。

### 自托管 Node.js

设置 `.env` 中 `CLEAN=1` 和 `LOCAL_PUBLIC_ORIGIN=https://<你的域名>`，用 Nginx / Caddy 等反向代理终结 HTTPS 并覆盖写入真实客户端 IP 到 `cf-connecting-ip`，再用 `systemd` / `pm2` 运行 `node local.js` 并定期备份 `relay.sqlite`。

## 目录结构

```text
src/
  api.js           # 全部后端接口、权限隔离、限流与盲评逻辑
  anticheat.js     # Merkle Tree、选项重排、参数化动态题、多轮拆分探针与弃考时限
  scorers.js       # 纯 JS 同构评分器（MCQ / 数学 / IFEval / 精确与正则）
  smtp.js          # 跨运行时 SMTP 协议客户端（支持 cloudflare:sockets）
  index.html       # 前端页面骨架
  style.css        # 深浅色主题与响应式样式
  app.js           # 双五维雷达图、榜单、走势、散点图、自测执行器与管理后台
local.js           # 本地 Node HTTP 服务、.env 加载与演示数据初始化
node-smtp.js       # Node.js TCP/TLS SMTP 套接字适配器
db.js              # 本地 node:sqlite 封装与自动建表/导题
build.js           # 将 src/ 内联构建为单文件 worker.js 并附加安全响应头
docs/              # 数据库 Schema、视图测试与开发记录
data/              # 公开 EvalScope 题库与私有题库示例模板
examples/          # 套件、站点成绩与官方基准导入示例
scripts/           # EvalScope 题库离线导出与哈希校验脚本
```

详见 [开发记录与进度](docs/plan.md)。

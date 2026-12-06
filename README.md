# tgseek

一个注重安全边界的 Telegram 群组 AI 助手：AI 动态出题入群验证、自然语言群管、分域权限（Scoped RBAC）、单群隔离记忆，以单个二进制运行在无 Shell 的 Distroless 容器里。默认人设是「本鲸」——一条会发贴纸的蓝色大肥鱼。

- **运行时**：TypeScript + Bun（`bun build --compile` 单二进制）+ `bun:sqlite`（WAL）
- **镜像**：`oven/bun:1-debian` 构建 → `gcr.io/distroless/cc-debian13:nonroot` 运行（UID 65532）
- **模型网关**：首发 [OpenCode Go](https://opencode.ai/docs/go/)，同时支持任意 OpenAI / Anthropic / Gemini 协议兼容的供应商，可在运行时热切换
- **运行时依赖**：仅 `grammy`、`@grammyjs/auto-retry`、`zod`

完整设计见 [docs/spec.md](docs/spec.md)。

## 功能（Phase 1）

| 能力 | 说明 |
| --- | --- |
| 入群验证 | 直接入群：先禁言再在群内出题；审批入群：私聊申请人出题，通过即批准。容量 5 的 AI 题池 + 本地参数化题库兜底，抽题零等待，被批量涌入时上游请求速率仍有上限。答错 2 次或超时则软踢出 / 拒绝申请 |
| 自然语言群管 | 回复一条广告说「禁言他一天并把他刚发的广告全删了」，机器人会拿到被回复者 ID 和其 10 分钟内的全部消息 ID，一次完成禁言和批量删除 |
| 分域权限 | `chat` / `mod` / `acl` / `task` / `system` 五级能力，按 `global`、`chat:*`、`channel:*`、`dm:*` 作用域授予；主人用自然语言授权，例如「给本群管理员开通 chat 和 mod」 |
| 记忆 | 每个群/私聊各自独立的长期记忆，FTS5 trigram（≥3 字）+ LIKE（1–2 字）混合检索，不同会话之间互不可见 |
| 主人私聊 | 管理模型供应商与 API Key、连通性探针（推理 + Tool Calling 两步）、槽位热切换、全局人设、跨群只读巡检 |
| 静默归档 | 群消息、频道帖子全部落库（媒体用占位符），为批量删除、后续的日报/周报提供数据 |
| 富文本 | Telegram HTML 白名单清洗、4000 字安全分片（自动闭合与重开标签）、实体解析失败时自动降级为纯文本 |
| 本鲸人设 | 自称「本鲸」的蓝色大肥鱼，日常吃货、干活时切换成冷静的工程师；每个群每 30 分钟按 40/40/20 权重切换一次精神状态（饿昏头 / 死鱼眼吐槽 / 半睡半醒），避免语气千篇一律。新群默认唤醒词：本鲸、大肥鱼、肥鱼、胖头鱼、鲸鱼娘 |
| 贴纸 | 启动时同步 `deepseek_whale_girl` 贴纸包。模型在回复里写 `<whale-sticker id="s1"/>`，发送前标签一定会被剥离，文字发出后再补发对应贴纸；每个群 60 秒冷却。贴纸的语义由主人在私聊里标注 |

## 安全模型

权限不依赖提示词，而是在代码里设三道硬防线：

1. **入站门控**：没有 `chat` 权限的私聊，在写库和调用模型之前就被静默丢弃。
2. **工具裁剪**：模型只能看到调用者有权使用的工具，看不到的工具连名字都不会出现在请求里。
3. **执行器复核**：每次工具调用都按可信上下文重新鉴权；`chat_id` / `scope_key` 由执行器注入，模型传来的同名参数会被直接剥离；群管工具禁止作用于主人、机器人自身和本群管理员。

`system` 能力硬编码为只有 `OWNER_TG_ID` 拥有，不会写入数据库；所有 `sys_*` 工具只在主人私聊中可用。

## 快速开始

### 1. 准备机器人

在 [@BotFather](https://t.me/BotFather) 中：

- 创建机器人，拿到 Token；
- `Bot Settings → Group Privacy → Turn off`（否则机器人看不到普通群消息）；
- 把机器人拉进群，设为管理员并勾选 **删除消息**、**封禁用户**、**邀请用户**（审批入群需要）。

### 2. 配置并启动

```bash
git clone https://github.com/DejavuMoe/tgseek.git && cd tgseek
cp .env.example .env        # 填写 TG_BOT_TOKEN、OWNER_TG_ID、OPENCODE_GO_API_KEY、OPENCODE_GO_DEFAULT_MODEL
mkdir -p ./data && sudo chown 65532:65532 ./data
docker compose up -d --build
docker compose logs -f
```

`OPENCODE_GO_API_KEY` 与 `OPENCODE_GO_DEFAULT_MODEL` 只在数据库里还没有供应商时作为种子写入，之后的修改都在主人私聊里完成，不需要重建镜像。

### 3. 和机器人对话

私聊机器人（只有主人默认有权限），例如：

- 「测试一下 opencode-go 的 kimi-k3 能不能用，顺便列出可用模型」
- 「把 chat 槽位切到 opencode-go 的 &lt;模型 ID&gt;」（切换前会自动跑探针，不通过就不切）
- 「列出你所在的所有群」「看看 -100123456 最近在聊什么」
- 「在 chat:-100123456 给 tg_admin 开通 chat 和 mod」「让这个群所有人都能和你聊天」
- 发一张贴纸并说「这张是捧碗讨白饭」，或回复某张贴纸下达说明；「列出还没标注语义的贴纸」「同步一下贴纸包」

在群里 @ 机器人、回复机器人，或命中自定义唤醒词即可对话；有 `mod` 权限的成员可以用自然语言调整本群的验证开关、超时、唤醒词、随机接话概率和免打扰时段。

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `TG_BOT_TOKEN` | 是 | — | BotFather 签发的 Token |
| `OWNER_TG_ID` | 是 | — | 主人的数字 Telegram ID |
| `OPENCODE_GO_API_KEY` | 首次启动 | — | 种子供应商 API Key |
| `OPENCODE_GO_DEFAULT_MODEL` | 首次启动 | — | 四个逻辑槽位（chat / guard / digest / planner）的初始模型 |
| `OPENCODE_GO_PROTOCOL` | 否 | `openai` | `openai` / `anthropic` / `gemini` |
| `OPENCODE_GO_BASE_URL` | 否 | 按协议取官方端点 | 覆盖种子供应商的 base URL |
| `TG_API_ROOT` | 否 | `https://api.telegram.org` | 自建 Bot API Server |
| `DATA_DIR` | 否 | `/data` | SQLite 目录 |
| `TZ` | 否 | `Asia/Shanghai` | 时区（免打扰时段、每日清理） |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error`，JSON 行日志，密钥自动脱敏 |

## 运维

- **备份 / 迁移**：所有状态（包括贴纸语义标注）都在 `./data/bot.sqlite` 里，复制 `./data` 目录即可。
- **优雅停机**：二进制作为 PID 1 自己处理 `SIGTERM` / `SIGINT`：先停止拉取 update，等待进行中的对话最多 10 秒，再 Checkpoint WAL 并关闭数据库。
- **健康检查**：镜像里没有 Shell，`HEALTHCHECK` 直接调用 `/app/tgseek --healthcheck`，通过心跳文件判断进程是否存活。
- **数据保留**：每天 04:00 之后清理 30 天前的消息记录，长期记忆永久保留。

## 开发

```bash
bun install
bun run typecheck
bun test
DATA_DIR=./data bun run dev      # 需要 .env
bun run smoke                    # Linux + Docker：构建镜像，并用 mock 的 Telegram / LLM 做端到端冒烟测试
```

目录结构与模块边界见 [docs/spec.md §3](docs/spec.md#3-目录结构与模块解耦边界)。

## 路线图

- **Phase 2**：`croner` 调度、群聊每日摘要、频道日报/周报、网页/RSS 抓取清洗（SSRF 防护）、频道自动发帖
- **Phase 3**：自然语言创建持久化定时任务、定时群管（夜间宵禁）、冷场检测后主动抛话题

数据表与工具契约（`digest_generate`、`channel_publish`、`web_fetch_clean`、`job_manage`）已经预先定义好，后续阶段不需要做破坏性迁移。

## 许可证

[Apache License 2.0](LICENSE)

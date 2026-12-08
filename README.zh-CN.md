# tgseek

[English](README.md) | 简体中文

一个注重安全边界的 Telegram 群组 AI 助手：AI 动态出题入群验证、自然语言群管、分域权限（Scoped RBAC）、四层记忆、群聊/频道摘要、自然语言定时任务、只读凭据保险箱与确定性巡检 Playbook，以及可选的内嵌 Web 管理后台，以单个二进制运行在无 Shell 的 Distroless 容器里。默认人设是「本鲸」——一条会发贴纸的蓝色大肥鱼。

- **运行时**：TypeScript + Bun（`bun build --compile` 单二进制）+ `bun:sqlite`（WAL）
- **镜像**：`ghcr.io/dejavumoe/tgseek`，linux/amd64 + linux/arm64；构建阶段交叉编译，运行阶段为 `gcr.io/distroless/cc-debian13:nonroot`（UID 65532）
- **工具链**：pnpm 管理依赖，[mise](https://mise.jdx.dev/) 在 `mise.toml` 中统一固定 Bun / pnpm / Node.js 版本，开发、CI 与镜像构建共用同一份
- **模型网关**：首发 [OpenCode Go](https://opencode.ai/docs/go/)，同时支持任意 OpenAI（Chat Completions / Responses）/ Anthropic / Gemini 协议兼容的供应商，内置常用供应商预设，可在运行时热切换
- **运行时依赖**：仅 `grammy`、`@grammyjs/auto-retry`、`zod`、`croner`、`cordis`（全部纯 JS/TS，无原生扩展）

完整文档见 [文档索引](docs/zh-CN/README.md)、[工程规范](docs/zh-CN/spec.md) 与 [路线图与进度](docs/zh-CN/roadmap.md)；AI Agent 工程约束见 [AGENTS.md](AGENTS.md)。

## 功能

### 基础（Phase 1）

| 能力 | 说明 |
| --- | --- |
| 入群验证 | 直接入群：先禁言再在群内出题；审批入群：私聊申请人出题，通过即批准。容量 5 的 AI 题池 + 本地参数化题库兜底，抽题零等待，被批量涌入时上游请求速率仍有上限。答错 2 次或超时则软踢出 / 拒绝申请 |
| 自然语言群管 | 回复一条广告说「禁言他一天并把他刚发的广告全删了」，机器人会拿到被回复者 ID 和其 10 分钟内的全部消息 ID，一次完成禁言和批量删除 |
| 分域权限 | `chat` / `mod` / `acl` / `task` / `system` 五级能力，按 `global`、`chat:*`、`channel:*`、`dm:*` 作用域授予；主人用自然语言授权，例如「给本群管理员开通 chat 和 mod」 |
| 记忆 | 四层分工：全局记忆（仅主人可管理，跨所有群和私聊生效，最多置顶 10 条，适合放通用说话准则）、各群/私聊各自独立的长期记忆（FTS5 + 中文双字混合检索，支持事实/偏好/规则/事件、有效期、最多 5 条置顶与每日自动整理去重，不同群互不可见）、L1 滚动对话摘要（聊久了自动滚入背景，不突然失忆），以及与聊天彻底隔离的任务状态记忆 |
| 主人私聊 | 管理模型供应商与 API Key（内置 OpenCode Go、OpenAI、OpenAI Responses、Anthropic、Gemini、OpenRouter、DeepSeek、xAI、Groq、Ollama 预设）、连通性探针（推理 + Tool Calling 两步）、槽位热切换、免费保底模型、全局人设、跨群只读巡检，以及运维面板（运行时长、内存、数据库规模、轮询状态、24 小时 / 7 天的调用与 Token 用量） |
| 主人跨会话调度 | 隐私隔离只约束非主人：主人在任何群里都能让机器人给别的群 / 频道建任务、改任务、查会话列表、读自己私聊里刚转发给它的内容；在公开群里只回执行确认，不贴出其他会话的内容 |
| 免费保底模型 | 启动时和每天一次扫描供应商的模型列表，挑出支持工具调用的免费对话模型并跑探针，选一个当保底。主模型额度用尽、订阅失效或故障时，请求自动改用保底模型重试（最多保留 3 个按顺序尝试的备份），主人会收到提醒；一个都找不到时，提醒里会写明每个候选没通过的原因。会把请求用于训练的免费模型排在最后，被选中时私聊告知主人，也可以禁止选用 |
| 静默归档 | 群消息、频道帖子全部落库（媒体用占位符），为批量删除、后续的日报/周报提供数据 |
| 上下文 | 对话历史带简短时间戳，相隔 2 小时以上插入分隔线，模型能分清「刚才」和「昨天」；论坛话题（Topics）各自使用独立的上下文 |
| 对话限流 | 默认每个群每分钟最多 20 次、每个人每分钟最多 8 次唤醒（主人不受限，可调整或关闭），超出的静默忽略，防止有人刷屏耗尽额度 |
| 富文本 | Telegram HTML 白名单清洗、4000 字安全分片（自动闭合与重开标签）、实体解析失败时自动降级为纯文本 |
| 本鲸人设 | 自称「本鲸」的蓝色大肥鱼，日常吃货、干活时切换成冷静的工程师，不管几点被叫醒都把事办完。每条回复随机带一点不同的语气（元气 / 冷面吐槽 / 干脆利落，犯困讨口粮的小情绪约十条一次），不会粘在某种状态里复读「本鲸睡了」；不说「当前会话」「权限位」这类后台黑话，非主人越权时用一句角色内的话挡回去。被问「你是哪个版本」时会报出版本号和当前聊天模型。新群默认唤醒词：本鲸、大肥鱼、肥鱼、胖头鱼、鲸鱼娘 |
| 贴纸 | 启动时同步 `deepseek_whale_girl` 贴纸包。模型在回复里写 `<whale-sticker id="s1"/>`，发送前标签一定会被剥离，文字发出后再补发对应贴纸；每个群 60 秒冷却。贴纸的语义由主人在私聊里标注 |

### 摘要与内容（Phase 2）

| 能力 | 说明 |
| --- | --- |
| 群聊摘要 | 「总结一下今天群里聊了什么」：按话题分组的富文本日报（`<blockquote expandable>` 折叠细节），每条要点附带跳回原消息的链接；长时间窗口分段汇总后再合并 |
| 频道日报 / 周报 | 汇总频道帖子；主人可以指定来源频道和发送目标，例如把频道周报发到讨论群 |
| 网页 / RSS 抓取 | `web_fetch_clean` 获取公开网页或 X/Twitter 帖子的正文与图片链接，也可读取 RSS / Atom / RDF 订阅源。`web_inspect_images` 下载选定图片，供支持视觉的聊天模型查看。两者共用网页出站策略，抓取内容一律当作不可信资料处理 |
| 频道发帖 | 「把这段整理成公告发到频道，长的部分折叠起来」：以富消息（`sendRichMessage`）发帖，支持可展开引用块和静默发送 |
| 按名字指定会话 | 目标和来源都可以直接写 `@channel`、`https://t.me/channel`、`t.me/c/…` 链接、群名或 chat_id，不用自己去查 `-100…`。本地不认识的公开群 / 频道会向 Telegram 查询，并检查机器人在那里是否是能发帖的管理员 |
| 转发来源识别 | 转发的消息（包括没有文字的纯转发）连同来源一起落库，例如 `[转发自频道: 博客 \| chat_id=-100… \| @blog]`；回复一条转发说「以后这个频道的新文章也发到这里」，模型能直接拿到来源频道的 chat_id |
| 聊天记录查询 / 导出 | 管理员和主人可以按时间段、发言人、关键词查最近 30 天的群聊记录，也可以导出成 `.md` / `.txt` / `.json` 文件（发言人标为 `[主人]`、`[本鲸]` 或群友昵称，文件在内存里生成直接上传）；主人在群里导出别的会话时，文件私聊发给主人 |

### 定时任务（Phase 3）

用自然语言创建、查看、暂停、恢复、删除和立即执行持久化定时任务，重启后自动恢复：

| 类型 | 例子 |
| --- | --- |
| `digest` 定时摘要 | 「每天 22:00 发本群日报」「每周日 21 点把频道周报发到这个群」 |
| `web_push` 网页 / RSS 推送 | 「每小时看一下 https://example.com/feed.xml，有新文章就简短推送到频道」（首次只推送最新几条，之后只推新内容） |
| `mod_curfew` 夜间宵禁 | 「每天 23:30 到 7:00 全员禁言」：开始时保存群的默认权限并关闭发言，结束时原样恢复；重启、暂停或删除任务时都会先解除禁言 |
| `active_chat` 冷场开话题 | 「群里安静超过 3 小时就主动找个话题，偏向聊游戏」：每 10 分钟检查一次，避开免打扰时段，上一条是机器人自己的话时不会再开口 |
| `agent` 自定义指令 | 「工作日早上 9 点抓一下某网站的新闻，挑三条有意思的发到群里」「明天 20:00 提醒大家交作业」（一次性任务） |

任务的安全边界：

- 非主人只能在自己拥有 `task` 权限的当前会话里创建任务，每个会话最多 5 个；只有主人可以跨会话指定来源和目标（在任何群里都行，可以直接写 @用户名、链接或群名）。
- 已有任务可以原地修改目标、时间、指令、标题、启用状态和各类参数（「把 RSS 推送改到 @dejavuBlog，改成每两小时一次」），不用删了重建。
- 每次执行都会按创建者**当前**的权限重新鉴权（宵禁还需要 `mod`）；权限被收回后任务自动暂停。只有解除宵禁不需要任何权限。
- `agent` 任务在创建时冻结创建者可用的工具集，并且永远拿不到 `job_manage`、`acl_*`、`sys_*`。
- 周期任务两次执行至少间隔 10 分钟（网页推送 30 分钟）；连续失败 5 次自动暂停，并私聊通知主人。

### 进阶能力（Phase 4 – 6）

| 能力 | 说明 |
| --- | --- |
| 插件微内核 | 引入 `cordis` 管理内置插件生命周期（`playbooks-builtin`、`channel-telegram`、`web-admin`），所有扩展编译进单一二进制，支持运行时安全启停且自动回收定时器与监听器，为后续接入 Discord / 飞书等聊天软件打好底座 |
| 富格式与多模态看图 | 零依赖 Markdown → Telegram HTML 编译器，支持按中文宽度自适应的表格卡片（超过 20 行自动折叠并附 `.md` 内存文件）、`<tg-time>` 本地时间、`<tg-emoji>`、私聊流式草稿预览、受权限校验的交互按钮，以及四协议通用的图片与截图识别（Telegram 和网页图片单轮合计最多八张，每张 4 MB，仅在内存处理） |
| 凭据保险箱与巡检 Playbook | `SECRET_ENCRYPTION_KEY` 只放 `.env`、绝不落盘 `/data`，凭据以 AES-256-GCM 加密存库且只写不回显；内置严格只读的 HTTP/GraphQL 连接器与两阶段原子任务状态，首批自带「GitHub 每日情报与安全巡检」（`github-security-watch`，全分页逐项目 Star 表、永久排除项、覆盖缺口显式列出、四态告警研判、失败保留旧基线）与通用 JSON 监控（`http-json-watch`） |
| 内嵌 Web 管理后台 | 零外部依赖的 Svelte 5 单二进制内嵌中文控制台（默认关闭），通过 `127.0.0.1:8787` 配合反代或 Tailscale 访问，固定令牌/密码登录，提供状态、模型（槽位与多模型目录/协议覆盖）、会话与记忆（全局/分群记忆及自动整理标记、L1 摘要编辑与清空、人设、权限）、自动化（定时任务的已调度/已暂停/已阻塞状态、试跑预览、原地编辑模板参数）、插件与模板（Cordis 插件热启停、停用时也可改配置、实时注册内容，以及从已注册模板创建任务）、系统（只写凭据保险箱）6 个黑白灰浅深色分区 |
| 插件 SDK | 把自己的工具、任务模板、后台循环和按会话隔离的存储写成扩展插件，编译进二进制。插件只能导入 `@tgseek/sdk`，默认关闭，和内置代码一样遵守权限校验、会话隔离、只读联网和只写凭据的规则；在管理后台「插件与模板」页开启和配置。详见 [docs/zh-CN/plugin-sdk.md](docs/zh-CN/plugin-sdk.md) |

## 安全模型

权限不依赖提示词，而是在代码里设三道硬防线：

1. **入站门控**：没有 `chat` 权限的私聊，在写库和调用模型之前就被静默丢弃。
2. **工具裁剪**：模型只能看到调用者有权使用的工具，看不到的工具连名字都不会出现在请求里。
3. **执行器复核**：每次工具调用都按可信上下文重新鉴权；`chat_id` / `scope_key` 由执行器注入，模型传来的同名参数会被直接剥离；群管工具禁止作用于主人、机器人自身和本群管理员。

`system` 能力硬编码为只有 `OWNER_TG_ID` 拥有，不会写入数据库；涉及密钥、供应商与跨群巡检的 `sys_*` 工具只在主人私聊中可用，不涉及敏感信息的 `sys_persona_update` 与全局记忆支持主人在群里和私聊直接使用。

### 不泄露服务器信息

- **出站代理**：机器人自己访问外部网站（网页抓取、RSS / 网页推送、自定义任务）时可以走 `WEB_PROXY`，推荐 compose 里注释好的 [warpsocks](https://github.com/DejavuMoe/warpsocks)（免注册 Cloudflare WARP，SOCKS5）。配了代理就不会再直连：代理不可用时请求直接失败。Bun 的 `fetch` 本身不支持 SOCKS，tgseek 在进程内用一个只监听 `127.0.0.1`、带随机令牌的 HTTP CONNECT 桥转到 SOCKS5，TLS 仍由 `fetch` 端到端完成。
- **没有代理时**：默认只有主人能让机器人直连外部网站（`WEB_DIRECT_ACCESS=owner`），否则任何有 `task` 权限的人发一个自己网站的链接，就能从访问日志里拿到服务器 IP。
- **出站消息脱敏**：服务器的公网 IPv4 / IPv6（启动时自动向 Cloudflare 查询，IPv6 按整个 /64 处理）、网卡地址和 `SENSITIVE_VALUES` 里的值，在发往主人私聊以外的任何会话前都会替换成 `[已隐藏]`，`1[.]2[.]3[.]4`、`1。2。3。4` 这类变体也能识别；Bot Token、API Key 和形似密钥的字符串在所有会话里都会隐藏。
- **模型看不到**：抓取到的网页正文和工具返回结果在交给模型之前就已经脱敏（主人私聊除外），系统提示词也要求模型不打听、不透露服务器信息。

## 快速开始

### 1. 准备机器人

在 [@BotFather](https://t.me/BotFather) 中：

- 创建机器人，拿到 Token；
- `Bot Settings → Group Privacy → Turn off`（否则机器人看不到普通群消息）；
- 把机器人拉进群，设为管理员并勾选 **删除消息**、**封禁用户**（禁言与宵禁也需要）、**邀请用户**（审批入群需要）；
- 需要频道摘要或频道发帖时，把机器人设为频道管理员并勾选 **发布消息**。

### 2. 配置并启动

直接使用预构建镜像，不需要克隆整个仓库：

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
# 编辑 .env：填写 TG_BOT_TOKEN、OWNER_TG_ID、OPENCODE_GO_API_KEY、OPENCODE_GO_DEFAULT_MODEL
mkdir -p ./data && sudo chown 65532:65532 ./data
TGSEEK_VERSION=v0.3.2 docker compose up -d
docker compose logs -f
```

`OPENCODE_GO_API_KEY` 与 `OPENCODE_GO_DEFAULT_MODEL` 只在数据库里还没有供应商时作为种子写入，之后的修改都在主人私聊里完成，不需要重建镜像。

升级见下文「[升级](#升级)」。

不用 Docker 时，可以从 [Releases](https://github.com/DejavuMoe/tgseek/releases) 下载 `tgseek-vX.Y.Z-linux-{x64,arm64}.tar.gz`（glibc Linux 单二进制，附 `SHA256SUMS`），在放有 `.env` 的目录里运行 `DATA_DIR=./data ./tgseek`。

### 3. 和机器人对话

私聊机器人（只有主人默认有权限），例如：

- 「测试一下 opencode-go 的 kimi-k3 能不能用，顺便列出可用模型」
- 「把 chat 槽位切到 opencode-go 的 &lt;模型 ID&gt;」（切换前会自动跑探针，不通过就不切）
- 「保底模型现在是哪个」「重新挑一下保底模型，不要用训练型的」「把保底模型换成 opencode-go 的 &lt;模型 ID&gt;」「关闭保底模型」
- 「列出你所在的所有群」「看看 -100123456 最近在聊什么」「你是哪个版本的肥鱼」「运行状态怎么样」「这周用了多少 token」
- 「添加 deepseek 供应商，Key 是 sk-…」「把 digest 槽位切到 deepseek 的 deepseek-chat」
- 「在 chat:-100123456 给 tg_admin 开通 chat 和 mod」「让这个群所有人都能和你聊天」「给 @某人 开通本群的 task 权限」
- 「把摸鱼群昨天的日报发给我」「每周日 21:00 把 @dejavuBlog 的周报发到摸鱼群」「列出所有定时任务」
- 转发一条频道消息给它，再到群里说「刚私聊发你了，以后这个频道的新文章也推到这里」；「把那个 RSS 推送改成发到 https://t.me/dejavuBlog」
- 「把摸鱼群昨天的聊天记录导出成 md 发我」「老王上周说过什么关于发版的话」
- 发一张贴纸并说「这张是捧碗讨白饭」，或回复某张贴纸下达说明；「列出还没标注语义的贴纸」「同步一下贴纸包」

在群里 @ 机器人、回复机器人，或命中自定义唤醒词即可对话，也可以让它记东西：「记住：本群禁止发广告，置顶」「记一下，周五晚上 8 点开会，下周末前有效」「列出本群记忆」；有 `mod` 权限的成员可以用自然语言调整本群的验证开关、超时、唤醒词、随机接话概率和免打扰时段（说「你要学会主动插话」时它会先看当前设置，再给出具体数值并改好），也可以查询、导出本群聊天记录；有 `task` 权限的成员可以生成摘要、抓取网页、管理本群的定时任务。主人在群里也能直接跨会话调度。

免打扰时段只暂停随机插话和冷场主动开话题，被 @、被回复或命中唤醒词时照常回答。

## 升级

```bash
# 在 compose.yaml 所在目录
cp -a ./data ./data.bak-$(date +%Y%m%d)       # 先备份，回滚时把它换回去并改回旧版本号
TGSEEK_VERSION=v0.3.2 docker compose pull      # 或者把 TGSEEK_VERSION 写进 .env
TGSEEK_VERSION=v0.3.2 docker compose up -d
docker compose logs tgseek | grep '"database ready"'   # schemaTo 应为 11
```

数据库迁移在启动时自动完成，数据库版本比二进制新时会拒绝启动（防止误用旧版本打开新库）。每个版本的升级要点写在 [变更记录](docs/zh-CN/CHANGELOG.md)（英文默认版 [CHANGELOG.md](CHANGELOG.md)）对应版本的「升级说明」里，GitHub Release 的说明与之相同。升级前请看对应版本的「配置变更」：它会逐行列出 `compose.yaml` 和 `.env.example` 的改动（没有改动也会写明「无变更」），照着改自己的文件即可。

**从 v0.1.1 升级到 v0.2.0**：

- 数据库迁移 `v5`、`v6`（只加表、加列）：新增模型调用用量表 `usage_events`（保留 30 天）；记忆新增类别、置顶、有效期和修改时间，原有记忆都是未置顶、永久有效的「事实」；消息新增论坛话题编号，升级前的消息没有编号，所以论坛话题里只会看到升级后的上下文。迁移后 v0.1.x 无法再打开数据库，回滚要换回备份。
- **行为变化：对话限流默认开启**，每个群每分钟 20 次、每个人每分钟 8 次（主人不受限），超出的静默忽略，日志记 `chat rate limit exceeded`。活跃的大群可以调高 `RATE_LIMIT_CHAT_PER_MIN`，设为 `0` 关闭。
- guard 槽位仍是旧默认值（1024 token / 20 秒）的，启动时自动调到 4096 token / 60 秒，避免推理模型出题被截断；手动改过的不动。
- 新环境变量 `LLM_*`、`RATE_LIMIT_*` 都是可选的，已有部署不需要改 `.env`；`OPENCODE_GO_*` 继续有效。
- 使用 warpsocks 时，启动日志先出现几条 `web proxy not reachable yet` 属正常，代理就绪后会出现 `web proxy ready`。

**从 v0.1.0 升级到 v0.1.1**：

- 数据库迁移 `v4`：`chat_configs` 新增 `username`、`is_member` 两列和用户名索引，原有会话都视为机器人仍在其中。各群和频道的 `@用户名` 会在下一条消息或成员变动时自动补上，也可以直接用 @用户名指定，第一次会向 Telegram 查询。
- 人设：如果 `base_persona` 还是 v0.1.0 的内置默认值，启动时自动换成新版（去掉 30 分钟精神状态、禁止复读「本鲸睡了」等）；自定义过的人设不变，可以在主人私聊里说「重置人设为默认」改用新版。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP` 都是可选的。**行为变化**：没有配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站；希望群友也能用 `web_fetch_clean` 或建网页推送，要么配置代理（推荐 warpsocks），要么设 `WEB_DIRECT_ACCESS=all`。
- 工具参数改名（只影响直接读日志或自己写提示词的人）：`job_manage` 的 `targetChatId` / `sourceChatId` 改为 `target` / `source`，`digest_generate` 的 `sourceChatId` / `postToChatId` 改为 `source` / `postTo`，`channel_publish` 的 `channelId` 改为 `channel`，`sys_inspect_chats` 的 `chatId` 改为 `chat`，都接受 chat_id、@用户名、链接或名称。已有定时任务不受影响。
- 想用 warpsocks：按 `compose.yaml` 末尾的注释启用（见下文「使用 warpsocks 代理」）。

不用 Docker 时，下载新版本的二进制替换旧文件后重启即可，迁移同样自动完成。

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `TG_BOT_TOKEN` | 是 | — | BotFather 签发的 Token |
| `OWNER_TG_ID` | 是 | — | 主人的数字 Telegram ID |
| `OPENCODE_GO_API_KEY` | 首次启动¹ | — | 种子供应商 API Key |
| `OPENCODE_GO_DEFAULT_MODEL` | 首次启动¹ | — | 四个逻辑槽位（chat / guard / digest / planner）的初始模型 |
| `OPENCODE_GO_PROTOCOL` | 否 | `openai` | `openai` / `openai-responses` / `anthropic` / `gemini` |
| `OPENCODE_GO_BASE_URL` | 否 | 按协议取官方端点 | 覆盖种子供应商的 base URL |
| `LLM_PRESET` | 否 | — | 用其他供应商冷启动：`opencode-go` / `openai` / `openai-responses` / `anthropic` / `gemini` / `openrouter` / `deepseek` / `xai` / `groq` / `ollama`，自动带出协议和端点 |
| `LLM_API_KEY` / `LLM_DEFAULT_MODEL` | 首次启动¹ | — | 通用的种子 API Key 与初始模型，优先于 `OPENCODE_GO_*` |
| `LLM_PROVIDER_ID` / `LLM_PROTOCOL` / `LLM_BASE_URL` | 否 | 取自预设 | 覆盖种子供应商的 id、协议与 base URL |
| `RATE_LIMIT_CHAT_PER_MIN` | 否 | `20` | 每个群每分钟最多唤醒几次（主人不计入），`0` 关闭 |
| `RATE_LIMIT_USER_PER_MIN` | 否 | `8` | 每个人每分钟最多唤醒几次（跨群合计，主人不计入），`0` 关闭 |
| `TG_API_ROOT` | 否 | `https://api.telegram.org` | 自建 Bot API Server |
| `DATA_DIR` | 否 | `/data` | SQLite 目录 |
| `TZ` | 否 | `Asia/Shanghai` | 时区（免打扰时段、定时任务、每日清理） |
| `LOG_LEVEL` | 否 | `info` | `debug` / `info` / `warn` / `error`，JSON 行日志，密钥自动脱敏 |
| `WEB_PROXY` | 否 | — | 机器人访问外部网站用的代理：`socks5h://`（代理解析域名，推荐）、`socks5://`（本地解析并校验后把 IP 交给代理）、`http(s)://`，可带 `user:pass@`。Telegram 与模型 API 不走它 |
| `WEB_DIRECT_ACCESS` | 否 | `owner` | 未配置代理时谁能让机器人直连外部网站：`owner` / `all` / `none` |
| `SENSITIVE_VALUES` | 否 | — | 逗号分隔的额外敏感值（IP、域名、主机名，至少 4 个字符），只会出现在主人私聊里 |
| `DETECT_PUBLIC_IP` | 否 | `true` | 启动时和每 6 小时直连 `1.1.1.1` 查询服务器公网 IP 并自动隐藏 |
| `SECRET_ENCRYPTION_KEY` | 否 | — | 凭据保险箱加密主密钥（仅放 `.env`，绝不写入 `/data`；未配置时禁用凭据读写） |
| `ADMIN_WEB_ENABLED` | 否 | `false` | 是否启用单二进制内嵌 Web 管理后台 |
| `ADMIN_WEB_BIND` / `ADMIN_WEB_PORT` | 否 | `127.0.0.1` / `8787` | Web 管理后台监听地址与端口（容器内填 `0.0.0.0` 并开启下方开关，Compose 外部仅映射 `127.0.0.1:8787:8787`） |
| `ADMIN_WEB_TRUST_PROXY_BIND` | 否 | `false` | 显式确认非回环监听已由宿主机回环映射或内网反代保护 |
| `ADMIN_AUTH_TOKEN` / `ADMIN_PASSWORD_HASH` | 启用后台时二选一 | — | Web 管理后台固定登录令牌或 `Bun.password.hash` 密码哈希 |

¹ 只在数据库里还没有供应商时需要：`LLM_API_KEY` + `LLM_DEFAULT_MODEL`（可配合 `LLM_PRESET`）或 `OPENCODE_GO_API_KEY` + `OPENCODE_GO_DEFAULT_MODEL` 二选一；之后都在主人私聊里修改。用 `ollama` 预设时 base URL 要写容器能访问到的地址，不能是 `localhost`。

Compose 另外读取 `TGSEEK_VERSION`（镜像标签，默认 `latest`），只影响拉取哪个版本。

### 使用 warpsocks 代理

`compose.yaml` 末尾有一段注释掉的 `warpsocks` 服务。取消注释（连同 `tgseek` 的 `depends_on`），`mkdir -p ./warpsocks`，在 `.env` 里加上 `WEB_PROXY=socks5h://warpsocks:1080`，然后 `docker compose up -d`。warpsocks 注册 WARP、建立隧道可能要几十秒，这期间日志会出现 `web proxy not reachable yet`（机器人约 2 分钟内自动重试，不影响聊天）；随后出现 `"web proxy ready"` 且 `"warp":"on"` 即生效；如果出现 `web proxy exits from the server's own IP address`，说明代理的出口就是服务器本身，起不到隐藏作用。warpsocks 需要 Linux 内核 5.6+（内置 WireGuard）和 `NET_ADMIN`，端口不对外发布，只有同一个 compose 项目里的容器能访问。

## 版本与镜像

版本号统一为 `vX.Y.Z`：Git 标签、GitHub Release、镜像标签和 `tgseek --version` 的输出都使用同一个字符串（`package.json` 里保存不带 `v` 的语义化版本，CI 会校验两者一致）。

| 镜像标签 | 含义 |
| --- | --- |
| `v0.3.2` | 某个正式版本，生产环境推荐固定到具体版本 |
| `v0.3` | 该次版本线上最新的补丁版本 |
| `latest` | 最新正式版本 |
| `edge` | `master` 分支最新构建，未经发版 |
| `sha-<commit>` | 每次构建的精确提交 |

`tgseek --version` 输出 `v0.3.2 (<commit>)`，启动日志里也会带上版本和提交号；机器人被问到版本时也会如实回答（只报版本号和模型名，不报接口地址和密钥）。

## 运维

- **备份 / 迁移**：所有状态（包括贴纸语义标注）都在 `./data/bot.sqlite` 里，复制 `./data` 目录即可。
- **优雅停机**：二进制作为 PID 1 自己处理 `SIGTERM` / `SIGINT`：先停止拉取 update，等待进行中的对话最多 10 秒，再 Checkpoint WAL 并关闭数据库。
- **健康检查**：镜像里没有 Shell，`HEALTHCHECK` 直接调用 `/app/tgseek --healthcheck`，通过心跳文件判断进程是否存活。
- **数据保留**：每天 04:00 之后清理 30 天前的消息记录（摘要最多回看 7 天，聊天记录查询 / 导出能取到这 30 天），长期记忆与定时任务永久保留。
- **定时任务**：执行结果写入 `scheduled_jobs` 表的 `last_run_at` / `last_error`，也可以直接问机器人「列出定时任务」。宵禁任务在重启后会按当前时间自动对齐禁言状态。

## 测试清单

上线到 VPS 后可以照着 [docs/zh-CN/manual-test.md](docs/zh-CN/manual-test.md) 逐项验证：每一项都给出了要发的话和预期结果，覆盖入群验证、群管、权限、记忆、人设与贴纸、摘要、网页与频道、定时任务、保底模型、代理与隐私门禁、跨会话调度与聊天记录导出、注入攻击，以及多模态视觉、Playbook 与内嵌 Web 管理后台。

## 开发

工具链版本固定在 `mise.toml`（Bun 1.4.5、pnpm 12.26.0、Node.js 26.14.0；Node.js 只用来运行 `tsc` 等开发工具，不进入镜像）：

```bash
mise trust && mise install
pnpm install
pnpm run typecheck
pnpm test                         # bun test
DATA_DIR=./data pnpm run dev      # 需要 .env
pnpm run smoke                    # Linux + Docker：构建镜像，并用 mock 的 Telegram / LLM 做端到端冒烟测试
```

pnpm 默认不会解析发布不满 24 小时的新版本依赖，也不允许依赖执行安装脚本；本项目不需要放宽这两项。

发版：更新 `package.json` 的 `version`，把中英文变更记录的 `[Unreleased]` 整理成 `## [vX.Y.Z] - 日期`（新增 / 变更 / 修复 / 配置变更 / 升级说明），运行 `pnpm run release:check`，提交后推送 `vX.Y.Z` 标签。「配置变更」必须覆盖 `compose.yaml` 和 `.env.example`：没有改动写「无变更」，有改动就把每一行变更放进 `diff` 代码块；打标签后 CI 会对照上一个标签再查一遍，不通过就不发布。CI 依次跑测试和冒烟测试，然后发布多架构镜像，最后创建附带单二进制的 GitHub Release。

目录结构与模块边界见 [docs/zh-CN/spec.md §3](docs/zh-CN/spec.md#3-目录结构与模块解耦边界)。

在管理后台可以导入 JSON 声明式插件和任务模板，也可以从默认启用的官方商店安装。上传文件或粘贴 JSON 超过 64 KiB 请求上限时，请使用 HTTPS 直链。商店下载后会校验清单的 SHA-256。导入的清单保存在 `DATA_DIR`，可从管理后台导出或删除。

编译期扩展放在 `src/plugins/extensions/<id>/`，在 `src/plugins/extensions.ts` 中登记。详见 [插件 SDK 指南](docs/zh-CN/plugin-sdk.md)。

变更记录见 [docs/zh-CN/CHANGELOG.md](docs/zh-CN/CHANGELOG.md)（英文默认版 [CHANGELOG.md](CHANGELOG.md)）。

## 许可证

[Apache License 2.0](LICENSE)

### 可选 MCP 工具

在管理后台配置 Streamable HTTP MCP 服务。新服务默认禁用，只允许主人在私聊中使用，且要求 `system` 能力。保险箱凭据须授权给对应的 `mcp:<id>`。写工具需要逐个放行。带破坏性标记的工具还需要启用 `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true`，并且只允许在主人私聊中使用。

启用 Python 和 Bash 沙箱时，取消 `compose.yaml` 中 sidecar 服务和网络配置的注释。在运行 Compose 的 shell 中提供 `SANDBOX_AUTH_TOKEN`，将同一令牌写入保险箱，并为 `http://tgseek-sandbox:8788/mcp` 启用私有网络访问。沙箱需要支持 Landlock ABI 3 或更新版本的 Linux 内核，脚本无法访问网络。`bash_exec` 还需单独放行写工具。

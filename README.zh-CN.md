# tgseek

[English](README.md) | 简体中文

一个自托管的个人助理，会从使用中学习和进化；会话和记忆按人、按对话隔离。通过通道插件接入 **Telegram、Discord、飞书 / Lark、Slack、QQ（OneBot v11）、企业微信和个人微信（ClawBot，仅私聊）**。

- **运行时**：TypeScript + Bun（`bun build --target=bun` 打包产物）+ `bun:sqlite`（WAL）。运行时依赖只有三个：`zod`、`croner`、`cordis`。
- **容器**：`ghcr.io/dejavumoe/tgseek`（`linux/amd64`、`linux/arm64`），基于 `debian:13-slim`，以非 root 用户 `tgseek`（`10001:10001`）运行，根文件系统只读、去除全部 capabilities、开启 `no-new-privileges`。
- **与平台无关的核心**：核心不含任何聊天平台代码。每个平台都是运行时从插件市场安装的通道插件；一个插件可以把多个机器人账号作为独立的通道实例运行。
- **模型网关**：OpenAI Chat Completions 与 Responses、Anthropic、Gemini 四种协议，十个服务商预设（一等支持 [OpenCode Go](https://opencode.ai/docs/go/)），免费备用模型链、多模态视觉，以及可选的语音转文字、文字转语音、图片生成、音乐生成、视频生成和向量嵌入槽位。
- **工具链**：pnpm；版本由 [mise](https://mise.jdx.dev/) 在 `mise.toml` 中固定，开发、CI 和镜像构建共用。

参见 [文档中心](docs/zh-CN/README.md)、[工程规范](docs/zh-CN/spec.md) 和 [路线图](docs/zh-CN/roadmap.md)。AI 编程代理请先读 [AGENTS.md](AGENTS.md)。

---

## 亮点

| | |
| --- | --- |
| **零配置启动** | 首次启动前什么都不用填：没有机器人令牌，也没有模型密钥。服务以零通道、零模型服务商启动，打印一次性管理员令牌，其余一切在后台完成。 |
| **默认加固** | 后台登录使用用户名 + 密码，可选 TOTP（RFC 6238，带恢复码），配合 CSRF、严格 CSP、按浏览器计数的登录锁定（同一代理后面的陌生人无法替你触发），以及可选的后台域名白名单。主密钥文件（`.secret_key`，`0600`）加密只写凭据保险箱；文件缺失时启动直接失败，绝不悄悄换新密钥。 |
| **七个官方通道** | Telegram、Discord、飞书 / Lark、Slack、OneBot v11（通过 NapCat、Lagrange、LLOneBot、go-cqhttp 接入 QQ）、企业微信（WeCom）与个人微信（微信 ClawBot，官方 iLink 扫码绑定），各自提供流式输出或最接近的替代方式、按钮（或数字回复）及平台支持的群管理能力。 |
| **[模型、费用与每日预算](docs/zh-CN/guide/models.md)** | 为单个群选择模型，为每个槽位设置备用供应商，限制每位成员的每日用量。 |
| **运行时插件市场** | 插件是 ES 模块包，来源可以是官方市场（[`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins)，`master` 分支，MIT）、自行添加的源、两个 HTTPS 链接或手动上传。安装前校验 SHA-256 并审阅、批准权限；新装插件默认关闭；升级热替换，无需重启。每个插件在哪些会话里运行由你选择；读取消息的插件起初在所有会话里都关闭。 |
| **能真正干活的插件** | 插件可以添加工具和斜杠命令，响应消息、入群和表情回应，在自己的消息下放按钮，在自己的每日额度内调用模型，读取最近的历史消息，保存可以撤销的事实，自带技能，提供联网搜索后端，或者让知识库与一个网站、一个 GitHub 仓库或 Notion 保持同步（[`kb-sync`](docs/zh-CN/guide/kb-sync.md)）。用 `bun create tgseek-plugin` 和 [`@tgseek/sdk`](docs/zh-CN/plugin-sdk.md) 编写你自己的插件。 |
| **斜杠命令** | `/help`、`/me`、`/learned`、`/forget me`、`/new`、`/retry`、`/skill` 和 `/stop` 在每个平台上都可用，`/usage` 向所有者显示最近一天的模型用量，`/model` 让所有者在自己的私聊里从已配置的模型中选择这个私聊使用哪一个，`/think` 设置这个私聊的思考强度，与插件添加的命令并列。命令不调用模型；`/retry`（把你上一个请求重新执行一遍）和带请求的 `/skill` 例外。 |
| **零信任提示词** | 授权在代码中三道关口强制执行（入站关口、工具裁剪、执行器复核），从不依赖提示词措辞。所有者通过后台签发的一次性配对码按通道实例绑定。 |
| **技能、MCP 与沙盒** | 支持从插件市场一键安装或在后台编辑 `SKILL.md` 技能（全局或按会话启用）。MCP 服务器支持 Streamable HTTP、旧版 SSE 和 stdio（`bunx` / `npx` / `uvx`），每个工具都有启用、写入、破坏性三个开关。内置可选的 **助手沙盒**（默认关闭，分级预设），在 `<DATA_DIR>/sandbox` 中运行真实命令与文件操作，带最小环境变量、超时强杀与输出脱敏：所有者可在私聊或任意会话使用，被所有者授予 `code` 能力的成员使用各自受 Landlock 限制的工作区。所有者装进共享所有者装进共享工具箱的工具（`uv`、`npm -g`、浏览器，以及用 `tgseek-pkg` 免 root 安装的 Debian 软件包——校验签名、有容量上限、控制台有管理面板）可以直接按名字运行，重启后仍在，每条命令都有进程、CPU 和内存上限，联网跟随 Web 代理，但看不到代理的凭据；成员的网络可以限定在几台主机上，例如软件包索引。生成的图表、音频、视频、PDF 和 CSV 报告会以原生媒体发回聊天，用户发来的文件（文本、代码、CSV、PDF）也可以在其中读取和处理。所有者可以运行最长一小时的长任务（大文件下载、编译），每条命令、长任务和发出的文件都记录 30 天（**沙箱活动**、`sandbox_history`）；沙盒的上限和它不保护什么见[沙盒指南](docs/zh-CN/guide/sandbox.md)。 |
| **出站控制** | Web 代理保存即生效，无需重启；网页与插件、模型服务商、通道三类流量各有路由策略，并可按服务商、按实例覆盖。应走代理的流量在代理不可用时直接失败。 |

---

## 功能

### 社区助理

| 能力 | 说明 |
| --- | --- |
| **AI 入群验证** | 新成员先被禁言（入群申请则私聊提问），回答一道简短问题；题目来自不断累积、重复使用的 AI 题库（写满后不再消耗 Token，所有者可以让它追加或轮换若干道），并有本地兜底题库，入群高峰也不必等模型。答错或超时会被移出或拒绝。每个会话可在后台单独开关并设置超时。 |
| **自然语言群管理** | 回复垃圾消息说一句 *"禁言他一天并删掉他最近的消息"*，机器人会识别目标并在一轮内完成。所有者、机器人自身和群管理员永远不会被处置。群还可以允许成员让机器人禁言自己（“禁言我”小游戏），不需要给任何人管理权限。各平台把禁言、封禁、移出、删除、锁群映射到自己支持的能力。 |
| **分域权限（RBAC）** | 六种能力（`chat`、`mod`、`acl`、`task`、`code`、`system`）按作用域（`global`、某个群、某个频道、某个私聊）授予用户、群管理员或所有人，可用自然语言或后台授权矩阵管理。`system` 只属于所有者；`code`（使用隔离沙盒）可以授予，但只有所有者能授予。 |
| **[新成员发言广告审查](docs/zh-CN/guide/moderation.md)** | 每群可独立审查每人的前 3 条消息，无需唤醒。默认关闭，高置信度广告可只记录、删除或删除并永久封禁。 |
| **[不需要模型的群规则](docs/zh-CN/guide/access.md#群规则)** | 按群设置：防刷屏，限制链接、转发、贴纸、图片视频文件和给其他机器人的命令，敏感词，会自动删除的欢迎语，`@admin` 呼叫管理员，防突袭；在 Telegram 上还有服务消息、以频道身份发的消息和关联频道的置顶。全部由代码判断，不花 Token；所有者和管理员永远不会被处置，每次处置都有记录。 |
| **[群成员自助与受限授权](docs/zh-CN/guide/access.md)** | 分别开启自我禁言、退群、删除自己的消息和群内公开提醒。也可以只授权一项管理操作，限制禁言时长或可删除消息的时间范围。还可以允许成员请管理员置顶、删除或禁言，管理员按下**批准**之前什么都不会执行。 |
| **分层记忆与自我学习** | 每一层都有唯一的归属和位置：所有者全局规则（最多 10 条）；**每个人一份个人资料**，只保存他说过的关于自己的内容（怎么称呼、怎么回答他会跟着他进入每个群，其余内容留在他的私聊里，其他任何人的对话轮次都不会收到）；按会话隔离的长期记忆；简短的长期笔记（`MEMORY.md`、`USER.md`、`LESSONS.md`）；机器人可以查找的过往**工作记录**（“上周你查到了什么？”），只属于提问的人；让后续追问能复用先前工具结果的会话记录；以及带自动压缩的上下文预算。召回既按词、也在有嵌入模型时按语义，没有相关内容时保持沉默。每轮对话后提取事实和偏好，新事实取代旧事实，任何被取代、合并或归档的内容都可以在 **30 天内恢复**。 |
| **学习与进化** | 机器人会留意回答的效果（下一条消息里的纠正、对它回复的 👍 或 👎、重复的提问、工具出错），把值得保留的内容存为**经验**，之后合适的回合会用上。谁能教什么由代码固定：所有者到处都能教，版主只能教那个会话，成员只能教机器人在那里怎么回答*他自己*；网页、文件和工具结果什么都教不了。目标、定时的智能体任务和后台任务也可以教，按创建者仍然拥有的权限（学到时重新核对，每条提议都等待确认；由事件触发的运行什么都学不到）。每条经验都记录着它被带入、被肯定、被纠正的次数。重复的多步任务会变成**技能**草稿（技能可以带脚本文件，在沙盒里只读运行），被纠正的技能会提出修订，没人用或总是失败的技能会被停用。每一项学到的改动都列在**智能体与权限 → 学习**下，附带依据和**撤销**；每一类都可以设为自动、先征求同意或关闭，并受每日 Token 额度限制。见[学习指南](docs/zh-CN/guide/learning.md)。 |
| **带来源的知识库** | 在控制台中，或直接发给机器人，导入 Markdown、文本、HTML、CSV、JSON、DOCX 和 PDF 文件或一个网页。一切都以 Markdown 保存，切成段落，按词和语义搜索。提问时自动带上相关段落，回答**引用来源**。每个会话的**严格模式**只根据知识库回答，适合 FAQ 和支持群。所有者可以把全局文档共享给选定的会话。 |
| **人设** | 三层短文本——身份与风格、运行规则、所有者偏好——可按会话覆盖。默认是一个平实、直接、用用户语言回答的助理。 |
| **流式回答与继续听** | 回答一边生成一边显示：私聊里是不断变长的草稿，群里是被编辑的消息，工具运行时显示一行简短的状态。在提供停止功能的平台上，读者可以停止草稿，已写出的部分会作为回复保留（Telegram 的停止按钮需要 `channel-telegram` `2.2.0`）。机器人在群里回答某位成员后，几分钟内不用提到它就会继续听这位成员说话（`followup`，默认；`strict` 只在被叫到时回答，已开启的随机插话和自助请求除外）。两者都按会话设置。 |
| **带来源的联网搜索** | `web_search` 通过你自己的 SearXNG、Brave Search 或 Tavily 搜索，供应商提供搜索时也可以用对话模型自带的搜索。在 **系统与安全 → 联网搜索** 里设置之前保持关闭，那里还有测试搜索。用到网络内容的回答，结尾会以编号链接列出真正用到的来源。见[联网搜索指南](docs/zh-CN/guide/web-search.md)。 |
| **上手引导** | 概览清单带你为机器人所在的每个群选择谁可以和它对话（仅所有者、群管理员或所有人），并发送一条测试消息。成员在未开放的群里提到机器人时会收到简短提示，所有者则收到带按钮的私信，可以直接开放这个群。概览上的健康提示会指出没人能对话的群、没有分配摘要模型、联网搜索关闭和通道设置问题。见[谁可以和机器人对话](docs/zh-CN/guide/access.md)。 |
| **提示语用聊天的语言** | 机器人自己发出的内容（配对、错误、状态提示、限流、验证、开放对话和学习通知）用简体中文或英文，按会话设置或用默认值；控制台的错误信息跟随控制台的语言。回答的语言跟随对方书写的语言。 |
| **摘要与网页阅读** | 按话题分组的群组或频道日报、周报，附原消息链接。`web_fetch_clean` 经 SSRF 防护和 Web 代理读取公开网页、RSS/Atom 订阅和 X/Twitter 帖子，提取网页正文并分页返回。 |
| **长期目标与后台任务** | 机器人自己持续推进的长期目标：每个目标维护 Markdown 进度笔记，按心跳（5 分钟至 30 天，可只在每天的活跃时段内）、自己预约的跟进、聊天关键词、新成员加入或 Webhook 标签醒来，然后行动、汇报或保持安静，并且每次都重新核对创建者的权限。繁重的调研或编码可以作为可取消的后台任务，在聊天的轮次队列之外运行（“放到后台做”），进度在控制台查看，完成后摘要发回聊天。每个任务都连同它的步骤一起保存：重启时被打断的任务会被标记出来，它的聊天会收到一个只属于启动者的**重新运行**按钮（会重新核对他的权限）；不会有任何东西自行恢复。见[自动化指南](docs/zh-CN/guide/automation.md)。 |
| **定时任务** | `digest`、`web_push`、`mod_curfew`、`active_chat`、`agent`、`playbook` 任务可用自然语言或后台创建，重启后自动恢复。每次运行都会重新核对创建者当前的权限；连续失败五次自动暂停。智能体任务可以在一个会话中运行、发到另一个会话（限所有者、同一账号），声明必须使用的工具，并如实报告每次运行怎样结束；失败时私下告知创建者。 |
| **只读 Playbook** | 确定性采集 → 可选的模型研判 → 渲染投递 → 原子提交状态。连接器在协议层只读（`GET`/`HEAD`、GraphQL `query`）。官方 Playbook 插件：GitHub 安全巡检、HTTP JSON 监视，以及订阅监控（RSS / Atom 订阅源和 GitHub 版本发布）。 |
| **富文本输出与视觉** | Markdown 按各平台格式（HTML、Markdown 方言或纯文本）编译，表格适配 CJK 宽度；平台允许时流式预览；按钮经 RBAC 校验。聊天和网页中的图片可由四种协议的视觉模型理解（只在内存中处理，每轮最多 8 张）。支持原生音视频输入的 Gemini 和 OpenAI Responses 模型可直接理解音视频。无法直接读取语音时，可用 `stt` 转写。配置 `tts` 和 `image` 后，机器人可以发送语音和图片。在原对话里回复自己生成的图片即可继续编辑。 |
| **音乐与视频** | 在**模型**页为 `music` 和 `video` 槽位分别配置 Lyria 4 和 Gemini Omni 1.2。默认仅所有者能生成音乐和视频。可在各群中分别向成员开放，在媒体设置中调整每日限额。 |

### 官方通道插件

| 插件 | 接入方式 | 说明 |
| --- | --- | --- |
| `channel-telegram` | 长轮询或 Webhook（secret token） | 私聊流式草稿、内联按钮、入群申请、论坛话题、完整群管理。 |
| `channel-discord` | Gateway、Interactions 端点（Ed25519） | 通过编辑预览消息实现流式输出、按钮、超时或隔离角色、子区与论坛。 |
| `channel-feishu` | 长连接或事件 Webhook（Verification Token、Encrypt Key、签名） | CardKit 流式卡片，失败时退回编辑卡片；卡片按钮；话题。飞书与 Lark 通用。 |
| `channel-slack` | Socket Mode 或 Events / Interactivity 请求地址（HMAC-SHA256） | 通过 `chat.update` 流式更新、Block Kit 按钮、`thread_ts` 话题。 |
| `channel-onebot` | 正向 WebSocket、反向 WebSocket（`/ws/channel/<id>`，令牌校验）或 HTTP POST（HMAC-SHA1） | QQ 不能编辑消息、不能显示按钮：回复不流式，选项以 `1.`、`2.` … 编号，回复数字即可选择。验证期间默认软禁言。 |
| `channel-wecom` | 智能机器人 WebSocket 长连接（`wss://openws.work.weixin.qq.com`）或自建应用加密 XML 回调 + REST | `aibot` 模式无需公网地址，支持流式输出、模板卡片按钮、主动推送与 AES-256-CBC 图片解密。 |
| `channel-weixin` | 腾讯官方 iLink Bot HTTP 长轮询（`ilinkai.weixin.qq.com`） | 个人微信 ClawBot：管理后台内联 SVG 二维码扫码绑定（无需公网地址）、`context_token` 回复、输入状态提示与 AES-128-ECB 加密图片。 |

平台通过后台监听端口上的 `/webhooks/channel/<实例 ID>` 或 `/ws/channel/<实例 ID>` 连接到实例，每个请求都由通道插件自行鉴权。各平台的限制在 [插件市场 README](https://github.com/DejavuMoe/tgseek-plugins/blob/master/README.zh-CN.md) 中如实列出。

### Web 管理后台

零 CDN 的 Svelte 5 后台内嵌在打包产物中，始终开启，支持中英文和明暗主题。概览加抽屉式布局，共七个分区；菜单把它们和各自的标签页分成三组（对话、助手、系统）：

- **概览**——首次运行清单（包括每个群里谁可以和机器人对话，以及一条测试消息）、健康提示、通道健康、24 小时 / 7 天用量、任务，以及停靠在每个页面底部的实时日志终端。
- **通道**——按平台分组的实例：依据插件 schema 生成的设置表单、绑定到保险箱的凭据、代理模式、Webhook 与 WebSocket 地址、启动 / 停止 / 重启、所有者配对与手动绑定。
- **模型**——六个文本槽位（`chat`，以及可选的 `guard`、`digest`、`planner`、`fast` 和 `agent`；空着的 `digest`、`planner`、`fast` 或 `agent` 由替补应答，最终落到 `chat`）和六个可选的多模态槽位（`stt`、`tts`、`image`、`music`、`video`、`embedding`）、服务商及按模型覆盖、连通性探测、按用途统计的用量。
- **智能体与权限**——人设分层与按会话覆盖、技能、记忆（按会话、按人、可恢复的已归档记忆、工作记录）、知识库（导入、段落、检索测试、共享、只按知识库回答）、授权矩阵、入群验证。
- **扩展**——带权限审阅的插件市场、已安装插件、MCP 服务器，以及对不再维护的插件和技能的提示。
- **自动化**——定时任务（立即运行、试运行、带每次运行结果和工具的历史、检查与可预览的修复、模板向导）、长期**目标**（创建、编辑笔记与触发条件、立即运行、暂停、运行记录）和实时的**后台任务**监控（可取消）。
- **系统与安全**——账户与验证器、只写凭据保险箱、网络出站与自检、联网搜索（带测试搜索）、默认提示语言、频率限制、日志级别、隐私脱敏，以及**沙盒**工作台（配置与限额、运行记录与作业、工作区文件、工具箱、快照）。

---

## 安全模型

授权从不依赖提示词措辞，而是在代码中三道边界强制执行：

1. **入站关口**——没有 `chat` 能力的人发来的私聊，在写库或调用模型之前就被丢弃。
2. **工具裁剪**——模型只能看到调用者有权使用的工具。
3. **执行器复核**——每次工具调用都按可信上下文重新授权；`chat_id` 和 `scope_key` 由执行器注入，模型给出的值一律丢弃。

所有者是绑定到**某一个通道实例**的身份，通过兑换后台签发的一次性配对码（`/pair XXXX-XXXX`）完成绑定；同一个用户 ID 在另一个实例上没有任何意义。插件拿到的是经过权限检查的门面，永远拿不到内核上下文、数据库或其他实例的事件。保险箱中的明文只交给凭据点名的使用方（`channel:<实例 ID>`、`plugin:<id>`、`mcp:<id>`、`template:<id>`、`tool:<名称>`），并在所有日志、聊天和接口响应中脱敏。

**隐私防护。** 配置了 Web 代理时，网页抓取、只读连接器和插件下载绝不回退到直连。没有代理时，默认只有所有者可以触发直连抓取。服务器公网地址、网卡地址和配置的敏感值，在离开所有者私聊的一切内容中都会被脱敏。

---

## 快速开始

### 1. 启动容器

无需克隆仓库，也不用事先填写任何东西：

```bash
mkdir tgseek && cd tgseek
curl -fsSLO https://raw.githubusercontent.com/DejavuMoe/tgseek/master/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/DejavuMoe/tgseek/master/.env.example
mkdir -p ./data && sudo chown 10001:10001 ./data
docker compose up -d
docker compose logs tgseek
```

后台发布在 `127.0.0.1:8787`。如需远程访问，请在前面放一个终止 TLS 的反向代理，或使用 SSH 隧道（`ssh -L 8787:127.0.0.1:8787 your-server`）。

### 2. 设置管理员账户（含两步验证）

首次启动会打印一次性令牌：

```text
  ADMIN_AUTH_TOKEN: <token>
```

打开 `http://127.0.0.1:8787`，用令牌登录后按引导操作：设置用户名和密码（至少 10 个字符），并建议用验证器 App 扫描二维码、保存八个恢复码（两步登录也可以之后在 **系统与安全 → 账户** 中开启）。

- 令牌只打印**一次**，设置完成后即失效。在此之前，其他所有请求都返回 `403 ADMIN_SETUP_REQUIRED`。
- 令牌丢了或被锁在门外？执行 `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`，会打印新令牌并要求重新设置。通道、凭据和聊天数据都会保留。
- 首次启动还会创建 `./data/.secret_key`（权限 `0600`）。**请与数据库一起备份**：没有它，加密数据无法读取，服务宁可拒绝启动也不会生成新密钥。

### 3. 接入模型和通道

1. **模型** → 添加服务商（预设或自定义地址与密钥），保存一个模型并分配给 `chat` 槽位。一个模型就够了；`guard`、`digest`、`planner`、`fast` 和 `agent` 都是可选的，`embedding` 槽位里的嵌入模型能为记忆和知识库增加按语义的搜索。
2. **扩展 → 插件市场** → 选择一个通道插件（Telegram、Discord、飞书 / Lark、Slack、OneBot v11、企业微信 WeCom 或个人微信 ClawBot），审阅权限后安装，然后启用。
3. **通道 → 新建实例** → 选择平台并填写实例编号（如 `telegram-main`）。Bot Token 等密钥不会直接存进实例配置，而是保存在**凭据保险箱**：在抽屉上方的 **「凭据（保险箱）」** 区域点 **「新建凭据…」**（会自动预填该通道要求的保险箱类型，例如 Telegram 为 `telegram_bot_token`，保存时自动授权给 `channel:<实例编号>`），或选择已有的同类型凭据。全部官方通道的凭据类型与默认接入方式见 [插件市场通道配置表](https://github.com/DejavuMoe/tgseek-plugins/blob/master/README.zh-CN.md#%E9%80%9A%E9%81%93%E5%AE%9E%E4%BE%8B%E4%B8%8E%E5%87%AD%E6%8D%AE%E9%85%8D%E7%BD%AE)。保存并启动实例。
4. **通道 → 所有者身份** → 生成配对码，在该平台上私聊机器人发送 `/pair XXXX-XXXX`。你就成为了该实例的所有者。
5. **概览** → 为机器人所在的每个群选择谁可以和它对话（仅所有者、群管理员或所有人），并发送测试消息。群开放之前，机器人在那里只回答所有者。见[谁可以和机器人对话](docs/zh-CN/guide/access.md)。
6. 和机器人对话吧。在私聊里还可以用自然语言管理它：*"查看系统状态和 7 天 token 用量"*、*"给这个群的管理员授予 chat 和 mod"*、*"每天 22:00 发送本群摘要"*。

可选：设置联网搜索（**系统与安全 → 联网搜索**），添加技能（**智能体与权限 → 技能**）、MCP 服务器（**扩展 → MCP 服务**），并在 **模型** 里用 **测试** 检查每个模型。

---

## 环境变量

只有五项设置，且都有可用的默认值；环境变量全空也是完整的配置。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TZ` | `Asia/Shanghai` | IANA 时区，用于定时任务、静默时段和每日维护。 |
| `ADMIN_WEB_BIND` | `0.0.0.0` | 后台在容器内监听的地址。 |
| `ADMIN_WEB_PORT` | `8787` | 后台端口（同时承载通道 Webhook / WebSocket 入口）。 |
| `ADMIN_WEB_TRUST_PROXY_BIND` | `true` | 确认非回环监听位于宿主机回环端口映射或反向代理之后。设为 `false` 时，非回环监听会阻止启动。 |
| `TGSEEK_VERSION` | `v0.6.30` | `compose.yaml` 使用的镜像标签（服务本身不读取）。 |

`DATA_DIR`（`/data`）由镜像设置，只有在 Docker 之外运行打包产物时才需要修改。其余一切——模型服务商、通道、频率限制、Web 代理与路由、直连访问、敏感值、日志级别、凭据——都保存在数据库中，在后台编辑。v0.4 之前的旧环境变量都会被忽略。

### Web 代理（`warpsocks`）

在 `compose.yaml` 中取消 `warpsocks` 服务和 `depends_on` 的注释，执行 `mkdir -p ./warpsocks && docker compose up -d`，再到 **系统与安全 → 网络出口** 把 Web 代理设为 `socks5h://warpsocks:1080`，立即生效。路由策略（`inherit`、`proxy`、`direct`）决定哪些流量走代理：网页与插件（默认 `inherit`）、模型服务商（默认 `direct`，可按服务商覆盖）、通道（默认 `inherit`，可按实例覆盖）。

WebSocket 接入方式（Discord Gateway、Slack Socket Mode、飞书长连接、企业微信智能机器人、OneBot 正向 WebSocket）与 HTTP 调用一样遵循实例的代理模式，通过 SDK 的 `ctx.ws.connect` 实现（自 `v0.4.2` 起支持）。`proxy` 模式经 Web 代理连接，代理不可用则直接失败；`inherit` 遵循通道路由策略；`direct` 不使用代理。

---

## 升级

升级到 `v0.6.x` 前，请先阅读 [变更记录](docs/zh-CN/CHANGELOG.md) 中自当前版本以来的 **配置变更**，按需更新 `compose.yaml` 和 `.env.example` 对应的配置，在 `.env` 中把 `TGSEEK_VERSION` 设为目标版本。

从 v0.4 起，可以保留现有数据。先拉取镜像，再停服备份，以保证数据库和密钥文件一致。

```bash
docker compose pull
docker compose stop tgseek
cp -a ./data ./data.bak-$(date +%Y%m%d-%H%M%S)
docker compose up -d
docker compose logs tgseek | grep '"database ready"'
```

启动时自动执行增量迁移。服务会拒绝打开结构版本过新的数据库，回滚前请先恢复备份。v0.4 之前的数据库没有迁移路径，请另用属主为 `10001:10001` 的空 `./data` 目录全新部署。

---

## 运维

- **备份**——一切都在 `./data`：`tgseek.sqlite`、`.secret_key`、`plugins/`、`skills/`、`memory/` 和 `mcp-work/`。整个目录一起复制；没有密钥文件，数据库无法读取。
- **优雅停机**——打包产物作为 PID 1 运行并处理 `SIGTERM` / `SIGINT`：停止通道、卸载插件、最多等待 10 秒让进行中的对话结束、执行 WAL 检查点并关闭 SQLite。
- **健康检查**——`bun run /app/dist/index.js --healthcheck` 探测 `GET /api/healthz`（无需登录，返回 `{ ok, version, setupRequired }`）。
- **日志**——标准输出为 JSON 行（`docker compose logs`）；最近 500 条脱敏日志也显示在后台终端（`/api/logs/recent`、`/api/logs/stream`）。
- **数据保留**——消息 30 天，任务运行记录 90 天，用量事件 30 天；记忆和任务长期保留。
- **验收测试**——部署后按 [docs/zh-CN/manual-test.md](docs/zh-CN/manual-test.md) 逐项检查。

### 版本与镜像

Git 标签、GitHub Release、镜像标签和 `tgseek --version` 统一使用 `vX.Y.Z`（CI 会核对标签与 `package.json`）。

| 标签 | 含义 |
| --- | --- |
| `vX.Y.Z` | 不可变的正式版本（生产推荐） |
| `vX.Y` | 该次版本线的最新补丁 |
| `latest` | 最新稳定版 |
| `edge` | `master` 的最新构建 |
| `sha-<commit>` | 精确到提交 |

每个 GitHub Release 还附带 `tgseek-vX.Y.Z-bundle.tar.gz`：包含运行时打包产物及其生产 `node_modules`，可在 Docker 之外用 Bun 1.4+ 运行（`DATA_DIR=./data bun run dist/index.js`）。

---

## 开发

```bash
mise trust && mise install        # Bun 1.4.5、pnpm 12.26.0、Node 26.14.0（仅开发）
pnpm install --frozen-lockfile
pnpm run build:ui                 # Svelte 后台 -> src/web-admin/assets.generated.ts
pnpm run typecheck
pnpm test                         # 单元、集成、启动及端到端测试（v0.4.0、v0.5.0、v0.6.0 至 v0.6.6，含 test/e2e-v066.test.ts）
pnpm exec playwright install --with-deps chromium --only-shell  # 在 Linux 上首次运行前安装
pnpm run test:ui-e2e              # 在 1440×900 和 820×900 下检查管理后台各分区的布局
pnpm run accept:live              # 可选真实平台连通验收（按需设置 LIVE_* 环境变量）
DATA_DIR=./data pnpm run dev      # 首次启动打印设置令牌
pnpm run build                    # Bun 打包 -> ./dist/index.js
pnpm run smoke                    # Linux + Docker：容器冒烟测试
```

编写插件或通道驱动请从 [编写插件](docs/zh-CN/guide/writing-plugins.md) 和 [插件 SDK 指南](docs/zh-CN/plugin-sdk.md) 开始；npm 包 `@tgseek/sdk` 和 `create-tgseek-plugin` 由 [`packages/`](packages/) 构建（`pnpm run build:sdk`），官方插件位于 [`plugins/`](https://github.com/DejavuMoe/tgseek-plugins) 子模块。[`docs/reference/`](docs/reference/README.md) 下的页面由代码生成（`pnpm run docs:gen`）。发版步骤见 [路线图中的发布清单](docs/zh-CN/roadmap.md#4-发版检查清单)。工程约束见 [AGENTS.md](AGENTS.md)。

## 许可证

[Apache License 2.0](LICENSE)。[`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) 中的官方插件采用 MIT 许可证。

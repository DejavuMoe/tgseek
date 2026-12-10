# 变更记录

[English](../../CHANGELOG.md) | 简体中文

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)，统一写作 `vX.Y.Z`。

## [Unreleased]

## [v0.6.3] - 2026-12-10

流式回答、联网搜索与上手引导（[路线图](roadmap.md)，里程碑 `v0.6.3`）：回答一边生成一边显示，机器人回答某位成员后会继续听他说话，可以联网搜索并给出带来源的回答，新安装的实例会被引导到成员可以和机器人对话的状态，机器人自己发出的提示用聊天所用的语言。没有数据库迁移（结构仍是 `v8`）；配置文件里只有 `.env.example` 的镜像标签变了。

### 新增

- **回答流式显示。** 私聊里，回答以草稿的形式显示，模型写多少就长多少（最快每 250 毫秒一次）。群里改为编辑“思考中”那条消息（最快每 1.5 秒一次，并且新增 80 个字符以上才更新）。两种方式都做不到的平台保持“正在输入”提示，并发送写完的回复。每一帧之前会补全没写完的 Markdown，预览不会超过平台的消息长度上限，最终回复会替换掉草稿（如果无法替换群里的那条消息，就作为新消息发送并删除旧消息）。预览不显示没写完的最后一个词，也不显示可能是受保护内容开头的结尾（已登记的机密、配置的敏感值、带分隔符的地址）；等后面的文字表明它不是那个值之后才会出现。工具运行时，预览里显示一行简短的状态（“正在联网搜索…”“正在读取网页…”“正在查记忆…”）；它来自每个工具上固定的标签，绝不取自工具的参数。流式回答支持 `openai`、`openai-responses`、`anthropic` 和 `gemini` 四种协议。拒绝流式请求的模型或网关会被改为整段请求，这个拒绝会记住 7 天。
- **可以中途停止回答。** 读者在平台上停止草稿时（停止按钮，需要 `channel-telegram` `2.2.0`），生成随即结束，已写出的部分作为回复发送，除非这段文字声称做完了某个操作、而这一轮并没有运行任何工具（那样就不会把它保留为回复）。它会记入会话，这一轮记为“已停止”，不会再发出错提示。
- **机器人回答后会继续听。** 新增接话方式 `followup`，现在是群里的默认值：机器人回答某位成员后，3 分钟内（可设 30 到 900 秒）这位成员在同一会话、同一话题里的后续消息不用提到机器人也会得到回答。别的成员插话、这位成员回复或提到了别人，或者连续三次没有叫它就接话之后（只有叫机器人才会重新计数，迟到的回答不会），窗口关闭。只有媒体没有文字的消息不算。`strict` 保持原来的行为（提到、回复机器人、唤醒词、随机插话）。规则固定在代码里，不由模型判断。可以在控制台按会话设置（**智能体与权限 → 记忆与会话 →** 选择会话 **→ 会话设置**），也可以用 `mod_config_chat`。随机插话现在完全不挂载工具；没有被叫到而自己接话的轮次（随机插话、继续听）出错时保持沉默：没有限流提示、没有队列已满的表情回应、也没有出错提示。
- **联网搜索。** 新工具 `web_search`（查询词，可选时效、站点和条数）通过你自己部署或付费的服务搜索：SearXNG、Brave Search 或 Tavily；供应商提供搜索时（Anthropic、OpenAI Responses、Gemini），也可以用对话模型自带的搜索。在 **系统与安全 → 联网搜索** 里设置：方式（默认 `off`，另有 `auto`、`native`、`backend`）、搜索服务、地址、API Key（授权给 `tool:web_search` 的保险箱凭据）、每次返回的条数，以及谁可以搜索（所有能和机器人对话的人，或仅所有者）。搜索关闭或无法运行时，这个工具不会出现。每个会话每分钟最多 10 次搜索，查询词会先去除隐私信息并截到 400 个字符，结果带编号、作为不可信数据交给模型。搜索服务按网页出口规则访问，所以配置了代理时会“失败即关闭”。这个页面显示此刻一次搜索会用什么，**测试搜索**会真实搜索一次，不计入任何会话的次数。内网 SearXNG 的开关只对真正属于内网的地址有效；公网地址照常做公网地址检查并遵循代理策略。`site` 过滤里如果出现受保护的值，它会在搜索发出前被去掉；**测试搜索** 会遮蔽结果每个字段里的机密；通道报告的设置问题像日志一样被遮蔽。
- **带来源的回答。** 依据了搜索或抓取页面的回答，结尾会以编号链接列出真正用到的来源，并用 `[n]` 标注对应的陈述。只显示纯文本的平台现在会把链接写成 `标题 (https://…)`，不再丢失地址。
- **更好的网页读取。** `web_fetch_clean` 提取网页正文（先找文章，再找主体区域，最后找文字最密的容器；菜单和链接堆会被去掉），分页返回（`offset`、`maxChars`，带 `totalChars` 和 `nextOffset`），每个地址、每条路径缓存十分钟（直连抓取的页面在使用代理时不会被拿出来用，反过来也一样）。所有能和机器人对话的人都可以使用，直连与代理规则不变。因为现在对所有有“对话”权限的人开放，抓取器会连接通过了公网地址检查的那个地址（每一跳只解析一次名字；请求在 `Host` 头和 TLS 握手里带的是页面自己的主机名），所以稍后解析结果不同的名字也无法把请求引向内网地址。使用自己解析名字的代理（`socks5h`）时没有变化。PDF 链接和需要 JavaScript 渲染的页面仍然不支持。
- **谁可以和机器人对话：每个群一个选择。** 仅所有者、群管理员或所有人。它只设置 **群管理员** 和 **所有人** 两个角色的 **对话** 权限，其他权限和针对个人的规则保持不变。如果有一条规则让群管理员在所有会话里都有 **对话** 权限（范围为 `global`），每个群都会向它的管理员开放；按群的选择无法取消这一点，控制台显示的是授权实际认可的结果。有三处可以选择：
  - 没有 **对话** 权限的成员在群里提到或回复机器人时，那个群每六小时收到一条简短提示（“这里还没有对成员开放”），所有者则收到一条带三个按钮的私信：所有人、仅群管理员、保持关闭。按钮做出的改动和控制台里的选择完全相同，所以“保持关闭”会真的取走两个角色的 **对话** 权限，并且会被记住，所有者不会再被询问。成员写的内容不会转给所有者。陌生人的私信仍然在存储任何内容之前就被丢弃。
  - “机器人被加入了某个群”的通知，在这个群还没开放时带有同样的按钮；所有者自己把机器人拉进群时现在也会发这条通知。
  - **概览** 的清单多了两步：**决定谁可以和机器人对话**（每个群一个选择，点一下就保存）和给每位所有者的私聊 **发送一条测试消息**。
- **健康提示。** **概览** 的 **需要留意** 卡片（以及 `sys_status` 返回的 `hints`）会指出：机器人在群里、没有一个群对成员或管理员开放，并且其中至少有一个还没做出选择（所有者选择保持关闭的群不算）；设置了对话模型，却没有给“摘要”分配模型；联网搜索关闭或无法运行；某个通道报告了设置问题。通道插件通过 `reportStatus({ problems })` 报告问题；`channel-telegram` `2.2.0` 会在群隐私模式让机器人读不到群消息时报告 `group_privacy`。
- **提示语用聊天所用的语言。** 机器人自己发出的一切（配对、错误、状态提示、限流、目标标题、验证、开放对话和学习通知），以及控制台显示的错误信息，都有简体中文和英文两个版本。每个会话可以有自己的提示语言，否则用默认值（**系统与安全 → 通用 → 默认提示语言**，即 `defaultLocale`；首次设置时选了英文控制台则是英文，否则是 `zh-CN`）。控制台每次请求都会带上自己的语言，所以接口错误以控制台的语言返回。入群验证的题目用该聊天的语言生成。回答的语言仍由对方的消息和人设决定。给模型看的文字仍是英文。

### 变更

- **群默认使用 `followup`。** 机器人在某个群回答过一位成员后，会继续听这位成员接下来的消息。想要原来的行为，把会话设为 `strict`。
- **在未开放的群里提到机器人的成员会得到提示**（每六小时一次），而不是被悄悄忽略；所有者会被询问怎么处理。
- **`web_fetch_clean` 需要“对话”权限**（原来是“任务”），并且对直连规则会拒绝的调用者隐藏。
- **槽位超时变成流式回答里两段内容之间允许的最长沉默**；一轮对话仍只有一个整体时限。
- **流式时的备用模型。** 第一段文字出现之前，备用链照常切换。之后不会悄悄换成别的模型：预览会被清空，换成重试的结果或一条出错提示。
- **“模型不可用”“处理超时”等固定文字** 不再永远是中文：它们跟随会话的提示语言。
- **纯文本平台上的网页链接** 会保留地址（见“带来源的回答”）。
- **模型供应商自带的搜索** 由工具作为一次旁路请求发出，而不是放在对话轮次里，这样每个供应商都只有一个工具、一次权限检查、一个限流和同一套不可信数据的包装。用量以新的用途 `search` 记录。

### 接口

- 上手引导：`GET /api/onboarding`（`access`、`hints`、`testMessage`）、`PUT /api/onboarding/access`（`scopeKey`、`access`：`owner`、`chat_admin` 或 `everyone`）、`POST /api/onboarding/test-message`（没有已绑定的所有者时返回 `409 NO_OWNER`）。
- 搜索：`GET /api/search/status`（`mode`、`provider`、`problem?`；问题代码 `no_backend`、`no_address`、`no_key`、`no_vault`、`no_chat_model`、`no_native_search`、`native_unknown`、`nothing_available`）、`POST /api/search/test`（`{ query }`）。
- 会话：`GET|PUT /api/chats/<scopeKey>/conversation`（`engagement`、`followupWindowSec`、`locale`、`streaming`）。
- 设置：`search`（`mode`、`backend`、`baseUrl`、`allowPrivateNetwork`、`secret`、`maxResults`、`access`）、`defaultLocale`。控制台每次调用都带 `X-Tgseek-Locale`。
- 工具：新增 `web_search`；`web_fetch_clean` 新增 `offset` 和 `maxChars`；`mod_config_chat` 新增 `engagement`、`followupWindowSec`、`locale` 和 `streaming`；`sys_status` 返回 `hints`。
- 通道驱动（`@tgseek/sdk`）：`sendDraft` 除 `true` 和 `false` 之外还可以返回 `"stopped"`（旧核心把它当作“已显示”，旧插件仍返回 `true`）；`reportStatus({ problems: [{ code, message }] })`；只显示纯文本的通道，链接地址由核心附在文字后面。
- 用量用途 `search`。

### 升级说明

- **没有数据库迁移。** 结构仍是 `v8`。配置上唯一的变化是 `.env.example` 里的镜像标签。
- **回答默认流式显示。** 单个会话可以关闭（**会话设置 → 回答怎么显示**）；“思考中”的提示仍会显示。
- **群使用 `followup`。** 如果成员收到了他们没有要求的回答，把会话设为 `strict`，或者缩短窗口。
- **联网搜索在你设置之前是关闭的。** **概览** 会提醒你。Brave 或 Tavily 的 Key 要先存进凭据保险箱，并授权给 `tool:web_search`。SearXNG 实例需要在 `settings.yml` 的 `search.formats` 下加上 `json`，在内网时还要打开 **SearXNG 在内网** 开关。
- **所有能和机器人对话的人都可以用 `web_fetch_clean`**，仍受 **没有代理时谁可以直连抓取** 和代理规则约束。
- **检查你的群里谁可以说话。** 机器人已经在、但没人开放过的群仍然只回答所有者；**概览** 现在会显示这一点，成员在那里提到机器人会触发发给所有者的询问。
- **要在 Telegram 上使用停止按钮和群隐私提示，** 请在 **扩展** 里把 `channel-telegram` 更新到 `2.2.0`；用旧版本时，流式显示照常，只是停止按钮不会结束生成。

### 测试

- `test/e2e-v063.test.ts` 用真实进程配合一个回环通道（草稿、编辑、按钮）、一个脚本化的流式模型和一个脚本化的 SearXNG：健康提示和测试消息、私聊里的多帧草稿、未开放的群里的提示和所有者的按钮（英文聊天里同样的提示是英文，陌生人的私信被丢弃）、群里对占位消息的编辑、不提到机器人也得到回答并被另一位成员打断的继续听、严格模式、群里问题基于联网搜索作答并带编号来源和状态行、停止草稿后保留已写的部分、拒绝流式的模型、对单个聊天关闭流式、任何请求里都没有密钥、干净退出。
- 流式网关、不完整 Markdown、回复流、接话方式、联网搜索、上手引导、词典（两种语言的键相同、每个键都被用到）和提示文字的单元与集成测试，以及对入站、网页、任务和格式化测试的补充。一个 lint 测试禁止在 `src/i18n/` 之外的 `src/` 里出现中文字面量。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.2
+TGSEEK_VERSION=v0.6.3
```

## [v0.6.2] - 2026-12-10

学习与进化（[路线图](roadmap.md)，里程碑 `v0.6.2`）：机器人从回答的效果中学习，在之后的轮次里用上学到的东西，并列出每一项学到的改动及其依据，附带撤销。数据库在首次启动时升级到结构 `v8`（只增不改，见升级说明）。

### 新增

- **机器人会留意一轮对话的结果。** 每一轮都有一个结果：是否成功、运行了哪些工具、哪些失败了、这个人是否在下一条消息里纠正了它、是否又问了同样的问题，或者对回复点了表情回应。对机器人回复点 👍 或 👎 算作反馈，但只算这条回复所针对的人或所有者的。没有反馈按钮，也不需要学任何命令。
- **经验。** 一次纠正（“不对，用要点列出”）、一个明确的要求（“记住，总是先看预发布环境的日志”）或一个需要多个工具的任务会在后台被复查，值得保留的内容会变成一条*经验*：一句话，说明该怎么做事或该怎么回答某个人。适合某条消息的那几条经验会加入之后轮次的提示词。总是被纠正的经验会失去可信度并退役；退役的经验可以在 90 天内恢复。
- **谁能教什么由代码固定。** 所有者的经验可以适用于所有地方。版主的经验适用于那个会话。成员只能教机器人在那个会话里怎么回答*他自己*：它到不了其他成员、其他聊天，也永远进不了所有者的全局经验。目标、后台任务、定时任务，以及从网页、文件或工具读到的任何内容都教不了任何东西；照抄自工具结果的句子，或读起来像是关于机器人规则、权限或密钥的指令的句子，会被拒绝。
- **会自己编写和退役的技能。** 所有者第二次要求做同一个多步任务（五次或更多工具调用、没有出错、没有被纠正）时，机器人会根据这两次运行起草一个技能，并告诉所有者。被纠正过的技能会为自己提出修订。90 天没人用过、或总是失败的技能会被停用并发出通知。不会删除任何东西。技能多到提示词放不下时，列出的是与消息相关、过往表现更好的那些。
- **会演进的所有者偏好。** 所有者把同一件事纠正两次时，机器人会为人设的所有者偏好提出一行，并先征求同意。身份和规则绝不会被机器人修改。
- **学到的一切都有记录，可以撤销。** **智能体与权限 → 学习**列出每一项学到的改动（事实、个人资料条目、经验、技能改动、所有者偏好），附带它的来源和依据、哪些在等待批准，以及每一项的**撤销**。经验可以在那里添加、编辑、退役和恢复。需要确认的条目会立即发到所有者的聊天里，带批准和放弃按钮；所有者每周还会收到一份“我学到了什么”小结，每一项都带撤销按钮。
- **控制。** 每类学习各有一个方式（事实、经验、所有者偏好、技能：自动、先征求同意、关闭），每个会话一个开关（**智能体与权限 → 记忆与会话**），以及学习的每日 Token 额度（`learningDailyTokens`，默认 200 000）。额度用完后，学习暂停到第二天，并通知所有者一次；回复不受影响。
- **每周数据。** 概览页的**本周学习**卡片显示最近 7 天与前 7 天的对比，以及最近 8 周被纠正回答的比例：回答轮数、被纠正和重复的请求、失败的轮次和工具错误、用到经验或技能的轮次、学到、退役和撤销了什么，以及学习用掉的 Token。
- **来自四个平台的表情回应。** 官方 `channel-telegram`、`channel-discord`、`channel-slack` 和 `channel-feishu` 插件（`v2.1.0`，核心 ≥ `0.6.2`）会上报机器人回复上的表情回应。Telegram 需要机器人在群里是管理员；Slack 和飞书需要多订阅一个事件、多申请一项权限（见用户指南里的各通道页面）；Discord 不需要任何设置。

### 变更

- **复盘按来源分别读取依据。** 每日复盘（以及一次提前的复盘：某个会话出了问题、随后安静下来时）分别查看所有者的记录、每个会话的版主和每位成员，所以一个人的纠正绝不会影响为另一个人保留的内容。它可以改写、合并和退役经验，而不只是往文件里追加。
- **`LESSONS.md` 是经验的镜像。** `global/LESSONS.md` 现在列出全局经验，经验变化时会被重写；编辑这个文件会增加或退役经验。它的末尾不再被贴进提示词：经验按消息挑选。
- **每轮的记忆调用还会留意对上一个回答的纠正和肯定**，对每位调用者都是如此。较重的复查只在有东西可学时运行（一次纠正、失败后的成功、三次或更多工具调用、要求记住），所以大多数轮次不会多花任何调用。
- **设置改名。** *对话后自动提取记忆*（`autoExtractEnabled`）变成了**事实与个人资料**：自动、先征求同意或关闭（`factLearningMode`）。原先关闭了它的安装仍保持关闭。
- 技能的学习方式（`learningMode`）新增 `off`：机器人此时不会自己提出技能；所有者明确要求的技能仍会起草，等待批准。

### 接口

- 学习：`GET /api/learning/overview`、`GET /api/learning/events`（筛选条件 `status`、`kind`、`scope`、`before`、`limit`）、`POST /api/learning/events/<id>/approve|reject|undo`（条目所处的状态不允许该操作时返回 `409`）、`GET|POST /api/learning/lessons`、`PUT|DELETE /api/learning/lessons/<id>`、`POST /api/learning/lessons/<id>/restore`、`GET|PUT /api/learning/chat?scope=`。
- 设置：`factLearningMode`、`lessonLearningMode`、`preferenceLearningMode`、`learningDailyTokens`、`learningWeeklySummary`；`learningMode` 接受 `off`。`autoExtractEnabled` 仍被接受，并换算成新设置。
- `POST /api/agent/reflect` 还会报告 `lessonsUpdated`、`lessonsRetired`、`pending`、`preferences` 和 `groups`。
- 通道驱动（`@tgseek/sdk`）：可选的入站事件 `{ type: "reaction", reaction: InboundReaction }`，以及限制 `MAX_REACTIONS_PER_EVENT`、`MAX_REACTION_CHARS`。
- 用量用途：`learning`（一轮之后的复查、复盘、起草技能、工作记录摘要），与 `extract` 并列。

### 升级说明

- **结构 `v8`** 在首次启动时应用，只增不改；被这个版本打开过的数据库无法被旧版本打开，因此如果可能需要回退，请先备份 `<DATA_DIR>`。
- **已有的 `LESSONS.md` 行会变成经验。** 首次启动时，`global/LESSONS.md` 里的列表行会被接收为全局经验（下次有经验变化时，文件换成新的格式）。之后请查看**智能体与权限 → 学习 → 经验**，让不再适用的经验退役。
- **要接收表情回应**，请在**扩展**里把四个通道插件更新到 `v2.1.0`，然后按用户指南里的平台步骤操作（Telegram：把机器人设为群管理员；Slack：scope `reactions:read` 和 `reaction_added` / `reaction_removed` 事件，然后重新安装应用；飞书：两个表情回应事件，并发布新的应用版本）。不做这些，其他一切照常工作；机器人这时只从文字形式的纠正中学习。
- 学习只在有信号时增加后台模型调用，并且不超过 `learningDailyTokens`。如果你希望先批准再生效，可以在**系统与安全 → 通用 → 自主学习与进化**里把某一类设为**先征求同意**或**关闭**。

### 测试

- `test/e2e-v062.test.ts` 针对脚本化的模型运行真实进程：所有者的纠正变成经验，并到达下一个相似的轮次；成员的纠正只改变在那个群里对这位成员的回答；表情回应只算回复所针对的人或所有者的；第二次相似的五步任务之后起草出带依据的技能，第一次之后不会；撤销与恢复；抓取到的网页里的指令不会变成经验；学习在额度处停止，而回复照常进行。
- 学习模块（来源与作用范围、文本筛查、学习记录、经验、流水线、技能生命周期、所有者偏好、复盘、接口）以及 `v7` → `v8` 迁移的单元测试。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.1
+TGSEEK_VERSION=v0.6.2
```

## [v0.6.1] - 2026-12-10

分层记忆与知识库（[路线图](roadmap.md)，里程碑 `v0.6.1`）：机器人把学到的内容分层保存，每层都有明确的归属；不再悄悄忘掉任何东西；可以查找自己做过的工作；并根据文档回答、附上来源。数据库在首次启动时升级到结构 `v7`（只增不改，见升级说明）。

### 新增

- **每个人一份个人资料。** 一个人说过的关于自己的内容保存给这个人：怎么称呼、怎么回答他（名字、语言、语气、长度）会跟着他进入同一通道上的每个群，其余内容只留在他自己的私聊里。其他任何人的对话轮次都不会收到。用户可以问机器人它知道自己什么，并让它忘掉（`memory_profile`）；控制台在**智能体与权限 → 记忆与会话 → 人物资料**下列出个人资料。
- **不再悄悄忘掉任何东西。** 被更新的事实取代、被合并、在上限处被挤出，或半年没用过的记忆会被*归档*：它退出召回，但 30 天内仍可恢复（**智能体与权限 → 记忆与会话 → 已归档 n**，**恢复**）。新事实与已有记忆相近时，由模型决定是添加、并入已有记忆、取代旧记忆还是跳过，并且受代码强制的限制：绝不动置顶的记忆；除非说话的人有权设置规则，否则绝不动规则；绝不动关于别人的记忆。
- **知道什么时候该沉默的召回。** 只有与消息相关的记忆才会加入提示词：共有的词必须通过下限；有嵌入模型时，相似度必须通过按该模型在你自己的数据上测得的下限。不相关的问题得不到任何记忆，而不是最近的五条。每条记忆都显示它的来源和使用次数。
- **长期笔记。** 每个会话有一份简短的 `MEMORY.md`，由它的记忆写成，记忆变化时每夜刷新；你自己写的笔记绝不会被覆盖。所有者的 `USER.md` 和 `LESSONS.md` 里的最新经验，会在适用的每一轮读取。
- **工作记录：机器人可以查找自己做过的工作。** 会话安静半小时（或达到 12 轮）后写下一条记录：被要求做什么、运行了哪些工具、结果和怎样结束。`session_search` 之后可以找到它们（“上周你查服务器时发现了什么？”），并展示其中的步骤。一个人只能看到自己的记录；所有者可以清除一个会话的记录，任何人都可以删除自己的（`session_forget`）。**智能体与权限 → 记忆与会话 → 会话记录 → 工作记录**列出它们，带**立即记录**。设置 `episodeMode`：`summary`（默认：做过实际工作的每一段花一次低成本模型调用）、`outline`（不用模型）或 `off`。
- **每个成员都能搜索历史。** `chat_history_search` 按关键词查找会话里较早的消息，返回带链接的片段。按时间或按人列出以及导出仍然只属于版主和所有者。
- **带导入、搜索和来源的知识库。**
  - 导入 Markdown、文本、HTML、CSV、JSON、DOCX 和 PDF 文件（最大 8 MiB）或一个网页：在控制台（**智能体与权限 → 记忆与会话 → 知识库**）中，或直接把文件或链接发给机器人（`kb_import`，群里限版主和所有者，私聊里任何人都可以）。一切都以你可以阅读和编辑的 Markdown 保存。PDF 由能读 PDF 的模型转录；没有这样的模型时，导入会如实说明。
  - 文档被切成段落，按词搜索；有嵌入模型时还按语义搜索。提问时自动带上相关段落（`kbAutoRetrieve`），回答引用它们：回复末尾附上来源列表。
  - 每个会话的**严格模式**：只根据知识库回答，没有涵盖时如实说明，适合 FAQ 和支持群。
  - **共享。** 所有者可以让全局知识库中的一个文档或文件夹在选定的会话里可读（`kb_share`，或在控制台中）；在那里它保持只读。
  - 控制台显示每个文档的状态、它的段落、已生成向量的比例、重建索引按钮，以及**检索测试**标签页，显示一个问题会检索到什么，带分数。
- **两个可选的模型槽位。** `fast` 用于低成本的后台工作（记忆提取与判断、工作记录摘要），`agent` 用于后台任务和目标。留空时，它们分别由 `digest` → `guard` → `chat` 和 `planner` → `chat` 应答，所以一个模型仍然够用。除 `chat` 外每个槽位都可以清除。概览页按用途显示模型用量（对话、记忆提取、压缩、学习、摘要、目标、后台任务、定时任务、导入）。
- **指出不再维护的扩展。** 从市场安装的官方插件或技能不再维护时，扩展页面在它的卡片上说明（如有替代品，一并说明），并建议卸载。卸载之前它继续工作；但不能再从市场安装。自己上传的插件，或来自自行添加的来源的插件，不会被标记。

- **有顺序的备用链路。** **模型 → 备用链路 → 配置备用** 选“手动指定”时，可以排一条最多 5 个模型的链路：添加、移除、调整顺序，请求从第一个开始依次尝试。链路里新加入的模型在保存前先发探针请求，有一个失败就什么都不改；调整顺序或移除不需要探针。卡片按顺序列出整条链路。自动发现、关闭、训练数据策略和冷却与之前一样。`sys_fallback_manage` 除了单个 `providerId` / `modelId`，也接受有顺序的 `models` 列表。
- **出口延迟测试。** **系统与安全 → 网络出口 → 当前出口 → 测试延迟** 按已保存的设置测量：经代理请求一次；有流量允许直连时再直连请求一次，目标固定为 `www.cloudflare.com`。结果显示往返时间、Cloudflare 节点、WARP，代理仍从服务器自己的地址出去时给出警告。代理无法使用时如实报告，不会绕过代理发请求。表单有未保存的修改时，控制台会提示而不进行测试。

### 变更

- **只配置一个模型也能从对话中学习。** 对话后的提取现在运行在 `fast` 槽位或它的替补上，所以只有聊天模型的安装也能学习。这会在每个得到回复的轮次花一次小模型调用（存在相似记忆时再多一次）。可以在**系统与安全 → 通用 → 自主学习与进化 → 对话后自动提取记忆**里关闭，或给 `fast` 分配一个低成本模型。
- **成员不能再靠说一句话来设置群规则。** 规则只从所有者、版主，或本人在自己私聊里的发言中学习。所有者在自己私聊里说出的规则会以**置顶** / **丢弃**按钮的形式提议，置顶后在所有地方生效。
- **夜间整理改为归档而不是删除**，从不合并关于不同人的记忆，并且除了删除未置顶的完全重复项外，不动所有者的全局规则。
- **知识库限制**：单个文档可达 1 MiB（原为 128 KiB），一个会话可存 2 000 个文件（原为 200）；机器人用 `kb_write` 写的笔记仍为 128 KiB。一个安装最多索引 50 000 个段落（`kbMaxChunks`）。
- **模型读到的是英文**：记忆提取与维护、工作记录、每日复盘和摘要同样如此；它们写出的内容使用聊天的语言。
- 服务商已关闭的文本槽位，与空槽位一样由它的替补应答。
- **查询之后说“已完成”也会被核对。** 这一轮只做了查询，回复却说机器人做了某件事（“我已经把他封禁了”），会像完全没有调用工具的回复一样退回给模型一次。只是转述查询结果的回复不受影响。
- 官方市场不再提供 `chat-notes`、`web-toolkit` 和四个技能包（`code-review`、`daily-briefing`、`log-triage`、`tech-translator`）；已安装的副本继续工作，并被标为**不再维护**。
- **智能体与权限 → 记忆与会话**：视图切换在两种语言下都保持一行（结构化记忆 / 知识库 / 会话记录，Memories / Knowledge / Sessions），完整名称在悬停提示里。
- **供应商 / 模型名和长 ID 保持一行**：表格和卡片（模型分工、用量、备用链路卡片和冷却、概览、试验场结果、供应商模型目录、权限主体和会话、任务模板、凭据、后台任务 ID、MCP 工具）里用省略号截短，悬停显示全文，不再在斜杠后折行。

### 修复

- 运行快照曾列出 `kb_read` 随后拒绝读取的全局知识库文件；现在只列出该会话可以读取的内容。
- 在分配嵌入模型之前保存的记忆，可能要等最多十分钟才有向量；现在模型一出现就会建立索引。
- 模型能看到的两处占位文本仍是中文（空的用户消息、非视觉模型无法查看的图片）。
- **迟到的消息可能从长会话中消失。** 一条迟到且平台时间戳更早的消息（Webhook 重试、转发较慢）会排在会话摘要已经覆盖的位置之前，机器人既看不到它，也不会把它写进摘要。现在这类消息会紧跟在该位置之后：它会被显示，并进入下一次摘要。
- **确认对话框点了不关。** 从 v0.5.9 起，Web Admin 里的每个确认框（删除目标、任务、记忆、凭据、供应商等，放弃未保存的修改，带着未保存的修改离开页面）在点 **取消** 或确认按钮后仍停留在屏幕上，尽管选择本身已经执行。现在两种回答都会关闭对话框。

### 接口

- 槽位：`PUT /api/llm/slots/<slot>` 新增 `fast` 和 `agent`；除 `chat` 外每个槽位都可用 `DELETE /api/llm/slots/<slot>` 清除；`GET /api/providers` 新增 `serving`（每个文本槽位实际由哪个槽位应答）。
- `GET /api/overview`：用量汇总新增 `byPurpose`。
- 记忆：`GET /api/memories/people`（一个人的条目全部归档时也会列出，`entries` 为 0，并带 `retired` 数量）、`GET|DELETE /api/memories/profile?scope=`、`GET /api/memories/retired?scope=`、`POST /api/memories/restore`；记忆行新增 `source`、`confidence`、`useCount`、`lastUsedAt`、`visibility` 和退役相关字段；`GET /api/memories/scopes` 新增 `retired`，并且不再列出个人资料。
- 工作记录：`GET /api/episodes?scope=`（机器人知道发起人的名字时，每条记录带 `callerName`）、`GET /api/episodes/scopes`、`POST /api/episodes/sweep`、`DELETE /api/episodes/<id>?scope=`、`DELETE /api/episodes?scope=[&callerId=]`。
- 知识库：`GET /api/kb/overview`、`GET /api/kb/documents?scope=`、`GET /api/kb/chunks?scope=&path=`、`POST /api/kb/reindex`、`POST /api/kb/import?scope=&filename=`（原始文件作为请求体，最大 8 MiB）、`POST /api/kb/import-url`、`POST /api/kb/search`、`GET|POST|DELETE /api/kb/bindings`、`GET|PUT /api/kb/chat?scope=`。
- `GET /api/plugins` 和 `GET /api/skills` 的条目新增 `retired`（`null` 或 `{ reason, replacedBy? }`）；安装已退役的市场条目返回 `410` 和 `code: "ITEM_RETIRED"`。
- 设置：`episodeMode`、`kbAutoRetrieve`、`kbMaxChunks`。
- 工具：`memory_profile`、`session_search`、`session_forget`、`chat_history_search`、`kb_import`、`kb_share`；`kb_search` 返回带引用标记的段落。
- `PUT /api/llm/fallback` 在 `mode: "manual"` 时接受 `chain`：有顺序的 `{ providerId, modelId }` 列表（1–5 个，不可重复）；只有手动链路里新加入的模型会被探测，探针失败返回 `400` 并指出是哪个模型。单个 `providerId` / `modelId` 的写法仍然可用。
- `POST /api/proxy/test`（空请求体）测量已保存的出口路线，返回 `{ test: { testedAt, generation, proxy, direct, directDomains } }`。不接受目标地址，也从不返回代理地址或密码。

### 升级说明

- **结构 `v7`** 在首次启动时应用，只增不改；被这个版本打开过的数据库无法被旧版本打开，因此如果可能需要回退，请先备份 `<DATA_DIR>`。
- **后台的模型用量会略有增加**：自动记忆（每个得到回复的轮次一次小调用）和工作记录摘要（每段实际工作一次）现在即使只配置了聊天模型也会运行。两者在**系统与安全 → 通用 → 自主学习与进化**里都有开关，分配了 `fast` 槽位时都使用它。
- 知识库索引在首次启动时根据已有文件建立；分配了嵌入模型时，它们的段落会在后台生成向量。

### 测试

- `test/e2e-v061.test.ts` 针对脚本化的模型运行真实进程：槽位替补、跟着一个人进入群的偏好、不会跟进去的私密事实、被取代的事实、空召回、所有者能找到而其他人看不到的工作记录、Markdown 与 PDF 导入、带引用的回答、严格模式和全局文档共享。
- `pnpm run test:ui-e2e` 在三种宽度下走一遍新视图（人物资料、已归档的记忆、工作记录、知识库导入、检索测试、共享、回答方式、不再维护的扩展提示），并检查确认框和抽屉的放弃提示在两种回答下都会关闭、记忆视图切换在两种语言下保持一行、备用链路卡片和抽屉，以及延迟测试的未保存提示。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.6.0
+TGSEEK_VERSION=v0.6.1
```

## [v0.6.0] - 2026-12-10

`v0.6` 系列的 Foundation 里程碑（[路线图](roadmap.md)）：智能体记得工具返回过什么，一轮对话携带的内容有上限，慢的对话能正常收尾，模型读到的提示词是英文。

### 新增

- **会话记录。** 每一轮都连同工具调用和结果一起记录（`session_events`，与消息一样保留 30 天）。像“刚才第二个是什么来着？”这样的追问，会根据先前的结果回答，而不是再调用一次工具。工具结果只属于发起者所在的队列：同一个群里的其他成员永远收不到；取得结果时凭的所有者身份或能力被收回后，不再回放给本人；平台无法区分的匿名群管理员则完全不回放。目标运行、后台任务和代理任务各自记录自己的队列。**智能体与权限 → 记忆与会话 → 会话记录**以只读方式显示。
- **上下文预算。** 一轮对话携带的内容有上限：`compact`（约 8 000 token）、`balanced`（24 000，默认）或 `generous`（64 000），且不超过聊天模型上下文窗口的一半。在**系统与安全 → 通用 → 预算与时限**中设置，或在**智能体与权限 → 记忆与会话**中按会话设置。模型新增上下文窗口和输出上限，有的服务商会从模型列表自动填入，也可以在模型表单中编辑；token 估算会按模型根据服务商报告的数量自行校准。
- **压缩。** 积压超出预算时，较早的对话会被并入结构化摘要（Topics、Decisions、Open、People）：一轮开始前、一轮结束后在后台，以及每晚对活跃的会话进行。长期事实在被并入摘要之前会先存入该会话的记忆。被服务商拒绝为过大的请求会以一半预算重试一次；在工具循环内，已收集的工具结果会被缩短后重试一次。
- **单次回复时限**（`chatTurnTimeoutSec`，60–900 秒，默认 180，**系统与安全 → 通用 → 预算与时限**）。到 80% 时，仍在使用工具的一轮在调用者可以启动后台任务时把其余工作交给后台任务，否则用已有结果收尾。超时会回复超时提示，而不是“模型不可用”。
- **同一条模型响应里的只读工具调用并行运行**（最多四个同时），查询不再互相排队。
- **用反馈代替沉默。** 被限流的调用者每个窗口只被告知一次，队列已满时用表情回应（平台支持表情回应时）。
- **文档。** 用户指南（`docs/guide/`）：快速开始、每个通道一页、通过 MCP 做浏览器自动化、故障排查。`pnpm run docs:check` 校验版本标记、链接以及中英文页面的配对。
- **提示词评测**（`pnpm run eval:prompts`）：可选的评分表，针对用 `EVAL_*` 变量配置的真实模型，运行回复语言、声称已执行、拒绝和追问的场景。

### 变更

- **模型读到的是英文。** 系统提示词、运行快照、循环提示、注释，以及每个工具的描述、参数说明、错误和结果文本都是英文；模型被告知用用户最新一条消息的语言回复，除非人设另有规定。机器人自己发出的提示（错误、配对、验证），以及摘要、定时任务、目标和记忆维护的提示词暂时不变。
- **为服务商缓存调整的提示词顺序**：先是人设、格式、安全和基本规则；然后是环境、技能目录和所有者规则；最后是运行快照、摘要和记忆。当前时间移到了最后一条用户消息的末尾。
- 原来每 40 条消息重写一次的滚动摘要被压缩取代；现有的摘要会保留并继续扩展。
- 没有设置 `digest` 模型时，摘要、整理和日报改用 `chat` 模型；没有设置 `planner` 模型时，目标、代理任务和 Playbook 研判也改用它，而不是失败。
- “声称已执行”检查（回复说“完成了”而没有运行过工具）也能识别英文和日文。
- 在群里 `kb_write` 现在需要 `mod`（或所有者身份）；成员仍可在自己的私聊里写笔记。
- 启动后台任务需要 `task`、`code` 或所有者身份；仅有 `chat` 仍可列表和取消任务。
- `manage_background_task` 只向启动任务的人和所有者显示任务的指令和步骤记录；会话里的其他成员只能看到状态、标题和已发出的结果。
- 一轮结束之后（超时、服务停止或预览被取消）不再开始新的工具调用；时间快用完时尚未开始的调用会被答复为“未运行”。
- 会用请求做训练的免费备用模型不再被选用，除非允许（`allowTraining` 现在默认关闭）。
- 在 Linux 上，所有者沙盒没有 Landlock 启动器时拒绝运行，而不是退回到不受限的 Shell。
- MCP：服务器的只读标注不再单独启用工具——新工具需要等待批准，除非服务器被标为信任（现有服务器保留它原有的只读工具）；已断开的 stdio、SSE 和 HTTP 会话显示为错误，并以退避方式重连。
- 代理任务遵循 `chatMaxIterations`，纠错记录遵循 `reflectionEnabled`，图片抓取器的错误提示现在也列出 GIF。

### 升级说明

- 数据库在首次启动时升级到结构 `v6`（只增不改；迁移无需任何操作）。旧版本无法打开 `v6` 数据库。
- 曾为免费备用链开启训练模型的运维人员，需要重新打开该开关。
- 服务器标为只读的新 MCP 工具不再自动提供：请在**扩展 → MCP 服务**中批准它们，或把服务器标为信任。
- 依赖中文系统提示词来定下语气的人设仍按原文生效；要固定回复语言，请在人设里写明（“Always reply in Chinese”）。
- 早期版本存储的消息保留中文的转发标签；它们仍然可以被读取。

### 接口

- `GET /api/sessions` 列出有会话记录的会话；`GET /api/sessions?scope=<scopeKey>&limit=&before=` 分页查看其中一个会话的各轮。
- `GET|PUT /api/chats/<scopeKey>/context` 读取和设置会话的上下文预算（`null` 表示跟随全局设置）。
- `GET|PUT /api/settings` 携带 `contextBudget` 和 `chatTurnTimeoutSec`。
- `GET /api/providers/<id>/models` 的模型行携带 `contextWindow`、`maxOutputTokens` 和 `tokenRatio`；`POST` 接受前两项。
- `PUT /api/mcp/servers/:id/tools/:tool` 接受 `read`；MCP 服务器携带 `trusted`。
- 清理会话时还会报告被删除的 `sessionEvents`。

### 测试

- `test/e2e-v060.test.ts`：真实进程加脚本化模型，覆盖会话记录追问、群里的队列隐私、压缩、过大请求的重试，以及交给后台任务的慢工具。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.9
+TGSEEK_VERSION=v0.6.0
```

## [v0.5.9] - 2026-12-09

### 变更

- **Web 管理后台不会再悄悄丢掉未保存的修改。** 抽屉和页内编辑器（人设、知识库、滚动摘要、系统设置、账户）里有未保存的修改时，按 `Escape`、点击遮罩或关闭按钮、切换分区或标签页、退出登录、关闭页面前都会先确认；保存过程中抽屉不能关闭。打开抽屉或对话框后焦点进入其中，按 `Tab` 不会跑到背后的页面，关闭后回到打开它的按钮；危险操作的确认框默认停在**取消**上。
- **表单错误就近提示。** 填写有误的值会在对应字段下方显示原因（编号已被占用或为保留名、地址、请求头名称、`.md` 路径、数字范围）；插件设置会检查整数和上下限，不再悄悄截断，无效的 JSON 不能保存。服务端错误按界面语言显示（密码或验证码错误、尝试次数过多、密码太弱、字段无效）。
- **只提交改过的内容。** 系统设置的各张表单分别保存，并且只提交有变化的字段，期间在聊天里改过的值不会被覆盖；编辑长期目标不再把打码后的文本写回去。
- **状态显示更清楚。** 风险等级、协议、日志级别、凭据类型、任务类型等枚举值都显示为名称；cron 计划显示为文字，旁边附原始表达式和服务器时区；目标周期显示为"每天"这样的说法；删除按钮恢复为红色；英文界面区分单复数。加载失败时显示错误和**重试**，不再显示成空列表。
- **反馈与无障碍。** 提示消息最多同时显示四条，重复的消息只显示一次；错误消息立即播报、停留更久，可以手动关闭，鼠标悬停或聚焦时暂停计时，手机上显示在顶部。新增"跳到主要内容"链接，所有控件都有可见的焦点框，支持 Windows 高对比度模式，字段提示不再被读屏软件当成字段名称的一部分。服务无法连接时侧边栏的状态点变红，恢复后自动变回。页面在后台时暂停轮询。
- **实时日志终端。** 日志文字可以选中复制（点击时间展开详情）；缓冲区滚动后，暂停期间的新日志计数仍然准确；切换级别时不会混入旧级别的日志；会话过期后回到登录页；放大/缩小按钮改用对应的图标。
- **所有者配对。** 倒计时显示为"分:秒"，过期后停止，读屏软件不再每秒播报；按用户 ID 绑定可以按回车提交。
- **记忆、技能与权限。** 记忆列表可以继续加载更多，并说明置顶上限（每个会话 5 条、全局 10 条）；在权限矩阵里添加已存在的用户会被拒绝，不再把其权限重置；清理会话时的任务计数与服务端一致；技能页说明"启用范围"会覆盖 frontmatter 里的 `scopes`。
- **MCP 与插件。** 新建 MCP 服务时先创建服务、再授权凭据，编号冲突时凭据不会落到另一个服务上；可以授予 `code` 权限；stdio 服务不再显示不适用的凭据和代理设置。已安装插件会显示可用的升级；安装、升级、降级的完成提示分别措辞。

### 修复

- 模型服务商的地址里带有 API 密钥时（后台显示为 `…`），保存不会再用打码后的地址覆盖原地址。
- 模型页的平均延迟被除了两次；概览在夏令时切换时图表键重复，并把已停用的服务商算作已配置。
- 打码的代理密码（`***`）可能被当成真实密码保存；保存代理后立即查看状态可能显示旧的出口。
- 通道的启动和停止按钮依据运行状态而不是启用状态，启动失败也没有提示。
- 手机和平板布局：左右分栏改为随页面滚动，不再挤在一个矮的滚动框里；恢复码改为单列；行内操作按钮自动换行；侧边栏的当前页标记不再被裁切。

### 接口

- `GET /api/summaries?scope=<scopeKey>` 只列出一个会话的各个话题。
- `GET /api/jobs` 同时返回 `timeZone`，即 cron 计划所用的时区。
- 运行模板已不可用的任务时返回 `409` 和 `code: "TEMPLATE_UNAVAILABLE"`。
- 请求内容不合法时返回 `400`，带 `code: "INVALID_INPUT"` 和 `field`（第一个问题字段的路径）；意外故障返回 `500` 并带 `code: "INTERNAL"`。
- `GET /api/proxy/status` 会等正在生效的代理变更完成后再返回。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.8
+TGSEEK_VERSION=v0.5.9
```

## [v0.5.8] - 2026-12-09

### 变更

- **Web 管理后台移动端导航。** 宽度不超过 860px 时，侧边栏不再收成可横向滚动的长条，改为紧凑的顶部栏：左侧是 tgseek 标识，中间显示当前分区，右侧是**菜单**按钮。点击后从侧边滑出导航抽屉，包含全部七个分区以及语言和主题设置；切换分区、点击遮罩、点击关闭按钮或按 `Escape` 都会关闭抽屉。

### 修复

- **手机布局与超长文本。** 在 390px 宽度下各分区都能完整显示：页面和分区标题、卡片底栏、分段筛选与抽屉底栏会自动换行；标签栏可横向滑动且不显示滚动条；统计卡片、键值列表、表单和左右分栏改为纵向排列；抽屉改为全屏；日志终端工具栏自动换行，每条日志先显示时间、级别和模块，再显示消息。没有断点的长模型 ID、URL 和不含空格的中文标题会换行或以省略号截断，不再被裁切或撑宽页面；过长的模型 ID 会换到供应商名称下方。

### 测试

- `pnpm run test:ui-e2e` 新增 390×844（移动端模拟）检查：用各种方式打开和关闭导航抽屉，经抽屉进入全部七个分区，打开日志终端，并在标签栏出现滚动条或任何文字、控件被容器裁切时失败。测试数据新增 120 个字符的模型 ID、不含空格的中文会话标题和超长 URL。设置 `UI_E2E_SCREENSHOTS=<目录>` 可为每个检查的页面保存截图。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.7
+TGSEEK_VERSION=v0.5.8
```

## [v0.5.7] - 2026-12-09

### 修复

- Web 管理后台的表格会为模型分工说明等不换行的文字留足空间。窄窗口下，较宽的表格可在卡片内横向滚动。
- **实时日志格式标准化与语法高亮。** 修复 `LogTerminal` 中日志消息与结构化 `key=value` 字段紧贴无空格的问题，为日志级别（`DEBUG`/`INFO`/`WARN`/`ERROR`）增加配色徽章，并对字段键名与不同类型的值（数字、布尔、错误、字符串）进行清晰着色区分。
- **Telegram 表格紧凑排版与 `github-watch` v2.1.0。** 将 `<pre>` 等宽对齐表格的宽度阈值从 42 放宽至 52 列。官方 `github-watch` v2.1.0 在 Star 表格中去除重复的 `owner/` 前缀，并将仓库本身未开启安全功能（`Dependabot alerts are disabled`、`no analysis found`、`Secret scanning is disabled`）与真实凭据权限错误区分开，不再产生大量误报警告或阻断基线更新。

### 测试

- CI 使用无头 Chromium 登录真实的 Web 管理后台，在 1440×900 和 820×900 下检查七个分区、各标签页、模型分工抽屉及后台任务抽屉。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.6
+TGSEEK_VERSION=v0.5.7
```

## [v0.5.6] - 2026-12-09

### 修复

- **模型冷却立即解除与备用链路文案修正。** 探针通过（`sys_provider_test`、`POST /api/providers/:id/test`）或重新分配槽位（`sys_slot_assign`、`PUT /api/slots/:slot`）后自动清除该供应商的冷却记录，主模型恢复后不再白等 10 分钟。新增 `POST /api/llm/cooldowns/clear` 接口、**模型 → 备用链路** 卡片的 **解除冷却** 按钮、`sys_fallback_manage(action="clear_cooldown")`，以及 `sys_runtime_config(clearCooldown=true)`（主人在私聊和群聊均可一句话解除冷却切回主模型）。同时将备用链路卡片易误解的「当前使用」文案修正为「当前备用」。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.5
+TGSEEK_VERSION=v0.5.6
```

## [v0.5.5] - 2026-12-09

### 修复

- **按用途优化默认最大输出 Token，并修复 `finish=length` 误报 `✅ 已处理。`。** 将 `SLOT_DEFAULTS` 中 `chat`、`digest`、`planner` 槽位的默认 `maxTokens` 提升至 `16384`（`chat`/`planner` 默认超时提升至 `120s`），避免推理模型思考链占满 `4096` 导致截断。管理后台 `SlotDrawer` 现按用途在输入框中以占位符显示推荐默认值（温度 / 最大输出 Token / 超时秒数），清空直接保存即自动回落至对应用途推荐值。当模型最终回复因 `finishReason === "length"` 截断且正文为空时，前台不再误发 `✅ 已处理。` 或静默不回，而是明确提示被 Token 上限截断。
- **管理后台长内容排版。** 长摘要、错误信息、URL、ID、哈希与标题不再挤压表格列，也不再溢出卡片与抽屉。自动化 → 后台任务的表格行只显示结果、错误或最新步骤的两行预览，完整的任务说明、结果、错误和步骤记录移到新的 **详情** 抽屉中，任务运行期间抽屉内容会持续刷新。控制台各表格（定时任务、目标、模型与模型目录、入群验证、主人、密钥库）的状态、时间与操作列保持单行，主列保留可读的最小宽度；模型目录的操作按钮不再压到相邻列；知识库文件列表不再重叠；过长的徽章、抽屉标题、提示、表单错误与选择器内容会在框内换行。`styles.css` 新增通用类：`.clamp-1/2/3`、`.break-anywhere`、`.pre-wrap`、`.text-block`、`.table-wrap`、`.cell-primary`、`.cell-nowrap`、`.cell-actions`、`.cell-text`。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.4
+TGSEEK_VERSION=v0.5.5
```

## [v0.5.4] - 2026-12-09

### 新增

- **统一实时运行时快照（`buildRuntimeSnapshot`）。** 前台对话（私聊与群聊）、后台子代理（`BackgroundTaskManager`）与长期目标唤醒（`GoalEngine`）现共用同一份由代码实时计算的运行状态快照，明确告知当前调用者的真实沙盒权限（主人默认直连联网 vs 非主人成员默认断网/放通、超时上限、外部 `/workspace` 挂载）、工具调用轮次预算、已配置多模态槽位、已启用插件/Playbook、当前会话活跃目标与运行中后台任务及知识库目录索引，并显式声明其权威性高于长期记忆与历史摘要。
- **可配置的前台 / 后台工具调用轮次预算与软交棒提醒。** 新增运行时设置 `chatMaxIterations`（前台默认由 `5` 提升至 `15`，范围 `1–50`，推荐档位 `8`/`15`/`30`/`50`）和 `bgMaxIterations`（后台默认 `50`，范围 `5–100`，推荐档位 `30`/`50`/`80`/`100`），支持在 **系统与安全 → 通用** 后台页面与新增的所有者对话工具 `sys_runtime_config`（私聊与群聊均可用）中热调整。后台任务现严格按 `bgMaxIterations` 执行，前台对话在最后一轮工具调用前会注入软提醒，引导未完成的多步调研无缝交棒给 `spawn_background_task`。

### 变更

- **记忆卫生与工具描述自洽。** `AutoExtractService` 与 `memory_save` 明确禁止将机器人自身易变能力/限制写入长期记忆；修正 `sandbox_exec` 工具描述，清晰区分“主人沙盒默认允许直连联网”与“非主人成员默认禁用网络”。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.3
+TGSEEK_VERSION=v0.5.4
```

## [v0.5.3] - 2026-12-09

### 新增

- **功能插件入站 Webhook、长期目标触发与主动通知（`@tgseek/sdk`）。** 功能插件现在可以在 `permissions.automation` 中声明 `"webhook"` 和/或 `"notify"`（最低风险等级提升为 `standard`），通过 `api.webhook(handler)` 在 `/webhooks/plugin/<pluginId>[/<sub-path>]` 挂载入站路由（1 MiB 请求体上限，由插件自行鉴权），通过 `api.goals.emitWebhook(tag, context)` 唤醒监听该标签的长期目标（`GoalEngine.onWebhook`），并通过 `api.notify.sendMarkdown(scopeKey, markdown)` 推送脱敏后的富文本 Markdown 通知。
- **官方 `webhook-ingress` 插件（`v1.0.0`，`DejavuMoe/tgseek-plugins`）。** 通用鉴权入站 Webhook 接收器（支持 `bearer` 与 `hmac-sha256` 验签），内置去重、智能格式化（兼容 Uptime Kuma、Alertmanager/Grafana、Changedetection 及通用 JSON/表单/纯文本）、直接推送群/私聊 Markdown 通知、唤醒长期目标，以及所有者管理工具（`webhook_create`、`webhook_list`、`webhook_delete`、`webhook_recent`）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.2
+TGSEEK_VERSION=v0.5.3
```

## [v0.5.2] - 2026-12-09

### 新增

- **可选的多模态模型槽位（5.2-A）。** 新增 `stt`、`tts`、`image`、`embedding` 四个可选槽位，复用现有供应商的凭据、额外请求头和代理路由（OpenAI 兼容的 `/audio/transcriptions`、`/audio/speech`、`/images/generations`、`/embeddings`；Gemini 的 `generateContent`、Imagen `predict` 和 `embedContent`）。槽位为可选：未配置时行为完全不变。
  - *入站语音*：配置 `stt` 后，语音和音频文件（≤ 10 MiB，每轮最多四个，被回复的消息也算）会在内存中转写，以 `[语音转写]` 不可信资料的形式交给模型；只有语音的消息也会唤醒机器人。
  - *出站媒体*：新增 `media_generate_image` 和 `media_generate_speech` 工具，生成图片或语音消息并通过 `ActionPort.sendMedia` 发送；只有槽位已配置、且通道支持该类媒体时才会提供给模型。
  - *记忆 v4 向量*：`embedding` 槽位驱动后台向量索引（每 30 秒一次）和混合召回的查询端；未配置时召回仍只用 FTS5。
  - 控制台 **模型** 页可以分配、测试（`POST /api/llm/slots/<slot>/test`）和清除这四个槽位。
- **带主动心跳的长期目标（5.2-B）。** 数据库 `v5` 新增 `goals` 和 `goal_runs`。30 秒心跳唤醒到期的目标（心跳间隔 5 分钟至 30 天、一次性跟进，同时最多运行三个，每个会话最多 20 个进行中的目标）；事件触发会在聊天关键词、新成员加入或 Webhook 标签出现时唤醒目标（5 分钟冷却），不会阻塞正常聊天。每次唤醒会带上目标、Markdown 进度笔记（`state_md`）、最近的运行记录和记忆，机器人可以行动、汇报、改约下次唤醒或保持安静（`[SKIP]`），并且每次都会重新检查创建者的权限（事件唤醒不带所有者权限）。新增 `goal_manage` 和 `schedule_followup` 工具；Web 管理 API：`GET|POST /api/goals`、`GET|PATCH|DELETE /api/goals/:id`、`POST /api/goals/:id/run`、`GET /api/goals/:id/runs`。
- **混合式异步后台子代理（5.2-C）。** `BackgroundTaskManager` 在聊天的串行轮次队列之外运行耗时工作：模型可以自行把繁重的调研或编码交给后台，也可以按用户要求（“在后台运行”）执行，使用 `spawn_background_task`（立即回复任务 ID）和 `manage_background_task`（列表、状态、取消）。每个任务有独立超时（30–1 800 秒，默认 600 秒）、可取消、有步骤日志，每个会话最多两个、全局最多四个，按调用者的权限运行，完成后把摘要发回发起任务的会话。`GET /api/background-tasks` 和 `POST /api/background-tasks/:id/cancel` 提供管理接口。
- **Web 管理控制台：自动化 → 长期目标与后台任务。** **自动化** 页现在有三个标签。**长期目标** 列出每个目标的状态、所属会话、唤醒规则、下次唤醒和最近一次运行，支持创建、查看/编辑（标题、目标描述、完成标准、心跳、事件触发、状态、笔记）、立即运行、暂停/恢复、删除和运行记录。**后台任务** 是实时监控（有任务运行时自动刷新），显示状态、已用时、步骤进度、结果或错误，并提供取消按钮。两者都有完整的中英文界面。
- **v0.5 系列端到端验收测试。** `test/e2e-v050.test.ts` 启动真实进程，通过 HTTP 和脚本化的模型端点，覆盖带通道原生工具的通道插件（按实例提供、按实例路由）、四个多模态槽位、记忆 v4 与知识库、`auto` 与 `confirm` 两种模式的技能进化、长期目标（聊天工具、手动运行、事件触发）以及后台任务（完成与取消）。

### 变更

- 首次启动时数据库通过一个只增不改的迁移从 `v4` 升级到 `v5`；旧版本程序会拒绝打开升级后的数据库。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.1
+TGSEEK_VERSION=v0.5.2
```

新功能在 Web 管理控制台中配置（多模态槽位在 **模型**，长期目标和后台任务在 **自动化**）。

## [v0.5.1] - 2026-12-09

### 新增

- **记忆 v4：混合召回与 Markdown 知识库（5.1-A）。** 数据库 `v2` 重建 `memories_fts` 三元组索引（支持中日韩文本的 BM25 召回），并新增 `memory_embeddings`；有向量模型可用时，召回会用 RRF（倒数排名融合）合并 FTS5 与余弦相似度的结果，没有时自动只用 FTS5。`<DATA_DIR>/memory/` 下新增文件系统知识库（主人的 `global/` 和每个会话的 `scopes/<hash>/`；路径限制、拒绝符号链接、脱敏、单篇 ≤ 128 KiB、最多 200 篇），可通过 `kb_list`、`kb_read`、`kb_write`、`kb_search` 工具访问（全局笔记只有主人能写），也可以在**智能体 → 记忆**里管理：该页现在分为结构化记忆视图和 Markdown 知识库浏览/编辑器（`GET /api/kb`、`GET|PUT|DELETE /api/kb/file`）。
- **自主编写 `SKILL.md`，支持历史版本与审批（5.1-C）。** 数据库 `v3` 新增 `skill_revisions`（每次内容或范围变更都会留存快照；可在**智能体 → 技能 → 历史**一键回滚，`GET /api/skills/:id/revisions`、`POST /api/skills/:id/rollback`）和 `skill_drafts`。新增仅主人可用的 `skill_create` 与 `skill_update` 工具，让智能体自己写技能。新的运行时设置 `learningMode` 决定智能体和复盘产生的改动如何生效：`auto`（默认）立即应用、记录版本并给主人发送带撤销按钮的通知；`confirm` 先存为草稿，附带**批准 / 拒绝**按钮，并在**待审批草稿**列表中管理（`GET /api/skill-drafts`、`POST /api/skill-drafts/:id/approve|reject`）。**系统 → 通用**新增**自我学习与进化**卡片，用于设置 `learningMode`、`autoExtractEnabled` 和 `reflectionEnabled`。
- **两阶段自我学习（5.1-B）。**
  - *对话后自动提取*：一轮对话正常结束且用户发了实际内容时（不含随机插话、寒暄或少于 12 个字的消息），在后台用 `digest` 槽位（没有则用 `guard`）以严格 JSON 提取值得长期记住的事实和偏好。新事实会先和本会话已有记忆去重，再写入发言者自己的会话范围（主人在私聊里定下的规则写入 `global`，不置顶）；主人的纠正会记为执行记录。开关：`autoExtractEnabled`。
  - *每日深度复盘*：数据库 `v4` 新增 `agent_traces`，保存工具失败、主人纠正和多步工具流程的精简脱敏记录（30 天后清理）。每日例行维护之后（`reflectionEnabled`）或按需触发（`POST /api/agent/reflect`）时，`digest` 槽位（没有则用 `chat`）会结合主人的全局约定、已有经验和技能目录复盘最近 72 小时的记录：新经验去重后合并进 `<DATA_DIR>/memory/global/LESSONS.md`（≤ 32 KiB），最多三个技能提案按 `learningMode` 的审批流程处理。有改动时会私聊主人一条简短总结。`GET /api/agent/traces` 列出最近的执行记录（≤ 100 条，已脱敏）。

### 变更

- 每日例行维护还会清理 30 天前的 `agent_traces`，然后启动复盘。首次启动时数据库会通过三个只增不改的迁移从 `v1` 升级到 `v4`；旧版本程序会拒绝打开升级后的数据库。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.5.0
+TGSEEK_VERSION=v0.5.1
```

新功能在 Web 管理控制台（**系统 → 通用 → 自我学习与进化**）中配置；只有配置了 `digest`、`guard` 或 `chat` 槽位时，自动提取和复盘才会调用模型。

## [v0.5.0] - 2026-12-09

### 新增

- **SDK v2.1：通道媒体、表情回应、投票与附件。** `ChannelPort` 新增可选的 `sendMedia`（`photo`、`audio`、`voice`、`video`、`animation`、`document`、`sticker`）、`react`、`sendPoll` 和 `stopPoll`；`InboundMessage.attachments` / `replyTo.attachments`（带只在内存中懒加载 `load()` 的 `InboundAttachment`）承载语音、音频、视频、动图、文档和贴纸。`ActionPort` 增加大小上限、说明文字脱敏、发送记录和平滑的 `document` 降级；核心工具 `chat_react` 与 `chat_send_poll` 基于这些能力。
- **通道专属原生工具（`ChannelAdapter.tools`、`defineChannelTool`）。** 通道驱动可以提供绑定到其运行中实例的平台原生工具：实例启动时注册、停止时移除，需要 `permissions.tools` 审批，沿用标准 RBAC，且只在该实例的会话里可见。
- **官方通道插件 v2.0。** 七个官方通道插件（`channel-telegram`、`channel-discord`、`channel-feishu`、`channel-slack`、`channel-wecom`、`channel-onebot`、`channel-weixin`）全部升级到 SDK v2.1 能力：在各平台允许的范围内支持原生媒体、表情回应、投票、入站附件和平台原生工具。请在**扩展 → 插件市场**里升级。
- **沙盒 v2：分级自由度、`code` 权限与 `/workspace` 挂载。** `sandboxMode` 取值 `off` / `owner_dm` / `owner_anywhere`；新增可授予的 `code` 能力（由所有者授予），让非所有者拥有自己隔离的工作区和配额（`sandboxCodeTimeoutSec`、`sandboxCodeMaxOutputBytes`、`sandboxCodeAllowNetwork`、50 MiB 磁盘、每分钟 6 条命令）。成员命令通过 Linux Landlock 启动器（ABI 1–6）运行，启动器不可用时会被拒绝。所有者可以用 `@workspace/…` 访问挂载在 `/workspace` 的可选目录（`sandboxMountEnabled`）。新增 `sandbox_edit_file` 工具；所有者命令超时最长 600 秒。
- **媒体产物发送。** `sandbox_send_file` 现在通过 `ActionPort.sendMedia` 发送图表、图片、GIF、音频、视频、PDF 和 CSV 报告，按文件内容选择 `photo` / `animation` / `audio` / `video` / `document`（可选 `kind` 与 `caption`），通道没有原生支持时降级为文件发送。
- **入站 GIF 与文档。** 视觉模型现在接受 `image/gif`（`GIF87a` / `GIF89a`）。文本、代码、日志、CSV、JSON 和 Markdown 文档（UTF-8，每轮 ≤ 128 KiB，已脱敏）会作为不可信数据的摘录展示给模型，包括被回复消息里的文件。可以使用沙盒的调用者还会得到一份保存在自己工作区 `.inbox/<净化后的文件名>` 的副本（≤ 4 MiB，PDF 也可），脚本可以直接处理。
- **更丰富的格式规则。** `FORMAT_RULES` 现在会教模型使用 `||剧透||`、`<tg-time unix="…" format="…">`（平台不支持时显示为纯文本）、`:::details` 折叠块，以及原生的 `chat_react`、`chat_send_poll` 和 `sandbox_send_file` 工具。
- **Web 管理控制台。** RBAC 矩阵新增**代码**列。**系统 → 通用**新增沙盒面板：自由度预设、所有者超时（5–600 秒）、成员代码配额、仅所有者可用的 `/workspace` 挂载开关和工作区重置；`GET/PUT /api/settings` 暴露并校验全部字段。

### 变更

- `sandbox_send_file` 不再只限 UTF-8 文本：二进制文件会原样发送（文本仍会先脱敏）。所有者的沙盒文件现在位于 `<DATA_DIR>/sandbox/owner`，已有的工作区会在首次使用时自动迁移过去。

### 修复

- **系统 → 通用**里的沙盒部分丢失了表单状态而无法保存；现已围绕新的设置重建。

### 配置变更

- `compose.yaml`：

```diff
     volumes:
       - ./data:/data
+      # Optional owner workspace. Enable its owner-only mount toggle in Web Admin.
+      # - ./workspace:/workspace
```

- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.5
+TGSEEK_VERSION=v0.5.0
```

想使用可选的所有者工作区挂载的运维人员，取消注释第二行（并创建 `./workspace` 目录），然后在**系统 → 通用**里开启**挂载外部工作区**。不使用时无需任何操作。在选择“关闭”以外的预设之前，沙盒保持关闭。

## [v0.4.5] - 2026-12-09

### 新增

- **群消息置顶 / 取消置顶 / 一键解除全部置顶（`ChannelModeration.pin|unpin|unpinAll`、`mod_pin_message`）。** 在 `ChannelModeration` 契约中正式开放 `pin`、`unpin`、`unpinAll`，新增 `mod_pin_message` 群管工具（需要 `mod` 权限，支持 `action: "pin" | "unpin" | "unpin_all"`，回复消息时自动取 `ctx.turn.replyToMessageId`）。支持 Telegram / Discord / 飞书 / Slack / OneBot 的置顶与取消置顶，`channel-telegram` `v1.2.0` 同步新增 `unpinAll`（`unpinAllChatMessages`，`plugins` 子模块更新至 `c7da78e`）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.4
+TGSEEK_VERSION=v0.4.5
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.5` 并执行 `docker compose pull && docker compose up -d`，随后在 **扩展 → 插件市场** 热升级 `channel-telegram` 至 `1.2.0` 即可使用「解除群组所有置顶」。

## [v0.4.4] - 2026-12-09

### 新增

- **管理后台直接配置备用模型。** 新增 `PUT /api/llm/fallback` 与 `POST /api/llm/fallback/refresh` 接口，并在 **模型 → 备用链路** 卡片增加「配置备用」抽屉（`FallbackDrawer.svelte`），支持在后台切换自动发现、手动指定模型（保存前先探测连通性）或关闭，以及一键立即探测。

### 修复

- **管理后台菜单与卡片对齐优化。** 将 **系统与安全** 下的「通用」移至第一个并设为默认标签页；对齐分区标题右侧操作组与双列并排卡片高度；居中权限矩阵表头，并隐藏矩阵单元格内冗余的复选框文字（保留无障碍标签）。
- **升级后旧前端缓存与技能安装兜底。** 为内嵌静态资源自动追加内容哈希 `/app.js?v=<hash>` 与 `/app.css?v=<hash>` 并附加 `Cache-Control: no-cache`，彻底避免升级后浏览器/反代命中旧前端；同时在 `InstallConfirmDrawer.svelte` 中对 `kind: "skill"` 增加直装分支兜底。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.3
+TGSEEK_VERSION=v0.4.4
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.4` 并执行 `docker compose pull && docker compose up -d` 即可。

## [v0.4.3] - 2026-12-08

### 新增

- **用户头像/简介拉取与群管视觉审查（`ChannelDirectory.getUserProfile`、`mod_inspect_user`）。** 通道驱动现可实现 `getUserProfile(userId)` 返回昵称、用户名、简介与按需内存头像加载器（`InboundImage`，绝不暴露含 Bot Token 的链接）。具备 `mod` 权限的群管或主人可回复目标或传入 `user_id` 调用 `mod_inspect_user`，由视觉模型识别“点我加群 / 看我主页”等广告头像与简介。`channel-telegram` `v1.1.0` 已率先实现（`getChat` + `getUserProfilePhotos` + `getFile`）。
- **按群可选的入群视觉反广告（`profileCheckEnabled`）。** 在 **智能体与权限 → 权限与入群验证** 提供单群开关（存于 `verify_config_json`，无需数据库迁移，默认关闭）。开启后，新人入群或提交入群申请时自动用 `guard` 视觉模型检查头像与简介，高置信度广告号（`confidence >= 0.85`）直接拒签或踢出；报错或低置信度时自动放行进入常规验证。
- **平台无关的通用通道二维码绑定 UI（`awaiting_qr`）。** 任意通道驱动通过 `ctx.reportStatus({ state: "awaiting_qr", qr, qrStatus })` 上报状态后，管理后台通道卡片与抽屉自动渲染内联 SVG 二维码（`Qr.svelte`），并每 2.5 秒轮询状态直至绑定完成。
- **官方个人微信 ClawBot 通道插件（`channel-weixin`）**：发布至 `DejavuMoe/tgseek-plugins`（子模块更新至 `a806542`），基于腾讯官方 iLink Bot API（`ilinkai.weixin.qq.com`），支持后台免配置扫码绑定、HTTP 长轮询（`getupdates`）、`context_token` 回复、输入状态提示与 AES-128-ECB 加密图片。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.2
+TGSEEK_VERSION=v0.4.3
```

从 `v0.4.x` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.3` 并执行 `docker compose pull && docker compose up -d`，随后在 **扩展 → 插件市场** 热升级 `channel-telegram` 至 `1.1.0`（或安装 `channel-weixin`）即可。

## [v0.4.2] - 2026-12-08

### 新增

- **`@tgseek/sdk` 可代理 WebSocket 门面（`ctx.ws.connect`）。** 通道插件现可通过 `ProxyRouter` 路由出站 WebSocket（遵循 `proxy`、`inherit`、`direct` 与 `permissions.network` 域名白名单，代理异常时失败即关闭）。`DejavuMoe/tgseek-plugins` 中全部 5 个长连接通道（`channel-discord`、`channel-slack`、`channel-feishu`、`channel-wecom`、`channel-onebot`）已优先接入 `ctx.ws` 并兼容旧版核心。
- **插件市场 `SKILL.md` 技能包一键安装。** `MarketplaceService` 与 **扩展 → 插件市场** 现支持 `kind: "skill"` 条目，带 SHA-256 校验与一键安装/更新至 `SkillManager`（新装默认关闭，更新保留原启用状态与作用域）。官方市场首批内置 4 个精选技能（`code-review`、`daily-briefing`、`log-triage`、`tech-translator`）。
- **可选仅所有者助手沙盒。** 新增默认关闭的 `sandbox_exec`、`sandbox_read_file`、`sandbox_write_file`、`sandbox_list_files` 工具，严格仅限已配对所有者在私聊调用（`system` 能力），限定于 `<DATA_DIR>/sandbox` 工作区，带最小环境变量、1–120 秒超时强杀、输出截断、路径/符号链接防护、强制隐私脱敏、管理后台配置开关（**系统与安全 → 通用**、`POST /api/sandbox/reset`）及运行时镜像内置 `git`/`curl`/`jq`。
- **真实平台验收脚本（`scripts/live-accept.ts` / `pnpm run accept:live`）。** 按需通过 `LIVE_*` 环境变量探测 Telegram、Discord、飞书 / Lark、Slack、OneBot v11、企业微信与 `/api/healthz`，未配置项自动跳过且绝不打印密钥。
- **企业微信官方通道插件（`channel-wecom`）**：发布至官方插件市场（`DejavuMoe/tgseek-plugins`，子模块更新至 `9de43a5`），同时支持智能机器人 WebSocket 长连接（`mode: "aibot"`，无需公网地址，支持 `aibot_respond_msg` 流式回复、模板卡片按钮、`aibot_send_msg` 主动推送与 AES-256-CBC 图片解密）以及自建应用加密 XML 回调 + REST API（`mode: "app"`）。

### 安全

- **跨重启持久化的 TOTP 防重放保护。** 最近接受的 30 秒 TOTP 步长现持久化至 `kv_settings`（`admin.totp_last_step`），进程重启后仍拒绝重放（关闭 TOTP 或执行 `--reset-admin` 时清除）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.1
+TGSEEK_VERSION=v0.4.2
```

从 `v0.4.0` / `v0.4.1` 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.2` 并执行 `docker compose pull && docker compose up -d` 即可。助手沙盒默认处于**关闭**状态，需在 **系统与安全 → 通用** 手动开启。

## [v0.4.1] - 2026-12-08

### 修复

- **通道实例凭据绑定与创建体验。** `DriverInfo`（`GET /api/channels` / `GET /api/channels/drivers`）现在从通道插件的 `permissions.secrets` 暴露 `secretKinds`。新建/编辑通道实例抽屉将「凭据（保险箱）」区域移至「实例设置」上方，`SecretBinder` 在线新建凭据时自动预填通道所需的保险箱类型（如 `telegram_bot_token`），支持自定义类型输入并对类型不匹配的已有凭据给出告警；同时修正保存顺序——新建并勾选「创建后立即启动」时先以停用状态创建实例、写入并授权凭据后再启动，编辑实例时先授权凭据再提交更新。
- **管理后台组件样式与布局统一。** 补齐「选择任务模板」（`.picker` / `.picker-item`）的卡片样式；修复 `.segmented` 分段开关宽度拉伸问题并统一悬停/聚焦/间距样式；增大相邻操作按钮与开关的间距避免粘黏；将主题色切换器从侧边栏左下角移入 **系统与安全 → 通用** 设置中。

### 文档

- 在 `README.md`、`README.zh-CN.md`、`docs/manual-test.md`、`docs/zh-CN/manual-test.md` 及官方插件市场仓库（`plugins` 子模块更新至 `6cc6e07`）中补充了通道实例凭据绑定与各平台所需保险箱 `kind` 说明。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：

```diff
-TGSEEK_VERSION=v0.4.0
+TGSEEK_VERSION=v0.4.1
```

从 v0.4.0 升级时，将 `.env` 中的 `TGSEEK_VERSION` 改为 `v0.4.1` 并执行 `docker compose pull && docker compose up -d` 即可。

## [v0.4.0] - 2026-12-08

### 新增

- **零配置启动。** 服务在没有任何通道和模型供应商的情况下也能启动，Web 管理后台始终开启。以前写在环境变量里的设置，现在都在后台里配置。
- **主密钥文件。** 首次启动生成 `<DATA_DIR>/.secret_key`（32 字节随机数的十六进制，权限 `0600`，原子写入）。保险箱、TOTP 密钥和会话签名各用一把 HKDF-SHA256 派生的子密钥。之后每次启动会收紧过宽的权限并告警。如果已有加密数据，而密钥文件缺失、损坏或来自别的实例，服务拒绝启动，不会生成新密钥。
- **首次启动的管理员设置。** 首次启动打印一次性的 `ADMIN_AUTH_TOKEN` 横幅（重启不再打印）。用它登录后只得到「仅限设置」的会话：在设置好用户名和密码之前，除 `/api/healthz`、`/api/auth/me`、`/api/auth/logout`、`/api/auth/totp/init`、`/api/auth/complete-setup` 外的所有接口都返回 `403 ADMIN_SETUP_REQUIRED`。
- **用户名 + 密码登录，可选 TOTP。** 零依赖的 RFC 6238 实现，带防重放和 8 个一次性恢复码；之后可通过 `POST /api/auth/password`、`/api/auth/totp/enable`、`/api/auth/totp/disable` 管理账户。
- **`--reset-admin`。** 打印新的一次性令牌，让所有会话下线，并要求重新完成设置；通道、凭据和聊天数据保留。
- **`GET /api/healthz`。** 无需登录的存活检查接口，返回 `{ ok, version, setupRequired }`；`--healthcheck` 和镜像的 `HEALTHCHECK` 都探测它。
- **主人配对。** 主人按通道实例绑定，使用后台签发的一次性配对码（10 分钟有效，按发送者限速），不再使用 `OWNER_TG_ID` 变量。
- **后台里的运行设置。** 限流、网页代理、直连权限、敏感值、公网 IP 检测、日志级别和高危 MCP 工具开关。限流、日志级别、敏感值、网页代理、直连权限、出站策略和高危 MCP 工具开关立即生效；公网 IP 检测在重启后生效。
- 新增真实进程启动测试（`test/boot.test.ts`），并重写容器冒烟测试，覆盖首次启动、密钥文件、强制设置、重启和 `--reset-admin`。
- **运行时插件引擎。** 插件是在服务运行中安装的 ES 模块文件，保存为 `<DATA_DIR>/plugins/<id>/<sha256>.mjs`，旁边是它的 `manifest.json`。插件与核心共用同一份 `@tgseek/sdk`、`cordis` 和 `zod`。安装、启用、停用、改配置、升级和卸载都不需要重新构建或重启；新安装的插件一律处于停用状态。升级后启动失败会恢复到上一个版本。
- **插件 SDK v2。** `definePlugin`（含 `risk`、`category`、`permissions`、`configSchema`）、`defineTool`、`definePlaybook` 和 `defineChannelDriver`。通道驱动插件负责接入一个聊天平台；管理员可以为它创建任意多个实例，每个实例有自己的 id、设置、凭据和代理模式（`inherit`、`direct`、`proxy`）。详见 [plugin-sdk.md](plugin-sdk.md)。
- **权限审阅与批准。** 每个插件声明一个风险等级（`safe`、`standard`、`elevated`）和六类权限：`channel`、`tools`、`storage`、`network`、`secrets`、`automation`。安装前后台会显示这些权限，以及升级新增的内容。首次安装、新增权限或提高等级的升级、降级，都需要管理员批准所审阅的内容；其他升级直接生效。超出已批准权限的调用会被拒绝。
- **SHA-256 校验。** 插件文件在写入前与预期的 SHA-256 核对，每次启动时再核对一次；磁盘上被改动过的文件不会被加载。
- **插件商店 v2。** 插件商店在线读取 `DejavuMoe/tgseek-plugins` 的 `master` 分支上的官方索引，以及管理员添加的市场源。也可以用两个 HTTPS 直链，或上传 `manifest.json` 和 `.mjs` 文件来安装。下载遵守网页代理和 SSRF 规则。
- **插件 REST API。** `GET /api/plugins`、`POST /api/plugins/preview|install|upload`、`GET|POST /api/plugins/:id/upgrade`、`POST /api/plugins/:id/enable|disable|reload`、`PUT /api/plugins/:id/config`、`DELETE /api/plugins/:id`；`GET /api/marketplace`、`POST /api/marketplace/preview|install|sources`、`PATCH|DELETE /api/marketplace/sources/:id`。
- **多实例通道管理。** 每个已安装的通道驱动都可以同时运行任意多个实例。实例在后台创建、修改、启动、停止、重启和删除（`/api/channels`、`/api/channels/drivers`、`/api/channels/validate`、`/api/channels/:id`、`/api/channels/:id/status`、`/api/channels/:id/start|stop|restart`）；设置在保存前按驱动的结构校验，每个实例都显示实时状态。
- **统一的通道入口。** 平台通过管理后台监听端口上的 `/webhooks/channel/<instanceId>`（包括子路径）和 `/ws/channel/<instanceId>`（WebSocket，例如 OneBot v11 反向 WS）访问实例。这些路由没有管理员会话，由驱动自行验证每个请求。驱动只能为自己的实例向核心送入事件，也只能看到自己聊天里的按钮令牌和待完成的入群验证。
- **三层人设。** 人设分为「身份与风格」「行为规则」「主人偏好」三层，在后台编辑（`GET|PUT /api/agent/persona`、`POST /api/agent/persona/reset`）。任意会话都可以覆盖其中几层（`/api/agent/persona/scopes/:scopeKey`）。主人仍可在私聊里修改；说「记住我喜欢……」会在主人偏好里加一行。
- **技能（`SKILL.md`）。** 技能是带简短 frontmatter（`name`、`description`，可选 `triggers`、`scopes`）的 Markdown 文件，可以在后台直接编写、从 HTTPS 链接导入（导入后默认关闭），或放进 `<DATA_DIR>/skills/<id>/SKILL.md`。每个技能可以全局开启，也可以只对选定的会话开启。机器人只看到适用技能的简短列表，需要时用只读工具 `skill_read` 读取全文。技能不会授予任何权限。接口：`/api/skills/*`。
- **stdio 与旧版 SSE 的 MCP。** 除 Streamable HTTP 外，MCP 服务还可以作为本地子进程运行（`bunx`、`npx`、`uvx`、`bun`、`node`、`uv`、`python3`；不经过 shell 启动，工作目录 `<DATA_DIR>/mcp-work/<id>`，只带最小环境变量和授权给 `mcp:<id>` 的保险箱密钥），或使用旧版 HTTP+SSE 传输。每个工具都有独立的启用、写入和破坏性开关（`PUT /api/mcp/servers/:id/tools/:tool`）。
- **无需重启的出站路由。** 保存网页代理后立即生效。每类流量有自己的策略（`inherit`、`proxy` 或 `direct`）：网页与插件、模型供应商（默认直连，可按供应商覆盖）、通道（可按实例覆盖）。代理缺失或故障时，本该走代理的流量会被拒绝，绝不改为直连。`GET /api/proxy/status` 显示当前状态，不含凭据。
- **实时日志。** `GET /api/logs/recent` 返回最近 500 行（已脱敏）日志，`GET /api/logs/stream` 以 Server-Sent Events 推送新日志，可按级别和模块过滤。
- **模型试运行。** `POST /api/playground/run` 用某个模型槽位或「供应商 + 模型」带上人设、技能列表和模拟工具试运行，返回回答、工具调用、token 用量和耗时。不会向任何聊天发送内容。
- **Web 管理后台重新设计（M5）。** 后台重做为「仪表盘 + 抽屉」，覆盖 v0.4.0 的全部接口，分为 7 个区域：概览、通道、模型、智能体与权限、扩展、自动化、系统与安全。仍是一个自包含、零 CDN、符合 CSP 的单文件包。
  - **品牌与外观。** 中性的枢纽图形标志和网站图标；浅色、深色或跟随系统，以及 6 种强调色（蓝、翡翠、紫、琥珀、玫红、石板），可在侧边栏和「通用」设置里切换，保存在浏览器里。
  - **中英文。** 侧边栏以及登录、设置页都有一键语言切换；所有文案都已翻译，任一语言缺少词条时 `test/web-admin-i18n.test.ts` 会让构建失败。
  - **首次引导。** 先用一次性的 `ADMIN_AUTH_TOKEN` 登录，再走设置向导：用户名、密码、可选的验证器（内联 SVG 二维码，无依赖的编码器 `web-admin/src/lib/qr.ts`）和 8 个恢复码。
  - **概览。** 首次运行清单、通道健康、24 小时与 7 天用量、任务和关键数字；每个页面底部都有可折叠的实时日志终端（级别与模块过滤、搜索、暂停、复制、下载）。
  - **通道。** 按平台分组的实例、按驱动结构生成的设置表单、把密钥字段绑定到保险箱凭据、每个实例的代理模式、Webhook 与 WebSocket 地址、生命周期按钮，以及主人配对（带倒计时的一次性配对码）、手动绑定和撤销。
  - **智能体与权限。** 人设分层与按会话覆盖、技能（编写、导入、开关）、记忆与摘要，以及面向所有人、群管理员和指定用户的授权矩阵，外加每个会话的入群验证设置。
  - **扩展。** 插件商店、已安装插件（生命周期状态、权限、设置）和各种传输方式的 MCP 服务，每个工具都有启用、写入、高危三个开关。
  - **自动化。** 带状态过滤的任务列表、立即运行、试跑、运行记录与基线重置，以及用插件模板创建任务的向导。
  - **系统与安全。** 账户（改密码、管理验证器）、只写的凭据保险箱（可授权给 `channel:*`、`plugin:*`、`mcp:*`、`template:*`、`tool:*`）、网络出口（代理、分域路由和自检）、限流、日志级别、隐私打码，以及模型试验场。
- `POST /api/owners` 在后台按平台用户 ID 直接绑定主人（`{ instanceId, userId, displayName? }`），可替代配对码。
- `PUT /api/chats/:scopeKey/verification` 修改某个会话的入群验证（`enabled`、`timeoutSec`，10 到 3600）；`GET /api/chats` 现在会返回 `verifyEnabled` 和 `verifyTimeoutSec`。
- **官方通道插件**上架插件市场（`DejavuMoe/tgseek-plugins`，`master`）：`channel-telegram`（长轮询或 Webhook，流式草稿）、`channel-discord`（Gateway 或 Interactions）、`channel-feishu`（飞书 / Lark 长连接或 Webhook，CardKit）、`channel-slack`（Socket Mode 或 Events API）和 `channel-onebot`（OneBot v11 正向 WebSocket、反向 WebSocket 或 HTTP POST，适配 NapCat、Lagrange、LLOneBot 和 go-cqhttp）。平台缺少某项功能时，插件会如实说明并使用最接近的替代方式：QQ 上入群验证用编号作答，Slack 和飞书用隐藏或撤回消息代替禁言。
- **按 SDK v2 重建的功能插件：** `chat-notes`、`web-toolkit`、`github-watch`、`http-json-watch`、`release-watch` 和 `rss-watch`。
- **端到端测试**（`test/e2e-v040.test.ts`）：一个真实的 tgseek 进程，从零配置开始，经过令牌、密码 + TOTP 设置、第二因素登录、上传并批准官方 OneBot v11 插件包（`test/fixtures/channel-onebot`）、通道实例、签名 Webhook、所有者配对、模拟模型的回复送达会话、技能、试验场、已脱敏的最近日志，直到 `SIGTERM` 干净退出。
- **容器冒烟测试**（`scripts/smoke.sh`）现在会绑定 TOTP，跨重启检查仅密码、错误验证码、恢复码和 TOTP 登录，并核对加固后的运行时：uid / gid `10001`、只读根文件系统、`CapDrop ALL`、`no-new-privileges`、无有效能力集、PID 1，以及没有镜像之外的环境变量。

### 变更

- 容器镜像改为 `debian:13-slim`（多架构 `linux/amd64`、`linux/arm64`），运行 Bun 运行时产物（`bun run /app/dist/index.js`），不再是 distroless 中的单文件编译二进制。镜像内置 `bun`/`bunx`、`node`/`npx` 与 `uv`/`uvx`，stdio MCP 服务器开箱即用；以非 root 用户 `tgseek`（`uid`/`gid` `10001`）运行。
- `pnpm run build` 在 `./dist` 生成 Bun 产物（`bun build --target=bun`），不再编译可执行文件。
- **发布产物。** GitHub Release 附带 `tgseek-<tag>-bundle.tar.gz`（运行时产物，含 `package.json`、锁文件、生产 `node_modules`、`README.md`、`LICENSE`、`NOTICE` 和 `.env.example`；用 `bun run dist/index.js` 运行）与 `SHA256SUMS`，不再提供按平台编译的二进制。CI 测试任务也会检查运行时产物能否构建。
- `compose.yaml` 默认在 `127.0.0.1:8787` 发布 Web 管理控制台端口。
- **环境变量。** 服务只读取 `TZ`（默认 `Asia/Shanghai`）、`ADMIN_WEB_BIND`（`0.0.0.0`）、`ADMIN_WEB_PORT`（`8787`）、`ADMIN_WEB_TRUST_PROXY_BIND`（`true`）和内部使用的 `DATA_DIR`（`/data`），其他变量一律忽略。
- **数据库。** 全新的 `v1` 结构保存在 `<DATA_DIR>/tgseek.sqlite`，取代 `bot.sqlite`（`v11`）。ID 均为 TEXT，会话以 `scope_key`（`<instanceId>:<chat|channel|dm>:<chatId>` 或 `global`）区分，同一个用户 ID 在另一个通道实例上不代表同一个人。
- **与平台无关的核心。** 对话、群管、入群验证、摘要、定时任务和工具都经由核心的 `ActionPort` 调用 `ChannelPort`；聊天平台以通道插件接入。运行时依赖减少为 `zod`、`croner`、`cordis`。
- **凭据。** 保险箱凭据只交给指名的使用方（`channel:<instanceId>`、`plugin:<id>`、`mcp:<id>`、`template:<id>`、`tool:<name>`）；通配符只覆盖模板。
- 没有配置 guard 模型时，入群验证题库不再调用模型，直接使用本地题目；配置好模型后立即开始使用。
- **插件风险等级**改为 `safe`、`standard` 和 `elevated`。
- **默认人设。** 默认是一个直接、朴素、用用户的语言回答的助手；「本鲸」角色、随机语气和默认唤醒词都已移除。新群没有唤醒词：除非添加了唤醒词，机器人只在被 @ 或被回复时回答。
- **模型供应商默认直连。** 如需经网页代理访问，可在 `llm` 出站策略里统一设置，或按供应商单独设置。
- 管理 API 的请求体超过 64 KiB（插件上传约为 8 MiB）时返回 `413`，分块传输的请求体返回 `411`。
- 后台的哈希路由改为 `#/dashboard`、`#/channels`、`#/models`、`#/agent`、`#/extensions`、`#/automation`、`#/system`；旧地址（`#/status`、`#/plugins`、`#/permissions`、`#/memory`）会自动跳转。

### 移除

- 可选的 `tgseek-sandbox` MCP 旁路容器（`sandbox/`）及其 Compose 服务和 `sandbox` 网络。
- 内置的 Telegram 适配层（`src/bot/`、`channel-telegram` 插件）以及 `grammy` / `@grammyjs/auto-retry` 依赖。Telegram 现在是插件市场中的 `channel-telegram` 插件。
- 单文件编译的发布归档（`tgseek-<tag>-linux-<arch>.tar.gz`）；请使用容器镜像或运行时产物归档。
- v0.3.x 的全部环境变量：`TG_BOT_TOKEN`、`OWNER_TG_ID`、`TG_API_ROOT`、`LLM_*`、`OPENCODE_GO_*`、`RATE_LIMIT_*`、`LOG_LEVEL`、`WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP`、`SECRET_ENCRYPTION_KEY`、`ADMIN_WEB_ENABLED`、`ADMIN_AUTH_TOKEN`、`ADMIN_PASSWORD_HASH`。
- `/data/.heartbeat` 文件、贴纸包功能，以及旧冒烟测试使用的 Telegram 模拟上游。
- 编译期扩展插件（`src/plugins/extensions.ts`）、声明式 JSON 插件和独立模板（`src/declarative/`）、`/api/templates/*` 路由、`POST /api/plugins/import`、`GET /api/plugins/:id/export` 和 `POST /api/plugins/:id/toggle`。插件现在是运行时安装的文件，任务模板由插件提供。
- `dangerous` 插件等级和 `shell-exec` 示例插件。
- `GET|PUT /api/persona`（由 `/api/agent/persona` 取代），以及 M2 的通道 Webhook 路径 `/hooks/<instanceId>` 和 `/hooks/<instanceId>/ws`（由 `/webhooks/channel/<instanceId>` 和 `/ws/channel/<instanceId>` 取代）。

### 破坏性变更

- v0.4.0 与旧版完全不兼容：不读取也不迁移 v0.3.x 的 `.env` 设置、`bot.sqlite` 数据库和插件。请从属主为 `10001:10001` 的空 `./data` 开始。
- 核心不再内置任何聊天平台。必须先从插件市场安装通道插件并创建实例，机器人才能对话；`TG_BOT_TOKEN` 和 `OWNER_TG_ID` 已移除，所有者按实例配对。
- 凭据用 `<DATA_DIR>/.secret_key` 加密，不再使用 `SECRET_ENCRYPTION_KEY`；丢失密钥文件后数据库将无法读取。
- Web 管理后台不能再关闭，并使用独立账户（用户名、密码、可选 TOTP）；不再读取 `ADMIN_AUTH_TOKEN` 和 `ADMIN_PASSWORD_HASH`。
- 插件是带权限清单的运行时 ES 模块包；编译期扩展、声明式 JSON 插件和 `dangerous` 等级都已移除。官方插件要求核心版本不低于 `0.4.0`。
- 镜像在 `debian:13-slim` 上以 `10001:10001` 运行 `bun run /app/dist/index.js`（以前是 distroless 上以 `65532` 运行 `/app/tgseek`）；调用 `/app/tgseek` 的脚本需要修改，`./data` 的属主必须是 `10001:10001`。

### 修复

- 私聊中模型调用失败时会如实告知对方。此前只要开始过流式预览，失败提示就会被吞掉。

### 配置变更

- `compose.yaml`：默认在宿主机回环地址发布 Web 管理端口；移除已注释的 `tgseek-sandbox` 服务和 `sandbox` 网络。
- `.env.example`：精简为五项（`TZ`、`ADMIN_WEB_BIND`、`ADMIN_WEB_PORT`、`ADMIN_WEB_TRUST_PROXY_BIND`、`TGSEEK_VERSION`），其余设置均在 Web 管理控制台中配置。

```diff
-# tgseek environment template — see README.md for full documentation.
-# Required
-TG_BOT_TOKEN=
-OWNER_TG_ID=
-# First-boot LLM seed (choose Option A or Option B; editable at runtime afterwards)
-# Option A: generic (presets: opencode-go, openai, openai-responses, anthropic, gemini, openrouter, deepseek, xai, groq, ollama)
-LLM_PRESET=opencode-go
-LLM_API_KEY=
-LLM_DEFAULT_MODEL=
-# LLM_PROVIDER_ID=
-# LLM_PROTOCOL=openai
-# LLM_BASE_URL=
-# Option B: OpenCode Go shortcut (mutually exclusive with Option A)
-# OPENCODE_GO_API_KEY=
-# OPENCODE_GO_DEFAULT_MODEL=
-# OPENCODE_GO_PROTOCOL=openai
-# OPENCODE_GO_BASE_URL=
-# Runtime defaults (uncomment to override)
-# TZ=Asia/Shanghai
-# LOG_LEVEL=info
-# DATA_DIR=/data
-# TG_API_ROOT=https://api.telegram.org
-# RATE_LIMIT_CHAT_PER_MIN=20
-# RATE_LIMIT_USER_PER_MIN=8
-# Outbound web proxy & privacy (uncomment to override)
-# WEB_PROXY=socks5h://warpsocks:1080
-# WEB_DIRECT_ACCESS=owner
-# SENSITIVE_VALUES=
-# DETECT_PUBLIC_IP=true
-# Secrets Vault master key (optional; generate with: openssl rand -hex 32)
-# SECRET_ENCRYPTION_KEY=
-# Embedded Web Admin Console (optional; uncomment to enable in Docker, choose ONE auth method)
-# ADMIN_WEB_ENABLED=true
-# ADMIN_WEB_BIND=0.0.0.0
-# ADMIN_WEB_PORT=8787
-# ADMIN_WEB_TRUST_PROXY_BIND=true
-# Option 1: static token (e.g. openssl rand -hex 24)
-# ADMIN_AUTH_TOKEN=
-# Option 2: password hash (Bun.password.hash; mutually exclusive with ADMIN_AUTH_TOKEN)
-# ADMIN_PASSWORD_HASH=
-# Docker Compose image tag (defaults to latest)
-# TGSEEK_VERSION=v0.3.3
+# tgseek environment template. Everything else is configured in the Web Admin Console.
+TZ=Asia/Shanghai
+ADMIN_WEB_BIND=0.0.0.0
+ADMIN_WEB_PORT=8787
+ADMIN_WEB_TRUST_PROXY_BIND=true
+TGSEEK_VERSION=v0.4.0
```

```diff
+    # Web Admin Console, published on host loopback only. Behind a reverse proxy
+    # on the same host, point it at 127.0.0.1:8787. Never publish it on 0.0.0.0
+    # without a TLS-terminating, authenticated proxy in front.
+    ports:
+      - "127.0.0.1:8787:8787"
-    # Optional: Web Admin Console (loopback only; pair with ADMIN_WEB_* in .env)
-    # ports:
-    #   - "127.0.0.1:8787:8787"
-    # Optional: uncomment both entries when enabling tgseek-sandbox below
-    # networks:
-    #   - default
-    #   - sandbox
-  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
-  # tgseek-sandbox:
-  #   build:
-  #     context: .
-  #     dockerfile: sandbox/Dockerfile
-  #   restart: unless-stopped
-  #   init: true
-  #   environment:
-  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
-  #   read_only: true
-  #   tmpfs:
-  #     - /tmp:size=64m
-  #   cap_drop: [ALL]
-  #   security_opt: [no-new-privileges:true]
-  #   mem_limit: 256m
-  #   cpus: 1.0
-  #   pids_limit: 64
-  #   networks:
-  #     - sandbox
-# networks:
-#   sandbox:
-#     internal: true
-  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set WEB_PROXY=socks5h://warpsocks:1080)
+  # Optional: Cloudflare WARP SOCKS5 proxy for outbound web fetches (set the web proxy to socks5h://warpsocks:1080 in the Web Admin Console)
```

### 升级说明

- v0.4.0 不迁移 v0.3.x 的配置或数据库。请使用全新的 `./data` 目录，并将其属主设为 `10001:10001`（`sudo chown -R 10001:10001 ./data`）。
- 从首次启动的日志（`docker compose logs tgseek`）里读取一次性的 `ADMIN_AUTH_TOKEN`，在后台完成管理员设置。错过了就运行 `docker compose exec tgseek bun run /app/dist/index.js --reset-admin`。
- 备份时把 `./data/.secret_key` 和 `./data/tgseek.sqlite` 一起备份：没有密钥文件，数据库无法读取。
- 在 **扩展 → 插件市场** 安装一个通道插件（例如 `channel-telegram`），在 **通道** 中创建实例，再用一次性配对码绑定你的所有者账号。
- 已安装的插件保存在 `./data/plugins`，备份时请包含这个目录。为 v0.3.x 编写的插件（编译期扩展和声明式 JSON 包）无法加载，请从插件商店或通过上传安装 v2 插件。
- 从 `.env` 中删除 v0.3.x 的变量，它们已不再生效。模型供应商、限流和网页代理都在后台里设置。

## [v0.3.3] - 2026-12-08

### 新增

- `web_fetch_clean` 返回公开 HTML 网页和 X/Twitter 帖子的图片链接。只读工具 `web_inspect_images` 每次最多下载四张图片，并通过四种协议传给支持视觉的模型。
- 纯数据驱动的 JSON 声明式插件与独立任务模板引擎（持久化于 `/data/plugins/` 与 `/data/templates/`），内置只读内核原语（`http-json`、`rss-feed`、`github-security`、`github-releases`、`kv-notes`、`http-get-json`、`time-format`、`json-extract`）。
- 默认启用远程 JSON 插件商店（内置 `DejavuMoe/tgseek-plugins` 官方源，支持自定义第三方 HTTPS 源），安装前校验 SHA-256 与核心版本兼容性，管理后台支持一键安装、升级、导入导出与数据卷卸载删除。
- Web Admin 支持连接由所有者配置的 Streamable HTTP MCP 服务。每个服务独立配置能力与作用域，写工具逐项启用，保险箱按 `mcp:<id>` 授权。可选 `tgseek-sandbox` 沙箱 sidecar 在 Landlock ABI 3+ 隔离的临时目录中运行 Python 和 Bash（剥离环境变量，15 秒硬超时）。

### 变更

- Telegram 与网页图片共用单轮八张、单张 4 MB 的上限，图片仅在内存中处理。
- 管理后台换上重新设计的鲸鱼标志，内嵌 `/favicon.svg`，并将 `/favicon.ico` 请求永久重定向到 SVG。
- 凭据保险箱可搜索已有使用方（含商店未安装插件与 MCP 服务提示），也可输入自定义标识。
- 手动深度合并可复核未达夜间整理阈值的会话。任一会话有至少 15 条待复核记忆时，后台显示警示。
- 编译期扩展清单迁至 `src/plugins/extensions.ts`，主仓 `plugins/` 目录预留给官方 `DejavuMoe/tgseek-plugins` 子模块。
- 管理后台用统一设计的 `FilePicker` 拖放选择器替换浏览器原生文件输入框，并在插件安装确认页完整展示 64 位 SHA-256 指纹与一键复制按钮。

### 修复

- 管理后台状态卡使用等宽数字对齐数值，把状态点移到标签旁。模型用量在缓存 Token 数旁显示命中率。
- 商店筛选与目录分类对齐，凭据保险箱为声明式工具提示插件级授权。JSON 导入请求超限时，管理后台提示使用 HTTPS 直链。
- 模型槽位超时按整秒输入，最少一秒。聊天详情内容滚动时，标签栏保持高度。

### 配置变更

- `compose.yaml`：新增可选 MCP sidecar 和私有网络。启用注释中的服务和两处网络配置，在 Compose 环境提供 `SANDBOX_AUTH_TOKEN`，并在保险箱为 MCP 服务绑定同一令牌。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.2
+# TGSEEK_VERSION=v0.3.3
```

```diff
+    # Optional: uncomment both entries when enabling tgseek-sandbox below
+    # networks:
+    #   - default
+    #   - sandbox

+  # Optional MCP sandbox. Set SANDBOX_AUTH_TOKEN in the Compose environment.
+  # tgseek-sandbox:
+  #   build:
+  #     context: .
+  #     dockerfile: sandbox/Dockerfile
+  #   restart: unless-stopped
+  #   init: true
+  #   environment:
+  #     SANDBOX_AUTH_TOKEN: ${SANDBOX_AUTH_TOKEN:?set SANDBOX_AUTH_TOKEN}
+  #   read_only: true
+  #   tmpfs:
+  #     - /tmp:size=64m
+  #   cap_drop: [ALL]
+  #   security_opt: [no-new-privileges:true]
+  #   mem_limit: 256m
+  #   cpus: 1.0
+  #   pids_limit: 64
+  #   networks:
+  #     - sandbox
+
+# networks:
+#   sandbox:
+#     internal: true
```
## [v0.3.2] - 2026-12-08

### 新增

- **扩充 `examples/plugins/` 示例目录**：除 `chat-notes` 外，仓库现在还提供 `github-watch`、`http-json-watch`、`web-toolkit`（安全的 JSON 与时区工具）和 `shell-exec`（`risk: "dangerous"`，默认关闭，只有设置 `TGSEEK_ALLOW_DANGEROUS_PLUGINS=true` 才会加载；仅限主人私聊 + `system` 权限；带审计日志；检测到 Distroless 无 shell 环境时拒绝运行）。
- **插件风险等级**：`definePlugin` 支持 `risk: "safe" | "elevated" | "dangerous"`；插件页为每个插件显示风险徽标。
- **插件生命周期与热重载**：七种生命周期状态（`registered` / `mounting` / `active` / `reloading` / `draining` / `disabled` / `error`）、每个插件的 `generation` 计数，以及 `POST /api/plugins/:id/reload`。
- **通用凭据保险箱（Schema v12）**：新增加法迁移 `v12`，增加 `secrets.policy_json` 字段和 `consolidation_runs` 表。凭据可以是任意类型（`api_key`、`bearer_token`、`github_pat`、`header_token`、`basic_auth`、`webhook_secret`、`custom`），并带有 `description`、`headerHint` 和 `bindings`。使用者按 `template:`、`plugin:`、`tool:` 划定范围。只改元数据时无需重新输入明文。`GET /api/secrets/consumers` 列出可授权的使用者，并附带最新的 GitHub PAT 指引。
- **已退群聊天清理**：`POST /api/chats/:chatId/purge` 对机器人已离开的聊天原子地清理所选数据（或全部数据）。
- **手动整理记忆**：`GET /api/memories/scopes`、`POST /api/memories/consolidate` 和 `GET /api/memories/consolidation/:runId`。
- **权限与成员 API**：`GET /api/permissions`、`PUT /api/permissions/grant`（角色预设 `viewer` / `moderator` / `automation` / `admin` 或自定义能力，原子替换）、`DELETE /api/permissions/revoke`，以及显示每项授权来源的有效权限预览。
- **管理后台：统一界面，不再使用浏览器原生控件**：自定义 `Select.svelte` 和 `Checkbox.svelte` 取代所有原生 `<select>`、复选框和单选框（由静态测试强制）；新增顶级「权限」页面；已退群清理抽屉和手动整理卡片；带 GitHub PAT 分步指引的通用凭据保险箱抽屉；升级后的插件中心，带风险徽标、七种生命周期状态和实时热重载。

### 变更

- **核心不再内置功能插件**：`github-watch` 和 `http-json-watch` 从 `src/plugins/` 移到 `examples/plugins/`，成为普通的 `@tgseek/sdk` 扩展；移除 `watch-provider.ts`。核心只内置 `channel-telegram` 和 `web-admin`。
- 数据库 Schema 升级到 **v12**（仅加法迁移，见上）。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.1
+# TGSEEK_VERSION=v0.3.2
```

### 升级说明

- 启动时自动执行加法数据库迁移 `v11` → `v12`（新增 `secrets.policy_json` 与 `consolidation_runs` 表）。
- 原有 `github-security-watch` / `http-json-watch` 定时任务、历史记录与基线均完整保留；在对应示例插件重新编入 `plugins/index.ts` 并启用前，任务会安全处于 `blocked` 状态。

## [v0.3.1] - 2026-12-08

### 变更

- **可插拔 Cordis 监控插件**：移除聚合插件 `playbooks-builtin` 与 `BUILTIN_PLAYBOOKS`，核心启动默认零硬编码模板。`github-security-watch`（`github-watch`）与 `http-json-watch`（`http-json-watch`）拆为独立可热重载的 Cordis 插件，透明兼容旧 `playbooks-builtin` 配置；停用时排空在途运行并将依赖任务标为 `blocked`（不计失败、重新启用自动恢复）；同时隔离 SDK 扩展模板回调（凭据强制 `byOwner` 校验、预览使用只读存储）。
- **GitHub 巡检 PAT 与检查项**：新增 `checks` 检查项多选（`issues-prs`、`dependabot`、`code-scanning`、`secret-scanning`、`notifications`）并将 `secretName` 改为可选（纯公开仓库巡检无需 PAT）。细粒度 PAT 默认跳过不支持的通知接口防止自动暂停，经典 PAT 通知按 `per_page=50` 完整分页，403 限流立即停止扇出，权限不足聚合为单条可执行诊断并保护 `task_states` 基线。
- **管理后台新增「插件与模板」页**：顶级导航新页面按核心插件、内置分发插件和扩展插件分组列出所有 Cordis 插件，显示实时状态（运行中 / 已停用 / 错误）、热启停开关、实时注册内容（工具、任务模板、后台循环），以及插件停用时也能使用的配置编辑。已注册的模板按提供它的插件分组，可直接「创建任务」；没有启用任何模板插件时，空状态会说明核心不内置硬编码模板。插件卡片从「系统」移到这里，「系统」只保留凭据保险箱。
- **管理后台「自动化」只管定时任务**：状态标记按 `effectiveStatus` 显示（已调度 / 已暂停 / 已阻塞）。模板插件停用时任务显示「插件未启用」，并提示插件重新启用后自动恢复调度；此时运行和试跑不可用（409 会给出说明）。「编辑参数」以编辑模式打开模板表单，通过 `PATCH /api/jobs/:id` 保存，任务 ID、计划、发送目标和运行记录保持不变。
- **管理后台模板表单**：带 `choices` 的字段（GitHub 巡检的 `checks`）显示为带中文说明的多选框（清空时显式保存 `[]`）；可选凭据可以留空，只巡检公开数据。
- **管理后台凭据与记忆**：凭据保险箱会保留并标出当前已停用的模板或插件的授权；记忆列表显示每晚整理产生的「已自动整理」/「合并自旧记忆」标记。
- **群里多人同时召唤**：多位成员同时 @ 机器人时并发回复，不再在整个群里排成一队。对话按「发言人（和话题）」分车道：同一成员连发的消息仍按顺序处理，刷屏的成员只会丢弃自己多出来的消息，也不会耗尽整个群共用的限流额度。群里每位发言人使用不透明的上游会话 key（短哈希，不含 Telegram 用户 ID 原文）；「正在输入…」按话题引用计数，并且只在对话拿到全局并发名额后才开始；停机时被中止的排队对话不再发送占位消息。
- **更自然的默认人设与主人感知**：默认人设避开套路化的 AI 腔，主人的全局规则作为最高优先级的 System 第 1 层指令发送，机器人在主人私聊里清楚自己拥有哪些管理能力。
- **自然的 Markdown 回复**：`FORMAT_RULES` 让模型直接写 Markdown（折叠内容用 `:::details 标题` … `:::`，折叠块里的 Markdown 也能正常渲染）。Web 推送和摘要也可以使用 Markdown；Web 推送的链接在 Markdown 编译之后再按订阅源白名单检查，摘要里的 `msg:` 引用同时支持 HTML 链接和 Markdown 链接。
- **精简贴纸提示词**：提示词里的贴纸列表从 120 个缩减为 32 个，已标注的贴纸优先。

### 修复

- Web 推送输出中未在白名单里的 Markdown 链接（`[文字](https://…)`）现在和未在白名单里的 HTML 链接一样被去掉。
- `Semaphore` 不再让新来的任务抢走已被唤醒的等待者的名额，全局并发上限不会被突破。
- `<s125/>` 这类贴纸简写现在会被去掉，不再泄露到回复里；波浪线围栏、双反引号行内代码和 `href` 属性里的标签保持原样，代码里的空白不被改动，标签匹配也不再因超长空白产生回溯。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.3.0
+# TGSEEK_VERSION=v0.3.1
```

### 升级说明

- 可从 `v0.3.0` 直接原地升级（数据库 Schema 仍为 `v11`）。已有的 `playbooks-builtin` 配置以及 `github-security-watch` / `http-json-watch` 定时任务均平滑兼容，无需重建。

## [v0.3.0] - 2026-12-08

### 新增

- **任务模板**：Playbook 现在声明模板元数据（`setup`：默认时间、所需凭据、表单字段）。`job_manage action=templates` 让模型知道有哪些模板、需要什么、凭据是否就绪，用户说「帮我启用 GitHub 巡检」时会得到具体的下一步，而不是「这个任务从未创建过」。
- **模板接口**：`GET /api/playbooks` 现在返回每个模板的参数字段、候选凭据和就绪状态；`POST /api/jobs` 以主人身份从模板创建 Playbook 任务，参数、凭据、cron 最小间隔和任务上限的校验与对话工具一致。
- **管理后台从模板创建任务**：自动化 → 任务模板显示就绪状态，并提供「创建任务」表单（发送目标、cron、自动生成的参数、已授权凭据下拉），对应 `POST /api/jobs`。
- **编译期插件 SDK（Schema v11）**：开发者可以把工具、任务模板、后台循环和按会话隔离的存储写成扩展插件，编译进二进制。插件放在 `plugins/<id>/`，在 `plugins/index.ts` 里登记，只能导入 `@tgseek/sdk`，并且和内置代码一样受 RBAC、作用域隔离、只读出站和只写凭据保险箱的约束。增量迁移 `v11` 新增 `plugin_kv`。指南：[docs/zh-CN/plugin-sdk.md](plugin-sdk.md)；有测试的示例：`examples/plugins/chat-notes`。
- **管理后台的扩展插件**：系统 → 扩展插件列出每个插件的版本、它注册了什么以及启动失败的原因，提供开关和 JSON 配置编辑。凭据抽屉可以把凭据授权给插件（`plugin:<id>`），插件提供的任务模板出现在自动化 → 任务模板里，并标明插件名。

### 变更

- `job_manage create kind=playbook`：主人只有一条已授权凭据时自动绑定，没给时间时使用模板的默认时间。
- 凭据抽屉会按勾选的模板自动填写凭据类型。
- Playbook 参数错误提示改为 `参数无效：…`（原为 `playbookParams 无效：…`）。
- 管理后台修改插件失败时会说明原因：配置不符合要求返回 `400 配置无效：…`，插件启动失败返回 `409 插件没有启动：…`。
- **管理后台视觉重做**：统一的设计系统（`web-admin/src/lib/styles.css`）和共用组件（`PageHeader`、`Section`、`Stats`、`Badge`、`Field`、`Tabs`、`Setting`、`Notice`）取代各页面各写各的样式。主区域为内嵌面板，数字卡片网格对齐，表格的操作列右对齐、模型目录列宽固定，会话页为左右分栏工作区，抽屉表单统一单列；置顶记忆排在最前。用量图表的悬停提示只靠 class 定位，并且不再使用 `<svelte:element>`，打包产物在严格 CSP 下不含任何内联样式代码。
- 更新日志的每个版本都会在「配置变更」里列出 `compose.yaml` 和 `.env.example` 的具体变更行；`pnpm run release:check` 和打标签时的 CI 会对照上一个版本检查。

### 修复

- 在自动化 → 任务模板里关闭某个内置模板后，它不再从列表消失，可以重新打开。

### 配置变更

- `compose.yaml`：无变更。
- `.env.example`：只有注释里的镜像标签示例改为本版本，没有新增、删除或改名任何配置项。

```diff
-# TGSEEK_VERSION=v0.2.2
+# TGSEEK_VERSION=v0.3.0
```

### 升级说明

- 从 `v0.2.2` 升级时会在启动时自动执行增量迁移 `v11`（`schemaFrom: 10` → `schemaTo: 11`，新增 `plugin_kv` 表）。不需要修改 `.env` 或 `compose.yaml`；要固定到本版本，设置 `TGSEEK_VERSION=v0.3.0`。
- 自行修改过 `Dockerfile` 的，需要保留新增的 `COPY plugins ./plugins` 一步。

## [v0.2.2] - 2026-12-07

### 新增

- **多模型供应商目录与按模型覆盖（Schema v10）**：新增增量迁移 `v10`（`provider_models`）、主人私聊工具 `sys_provider_models` 及管理后台接口（`GET/POST/DELETE /api/providers/:id/models`、`DELETE /api/providers/:id`），支持在 `opencode-go`、`openrouter` 等多模型聚合供应商下拉取上游 `/models`、自定义模型，并按模型单独覆盖接口协议、Base URL（`opencode-go` 自动匹配官方端点）与看图能力开关。
- **会话摘要一键清空（`DELETE /api/summaries`）**：支持在 Web 管理后台清空过期或被污染的 L1 滚动摘要。
- **群聊思考占位提示**：群聊中主动 @ 或回复唤醒机器人时，先发送临时占位消息 `<i>思考中…</i>`，生成完成后通过 `editMessageText`（`rich_message`）原地替换为最终回复（编辑失败自动回退为 `sendRichMessage`，仅发贴纸/空回复时自动删掉占位消息），补齐 `sendRichMessageDraft` 仅限私聊的体验缺口。
- **贴纸库 `delete` 操作**：`sys_sticker_manage`（主人私聊）新增 `action="delete"`，支持按贴纸编号/`file_unique_id` 删除单批贴纸，或按 `packName` 删除整包记录。

### 变更

- **机器人发出的文字全部改为 Telegram 富消息**：`TelegramActionPort` 统一用 `sendRichMessage` 发送（带格式的回复用 `rich_message.html`，纯文本用 `rich_message.blocks` 段落块），编辑走 `editMessageText` + `rich_message`，私聊流式草稿改用 `sendRichMessageDraft`。Telegram 拒绝解析时以纯文本段落块补发。图片、相册、贴纸和文件仍使用原生媒体方法。

### 修复

- **Web 管理后台用 Svelte 5 重建与编译乱码修复**：零 CDN 内嵌 Web 管理后台改为 Svelte 5 + Vite 应用（`web-admin/`，仅开发依赖），由 `pnpm run build:ui`（`scripts/build-web-admin.ts` → `src/web-admin/assets.generated.ts`）嵌入二进制。5 个分区（状态、模型、会话与记忆、自动化、系统）、黑白灰浅色/深色设计、右侧抽屉、模型在线测试、上游模型拾取、会话级记忆/摘要/权限标签页、定时任务与任务模板合并；概览接口新增 24 小时逐时用量与按模型平均延迟；移除导致 `bun build --compile` 输出字面量 `\u767B\u5F55...` 的 `String.raw` 模板并加入回归测试。
- **指令遵循与防「口头假执行」护栏**：在 `runAgentLoop` 新增代码级未调工具假宣称拦截重试（`looksLikeUnperformedActionClaim`），强化工具执行铁律、广告号封禁连带清消息提示及主人「写入全局记忆」→ `memory_save(scope: "global")` 引导。
- **L1 滚动摘要防污染与句边界截断**：改写 `ROLLING_SUMMARY_PROMPT`，禁止将机器人自身配置/权限/能力状态写入摘要、禁止「新增：…」式无限拼接，改为条列重写并按句/行边界截断。
- **贴纸包同步自动清理旧贴纸**：`syncStickerPack()` 同步指定贴纸包时，自动移除本地库中已从 Telegram 远程贴纸包删掉的旧记录并在同步报告返回 `removed` 计数（保留留存贴纸的语义与启停状态，且对异常空列表做保护不误清空）。

### 移除

- 链接预览控制：富消息没有链接预览卡片，`channel_publish` 不再接受 `linkPreview`，RSS 推送、摘要、Playbook 报告与入群验证提示也不再设置 `link_preview_options`。

### 升级说明

- 从 `v0.2.1` 升级时会自动执行增量迁移 `v10`（`schemaFrom: 9` → `schemaTo: 10`，新增 `provider_models` 表），无需修改 `.env`。
- 若此前群聊已生成包含旧配置信息的 L1 滚动摘要，升级后可在 Web 管理后台「会话与记忆 → 会话摘要」一键清空。

## [v0.2.1] - 2026-12-07

### 新增

- **全局记忆、人设随时可调与分层记忆 v3（Phase 6 · §12.4.1）**：
  - 新增仅主人可管理的「全局记忆」（`scope="global"`，上限 10 条置顶）：主人在私聊或任意群里都可以添加、修改、删除全局说话约束与通用偏好，自动在所有会话生效，并与各个群自己的记忆严格隔离、绝不串群。
  - `sys_persona_update` 放开给主人在群里和私聊都能使用（仍仅限主人，不涉及任何密钥或服务器信息），新增 `append` 参数支持直接追加单条约定；默认人设不再阻拦主人改称呼/自称，改名后（如改为「鱼鱼」）语气变化照常生效。
  - 数据库迁移 v8（`tiered-memory-v3`）与 v9（`plugin-configs-and-actions`）：新增 `chat_summaries`（按会话/话题保存 L1 滚动对话摘要，每满 40 条新消息后台增量滚入）、`memories.supersedes_id` / `consolidated_at`（L2 每日自动整理去重，绝不动置顶与全局记忆）、`plugin_configs`（插件开关与配置持久化）和 `action_tokens`（交互按钮令牌持久化）。
- **单二进制内嵌 Web 管理后台（Phase 6 · §12.4.2）**：
  - 新增 `src/web-admin/` 与 Cordis 插件 `web-admin`：前端零外部 CDN、全部内嵌进单一二进制，默认关闭；开启需同时配置 `ADMIN_WEB_ENABLED=true` 与固定令牌/密码哈希（`ADMIN_AUTH_TOKEN` 或 `ADMIN_PASSWORD_HASH`）。
  - 双层网络安全护栏：二进制默认仅监听 `127.0.0.1:8787`，容器内监听 `0.0.0.0` 时须显式开启 `ADMIN_WEB_TRUST_PROXY_BIND=true` 并配合 Compose 仅映射 `127.0.0.1:8787:8787` 或内网反代；具备常量时间校验、`HttpOnly + SameSite=Strict` 会话 Cookie、CSRF 校验、严格 `script-src 'self'` CSP 与 15 分钟 5 次失败锁定。
  - 提供 6 个中文管理视图：概览与用量、插件热启停、模型与供应商（密钥打码）、群组与记忆（含全局记忆、人设编辑、L1 摘要）、定时任务与巡检（含 L3 状态查看/重置与试跑预览）、凭据保险箱（只写不回显）。
- **Cordis 插件微内核与对话核心解耦（Phase 4 · §12.2.1）**：
  - 引入 `cordis`（纯 ESM 微内核，运行时依赖 4 → 5），新增 `src/kernel/`（`createKernel`、类型化核心服务容器、`PluginDefinition`、`PluginManager` 及 `useTool` / `useChannel` / `useInterval` 副作用辅助），支持编译内嵌插件的运行时启用、停用、重载与 LIFO 逆序零泄漏资源清理。
  - `ToolExecutor` 新增 `register(spec)` / `registerOn(ctx, spec)` 动态工具注册与卸载。
  - 将唤醒判定、频控、队列并发调度、提示词组装与对话轮次抽离至平台无关的 `src/agent/conversation.ts`；Telegram 运行时封装为 `src/plugins/channel-telegram.ts` 并接入 `ChannelRegistry`。
- **Telegram 富格式渲染引擎、流式草稿与受控交互（Phase 4 · §12.2.2）**：
  - 新增 `src/format/`：零依赖 GFM 子集 Markdown AST 解析器（`markdown-ast.ts`）、基于 CJK 东亚显示宽度的三档自适应表格渲染器（`table.ts`：窄表对齐 `<pre>`、宽表紧凑卡片、超 20 行外露汇总 + `<blockquote expandable>` 折叠明细 + 推荐 `.md` 附件）、Telegram HTML 编译器（`telegram-renderer.ts`）。
  - `src/bot/format.ts` 与跨平台渲染器 `src/channels/format.ts` 放行并保护 Bot API 9.x `<tg-time unix="..." format="...">` 与 `<tg-emoji emoji-id="...">` 实体标签。
  - 新增 `DraftStreamer`（`src/format/draft.ts`）封装 Bot API 9.3–9.5 `sendMessageDraft` 流式草稿（250ms 节流、`can_stop` 中断与自动退化 `typing`），并接入私聊对话链路；`TelegramActionPort` 新增 `sendPhoto`、`sendMediaGroup`、`sendRichMarkdown`、`sendDraft`、`getFile`。
  - 新增 `ActionTokenStore`（`src/format/action-tokens.ts`）并在 `callback.ts` 接入 `act:*` 短令牌回调与实时 RBAC / 作用域复验。
- **四协议多模态视觉输入（Phase 4 · §12.2.3）**：
  - `LlmMessage` 用户消息扩展支持 `LlmContentPart[]`（文本 + Base64 图片），`openai`、`openai-responses`、`anthropic`、`gemini` 四协议适配器统一支持视觉输入。
  - `src/llm/presets.ts` 新增 `defaultVision` 与 `modelSupportsVision()` 能力判定；新增内存内安全拉图模块 `src/bot/media.ts`（单轮最多 2 张、单张上限 4 MB 流式截断、JPEG/PNG/WebP 魔数校验、绝不写盘、非视觉模型零下载并优雅提示），并接入对话处理链路。
- **三段式 Hybrid Playbook 引擎与首批内置 Playbook（Phase 5 · §12.3.3 / §12.3.4）**：
  - 新增 `src/playbooks/`：`PlaybookDefinition` / `PlaybookRegistry` / `PlaybookRunner`，按「确定性采集 → 受控 LLM 研判 → 确定性渲染投递」执行；参数与 `nextState` 均经 Zod 校验，报告送达后才在单事务内提交 `task_states`，任何失败（凭据缺失、认证失败、分页截断、投递失败）只写 `task_runs` 失败记录并向目标会话发简短失败说明，保留旧基线；报告底部附「导出完整 Markdown / 立即重跑」短令牌按钮。
  - `github-security-watch`：全分页仓库列表与永久排除、全量 Star 明细表（含 0 变化与合计，>20 仓库折叠并附完整 `.md` 内存附件）、增量未读通知 / Issues / PR / Dependabot / Code Scanning / Secret Scanning，403/404/未启用一律归入「覆盖缺口」；对新增或未研判的 Dependabot 告警以 `planner` 槽位跑只读工具循环（`gh_read_repo_file`、`advisory_lookup`），输出四态结论并区分已确认事实与待核实结论；`trackedItems` 记录已解决 / 已合并 / 已关闭状态避免重复待办。
  - `http-json-watch`：声明式只读 JSON 接口监控（`url`、`itemsPath`、`idField`、`watchFields`、可选只读凭据），无变化时跳过，变化报告可选 `planner` 摘要。
  - 新增 `playbooks-builtin` Cordis 插件；`job_manage` 支持 `kind=playbook`（`playbookId`、`playbookParams`，仅主人可绑定 `secretName`，绑定凭据的任务只有主人能改参数）；`JobRunner` 委托 `PlaybookRunner`（Playbook 单次执行上限 15 分钟）；启动时构建 `SecretsVault`（预载脱敏）、共享 `WebFetcher` 代理与 SSRF 策略的 `ReadOnlyHttpClient`，并注册 `sys_secret_manage`；每日维护清理 90 天前的 `task_runs`。`.env.example` 新增 `SECRET_ENCRYPTION_KEY`。

### 升级说明

- 升级前建议先 `docker compose stop tgseek` 并备份 `./data`，再使用 `TGSEEK_VERSION=v0.2.1` 拉取并重启。
- 数据库在启动时自动从 `v6` 增量迁移到 `v9`（新增 `secrets`、`task_states`、`task_runs`、`scheduled_jobs.playbook_id`、`chat_summaries`、`memories.supersedes_id`/`consolidated_at`、`plugin_configs`、`action_tokens`）；回滚到 `v0.2.0` 需换回升级前的 `./data` 备份。
- **可选启用凭据保险箱**：在 `.env` 配置 `SECRET_ENCRYPTION_KEY`（可用 `openssl rand -hex 32` 生成）即可启用只写加密凭据与 GitHub 安全巡检 Playbook。
- **可选启用内嵌 Web 管理后台**：默认关闭（`ADMIN_WEB_ENABLED=false`）。容器内启用时，在 `compose.yaml` 仅映射 `127.0.0.1:8787:8787`，并在 `.env` 配置 `ADMIN_WEB_ENABLED=true`、`ADMIN_WEB_BIND=0.0.0.0`、`ADMIN_WEB_TRUST_PROXY_BIND=true` 与 `ADMIN_AUTH_TOKEN`（或 `ADMIN_PASSWORD_HASH`）。

## [v0.2.0] - 2026-12-07

### 新增

- **多 AI Provider 扩展与协议升级**：
  - 新增 `openai-responses` 协议适配器（`src/llm/adapters/openai-responses.ts`），支持 OpenAI Responses API 的工具调用、JSON 模式、reasoning 项透传与缓存 Token 统计。
  - 新增主流供应商预设目录 `src/llm/presets.ts`（`opencode-go`、`openai`、`openai-responses`、`anthropic`、`gemini`、`openrouter`、`deepseek`、`xai`、`groq`、`ollama`），`sys_provider_upsert` 支持 `preset` 参数自动补全协议与端点（本地 Ollama 免填长 Key）。
  - 新增通用冷启动环境变量 `LLM_PRESET`、`LLM_PROVIDER_ID`、`LLM_PROTOCOL`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_DEFAULT_MODEL`（完全向后兼容 `OPENCODE_GO_*`）。
- **24/7 高可用、频控与可观测性**：
  - 保底模型升级为最多 3 个已探针验证的有序备份链（`backups`），主模型与首个保底同时受限时自动级联尝试后续备份；通过 `sys_provider_upsert` 更新供应商配置后立即清除该供应商的冷却状态。
  - 数据库迁移 v5 `usage-events`：持久化记录每次模型调用的槽位、供应商、模型、Token（含缓存命中）、延迟、成败与是否保底，每日维护自动清理 30 天前记录并执行 `PRAGMA wal_checkpoint(PASSIVE)`。
  - 新增主人私聊运维面板工具 `sys_status`：查看运行时长、内存占用、数据库体积与对象计数、轮询状态、保底冷却以及 24 小时 / 7 天调用与 Token 统计。
  - 新增滑动窗口对话限流器 `ChatRateLimiter`（`RATE_LIMIT_CHAT_PER_MIN` 默认 20、`RATE_LIMIT_USER_PER_MIN` 默认 8，主人自动豁免），防止群内高频触发耗尽额度。
  - 健康检查心跳与 Telegram 轮询状态绑定（`bot.isRunning()`），轮询停止时不再刷新 `.heartbeat`。
- **更聪明可控的记忆与上下文（Memory v2 + 话题/时间感知）**：
  - 数据库迁移 v6 `smart-memory-and-threads`：`memories` 增加 `category`（`fact`/`preference`/`rule`/`event`）、`pinned`（单会话最多 5 条常驻置顶，群内仅 `mod`/主人可置顶）、`expires_at`（短期约定自动失效，每日维护清理）、`updated_at`；`messages` 增加 `thread_id`。
  - 修复中文双字词自动召回盲区：对话召回 `related()` 在 trigram 未满额时补充 CJK 双字 bigram 匹配；`memory_save` 增加归一化近重复去重。
  - 新增 `memory_update` 与 `memory_list` 工具，支持原地更新与透明盘点本会话记忆。
  - 对话历史加入紧凑本地时间戳与 ≥2 小时断层分隔线；Telegram Forum Topics 按 `thread_id` 隔离上下文窗口与回复落盘。
- **多聊天软件抽象层基础**（尚未接入运行时，目前仍只支持 Telegram）：
  - 新增 `src/channels/`（`ChannelPort`、`ChannelAdapter`、`ChannelRegistry`、`TelegramChannelPort`、Telegram HTML → Markdown/纯文本跨平台渲染），并扩展 `src/scope.ts` 的 `platformScopeKey` / `parsePlatformScope` / `isValidScopeKey`（Telegram 保持原有键格式 100% 兼容，其余平台按 `platform:type:id` 隔离）。

### 变更

- 「没有找到可用的免费保底模型」提醒逐个列出候选的原因：哪一步测试没通过及上游 HTTP 状态，或者是会用请求数据训练的模型、被供应商账户的隐私设置拒绝。探针里单次调用失败的日志从 `warn` 降为 `debug`，汇总日志 `no fallback model available` 带上各候选原因。
- 启动日志 `web access` 写明走代理的请求（网页抓取、网页推送、`agent` 任务）和直连的请求（Telegram Bot API、模型供应商）。冒烟测试新增断言：Telegram 与模型 API 请求从不经过 `WEB_PROXY`。

### 修复

- `x-opencode-session` 请求头仅发往 OpenCode Go 端点，不再泄漏给第三方供应商网关。
- OpenAI 适配器针对 `o1`/`o3`/`o4`/`gpt-5` 系列推理模型自动使用 `max_completion_tokens` 并省略不支持的 `temperature`。
- Anthropic 适配器在多轮工具调用循环中保留并回传 `thinking` / `redacted_thinking` 内容块。
- 出站代理自检不再在代理容器就绪前就判定失败：和机器人一起启动的 warpsocks 需要几秒到几十秒注册 WARP、建立隧道，自检现在按 5 / 10 / 15 / 30 / 60 秒重试约 2 分钟，期间只记 `info`（`web proxy not reachable yet`），最后仍失败才 `warn`；停机时立即中断等待。
- guard 出题：推理模型会把 1024 token 全用在思考上，返回空题目（`finish: length`）。默认预算改为 4096 token / 60 秒；仍是旧默认值（1024 / 20 秒）的 guard 槽位在启动时自动调高，主人改过的不动；再遇到截断时日志直接提示调大 `maxTokens`。
- 回复里编造时间和经历（早上 8 点说「半夜三点」、说刚被叫了外号）：对话、冷场开话题和 `agent` 任务的提示词都要求以「现在」和聊天记录为准。

### 升级说明

- 升级前备份 `./data`，然后 `TGSEEK_VERSION=v0.2.0 docker compose pull && TGSEEK_VERSION=v0.2.0 docker compose up -d`。不用 Docker 时替换二进制后重启。
- 数据库在启动时自动从 v4 迁移到 v6，日志 `"database ready"` 里的 `schemaTo` 应为 6。两次迁移都只加表、加列：v5 新增 `usage_events`（模型调用用量，保留 30 天）；v6 给 `memories` 加 `category` / `pinned` / `expires_at` / `updated_at`（原有记忆都是未置顶、永久有效的「事实」），给 `messages` 加 `thread_id`。升级前的消息没有话题编号，所以论坛话题（Topics）里只会看到升级后的上下文。
- 回滚：迁移后 v0.1.x 会拒绝打开数据库，需要换回升级前的 `./data` 备份。
- **行为变化：对话限流默认开启**。每个群每分钟最多 20 次、每个人每分钟最多 8 次唤醒（主人不受限），超出的请求静默忽略，日志记 `chat rate limit exceeded`。活跃的大群可以调高 `RATE_LIMIT_CHAT_PER_MIN`，设为 `0` 关闭对应的限制。
- guard 槽位仍是旧默认值（1024 token / 20 秒）的，启动时自动调到 4096 token / 60 秒（日志 `raised guard slot token budget`）；改过的不动。
- 新环境变量 `LLM_PRESET`、`LLM_PROVIDER_ID`、`LLM_PROTOCOL`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_DEFAULT_MODEL`、`RATE_LIMIT_CHAT_PER_MIN`、`RATE_LIMIT_USER_PER_MIN` 都是可选的；`LLM_*` 和 `OPENCODE_GO_*` 一样只在数据库里还没有供应商时生效，已有部署不需要改 `.env`。
- 使用 warpsocks 时，启动日志先出现几条 `web proxy not reachable yet`（info）属正常，代理就绪后出现 `web proxy ready`。

## [v0.1.1] - 2026-12-07

### 新增

- 主人跨会话调度：隐私隔离只约束非主人。主人在任何群里都能让机器人给别的群 / 频道建任务、改任务、生成并投递摘要、发频道；在公开群里只回一句执行确认，不贴出其他会话的内容。
- 会话目标解析：任务、摘要、频道发帖和跨群巡检的会话参数都接受 chat_id、`@用户名`、`https://t.me/…`（含 `/s/`、`/c/<id>/<msg>`）、`tg://resolve` 和群名 / 频道名。先查本地，用户名再向 Telegram `getChat` 查询并缓存；发帖类操作会先确认机器人是能发帖的管理员。邀请链接、重名、机器人不在里面等情况给出能直接转述的说明。
- 转发来源识别：转发消息（Bot API `forward_origin`，兼容旧的 `forward_from_chat` / `forward_from`）落库时带一行来源标签，如 `[转发自频道: 博客 | chat_id=-100… | @blog]`，没有文字的纯转发也会记下；来源群 / 频道记入会话表，之后可以按名字或用户名引用。回复一条转发时，提示词里会标出被回复消息的来源。
- 主人工具 `chat_lookup`：列出机器人所在和见过的会话、按名字 / 用户名 / 链接解析会话、读取主人私聊里最近转发给机器人的消息（含来源），用于「刚私聊发你的那个频道」这类说法。
- `chat_history_query`（`mod` 或主人）：按时间段、发言人、关键词、条数和顺序查询最近 30 天的聊天记录；主人可以查任意会话。
- `chat_history_export`（`mod` 或主人）：把聊天记录导出成 `.md` / `.txt` / `.json` 文件，发言人标为 `[主人]`、`[本鲸]` 或群友昵称，最多 5000 条；文件在内存里生成，通过 `sendDocument` 上传，不落盘。主人在群里导出别的会话时，文件发到主人私聊。
- `job_manage` 新增 `update`：原地修改任务的目标、时间（cron / 每日时刻 / 一次性时间）、指令、标题、启用状态和各类参数，不用删了重建；目标移动时会重新检查权限并清空任务状态。
- 运行时自我认知：系统提示词带上当前版本号和本会话聊天槽位的模型名（不含接口地址和密钥），被问「你是哪个版本」时能如实回答。
- 群设置联动：`mod_config_chat` 的说明里给出「主动一点」「少说话」等说法对应的推荐数值，模型会先读当前设置再给出具体修改。
- 数据库迁移 v4 `chat-identity`：`chat_configs` 新增 `username`、`is_member` 和用户名索引。
- 冒烟测试覆盖纯转发入库和聊天记录导出（编译后的二进制在 distroless 镜像里发出 multipart 上传）。

- 免费保底模型：只要配置了至少一个供应商，启动 15 秒后和之后每 24 小时扫描所有已启用供应商的模型列表（OpenCode Go 的 `cost` / `go.*` 元数据、OpenRouter 风格的 `pricing`），挑出支持工具调用的免费对话模型，按顺序跑两步探针，第一个通过的作为保底；都不通过时保留上一次的保底模型。
- 主模型请求遇到网络错误、超时或除 400 / 413 / 422 以外的 HTTP 错误时，自动改用保底模型重试一次；主模型冷却 10 分钟（401 / 402 / 403 / 429）或 1 分钟（其他错误），期间请求先走保底模型。主人会收到切换提醒，同一个主模型 6 小时内只提醒一次。
- 会把请求用于训练（`go.training = true`）或没有声明的免费模型排在最后；被选中时私聊告知主人，主人可以禁止选用。
- 主人工具 `sys_fallback_manage`：查看状态（含正在冷却的主模型）、重新扫描、手动指定（先过探针）或关闭保底模型；`sys_provider_list` 附带保底状态。
- 冒烟测试覆盖保底模型的自动选定和 429 故障切换。
- 出站代理 `WEB_PROXY`：机器人自己访问外部网站（`web_fetch_clean`、网页推送、`agent` 任务）时经代理出口，支持 `socks5h://`、`socks5://`（可带用户名密码）和 `http(s)://`；Telegram 与模型 API 不受影响。Bun 的 `fetch` 不支持 SOCKS（`ALL_PROXY=socks5h://…` 会被静默忽略并直连），因此 SOCKS5 经进程内只监听 `127.0.0.1`、带随机令牌的 HTTP CONNECT 桥接入。配置了代理就不会回退直连；启动时经代理请求一次 Cloudflare trace 自检。
- `compose.yaml` 附带注释掉的 [warpsocks](https://github.com/DejavuMoe/warpsocks) 服务（免注册 Cloudflare WARP），取消注释并设置 `WEB_PROXY=socks5h://warpsocks:1080` 即可使用。
- 服务器信息门禁：服务器的公网 IPv4 / IPv6（启动时及每 6 小时直连查询，IPv6 按 /64）、网卡地址与 `SENSITIVE_VALUES` 中的值，在网页正文和工具结果交给模型之前、以及发往主人私聊以外任何会话之前都会替换为 `[已隐藏]`，能识别 `1[.]2[.]3[.]4` 等写法；Bot Token、API Key 与形似密钥的字符串在所有会话里隐藏。系统提示词要求模型不透露服务器信息。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP`。
- [docs/zh-CN/manual-test.md](manual-test.md)：上线测试清单。

### 变更

- 本鲸人设：去掉「每个群每 30 分钟切换一次精神状态」，改为每条回复随机带一点语气（元气 / 冷面吐槽 / 干脆利落各 30%，犯困讨口粮 10%），不会粘在某种状态里；不管几点都利落干活。禁止复读「本鲸睡了」「真去睡了」「明天再喊本鲸」「咕噜」等口头禅，禁止「当前会话」「本地索引」「权限位」「部署配置」「上下文截断」等后台黑话；非主人越权时用一句角色内的话拒绝，不解释权限细节；引用用「」，不改写别人说的词。数据库里的人设如果仍是 v0.1.0 的内置默认值，启动时自动升级。
- 系统提示词的环境段改成更自然的说法（「现在」「所在位置」「发言者在这里能让你做的事」），并说明免打扰时段只暂停随机插话和冷场开话题，被 @ 或被回复时照常回答。
- 工具参数改名：`job_manage` 的 `targetChatId` / `sourceChatId` → `target` / `source`，`digest_generate` 的 `sourceChatId` / `postToChatId` → `source` / `postTo`，`channel_publish` 的 `channelId` → `channel`，`sys_inspect_chats` 的 `chatId` → `chat`；任务列表里的目标带上 `@用户名`。
- 机器人被移出群或频道时，会话记录标记为「不在其中」（会话列表和巡检结果里可见，解析目标时优先选机器人还在的会话），再次加入时恢复。
- 未配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站（`WEB_DIRECT_ACCESS=owner`），避免他人借访问日志获取服务器 IP；需要旧行为时设为 `all`。
- 经 `socks5://` 代理抓取时由代理桥连接已校验的 IP，不再有 DNS 重绑定窗口。

### 修复

- 一次性任务的时间不再接受不存在的日期（如 `2026-02-30`、`2026-13-40`），以前会被顺延到下个月。

### 升级说明

- 升级前备份 `./data`，然后 `TGSEEK_VERSION=v0.1.1 docker compose pull && TGSEEK_VERSION=v0.1.1 docker compose up -d`（也可以把 `TGSEEK_VERSION` 写进 `.env`）。不用 Docker 时替换二进制后重启。
- 数据库在启动时自动从 v3 迁移到 v4，日志 `"database ready"` 里的 `schemaTo` 应为 4。迁移只加列和索引，原有会话都视为机器人仍在其中；回滚到 v0.1.0 需要换回备份，因为旧版本会拒绝打开更新过的数据库。
- 人设：`base_persona` 仍是 v0.1.0 内置默认值的会自动换成新版；自定义过的不变，想用新版可以在主人私聊里说「重置人设为默认」。
- 行为变化：没有配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站。希望群友也能用网页抓取或建网页推送，配置代理（推荐 warpsocks，见 `compose.yaml` 末尾注释）或设 `WEB_DIRECT_ACCESS=all`。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP` 都是可选的，不设也能启动。
- 已有的定时任务不受工具参数改名影响，不用重建。群和频道的 `@用户名` 会在下一条消息或成员变动时自动补上。

## [v0.1.0] - 2026-12-07

首个公开版本，包含 Phase 1–3 的全部功能。设计与实现细节见 [docs/zh-CN/spec.md](spec.md)。

### 基础能力（Phase 1）

- 双模式 AI 入群验证：直接入群先禁言再在群内出题，审批入群在私聊出题；容量 5 的 AI 题池加本地题库兜底，批量涌入时上游请求速率有上限。
- 自然语言群管：回复一条消息即可禁言、踢出 / 封禁、按 10 分钟内的消息批量删除；禁止作用于主人、机器人自身和本群管理员。
- 分域权限（Scoped RBAC）：`chat` / `mod` / `acl` / `task` / `system` 五级能力，按 `global`、`chat:*`、`channel:*`、`dm:*` 授予；入站门控、工具裁剪、执行器复核三道硬防线。
- 多协议模型网关：首发 OpenCode Go，支持 OpenAI / Anthropic / Gemini 协议兼容供应商，主人私聊里热切换槽位，切换前自动跑两步探针。
- 单群隔离的长期记忆（FTS5 trigram + LIKE 混合检索）、全量消息静默归档、Telegram HTML 清洗 / 分片 / 降级发送网关。
- 「本鲸」人设：每个群每 30 分钟切换一次精神状态；同步 `deepseek_whale_girl` 贴纸包，回复后按 60 秒冷却补发贴纸，贴纸语义由主人标注。

### 摘要与内容（Phase 2）

- `digest_generate`：群聊日报、频道日报 / 周报，按话题分组、长细节折叠，要点附带跳回原消息的链接；长时间窗口分段汇总再合并。
- `web_fetch_clean`：抓取网页正文或 RSS / Atom / RDF 订阅源；只允许公网地址，每一跳重定向都重新校验，15 秒超时、2 MB 上限。
- `channel_publish`：以 Telegram HTML 向频道发帖，支持可展开引用块、链接预览控制与静默发送。

### 定时任务（Phase 3）

- `job_manage`：用自然语言创建、列出、暂停、恢复、删除、立即执行持久化定时任务，基于 `croner`，按 `TZ` 时区调度，重启后恢复。
- 五种任务：定时摘要（`digest`）、网页 / RSS 推送（`web_push`，按条目去重）、夜间宵禁（`mod_curfew`，按权限快照恢复，重启时自动对齐）、冷场开话题（`active_chat`）、自定义指令（`agent`，创建时冻结工具集）。
- 每次执行都按创建者当前权限重新鉴权；连续失败 5 次或权限失效时自动暂停并私聊通知主人；错过的一次性任务在 6 小时内补跑。
- 数据库迁移 `v3`：`scheduled_jobs` 增加 `title`、`params_json`、`state_json`、`fail_count`，旧库启动时原地升级。

### 发布与工程

- 预构建镜像 `ghcr.io/dejavumoe/tgseek`（linux/amd64、linux/arm64），标签 `vX.Y.Z`、`vX.Y`、`latest`、`edge`、`sha-<commit>`；构建阶段交叉编译，运行于 Distroless（无 Shell、非 root）。
- GitHub Release 附带 `linux-x64` / `linux-arm64` 单二进制与 `SHA256SUMS`。
- 版本号统一为 `vX.Y.Z`：`tgseek --version` 输出 `vX.Y.Z (<commit>)`，CI 校验标签与 `package.json` 一致。
- 包管理改用 pnpm，mise 在 `mise.toml` 中固定 Bun 1.4.5、pnpm 12.26.0、Node.js 26.14.0，开发、CI 与镜像构建共用。

### 已知限制

- 消息记录保留 30 天，摘要最多回看 7 天。
- 网页抓取在地址校验与建立连接之间存在 DNS 重绑定窗口；部署环境本身没有可被访问的内网服务时影响有限。
- 宵禁通过修改群默认权限实现，不影响管理员；Telegram 限制机器人只能删除 48 小时内的消息。

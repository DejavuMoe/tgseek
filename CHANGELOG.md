# 变更记录

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循[语义化版本](https://semver.org/lang/zh-CN/)，统一写作 `vX.Y.Z`。

## [Unreleased]

### 新增

- 免费保底模型：只要配置了至少一个供应商，启动 15 秒后和之后每 24 小时扫描所有已启用供应商的模型列表（OpenCode Go 的 `cost` / `go.*` 元数据、OpenRouter 风格的 `pricing`），挑出支持工具调用的免费对话模型，按顺序跑两步探针，第一个通过的作为保底；都不通过时保留上一次的保底模型。
- 主模型请求遇到网络错误、超时或除 400 / 413 / 422 以外的 HTTP 错误时，自动改用保底模型重试一次；主模型冷却 10 分钟（401 / 402 / 403 / 429）或 1 分钟（其他错误），期间请求先走保底模型。主人会收到切换提醒，同一个主模型 6 小时内只提醒一次。
- 会把请求用于训练（`go.training = true`）或没有声明的免费模型排在最后；被选中时私聊告知主人，主人可以禁止选用。
- 主人工具 `sys_fallback_manage`：查看状态（含正在冷却的主模型）、重新扫描、手动指定（先过探针）或关闭保底模型；`sys_provider_list` 附带保底状态。
- 冒烟测试覆盖保底模型的自动选定和 429 故障切换。
- 出站代理 `WEB_PROXY`：机器人自己访问外部网站（`web_fetch_clean`、网页推送、`agent` 任务）时经代理出口，支持 `socks5h://`、`socks5://`（可带用户名密码）和 `http(s)://`；Telegram 与模型 API 不受影响。Bun 的 `fetch` 不支持 SOCKS（`ALL_PROXY=socks5h://…` 会被静默忽略并直连），因此 SOCKS5 经进程内只监听 `127.0.0.1`、带随机令牌的 HTTP CONNECT 桥接入。配置了代理就不会回退直连；启动时经代理请求一次 Cloudflare trace 自检。
- `compose.yaml` 附带注释掉的 [warpsocks](https://github.com/DejavuMoe/warpsocks) 服务（免注册 Cloudflare WARP），取消注释并设置 `WEB_PROXY=socks5h://warpsocks:1080` 即可使用。
- 服务器信息门禁：服务器的公网 IPv4 / IPv6（启动时及每 6 小时直连查询，IPv6 按 /64）、网卡地址与 `SENSITIVE_VALUES` 中的值，在网页正文和工具结果交给模型之前、以及发往主人私聊以外任何会话之前都会替换为 `[已隐藏]`，能识别 `1[.]2[.]3[.]4` 等写法；Bot Token、API Key 与形似密钥的字符串在所有会话里隐藏。系统提示词要求模型不透露服务器信息。
- 新环境变量 `WEB_PROXY`、`WEB_DIRECT_ACCESS`、`SENSITIVE_VALUES`、`DETECT_PUBLIC_IP`。
- [docs/manual-test.md](docs/manual-test.md)：上线测试清单。

### 变更

- 未配置 `WEB_PROXY` 时，默认只有主人（及主人创建的任务）能让机器人直连外部网站（`WEB_DIRECT_ACCESS=owner`），避免他人借访问日志获取服务器 IP；需要旧行为时设为 `all`。
- 经 `socks5://` 代理抓取时由代理桥连接已校验的 IP，不再有 DNS 重绑定窗口。

## [v0.1.0] - 2026-12-07

首个公开版本，包含 Phase 1–3 的全部功能。设计与实现细节见 [docs/spec.md](docs/spec.md)。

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

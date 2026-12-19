# Slack

[English](../../../guide/channels/slack.md) | 简体中文

插件：`channel-slack`。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用它。

## 平台侧需要准备什么

你要在 Slack API 网站上为自己的工作区创建一个 Slack 应用（当前的菜单名称请看 Slack 官方文档）。

1. 为工作区创建应用，并给它添加机器人用户（bot user）。
2. 添加机器人令牌的权限范围（scope）。插件会调用下面这些 Slack 方法，每个方法需要的 scope 以 Slack 自己的方法页面为准：
   - 发送、编辑、删除消息（`chat.postMessage`、`chat.update`、`chat.delete`、`chat.postEphemeral`）：`chat:write`。
   - 更新 assistant 线程状态（`assistant.threads.setStatus`）：`assistant:write`。
   - 读取消息：`app_mentions:read`，以及机器人要监听的位置对应的历史记录 scope（`channels:history`、`groups:history`、`im:history`、`mpim:history`）。
   - 读取频道和用户信息（`conversations.info`、`users.info`、`users.list`）：`channels:read`、`groups:read`、`im:read`、`mpim:read` 和 `users:read`。
   - 打开私信（`conversations.open`）：`im:write` 和 `mpim:write`。
   - 表情回应和置顶：`reactions:read`（把表情回应当作反馈时需要，见[学习](../learning.md)）、`reactions:write`、`pins:write`。
   - 文件：`files:read`（必需：没有它，Slack 会返回登录页面）和 `files:write`。
   - 管理和频道信息（`conversations.kick`、`conversations.setTopic`、`conversations.setPurpose`）：`channels:manage` 和 `groups:write`。

   只加需要的。缺少某个 scope 时，对应功能会失败并在日志里留下错误，不会让整个实例停止。
3. 把应用安装到工作区。Slack 随后会显示机器人令牌，以 `xoxb-` 开头。
4. 选择 tgseek 接收事件的方式：
   - Socket Mode（默认）：由 tgseek 主动连接 Slack，不需要公网地址。在应用里打开 Socket Mode，并创建一个带 Socket Mode 连接权限的应用级令牌（以 `xapp-` 开头）。
   - Events API：由 Slack 来调用你的服务器，需要公网 HTTPS 地址。从应用的基本信息页复制 signing secret。
5. 让应用订阅这些机器人事件：`message.channels`、`message.groups`、`message.im`、`message.mpim`、`app_mention`、`member_joined_channel` 和 `member_left_channel`；要把表情回应当作反馈，还要订阅 `reaction_added` 和 `reaction_removed`（Socket Mode 下也一样）。添加 scope 或事件后，要把应用重新安装到工作区。Socket Mode 下还要打开 Interactivity，按钮才能用。Events API 模式下的地址见下文。
6. 把机器人邀请进它要回答的每个频道（在频道里输入 `/invite @yourbot`）。要在私信里和它说话，请确认应用的 Home 标签页允许发送消息，详见 Slack 文档。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **Slack**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 填什么 |
| --- | --- |
| `botTokenSecret`（凭据） | `xoxb-` 机器人令牌。选择 **新建凭据…**，类型 `slack_bot_token` 会自动填好。必填。 |
| `mode` | `socket`（默认）或 `events`。 |
| `appTokenSecret`（凭据） | 仅 Socket Mode。`xapp-` 令牌，类型 `slack_app_token`。 |
| `signingSecret`（凭据） | 仅 Events API 模式。signing secret，类型 `slack_signing_secret`。 |
| `streaming` | 默认开启。通过更新预览消息来流式显示回答。 |

Socket Mode 需要 `botTokenSecret` 和 `appTokenSecret`。Events API 模式需要 `botTokenSecret` 和 `signingSecret`。

## 需要登记的地址

Socket Mode 什么都不用登记。Events API 模式下，在应用设置的两个位置填入同一个地址：

- Event Subscriptions 的 Request URL：`https://<你的域名>/webhooks/channel/<instanceId>`
- Interactivity 的 Request URL：`https://<你的域名>/webhooks/channel/<instanceId>`

这个地址也显示在实例表单的 **入站地址** 里。tgseek 会校验每次调用的 Slack 签名，并拒绝超过五分钟的请求。Slack 的第一次检查（URL verification）在实例启动后会自动应答，所以请先启动实例，再保存 Request URL。

## 验证是否正常

1. 实例显示 **运行中**。
2. 在私信里给机器人发 `/pair XXXX-XXXX`。配对码来自 **通道 → 所有者身份 → 生成配对码**。
3. 在机器人被邀请进的频道里，按[快速上手](../getting-started.md)授予 **对话** 权限，然后提到机器人（`@yourbot`）。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- Slack 机器人不能禁言成员。“禁言”会在期限内隐藏该成员的消息。“封禁”会把成员移出，成员重新加入时会再次被移出。
- 话题按 Slack 的 `thread_ts` 处理：在某个话题里的回复会留在那个话题里。
- 流式显示靠 `chat.update` 反复更新同一条消息。
- 只有消息上的表情回应才算反馈；文件上的表情回应会被忽略。
- 上面的 scope 列表来自插件调用的方法，请在依赖它之前，逐项对照 Slack 文档确认。

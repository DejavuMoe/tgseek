# Telegram

[English](../../../guide/channels/telegram.md) | 简体中文

插件：`channel-telegram`。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用它。

## 平台侧需要准备什么

1. 在 Telegram 里和 `@BotFather` 对话，用 `/newbot` 创建机器人。BotFather 会给你机器人令牌（token），请像对待密码一样保管。
2. 决定 tgseek 怎样收消息：
   - 长轮询（默认）：由 tgseek 主动向 Telegram 取新消息，不需要公网地址。没有特别理由就用它。
   - Webhook：由 Telegram 来调用你的服务器。你需要一个能到达后台端口的公网 HTTPS 地址（见[快速上手](../getting-started.md)）。Telegram 只会向少数几个端口（443、80、88、8443）投递 webhook，详情见 Bot API 文档。
3. 检查群隐私模式。每个机器人默认都开着它。开着时，机器人在群里只能看到：发给它的命令、对它消息的回复，以及提到它的消息。这足够做到“@ 机器人就有回答”。如果要让机器人看到所有消息（关键词唤醒、随机插话、整个群的摘要都需要），可以把机器人设为群管理员，或者给 `@BotFather` 发送 `/setprivacy` 把隐私模式关掉。改完隐私设置后，要把机器人从群里移除再重新拉进来，Telegram 只对之后加入的群生效。
4. 要使用管理和入群验证，请把机器人设为管理员，并给它需要的权限，例如限制成员、删除消息。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **Telegram**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 填什么 |
| --- | --- |
| `tokenSecret`（凭据） | BotFather 给的机器人令牌。选择 **新建凭据…**，类型 `telegram_bot_token` 会自动填好。 |
| `mode` | `polling`（默认）或 `webhook`。 |
| `publicUrl` | 仅 webhook 模式。后台的公网 HTTPS 地址，例如 `https://bot.example.com`，可以带路径前缀。 |
| `webhookSecret`（凭据，可选） | 仅 webhook 模式。类型为 `telegram_webhook_secret` 的凭据，Telegram 每次调用都会带上。留空时 tgseek 会用机器人令牌派生一个。 |
| `streaming` | 默认开启。在 Telegram 允许的地方（私聊）边写边显示回答。 |
| `draftStopButton` | 默认关闭。在流式回答下方显示停止按钮。 |
| `draftKeepOnStop` | 默认开启。按下停止按钮后，已生成的部分会多保留一会儿。 |
| `dropPendingUpdates` | 默认关闭。开启后，启动时会跳过机器人离线期间积压的消息。 |
| `pollTimeoutSec` | 1 到 50，默认 30。一次轮询请求最多等待多久。 |

除非你有意让 Telegram 的流量走代理，否则 **出站网络** 保持默认即可。

## 需要登记的地址

长轮询什么都不用登记。Webhook 模式下你也不用自己登记地址：实例启动时，tgseek 会告诉 Telegram 去调用 `publicUrl` 加上 `/webhooks/channel/<instanceId>`，并附带密钥令牌。这个地址也显示在实例表单的 **入站地址** 里。你的反向代理必须把这个路径转给后台端口。长轮询模式下，这个地址会有意返回错误。

## 验证是否正常

1. 实例在 **通道** 和 **概览** 里显示 **运行中**。
2. 和机器人开一个私聊，发送 `/pair XXXX-XXXX`，配对码来自 **通道 → 所有者身份 → 生成配对码**。机器人会确认。
3. 把机器人拉进群，按[快速上手](../getting-started.md)授予 **对话** 权限，然后用 `@用户名` 提到它。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- 流式回答只在私聊里有效，群里的回答是一条完整消息。
- 机器人不能主动和从没给它发过消息的人开私聊。
- 发给机器人的文件和媒体在内存里读取，上限 20 MiB。
- 开着群隐私模式时，没有提到机器人、也不是回复它的消息，机器人完全看不到，所以无法对它们做摘要。

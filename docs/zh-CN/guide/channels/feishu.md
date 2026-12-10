# 飞书 / Lark

[English](../../../guide/channels/feishu.md) | 简体中文

插件：`channel-feishu`。它同时支持飞书（open.feishu.cn）和 Lark（open.larksuite.com）。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用它。

## 平台侧需要准备什么

你要在所在地区的开放平台上创建一个企业自建应用。那里的菜单名称经常变化，请以平台文档为准。

1. 创建企业自建应用，并开启它的机器人能力。
2. 在应用的凭证页复制 App ID（以 `cli_` 开头）和 App Secret。
3. 给应用申请权限。插件需要做到下面这些事，权限页面是按功能描述列出每一项的，请选择对应的条目：
   - 接收消息：单聊里用户发来的消息，以及群聊里提到机器人的消息（接收群里全部消息是另一项更敏感的权限，只有关键词唤醒和整个群的摘要才需要）；
   - 发送、回复和编辑消息（流式回答需要编辑）；
   - 上传和下载图片、文件；
   - 创建和更新卡片（流式卡片和按钮需要）；
   - 置顶消息，读取群信息和群成员；
   - 读取用户基本信息（用来显示名字）；
   - 要把表情回应当作反馈（见[学习](../learning.md)）：读取消息上的表情回应（`im:message.reactions:read`），除非应用已经可以读取单聊和群聊消息（`im:message:readonly`）。
4. 订阅这些事件：
   - `im.message.receive_v1`（新消息）；
   - `im.chat.member.user.added_v1`、`im.chat.member.user.deleted_v1` 和 `im.chat.member.user.withdrawn_v1`（成员加入与离开，入群验证需要）；
   - `im.chat.member.bot.added_v1` 和 `im.chat.member.bot.deleted_v1`（机器人被拉进群或被移出群）；
   - `card.action.trigger`（卡片上的按钮点击）；
   - `im.message.reaction.created_v1` 和 `im.message.reaction.deleted_v1`（消息上的表情回应，用作对回答的反馈）。
5. 选择事件的送达方式：
   - 长连接（默认）：由 tgseek 去连接平台，不需要公网地址。在应用的事件设置里选择长连接方式。
   - Webhook：由平台来调用你的服务器，需要公网 HTTPS 地址。在事件设置里复制 Verification Token；如果开启了加密，还要复制 Encrypt Key。
6. 创建并发布应用版本。权限和事件的改动，只有在版本发布并经工作区管理员审批后才会生效。
7. 在群设置里把机器人添加到群聊。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **Feishu / Lark**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 填什么 |
| --- | --- |
| `domain` | `feishu`（默认）或 `lark`。 |
| `appId` | App ID，以 `cli_` 开头。 |
| `appSecretSecret`（凭据） | App Secret。选择 **新建凭据…**，类型 `feishu_app_secret` 会自动填好。 |
| `mode` | `websocket`（长连接，默认）或 `webhook`。 |
| `verificationTokenSecret`（凭据） | Webhook 模式。Verification Token，类型 `feishu_verification_token`。 |
| `encryptKeySecret`（凭据） | Webhook 模式。Encrypt Key，类型 `feishu_encrypt_key`。 |
| `streaming` | 默认开启。用流式卡片显示回答。 |

Webhook 模式至少需要 Verification Token 和 Encrypt Key 之一。

## 需要登记的地址

长连接什么都不用登记。Webhook 模式下，在应用设置里把下面这个地址同时填为事件请求地址和卡片回调地址：

- `https://<你的域名>/webhooks/channel/<instanceId>`

这个地址也显示在实例表单的 **入站地址** 里。请先启动实例：保存地址时平台会发出校验请求，实例运行后 tgseek 才能应答。

## 验证是否正常

1. 实例显示 **运行中**。
2. 在私聊里给机器人发 `/pair XXXX-XXXX`。配对码来自 **通道 → 所有者身份 → 生成配对码**。
3. 在群里，按[快速上手](../getting-started.md)授予 **对话** 权限，然后提到机器人。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- 飞书机器人不能禁言成员。“禁言”会在期限内撤回该成员的消息。“封禁”会把成员移出，成员重新加入时会再次被移出。
- 如果你的应用用不了卡片流式，回答会退回为编辑卡片。
- 支持话题（topic）。
- 只有通道实例上次启动以来机器人发出的回复，其上的表情回应才算反馈：表情回应事件不带会话信息，插件只在内存里记住自己最近的回复。
- 上面的权限列表按功能描述，没有写确切的权限名，因为名称由平台定义。

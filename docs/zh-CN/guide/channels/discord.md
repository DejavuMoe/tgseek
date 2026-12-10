# Discord

[English](../../../guide/channels/discord.md) | 简体中文

插件：`channel-discord`。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用它。

## 平台侧需要准备什么

下面的操作都在 Discord 开发者门户（Developer Portal）里完成。菜单名称偶尔会变，找不到时请看 Discord 的官方文档。

1. 创建一个应用（Application），再给它添加一个机器人（Bot）。复制机器人令牌（门户不再显示时，重置一次即可）。请像对待密码一样保管。
2. 在机器人设置里，打开特权网关意图（privileged gateway intents）：
   - Message Content Intent：让机器人能读到没有提到它的消息。
   - Server Members Intent：让机器人能看到成员加入，入群验证需要它。

   如果门户里没开、tgseek 里却开着，连接会被拒绝，提示 “disallowed intents”。要么在门户里把意图打开，要么在实例里把对应设置关掉（见下文）。没有 Message Content 时，机器人只能读到提到它的消息和私信。
3. 在门户的 OAuth2 部分生成邀请链接，选择 `bot` 范围，把机器人邀请进你的服务器。按你想让它做的事选择权限，插件会用到：
   - 回答消息：发送消息、嵌入链接、附加文件，以及子区权限（创建公开子区、创建私有子区、在子区中发送消息）。
   - 管理：管理消息、踢出成员、封禁成员、对成员设置超时。
   - 只有用隔离身份组来禁言时才需要：管理身份组。
   - 只有要用 Discord 专属工具锁定频道、管理子区时才需要：管理频道、管理子区、管理 Webhook。

   只给需要的权限。机器人所在的身份组，还必须排在它要管理的身份组之上。
4. 可选：要使用 Interactions 端点（按钮通过 HTTP 而不是网关响应），在门户的基本信息页复制应用的公钥。普通使用不需要它：网关连接同样能收到按钮点击。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **Discord**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 填什么 |
| --- | --- |
| `tokenSecret`（凭据） | 机器人令牌。选择 **新建凭据…**，类型 `discord_bot_token` 会自动填好。 |
| `publicKey` | 可选。应用的 64 位公钥。填写后会启用 Interactions 端点。 |
| `memberIntent` | 默认开启。如果你没在门户里开 Server Members Intent，就把它关掉，此时入群验证不可用。 |
| `messageContentIntent` | 默认开启。如果你没在门户里开 Message Content Intent，就把它关掉。 |
| `verifyChannelId` | 可选。发布入群验证问题的频道 ID。默认用各服务器的系统频道。 |
| `quarantineRoleId` | 可选。用来禁言成员的身份组 ID。默认使用 Discord 超时。 |
| `streaming` | 默认开启。通过编辑预览消息来流式显示回答。 |

要复制频道或身份组的 ID，先在 Discord 自己的设置里打开开发者模式，再用对象菜单里的“复制 ID”。

## 需要登记的地址

默认的网关连接不需要公网地址。只有设置了 `publicKey` 时，才需要在门户里把下面的地址填为 Interactions 端点 URL：

- `https://<你的域名>/webhooks/channel/<instanceId>`

这个地址也显示在实例表单的 **入站地址** 里。Discord 会给每次调用签名，tgseek 用公钥校验。

## 验证是否正常

1. 实例显示 **运行中**。如果出错信息提到 intents，见上面的第 2 步。
2. 在私信里给机器人发 `/pair XXXX-XXXX`（你必须和它同在一个服务器）。配对码来自 **通道 → 所有者身份 → 生成配对码**。
3. 在服务器频道里，按[快速上手](../getting-started.md)授予 **对话** 权限，然后提到机器人，或者回复它的消息。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- Discord 的封禁没有期限，不能做限时封禁。
- 禁言使用 Discord 超时；如果设置了隔离身份组，则用该身份组。
- Discord 会对大型机器人限制特权意图；机器人规模变大后，请查看 Discord 的规则。
- 机器人只能读取它的身份组有权查看的频道。

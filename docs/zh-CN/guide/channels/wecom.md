# 企业微信

[English](../../../guide/channels/wecom.md) | 简体中文

插件：`channel-wecom`，用于企业微信（WeCom）。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用它。

插件有两种模式，每个实例选一种：

- `aibot`（默认）：企业微信智能机器人，通过长连接接入。不需要公网地址，也不需要 IP 白名单。支持流式回答和卡片按钮。优先使用它。
- `app`：自建应用。收到消息时由企业微信来调用你的服务器，tgseek 再通过企业微信 REST API 回复。需要公网 HTTPS 地址，不支持流式回答，也没有按钮。

## 平台侧需要准备什么

在企业微信管理后台操作。菜单名称会变，请以企业微信官方文档为准。

`aibot` 模式：

1. 创建智能机器人，并把它的 API 模式设为长连接。
2. 复制 Bot ID 和长连接 Secret。
3. 把机器人加入需要使用它的人员或群聊。在群聊里，企业微信只会把提到机器人的消息发给它。

`app` 模式：

1. 创建自建应用，复制企业 ID（Corp ID）、应用的 AgentId 和 Secret。
2. 在应用的接收消息设置里，设置 Token 和 EncodingAESKey（43 个字符），并填入下面给出的回调地址。
3. 企业微信可能要求你服务器的出口 IP 在应用的可信 IP 列表里，才接受 REST 调用。详见企业微信文档。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **WeCom (企业微信)**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 模式 | 填什么 |
| --- | --- | --- |
| `mode` | 两种 | `aibot`（默认）或 `app`。 |
| `botId` | `aibot` | Bot ID。 |
| `botSecretSecret`（凭据） | `aibot` | 长连接 Secret，类型 `wecom_bot_secret`。 |
| `wsUrl` | `aibot` | 除非企业微信另有通知，保持默认的 `wss://openws.work.weixin.qq.com`。 |
| `streaming` | `aibot` | 默认开启。流式显示回答。 |
| `corpId` | `app` | 企业 ID。 |
| `agentId` | `app` | 应用的 AgentId，是一个整数。 |
| `corpSecretSecret`（凭据） | `app` | 应用 Secret，类型 `wecom_corp_secret`。 |
| `callbackTokenSecret`（凭据） | `app` | 接收消息的 Token，类型 `wecom_callback_token`。 |
| `encodingAesKeySecret`（凭据） | `app` | EncodingAESKey，类型 `wecom_encoding_aes_key`。 |
| `apiBase` | `app` | 保持默认的 `https://qyapi.weixin.qq.com`。 |

每个凭据字段都选择 **新建凭据…**，类型会自动填好。

## 需要登记的地址

`aibot` 模式什么都不用登记。`app` 模式下，在应用设置里把下面这个地址填为接收消息的回调 URL：

- `https://<你的域名>/webhooks/channel/<instanceId>`

这个地址也显示在实例表单的 **入站地址** 里。保存时企业微信会校验它：它会发出一个验证请求，tgseek 用 Token 和 EncodingAESKey 来应答。请先把同样的 Token 和 EncodingAESKey 填进 tgseek，再到企业微信里保存地址。

## 验证是否正常

1. 实例显示 **运行中**。
2. 在私聊里给机器人发 `/pair XXXX-XXXX`。配对码来自 **通道 → 所有者身份 → 生成配对码**。
3. 在群聊里，按[快速上手](../getting-started.md)授予 **对话** 权限，然后提到机器人。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- 企业微信机器人没有群管理能力，也不能编辑或删除消息：这个通道上没有入群验证和管理工具。
- `app` 模式只能用 Markdown 文本回答，没有流式显示，也没有按钮。
- 在群聊里机器人只能收到提到它的消息，所以无法对其余消息做摘要。
- `aibot` 模式下，主动推送和图片解密由插件处理，不需要公网地址。

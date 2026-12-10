# OneBot v11（QQ）

[English](../../../guide/channels/onebot.md) | 简体中文

插件：`channel-onebot`。它对接支持 OneBot v11 协议的 QQ 客户端，例如 NapCat、Lagrange.OneBot、LLOneBot 或 go-cqhttp。tgseek 自己不运行 QQ：你需要另外运行其中一个程序，再把它连到 tgseek。先按[快速上手](../getting-started.md)的方法，在 **扩展 → 插件市场** 安装并启用插件。

## 平台侧需要准备什么

1. 一个给机器人用的 QQ 账号，登录在你自己运行的 OneBot v11 实现里。安装和登录方法请看那个程序自己的文档。
2. 选择两个程序的连接方式，共有三种模式：
   - `reverse`（默认）：由 OneBot 程序通过 WebSocket 连到 tgseek。OneBot 程序能访问 tgseek 后台端口时用它。
   - `forward`：由 tgseek 连到 OneBot 程序的 WebSocket 地址。只有 tgseek 能访问对方时用它。
   - `http`：OneBot 程序通过 HTTP 把事件发给 tgseek，tgseek 再调用它的 HTTP API。事件用 HMAC-SHA1 签名。
3. 想保护连接的话，在 OneBot 程序里设置访问令牌。`reverse` 模式下插件要求必须有令牌。我们建议每种模式都设置。
4. 把机器人的 QQ 账号加入需要它服务的群。

## 字段与凭据

在 **通道 → 新建实例** 里选择平台 **OneBot v11 (QQ)**。表单里每个设置项都以它的名字显示（保持英文）。

| 字段 | 填什么 |
| --- | --- |
| `mode` | `reverse`（默认）、`forward` 或 `http`。 |
| `url` | `forward` 模式。OneBot 程序的 `ws://` 或 `wss://` 地址。 |
| `httpApiUrl` | `http` 模式。OneBot 程序 HTTP API 的 `http://` 或 `https://` 基础地址。 |
| `accessTokenSecret`（凭据） | OneBot 程序的访问令牌，类型 `onebot_access_token`。`reverse` 模式必填，其他模式可选。 |
| `signatureSecret`（凭据） | `http` 模式。OneBot 程序给事件签名用的 HMAC-SHA1 密钥，类型 `onebot_secret`。`http` 模式必填。 |
| `selfId` | 可选。机器人的 QQ 号（5 到 12 位数字）。来自其他账号的连接会被拒绝。 |
| `verifyMuteMode` | `soft`（默认）或 `hard`。入群验证期间怎样限制新成员（见下文）。 |
| `segmentDelayMs` | 0 到 5000，默认 400。长回答分段发送时，每段之间的停顿。 |

每个凭据字段都选择 **新建凭据…**，类型会自动填好。

## 需要登记的地址

这些地址要填在 OneBot 程序里，不是填在 tgseek 里。主机部分请换成 OneBot 程序能访问到 tgseek 后台端口的地址（例如两者在同一个 Docker 网络里时，用容器名）。

- `reverse` 模式，WebSocket：`ws://<主机>:8787/ws/channel/<instanceId>`，访问令牌放在 Authorization 请求头里，或者放在 `access_token` 参数里，这是 OneBot v11 实现的通行做法。如果后台前面有 HTTPS，就用 `wss://`。
- `http` 模式，事件地址：`http://<主机>:8787/webhooks/channel/<instanceId>`，并把签名密钥设置得与 `signatureSecret` 一致。OneBot 程序自己的 HTTP API 地址填到 tgseek 的 `httpApiUrl`。
- `forward` 模式：什么都不用登记，由 tgseek 主动连出去。

这些地址也显示在实例表单的 **入站地址** 里。

## 验证是否正常

1. 实例显示 **运行中**。`reverse` 模式下，OneBot 程序连上来之后才会进入工作状态。
2. 在 QQ 私聊里给机器人发 `/pair XXXX-XXXX`。配对码来自 **通道 → 所有者身份 → 生成配对码**。
3. 在群里，按[快速上手](../getting-started.md)授予 **对话** 权限，然后用 @ 提到机器人。

机器人不出声时，见[问题排查](../troubleshooting.md)。

## 已知限制

- QQ 消息不能编辑，所以回答是分段送达的，没有流式显示。
- QQ 没有按钮。选项会列成 `1.`、`2.` 等，由用户回复数字来选择（可以在群里回复，也可以私下发给机器人）。
- 被禁言的 QQ 成员无法回答验证问题。所以默认（`soft`）不会真的禁言新成员，而是在他们回答之前撤回他们发的其他消息。`hard` 则使用真正的禁言。
- QQ 没有限时封禁：封禁会把成员移出，拒绝他的入群申请，并在封禁期间再次移出。
- 表情回应需要实现方支持（NapCat、LLOneBot 和 Lagrange 支持），其他实现会报错拒绝；这时限流提示会退回为一句简短文字。

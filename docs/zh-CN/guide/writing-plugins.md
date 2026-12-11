# 编写插件

[English](../../guide/writing-plugins.md) | 简体中文

本页带你从零开始，做出一个在你自己的 tgseek 里运行的插件，再把它变成别人也能安装的插件。这是最短的路径；[插件 SDK 指南](../plugin-sdk.md)讲解每一个部分，[参考](../../reference/README.md)列出每一项权限、限制和声明。

## 你需要什么

- 你的电脑上装有 [Bun](https://bun.sh) `1.4` 或更新版本。
- 一个你能访问的 tgseek，版本 `0.6.4` 或更新，用来试运行插件。你不需要它的源代码。

## 创建项目

```bash
bun create tgseek-plugin my-plugin
cd my-plugin
bun install
```

> `create-tgseek-plugin` 和 `@tgseek/sdk` 会在 `v0.6.4` 发布后不久上架 npm。如果 `bun create` 暂时找不到包，[更新日志](../CHANGELOG.md)里 `v0.6.4` 的升级说明写了怎样从源码构建这两个包。

这条命令会问你从哪个模板开始：

| 模板 | 你的插件要做的事情是 |
| --- | --- |
| `tool` | 在被要求时，让机器人做一件新的事情。 |
| `tool-memory-skill` | 为一个会话记住一些东西，并且应该在合适的时候被用到。 |
| `command-event` | 回应一条斜杠命令，或者欢迎新成员。 |
| `observer-llm` | 读取会话，并用模型对它做总结或分类。 |
| `kb-importer` | 把别处的文档带进知识库。 |
| `channel-driver` | 接入一个聊天平台。 |

每个模板都是一个完整的插件，带有测试和自己的 `README.md`。改掉名字，删掉你不需要的部分，并让测试保持通过。

## 开发它

```bash
bun test             # runs the plugin against a mock host, no tgseek needed
bun run typecheck
bun run build        # writes dist/<id>.mjs and dist/plugin.json
```

插件在 `definePlugin` 的 `permissions` 里声明它需要什么。只申请插件真正用到的：管理员在安装前会读这份清单，你每多加一项，就多一件要解释的事。清单没有覆盖的调用，在测试里失败的方式和在 tgseek 里一样。

三条规则能省掉大部分麻烦：

- **不要检查调用者是谁。** 说明一个工具或命令需要哪项权限（`anyOf: ["chat"]`、`["mod"]`）。tgseek 会根据平台自己提供的信息替你检查。
- **不要把密钥放进设置。** 设置里存的是凭据保险箱里一个密钥的*名称*；请求写明这个密钥，由 tgseek 附上它的值。
- **不要假设你在所有地方都生效。** 管理员选择插件在哪些会话里运行。读取消息的插件起初在所有会话里都是关闭的。

## 在 tgseek 里试一试

第一次构建的结果要手动安装：在控制台打开**扩展 → 手动安装**，上传 `dist/plugin.json` 和 `dist/<id>.mjs`，阅读审阅页面，批准，然后打开插件的开关。

之后，让控制台在你保存时接收新的构建：

1. 打开**扩展 → 已安装 → 开发模式**，点**生成令牌**。复制令牌；它只显示一次。
2. 把它放进你的 shell 的 `TGSEEK_DEV_TOKEN` 环境变量。
3. 运行 `bun run dev --url http://127.0.0.1:8787`（你的控制台地址）。

现在每次构建都会在一两秒内替换已安装的插件，并保留它的设置和数据。只有在插件申请的权限与你批准的完全一致时才这样工作。当你修改 `permissions` 或 `risk` 时，手动上传一次构建，重新批准。

开发模式让持有令牌的人可以替换已安装插件的代码。只在你自己的 tgseek 上使用，用完就关掉；只要它开着，控制台就会显示一条横幅。

## 发布它

每次发布都要提高 `src/index.ts` 里的 `version`；在已有的版本号下安装另一份构建，tgseek 会拒绝，除非重新批准。

- **给你自己或团队用。** 把 `dist/` 里的两个文件放到 HTTPS 地址上，或者维护一个列出它们的小 `marketplace.json`，再在**扩展 → 插件市场**里把它的地址添加为市场源。[插件 SDK 指南](../plugin-sdk.md#8-插件市场)介绍了这个索引。
- **放进官方插件市场。** 在 `DejavuMoe/tgseek-plugins` 提交一个 pull request。插件被接受的条件是：它做了 tgseek 本身做不到的事、带有测试，并且附带一个本指南的页面。

## 出问题时

**`bun run build` 拒绝打包。** 插件可以导入 `@tgseek/sdk`、`zod` 和运行时的少数几个纯工具模块（`node:crypto`、`node:url`、…）。它不能导入会读文件、打开套接字或启动进程的包。错误信息会写出是哪个导入。

**上传返回 `APPROVAL_REQUIRED`。** 这次构建申请的权限与已安装的插件不同。在控制台里上传一次并批准。

**上传返回 `DEV_NOT_INSTALLED`。** 开发模式替换插件，但不安装插件。第一次构建要手动安装。

**调用抛出 `PluginPermissionError`。** 插件用到了 `permissions` 没有列出的东西。错误信息会写出要添加哪一项。

**调用抛出 `PluginScopeError`。** 插件在那个会话里没有打开。在测试里传入 `enabledIn`；在 tgseek 里，到**运行情况 → 在哪里生效**里打开它。

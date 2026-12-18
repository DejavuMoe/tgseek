# 用户指南

[English](../../guide/README.md) | 简体中文

写给运行 tgseek 的人。默认你从没见过代码。产品概览和命令参考请看 [README](../../../README.zh-CN.md)。

## 从这里开始

- [快速上手](getting-started.md)：从一个空目录到在群里得到第一个回答。

- [模型、费用与每日预算](models.md)，包括会话模型、备用供应商和如何读懂估算费用。
- [语音、图片与按语义搜索](multimodal.md)：`stt`、`tts`、`image` 和 `embedding` 槽位，语音回复，生成图片和语音的工具，语音价格和向量批量。

## 通道

- [Telegram](channels/telegram.md)：机器人令牌、群隐私模式、长轮询或 webhook。
- [Discord](channels/discord.md)：应用、特权意图、邀请权限。
- [Slack](channels/slack.md)：应用权限范围、Socket Mode 或事件订阅。
- [飞书 / Lark](channels/feishu.md)：应用权限、事件订阅、长连接或 webhook。
- [企业微信](channels/wecom.md)：智能机器人长连接或自建应用。
- [微信（ClawBot）](channels/weixin.md)：扫码绑定，只有私聊。
- [OneBot v11（QQ）](channels/onebot.md)：对接 NapCat、Lagrange.OneBot、LLOneBot 或 go-cqhttp。

## 谁可以对话，以及它能查什么

- [谁可以和机器人对话](access.md)：所有者、每个群的选择、未开放的群里的提示和按钮、继续听还是严格接话、提示语言、流式回答、语音回复、回答进行中收到的新消息。
- [群管理与入群验证](moderation.md)：群规则、验证题库、成员自助操作和宵禁。
- [联网搜索](web-search.md)：SearXNG、Brave、Tavily 或模型自带搜索，谁可以搜索，带来源的回答，读取整个网页。

## 记忆与知识

- [记忆](memory.md)：机器人记得一个会话和每个人的什么、谁能看到、过往工作记录，以及它的成本。
- [知识库](knowledge-base.md)：导入文档、带引用的回答、FAQ 群的严格模式、共享全局文档。
- [学习](learning.md)：机器人怎样从纠正、表情回应和它自己的自动工作中学习、谁能教它什么、可以撤销的学习记录、会自己生成和退役的技能（带脚本文件），以及它的成本。
- [人设与技能](persona-and-skills.md)：会话覆盖、导入技能、运行脚本和回滚版本。

## 自动化与沙盒

- [自动化](automation.md)：会自己醒来的目标、定时任务、后台任务以及重启对它们的影响、沙盒长任务、额度与学习。
- [助手沙盒与工具箱](sandbox.md)：开启沙盒、谁可以使用、已安装工具的共享工具箱、网络与代理、上限、活动记录，以及它保护什么、不保护什么。

## 扩展机器人

- [插件](plugins.md)：安装插件、权限审阅、选择它在哪些会话里运行、斜杠命令、模型额度、建议替换和不再维护的插件。
- [知识同步（`kb-sync`）](kb-sync.md)：让知识库与一个网站、一个 GitHub 仓库或 Notion 页面保持同步。
- [订阅监控（`feed-watch`）](feed-watch.md)：发布 RSS 或 Atom 订阅源的新条目和 GitHub 的新版本。
- [编写插件](writing-plugins.md)：从模板到在你自己的 tgseek 里运行的插件、开发模式、发布。
- [MCP 服务](mcp.md)：选择连接方式、绑定凭据和逐个批准工具。
- [通过 MCP 接入浏览器](browser-through-mcp.md)：把浏览器作为 MCP 服务接入，以及加固后的容器允许什么。

## 日常维护与问题排查

- [凭据保险箱与网络出口](vault-and-proxy.md)：谁可以读取凭据、哪些流量走代理、谁可以直连抓取网页。
- [备份与升级](backup-and-upgrade.md)：备份数据目录、更新容器和插件、恢复备份。
- [问题排查](troubleshooting.md)：机器人不出声、群里成员得不到回答、回答不流式显示、没有联网搜索、模型报错、打不开后台、忘记密码、密钥文件、代理、记忆、知识库、插件、MCP、沙盒和日志。

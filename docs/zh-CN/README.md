# 文档索引

[English](../README.md) | 简体中文

**tgseek** 是一个自托管的个人助理，会从使用中学习和进化；会话和记忆按人、按对话隔离。仓库默认文档语言为**英文**，并同步维护完整的**简体中文（`zh-CN`）**文档。

## 文档总览

| 文档 | 适用对象 | 用途 | 英文默认版本 |
| --- | --- | --- | --- |
| [README.zh-CN.md](../../README.zh-CN.md) | 用户与运维 | 项目概览、核心功能、快速开始、环境变量与运维指南 | [README.md](../../README.md) |
| [AGENTS.md](../../AGENTS.md) | AI 编程 Agent 与贡献者 | 统一工程契约、目录索引、硬性架构不变量、工具链命令与提交流程（`CLAUDE.md` 指向此处） | — |
| [工程规范 (spec.md)](spec.md) | 架构师、开发者与 Agent | 系统架构、安全边界、数据库结构（`v14`）、通道/插件/MCP 契约与 Web 管理 API（`v3.6.0`，对应 tgseek `v0.6.x`） | [Engineering Specification](../spec.md) |
| [路线图与进度 (roadmap.md)](roadmap.md) | 维护者与 Agent | 当前 `v0.6.18` 基线、`v0.6.6` 与 `v0.6.7` 的计划与决策、后续方向和发版清单。已发布的内容见[变更记录](CHANGELOG.md)。 | [Roadmap & Progress](../roadmap.md) |
| [插件 SDK (plugin-sdk.md)](plugin-sdk.md) | 插件开发者与 Agent | 如何编写、构建、安装和测试插件与通道驱动（SDK 2.5.0）：脚手架、权限与审批、API、实用示例，以及插件遵守的安全模型 | [Plugin SDK](../plugin-sdk.md) |
| [参考 (reference/)](../reference/README.md) | 开发者、运维与 Agent | 由代码生成（`pnpm run docs:gen`）：核心工具、运行时设置、插件权限及其限制和错误码、SDK 声明 | —（只有英文） |
| [上线测试清单 (manual-test.md)](manual-test.md) | 运维与 QA | VPS 端到端验收清单（含示例话术与安全门禁验证项） | [Manual Test Checklist](../manual-test.md) |
| [变更记录 (CHANGELOG.md)](CHANGELOG.md) | 用户与发版 | Keep a Changelog 版本历史与升级说明 | [CHANGELOG.md](../../CHANGELOG.md) |

## 用户指南

[用户指南](guide/README.md)写给运维人员：快速上手、每个聊天平台一页、谁可以对话、[模型、费用与每日预算](guide/models.md)、[语音、图片与按语义搜索](guide/multimodal.md)、联网搜索、记忆、知识库与学习、[自动化](guide/automation.md)（目标、定时任务、后台任务）、[助手沙盒与工具箱](guide/sandbox.md)、插件（安装插件、官方功能插件、编写自己的插件）、通过 MCP 接入浏览器，以及问题排查。

- [人设与技能](guide/persona-and-skills.md)和[群管理与入群验证](guide/moderation.md)
- [MCP 服务](guide/mcp.md)和[凭据保险箱与网络出口](guide/vault-and-proxy.md)
- [备份与升级](guide/backup-and-upgrade.md)

## 文档维护约定

1. **单一事实来源**：硬性工程不变量统一维护在 [AGENTS.md](../../AGENTS.md)，架构与接口契约在 [spec.md](spec.md)，里程碑计划与待办在 [roadmap.md](roadmap.md)，避免多处复制粘贴导致漂移。
2. **中英文同步**：凡涉及用户可见能力、环境变量、数据库迁移或安全边界变更，需在同一 PR 中同步更新英文默认文档与 `zh-CN` 中文文档。
3. **CI 约束**：根目录 [CHANGELOG.md](../../CHANGELOG.md) 的 `## [vX.Y.Z]` 标题格式供 `.github/workflows/ci.yml` 自动提取发版说明，根目录 [README.md](../../README.md) 会随二进制一并打入 Release 压缩包，请勿破坏其路径与格式。
4. **每个版本都写配置变更**：中英文变更记录的每个版本段落都要有 `### Configuration Changes` / `### 配置变更`，覆盖 `compose.yaml` 和 `.env.example`：没有改动写「无变更」，有改动把每一行变更放进 `diff` 代码块。`pnpm run release:check` 和打标签时的 CI 会对照上一个标签的 `git diff` 检查。

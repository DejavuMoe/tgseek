# Documentation Hub

English | [简体中文](zh-CN/README.md)

**tgseek** is a self-hosted personal assistant that learns and evolves with use; conversations and memory are isolated per person and per conversation. Repository documentation defaults to **English**, with synchronized **Simplified Chinese (`zh-CN`)** companions.

## Document Map

| Document | Audience | Purpose | Chinese Companion |
| --- | --- | --- | --- |
| [README.md](../README.md) | Users & Operators | Product overview, capabilities, quick start, env vars, and operations | [README.zh-CN.md](../README.zh-CN.md) |
| [AGENTS.md](../AGENTS.md) | AI Coding Agents & Contributors | Canonical engineering contract, repo map, hard invariants, commands, and workflow (`CLAUDE.md` points here) | — |
| [Engineering Specification](spec.md) | Architects, Developers & Agents | Authoritative system architecture, security boundaries, DB schema (`v16`), channel/plugin/MCP contracts and Web Admin API (`v3.6.0`, tgseek `v0.6.x`) | [工程规范](zh-CN/spec.md) |
| [Roadmap & Progress](roadmap.md) | Maintainers & Agents | Current `v0.6.31` baseline, the `v0.6.6` and `v0.6.7` plans and decisions, future work and the release checklist. See the [changelog](../CHANGELOG.md) for shipped changes. | [路线图与进度](zh-CN/roadmap.md) |
| [Plugin SDK](plugin-sdk.md) | Plugin Developers & Agents | How to write, build, install and test plugins and channel drivers (SDK 2.6.0): the scaffold, permissions and approval, the API, a cookbook, and the security model they run under | [插件 SDK](zh-CN/plugin-sdk.md) |
| [Reference](reference/README.md) | Developers, Operators & Agents | Generated from the code (`pnpm run docs:gen`): core tools, runtime settings, plugin permissions with limits and error codes, the SDK declarations | — (English only) |
| [Manual Test Checklist](manual-test.md) | Operators & QA | End-to-end VPS acceptance checklist with exact prompts and expected outcomes | [上线测试清单](zh-CN/manual-test.md) |
| [CHANGELOG.md](../CHANGELOG.md) | Users & CI | Keep a Changelog history and upgrade notes (parsed by `.github/workflows/ci.yml` on tag releases) | [变更记录](zh-CN/CHANGELOG.md) |

## User Guide

The [User Guide](guide/README.md) is for operators: getting started, one page per chat platform, who may talk to the bot, [models, costs and daily budgets](guide/models.md), [voice, images and search by meaning](guide/multimodal.md), web search, memory, the knowledge base and learning, [automation](guide/automation.md) (goals, scheduled jobs, background tasks), the [assistant sandbox and its toolbox](guide/sandbox.md), plugins (installing them, the official feature plugins, writing your own), attaching a browser through MCP, and troubleshooting.

- [Persona and skills](guide/persona-and-skills.md) and [moderation and join verification](guide/moderation.md)
- [MCP servers](guide/mcp.md) and [secrets vault and network egress](guide/vault-and-proxy.md)
- [Backup and upgrade](guide/backup-and-upgrade.md)

## Documentation Maintenance Rules

1. **Single Source of Truth**: Keep engineering invariants in [AGENTS.md](../AGENTS.md), architectural contracts in [spec.md](spec.md), and milestone plans in [roadmap.md](roadmap.md) — avoid duplicating long lists across files.
2. **Bilingual Parity**: Whenever a user-facing feature, environment variable, migration, or architectural boundary changes, update both the English default document and its `zh-CN` counterpart in the same PR.
3. **CI Coupling**: Preserve `## [vX.Y.Z]` headings in [CHANGELOG.md](../CHANGELOG.md) and keep [README.md](../README.md) at the repository root (packaged into release tarballs by `.github/workflows/ci.yml`).
4. **Configuration Changes in Every Release**: Each release section in both changelogs has `### Configuration Changes` / `### 配置变更` for `compose.yaml` and `.env.example`: "No changes", or every changed line in a `diff` block. `pnpm run release:check` and the tag CI job compare it with `git diff` since the previous tag.

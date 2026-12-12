# Documentation Hub

English | [简体中文](zh-CN/README.md)

Welcome to the **tgseek** documentation index. Repository documentation defaults to **English**, with synchronized **Simplified Chinese (`zh-CN`)** companions.

## Document Map

| Document | Audience | Purpose | Chinese Companion |
| --- | --- | --- | --- |
| [README.md](../README.md) | Users & Operators | Product overview, capabilities, quick start, env vars, and operations | [README.zh-CN.md](../README.zh-CN.md) |
| [AGENTS.md](../AGENTS.md) | AI Coding Agents & Contributors | Canonical engineering contract, repo map, hard invariants, commands, and workflow (`CLAUDE.md` points here) | — |
| [Engineering Specification](spec.md) | Architects, Developers & Agents | Authoritative system architecture, security boundaries, DB schema (`v10`), channel/plugin/MCP contracts and Web Admin API (`v3.5.0`, tgseek `v0.6.x`) | [工程规范](zh-CN/spec.md) |
| [Roadmap & Progress](roadmap.md) | Maintainers & Agents | Current `v0.6.5` baseline, the plan for `v0.6.6` with its decisions and open points, what follows it, and the release checklist | [路线图与进度](zh-CN/roadmap.md) |
| [Plugin SDK](plugin-sdk.md) | Plugin Developers & Agents | How to write, build, install and test plugins and channel drivers (SDK 2.2): the scaffold, permissions and approval, the API, a cookbook, and the security model they run under | [插件 SDK](zh-CN/plugin-sdk.md) |
| [Reference](reference/README.md) | Developers, Operators & Agents | Generated from the code (`pnpm run docs:gen`): core tools, runtime settings, plugin permissions with limits and error codes, the SDK declarations | — (English only) |
| [Manual Test Checklist](manual-test.md) | Operators & QA | End-to-end VPS acceptance checklist with exact prompts and expected outcomes | [上线测试清单](zh-CN/manual-test.md) |
| [CHANGELOG.md](../CHANGELOG.md) | Users & CI | Keep a Changelog history and upgrade notes (parsed by `.github/workflows/ci.yml` on tag releases) | [变更记录](zh-CN/CHANGELOG.md) |

## User Guide

The [User Guide](guide/README.md) is for operators: getting started, one page per chat platform, who may talk to the bot, web search, memory, the knowledge base and learning, plugins (installing them, the official feature plugins, writing your own), attaching a browser through MCP, and troubleshooting.

## Documentation Maintenance Rules

1. **Single Source of Truth**: Keep engineering invariants in [AGENTS.md](../AGENTS.md), architectural contracts in [spec.md](spec.md), and milestone state in [roadmap.md](roadmap.md) — avoid duplicating long lists across files.
2. **Bilingual Parity**: Whenever a user-facing feature, environment variable, migration, or architectural boundary changes, update both the English default document and its `zh-CN` counterpart in the same PR.
3. **CI Coupling**: Preserve `## [vX.Y.Z]` headings in [CHANGELOG.md](../CHANGELOG.md) and keep [README.md](../README.md) at the repository root (packaged into release tarballs by `.github/workflows/ci.yml`).
4. **Configuration Changes in Every Release**: Each release section in both changelogs has `### Configuration Changes` / `### 配置变更` for `compose.yaml` and `.env.example`: "No changes", or every changed line in a `diff` block. `pnpm run release:check` and the tag CI job compare it with `git diff` since the previous tag.

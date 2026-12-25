# CLAUDE.md

All engineering rules, repository layout, hard architectural invariants, toolchain commands, and documentation conventions for **tgseek** live in [AGENTS.md](AGENTS.md).

Read [AGENTS.md](AGENTS.md) first before making any changes. Key reminders:

- **Single source of truth**: Follow `AGENTS.md` for architecture constraints (hardened non-root container runtime, 3-dep whitelist, platform-agnostic core, Zero-Trust Prompting, additive SQLite migrations, auto-generated `<DATA_DIR>/.secret_key`, always-on Web Admin with forced setup, read-only Playbook connectors, no unrequested version bumps).
- **No AI co-authors**: Never add `Co-Authored-By:` trailers or `Generated with ...` footers for Claude or any other AI/coding agent in commits, tags, or PRs; keep only real human collaborators. Activate the repo hook with `git config core.hooksPath .githooks` (`.githooks/commit-msg`).
- **Mandatory verification**: Run `pnpm run typecheck` and `pnpm test` before committing; run `pnpm run build` when changing runtime wiring or dependencies.
- **Release notes**: every CHANGELOG release (both languages) lists `compose.yaml` and `.env.example` changes under Configuration Changes / 配置变更, as the exact `diff` lines or "No changes"; check with `pnpm run release:check`.
- **Bilingual docs**: English is the default (`README.md`, `docs/*.md`); keep Simplified Chinese companions (`README.zh-CN.md`, `docs/zh-CN/*.md`) in sync.

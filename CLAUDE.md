# CLAUDE.md

All engineering rules, repository layout, hard architectural invariants, toolchain commands, and documentation conventions for **tgseek** live in [AGENTS.md](AGENTS.md).

Read [AGENTS.md](AGENTS.md) first before making any changes. Key reminders:

- **Single source of truth**: Follow `AGENTS.md` for architecture constraints (Distroless no-shell runtime, 5-dep whitelist, Zero-Trust Prompting, additive SQLite migrations, `.env`-only `SECRET_ENCRYPTION_KEY`, read-only Playbook connectors, no unrequested version bumps).
- **Mandatory verification**: Run `pnpm run typecheck` and `pnpm test` before committing; run `pnpm run build` when changing runtime wiring or dependencies.
- **Release notes**: every CHANGELOG release (both languages) lists `compose.yaml` and `.env.example` changes under Configuration Changes / 配置变更, as the exact `diff` lines or "No changes"; check with `pnpm run release:check`.
- **Bilingual docs**: English is the default (`README.md`, `docs/*.md`); keep Simplified Chinese companions (`README.zh-CN.md`, `docs/zh-CN/*.md`) in sync.

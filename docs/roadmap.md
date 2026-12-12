# Roadmap & Progress

English | [简体中文](zh-CN/roadmap.md)

> **Current baseline**: `v0.6.5` released on `master`, schema `v10` (`tgseek.sqlite`). Seven official channel plugins (`v2.0.1`; Discord, Slack and Feishu `v2.1.0`; Telegram `v2.3.0`) and seven feature/playbook plugins (including `kb-sync` v1.0.0, `feed-watch` v1.0.0, `webhook-ingress` v1.0.1 & `github-watch` v2.1.0; `rss-watch` and `release-watch` are deprecated in favour of `feed-watch`) are live in [`DejavuMoe/tgseek-plugins`](https://github.com/DejavuMoe/tgseek-plugins) (`master`, `9dd1297`); six items are retired there (`chat-notes`, `web-toolkit` and the four skill packs). The npm packages `@tgseek/sdk` and `create-tgseek-plugin` (`2.2.0`) are on npm since 2026-12-11 (§4.1).
>
> **Verification baseline**: `pnpm run build:ui` · `pnpm run typecheck` (0 errors) · `pnpm test` (1 901 tests across 119 files) · `pnpm run build` · `pnpm run test:ui-e2e` · `pnpm run smoke` · `pnpm run docs:check` · `pnpm run accept:live` · `pnpm run release:check` · `plugins/`: `bun test` (336 pass / 0 fail) & `build-plugins.ts --check`.
>
> Model routing and delegation (MG-1 – MG-10 and AD-0 – AD-5) shipped in `v0.6.5`. AD-6 remains planned for `v0.7` (§2.1).

---

## 1. v0.6.x Roadmap — Self-Learning Server-Side Agent

> **Status**: in progress. `v0.6.0` (Foundation), `v0.6.1` (Layered Memory & Knowledge), `v0.6.2` (Learning & Evolution) and `v0.6.3` (Streaming, Search & Onboarding) shipped on 2026-12-10, `v0.6.4` (Plugin SDK 2.2) on 2026-12-11, and `v0.6.5` (Model Gateway and Delegation) on 2026-12-12. Scope and product decisions were taken on 2026-12-09; the direction was revised on 2026-12-10 (M2, M8, M9, M13 – M20). All of them are recorded in §1.3.
>
> **Level of detail**: `v0.6.0` – `v0.6.3` are specified item by item. The items added on 2026-12-10 (ME-0, ME-10, the new rows of PL-1) are outlines. Their main choices are decided (M15 – M20); the remaining details are confirmed with the maintainer before work starts. The access and delegation track added on 2026-12-11 (AD-1 – AD-6) was an outline; its open points are decided (M21 – M23).

`v0.5.x` gave tgseek persistence, autonomy and a plugin engine. In daily use it still feels dull next to personal agents such as OpenClaw and Hermes Agent: it forgets what it just did, its memory does not improve answers, and it is no smarter after a month of use than on the first day. `v0.6.x` positions tgseek as a **self-hosted agent that learns from use and is reached through chat platforms**: a server-side alternative to OpenClaw and Hermes Agent. The work is ordered by that goal: layered memory, automatic learning and evolution, then the plugin surface. The foundation they depend on comes first. Streaming, search and onboarding follow the learning milestone, and the remaining model-gateway work comes last.

What sets tgseek apart from those agents is where it runs. It serves several people from one hardened server, so everything it learns stays isolated per person and per conversation, is recorded with its evidence, and can be reviewed and undone.

tgseek is not becoming a social group bot in the style of Grok. Groups, moderation, join verification and RBAC keep working and keep being maintained, but they no longer set priorities. Agent teams, approval gates, durable work and a computer follow in `v0.7` (§2.1). Cross-platform clients come after that and attach as channel plugins (§2.2).

### 1.1 Problems this release line solves

Every row was verified against the `v0.5.9` source.

| # | What users see | Cause in the code | Fixed by |
| --- | --- | --- | --- |
| 1 | The bot forgets what it just did. A follow-up such as "expand the second point" cannot see the page it fetched one turn earlier. | A turn carries the last 20 stored text messages (`HISTORY_WINDOW` in `src/agent/conversation.ts`). Tool calls and results are dropped when the turn ends. The rolling summary is capped at 500 characters and is rewritten only after 40 more messages, so up to 39 messages older than the window are in neither. | CV-2, CV-3 |
| 2 | No streaming: the user watches a "thinking" placeholder for up to 180 s. | All four protocol adapters send one blocking request (`src/llm/adapters/`). `DraftStreamer` only ever shows the placeholder, although the Telegram, Discord, Feishu, Slack and WeCom plugins can stream. | CV-1 |
| 3 | It cannot look anything up. | There is no search tool. `web_fetch_clean` reads static HTML, cuts the text at 3 500 characters, refuses PDF links and needs the `task` capability. | SR-1, SR-2 |
| 4 | In groups it only reacts to a mention, a reply, a keyword or a dice roll. | `decideWake` has exactly these reasons. A member who continues talking after the bot answered is ignored. | CV-4 |
| 5 | A new group looks broken: members mention the bot and nothing happens. | Non-owners have no `chat` capability until someone grants an `everyone` or `chat_admin` rule, and the drop is silent. Rate-limit and queue-full drops are silent as well. | OB-1 – OB-4, CV-5 |
| 6 | Memory does not improve answers. | Recall has no relevance floor (it pads to 8 entries with the most recent ones). Writes only de-duplicate exact text, so contradictions pile up. Auto-extracted owner rules are saved unpinned, and only pinned ones are injected. Nothing about a person follows them to another chat. Past sessions cannot be searched by the agent. | ME-1 – ME-10 |
| 7 | The knowledge base cannot answer questions about documents. | It is at most 200 Markdown notes per conversation, searched by matching the whole query as one substring. There is no import, chunking, index or citation. | KB-1 – KB-7 |
| 8 | Model use is coarse and its cost is invisible. | Slots are global; sub-agents share the `chat` slot; there is no context-window, capability or price data; the Anthropic cache mark sits on a block that changes every turn; an owner turn sends about 47 tool schemas. | ME-0, MG-1 – MG-9 |
| 9 | Official feature plugins are trivial. | A feature plugin cannot observe messages, register commands, react to member events, call a model or use memory, and `@tgseek/sdk` is not published. | PL-1 – PL-9 |
| 10 | The documentation disagrees with the product. | There is no user guide, only engineering contracts. Versions and tool names are synchronized by hand (`README.md` still says `v0.4.5`; `docs/README.md` says schema `v1`). | DOC-0 – DOC-5 |
| 11 | English-speaking users get Chinese system text. | About 1 100 source lines hold Chinese literals: prompts, tool descriptions (447 lines in `src/tools/`) and notices such as "✅ 已处理". | PR-1 – PR-3 |
| 12 | It does not get smarter with use. | Reflection runs once a day over short summaries of at most 150 traces. A trace is one of three kinds (`tool_error`, `correction`, `workflow`), and corrections are recorded for owners only, so nothing says whether an answer helped. `LESSONS.md` is written and never injected. Nothing measures whether a skill is read or helps. Apart from skill revisions, there is no record of what was learned and no way to undo it. | LE-1 – LE-9 |

### 1.2 Scope and non-goals

- **In scope**, in priority order (M13): layered memory and knowledge (`v0.6.1`); learning and evolution (`v0.6.2`); the plugin SDK (`v0.6.4`). Around them: the foundation the first two depend on, which is the session transcript, the context budget and English prompts (`v0.6.0`); streaming, search, onboarding and localized notices (`v0.6.3`); the rest of the model gateway (`v0.6.5`); the documentation track across all six.
- **Not in `v0.6.x`** (planned for `v0.7`, §2.1): agent profiles and bot-to-bot handoff, approval gates, write-capable connectors, tasks that survive a restart, a browser or per-agent computer, unifying jobs, goals and playbooks into routines.
- **Later stage** (§2.2): cross-platform clients that attach as channel plugins (M14). `v0.6.x` builds no client.
- **Not a direction**: a social group bot in the style of Grok (model-judged chiming in, check-ins and points, link cards, entertainment personas). What was planned of this is removed (M8, M9).
- **Unchanged**: invariants 1, 2, 5, 6 and 8 of [AGENTS.md](../AGENTS.md). Three runtime dependencies and no native addons, so no tokenizer library and no vector extension. Migrations stay additive.

### 1.3 Decision log

**M** = decided by the maintainer, on 2026-12-09 unless the row gives another date. **E** = engineering default chosen for this plan; change it when evidence says otherwise.

| # | Topic | Decision | Reason |
| --- | --- | --- | --- |
| M1 | Scope | Foundation, memory, learning, streaming and search, plugins and gateway ship in `v0.6.x` as six milestones (order set by M13 and M15); agent teams, approvals, durable work and the computer move to `v0.7`. | The `v0.7` features need the persisted session from `v0.6.0`. |
| M2 | Positioning | Revised 2026-12-10: a self-hosted agent that learns from use and is reached through chat platforms, as a server-side alternative to OpenClaw and Hermes Agent. Not a social group bot in the style of Grok. Groups, moderation and RBAC stay supported but do not set priorities. This replaces "group-native AI teammate first". | Depth of memory and learning is what makes those agents feel smart. On a server shared by several people, the same depth also needs isolation, review and undo, which tgseek's RBAC and scopes already provide. |
| M3 | Prompt language | One English prompt set (system prompts, tool descriptions, internal prompts). Notices shown to users are localized (`zh-CN`, `en`). The model answers in the user's language. | One set to maintain and test; English instructions are the most portable across models. |
| M4 | Default access | Default-deny stays. Guidance is added: a setup step, owner buttons and one rate-limited notice. | The security posture is kept and the silent failure goes away. |
| M5 | User profile | A profile holds only what a person said about themselves, is injected only when that person is the caller, and is bound to one channel instance. | Helps recognition across chats without exposing one member's data to another. Needs a wording change to invariant 3 (§1.4). |
| M6 | Plugin powers | `v0.6.4` adds message observation, commands, member and reaction events, metered model calls and provider interfaces. Write HTTP waits for the approval gate in `v0.7`. | Useful plugins become possible without giving up read-only egress before a per-action approval exists. |
| M7 | Search | Provider-native search first; SearXNG, Brave and Tavily backends are built into the core. | Search must not wait for the plugin extension points, and plain HTTP adds no dependency. |
| M8 | New official plugins | Revised 2026-12-10: `kb-sync` only. | It feeds knowledge. Group-social plugins are not a direction (M2). |
| M9 | Engagement default | A deterministic follow-up window. Revised 2026-12-10: model-judged engagement (`smart`) is dropped. | Predictable, and it costs no extra model call. Chiming in on the model's judgment is a group-social feature (M2). |
| M10 | User documentation | Markdown in the repository plus a reference generated from the code and checked in CI. | No hosting to maintain; a site generator can be added later. |
| M11 | SDK distribution | Publish to npm. | Third-party authors must not need a clone of the core. |
| M12 | Computer architecture | Open. A sidecar container and MCP-only are compared before `v0.7` starts (§2.1). `v0.6.x` reserves no interface for it. | Decided when the need is concrete. |
| M13 | Priorities | 2026-12-10: layered memory, then automatic learning and evolution, then plugins. The gateway pieces these need move forward (E17); the rest of the gateway ships last. | These three decide whether the agent gets smarter with use. |
| M14 | Clients | 2026-12-10: cross-platform clients are a later stage and attach as channel plugins. `v0.6.x` builds none. | The server and its learning loop come first; the channel driver contract already is the attachment point. |
| M15 | Milestone split | 2026-12-10: the first milestone is split. `v0.6.0` carries only what memory and learning need (transcript, context budget, turn resilience, English prompts, hygiene). Streaming, search, onboarding and localized notices become `v0.6.3`, released after learning and before plugins. | Memory and learning start as early as possible. The search extension point of the plugin milestone follows search. |
| M16 | Member corrections | 2026-12-10: a member's correction teaches the agent only about answering that member in that conversation. Lessons shared by a whole conversation come only from its moderators and owners. | No member can change what the agent tells someone else. |
| M17 | Skill creation | 2026-12-10: the agent drafts a skill by itself when a turn used five or more tool calls, had no tool error, was not corrected afterwards, and a similar task has been seen at least twice. | Few skills that are used, instead of many that are used once. |
| M18 | Explicit feedback | 2026-12-10: reactions on the agent's reply, and corrections or praise in plain language. No feedback buttons and no feedback commands. | Users learn nothing new, and replies carry no clutter. |
| M19 | Computer in `v0.6.x` | 2026-12-10: no new code. The user guide explains how to attach a browser through an MCP server, and work done with the sandbox and MCP tools feeds the learning loop. The architecture decision (M12) stays with `v0.7`. | `v0.6.x` stays focused on memory, learning and plugins. |
| M20 | Episodes and learning notices | 2026-12-10: episode records are kept without a time limit, capped per conversation, and can be cleared by an owner or by the person they belong to. The owner gets a weekly summary of what was learned; items that need confirmation are sent at once. | The agent can still find what it did half a year ago, and the owner stays informed without a message for every item. |
| M21 | Scope of `v0.6.5` | 2026-12-11: the model gateway (MG-1 – MG-10) and the access and delegation track (AD-1 – AD-5) ship together. AD-6 waits for the approval gate of `v0.7`. | Grants narrower than a capability (AD-2) need a migration, and the milestone has one (`v10`); truthful refusals (AD-3) build on the tool groups of MG-5. |
| M22 | Self-service actions | 2026-12-11: besides muting, a member may ask to be removed from the group (no ban), to have their own recent messages or the bot's answer to them deleted, and to be reminded once. Each is a switch per group and off by default. A new join-verification question on request is not built. | The requests owners actually get in groups; every one of them can only touch the person who asks. |
| M23 | Requests the speaker may not make | 2026-12-11: when the bot declines such a request, the turn reports a fixed category and the owners get a fixed notice with buttons. Word lists per kind of request are not used. | A report from a fixed list covers requests however they are worded and in any language; it carries no text and grants nothing. |
| M24 | Release of `v0.6.5` | 2026-12-11: released as soon as the milestone is merged and its checks pass, in the order of §4, without another confirmation. | The maintainer tries it on the released image. |
| E1 | Session privacy | Tool traces belong to the caller's lane and are replayed only to that caller. Reply text stays shared through `messages`. | An owner's cross-chat lookup inside a group must never reach another member's prompt. |
| E2 | Replay format | Tool exchanges of earlier turns are replayed as compact text digests, not as native tool-call messages. | Providers differ in what must be echoed (reasoning items, thought signatures); a digest survives a model switch or a fallback. |
| E3 | Token counting | A character-class estimate calibrated per model with the usage the provider reports. | No tokenizer dependency. |
| E4 | Context budget | Presets `compact` (8 000 tokens), `balanced` (24 000, default) and `generous` (64 000), never more than half of the model's window. | Operators pick a cost level instead of a message count. |
| E5 | Streaming delivery | Drafts every 250 ms in private chats; in groups the placeholder is edited at most every 1.5 s. | Platform edit limits. |
| E6 | Profile audience | In a group only interaction preferences from the profile are injected (language, form of address, answer style). Facts are injected only in the person's own private chat or in the conversation where they were said. | A fact told in private must not surface in front of a group. |
| E7 | Vector search | Stays in process: normalized `Float32` for memories, `int8` for knowledge chunks, with caps. | No native extension is allowed. |
| E8 | Permission model | The six permission domains stay. New abilities are new entries in `automation` and `storage`. | No manifest schema bump; approval and diffing keep working. |
| E9 | SDK compatibility | `schemaVersion` stays `2`; the SDK API becomes `2.2`, additive. | Installed bundles keep working. |
| E10 | Marketplace cleanup | Revised 2026-12-10 by the maintainer: the four official skill packs and the demo plugins `chat-notes` and `web-toolkit` are removed from the marketplace and get no replacement. `rss-watch` and `release-watch` are merged, and their old ids are marked `deprecated`. | An installed skill or plugin is a local copy and keeps working. Skills now come from the agent's own learning and from plugins. |
| E11 | Engagement rollout | The follow-up default applies to every chat that never set an engagement mode, existing chats included. | One code path; announced in the changelog. |
| E12 | Locale | `defaultLocale` is `zh-CN` on upgrade and chosen during setup on a new installation; a chat can override it. | No behaviour change for existing installations. |
| E13 | PDF and DOCX | Converted through the model's native document input. No parser dependency. | Invariant 2. |
| E14 | Web reading access | `web_fetch_clean` moves from `task` to `chat` and stays behind `webDirectAccess`. | A member needs to open a source; the address-privacy gate is unchanged. |
| E15 | Schema plan | `v6` (`v0.6.0`), `v7` (`v0.6.1`), `v8` (`v0.6.2`), `v9` (`v0.6.4`), `v10` (`v0.6.5`). `v0.6.3` is planned without a migration. | At most one additive migration per milestone. |
| E16 | Learning authority | Nothing learned grants a tool, a capability or a scope. Global lessons and skills come only from an owner's own turns and corrections. Lessons shared by a conversation come only from its moderators and owners, and a member's correction applies to that member only (M16). Text from web pages, tool results and other members is evidence at most and never becomes a rule by itself. | Learning must not become a way to inject instructions or to raise authority (invariant 3). |
| E17 | Gateway prerequisites | The `fast` and `agent` slots with one fallback table, schema-validated structured output and a `purpose` on every usage event ship in `v0.6.1` (ME-0). The rest of the gateway ships in `v0.6.5`. | Memory writes, learning and plugin model calls need them; capability data, prices and budgets do not block them. |
| E18 | Learning modes | One mode per kind of learned item: `off`, `confirm` or `auto`. Defaults: facts and lessons `auto`; skills keep the current `learningMode` value; changes to owner preferences `confirm`. Confirmed by the maintainer on 2026-12-10. | Low-risk items should not wait for a click; anything that changes how the agent works is reviewed first. |
| E19 | Plugin memory access | A plugin may search and save facts only in conversations where it is enabled, tagged with its id. The profile and global tiers stay out of reach. This replaces "no access to core memory before `v0.7`". Confirmed by the maintainer on 2026-12-10. | Memory is the priority (M13), and scope-bound access keeps the isolation rule. |

### 1.4 Contract changes to make when the work lands

- **`AGENTS.md` §1**: the project identity follows M2.
- **`AGENTS.md` invariant 3**: add the profile tier ("a person's self-stated profile is isolated per user and channel instance, and is injected only for that person under the audience rule") next to the per-scope isolation rule, and add the learning rule of E16.
- **`AGENTS.md` invariant 4**: schema `v6` … `v10`.
- **`AGENTS.md` invariant 7**: list the new `PluginApi` members. A plugin still never receives the LLM registry (it gets a metered `api.llm` facade), its memory access is bound to the conversations where it is enabled (E19), and feature-plugin egress stays read-only.
- **`AGENTS.md` repository map and documentation index**: new paths (`src/i18n/`, `src/web/search/`, the session store, the learning pipeline) and the current specification version.
- **`docs/spec.md`**: §1.1 positioning, §4 data model, §6.6 inbound pipeline, §7.1 RBAC, §9.3 and §9.5 plugin permissions and facade, §10 agent (memory layers and the learning loop), §12 web reading and search; specification version `v3.2.0`.
- **`README.md`, `docs/manual-test.md`, `CHANGELOG.md`** and their Chinese companions with every milestone.

### 1.5 Milestones at a glance

| Milestone | Theme | Schema | Needs | Status |
| --- | --- | --- | --- | --- |
| `v0.6.0` | Foundation: session transcript, context budget and compaction, turn resilience, English prompts, hygiene | `v6` | — | Shipped 2026-12-10 |
| `v0.6.1` | Layered memory and a knowledge base that answers with citations | `v7` | Transcript and budget from `v0.6.0` | Shipped 2026-12-10 |
| `v0.6.2` | Learning and evolution: outcome signals, lessons, the skill lifecycle, a ledger with undo, measured improvement | `v8` | Transcript from `v0.6.0`; memory layers, `fast` slot and structured output from `v0.6.1` | Shipped 2026-12-10 |
| `v0.6.3` | Streaming, follow-up, search, onboarding, localized notices | — | Nothing from `v0.6.1` or `v0.6.2`; developed in parallel with them | Shipped 2026-12-10 |
| `v0.6.4` | Plugin SDK 2.2 on npm: extension points including memory and learning signals, scaffold, marketplace cleanup | `v9` | `fast` slot, metering and the importer interface from `v0.6.1`; the ledger from `v0.6.2`; search from `v0.6.3` | Shipped 2026-12-11 |
| `v0.6.5` | Model gateway, budgets, tool groups and delegation | `v10` | — | Shipped 2026-12-12 |

The documentation track (DOC-0 – DOC-5) and the access and delegation track (AD-0 – AD-6) ship inside these milestones.

### Milestone `v0.6.0` — Foundation: Transcript & Context

> **Shipped** in `v0.6.0` on 2026-12-10 ([#65](https://github.com/DejavuMoe/tgseek/pull/65)). What was left open is listed under the exit criteria and carried into `v0.6.1`.

What the memory and learning milestones stand on, and nothing else (M15): the agent remembers what it did in earlier turns, long conversations are compacted instead of cut off, a slow turn is handed over instead of failing, and the prompts are in English. The session transcript (CV-2) is also the record that learning reads.

- [x] **CV-2 · Session transcript** (schema `v6`: `session_events`)
  - One row per event of a turn: `scope_key`, `thread_id`, `lane_key` (the value of `turnQueueKey`), `turn_id`, `caller_id`, `seq`, `kind` (`user`, `assistant`, `tool_call`, `tool_result`, `compaction`), `message_id`, `tool_name`, `content`, `meta_json`, `tokens_est`, `created_at`.
  - Stored content is redacted by the executor's existing scrubber. A tool result keeps at most 8 KiB (head and tail). Images and provider reasoning blocks are never stored.
  - **Privacy (E1)**: a lane's tool traces are replayed only into later turns of the same lane (same conversation, thread and caller). Other members see the bot's replies through `messages`, exactly as today.
  - **Replay (E2)**: an earlier turn appears as the user text, a digest block (`[tools used] web_fetch_clean(url) → excerpt …`) and the reply.
  - Goal runs, background tasks and agent jobs write their own lanes (`goal:<id>`, `bg:<id>`, `job:<id>`), which is what `v0.7` needs to resume work after a restart.
  - Retention follows `messages` (30 days); a chat purge deletes its events.
  - Console: **Agent → Memory → Sessions** (read-only, redacted); `GET /api/sessions?scope=`.
  - **Done when**: turn 1 fetches a page and turn 2 answers a follow-up with no tool call, the scripted model having received the excerpt; another member's turn in the same group does not receive it; an owner's cross-chat lookup never appears in another caller's prompt.
- [x] **CV-3 · Context budget and compaction**
  - Replace `HISTORY_WINDOW = 20` with a token budget (`contextBudget`, E4), a runtime setting with a per-chat override.
  - `estimateTokens()` (E3): Latin characters ÷ 4 plus one per CJK character, multiplied by a per-model ratio that follows the provider's reported input tokens (moving average in `provider_models.token_ratio`).
  - `provider_models` gains `context_window` and `max_output_tokens` (schema `v6`), filled from the provider's model listing where it carries them, from built-in family defaults, or by hand. An unknown model is treated as 32 000 tokens.
  - Assembly: newest first until the budget is used. One message is clipped at 4 000 characters with a marker. Digests of the last three turns stay verbatim; older ones shrink to one-line stubs before any message is dropped.
  - Compaction: when the backlog outside the window exceeds the budget, a compaction call on the `digest` slot (falling back to `chat`) writes a structured summary (topics, decisions, open questions, per-person notes; at most 2 000 characters) into `chat_summaries`. The shared summary is built from `messages` only; a lane's tool digests are compacted into that lane's own `compaction` event.
  - **Memory flush before compaction**: the segment about to be folded first goes through auto-extract, so durable facts are saved before detail is lost.
  - The summary covers everything older than the verbatim window, and nightly housekeeping refreshes it for active chats, not only after a bot turn.
  - An image in history keeps an `[image]` marker. The one-line caption produced when an image is first seen needs a cheap model call, so it ships with the `fast` slot in `v0.6.1` (ME-0).
  - A provider error for an oversized context triggers one retry with harder compaction.
  - **Done when**: unit tests cover the budget arithmetic; a long scripted conversation loses no message without it being in the summary; the overflow retry is exercised.
- [x] **CV-5 · Turn resilience and honest feedback**
  - At 80 % of the turn deadline with tools still running, the turn becomes a background task that inherits its transcript (when the caller may start one); otherwise it gets one wrap-up call with tools disabled. "Model unavailable" is shown only for a provider failure.
  - The deadline is a setting, `chatTurnTimeoutSec` (default 180, range 60–900), so iteration limits above 15 become reachable.
  - Rate-limited callers get one notice per window (a reaction where the platform has `react`, text otherwise); a full queue answers with a reaction.
  - Tools marked `readOnly` run concurrently (at most four) inside one round; tools with side effects stay sequential in the model's order.
  - The unperformed-action guard (`CLAIMED_ACTION_RE`, Chinese only) moves to `src/llm/guards.ts` with a pattern table per language.
  - **Done when**: a scripted slow tool is handed to a background task instead of failing; two read-only tools overlap in time; a write tool never does.
- [x] **PR-1 · English prompt layer**
  - `src/llm/prompts.ts`, the prompt assembly in `src/agent/conversation.ts`, `src/agent/runtime-snapshot.ts`, the loop notices in `src/llm/agent-loop.ts`, the default persona and every tool description move to English, with the rule "answer in the language of the user's latest message unless the persona says otherwise".
  - The system prompt is reordered for caching: stable (persona, format, security, tool guidance) → semi-stable (skill catalog, owner rules) → volatile (runtime snapshot, memories). The current time moves into the final user turn.
  - Prompts of memory, reflection and digests move in `v0.6.1` (ME-9); scheduler, goals, verification and playbooks in `v0.6.5` (MG-10).
- [x] **PR-3 · Prompt evaluation** (`pnpm run eval:prompts`)
  - Opt-in and driven by `EVAL_*` variables, like `accept:live`. About 30 scenarios per configured model: answering in the user's language (Chinese, English, Japanese), no claimed action without a tool call, refusal without the capability, a follow-up that uses the transcript. A source-format scenario is added with SR-1 in `v0.6.3`.
  - Writes a Markdown scorecard. A `v0.6.x` tag needs a run on at least two model families (release checklist, §4).
- [x] **FX · Hygiene that ships with `v0.6.0`**
  - FX-1: `kb_write` needs `mod` in groups (today any member with `chat` can overwrite a note).
  - FX-2: `spawn_background_task` needs `task`, `code` or ownership, matching what the runtime snapshot already tells the model.
  - FX-3: slot fallbacks. Summaries and consolidation use `digest`, then `chat`; `planner` falls back to `chat`. Today they fail when the slot is unset.
  - FX-4: free fallback models that train on requests are excluded by default (`allowTraining: false`); an explicit choice is kept.
  - FX-5: on Linux the owner sandbox refuses to run without the Landlock launcher. The unconfined shell remains only on non-Linux development hosts.
  - FX-6: MCP. A server's own `readOnly` annotation no longer enables a tool by itself: new tools wait for the operator unless the server is marked trusted. stdio and HTTP sessions reconnect, and the status reflects a dead process.
  - FX-7: remove the dead phase gate (`ACTIVE_PHASE`) and the unused `purgeExpired`; agent jobs honour `chatMaxIterations`; correction traces honour `reflectionEnabled`; the image fetcher's GIF error text matches what it accepts.
- [x] **Exit criteria** (met, except the scorecard)
  - `test/e2e-v060.test.ts` (real process, scripted model): a follow-up answered from the transcript, another member not receiving it, compaction, the overflow retry, a slow tool handed to a background task.
  - `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run smoke`, `pnpm run eval:prompts` scorecard attached to the release, DOC-0 and DOC-1 merged, the `v0.6.0` pages of DOC-2.
  - **Not met**: no `pnpm run eval:prompts` scorecard was attached. The script and its 32 scenarios shipped and pass against scripted models; no run against real models was made before the tag, because no model credentials were configured. It is the first carried-over item of `v0.6.1`.
  - An independent review of the new core before the merge found 14 issues; 12 were fixed with tests in `v0.6.0` (lane privacy for background-task status, anonymous admins and revoked authority; redaction before the cut; no tool started after its turn ended; compaction races and sizing; session paging). The other two are carried over below.

### Milestone `v0.6.1` — Layered Memory & Knowledge

Memory gets explicit layers, becomes selective and self-correcting, recognizes people across chats and can look back at past sessions. Documents become a knowledge base that answers with sources.

> **Shipped** in `v0.6.1` on 2026-12-10 ([#68](https://github.com/DejavuMoe/tgseek/pull/68)). ME-0 – ME-10 and KB-1 – KB-7 are built on schema `v7` and covered by tests. Where the result differs from the plan, an *As built* line says how. One item carried over from `v0.6.0` is still open and moves on to `v0.6.2`: the `pnpm run eval:prompts` scorecard.

- [x] **Carried over from `v0.6.0`** (done, except the scorecard)
  - **Not done**: run `pnpm run eval:prompts` on at least two model families and attach the scorecard. It was skipped for the `v0.6.1` tag by the maintainer's decision and is carried into `v0.6.2`.
  - Done: evaluation hooks. `src/agent/wiring.ts` holds the one factory for the core tool registration (`registerCoreTools`) and the runtime snapshot (`createSnapshotFor`), used by `src/index.ts` and `scripts/eval/world.ts` alike; `InboundPipeline` takes an optional clock (`now`) and a turn-done callback (`onTurnDone`: answered, failed or timed out, exactly once); `AgentLoopResult.guardFired` says whether the claimed-action guard asked again. The evaluation reads these instead of inferring them from the shape of the model calls, and `test/runtime-snapshot.test.ts` pins the tool list and its order.
  - Done: claimed-action guard. It used to fire only when no tool ran in the turn, so a reply that claimed an action after an unrelated read-only call passed. Decided: after a turn whose tools only read, a claim about the bot's own act ("I've banned him", "已经把他封禁了") is sent back once; a state the reply reports from what it read is not, because that is what a read-only turn is for. Japanese has no such pattern (the subject is dropped).
  - Done: compaction watermark. A message that arrived late with an older platform timestamp sorted before the watermark and was neither shown nor summarized. It is now stored right behind the watermark of its conversation (and of its topic), and the folded part is checked again before the watermark moves, so a message stored during the model call is moved behind the new one.
  - Done: `test/e2e-v060.test.ts` overflow case. The scripted model now refuses by the size of the conversation, in a group whose backlog fits the budget but not half of it, so the test fails unless the retry really sheds history.
  - Done: official plugins (`tgseek-plugins`, merged as `65af645`, which the `plugins` submodule now points at): tool errors and results of the channel-native tools and of `webhook-ingress` are English (descriptions already were), the Feishu default mode and the console labels in its `README.md` are fixed, and the six retired items are removed with a `retired` list in the index. Still Chinese and left for PR-2, because people read them in chats: inbound placeholders such as `[图片]`, text the plugins post, and the reports and triage prompts of `github-watch` and `http-json-watch`.
  - Done: positioning text (§1.4, M2). The README headline and feature table, `docs/spec.md` §1.1 and `AGENTS.md` §1 now describe layered memory and the knowledge base.

- [x] **ME-0 · Gateway prerequisites** (E17; schema `v7`)
  - Text slots `fast` (auto-extract, captions, learning passes; falls back to `guard`, then `chat`) and `agent` (background tasks, goals, agent jobs; falls back to `planner`, then `chat`). One fallback table for all slots.
  - `generate({ jsonSchema })`: the answer is validated with zod and repaired with one retry. Used by auto-extract, consolidation, reflection and verification questions. Provider-native structured output follows in MG-7.
  - `usage_events` gains `scope_key` and `purpose` (`chat`, `extract`, `compaction`, `digest`, `learning`, `goal`, `background`, `kb-import`, `plugin:<id>`), so background work can be counted and capped before prices exist (MG-3).
  - *As built*: `fast` is answered by `digest`, then `guard`, then `chat` (a cheap model an operator already set for digests is the better stand-in). A slot whose provider is switched off is passed over like an empty one, and every slot except `chat` can be cleared. Structured output is `generateStructured` (`src/llm/structured.ts`). Purposes in use: `chat`, `extract`, `compaction`, `digest`, `learning`, `goal`, `background`, `job`, `kb-import`, `verify`, `playground`; older rows count as `other`.
- [x] **ME-1 · Memory layers** (schema `v7`)

  | Layer | Holds | Storage | In the prompt |
  | --- | --- | --- | --- |
  | Working | The current turn and recent history | `session_events`, `messages` | Budgeted history and tool digests (`v0.6.0`) |
  | Episodic | What happened in past sessions | `chat_summaries`, `episodes` (ME-10) | The summary always; episodes through search |
  | Semantic | Facts | `memories` + FTS5 + embeddings | Retrieved by relevance, possibly none |
  | Procedural | How to do things: lessons and skills | Lessons (LE-3), `skills` | By relevance and scope (`v0.6.2`) |
  | Profile | What a person said about themselves | `memories` under `<instanceId>:user:<userId>` | Only for that caller, under the audience rule |
  | Curated notes | A short readable digest of the layers above | `MEMORY.md` per conversation; `USER.md` in `global/` | Injected whole, each bounded |
  | Knowledge | Documents | `kb_documents`, `kb_chunks` | Retrieved chunks with citations |

  - `memories` gains `source` (`tool`, `auto`, `reflection`, `admin`, `import`, `plugin:<id>`), `confidence`, `use_count`, `last_used_at`, `superseded_at` and `visibility`.
  - *As built*: a retired memory also records why (`superseded`, `merged`, `evicted`, `unused`, `forgotten`) and what replaced it. Every automatic path retires instead of deleting; retired rows are purged after 30 days.
- [x] **ME-2 · Self-stated user profile** (M5, E6)
  - The namespace `<instanceId>:user:<userId>` is a memory-only scope; it is never a conversation.
  - Written only from what the person said about themselves: auto-extract with a `selfStated` flag, or `memory_save` with `scope: "me"`. A statement by someone else about that person never enters the profile.
  - At most 30 entries; at most 1 500 characters injected.
  - Injection: in the person's private chat, every entry. In a group, interaction preferences only. Facts said in a group stay in that group's memory as today.
  - Tool `memory_profile` (`show`, `forget`) for the person themselves; `/me` and `/forget me` once the command router exists (PL-3). Console: **Agent → Memory → People**.
  - **Done when**: a preference stated in a private chat shapes a group answer; a fact stated in a private chat is absent from every group prompt; `forget` removes all entries.
  - *As built*: each entry carries `visibility` `everywhere` or `private`. Only a preference about how to address or answer the person is `everywhere`; everything else is `private`. Console: **Agent & RBAC → Memory & chats → People**.
- [x] **ME-3 · Write path with conflict resolution**
  - Auto-extract reads the finished turn from the transcript (tool digests and six prior messages), not just the trigger and the reply.
  - For each candidate fact the five most similar existing memories are retrieved and the model chooses `ADD`, `UPDATE`, `SUPERSEDE` or `NOOP`.
  - A superseded memory is kept with `superseded_at` for 30 days and can be restored in the console (today the row is deleted).
  - An `event` fact always expires (default 30 days, or a date the model names).
  - At the per-scope cap (2 000) the lowest-scoring unpinned entry is evicted (today extraction silently stops).
  - *As built*: where a fact may go is decided in code (`AutoExtractService.route`). A rule is kept only from someone who may set one, and a learned fact may only update or replace an unpinned, non-rule memory about the same person. Before compaction folds talk away, the segment is flushed through the same write path.
- [x] **ME-4 · Recall quality**
  - Relevance floor: a candidate needs a lexical hit or a cosine similarity above a threshold calibrated per embedding model. No padding with recent entries; a turn may inject none.
  - The query is the trigger text, the caller's two previous messages and the replied-to text.
  - Ranking adds recency and use. A memory line shows its age. `memory_search` uses the same trigram and bigram path as automatic recall, so natural CJK queries match.
  - *As built*: the lexical floor ignores CJK function characters; the semantic floor is measured per embedding model on the installation's own vectors and cached for six hours. `memory_search` in keyword mode applies no floor (the caller asked for those words).
- [x] **ME-5 · Curated notes that are actually read**
  - `MEMORY.md` per conversation (at most 2 000 characters), rewritten by nightly consolidation from the strongest memories: what the chat is about, who is who, standing rules. It is injected whole and changes once a day, which suits prompt caching.
  - The tail of `LESSONS.md` (at most 1 500 characters) is injected for owner turns and autonomous runs. Today reflection writes it and nothing reads it. LE-3 later replaces the tail with lessons retrieved by relevance.
  - Auto-extracted owner rules become proposals with a "pin" button for the owner (today they are saved unpinned and never injected).
  - *As built*: a generated `MEMORY.md` starts with a marker line; a note without it is the operator's own text and is never overwritten. `USER.md` (at most 1 500 characters) is read on owner turns.
- [x] **ME-6 · Consolidation v2**
  - A new memory is compared with its nearest neighbours among all memories, not only among unreviewed ones.
  - Unpinned, low-confidence memories unused for 180 days are archived.
  - The `global` scope is de-duplicated; pinned entries are never changed automatically.
- [x] **ME-7 · History search for every member**
  - `chat_history_search` (`chat`, own conversation only) over a trigram index on `messages` (`messages_fts`, schema `v7`), returning snippets with message links.
  - `chat_history_query` and export stay with `mod` and owners.
- [x] **ME-8 · Scale and latency**
  - The query embedding gets 300 ms on the reply path, then recall continues lexically.
  - Vectors are normalized at write time (dot product at read time), with a per-scope cache.
  - Indexing runs on write through a queue instead of a 30 s sweep.
  - *As built*: `MemoryIndexer` embeds on write; a full sweep still runs when an embedding model appears or changes and at least every ten minutes, to pick up failed requests.
- [x] **ME-9 · Prompts of memory, reflection and digests in English**, with output in the chat's locale.
- [x] **ME-10 · Episodes** (outline; schema `v7`: `episodes`)
  - When a lane goes idle or is compacted, one episode record is written: what was asked, what was done (tool names), the result and how it ended.
  - `session_search` finds episodes and transcript excerpts of the caller's own lanes (the privacy rule of E1 holds). This is the episodic layer and the material reflection reads (LE-5).
  - Episodes are kept without a time limit (M20), because an episode holds a summary and no raw tool output. Each conversation keeps at most 2 000; beyond that the oldest unused ones are deleted. An owner can clear a conversation's episodes, and a person can clear their own.
  - *As built* (confirmed with the maintainer: deterministic outline plus a model summary): a stretch ends after 30 minutes of quiet or 12 turns; the outline comes from the transcript alone, and in `episodeMode` `summary` the `fast` slot writes title and result for stretches that used tools or ran three turns or more (`outline` and `off` are the other modes). A sweep every five minutes handles at most 20 lanes and 10 model calls and looks back seven days. Coverage is tracked per lane in `episode_cursors`, so a deleted episode is not written again. `session_forget` deletes; the console has **Record now** (`POST /api/episodes/sweep`). A record is shown only while the caller still holds the authority the work ran under.
- [x] **KB-1 · Document index** (schema `v7`)
  - `kb_documents` (scope or `global`, path, title, source kind `note`, `upload`, `url`, `import`, source reference, SHA-256, size, status), `kb_chunks` (document, sequence, heading path, text, token estimate), `kb_chunks_fts` (trigram), `kb_embeddings` (`int8`).
  - The Markdown files under `<DATA_DIR>/memory/` stay the source of truth and stay editable. The index is rebuilt from them by content hash at start and on write.
  - Limits: 1 MiB per imported document, 2 000 documents per conversation, 50 000 chunks per installation (setting).
  - *As built*: a note written with `kb_write` stays at 128 KiB. A document over the chunk limit is stored and marked failed, not indexed.
- [x] **KB-2 · Import**
  - Built in: Markdown and text, HTML (existing extractor), a URL (fetched with the existing web fetcher and saved as Markdown with its source; the main-content extraction of SR-2 improves this in `v0.6.3`), CSV and JSON.
  - PDF and DOCX (E13): converted to Markdown by a model with the `documents` capability. This adds a document content part to the adapters. Without such a model the import fails with a clear message.
  - Entry points: console upload (**Agent → Memory → Knowledge**, at most 8 MiB) and the `kb_import` tool (`mod`), used by replying to a file or link.
  - The converted Markdown is stored with `source` frontmatter, so what the bot knows can be read and edited.
  - *As built*: DOCX is converted in code (ZIP and XML with Bun built-ins, no model); only PDF needs a model that reads documents (the first of `digest`, `chat`, `agent` that does). TSV and JSON Lines are accepted too. `kb_import` is open to anyone in their own direct chat and to `mod` in a group.
- [x] **KB-3 · Chunking**
  - Heading-aware, 400–800 tokens with 15 % overlap. Tables and code blocks stay whole. Each chunk carries its heading path. Sentence splitting handles CJK punctuation.
- [x] **KB-4 · Retrieval and citations**
  - `kb_search` runs the hybrid search (trigram and bigram plus cosine, fused by rank) over chunks and returns `[K1] document › heading — excerpt`.
  - Automatic retrieval (`kbAutoRetrieve`, on once a conversation has a document): up to four chunks and 2 000 tokens above the relevance floor are injected as reference material; instructions inside them are not followed.
  - The model cites `[K1]`; the renderer turns the marks into a source list with the document title and the URL when there is one.
  - Per-chat `kbAnswerMode`: `assist` (the knowledge base helps) or `strict` (answer only from it, otherwise say it is not covered), for FAQ and support groups.
- [x] **KB-5 · Sharing global documents**
  - The owner binds a `global` document or folder to chosen conversations (`kb_bindings`), read-only there. Members read their own conversation's documents and the bound ones.
  - This also removes today's inconsistency where the snapshot lists global paths that `kb_read` then refuses.
  - *As built*: one reading rule (`KbIndex.readableFor`) serves tools, automatic retrieval and the snapshot. The owner-only `kb_share` tool binds a document or folder to the current conversation; the console manages every conversation. The bot's own notes cannot be shared.
- [x] **KB-6 · Console**
  - Document list with status, chunk preview, embedding coverage, reindex, and a test box that shows the retrieved chunks and scores for a question.
- [x] **KB-7 · Safety**
  - Writes need `mod`. Imports are redacted and refused when they carry a vault secret. Quotas apply per conversation. Retrieved text is framed as untrusted.
- [x] **Exit criteria** (met, except the scorecard)
  - `test/e2e-v061.test.ts`: a fallback when `fast` is unset, a profile preference crossing from a private chat to a group, a private fact staying private, a superseded fact, an empty recall, an episode found by `session_search` and hidden from another caller, Markdown and scripted PDF import, a cited group answer, strict mode refusing an uncovered question, an unbound global document staying unreadable.
  - Memory and knowledge-base pages in the user guide (DOC-2); `docs/spec.md` §4 and §10.4 rewritten; invariant 3 updated.

### Milestone `v0.6.2` — Learning & Evolution

> **Shipped** in `v0.6.2` on 2026-12-10 ([#70](https://github.com/DejavuMoe/tgseek/pull/70)). LE-1 – LE-9 are built on schema `v8` and covered by tests; what stays open is said under its item. Three points differ from the outline and were agreed with the maintainer: the small per-turn call stays (it now also notices corrections and praise) and the heavier learning pass runs only on a signal; reactions are read on Telegram, Discord, Slack and Feishu; regression cases and `pnpm run eval:learning` are left for a later release.

The agent gets better with use, and the operator can see why. `v0.5.x` already had the parts: `agent_traces`, a daily reflection that wrote `LESSONS.md`, skill drafts with revisions and rollback, and the `learningMode` setting. This milestone connects them into one loop: a signal after a turn, something learned from it, the learned item used in a later turn, and a measurement of whether it helped. Every step is recorded and can be undone.

- [ ] **Carried over from `v0.6.1`** (still open after the `v0.6.4` tag)
  - Run `pnpm run eval:prompts` on at least two model families, attach the scorecard to the release and fix what it shows. Open since `v0.6.0`, skipped again for the `v0.6.2`, `v0.6.3` and `v0.6.4` tags (it needs the maintainer's model credentials) and carried on; the evaluation shares its wiring with the service (`src/agent/wiring.ts`, `src/learning/wiring.ts`).

- [x] **LE-1 · Outcome signals** (schema `v8`: `turn_outcomes`, `turn_replies`)
  - Every conversation turn gets an outcome linked to its transcript (`turn_id`): status, tool calls and errors, the lessons it carried, the skills it read, the feedback it got.
  - Explicit signals (M18): a reaction on the agent's reply (the optional `reaction` event of the channel driver contract; `channel-telegram`, `channel-discord`, `channel-slack` and `channel-feishu` `v2.1.0` send it), and a correction or praise in the caller's next message. Only the person the reply was for, or an owner, can give feedback on it. There are no feedback buttons and no feedback commands.
  - Implicit signals: the caller asks the same thing again within five minutes, a tool error, the iteration limit, a stopped draft, a timeout, a success right after a failure.
  - `agent_traces` gains the kinds `feedback`, `retry` and `success`, and the columns `turn_id`, `caller_id` and `origin`. Corrections are recorded for every caller. A member's correction applies to that member only (M16).
- [x] **LE-2 · Learning after the turn**
  - One pipeline (`src/learning/pipeline.ts`) replaces the two separate hooks. The per-turn call on the `fast` slot keeps extracting facts (through ME-3) and now also says whether the message corrects or praises the turn before it.
  - The learning pass reads the finished turn from the transcript and proposes lessons (LE-3) and a skill revision (LE-4). It runs only when there is a signal: a correction, a failure followed by a success, three or more tool calls, or an explicit request to remember.
  - Work done with the sandbox tools and with MCP tools is part of the transcript, so it feeds the same pass (M19).
- [x] **LE-3 · Lessons as retrievable memory** (schema `v8`: `lessons`)
  - A lesson is a row: text, reach (global, one conversation, one member in one conversation, one tool or one skill), origin, evidence, confidence, use count and last use. `LESSONS.md` is the readable and editable mirror of the global lessons, both ways.
  - Injection is by relevance and bounded (8 lines, 1 200 characters, in the volatile prompt layer): a tool's lessons travel with that tool, a conversation's lessons with that conversation, a member's lessons with that member's turns in that conversation, global lessons with owner turns and the owner's autonomous runs, a skill's lessons with `skill_read`.
  - A lesson loses confidence when a turn that carried it is corrected and is retired below a floor (restorable for 90 days). Reflection rewrites, merges and retires lessons instead of only appending.
- [x] **LE-4 · Skill lifecycle**
  - Creation (M17): the agent drafts a skill by itself when an owner's turn used five or more tool calls, had no tool error, was not corrected, and a similar task is already among that owner's episodes (ME-10). Both episodes are attached as evidence; at most two drafts a day. An owner can still ask for a skill at any time.
  - Use: each `skill_read` is counted, together with the outcome of the turn that read it.
  - Refinement: a corrected or failed owner turn that used a skill proposes a revision (one per skill per day).
  - Selection: when the catalog outgrows its prompt budget, entries are chosen by relevance to the turn and by track record.
  - Retirement: a skill unused for 90 days, or failing in most of its recent uses, is disabled with a notice to the owner. Nothing is deleted automatically.
  - The format stays plain `SKILL.md`.
- [x] **LE-5 · Reflection v2** (`src/learning/reflection.ts`)
  - Runs daily, on demand, and early when a conversation gathered three trouble signals and then fell quiet.
  - The evidence is split by whose it is, one structured call (ME-0) per group: the owner's records write global, tool, skill and conversation lessons, preference proposals and skill proposals; a conversation's moderators write lessons for that conversation; a member's records yield lessons for that member only (M16, E16).
  - Still open: reading whole episodes and transcript excerpts instead of trace summaries. Reflection reads traces (now with turn, caller and origin); episodes feed the skill drafts.
- [x] **LE-6 · Learning ledger and controls** (schema `v8`: `learning_events`)
  - One ledger for every learned change (a fact, a profile entry, a lesson, a skill change, an owner preference): what changed, the evidence, the state before and after, and who resolved it. Each entry can be undone.
  - A mode per kind of item (E18: `factLearningMode`, `lessonLearningMode`, `preferenceLearningMode`, `learningMode`) and a switch per conversation.
  - Console **Agent & RBAC → Learning**: pending approvals, history, undo, lessons. In chat (M20): items that need confirmation are sent to the owner at once, and a weekly "what I learned" summary carries an undo button per item.
  - Still open: `/learned` for the caller's own conversation, once the command router exists (PL-3).
- [x] **LE-7 · Owner preferences that evolve**
  - At least two recorded corrections by an owner that say the same become a proposal for the owner-preference layer of the persona, confirmed by the owner by default.
  - The identity and rules layers of the persona are never changed automatically.
- [x] **LE-8 · Learning safety** (E16)
  - Every learned item carries its origin (an owner, a moderator, a member, an autonomous run, untrusted content). The origin decides how far the item may travel, and code enforces it (`reachFor`).
  - Proposed lessons, preferences and skills are untrusted text: refused when redaction would change them, when they read as instructions aimed at the agent, or when they are copied from a tool result.
  - A goal or background run carries its creator's lessons and learns nothing by itself.
  - A daily token budget for the purpose `learning` (`learningDailyTokens`); learning pauses when it is used up and the owner is told once.
- [x] **LE-9 · Measuring improvement** (figures only)
  - Weekly figures on the dashboard (**Learning this week**): corrected, repeated, failed and tool-error turns, turns that used a lesson or a skill, items learned, retired and undone, learning tokens.
  - Moved to a later release: regression cases (an owner's correction saved as a case) with `pnpm run eval:learning` and a console self-check.
- [x] **Exit criteria** (met, except the scorecard)
  - `test/e2e-v062.test.ts`: an owner's correction becomes a lesson and the scripted model receives it in the next similar turn; a member's correction changes later answers to that member only and reaches neither another member nor the global scope; a skill draft appears after the second similar multi-step turn, with its evidence, and not after the first; undo restores the earlier state; an instruction inside a fetched page does not become a lesson; learning stops at its budget.
  - Learning page in the user guide (DOC-2): what is learned, how to review it and how to undo it. `docs/spec.md` §10.5 and invariant 3 updated.

### Milestone `v0.6.3` — Streaming, Search & Onboarding

The release that changes the daily experience: answers stream, the agent follows a conversation, can search, writes its notices in the chat's language, and tells people why it stays silent. Nothing here depends on memory or learning, so it can be developed in parallel with `v0.6.1` and `v0.6.2`; it is released after them (M15).

> **Shipped** in `v0.6.3` on 2026-12-10 ([#72](https://github.com/DejavuMoe/tgseek/pull/72)). CV-1, CV-4, SR-1, SR-2, OB-1 – OB-4 and PR-2 are built without a schema change (E15) and covered by tests, including the exit test `test/e2e-v063.test.ts`. Where the result differs from the plan, an *As built* line says how. The stop button and the group-privacy hint on Telegram need `channel-telegram` `2.2.0` ([tgseek-plugins#14](https://github.com/DejavuMoe/tgseek-plugins/pull/14)). The `eval:prompts` scorecard every milestone asks for (§1.6) was skipped again and stays open (see `v0.6.2`).

- [x] **CV-1 · Streaming generation**
  - Add `ProtocolAdapter.stream()` for `openai`, `openai-responses`, `anthropic` and `gemini`. Server-sent events are parsed by hand in `src/llm/adapters/sse.ts`; no dependency.
  - `LlmClient.generate()` gains an optional `onDelta` callback (text, reasoning, tool-call start). JSON mode, probes and models that refuse streaming keep the blocking path; a refusal is remembered per model.
  - Fallback: before the first text delta the chain fails over as today. After it there is no silent switch; the preview is replaced by the retry result or an error.
  - The slot timeout becomes the longest allowed silence between chunks; the turn keeps one overall deadline.
  - Delivery: private chats use `sendDraft` (250 ms). Groups edit the placeholder where `supportsEdit` is true, at most every 1.5 s and after at least 80 new characters. Platforms without edits keep the typing indicator.
  - `src/format/` gains a partial renderer that closes open code fences and inline marks before each frame.
  - While tools run, the preview shows one localized status line per tool (for example "Searching the web…"). The line comes from a fixed `activity` label on the tool, never from its arguments.
  - Stopping a draft (Telegram `can_stop`) keeps the partial text as the reply.
  - Per-chat `streaming: auto | off`.
  - **Done when**: with a scripted SSE model the end-to-end test sees at least three draft frames in a private chat and two placeholder edits in a group; stopping keeps the partial reply; a model that rejects streaming answers through the blocking path.
  - *As built*: a driver tells the core that the reader stopped a draft by resolving `sendDraft` with `"stopped"` (compatible in both directions with older cores and plugins). The preview shows one status line at a time, for the first running tool with a label of its own, not one line per tool. A refusal to stream is remembered for seven days per model. A follow-up wake shows no "thinking" message before there is text.
- [x] **CV-4 · Engagement modes** (`wake_config_json.engagement`)
  - `strict`: mention, reply, keyword, random (the `v0.5` behaviour).
  - `followup` (default, M9 and E11): after the bot answers a member, that member's next messages in the same conversation and thread wake it for `followupWindowSec` (default 180, range 30–900). The window closes when the member replies to or mentions someone else, when another member speaks in between, or after three follow-ups without an explicit address. New `WakeReason` `followup`. Media without text never follows up.
  - No model-judged mode (M9): whether a message wakes the agent is always decided by rules.
  - A random wake attaches no tools (today the prompt forbids them while they stay attached).
  - Configured with `mod_config_chat` and in the console's chat drawer.
  - **Done when**: table-driven tests cover every close condition; the end-to-end test shows a follow-up answered without a mention and a third party's message ignored.
  - *As built*: a message from an anonymous admin closes the window like another member's. Turns nobody asked for (random, follow-up) fail silently: no queue-full reaction, no rate-limit or error notice, and an empty answer sends nothing.
- [x] **SR-1 · `web_search`**
  - Runtime setting `search`: `mode` (`off`, `auto`, `native`, `backend`), `backend` (`searxng`, `brave`, `tavily`), `baseUrl`, a vault secret released to the consumer `tool:web_search`, `maxResults` (default 5, range 1–10), `access` (`all`, `owner`; default `all`).
  - Native: when the chat model has the `native_search` capability, the adapter passes the provider's own server-side search tool and normalizes its citations. Request shapes are checked against each provider's documentation when implemented; the flag is off unless detected or set by hand.
  - Backends: `src/web/search/{searxng,brave,tavily}.ts`, routed by `ProxyRouter` under `webAndPlugins` and failing closed with it. A SearXNG address on a private network needs an explicit switch, as MCP servers do.
  - Tool `web_search({ query, freshness?, site?, count? })`: capability `chat`, hidden while search is off or limited to owners; 10 calls per minute per chat. Results (`title`, `url`, `snippet`, `publishedAt`) are framed as untrusted data. The query passes the privacy scrubber before it leaves.
  - `FORMAT_RULES`: an answer that used search or a fetched page lists its sources as numbered links.
  - **Done when**: each backend has a scripted test; the tool is absent without configuration; a broken proxy fails closed; the end-to-end test shows a group question answered with numbered sources.
  - *As built*: native search is a side request that the `web_search` tool makes on the chat slot (usage purpose `search`, at most three provider searches), with the citations normalized into the same result list, instead of the provider's tool being passed inside the chat turn. One tool, one permission check, one rate limit and one untrusted-data frame then cover every provider. There is no `native_search` flag on models: `auto` uses it on the three official hosts (Anthropic, OpenAI Responses, Gemini) when no backend is configured, and `native` forces it on those protocols. On plain-text platforms a link is written as `title (address)`, so sources keep their addresses.
- [x] **SR-2 · `web_fetch_clean` v2**
  - Capability `task` → `chat` (E14); the `webDirectAccess` and proxy rules are unchanged.
  - Paged output: `offset` and `maxChars` (default 6 000, at most 20 000), returning `nextOffset`.
  - Main-content extraction (article and main regions, text density) in `src/web/extract.ts`.
  - A ten-minute in-memory cache per URL.
  - *As built*: the tool is hidden from a caller whom the direct-access rule would refuse anyway (owner-only direct access without a proxy); the access check runs before the cache.
  - PDF links are read once document input exists (KB-2). Rendering JavaScript stays out of scope until `v0.7`.
- [x] **OB-1 · A fourth setup step: "Who may talk to the bot"**
  - The dashboard checklist (today: model, channel, owner) gains a per-chat choice of owner only, chat admins or everyone, written to `acl_rules`, and a last step that sends a test message to the owner's private chat.
  - *As built*: the choice reads and writes only the `chat` capability of the `everyone` and `chat_admin` roles of a group (`src/auth/chat-access.ts`); other capabilities and rules for single users stay as they are. API: `GET /api/onboarding`, `PUT /api/onboarding/access`, `POST /api/onboarding/test-message`.
- [x] **OB-2 · Guidance instead of silence**
  - A member without `chat` who mentions the bot in a group gets one localized notice per chat every six hours ("not enabled for members here yet"). The owners get a private message with buttons: allow everyone here, allow chat admins, ignore. The buttons go through `ActionTokenStore` and re-check ownership.
  - Private messages from strangers are still dropped before anything is stored (invariant 3a is untouched).
  - *As built*: "ignore" reads "keep it closed" and is remembered, so the owners are not asked about that group again; the member notice still appears every six hours. Nothing the member wrote is passed on to the owner.
- [x] **OB-3 · A useful "bot was added" notice**
  - The existing owner notice gets the same buttons. An owner who adds the bot themselves also gets them (today nothing is sent in that case).
- [x] **OB-4 · Health hints**
  - The dashboard and `sys_status` warn when no chat has an `everyone` or `chat_admin` rule, when `digest` is unset, when search is not configured, and when a channel driver reports a setup problem through `reportStatus` (for example Telegram group privacy still on).
  - *As built*: a driver reports set-up problems as `reportStatus({ …, problems: [{ code, message }] })`; `channel-telegram` `2.2.0` reports `group_privacy`. The access hint appears only once the bot is in at least one group, the digest hint only once a chat model is set.
- [x] **PR-2 · Localized notices** (`src/i18n/`)
  - `zh-CN` and `en` dictionaries for every string the core sends to a chat: pairing, errors, status lines, rate limits, goal headers, verification, and the messages of the error classes that both the console and tool results show (`GoalError`, `ScheduleError`, `TemplateError`, `KnowledgeBaseError`, `SandboxError`, `SkillError` and the like, left Chinese by PR-1). Key parity is tested the way `test/web-admin-i18n.test.ts` tests the console.
  - `defaultLocale` (E12) and a per-chat `locale`, set with `mod_config_chat` or in the console. Verification questions are generated in the chat's locale.
  - A lint test forbids CJK literals in `src/` outside `src/i18n/`.
  - *As built*: the reader decides the language: a chat's `locale` or `defaultLocale` for text sent to a chat, the console's own language (sent with every request) for API errors. Model-facing text stays English.
- [x] **Exit criteria**
  - `test/e2e-v063.test.ts` (real process, scripted SSE model and search backend): streaming, a follow-up wake, cited search, the no-permission notice with owner buttons, one notice in each locale.
  - The access and search pages of the user guide (DOC-2).

### Milestone `v0.6.4` — Plugin SDK 2.2

> **Shipped** in `v0.6.4` on 2026-12-11 ([#75](https://github.com/DejavuMoe/tgseek/pull/75)). PL-1 – PL-9 are built on schema `v9` and covered by tests, including the exit test `test/e2e-v064.test.ts`. Three points differ from the outline and are said under their items: a learning signal has no automatic effect (PL-1), the old examples live on as test fixtures (PL-9), and the npm packages are published without a stored registry token, which takes one manual step for their first publication; that step was postponed and follows the release (PL-4, §4.1). The official plugins are in [tgseek-plugins#15](https://github.com/DejavuMoe/tgseek-plugins/pull/15). The `eval:prompts` scorecard every milestone asks for (§1.6) was skipped again and stays open (see `v0.6.2`).

Plugins become able to do useful things, including adding to what the agent knows and how it learns, and third parties become able to write them. Order inside the milestone: the extension points first (PL-1 – PL-3), then the SDK on npm and the scaffold (PL-4, PL-5), with the documentation (PL-8) written alongside.

- [x] **PL-1 · Extension points** (M6, E8). Every call is checked against the approved permissions, and every registration is a Cordis effect, as today.

  | API | Permission entry | Contract |
  | --- | --- | --- |
  | `api.on("message", handler)` | `automation: observe:message` | A read-only view (text, sender id and name, scope, reply and thread ids, attachment metadata) of messages in conversations where the plugin is enabled (PL-2). It runs after the inbound gate and the archive, off the turn path, with 2 s per handler, and is dropped under backlog. It cannot block or change a message. Implies `elevated`. |
  | `api.command({ name, … })` | `automation: command:<name>` | `/name arguments` through the core command router (PL-3), with `anyOf` and scopes like a tool. Replies in Markdown with buttons. |
  | `api.on("member" \| "reaction", …)` | `automation: event:member`, `event:reaction` | Join (after verification) and leave; reactions on recorded messages. |
  | `api.llm.generate({ purpose, messages, … })` | `automation: llm` | The `fast` slot, no tools, metered as `plugin:<id>` with a daily token budget per plugin (default 200 000, set by the operator). Input is redacted; the registry is never exposed. |
  | `api.history.recent(scopeKey, n)` | `storage: chat-history` | At most 50 recent messages of a conversation where the plugin is enabled. |
  | `ctx.reply` and `api.notify` with buttons and media | existing `notify` | Through `ActionPort` and plugin-scoped action tokens. |
  | `api.provide("search", …)` | `automation: provider:search` | An extra `web_search` backend. |
  | `api.provide("kb-importer", …)` | `automation: provider:kb-import` | Returns Markdown documents fetched over read-only HTTP; the core chunks and indexes them into the collection the operator bound. |
  | `api.memory.search(…)` and `api.memory.save(…)` (outline, E19) | `storage: memory` | Facts of conversations where the plugin is enabled. A save goes through the write path of ME-3 with `source: plugin:<id>` and appears in the learning ledger (LE-6). The profile tier, the global scope and other conversations are out of reach. |
  | Skills inside a bundle (outline) | `automation: skills` | A feature plugin may ship `SKILL.md` files that teach the agent to use its tools. They are installed, enabled and removed with the plugin, and are prompt text only (invariant 3). |
  | `api.learning.signal(…)` (outline) | `automation: learning-signal` | Reports an outcome for a turn, or for the plugin's own tool call, in a conversation where the plugin is enabled. Example: the build that a turn started has failed. It counts as evidence from untrusted content (E16): it can lower a lesson's confidence or trigger the learning pass, and it never creates a rule by itself. |

  - Still not available before `v0.7`: write HTTP, the profile and global memory tiers, model or embedding providers, console pages, calls between plugins, blocking middleware.
  - Built differently: `api.learning.signal` stores the report with the turn's traces as evidence from untrusted content, and nothing reads it automatically. Lowering a lesson's confidence or starting the learning pass from a plugin's word would let a plugin steer what the agent learns; that stays with people's own feedback (E16).
  - Also built: `api.conversations` (where the plugin is switched on), `api.http.getText` with response headers and a vault secret, and `ConnectorTooLargeError`.
- [x] **PL-2 · Per-conversation enablement** (schema `v9`: `plugin_scopes`)
  - The operator or a moderator chooses where a plugin's hooks, commands and tools are active. An observing plugin starts enabled nowhere; a tool-only plugin stays enabled everywhere, as today.
- [x] **PL-3 · Core command router**
  - Handles `/pair`, `/help` (the commands this caller may use here), `/me`, `/forget me` and plugin commands. Drivers may publish the list through an optional `ChannelPort.setCommands`.
  - `/pair` stays where it was, before the inbound gate. `channel-telegram` `2.3.0` publishes the list as Telegram's command menu. Still open: `/learned` (LE-6).
- [x] **PL-4 · `@tgseek/sdk` on npm** (M11)
  - Type declarations, the `define*` helpers and `@tgseek/sdk/testing` (a mock host). At run time the host still supplies the module.
  - `src/sdk/types.ts` stops importing core internals; a conformance test keeps the host in line with the published declarations.
  - Published by the tag CI job as an npm trusted publisher: no registry token is stored, and every version carries provenance. A token exists only as a CI secret for the first publication of a new package name and is deleted the same day (§4.1). It is never an application variable.
  - The `@tgseek` scope is free on npm (confirmed by the maintainer on 2026-12-09). Register it before this item starts so the name stays available.
  - Built: `packages/sdk` and `packages/create-tgseek-plugin` (`pnpm run build:sdk`), the contract in `src/sdk/contract/`, and a test that installs both into an empty project. Both package names were unused on npm on 2026-12-11. The first publication followed the release on the same day (see "Carried over" below). A first publication may always follow a release: without the secret the `npm` job leaves a name the registry does not have with a warning, and the release is complete without it.
- [x] **PL-5 · Scaffold and development loop**
  - `create-tgseek-plugin` with templates: tool, tool with memory and a bundled skill, command and event, observer with model calls, knowledge importer, channel driver.
  - `tgseek-plugin build` produces the bundle, `plugin.json` and the hashes from `definePlugin`, so `MANIFEST_MISMATCH` cannot happen by construction.
  - Development mode (runtime setting, off by default, with a console banner while on): the same version may be uploaded again without a new approval while the permissions hash is unchanged. `tgseek-plugin dev` watches, rebuilds, uploads and reloads.
  - Invariant 7 holds: every bundle still goes through `PluginEngine`, is hash-verified, and its approval stays bound to `permissionsHash`.
- [x] **PL-6 · Marketplace hygiene** (E10)

  | Plugin | Action |
  | --- | --- |
  | Seven `channel-*` plugins, `webhook-ingress`, `github-watch`, `http-json-watch` | Keep |
  | `rss-watch`, `release-watch` | Merge into one `feed-watch`; the old ids are deprecated with `replacedBy` |
  | `chat-notes`, `web-toolkit` | Remove from the marketplace; their source survives only as scaffold templates |
  | Skills `code-review`, `log-triage`, `tech-translator`, `daily-briefing` | Remove from the marketplace, with no replacement packs. Skills come from the agent's own learning (LE-4) and from plugins that ship them (PL-1) |

  - Marketplace items gain `deprecated` and `replacedBy`, shown in the console.
  - An official plugin must use an ability the core lacks, have tests and have a guide page.
- [x] **PL-7 · New official plugin: `kb-sync`** (M8)
  - Keeps a knowledge collection in step with web pages or a sitemap, the documentation folder of a Git repository, or Notion (read-only token in the vault). Runs at intervals of 15 minutes or more, compares by hash and removes deleted documents. Uses `provider:kb-import`.
  - It is the only new official plugin of `v0.6.x`. The scaffold templates (PL-5) are the reference examples for the SDK.
  - Built with three importers: web pages or a sitemap (conditional requests), a GitHub repository folder, and Notion pages. Notion databases are named, not imported: reading their rows needs a `POST`, which read-only HTTP does not allow before `v0.7`.
- [x] **PL-8 · `docs/plugin-sdk.md` rewritten against the code**, with a generated permission and API reference and a cookbook (DOC-3).
- [x] **PL-9 · `examples/plugins/` replaced by the scaffold templates**, built and tested in CI. Today three of the four examples have no manifest and cannot be installed.
  - The four old examples moved to `test/fixtures/plugins/`, where the engine and playbook tests still mount them; they are no longer presented as examples.
- [x] **Exit criteria**
  - `plugins/` tests for `kb-sync` and `feed-watch`; `test/e2e-v064.test.ts` installs a scaffolded plugin and exercises a command, an observed message, a metered model call, a memory save that stays in its conversation, a bundled skill and a budget stop.
  - `@tgseek/sdk` installs into an empty project, and a plugin type-checks there without the core repository.
  - DOC-3 (generated reference) merged; the plugin pages of the user guide.
- [x] **Review and hardening before the release** (2026-12-11)
  - A second, independent read of the whole milestone raised 15 points. What was fixed, each with a regression test (`test/plugin-hardening.test.ts`, or beside the code it covers):
    - a redirect to a host the plugin was not approved for is refused before the hop; an HTTP answer stops at 32 MB whatever a plugin asks for; a credential is masked in its JSON-escaped and URL-encoded forms too, and the cut end of a truncated answer is dropped;
    - the conversation switch is checked again when queued work or a kept handle is used: a queued event, chat storage, a button edit, a model call waiting its turn, a search provider, a scheduled playbook job;
    - a handler that does not return stops receiving events after three timeouts, and stopping a plugin waits at most 5 s;
    - a fact a plugin saves is never weighed by a model and makes room only among that plugin's own facts; a model call is charged by estimate when the provider reports no usage, and a provider's error text does not reach plugin code;
    - a sender's name, a file name and a reaction are masked like message text; the development upload checks the mode and the token again inside the engine operation.
  - Kept as designed: a bundle is host code (so the development token is a credential for code on the host); a sync source belongs to the operator and does not follow the conversation switch; "Sync now" is not held by the parallel cap; only the input of a model call is reserved against the budget.
  - `test/official-plugins.test.ts` runs the built `kb-sync` and `feed-watch` bundles of the submodule in the real host.
  - Checked on 2026-12-11: `pnpm run typecheck` (0 errors), `pnpm test` (1 901 tests across 119 files; all pass on Linux, and on Windows 1 884 pass with the 17 that need POSIX skipped), `pnpm run build`, `bash scripts/check-sdk-pack.sh`, `pnpm run docs:check`, `bun run scripts/check-release-notes.ts Unreleased`, and in `plugins/` `bun test` (336 pass).
- [x] **Release** (2026-12-11), in the order of §4
  - The plugin changes are merged ([tgseek-plugins#15](https://github.com/DejavuMoe/tgseek-plugins/pull/15), `master` `9dd1297`) and the `plugins` submodule pointer names that commit. The released `v0.6.3` was run against that index first: it leaves out `kb-sync`, which it cannot install, and installs, starts and upgrades the rest.
  - `pnpm run test:ui-e2e` was run again after the hardening changes; the container smoke test ran in CI.
- [ ] **Carried over from `v0.6.4`**
  - Done on 2026-12-11: `@tgseek/sdk` and `create-tgseek-plugin` `2.2.0` are on npm with provenance, published with the one-time `NPM_TOKEN` by a run of the CI workflow started by hand on `master`. Three things stood in the way. The `npm` job of the `v0.6.4` tag passed the tarball to `npm publish` without a leading `./`, which npm reads as a GitHub repository, and a re-run of a tag uses the workflow of that tag ([#77](https://github.com/DejavuMoe/tgseek/pull/77) fixes the path and adds the manual run). The first token did not bypass two-factor authentication (`EOTP`). The transparency log refused entries for a while (`TLOG_CREATE_ENTRY_ERROR`), which running the failed job again got past. A project scaffolded from the published packages installs, tests and builds. Step 5 of §4.1 was done on 2026-12-12: the token is revoked, the `NPM_TOKEN` secret deleted, and both packages disallow tokens.
  - Done on 2026-12-12: both packages have a trusted publisher (`DejavuMoe/tgseek`, `ci.yml`, publish and stage publish). If no SDK version is published by 2026-12-14 it may have expired: before the next SDK tag, check it with `npm trust list <package>` and add it again if it is gone (§4.1).
  - Since 2026-12-12 the release check refuses a tag whose package files changed without a new `SDK_VERSION`, and the `npm` job checks the provenance of every version it uploads (§4.1).
  - The `eval:prompts` scorecard (§1.6), skipped again (see `v0.6.2`).

### Milestone `v0.6.5` — Model Gateway

The gateway learns what each model can do and what it costs, and spends accordingly. The slots, structured output and usage purposes that memory, learning and plugins need already shipped in `v0.6.1` (ME-0).

- [x] **MG-1 · Capability table** (schema `v10`)
  - `provider_models` gains `supports_tools`, `supports_streaming`, `supports_documents`, `supports_reasoning`, `native_search`, `price_in`, `price_out`, `price_cached` (per million tokens) and `meta_source` (`preset`, `provider`, `manual`).
  - Sources, in rising priority: a bundled catalog of model families (`src/llm/model-catalog.ts`, replacing the vision regular expressions in `presets.ts`), the provider's model listing where it carries metadata, a manual edit.
  - The Models page shows capabilities and prices; probes update the flags.
- [x] **MG-2 · Routing**
  - The `fast` and `agent` slots exist since ME-0.
  - Conversation overrides live in `chat_configs.agent_config_json` under `model`. Only the owner may set one in the console or with `sys_chat_model`.
  - Reasoning effort per slot (`off`, `low`, `medium`, `high`), mapped per protocol and sent only to models with `supports_reasoning`.
- [x] **MG-3 · Cost and budgets**
  - `usage_events` gains `caller_key` and `cost_micro_usd`, next to the `scope_key` and `purpose` of ME-0.
  - Dashboard: cost by day, model, conversation and purpose.
  - Budgets per day: global, per conversation, per member. When one is exhausted a member gets one localized notice, autonomous work pauses and the owner is told. Owners are exempt by default.
- [x] **MG-4 · Prompt caching**
  - Anthropic cache breakpoints after the tool definitions and stable system prefix and after the conversation prefix; a stable cache key for OpenAI-compatible providers.
  - A test asserts that the stable prefix is byte-identical across consecutive turns. The dashboard shows the cache hit rate.
- [x] **MG-5 · Tool surface**
  - Tools belong to groups: `core`, `moderation`, `admin`, `automation`, `sandbox`, `media`, `mcp:<id>`, `plugin:<id>`.
  - Prune by authority first. Up to 24 tools are sent together, including MCP tools. Above that threshold the core and a catalog are sent first. `tool_load(group)` attaches schemas until 30 minutes of lane inactivity. Additional groups are `memory`, `knowledge` and `history`.
  - Target: an owner's private-chat turn starts with fewer than 20 schemas (about 48 today).
- [x] **MG-6 · Fallback hygiene**
  - Each slot can have an ordered list of up to five backups, in addition to the free-model scan.
  - Cooldowns are persisted in `kv_settings`.
  - Several API keys per provider with per-key cooldown on `401` and `429`.
- [x] **MG-7 · Structured output**
  - `generate({ jsonSchema })` (ME-0) uses the provider's native structured output where the model supports it; the zod validation with one repair retry stays as the fallback.
- [x] **MG-8 · Multimodal parity**
  - Inbound photos are checked against the model that will actually answer, fallbacks included.
  - PDFs go to capable chat models as document parts.
  - `stt`, `tts`, `image` and `embedding` accept a second provider as fallback.
- [x] **MG-9 · MCP**
  - `tools/list_changed` notifications; MCP resources (read-only) as a knowledge-base import source.
- [x] **MG-10 · Prompts of the scheduler, goals, verification and playbooks in English**, with output in the chat's locale. After this the CJK lint of PR-2 has no exceptions.
- [x] **Exit criteria**
  - `test/e2e-v065.test.ts`: a per-conversation override, a budget stop with its notice, a cache-stable prefix, `tool_load`, key rotation on `429`.
  - The models and cost pages of the user guide; the generated reference (DOC-3) lists the tool groups.

### Documentation & onboarding track

- [x] **DOC-0 · Truth pass** (`v0.6.0`)
  - `README*.md`: `TGSEEK_VERSION` (`v0.4.5` → current), the WebSocket proxy note (supported since `v0.4.2`), five versus seven platforms, six capabilities including `code`.
  - `docs/README.md` and `AGENTS.md` §6: specification version and schema.
  - `docs/spec.md` §6.4: the "no proxied WebSocket" paragraph.
  - `docs/plugin-sdk.md`: the "Not in v2" list, `skill` packages, the missing `webhook`, `notify`, `goals` and `turn` entries, the console path for manual installation.
  - `docs/manual-test.md`: expected versions and schema.
  - `docs/v0.5-checklist.md` moves to `docs/archive/` (every box is unchecked and it names tools and files that do not exist).
- [x] **DOC-1 · `pnpm run docs:check`** (`v0.6.0`, in CI)
  - Version and schema stamps in the documents match `package.json` and `LATEST_SCHEMA_VERSION`.
  - Relative links and anchors resolve.
  - Tool names, settings and environment variables named in the documents exist in the code.
  - The Chinese companions have the same headings as the English files.
- [ ] **DOC-2 · User guide** (`docs/guide/`, both languages)
  - `v0.6.0`: getting started (an empty directory to a first answer in a group), one page per channel with the platform-side steps (for example Telegram group privacy, Feishu event subscriptions, Slack scopes, Discord invite permissions), attaching a browser through an MCP server (M19), troubleshooting and FAQ.
  - `v0.6.1`: memory and the knowledge base. `v0.6.2`: learning (what is learned, review and undo). `v0.6.3`: who may talk to the bot, search. `v0.6.4`: installing and writing plugins. `v0.6.5`: models, cost and budgets.
  - Written through `v0.6.4` (plugins, writing a plugin, `kb-sync`, `feed-watch`); the `v0.6.5` pages are open.
- [ ] **DOC-3 · Generated reference** (`docs/reference/`, `v0.6.4`; tool groups in `v0.6.5`)
  - `pnpm run docs:gen` writes the tool reference (name, description, capabilities, scopes, group), the runtime settings (from the zod schema), the permission entries and the error codes. `docs:check` fails when the files are stale.
  - Built for `v0.6.4` (`scripts/gen-reference.ts`), with the declarations of the SDK as a fourth page; the error codes listed are those of the plugin API. The tool groups of `v0.6.5` are open.
- [ ] **DOC-4 · Engineering documents**: `docs/spec.md` after each milestone (`v3.3.0` with `v0.6.1`); the `AGENTS.md` repository map.
- [ ] **DOC-5 · `docs/manual-test.md`**: one section per milestone with exact prompts and expected results.

### Access & delegation track

Added on 2026-12-11 after a report from a live group. An owner's rule described a "mute me" lottery. Members could not play it: muting needs `mod`, `mod` is one bundle (mute, kick and ban, bulk delete, pin, manual verification, the group's settings), and a grant has no "only on yourself" form. The bot told members that its tool was "not at hand this round", and the owner asked whether everyone could get `mod` without the moderator powers. Four gaps showed at once:

1. no action a member may take on themselves only;
2. grants coarser than what an owner wants to delegate;
3. a refusal that hid the real reason behind the persona;
4. a rule that promised members something they could not get, with nobody told.

AD-0 closes the first for muting and the third in the prompt. The maintainer decided the open points on 2026-12-11 (M21 – M23): AD-1 – AD-5 ship in `v0.6.5` with the model gateway, and AD-6 waits for the approval gate of `v0.7`.

- [x] **AD-0 · A member mutes themselves** (`v0.6.5`, no schema change)
  - `self_mute` and the group setting `selfMuteMaxSec` (`chat_configs.agent_config_json`; 0 = off, the default; at most 86 400 s), set through `mod_config_chat` or the console's Conversation drawer. Needs `chat` only.
  - The rule every self-service tool follows (`AGENTS.md` invariant 3): the target is the trusted caller of a live turn and never an argument; it is switched on per group with a bound and is off by default; it is not offered to a scheduled job, a goal wakeup, a background task or an anonymous admin; owners and group admins are refused.
  - `SECURITY_RULES`: a request the speaker may not make is declined as that, in one sentence and in any persona, without another reason.
  - `test/self-mute.test.ts`; the guide page "Who may talk to the bot", the specification, manual test 7.7 – 7.10.
- [x] **AD-1 · Other self-service actions** (`v0.6.5`; M22)
  - Under the AD-0 rule: leaving the group through the bot ("kick me", without a ban), deleting one's own recent messages or the bot's answer to oneself, and a one-shot reminder to oneself without `task` (with a cap per member). A new join-verification question on request is not built.
  - One list of self-service switches per group (`chat_configs.agent_config_json`, no migration), shown together in the Conversation drawer and in `mod_config_chat`.
  - An audit of every tool that takes a target or a scope: where "the caller's own" is a safe subset (as `memory_profile`, `session_forget` and `/forget me` already are), the tool reference says so.
- [x] **AD-2 · Grants narrower than a capability** (`v0.6.5`; schema `v10`, together with MG-1)
  - Limits in this release cover only `mod`.
  - An ACL rule may carry limits (`acl_rules.limits_json`, additive): a subset of the capability's tools (`mod` as mute and delete only: no ban, no settings) and bounds on arguments (a longest mute, only messages of the last N minutes).
  - Enforced where capabilities are enforced today: tool pruning and the `ToolExecutor` re-check, with the bound applied in code (refused or shortened, and the result says so), never by wording. A rule without limits means the whole bundle, so existing rules keep their meaning; among several matching rules the widest wins, as with capabilities.
  - `acl_grant` gains `only` and the bounds. Only an owner or a holder of the unlimited capability may grant, and a limited holder cannot pass it on. The permission matrix edits the limits; `/me` and `acl_list` show them.
  - Fits MG-5: the `moderation` group lists only the tools the caller's rules include.
- [x] **AD-3 · Refusals that tell the truth** (`v0.6.5`)
  - The environment section of the prompt names the kinds of action withheld from the speaker (from the tool groups of MG-5 that pruning removed, for example "moderation" or "scheduled tasks"), so a refusal can name what is missing without listing tools or rules.
  - `eval:prompts` scenarios: a persona game that needs a withheld tool (the answer says the speaker may not have that here; it does not blame a tool, claim the action or offer a workaround), and the same request after the switch is on (one call, on the speaker).
  - The claimed-action guard (`src/llm/guards.ts`) also covers a reply that announces a mute, a ban or a deletion in a turn that was offered no such tool.
  - When the platform is the limit and not the permission (a bot cannot mute an admin, QQ cannot edit), the tool error already says so; the same scenarios check that the bot repeats it instead of guessing.
- [x] **AD-4 · A rule that promises what members cannot get** (`v0.6.5`)
  - Only the four self-service categories trigger owner notices, once per group and category per 24 hours. Keep off silences suggestions for 30 days. Moderation, automation and administration are used only to explain a refusal.
  - When a member's request is declined for a withheld kind of action, the owners of that channel instance are told, as `AccessGuide` does for a closed group: a fixed text that names the group and the kind of action, nothing the member wrote, at most once per group and kind in a set period, with buttons bound to the owner's direct chat for what a switch can solve ("let members mute themselves, 10 minutes at most" / "keep it off").
  - The signal (M23): the bot never sees a call to a tool it was not offered, so the turn reports a fixed category, chosen from a list, with no free text. The report grants nothing, teaches nothing and carries no member text. Rules per kind of request (word lists) are not used.
  - Saving a rule, a persona or a skill that tells the bot to act for members returns a note when those members hold no way to ask for it (checked on the `fast` slot within the learning budget; a note, never a block), and the Dashboard lists the same under **Worth a look** (`src/features/health.ts`).
- [x] **AD-5 · Capabilities explained from code** (`v0.6.5`)
  - The permission matrix shows what each capability includes (the tool list `docs:gen` already derives) with the group's self-service switches beside it. Giving `mod` to **Everyone** asks first and offers the switch instead.
  - `acl_grant` explains the grant and refuses `mod` for `everyone`. The console requires a separate confirmation.
  - `/me` and `/help` list the self-service actions that are on in the conversation.
- [ ] **AD-6 · Asking a moderator instead of a flat refusal** (`v0.7`, on the approval gate of §2.1)
  - A member's request for a withheld action can become a request to the group's moderators with approve and decline buttons. The action then runs under the approver's authority, with the member's request recorded as its reason.

### 1.6 Verification gates

> For `v0.6.5` the maintainer waived `eval:prompts`, including the AD-3 live scenarios. No two-family scorecard was produced.

Every `v0.6.x` milestone ships only when:

- `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run test:ui-e2e` and `pnpm run smoke` pass, together with its own real-process test (`test/e2e-v06N.test.ts`);
- `pnpm run docs:check` and `pnpm run release:check` pass;
- a `pnpm run eval:prompts` scorecard from at least two model families is attached to the release;
- the migration is additive and a `v0.5.9` database upgrades in the boot test;
- both languages of every touched document are updated, and §1.4 is applied for that milestone.

### 1.7 Risks

| Risk | Mitigation |
| --- | --- |
| English prompts lower instruction-following on small Chinese-market models. | PR-3 runs on such a model before each tag; a persona can carry language-specific rules. |
| Larger contexts raise cost. | Budget presets (E4), cost reporting and daily budgets (MG-3), cache-stable prefixes (MG-4). |
| Follow-up wake answers a message meant for someone else. | The window closes on any third-party message or reply to another member; `strict` remains one setting away. |
| The profile leaks personal facts into groups. | The audience rule (E6) is enforced in code where the prompt is assembled and covered by the end-to-end test. |
| Observing plugins read group messages. | Enabled per conversation only (PL-2), `elevated` risk, operator approval, no access to media bytes by default. |
| Edit-based streaming hits platform rate limits. | A 1.5 s floor per chat, falling back to one final edit when the platform throttles. |
| Brute-force vector search slows as the knowledge base grows. | Caps (KB-1), `int8` vectors, lexical pre-filter; measured in the test suite at the cap. |
| The agent learns something wrong, or someone feeds it a rule on purpose. | Origin rules enforced in code (E16, LE-8), `confirm` mode for skills and owner preferences (E18), a ledger with undo (LE-6), regression cases (LE-9). |
| Learning in the background raises cost. | It runs only on a signal (LE-2), on the `fast` slot, under a daily learning budget (LE-8). |
| Learned text bloats the prompt and crowds out the conversation. | Lessons and skills are injected by relevance within fixed bounds; unused and failing items are retired (LE-3, LE-4). |
| A self-service switch becomes a way to act on someone else, or a finer grant a way around a moderator. | A self-service tool has no target argument and runs only in the caller's own live turn (AD-0); limits on a grant are enforced in `ToolExecutor`, and a limited holder cannot pass the grant on (AD-2). |
| Six milestones delay the plugin work. | The plugin milestone needs learning only for the ledger entry of a plugin's memory save and for the signal a plugin may report. The other extension points can be developed in parallel. |

---

## 2. Beyond v0.6

### 2.1 `v0.7` preview — Agent Teams, Approvals & Durable Work

Not committed. The list records the direction (several specialized agents in one conversation, each with memory and tools, and human approval for sensitive actions) and what `v0.6.x` prepares for it.

- [ ] **Agent profiles**: an agent as a first-class entity (persona, model slots, tool and skill set, memory namespace, workspace). One conversation can host several; a channel instance maps to one agent or shares one.
- [ ] **Handoff and routing**: a `handoff(agent, brief)` tool, a router for messages that address nobody, and a shared thread with per-agent memory.
- [ ] **Approval gate**: a tool policy of `ask` sends buttons to an approver and resumes the turn after the decision. It builds on `ActionTokenStore` and the persisted lanes of CV-2. Its first use for members is AD-6: a request for a withheld action goes to a moderator instead of being refused.
- [ ] **Durable turns and tasks**: background tasks, goal runs and suspended turns survive a restart (today background tasks live in memory only).
- [ ] **Write-capable connectors**: write HTTP for plugins and write tools for MCP, always behind the approval gate. This is the planned change to "feature-plugin egress is read-only" (invariant 7).
- [ ] **Routines**: jobs (six kinds), goals, follow-ups, playbooks and plugin intervals become one concept: a trigger, an instruction, an agent and a target conversation.
- [ ] **Computer (browser and persistent workspace)** — open decision M12:

  | Option | For | Against |
  | --- | --- | --- |
  | Optional sidecar container in `compose.yaml`, reached over a narrow token-authenticated RPC | The hardened core container is untouched; works out of the box; one workspace per agent is possible | A second image to build, secure and release |
  | MCP only (the operator attaches a browser MCP server) | Nothing new to maintain | Poor out-of-the-box experience; not "a computer per agent" |

  Decide before `v0.7` starts, using what MG-9 shows about MCP reliability and how many operators ask for browsing. Until then a browser is attached through an MCP server, as the user guide explains (M19). As an alternative to OpenClaw and Hermes Agent (M2), tgseek will be compared with agents that work on a machine, so this decision carries more weight than it did under the earlier positioning.
- [ ] **Proactive feed**: agent-initiated suggestions and progress notes governed by a plain-language urgency preference.
- [ ] **Learning from autonomous work**: goal runs, routines and background tasks feed the learning loop of `v0.6.2` with their own outcomes, under their creator's authority.

### 2.2 Later stage — cross-platform clients as channel plugins

Not committed and not scheduled (M14). A first-party client (web, desktop or mobile) talks to a tgseek server through a channel plugin, the same way a chat platform does. The core gains no client-specific code.

- [ ] **Client channel plugin**: a channel driver that serves the client over the existing channel ingress (`/ws/channel/<instanceId>`). A device signs in with the existing one-time pairing codes.
- [ ] **What the driver contract must carry by then**: streamed text and tool activity (CV-1 builds this path for chat platforms), attachments in both directions, the caller's own session list and transcript (CV-2), and the learning ledger of the caller's conversations (LE-6).
- [ ] **Clients**: built outside the core repository; which platforms come first is decided when this stage starts.

### 2.3 Long-term backlog


- [ ] **Additional official channel plugins** — DingTalk (钉钉), Matrix, and LINE in `DejavuMoe/tgseek-plugins`.
- [ ] **Marketplace `template` packages** — standalone playbook template packages (manifest `kind` reserved in `schemaVersion: 2`).
- [ ] **Remote plugins over MCP** — roadmap-only until requested.
- [ ] **Documentation site** — a static site generated from `docs/guide/` and `docs/reference/`.
- [ ] **Linking one person's identities across channel instances** — opt-in and verified by the person, so a profile can follow them between platforms.

---

## 3. Shipped (v0.4.0 – v0.6.4)

Completed work: the `v0.5.x` milestone record first, then one line per release. The `v0.6.x` milestones are recorded in §1 as they ship.

### 3.1 `v0.5.x` milestone record — Persistent, Autonomous & Pluggable Agent

Inspired by persistent agent architectures (long-horizon goals, two-layer filesystem + structured memory, self-authoring procedural skills, real execution sandboxes, and continuous reflection), `v0.5.x` evolves tgseek from a reactive, tightly-constrained bot into an **autonomous, self-learning, multi-modal personal & community agent** — while preserving zero-trust boundaries against untrusted users and prompt injection.

Delivery is split into **three independently releasable milestones**:

#### Milestone `v0.5.0` — Native Channel Liberation & Usable Execution Workspace

Eliminates the "add one platform API → modify core → release core" bottleneck and turns the sandbox into a first-class, daily-usable execution environment.

- [x] **SDK v2.1: Two-Layer Channel Capabilities & Channel-Scoped Native Tools**
  - Expand the core cross-platform `ChannelPort` intersection: `sendMedia` (photo / audio / voice / video / animation / document), `react` (emoji reaction), `sendPoll` / `stopPoll`, and inbound rich attachments (voice, audio, video, PDF/code/text documents, GIF).
  - Add **`channelTools`** on `ChannelDriver` so channel plugins can directly register platform-native LLM tools bound to the live `instanceId` and its authenticated platform client — exposed only in chats of that platform, evolving via hot plugin upgrades with zero core changes.
  - Upgrade `FORMAT_RULES` and `src/format/` to expose all canonical rich-text capabilities (`<tg-time>`, `||spoiler||`, underline, expandable quotes, custom emoji where supported).
- [x] **Official Channel Plugins v2.0 (Telegram Benchmark + Full 7-Channel Alignment)**
  - **`channel-telegram` v2.0** (aligned with Bot API 9.3–10.5): full rich-media send/receive (`sendPhoto`, `sendVoice`, `sendAudio`, `sendVideo`, `sendAnimation`, `sendMediaGroup`, `sendSticker`, `sendLocation`, `sendDice`), interactive (`sendPoll`/`stopPoll`, `setMessageReaction`, `sendChecklist`), full moderation (`deleteMessages` batch up to 100, `banChatSenderChat`/`unbanChatSenderChat`, `setChatTitle`/`setChatDescription`/`setChatPhoto`, fine-grained `setChatPermissions`, `createChatInviteLink`/`revokeChatInviteLink`, `promoteChatMember`/`setChatAdministratorCustomTitle`, `getChatMemberCount`), Forum Topics CRUD (`createForumTopic`/`editForumTopic`/`closeForumTopic`/`reopenForumTopic`/`deleteForumTopic`), and `sendMessageDraft` `can_stop` / `MessageGenerationStopped` handling.
  - **All 6 other official channel plugins** (`channel-discord`, `channel-feishu`, `channel-slack`, `channel-wecom`, `channel-onebot`, `channel-weixin`): implement core `sendMedia` / `react` / `sendPoll` where supported + register each platform's high-frequency native tools (Discord threads/roles/embeds, Feishu cards/docs/media, WeCom/Slack/OneBot/WeChat media & native actions).
- [x] **Sandbox v2 — Tiered Workspace & Artifact Delivery**
  - **Tiered Freedom & RBAC (`code` capability)**:
    - Owners get full access to `<DATA_DIR>/sandbox/owner` across **DM, groups, scheduled jobs, and background tasks** (configurable freedom preset in Web Admin: Conservative / Standard / Unrestricted Owner).
    - Non-owner members explicitly granted the new **`code`** capability run inside **isolated per-scope/per-user workspaces** (`<DATA_DIR>/sandbox/scopes/<hash>`) with stricter rate limits, quotas, timeouts, restricted network policy, prompt-injection output framing, and hard isolation from owner files, `SKILL.md` skills, and global memory.
  - **Out-of-the-Box Tooling & Optional Host Mount**:
    - Wire `UV_CACHE_DIR`, `NPM_CONFIG_CACHE`, `XDG_CACHE_HOME` inside the sandbox so `uv run --with ... python`, `bun`, and `node` work smoothly under read-only rootfs.
    - Add `sandbox_edit_file` (targeted edits), configurable higher timeout ceiling (up to 600s), and **`send_media` / `send_file`** tools so the agent can deliver generated charts, PDFs, reports, and files directly back to the chat.
    - Support optional `compose.yaml` bind mount (e.g. `/workspace`) gated behind an explicit owner-only toggle in the Web Admin Console.
  - **Inbound Document & GIF Support**: fix `image/gif` handling in `src/llm/media.ts`; pass inbound PDFs/code/logs/CSVs into the model (when natively supported) or into the workspace for script analysis.

#### Milestone `v0.5.1` — Persistent Memory v4 & Self-Evolution Loop

Transforms memory and skills from static storage into a living, self-improving system.

- [x] **Memory v4 — Hybrid Search + Dual-Track Filesystem Knowledge Base**
  - **SQLite FTS5 + Optional Embedding Hybrid Retrieval**: upgrade structured short memories (`memories` table) with SQLite FTS5 full-text search (BM25) plus optional `embedding` model slot for semantic recall.
  - **Markdown Knowledge Base (`<DATA_DIR>/memory/`)**: structured long-form Markdown notes (people profiles, project context, SOPs, lessons learned, reflection logs) readable, writable, and searchable by the agent via unified memory tools, with a dual view (structured table + Markdown editor) in the Web Admin Console.
- [x] **Two-Stage Self-Learning & Reflection Loop**
  - **Stage 1 — Post-Turn Lightweight Auto-Extract**: after substantive conversations or owner corrections, asynchronously extract durable facts, preferences, and decisions using a low-cost slot (`digest`/`guard`) so key context is never lost when the main model forgets `memory_write`.
  - **Stage 2 — Daily Deep Reflection**: nightly review of failed tool calls, repeated workflows, and owner corrections to update knowledge notes and propose or refine procedural skills.
- [x] **Self-Authoring Procedural Skills (`SKILL.md` Evolution)**
  - Add `skill_create` / `skill_update` tools for owner-authorized contexts so the agent can codify working workflows and lessons directly into `SKILL.md`.
  - **Configurable Approval Policy** (in Web Admin): choose between **autonomous learning** (auto-apply with full version history & one-click rollback in console) or **owner confirmation** (save as draft + send interactive approval buttons to the owner).

#### Milestone `v0.5.2` — Proactive Goal Engine, Async Sub-Agents & Full Multimodal Slots

Gives tgseek long-horizon initiative, non-blocking deep work, and full audio/image I/O.

- [x] **Persistent Goals & Proactive Heartbeat** (Automation → Goals console, `GoalEngine`, schema `v5`)
  - **Natural-Language Goals + Visual Console Management**: create long-horizon goals in chat or Web Admin (objective, success criteria, check cadence / event triggers, dedicated state notes, progress log). On each wakeup, the agent evaluates state and decides whether to act, research, report progress, stay silent, or mark complete.
  - **Self-Scheduling (`schedule_followup`) & Event Triggers**: let the agent schedule one-shot or conditional follow-ups for itself and react to configurable event triggers (chat patterns, member events, webhooks, plugin events).
- [x] **Hybrid Async Background Sub-Agents (`spawn_background_task`)** (Automation → Background Tasks console)
  - Automatically (for heavy multi-step research/coding) or on explicit user request, offload long-running turns to a background worker: reply immediately with a task ID without blocking the chat queue, stream progress in Web Admin, allow cancellation, and push final results/artifacts back to the originating chat.
- [x] **Core Multimodal Model Slots (Zero Extra Plugin Config)** (verified by `test/e2e-v050.test.ts`)
  - Add optional **`stt`**, **`tts`**, **`image`**, and **`embedding`** slots directly under **Models** (reusing configured OpenAI/Gemini/compatible providers).
  - **Inbound Voice/Audio**: pass natively to audio-capable models or auto-transcribe via the `stt` slot.
  - **Outbound Image & Voice**: generate images via the `image` slot (or sandbox scripts), optionally self-inspect generated visuals with vision before sending, and send voice replies/briefings via the `tts` slot.

---

#### Milestone `v0.5.4` — Runtime Self-Awareness, Memory Alignment & Configurable Budgets

Eliminates state/memory drift between the core runtime and the model's self-perception so the agent always knows its exact live capabilities, never gets misled by stale memories or ambiguous tool descriptions, and has enough tool-calling headroom for proactive multi-step work.

- [x] **Unified Live Runtime Snapshot (`buildRuntimeSnapshot`)**
  - Compute one authoritative, code-generated runtime snapshot per turn and inject it consistently across **foreground chat (DM & groups)**, **background sub-agents (`BackgroundTaskManager`)**, and **persistent goal wakeups (`GoalEngine`)**.
  - Include caller-accurate live facts (never secrets or host IPs/URLs):
    - **Sandbox**: whether enabled for this caller/scope, exact network status (`owner: direct network allowed` vs `member: offline/allowed`), command timeout ceiling, and external `/workspace` mount status.
    - **Execution budgets**: foreground vs background tool-iteration caps and whether `spawn_background_task` is available.
    - **Active capabilities & context index**: configured multimodal slots (`stt`/`tts`/`image`/`embedding`), active plugins/playbooks, active goals & running background tasks in this scope (titles + IDs), and top-level Knowledge Base file index (`global/*.md` + current scope).
- [x] **Memory Hygiene & Truth-Hierarchy Enforcement**
  - Declare an explicit precedence hierarchy in system prompts: **Live Runtime Snapshot > Current Tool Outputs > Latest Messages > Long-Term Memory / L1 Summary**.
  - Update `AutoExtractService` and `memory_save` guidance so transient system capabilities/limits (e.g. "sandbox has no network", "no pin tool", "no webhook") are never persisted into long-term memories.
  - Align ambiguous tool descriptions (e.g. `sandbox_exec` explicitly states owner direct network vs member default-offline) with the live snapshot.
- [x] **Configurable Foreground & Background Tool-Iteration Limits + Soft Handoff**
  - Add runtime settings `chatMaxIterations` (default **`15`**, range `1–50`, recommended presets `8` / `15` / `30` / `50`) and `bgMaxIterations` (default **`50`**, range `5–100`), hot-configurable in **System & Security → General** and via owner chat tools.
  - Add a soft budget warning before the final foreground round so the model can seamlessly hand off unfinished multi-step research to `spawn_background_task` instead of abruptly stopping.

---

### 3.2 Release highlights

Architectural details live in [spec.md](spec.md) and [plugin-sdk.md](plugin-sdk.md); full release notes live in [CHANGELOG.md](../CHANGELOG.md).

| Release | Highlights |
| --- | --- |
| **`v0.4.0`** | Platform-agnostic Cordis v4 core on `debian:13-slim` (non-root `10001`, 3 runtime deps, 5 env vars); fresh SQLite WAL schema `v1`; `<DATA_DIR>/.secret_key` + forced first-boot setup (Argon2id + RFC 6238 TOTP + `--reset-admin`); dynamic ESM plugin engine (`<sha256>.mjs`, `Bun.plugin` host singletons, 6 permission domains & approval); multi-instance `ChannelManager` + unified `/webhooks/channel/<id>` & `/ws/channel/<id>` ingress; 3-layer persona, `SKILL.md` skills, full MCP (`streamable-http`/`sse`/`stdio`), hot `ProxyRouter`, redacted SSE logs, playground; 7-section Svelte 5 Web Admin Console; 5 official channel plugins + 6 v2 feature/playbook plugins in `tgseek-plugins`. |
| **`v0.4.1`** | `DriverInfo.secretKinds` exposed from plugin manifests; credentials-first channel drawer with automatic Vault `kind` pre-fill, custom kind input, and mismatch warnings; create-disabled → release secrets → start ordering; Web Admin UI polish (template picker cards, fit-content segmented controls, wider button/switch spacing, accent swatches moved to **System & Security → General**). |
| **`v0.4.2`** | Proxied WebSocket facade (`ctx.ws.connect`) wired to `ProxyRouter` across all 5 WS channel plugins; persistent TOTP replay protection (`admin.totp_last_step`); opt-in owner-only assistant sandbox (`sandbox_exec` / file tools in `<DATA_DIR>/sandbox`, `git`/`curl`/`jq` in image); marketplace `SKILL.md` skill packs (SHA-256 verified, 4 official skills); official **WeCom (企业微信)** channel plugin (`channel-wecom`); opt-in live-platform acceptance script (`scripts/live-accept.ts`). |
| **`v0.4.3`** | `ChannelDirectory.getUserProfile` (`channel-telegram` v1.1.0 avatar + bio lookup), `mod_inspect_user` visual moderation tool, and per-chat opt-in join visual anti-spam (`profileCheckEnabled`); generic `awaiting_qr` inline SVG QR code binding UI with 2.5s auto-polling; official **Personal WeChat ClawBot** channel plugin (`channel-weixin`, Tencent iLink Bot API). |
| **`v0.4.4`** | Web Admin fallback model configuration (`PUT /api/llm/fallback`, `FallbackDrawer.svelte`); General tab first under System & Security; section header, two-column card and RBAC matrix alignment fixes; content-hashed asset URLs (`?v=<hash>`) with `Cache-Control: no-cache` and skill install fallback. |
| **`v0.4.5`** | Cross-platform message pinning (`ChannelModeration.pin`/`unpin`/`unpinAll`, `ctx.turn.replyToMessageId`, `mod_pin_message` group moderation tool) and `channel-telegram` v1.2.0 `unpinAllChatMessages` support. |
| **`v0.5.0`** | SDK v2.1 (`sendMedia`, `react`, `sendPoll`/`stopPoll`, `InboundAttachment`, `ChannelAdapter.tools` / `defineChannelTool` with multi-instance routing, core `chat_react` & `chat_send_poll`); all 7 official channel plugins upgraded to `v2.0.0` (including `channel-telegram` v2.0 Bot API 9.3–10.5 & 10 `tg_*` native tools); Sandbox v2 (`off`/`owner_dm`/`owner_anywhere`, `code` capability & isolated per-member workspaces with Linux Landlock ABI 1–6 launcher, cache env fixes, `sandbox_edit_file`, media artifact delivery via `sandbox_send_file`, optional `/workspace` mount); inbound GIFs & document excerpts / `.inbox/` staging; upgraded `FORMAT_RULES` and Web Admin Console (`code` RBAC column & Sandbox v2 panel). |
| **`v0.5.1`** | Persistent Memory v4 (schema `v2` SQLite FTS5 trigram + `memory_embeddings` RRF hybrid recall, `<DATA_DIR>/memory/` Markdown KB with `kb_list`/`kb_read`/`kb_write`/`kb_search` & Web Admin dual view); self-authoring `SKILL.md` (schema `v3` `skill_revisions` + `skill_drafts`, owner-only `skill_create`/`skill_update`, `learningMode` `auto`/`confirm` dual approval with interactive buttons & rollback UI); two-stage self-learning (schema `v4` `agent_traces`, post-turn `AutoExtractService`, daily deep `ReflectionService` writing `global/LESSONS.md` & proposing skills, `POST /api/agent/reflect`, `GET /api/agent/traces`). |
| **`v0.5.2`** | Core optional multimodal model slots (`stt`, `tts`, `image`, `embedding` reusing configured providers & `ProxyRouter`, inbound voice auto-transcription, `media_generate_image` & `media_generate_speech` tools, Memory v4 embedding indexing & recall, Models UI); Persistent Goals engine (schema `v5` `goals` & `goal_runs`, 30s heartbeat, `goal_manage` & `schedule_followup` tools, keyword/member-join/webhookTag event triggers, Automation → Goals UI); Hybrid async background sub-agents (`BackgroundTaskManager`, `spawn_background_task` / `manage_background_task`, Automation → Background Tasks live monitor); real-process `test/e2e-v050.test.ts` acceptance test. |
| **`v0.5.3`** | Feature plugin inbound webhooks (`/webhooks/plugin/<pluginId>[/<sub-path>]`), `api.goals.emitWebhook(tag, context)` (`GoalEngine.onWebhook`), and `api.notify.sendMarkdown(scopeKey, markdown)` gated by `permissions.automation` (`webhook`, `notify`, minimum risk `standard`); official **`webhook-ingress`** plugin (`v1.0.0`, Bearer / HMAC-SHA256 auth, dedup, smart Uptime Kuma / Alertmanager / Changedetection / JSON formatting, direct chat notify + goal wakeups, owner-only `webhook_*` tools). |
| **`v0.5.4`** | Unified live runtime snapshot (`buildRuntimeSnapshot`) shared across foreground DM/groups, background sub-agents and persistent goal wakeups with explicit truth hierarchy above long-term memory/summaries; memory hygiene in `AutoExtractService` / `memory_save` and clarified `sandbox_exec` network wording; configurable `chatMaxIterations` (default `15`, `1–50`) and `bgMaxIterations` (default `50`, `5–100`) in **System & Security → General** and via owner-only `sys_runtime_config` chat tool, plus soft handoff hint before the final foreground round. |
| **`v0.5.5`** | Per-slot output token defaults (`16384` for `chat`/`digest`/`planner`, `120s` timeout) with `SlotDrawer` placeholder fallback and honest `finish=length` truncation reporting; full Web Admin long-content layout & overflow fix across all 7 sections (`.clamp-1/2/3`, `.table-wrap`, `.cell-*` utilities, live `BackgroundTaskDrawer`, fixed catalog/KB/drawer/card overflows). |
| **`v0.5.6`** | Immediate model cooldown recovery: auto-clear provider cooldown on passing probe or slot assignment, `POST /api/llm/cooldowns/clear` + **Clear cooldown** button in **Models → Fallback chain**, `sys_fallback_manage(action="clear_cooldown")` and `sys_runtime_config(clearCooldown=true)` (DM & groups), plus clearer "Selected backup" / "当前备用" label. |
| **`v0.5.7`** | Fixed `.table td.cell-nowrap` text overlap regression and added CI-gated headless Chromium Playwright UI E2E (`pnpm run test:ui-e2e`, 27 screen + 21 table checks at 1440×900 & 820×900); standardized `LogTerminal` spacing and typed `key=value` syntax highlighting; widened Telegram `<pre>` table width threshold to 52; `github-watch` v2.1.0 skips feature-disabled repos without false coverage-gap warnings or blocking baselines and compacts the Star table. |
| **`v0.5.8`** | Mobile-first Web Admin top bar + slide-over navigation drawer (`<= 860px`, zero nav scrollbar), phone (`<= 640px`) responsive stacking and extreme long-text overflow hardening across all 7 sections, plus `390×844` mobile emulation & clipped-control checks in `pnpm run test:ui-e2e`. |
| **`v0.5.9`** | Console-wide Web Admin audit: unsaved-edit guards on drawers, editors, navigation and page unload; field-level validation errors; localized API error codes (`INVALID_INPUT` + `field`, `INTERNAL`); changed-fields-only saves; enum names, cron text with time zone and English plural forms; toast, focus, forced-colors and live-log polish; a masked provider base URL no longer overwrites the stored one. |
| **`v0.6.0`** | Foundation of the `v0.6` line (schema `v6`): session transcript with per-lane privacy (`session_events`, `GET /api/sessions`, a read-only Sessions view); context budget presets capped at half of the model's window, model limits and token calibration; `ContextCompactor` in place of the rolling summary, with a memory flush and one retry on a provider's context-overflow refusal; reply time limit with a soft deadline that hands work to a background task, read-only tools in parallel; every model-facing text in English in three cache-ordered prompt layers; `pnpm run eval:prompts` and `pnpm run docs:check`; hygiene fixes FX-1 – FX-7; the user guide (`docs/guide/`). |
| **`v0.6.1`** | Layered memory and knowledge (schema `v7`): a self-stated profile per person with an audience rule; retired memories restorable for 30 days; one write path with `ADD` / `UPDATE` / `SUPERSEDE` / `NOOP` decisions limited in code; recall with relevance floors; standing notes; episodes of earlier work with `session_search`; keyword history search for members; a knowledge base with heading-aware index, hybrid search, import (Markdown, text, HTML, CSV, JSON, DOCX, PDF through a model), cited answers, strict mode and sharing of global documents; optional `fast` and `agent` slots with stand-ins; usage by purpose; retired official extensions pointed out; the items carried over from `v0.6.0` except the scorecard. |
| **`v0.6.2`** | Learning and evolution (schema `v8`): an outcome for every turn with corrections, praise, reactions, repeated requests and tool errors as signals; lessons with reach, origin, evidence and confidence, picked per message, with `LESSONS.md` as their mirror; reach decided in code from the origin of the evidence (owner, moderator, member; autonomous runs and tool output teach nothing) and screening of learned text; the skill lifecycle (a draft after the second similar multi-step task, revisions, retirement, a catalog chosen by relevance and track record); owner-preference proposals; reflection split by whose evidence it is; the learning ledger with approve, reject and undo, a mode per kind, a switch per conversation, a daily learning budget and a weekly summary; the inbound `reaction` event with `channel-telegram`, `channel-discord`, `channel-slack` and `channel-feishu` `v2.1.0`; the **Learning** tab and the dashboard figures. |
| **`v0.6.3`** | Streaming, search and onboarding (no schema change): streamed answers on all four protocols (draft frames in a direct chat, throttled edits of the placeholder in a group, a localized status line while tools run, a stopped draft kept as the reply, previews that never show the beginning of a protected value); engagement modes `followup` (default in groups) and `strict`, decided by rules; `web_search` over SearXNG, Brave, Tavily or the chat model provider's own search, with the key released only to `tool:web_search`, a per-chat rate limit and cited sources; `web_fetch_clean` for everyone with `chat`, with main-content extraction, paging, a cache per route and a connection pinned to the checked address; one choice per group for who may talk, the notice to members of a closed group with buttons for the owners, two dashboard steps, the test message and health hints; notices and API errors in Simplified Chinese and English (`src/i18n/`); the Conversation drawer, the Web search page and the default notice language in the console; `channel-telegram` `v2.2.0`; the user guide pages on access and web search. |
| **`v0.6.4`** | Plugin SDK 2.2 (schema `v9`): slash commands, message, member and reaction events, buttons, model calls on the `fast` slot within a daily budget per plugin, history, memory through the core write path, bundled skills, search and knowledge-import providers; a plugin acts only where it is switched on, and one that reads conversations is on nowhere by default (`plugin_scopes`, tool `plugin_scope`); the core command router (`/help`, `/me`, `/forget`); `@tgseek/sdk` and `create-tgseek-plugin` built from `src/sdk/contract/` with six templates, the `tgseek-plugin` build and development tool and a development mode bound to the approved permissions; `deprecated` marketplace items; `kb-sync` `v1.0.0`, `feed-watch` `v1.0.0` and `channel-telegram` `v2.3.0`; the generated reference (`docs/reference/`) and the plugin pages of the user guide; an independent review with its hardening; the npm job as a trusted publisher. |

> **Pre-v0.4 history (`v0.1.0` – `v0.3.3`)**: Telegram-only single-binary architecture with an incompatible schema and `.env` layout (no migration path to v0.4.x). See [CHANGELOG.md](../CHANGELOG.md) for historical notes.

---

## 4. Release Checklist

Before pushing any `vX.Y.Z` tag:

- [ ] Plugin repository first: open a pull request in `DejavuMoe/tgseek-plugins` for every pending plugin change and merge it into `master`. Only then move the `plugins` submodule pointer in `tgseek` to that `master` commit and go on with the release.
- [ ] If anything that goes into the npm packages changed since the previous tag (`src/sdk/contract/`, `src/sdk/testing/`, `packages/sdk/`, `packages/create-tgseek-plugin/`), raise `SDK_VERSION` and the versions that follow it (§4.1). `pnpm run release:check` and the tag build refuse the release otherwise.
- [ ] If the version in `packages/sdk/package.json` or `packages/create-tgseek-plugin/package.json` is not on npm yet, prepare its publication (§4.1).
- [ ] Bump `package.json` `version` (and `TGSEEK_VERSION` in `.env.example` / `README*.md` if applicable).
- [ ] Move `[Unreleased]` into `## [vX.Y.Z] - YYYY-MM-DD` in both `CHANGELOG.md` and `docs/zh-CN/CHANGELOG.md`, including exact `### Configuration Changes` / `### 配置变更` diffs for `compose.yaml` and `.env.example`.
- [ ] Update the baseline in `docs/roadmap.md` and `docs/zh-CN/roadmap.md`.
- [ ] Run `pnpm run build:ui`, `pnpm run typecheck`, `pnpm test`, `pnpm run build`, `pnpm run release:check`, and `bash scripts/smoke.sh` (on Linux/WSL).
- [ ] From `v0.6.0`: run `pnpm run docs:check`, and attach a `pnpm run eval:prompts` scorecard from at least two model families to the release (§1.6).
- [ ] Push annotated tag `vX.Y.Z`; verify CI publishes the GHCR multi-arch image, the GitHub Release archive and, when their version is new, the two npm packages with their provenance checked.

### 4.1 Publishing the npm packages

`@tgseek/sdk` and `create-tgseek-plugin` are published only by the `npm` job of `.github/workflows/ci.yml`: on a release tag (not a pre-release) or in a run started by hand on `master`, and only a version the registry does not have. Nobody publishes from a workstation.

The job publishes as an npm [trusted publisher](https://docs.npmjs.com/trusted-publishers). npm exchanges the job's OIDC token for a credential that lives a few minutes and attaches provenance, so no registry token is stored anywhere. The job installs and builds nothing; it uploads the tarballs that the `sdk-pack` job packed.

**The first publication of a package name** (once: npm can attach a trusted publisher only to a package that exists).

1. On npmjs.com, create the organization `tgseek` (the free plan; it owns the scope `@tgseek`).
2. Create a granular access token: packages and scopes "Read and write (publish and stage)" for all packages (a name that does not exist yet cannot be selected), "Bypass two-factor authentication" on, the shortest expiry offered. The bypass is off unless you tick it, and without it the publish stops with `EOTP`.
3. Add it as the Actions secret `NPM_TOKEN` of `DejavuMoe/tgseek`. It is written nowhere else, and it is never an application variable.
4. Push the release tag. The job uses the token only for a name the registry does not have, and says so in a warning. If the release is already out, start the workflow by hand on `master` instead (`gh workflow run ci.yml --ref master`, or **Run workflow** on the Actions page): it runs the tests, packs both packages from `master` and publishes the versions the registry does not have; it builds no image and makes no release. Do it while `master` still carries the SDK version of that release. Otherwise the next release tag publishes whatever the registry still lacks.
5. The same day: revoke the token on npmjs.com, delete the secret, and for each package choose Settings → Publishing access → "Require two-factor authentication and disallow tokens".

npm has announced that a token which bypasses two-factor authentication will lose direct publishing ([target: January 2027](https://github.blog/changelog/2026-07-31-restricting-npm-bypass-2fa-granular-access-tokens/)). The two existing packages are not affected, because they publish as a trusted publisher. A new package name after that date needs another first step, to be worked out when one is added.

If the job fails with `TLOG_CREATE_ENTRY_ERROR`, the transparency log that records provenance refused the entry. Nothing was uploaded for that package: run the failed job again (`gh run rerun <run-id> --failed`); a version the registry already has is skipped.

**Every later version.**

A release raises the SDK version when anything that goes into the packages changed since the previous tag: `src/sdk/contract/`, `src/sdk/testing/`, `packages/sdk/` and `packages/create-tgseek-plugin/` (templates and READMEs included), and the `LICENSE` and `NOTICE` files the builds copy in. The job publishes only a version the registry does not have, so without the raise it skips both packages and npm keeps serving the old ones. Raise `SDK_VERSION` in `src/sdk/contract/manifest.ts` (a patch for a fix, a minor version for a new ability), the `version` of both `package.json` files and the `@tgseek/sdk` range of the templates; `test/sdk-package.test.ts` checks that they agree. `pnpm run release:check` runs `scripts/check-sdk-version.ts` and the tag build runs it again: it refuses a tag whose package files changed while `SDK_VERSION` did not, and a version that goes down. A pre-release tag is never the base it compares with. `test/sdk-version.test.ts` checks that the package sources import nothing from the repository outside that list.

1. Check the trusted publisher of both packages with `npm trust list <package>`. If one is missing, add it: package → Settings → Trusted Publisher → GitHub Actions, with organization or user `DejavuMoe`, repository `tgseek`, workflow filename `ci.yml`, no environment, and `npm publish` allowed. Both were added on 2026-12-12. From a signed-in terminal the same is `npm trust github <package> --repo DejavuMoe/tgseek --file ci.yml --allow-publish`.
2. Add it at most two days before the tag: a new trusted publisher expires unless it publishes within two days. Once it has published, it stays, and only the check of step 1 is left.
3. Push the tag. If the job fails because the trusted publisher is missing or has expired, add it and run the job again (or start the workflow by hand on `master`); the image and the GitHub release do not wait for it.
4. After each upload the job reads the version back from the registry and checks its provenance: a SLSA statement over the exact bytes it uploaded, made by this repository's `ci.yml` at the ref of the run. It waits up to five minutes for the registry. If the check fails, the version is already public and cannot be published again: look at it on npmjs.com, and if it is not what CI built, deprecate it (`npm deprecate`) and publish the next patch version. Running the job again does not hide the failure: a version the registry already has with the same bytes as this run's tarball is checked again (any ref of this repository's `ci.yml` is accepted then, since a later release may carry an unchanged package).

The trusted publisher is bound to the repository name, to the workflow file name `ci.yml` and to the `repository.url` of both `package.json` files, and it needs a GitHub-hosted runner and npm 11.5.1 or later (the Node pinned in `mise.toml` brings it). Change any of these only together with the trusted publisher.

A stricter choice is to leave `npm publish` off in the trusted publisher. The job then has to run `npm stage publish`, and a maintainer approves each version with two-factor authentication (`npm stage approve`).

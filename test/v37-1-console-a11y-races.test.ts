/**
 * v0.6.37 Track 1: console accessibility and race fixes. A hold button answers a bare click (screen reader, voice
 * control, switch access) with a confirmation dialog; the MCP tab locks every control of a server while any change of
 * it is on its way; provider, model and secret deletes are refused while the same one is on its way; the memory list
 * never shows the previous category's rows and keeps its loaded pages after a change; the consolidation statistics
 * take only the newest answer; the open mobile navigation drawer is modal; long sandbox file names carry a tooltip and
 * the files toolbar wraps below 1180px; the drawer focus trap counts summaries, selects and editable regions; the
 * plugin drawer keeps its conversation list when a switch lands during a reload. The browser run
 * (`scripts/ui-e2e.ts`) checks the same at three widths.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { clickFallback, holdReducer, type HoldPhase } from "../web-admin/src/lib/hold";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import { exclusive } from "../web-admin/src/lib/inflight";
import { MEMORY_LIST_MAX, reloadLimit, rowsFor } from "../web-admin/src/views/agent/memory-list";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(ROOT, "web-admin/src", path), "utf8");
const en = EN as Record<string, string>;
const zh = ZH as Record<string, string>;

const HOLD = read("components/HoldButton.svelte");
const MCP = read("views/extensions/McpTab.svelte");
const MODELS = read("views/Models.svelte");
const VAULT = read("views/system/VaultTab.svelte");
const MEMORY = read("views/agent/MemoryPanel.svelte");
const CONSOLIDATION = read("views/agent/ConsolidationCard.svelte");
const APP = read("App.svelte");
const FILES = read("views/system/SandboxFilesPanel.svelte");
const DRAWER = read("components/Drawer.svelte");
const PLUGIN = read("views/extensions/PluginDetailDrawer.svelte");

describe("hold button: a bare click asks instead", () => {
  const base = { detail: 0, pressed: false, phase: "idle" as HoldPhase, confirming: false, disabled: false };

  test("a click with no press before it (assistive technology) opens the confirmation", () => {
    expect(clickFallback(base)).toBe("confirm");
    expect(clickFallback({ ...base, phase: "hint" })).toBe("confirm");
  });

  test("a mouse tap keeps showing the hint", () => {
    expect(clickFallback({ ...base, detail: 1 })).toBe("ignore");
    expect(clickFallback({ ...base, detail: 1, phase: "hint" })).toBe("ignore");
  });

  test("a click that follows a real pointer or key press belongs to the hold", () => {
    expect(clickFallback({ ...base, pressed: true })).toBe("ignore");
    expect(clickFallback({ ...base, pressed: true, phase: "hint" })).toBe("ignore");
  });

  test("never twice: not while the dialog is open, acting, done, held or disabled", () => {
    expect(clickFallback({ ...base, confirming: true })).toBe("ignore");
    for (const phase of ["holding", "busy", "done", "gone"] as HoldPhase[]) expect(clickFallback({ ...base, phase })).toBe("ignore");
    expect(clickFallback({ ...base, disabled: true })).toBe("ignore");
  });

  test("an agreed dialog acts once, from idle or the hint only", () => {
    expect(holdReducer("idle", { type: "confirmed" })).toEqual({ next: "busy", effects: [{ type: "clear" }, { type: "fire" }] });
    expect(holdReducer("hint", { type: "confirmed" }).next).toBe("busy");
    expect(holdReducer("idle", { type: "confirmed", disabled: true })).toEqual({ next: "idle", effects: [] });
    for (const phase of ["holding", "busy", "done", "gone"] as HoldPhase[]) {
      expect(holdReducer(phase, { type: "confirmed" }).effects.some((effect) => effect.type === "fire")).toBe(false);
    }
  });

  test("the hold itself is unchanged: a press then the timer acts, a release before it hints", () => {
    expect(holdReducer("idle", { type: "press" }).next).toBe("holding");
    expect(holdReducer("holding", { type: "elapsed" })).toEqual({ next: "busy", effects: [{ type: "clear" }, { type: "fire" }] });
    expect(holdReducer("holding", { type: "release" }).next).toBe("hint");
  });

  test("the component wires the click path to a danger confirmation and keeps the hold handlers", () => {
    expect(HOLD).toContain("onclick={click}");
    expect(HOLD).toContain("clickFallback({ detail: event.detail, pressed, phase, confirming, disabled })");
    expect(HOLD).toContain('confirmAction({ danger: true, title: t("hold.confirmTitle", { action: name ?? label }), body: t("hold.confirmBody"), confirmLabel: label })');
    expect(HOLD).toContain('send({ type: "confirmed", disabled })');
    for (const handler of ["onpointerdown=", "onpointerup={release}", "onkeydown={keydown}", "onkeyup={keyup}"]) expect(HOLD).toContain(handler);
  });

  test("both languages word the dialog, with no middle dot", () => {
    for (const table of [en, zh]) {
      expect(table["hold.confirmTitle"]).toContain("{action}");
      expect(table["hold.confirmBody"]!.length).toBeGreaterThan(0);
      for (const key of ["hold.confirmTitle", "hold.confirmBody"]) expect(table[key]).not.toContain("\u00b7");
    }
    expect(en["hold.confirmTitle"]!.replace("{action}", "Delete goal")).toBe("Delete goal?");
    expect(zh["hold.confirmTitle"]!.replace("{action}", "删除目标")).toBe("删除目标？");
  });
});

describe("MCP tab: one lock per server", () => {
  test("the lock covers a server change, the ask list and tool saves", () => {
    expect(MCP).toContain("return Boolean(busy[id] || askBusy[id] || toolSaves[id]);");
    expect(MCP).toContain("const askLocked = (id: string) => locked(id);");
  });

  test("every server control and every tool switch waits for it", () => {
    expect(MCP).toContain("{@const saving = busy[key] || locked(server.id)}");
    expect(MCP).toContain("disabled={locked(server.id) || !server.enabled}");
    expect(MCP.match(/disabled=\{locked\(server\.id\)\}/g)?.length).toBe(3);
    // No control is left behind on the old, partial locks.
    expect(MCP).not.toContain("disabled={busy[server.id] || askBusy[server.id]");
    expect(MCP).not.toContain("busy[key] || askBusy[server.id]}");
  });

  test("each change refuses to start while the server is locked, and a delete holds the lock", () => {
    expect(MCP).toMatch(/async function sync\(server: McpServerView\) \{\n\s+if \(locked\(server\.id\)\) return;/);
    expect(MCP).toMatch(/confirmLabel: t\("common\.disable"\),\n\s+\}\)\)\) return;\n\s+if \(locked\(server\.id\)\) return;/);
    expect(MCP).toContain("if (busy[key] || locked(server.id)) return;");
    expect(MCP).toMatch(/async function remove\(server: McpServerView\) \{\n\s+busy\[server\.id\] = true;/);
  });
});

describe("deletes on their way are refused", () => {
  test("a key is held while the work runs and given back after, also on failure", async () => {
    const keys = new Set<string>();
    let release!: () => void;
    const first = exclusive(keys, "provider:a", () => new Promise<void>((done) => { release = done; }));
    expect(keys.has("provider:a")).toBe(true);
    let ran = false;
    expect(await exclusive(keys, "provider:a", async () => { ran = true; })).toBe(false);
    expect(ran).toBe(false);
    expect(await exclusive(keys, "provider:b", async () => {})).toBe(true);
    release();
    expect(await first).toBe(true);
    expect(keys.size).toBe(0);
    await expect(exclusive(keys, "x", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(keys.has("x")).toBe(false);
  });

  test("provider and model deletes check before asking and disable their button", () => {
    expect(MODELS).toContain("const deleting = new SvelteSet<string>();");
    expect(MODELS).toMatch(/async function deleteProvider\(provider: Provider\) \{\n\s+const key = providerKey\(provider\);\n\s+if \(deleting\.has\(key\)\) return;/);
    expect(MODELS).toMatch(/async function deleteModel\(provider: Provider, model: ProviderModel\) \{\n\s+const key = modelKey\(provider, model\);\n\s+if \(deleting\.has\(key\)\) return;/);
    expect(MODELS).toContain("await exclusive(deleting, key, async () => {");
    expect(MODELS).toContain("disabled={deleting.has(providerKey(provider))}");
    expect(MODELS).toContain("disabled={deleting.has(modelKey(provider, model))}");
  });

  test("secret prune and delete do the same, and wait for each other", () => {
    expect(VAULT).toContain("const requests = new SvelteSet<string>();");
    expect(VAULT).toMatch(/async function prune\(secret: Secret\) \{\n\s+if \(inFlight\(secret\)\) return;/);
    expect(VAULT).toMatch(/async function removeSecret\(secret: Secret\) \{\n\s+if \(inFlight\(secret\)\) return;/);
    expect(VAULT).toContain("await exclusive(requests, pruneKey(secret), async () => {");
    expect(VAULT).toContain("await exclusive(requests, deleteKey(secret), async () => {");
    expect(VAULT.match(/disabled=\{!configured \|\| inFlight\(secret\)\}/g)?.length).toBe(2);
  });

  test("the key is held from the confirmation on, so a second click never opens a second dialog", async () => {
    const keys = new Set<string>();
    let dialogs = 0;
    let answer!: (ok: boolean) => void;
    let sent = 0;
    // The handlers' shape: ask inside `exclusive`, act only on yes.
    const handler = () => exclusive(keys, "provider:a", async () => {
      dialogs++;
      if (!(await new Promise<boolean>((resolve) => { answer = resolve; }))) return;
      sent++;
    });
    const first = handler();
    expect(await handler()).toBe(false);
    expect(dialogs).toBe(1);
    answer(false);
    expect(await first).toBe(true);
    expect(sent).toBe(0);
    expect(keys.has("provider:a")).toBe(false);
    // Declined, the key is back: the next click asks again and can go through.
    const again = handler();
    expect(dialogs).toBe(2);
    answer(true);
    await again;
    expect(sent).toBe(1);
    expect(keys.size).toBe(0);
  });

  test("every handler asks inside its guard, never before it", () => {
    const inside = (source: string, guard: string, confirm: string) => {
      const at = source.indexOf(guard);
      expect(at).toBeGreaterThan(-1);
      expect(source.slice(at + guard.length).trimStart().startsWith(confirm)).toBe(true);
    };
    inside(MODELS, "await exclusive(deleting, key, async () => {", 'if (!(await confirmAction({ title: t("providers.deleteTitle"');
    expect(MODELS.split("await exclusive(deleting, key, async () => {")[2]!.trimStart().startsWith('if (!(await confirmAction({ title: t("catalog.removeTitle"')).toBe(true);
    inside(VAULT, "await exclusive(requests, pruneKey(secret), async () => {", 'if (!(await confirmAction({ title: t("vault.pruneTitle"');
    inside(VAULT, "await exclusive(requests, deleteKey(secret), async () => {", 'if (!(await confirmAction({ title: t("vault.deleteTitle"');
    // No dialog is opened outside a guard in either file.
    for (const source of [MODELS, VAULT]) {
      for (const title of ["providers.deleteTitle", "catalog.removeTitle", "vault.pruneTitle", "vault.deleteTitle"]) {
        const at = source.indexOf('confirmAction({ title: t("' + title + '"');
        if (at === -1) continue;
        expect(source.slice(Math.max(0, at - 120), at)).toContain("async () => {");
      }
    }
  });

  test("the list is reloaded before the key is given back", () => {
    for (const source of [MODELS, VAULT]) {
      expect(source).toContain("      await load();\n    });");
    }
  });
});

describe("memory list", () => {
  test("rows show only for the category they were loaded for", () => {
    const rows = [{ id: 1 }, { id: 2 }];
    expect(rowsFor(rows, "", "")).toBe(rows);
    expect(rowsFor(rows, "fact", "fact")).toBe(rows);
    expect(rowsFor(rows, "", "preference")).toEqual([]);
    expect(rowsFor(rows, null, "")).toEqual([]);
  });

  test("a reload after a change keeps the loaded pages, within the service's limit", () => {
    expect(MEMORY_LIST_MAX).toBe(200);
    expect(reloadLimit(0, 100)).toBe(100);
    expect(reloadLimit(37, 100)).toBe(100);
    expect(reloadLimit(150, 100)).toBe(150);
    expect(reloadLimit(320, 100)).toBe(200);
  });

  test("the service accepts at most 200 rows per request", () => {
    const routes = readFileSync(resolve(ROOT, "src/web-admin/routes.ts"), "utf8");
    expect(routes).toContain('const limit = () => validate(z.coerce.number().int().min(1).max(200), query.get("limit") ?? 50);');
  });

  test("the panel tracks the loaded category and reloads with the kept page count", () => {
    expect(MEMORY).toContain("let loadedCategory = $state<string | null>(null);");
    expect(MEMORY).toContain("const rows = $derived(rowsFor(memories, loadedCategory, category));");
    expect(MEMORY).toContain("loadedCategory = wanted;");
    expect(MEMORY).toContain("hasMore = batch.length === limit;");
    expect(MEMORY).toContain("void load(false, current ? reloadLimit(memories.length, PAGE) : PAGE);");
    expect(MEMORY).toContain("const visible = $derived(rows.filter(");
    expect(MEMORY).toContain("{:else if loaded && current}");
    expect(MEMORY).toContain("{#if hasMore && current}");
  });
});

describe("consolidation statistics", () => {
  test("only the newest request writes, and leaving the card cancels it", () => {
    expect(CONSOLIDATION).toContain("const statsGuard = latest();");
    expect(CONSOLIDATION).toContain("const ticket = statsGuard.begin();");
    expect(CONSOLIDATION).toContain('api<{ scopes: ScopeStats[] }>("memories/scopes", "GET", undefined, ticket.signal)');
    expect(CONSOLIDATION).toContain("if (!alive || !ticket.current()) return;");
    expect(CONSOLIDATION).toContain("if (alive && ticket.current()) statsError = errorText(err);");
    expect(CONSOLIDATION).toContain("$effect(() => () => { alive = false; clearTimeout(timer); statsGuard.cancel(); });");
  });
});

describe("mobile navigation drawer", () => {
  test("everything outside it is inert while it is open", () => {
    expect(APP).toContain('<div class="workbench" inert={menuOpen}>');
    expect(APP).toContain('<header class="mobile-bar" inert={menuOpen}>');
    expect(APP).toContain('<a class="skip-link" href="#main" inert={menuOpen}');
  });

  test("it is a modal dialog only while open", () => {
    expect(APP).toContain('role={menuOpen ? "dialog" : undefined} aria-modal={menuOpen ? "true" : undefined}');
    expect(APP).toContain('aria-label={menuOpen ? t("nav.main") : undefined}');
  });

  test("focus goes back to the menu button once the bar is live again", () => {
    expect(APP).toContain("void tick().then(() => menuButton?.focus());");
  });
});

describe("sandbox files", () => {
  test("file and folder names carry their full text", () => {
    expect(FILES).toContain('title={entry.name + "/"} onclick={() => open(join(entry.name))}><span class="truncate">{entry.name}/</span>');
    expect(FILES).toContain('title={entry.name} onclick={() => show(entry.name)}><span class="truncate">{entry.name}</span>');
  });

  test("the toolbar wraps below 1180px, not only below the drawer breakpoint", () => {
    expect(FILES).toMatch(/@media \(max-width: 1180px\) \{\n\s+\.sfiles-bar \{ flex-wrap: wrap; \}/);
    expect(FILES).not.toContain("@media (max-width: 860px) {\n    .sfiles-bar");
  });
});

describe("drawer focus trap", () => {
  const selector = DRAWER.match(/export const FOCUSABLE = \[([\s\S]*?)\]\.join/)?.[1] ?? "";
  const parts = [...selector.matchAll(/"([^"]+)"/g)].map((match) => match[1]);

  test("summary, select and editable regions count, disabled controls do not", () => {
    for (const part of ["summary", "select:not(:disabled)", "[contenteditable='true']", "button:not(:disabled)", "input:not(:disabled)", "textarea:not(:disabled)", "a[href]", "[tabindex]:not([tabindex='-1'])"]) {
      expect(parts).toContain(part);
    }
    expect(DRAWER).toContain("querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0)");
  });
});

describe("plugin drawer conversation list", () => {
  test("the list has its own counter and is kept before the runtime's check", () => {
    expect(PLUGIN).toContain("let chatsCounter = 0;");
    expect(PLUGIN).toContain("const mineChats = ++chatsCounter;");
    const kept = PLUGIN.indexOf("if (listed && mineChats === chatsCounter) chats =");
    const dropped = PLUGIN.indexOf("if (mine !== counter) return;", kept === -1 ? 0 : kept - 400);
    expect(kept).toBeGreaterThan(-1);
    expect(dropped).toBeGreaterThan(kept);
  });
});

describe("console invariants", () => {
  test("no markup injection and no middle dot in the touched files", () => {
    for (const source of [HOLD, MCP, MODELS, VAULT, MEMORY, CONSOLIDATION, APP, FILES, DRAWER, PLUGIN, read("lib/hold.ts"), read("lib/inflight.ts"), read("views/agent/memory-list.ts")]) {
      expect(source).not.toMatch(/\{@html|innerHTML|outerHTML|insertAdjacentHTML/);
      expect(source).not.toContain("\u00b7");
    }
  });
});

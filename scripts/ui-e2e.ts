import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page, type Route } from "playwright";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import {
  CHANNEL_NAMES, PERSONA_REPEAT_RULE, ENDED_GOAL_TITLE, ENDED_JOB_TITLE, EPISODE_TITLE, GOAL_TITLE, GROUP_TITLE, JOB_TITLE, KB_PATHS, KB_SOURCE_GROUP, KB_SOURCE_NAME, LEARNING_FACT, LEARNING_PENDING, LESSON_TEXT, LONG_MODEL, MEMBER_ID,
  MEDIA_PROVIDER, MEMBER_LESSON, MEMORY_FACT, MODEL_IDS, MUSIC_MODEL, OWNER_NAMES, PASSWORD, PERSON_NAME, PRIVATE_FACT, PROFILE_FACT, PROVIDER_KEY, PURPOSES, RETIRED_FACT, RETIRED_LESSON,
  CHANNEL_PLUGIN_DESCRIPTION_ZH, GONE_PLUGIN_ID, GONE_SECRET_NAME, RETIRED_PLUGIN_ID, RETIRED_SKILL_NAME, SECRET_NAME, SKILL_NAME, SPEECH_MODEL,
  TASK_SUMMARY, TASK_TITLE, TRANSCRIPT_REPLY, UNBROKEN_MODEL, UNBROKEN_TITLE, URL_FACT, USERNAME, VIDEO_MODEL,
  seedBackgroundTask, seedStorage, startModelFixture,
} from "./ui-e2e-fixture";
import { measureLayout } from "./ui-e2e-geometry";

/**
 * A dictionary that refuses a key it does not hold. A text that is `undefined` would reach a locator as "no name",
 * which matches anything or waits for the timeout; a missing key stops the run where it is read instead.
 */
function strict<T extends Record<string, string>>(language: string, table: T): T {
  return new Proxy(table, {
    get(target, key, receiver) {
      const text: unknown = Reflect.get(target, key, receiver);
      if (typeof key === "string" && text === undefined) throw new Error(`ui-e2e: the ${language} dictionary has no key "${key}"`);
      return text;
    },
  });
}
const zh = strict("zh", ZH);
const en = strict("en", EN);
/** A text with its values, as the console words it: an English text with two forms takes the one for `n`. */
function say(table: Record<string, string>, key: string, values: Record<string, string | number> = {}): string {
  const text = table[key]!;
  const [one, other = one] = text.split("|") as [string, string?];
  const form = values.n === undefined ? text : Number(values.n) === 1 ? one : other;
  return form.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? ""));
}
/** A size as the console writes it (`size` in web-admin/src/lib/format.ts): B, KiB, MiB, GiB with a no-break space. */
function sizeText(n: number): string {
  const nbsp = String.fromCharCode(0xa0);
  if (n < 1024) return n + nbsp + "B";
  const kib = n / 1024;
  if (kib < 1023.5) return Number(kib.toFixed(kib < 10 ? 1 : 0)) + nbsp + "KiB";
  const mib = kib / 1024;
  if (mib < 1023.95) return Number(mib.toFixed(1)) + nbsp + "MiB";
  const gib = mib / 1024;
  return Number(gib.toFixed(gib < 10 ? 2 : 1)) + nbsp + "GiB";
}
/** The named fields of an answer, to compare a part of it. */
function fields(value: unknown, ...names: string[]): Record<string, unknown> {
  return Object.fromEntries(names.map((name) => [name, (value as Record<string, unknown>)[name]]));
}

async function startApp(dataDir: string) {
  const hostEnv = Object.fromEntries(["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE"]
    .flatMap((name) => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  const child = Bun.spawn([process.execPath, "run", "src/index.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { ...hostEnv, DATA_DIR: dataDir, ADMIN_WEB_BIND: "127.0.0.1", ADMIN_WEB_PORT: "0", TZ: "UTC" },
    stdout: "pipe", stderr: "inherit",
  });
  let stdout = "";
  const collect = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
  })();

  async function stop() {
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
    try {
      await child.exited;
      await collect;
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const deadline = Date.now() + 20_000;
    do {
      const port = /"msg":"web admin listening"[^\n]*"port":(\d+)/.exec(stdout)?.[1];
      if (port && stdout.includes('"msg":"tgseek ready"')) return { baseURL: "http://127.0.0.1:" + port, stop };
      if (child.exitCode !== null) break;
      await Bun.sleep(50);
    } while (Date.now() < deadline);
    throw new Error("tgseek did not become ready:\n" + stdout);
  } catch (error) {
    await stop();
    throw error;
  }
}

async function login(page: Page): Promise<string> {
  await page.goto("/");
  const form = page.locator("form.login-card");
  await form.getByLabel(zh["login.username"], { exact: true }).fill(USERNAME);
  await form.getByLabel(zh["login.password"], { exact: true }).fill(PASSWORD);
  const [response] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/login" && response.request().method() === "POST"),
    form.getByRole("button", { name: zh["login.submit"], exact: true }).click(),
  ]);
  assert.equal(response.status(), 200, "UI login status");
  const session = await response.json() as { authenticated: boolean; scope: string; csrfToken: string };
  assert.equal(session.authenticated, true);
  assert.equal(session.scope, "admin");
  return session.csrfToken;
}

/** Optional directory for a screenshot of every checked screen (manual review only). */
const SHOTS = process.env.UI_E2E_SCREENSHOTS;

/** What the floating Select menu measured at each size (printed with the size's summary). */
const selectMetrics: string[] = [];

/** Same breakpoint as the console's stylesheet: at or below it the sidebar is a slide-over drawer. */
const NARROW = 860;

async function verifyViewport(page: Page, width: number, height: number, browserErrors: string[]) {
  const narrow = width <= NARROW;
  const main = page.locator("main.main");
  const heading = (name: string) => main.getByRole("heading", { name, exact: true });
  const visibleText = (value: string) => main.getByText(value, { exact: true });
  const tableRows = main.locator("table tbody tr");
  const tallies = { screens: 0, tables: 0, scrollableTables: 0 };
  const violations: string[] = [];
  async function check(label: string, minimumTables = 0) {
    const layout = await page.evaluate(measureLayout);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, width + "x" + height + "-" + String(tallies.screens).padStart(2, "0") + "-" + label.replace(/[^\p{L}\p{N}]+/gu, "_") + ".png") });
    assert.ok(layout.tables >= minimumTables, label + " rendered too few tables: " + layout.tables);
    tallies.screens++;
    tallies.tables += layout.tables;
    tallies.scrollableTables += layout.scrollableTables;
    violations.push(...layout.errors.map((problem) => label + ": " + problem));
    violations.push(...browserErrors.splice(0).map((problem) => label + ": " + problem));
  }
  // A CSS locator: while the drawer is open the bar that holds this button is inert (v0.6.37).
  const menuButton = page.locator("header.mobile-bar button.mobile-menu");
  const sidebar = page.locator("aside.sidebar");
  async function assertMenuClosed(how: string) {
    await sidebar.waitFor({ state: "hidden" });
    assert.equal(await menuButton.getAttribute("aria-expanded"), "false", "Menu closes on " + how);
    assert.equal(await page.locator(".nav-backdrop").count(), 0, "Backdrop removed on " + how);
  }
  async function openMenu() {
    await menuButton.click();
    await sidebar.waitFor({ state: "visible" });
    assert.equal(await menuButton.getAttribute("aria-expanded"), "true", "Menu button reports the open drawer");
  }
  async function visit(label: string) {
    if (narrow) await openMenu();
    await page.locator(".nav").getByRole("link", { name: label, exact: true }).click();
    await main.getByRole("heading", { level: 1 }).first().waitFor();
    if (narrow) {
      await assertMenuClosed("navigation");
      await page.waitForFunction((name) => document.querySelector(".mobile-title")?.textContent === name, label);
    }
  }
  async function checkTabs(label: string) {
    const bars = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".main .tabs")]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        const style = getComputedStyle(element);
        return element.offsetHeight - element.clientHeight - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
      }));
    for (const bar of bars) if (bar > 0) violations.push(label + ": tab strip shows a " + bar + "px scrollbar");
  }
  /** Switches the console language from the sidebar (the slide-over drawer on narrow screens). */
  async function setLanguage(lang: "zh-CN" | "en") {
    const [from, to] = lang === "en" ? [zh, "EN"] : [en, "中"];
    if (narrow) {
      await page.getByRole("button", { name: from["app.openMenu"], exact: true }).click();
      await sidebar.waitFor({ state: "visible" });
    }
    await sidebar.getByRole("group", { name: from["lang.label"], exact: true }).getByRole("button", { name: to, exact: true }).click();
    await page.waitForFunction((value) => document.documentElement.lang === value, lang);
    if (narrow) {
      await page.keyboard.press("Escape");
      await sidebar.waitFor({ state: "hidden" });
    }
  }
  /** A segmented switcher stays one row, and no label is cut off. */
  async function checkSwitcher(label: string, selector: string) {
    const layout = await main.locator(selector).evaluate((group) => {
      const buttons = [...group.querySelectorAll("button")];
      return {
        rows: new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size,
        clipped: buttons.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.textContent),
      };
    });
    if (layout.rows !== 1) violations.push(label + ": switcher wraps onto " + layout.rows + " rows");
    if (layout.clipped.length) violations.push(label + ": switcher labels cut off: " + layout.clipped.join(", "));
  }
  /** On a phone a toast covers the top of the screen and stays while the pointer rests on it: close it before the next click. */
  async function closeToasts() {
    const close = page.locator(".toasts").getByRole("button", { name: zh["common.dismiss"], exact: true });
    for (let round = 0; round < 5 && await close.count() > 0; round++) await close.first().click({ timeout: 2_000 }).catch(() => undefined);
  }
  /**
   * A fixture variation without another fixture: the service's own answer to `GET <path>` with something added.
   * Returns the function that takes the rewriting away again.
   */
  async function rewrite<T>(path: string, change: (body: T) => T): Promise<() => Promise<void>> {
    const matches = (url: URL) => url.pathname === path;
    const handler = async (route: Route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      await route.fulfill({ response, json: change(await response.json() as T) });
    };
    await page.route(matches, handler);
    return () => page.unroute(matches, handler);
  }
  async function tab(group: string, label: string | RegExp) {
    await main.getByRole("tablist", { name: group, exact: true }).getByRole("tab", { name: label, exact: typeof label === "string" }).click();
    await checkTabs(group);
  }

  await heading(zh["dash.title"]).waitFor();
  await tableRows.getByText(LONG_MODEL, { exact: true }).waitFor();
  // Usage by purpose: known purposes are named, a plugin is labelled, an unknown purpose keeps its raw name.
  const purposes = main.locator("table.purpose-table");
  await purposes.getByText(zh["purpose.extract"], { exact: true }).waitFor();
  await purposes.getByText(zh["purpose.plugin"].replace("{id}", "e2e-chan"), { exact: true }).waitFor();
  await purposes.getByText(PURPOSES[PURPOSES.length - 1]!, { exact: true }).waitFor();
  // Why calls failed (DU-99): classes, most frequent first; the global scope is named, not shown as a conversation.
  await main.getByText(zh["dash.usage.failures"].replace("{range}", zh["dash.usage.r7d"]), { exact: true }).waitFor();
  await main.getByText(zh["err.class.timeout"] + " 2" + zh["common.sep"] + zh["err.class.rate-limit"] + " 1", { exact: true }).waitFor();
  await main.locator("td .cell-title").getByText(zh["lrn.scope.global"], { exact: true }).first().waitFor();
  await main.getByText(zh["dash.usage.failures"].replace("{range}", zh["dash.usage.r7d"]), { exact: true }).scrollIntoViewIfNeeded();
  await check("Dashboard usage failures", 2);
  await main.getByText(zh["dash.cost.byChat"], { exact: true }).scrollIntoViewIfNeeded();
  await check("Dashboard spend by conversation", 1);
  await page.evaluate(() => window.scrollTo(0, 0));
  // Learning this week: last week's figures against the week before and eight weeks of the correction rate.
  await heading(zh["dash.learn.title"]).waitFor();
  await main.getByRole("img", { name: zh["dash.learn.chartAria"], exact: true }).waitFor();
  await check("Dashboard", 2);

  // v0.6.3 checklist: step 4 waits for the fixture's undecided group, step 5 for a test message; search is off, so a hint says so.
  const setup = main.locator("section.setup-card");
  await setup.getByText(zh["dash.s4.title"], { exact: true }).waitFor();
  await setup.getByText(zh["dash.s5.title"], { exact: true }).waitFor();
  await main.locator("section.hints-card").getByText(zh["dash.hint.search_off"], { exact: true }).waitFor();
  await setup.getByRole("button", { name: zh["dash.s4.cta"], exact: true }).click();
  const accessDrawer = page.getByRole("dialog", { name: zh["dash.access.title"], exact: true });
  const pendingGroup = accessDrawer.locator(".list-item").filter({ hasText: GROUP_TITLE });
  await pendingGroup.getByText(zh["dash.access.pending"], { exact: true }).waitFor();
  await check("Dashboard group access drawer");
  // Only on the last screen: "owners only" is a decision, so the group stops waiting and the step is done.
  if (width < 500) {
    const [saved] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/onboarding/access" && response.request().method() === "PUT"),
      pendingGroup.getByRole("button", { name: zh["gacc.owner"], exact: true }).click(),
    ]);
    assert.equal(saved.status(), 200, "Group access save failed: " + await saved.text());
    await pendingGroup.getByText(zh["dash.access.pending"], { exact: true }).waitFor({ state: "detached" });
    // The saved toast is a small card at the top, not a sheet over the whole screen that swallows taps.
    const toast = page.locator(".toasts .toast").first();
    await toast.waitFor();
    const box = await toast.boundingBox();
    assert.ok(box && box.height < height / 4, "Toast height on a phone: " + JSON.stringify(box));
  }
  // The footer button: on a phone the saved toast sits over the header's close button for a moment.
  await accessDrawer.getByRole("button", { name: zh["common.done"], exact: true }).click();
  await accessDrawer.waitFor({ state: "detached" });

  // v0.6.32 hints, in the service's own shapes: each worded with its slots, each linking where it is fixed. The service
  // may already send some of them (the fixture's tmp/ starts unmanaged): those are replaced, so each shows exactly once.
  // v0.6.38: installed plugins with an update, linking to the Installed tab.
  const v032Hints = new Set(["sandbox_tmp_unmanaged", "slot_provider_disabled", "media_slot_failing", "plugin_updates"]);
  const unhint = await rewrite<{ hints: Array<Record<string, unknown>> }>("/api/onboarding", (body) => ({
    ...body,
    hints: [
      ...body.hints.filter((hint) => !v032Hints.has(String(hint.code))),
      { id: "sandbox_tmp_unmanaged", code: "sandbox_tmp_unmanaged" },
      { id: "slot_provider_disabled", code: "slot_provider_disabled", slots: ["chat", "tts"] },
      { id: "media_slot_failing", code: "media_slot_failing", slots: [{ slot: "tts", providerId: "e2e-speech", modelId: "voice-1" }, { slot: "image", providerId: "e2e-art", modelId: "paint-2" }] },
      { id: "plugin_updates", code: "plugin_updates", count: 2, pluginIds: ["channel-telegram", "feed-watch"] },
    ],
  }));
  await page.reload();
  await heading(zh["dash.title"]).waitFor();
  const hintsCard = main.locator("section.hints-card");
  const sep = zh["common.listSep"];
  await hintsCard.getByText(zh["dash.hint.sandbox_tmp_unmanaged"], { exact: true }).waitFor();
  await hintsCard.getByText(say(zh, "dash.hint.slot_provider_disabled", { slots: zh["slot.chat"] + sep + zh["slot.tts"], n: 2 }), { exact: true }).waitFor();
  await hintsCard.getByText(say(zh, "dash.hint.media_slot_failing", {
    slots: zh["slot.tts"] + " (e2e-speech/voice-1)" + sep + zh["slot.image"] + " (e2e-art/paint-2)", n: 2,
  }), { exact: true }).waitFor();
  const updatesText = say(zh, "dash.hint.plugin_updates", { n: 2, plugins: "channel-telegram" + sep + "feed-watch" });
  await hintsCard.getByText(updatesText, { exact: true }).waitFor();
  assert.ok(!(await hintsCard.innerText()).includes(String.fromCharCode(0xb7)), "no middle dot in the hints");
  await check("Dashboard v0.6.32 hints");
  const sandboxHint = hintsCard.locator(".list-item").filter({ hasText: zh["dash.hint.sandbox_tmp_unmanaged"] });
  await sandboxHint.getByRole("button", { name: zh["dash.hint.sandbox_tmp_unmanagedCta"], exact: true }).click();
  await page.waitForFunction(() => location.hash === "#/system/sandbox?part=files");
  await main.getByRole("tablist", { name: zh["sys.tabs"], exact: true }).getByRole("tab", { name: zh["sys.tab.sandbox"], exact: true, selected: true }).waitFor();
  await main.getByRole("tablist", { name: zh["sbw.parts"], exact: true }).getByRole("tab", { name: zh["sbw.part.files"], exact: true, selected: true }).waitFor();
  await heading(zh["sfiles.title"]).waitFor();
  await check("Sandbox files from the dashboard hint");
  // The update hint opens the Installed tab of Extensions.
  await page.evaluate(() => { location.hash = "#/dashboard"; });
  await heading(zh["dash.title"]).waitFor();
  const updatesHint = hintsCard.locator(".list-item").filter({ hasText: updatesText });
  await updatesHint.getByRole("button", { name: zh["dash.hint.plugin_updatesCta"], exact: true }).click();
  await page.waitForFunction(() => location.hash === "#/extensions/installed");
  await main.getByRole("tablist", { name: zh["ext.tabs"], exact: true }).getByRole("tab", { name: zh["ext.tab.installed"], exact: true, selected: true }).waitFor();
  await check("Installed extensions from the dashboard hint");
  await unhint();
  await page.evaluate(() => { location.hash = "#/dashboard"; });
  await page.reload();
  await heading(zh["dash.title"]).waitFor();
  await hintsCard.getByText(zh["dash.hint.search_off"], { exact: true }).waitFor();
  // The fixture's own hints are gone; the service may still report its real tmp/ hint, so that one is not asserted.
  await hintsCard.getByText(say(zh, "dash.hint.slot_provider_disabled", { slots: zh["slot.chat"] + sep + zh["slot.tts"] }), { exact: true }).waitFor({ state: "detached" });
  assert.ok(!(await hintsCard.innerText()).includes("e2e-speech/voice-1"), "the injected media hint is gone");
  assert.ok(!(await hintsCard.innerText()).includes("channel-telegram"), "the injected update hint is gone");

  if (narrow) {
    const bar = page.locator("header.mobile-bar");
    await bar.waitFor();
    assert.ok(await sidebar.isHidden(), "Navigation drawer starts closed");
    const header = await bar.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth, right: element.getBoundingClientRect().right }));
    assert.ok(header.scroll <= header.client + 1, "Mobile header must not scroll sideways: " + JSON.stringify(header));
    assert.ok(header.right <= width + 1, "Mobile header fits the viewport");
    await openMenu();
    assert.equal(await sidebar.locator(".nav a").count(), 17, "Drawer lists every link of the three groups");
    await sidebar.getByRole("group", { name: zh["lang.label"], exact: true }).waitFor();
    await sidebar.getByRole("group", { name: zh["theme.label"], exact: true }).waitFor();
    const drawer = await sidebar.evaluate((element) => ({ scroll: element.scrollWidth, client: element.clientWidth, right: element.getBoundingClientRect().right }));
    assert.ok(drawer.scroll <= drawer.client + 1 && drawer.right <= width, "Navigation drawer must not overflow: " + JSON.stringify(drawer));
    await check("Navigation drawer", 1);
    // v0.6.37: the open drawer is modal. The page behind it and the top bar are inert, the drawer is a modal dialog,
    // and Tab from its last control never reaches the page.
    const modal = await page.evaluate(() => ({
      workbench: document.querySelector(".workbench")?.hasAttribute("inert") ?? false,
      bar: document.querySelector("header.mobile-bar")?.hasAttribute("inert") ?? false,
      role: document.querySelector("aside.sidebar")?.getAttribute("role") ?? null,
      modal: document.querySelector("aside.sidebar")?.getAttribute("aria-modal") ?? null,
    }));
    assert.deepEqual(modal, { workbench: true, bar: true, role: "dialog", modal: "true" }, "The open navigation drawer is modal");
    await sidebar.locator(".sidebar-footer button").last().focus();
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Tab");
      const inPage = await page.evaluate(() => Boolean(document.activeElement?.closest(".workbench, header.mobile-bar")));
      assert.equal(inPage, false, "Tab from the drawer never reaches the page behind it");
    }
    await page.keyboard.press("Escape");
    await assertMenuClosed("Escape");
    await page.waitForFunction(() => document.activeElement?.classList.contains("mobile-menu") ?? false);
    const after = await page.evaluate(() => ({
      workbench: document.querySelector(".workbench")?.hasAttribute("inert") ?? true,
      role: document.querySelector("aside.sidebar")?.getAttribute("role") ?? null,
    }));
    assert.deepEqual(after, { workbench: false, role: null }, "A closed drawer leaves the page live, focus back on the menu button");
    await openMenu();
    await page.locator(".nav-backdrop").click({ position: { x: width - 12, y: height / 2 } });
    await assertMenuClosed("backdrop click");
    await openMenu();
    await sidebar.getByRole("button", { name: zh["app.closeMenu"], exact: true }).click();
    await assertMenuClosed("close button");
  } else {
    assert.ok(await page.locator("header.mobile-bar").isHidden(), "Wide layout has no mobile top bar");
    // A short laptop window: every link of the sidebar is in view without scrolling the list.
    await page.setViewportSize({ width, height: 824 });
    const nav = await sidebar.locator(".nav").evaluate((element) => ({
      links: element.querySelectorAll("a").length, scroll: element.scrollHeight, client: element.clientHeight,
      last: [...element.querySelectorAll("a")].at(-1)?.getBoundingClientRect().bottom ?? 0, bottom: element.getBoundingClientRect().bottom,
    }));
    await page.setViewportSize({ width, height });
    assert.equal(nav.links, 17, "Sidebar lists every link of the three groups");
    assert.ok(nav.scroll <= nav.client && nav.last <= nav.bottom, "Sidebar links must fit a window 824px high: " + JSON.stringify(nav));
  }

  await visit(zh["nav.channels"]);
  for (const name of [...CHANNEL_NAMES, ...OWNER_NAMES]) await visibleText(name).waitFor();
  await check("Channels and owners", 1);

  // Older fixtures lack the optional catalog endpoint. Keep every other response visible to the browser.
  await page.route("**/api/models/catalog", async (route) => {
    const response = await route.fetch();
    if (response.status() === 404 && route.request().method() === "GET") {
      await route.fulfill({ json: { bundledDate: "2026-05-01", bundledCount: 2, overlayDate: "2026-06-01", overlayCount: 3, sourceUrl: "" } });
    } else await route.fulfill({ response });
  });
  // v0.6.22: a running plugin that registered a speech backend may serve the speech slot instead of a model. The
  // fixture runs none, so the answer names one here; everything else in it is the service's own.
  const VOICE_PLUGIN = { pluginId: "e2e-voice", providerId: "default", id: "e2e-voice:default", name: "Fixture voice" };
  const withoutVoicePlugin = await rewrite<Record<string, unknown>>("/api/providers", (body) => ({ ...body, pluginMediaProviders: { tts: [VOICE_PLUGIN], stt: [], image: [] } }));
  await visit(zh["nav.models"]);
  await main.getByRole("button", { name: zh["catalog.refresh"], exact: true }).waitFor();
  for (const key of ["slots.title", "providers.title", "fb.title", "usage.title"] as const) await heading(zh[key]).waitFor();
  const [slots, usage, ...catalogs] = await main.locator("table").all();
  assert.ok(slots && usage, "Models must show slot and usage tables");
  assert.equal(catalogs.length, 3, "Provider catalog count");
  assert.equal(await slots.locator("tbody tr").count(), 13, "Core, optional, decision and multimodal slot rows");
  // v0.6.26: music and video sit between images and search, in the service's own order.
  assert.deepEqual((await slots.locator("tbody tr td:first-child .cell-sub").allTextContents()).slice(-4),
    [zh["slot.image.hint"], zh["slot.music.hint"], zh["slot.video.hint"], zh["slot.embedding.hint"]], "The media slots are listed in order");
  assert.equal(await slots.getByRole("button", { name: zh["slots.change"], exact: true }).count(), 8, "Assigned slots can be changed");
  // `fast` and `agent` are empty: each names the slot that answers for it now.
  await slots.getByText(zh["slots.servedBy"].replace("{slot}", zh["slot.digest"]), { exact: true }).waitFor();
  await slots.getByText(zh["slots.servedBy"].replace("{slot}", zh["slot.planner"]), { exact: true }).waitFor();
  await slots.getByText("日常对话与工具调用", { exact: true }).waitFor();
  await slots.getByText(MODEL_IDS[0], { exact: true }).waitFor();
  for (const [index, id] of MODEL_IDS.entries()) {
    const provider = index < 3 ? /^opencode-go$/ : /^deepseek$/;
    const card = main.locator(".card").filter({ has: page.locator(".card-header .card-title").filter({ hasText: provider }) });
    await card.locator("table").getByText(id, { exact: true }).waitFor();
  }
  await usage.getByText(LONG_MODEL, { exact: true }).waitFor();
  await usage.getByText(UNBROKEN_MODEL, { exact: true }).waitFor();
  await slots.getByText(UNBROKEN_MODEL, { exact: true }).waitFor();
  // DU-98: the speech slot holds a chat model (known by name), so its row says the kind does not fit.
  await slots.getByRole("row").filter({ hasText: zh["slot.tts"] }).getByText(zh["slots.wrongKind"].replace("{kind}", zh["kind.chat"]), { exact: true }).waitFor();
  const speechRow = main.locator(".card").filter({ has: page.locator(".card-header .card-title").filter({ hasText: /^opencode-go$/ }) })
    .locator("tbody tr").filter({ hasText: SPEECH_MODEL });
  await speechRow.getByText(zh["kind.tts"], { exact: true }).waitFor();
  await check("Models slots, catalogs, fallback and usage", 4);
  // v0.6.22: a table wider than its card fades at its right edge until it is scrolled to the end; one that fits never fades.
  const tableFade = await slots.evaluate(async (table) => {
    const scroller = table.closest<HTMLElement>(".table-scroll")!;
    const fade = () => getComputedStyle(scroller).getPropertyValue("--tabs-fade-end").trim();
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const result = { scrolls: scroller.scrollWidth > scroller.clientWidth + 1, supported: CSS.supports("animation-timeline: scroll()"), start: fade(), end: "" };
    scroller.scrollLeft = scroller.scrollWidth;
    await frame();
    result.end = fade();
    scroller.scrollLeft = 0;
    await frame();
    return result;
  });
  assert.ok(tableFade.supported, "The browser has scroll timelines");
  if (width < 500) assert.ok(tableFade.scrolls, "The slot table scrolls sideways on a phone");
  assert.deepEqual([tableFade.start, tableFade.end], tableFade.scrolls ? ["32px", "0px"] : ["0px", "0px"], "A table fades only towards columns that are out of view");
  // The choice sits in the row of the slot a plugin can serve, and nowhere else: no table is added for it.
  const speechSlot = slots.getByRole("row").filter({ hasText: zh["slot.tts"] });
  const voicePick = speechSlot.getByRole("combobox", { name: zh["slots.plugin.pick"].replace("{slot}", zh["slot.tts"]), exact: true });
  await voicePick.waitFor();
  assert.equal(await slots.getByRole("combobox").count(), 1, "Only a slot a plugin can serve offers the choice");
  if (width === 1440) {
    // One service serves every width: the slot is handed to the plugin and back once.
    const settingsSaved = () => page.waitForResponse((r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === "PUT");
    await voicePick.click();
    const [chosen] = await Promise.all([settingsSaved(), page.getByRole("option", { name: new RegExp("^" + VOICE_PLUGIN.name) }).click()]);
    assert.equal(chosen.status(), 200, "Media plugin choice failed: " + await chosen.text());
    assert.deepEqual((await chosen.json()).settings.mediaPlugins, { tts: VOICE_PLUGIN.pluginId, stt: null, image: null });
    await speechSlot.getByText(zh["slots.plugin.active"], { exact: true }).waitFor();
    await closeToasts();
    await check("Models with a plugin serving the speech slot", 4);
    const [handedBack] = await Promise.all([
      settingsSaved(),
      speechSlot.getByRole("button", { name: zh["slots.plugin.resetNamed"].replace("{slot}", zh["slot.tts"]), exact: true }).click(),
    ]);
    assert.deepEqual((await handedBack.json()).settings.mediaPlugins, { tts: null, stt: null, image: null });
    await speechSlot.getByText(zh["slots.plugin.active"], { exact: true }).waitFor({ state: "detached" });
    await closeToasts();
  }
  await withoutVoicePlugin();

  // v0.6.25 V25-4: a saved model's last live test is a small mark beside its name. Two fixture models were tested
  // before: one passed, the one with the long name failed. A model that was never tested carries no mark.
  const goCard = main.locator(".card").filter({ has: page.locator(".card-header .card-title").filter({ hasText: /^opencode-go$/ }) });
  const lastTest = (key: "probe.lastOk" | "probe.lastFail") => goCard.getByRole("img", { name: new RegExp("^" + zh[key].split("{when}")[0]) });
  assert.equal(await main.locator(".probe-mark").count(), 2, "Only a model that was tested carries a mark");
  assert.match(await lastTest("probe.lastOk").getAttribute("title") ?? "", /\n\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "The mark's tooltip says when the test ran");
  const failedMark = await lastTest("probe.lastFail").evaluate((mark) => {
    const name = mark.parentElement!.querySelector(".line-clip")!.getBoundingClientRect();
    const box = mark.getBoundingClientRect();
    return { sameLine: box.top < name.bottom && box.bottom > name.top, after: box.left >= name.right - 1, inCell: box.right <= mark.closest("td")!.getBoundingClientRect().right + 1 };
  });
  assert.deepEqual(failedMark, { sameLine: true, after: true, inCell: true }, "The mark of a long model name stays beside it");

  // The sub-endpoints of a provider: closed until asked for, then nine rows with what applies now and a manual answer
  // each. The fixture pinned one on and one off; the model list is known from the protocol; the rest is not known yet.
  const epToggle = goCard.getByRole("button", { name: zh["ep.toggle"], exact: true });
  assert.equal(await epToggle.getAttribute("aria-expanded"), "false", "The sub-endpoints start closed");
  assert.equal(await main.locator(".ep-cell").count(), 0);
  await epToggle.click();
  const endpoints = goCard.getByRole("group", { name: say(zh, "ep.title", { id: "opencode-go" }), exact: true });
  await endpoints.waitFor();
  const endpointCellCount = (key: string) => endpoints.locator(".ep-cell[data-endpoint='" + key + "']").count();
  const endpointStates = () => endpoints.locator(".ep-cell").evaluateAll((cells) => cells.map((cell) => {
    const { endpoint, state } = (cell as HTMLElement).dataset;
    return endpoint + ":" + state + ":" + cell.querySelector(".segmented [aria-pressed='true']")?.textContent;
  }));
  const [auto, on, off] = [zh["ep.pin.auto"], zh["ep.pin.on"], zh["ep.pin.off"]];
  // v0.6.27: an OpenAI-style provider lists Chat Completions and no Interactions (that is the Gemini protocol's).
  assert.deepEqual(await endpointStates(), [
    "chatCompletions:on:" + auto, "responses:on:" + on, "decisions:auto:" + auto, "files:off:" + off, "audioSpeech:auto:" + auto,
    "audioTranscriptions:auto:" + auto, "images:auto:" + auto, "embeddings:auto:" + auto, "models:on:" + auto,
  ], "Every sub-endpoint of the protocol shows what applies and what was pinned");
  assert.equal(await endpointCellCount("interactions"), 0, "No Interactions row on an OpenAI-style provider");
  const endpointCell = (key: string) => endpoints.locator(".ep-cell[data-endpoint='" + key + "']");
  // Two pins are set, so one button hands them all back.
  await endpoints.getByRole("button", { name: zh["ep.reset"], exact: true }).waitFor();
  await endpointCell("responses").getByText(zh["ep.state.on"], { exact: true }).waitFor();
  await endpointCell("files").getByText(zh["ep.state.off"], { exact: true }).waitFor();
  await endpointCell("images").getByText(zh["ep.state.auto"], { exact: true }).waitFor();
  await endpoints.scrollIntoViewIfNeeded();
  await check("Models sub-endpoints", 4);
  // A manual answer is saved at once and alone: nothing else of the provider goes back, and no key comes back.
  const providerSaved = () => page.waitForResponse((r) => new URL(r.url()).pathname === "/api/providers/opencode-go" && r.request().method() === "PUT");
  const pin = (key: "decisions", choice: string) => endpointCell(key)
    .getByRole("group", { name: say(zh, "ep.pin", { name: zh["ep.name.decisions"] }), exact: true }).getByRole("button", { name: choice, exact: true });
  const [pinned] = await Promise.all([providerSaved(), pin("decisions", on).click()]);
  assert.equal(pinned.status(), 200, "Pinning a sub-endpoint failed: " + await pinned.text());
  assert.deepEqual(pinned.request().postDataJSON(), { endpointCaps: { decisions: true } });
  assert.ok(!(await pinned.text()).includes(PROVIDER_KEY), "A saved provider never answers with its key");
  assert.equal((await pinned.json() as { effectiveEndpointCaps: Record<string, unknown> }).effectiveEndpointCaps.decisions, true);
  await endpointCell("decisions").getByText(zh["ep.state.on"], { exact: true }).waitFor();
  const [unpinned] = await Promise.all([providerSaved(), pin("decisions", auto).click()]);
  assert.deepEqual(unpinned.request().postDataJSON(), { endpointCaps: { decisions: null } });
  const unpinnedCaps = await unpinned.json() as { endpointCaps: Record<string, unknown>; effectiveEndpointCaps: Record<string, unknown> };
  // A cleared pin is left out of the pins; nothing else decides it, so nothing applies.
  assert.deepEqual(["decisions" in unpinnedCaps.endpointCaps, unpinnedCaps.effectiveEndpointCaps.decisions], [false, null], "Auto clears the pin");
  await endpointCell("decisions").getByText(zh["ep.state.auto"], { exact: true }).waitFor();
  // The probe. What the fixture's provider would answer says little, and a real probe would leave its findings for
  // the next width, so the answer is given here in the service's own shape (`endpointView` plus `probed` and
  // `errors`): one route found missing, one refused for the key, and one reason that is not one of the service's four
  // sentences, which the page must not repeat. What a probe sees is an observation, never a pin.
  const UPSTREAM_TEXT = "upstream said sk-not-a-real-key-0042";
  const endpointProbe = (url: URL) => url.pathname === "/api/providers/opencode-go/probe-endpoints";
  const probeMethods: string[] = [];
  const answerEndpointProbe = async (route: Route) => {
    probeMethods.push(route.request().method() + " " + (route.request().postData() ?? ""));
    const pins = { responses: true, files: false };
    const effective = {
      chatCompletions: true, models: true, responses: true, decisions: false, files: false,
      audioSpeech: null, audioTranscriptions: null, images: null, embeddings: null,
    };
    await route.fulfill({ json: {
      endpointCaps: pins, detectedEndpointCaps: { models: true, responses: true, decisions: false },
      applicableEndpointCaps: ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"],
      probeableEndpointCaps: ["models", "responses", "decisions", "files"],
      effectiveEndpointCaps: effective,
      probed: { models: true, responses: true, decisions: false },
      errors: { embeddings: "Authentication or permission denied (HTTP 401)", files: UPSTREAM_TEXT },
      caps: pins, effective,
    } });
  };
  await page.route(endpointProbe, answerEndpointProbe);
  await endpoints.getByRole("button", { name: zh["ep.probe"], exact: true }).click();
  await endpoints.getByText(say(zh, "ep.doneSome", { n: 2 }), { exact: true }).waitFor();
  await page.unroute(endpointProbe, answerEndpointProbe);
  assert.deepEqual(probeMethods, ["POST "], "A probe is one request without a body");
  // The answers apply at once: the route that is missing shows as unsupported, still on Auto, marked as detected.
  assert.equal((await endpointStates())[2], "decisions:off:" + auto, "A probe's answer shows without a reload and pins nothing");
  await endpointCell("decisions").getByText(zh["ep.source.detected"], { exact: true }).waitFor();
  assert.equal(await endpointCell("decisions").getAttribute("data-source"), "detected");
  assert.equal(await endpointCell("responses").getAttribute("data-source"), "pinned", "A pin stays a pin after a probe");
  await endpointCell("embeddings").getByText(say(zh, "ep.err.auth", { status: 401 }), { exact: true }).waitFor();
  await endpointCell("files").getByText(zh["ep.err.unknown"], { exact: true }).waitFor();
  assert.equal(await page.getByText(UPSTREAM_TEXT).count(), 0, "A reason the console does not know is never shown as it came");
  await endpoints.scrollIntoViewIfNeeded();
  await check("Models sub-endpoints probed", 4);
  // Reset to Auto: one save with null for every pinned key and nothing else. The answer is given here, so the pins
  // the fixture set stay for the next width.
  const providerPut = (url: URL) => url.pathname === "/api/providers/opencode-go";
  const resetBodies: unknown[] = [];
  const answerReset = async (route: Route) => {
    if (route.request().method() !== "PUT") return route.continue();
    resetBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: {
      endpointCaps: {}, detectedEndpointCaps: { models: true, responses: true, decisions: false },
      applicableEndpointCaps: ["models", "chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings"],
      probeableEndpointCaps: ["models", "responses", "decisions", "files"],
      effectiveEndpointCaps: { chatCompletions: true, models: true, responses: true, decisions: false, files: null, audioSpeech: null, audioTranscriptions: null, images: null, embeddings: null },
    } });
  };
  await page.route(providerPut, answerReset);
  await endpoints.getByRole("button", { name: zh["ep.reset"], exact: true }).click();
  await endpoints.getByRole("button", { name: zh["ep.reset"], exact: true }).waitFor({ state: "detached" });
  await page.unroute(providerPut, answerReset);
  assert.deepEqual(resetBodies, [{ endpointCaps: { responses: null, files: null } }], "Reset sends null for each pinned key");
  assert.equal(await endpointCell("responses").getAttribute("data-source"), "detected", "Unpinned, a probed answer shows as detected");
  assert.deepEqual((await endpointStates()).map((state) => state.split(":")[2]), Array(9).fill(auto), "Every pin is Auto again");

  // Media settings: how a video reaches a model and the limits on generating media, in a drawer of their own.
  const mediaButton = main.getByRole("button", { name: zh["media.open"], exact: true });
  const settingsSaved = () => page.waitForResponse((r) => new URL(r.url()).pathname === "/api/settings" && r.request().method() === "PUT");
  await mediaButton.click();
  const mediaDrawer = page.getByRole("dialog", { name: zh["media.title"], exact: true });
  const videoMode = mediaDrawer.getByRole("combobox", { name: zh["media.video"], exact: true });
  await videoMode.getByText(zh["media.video.auto"], { exact: true }).waitFor();
  await mediaDrawer.getByText(zh["media.videoHint"], { exact: true }).waitFor();
  // The owners' exemption of the budgets is on in the fixture, and the limits say that it applies to them too.
  await mediaDrawer.getByText(zh["media.limitsHint"] + " " + zh["media.ownersExempt"], { exact: true }).waitFor();
  const mediaField = (key: "media.limit.image" | "media.limit.music" | "media.limit.video" | "media.concurrency") => mediaDrawer.getByLabel(zh[key], { exact: true });
  const mediaValues = async () => [
    await mediaField("media.limit.image").inputValue(), await mediaField("media.limit.music").inputValue(),
    await mediaField("media.limit.video").inputValue(), await mediaField("media.concurrency").inputValue(),
  ];
  assert.deepEqual(await mediaValues(), ["20", "2", "2", "2"], "The drawer starts from the saved settings");
  // A number outside the setting's bounds is refused on the field, and nothing can be saved.
  const saveMedia = mediaDrawer.getByRole("button", { name: zh["common.save"], exact: true });
  const videoOption = (key: "media.video.auto" | "media.video.client") => page.getByRole("option", { name: new RegExp("^" + zh[key].replace(/[()（）]/g, ".")) });
  await mediaField("media.concurrency").fill("9");
  await mediaDrawer.getByText(say(zh, "media.intInvalid", { min: 1, max: 8 }), { exact: true }).waitFor();
  assert.ok(await saveMedia.isDisabled(), "An invalid media setting cannot be saved");
  await mediaField("media.concurrency").fill("2");
  await videoMode.click();
  assert.equal(await page.getByRole("option").count(), 4, "Four ways to read a video");
  await videoOption("media.video.client").waitFor();
  await check("Media settings drawer", 4);
  // Picking the mode that is set closes the list and changes nothing.
  await videoOption("media.video.auto").click();
  if (width === 1440) {
    // One service serves every width: the settings are changed, read back from the service and restored once.
    await videoMode.click();
    await videoOption("media.video.client").click();
    await mediaField("media.limit.image").fill("0");
    await mediaField("media.concurrency").fill("3");
    const [changed] = await Promise.all([settingsSaved(), saveMedia.click()]);
    assert.equal(changed.status(), 200, "Saving the media settings failed: " + await changed.text());
    assert.deepEqual(changed.request().postDataJSON(), { openaiVideoReadMode: "client", mediaConcurrency: 3, mediaDailyLimitImage: 0 }, "Only what changed is sent");
    await mediaDrawer.waitFor({ state: "detached" });
    await closeToasts();
    const stored = (await (await page.request.get("/api/settings")).json() as { settings: Record<string, unknown> }).settings;
    assert.deepEqual([stored.openaiVideoReadMode, stored.mediaConcurrency, stored.mediaDailyLimitImage, stored.mediaDailyLimitMusic, stored.mediaDailyLimitVideo],
      ["client", 3, 0, 2, 2], "The service kept the media settings");
    await mediaButton.click();
    await videoMode.getByText(zh["media.video.client"], { exact: true }).waitFor();
    assert.deepEqual(await mediaValues(), ["0", "2", "2", "3"], "The drawer opens with what was saved");
    await videoMode.click();
    await videoOption("media.video.auto").click();
    await mediaField("media.limit.image").fill("20");
    await mediaField("media.concurrency").fill("2");
    const [restored] = await Promise.all([settingsSaved(), saveMedia.click()]);
    assert.deepEqual(restored.request().postDataJSON(), { openaiVideoReadMode: "auto", mediaConcurrency: 2, mediaDailyLimitImage: 20 });
    await mediaDrawer.waitFor({ state: "detached" });
    await closeToasts();
  } else {
    // Nothing was changed, so the drawer closes without asking.
    await mediaDrawer.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
    await mediaDrawer.waitFor({ state: "detached" });
  }
  // The same two places in English: the probe's answer is still on the page, and the drawer names its fields.
  await setLanguage("en");
  const endpointsEn = goCard.getByRole("group", { name: say(en, "ep.title", { id: "opencode-go" }), exact: true });
  await endpointsEn.getByText(say(en, "ep.doneSome", { n: 2 }), { exact: true }).waitFor();
  await endpointsEn.getByText(say(en, "ep.err.auth", { status: 401 }), { exact: true }).waitFor();
  await endpointsEn.locator(".ep-cell[data-endpoint='audioTranscriptions']").getByText(en["ep.name.audioTranscriptions"], { exact: true }).waitFor();
  await endpointsEn.getByRole("button", { name: en["ep.probe"], exact: true }).waitFor();
  await endpointsEn.scrollIntoViewIfNeeded();
  await check("Models sub-endpoints probed (en)", 4);
  await main.getByRole("button", { name: en["media.open"], exact: true }).click();
  const mediaDrawerEn = page.getByRole("dialog", { name: en["media.title"], exact: true });
  await mediaDrawerEn.getByText(en["media.videoHint"], { exact: true }).waitFor();
  await mediaDrawerEn.getByText(en["media.limitsHint"] + " " + en["media.ownersExempt"], { exact: true }).waitFor();
  await mediaDrawerEn.getByLabel(en["media.concurrency"], { exact: true }).waitFor();
  await check("Media settings drawer (en)", 4);
  await mediaDrawerEn.getByRole("button", { name: en["common.cancel"], exact: true }).click();
  await mediaDrawerEn.waitFor({ state: "detached" });
  await setLanguage("zh-CN");
  await epToggle.click();
  await endpoints.waitFor({ state: "detached" });
  assert.equal(await epToggle.getAttribute("aria-expanded"), "false");

  // v0.6.27 Track 3: the Gemini provider lists its own sub-endpoints only, and a row no live test reaches has no Test
  // button (music and video are checked in the listing; realtime, moderation and Gemini speech have no test). The
  // fixture's Gemini provider holds a music and a video model; four more are added to the service's answer here.
  // Each states its kind and the test mode the service gives that kind on the Gemini protocol (`modelTestMode` in
  // src/llm/model-catalog.ts), so nothing is inherited from the music model they are copied from.
  const EXTRA_GEMINI_MODELS = [
    { modelId: "gemini-4-live", kind: "realtime", testMode: "none" },
    { modelId: "gemini-3.8-flash-tts", kind: "tts", testMode: "live" },
    { modelId: "omni-moderation-latest", kind: "moderation", testMode: "none" },
    { modelId: "gemini-3-pro-image", kind: "image", testMode: "live", vision: true, capabilities: { interactions: true, multiTurnImage: true } },
  ] as const;
  type ProviderBody = { providers: Array<{ id: string; models: Array<Record<string, unknown> & { effective: Record<string, unknown> }> }> };
  const withGeminiModels = await rewrite<ProviderBody>("/api/providers", (body) => ({
    ...body,
    providers: body.providers.map((provider) => provider.id !== MEDIA_PROVIDER ? provider : {
      ...provider,
      models: [...provider.models, ...EXTRA_GEMINI_MODELS.map((extra) => ({
        ...provider.models[0]!, modelId: extra.modelId, displayName: "", lastProbedAt: null, lastProbeOk: null, cooldown: null, usage7d: null,
        kind: extra.kind, testMode: extra.testMode,
        capabilities: "capabilities" in extra ? extra.capabilities : {},
        effective: { ...provider.models[0]!.effective, kind: extra.kind, kindKnown: true, vision: "vision" in extra && extra.vision },
      }))],
    }),
  }));
  await visit(zh["nav.dashboard"]);
  await visit(zh["nav.models"]);
  const geminiCard = main.locator(".card").filter({ has: page.locator(".card-header .card-title").filter({ hasText: new RegExp("^" + MEDIA_PROVIDER + "$") }) });
  async function checkGemini(lang: Record<string, string>, label: string) {
    const rowOf = (id: string) => geminiCard.locator("tbody tr").filter({ hasText: id });
    for (const id of [MUSIC_MODEL, VIDEO_MODEL, "gemini-4-live", "omni-moderation-latest"]) {
      await rowOf(id).first().waitFor();
      assert.equal(await rowOf(id).getByRole("button", { name: say(lang, "probe.testNamed", { name: id }), exact: true }).count(), 0, id + " offers no Test button");
      assert.equal(await rowOf(id).getByRole("button", { name: lang["probe.test"], exact: true }).count(), 0, id + " offers no Test button");
    }
    const imageRow = rowOf("gemini-3-pro-image");
    await imageRow.getByRole("button", { name: say(lang, "probe.testNamed", { name: "gemini-3-pro-image" }), exact: true }).waitFor();
    for (const key of ["slots.vision", "mtag.multiTurnImage", "mtag.interactions"]) await imageRow.locator(".model-tags").getByText(lang[key]!, { exact: true }).waitFor();
    // v0.6.29 wired Gemini speech: its row gets a live Test button and no "not wired" tag.
    await rowOf("gemini-3.8-flash-tts").getByRole("button", { name: say(lang, "probe.testNamed", { name: "gemini-3.8-flash-tts" }), exact: true }).waitFor();
    assert.equal(await rowOf("gemini-3.8-flash-tts").locator(".model-tags").count(), 0, "gemini-3.8-flash-tts carries no tag");
    const toggle = geminiCard.getByRole("button", { name: lang["ep.toggle"], exact: true });
    await toggle.click();
    const panel = geminiCard.getByRole("group", { name: say(lang, "ep.title", { id: MEDIA_PROVIDER }), exact: true });
    await panel.waitFor();
    assert.deepEqual(await panel.locator(".ep-cell").evaluateAll((cells) => cells.map((cell) => (cell as HTMLElement).dataset.endpoint)),
      ["interactions", "files", "images", "embeddings", "models"], "The Gemini protocol lists its own sub-endpoints only");
    for (const key of ["ep.name.responses", "ep.name.decisions", "ep.name.chatCompletions"]) assert.equal(await panel.getByText(lang[key]!, { exact: true }).count(), 0, key + " is not shown on Gemini");
    await panel.scrollIntoViewIfNeeded();
    await check("Models Gemini rows and sub-endpoints (" + label + ")", 4);
    await toggle.click();
    await panel.waitFor({ state: "detached" });
  }
  await checkGemini(zh, "zh");
  await setLanguage("en");
  await checkGemini(en, "en");
  await setLanguage("zh-CN");
  await withGeminiModels();
  await visit(zh["nav.dashboard"]);
  await visit(zh["nav.models"]);
  await geminiCard.locator("tbody tr").filter({ hasText: MUSIC_MODEL }).waitFor();

  // DU-91/98: the model drawer shows the stated kind, the price per million characters and the endpoint pasted into the address.
  await speechRow.getByRole("button", { name: zh["common.editNamed"].replace("{name}", SPEECH_MODEL), exact: true }).click();
  const modelDrawer = page.getByRole("dialog", { name: zh["mdrawer.editTitle"], exact: true });
  await modelDrawer.waitFor();
  await modelDrawer.getByRole("combobox", { name: zh["mdrawer.kind"], exact: true }).getByText(zh["kind.tts"], { exact: true }).waitFor();
  assert.equal(await modelDrawer.getByLabel(zh["mdrawer.price.chars"]).inputValue(), "15", "Price per million characters");
  await modelDrawer.locator(".field-note").getByText(zh["pdrawer.tailFound"].replace("{tail}", "/audio/speech"), { exact: true }).waitFor();
  // v0.6.24 V24-3: every kind and capability says who decides it: the kind was stated here, the rest is left to the service.
  await modelDrawer.locator(".field").filter({ hasText: zh["mdrawer.kind"] }).locator(".origin[data-origin='manual']").getByText(zh["mdrawer.tag.manual"], { exact: true }).waitFor();
  await modelDrawer.locator(".field").filter({ hasText: zh["mdrawer.cap.tools"] }).locator(".origin[data-origin='auto']").getByText(zh["mdrawer.tag.auto"], { exact: true }).waitFor();
  assert.equal(await modelDrawer.locator(".origin").count(), 8, "Kind, vision and six capabilities each name their origin");
  // v0.6.25 V25-4: four multimodal abilities beside the capabilities. Each offers "auto" (nothing stated) and the two
  // answers, whether it was stated before or not: the fixture stated one, the other three never were.
  const extra = (key: "audioIn" | "videoIn" | "interactions" | "multiTurnImage") => modelDrawer.getByRole("combobox", { name: zh[`mdrawer.ext.${key}`], exact: true });
  const stated = [zh["mdrawer.visionAuto"], zh["mdrawer.yes"], zh["mdrawer.no"]];
  const optionTexts = async () => (await page.getByRole("option").allTextContents()).map((text) => text.trim());
  await modelDrawer.getByRole("heading", { name: zh["mdrawer.extTitle"], exact: true }).waitFor();
  await modelDrawer.getByText(zh["mdrawer.extDesc"], { exact: true }).waitFor();
  for (const key of ["audioIn", "videoIn", "multiTurnImage"] as const) await extra(key).getByText(zh["mdrawer.visionAuto"], { exact: true }).waitFor();
  await extra("interactions").getByText(zh["mdrawer.no"], { exact: true }).waitFor();
  await extra("interactions").click();
  assert.deepEqual(await optionTexts(), stated, "A stated ability can go back to auto");
  await page.getByRole("option", { name: zh["mdrawer.no"], exact: true }).click();
  await extra("audioIn").click();
  assert.deepEqual(await optionTexts(), stated, "An ability that was never stated offers the same three");
  await page.getByRole("option", { name: zh["mdrawer.visionAuto"], exact: true }).click();
  await extra("multiTurnImage").scrollIntoViewIfNeeded();
  await check("Model drawer (speech), multimodal abilities", 4);
  await modelDrawer.locator(".field-note").scrollIntoViewIfNeeded();
  await check("Model drawer (speech)", 4);
  // Stating an ability sends that ability alone; setting it back to auto sends null, and the service forgets it.
  // Every width states one and takes it back, so each starts from what the fixture stated.
  const saveModel = async () => {
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/providers/opencode-go/models" && r.request().method() === "POST"),
      modelDrawer.getByRole("button", { name: zh["common.save"], exact: true }).click(),
    ]);
    assert.equal(response.status(), 200, "Saving the model failed: " + await response.text());
    await modelDrawer.waitFor({ state: "detached" });
    await closeToasts();
    return { sent: (response.request().postDataJSON() as { capabilities?: unknown }).capabilities, kept: (await response.json() as { capabilities: unknown }).capabilities };
  };
  await extra("multiTurnImage").click();
  await page.getByRole("option", { name: zh["mdrawer.yes"], exact: true }).click();
  assert.deepEqual(await saveModel(), { sent: { multiTurnImage: true }, kept: { interactions: false, multiTurnImage: true } }, "Only the ability that changed is sent, and it is kept beside the other");
  await speechRow.getByRole("button", { name: zh["common.editNamed"].replace("{name}", SPEECH_MODEL), exact: true }).click();
  await modelDrawer.waitFor();
  await extra("multiTurnImage").getByText(zh["mdrawer.yes"], { exact: true }).waitFor();
  await extra("multiTurnImage").click();
  assert.deepEqual(await optionTexts(), stated, "A saved ability still offers auto");
  await page.getByRole("option", { name: zh["mdrawer.visionAuto"], exact: true }).click();
  assert.deepEqual(await saveModel(), { sent: { multiTurnImage: null }, kept: { interactions: false } }, "Auto clears the stated ability and leaves the other");
  await speechRow.getByRole("button", { name: zh["common.editNamed"].replace("{name}", SPEECH_MODEL), exact: true }).click();
  await modelDrawer.waitFor();
  await extra("multiTurnImage").getByText(zh["mdrawer.visionAuto"], { exact: true }).waitFor();
  await extra("interactions").getByText(zh["mdrawer.no"], { exact: true }).waitFor();
  await modelDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await modelDrawer.waitFor({ state: "detached" });

  // v0.6.24 V24-3: the upstream picker, the tools above a long catalog and the batch health check. The fixture's
  // provider has no /models endpoint, so its listing is put into the service's own answer here; adding, removing
  // and the health check's request are the service's own. Every width ends with the catalog it started with.
  const E2E = "e2e-";
  const listedModel = (id: string, kind: string, extra: Record<string, unknown> = {}) => {
    const dated = /^(.+)-(\d{4}-\d{2}-\d{2})$/.exec(id);
    return {
      id, kind, kindKnown: true, supportsVision: false, visionStated: false, contextWindow: null, maxOutputTokens: null,
      baseId: dated ? dated[1]! : id, snapshotTag: dated ? dated[2]! : null, ...extra,
    };
  };
  // As long as a model id may be (128 characters).
  const LONG_LISTED = (E2E + "long-" + "multilingual-reasoning-".repeat(5) + "preview").slice(0, 128);
  const LISTED = [
    listedModel(MODEL_IDS[3], "chat"),
    listedModel(UNBROKEN_MODEL, "chat"),
    listedModel(E2E + "chat-a", "chat", { contextWindow: 128_000, supportsVision: true, visionStated: true, meta: { supportsTools: true } }),
    listedModel(E2E + "chat-b", "chat", { kindKnown: false }),
    listedModel(E2E + "gpt-9", "chat", { contextWindow: 400_000 }),
    listedModel(E2E + "gpt-9-2025-11-13", "chat"),
    listedModel(E2E + "gpt-9-2026-03-01", "chat"),
    listedModel(E2E + "text-embedding-4", "embedding", { contextWindow: 8_191 }),
    listedModel(E2E + "whisper-2", "stt"),
    listedModel(E2E + "tts-2", "tts"),
    listedModel(E2E + "image-3", "image"),
    listedModel(E2E + "realtime-1", "realtime"),
    listedModel(E2E + "moderation-1", "moderation"),
    listedModel(LONG_LISTED, "chat"),
  ];
  const NEW_IDS = LISTED.map((m) => m.id).filter((id) => id.startsWith(E2E));
  const withoutListing = await rewrite<Record<string, unknown>>("/api/providers/deepseek/models", (body) => {
    const rest = { ...body };
    delete rest.upstreamError;
    const saved = (body.saved as Array<{ modelId: string }>).map((m) => m.modelId);
    return { ...rest, upstream: LISTED, totalCount: LISTED.length, truncated: false, removedSaved: saved.filter((id) => !LISTED.some((m) => m.id === id)) };
  });
  const modelsCall = (method: string, tail: string) =>
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/providers/deepseek/models/" + tail && r.request().method() === method);
  const squeezed = (texts: string[]) => texts.map((text) => text.replace(/\s+/g, ""));
  const deepseekCard = main.locator(".card").filter({ has: page.locator(".card-header .card-title").filter({ hasText: /^deepseek$/ }) });
  const deepseekRows = deepseekCard.locator("table tbody tr");
  assert.equal(await deepseekRows.count(), 3, "The fixture's provider starts with three saved models");
  assert.equal(await main.getByRole("searchbox", { name: zh["catalog.search"], exact: true }).count(), 0, "A short catalog has no search of its own");

  await deepseekCard.getByRole("button", { name: zh["catalog.fetch"], exact: true }).click();
  const picker = page.getByRole("dialog", { name: zh["upstream.title"], exact: true });
  const pickerRows = picker.locator(".up-list > li");
  const pickerIds = () => picker.locator(".up-list > li .up-id").allTextContents();
  await pickerRows.first().waitFor();
  // Dated snapshots fold under their model from the start, and the count says so.
  assert.equal(await pickerRows.count(), LISTED.length - 2, "Two snapshots are folded");
  await picker.getByText(say(zh, "upstream.showing", { shown: LISTED.length, total: LISTED.length })).waitFor();
  assert.equal(await picker.locator(".up-folded").textContent(), say(zh, "upstream.folded", { n: 2 }));
  assert.equal(await picker.locator(".notice.danger").count(), 0, "A listing that arrived shows no error");
  assert.equal(await picker.locator(".notice.warn").count(), 1, "A whole listing shows no cut-off warning beside the unlisted models");
  // Every row names its kind; the vision mark is only where the listing said so.
  assert.ok(await pickerRows.evaluateAll((rows) => rows.every((row) => row.querySelector(".up-badges .badge"))), "Every listed model has a kind badge");
  assert.equal(await picker.locator(".up-list").getByText(zh["slots.vision"], { exact: true }).count(), 1, "Vision is marked only where it was stated");
  assert.equal(await picker.locator(".up-list").getByText(zh["upstream.added"], { exact: true }).count(), 2, "Two listed models are in the catalog already");
  // A saved model the provider no longer lists is reported, with its name on request.
  await picker.getByText(say(zh, "upstream.unlisted", { n: 1, id: "deepseek" }), { exact: true }).waitFor();
  await check("Upstream picker", 4);

  // Kind filter: only kinds with a model are offered, each with its count.
  const pickerKinds = picker.getByRole("tablist", { name: zh["upstream.kindFilter"], exact: true });
  const kindTab = (scope: ReturnType<Page["locator"]>, label: string) => scope.getByRole("tab", { name: new RegExp("^\\s*" + label + "\\s*\\d+\\s*$") });
  assert.deepEqual(squeezed(await pickerKinds.getByRole("tab").allTextContents()), [
    zh["upstream.kindAll"] + "14", zh["kind.short.chat"] + "8", zh["kind.short.embedding"] + "1", zh["kind.short.stt"] + "1", zh["kind.short.tts"] + "1",
    zh["kind.short.image"] + "1", zh["kind.short.realtime"] + "1", zh["kind.short.moderation"] + "1",
  ], "Kinds without a model are not offered");
  await kindTab(pickerKinds, zh["kind.short.embedding"]).click();
  assert.deepEqual(await pickerIds(), [E2E + "text-embedding-4"], "The kind filter narrows the list");
  await picker.getByText(say(zh, "upstream.showing", { shown: 1, total: LISTED.length })).waitFor();
  await kindTab(pickerKinds, zh["upstream.kindAll"]).click();
  // Hide already added.
  const hideAdded = picker.getByRole("switch", { name: zh["upstream.hideAdded"], exact: true });
  await hideAdded.click();
  assert.equal(await pickerRows.count(), LISTED.length - 4, "Hiding added models leaves the new ones");
  assert.equal(await picker.locator(".up-list").getByText(zh["upstream.added"], { exact: true }).count(), 0);
  await hideAdded.click();
  // Snapshots: the chip opens one model's snapshots, newest first; the switch unfolds them all.
  const chip = picker.getByRole("button", { name: say(zh, "upstream.snapshotsOf", { n: 2, id: E2E + "gpt-9" }), exact: true });
  assert.equal(await chip.getAttribute("aria-expanded"), "false");
  assert.equal((await chip.textContent())!.trim(), say(zh, "upstream.snapshots", { n: 2 }));
  await chip.click();
  assert.equal(await chip.getAttribute("aria-expanded"), "true");
  assert.deepEqual(await picker.locator(".up-row.child .up-id").allTextContents(), [E2E + "gpt-9-2026-03-01", E2E + "gpt-9-2025-11-13"], "Snapshots open newest first");
  await chip.scrollIntoViewIfNeeded();
  await check("Upstream picker, snapshots open", 4);
  await chip.click();
  assert.equal(await pickerRows.count(), LISTED.length - 2, "The chip folds them again");
  const collapse = picker.getByRole("switch", { name: zh["upstream.collapse"], exact: true });
  assert.equal(await collapse.getAttribute("aria-checked"), "true", "Snapshots are collapsed by default");
  await collapse.click();
  assert.equal(await pickerRows.count(), LISTED.length, "Without collapsing every listed model is a row");
  assert.equal(await picker.locator(".up-more").count(), 0);
  await collapse.click();
  // The search reads the name a snapshot belongs to as well.
  const pickerSearch = picker.getByRole("searchbox", { name: zh["upstream.search"], exact: true });
  await pickerSearch.fill("GPT-9");
  await picker.getByText(say(zh, "upstream.showing", { shown: 3, total: LISTED.length })).waitFor();
  assert.deepEqual(await pickerIds(), [E2E + "gpt-9"]);
  // Select everything the filter leaves that is not added yet, then add it in one request.
  await pickerSearch.fill(E2E);
  await picker.getByText(say(zh, "upstream.showing", { shown: NEW_IDS.length, total: LISTED.length })).waitFor();
  await chip.click();
  await picker.getByRole("button", { name: zh["upstream.selectAll"], exact: true }).click();
  await picker.getByText(say(zh, "upstream.selected", { n: NEW_IDS.length }), { exact: true }).waitFor();
  // A realtime or moderation model is among them: the picker says no slot will offer it.
  await picker.getByText(zh["upstream.isolatedNote"], { exact: true }).waitFor();
  await check("Upstream picker, selection", 4);
  const [added] = await Promise.all([
    modelsCall("POST", "batch"),
    picker.getByRole("button", { name: say(zh, "upstream.addSelected", { n: NEW_IDS.length }), exact: true }).click(),
  ]);
  assert.equal(added.status(), 200, "Batch add failed: " + await added.text());
  const addedBody = await added.json() as { added: string[]; saved: Array<{ modelId: string; metaSource: string; supportsVision: boolean | null; supportsTools: boolean | null }> };
  assert.deepEqual([...addedBody.added].sort(), [...NEW_IDS].sort(), "Every chosen model was added");
  assert.ok(addedBody.saved.every((m) => m.metaSource === "provider"), "A batch import is marked as the provider's listing");
  assert.deepEqual(addedBody.saved.filter((m) => m.modelId === E2E + "chat-a").map((m) => [m.supportsVision, m.supportsTools]), [[true, true]], "What the listing said is kept");
  await page.locator(".toasts").getByText(say(zh, "upstream.addedMany", { n: NEW_IDS.length }), { exact: true }).waitFor();
  await closeToasts();
  await picker.getByText(say(zh, "upstream.selected", { n: NEW_IDS.length }), { exact: true }).waitFor({ state: "detached" });
  assert.equal(await picker.locator(".up-list").getByText(zh["upstream.added"], { exact: true }).count(), NEW_IDS.length, "Every row shows it was added");
  // One model taken back and added again: what was added here needs no confirmation.
  const [undone] = await Promise.all([
    modelsCall("DELETE", "batch"),
    picker.getByRole("button", { name: say(zh, "upstream.removeNamed", { id: E2E + "chat-b" }), exact: true }).click(),
  ]);
  assert.deepEqual(await undone.json(), { deleted: [E2E + "chat-b"], skippedInUse: [] });
  await closeToasts();
  const [again] = await Promise.all([
    modelsCall("POST", "batch"),
    picker.getByRole("button", { name: say(zh, "upstream.addNamed", { id: E2E + "chat-b" }), exact: true }).click(),
  ]);
  assert.deepEqual((await again.json() as { added: string[] }).added, [E2E + "chat-b"]);
  await closeToasts();
  // Removing what the provider no longer lists keeps a model a slot still uses, and says which slot.
  await pickerSearch.fill("");
  await picker.locator(".up-unlisted summary").click();
  await picker.locator(".up-unlisted li").getByText(MODEL_IDS[4], { exact: true }).waitFor();
  await picker.getByRole("button", { name: zh["upstream.unlistedRemove"], exact: true }).click();
  const confirmUnlisted = page.getByRole("alertdialog");
  await confirmUnlisted.getByText(say(zh, "catalog.removeTitle", { id: MODEL_IDS[4] }), { exact: true }).waitFor();
  const [kept] = await Promise.all([
    modelsCall("DELETE", "batch"),
    confirmUnlisted.getByRole("button", { name: zh["catalog.removeConfirm"], exact: true }).click(),
  ]);
  assert.deepEqual(await kept.json(), { deleted: [], skippedInUse: [{ modelId: MODEL_IDS[4], slots: ["embedding"] }] }, "A model a slot uses is never removed");
  assert.equal(await picker.locator(".up-kept").textContent(), say(zh, "upstream.unlistedKept", { slots: zh["slot.embedding"] }));
  await closeToasts();
  await picker.locator(".up-unlisted").scrollIntoViewIfNeeded();
  await check("Upstream picker, unlisted model kept", 4);
  await picker.getByRole("button", { name: zh["common.done"], exact: true }).click();
  await picker.waitFor({ state: "detached" });

  // The catalog is long now: it gets a search, a kind filter and a selection; the short one beside it does not.
  await deepseekRows.nth(3 + NEW_IDS.length - 1).waitFor();
  assert.equal(await deepseekRows.count(), 3 + NEW_IDS.length);
  assert.equal(await main.locator("table").count(), 5, "The tools add no table");
  const savedSearch = main.getByRole("searchbox", { name: zh["catalog.search"], exact: true });
  assert.equal(await savedSearch.count(), 1, "Only the long catalog has a search");
  const savedKinds = deepseekCard.getByRole("tablist", { name: zh["upstream.kindFilter"], exact: true });
  await kindTab(savedKinds, zh["kind.short.image"]).click();
  assert.deepEqual(squeezed(await deepseekRows.locator(".cell-title").allTextContents()), [E2E + "image-3"], "The kind filter narrows the saved models");
  await kindTab(savedKinds, zh["upstream.kindAll"]).click();
  await savedSearch.fill(E2E);
  await deepseekRows.nth(NEW_IDS.length).waitFor({ state: "detached" });
  assert.equal(await deepseekRows.count(), NEW_IDS.length, "The search narrows the saved models");
  await checkTabs("Saved-model kinds");
  await check("Models with a long catalog", 4);

  // Batch health check (decision 2A): the box for billed media tests starts unticked, so a media model is only
  // checked for presence and a realtime model is not tested at all. This request is the service's own.
  const healthButton = deepseekCard.getByRole("button", { name: zh["mhealth.check"], exact: true });
  await healthButton.click();
  const expensive = deepseekCard.getByRole("checkbox", { name: zh["mhealth.expensive"] });
  assert.equal(await expensive.getAttribute("aria-checked"), "false", "Billed media tests are off until asked for");
  const QUIET = [E2E + "image-3", E2E + "whisper-2", E2E + "realtime-1"];
  for (const id of QUIET) await deepseekCard.getByRole("checkbox", { name: say(zh, "upstream.selectNamed", { id }), exact: true }).click();
  const [probed] = await Promise.all([
    modelsCall("POST", "probe-batch"),
    deepseekCard.getByRole("button", { name: say(zh, "mhealth.run", { n: QUIET.length }), exact: true }).click(),
  ]);
  assert.equal(probed.status(), 200, "Batch health check failed: " + await probed.text());
  assert.deepEqual(probed.request().postDataJSON(), { modelIds: QUIET, includeExpensive: false });
  const probedBody = await probed.json() as { results: Array<{ modelId: string; mode: string; skippedExpensive?: boolean }> };
  assert.deepEqual(probedBody.results.map((r) => [r.modelId, r.mode, r.skippedExpensive === true]),
    [[QUIET[0], "presence", true], [QUIET[1], "presence", true], [QUIET[2], "unsupported", false]], "No billed media test runs unasked");
  await deepseekCard.locator(".health-result").nth(QUIET.length - 1).waitFor();
  await deepseekCard.getByText(zh["mhealth.unsupported"], { exact: true }).waitFor();
  await check("Models batch health check", 4);
  // Every kind of answer at once, and the ticked box in the request. The answers are made up here, so nothing is billed.
  await deepseekCard.getByRole("button", { name: zh["upstream.clearSelection"], exact: true }).click();
  const madeUp = (id: string, index: number) =>
    /image|whisper|tts/.test(id) ? { modelId: id, kind: "image", ok: true, mode: "presence", latencyMs: 3, skippedExpensive: true }
      : /realtime|moderation/.test(id) ? { modelId: id, kind: "realtime", ok: false, mode: "unsupported", latencyMs: 0, reason: "unsupported_kind" }
        : id === LONG_LISTED ? { modelId: id, kind: "chat", ok: false, mode: "live", latencyMs: 812, detail: "upstream HTTP 429: " + "rate limit reached for this organization ".repeat(4).trim() }
          : id.endsWith("chat-b") ? { modelId: id, kind: "chat", ok: false, mode: "live", latencyMs: 20_000, reason: "timeout" }
            : { modelId: id, kind: "chat", ok: true, mode: "live", latencyMs: 412 + index };
  const asked: Array<{ modelIds: string[]; includeExpensive: boolean }> = [];
  const probeRoute = (url: URL) => url.pathname === "/api/providers/deepseek/models/probe-batch";
  const answerProbe = async (route: Route) => {
    const body = route.request().postDataJSON() as { modelIds: string[]; includeExpensive: boolean };
    asked.push(body);
    await route.fulfill({ json: { results: body.modelIds.map(madeUp) } });
  };
  await page.route(probeRoute, answerProbe);
  await expensive.click();
  await deepseekCard.getByRole("button", { name: say(zh, "mhealth.run", { n: NEW_IDS.length }), exact: true }).click();
  await deepseekCard.getByText(say(zh, "mhealth.summary", { ok: 5, presence: 3, failed: 2 }), { exact: true }).waitFor();
  assert.deepEqual(asked.map((body) => [body.modelIds.length, body.includeExpensive]), [[NEW_IDS.length, true]], "The ticked box asks for the billed tests, and nothing else does");
  assert.equal(await deepseekCard.locator(".health-result").count(), NEW_IDS.length, "Every tested model shows its answer");
  await deepseekCard.getByText(zh["mhealth.reason.timeout"], { exact: true }).waitFor();
  assert.equal(await deepseekCard.getByText(zh["mhealth.presence"], { exact: true }).count(), 3);
  await expensive.click();
  await page.unroute(probeRoute, answerProbe);
  await healthButton.scrollIntoViewIfNeeded();
  await check("Models batch health check, every answer", 4);
  await setLanguage("en");
  await deepseekCard.getByText(say(en, "mhealth.summary", { ok: 5, presence: 3, failed: 2 }), { exact: true }).waitFor();
  await deepseekCard.getByText(en["mhealth.expensive"], { exact: true }).waitFor();
  await checkTabs("Saved-model kinds (en)");
  await check("Models batch health check (en)", 4);
  await deepseekCard.getByRole("button", { name: en["catalog.fetch"], exact: true }).click();
  const pickerEn = page.getByRole("dialog", { name: en["upstream.title"], exact: true });
  await pickerEn.getByText(say(en, "upstream.showing", { shown: LISTED.length, total: LISTED.length })).waitFor();
  assert.equal(await pickerEn.locator(".up-folded").textContent(), say(en, "upstream.folded", { n: 2 }));
  await pickerEn.getByText(say(en, "upstream.unlisted", { n: 1, id: "deepseek" }), { exact: true }).waitFor();
  await pickerEn.getByRole("button", { name: say(en, "upstream.snapshotsOf", { n: 2, id: E2E + "gpt-9" }), exact: true }).click();
  await pickerEn.getByRole("button", { name: en["upstream.selectAll"], exact: true }).waitFor();
  await check("Upstream picker (en)", 4);
  await pickerEn.getByRole("button", { name: en["common.done"], exact: true }).click();
  await pickerEn.waitFor({ state: "detached" });
  await setLanguage("zh-CN");

  // Batch removal from the catalog: everything the search shows, in one confirmed request. The catalog is short again.
  await deepseekCard.getByRole("checkbox", { name: zh["catalog.selectShown"], exact: true }).click();
  await deepseekCard.getByText(say(zh, "upstream.selected", { n: NEW_IDS.length }), { exact: true }).waitFor();
  await deepseekCard.getByRole("button", { name: say(zh, "upstream.removeSelected", { n: NEW_IDS.length }), exact: true }).click();
  const confirmRemoval = page.getByRole("alertdialog");
  await confirmRemoval.getByText(say(zh, "upstream.removeManyTitle", { n: NEW_IDS.length }), { exact: true }).waitFor();
  const [removed] = await Promise.all([
    modelsCall("DELETE", "batch"),
    confirmRemoval.getByRole("button", { name: zh["catalog.removeConfirm"], exact: true }).click(),
  ]);
  const removedBody = await removed.json() as { deleted: string[]; skippedInUse: unknown[] };
  assert.deepEqual([[...removedBody.deleted].sort(), removedBody.skippedInUse], [[...NEW_IDS].sort(), []], "Batch removal took every chosen model");
  await savedSearch.waitFor({ state: "detached" });
  await closeToasts();
  await healthButton.click();
  await deepseekCard.getByText(zh["mhealth.expensive"], { exact: true }).waitFor({ state: "detached" });
  assert.equal(await deepseekRows.count(), 3, "The fixture's catalog is as it was");
  await withoutListing();
  // DU-101: the usage table runs the full width below the fallback card, so model names are not cut beside it.
  await heading(zh["usage.title"]).scrollIntoViewIfNeeded();
  await check("Models usage below the fallback card", 4);
  await slots.getByRole("row").filter({ hasText: "日常对话与工具调用" }).getByRole("button", { name: zh["slots.change"], exact: true }).click();
  const slotDrawer = page.getByRole("dialog", { name: /^分配模型/ });
  await slotDrawer.waitFor();
  await check("Slot drawer", 4);
  await slotDrawer.getByRole("button", { name: zh["common.close"], exact: true }).click();
  await slotDrawer.waitFor({ state: "detached" });
  await slots.getByRole("row").filter({ hasText: zh["slot.fast.hint"] }).getByRole("button", { name: zh["slots.assign"], exact: true }).click();
  const fastDrawer = page.getByRole("dialog", { name: zh["sdrawer.title"].replace("{slot}", zh["slot.fast"]), exact: true });
  await fastDrawer.getByText(zh["sdrawer.optionalSub"], { exact: true }).waitFor();
  await check("Optional slot drawer", 4);
  await fastDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await fastDrawer.waitFor({ state: "detached" });

  // v0.6.24: the decision slot sits between the text slots and the media slots. Empty, its row says who decides
  // instead; its drawer offers one model and a timeout. It is assigned, tested and cleared again in every viewport.
  const slotChanges = slots.getByRole("button", { name: zh["slots.change"], exact: true });
  const decisionCall = (method: string) => page.waitForResponse((response) =>
    response.request().method() === method && new URL(response.url()).pathname === "/api/llm/slots/decision");
  const decisionRow = slots.getByRole("row").filter({ hasText: zh["slot.decision.hint"] });
  await decisionRow.locator(".cell-title").filter({ hasText: zh["slot.decision"] }).getByText(zh["common.optional"], { exact: true }).waitFor();
  await decisionRow.getByText(zh["slots.decisionStandIn"], { exact: true }).waitFor();
  await decisionRow.getByRole("button", { name: zh["slots.assign"], exact: true }).click();
  const decisionDrawer = page.getByRole("dialog", { name: say(zh, "sdrawer.title", { slot: zh["slot.decision"] }), exact: true });
  await decisionDrawer.getByText(zh["sdrawer.decisionSub"], { exact: true }).waitFor();
  await decisionDrawer.getByText(zh["sdrawer.timeout"], { exact: true }).waitFor();
  for (const key of ["sdrawer.temp", "sdrawer.maxTokens", "sdrawer.effort", "sdrawer.backups"] as const) {
    assert.equal(await decisionDrawer.getByText(zh[key], { exact: true }).count(), 0, key + " is not offered for the decision slot");
  }
  await check("Decision slot drawer", 4);
  const [assigned] = await Promise.all([decisionCall("PUT"), decisionDrawer.getByRole("button", { name: zh["common.save"], exact: true }).click()]);
  assert.equal(assigned.status(), 200, "The decision slot takes a model without generation settings");
  assert.deepEqual(Object.keys(assigned.request().postDataJSON() as object).sort(), ["fallbacks", "modelId", "providerId", "timeoutMs"], "Only a model and a timeout are sent");
  await decisionDrawer.waitFor({ state: "detached" });
  await closeToasts();
  assert.equal(await slotChanges.count(), 9, "The decision slot is assigned");
  assert.equal(await decisionRow.locator("td").nth(2).locator(".tnum").count(), 1, "A decision slot shows its timeout only");
  // Its test asks the Decisions endpoint, which the model fixture does not have. The answer is the service's own for
  // that case, given here: a real failed request would be counted on the dashboard of the next viewport.
  const DECISION_REFUSED = "Decisions 接口返回了 HTTP 404。";
  const decisionTest = "**/api/providers/*/test";
  await page.route(decisionTest, (route) => route.fulfill({ json: { ok: false, kind: "decision", steps: [{ name: "decision", ok: false, latencyMs: 12, detail: DECISION_REFUSED }] } }));
  await decisionRow.getByRole("button", { name: say(zh, "probe.testNamed", { name: zh["slot.decision"] }), exact: true }).click();
  await decisionRow.getByText(DECISION_REFUSED, { exact: true }).waitFor();
  await page.unroute(decisionTest);
  await decisionRow.scrollIntoViewIfNeeded();
  await check("Decision slot assigned and tested", 4);
  await setLanguage("en");
  const decisionRowEn = slots.getByRole("row").filter({ hasText: en["slot.decision.hint"] });
  await decisionRowEn.locator(".cell-title").filter({ hasText: en["slot.decision"] }).waitFor();
  await decisionRowEn.getByRole("button", { name: en["slots.change"], exact: true }).click();
  const decisionDrawerEn = page.getByRole("dialog", { name: say(en, "sdrawer.title", { slot: en["slot.decision"] }), exact: true });
  await decisionDrawerEn.getByText(en["sdrawer.decisionSub"], { exact: true }).waitFor();
  await check("Decision slot drawer (en)", 4);
  await decisionDrawerEn.getByRole("button", { name: en["slots.clear"], exact: true }).click();
  const confirmClear = page.getByRole("alertdialog");
  await confirmClear.getByText(en["sdrawer.clearBodyDecision"], { exact: true }).waitFor();
  const [cleared] = await Promise.all([decisionCall("DELETE"), confirmClear.getByRole("button", { name: en["slots.clear"], exact: true }).click()]);
  assert.deepEqual(await cleared.json(), { cleared: true }, "The decision slot is empty again");
  await decisionDrawerEn.waitFor({ state: "detached" });
  await decisionRowEn.getByText(en["slots.decisionStandIn"], { exact: true }).waitFor();
  await setLanguage("zh-CN");
  await closeToasts();
  assert.equal(await slotChanges.count(), 8, "The slots are as the fixture left them");

  // v0.6.26 V26-3: music and video are two more optional slots. The fixture leaves both empty: nothing stands in for
  // them and neither has a test. Each is assigned from the Gemini provider and cleared again in every viewport.
  const slotCall = (slot: string, method: string) => page.waitForResponse((response) =>
    response.request().method() === method && new URL(response.url()).pathname === "/api/llm/slots/" + slot);
  const startsWith = (text: string) => new RegExp("^" + text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const GENERATION = [
    { slot: "music", modelId: MUSIC_MODEL, otherModel: VIDEO_MODEL, timeoutSec: 300, memberSwitch: "conv.memberMusic" },
    { slot: "video", modelId: VIDEO_MODEL, otherModel: MUSIC_MODEL, timeoutSec: 240, memberSwitch: "conv.memberVideo" },
  ] as const;
  for (const { slot, modelId, otherModel, timeoutSec, memberSwitch } of GENERATION) {
    const row = slots.getByRole("row").filter({ hasText: zh[`slot.${slot}.hint`] });
    await row.locator(".cell-title").filter({ hasText: zh[`slot.${slot}`] }).getByText(zh["common.optional"], { exact: true }).waitFor();
    await row.getByText(zh["slots.unassigned"], { exact: true }).waitFor();
    await row.getByRole("button", { name: zh["slots.assign"], exact: true }).click();
    const drawer = page.getByRole("dialog", { name: say(zh, "sdrawer.title", { slot: zh[`slot.${slot}`] }), exact: true });
    await drawer.getByText(zh["sdrawer.generationSub"], { exact: true }).waitFor();
    // Who may use it is said where the model is chosen, with the group switch named as the group's settings name it.
    await drawer.getByText(say(zh, "sdrawer.ownersOnly", { switch: zh[memberSwitch] }), { exact: true }).waitFor();
    // The drawer opens on the provider that has a model of the slot's kind, with that model and the slot's own timeout.
    const providerPick = drawer.getByRole("combobox", { name: zh["sdrawer.provider"], exact: true });
    const modelPick = drawer.getByRole("combobox", { name: zh["sdrawer.model"], exact: true });
    await providerPick.getByText(MEDIA_PROVIDER, { exact: true }).waitFor();
    await modelPick.getByText(modelId, { exact: true }).waitFor();
    const timeout = drawer.getByLabel(zh["sdrawer.timeout"], { exact: true });
    assert.equal(await timeout.inputValue(), String(timeoutSec), "A " + slot + " slot starts from its own timeout");
    for (const key of ["sdrawer.temp", "sdrawer.maxTokens", "sdrawer.effort"] as const) {
      assert.equal(await drawer.getByText(zh[key], { exact: true }).count(), 0, key + " is not offered for the " + slot + " slot");
    }
    await drawer.getByText(zh["sdrawer.backups"], { exact: true }).waitFor();
    // Only a model of the slot's kind is offered: the provider's other model is of the other kind.
    await modelPick.click();
    await page.getByRole("option", { name: startsWith(modelId) }).waitFor();
    assert.equal(await page.getByRole("option", { name: startsWith(otherModel) }).count(), 0, "A " + slot + " slot does not offer a model of another kind");
    await page.getByRole("option", { name: startsWith(modelId) }).click();
    // A provider on another protocol can be picked, and the drawer says that nothing would be generated.
    const wrongProtocol = drawer.getByText(say(zh, "sdrawer.generationProtocol", { id: "opencode-go" }), { exact: true });
    assert.equal(await drawer.getByText(say(zh, "sdrawer.generationProtocol", { id: MEDIA_PROVIDER }), { exact: true }).count(), 0, "The Gemini protocol serves the slot");
    await providerPick.click();
    await page.getByRole("option", { name: startsWith("opencode-go") }).click();
    await wrongProtocol.waitFor();
    await check("Models " + slot + " slot drawer", 4);
    await providerPick.click();
    await page.getByRole("option", { name: startsWith(MEDIA_PROVIDER) }).click();
    await wrongProtocol.waitFor({ state: "detached" });
    await modelPick.getByText(modelId, { exact: true }).waitFor();
    const [assigned] = await Promise.all([slotCall(slot, "PUT"), drawer.getByRole("button", { name: zh["common.save"], exact: true }).click()]);
    assert.equal(assigned.status(), 200, "Assigning the " + slot + " slot failed: " + await assigned.text());
    assert.deepEqual(assigned.request().postDataJSON(), { providerId: MEDIA_PROVIDER, modelId, timeoutMs: timeoutSec * 1000, fallbacks: [] }, "Only a model, a timeout and the backups are sent");
    assert.ok(assigned.request().headers()["x-csrf-token"], "A slot is saved with the CSRF token");
    assert.deepEqual(fields(await assigned.json(), "slot", "providerId", "modelId", "timeoutMs", "maxTokens"), { slot, providerId: MEDIA_PROVIDER, modelId, timeoutMs: timeoutSec * 1000, maxTokens: 0 }, "The service kept the " + slot + " slot");
    await drawer.waitFor({ state: "detached" });
    await closeToasts();
    await row.getByText(modelId, { exact: true }).waitFor();
    await row.getByText(say(zh, "slots.timeout", { timeout: timeoutSec + "s" }), { exact: true }).waitFor();
    await row.getByRole("button", { name: zh["slots.change"], exact: true }).waitFor();
    assert.equal(await row.getByRole("button", { name: say(zh, "probe.testNamed", { name: zh[`slot.${slot}`] }), exact: true }).count(), 0, "A " + slot + " slot has no test: one would generate for real");
    assert.equal(await row.getByText(zh["slots.decisionIdle"], { exact: true }).count(), 0, "A " + slot + " slot on the Gemini protocol is in effect");
    await row.scrollIntoViewIfNeeded();
    await check("Models " + slot + " slot assigned", 4);
  }
  assert.equal(await slotChanges.count(), 10, "Both generation slots are assigned");
  const listed = (await (await page.request.get("/api/llm/slots")).json() as { slots: Array<{ slot: string; modelId: string }> }).slots;
  assert.deepEqual(listed.filter((item) => item.slot === "music" || item.slot === "video").map((item) => item.slot + ":" + item.modelId).sort(),
    ["music:" + MUSIC_MODEL, "video:" + VIDEO_MODEL], "The service lists both generation slots");
  // The same two drawers in English, each cleared from there: the slots are empty again for the next width.
  await setLanguage("en");
  for (const { slot, modelId, memberSwitch } of GENERATION) {
    const rowEn = slots.getByRole("row").filter({ hasText: en[`slot.${slot}.hint`] });
    await rowEn.locator(".cell-title").filter({ hasText: en[`slot.${slot}`] }).waitFor();
    await rowEn.getByRole("button", { name: en["slots.change"], exact: true }).click();
    const drawerEn = page.getByRole("dialog", { name: say(en, "sdrawer.title", { slot: en[`slot.${slot}`] }), exact: true });
    await drawerEn.getByText(en["sdrawer.generationSub"], { exact: true }).waitFor();
    await drawerEn.getByText(say(en, "sdrawer.ownersOnly", { switch: en[memberSwitch] }), { exact: true }).waitFor();
    await drawerEn.getByRole("combobox", { name: en["sdrawer.model"], exact: true }).getByText(modelId, { exact: true }).waitFor();
    await check("Models " + slot + " slot drawer (en)", 4);
    await drawerEn.getByRole("button", { name: en["slots.clear"], exact: true }).click();
    const confirmEmpty = page.getByRole("alertdialog");
    await confirmEmpty.getByText(en["sdrawer.clearBody"], { exact: true }).waitFor();
    const [emptied] = await Promise.all([slotCall(slot, "DELETE"), confirmEmpty.getByRole("button", { name: en["slots.clear"], exact: true }).click()]);
    assert.deepEqual(await emptied.json(), { cleared: true }, "The " + slot + " slot is empty again");
    assert.ok(emptied.request().headers()["x-csrf-token"], "A slot is cleared with the CSRF token");
    await drawerEn.waitFor({ state: "detached" });
    await rowEn.getByText(en["slots.unassigned"], { exact: true }).waitFor();
    await closeToasts();
  }
  await setLanguage("zh-CN");
  await closeToasts();
  assert.equal(await slotChanges.count(), 8, "The generation slots are empty as the fixture left them");

  // The fallback card lists the manual chain in order; the drawer reorders it.
  const chainIds = (scope: ReturnType<Page["locator"]>) => scope.locator("li .model-id").allTextContents();
  assert.deepEqual(await chainIds(main.locator(".model-chain")), [MODEL_IDS[3], LONG_MODEL, UNBROKEN_MODEL], "Fallback chain listed in order");
  await main.getByRole("button", { name: zh["fb.configure"], exact: true }).click();
  const fallbackDrawer = page.getByRole("dialog", { name: zh["fbdrawer.title"], exact: true });
  await fallbackDrawer.waitFor();
  const editor = fallbackDrawer.locator(".chain-editor");
  assert.deepEqual(await chainIds(editor), [MODEL_IDS[3], LONG_MODEL, UNBROKEN_MODEL], "Drawer starts from the saved chain");
  await editor.getByRole("button", { name: zh["fbdrawer.moveUp"].replace("{name}", "deepseek/" + UNBROKEN_MODEL), exact: true }).click();
  assert.deepEqual(await chainIds(editor), [MODEL_IDS[3], UNBROKEN_MODEL, LONG_MODEL], "Move up reorders the chain");
  await check("Fallback drawer", 4);
  await fallbackDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  const discardFallback = page.getByRole("alertdialog");
  await discardFallback.getByRole("button", { name: zh["common.discard"], exact: true }).click();
  await fallbackDrawer.waitFor({ state: "detached" });
  await discardFallback.waitFor({ state: "detached" });

  await visit(zh["agent.tab.persona"]);
  await heading(zh["persona.title"]).waitFor();
  // v0.6.22: every layer counts its characters and estimated tokens, and the assembled prompt can be read beside them.
  const personaCard = main.locator(".persona-card");
  await personaCard.locator(".persona-total").waitFor();
  await personaCard.getByRole("button", { name: zh["persona.preview"], exact: true }).click();
  const personaPreview = personaCard.locator("#persona-preview");
  await personaPreview.getByText(zh["persona.previewNote"], { exact: true }).waitFor();
  assert.match(await personaPreview.locator("pre").textContent() ?? "", /^## Identity & style\n/, "The preview is the prompt as the service assembles it");
  await check("Agent / Persona");
  // An edit shows in the preview at once and keeps the save bar at the bottom of the window; it is discarded, nothing is saved.
  const identity = personaCard.locator("textarea").first();
  const identityBefore = await identity.inputValue();
  await identity.fill(identityBefore + "\n浏览器验证的未保存修改");
  await personaPreview.getByText(zh["persona.previewLive"], { exact: true }).waitFor();
  assert.ok((await personaPreview.locator("pre").textContent())?.includes("浏览器验证的未保存修改"), "The preview follows the unsaved edit");
  assert.equal(await personaCard.locator(".card-footer").evaluate((bar) => getComputedStyle(bar).position), "sticky", "The save bar stays in view while something is unsaved");
  await check("Agent / Persona with an unsaved edit");
  await personaCard.getByRole("button", { name: zh["persona.discard"], exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: zh["persona.discard"], exact: true }).click();
  await personaPreview.getByText(zh["persona.previewNote"], { exact: true }).waitFor();
  assert.equal(await identity.inputValue(), identityBefore, "Discarding puts the saved persona back");
  await tab(zh["agent.tabs"], zh["agent.tab.skills"]);
  await visibleText(SKILL_NAME).waitFor();
  // A retired official skill keeps working: a badge, the reason and a delete button, nothing disabled.
  const retiredSkill = main.locator(".list-item").filter({ hasText: RETIRED_SKILL_NAME });
  await retiredSkill.getByText(zh["retired.badge"], { exact: true }).waitFor();
  await retiredSkill.getByText(zh["retired.discontinued"] + zh["retired.keepsWorkingSkill"], { exact: true }).waitFor();
  assert.equal(await retiredSkill.getByRole("switch").first().getAttribute("aria-checked"), "true", "A retired skill stays enabled");
  // v0.6.22: every row says how often the skill was used.
  await retiredSkill.locator(".skill-uses").waitFor();
  assert.equal(await main.locator(".skills-card .list-item").count(), await main.locator(".skills-card .skill-uses").count(), "Every skill row carries its use count");
  await check("Agent / Skills");
  // v0.6.22: a group the bot left that holds no memory is only clutter in the rail, so it is hidden until asked for.
  // The fixture has none: the list of conversations is given one here.
  const LEFT_TITLE = "已经离开的旧群";
  type ListedChat = { scopeKey: string; chatId: string; chatType: string; title: string; isMember: boolean };
  const withoutLeftChat = await rewrite<{ chats: ListedChat[] }>("/api/chats", (body) => {
    const model = body.chats.find((chat) => chat.chatType === "group");
    if (!model) return body;
    const chatId = "-100990077";
    return { ...body, chats: [...body.chats, { ...model, chatId, scopeKey: model.scopeKey.replace(/[^:]+$/, chatId), title: LEFT_TITLE, isMember: false }] };
  });
  await tab(zh["agent.tabs"], zh["agent.tab.memory"]);
  const group = main.locator(".rail-list").getByRole("button", { name: new RegExp(GROUP_TITLE) });
  await group.waitFor();
  const leftChat = main.locator(".rail-list").getByRole("button", { name: new RegExp(LEFT_TITLE) });
  const hideLeft = main.getByRole("checkbox", { name: zh["mem.hideLeft"].replace("{n}", "1"), exact: true });
  await hideLeft.waitFor();
  assert.equal(await hideLeft.getAttribute("aria-checked"), "true", "Left conversations without memories are hidden at first");
  assert.equal(await leftChat.count(), 0, "A left conversation without memories is not listed");
  await hideLeft.click();
  await leftChat.waitFor();
  await check("Agent / Memory rail with left conversations");
  await hideLeft.click();
  await leftChat.waitFor({ state: "detached" });
  await withoutLeftChat();
  await visibleText(MEMORY_FACT).waitFor();
  await visibleText(URL_FACT).waitFor();
  await main.locator(".rail-list").getByRole("button", { name: new RegExp(UNBROKEN_TITLE) }).waitFor();
  await main.locator(".list-item").filter({ hasText: PERSONA_REPEAT_RULE }).getByText(zh["mem.repeatsPersona"], { exact: true }).waitFor();
  await check("Agent / Global memory");
  await checkSwitcher("Memory view switcher (zh-CN)", ".rail-switch .tabs");
  await setLanguage("en");
  await main.getByRole("tab", { name: en["kb.markdown"], exact: true }).waitFor();
  await checkSwitcher("Memory view switcher (en)", ".rail-switch .tabs");
  await check("Agent / Global memory (en)");
  await setLanguage("zh-CN");

  // Retired memories: the toolbar button carries the count and opens the restore drawer.
  const retiredButton = (n: number) => main.getByRole("button", { name: zh["ret.button"].replace("{n}", String(n)), exact: true });
  const retiredDrawer = page.getByRole("dialog", { name: zh["ret.title"], exact: true });
  async function openRetired(n: number, fact: string, label: string) {
    await retiredButton(n).click();
    await retiredDrawer.getByText(fact, { exact: true }).waitFor();
    await check(label);
    await retiredDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
    await retiredDrawer.waitFor({ state: "detached" });
  }
  await openRetired(1, "旧的全局规则", "Agent / Retired global rules");

  // People: the list, one profile with both kinds of entries, and its retired entry.
  await main.locator(".rail-group").getByRole("button", { name: new RegExp("^" + zh["mem.people"]) }).click();
  const person = main.locator(".list-item").filter({ hasText: PERSON_NAME });
  await person.waitFor();
  await check("Agent / People");
  await person.getByRole("button", { name: zh["ppl.openNamed"].replace("{name}", PERSON_NAME), exact: true }).click();
  await visibleText(PROFILE_FACT).waitFor();
  await visibleText(PRIVATE_FACT).waitFor();
  await main.getByText(zh["ppl.vis.everywhere"], { exact: true }).waitFor();
  await main.getByText(zh["ppl.vis.private"], { exact: true }).waitFor();
  await check("Agent / Person profile");
  await openRetired(1, "以前的称呼：老王", "Agent / Retired profile entries");
  await main.getByRole("button", { name: zh["ppl.back"], exact: true }).click();
  await person.waitFor();

  // Knowledge: documents with their index state, the search test, sharing, then a conversation's answer mode.
  await main.getByRole("tab", { name: zh["kb.markdown"], exact: true }).click();
  const files = main.locator(".kb-files");
  for (const path of KB_PATHS) await files.getByText(path, { exact: true }).waitFor();
  await main.locator(".kb-overview").getByText(zh["kbo.passages"], { exact: true }).waitFor();
  await files.getByText(KB_PATHS[0]!, { exact: true }).click();
  await main.getByLabel(zh["kb.content"], { exact: true }).waitFor();
  await check("Agent / Knowledge base");
  if (width === 1440) {
    // A conversation's knowledge base counts against its own share of the passage limit (DU-83).
    // Under load the scope list and the totals arrive separately: pick the conversation once its row is there, and
    // give the totals the same slack as the other loads that wait on the index. A second pick reloads them once.
    const conversation = main.getByText("DM 9001", { exact: true }).first();
    await conversation.waitFor({ timeout: 30_000 });
    await conversation.click();
    const shareLine = main.locator(".kb-overview").getByText(new RegExp("^" + zh["kbo.passagesShare"].split("{p}")[0]!));
    if (!await shareLine.waitFor({ timeout: 20_000 }).then(() => true, () => false)) {
      await conversation.click();
      await shareLine.waitFor({ timeout: 30_000 });
    }
    await check("Agent / Conversation knowledge base");
    await main.getByText(zh["kb.global"], { exact: true }).first().click();
    await files.getByText(KB_PATHS[0]!, { exact: true }).waitFor();
  }
  await main.getByRole("button", { name: zh["kbi.open"], exact: true }).click();
  const importDrawer = page.getByRole("dialog", { name: zh["kbi.title"], exact: true });
  await importDrawer.getByRole("button", { name: zh["kbi.url"], exact: true }).click();
  await importDrawer.getByLabel(zh["kbi.urlLabel"], { exact: true }).fill("ftp://example.invalid/guide");
  await importDrawer.getByText(zh["kbi.urlInvalid"], { exact: true }).waitFor();
  await check("Knowledge import drawer");
  await importDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: zh["common.discard"], exact: true }).click();
  await importDrawer.waitFor({ state: "detached" });
  await tab(zh["kb.tabs"], zh["kb.tab.search"]);
  await main.getByRole("searchbox", { name: zh["kbs.query"], exact: true }).fill("后台任务 fixture");
  const [searchResponse] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/kb/search", { timeout: 30_000 }),
    main.getByRole("button", { name: zh["kbs.run"], exact: true }).click(),
  ]);
  assert.equal(searchResponse.status(), 200, "Knowledge search test failed: " + await searchResponse.text());
  await main.locator(".kbs-result").waitFor();
  await check("Agent / Knowledge search test");
  await tab(zh["kb.tabs"], zh["kb.tab.sharing"]);
  await main.locator(".kbsh .list-item").filter({ hasText: "guides/automation/" }).waitFor();
  await check("Agent / Knowledge sharing");
  // v0.6.4 sync sources: the importer's plugin is not installed, so the global source failed and cannot sync now;
  // "All" adds the group's paused source, whose delete asks about the documents it delivered.
  await tab(zh["kb.tabs"], zh["kb.tab.sources"]);
  const sourcesPanel = main.locator(".kbsrc");
  const handbookSource = sourcesPanel.locator(".list-item").filter({ hasText: KB_SOURCE_NAME });
  await handbookSource.getByText(zh["kbsrc.importerOff"], { exact: true }).waitFor();
  await handbookSource.getByText(zh["kbsrc.err.unavailable"], { exact: true }).waitFor();
  assert.ok(await handbookSource.getByRole("button", { name: zh["kbsrc.run"], exact: true }).isDisabled(), "A source without its importer cannot sync");
  await check("Agent / Knowledge sync sources");
  await sourcesPanel.getByRole("tab", { name: new RegExp("^" + zh["kbsrc.show.allTab"] + "\\s*2$") }).click();
  const faqSource = sourcesPanel.locator(".list-item").filter({ hasText: KB_SOURCE_GROUP });
  await faqSource.getByText(zh["kbsrc.paused"], { exact: true }).waitFor();
  await faqSource.getByRole("button", { name: zh["common.delete"], exact: true }).click();
  await faqSource.getByText(zh["kbsrc.deleteDocs"].replace("{n}", "3"), { exact: true }).waitFor();
  await check("Agent / Knowledge sync sources, delete choice");
  await faqSource.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
  await faqSource.getByRole("button", { name: zh["common.edit"], exact: true }).click();
  const sourceDrawer = page.getByRole("dialog", { name: zh["kbsrc.editTitle"].replace("{name}", KB_SOURCE_GROUP), exact: true });
  await sourceDrawer.getByText(zh["kbsrc.unavailableEdit"], { exact: true }).waitFor();
  await check("Knowledge source drawer");
  await sourceDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await sourceDrawer.waitFor({ state: "detached" });
  await sourcesPanel.getByRole("button", { name: zh["kbsrc.add"], exact: true }).click();
  const addSourceDrawer = page.getByRole("dialog", { name: zh["kbsrc.addTitle"], exact: true });
  await addSourceDrawer.getByText(zh["kbsrc.core.mcpResourcesHint"], { exact: true }).waitFor();
  await check("Knowledge source drawer with the built-in MCP importer");
  await addSourceDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await addSourceDrawer.waitFor({ state: "detached" });
  {
    // v0.6.38 P1: the drawer is position: fixed inside the clipping split and workspace panes. Its two top Selects sit
    // above those panes, and their menus once closed on the frame they opened. A second importer leaves the first
    // Select empty, so choosing one changes what it shows.
    type Sources = { importers: Array<Record<string, unknown>> } & Record<string, unknown>;
    const withTwoImporters = await rewrite<Sources>("/api/kb-sources", (body) => ({
      ...body,
      importers: [...body.importers, { ...body.importers[0], pluginId: "e2e-kb", id: "faq-pages", name: "E2E FAQ pages", description: "Fixture importer" }],
    }));
    await tab(zh["kb.tabs"], zh["kb.tab.sharing"]);
    await tab(zh["kb.tabs"], zh["kb.tab.sources"]);
    await sourcesPanel.getByRole("button", { name: zh["kbsrc.add"], exact: true }).click();
    await addSourceDrawer.waitFor();
    const importerSelect = addSourceDrawer.getByRole("combobox", { name: zh["kbsrc.f.importer"], exact: true });
    await importerSelect.getByText(zh["kbsrc.f.importerPick"], { exact: true }).waitFor();
    await importerSelect.click();
    const importerMenu = page.locator(".select-menu.shown").filter({ has: page.getByRole("option", { name: /E2E FAQ pages/ }) });
    await importerMenu.waitFor();
    assert.equal(await importerSelect.getAttribute("aria-expanded"), "true", "the importer menu stays open");
    await page.waitForTimeout(150);
    assert.equal(await importerSelect.getAttribute("aria-expanded"), "true", "the importer menu is still open a few frames later");
    assert.ok(await importerMenu.getByRole("option").first().isVisible(), "the importer menu shows its options");
    await check("Knowledge source drawer, importer menu open");
    await importerMenu.getByRole("option", { name: /E2E FAQ pages/ }).click();
    await importerSelect.getByText("E2E FAQ pages", { exact: true }).waitFor();
    assert.equal(await importerSelect.getAttribute("aria-expanded"), "false", "choosing an importer closes the menu");
    const collectionSelect = addSourceDrawer.getByRole("combobox", { name: zh["kbsrc.f.collection"], exact: true });
    await collectionSelect.click();
    const collectionMenu = page.locator(".select-menu.shown");
    await collectionMenu.waitFor();
    await page.waitForTimeout(150);
    assert.equal(await collectionSelect.getAttribute("aria-expanded"), "true", "the knowledge base menu stays open");
    assert.ok(await collectionMenu.getByRole("option").first().isVisible(), "the knowledge base menu shows its options");
    await check("Knowledge source drawer, knowledge base menu open");
    await page.keyboard.press("Escape");
    await collectionMenu.waitFor({ state: "detached" }).catch(() => undefined);
    assert.equal(await collectionSelect.getAttribute("aria-expanded"), "false", "Escape closes the knowledge base menu");
    await addSourceDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
    // The form changed, so closing asks first; the change is thrown away.
    await page.getByRole("alertdialog").getByRole("button", { name: zh["common.discard"], exact: true }).click();
    await addSourceDrawer.waitFor({ state: "detached" });
    await withTwoImporters();
  }
  // Keep exercising the empty catalogue returned by hosts without importers.
  await tab(zh["kb.tabs"], zh["kb.tab.sharing"]);
  await page.route("**/api/kb-sources", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), importers: [] } });
  }, { times: 1 });
  await tab(zh["kb.tabs"], zh["kb.tab.sources"]);
  await sourcesPanel.getByRole("button", { name: zh["kbsrc.add"], exact: true }).click();
  await addSourceDrawer.getByText(zh["kbsrc.noImporters"], { exact: true }).waitFor();
  await check("Knowledge source drawer without importers");
  await addSourceDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await addSourceDrawer.waitFor({ state: "detached" });
  await setLanguage("en");
  await sourcesPanel.getByText(en["kbsrc.err.unavailable"], { exact: true }).waitFor();
  await check("Agent / Knowledge sync sources (en)");
  await setLanguage("zh-CN");
  await group.click();
  await tab(zh["kb.tabs"], zh["kb.tab.answer"]);
  // One control for the mode, with the chosen mode explained under it.
  await main.getByText(zh["kba.assistHint"], { exact: true }).waitFor();
  await main.locator(".kba-paths").getByText("guides/automation/", { exact: true }).waitFor();
  await check("Agent / Knowledge answer mode");
  await tab(zh["kb.tabs"], zh["kb.tab.docs"]);
  await files.getByText("faq/常见问题.md", { exact: true }).waitFor();
  await check("Agent / Group knowledge base");

  // Sessions: transcripts and work records, with "Record now".
  await main.getByRole("tab", { name: zh["sess.mode"], exact: true }).click();
  // The replay of a conversation: its turns are cards with their full height (they once collapsed to their borders).
  // The conversations that have records are the list beside it; another one may have been active more recently.
  await main.locator(".rail-item", { hasText: GROUP_TITLE }).click();
  const replied = visibleText(TRANSCRIPT_REPLY);
  await replied.waitFor();
  const turnCard = main.locator("article.card", { hasText: TRANSCRIPT_REPLY });
  assert.ok(((await turnCard.boundingBox())?.height ?? 0) > 120, "a transcript turn shows its events");
  // How long the turn took is in its header.
  await turnCard.getByText(zh["sess.took"].replace("{time}", "12s"), { exact: true }).waitFor();
  await check("Agent / Transcript replay");
  // Side by side the frame fills the window: the page does not scroll, the list and the workspace do, and the frame
  // ends above the log dock whether that is closed or open. Stacked (860px and below) the page scrolls instead.
  if (!narrow) {
    const frame = () => page.evaluate(() => {
      const scroller = document.querySelector("main.main")!;
      const split = document.querySelector(".split")!.getBoundingClientRect();
      const dock = document.querySelector("section.terminal")!.getBoundingClientRect();
      return { pageScroll: scroller.scrollHeight - scroller.clientHeight, split: Math.round(split.height), under: Math.round(split.bottom - dock.top) };
    });
    const closed = await frame();
    assert.equal(closed.pageScroll, 0, "the sessions page does not scroll beside its panes");
    assert.ok(closed.under <= 0, "the split ends above the log dock");
    const dockToggle = page.locator("section.terminal .term-toggle");
    await dockToggle.click();
    await page.locator("section.terminal .term-body").waitFor();
    const open = await frame();
    assert.ok(open.split < closed.split, "the split gives way to the open log dock");
    // At its smallest height (400px) the frame stops shrinking and the page scrolls instead.
    if (open.split > 400) {
      assert.ok(open.under <= 0, "the open log dock covers nothing of the split");
      assert.equal(open.pageScroll, 0, "no second scrollbar beside the open log dock");
    }
    await check("Agent / Transcript replay above the open log dock");
    await dockToggle.click();
    await page.locator("section.terminal .term-body").waitFor({ state: "detached" });
  }
  await tab(zh["sess.tabs"], zh["sess.tab.episodes"]);
  await visibleText(EPISODE_TITLE).waitFor();
  await check("Agent / Work records");
  // Only on the last screen: new records of other conversations would come first in the picker afterwards.
  if (width < 500) {
    await main.getByRole("button", { name: zh["ep.record"], exact: true }).click();
    await main.locator(".eps-recorded").waitFor({ timeout: 60_000 });
    await check("Agent / Work records after recording");
  }

  await main.getByRole("tab", { name: zh["kb.structured"], exact: true }).click();
  await group.click();
  await visibleText(MEMORY_FACT).waitFor();
  await check("Agent / Group memory");
  // The conversation's own learning switch.
  await main.getByRole("button", { name: zh["lchat.button"], exact: true }).click();
  const learningDrawer = page.getByRole("dialog", { name: zh["lchat.title"], exact: true });
  assert.equal(await learningDrawer.getByRole("switch", { name: zh["lchat.switch"], exact: true }).getAttribute("aria-checked"), "true", "A conversation learns by default");
  await check("Conversation learning drawer");
  await learningDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await learningDrawer.waitFor({ state: "detached" });
  // The conversation's own settings: each screen flips streaming and saves, so the runs alternate between both values.
  await main.getByRole("button", { name: zh["conv.button"], exact: true }).click();
  const conversationDrawer = page.getByRole("dialog", { name: zh["conv.title"], exact: true });
  await conversationDrawer.getByRole("combobox", { name: zh["conv.engagement"], exact: true }).waitFor();
  const streaming = conversationDrawer.getByRole("combobox", { name: zh["conv.streaming"], exact: true });
  await check("Conversation settings drawer");
  const streamingOff = (await streaming.textContent())?.includes(zh["conv.streaming.off"]) ?? false;
  await streaming.click();
  await page.getByRole("option", { name: new RegExp("^" + zh[streamingOff ? "conv.streaming.auto" : "conv.streaming.off"]) }).click();
  // Members muting themselves follows the same alternation: a 10 minute limit with streaming off, not allowed with it on.
  await conversationDrawer.getByRole("combobox", { name: zh["conv.selfMute"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + zh[streamingOff ? "conv.selfMute.off" : "conv.selfMute.10m"]) }).click();
  // V23-4 (AD-6): members' requests to the moderators sit with the self-service switches and alternate with them.
  await conversationDrawer.getByText(zh["conv.modRequestsHint"], { exact: true }).waitFor();
  // v0.6.26 (decision 4A): the two switches that let a group's members generate music or video alternate with them.
  await conversationDrawer.getByText(zh["conv.media.title"], { exact: true }).waitFor();
  for (const key of ["conv.memberMusicHint", "conv.memberVideoHint"] as const) await conversationDrawer.getByText(zh[key], { exact: true }).waitFor();
  for (const key of ["conv.selfKick", "conv.selfRemind", "conv.modRequests", "conv.memberMusic", "conv.memberVideo"] as const) {
    const control = conversationDrawer.getByRole("switch", { name: zh[key], exact: true });
    assert.equal(await control.getAttribute("aria-checked"), String(streamingOff), key + " starts from what the last screen saved");
    await control.click();
  }
  await conversationDrawer.getByRole("switch", { name: zh["conv.memberVideo"], exact: true }).scrollIntoViewIfNeeded();
  await check("Conversation settings drawer, members' media switches");
  await conversationDrawer.getByRole("combobox", { name: zh["conv.selfDelete"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + zh[streamingOff ? "conv.selfDelete.off" : "conv.selfDelete.1h"]) }).click();
  const [conversationSaved] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/conversation") && response.request().method() === "PUT"),
    conversationDrawer.getByRole("button", { name: zh["common.save"], exact: true }).click(),
  ]);
  assert.equal(conversationSaved.status(), 200, "Conversation settings save failed: " + await conversationSaved.text());
  const conversationNow = await conversationSaved.json() as { streaming: string; selfMuteMaxSec: number; selfKick: boolean; selfDeleteMaxMin: number; selfRemind: boolean; allowModRequests: boolean; allowMemberMusic: boolean; allowMemberVideo: boolean };
  assert.equal(conversationNow.streaming, streamingOff ? "auto" : "off", "Streaming saved");
  assert.equal(conversationNow.selfMuteMaxSec, streamingOff ? 0 : 600, "Self-mute limit saved");
  assert.equal(conversationNow.selfKick, !streamingOff);
  assert.equal(conversationNow.selfDeleteMaxMin, streamingOff ? 0 : 60);
  assert.equal(conversationNow.selfRemind, !streamingOff);
  assert.equal(conversationNow.allowModRequests, !streamingOff, "Members' moderation requests saved");
  assert.deepEqual([conversationNow.allowMemberMusic, conversationNow.allowMemberVideo], [!streamingOff, !streamingOff], "Members' music and video switches saved");
  assert.ok(conversationSaved.request().headers()["x-csrf-token"], "Conversation settings are saved with the CSRF token");
  await conversationDrawer.waitFor({ state: "detached" });
  await closeToasts();
  await openRetired(5, RETIRED_FACT, "Agent / Retired group memories");
  await tab(zh["mem.tabs"], zh["mem.tab.summary"]);
  await visibleText("浏览器验证摘要").waitFor();
  await check("Agent / Group summary");
  // v0.6.22: the recall test ranks what this conversation holds for a sentence; nothing is saved or counted.
  await tab(zh["mem.tabs"], zh["mem.tab.recall"]);
  const recall = main.locator(".recall");
  await recall.getByRole("searchbox", { name: zh["recall.query"], exact: true }).fill("operating notes review");
  const [recalled] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/recall")),
    recall.getByRole("button", { name: zh["recall.run"], exact: true }).click(),
  ]);
  assert.equal(recalled.status(), 200, "Recall test failed: " + await recalled.text());
  // The same sentence is kept in this group and as a global memory: both match, and the global one says where it is from.
  const recallHits = recall.locator(".recall-result .list-item").filter({ hasText: MEMORY_FACT });
  await recallHits.first().waitFor();
  assert.equal(await recallHits.count(), 2, "The group's memory and the global one match");
  assert.equal(await recallHits.getByText(zh["recall.global"], { exact: true }).count(), 1, "Only the global memory is marked as global");
  await check("Agent / Recall test");
  // Why the bot stayed silent, as plain checks: the channel runs, the bot is in the group, a chat model is set.
  const diagnosis = main.locator("details.diag");
  await diagnosis.locator("summary").click();
  await diagnosis.getByText(zh["diag.channel.running"], { exact: true }).waitFor();
  await diagnosis.getByText(zh["diag.member.in"], { exact: true }).waitFor();
  assert.equal(await diagnosis.getByText(zh["diag.model.none"], { exact: true }).count(), 0, "The fixture has a chat model");
  await diagnosis.getByRole("button", { name: zh["diag.recheck"], exact: true }).scrollIntoViewIfNeeded();
  await check("Agent / Reply diagnosis");
  await diagnosis.locator("summary").click();

  // Learning: the entries that wait for an owner come first, then the whole ledger, the lessons of each scope and the retired ones.
  // v0.6.22: what the linked records add to an entry (tools, how they failed, lessons it contradicts). The fixture's
  // turns ran no tool, so the waiting lesson is given those names here.
  type LedgerAnswer = { events: Array<{ summary: string; evidence: Record<string, unknown> }> };
  const withoutEvidence = await rewrite<LedgerAnswer>("/api/learning/events", (body) => ({
    ...body,
    events: body.events.map((event) => event.summary !== LEARNING_PENDING ? event : {
      ...event, evidence: { ...event.evidence, toolNames: ["web_fetch_clean", "kb_search"], errorClasses: ["error", "correction"], conflictsWith: [3, 12], signalCount: 2, confidence: 0.6 },
    }),
  }));
  await tab(zh["agent.tabs"], zh["agent.tab.learning"]);
  await heading(zh["lrn.title"]).waitFor();
  // The modes are one strip under the figures, not a grid of their own.
  const modes = main.locator(".lrn-head .lrn-strip");
  await modes.getByText(zh["lrn.modes"], { exact: true }).waitFor();
  assert.equal(await modes.locator(".lrn-mode").count(), 7, "Every learning mode is in the strip");
  const ledger = main.locator(".lrn-ledger");
  const entries = ledger.locator(".list-item");
  await entries.filter({ hasText: LEARNING_PENDING }).getByRole("button", { name: zh["lrn.approve"], exact: true }).waitFor();
  const evidence = entries.filter({ hasText: LEARNING_PENDING }).getByRole("group", { name: zh["lrn.ev.details"], exact: true });
  await evidence.getByText(zh["lrn.ev.conflicts"].replace("{ids}", "#3" + zh["common.listSep"] + "#12"), { exact: true }).waitFor();
  for (const text of [zh["lrn.ev.class.error"], zh["lrn.ev.class.correction"], "web_fetch_clean", "kb_search", zh["lrn.ev.signals"].replace("{n}", "2"), zh["lrn.ev.confidence"].replace("{p}", "60")]) {
    await evidence.getByText(text, { exact: true }).waitFor();
  }
  await entries.filter({ hasText: LEARNING_PENDING }).locator(".list-meta").getByText(zh["lrn.origin.owner"], { exact: true }).waitFor();
  assert.equal(await entries.count(), await ledger.getByRole("button", { name: zh["lrn.approve"], exact: true }).count(), "The ledger opens on the waiting entries only");
  await check("Agent / Learning, waiting entries");
  await withoutEvidence();
  await ledger.getByRole("combobox", { name: zh["lrn.filter.status"], exact: true }).click();
  await page.getByRole("option", { name: zh["lrn.filter.allStatus"], exact: true }).click();
  const applied = entries.filter({ hasText: LEARNING_FACT });
  await applied.getByRole("button", { name: zh["lrn.undo"], exact: true }).waitFor();
  await applied.locator(".lrn-diff").waitFor();
  await ledger.getByText(zh["lrn.by.expired"]).first().waitFor();
  assert.ok(await entries.count() >= 7, "Every ledger entry is listed");
  await check("Agent / Learning log");
  await tab(zh["lrn.parts"], new RegExp("^" + zh["lrn.part.lessons"]));
  const lessons = main.locator(".lsn");
  await lessons.getByText(LESSON_TEXT, { exact: true }).waitFor();
  await lessons.getByText(zh["lsn.mirror"], { exact: true }).waitFor();
  await check("Agent / Global lessons");
  // Every scope together: the global lesson and a conversation's own in one list, each naming its scope.
  await lessons.getByRole("combobox", { name: zh["lsn.scope"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + zh["lsn.scope.all"]) }).click();
  await lessons.getByText(MEMBER_LESSON, { exact: true }).waitFor();
  await lessons.getByText(LESSON_TEXT, { exact: true }).waitFor();
  assert.equal(await lessons.getByText(zh["lsn.mirror"], { exact: true }).count(), 0, "the mirror note belongs to the global scope only");
  const lessonSearch = lessons.getByRole("searchbox", { name: zh["lsn.search"], exact: true });
  await lessonSearch.fill(MEMBER_LESSON);
  await lessons.getByText(LESSON_TEXT, { exact: true }).waitFor({ state: "detached" });
  await lessons.getByText(MEMBER_LESSON, { exact: true }).waitFor();
  await check("Agent / Lessons of every scope, searched");
  await lessonSearch.fill("no lesson says this");
  await lessons.getByText(zh["lsn.noMatch"], { exact: true }).waitFor();
  await lessonSearch.fill("");
  await lessons.getByRole("combobox", { name: zh["lsn.scope"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + GROUP_TITLE) }).click();
  await lessons.getByText(MEMBER_LESSON, { exact: true }).waitFor();
  await check("Agent / Conversation lessons");
  await lessons.getByRole("tab", { name: new RegExp("^" + zh["lsn.view.retired"] + "\\s*1$") }).click();
  await lessons.getByText(RETIRED_LESSON, { exact: true }).waitFor();
  await check("Agent / Retired lessons");
  await lessons.getByRole("button", { name: zh["lsn.add"], exact: true }).click();
  const lessonDrawer = page.getByRole("dialog", { name: zh["lsn.drawer.add"], exact: true });
  await lessonDrawer.getByRole("combobox", { name: zh["lsn.f.kind"], exact: true }).waitFor();
  await check("Lesson drawer");
  await lessonDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await lessonDrawer.waitFor({ state: "detached" });
  // DU-101: what the bot may learn is set where it is reviewed, not on System → General.
  await tab(zh["lrn.parts"], zh["lrn.part.settings"]);
  await visibleText(zh["learn.memoryTitle"]).waitFor();
  await main.getByRole("switch", { name: zh["learn.kbAuto"], exact: true }).waitFor();
  await main.getByRole("combobox", { name: zh["learn.fact"], exact: true }).waitFor();
  await main.getByRole("switch", { name: zh["learn.weekly"], exact: true }).waitFor();
  await check("Agent / Learning settings");

  await tab(zh["agent.tabs"], zh["agent.tab.rbac"]);
  // v0.6.22: the page is four views. Access opens with the matrix; join verification and its question library, the
  // group rules and the effective permissions each have their own, so the tables are counted where they now are.
  const rbacViews = main.getByRole("tablist", { name: zh["rbac.parts"], exact: true });
  // The matrix waits on the access rules, the people and the channels together: slower than one list under load.
  await tableRows.getByText("alpha:" + MEMBER_ID, { exact: true }).waitFor({ timeout: 30_000 });
  assert.equal(await rbacViews.getByRole("tab").count(), 4, "Access, verification, group rules and effective permissions");
  await check("Agent / RBAC access matrix", 1);
  await tab(zh["rbac.parts"], zh["rbac.part.verify"]);
  await tableRows.getByText(GROUP_TITLE, { exact: true }).waitFor();
  assert.equal(await main.locator(".matrix").count(), 0, "The matrix stays on the access view");
  await check("Agent / RBAC and join verification", 2);
  // DU-93: the question library, counts and times per language, never a question.
  const library = main.locator(".card").filter({ hasText: zh["vpool.title"] });
  await library.getByRole("cell", { name: zh["lang.zh"], exact: true }).waitFor();
  await library.getByRole("button", { name: zh["vpool.rotate"], exact: true }).scrollIntoViewIfNeeded();
  await check("Agent / Join verification question library", 2);
  // v0.6.27 Track 3: the count field is a number input. Cleared, it says what it needs and both buttons wait; typed
  // again, each button sends one request with that count, and nothing throws. The service's answers are given here
  // (a newer one with what the request did, then an older one with the libraries only), so no question is written.
  const countField = library.getByLabel(zh["vpool.count"], { exact: true });
  const generateButton = library.getByRole("button", { name: zh["vpool.generate"], exact: true });
  const rotateButton = library.getByRole("button", { name: zh["vpool.rotate"], exact: true });
  await countField.fill("");
  await library.getByText(say(zh, "vpool.countRange", { min: 1, max: 50 }), { exact: true }).waitFor();
  assert.ok(await generateButton.isDisabled() && await rotateButton.isDisabled(), "A cleared count waits");
  for (const typed of ["0", "51", "2.5"]) {
    await countField.fill(typed);
    assert.ok(await generateButton.isDisabled(), "A count of " + typed + " waits");
  }
  await countField.fill("");
  await countField.pressSequentially("5");
  assert.equal(await countField.inputValue(), "5");
  let poolState = { locale: "zh-CN", size: 30, target: 30, modelReady: true, pausedUntil: 0 };
  const poolPosts: unknown[] = [];
  const poolPath = (url: URL) => url.pathname === "/api/verification/pool";
  const answerPool = async (route: Route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { libraries: [poolState] } });
    const body = request.postDataJSON() as { action: "generate" | "rotate"; count: number };
    poolPosts.push(body);
    if (body.action === "generate") {
      poolState = { ...poolState, target: poolState.target + body.count };
      return route.fulfill({ json: { libraries: [poolState], addedTarget: body.count, size: poolState.size, target: poolState.target, pausedUntil: 0 } });
    }
    poolState = { ...poolState, size: poolState.size - body.count };
    return route.fulfill({ json: { libraries: [poolState] } });
  };
  await page.route(poolPath, answerPool);
  // The table shows the answered figures from the refresh on.
  await library.getByRole("button", { name: zh["common.refresh"], exact: true }).click();
  await library.getByRole("cell", { name: "30 / 30", exact: true }).waitFor();
  await generateButton.click();
  await page.locator(".toast").getByText(say(zh, "vpool.generatedTo", { added: 5, size: 30, target: 35 }), { exact: true }).waitFor();
  await library.getByRole("cell", { name: "30 / 35", exact: true }).waitFor();
  await closeToasts();
  await rotateButton.click();
  await page.locator(".toast").getByText(say(zh, "vpool.rotatedTo", { removed: 5, size: 25, target: 35 }), { exact: true }).waitFor();
  await library.getByRole("cell", { name: "25 / 35", exact: true }).waitFor();
  await closeToasts();
  assert.deepEqual(poolPosts.map((body) => fields(body, "action", "count", "language")), [
    { action: "generate", count: 5, language: "zh-CN" }, { action: "rotate", count: 5, language: "zh-CN" },
  ], "Each button sends one request with the typed count");
  await check("Agent / Question library after generate and rotate", 2);
  await page.unroute(poolPath, answerPool);
  // Without a group as the scope the rules and the inspector say what to pick.
  await tab(zh["rbac.parts"], zh["rbac.part.rules"]);
  await visibleText(zh["rbac.rulesPick"]).waitFor();
  await tab(zh["rbac.parts"], zh["rbac.part.effective"]);
  await visibleText(zh["eff.pickChat"]).waitFor();
  await check("Agent / Effective permissions without a conversation");
  await tab(zh["rbac.parts"], zh["rbac.part.access"]);
  await tableRows.getByText("alpha:" + MEMBER_ID, { exact: true }).waitFor();
  await main.locator("summary").filter({ hasText: zh["rbac.includes"] }).click();
  await main.locator("details").getByText(/mod_restrict/).first().waitFor();
  const userRule = main.locator(".matrix tbody tr").filter({ hasText: "alpha:" + MEMBER_ID });
  const modCell = userRule.getByRole("checkbox").nth(1);
  const modDrawer = page.getByRole("dialog", { name: zh["rbac.modTitle"], exact: true });
  if (await modCell.getAttribute("aria-checked") === "true") {
    await userRule.getByRole("button", { name: zh["rbac.limited"] }).click();
    assert.equal(await modDrawer.getByRole("checkbox", { name: "mod_restrict" }).getAttribute("aria-checked"), "true");
  } else {
    await modCell.click();
    await modDrawer.getByRole("checkbox", { name: zh["rbac.choose"] }).click();
    await modDrawer.getByRole("checkbox", { name: "mod_restrict" }).click();
  }
  await modDrawer.getByRole("textbox", { name: new RegExp(zh["rbac.muteLimit"]) }).fill("120");
  await check("Moderation limits drawer");
  const [grant] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/acl") && r.request().method() === "PUT"),
    modDrawer.getByRole("button", { name: zh["common.save"], exact: true }).click(),
  ]);
  assert.equal(grant.status(), 200);
  assert.deepEqual((await grant.json()).limits.mod, { only: ["mod_restrict"], maxMuteSec: 120 });
  await modDrawer.waitFor({ state: "detached" });
  await closeToasts();
  await main.getByRole("combobox", { name: zh["rbac.scope"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp(GROUP_TITLE) }).click();
  await main.getByRole("switch", { name: zh["conv.selfKick"] }).waitFor();
  const modRequests = main.getByRole("switch", { name: zh["conv.modRequests"] });
  assert.equal(await modRequests.getAttribute("aria-checked"), String(!streamingOff), "The group's switch for members' moderation requests shows what the drawer saved");
  await modRequests.scrollIntoViewIfNeeded();
  await check("Group self-service next to the access matrix", 1);
  // Flipped here it counts as an edit of the card, and Revert puts the saved value back: nothing is sent.
  await modRequests.click();
  assert.equal(await modRequests.getAttribute("aria-checked"), String(streamingOff));
  const selfServiceCard = main.locator(".card").filter({ has: page.getByRole("switch", { name: zh["conv.modRequests"] }) }).last();
  await selfServiceCard.getByRole("button", { name: zh["common.revert"], exact: true }).click();
  assert.equal(await modRequests.getAttribute("aria-checked"), String(!streamingOff), "Revert restores the saved switch");
  // v0.6.26 (decision 4A): the group's two media switches sit in the same card and show what the drawer saved. One is
  // saved from here, alone and with the CSRF token, read back from the service and put back as it was.
  const memberMusic = main.getByRole("switch", { name: zh["conv.memberMusic"], exact: true });
  const memberVideo = main.getByRole("switch", { name: zh["conv.memberVideo"], exact: true });
  for (const key of ["conv.media.title", "conv.media.desc", "conv.memberMusicHint", "conv.memberVideoHint"] as const) await selfServiceCard.getByText(zh[key], { exact: true }).waitFor();
  assert.deepEqual([await memberMusic.getAttribute("aria-checked"), await memberVideo.getAttribute("aria-checked")], [String(!streamingOff), String(!streamingOff)],
    "The group's media switches show what the drawer saved");
  await memberVideo.scrollIntoViewIfNeeded();
  await check("Group media switches next to the access matrix", 1);
  const groupSaved = () => page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/conversation") && r.request().method() === "PUT");
  const saveGroup = selfServiceCard.getByRole("button", { name: zh["common.save"], exact: true });
  assert.ok(await saveGroup.isDisabled(), "Nothing to save until a switch is flipped");
  await memberMusic.click();
  const [musicSaved] = await Promise.all([groupSaved(), saveGroup.click()]);
  assert.equal(musicSaved.status(), 200, "Saving the group's music switch failed: " + await musicSaved.text());
  assert.deepEqual(musicSaved.request().postDataJSON(), { allowMemberMusic: streamingOff }, "Only the switch that changed is sent");
  assert.ok(musicSaved.request().headers()["x-csrf-token"], "A group's switch is saved with the CSRF token");
  assert.deepEqual(fields(await musicSaved.json(), "allowMemberMusic", "allowMemberVideo", "allowModRequests"), { allowMemberMusic: streamingOff, allowMemberVideo: !streamingOff, allowModRequests: !streamingOff }, "The other switches keep their values");
  await closeToasts();
  const groupPath = new URL(musicSaved.url()).pathname;
  assert.deepEqual(fields(await (await page.request.get(groupPath)).json(), "chatType", "allowMemberMusic", "allowMemberVideo"), { chatType: "group", allowMemberMusic: streamingOff, allowMemberVideo: !streamingOff }, "The service kept the group's music switch");
  assert.equal(await memberMusic.getAttribute("aria-checked"), String(streamingOff));
  await setLanguage("en");
  const memberMusicEn = main.getByRole("switch", { name: en["conv.memberMusic"], exact: true });
  for (const key of ["conv.media.title", "conv.memberMusicHint", "conv.memberVideo", "conv.memberVideoHint"] as const) await main.getByText(en[key], { exact: true }).first().waitFor();
  await main.getByRole("switch", { name: en["conv.memberVideo"], exact: true }).scrollIntoViewIfNeeded();
  await check("Group media switches (en)", 1);
  await memberMusicEn.click();
  const [musicRestored] = await Promise.all([groupSaved(), main.locator(".card").filter({ has: page.getByRole("switch", { name: en["conv.memberMusic"], exact: true }) }).last().getByRole("button", { name: en["common.save"], exact: true }).click()]);
  assert.deepEqual(musicRestored.request().postDataJSON(), { allowMemberMusic: !streamingOff });
  assert.deepEqual(fields(await musicRestored.json(), "allowMemberMusic", "allowMemberVideo"), { allowMemberMusic: !streamingOff, allowMemberVideo: !streamingOff }, "The group's media switches are as the drawer saved them");
  await setLanguage("zh-CN");
  await closeToasts();
  assert.equal(await memberMusic.getAttribute("aria-checked"), String(!streamingOff));
  const review = main.getByRole("combobox", { name: zh["ver.spam"], exact: true });
  if (width === 1440) {
    await review.click();
    const [savedReview] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/verification") && r.request().method() === "PUT"),
      page.getByRole("option", { name: zh["ver.spam.log"], exact: true }).click(),
    ]);
    assert.equal((await savedReview.json()).spamReview, "log");
    await closeToasts();
  }
  await review.getByText(zh["ver.spam.log"], { exact: true }).waitFor();
  // The member's limited moderation grant, saved above for every conversation, as it comes out in this group.
  await tab(zh["rbac.parts"], zh["rbac.part.effective"]);
  await heading(zh["eff.title"]).waitFor();
  await main.getByLabel(zh["rbac.userId"], { exact: true }).fill(MEMBER_ID);
  const [inspected] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/effective-permissions")),
    main.getByRole("button", { name: zh["eff.check"], exact: true }).click(),
  ]);
  assert.equal(inspected.status(), 200, "Effective permissions failed: " + await inspected.text());
  const effective = await inspected.json() as { userId: string; isOwner: boolean; capabilities: string[]; modLimited: boolean; modTools: string[]; modBounds: { maxMuteSec: number | null } };
  assert.deepEqual([effective.userId, effective.isOwner, effective.modLimited, effective.modTools, effective.modBounds.maxMuteSec], [MEMBER_ID, false, true, ["mod_restrict"], 120]);
  const inspector = main.locator(".eff-result");
  await inspector.getByText(zh["eff.mod.limited"], { exact: true }).waitFor();
  await inspector.getByText("mod_restrict", { exact: true }).waitFor();
  // V23-4: the grant names mod_restrict alone. Its mute bound is shown; deleting is not within reach at all, which
  // reads "not granted" and never "no limit".
  await inspector.getByText(zh["eff.mod.mute"].replace("{limit}", zh["common.everyMinutes"].replace("{n}", "2")), { exact: true }).waitFor();
  await inspector.getByText(zh["eff.mod.delete"].replace("{limit}", zh["eff.notGranted"]), { exact: true }).waitFor();
  assert.equal(await inspector.locator(".list-meta").getByText(zh["eff.unbounded"]).count(), 0, "A tool outside a limited grant is never shown as unlimited");
  await inspector.scrollIntoViewIfNeeded();
  await check("Agent / Effective permissions");
  // DU-92: the group's rules and their log have a view of their own.
  await tab(zh["rbac.parts"], zh["rbac.part.rules"]);
  const rulesCard = main.locator(".card").filter({ hasText: zh["rules.desc"] });
  await rulesCard.getByRole("switch", { name: zh["rules.flood"], exact: true }).scrollIntoViewIfNeeded();
  await check("Group rules");
  if (width === 1440) {
    // One service serves every width: the rules are changed once.
    await rulesCard.getByRole("switch", { name: zh["rules.flood"], exact: true }).click();
    await rulesCard.getByRole("checkbox", { name: zh["rules.lock.links"], exact: true }).click();
    await rulesCard.getByRole("switch", { name: zh["rules.blocklist"], exact: true }).click();
    await rulesCard.getByRole("textbox", { name: zh["rules.blocklist.words"] }).fill("casino\n代开发票");
    const [savedRules] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/rules") && r.request().method() === "PUT"),
      rulesCard.getByRole("button", { name: zh["common.save"], exact: true }).click(),
    ]);
    assert.equal(savedRules.status(), 200);
    const saved = (await savedRules.json()).rules;
    assert.deepEqual([saved.flood.enabled, saved.locks.links, saved.blocklist.words], [true, true, ["casino", "代开发票"]]);
    await closeToasts();
  }
  await rulesCard.getByRole("textbox", { name: zh["rules.blocklist.words"] }).scrollIntoViewIfNeeded();
  await check("Group rules switched on");
  await main.locator(".card").filter({ hasText: zh["rules.logDesc"] }).scrollIntoViewIfNeeded();
  await check("Group rule log");
  await tab(zh["rbac.parts"], zh["rbac.part.access"]);
  const everyone = main.locator(".matrix tbody tr").nth(1).getByRole("checkbox").nth(1);
  await everyone.click();
  await modDrawer.getByRole("button", { name: zh["common.save"], exact: true }).click();
  const confirmMod = page.getByRole("alertdialog");
  await confirmMod.getByText(zh["rbac.everyoneMod"]).waitFor();
  await confirmMod.getByRole("button", { name: zh["common.cancel"] }).click();
  await modDrawer.getByRole("button", { name: zh["common.cancel"] }).click();
  assert.equal(await everyone.getAttribute("aria-checked"), "false");

  await visit(zh["nav.extensions"]);
  await visibleText(zh["market.allOff"]).waitFor();
  // One retired skill and one retired plugin are installed.
  await main.locator(".retired-banner").getByText(zh["retired.banner"].replace("{n}", "2"), { exact: true }).waitFor();
  await check("Extensions / Marketplace");
  {
    // v0.6.38: a search for a retired official plugin says where it went, with one click to its replacement. Every
    // source is off in the fixture, so the answer is given one enabled source, the replacement and the retired list.
    type Store = { sources: Array<Record<string, unknown> & { id: string }>; items: Array<Record<string, unknown>>; retired?: Array<Record<string, unknown>> };
    const withRetired = await rewrite<Store>("/api/marketplace", (body) => {
      const sourceId = body.sources[0]?.id ?? "official";
      const hasFeed = body.items.some((item) => item.id === "feed-watch" && item.kind === "plugin");
      return {
        ...body,
        sources: body.sources.map((source, index) => (index === 0 ? { ...source, enabled: true, error: undefined } : source)),
        items: hasFeed ? body.items : [...body.items, {
          sourceId, schemaVersion: 2, kind: "plugin", id: "feed-watch", name: "Feed watch", description: "Watches feeds and releases.",
          version: "1.0.0", minCoreVersion: "0.6.0", risk: "safe", category: "utility", author: "tgseek",
          permissions: { channel: [], tools: [], storage: [], network: [], secrets: [], automation: [] },
          installedVersion: null, updateAvailable: false, compatible: true, installable: true, manifestUrl: "", sha256: "", bundleUrl: "", bundleSha256: "",
        }],
        retired: [
          ...(body.retired ?? []).filter((entry) => entry.id !== "release-watch"),
          { id: "release-watch", kind: "plugin", reason: "merged", replacedBy: "feed-watch" },
        ],
      };
    });
    await page.reload();
    await main.getByRole("tablist", { name: zh["ext.tabs"], exact: true }).getByRole("tab", { name: zh["ext.tab.market"], exact: true, selected: true }).waitFor();
    const storeSearch = main.getByRole("searchbox", { name: zh["market.search"], exact: true });
    await storeSearch.fill("release-watch");
    const retiredHint = main.locator(".retired-hint");
    await retiredHint.getByText(zh["market.retiredTitle"], { exact: true }).waitFor();
    await retiredHint.locator("code", { hasText: "release-watch" }).waitFor();
    await retiredHint.getByText(say(zh, "retired.merged", { id: "feed-watch" }), { exact: true }).waitFor();
    assert.ok(!(await retiredHint.innerText()).includes(String.fromCharCode(0xb7)), "no middle dot in the retired hint");
    await check("Extensions / Market retired hint");
    await retiredHint.getByRole("button", { name: say(zh, "market.retiredView", { id: "feed-watch" }), exact: true }).click();
    assert.equal(await storeSearch.inputValue(), "feed-watch", "the search names the replacement");
    await main.locator(".store-card").filter({ hasText: "feed-watch" }).first().waitFor();
    await retiredHint.waitFor({ state: "detached" });
    await check("Extensions / Market replacement");
    await storeSearch.fill("");
    await withRetired();
    await page.reload();
    await visibleText(zh["market.allOff"]).waitFor();
  }
  // v0.6.22: a newer version in the marketplace index shows in the plugin's drawer too. Every source is off in the
  // fixture, so the index is given one entry for the installed plugin here.
  type Catalog = { sources: Array<{ id: string; name: string }>; items: Array<Record<string, unknown>> };
  const withoutNewerVersion = await rewrite<Catalog>("/api/marketplace", (body) => ({
    ...body,
    items: [...body.items, {
      sourceId: body.sources[0]?.id ?? "official", schemaVersion: 2, kind: "plugin", id: RETIRED_PLUGIN_ID, name: "Plugin " + RETIRED_PLUGIN_ID, description: "",
      version: "9.9.9", minCoreVersion: "0.6.0", risk: "safe", category: "utility", author: "tgseek",
      permissions: { channel: [], tools: [], storage: [], network: [], secrets: [], automation: [] },
      installedVersion: "1.0.0", updateAvailable: true, compatible: true, installable: true, manifestUrl: "", sha256: "", bundleUrl: "", bundleSha256: "",
    }],
  }));
  await tab(zh["ext.tabs"], zh["ext.tab.installed"]);
  await visibleText("Plugin e2e-chan").waitFor();
  // The manifest's Chinese description replaces the English one in a Chinese console (DU-103).
  await main.locator(".setting").filter({ hasText: "Plugin e2e-chan" }).getByText(CHANNEL_PLUGIN_DESCRIPTION_ZH, { exact: true }).first().waitFor();
  // A retired official plugin: the badge, the reason with the advice, and one uninstall button among the row's actions. An uploaded plugin has none.
  const retiredPlugin = main.locator(".setting").filter({ hasText: "Plugin " + RETIRED_PLUGIN_ID });
  await retiredPlugin.getByText(zh["retired.badge"], { exact: true }).waitFor();
  const retiredNote = retiredPlugin.locator(".retired-note");
  await retiredNote.getByText(zh["retired.discontinued"] + zh["retired.keepsWorking"], { exact: true }).waitFor();
  // One uninstall button, with the row's other actions: the note only says why.
  assert.equal(await retiredPlugin.getByRole("button", { name: zh["inst.uninstall"], exact: true }).count(), 1, "One uninstall button on a retired plugin");
  assert.equal(await main.locator(".setting").filter({ hasText: "Plugin e2e-chan" }).getByText(zh["retired.badge"], { exact: true }).count(), 0, "An uploaded plugin is never marked");
  await check("Extensions / Installed");

  // v0.6.4 runtime drawer: the retired plugin is on everywhere by default and was switched on in the group by the console.
  const runtimeTitle = (lang: Record<"prt.title", string>) => lang["prt.title"].replace("{name}", "Plugin " + RETIRED_PLUGIN_ID);
  // v0.6.27 Track 3: enough conversations without a decision that the picker's menu is taller than the short card it
  // sits in. The service's list gets eight more here, each with a two-line option (name and hint).
  type ChatBody = { chats: Array<Record<string, unknown> & { scopeKey: string; chatId: string }> };
  const PICK_TITLES = Array.from({ length: 8 }, (_, index) => "选择器验证会话 " + (index + 1) + " — Picker check " + "很长的会话名称".repeat(index % 3 + 1));
  const withMoreChats = await rewrite<ChatBody>("/api/chats", (body) => ({
    ...body,
    chats: [...body.chats, ...PICK_TITLES.map((title, index) => ({
      ...body.chats[0]!, scopeKey: "alpha:chat:" + (8100 + index), chatId: String(8100 + index), chatType: "group", title, isMember: true, lastMessageAt: Date.now() - index * 60_000,
    }))],
  }));
  await retiredPlugin.getByRole("button", { name: zh["inst.details"], exact: true }).click();
  const runtimeDrawer = page.getByRole("dialog", { name: runtimeTitle(zh), exact: true });
  await runtimeDrawer.getByText(zh["prt.where.everywhere"], { exact: true }).waitFor();
  const scopeRow = runtimeDrawer.locator(".prt-row").filter({ hasText: GROUP_TITLE });
  await scopeRow.getByRole("button", { name: zh["prt.where.reset"], exact: true }).waitFor();
  await runtimeDrawer.getByText(zh["prt.update"].replace("{version}", "9.9.9"), { exact: true }).waitFor();
  // It is switched off: the figures of a running plugin are left out.
  assert.equal(await runtimeDrawer.getByText(zh["prt.run.title"], { exact: true }).count(), 0, "A stopped plugin shows no runtime figures");
  await check("Plugin runtime drawer");
  // The conversation picker sits in the footer of a short card (overflow: hidden) in the drawer body (a scroller).
  // Its open menu floats in the visible viewport: inside all four edges, at least 80 px tall, about 4 px from the
  // trigger, and what is drawn at the first and the last visible option is that option, not the card over it.
  const scopePicker = runtimeDrawer.getByRole("combobox", { name: zh["prt.where.pick"], exact: true });
  await scopePicker.scrollIntoViewIfNeeded();
  const drawerScroll = () => runtimeDrawer.locator(".drawer-body").evaluate((body) => ({ top: body.scrollTop, card: Math.round(body.querySelector(".prt-add")!.getBoundingClientRect().top) }));
  async function menuGeometry() {
    const listId = await scopePicker.getAttribute("aria-controls");
    assert.ok(listId, "The open picker names its listbox");
    const listbox = page.locator("#" + listId);
    await listbox.waitFor({ state: "visible" });
    // Two frames: the menu is placed after the options are in.
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    return listbox.evaluate((menu) => {
      const box = menu.getBoundingClientRect();
      const trigger = document.querySelector("[aria-controls='" + menu.id + "']")!.getBoundingClientRect();
      const options = [...menu.querySelectorAll<HTMLElement>("[role=option]")];
      const shown = options.filter((option) => {
        const rect = option.getBoundingClientRect();
        return rect.bottom > box.top + 2 && rect.top < box.bottom - 2;
      });
      const hit = (option: HTMLElement | undefined) => {
        if (!option) return false;
        const rect = option.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = (Math.max(rect.top, box.top) + Math.min(rect.bottom, box.bottom)) / 2;
        const element = document.elementFromPoint(x, y);
        return Boolean(element && option.contains(element));
      };
      return {
        top: Math.round(box.top), bottom: Math.round(box.bottom), left: Math.round(box.left), right: Math.round(box.right), height: Math.round(box.height),
        innerWidth, innerHeight, options: options.length, shown: shown.length, side: menu.dataset.side ?? "",
        gap: Math.round(menu.dataset.side === "above" ? trigger.top - box.bottom : box.top - trigger.bottom),
        firstHit: hit(shown[0]), lastHit: hit(shown[shown.length - 1]), topLayer: menu.matches(":popover-open"),
        scrolls: menu.scrollHeight > menu.clientHeight + 1,
      };
    });
  }
  const before = await drawerScroll();
  await scopePicker.click();
  const geometry = await menuGeometry();
  const geometryProblems = [
    geometry.top < 0 && "top " + geometry.top, geometry.left < 0 && "left " + geometry.left,
    geometry.bottom > geometry.innerHeight && "bottom " + geometry.bottom + " > " + geometry.innerHeight,
    geometry.right > geometry.innerWidth && "right " + geometry.right + " > " + geometry.innerWidth,
    geometry.height <= 80 && "height " + geometry.height, geometry.options < 8 && "options " + geometry.options,
    !geometry.firstHit && "first visible option is covered", !geometry.lastHit && "last visible option is covered",
    !geometry.topLayer && "not in the top layer", Math.abs(geometry.gap - 4) > 1 && "gap " + geometry.gap,
  ].filter(Boolean);
  assert.deepEqual(geometryProblems, [], "Picker menu geometry at " + width + "×" + height + ": " + JSON.stringify(geometry));
  await check("Plugin runtime drawer with the conversation picker open");
  // Escape closes the menu only; the drawer stays.
  await page.keyboard.press("Escape");
  assert.equal(await scopePicker.getAttribute("aria-expanded"), "false", "Escape closes the menu");
  assert.ok(await runtimeDrawer.isVisible(), "Escape on the menu leaves the drawer open");
  // Open again, scroll the list to its end and pick the last conversation: the list scrolls, the drawer does not.
  await scopePicker.click();
  const reopened = await menuGeometry();
  const lastTitle = PICK_TITLES.at(-1)!;
  const listbox = page.locator("#" + await scopePicker.getAttribute("aria-controls"));
  await listbox.evaluate((menu) => { menu.scrollTop = menu.scrollHeight; });
  const lastHit = await listbox.getByRole("option", { name: new RegExp("^" + lastTitle) }).evaluate((option) => {
    const rect = option.getBoundingClientRect();
    const element = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return Boolean(element && option.contains(element));
  });
  assert.ok(lastHit, "The last option, scrolled into the list, is what is drawn at its centre");
  await listbox.getByRole("option", { name: new RegExp("^" + lastTitle) }).click();
  await listbox.waitFor({ state: "hidden" });
  await scopePicker.getByText(lastTitle, { exact: true }).waitFor();
  assert.deepEqual(await drawerScroll(), before, "Picking from the menu never scrolls the drawer or moves its card");
  assert.ok(await runtimeDrawer.getByRole("button", { name: zh["prt.where.addOff"], exact: true }).isEnabled(), "A picked conversation can be added");
  selectMetrics.push(width + "×" + height + ": menu " + geometry.side + " " + geometry.left + "," + geometry.top + " " + (geometry.right - geometry.left) + "×" + geometry.height
    + " in " + geometry.innerWidth + "×" + geometry.innerHeight + ", gap " + geometry.gap + "px, " + geometry.shown + "/" + geometry.options + " options visible, scrolls " + geometry.scrolls
    + ", elementFromPoint first/last " + geometry.firstHit + "/" + geometry.lastHit + ", reopened " + reopened.side + " " + reopened.height + "px, last after scroll " + lastHit);
  if (width === 1440) {
    // The switch is saved at once: off, then on again.
    for (const next of ["false", "true"] as const) {
      const [saved] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/plugins/" + RETIRED_PLUGIN_ID + "/scopes" && response.request().method() === "PUT"),
        scopeRow.getByRole("switch").click(),
      ]);
      assert.equal(saved.status(), 200, "Plugin scope switch failed: " + await saved.text());
      await scopeRow.locator("[role=switch][aria-checked='" + next + "']").waitFor();
    }
  }
  await runtimeDrawer.getByRole("button", { name: zh["common.done"], exact: true }).click();
  await runtimeDrawer.waitFor({ state: "detached" });
  await withMoreChats();
  await withoutNewerVersion();
  // The running channel driver: how often it was mounted and what it adds; it has nothing to switch per conversation.
  await main.locator(".setting").filter({ hasText: "Plugin e2e-chan" }).getByRole("button", { name: zh["inst.details"], exact: true }).click();
  const driverDrawer = page.getByRole("dialog", { name: zh["prt.title"].replace("{name}", "Plugin e2e-chan"), exact: true });
  for (const key of ["prt.run.title", "prt.run.generation", "prt.run.mounted", "prt.run.adds", "prt.where.channelOnly"] as const) await driverDrawer.getByText(zh[key], { exact: true }).waitFor();
  await driverDrawer.getByText(zh["prt.run.channels"].replace("{n}", "1")).waitFor();
  assert.equal(await driverDrawer.getByText(zh["prt.where.title"], { exact: true }).count(), 0, "A channel driver has no conversation switches");
  assert.equal(await driverDrawer.getByText(zh["prt.update"].replace("{version}", "9.9.9"), { exact: true }).count(), 0, "No newer version is offered for it");
  await check("Channel driver runtime drawer");
  await driverDrawer.getByRole("button", { name: zh["common.done"], exact: true }).click();
  await driverDrawer.waitFor({ state: "detached" });

  // Development mode: switching it on asks first, puts a banner on every page and shows a new token once.
  const devSwitch = main.getByRole("switch", { name: zh["pdev.switch"], exact: true });
  assert.equal(await devSwitch.getAttribute("aria-checked"), "false", "Development mode starts off");
  await devSwitch.click();
  const devConfirm = page.getByRole("alertdialog");
  const [devOn] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "PUT"),
    devConfirm.getByRole("button", { name: zh["pdev.confirmOn"], exact: true }).click(),
  ]);
  assert.equal(devOn.status(), 200, "Development mode switch failed: " + await devOn.text());
  assert.equal((await devOn.json() as { settings: { pluginDevMode: boolean } }).settings.pluginDevMode, true, "Development mode saved");
  const devBanner = page.locator(".dev-banner");
  await devBanner.getByText(zh["pdev.banner"], { exact: true }).waitFor();
  const [created] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/plugin-dev/token" && response.request().method() === "POST"),
    main.getByRole("button", { name: zh["pdev.create"], exact: true }).click(),
  ]);
  assert.equal(created.status(), 201, "Development token failed: " + await created.text());
  const { token } = await created.json() as { token: string };
  assert.match(token, /^tgdev_/, "Development token shape");
  await main.locator(".dev-token code").getByText(token, { exact: true }).waitFor();
  await closeToasts();
  await check("Extensions / Development mode");
  await setLanguage("en");
  await devBanner.getByText(en["pdev.banner"], { exact: true }).waitFor();
  await check("Extensions / Development mode (en)");
  await retiredPlugin.getByRole("button", { name: en["inst.details"], exact: true }).click();
  const runtimeDrawerEn = page.getByRole("dialog", { name: runtimeTitle(en), exact: true });
  await runtimeDrawerEn.getByText(en["prt.where.title"], { exact: true }).waitFor();
  await check("Plugin runtime drawer (en)");
  await runtimeDrawerEn.getByRole("button", { name: en["common.done"], exact: true }).click();
  await runtimeDrawerEn.waitFor({ state: "detached" });
  await setLanguage("zh-CN");

  await tab(zh["ext.tabs"], zh["ext.tab.mcp"]);
  await visibleText(zh["mcp.empty"]).waitFor();
  await devBanner.getByText(zh["pdev.banner"], { exact: true }).waitFor();
  await check("Extensions / MCP");

  // V23-4: tools that ask before running, and how a stdio server is confined. The fixture runs no MCP server, so the
  // list is given two here and the save of a server's ask list is answered from them, as the service would.
  const mcpTool = (server: string, remoteName: string, over: Record<string, unknown> = {}) => ({
    name: "mcp_" + server + "_" + remoteName, remoteName, description: "浏览器验证工具：" + remoteName + "。" + "这是一段很长的工具说明".repeat(6),
    readOnly: false, destructive: false, enabled: true, writeAllowed: false, destructiveAllowed: true, askRequired: false, registered: false, ...over,
  });
  const mcpServer = (id: string, name: string, over: Record<string, unknown>) => ({
    id, name, transport: "stdio", url: null, command: "npx", args: ["-y", "@modelcontextprotocol/server-" + id], env: {}, envSecrets: {}, headers: {},
    enabled: true, allowPrivateNetwork: false, secretName: null, headerName: "Authorization", headerScheme: "Bearer",
    capabilities: ["system"], scopes: ["dm"], ownerDmOnly: true, trusted: false,
    allowedReadTools: [] as string[], allowedWriteTools: [] as string[], allowedDestructiveTools: [] as string[], disabledTools: [] as string[], askTools: [] as string[],
    resources: false, proxyMode: "inherit", timeoutMs: 20_000, status: "connected", lastSyncAt: Date.now() - 60_000, lastError: null,
    tools: [] as Array<ReturnType<typeof mcpTool>>, ...over,
  });
  // The network of a confined server as `StdioTransport.network` reports it: `proxy:<port>` (the loopback forwarder's
  // port, which the console never shows), `direct` or `offline`; the last server reports a value no console knows.
  const mcpServers = [
    mcpServer("files", "浏览器验证文件服务", {
      confinement: { confined: true, network: "proxy:41234" },
      tools: [mcpTool("files", "read_file", { readOnly: true }), mcpTool("files", "write_file"), mcpTool("files", "delete_file", { destructive: true, destructiveAllowed: false })],
    }),
    mcpServer("notes", "浏览器验证笔记服务", { confinement: { confined: false, network: null }, tools: [mcpTool("notes", "append_note")] }),
    mcpServer("fetch", "浏览器验证直连服务", { confinement: { confined: true, network: "direct" } }),
    mcpServer("local", "浏览器验证离线服务", { confinement: { confined: true, network: "offline" } }),
    mcpServer("odd", "浏览器验证未知联网服务", { confinement: { confined: true, network: "tunnel:59999" } }),
  ];
  const askPatches: unknown[] = [];
  /** While set, the save of an ask list is not answered: the moment in which a second click used to undo the first. */
  let askGate: Promise<void> | null = null;
  const mcpMatches = (url: URL) => /^\/api\/mcp\/servers(?:\/[a-z-]+)?$/.test(url.pathname);
  const mcpHandler = async (route: Route) => {
    const request = route.request();
    const id = new URL(request.url()).pathname.split("/")[4];
    if (request.method() === "GET" && !id) return route.fulfill({ json: { servers: mcpServers } });
    const server = mcpServers.find((item) => item.id === id);
    if (request.method() !== "PATCH" || !server) return route.continue();
    const patch = request.postDataJSON() as { askTools?: string[] };
    askPatches.push(patch);
    server.askTools = patch.askTools ?? server.askTools;
    // As `McpManager.policyOf`: a tool that asks is offered, whatever its plain allowance says.
    for (const tool of server.tools) {
      tool.askRequired = server.askTools.includes(tool.remoteName);
      tool.writeAllowed = tool.askRequired || server.allowedWriteTools.includes(tool.remoteName);
      tool.registered = tool.writeAllowed && tool.destructiveAllowed;
    }
    if (askGate) await askGate;
    return route.fulfill({ json: { server } });
  };
  await page.route(mcpMatches, mcpHandler);
  await tab(zh["ext.tabs"], zh["ext.tab.installed"]);
  await tab(zh["ext.tabs"], zh["ext.tab.mcp"]);
  const filesCard = main.locator(".mcp-card").filter({ hasText: "浏览器验证文件服务" });
  const notesCard = main.locator(".mcp-card").filter({ hasText: "浏览器验证笔记服务" });
  const routeCards = ([["浏览器验证文件服务", "mcp.net.proxy"], ["浏览器验证直连服务", "mcp.net.direct"], ["浏览器验证离线服务", "mcp.net.offline"], ["浏览器验证未知联网服务", "mcp.net.other"]] as const)
    .map(([name, key]) => ({ card: main.locator(".mcp-card").filter({ hasText: name }), key }));
  // A confined process says so and how it reaches the network, in the console's own words: the forwarder's port and a
  // value the console does not know appear nowhere, not in a tooltip either.
  async function confinedRoutes(words: Record<string, string>) {
    for (const { card, key } of routeCards) {
      await card.getByText(words["mcp.confinedNet"]!.replace("{network}", words[key]!), { exact: true }).waitFor();
      assert.equal(await card.getByText(words["mcp.ownNetwork"]!, { exact: true }).count(), 0, "A confined server's network is routed: no 'own network' remark");
    }
    const shown = await main.innerHTML();
    for (const raw of ["41234", "proxy:", "59999", "tunnel"]) assert.equal(shown.includes(raw), false, "The network a server reports is never shown as it came: " + raw);
  }
  await confinedRoutes(zh);
  // An unconfined one is marked and keeps the general remark.
  await notesCard.getByText(zh["mcp.unconfined"], { exact: true }).waitFor();
  await notesCard.getByText(zh["mcp.ownNetwork"], { exact: true }).waitFor();
  assert.ok((await notesCard.locator(".badge.warn").filter({ hasText: zh["mcp.unconfined"] }).count()) === 1, "An unconfined server is marked in the warning tone");
  await check("Extensions / MCP servers with confinement");
  await filesCard.locator(".mcp-toggle").click();
  await filesCard.getByText(zh["mcp.tool.askNote"], { exact: true }).waitFor();
  const writeRow = filesCard.locator(".setting.nested").filter({ hasText: "mcp_files_write_file" });
  const askWrite = writeRow.getByRole("switch", { name: zh["mcp.tool.ask"] + " mcp_files_write_file", exact: true });
  const allowWrite = writeRow.getByRole("switch", { name: zh["mcp.tool.write.allow"] + " mcp_files_write_file", exact: true });
  assert.equal(await askWrite.getAttribute("aria-checked"), "false");
  assert.equal(await writeRow.getByText(zh["mcp.tool.askBadge"], { exact: true }).count(), 0);
  await check("Extensions / MCP tools");
  const [askSaved] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/mcp/servers/files" && response.request().method() === "PATCH"),
    askWrite.click(),
  ]);
  assert.equal(askSaved.status(), 200);
  assert.deepEqual(askPatches, [{ askTools: ["write_file"] }], "Only the ask list is sent");
  await writeRow.getByText(zh["mcp.tool.askBadge"], { exact: true }).waitFor();
  assert.equal(await askWrite.getAttribute("aria-checked"), "true");
  // Asking first already offers the tool: its plain allowance waits while that is on.
  assert.equal(await allowWrite.isDisabled(), true, "The plain allowance is not editable while the tool asks first");
  await filesCard.locator(".mcp-toggle").getByText(new RegExp(zh["mcp.toolsAsk"].replace("{n}", "1") + "$")).waitFor();
  await closeToasts();
  // A destructive tool asks the operator before it is offered at all; declined, nothing is sent.
  const deleteRow = filesCard.locator(".setting.nested").filter({ hasText: "mcp_files_delete_file" });
  await deleteRow.getByRole("switch", { name: zh["mcp.tool.ask"] + " mcp_files_delete_file", exact: true }).click();
  const askConfirm = page.getByRole("alertdialog");
  await askConfirm.getByText(zh["mcp.tool.ask.destructiveBody"], { exact: true }).waitFor();
  await check("Extensions / MCP ask before running a destructive tool");
  await askConfirm.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
  await askConfirm.waitFor({ state: "detached" });
  assert.equal(askPatches.length, 1, "A declined confirmation sends nothing");
  await writeRow.scrollIntoViewIfNeeded();
  await check("Extensions / MCP tool that asks before running");
  // The English labels are longer: the row of switches still fits.
  await setLanguage("en");
  await writeRow.getByText(en["mcp.tool.askBadge"], { exact: true }).waitFor();
  await writeRow.getByRole("switch", { name: en["mcp.tool.ask"] + " mcp_files_write_file", exact: true }).waitFor();
  await confinedRoutes(en);
  await notesCard.getByText(en["mcp.unconfined"], { exact: true }).waitFor();
  await writeRow.scrollIntoViewIfNeeded();
  await check("Extensions / MCP tool that asks before running (en)");
  await setLanguage("zh-CN");
  // Switched off again, the badge goes and the allowance is editable.
  await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/mcp/servers/files" && response.request().method() === "PATCH"),
    askWrite.click(),
  ]);
  assert.deepEqual(askPatches[1], { askTools: [] });
  await writeRow.getByText(zh["mcp.tool.askBadge"], { exact: true }).waitFor({ state: "detached" });
  assert.equal(await allowWrite.isDisabled(), false);
  await closeToasts();

  // The ask list is saved whole, from the list on screen. While one save is on its way, no switch of that server takes
  // a click: a second save would be built from the list the first has not updated yet and undo it.
  const askSwitch = (tool: string, disabled: boolean) => filesCard.getByRole("switch", { name: zh["mcp.tool.ask"] + " mcp_files_" + tool, exact: true, disabled });
  const filesPatch = (request: { url(): string; method(): string }) => new URL(request.url()).pathname === "/api/mcp/servers/files" && request.method() === "PATCH";
  let releaseAsk = () => {};
  askGate = new Promise<void>((resolve) => { releaseAsk = resolve; });
  const heldSave = page.waitForResponse((response) => filesPatch(response.request()));
  await Promise.all([page.waitForRequest(filesPatch), askWrite.click()]);
  for (const tool of ["read_file", "write_file", "delete_file"]) await askSwitch(tool, true).waitFor();
  for (const name of [zh["mcp.tool.read.allow"] + " mcp_files_read_file", zh["mcp.tool.on"] + " mcp_files_delete_file", zh["inst.disableLabel"].replace("{name}", "浏览器验证文件服务")]) {
    assert.equal(await filesCard.getByRole("switch", { name, exact: true }).isDisabled(), true, "Nothing else of the server is changed while its ask list is saved: " + name);
  }
  assert.equal(await notesCard.getByRole("switch", { name: zh["inst.disableLabel"].replace("{name}", "浏览器验证笔记服务"), exact: true }).isDisabled(), false, "Another server is not held up");
  await check("Extensions / MCP ask list being saved");
  // Even a click that reaches the held switch sends nothing.
  await askSwitch("read_file", true).click({ force: true });
  assert.equal(askPatches.length, 3, "One save of the ask list at a time");
  assert.deepEqual(askPatches[2], { askTools: ["write_file"] });
  releaseAsk();
  askGate = null;
  assert.equal((await heldSave).status(), 200);
  for (const tool of ["read_file", "write_file", "delete_file"]) await askSwitch(tool, false).waitFor();
  assert.equal(askPatches.length, 3, "The held click was not queued either");
  // The next change starts from the list the first one saved, so both stand.
  await Promise.all([page.waitForResponse((response) => filesPatch(response.request())), askSwitch("read_file", false).click()]);
  assert.deepEqual(askPatches[3], { askTools: ["write_file", "read_file"] }, "A second change keeps the first");
  for (const tool of ["read_file", "write_file"]) {
    await filesCard.locator(".setting.nested").filter({ hasText: "mcp_files_" + tool }).getByText(zh["mcp.tool.askBadge"], { exact: true }).waitFor();
  }
  await filesCard.locator(".mcp-toggle").getByText(new RegExp(zh["mcp.toolsAsk"].replace("{n}", "2") + "$")).waitFor();
  await closeToasts();
  await page.unroute(mcpMatches, mcpHandler);

  // Revoke the token and switch the mode off again: the banner goes.
  await devBanner.getByRole("button", { name: zh["pdev.bannerLink"], exact: true }).click();
  const [revoked] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/plugin-dev/token" && response.request().method() === "DELETE"),
    (async () => {
      await main.getByRole("button", { name: zh["pdev.revoke"], exact: true }).click();
      await devConfirm.getByRole("button", { name: zh["pdev.revoke"], exact: true }).click();
    })(),
  ]);
  assert.equal(revoked.status(), 200, "Revoking the development token failed: " + await revoked.text());
  await closeToasts();
  const [devOff] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "PUT"),
    devSwitch.click(),
  ]);
  assert.equal(devOff.status(), 200, "Switching development mode off failed: " + await devOff.text());
  await devBanner.waitFor({ state: "detached" });
  await closeToasts();

  await visit(zh["nav.automation"]);
  await tableRows.getByText(JOB_TITLE, { exact: true }).waitFor();
  await check("Automation / Scheduled jobs", 1);
  for (const [key, content] of [
    ["auto.filter.disabled", "已暂停的状态报告"],
    ["auto.filter.scheduled", JOB_TITLE],
    ["auto.filter.blocked", zh["auto.emptyFiltered"]],
    ["auto.filter.ended", ENDED_JOB_TITLE],
    ["auto.filter.archived", "归档的一次性提醒"],
    ["auto.filter.all", JOB_TITLE],
  ] as const) {
    await tab(zh["auto.filterTabs"], new RegExp("^" + zh[key]));
    await tableRows.getByText(content, { exact: true }).waitFor();
    await check("Automation / Jobs / " + zh[key], 1);
  }
  // DU-94: a job's row shows its week's use, and its name and instruction can be edited.
  const jobRow = tableRows.filter({ hasText: JOB_TITLE });
  await jobRow.getByText("2.2k", { exact: true }).waitFor();
  await jobRow.getByText(zh["hist.unpriced"], { exact: true }).waitFor();
  await jobRow.getByRole("button", { name: zh["auto.edit"], exact: true }).click();
  const jobDrawer = page.getByRole("dialog", { name: zh["job.edit.title"], exact: true });
  assert.equal(await jobDrawer.getByLabel(zh["job.edit.instruction"], { exact: true }).inputValue(), "Review the operating notes.", "The drawer shows the instruction");
  await check("Automation / Job edit", 1);
  await jobDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await jobDrawer.waitFor({ state: "detached" });
  await jobRow.getByRole("button", { name: zh["auto.history"], exact: true }).click();
  const historyDrawer = page.getByRole("dialog", { name: zh["hist.title"], exact: true });
  await historyDrawer.getByText(zh["hist.runSpend"].replace("{tokens}", "2.2k").replace("{cost}", zh["hist.unpriced"]), { exact: true }).waitFor();
  await check("Automation / Job history", 1);
  await historyDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await historyDrawer.waitFor({ state: "detached" });
  // DU-95: ended one-time jobs are out of the default list.
  assert.equal(await tableRows.getByText(ENDED_JOB_TITLE, { exact: true }).count(), 0, "An ended one-time job is not in the default list");
  await tab(zh["auto.sections"], zh["auto.section.goals"]);
  await tableRows.getByText(GOAL_TITLE, { exact: true }).waitFor();
  assert.equal(await tableRows.getByText(ENDED_GOAL_TITLE, { exact: true }).count(), 0, "A completed goal is not in the default list");
  await check("Automation / Goals", 1);
  await tab(zh["goal.filterTabs"], new RegExp("^" + zh["goal.filter.ended"]));
  await tableRows.getByText(ENDED_GOAL_TITLE, { exact: true }).waitFor();
  await check("Automation / Goals / ended", 1);
  await tab(zh["goal.filterTabs"], new RegExp("^" + zh["goal.filter.current"]));
  await tableRows.getByText(GOAL_TITLE, { exact: true }).waitFor();
  // DU-41: delete acts only when held. A click does nothing and the button says so, with no dialog.
  const goalRow = tableRows.filter({ hasText: GOAL_TITLE });
  const confirmDialog = page.getByRole("alertdialog");
  const deleteGoal = goalRow.getByRole("button", { name: zh["common.deleteNamed"].replace("{name}", GOAL_TITLE), exact: true });
  await deleteGoal.click();
  // What the button says lies over its label, so the button keeps its width and the table its columns.
  const heldWidth = (await deleteGoal.boundingBox())?.width;
  await deleteGoal.getByText(zh["hold.short"], { exact: true }).waitFor();
  assert.equal((await deleteGoal.boundingBox())?.width, heldWidth, "A hold button keeps its width while it says how it works");
  assert.equal(await confirmDialog.count(), 0, "Delete opens no confirmation dialog");
  await check("Goal delete hint", 1);
  await deleteGoal.getByText(zh["common.delete"], { exact: true }).waitFor();
  await goalRow.waitFor();
  // v0.6.37: a screen reader, voice control or switch access sends a bare click (no press before it). That click
  // asks in a confirmation dialog: Cancel does nothing; Confirm deletes once. The DELETE is answered here, so the
  // goal stays for the hold test at the last size.
  {
    const goalDelete = (url: URL) => /^\/api\/goals\/[^/]+$/.test(url.pathname);
    let deletes = 0;
    const answer = async (route: Route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      deletes++;
      await route.fulfill({ status: 200, json: { ok: true } });
    };
    await page.route(goalDelete, answer);
    try {
      const confirmTitle = say(zh, "hold.confirmTitle", { action: zh["common.deleteNamed"].replace("{name}", GOAL_TITLE) });
      await deleteGoal.evaluate((button) => (button as HTMLButtonElement).click());
      await confirmDialog.getByText(confirmTitle, { exact: true }).waitFor();
      await confirmDialog.getByText(zh["hold.confirmBody"], { exact: true }).waitFor();
      await check("Goal delete, assistive click asks first", 1);
      await confirmDialog.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
      await confirmDialog.waitFor({ state: "detached" });
      assert.equal(deletes, 0, "Cancel deletes nothing");
      // A second bare click while the dialog is open opens no second one.
      await deleteGoal.evaluate((button) => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
      await confirmDialog.getByText(confirmTitle, { exact: true }).waitFor();
      assert.equal(await confirmDialog.count(), 1, "One dialog for two bare clicks");
      await confirmDialog.getByRole("button", { name: zh["common.delete"], exact: true }).click();
      await confirmDialog.waitFor({ state: "detached" });
      // The button acts (busy), shows that it went through (done), then reads Delete again: a hold starts only from there.
      await page.waitForFunction(() => document.querySelector("main .hold.held, main .hold.ok-fg") === null);
      assert.equal(deletes, 1, "Confirm deletes exactly once");
    } finally {
      await page.unroute(goalDelete, answer);
    }
    await goalRow.waitFor();
    await closeToasts();
  }
  // A drawer with unsaved edits asks before closing: keep editing, then discard.
  await goalRow.getByRole("button", { name: zh["goal.inspect"], exact: true }).click();
  const goalDrawer = page.getByRole("dialog", { name: zh["goal.editTitle"], exact: true });
  await goalDrawer.getByLabel(zh["goal.name"], { exact: true }).fill("浏览器验证草稿");
  const closeGoal = goalDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true });
  await closeGoal.click();
  await confirmDialog.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
  await confirmDialog.waitFor({ state: "detached" });
  assert.equal(await goalDrawer.getByLabel(zh["goal.name"], { exact: true }).inputValue(), "浏览器验证草稿", "Cancel keeps the edits");
  await closeGoal.click();
  await confirmDialog.getByRole("button", { name: zh["common.discard"], exact: true }).click();
  await confirmDialog.waitFor({ state: "detached" });
  await goalDrawer.waitFor({ state: "detached" });
  // Held until it is full, the goal is deleted and its row goes; no dialog, no toast. The three sizes share
  // one service, so only the last one deletes.
  if (width === 390) {
    await deleteGoal.click({ delay: 1300 });
    await goalRow.waitFor({ state: "detached" });
    assert.equal(await page.locator(".toast").count(), 0, "A held delete shows no toast");
  }
  // v0.6.27 Track 3: an interrupted image, music or video generation (`media_job`) is named, never shown raw. The
  // fixture has a background task only; the list gets one media job here.
  const MEDIA_JOB_TITLE = "生成一段背景音乐 — Generate a background track";
  const withMediaJob = await rewrite<{ tasks: Array<Record<string, unknown>> }>("/api/background-tasks", (body) => ({
    ...body,
    tasks: [...body.tasks, { ...body.tasks[0], id: "e2eMediaJob0001", title: MEDIA_JOB_TITLE, kind: "media_job", status: "interrupted", steps: [], resultSummary: null, error: null }],
  }));
  await tab(zh["auto.sections"], zh["auto.section.tasks"]);
  const mediaJob = tableRows.filter({ hasText: MEDIA_JOB_TITLE });
  await mediaJob.getByText(zh["task.kind.media_job"], { exact: true }).waitFor();
  assert.equal(await main.getByText("media_job").count(), 0, "The raw kind never shows");
  await check("Automation / Background tasks with a media job", 1);
  await setLanguage("en");
  await mediaJob.getByText(en["task.kind.media_job"], { exact: true }).waitFor();
  assert.equal(await main.getByText("media_job").count(), 0, "The raw kind never shows (en)");
  await check("Automation / Background tasks with a media job (en)", 1);
  await setLanguage("zh-CN");
  await withMediaJob();
  const task = tableRows.filter({ hasText: TASK_TITLE });
  await task.waitFor();
  await check("Automation / Background tasks", 1);
  await task.getByRole("button", { name: zh["bg.details"], exact: true }).click();
  const taskDrawer = page.getByRole("dialog", { name: TASK_TITLE, exact: true });
  await taskDrawer.waitFor();
  assert.equal(await taskDrawer.locator(".text-block").last().textContent(), TASK_SUMMARY, "Full task summary rendered");
  assert.equal(await taskDrawer.locator(".timeline-item").count(), 30, "30 task steps rendered");
  await check("Background task drawer", 1);
  await taskDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
  await taskDrawer.waitFor({ state: "detached" });

  // V23-4: what waits for a button in a chat. This service's approval gate holds nothing, so the list is given two
  // requests here and a cancel is answered from them: the first closes, the second is being decided right now.
  const approvalsTab = main.getByRole("tablist", { name: zh["auto.sections"], exact: true }).getByRole("tab", { name: new RegExp("^" + zh["auto.section.approvals"]) });
  await tab(zh["auto.sections"], new RegExp("^" + zh["auto.section.approvals"]));
  await visibleText(zh["appr.emptyTitle"]).waitFor();
  assert.equal((await approvalsTab.textContent())?.trim(), zh["auto.section.approvals"], "No count while nothing waits");
  await check("Automation / No pending approvals");
  const approvalIds = ["e2eApprovalMcp0001", "e2eApprovalMod0002"] as const;
  const approvalSummary = "运行 mcp_files_write_file\n参数：path=notes/很长的文件名" + "很长".repeat(40) + ".md";
  let pendingApprovals = [
    { approvalId: approvalIds[0], kind: "mcp_tool", scopeKey: "alpha:chat:7001", requesterId: MEMBER_ID, requesterName: "浏览器验证成员", summary: approvalSummary, createdAt: Date.now() - 60_000, expiresAt: Date.now() + 14 * 60_000 },
    { approvalId: approvalIds[1], kind: "mod_action", scopeKey: "alpha:chat:7001", requesterId: MEMBER_ID, requesterName: PERSON_NAME, summary: "禁言某位成员 10 分钟\n原因：刷屏", createdAt: Date.now() - 5_000, expiresAt: Date.now() + 15 * 60_000 - 5_000 },
  ];
  const cancelCalls: string[] = [];
  const approvalMatches = (url: URL) => url.pathname === "/api/approvals" || url.pathname.startsWith("/api/approvals/");
  const approvalHandler = async (route: Route) => {
    const request = route.request();
    const [, , , id, action] = new URL(request.url()).pathname.split("/");
    if (request.method() === "GET" && !id) return route.fulfill({ json: { items: pendingApprovals } });
    if (request.method() !== "POST" || action !== "cancel") return route.continue();
    assert.ok(request.headers()["x-csrf-token"], "A cancel carries the CSRF token");
    cancelCalls.push(id!);
    if (id === approvalIds[1]) return route.fulfill({ status: 409, json: { error: "busy", code: "APPROVAL_BUSY" } });
    pendingApprovals = pendingApprovals.filter((item) => item.approvalId !== id);
    return route.fulfill({ json: { cancelled: true } });
  };
  await page.route(approvalMatches, approvalHandler);
  await main.getByRole("button", { name: zh["common.refresh"], exact: true }).click();
  const mcpApproval = tableRows.filter({ hasText: zh["appr.kind.mcp_tool"] });
  const modApproval = tableRows.filter({ hasText: zh["appr.kind.mod_action"] });
  await mcpApproval.waitFor();
  await modApproval.getByText(/禁言某位成员 10 分钟/).waitFor();
  // The kind, the conversation by its title, who asked, what is asked and the time left, counting down.
  await mcpApproval.getByText(GROUP_TITLE, { exact: true }).waitFor();
  await mcpApproval.getByText("浏览器验证成员", { exact: true }).waitFor();
  await mcpApproval.getByText(MEMBER_ID, { exact: true }).waitFor();
  assert.match((await mcpApproval.locator("td").nth(3).textContent())?.trim() ?? "", /^1[0-4]:[0-5]\d$/, "The time left counts down as minutes and seconds");
  await approvalsTab.getByText("2", { exact: true }).waitFor();
  await main.getByText(zh["appr.waiting"].replace("{n}", "2"), { exact: true }).waitFor();
  await check("Automation / Pending approvals", 1);
  await setLanguage("en");
  await tableRows.filter({ hasText: en["appr.kind.mcp_tool"] }).getByRole("button", { name: en["appr.cancel"], exact: true }).waitFor();
  await check("Automation / Pending approvals (en)", 1);
  await setLanguage("zh-CN");
  // Cancel asks first; confirmed, the row says so in place and stays until the page is left.
  await mcpApproval.getByRole("button", { name: zh["appr.cancel"], exact: true }).click();
  await confirmDialog.getByText(zh["appr.cancelBody"], { exact: true }).waitFor();
  await check("Automation / Cancel an approval request", 1);
  const [cancelSent] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/approvals/" + approvalIds[0] + "/cancel" && response.request().method() === "POST"),
    confirmDialog.getByRole("button", { name: zh["appr.cancel"], exact: true }).click(),
  ]);
  assert.equal(cancelSent.status(), 200);
  await mcpApproval.getByText(zh["appr.cancelled"], { exact: true }).waitFor();
  assert.equal(await mcpApproval.getByRole("button", { name: zh["appr.cancel"], exact: true }).count(), 0, "A cancelled request offers no second cancel");
  await approvalsTab.getByText("1", { exact: true }).waitFor();
  // One being decided in the chat right now stays, and its row says why.
  await modApproval.getByRole("button", { name: zh["appr.cancel"], exact: true }).click();
  await confirmDialog.getByRole("button", { name: zh["appr.cancel"], exact: true }).click();
  await modApproval.getByText(zh["appr.busy"], { exact: true }).waitFor();
  await modApproval.getByRole("button", { name: zh["appr.cancel"], exact: true }).waitFor();
  assert.deepEqual(cancelCalls, [...approvalIds]);
  // The browser reports the refused request on its console: that 409 is the answer the row just worded, not a fault.
  for (let round = 0; round < 50 && !browserErrors.some((problem) => /409/.test(problem)); round++) await Bun.sleep(20);
  browserErrors.splice(0, browserErrors.length, ...browserErrors.filter((problem) => !/409/.test(problem)));
  await check("Automation / Approval cancelled and one busy", 1);
  // The jobs list says that something waits and leads back here.
  await tab(zh["auto.sections"], new RegExp("^" + zh["auto.section.jobs"]));
  const waitingNotice = main.locator(".notice").filter({ hasText: zh["appr.notice"].replace("{n}", "1") });
  await waitingNotice.waitFor();
  await check("Automation / Jobs with a request waiting", 1);
  await waitingNotice.getByRole("button", { name: zh["appr.view"], exact: true }).click();
  await modApproval.waitFor();
  assert.equal(await approvalsTab.getAttribute("aria-selected"), "true", "The notice opens the approvals");
  assert.equal(await tableRows.count(), 1, "A request closed earlier is gone once the page was left");
  await page.unroute(approvalMatches, approvalHandler);

  await visit(zh["sys.tab.general"]);
  await visibleText(zh["gen.limits"]).waitFor();
  assert.equal(await main.getByRole("combobox", { name: zh["learn.fact"], exact: true }).count(), 0, "the learning settings live on the Learning page only");
  await check("System / General");
  // The sandbox has a tab of its own: General keeps appearance, the general settings and the budgets.
  assert.equal(await main.getByText(zh["sbx.ownerTitle"], { exact: true }).count(), 0, "the sandbox settings are not on General");
  assert.equal(await main.getByText(zh["sact.title"], { exact: true }).count(), 0, "the sandbox records are not on General");
  if (width >= 1440) {
    const generalHeight = await main.evaluate((element) => element.scrollHeight);
    assert.ok(generalHeight < 2500, "System / General stays a short page: " + generalHeight + "px");
  }
  // A link to the model playground of earlier versions opens General.
  await page.evaluate(() => { location.hash = "#/system/playground"; });
  await main.getByRole("tablist", { name: zh["sys.tabs"], exact: true }).getByRole("tab", { name: zh["sys.tab.general"], exact: true, selected: true }).waitFor();
  assert.equal(await main.getByRole("tab", { name: "试验场" }).count(), 0, "the playground tab is gone");

  // System → Sandbox: a summary on top and five views below it.
  /** Sandbox → Files (v0.6.28): tmp/ adoption, the dotfile toggle, both moves, a batch delete and emptying tmp/. */
  async function sandboxFiles() {
    const prefix = "e2e-" + width + "-";
    const bar = main.locator(".sfiles-bar");
    const filesCall = (action: string) => page.waitForResponse((response) => new URL(response.url()).pathname === "/api/sandbox/files/" + action && response.request().method() === "POST");
    const listingOf = async (path = "") => (await (await page.request.get("/api/sandbox/files?" + new URLSearchParams({ area: "owner", path }))).json()) as {
      entries: Array<{ name: string; isDot: boolean; tier: string }>; summary: { tmpState: string; retentionDays: number; tmpStats: { fileCount: number; totalBytes: number } };
    };
    const nameButton = (name: string) => main.locator("table tbody").getByRole("button", { name, exact: true });
    const row = (name: string) => tableRows.filter({ has: page.getByRole("button", { name, exact: true }) });
    const select = (name: string, shown = name) => row(shown).getByRole("checkbox", { name: say(zh, "sfiles.select.one", { name }), exact: true }).click();
    const refresh = async () => {
      const [answer] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === "/api/sandbox/files" && response.request().method() === "GET"),
        bar.getByRole("button", { name: zh["sact.refresh"], exact: true }).click(),
      ]);
      assert.equal(answer.status(), 200, "the folder reloads");
    };

    // tmp/: a missing folder is enabled with one click; one from before is adopted from its banner.
    const before = (await listingOf()).summary.tmpState;
    assert.ok(before === "missing" || before === "unmanaged_existing", "tmp/ starts unmanaged: " + before);
    if (before === "missing") {
      await visibleText(zh["sfiles.tmp.enableHint"]).waitFor();
      await check("System / Sandbox files, tmp/ not yet enabled");
    } else {
      await main.getByText(zh["sfiles.tmp.adoptTitle"], { exact: true }).waitFor();
      await check("System / Sandbox files, an unmanaged tmp/");
    }
    const [adopted] = await Promise.all([
      filesCall("adopt-tmp"),
      main.getByRole("button", { name: zh[before === "missing" ? "sfiles.tmp.enable" : "sfiles.tmp.adopt"], exact: true }).click(),
    ]);
    assert.equal(adopted.status(), 200, "tmp/ adopted: " + await adopted.text());
    const retention = (await listingOf()).summary.retentionDays;
    await main.getByText(say(zh, "sfiles.tmp.managed", { n: retention }), { exact: true }).first().waitFor();
    await closeToasts();

    // Real files: one to keep, a folder with files inside, a dotfile of the operator's own, and one in tmp/.
    assert.ok(existsSync(join(sandboxBase, ".layout-v2")), "the sandbox layout exists after adoption");
    writeFileSync(join(ownerDir, prefix + "keep.txt"), "x".repeat(2048));
    mkdirSync(join(ownerDir, prefix + "scratch", "deep"), { recursive: true });
    writeFileSync(join(ownerDir, prefix + "scratch", "a.log"), "scratch\n");
    writeFileSync(join(ownerDir, prefix + "scratch", "deep", "b.log"), "deeper\n");
    writeFileSync(join(ownerDir, "." + prefix + "notes"), "dot\n");
    await refresh();
    await row(prefix + "keep.txt").getByText(zh["sfiles.tier.persistent"], { exact: true }).waitFor();
    // v0.6.37: a name cut off by its column can always be read in full, a file's and a folder's.
    assert.equal(await nameButton(prefix + "keep.txt").getAttribute("title"), prefix + "keep.txt", "a file name carries its full text as a tooltip");
    assert.equal(await nameButton(prefix + "scratch/").getAttribute("title"), prefix + "scratch/", "a folder name carries its full text as a tooltip");

    // One dotfile toggle with aria-pressed; system dotfiles are read-only and carry no checkbox.
    const dots = (await listingOf()).entries.filter((entry) => entry.isDot).length;
    assert.ok(dots >= 3, "the owner root has system dotfiles and the fixture's own: " + dots);
    const dotToggle = bar.locator("button.sfiles-dots[aria-pressed]");
    assert.equal(await dotToggle.getAttribute("aria-pressed"), "false", "dotfiles are hidden at first");
    const dotLabel = (table: Record<string, string>, shown: boolean) =>
      say(table, shown ? "sfiles.dots.shown" : "sfiles.dots.hidden", { n: dots }) + " " + table[shown ? "sfiles.dots.hide" : "sfiles.dots.show"];
    const toggleText = async () => (await dotToggle.innerText()).replace(/\s+/g, " ").trim();
    assert.equal(await toggleText(), dotLabel(zh, false));
    await main.locator(".sfiles-foot").getByRole("button", { name: say(zh, "sfiles.hiddenDot", { n: dots }), exact: true }).waitFor();
    assert.equal(await nameButton(".cache/").count(), 0, "a hidden dotfile has no row");
    await dotToggle.click();
    assert.equal(await dotToggle.getAttribute("aria-pressed"), "true", "the toggle reports the dotfiles shown");
    assert.equal(await toggleText(), dotLabel(zh, true));
    const cacheRow = row(".cache/");
    await cacheRow.getByText(zh["sfiles.tier.system"], { exact: true }).waitFor();
    assert.equal(await cacheRow.getByRole("checkbox").count(), 0, "a system dotfile has no checkbox");
    assert.equal(await row("." + prefix + "notes").getByRole("checkbox").count(), 1, "the operator's own dotfile can be chosen");
    await check("System / Sandbox files with dotfiles shown");
    await dotToggle.click();
    assert.equal(await dotToggle.getAttribute("aria-pressed"), "false");

    // English: the same toggle and labels in the other language.
    await setLanguage("en");
    await main.getByText(en["sfiles.descOwner"], { exact: true }).waitFor();
    assert.equal(await toggleText(), dotLabel(en, false));
    await row(prefix + "keep.txt").getByText(en["sfiles.tier.persistent"], { exact: true }).waitFor();
    await main.getByText(say(en, "sfiles.tmp.managed", { n: retention }), { exact: true }).first().waitFor();
    await check("System / Sandbox files in English");
    await setLanguage("zh-CN");
    await visibleText(zh["sfiles.descOwner"]).waitFor();

    // Persistent → Temp: the row leaves the root and shows up in tmp/ with its expiry.
    const selection = main.getByRole("group", { name: zh["sfiles.select.bar"], exact: true });
    await select(prefix + "keep.txt");
    await selection.getByText(say(zh, "sfiles.select.count", { n: 1 }), { exact: true }).waitFor();
    assert.ok(await selection.getByRole("button", { name: zh["sfiles.move.toPersistent"], exact: true }).isDisabled(), "a Saved file cannot be kept again");
    await check("System / Sandbox files with a selection");
    const [toTemp] = await Promise.all([filesCall("move"), selection.getByRole("button", { name: zh["sfiles.move.toTemp"], exact: true }).click()]);
    assert.equal(toTemp.status(), 200, "moved to Temp: " + await toTemp.text());
    assert.deepEqual((await toTemp.json() as { moved: Array<{ to: string }> }).moved.map((item) => item.to), ["tmp/" + prefix + "keep.txt"]);
    await nameButton(prefix + "keep.txt").waitFor({ state: "detached" });
    await selection.waitFor({ state: "detached" });
    await closeToasts();
    await main.getByRole("button", { name: zh["sfiles.tmp.open"], exact: true }).click();
    const tempRow = row(prefix + "keep.txt");
    await tempRow.getByText(zh["sfiles.tier.temp"], { exact: true }).waitFor();
    const expiry = new RegExp("^(?:" + [retention - 1, retention].map((n) => say(zh, "sfiles.expiry.days", { n })).join("|") + ")$");
    await tempRow.getByText(expiry).waitFor();
    await check("System / Sandbox files in tmp/");

    // Temp → Persistent: back in the root as Saved.
    await select(prefix + "keep.txt");
    assert.ok(await selection.getByRole("button", { name: zh["sfiles.move.toTemp"], exact: true }).isDisabled(), "a Temp file cannot move to Temp");
    const [toSaved] = await Promise.all([filesCall("move"), selection.getByRole("button", { name: zh["sfiles.move.toPersistent"], exact: true }).click()]);
    assert.equal(toSaved.status(), 200, "kept permanently: " + await toSaved.text());
    await nameButton(prefix + "keep.txt").waitFor({ state: "detached" });
    await closeToasts();
    await main.locator(".sfiles-trail").getByRole("button", { name: zh["sfiles.root"], exact: true }).click();
    await row(prefix + "keep.txt").getByText(zh["sfiles.tier.persistent"], { exact: true }).waitFor();

    // A file and a folder with files inside: the confirmation names both and warns about the folder.
    await select(prefix + "keep.txt");
    await select(prefix + "scratch", prefix + "scratch/");
    await selection.getByText(say(zh, "sfiles.select.count", { n: 2 }), { exact: true }).waitFor();
    await selection.getByRole("button", { name: zh["sfiles.delete"], exact: true }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByText(say(zh, "sfiles.delete.title", { n: 2 }), { exact: true }).waitFor();
    await confirm.getByText(prefix + "keep.txt", { exact: true }).waitFor();
    await confirm.getByText(prefix + "scratch/", { exact: true }).waitFor();
    await confirm.getByText(zh["sfiles.delete.dirs"], { exact: true }).waitFor();
    await check("System / Sandbox files delete confirmation");
    const [deleted] = await Promise.all([filesCall("delete"), confirm.getByRole("button", { name: zh["sfiles.delete"], exact: true }).click()]);
    assert.equal(deleted.status(), 200, "deleted: " + await deleted.text());
    const sent = deleted.request().postDataJSON() as { paths: string[]; expectedEtags?: Record<string, string>; allowNonEmptyDirs?: boolean };
    assert.deepEqual([...sent.paths].sort(), [prefix + "keep.txt", prefix + "scratch"]);
    assert.equal(sent.allowNonEmptyDirs, true, "a folder is deleted with its contents");
    assert.deepEqual(Object.keys(sent.expectedEtags ?? {}).sort(), [prefix + "keep.txt", prefix + "scratch"], "each path carries the version on screen");
    await confirm.waitFor({ state: "detached" });
    await nameButton(prefix + "keep.txt").waitFor({ state: "detached" });
    await nameButton(prefix + "scratch/").waitFor({ state: "detached" });
    await selection.waitFor({ state: "detached" });
    assert.ok(!existsSync(join(ownerDir, prefix + "scratch")), "the folder is gone from the sandbox");
    await closeToasts();

    // Empty tmp/: the service's dry run is what the confirmation counts.
    writeFileSync(join(ownerDir, "tmp", prefix + "junk.bin"), Buffer.alloc(3000, 1));
    mkdirSync(join(ownerDir, "tmp", prefix + "junk-dir"), { recursive: true });
    writeFileSync(join(ownerDir, "tmp", prefix + "junk-dir", "part.bin"), Buffer.alloc(1000, 2));
    await refresh();
    const tmpBefore = (await listingOf()).summary.tmpStats;
    assert.ok(tmpBefore.fileCount >= 1, "tmp/ holds the fixture's file");
    const [dryRun] = await Promise.all([filesCall("clean-temp"), main.locator(".sfiles-tmp").getByRole("button", { name: zh["sfiles.tmp.empty"], exact: true }).click()]);
    assert.deepEqual(dryRun.request().postDataJSON(), { area: "owner", mode: "all", dryRun: true });
    const plan = await dryRun.json() as { deletedFiles: number; deletedDirs: number; freedBytes: number };
    assert.ok(plan.deletedDirs >= 1, "the dry run counts the folder in tmp/: " + JSON.stringify(plan));
    assert.equal(plan.deletedFiles, tmpBefore.fileCount, "the dry run counts every file in tmp/");
    const emptyDialog = page.getByRole("alertdialog");
    await emptyDialog.getByText(zh["sfiles.tmp.emptyTitle"], { exact: true }).waitFor();
    // Files, then folders, then that it cannot be undone: Chinese sentences follow one another without a space.
    const emptyBody = say(zh, "sfiles.tmp.cleanBody", { n: plan.deletedFiles, size: sizeText(plan.freedBytes) })
      + say(zh, "sfiles.tmp.cleanDirs", { n: plan.deletedDirs }) + zh["sfiles.delete.body"];
    await emptyDialog.getByText(emptyBody, { exact: true }).waitFor();
    await check("System / Sandbox files empty tmp/ confirmation");
    const [emptied] = await Promise.all([filesCall("clean-temp"), emptyDialog.getByRole("button", { name: zh["sfiles.tmp.empty"], exact: true }).click()]);
    assert.equal(emptied.status(), 200, "tmp/ emptied: " + await emptied.text());
    assert.deepEqual(emptied.request().postDataJSON(), { area: "owner", mode: "all" });
    await emptyDialog.waitFor({ state: "detached" });
    await main.locator(".sfiles-tmp").getByRole("button", { name: zh["sfiles.tmp.empty"], exact: true }).waitFor({ state: "detached" });
    assert.equal((await listingOf()).summary.tmpStats.fileCount, 0, "nothing is left in tmp/");
    assert.ok(!existsSync(join(ownerDir, "tmp", prefix + "junk.bin")) && !existsSync(join(ownerDir, "tmp", prefix + "junk-dir")), "tmp/ is empty");
    await closeToasts();

    // Management log (v0.6.32): read only when opened, one row per operation with its actor, action, summary and outcome.
    const emptiedResult = await emptied.json() as { deletedFiles: number; freedBytes: number };
    const auditBox = main.locator(".sfiles-audit");
    const auditToggle = auditBox.getByRole("button", { name: zh["sfiles.audit.title"], exact: true });
    assert.equal(await auditToggle.getAttribute("aria-expanded"), "false", "the management log starts closed");
    assert.equal(await auditBox.locator(".sfiles-audit-list").count(), 0, "nothing is read before the log is opened");
    const auditCall = () => page.waitForResponse((response) => new URL(response.url()).pathname === "/api/sandbox/files/audit" && response.request().method() === "GET");
    const [auditAnswer] = await Promise.all([auditCall(), auditToggle.click()]);
    assert.equal(auditAnswer.status(), 200, "the management log loads: " + await auditAnswer.text());
    assert.equal(new URL(auditAnswer.url()).searchParams.get("limit"), "30");
    const auditJson = await auditAnswer.json() as {
      entries: Array<{ opId: string; action: string; outcome: string; pathHashes: string[]; destination?: string; cleanMode?: string }>;
    };
    // A v0.6.33 service says which clean-up ran and where a move went; a v0.6.32 one does not. Word what it sent.
    const cleanRecord = auditJson.entries.find((entry) => entry.action === "clean-temp" && entry.outcome === "success");
    const cleanKey = cleanRecord?.cleanMode === "all" ? "sfiles.audit.action.emptyTmp"
      : cleanRecord?.cleanMode === "expired" ? "sfiles.audit.action.cleanExpired" : "sfiles.audit.action.cleanTemp";
    const moveKeyOf = (destination: string | undefined) => destination === "temp" ? "sfiles.audit.action.moveToTemp"
      : destination === "persistent" ? "sfiles.audit.action.moveToPersistent" : "sfiles.audit.action.move";
    const anyMove = (table: Record<string, string>) => new RegExp(["move", "moveToTemp", "moveToPersistent"].map((k) => table["sfiles.audit.action." + k]).join("|"));
    const ops = new Set(auditJson.entries.map((entry) => entry.opId));
    assert.ok(auditJson.entries.some((entry) => entry.action === "clean-temp" && entry.outcome === "success"), "the service recorded the clean-up");
    assert.equal(await auditToggle.getAttribute("aria-expanded"), "true");
    const auditRowsShown = auditBox.locator(".sfiles-audit-list > li");
    await auditRowsShown.first().waitFor();
    assert.equal(await auditRowsShown.count(), ops.size, "one row per operation: " + ops.size);
    assert.ok(ops.size >= 5, "adopt, two moves, a delete and a clean-up were recorded: " + ops.size);
    // Newest first: emptying tmp/ by the operator, with what it freed.
    const newest = auditRowsShown.first();
    await newest.getByText(zh[cleanKey], { exact: true }).waitFor();
    await newest.getByText(zh["sfiles.audit.actor.admin"], { exact: true }).waitFor();
    await newest.getByText(zh["sfiles.audit.outcome.ok"], { exact: true }).waitFor();
    await newest.getByText(say(zh, "sfiles.audit.part.freed", { size: sizeText(emptiedResult.freedBytes) }), { exact: true }).waitFor();
    assert.equal(await auditRowsShown.filter({ hasText: anyMove(zh) }).count() >= 2, true, "both moves are listed");
    await auditRowsShown.filter({ hasText: zh["sfiles.audit.action.delete"] }).first().getByText(zh["sfiles.audit.outcome.ok"], { exact: true }).waitFor();
    await auditRowsShown.filter({ hasText: zh["sfiles.audit.action.adoptTmp"] }).first().waitFor();
    const auditText = await auditBox.innerText();
    for (const entry of auditJson.entries) for (const hash of entry.pathHashes) assert.ok(!auditText.includes(hash), "no path hash is shown");
    assert.ok(!auditText.includes(prefix), "no file name is shown");
    assert.ok(!auditText.includes(String.fromCharCode(0xb7)), "no middle dot in the log");
    for (const icon of ["history", "chevron-down", "refresh"]) {
      assert.ok(await auditBox.locator(`svg.ki[data-icon="${icon}"]`).first().isVisible(), "the log shows the " + icon + " icon");
    }
    await check("System / Sandbox files management log");
    // Refresh reads it again.
    const [again] = await Promise.all([auditCall(), auditBox.getByRole("button", { name: zh["sact.refresh"], exact: true }).click()]);
    assert.equal(again.status(), 200);

    // v0.6.33 records, whatever the service in this run writes: start and end records of one operation make one row,
    // a start without an end stays as an interrupted operation, records without an opId stay apart, and each row says
    // where a move went, which clean-up ran and how many items moved.
    const richTs = Date.now() - 60_000;
    const rich = (over: Record<string, unknown>) => ({
      opId: "", ts: richTs, phase: "", actor: "admin", action: "delete", area: "owner", count: 1, pathHashes: [],
      outcome: "pending", deletedCount: 0, failedCount: 0, freedBytes: 0, movedCount: 0, destination: "", cleanMode: "", ...over,
    });
    const richEntries = [
      rich({ opId: "rich-t", ts: richTs + 9, phase: "end", outcome: "success", action: "move", destination: "temp", count: 3, movedCount: 3 }),
      rich({ opId: "rich-t", ts: richTs + 8, phase: "start", action: "move", destination: "temp", count: 3 }),
      rich({ opId: "rich-p", ts: richTs + 7, phase: "end", outcome: "partial", action: "move", destination: "persistent", count: 4, movedCount: 2, failedCount: 2 }),
      rich({ opId: "rich-p", ts: richTs + 6, phase: "start", action: "move", destination: "persistent", count: 4 }),
      rich({ opId: "rich-a", ts: richTs + 5, phase: "end", outcome: "success", action: "clean-temp", cleanMode: "all", deletedCount: 2, freedBytes: 4096 }),
      rich({ opId: "rich-a", ts: richTs + 4, phase: "start", action: "clean-temp", cleanMode: "all" }),
      rich({ opId: "rich-e", ts: richTs + 3, phase: "end", outcome: "success", actor: "scheduler", action: "clean-temp", cleanMode: "expired", deletedCount: 1, freedBytes: 2048 }),
      rich({ opId: "rich-e", ts: richTs + 2, phase: "start", actor: "scheduler", action: "clean-temp", cleanMode: "expired" }),
      rich({ opId: "rich-crash", ts: richTs + 1, phase: "start", action: "move", destination: "temp", count: 5 }),
      rich({ opId: "", ts: richTs, phase: "end", outcome: "failed", action: "delete", count: 1, failedCount: 1 }),
      rich({ opId: "", ts: richTs, phase: "end", outcome: "failed", action: "delete", count: 1, failedCount: 1 }),
    ];
    const richUrl = (url: URL) => url.pathname === "/api/sandbox/files/audit";
    const richAnswer = (route: Route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ entries: richEntries }) });
    await page.route(richUrl, richAnswer);
    try {
      const [richCall] = await Promise.all([auditCall(), auditBox.getByRole("button", { name: zh["sact.refresh"], exact: true }).click()]);
      assert.equal(richCall.status(), 200);
      const richRow = (n: number) => auditRowsShown.nth(n);
      await richRow(0).getByText(zh["sfiles.audit.action.moveToTemp"], { exact: true }).waitFor();
      assert.equal(await auditRowsShown.count(), 7, "one row per operation, two failed deletes without an opId kept apart");
      const expectRow = async (n: number, table: Record<string, string>, action: string, outcome: string, parts: string[]) => {
        const item = richRow(n);
        await item.getByText(table["sfiles.audit.action." + action]!, { exact: true }).waitFor();
        await item.getByText(table["sfiles.audit.outcome." + outcome]!, { exact: true }).waitFor();
        for (const part of parts) await item.getByText(part, { exact: true }).waitFor();
      };
      const richRows = async (table: Record<string, string>) => {
        await expectRow(0, table, "moveToTemp", "ok", [say(table, "sfiles.audit.part.moved", { n: 3 })]);
        await expectRow(1, table, "moveToPersistent", "partial", [say(table, "sfiles.audit.part.moved", { n: 2 }), say(table, "sfiles.audit.part.failed", { n: 2 })]);
        await expectRow(2, table, "emptyTmp", "ok", [say(table, "sfiles.audit.part.deleted", { n: 2 }), say(table, "sfiles.audit.part.freed", { size: sizeText(4096) })]);
        await expectRow(3, table, "cleanExpired", "ok", [say(table, "sfiles.audit.part.deleted", { n: 1 }), say(table, "sfiles.audit.part.freed", { size: sizeText(2048) })]);
        await expectRow(4, table, "moveToTemp", "pending", [say(table, "sfiles.audit.part.items", { n: 5 })]);
        await expectRow(5, table, "delete", "error", [say(table, "sfiles.audit.part.failed", { n: 1 })]);
        await expectRow(6, table, "delete", "error", [say(table, "sfiles.audit.part.failed", { n: 1 })]);
        for (const n of [0, 1]) {
          const text = await richRow(n).innerText();
          assert.ok(!text.includes(table["sfiles.audit.part.freed"]!.replace("{size}", "").trim()), "a move never reads as space freed");
          assert.ok(!text.includes(say(table, "sfiles.audit.part.deleted", { n: 0 })), "a move never reads as 0 removed");
        }
        const text = await auditBox.innerText();
        assert.ok(!text.includes(String.fromCharCode(0xb7)), "no middle dot in the rich log");
        assert.ok(!text.includes("rich-"), "no operation id is shown");
      };
      await richRows(zh);
      await check("System / Sandbox files management log, v0.6.33 records");
      await setLanguage("en");
      await auditBox.getByRole("button", { name: en["sfiles.audit.title"], exact: true }).waitFor();
      await richRows(en);
      await setLanguage("zh-CN");
      await auditToggle.waitFor();
    } finally {
      await page.unroute(richUrl, richAnswer);
    }
    const [realAgain] = await Promise.all([auditCall(), auditBox.getByRole("button", { name: zh["sact.refresh"], exact: true }).click()]);
    assert.equal(realAgain.status(), 200, "the real log is read again");
    await auditRowsShown.first().getByText(zh[cleanKey], { exact: true }).waitFor();
    // English.
    await setLanguage("en");
    await auditBox.getByRole("button", { name: en["sfiles.audit.title"], exact: true }).waitFor();
    await auditRowsShown.first().getByText(en[cleanKey], { exact: true }).waitFor();
    await auditRowsShown.first().getByText(en["sfiles.audit.actor.admin"], { exact: true }).waitFor();
    await auditRowsShown.first().getByText(en["sfiles.audit.outcome.ok"], { exact: true }).waitFor();
    await auditRowsShown.first().getByText(say(en, "sfiles.audit.part.freed", { size: sizeText(emptiedResult.freedBytes) }), { exact: true }).waitFor();
    await check("System / Sandbox files management log in English");
    await setLanguage("zh-CN");
    await auditToggle.waitFor();
    rmSync(join(ownerDir, "." + prefix + "notes"), { force: true });
    await refresh();

    // A write while the log is open reads it again: adopting the (already managed) tmp/ is recorded too.
    await auditBox.locator(".sfiles-audit-list").waitFor();
    writeFileSync(join(ownerDir, prefix + "again.txt"), "again\n");
    await refresh();
    await select(prefix + "again.txt");
    const [, reread] = await Promise.all([
      filesCall("move"),
      auditCall(),
      selection.getByRole("button", { name: zh["sfiles.move.toTemp"], exact: true }).click(),
    ]);
    assert.equal(reread.status(), 200, "the log reloads after a write");
    const latestOp = (await reread.json() as { entries: Array<{ action: string; outcome: string; destination?: string }> }).entries[0];
    assert.deepEqual(latestOp && [latestOp.action, latestOp.outcome], ["move", "success"], "the newest record is the move just made");
    await auditRowsShown.first().getByText(zh[moveKeyOf(latestOp?.destination)], { exact: true }).waitFor();
    await closeToasts();
    rmSync(join(ownerDir, "tmp", prefix + "again.txt"), { force: true });
    await auditToggle.click();
    assert.equal(await auditToggle.getAttribute("aria-expanded"), "false");
    await auditBox.locator(".sfiles-audit-list").waitFor({ state: "detached" });
    await refresh();
  }

  /** The tmp/ retention is a sandbox setting: saved alone, and the file view words the new period. */
  async function sandboxRetention() {
    const days = width === 1440 ? 14 : width === 820 ? 30 : 7;
    const field = main.getByLabel(zh["sbx.tmpRetention"], { exact: true });
    await field.fill("400");
    await visibleText(say(zh, "sbx.limitInvalid", { min: 0, max: 365 })).waitFor();
    assert.ok(await main.getByRole("button", { name: zh["sbx.save"], exact: true }).isDisabled(), "a retention past a year cannot be saved");
    await field.fill(String(days));
    const [saved] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "PUT"),
      main.getByRole("button", { name: zh["sbx.save"], exact: true }).click(),
    ]);
    assert.equal(saved.status(), 200, "retention saved: " + await saved.text());
    assert.deepEqual(saved.request().postDataJSON(), { sandboxTmpRetentionDays: days }, "only the retention is sent");
    assert.equal((await saved.json() as { settings: { sandboxTmpRetentionDays: number } }).settings.sandboxTmpRetentionDays, days);
    await closeToasts();
    await tab(zh["sbw.parts"], zh["sbw.part.files"]);
    await main.getByText(say(zh, "sfiles.tmp.managed", { n: days }), { exact: true }).first().waitFor();
    await tab(zh["sbw.parts"], zh["sbw.part.config"]);
  }
  await tab(zh["sys.tabs"], zh["sys.tab.sandbox"]);
  await heading(zh["sbx.title"]).waitFor();
  const summary = main.locator(".stats").first();
  await summary.getByText(zh["sbw.sum.mode"], { exact: true }).waitFor();
  await summary.getByText(zh["sbx.mode.ownerDm"], { exact: true }).waitFor();
  await summary.getByText(zh["sbw.sum.jobs"], { exact: true }).waitFor();
  await visibleText(zh["sbx.ownerTitle"]).waitFor();
  await check("System / Sandbox settings");
  // An edit is kept while another view is open, and says so beside the views.
  const timeout = main.getByLabel(zh["sbx.timeout"], { exact: true });
  const savedTimeout = await timeout.inputValue();
  await timeout.fill("77");
  await tab(zh["sbw.parts"], new RegExp("^" + zh["sbw.part.activity"]));
  await heading(zh["sact.title"]).waitFor();
  await main.locator(".sbw-parts").getByText(zh["sbw.unsaved"], { exact: true }).waitFor();
  await visibleText(zh["sact.noJobs"]).waitFor();
  await visibleText(zh["sact.empty"]).waitFor();
  // The three filters, the search and the refresh share one row at a desktop width; no filter takes the row for itself.
  const filters = main.locator(".sact-bar");
  const boxes = await filters.locator(":scope > *").evaluateAll((items) => items.map((item) => {
    const box = item.getBoundingClientRect();
    return { top: Math.round(box.top + box.height / 2), width: Math.round(box.width), height: Math.round(box.height), select: item.classList.contains("select") };
  }));
  const barWidth = Math.round((await filters.boundingBox())?.width ?? 0);
  assert.equal(boxes.filter((box) => box.select).length, 3, "kind, result and origin filters");
  for (const box of boxes.filter((item) => item.select)) assert.ok(box.width <= 240 && box.width < barWidth, "a filter is as wide as its choice, not the row: " + box.width + "px of " + barWidth + "px");
  if (!narrow) {
    assert.equal(new Set(boxes.map((box) => box.top)).size, 1, "the record filters sit on one line: " + JSON.stringify(boxes));
    assert.equal(new Set(boxes.map((box) => box.height)).size, 1, "the record filters share one height: " + JSON.stringify(boxes));
  }
  await check("System / Sandbox records");
  // v0.6.28: the owner workspace as a file manager, against the real service and real files in the fixture's sandbox.
  const sandboxBase = join(dataDir, "sandbox");
  const ownerDir = join(sandboxBase, "owner");
  // An earlier size left tmp/ managed: forget that, so this size adopts it again from the banner.
  rmSync(join(sandboxBase, ".sandbox-meta-v1.json"), { force: true });
  // v0.6.33: while the owner workspace's first listing is held back, the subtitle already says it is writable; the
  // read-only wording of the whole sandbox never flashes first.
  {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let heldCalls = 0;
    const listingUrl = (url: URL) => url.pathname === "/api/sandbox/files";
    const holdListing = async (route: Route) => { heldCalls++; await held; await route.continue(); };
    await page.route(listingUrl, holdListing);
    try {
      await tab(zh["sbw.parts"], zh["sbw.part.files"]);
      await heading(zh["sfiles.title"]).waitFor();
      await visibleText(zh["sfiles.descOwner"]).waitFor();
      assert.ok(heldCalls >= 1, "the first listing is still on its way");
      assert.equal(await visibleText(zh["sfiles.desc"]).count(), 0, "no read-only subtitle while the owner workspace loads");
    } finally {
      release();
      await page.unroute(listingUrl, holdListing);
    }
  }
  await visibleText(zh["sfiles.descOwner"]).waitFor();
  assert.equal(await visibleText(zh["sfiles.desc"]).count(), 0, "the loaded owner workspace keeps its own subtitle");
  await sandboxFiles();
  await main.locator(".sfiles-bar").getByRole("button", { name: zh["sfiles.sort.modified"], exact: true }).click();
  await main.locator(".card").filter({ hasText: new RegExp(zh["sfiles.empty"] + "|" + zh["sfiles.noMatch"] + "|" + zh["sfiles.col.name"]) }).first().waitFor();
  await check("System / Sandbox files");
  // v0.6.37: beside the sidebar, at 960 and 1024px, the toolbar wraps instead of squeezing its controls.
  if (width === 1440) {
    for (const narrowDesk of [960, 1024]) {
      await page.setViewportSize({ width: narrowDesk, height });
      const fit = await main.locator(".sfiles-bar").evaluate((bar) => {
        const box = bar.getBoundingClientRect();
        const kids = [...bar.children] as HTMLElement[];
        const segmented = bar.querySelector(".segmented");
        return {
          scroll: bar.scrollWidth, client: bar.clientWidth,
          outside: kids.filter((kid) => { const r = kid.getBoundingClientRect(); return r.right > box.right + 1 || r.left < box.left - 1; }).map((kid) => kid.className),
          clipped: [...bar.querySelectorAll<HTMLElement>(":scope > button, .segmented button, .sfiles-dots")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
          segmentedRows: segmented ? new Set([...segmented.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().top))).size : 1,
          trail: bar.querySelector(".sfiles-trail")?.getBoundingClientRect().width ?? 0,
          search: bar.querySelector(".search")?.getBoundingClientRect().width ?? 0,
        };
      });
      assert.ok(fit.scroll <= fit.client + 1 && fit.outside.length === 0, "the files toolbar fits at " + narrowDesk + "px: " + JSON.stringify(fit));
      assert.deepEqual(fit.clipped, [], "no toolbar label is cut off at " + narrowDesk + "px");
      assert.equal(fit.segmentedRows, 1, "the sort switcher stays one row at " + narrowDesk + "px");
      assert.ok(fit.trail >= 96 && fit.search >= 120, "the path and the search keep their room at " + narrowDesk + "px: " + JSON.stringify(fit));
      await check("System / Sandbox files at " + narrowDesk + "px");
    }
    await page.setViewportSize({ width, height });
  }
  await tab(zh["sbw.parts"], zh["sbw.part.toolbox"]);
  await heading(zh["tbx.title"]).waitFor();
  const bar = main.locator("progress.share-bar.wide");
  await bar.waitFor();
  const barBox = await bar.evaluate((element) => ({ width: element.getBoundingClientRect().width, room: element.parentElement!.clientWidth, height: element.getBoundingClientRect().height }));
  assert.ok(barBox.width >= barBox.room - 41, "the toolbox bar spans its card: " + JSON.stringify(barBox));
  assert.equal(barBox.height, 8, "the toolbox bar is 8px tall");
  await check("System / Sandbox toolbox");
  // Back on the settings the edit is still there; it is reverted, nothing is saved.
  await tab(zh["sbw.parts"], zh["sbw.part.config"]);
  assert.equal(await main.getByLabel(zh["sbx.timeout"], { exact: true }).inputValue(), "77", "the unsaved edit survived the other views");
  await main.getByRole("button", { name: zh["common.revert"], exact: true }).click();
  assert.equal(await main.getByLabel(zh["sbx.timeout"], { exact: true }).inputValue(), savedTimeout);
  await sandboxRetention();
  await tab(zh["sbw.parts"], zh["sbw.part.snapshots"]);
  await heading(zh["snap.title"]).waitFor();
  await visibleText(zh["snap.empty"]).waitFor();
  const snapshotName = "before-upgrade-" + "x".repeat(33);
  const snapshotNote = "升级前的工作区";
  const snapshotInput = main.getByLabel(zh["snap.name"], { exact: true });
  const noteInput = main.getByLabel(zh["snap.note"]);
  const createSnapshot = main.getByRole("button", { name: zh["snap.create"], exact: true });
  await snapshotInput.fill(snapshotName);
  await noteInput.fill(snapshotNote);
  await createSnapshot.click();
  const snapshotRow = main.locator(".setting").filter({ hasText: snapshotName });
  await snapshotRow.getByText(snapshotNote, { exact: true }).waitFor();
  await check("System / Workspace snapshots");
  const replacementNote = "替换后的工作区";
  await snapshotInput.fill(snapshotName);
  await noteInput.fill(replacementNote);
  await createSnapshot.click();
  await confirmDialog.getByText(zh["snap.overwriteBody"], { exact: true }).waitFor();
  await check("System / Confirm snapshot overwrite");
  await confirmDialog.getByRole("button", { name: zh["common.cancel"], exact: true }).click();
  assert.equal(await noteInput.inputValue(), replacementNote);
  await snapshotRow.getByText(snapshotNote, { exact: true }).waitFor();
  await createSnapshot.click();
  await confirmDialog.getByRole("button", { name: zh["snap.overwrite"], exact: true }).click();
  await snapshotRow.getByText(replacementNote, { exact: true }).waitFor();
  await snapshotRow.getByRole("button", { name: zh["snap.restoreNamed"].replace("{name}", snapshotName), exact: true }).click();
  await confirmDialog.getByText(zh["snap.warning"], { exact: true }).waitFor();
  await check("System / Confirm workspace restore");
  await confirmDialog.getByRole("button", { name: zh["snap.restore"], exact: true }).click();
  await page.getByText(zh["snap.restored"].replace("{name}", snapshotName), { exact: true }).first().waitFor();
  const deleteSnapshot = snapshotRow.getByRole("button", { name: zh["common.deleteNamed"].replace("{name}", snapshotName), exact: true });
  await deleteSnapshot.focus();
  await page.keyboard.down("Space");
  await visibleText(zh["snap.empty"]).waitFor();
  await page.keyboard.up("Space");
  // v0.6.22 (R4): a link that names a view opens it while the page is already open.
  const sandboxViews = main.getByRole("tablist", { name: zh["sbw.parts"], exact: true });
  await page.evaluate(() => { location.hash = "#/system/sandbox?part=toolbox"; });
  await sandboxViews.getByRole("tab", { name: zh["sbw.part.toolbox"], exact: true, selected: true }).waitFor();
  await heading(zh["tbx.title"]).waitFor();
  await page.evaluate(() => { location.hash = "#/system/sandbox?part=snapshots"; });
  await sandboxViews.getByRole("tab", { name: zh["sbw.part.snapshots"], exact: true, selected: true }).waitFor();
  // V23-4: a view picked by hand is written to the address in place (no history entry), so the link that was
  // followed before opens its view again.
  const historyBefore = await page.evaluate(() => history.length);
  await sandboxViews.getByRole("tab", { name: zh["sbw.part.toolbox"], exact: true }).click();
  await sandboxViews.getByRole("tab", { name: zh["sbw.part.toolbox"], exact: true, selected: true }).waitFor();
  assert.equal(await page.evaluate(() => location.hash), "#/system/sandbox?part=toolbox", "The address names the view on screen");
  assert.equal(await page.evaluate(() => history.length), historyBefore, "Switching views adds no history entry");
  await page.evaluate(() => { location.hash = "#/system/sandbox?part=snapshots"; });
  await sandboxViews.getByRole("tab", { name: zh["sbw.part.snapshots"], exact: true, selected: true }).waitFor();
  await visibleText(zh["snap.empty"]).waitFor();
  // A tab row wider than the screen fades on the side that has more tabs, and only there.
  if (width < 500) {
    const fade = await main.locator(".tabs").first().evaluate((row) => {
      const style = getComputedStyle(row);
      return { scrolls: row.scrollWidth > row.clientWidth, start: style.getPropertyValue("--tabs-fade-start").trim(), end: style.getPropertyValue("--tabs-fade-end").trim() };
    });
    assert.ok(fade.scrolls, "the tab row of System scrolls on a phone");
    assert.deepEqual([fade.start, fade.end], ["0px", "32px"], "the tab row fades towards the tabs that are out of view");
  }
  await tab(zh["sys.tabs"], zh["sys.tab.account"]);
  await heading(zh["acct.title"]).waitFor();
  await visibleText(USERNAME).waitFor();
  // The console address list (DU-86): a name with a port is refused before saving; nothing is saved here.
  const hosts = main.getByRole("textbox", { name: zh["acct.hosts.label"] });
  await hosts.fill("console.example.com:8787");
  await visibleText(zh["acct.hosts.bad"].replace("{host}", "console.example.com:8787")).waitFor();
  await hosts.fill("");
  await check("System / Account");
  await tab(zh["sys.tabs"], zh["sys.tab.vault"]);
  await tableRows.getByText(SECRET_NAME, { exact: true }).waitFor();
  await check("System / Vault", 1);
  // Two grants nobody can use are marked, and cleaned up only when the operator asks: one to a plugin that is not
  // installed (DU-100), one to the loopback channel, whose plugin declares no secret kinds and so never reads this
  // one (OPS-03). The viewports share one service: every one sees the marks, and the last one cleans up.
  const goneRow = tableRows.filter({ hasText: GONE_SECRET_NAME });
  await goneRow.getByText(zh["vault.gone"], { exact: true }).waitFor();
  await goneRow.getByText(CHANNEL_NAMES[0]!).waitFor();
  await goneRow.getByText(zh["vault.kindRefused"], { exact: true }).waitFor();
  await goneRow.scrollIntoViewIfNeeded();
  await check("System / Vault grants nobody can use", 1);
  if (width === 390) {
    await goneRow.getByRole("button", { name: zh["vault.pruneNamed"].replace("{name}", GONE_SECRET_NAME), exact: true }).click();
    const pruneDialog = page.getByRole("alertdialog");
    // The dialog names both, each with its reason.
    await pruneDialog.getByText(GONE_PLUGIN_ID).waitFor();
    await pruneDialog.getByText(CHANNEL_NAMES[0]!).waitFor();
    await check("Vault clean-up confirmation");
    await pruneDialog.getByRole("button", { name: zh["vault.pruneConfirm"], exact: true }).click();
    await pruneDialog.waitFor({ state: "detached" });
    await goneRow.getByText(zh["vault.gone"], { exact: true }).waitFor({ state: "detached" });
    await goneRow.getByText(zh["vault.kindRefused"], { exact: true }).waitFor({ state: "detached" });
    // The secret itself stays, with nobody left to read it.
    await goneRow.getByText(GONE_SECRET_NAME, { exact: true }).waitFor();
    assert.equal(await goneRow.getByText(GONE_PLUGIN_ID).count(), 0, "the removed plugin's grant is gone after the clean-up");
    assert.equal(await goneRow.getByText(CHANNEL_NAMES[0]!).count(), 0, "the grant the channel never reads is gone after the clean-up");
    await goneRow.getByText(zh["vault.unassigned"], { exact: true }).waitFor();
  }
  if (width === 1440) {
    // The drawer says why: the chosen kind is not one the channel declares.
    await goneRow.getByRole("button", { name: zh["common.editNamed"].replace("{name}", GONE_SECRET_NAME), exact: true }).click();
    const secretDrawer = page.getByRole("dialog", { name: zh["vd.editTitle"], exact: true });
    await secretDrawer.getByText(zh["vd.kindRefusedTitle"].replace("{kind}", zh["secret.kind.api_key"]), { exact: true }).waitFor();
    await secretDrawer.getByText(zh["vd.readsNone"], { exact: true }).first().waitFor();
    await secretDrawer.getByText(zh["vd.kindRefusedTitle"].replace("{kind}", zh["secret.kind.api_key"]), { exact: true }).scrollIntoViewIfNeeded();
    await check("Vault drawer with a kind the channel does not read");
    await secretDrawer.locator(".drawer-header").getByRole("button", { name: zh["common.close"], exact: true }).click();
    await secretDrawer.waitFor({ state: "detached" });
  }
  await tab(zh["sys.tabs"], zh["sys.tab.network"]);
  await visibleText(zh["net.routing"]).waitFor();
  await visibleText(zh["net.generation"]).waitFor();
  await check("System / Network");
  // The latency test measures saved settings only: with an edit pending it says so and sends nothing.
  await main.getByPlaceholder("socks5h://user:pass@host:1080").fill("http://127.0.0.1:9");
  await main.getByRole("button", { name: zh["net.test"], exact: true }).click();
  await visibleText(zh["net.testUnsaved"]).waitFor();
  await check("System / Network latency test with unsaved edits");
  await main.getByRole("button", { name: zh["common.revert"], exact: true }).click();
  await visibleText(zh["net.testUnsaved"]).waitFor({ state: "detached" });
  await tab(zh["sys.tabs"], zh["sys.tab.search"]);
  await heading(zh["srch.title"]).waitFor();
  await visibleText(zh["srch.off"]).waitFor();
  await check("System / Web search");
  // Switch to automatic and back to off: the whole search object is saved each time.
  for (const next of ["auto", "off"] as const) {
    await main.getByRole("combobox", { name: zh["srch.mode"], exact: true }).click();
    await page.getByRole("option", { name: new RegExp("^" + zh[next === "auto" ? "srch.mode.auto" : "srch.mode.off"]) }).click();
    const [searchSaved] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/settings" && response.request().method() === "PUT"),
      main.getByRole("button", { name: zh["common.save"], exact: true }).click(),
    ]);
    assert.equal(searchSaved.status(), 200, "Web search save failed: " + await searchSaved.text());
    assert.equal((await searchSaved.json() as { settings: { search: { mode: string } } }).settings.search.mode, next, "Search mode saved");
    await closeToasts();
    if (next === "auto") await check("System / Web search switched on");
  }
  await visibleText(zh["srch.off"]).waitFor();
  // A plugin as the search service: no running plugin offers search, so the form says so and cannot be saved.
  await main.getByRole("combobox", { name: zh["srch.mode"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + zh["srch.mode.backend"]) }).click();
  await main.getByRole("combobox", { name: zh["srch.backend"], exact: true }).click();
  await page.getByRole("option", { name: new RegExp("^" + zh["srch.backend.plugin"]) }).click();
  await visibleText(zh["srch.pluginNone"]).waitFor();
  assert.ok(await main.getByRole("button", { name: zh["common.save"], exact: true }).isDisabled(), "A plugin backend without a plugin cannot be saved");
  await check("System / Web search with a plugin backend");
  await main.getByRole("button", { name: zh["common.revert"], exact: true }).click();
  await visibleText(zh["srch.pluginNone"]).waitFor({ state: "detached" });

  const terminal = page.locator("section.terminal");
  await terminal.locator(".term-toggle").click();
  await terminal.locator(".term-line").first().waitFor();
  await check("Log terminal");
  // v0.6.22: the filters fold behind one button on a narrow screen; the panel has three heights, set by a class.
  const tools = terminal.locator("#term-tools");
  const more = terminal.getByRole("button", { name: zh["term.tools"], exact: true });
  if (narrow) {
    assert.ok(await tools.isHidden(), "The log filters are folded on a narrow screen");
    await more.click();
    await tools.waitFor({ state: "visible" });
    assert.equal(await more.getAttribute("aria-expanded"), "true", "The button reports the open filters");
    await check("Log terminal with its filters open");
  } else {
    assert.ok(await more.isHidden(), "A wide screen shows the filters without a button");
    assert.ok(await tools.isVisible(), "A wide screen shows the filters");
  }
  const heightOf = () => terminal.evaluate((panel) => Math.round(panel.getBoundingClientRect().height));
  const sizeButton = terminal.locator(".term-size");
  const standard = await heightOf();
  assert.deepEqual(await terminal.evaluate((panel) => [panel.classList.contains("sm"), panel.classList.contains("lg"), panel.hasAttribute("style")]), [false, false, false], "The standard height is the plain panel");
  await sizeButton.click();
  await page.waitForFunction(() => document.querySelector("section.terminal")?.classList.contains("lg"));
  const tall = await heightOf();
  await check("Log terminal, tall");
  await sizeButton.click();
  await page.waitForFunction(() => document.querySelector("section.terminal")?.classList.contains("sm"));
  const compact = await heightOf();
  await check("Log terminal, compact");
  assert.ok(compact < standard && standard < tall, "Three heights: " + JSON.stringify({ compact, standard, tall }));
  await sizeButton.click();
  await page.waitForFunction(() => !document.querySelector("section.terminal")?.matches(".sm, .lg"));
  assert.equal(await heightOf(), standard, "The third press is the standard height again");
  // A `key=value` token of a line becomes the search.
  const search = terminal.getByRole("searchbox", { name: zh["term.search"], exact: true });
  const fieldToken = terminal.locator(".term-kv").first();
  if (await fieldToken.count() > 0) {
    const pair = (await fieldToken.textContent() ?? "").trim();
    await fieldToken.click();
    assert.equal(await search.inputValue(), pair.slice(0, 120), "The token is the search");
    assert.ok(await terminal.locator(".term-line").count() >= 1, "The line the token came from still matches");
    await check("Log terminal filtered by a field");
    await search.fill("");
  }
  await terminal.locator(".term-toggle").click();
  await terminal.locator(".term-body").waitFor({ state: "detached" });

  violations.push(...browserErrors);
  const size = width + "×" + height;
  assert.equal(violations.length, 0, "Browser and layout violations at " + size + ":\n" + [...new Set(violations)].join("\n"));
  if (narrow) assert.ok(tallies.scrollableTables > 0, "Narrow fixture must exercise horizontal table scrolling");
  console.log(size + ": 7 routes" + (narrow ? " via the navigation drawer" : "") + ", " + tallies.screens + " screen checks, "
    + tallies.tables + " table checks, " + tallies.scrollableTables + " horizontally scrollable table checks, 0 browser or layout errors");
  for (const line of selectMetrics.splice(0)) console.log("  Select " + line);
}

/** The seven routes of the console, by their address. */
const ROUTES = ["dashboard", "channels", "models", "agent", "extensions", "automation", "system"] as const;

/** Every request a page makes stays on the console's own origin (v0.6.29: the icons are bundled, nothing is fetched). */
function watchRequests(page: Page, origin: string, errors: string[]) {
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin + "/") && !url.startsWith("data:") && !url.startsWith("blob:")) errors.push("external request: " + url);
  });
}

/**
 * v0.6.29 icons (kubai-icons-static line set): on every route, in the light and the dark theme, the icons of the
 * navigation and of the page draw real SVG shapes with a box of their own and the stylesheet's stroke weight; no
 * two elements of the page share an SVG id, and every mask an icon uses is its own, inside the same `<svg>`.
 */
async function verifyIcons(page: Page, width: number, browserErrors: string[]): Promise<string> {
  const narrow = width <= NARROW;
  const problems: string[] = [];
  let screens = 0;
  let icons = 0;
  let mostMasked = 0;
  const menuButton = page.locator('header.mobile-bar button:has(svg.ki[data-icon="menu"])');
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-theme", value), theme);
    for (const route of ROUTES) {
      await page.evaluate((hash) => { location.hash = hash; }, "#/" + route);
      await page.waitForFunction((hash) => location.hash === hash, "#/" + route);
      await page.locator("main.main").getByRole("heading", { level: 1 }).first().waitFor();
      if (narrow) {
        await menuButton.click();
        await page.locator("aside.sidebar").waitFor({ state: "visible" });
        await page.waitForTimeout(300);
      }
      const report = await page.evaluate(() => {
        const found: string[] = [];
        const shown = (element: Element) => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
        const all = [...document.querySelectorAll<SVGSVGElement>("svg.ki")];
        const main = all.filter((svg) => svg.closest("main.main") && shown(svg));
        const nav = all.filter((svg) => svg.closest("aside.sidebar .nav") && shown(svg));
        for (const svg of [...main, ...nav]) {
          const name = svg.getAttribute("data-icon") ?? "?";
          const shapes = [...svg.querySelectorAll<SVGGraphicsElement>("path, rect, circle")].filter((shape) => !shape.closest("mask"));
          if (!shapes.length) found.push("icon " + name + " draws no shape");
          else if (!shapes.some((shape) => typeof shape.getBBox === "function" && shape.getBBox().width + shape.getBBox().height > 0)) found.push("icon " + name + " is not an SVG shape with a box");
          const weight = getComputedStyle(svg).strokeWidth;
          if (weight !== "1.75px" && weight !== "2px") found.push("icon " + name + " stroke width " + weight);
        }
        const ids = [...document.querySelectorAll("svg [id]")].map((element) => element.id);
        const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
        if (twice.length) found.push("duplicate SVG ids: " + [...new Set(twice)].join(", "));
        for (const element of document.querySelectorAll("svg.ki [mask]")) {
          const ref = /^url\(#(.+)\)$/.exec(element.getAttribute("mask") ?? "")?.[1];
          const target = ref ? document.getElementById(ref) : null;
          if (!target || target.tagName.toLowerCase() !== "mask" || target.closest("svg") !== element.closest("svg")) found.push("mask " + element.getAttribute("mask") + " does not resolve inside its own icon");
        }
        return { main: main.length, nav: nav.length, masked: all.filter((svg) => svg.querySelector("mask")).length, found };
      });
      if (narrow) {
        await page.keyboard.press("Escape");
        await page.locator("aside.sidebar").waitFor({ state: "hidden" });
      }
      screens++;
      icons += report.main + report.nav;
      mostMasked = Math.max(mostMasked, report.masked);
      if (report.main < 1) problems.push(theme + " #/" + route + ": no icon drawn in the page");
      if (report.nav < 17) problems.push(theme + " #/" + route + ": " + report.nav + " navigation icons drawn, expected 17");
      problems.push(...report.found.map((problem) => theme + " #/" + route + ": " + problem));
      problems.push(...browserErrors.splice(0).map((problem) => theme + " #/" + route + ": " + problem));
    }
  }
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
  // The routes alone may show one masked icon (the navigation's `users`); the open log terminal adds its `copy`
  // button, so two icons with a mask of the same source name share one page and their scoped ids are checked.
  const termToggle = page.locator("section.terminal button.term-toggle");
  if (await termToggle.getAttribute("aria-expanded") !== "true") await termToggle.click();
  await page.locator('section.terminal svg.ki[data-icon="copy"]').waitFor({ state: "attached" });
  const scoped = await page.evaluate(() => {
    const found: string[] = [];
    const ids = [...document.querySelectorAll("svg [id]")].map((element) => element.id);
    const twice = ids.filter((id, index) => ids.indexOf(id) !== index);
    if (twice.length) found.push("duplicate SVG ids: " + [...new Set(twice)].join(", "));
    for (const element of document.querySelectorAll("svg.ki [mask]")) {
      const ref = /^url\(#(.+)\)$/.exec(element.getAttribute("mask") ?? "")?.[1];
      const target = ref ? document.getElementById(ref) : null;
      if (!target || target.tagName.toLowerCase() !== "mask" || target.closest("svg") !== element.closest("svg")) found.push("mask " + element.getAttribute("mask") + " does not resolve inside its own icon");
    }
    return { masked: document.querySelectorAll("svg.ki mask").length, found };
  });
  mostMasked = Math.max(mostMasked, scoped.masked);
  problems.push(...scoped.found.map((problem) => "log terminal open: " + problem));
  await termToggle.click();
  await page.waitForFunction(() => document.querySelector("section.terminal button.term-toggle")?.getAttribute("aria-expanded") === "false");
  assert.ok(mostMasked >= 2, "At least two masked icons render on one page (scoping is exercised): " + mostMasked);
  assert.equal(problems.length, 0, "Icon problems at " + width + "px:\n" + [...new Set(problems)].join("\n"));
  return screens + " route checks in light and dark, " + icons + " icons drawn, up to " + mostMasked + " masked icons on one page, 0 duplicate SVG ids";
}

/**
 * v0.6.29 hover motion: with motion allowed, hovering a navigation link (keyboard focus on a touch screen, where hover
 * is not offered) gives its icon a real transform, and the icon is still at rest; with reduced motion it never moves.
 */
async function verifyIconMotion(page: Page, width: number, reduced: boolean): Promise<string> {
  const touch = width < 500;
  await page.evaluate((hash) => { location.hash = hash; }, "#/dashboard");
  await page.locator("main.main").getByRole("heading", { level: 1 }).first().waitFor();
  const target = width <= NARROW
    ? page.locator('header.mobile-bar button:has(svg.ki[data-icon="menu"])')
    : page.locator("aside.sidebar .nav a:has(svg.ki)").nth(1);
  const icon = target.locator("svg.ki").first();
  const transform = () => icon.evaluate((svg) => getComputedStyle(svg).transform);
  await page.mouse.move(0, 0);
  await page.locator("body").evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  assert.equal(await transform(), "none", "An icon is still at rest");
  let how: string;
  if (touch) {
    await page.keyboard.press("Tab");
    await target.focus();
    how = "keyboard focus";
  } else {
    await target.hover();
    how = "hover";
  }
  await page.waitForTimeout(400);
  const moved = await transform();
  if (reduced) assert.equal(moved, "none", "Reduced motion keeps the icon still on " + how);
  else assert.notEqual(moved, "none", "The icon moves on " + how);
  const name = await icon.getAttribute("data-icon");
  return (reduced ? "reduced motion: " : "motion allowed: ") + how + " on " + name + " gives transform " + moved;
}

const dataDir = mkdtempSync(join(tmpdir(), "tgseek-ui-e2e-"));
const model = startModelFixture();
try {
  await seedStorage(dataDir, "http://127.0.0.1:" + model.port + "/v1");
  const app = await startApp(dataDir);
  try {
    const browser = await chromium.launch();
    try {
      console.log("Chromium " + browser.version());
      for (const { width, height } of [{ width: 1440, height: 900 }, { width: 820, height: 900 }, { width: 390, height: 844 }]) {
        const context = await browser.newContext({
          baseURL: app.baseURL, viewport: { width, height }, locale: "zh-CN", reducedMotion: "reduce",
          ...(width < 500 && { isMobile: true, hasTouch: true, deviceScaleFactor: 3 }),
        });
        try {
          // A blocked style, script or image under the console's CSP is a browser error like any other.
          await context.addInitScript(() => {
            document.addEventListener("securitypolicyviolation", (event) => {
              console.error("CSP violation: " + event.violatedDirective + " " + (event.blockedURI || "inline") + " at " + event.sourceFile + ":" + event.lineNumber);
            });
          });
          const page = await context.newPage();
          page.setDefaultTimeout(10_000);
          const errors: string[] = [];
          page.on("console", (message) => { if (message.type() === "error") errors.push("console.error: " + message.text()); });
          page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
          watchRequests(page, app.baseURL, errors);
          const csrfToken = await login(page);
          if (width === 1440) {
            await seedBackgroundTask(context.request, csrfToken);
            const enabled = await context.request.put("/api/settings", {
              headers: { "x-csrf-token": csrfToken }, data: { sandboxMode: "owner_dm" },
            });
            assert.equal(enabled.status(), 200);
          }
          await verifyViewport(page, width, height, errors);
          console.log("  Icons " + await verifyIcons(page, width, errors));
          console.log("  Icons " + await verifyIconMotion(page, width, true));
          assert.deepEqual(errors, [], "Browser errors after the icon checks at " + width + "px");
        } finally {
          await context.close();
        }
        // The same size with motion allowed: hover (or keyboard focus on a touch screen) moves the icon.
        const moving = await browser.newContext({
          baseURL: app.baseURL, viewport: { width, height }, locale: "zh-CN", reducedMotion: "no-preference",
          ...(width < 500 && { isMobile: true, hasTouch: true, deviceScaleFactor: 3 }),
        });
        try {
          await moving.addInitScript(() => {
            document.addEventListener("securitypolicyviolation", (event) => {
              console.error("CSP violation: " + event.violatedDirective + " " + (event.blockedURI || "inline") + " at " + event.sourceFile + ":" + event.lineNumber);
            });
          });
          const page = await moving.newPage();
          page.setDefaultTimeout(10_000);
          const errors: string[] = [];
          page.on("console", (message) => { if (message.type() === "error") errors.push("console.error: " + message.text()); });
          page.on("pageerror", (error) => errors.push("pageerror: " + error.message));
          watchRequests(page, app.baseURL, errors);
          await login(page);
          console.log("  Icons " + await verifyIconMotion(page, width, false));
          assert.deepEqual(errors, [], "Browser errors with motion allowed at " + width + "px");
        } finally {
          await moving.close();
        }
      }
    } finally {
      await browser.close();
    }
  } finally {
    await app.stop();
  }
} finally {
  await model.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
}

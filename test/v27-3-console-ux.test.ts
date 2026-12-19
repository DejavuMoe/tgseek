import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_KINDS } from "../src/db/repo/providers";
import { defaultEndpointCaps } from "../src/llm/endpoint-caps";
import { modelCapabilities, modelTestMode as serviceTestMode } from "../src/llm/model-catalog";
import { EN, ZH } from "../web-admin/src/lib/i18n";
import { FLOAT_GAP, FLOAT_MARGIN, FLOAT_MAX_HEIGHT, placeFloating, type FloatBox } from "../web-admin/src/lib/float";
import type { ModelKind } from "../web-admin/src/lib/types";
import { POOL_COUNT, POOL_MAX, poolCount, poolFeedback, poolFilling, type PoolLibrary } from "../web-admin/src/views/agent/verify-pool";
import {
  applicableEndpoints, endpointSource, MODEL_TAGS, modelTags, modelTestMode, PANEL_ENDPOINTS, PROTOCOL_ENDPOINTS, protocolOverride, resetPinsPatch, speechNotWired,
} from "../web-admin/src/views/models/capabilities";

// v0.6.27 Track 3: the console's own logic behind four fixes. A dropdown placed in the visible viewport, never inside
// a card that clips it; the question library's count field that never throws and says what a request did; the
// sub-endpoints a protocol has, with the pins apart from what applies; and which model rows get a Test button.

const SRC = join(import.meta.dir, "../web-admin/src");
const zh = ZH as Record<string, string>;
const en = EN as Record<string, string>;
const box = (left: number, top: number, width: number, height: number): FloatBox => ({ left, top, width, height, right: left + width, bottom: top + height });

describe("a floating menu stays inside the visible viewport", () => {
  const viewport = box(0, 0, 390, 844);

  test("it opens below its trigger when the whole menu fits there", () => {
    const placed = placeFloating(box(20, 100, 200, 32), 180, viewport);
    expect(placed).toEqual({ top: 100 + 32 + FLOAT_GAP, left: 20, width: 200, maxHeight: FLOAT_MAX_HEIGHT, side: "below" });
  });

  test("it opens above when below is short and above has more room, and its bottom sits the gap over the trigger", () => {
    const trigger = box(20, 760, 200, 32);
    const placed = placeFloating(trigger, 240, viewport);
    expect(placed.side).toBe("above");
    expect(placed.top + Math.min(240, placed.maxHeight)).toBe(trigger.top - FLOAT_GAP);
    expect(placed.top).toBeGreaterThanOrEqual(FLOAT_MARGIN);
  });

  test("where neither side holds it, the roomier side caps its height and the list scrolls inside", () => {
    const short = box(0, 0, 390, 300);
    const placed = placeFloating(box(20, 140, 200, 32), 600, short);
    expect(placed.side).toBe("above");
    expect(placed.maxHeight).toBe(140 - FLOAT_GAP - FLOAT_MARGIN);
    expect(placed.top).toBe(FLOAT_MARGIN);
    // Below wins a tie and any lead.
    expect(placeFloating(box(20, 100, 200, 32), 600, short).side).toBe("below");
  });

  test("it is as wide as its trigger, never wider than the viewport, and moved sideways inside it", () => {
    expect(placeFloating(box(300, 100, 200, 32), 100, viewport)).toMatchObject({ left: 390 - FLOAT_MARGIN - 200, width: 200 });
    expect(placeFloating(box(-40, 100, 600, 32), 100, viewport)).toMatchObject({ left: FLOAT_MARGIN, width: 390 - 2 * FLOAT_MARGIN });
    // A pinch-zoomed or scrolled visual viewport is the box that counts.
    const zoomed = box(100, 50, 200, 400);
    const placed = placeFloating(box(20, 60, 120, 32), 100, zoomed);
    expect(placed.left).toBe(100 + FLOAT_MARGIN);
    expect(placed.top + Math.min(100, placed.maxHeight)).toBeLessThanOrEqual(zoomed.bottom - FLOAT_MARGIN);
  });

  test("the Select puts the menu in the top layer with a fallback, and writes no style from code", () => {
    const select = readFileSync(join(SRC, "components/Select.svelte"), "utf8");
    expect(select).toContain('popover={mode === "top" ? "manual" : undefined}');
    expect(select).toContain("showPopover()");
    expect(select).toContain("hidePopover()");
    expect(select).toContain("document.body.append(panel)");
    expect(select).toContain("composedPath()");
    expect(select).not.toContain("scrollIntoView");
    for (const listener of ["\"scroll\", onScroll, { capture: true", "\"resize\", schedule", "visualViewport?.addEventListener(\"scroll\"", "new ResizeObserver(schedule)", "cancelAnimationFrame(frame)", "observer?.disconnect()"]) {
      expect(select).toContain(listener);
    }
    const float = readFileSync(join(SRC, "lib/float.ts"), "utf8");
    expect(float).toContain("adoptedStyleSheets");
    // NaN or Infinity never becomes a length in the stylesheet.
    expect(float).toContain("every(Number.isFinite)");
    expect(float).toContain("!finite(placement)");
    // The console's CSP (style-src 'self') and the bundle check (test/web-admin.test.ts): no element style, no cssText.
    for (const source of [select, float]) expect(source).not.toMatch(/\.style\b|cssText|setAttribute\(\s*["'`]style/);
    const css = readFileSync(join(SRC, "lib/styles.css"), "utf8");
    expect(css).toMatch(/\.select-menu \{\s*position: fixed;/);
    expect(css).not.toMatch(/\.select\.up/);
  });
});

describe("the question library's count and feedback", () => {
  test("the count is a whole number from 1 to 50, whatever the field binds, and nothing throws", () => {
    expect(POOL_COUNT).toEqual({ min: 1, max: 50, fallback: 10 });
    for (const [value, expected] of [
      [10, 10], [5, 5], [1, 1], [50, 50], ["5", 5], [" 12 ", 12],
      [null, null], [undefined, null], ["", null], [0, null], [51, null], [-3, null], [2.5, null], ["2.5", null], ["1e1", null],
      ["abc", null], [Number.NaN, null], [Number.POSITIVE_INFINITY, null], [{}, null], [[], null], [true, null],
    ] as const) {
      expect(() => poolCount(value)).not.toThrow();
      expect(poolCount(value)).toBe(expected);
    }
  });

  const library = (size: number, target: number, extra: Partial<PoolLibrary> = {}): PoolLibrary => ({ locale: "zh-CN", size, target, modelReady: true, pausedUntil: 0, ...extra });

  test("a generate says how far the target went up, from the service's figures or the libraries", () => {
    expect(poolFeedback("generate", "zh-CN", [library(30, 30)], { libraries: [library(30, 40)], addedTarget: 10, size: 30, target: 40 }))
      .toEqual({ key: "vpool.generatedTo", values: { added: 10, size: 30, target: 40 }, tone: "ok" });
    // An older service sends the libraries only.
    expect(poolFeedback("generate", "zh-CN", [library(30, 30)], { libraries: [library(30, 40)] }))
      .toEqual({ key: "vpool.generatedTo", values: { added: 10, size: 30, target: 40 }, tone: "ok" });
    // A language nobody asked for yet starts from nothing.
    expect(poolFeedback("generate", "en", [library(30, 30)], { libraries: [library(30, 30), library(0, 5, { locale: "en" })] }).values).toEqual({ added: 5, size: 0, target: 5 });
    expect(poolFeedback("generate", "zh-CN", [library(200, POOL_MAX)], { libraries: [library(200, POOL_MAX)] }))
      .toEqual({ key: "vpool.atMax", values: { max: POOL_MAX }, tone: "warn" });
    expect(poolFeedback("generate", "zh-CN", [library(195, 195)], { libraries: [library(195, 200)], addedTarget: 0 }).key).toBe("vpool.atMax");
  });

  test("a rotate says how many went, or that there was nothing to rotate", () => {
    expect(poolFeedback("rotate", "zh-CN", [library(30, 30)], { libraries: [library(20, 30)] }))
      .toEqual({ key: "vpool.rotatedTo", values: { removed: 10, size: 20, target: 30 }, tone: "ok" });
    expect(poolFeedback("rotate", "zh-CN", [library(30, 30)], { libraries: [library(20, 30)], removed: 10, size: 20, target: 30 }).values).toEqual({ removed: 10, size: 20, target: 30 });
    expect(poolFeedback("rotate", "zh-CN", [library(0, 0)], { libraries: [library(0, 0)], removed: 0 }))
      .toEqual({ key: "vpool.nothingToRotate", values: {}, tone: "warn" });
  });

  test("the card looks again only while a library fills up with a model and no pause", () => {
    const now = 1_000_000;
    expect(poolFilling([library(20, 30)], now)).toBe(true);
    expect(poolFilling([library(30, 30)], now)).toBe(false);
    expect(poolFilling([library(20, 30, { pausedUntil: now + 60_000 })], now)).toBe(false);
    expect(poolFilling([library(20, 30, { pausedUntil: now - 1 })], now)).toBe(true);
    expect(poolFilling([library(20, 30, { modelReady: false })], now)).toBe(false);
  });

  test("the card holds no string method on the bound number, and says what it is doing", () => {
    const card = readFileSync(join(SRC, "views/agent/VerifyPoolCard.svelte"), "utf8");
    expect(card).not.toMatch(/amount\.trim|String\(COUNT/);
    expect(card).toContain("poolCount(amount)");
    // The timer asks again before it looks: no request after the minute is over or the library filled up.
    expect(card).toMatch(/setTimeout\(async \(\) => \{\s*pollTimer = undefined;[\s\S]*?if \(!keepPolling\(\)\) return;[\s\S]*?api</);
    for (const key of ["vpool.generating", "vpool.rotating"]) expect(card).toContain(key);
    for (const key of ["vpool.generating", "vpool.rotating", "vpool.generatedTo", "vpool.atMax", "vpool.rotatedTo", "vpool.nothingToRotate"]) {
      expect(zh[key]).toBeTruthy();
      expect(en[key]).toBeTruthy();
    }
    expect(en["vpool.generatedTo"]!.replace(/\{(\w+)\}/g, (_, name: string) => String({ added: 10, size: 30, target: 40 }[name as "added"])))
      .toBe("Target raised by 10 (30 / 40), writing in the background");
  });
});

describe("sub-endpoints by protocol", () => {
  test("each protocol lists only its own sub-endpoints", () => {
    const keys = (protocol: string) => applicableEndpoints({ protocol });
    expect(keys("gemini")).toEqual(["interactions", "files", "images", "embeddings", "models"]);
    for (const protocol of ["openai", "openai-responses"]) {
      expect(keys(protocol)).toEqual(["chatCompletions", "responses", "decisions", "files", "audioSpeech", "audioTranscriptions", "images", "embeddings", "models"]);
    }
    expect(keys("anthropic")).toEqual(["models"]);
    expect(keys("gemini")).not.toContain("responses");
    expect(keys("gemini")).not.toContain("decisions");
    expect(keys("openai")).not.toContain("interactions");
    // Every row of every table is a row the panel knows.
    const known = PANEL_ENDPOINTS.map((item): string => item.key);
    for (const list of Object.values(PROTOCOL_ENDPOINTS)) for (const key of list) expect(known).toContain(key);
    // What the service turns on by default is always listed for that protocol.
    for (const protocol of ["openai", "openai-responses", "anthropic", "gemini"] as const) {
      const defaults = defaultEndpointCaps({ protocol, baseUrl: "https://gateway.example.invalid/v1", endpointCaps: {} });
      for (const [key, on] of Object.entries(defaults)) if (on === true) expect(keys(protocol) as string[]).toContain(key);
    }
  });

  test("the service's own answer wins when it sends one, as a list or as flags", () => {
    expect(applicableEndpoints({ protocol: "gemini", applicableEndpointCaps: ["models", "files"] })).toEqual(["files", "models"]);
    expect(applicableEndpoints({ protocol: "openai", applicableEndpointCaps: { models: true, responses: true, interactions: false, files: null } })).toEqual(["responses", "models"]);
  });

  test("a pin, a probe's finding and a default are three sources", () => {
    const provider = { endpointCaps: { responses: true, files: false, decisions: null }, detectedEndpointCaps: { decisions: true, files: true } };
    expect(endpointSource(provider, "responses")).toBe("pinned");
    expect(endpointSource(provider, "files")).toBe("pinned");
    expect(endpointSource(provider, "decisions")).toBe("detected");
    expect(endpointSource(provider, "images")).toBe("default");
    expect(endpointSource({}, "models")).toBe("default");
  });

  test("reset to Auto sends null for every pinned key and nothing else", () => {
    expect(resetPinsPatch({ responses: true, files: false, decisions: null, images: undefined })).toEqual({ endpointCaps: { responses: null, files: null } });
    expect(resetPinsPatch({ decisions: null })).toBeNull();
    expect(resetPinsPatch(undefined)).toBeNull();
  });
});

describe("which model rows get a Test button, and what they say", () => {
  const row = (kind: ModelKind, effectiveProtocol = "openai", extra: Record<string, unknown> = {}) => ({ effectiveProtocol, effective: { kind, vision: false }, ...extra });

  test("every kind on every protocol has one answer; only a live test shows the button", () => {
    expect([...MODEL_KINDS].sort()).toEqual(["chat", "decision", "embedding", "image", "moderation", "music", "realtime", "stt", "tts", "video"]);
    const table: Record<ModelKind, Record<string, string>> = {} as never;
    for (const kind of MODEL_KINDS) {
      table[kind] = {};
      for (const protocol of ["openai", "openai-responses", "anthropic", "gemini"]) table[kind][protocol] = modelTestMode(row(kind, protocol));
    }
    expect(table).toEqual({
      chat: { openai: "live", "openai-responses": "live", anthropic: "live", gemini: "live" },
      decision: { openai: "live", "openai-responses": "live", anthropic: "none", gemini: "none" },
      embedding: { openai: "live", "openai-responses": "live", anthropic: "none", gemini: "live" },
      stt: { openai: "live", "openai-responses": "live", anthropic: "none", gemini: "live" },
      tts: { openai: "live", "openai-responses": "live", anthropic: "none", gemini: "none" },
      image: { openai: "live", "openai-responses": "live", anthropic: "none", gemini: "live" },
      music: { openai: "presence", "openai-responses": "presence", anthropic: "presence", gemini: "presence" },
      video: { openai: "presence", "openai-responses": "presence", anthropic: "presence", gemini: "presence" },
      realtime: { openai: "none", "openai-responses": "none", anthropic: "none", gemini: "none" },
      moderation: { openai: "none", "openai-responses": "none", anthropic: "none", gemini: "none" },
    });
    // The same answers as the service's own rule, for every kind and protocol.
    for (const kind of MODEL_KINDS) {
      for (const protocol of ["openai", "openai-responses", "anthropic", "gemini"] as const) expect(table[kind][protocol]).toBe(serviceTestMode(kind, protocol));
    }
    // The service's own answer wins when it sends one.
    expect(modelTestMode(row("chat", "openai", { testMode: "presence" }))).toBe("presence");
    expect(modelTestMode(row("music", "gemini", { testMode: "unsupported" }))).toBe("none");
    expect(modelTestMode(row("music", "gemini", { testMode: "live" }))).toBe("live");
    const models = readFileSync(join(SRC, "views/Models.svelte"), "utf8");
    expect(models).toContain('{#if modelTestMode(model) === "live"}');
  });

  test("real model names: their tags, and the Gemini speech model that is not wired", () => {
    const tagsOf = (protocol: string, modelId: string) => {
      const effective = modelCapabilities({ id: "p", protocol }, modelId);
      return { tags: modelTags({ effectiveProtocol: protocol, effective }), test: modelTestMode({ effectiveProtocol: protocol, effective }) };
    };
    expect(tagsOf("openai", "gpt-6-luna")).toEqual({ tags: ["vision"], test: "live" });
    expect(tagsOf("gemini", "gemini-3-pro-image")).toEqual({ tags: ["vision"], test: "live" });
    expect(tagsOf("gemini", "gemini-nano-banana-3").tags).toContain("vision");
    expect(tagsOf("gemini", "gemini-3.8-flash-tts")).toEqual({ tags: ["notWired"], test: "none" });
    expect(tagsOf("openai", "tts-1-hd")).toEqual({ tags: [], test: "live" });
    expect(tagsOf("gemini", "lyria-4").test).toBe("presence");
    expect(tagsOf("gemini", "gemini-omni-1.2").test).toBe("presence");
    expect(tagsOf("gemini", "gemini-4-live").test).toBe("none");
    expect(tagsOf("openai", "omni-moderation-latest").test).toBe("none");
    expect(tagsOf("openai", "whisper-1").test).toBe("live");
    // A chat row says vision in its main line; audio and video in come as tags.
    expect(tagsOf("openai-responses", "gpt-6.3-astra").tags).toEqual(["audioIn", "videoIn"]);
    expect(speechNotWired({ effectiveProtocol: "openai", effective: { kind: "tts" } })).toBe(false);
  });

  test("stated or worked-out abilities: multi-turn editing and Interactions", () => {
    const image = { effectiveProtocol: "gemini", effective: { kind: "image" as const, vision: true } };
    expect(modelTags({ ...image, capabilities: { interactions: true, multiTurnImage: true } })).toEqual(["vision", "multiTurnImage", "interactions"]);
    // What the service works out wins over what was stated.
    expect(modelTags({ ...image, effective: { ...image.effective, interactions: false }, capabilities: { interactions: true } })).toEqual(["vision"]);
    for (const tag of MODEL_TAGS) {
      expect(zh[tag.label]).toBeTruthy();
      expect(en[tag.label]).toBeTruthy();
    }
    expect(en["mtag.notWired"]).toBe("Not wired");
  });

  test("a model's own protocol and address are told apart", () => {
    expect(protocolOverride({ protocol: null, baseUrl: null }, "openai")).toEqual({ protocol: "none", endpoint: false });
    expect(protocolOverride({ protocol: "openai", baseUrl: null }, "openai")).toEqual({ protocol: "pinned", endpoint: false });
    expect(protocolOverride({ protocol: "gemini", baseUrl: "https://x.invalid/v1" }, "openai")).toEqual({ protocol: "own", endpoint: true });
    expect(protocolOverride({ protocol: null, baseUrl: "https://x.invalid/v1" }, "openai")).toEqual({ protocol: "none", endpoint: true });
    expect([en["catalog.overridePinned"], en["catalog.customEndpoint"]]).toEqual(["Same protocol (pinned)", "Custom endpoint"]);
  });

  test("the slot drawer checks the protocol the picked model is asked over", () => {
    const drawer = readFileSync(join(SRC, "views/models/SlotDrawer.svelte"), "utf8");
    expect(drawer).toContain("servesDecisions(pickedProtocol)");
    expect(drawer).not.toContain("servesDecisions(picked.protocol)");
    expect(drawer).toContain("servesGeneration(pickedProtocol)");
    expect(drawer).toContain('slot === "tts" && pickedModel && speechNotWired(pickedModel)');
  });
});

describe("a media job is named, never shown raw", () => {
  test("every stored task kind has a label in both languages", () => {
    const labels = readFileSync(join(SRC, "views/labels.ts"), "utf8");
    for (const kind of ["background", "sandbox_job", "scheduled_job", "media_job"]) {
      expect(labels).toContain('case "' + kind + '": return t("task.kind.' + kind + '")');
      expect(zh["task.kind." + kind]).toBeTruthy();
      expect(en["task.kind." + kind]).toBeTruthy();
    }
    expect([zh["task.kind.media_job"], en["task.kind.media_job"]]).toEqual(["媒体生成", "Media generation"]);
  });
});

describe("the console stays free of raw HTML", () => {
  test("no {@html} and no HTML string written into the page anywhere under web-admin/src", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(svelte|ts|html)$/.test(entry.name)) files.push(path);
      }
    };
    walk(SRC);
    expect(files.length).toBeGreaterThan(150);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text.includes("{@html"), file).toBe(false);
      expect(/\.(?:innerHTML|outerHTML)\b|insertAdjacentHTML/.test(text), file).toBe(false);
    }
  });
});

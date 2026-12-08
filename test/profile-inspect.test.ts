import { describe, expect, test } from "bun:test";
import type { ChannelUserProfile } from "../src/channels/types";
import { inspectUserProfile, parseAssessment, ProfileInspector, UNSUPPORTED_REASON } from "../src/features/profile-inspect";
import { VerificationService } from "../src/features/verify";
import { VerifyPool } from "../src/features/verify-pool";
import type { LlmGenerateParams } from "../src/llm/types";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import {
  FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, PLATFORM, silentLog, toolCtx,
} from "./helpers";

/** A tiny but well-formed PNG signature followed by filler bytes. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const PNG_BASE64 = Buffer.from(PNG).toString("base64");
const SPAMMER = "777";

function spamProfile(over: Partial<ChannelUserProfile> = {}): { profile: ChannelUserProfile; loads: number[] } {
  const loads: number[] = [];
  return {
    loads,
    profile: {
      userId: SPAMMER,
      displayName: "福利姬",
      username: "free_gift_bot",
      bio: "点我头像加群领福利 t.me/xxx",
      avatar: {
        mime: "image/png",
        size: PNG.byteLength,
        load: async () => {
          loads.push(Date.now());
          return PNG;
        },
      },
      ...over,
    },
  };
}

const answer = (json: Record<string, unknown>) => () => ({ text: JSON.stringify(json) });
const SPAM_ANSWER = { spam: true, confidence: 0.95, signals: ["头像文字「点我加群」", "简介含引流链接"], summary: "典型引流广告号" };

function imagesOf(call: LlmGenerateParams): Array<{ mimeType: string; base64: string }> {
  return call.messages.flatMap((m) =>
    m.role === "user" && typeof m.content !== "string" ? m.content.filter((p) => p.type === "image") as Array<{ mimeType: string; base64: string }> : [],
  );
}

describe("inspectUserProfile", () => {
  test("reports channels without profile lookup as unsupported", async () => {
    const llm = new FakeLlm(answer(SPAM_ANSWER));
    expect(await inspectUserProfile({ llm }, {}, "1")).toEqual({ supported: false, reason: UNSUPPORTED_REASON });
    expect(await inspectUserProfile({ llm }, { directory: {} }, "1")).toEqual({ supported: false, reason: UNSUPPORTED_REASON });
    expect(llm.calls).toHaveLength(0);
  });

  test("an unknown user is found: false", async () => {
    const llm = new FakeLlm(answer(SPAM_ANSWER));
    const result = await inspectUserProfile({ llm }, { directory: { getUserProfile: async () => null } }, "1");
    expect(result).toEqual({ supported: true, found: false });
    expect(llm.calls).toHaveLength(0);
  });

  test("loads the avatar in memory and sends it as a multimodal image to the guard slot", async () => {
    const llm = new FakeLlm(answer(SPAM_ANSWER));
    const { profile, loads } = spamProfile();
    const result = await inspectUserProfile(
      { llm, slotAvailable: () => true, slotSupportsVision: () => true },
      { directory: { getUserProfile: async () => profile } },
      SPAMMER,
    );
    expect(loads).toHaveLength(1);
    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0]!;
    expect(call.slot).toBe("guard");
    expect(call.jsonMode).toBe(true);
    expect(imagesOf(call)).toEqual([{ type: "image", mimeType: "image/png", base64: PNG_BASE64 } as never]);
    const text = JSON.stringify(call.messages);
    expect(text).toContain("福利姬");
    expect(text).toContain("t.me/xxx");
    expect(result).toEqual({
      supported: true,
      found: true,
      profile: { userId: SPAMMER, displayName: "福利姬", username: "free_gift_bot", bio: "点我头像加群领福利 t.me/xxx", hasAvatar: true },
      assessment: SPAM_ANSWER,
      avatarInspected: true,
      notes: [],
    });
  });

  test("falls back to the chat slot and skips the image for a model without vision", async () => {
    const llm = new FakeLlm(answer({ spam: false, confidence: 0.2, signals: [], summary: "普通用户" }));
    const { profile, loads } = spamProfile();
    const result = await inspectUserProfile(
      { llm, slotAvailable: (slot) => slot === "chat", slotSupportsVision: () => false },
      { directory: { getUserProfile: async () => profile } },
      SPAMMER,
    );
    expect(llm.calls[0]!.slot).toBe("chat");
    expect(imagesOf(llm.calls[0]!)).toHaveLength(0);
    expect(loads).toHaveLength(0);
    expect(result).toMatchObject({ found: true, avatarInspected: false, notes: ["model_without_vision"], assessment: { spam: false } });
  });

  test("fail-safe: no model, a failing model, invalid JSON and broken avatars give assessment null", async () => {
    const { profile } = spamProfile();
    const port = { directory: { getUserProfile: async () => profile } };
    const none = await inspectUserProfile({ llm: new FakeLlm(answer(SPAM_ANSWER)), slotAvailable: () => false }, port, SPAMMER);
    expect(none).toMatchObject({ found: true, assessment: null, notes: ["no_model_configured"] });

    const failing = new FakeLlm(() => { throw new Error("upstream 500 https://secret.example/?token=abc"); });
    const failed = await inspectUserProfile({ llm: failing }, port, SPAMMER);
    expect(failed).toMatchObject({ found: true, assessment: null, notes: ["model_failed"] });
    expect(JSON.stringify(failed)).not.toContain("secret.example");

    const prose = await inspectUserProfile({ llm: new FakeLlm(() => ({ text: "看起来像广告" })) }, port, SPAMMER);
    expect(prose).toMatchObject({ found: true, assessment: null, notes: ["invalid_model_answer"] });

    const broken = spamProfile({
      avatar: { mime: "image/png", load: async () => { throw new Error("GET https://api.example/file/bot123:SECRET/photo.jpg failed"); } },
    });
    const llm = new FakeLlm(answer(SPAM_ANSWER));
    const result = await inspectUserProfile({ llm }, { directory: { getUserProfile: async () => broken.profile } }, SPAMMER);
    expect(result).toMatchObject({ avatarInspected: false, notes: ["avatar_download_failed"], assessment: { spam: true } });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(imagesOf(llm.calls[0]!)).toHaveLength(0);

    const notImage = spamProfile({ avatar: { mime: "image/png", load: async () => new TextEncoder().encode("<html>") } });
    expect(await inspectUserProfile({ llm }, { directory: { getUserProfile: async () => notImage.profile } }, SPAMMER))
      .toMatchObject({ notes: ["avatar_unsupported_format"] });

    const huge = spamProfile({ avatar: { mime: "image/png", size: 5 * 1024 * 1024, load: async () => PNG } });
    expect(await inspectUserProfile({ llm }, { directory: { getUserProfile: async () => huge.profile } }, SPAMMER))
      .toMatchObject({ notes: ["avatar_too_large"] });

    const lookupFails = await inspectUserProfile({ llm }, { directory: { getUserProfile: async () => { throw new Error("boom"); } } }, SPAMMER);
    expect(lookupFails).toEqual({ supported: true, found: false, error: "profile_lookup_failed" });
  });

  test("parseAssessment clamps and validates", () => {
    expect(parseAssessment('```json\n{"spam":true,"confidence":1.7,"signals":["a",3,""],"summary":"x"}\n```'))
      .toEqual({ spam: true, confidence: 1, signals: ["a"], summary: "x" });
    expect(parseAssessment('{"spam":"yes","confidence":0.9}')).toBeNull();
    expect(parseAssessment('{"spam":true,"confidence":"abc"}')).toBeNull();
    expect(parseAssessment("nothing")).toBeNull();
  });
});

describe("mod_inspect_user", () => {
  function setup(llmAnswer = SPAM_ANSWER) {
    const repos = freshRepos();
    const fake = new FakeChannel();
    fake.profiles.set(SPAMMER, spamProfile().profile);
    const { port } = makePort(repos, fake);
    const llm = new FakeLlm(answer(llmAnswer));
    const services = makeServices(repos, port, { profiles: new ProfileInspector({ llm }) });
    const executor = createToolExecutor(silentLog);
    const run = async (ctx: ToolContext, args: Record<string, unknown> = {}) =>
      executor.execute({ id: "c1", name: "mod_inspect_user", argumentsJson: JSON.stringify(args) }, ctx);
    return { fake, services, executor, llm, run };
  }

  test("is hidden from plain chat users and offered to moderators in groups", () => {
    const { services, executor } = setup();
    expect(executor.visibleNames(toolCtx(services, { callerId: "5", caps: ["chat"], scopeKey: GROUP_SCOPE }))).not.toContain("mod_inspect_user");
    expect(executor.visibleNames(toolCtx(services, { callerId: "5", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE }))).toContain("mod_inspect_user");
    // Not offered in a direct chat, nor without an inspector.
    expect(executor.visibleNames(toolCtx(services, { callerId: "5", caps: ["chat", "mod"], scopeKey: `${INSTANCE}:dm:5` }))).not.toContain("mod_inspect_user");
    const bare = { ...services, profiles: undefined };
    expect(executor.visibleNames(toolCtx(bare, { callerId: "5", caps: ["chat", "mod"], scopeKey: GROUP_SCOPE }))).not.toContain("mod_inspect_user");
  });

  test("refuses a plain chat user even when the model calls it", async () => {
    const { services, run, fake } = setup();
    const out = await run(toolCtx(services, { callerId: "5", caps: ["chat"], scopeKey: GROUP_SCOPE }), { user_id: SPAMMER });
    expect(out.isError).toBe(true);
    expect(fake.callsOf("getUserProfile")).toHaveLength(0);
  });

  test("inspects an explicit user_id", async () => {
    const { services, run, fake, llm } = setup();
    const out = await run(toolCtx(services, { callerId: "5", caps: ["mod"], scopeKey: GROUP_SCOPE }), { user_id: SPAMMER });
    expect(out.isError).toBe(false);
    expect(fake.callsOf("getUserProfile").map((c) => c.args)).toEqual([[SPAMMER]]);
    expect(imagesOf(llm.calls[0]!)).toHaveLength(1);
    expect(JSON.parse(out.content)).toMatchObject({
      userId: SPAMMER,
      displayName: "福利姬",
      username: "free_gift_bot",
      hasAvatar: true,
      spam: true,
      confidence: 0.95,
      signals: SPAM_ANSWER.signals,
      summary: "典型引流广告号",
    });
  });

  test("defaults to the replied-to sender from the trusted turn context", async () => {
    const { services, run, fake } = setup();
    const base = toolCtx(services, { callerId: "5", caps: ["mod"], scopeKey: GROUP_SCOPE });
    const out = await run({ ...base, turn: { replyToUserId: SPAMMER } });
    expect(out.isError).toBe(false);
    expect(fake.callsOf("getUserProfile").map((c) => c.args)).toEqual([[SPAMMER]]);
    expect(JSON.parse(out.content)).toMatchObject({ userId: SPAMMER, spam: true });

    const missing = await run(base);
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain("user_id");
  });
});

describe("join visual anti-spam", () => {
  const chat = { instanceId: INSTANCE, chatId: GROUP_ID, title: "测试群" };
  const newcomer = { id: SPAMMER, name: "福利姬" };

  function setup(opts: { profileCheck?: boolean; llm?: FakeLlm } = {}) {
    const repos = freshRepos();
    repos.settings.ensureChat({ instanceId: INSTANCE, platform: PLATFORM, chatId: GROUP_ID, chatType: "group", title: "测试群" });
    if (opts.profileCheck !== undefined) repos.settings.updateChatConfig(GROUP_SCOPE, { profileCheckEnabled: opts.profileCheck });
    const fake = new FakeChannel();
    fake.profiles.set(SPAMMER, spamProfile().profile);
    const { port } = makePort(repos, fake);
    const pool = new VerifyPool(new FakeLlm(() => ({ text: "" })), () => "s", silentLog);
    pool.stop();
    const llm = opts.llm ?? new FakeLlm(answer(SPAM_ANSWER));
    const svc = new VerificationService(repos, port, pool, silentLog, new ProfileInspector({ llm }));
    return { repos, fake, svc, llm };
  }

  test("profileCheckEnabled defaults to false and is stored in the verification config", () => {
    const { repos } = setup();
    expect(repos.settings.getChat(GROUP_SCOPE)?.profileCheckEnabled).toBe(false);
    repos.settings.updateChatConfig(GROUP_SCOPE, { profileCheckEnabled: true });
    expect(repos.settings.getChat(GROUP_SCOPE)).toMatchObject({ profileCheckEnabled: true, verifyEnabled: true });
    repos.settings.updateChatConfig(GROUP_SCOPE, { verifyTimeoutSec: 60 });
    expect(repos.settings.getChat(GROUP_SCOPE)?.profileCheckEnabled).toBe(true);
  });

  test("a high-confidence ad account is kicked on a direct join without a quiz", async () => {
    const { repos, fake, svc, llm } = setup({ profileCheck: true });
    await svc.startMemberVerification(chat, newcomer);
    expect(imagesOf(llm.calls[0]!)).toHaveLength(1);
    expect(fake.callsOf("kick").map((c) => c.args)).toEqual([[GROUP_ID, SPAMMER]]);
    expect(fake.callsOf("send")).toHaveLength(0);
    expect(repos.verifications.get(GROUP_SCOPE, SPAMMER)).toBeNull();
  });

  test("a high-confidence ad account's join request is declined without a quiz", async () => {
    const { repos, fake, svc } = setup({ profileCheck: true });
    await svc.startJoinRequestVerification(chat, newcomer);
    expect(fake.callsOf("declineJoinRequest").map((c) => c.args)).toEqual([[GROUP_ID, SPAMMER]]);
    expect(fake.callsOf("send")).toHaveLength(0);
    expect(repos.verifications.get(GROUP_SCOPE, SPAMMER)).toBeNull();
  });

  test("low confidence falls through to the normal quiz", async () => {
    const llm = new FakeLlm(answer({ spam: true, confidence: 0.4, signals: ["可疑"], summary: "不确定" }));
    const { repos, fake, svc } = setup({ profileCheck: true, llm });
    await svc.startMemberVerification(chat, newcomer);
    expect(fake.callsOf("kick")).toHaveLength(0);
    expect(fake.callsOf("mute")).toHaveLength(1);
    expect(fake.callsOf("send")).toHaveLength(1);
    expect(repos.verifications.get(GROUP_SCOPE, SPAMMER)).toMatchObject({ mode: "member" });

    await svc.startJoinRequestVerification(chat, { id: SPAMMER, name: "x" });
    expect(fake.callsOf("declineJoinRequest")).toHaveLength(0);
  });

  test("a failing model or a failing kick falls through to the normal quiz", async () => {
    const llm = new FakeLlm(() => { throw new Error("model down"); });
    const failing = setup({ profileCheck: true, llm });
    await failing.svc.startMemberVerification(chat, newcomer);
    expect(failing.fake.callsOf("kick")).toHaveLength(0);
    expect(failing.fake.callsOf("send")).toHaveLength(1);
    expect(failing.repos.verifications.get(GROUP_SCOPE, SPAMMER)).toMatchObject({ mode: "member" });

    const kickFails = setup({ profileCheck: true });
    kickFails.fake.handlers.kick = () => { throw new Error("not enough rights"); };
    await kickFails.svc.startMemberVerification(chat, newcomer);
    expect(kickFails.fake.callsOf("send")).toHaveLength(1);
    expect(kickFails.repos.verifications.get(GROUP_SCOPE, SPAMMER)).toMatchObject({ mode: "member" });
  });

  test("with profileCheckEnabled off (default) the profile is never looked up", async () => {
    const { fake, svc, llm } = setup();
    await svc.startMemberVerification(chat, newcomer);
    await svc.startJoinRequestVerification(chat, { id: "888", name: "y" });
    expect(fake.callsOf("getUserProfile")).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
    expect(fake.callsOf("send")).toHaveLength(2);
  });

  test("the profile check also runs when the quiz itself is off", async () => {
    const { repos, fake, svc } = setup({ profileCheck: true });
    repos.settings.updateChatConfig(GROUP_SCOPE, { verifyEnabled: false });
    await svc.startMemberVerification(chat, newcomer);
    expect(fake.callsOf("mute")).toHaveLength(0);
    expect(fake.callsOf("kick")).toHaveLength(1);
    expect(fake.callsOf("send")).toHaveLength(0);
  });
});

import { describe, expect, test } from "bun:test";
import { turnQueueKey } from "../src/agent/conversation";
import { TurnTranscript } from "../src/agent/transcript";
import { scopeForChat } from "../src/scope";
import { freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE } from "./helpers";

const lane = turnQueueKey(scopeForChat(INSTANCE, GROUP_ID, "group"), "7");
const MALFORMED = "[malformed tool arguments omitted]";

function record(argumentsJson: string, scrub: (text: string) => string) {
  const repos = freshRepos();
  const transcript = new TurnTranscript({ repo: repos.sessionEvents, scrub }, { scopeKey: GROUP_SCOPE, laneKey: lane, callerId: "7" });
  transcript.tool({ id: "call-1", name: "secret_probe", argumentsJson }, { content: "ok", isError: false });
  return repos.sessionEvents.laneTurns(lane)[0]!.events;
}

describe("v0.6.34 transcript argument redaction", () => {
  test.each([
    ["quote", String.raw`{"x":"secret\"foo",}`, 'secret"foo', String.raw`secret\"foo`],
    ["backslash", String.raw`{"x":"a\\b\\secret",`, String.raw`a\b\secret`, String.raw`a\\b\\secret`],
    ["unicode", String.raw`{"x":"\u0073ecret",`, "secret", String.raw`\u0073ecret`],
  ])("omits malformed JSON with escaped %s secrets", (_name, argumentsJson, secret, leakedText) => {
    const events = record(argumentsJson, (text) => text.replaceAll(secret, "[redacted]"));
    const toolCall = events.find((event) => event.kind === "tool_call")!;

    expect(toolCall.content).toBe(MALFORMED);
    expect(toolCall.content).not.toContain(secret);
    expect(toolCall.content).not.toContain(leakedText);
  });

  test("scrubs nested string values and object keys while preserving valid structure", () => {
    const secret = 'pa"ss\\word-9f';
    const argumentsJson = JSON.stringify({
      [secret]: { keep: "value", [secret]: [secret, { count: 2 }] },
      unchanged: true,
    });
    const events = record(argumentsJson, (text) => text.replaceAll(secret, "[redacted]"));

    expect(events.find((event) => event.kind === "tool_call")!.content).toBe(JSON.stringify({
      "[redacted]": { keep: "value", "[redacted]": ["[redacted]", { count: 2 }] },
      unchanged: true,
    }));
  });

  test("empty and whitespace arguments remain empty transcript content", () => {
    const repos = freshRepos();
    const transcript = new TurnTranscript({ repo: repos.sessionEvents, scrub: (text) => text }, { scopeKey: GROUP_SCOPE, laneKey: lane, callerId: "7" });
    transcript.tool({ id: "empty", name: "secret_probe", argumentsJson: "" }, { content: "ok", isError: false });
    transcript.tool({ id: "spaces", name: "secret_probe", argumentsJson: " \t\n" }, { content: "ok", isError: false });

    expect(repos.sessionEvents.laneTurns(lane)[0]!.events.filter((event) => event.kind === "tool_call").map((event) => event.content)).toEqual(["", " \t\n"]);
  });
});

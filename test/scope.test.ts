import { describe, expect, test } from "bun:test";
import {
  ADMIN_ACTOR, chatTypeForScope, globalSubjectId, instanceIdOfScope, isChatType, isValidInstanceId, isValidRawId, isValidScopeKey, makeScope,
  parseCapabilities, parseScopeKey, scopeForChat, scopeFromKey, scopeKeyOf, scopeTypeForChat, scopeTypeOf,
} from "../src/scope";

describe("scope keys", () => {
  test("a conversation key is <instanceId>:<chat|channel|dm>:<chatId>", () => {
    expect(scopeKeyOf("main", "chat", "-100123")).toBe("main:chat:-100123");
    expect(scopeKeyOf("tg-work", "channel", "-100555")).toBe("tg-work:channel:-100555");
    expect(scopeKeyOf("discord_1", "dm", "1234567890123456789")).toBe("discord_1:dm:1234567890123456789");
    expect(makeScope("main", "dm", "42")).toEqual({ key: "main:dm:42", type: "dm", instanceId: "main", chatId: "42" });
    // Platform ids are opaque strings: room ids, snowflakes and handles all fit.
    for (const chatId of ["!room=id.example", "C024BE91L", "oc_5ad11d72b830411d", "user@host", "a+b_c.d-e"]) {
      const key = scopeKeyOf("main", "chat", chatId);
      expect(parseScopeKey(key)).toEqual({ key, type: "chat", instanceId: "main", chatId });
    }
  });

  test("the same chat id on two instances is two scopes", () => {
    expect(scopeKeyOf("main", "chat", "-1001")).not.toBe(scopeKeyOf("second", "chat", "-1001"));
    expect(instanceIdOfScope("second:chat:-1001")).toBe("second");
    expect(instanceIdOfScope("global")).toBeNull();
    expect(instanceIdOfScope("chat:-1001")).toBeNull();
  });

  test("malformed parts are rejected when building and when parsing", () => {
    for (const instanceId of ["", "M", "Main", "1main", "a", "has space", "a:b", "x".repeat(33), "global", "chat", "channel", "dm", "system"]) {
      expect(isValidInstanceId(instanceId), instanceId).toBe(false);
      expect(() => makeScope(instanceId, "chat", "1")).toThrow("invalid channel instance id");
    }
    for (const instanceId of ["main", "tg", "tg-work", "discord_2", "a1", "x".repeat(32)]) expect(isValidInstanceId(instanceId), instanceId).toBe(true);
    for (const chatId of ["", " ", "a b", "a:b", "a\nb", "a/b", "a'b", "一", "x".repeat(129)]) {
      expect(isValidRawId(chatId), chatId).toBe(false);
      expect(() => makeScope("main", "chat", chatId)).toThrow("invalid chat id");
    }
    expect(isValidRawId("x".repeat(128))).toBe(true);
    expect(() => makeScope("main", "global" as never, "1")).toThrow("invalid scope type");
    for (const key of [
      "", "chat:-100123", "dm:42", "channel:-100", "main:chat", "main:chat:", "main:group:1", "main:chat:1:2", "Main:chat:1", "global:chat:1",
      "dm:dm:1", "system:dm:1", "main:chat:a b", " main:chat:1", "main:chat:1\n", "main:global:1", "tg:42", "discord:chat:c/1",
    ]) {
      expect(parseScopeKey(key), JSON.stringify(key)).toBeNull();
      expect(isValidScopeKey(key), JSON.stringify(key)).toBe(false);
    }
  });

  test("global is the only key without a conversation", () => {
    expect(isValidScopeKey("global")).toBe(true);
    expect(scopeTypeOf("global")).toBe("global");
    expect(parseScopeKey("global")).toBeNull();
    expect(() => scopeFromKey("global")).toThrow("not a conversation scope");
    expect(() => scopeTypeOf("nonsense")).toThrow("invalid scope key");
    expect(scopeTypeOf("main:dm:1")).toBe("dm");
    expect(scopeFromKey("main:channel:-100")).toEqual({ key: "main:channel:-100", type: "channel", instanceId: "main", chatId: "-100" });
  });

  test("chat kinds map to scope types and back", () => {
    expect((["private", "group", "channel"] as const).map(scopeTypeForChat)).toEqual(["dm", "chat", "channel"]);
    expect((["dm", "chat", "channel"] as const).map(chatTypeForScope)).toEqual(["private", "group", "channel"]);
    expect(scopeForChat("main", "7", "private").key).toBe("main:dm:7");
    expect(scopeForChat("main", "-1001", "group").key).toBe("main:chat:-1001");
    expect(scopeForChat("main", "-1002", "channel").key).toBe("main:channel:-1002");
    expect(isChatType("group")).toBe(true);
    expect(isChatType("supergroup")).toBe(false);
  });

  test("global ACL subjects name their instance; the console actor can never be a user id", () => {
    expect(globalSubjectId("main", "42")).toBe("main:42");
    expect(globalSubjectId("main", "42")).not.toBe(globalSubjectId("second", "42"));
    expect(isValidRawId(ADMIN_ACTOR)).toBe(false);
    expect(isValidRawId(globalSubjectId("main", "42"))).toBe(false);
  });

  test("stored capabilities never include system", () => {
    expect(parseCapabilities('["chat","mod","system","root",1]')).toEqual(["chat", "mod"]);
    expect(parseCapabilities('{"chat":true}')).toEqual([]);
    expect(parseCapabilities("not json")).toEqual([]);
  });
});

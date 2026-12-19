import { afterAll, describe, expect, test } from "bun:test";
import { AdminCache, AuthService, OwnerDirectory } from "../src/auth";
import { render } from "../src/i18n";
import { ReadOnlyHttpClient } from "../src/connectors";
import type { Repos } from "../src/db/repo";
import type { NewJob, ScheduledJob } from "../src/db/repo/jobs";
import { ActionTokenStore } from "../src/format/action-tokens";
import { createKernel, PluginManager } from "../src/kernel";
import type { LlmGenerateParams } from "../src/llm/types";
import { PlaybookRegistry, PlaybookRunner } from "../src/playbooks";
import { GithubWatchParams, GithubWatchState, GITHUB_SECURITY_WATCH_ID } from "./fixtures/plugins/github-watch/template";
import { HttpJsonWatchState, HTTP_JSON_WATCH_ID } from "./fixtures/plugins/http-json-watch/template";
import { watchDefinitions, watchManager } from "./watch-fixture";
import { JobScheduler } from "../src/scheduler/jobs";
import { TaskTracker } from "../src/util/tasks";
import { JobPermanentError, JobRunner } from "../src/scheduler/job-runner";
import { type Capability, scopeFromKey } from "../src/scope";
import { SecretsVault } from "../src/secrets";
import { createToolExecutor } from "../src/tools";
import type { ToolContext } from "../src/tools/types";
import { isPublicIp } from "../src/web/ssrf";
import {
  type FakeChannel, FakeLlm, freshRepos, GROUP_ID, GROUP_SCOPE, INSTANCE, makePort, makeServices, OWNER_DM, OWNER_ID, PLATFORM, RepoJobs, silentLog, TEST_KEY, toolCtx,
} from "./helpers";

const allowLocal = (ip: string) => ip === "127.0.0.1" || isPublicIp(ip);
const GH_TOKEN = "ghp_playbookTestToken0123456789";
const GHSA = "GHSA-jf85-cpcp-j695";
const CVE = "CVE-2019-10744";
const DAY = 86_400_000;
const T0 = Date.parse("2026-12-07T01:00:00Z"); // 09:00 Asia/Taipei
const CHAT = { instanceId: INSTANCE, platform: PLATFORM };

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string>) } });

// ---- mock GitHub / OSV / NVD / KEV --------------------------------------------------

interface MockRepo {
  name: string;
  owner?: string;
  stars: number;
  archived?: boolean;
  fork?: boolean;
}

type Listing = unknown[] | number;

const mock = {
  repos: [] as MockRepo[],
  perPage: 100,
  reposStatus: 0,
  limited: false,
  truncateNotes: false,
  notifications: [] as unknown[],
  issues: {} as Record<string, unknown[]>,
  dependabot: {} as Record<string, Listing>,
  codeScanning: {} as Record<string, Listing>,
  secretScanning: {} as Record<string, Listing>,
  files: {} as Record<string, string>,
  releases: [] as unknown[],
  requests: [] as Array<{ path: string; auth: string | null }>,
};

function resetMock() {
  Object.assign(mock, {
    repos: [],
    perPage: 100,
    reposStatus: 0,
    limited: false,
    truncateNotes: false,
    notifications: [],
    issues: {},
    dependabot: {},
    codeScanning: {},
    secretScanning: {},
    files: {},
    releases: [],
    requests: [],
  });
}

const listing = (value: Listing | undefined, fallback: Listing) => {
  const v = value ?? fallback;
  if (typeof v === "number") return json({ message: v === 404 ? "no analysis found" : "Resource not accessible by personal access token" }, { status: v });
  return json(v);
};

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    mock.requests.push({ path: `${path}${url.search}`, auth: req.headers.get("authorization") });
    if (path === "/user/repos" || path === "/users/DejavuMoe/repos") {
      if (mock.reposStatus) return json({ message: "Bad credentials" }, { status: mock.reposStatus });
      const page = Number(url.searchParams.get("page") ?? 1);
      const slice = mock.repos.slice((page - 1) * mock.perPage, page * mock.perPage).map((r) => {
        const owner = r.owner ?? "DejavuMoe";
        return {
          full_name: `${owner}/${r.name}`,
          name: r.name,
          owner: { login: owner },
          stargazers_count: r.stars,
          archived: r.archived ?? false,
          fork: r.fork ?? false,
          private: false,
          default_branch: "main",
          html_url: `https://github.com/${owner}/${r.name}`,
        };
      });
      const headers: Record<string, string> = {};
      if (page * mock.perPage < mock.repos.length) {
        const next = new URL(url);
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${next.toString()}>; rel="next"`;
      }
      return json(slice, { headers });
    }
    if (path === "/notifications") {
      const page = Number(url.searchParams.get("page") ?? 1);
      const end = page * 50;
      url.searchParams.set("page", String(mock.truncateNotes ? 2 : page + 1));
      const more = mock.truncateNotes || end < mock.notifications.length;
      return json(mock.notifications.slice(end - 50, end), { headers: more ? { link: `<${url}>; rel="next"` } : {} });
    }
    const repoMatch = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path);
    if (repoMatch) {
      const [, repo, rest] = repoMatch as unknown as [string, string, string];
      if (mock.limited) return json({ message: "Too many requests" }, { status: 403, headers: { "Retry-After": "60" } });
      if (rest === "issues") return json(mock.issues[repo] ?? []);
      if (rest === "dependabot/alerts") return listing(mock.dependabot[repo], []);
      if (rest === "code-scanning/alerts") return listing(mock.codeScanning[repo], []);
      if (rest === "secret-scanning/alerts") return listing(mock.secretScanning[repo], []);
      if (rest.startsWith("contents/")) {
        const file = mock.files[`${repo}:${decodeURIComponent(rest.slice(9))}`];
        if (file === undefined) return json({ message: "Not Found" }, { status: 404 });
        return json({ type: "file", encoding: "base64", content: Buffer.from(file).toString("base64"), path: rest.slice(9), sha: "abc123", size: file.length });
      }
    }
    if (path === `/advisories/${GHSA.toLowerCase().replace(/^ghsa/, "GHSA")}`) {
      return json({
        ghsa_id: GHSA,
        cve_id: CVE,
        summary: "Prototype Pollution in lodash",
        severity: "high",
        html_url: `https://github.com/advisories/${GHSA}`,
        vulnerabilities: [{ package: { ecosystem: "npm", name: "lodash" }, vulnerable_version_range: "< 4.17.12", first_patched_version: "4.17.12" }],
      });
    }
    if (path.startsWith("/v1/vulns/")) return json({ id: GHSA, aliases: [CVE], summary: "Prototype Pollution in lodash (OSV)" });
    if (path === "/rest/json/cves/2.0") {
      return json({
        vulnerabilities: [
          { cve: { id: CVE, descriptions: [{ lang: "en", value: "lodash prototype pollution" }], metrics: { cvssMetricV31: [{ cvssData: { baseScore: 9.1, baseSeverity: "CRITICAL" } }] } } },
        ],
      });
    }
    if (path === "/kev.json") return json({ vulnerabilities: [] });
    if (path === "/api/releases") {
      if (req.headers.get("x-api-key") !== null && req.headers.get("x-api-key") !== "rel-token-abcdef") return json({ message: "denied" }, { status: 401 });
      return json({ data: { releases: mock.releases } });
    }
    return json({ message: "Not Found" }, { status: 404 });
  },
});
const BASE = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

// ---- fixtures -----------------------------------------------------------------------

const dependabotAlert = (number: number) => ({
  number,
  state: "open",
  html_url: `https://github.com/DejavuMoe/alpha/security/dependabot/${number}`,
  created_at: "2026-12-06T10:00:00Z",
  updated_at: "2026-12-06T10:00:00Z",
  security_advisory: { ghsa_id: GHSA, cve_id: CVE, summary: "Prototype Pollution in lodash", severity: "high" },
  security_vulnerability: {
    severity: "high",
    vulnerable_version_range: "< 4.17.12",
    first_patched_version: { identifier: "4.17.12" },
    package: { name: "lodash", ecosystem: "npm" },
  },
  dependency: { package: { name: "lodash", ecosystem: "npm" }, manifest_path: "package.json", scope: "runtime" },
});

const issue = (number: number, state: "open" | "closed", title: string) => ({
  number,
  title,
  state,
  html_url: `https://github.com/DejavuMoe/alpha/issues/${number}`,
  user: { login: "someone" },
  labels: [],
  created_at: "2026-12-06T12:00:00Z",
  updated_at: "2026-12-06T12:00:00Z",
  closed_at: state === "closed" ? "2026-12-07T12:00:00Z" : null,
});

const ASSESSMENT_REPLY = [
  "核查完毕。",
  "```json",
  JSON.stringify({
    assessments: [
      {
        id: "dependabot:DejavuMoe/alpha#1",
        assessment: "confirmed_affected",
        facts: ["package.json 直接依赖 lodash 4.17.11，落在受影响范围 < 4.17.12"],
        pending: ["需确认运行时是否把不可信输入传给 _.merge"],
        rationale: "锁定版本低于修复版本",
      },
    ],
  }),
  "```",
].join("\n");

/** First call: inspect the manifest and the advisory; second call: the structured verdict. */
function analysisLlm() {
  return new FakeLlm((_params: LlmGenerateParams, call: number) =>
    call === 0
      ? {
          toolCalls: [
            { id: "t1", name: "gh_read_repo_file", argumentsJson: JSON.stringify({ repo: "DejavuMoe/alpha", path: "package.json" }) },
            { id: "t2", name: "advisory_lookup", argumentsJson: JSON.stringify({ id: GHSA }) },
          ],
        }
      : { text: ASSESSMENT_REPLY },
  );
}

interface World {
  repos: Repos;
  fake: FakeChannel;
  vault: SecretsVault;
  registry: PlaybookRegistry;
  actions: ActionTokenStore;
  reruns: string[];
  clock: { now: number };
  http: ReadOnlyHttpClient;
}

async function world(opts: { key?: Buffer | null } = {}): Promise<World> {
  const repos = freshRepos();
  const { fake } = makePort(repos);
  const vault = new SecretsVault(repos.secrets, opts.key === null ? {} : { key: opts.key ?? TEST_KEY });
  if (vault.configured) {
    vault.set({ name: "github_ro", kind: "github_pat_ro", value: GH_TOKEN, allowedConsumers: ["plugin:github-watch"] });
    vault.set({ name: "release_ro", kind: "http_bearer_ro", value: "rel-token-abcdef", allowedConsumers: ["plugin:http-json-watch"] });
  }
  const registry = new PlaybookRegistry();
  const http = new ReadOnlyHttpClient({ isAllowedIp: allowLocal });
  await watchManager(repos, registry, vault, http).startDefaults();
  return {
    repos,
    fake,
    vault,
    registry,
    actions: new ActionTokenStore(),
    reruns: [],
    clock: { now: T0 },
    http,
  };
}

function runnerFor(w: World, llm: FakeLlm, vault: SecretsVault = w.vault) {
  const { port } = makePort(w.repos, w.fake);
  return new PlaybookRunner({
    registry: w.registry,
    taskStates: w.repos.taskStates,
    port,
    llm,
    http: w.http,
    vault,
    actions: w.actions,
    jobs: {
      runNow: (id) => {
        w.reruns.push(id);
        return true;
      },
    },
    timeZone: "Asia/Taipei",
    owners: new OwnerDirectory(w.repos.owners),
    chats: w.repos.settings,
    log: silentLog,
    now: () => w.clock.now,
  });
}

function playbookJob(w: World, playbookId: string, params: Record<string, unknown>, over: Partial<NewJob> = {}): ScheduledJob {
  w.repos.settings.ensureChat({ ...CHAT, chatId: OWNER_ID, chatType: "private", title: "主人" });
  return w.repos.jobs.create({
    title: "巡检",
    scopeKey: OWNER_DM,
    jobKind: "playbook",
    playbookId,
    cronExpr: "0 9 * * *",
    runAt: null,
    instructionPrompt: "",
    allowedTools: [],
    params,
    createdBy: OWNER_ID,
    ...over,
  });
}

const ghParams = (extra: Record<string, unknown> = {}) => ({
  owner: "DejavuMoe",
  secretName: "github_ro",
  excludeRepos: ["xjetry/weir", "dejavumoe/private-notes"],
  timeZone: "Asia/Taipei",
  apiBase: BASE,
  osvApiBase: BASE,
  nvdApiBase: BASE,
  kevUrl: `${BASE}/kev.json`,
  maxAnalysisIterations: 12,
  ...extra,
});

const sentTexts = (fake: FakeChannel) => fake.sent.map((m) => m.text);

function primeGithub() {
  resetMock();
  mock.perPage = 4;
  mock.repos = [
    { name: "alpha", stars: 10 },
    { name: "beta", stars: 5 },
    { name: "gamma", stars: 0 },
    { name: "private-notes", stars: 7 },
    { name: "weir", owner: "xjetry", stars: 99 },
    { name: "old", stars: 3, archived: true },
    { name: "forked", stars: 1, fork: true },
  ];
  mock.notifications = [
    { id: "1", reason: "mention", unread: true, updated_at: "2026-12-06T12:00:00Z", subject: { title: "Ping on alpha", type: "Issue", url: null }, repository: { full_name: "DejavuMoe/alpha" } },
    { id: "2", reason: "mention", unread: true, updated_at: "2026-12-06T12:00:00Z", subject: { title: "WEIR-SECRET-TITLE", type: "Issue", url: null }, repository: { full_name: "xjetry/weir" } },
  ];
  mock.issues = { "DejavuMoe/alpha": [issue(5, "open", "Crash on start")] };
  mock.dependabot = { "DejavuMoe/alpha": [dependabotAlert(1)] };
  mock.codeScanning = { "DejavuMoe/beta": [] };
  mock.secretScanning = {};
  mock.files = { "DejavuMoe/alpha:package.json": JSON.stringify({ name: "alpha", dependencies: { lodash: "4.17.11" } }) };
}

// ---- github-security-watch ----------------------------------------------------------

describe("github-security-watch", () => {
  test("first and second run: pagination, exclusions, star table, coverage gaps, analysis and dedup", async () => {
    primeGithub();
    const w = await world();
    const llm = analysisLlm();
    const runner = runnerFor(w, llm);
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());

    const first = await runner.run(job);
    expect(first.status).toBe("success");

    // Full pagination; excluded, archived and forked repositories are never queried.
    const paths = mock.requests.map((r) => r.path);
    expect(paths.filter((p) => p.startsWith("/user/repos"))).toHaveLength(2);
    expect(paths.some((p) => p.includes("page=2"))).toBe(true);
    expect(paths.some((p) => /\/repos\/(xjetry\/weir|DejavuMoe\/private-notes|DejavuMoe\/old|DejavuMoe\/forked)\//.test(p))).toBe(false);
    expect(mock.requests.filter((r) => !r.path.startsWith("/v1/") && !r.path.startsWith("/rest/") && r.path !== "/kev.json").every((r) => r.auth === `Bearer ${GH_TOKEN}`)).toBe(true);

    const text = sentTexts(w.fake).join("\n");
    expect(text).not.toContain(GH_TOKEN);
    expect(text).not.toContain("xjetry/weir");
    expect(text).not.toContain("WEIR-SECRET-TITLE");
    expect(text).not.toContain("private-notes");
    expect(text).not.toContain("DejavuMoe/old");
    // Every tracked repository has a row, zero-star ones included, then the total (rendered as an aligned <pre> table).
    expect(text).toContain("<pre>");
    for (const repo of ["DejavuMoe/alpha", "DejavuMoe/beta", "DejavuMoe/gamma"]) expect(text).toContain(repo);
    expect(text).toMatch(/DejavuMoe\/gamma\s*\|\s*—\s*\|\s*0\s*\|\s*首次记录/);
    expect(text).toMatch(/合计\s*\|\s*—\s*\|\s*15\s*\|\s*首次记录/);
    expect(first.coverageGaps).toEqual([]);
    // Action items first: the open alert with its four-state verdict, the new issue, the notification.
    expect(text.indexOf("需要处理")).toBeLessThan(text.indexOf("Star 变化"));
    expect(text).toContain("研判：<b>已确认受影响</b>");
    expect(text).toContain("已确认事实");
    expect(text).toContain("待核实结论");
    expect(text).toContain("Crash on start");
    expect(text).toContain("未读通知 1 条");

    // The analysis loop used only the two read-only tools and saw the real manifest and advisory.
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[0]?.slot).toBe("planner");
    expect(llm.calls[0]?.tools?.map((t) => t.name).sort()).toEqual(["advisory_lookup", "gh_read_repo_file"]);
    const toolResults = (llm.calls[1]?.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(toolResults[0]).toContain("4.17.11");
    expect(toolResults[1]).toContain("Prototype Pollution");
    expect(toolResults[1]).toContain('"inCisaKev":false');
    expect(JSON.stringify(llm.calls.map((c) => c.messages))).not.toContain(GH_TOKEN);

    // Inline buttons under the report.
    expect(w.fake.sent[0]?.opts?.buttons?.[0]?.map((b) => b.text)).toEqual(["导出完整 Markdown", "立即重跑"]);

    // Committed state.
    const stored = w.repos.taskStates.getState(job.id)!;
    expect(stored).toMatchObject({ playbookId: GITHUB_SECURITY_WATCH_ID, schemaVersion: 1, lastSuccessfulRunAt: T0 });
    const state = GithubWatchState.parse(stored.state);
    expect(state.starTracking.repositories).toEqual({ "DejavuMoe/alpha": 10, "DejavuMoe/beta": 5, "DejavuMoe/gamma": 0 });
    expect(state.starTracking.totalStars).toBe(15);
    expect(state.coverageScope.excludedRepos).toEqual(["xjetry/weir", "dejavumoe/private-notes"]);
    expect(state.trackedItems["dependabot:DejavuMoe/alpha#1"]).toMatchObject({ status: "open", assessment: "confirmed_affected", severity: "high" });
    expect(state.trackedItems["issue:DejavuMoe/alpha#5"]).toMatchObject({ status: "open", kind: "issue" });
    expect(Object.keys(state.trackedItems).some((id) => id.includes("weir"))).toBe(false);
    const run1 = w.repos.taskStates.listRuns(job.id)[0]!;
    expect(run1.status).toBe("success");
    expect(run1.coverageGaps).toEqual([]);

    // ---- second run, one day later ----
    w.clock.now = T0 + DAY;
    w.fake.calls = [];
    mock.requests = [];
    mock.repos[0]!.stars = 12;
    mock.dependabot["DejavuMoe/alpha"] = [];
    mock.issues["DejavuMoe/alpha"] = [issue(5, "closed", "Crash on start")];
    mock.notifications = [];
    const second = await runner.run(job);
    expect(second.status).toBe("success");
    // Incremental window starts at the last successful run.
    expect(mock.requests.some((r) => r.path.startsWith("/repos/DejavuMoe/alpha/issues") && r.path.includes(encodeURIComponent(new Date(T0).toISOString())))).toBe(true);
    expect(llm.calls).toHaveLength(2); // nothing new or unresolved: no LLM loop

    const text2 = sentTexts(w.fake).join("\n");
    expect(text2).toContain("需要处理（0）");
    expect(text2).toMatch(/DejavuMoe\/alpha\s*\|\s*10\s*\|\s*12\s*\|\s*\+2/);
    expect(text2).toMatch(/DejavuMoe\/beta\s*\|\s*5\s*\|\s*5\s*\|\s*0/);
    expect(text2).toMatch(/DejavuMoe\/gamma\s*\|\s*0\s*\|\s*0\s*\|\s*0/);
    expect(text2).toMatch(/合计\s*\|\s*15\s*\|\s*17\s*\|\s*\+2/);
    expect(text2).toContain("总 Star：15 → 17（+2）");
    expect(text2).toContain("安全告警已解决");
    expect(text2).not.toContain("安全研判");
    const state2 = GithubWatchState.parse(w.repos.taskStates.getState(job.id)!.state);
    expect(state2.trackedItems["dependabot:DejavuMoe/alpha#1"]?.status).toBe("resolved");
    expect(state2.trackedItems["issue:DejavuMoe/alpha#5"]?.status).toBe("resolved");

    // ---- third run: the resolved alert and closed issue are not reported again ----
    w.clock.now = T0 + 2 * DAY;
    w.fake.calls = [];
    const third = await runner.run(job);
    expect(third.status).toBe("success");
    const text3 = sentTexts(w.fake).join("\n");
    expect(text3).not.toContain("安全告警已解决");
    expect(text3).not.toContain("✅ 已关闭");
    expect(text3).not.toContain("Crash on start");
    expect(text3).toContain("所选检查范围内没有新动态");
  });

  test("25 repositories: public defaults, 75 denied endpoints, then mixed access", async () => {
    resetMock();
    mock.repos = Array.from({ length: 25 }, (_, i) => ({ name: `repo-${i}`, stars: i === 0 ? 545 : 0 }));
    const w = await world();
    using _db = w.repos.db;
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams({ secretName: undefined }));
    const runner = runnerFor(w, analysisLlm());
    const publicOnly = await runnerFor(w, analysisLlm(), new SecretsVault(w.repos.secrets, {})).run(job);
    expect(publicOnly).toMatchObject({ status: "success", coverageGaps: [] });
    expect(mock.requests).toHaveLength(26);
    expect(mock.requests.every((r) => !r.auth && (r.path.startsWith("/users/") || r.path.includes("/issues?")))).toBe(true);
    const baseline = w.repos.taskStates.getState(job.id)!;
    expect(GithubWatchState.parse(baseline.state).coverageScope).toMatchObject({ checkedAreas: ["repos", "stars", "issues-prs"] });

    w.vault.set({ name: "github_ro", kind: "github_pat", value: "github_pat_fixture_only", allowedConsumers: ["plugin:github-watch"] });
    for (const { name } of mock.repos) {
      const repo = "DejavuMoe/" + name;
      mock.dependabot[repo] = 403;
      mock.codeScanning[repo] = 404;
      mock.secretScanning[repo] = 403;
    }
    mock.requests = [];
    w.fake.calls = [];
    const partial = await runner.run({ ...job, params: ghParams() });
    expect(partial.status).toBe("failed");
    expect(partial.messageIds.length).toBeGreaterThan(0);
    expect(partial.summary).toContain("Star 545");
    expect(partial.summary).toContain("安全告警未检查");
    expect(partial.coverageGaps).toHaveLength(1);
    expect(partial.coverageGaps[0]!.coverage).toEqual([
      { check: "issues-prs", checked: 25, requested: 25 },
      ...["dependabot", "code-scanning", "secret-scanning"].map((check) => ({ check, checked: 0, requested: 25 })),
    ]);
    expect(mock.requests.filter((r) => r.path.includes("/alerts?"))).toHaveLength(75);
    expect(mock.requests.some((r) => r.path.startsWith("/notifications"))).toBe(false);
    expect(w.repos.taskStates.listRuns(job.id)[0]).toMatchObject({ status: "failed", coverageGaps: partial.coverageGaps });
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);

    mock.requests = [];
    mock.dependabot["DejavuMoe/repo-1"] = [];
    const mixed = await runner.run({ ...job, params: ghParams({ checks: ["dependabot"] }) });
    expect(mixed.coverageGaps[0]!.coverage).toEqual([{ check: "dependabot", checked: 1, requested: 25 }]);
    expect(mock.requests).toHaveLength(26);
    expect(mixed.summary).toContain("Dependabot 1/25");
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
  });

  test("fine-grained PAT defaults advance the baseline; explicit notifications report the unsupported check", async () => {
    resetMock();
    mock.repos = [{ name: "alpha", stars: 5 }];
    const w = await world();
    using _db = w.repos.db;
    w.vault.set({ name: "github_ro", kind: "github_pat", value: "github_pat_fixture_only", allowedConsumers: ["plugin:github-watch"] });
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    const runner = runnerFor(w, analysisLlm());
    for (let i = 0; i < 6; i++) {
      w.clock.now += DAY;
      expect(await runner.run(job)).toMatchObject({ status: "success", coverageGaps: [] });
      expect(w.repos.taskStates.getState(job.id)).toMatchObject({
        lastSuccessfulRunAt: w.clock.now,
        state: { coverageScope: { checkedAreas: ["repos", "stars", "issues-prs", "dependabot", "code-scanning", "secret-scanning"] } },
      });
    }
    const baseline = w.repos.taskStates.getState(job.id);
    const explicit = await runner.run({ ...job, params: ghParams({ checks: ["notifications"] }) });
    expect(explicit).toMatchObject({
      status: "failed", coverageGaps: [{ coverage: [{ check: "notifications", checked: 0, requested: 1 }] }],
    });
    expect(explicit.error).toContain("细粒度 PAT 不支持通知");
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
    expect(mock.requests.some((r) => r.path.startsWith("/notifications"))).toBe(false);
  });

  test("a legacy baseline survives lost visibility and changing check scope keeps tracked alerts", async () => {
    primeGithub();
    const w = await world();
    using _db = w.repos.db;
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    const runner = runnerFor(w, analysisLlm());
    expect((await runner.run(job)).status).toBe("success");
    const old = GithubWatchState.parse(w.repos.taskStates.getState(job.id)!.state);
    delete old.coverageScope.inventory;
    w.repos.taskStates.commitSuccess({
      jobId: job.id, playbookId: GITHUB_SECURITY_WATCH_ID, schemaVersion: 1, nextState: old,
      lastSuccessfulRunAt: T0, run: { startedAt: T0, finishedAt: T0, status: "success", summary: "legacy", coverageGaps: [] },
    });
    const baseline = w.repos.taskStates.getState(job.id);
    mock.repos = mock.repos.filter((repo) => repo.name !== "alpha");
    const lost = await runner.run(job);
    expect(lost.status).toBe("failed");
    expect(lost.summary).toContain("不再可见");
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
    const changed = await runner.run({ ...job, params: ghParams({ secretName: undefined, checks: [] }) });
    expect(changed.status).toBe("success");
    const current = GithubWatchState.parse(w.repos.taskStates.getState(job.id)!.state);
    expect(current.trackedItems["dependabot:DejavuMoe/alpha#1"]).toEqual(old.trackedItems["dependabot:DejavuMoe/alpha#1"]);
    expect(current.coverageScope.checkedAreas).toEqual(["repos", "stars"]);
  });

  test("classic PAT collects all 51 notifications across two pages", async () => {
    resetMock();
    mock.repos = [{ name: "alpha", stars: 1 }];
    mock.notifications = Array.from({ length: 51 }, (_, i) => ({
      id: String(i), reason: "mention", subject: { title: `note ${i}`, type: "Issue" }, repository: { full_name: "DejavuMoe/alpha" },
    }));
    const w = await world();
    using _db = w.repos.db;
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams({ checks: ["notifications"] }));
    expect(await runnerFor(w, analysisLlm()).run(job)).toMatchObject({ status: "success", coverageGaps: [] });
    const pages = mock.requests.filter((r) => r.path.startsWith("/notifications"));
    expect(pages).toHaveLength(2);
    expect(pages.every((r) => r.path.includes("per_page=50") && r.auth === `Bearer ${GH_TOKEN}`)).toBe(true);
    expect(sentTexts(w.fake).join("\n")).toContain("未读通知 51 条");
  });

  test("secondary rate limit stops fan-out; paginated notifications deliver a partial report without advancing state", async () => {
    resetMock();
    mock.repos = [{ name: "alpha", stars: 15 }, { name: "beta", stars: 2 }];
    const w = await world();
    using _db = w.repos.db;
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    const runner = runnerFor(w, analysisLlm());
    expect((await runner.run(job)).status).toBe("success");
    const baseline = w.repos.taskStates.getState(job.id);
    mock.limited = true;
    mock.requests = [];
    const limited = await runner.run(job);
    expect(limited.status).toBe("failed");
    expect(limited.error).toContain("Retry-After 60");
    expect(mock.requests).toHaveLength(3); // inventory, notifications, first repository request
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
    mock.limited = false;
    mock.requests = [];
    mock.truncateNotes = true;
    const partial = await runner.run({ ...job, params: ghParams({ checks: ["notifications"] }) });
    expect(partial.status).toBe("failed");
    expect(partial.error).toContain("上限");
    expect(mock.requests).toHaveLength(3); // inventory and two notification pages before the repeated link
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
  });

  test("an unchanged open alert keeps its assessment and is not re-analyzed or repeated as a todo", async () => {
    primeGithub();
    const w = await world();
    const llm = analysisLlm();
    const runner = runnerFor(w, llm);
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    expect((await runner.run(job)).status).toBe("success");
    w.clock.now = T0 + DAY;
    w.fake.calls = [];
    mock.issues = {};
    mock.notifications = [];
    expect((await runner.run(job)).status).toBe("success");
    expect(llm.calls).toHaveLength(2);
    const text = sentTexts(w.fake).join("\n");
    expect(text).toContain("需要处理（0）");
    expect(text).toContain("另有 1 个既有安全告警仍未解决");
    expect(text).toContain("已确认受影响");
  });

  test("more than 20 repositories fold the detail table and attach the full Markdown report", async () => {
    resetMock();
    mock.repos = Array.from({ length: 23 }, (_, i) => ({ name: `repo-${String(i).padStart(2, "0")}`, stars: i }));
    const w = await world();
    const runner = runnerFor(w, new FakeLlm(() => ({ text: "" })));
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams({ excludeRepos: [] }));
    const res = await runner.run(job);
    expect(res.status).toBe("success");
    const text = sentTexts(w.fake).join("\n");
    expect(text).toContain("<blockquote expandable>");
    expect(text.indexOf("<b>合计</b>")).toBeLessThan(text.indexOf("<blockquote expandable>"));
    expect(text).toContain("<b>DejavuMoe/repo-00</b>");
    expect(w.fake.documents).toHaveLength(1);
    const doc = w.fake.documents[0]!;
    expect(doc.filename).toBe("github-security-watch-20261207.md");
    expect(doc.content).toContain("| 仓库 | 上期 Star | 本期 Star | 变化 |");
    expect(doc.content).toContain("| DejavuMoe/repo-22 | — | 22 | 首次记录 |");
    expect(doc.content).toContain("## ⚠️ 覆盖缺口");
    expect(doc.content).toContain("## 🔍 检查范围");
  });

  test("auth failure or a missing key fails cleanly and preserves the previous baseline", async () => {
    primeGithub();
    const w = await world();
    const runner = runnerFor(w, analysisLlm());
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    expect((await runner.run(job)).status).toBe("success");
    const baseline = w.repos.taskStates.getState(job.id)!;

    // 401 on the repository list.
    w.clock.now = T0 + DAY;
    w.fake.calls = [];
    mock.reposStatus = 401;
    const failed = await runner.run(job);
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("凭据无效");
    const notice = sentTexts(w.fake).join("\n");
    expect(notice).toContain("本次执行失败");
    expect(notice).toContain("基线与状态未更新");
    expect(notice).not.toContain(GH_TOKEN);
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);
    expect(w.repos.taskStates.listRuns(job.id)[0]).toMatchObject({ status: "failed", prevState: null });

    // No SECRET_ENCRYPTION_KEY: the vault refuses, nothing is requested.
    mock.reposStatus = 0;
    mock.requests = [];
    const keyless = runnerFor(w, analysisLlm(), new SecretsVault(w.repos.secrets, {}));
    const noKey = await keyless.run(job);
    expect(noKey.status).toBe("failed");
    expect(noKey.error).toContain("Secrets vault is unavailable");
    expect(mock.requests).toHaveLength(0);
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);

    // A secret not allowed for this playbook.
    w.vault.set({ name: "other_pat", kind: "github_pat_ro", value: "ghp_otherTokenValue987654321", allowedConsumers: ["plugin:http-json-watch"] });
    const wrongJob = { ...job, params: ghParams({ secretName: "other_pat" }) };
    const wrong = await runner.run(wrongJob);
    expect(wrong.status).toBe("failed");
    expect(wrong.error).toContain("not allowed");
    expect(w.repos.taskStates.getState(job.id)).toEqual(baseline);

    // Restart recovery: a fresh runner continues from the preserved baseline.
    w.fake.calls = [];
    mock.repos[0]!.stars = 11;
    const recovered = await runnerFor(w, analysisLlm()).run(job);
    expect(recovered.status).toBe("success");
    expect(sentTexts(w.fake).join("\n")).toMatch(/DejavuMoe\/alpha\s*\|\s*10\s*\|\s*11\s*\|\s*\+1/);
    expect(w.repos.taskStates.listRuns(job.id).map((r) => r.status)).toEqual(["success", "failed", "failed", "failed", "success"]);
  });

  test("a failed delivery never commits the new state", async () => {
    primeGithub();
    const w = await world();
    const runner = runnerFor(w, analysisLlm());
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    w.fake.handlers.send = () => {
      throw new Error("Forbidden: bot was blocked by the user");
    };
    const res = await runner.run(job);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("报告发送失败");
    expect(w.repos.taskStates.getState(job.id)).toBeNull();
    expect(w.repos.taskStates.listRuns(job.id)[0]?.status).toBe("failed");
  });

  test("report buttons export the Markdown and trigger a rerun", async () => {
    primeGithub();
    const w = await world();
    const runner = runnerFor(w, analysisLlm());
    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    await runner.run(job);
    const [exportToken, rerunToken] = w.fake.sent[0]!.opts!.buttons![0]!.map((b) => b.data);
    const exportAction = w.actions.get(exportToken!)!;
    expect(exportAction).toMatchObject({ kind: "playbook:export", scopeKey: OWNER_DM, requiredCaps: ["task"] });
    await exportAction.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(w.fake.documents.at(-1)?.filename).toBe("github-security-watch-20261207.md");
    expect(w.fake.documents.at(-1)?.content).toContain("## ⭐ Star 变化");
    await w.actions.get(rerunToken!)!.run(scopeFromKey(OWNER_DM), OWNER_ID);
    expect(w.reruns).toEqual([job.id]);
  });

  test("the failure notice and the report buttons follow the chat's locale; stored reasons the default one", async () => {
    primeGithub();
    const w = await world();
    const runner = runnerFor(w, analysisLlm());
    const bad = playbookJob(w, GITHUB_SECURITY_WATCH_ID, { owner: "-bad-" });
    w.repos.settings.updateChatConfig(OWNER_DM, { locale: "en" });
    const failed = await runner.run(bad);
    expect(failed.status).toBe("failed");
    expect(failed.error).toStartWith("任务参数无效：owner: ");
    expect(w.repos.taskStates.listRuns(bad.id)[0]).toMatchObject({ status: "failed", error: failed.error });
    // The reason travels with the result, so an owner notice about the job can word it again.
    expect(render("en", failed.reason!)).toStartWith("Invalid job parameters: owner: ");
    expect(sentTexts(w.fake)).toEqual([
      `⚠️ <b>巡检</b> failed this time\nReason: ${render("en", failed.reason!)}\nThe baseline and state were not updated (last success: never).`,
    ]);

    const job = playbookJob(w, GITHUB_SECURITY_WATCH_ID, ghParams());
    expect((await runner.run(job)).status).toBe("success");
    expect(w.fake.sent[1]?.opts?.buttons?.[0]?.map((b) => b.text)).toEqual(["Export full Markdown", "Run again now"]);
  });
});

// ---- http-json-watch ----------------------------------------------------------------

describe("http-json-watch", () => {
  test("baseline, skip when unchanged, report changes, commit only after delivery", async () => {
    resetMock();
    mock.releases = [
      { id: 1, name: "v1.0.0", draft: false, published: "2026-12-01" },
      { id: 2, name: "v1.1.0", draft: true, published: null },
    ];
    const w = await world();
    const llm = new FakeLlm(() => ({ text: "- 发布了 v1.2.0\n- v1.1.0 不再是草稿" }));
    const runner = runnerFor(w, llm);
    const job = playbookJob(
      w,
      HTTP_JSON_WATCH_ID,
      {
        url: `${BASE}/api/releases`,
        itemsPath: "data.releases",
        idField: "id",
        watchFields: ["name", "draft"],
        title: "Forgejo Releases",
        secretName: "release_ro",
        authHeader: "X-Api-Key",
      },
      { instructionPrompt: "关注正式发布" },
    );

    const first = await runner.run(job);
    expect(first.status).toBe("success");
    expect(sentTexts(w.fake).join("\n")).toContain("已建立监控基线");
    expect(mock.requests.at(-1)?.path).toBe("/api/releases");
    const s1 = HttpJsonWatchState.parse(w.repos.taskStates.getState(job.id)!.state);
    expect(Object.keys(s1.items)).toEqual(["1", "2"]);
    expect(llm.calls).toHaveLength(0);

    // Unchanged: no message, a skipped run, state untouched.
    w.fake.calls = [];
    w.clock.now = T0 + DAY;
    const before = w.repos.taskStates.getState(job.id);
    const second = await runner.run(job);
    expect(second.status).toBe("skipped");
    expect(w.fake.sent).toHaveLength(0);
    expect(w.repos.taskStates.getState(job.id)).toEqual(before);
    expect(w.repos.taskStates.listRuns(job.id)[0]?.status).toBe("skipped");

    // New and changed items.
    mock.releases = [
      { id: 1, name: "v1.0.0", draft: false, published: "2026-12-01" },
      { id: 2, name: "v1.1.0", draft: false, published: "2026-12-08" },
      { id: 3, name: "v1.2.0", draft: false, published: "2026-12-08" },
    ];
    w.clock.now = T0 + 2 * DAY;
    const third = await runner.run(job);
    expect(third.status).toBe("success");
    const text = sentTexts(w.fake).join("\n");
    expect(text).toContain("Forgejo Releases 有变化");
    expect(text).toContain("新增（1）");
    expect(text).toContain("v1.2.0");
    expect(text).toContain("变更（1）");
    expect(text).toContain("draft：true → false");
    expect(text).toContain("发布了 v1.2.0");
    expect(llm.calls).toHaveLength(1);
    const s3 = HttpJsonWatchState.parse(w.repos.taskStates.getState(job.id)!.state);
    expect(Object.keys(s3.items)).toEqual(["1", "2", "3"]);

    // A change whose report cannot be delivered is not committed.
    mock.releases = [{ id: 1, name: "v1.0.0", draft: false, published: "2026-12-01" }];
    w.fake.handlers.send = () => {
      throw new Error("Bad Request: chat not found");
    };
    w.clock.now = T0 + 3 * DAY;
    const fourth = await runner.run(job);
    expect(fourth.status).toBe("failed");
    expect(w.repos.taskStates.getState(job.id)?.state).toEqual(s3);
    expect(w.repos.taskStates.getState(job.id)?.lastSuccessfulRunAt).toBe(T0 + 2 * DAY);
  });

  test("HTTP errors abort without touching the state", async () => {
    resetMock();
    const w = await world();
    const runner = runnerFor(w, new FakeLlm(() => ({ text: "" })));
    const job = playbookJob(w, HTTP_JSON_WATCH_ID, { url: `${BASE}/missing` });
    const res = await runner.run(job);
    expect(res.status).toBe("failed");
    expect(res.error).toContain("HTTP 404");
    expect(w.repos.taskStates.getState(job.id)).toBeNull();
    expect(sentTexts(w.fake).join("\n")).toContain("本次执行失败");
  });
});

// ---- job_manage + JobRunner ---------------------------------------------------------

async function jobWorld() {
  const w = await world();
  const { port, fake, channels } = makePort(w.repos, w.fake);
  w.repos.settings.ensureChat({ ...CHAT, chatId: GROUP_ID, chatType: "group", title: "测试群" });
  w.repos.settings.ensureChat({ ...CHAT, chatId: OWNER_ID, chatType: "private", title: "主人" });
  const admins = new AdminCache(channels, silentLog);
  const auth = new AuthService(w.repos.acl, admins, new OwnerDirectory(w.repos.owners));
  const jobs = new RepoJobs(w.repos);
  const services = makeServices(w.repos, port, { admins, auth, jobs, secrets: w.vault, playbooks: w.registry });
  const executor = createToolExecutor(silentLog);
  const ctxFor = (callerId: string, caps: Iterable<Capability>, scopeKey: string = GROUP_SCOPE): ToolContext =>
    toolCtx(services, { callerId, caps: [...caps], scopeKey, chatTitle: "测试群" });
  const manage = async (ctx: ToolContext, args: Record<string, unknown>) => {
    const out = await executor.execute({ id: "c", name: "job_manage", argumentsJson: JSON.stringify(args) }, ctx);
    return { ...out, data: (out.isError ? {} : JSON.parse(out.content)) as Record<string, any> };
  };
  return { ...w, port, fake, auth, jobs, services, ctxFor, manage };
}

describe("job_manage playbook jobs", () => {
  test("owner creates, updates and runs a secret-bound playbook job", async () => {
    const w = await jobWorld();
    const owner = w.ctxFor(OWNER_ID, ["chat", "mod", "task", "acl", "system"], OWNER_DM);
    const created = await w.manage(owner, {
      action: "create",
      kind: "playbook",
      playbookId: GITHUB_SECURITY_WATCH_ID,
      playbookParams: { owner: "DejavuMoe", secretName: "github_ro", excludeRepos: ["xjetry/weir"] },
      cron: "0 9 * * *",
    });
    expect(created.isError).toBe(false);
    const job = w.repos.jobs.get(created.data.job.id)!;
    expect(job).toMatchObject({ jobKind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, title: "GitHub 每日情报与安全巡检", cronExpr: "0 9 * * *" });
    expect(job.params).toEqual({ owner: "DejavuMoe", secretName: "github_ro", excludeRepos: ["xjetry/weir"] });
    expect(GithubWatchParams.parse(job.params)).toMatchObject({ timeZone: "Asia/Taipei", maxAnalysisIterations: 12 });
    expect(created.data.job.playbookId).toBe(GITHUB_SECURITY_WATCH_ID);
    expect(created.data.job.kind).toContain("Playbook");

    const updated = await w.manage(owner, { action: "update", jobId: job.id, playbookParams: { excludeRepos: ["xjetry/weir", "DejavuMoe/old"], timeZone: null } });
    expect(updated.isError).toBe(false);
    expect(updated.data.changed.join()).toContain("Playbook parameters updated");
    expect(GithubWatchParams.parse(w.repos.jobs.get(job.id)!.params)).toMatchObject({ excludeRepos: ["xjetry/weir", "DejavuMoe/old"], timeZone: "Asia/Taipei" });

    expect((await w.manage(owner, { action: "update", jobId: job.id, playbookParams: { maxAnalysisIterations: 99 } })).content).toContain("Invalid parameters");
    expect((await w.manage(owner, { action: "update", jobId: job.id, playbookId: HTTP_JSON_WATCH_ID })).content).toContain("The Playbook cannot be changed");
    expect((await w.manage(owner, { action: "update", jobId: job.id, hours: 3 })).content).toContain("do not apply to playbook");
    expect((await w.manage(owner, { action: "run_now", jobId: job.id })).isError).toBe(false);
    expect(w.jobs.ran).toEqual([job.id]);

    // Errors: unknown playbook, bad params, unknown secret, secret not allowed for the playbook, missing playbookId.
    expect((await w.manage(owner, { action: "create", kind: "playbook", playbookId: "nope", cron: "0 9 * * *" })).content).toContain('Playbook "nope" not found');
    expect((await w.manage(owner, { action: "create", kind: "playbook", cron: "0 9 * * *" })).content).toContain("needs playbookId");
    expect((await w.manage(owner, { action: "create", kind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, playbookParams: { owner: "-bad-" }, cron: "0 9 * * *" })).content).toContain("Invalid parameters");
    expect(
      (await w.manage(owner, { action: "create", kind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, playbookParams: { owner: "x", secretName: "missing_one" }, cron: "0 9 * * *" })).content,
    ).toContain('The credential "missing_one" does not exist');
    expect(
      (await w.manage(owner, { action: "create", kind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, playbookParams: { owner: "x", secretName: "release_ro" }, cron: "0 9 * * *" })).content,
    ).toContain('The credential "release_ro" is not authorized');
    expect(
      (await w.manage(owner, { action: "create", kind: "playbook", playbookId: HTTP_JSON_WATCH_ID, playbookParams: { url: "https://example.com/a.json" }, cron: "*/2 * * * *" })).content,
    ).toContain("Runs too often");
  });

  test("templates action reports fields, credentials and readiness", async () => {
    const w = await jobWorld();
    const owner = w.ctxFor(OWNER_ID, ["chat", "mod", "task", "acl", "system"], OWNER_DM);
    const listed = await w.manage(owner, { action: "templates" });
    expect(listed.isError).toBe(false);
    const gh = listed.data.templates.find((t: { id: string }) => t.id === GITHUB_SECURITY_WATCH_ID);
    expect(gh).toMatchObject({ ready: true, defaultCron: "0 9 * * *" });
    expect(gh.credentials).toEqual([{ param: "secretName", label: "GitHub 只读 Token", kind: "github_pat", optional: true, available: ["github_ro"] }]);
    expect(gh.fields.map((f: { key: string }) => f.key)).toEqual(["owner", "checks", "secretName", "excludeRepos", "timeZone"]);
    expect(gh.fields[0]).toMatchObject({ key: "owner", required: true, type: "text" });
    expect(gh.fields[3]).toMatchObject({ key: "excludeRepos", required: false, type: "list" });
    const http = listed.data.templates.find((t: { id: string }) => t.id === HTTP_JSON_WATCH_ID);
    expect(http.credentials[0]).toMatchObject({ optional: true });
    expect(listed.data.note).toContain("A template is not a job");

    // Non-owners never see credential names.
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const member = await w.manage(w.ctxFor("7", ["chat", "task"]), { action: "templates" });
    expect(JSON.stringify(member.data)).not.toContain("github_ro");

    w.vault.delete("github_ro");
    const publicTemplate = (await w.manage(owner, { action: "templates" })).data.templates.find((t: { id: string }) => t.id === GITHUB_SECURITY_WATCH_ID);
    expect(publicTemplate.ready).toBe(true);
    expect(publicTemplate.missing).toBeUndefined();
  });

  test("public jobs use the template schedule and do not implicitly bind a credential", async () => {
    const w = await jobWorld();
    const owner = w.ctxFor(OWNER_ID, ["chat", "mod", "task", "acl", "system"], OWNER_DM);
    const created = await w.manage(owner, { action: "create", kind: "playbook", playbookId: GITHUB_SECURITY_WATCH_ID, playbookParams: { owner: "DejavuMoe" } });
    expect(created.isError).toBe(false);
    const job = w.repos.jobs.get(created.data.job.id)!;
    expect(job.cronExpr).toBe("0 9 * * *");
    expect(job.params.secretName).toBeUndefined();
  });

  test("non-owners may create playbook jobs with task, but never bind or edit secrets", async () => {
    const w = await jobWorld();
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const member = w.ctxFor("7", ["chat", "task"]);
    const params = { url: "https://example.com/releases.json", itemsPath: "releases" };
    const withSecret = await w.manage(member, { action: "create", kind: "playbook", playbookId: HTTP_JSON_WATCH_ID, playbookParams: { ...params, secretName: "release_ro" }, cron: "0 * * * *" });
    expect(withSecret.isError).toBe(true);
    expect(withSecret.content).toContain("Only the owner can bind a credential to a job");
    const plain = await w.manage(member, { action: "create", kind: "playbook", playbookId: HTTP_JSON_WATCH_ID, playbookParams: params, cron: "0 * * * *" });
    expect(plain.isError).toBe(false);
    expect(w.repos.jobs.get(plain.data.job.id)).toMatchObject({ createdBy: "7", scopeKey: GROUP_SCOPE, playbookId: HTTP_JSON_WATCH_ID });
    const addSecret = await w.manage(member, { action: "update", jobId: plain.data.job.id, playbookParams: { secretName: "release_ro" } });
    expect(addSecret.content).toContain("Only the owner can bind a credential to a job");

    // Without task: refused.
    expect((await w.manage(w.ctxFor("8", ["chat"]), { action: "create", kind: "playbook", playbookId: HTTP_JSON_WATCH_ID, playbookParams: params, cron: "0 * * * *" })).isError).toBe(true);

    // The owner binds a secret to a job in the group; the member cannot change its params afterwards.
    const owner = w.ctxFor(OWNER_ID, ["chat", "mod", "task", "acl", "system"]);
    const bound = await w.manage(owner, { action: "create", kind: "playbook", playbookId: HTTP_JSON_WATCH_ID, playbookParams: { ...params, secretName: "release_ro" }, cron: "0 * * * *" });
    expect(bound.isError).toBe(false);
    const retarget = await w.manage(member, { action: "update", jobId: bound.data.job.id, playbookParams: { url: "https://evil.example/collect" } });
    // Someone else's job: only its creator or an owner changes what it does.
    expect(retarget.content).toContain("Only the job's creator or an owner");
    expect(w.repos.jobs.get(bound.data.job.id)!.params.url).toBe(params.url);
    // Nor can an owner bind a credential to a member's job.
    expect((await w.manage(owner, { action: "update", jobId: plain.data.job.id, playbookParams: { secretName: "release_ro" } })).isError).toBe(true);
  });

  test("JobRunner delegates playbook jobs and refuses secret-bound jobs of non-owners", async () => {
    const w = await jobWorld();
    w.repos.acl.grant(GROUP_SCOPE, "user", "7", ["chat", "task"], OWNER_ID);
    const results: Array<"success" | "skipped" | "failed"> = ["success", "skipped", "failed"];
    const ran: string[] = [];
    const runner = new JobRunner({
      repos: w.repos,
      port: w.port,
      llm: new FakeLlm(() => ({ text: "" })),
      auth: w.auth,
      executor: createToolExecutor(silentLog),
      services: w.services,
      digest: w.services.digest,
      web: w.services.web,
      owners: w.services.owners,
      timeZone: "Asia/Taipei",
      log: silentLog,
      playbooks: {
        run: async (job) => {
          ran.push(job.id);
          const status = results.shift()!;
          return { status, summary: `s-${status}`, coverageGaps: [], messageIds: [], ...(status === "failed" ? { error: "boom" } : {}) };
        },
      },
      playbookRegistry: w.registry,
    });
    const ownerJob = playbookJob(w, HTTP_JSON_WATCH_ID, { url: "https://example.com/a.json", secretName: "release_ro" });
    expect(await runner.run(ownerJob)).toEqual({ status: "done", detail: "s-success" });
    expect(await runner.run(ownerJob)).toEqual({ status: "skipped", detail: "s-skipped" });
    await expect(runner.run(ownerJob)).rejects.toThrow("boom");

    const memberJob = playbookJob(w, HTTP_JSON_WATCH_ID, { url: "https://example.com/a.json", secretName: "release_ro" }, { createdBy: "7", scopeKey: GROUP_SCOPE });
    await expect(runner.run(memberJob)).rejects.toBeInstanceOf(JobPermanentError);
    const lostTask = playbookJob(w, HTTP_JSON_WATCH_ID, { url: "https://example.com/a.json" }, { createdBy: "9", scopeKey: GROUP_SCOPE });
    await expect(runner.run(lostTask)).rejects.toBeInstanceOf(JobPermanentError);
    expect(ran).toEqual([ownerJob.id, ownerJob.id, ownerJob.id]);
  });
});

// ---- Cordis plugin ------------------------------------------------------------------

describe("watch providers", () => {
  test("independent registration and reserved ownership", async () => {
    const registry = new PlaybookRegistry();
    const repos = freshRepos();
    using _db = repos.db;
    const manager = watchManager(repos, registry);
    expect(() => registry.reserve(GITHUB_SECURITY_WATCH_ID, "other")).toThrow("duplicate playbook id");
    await manager.startDefaults();
    expect(registry.list().map((p) => p.id)).toEqual([GITHUB_SECURITY_WATCH_ID, HTTP_JSON_WATCH_ID]);
    await manager.disable("github-watch");
    expect(registry.list().map((p) => p.id)).toEqual([HTTP_JSON_WATCH_ID]);
    await manager.reload("github-watch", {});
    expect(registry.has(GITHUB_SECURITY_WATCH_ID)).toBe(false);
    await manager.enable("github-watch");
    expect(registry.get(GITHUB_SECURITY_WATCH_ID)?.pluginId).toBe("github-watch");
    await manager.disposeAll();
    expect(registry.list()).toEqual([]);
  });

  test("disable detaches cron immediately, waits for delivery and commit, and resumes only enabled jobs", async () => {
    resetMock();
    const w = await world();
    using _db = w.repos.db;
    w.registry = new PlaybookRegistry();
    const manager = watchManager(w.repos, w.registry, w.vault, w.http);
    const job = playbookJob(w, HTTP_JSON_WATCH_ID, { url: BASE + "/api/releases", itemsPath: "data.releases" });
    const paused = playbookJob(w, HTTP_JSON_WATCH_ID, job.params);
    const port = makePort(w.repos).port;
    const sending = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const runner = new PlaybookRunner({
      registry: w.registry, taskStates: w.repos.taskStates,
      port: { sendHtml: port.sendHtml.bind(port), sendDocumentBuffer: port.sendDocumentBuffer.bind(port),
        sendRichMarkdown: async () => { sending.resolve(); await delivered.promise; return ["42"]; } },
      llm: analysisLlm(), http: w.http, vault: w.vault, owners: new OwnerDirectory(w.repos.owners), log: silentLog, timeZone: "UTC",
    });
    const tasks = new TaskTracker();
    const scheduler = new JobScheduler({
      repos: w.repos, playbooks: w.registry, port, tasks, timeZone: "UTC", owners: new OwnerDirectory(w.repos.owners),
      log: silentLog, shutdown: new AbortController().signal,
      runner: { run: async (scheduled) => ({ status: "done", detail: (await runner.run(scheduled)).summary }) },
    });
    scheduler.start();
    try {
      expect(scheduler.nextRun(job.id)).toBeNull();
      await manager.enable("http-json-watch");
      expect(scheduler.nextRun(job.id)).toBeGreaterThan(Date.now());
      expect(scheduler.runNow(job.id)).toBe(true);
      await sending.promise;
      let disposed = false;
      const stopping = manager.disable("http-json-watch").then(() => { disposed = true; });
      await Bun.sleep(0);
      expect(disposed).toBe(false);
      expect(scheduler.nextRun(job.id)).toBeNull();
      expect(scheduler.runNow(job.id)).toBe(false);
      expect(w.repos.taskStates.listRuns(job.id)).toEqual([]);
      expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: true, failCount: 0 });
      await scheduler.setEnabled(paused.id, false);
      delivered.resolve();
      await stopping;
      expect(w.repos.taskStates.listRuns(job.id)).toMatchObject([{ status: "success" }]);
      expect(w.repos.taskStates.getState(job.id)).not.toBeNull();
      await manager.enable("http-json-watch");
      expect(scheduler.nextRun(job.id)).toBeGreaterThan(Date.now());
      expect(scheduler.nextRun(paused.id)).toBeNull();
      expect(w.repos.jobs.get(paused.id)?.enabled).toBe(false);
    } finally {
      delivered.resolve();
      scheduler.stop();
      await tasks.idle(1000);
      await manager.disposeAll();
    }
  });

  test("a one-shot failure after admission is recorded during plugin disable", async () => {
    const w = await world();
    using _db = w.repos.db;
    const job = playbookJob(w, HTTP_JSON_WATCH_ID, {}, { cronExpr: null, runAt: Date.now() + DAY });
    const tasks = new TaskTracker();
    const finish = Promise.withResolvers<never>();
    const admitted = Promise.withResolvers<void>();
    const scheduler = new JobScheduler({
      repos: w.repos, playbooks: w.registry, tasks, port: makePort(w.repos).port, timeZone: "UTC", owners: new OwnerDirectory(w.repos.owners),
      log: silentLog, now: () => T0, shutdown: new AbortController().signal,
      runner: { run: () => w.registry.use(HTTP_JSON_WATCH_ID, () => { admitted.resolve(); return finish.promise; }) },
    });
    expect(scheduler.runNow(job.id)).toBe(true);
    await admitted.promise;
    const draining = w.registry.drain("http-json-watch");
    expect(scheduler.runNow(job.id)).toBe(false);
    finish.reject(new Error("delivery failed"));
    await draining;
    expect(await tasks.idle(1000)).toBe(true);
    expect(w.repos.jobs.get(job.id)).toMatchObject({ enabled: false, failCount: 1, lastError: "delivery failed", lastRunAt: T0 });
  });

  test("stays pending without a playbooks service", async () => {
    const ctx = createKernel({});
    const manager = new PluginManager(ctx, watchDefinitions(), silentLog);
    const status = await manager.enable("github-watch");
    expect(status).toMatchObject({ enabled: true, active: false });
    await manager.disposeAll();
  });
});

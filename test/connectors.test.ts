import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  AdvisoryLookupClient,
  assertReadOnlyGraphql,
  ConnectorError,
  ConnectorHttpError,
  ConnectorTooLargeError,
  GitHubReadOnlyClient,
  GraphqlResponseError,
  parseNextLink,
  ReadOnlyHttpClient,
  ReadOnlyViolationError,
} from "../src/connectors";
import { errorText, setDefaultLocale } from "../src/i18n";
import { BlockedUrlError, isPublicIp } from "../src/web/ssrf";

// Gap reasons follow the installation's default locale; a test that changes it must not leak into the next.
afterEach(() => setDefaultLocale("zh-CN"));

const allowLocal = (ip: string) => ip === "127.0.0.1" || isPublicIp(ip);
const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { "content-type": "application/json", ...(init.headers as Record<string, string>) } });

describe("assertReadOnlyGraphql", () => {
  test("accepts queries, shorthand and fragments", () => {
    for (const q of [
      "{ viewer { login } }",
      "query { viewer { login } }",
      'query Repos($owner: String!, $after: String, $opts: Opts = {a: 1, b: "x"}) @cached { repositoryOwner(login: $owner) { repositories(first: 100, after: $after) { nodes { ...R } pageInfo { hasNextPage endCursor } } } }\nfragment R on Repository { name stargazerCount }',
      '# mutation in a comment is fine\nquery Q { search(query: "mutation { deleteRepo }", type: REPOSITORY, first: 1) { repositoryCount } }',
      'query Q { a(text: """\nmutation X { y }\n""") { b } }',
    ]) {
      expect(() => assertReadOnlyGraphql(q)).not.toThrow();
    }
  });

  test("rejects writes, empty and malformed documents", () => {
    for (const q of [
      "",
      "   # just a comment\n",
      "mutation { deleteRepository(input: {id: 1}) { clientMutationId } }",
      "mutation Del { x }",
      "subscription { onEvent { id } }",
      "query A { viewer { login } }\nmutation B { addStar(input: {starrableId: \"x\"}) { clientMutationId } }",
      "# harmless\nmutation { x }",
      '"description" mutation { x }',
      "{ viewer { login } } mutation { x }",
      "schema { query: Query }",
      "type Query { a: Int }",
      "query { viewer { login }",
      "query { viewer { login } } }",
      'query { a(s: "unterminated) { b } }',
      "fragment F on User { login }",
      "query Q",
      "{ a } ; mutation { b }",
    ]) {
      expect(() => assertReadOnlyGraphql(q)).toThrow(ReadOnlyViolationError);
    }
  });
});

describe("parseNextLink", () => {
  test("finds rel=next among relations", () => {
    expect(parseNextLink('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"')).toBe("https://api.github.com/x?page=2");
    expect(parseNextLink('<https://a/x?page=1>; rel="prev", <https://a/x?page=3>; rel=next')).toBe("https://a/x?page=3");
    expect(parseNextLink('<https://a/x?page=1>; rel="prev first"')).toBeNull();
    expect(parseNextLink(null)).toBeNull();
    expect(parseNextLink("")).toBeNull();
  });
});

describe("ReadOnlyHttpClient", () => {
  const seen: Array<{ path: string; method: string; auth: string | null; body: string }> = [];
  const other = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({ path: `other${new URL(req.url).pathname}`, method: req.method, auth: req.headers.get("authorization"), body: "" });
      return json({ auth: req.headers.get("authorization") });
    },
  });
  const otherBase = `http://127.0.0.1:${other.port}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const body = req.method === "POST" ? await req.text() : "";
      seen.push({ path: u.pathname, method: req.method, auth: req.headers.get("authorization"), body });
      switch (u.pathname) {
        case "/ok":
          return json({ hello: "world", auth: req.headers.get("authorization") });
        case "/same-origin":
          return new Response(null, { status: 302, headers: { location: "/ok" } });
        case "/cross-origin":
          return new Response(null, { status: 302, headers: { location: `${otherBase}/echo` } });
        case "/to-metadata":
          return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
        case "/loop":
          return new Response(null, { status: 302, headers: { location: "/loop" } });
        case "/big":
          return json({ data: "x".repeat(5000) });
        case "/not-json":
          return new Response("<html>", { headers: { "content-type": "text/html" } });
        case "/forbidden":
          return json({ message: "Resource not accessible" }, { status: 403, headers: { "x-ratelimit-remaining": "42", "x-ratelimit-reset": "1700000000", "retry-after": "60", "x-accepted-github-permissions": "security_events=read" } });
        case "/pages": {
          const page = Number(u.searchParams.get("page") ?? "1");
          const headers: Record<string, string> = {};
          if (page < 3) headers.link = `<${u.origin}/pages?page=${page + 1}>; rel="next", <${u.origin}/pages?page=3>; rel="last"`;
          return json([page * 10, page * 10 + 1], { headers });
        }
        case "/cyclic":
          return json([1], { headers: { link: `<${u.origin}/cyclic>; rel="next"` } });
        case "/foreign-next":
          return json([1], { headers: { link: `<${otherBase}/steal>; rel="next"` } });
        case "/graphql": {
          const { query, variables } = JSON.parse(body) as { query: string; variables: { after: string | null } };
          if (query.includes("boom")) return json({ data: null, errors: [{ message: "Field 'boom' doesn't exist" }] });
          if (query.includes("loopy")) return json({ data: { c: { nodes: [1], pageInfo: { hasNextPage: true, endCursor: "same" } } } });
          const idx = variables.after ? Number(variables.after) : 0;
          return json({ data: { c: { nodes: [idx * 2, idx * 2 + 1], pageInfo: { hasNextPage: idx < 2, endCursor: String(idx + 1) } } } });
        }
        case "/graphql-redirect":
          return new Response(null, { status: 302, headers: { location: "/graphql" } });
        default:
          return json({ message: "Not Found" }, { status: 404 });
      }
    },
  });
  afterAll(() => {
    server.stop(true);
    other.stop(true);
  });
  const base = `http://127.0.0.1:${server.port}`;
  const http = new ReadOnlyHttpClient({ isAllowedIp: allowLocal, maxBytes: 1000 });

  test("runtime guard refuses every write method before any network call", async () => {
    const before = seen.length;
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post", "OPTIONS"]) {
      // biome-ignore lint/suspicious/noExplicitAny: deliberately bypassing the type to test the runtime guard
      await expect(http.requestJson({ url: `${base}/ok`, method: method as any })).rejects.toBeInstanceOf(ReadOnlyViolationError);
    }
    // biome-ignore lint/suspicious/noExplicitAny: same
    await expect(http.requestJson({ url: `${base}/ok`, body: "x" } as any)).rejects.toBeInstanceOf(ReadOnlyViolationError);
    await expect(http.graphqlQuery({ url: `${base}/graphql`, query: "mutation { x }" })).rejects.toBeInstanceOf(ReadOnlyViolationError);
    expect(seen.length).toBe(before);
  });

  test("GET and HEAD return parsed JSON and status", async () => {
    const res = await http.requestJson<{ hello: string }>({ url: `${base}/ok` });
    expect(res).toMatchObject({ status: 200, ok: true, data: { hello: "world" }, url: `${base}/ok` });
    const head = await http.requestJson({ url: `${base}/ok`, method: "HEAD" });
    expect(head).toMatchObject({ status: 200, ok: true, data: null });
    expect(seen.at(-1)?.method).toBe("HEAD");
    const forbidden = await http.requestJson({ url: `${base}/forbidden` });
    expect(forbidden).toMatchObject({ status: 403, ok: false, data: { message: "Resource not accessible" } });
  });

  test("a raw download carries the response headers, never the credential it sent, and names an answer over the cap", async () => {
    const page = await http.getBytes({ url: `${base}/not-json` });
    expect(page).toMatchObject({ status: 200, ok: true });
    expect(page.headers.get("content-type")).toBe("text/html");
    expect(new TextDecoder().decode(page.bytes)).toBe("<html>");

    // The server echoes the Authorization header into the body.
    const echoed = await http.getBytes({ url: `${base}/same-origin`, credential: { header: "Authorization", scheme: "Bearer", value: "tok-12345678" } });
    const body = new TextDecoder().decode(echoed.bytes);
    expect(body).toContain("[redacted]");
    expect(body).not.toContain("tok-12345678");

    const tooLarge = await http.getBytes({ url: `${base}/big` }).catch((err: unknown) => err);
    expect(tooLarge).toBeInstanceOf(ConnectorTooLargeError);
    expect(tooLarge).toBeInstanceOf(ConnectorError);
    await expect(http.requestJson({ url: `${base}/big` })).rejects.toBeInstanceOf(ConnectorTooLargeError);
  });

  test("redirects: same-origin keeps Authorization, cross-origin strips it", async () => {
    const same = await http.requestJson<{ auth: string | null }>({ url: `${base}/same-origin`, headers: { Authorization: "Bearer secret" } });
    expect(same.data?.auth).toBe("Bearer secret");
    const cross = await http.requestJson<{ auth: string | null }>({ url: `${base}/cross-origin`, headers: { Authorization: "Bearer secret" } });
    expect(cross.url).toBe(`${otherBase}/echo`);
    expect(cross.data?.auth).toBeNull();
  });

  test("SSRF: default policy refuses loopback and redirects are re-validated and bounded", async () => {
    await expect(new ReadOnlyHttpClient().requestJson({ url: `${base}/ok` })).rejects.toBeInstanceOf(BlockedUrlError);
    await expect(http.requestJson({ url: `${base}/to-metadata` })).rejects.toBeInstanceOf(BlockedUrlError);
    const loop = await http.requestJson({ url: `${base}/loop` }).catch((e: unknown) => e);
    expect(loop).toBeInstanceOf(ConnectorError);
    expect((loop as Error).message).toBe("Too many redirects");
    expect(errorText(loop, "zh-CN")).toBe("重定向次数过多");
    await expect(http.requestJson({ url: "file:///etc/passwd" })).rejects.toBeInstanceOf(BlockedUrlError);
  });

  test("byte cap, invalid JSON and directAccess", async () => {
    await expect(http.requestJson({ url: `${base}/big` })).rejects.toThrow("byte limit");
    await expect(http.requestJson({ url: `${base}/big`, maxBytes: 10_000 })).resolves.toMatchObject({ ok: true });
    await expect(http.requestJson({ url: `${base}/not-json` })).rejects.toBeInstanceOf(ConnectorError);
    const owner = new ReadOnlyHttpClient({ isAllowedIp: allowLocal, directAccess: "owner" });
    await expect(owner.requestJson({ url: `${base}/ok` })).rejects.toThrow("WEB_PROXY");
    await expect(owner.requestJson({ url: `${base}/ok`, byOwner: true })).resolves.toMatchObject({ ok: true });
    const none = new ReadOnlyHttpClient({ isAllowedIp: allowLocal, directAccess: "none" });
    await expect(none.requestJson({ url: `${base}/ok`, byOwner: true })).rejects.toThrow("WEB_PROXY");
  });

  test("paginateRest follows Link rel=next across all pages", async () => {
    const res = await http.paginateRest<number>({ url: `${base}/pages?page=1` });
    expect(res).toEqual({ items: [10, 11, 20, 21, 30, 31], pages: 3, truncated: false });
    const capped = await http.paginateRest<number>({ url: `${base}/pages?page=1`, maxPages: 2 });
    expect(capped).toEqual({ items: [10, 11, 20, 21], pages: 2, truncated: true });
    expect(await http.paginateRest({ url: `${base}/cyclic` })).toEqual({ items: [1], pages: 1, truncated: true });
    await expect(http.paginateRest({ url: `${base}/foreign-next` })).rejects.toThrow("another origin");
    const err = await http.paginateRest({ url: `${base}/forbidden` }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorHttpError);
    expect(err).toMatchObject({ status: 403, rateLimitRemaining: 42, rateLimitReset: 1700000000, retryAfter: "60", acceptedPermissions: "security_events=read" });
  });

  test("graphqlQuery posts verified queries and surfaces errors; paginateGraphql uses cursors", async () => {
    const data = await http.graphqlQuery<{ c: { nodes: number[] } }>({ url: `${base}/graphql`, query: "query($after: String) { c(after: $after) { nodes } }" });
    expect(data.c.nodes).toEqual([0, 1]);
    const posted = seen.findLast((s) => s.path === "/graphql");
    expect(posted?.method).toBe("POST");
    expect(JSON.parse(posted?.body ?? "{}")).toMatchObject({ variables: {} });
    await expect(http.graphqlQuery({ url: `${base}/graphql`, query: "{ boom }" })).rejects.toBeInstanceOf(GraphqlResponseError);
    await expect(http.graphqlQuery({ url: `${base}/graphql-redirect`, query: "{ a }" })).rejects.toThrow("redirected");

    const extractPage = (d: unknown) => {
      const c = (d as { c: { nodes: number[]; pageInfo: { hasNextPage: boolean; endCursor: string } } }).c;
      return { nodes: c.nodes, hasNextPage: c.pageInfo.hasNextPage, endCursor: c.pageInfo.endCursor };
    };
    const all = await http.paginateGraphql({ url: `${base}/graphql`, query: "query($after: String) { c(after: $after) { nodes } }", extractPage });
    expect(all).toEqual({ items: [0, 1, 2, 3, 4, 5], pages: 3, truncated: false });
    const loopy = await http.paginateGraphql({ url: `${base}/graphql`, query: "{ loopy }", extractPage, maxPages: 10 });
    expect(loopy.truncated).toBe(true);
    expect(loopy.pages).toBe(2);
    await expect(http.paginateGraphql({ url: `${base}/graphql`, query: "mutation { x }", extractPage })).rejects.toBeInstanceOf(ReadOnlyViolationError);
  });
});

describe("GitHubReadOnlyClient against a mock GitHub API", () => {
  const requests: Array<{ url: string; auth: string | null; accept: string | null; version: string | null }> = [];
  const repo = (full: string, extra: Record<string, unknown> = {}) => ({
    full_name: full,
    name: full.split("/")[1],
    owner: { login: full.split("/")[0] },
    stargazers_count: 3,
    archived: false,
    fork: false,
    private: false,
    default_branch: "master",
    html_url: `https://github.com/${full}`,
    pushed_at: "2026-12-01T00:00:00Z",
    ...extra,
  });
  const repoPages = [
    [repo("me/alpha", { stargazers_count: 12 }), repo("me/old", { archived: true })],
    [repo("me/forked", { fork: true }), repo("XJetry/Weir")],
    [repo("me/zeta", { stargazers_count: 0, private: true })],
  ];
  const fileText = '{ "name": "demo", "dependencies": { "lodash": "4.17.20" } }\n';
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      requests.push({ url: `${u.pathname}${u.search}`, auth: req.headers.get("authorization"), accept: req.headers.get("accept"), version: req.headers.get("x-github-api-version") });
      const p = u.pathname;
      if (p === "/user/repos") {
        const page = Number(u.searchParams.get("page") ?? "1");
        const headers: Record<string, string> = {};
        if (page < 3) headers.link = `<${u.origin}/user/repos?affiliation=owner&per_page=100&sort=full_name&page=${page + 1}>; rel="next"`;
        return json(repoPages[page - 1], { headers });
      }
      if (p === "/users/me/repos") return json(repoPages[0]);
      if (p === "/notifications") return json({ message: "Resource not accessible by personal access token" }, { status: 403 });
      if (p === "/repos/me/alpha/issues")
        return json([
          { number: 1, title: "Bug", state: "open", html_url: "h1", user: { login: "u" }, labels: [{ name: "bug" }], created_at: "c", updated_at: "u" },
          { number: 2, title: "PR", state: "closed", html_url: "h2", user: { login: "u" }, labels: [], created_at: "c", updated_at: "u", pull_request: { merged_at: "2026-12-02T00:00:00Z" } },
        ]);
      if (p === "/repos/me/alpha/dependabot/alerts")
        return json([
          {
            number: 7,
            state: "open",
            html_url: "https://github.com/me/alpha/security/dependabot/7",
            created_at: "2026-11-30T00:00:00Z",
            dependency: { package: { ecosystem: "npm", name: "lodash" }, manifest_path: "package.json", scope: "runtime" },
            security_advisory: { ghsa_id: "GHSA-p6mc-m468-83gw", cve_id: "CVE-2020-8203", summary: "Prototype pollution", severity: "high" },
            security_vulnerability: { severity: "high", vulnerable_version_range: "< 4.17.19", first_patched_version: { identifier: "4.17.19" } },
          },
        ]);
      if (p === "/repos/me/zeta/dependabot/alerts") return json({ message: "Dependabot alerts are disabled for this repository." }, { status: 403 });
      if (p === "/repos/me/alpha/code-scanning/alerts") return json({ message: "no analysis found" }, { status: 404 });
      if (p === "/repos/me/zeta/code-scanning/alerts") return json([]);
      if (p === "/repos/me/alpha/secret-scanning/alerts") return json({ message: "Secret scanning is disabled on this repository." }, { status: 404 });
      if (p === "/repos/me/zeta/secret-scanning/alerts")
        return json([{ number: 3, state: "open", secret_type: "github_personal_access_token", secret_type_display_name: "GitHub PAT", secret: "ghp_SUPERSECRETVALUE", html_url: "s3", created_at: "c" }]);
      if (p === "/repos/me/alpha/contents/package.json")
        return json({ type: "file", encoding: "base64", path: "package.json", sha: "abc", size: fileText.length, content: Buffer.from(fileText).toString("base64").replace(/(.{20})/g, "$1\n") });
      if (p === "/repos/me/alpha/contents/sub%20dir/a.lock") return json({ type: "file", encoding: "base64", path: "sub dir/a.lock", sha: "d", size: 3, content: Buffer.from("abc").toString("base64") });
      if (p === "/repos/me/alpha/contents/src") return json([{ type: "file", name: "x" }]);
      return json({ message: "Not Found" }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));
  const apiBase = `http://127.0.0.1:${server.port}`;
  const http = new ReadOnlyHttpClient({ isAllowedIp: allowLocal });
  const gh = new GitHubReadOnlyClient(http, { token: "t0ken", apiBase });

  test("lists owned repos across 3 pages, excluding archived, forks and excludeRepos", async () => {
    const res = await gh.listOwnedActiveRepos({ excludeRepos: ["xjetry/weir"] });
    expect(res.pages).toBe(3);
    expect(res.truncated).toBe(false);
    expect(res.repos.map((r) => r.fullName)).toEqual(["me/alpha", "me/zeta"]);
    expect(res.repos[0]).toEqual({
      fullName: "me/alpha",
      name: "alpha",
      owner: "me",
      stars: 12,
      archived: false,
      fork: false,
      private: false,
      defaultBranch: "master",
      htmlUrl: "https://github.com/me/alpha",
      pushedAt: "2026-12-01T00:00:00Z",
    });
    const first = requests.find((r) => r.url.startsWith("/user/repos"));
    expect(first).toMatchObject({ url: "/user/repos?affiliation=owner&per_page=100&sort=full_name", auth: "Bearer t0ken", accept: "application/vnd.github+json", version: "2022-11-28" });
    expect(requests.filter((r) => r.url.startsWith("/user/repos")).length).toBe(3);
  });

  test("without a token falls back to the public owner listing", async () => {
    const anon = new GitHubReadOnlyClient(http, { apiBase });
    const res = await anon.listOwnedActiveRepos({ owner: "me" });
    expect(res.repos.map((r) => r.fullName)).toEqual(["me/alpha"]);
    expect(requests.at(-1)?.auth).toBeNull();
    await expect(anon.listOwnedActiveRepos()).rejects.toThrow("owner");
    const gap = await anon.listDependabotAlerts("me/alpha");
    expect(gap).toEqual({ ok: false, gap: { area: "dependabot", repo: "me/alpha", reason: "未配置 GitHub 凭据，无法查询" } });
    // A gap is a record without a reader at hand: it is worded in the installation's default locale.
    setDefaultLocale("en");
    expect(await anon.listDependabotAlerts("me/alpha")).toEqual({ ok: false, gap: { area: "dependabot", repo: "me/alpha", reason: "No GitHub credential is configured, so this was not checked" } });
  });

  test("security alerts: data when allowed, explicit CoverageGap on 403/404", async () => {
    const dep = await gh.listDependabotAlerts("me/alpha");
    expect(dep.ok).toBe(true);
    if (dep.ok) {
      expect(dep.items).toHaveLength(1);
      expect(dep.items[0]).toMatchObject({ number: 7, severity: "high", ghsaId: "GHSA-p6mc-m468-83gw", cveId: "CVE-2020-8203", packageName: "lodash", patchedVersion: "4.17.19" });
    }
    const depGap = await gh.listDependabotAlerts("me/zeta");
    expect(depGap).toEqual({ ok: false, gap: { area: "dependabot", repo: "me/zeta", status: 403, reason: "无权限或功能未启用（Dependabot alerts are disabled for this repository.）" } });
    setDefaultLocale("en");
    expect(await gh.listDependabotAlerts("me/zeta")).toMatchObject({
      ok: false, gap: { status: 403, reason: "No permission, or the feature is not enabled (Dependabot alerts are disabled for this repository.)" },
    });
    setDefaultLocale("zh-CN");

    const cs = await gh.listCodeScanningAlerts("me/alpha");
    expect(cs.ok).toBe(false);
    if (!cs.ok) expect(cs.gap).toMatchObject({ area: "code-scanning", repo: "me/alpha", status: 404 });
    expect(await gh.listCodeScanningAlerts("me/zeta")).toEqual({ ok: true, items: [], pages: 1, truncated: false });

    const ssGap = await gh.listSecretScanningAlerts("me/alpha");
    expect(ssGap).toMatchObject({ ok: false, gap: { area: "secret-scanning", status: 404 } });
    const ss = await gh.listSecretScanningAlerts("me/zeta");
    expect(ss.ok).toBe(true);
    expect(JSON.stringify(ss)).not.toContain("SUPERSECRET");
    if (ss.ok) expect(ss.items[0]).toMatchObject({ number: 3, secretType: "github_personal_access_token" });

    const notif = await gh.listNotificationsSince("2026-12-06T01:00:00Z");
    expect(notif).toMatchObject({ ok: false, gap: { area: "notifications", status: 403 } });
    expect(requests.some((r) => r.url === "/notifications?all=false&since=2026-12-06T01%3A00%3A00Z&per_page=50")).toBe(true);
  });

  test("network failure becomes a gap, never an empty list", async () => {
    const dead = new GitHubReadOnlyClient(new ReadOnlyHttpClient({ isAllowedIp: allowLocal, timeoutMs: 2000 }), { token: "x", apiBase: "http://127.0.0.1:1" });
    const res = await dead.listDependabotAlerts("me/alpha");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.gap.reason).toContain("请求失败");
  });

  test("issues and pull requests are split", async () => {
    const res = await gh.listRepoIssuesAndPrsSince("me/alpha", "2026-12-06T00:00:00Z");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.issues.map((i) => i.number)).toEqual([1]);
      expect(res.pullRequests.map((i) => i.number)).toEqual([2]);
      expect(res.pullRequests[0]?.mergedAt).toBe("2026-12-02T00:00:00Z");
      expect(res.issues[0]?.labels).toEqual(["bug"]);
    }
    await expect(gh.listRepoIssuesAndPrsSince("me/../x", "2026-01-01T00:00:00Z")).rejects.toThrow("Invalid repository name");
  });

  test("readRepoFile decodes base64, caps size and rejects traversal", async () => {
    const f = await gh.readRepoFile("me/alpha", "package.json");
    expect(f).toEqual({ ok: true, path: "package.json", sha: "abc", size: fileText.length, content: fileText, truncated: false });
    const capped = await gh.readRepoFile("me/alpha", "package.json", { maxBytes: 10 });
    expect(capped).toMatchObject({ ok: true, content: fileText.slice(0, 10), truncated: true });
    expect(await gh.readRepoFile("me/alpha", "sub dir/a.lock")).toMatchObject({ ok: true, content: "abc" });
    expect(await gh.readRepoFile("me/alpha", "src")).toMatchObject({ ok: false, gap: { area: "repo-file" } });
    expect(await gh.readRepoFile("me/alpha", "missing.txt")).toMatchObject({ ok: false, gap: { status: 404 } });
    const before = requests.length;
    for (const bad of ["../secrets", "a/../../b", "/etc/passwd", "a\\b", "", "a//b", "./x"]) {
      await expect(gh.readRepoFile("me/alpha", bad)).rejects.toThrow("Invalid file path");
    }
    expect(requests.length).toBe(before);
  });
});

describe("AdvisoryLookupClient against mock OSV / GHSA / NVD / KEV", () => {
  let kevFetches = 0;
  let kevDown = false;
  const ghsaId = "GHSA-p6mc-m468-83gw";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      const p = u.pathname;
      if (p === `/gh/advisories/${ghsaId}`)
        return json({
          ghsa_id: ghsaId,
          cve_id: "CVE-2020-8203",
          summary: "Prototype Pollution in lodash",
          severity: "high",
          cvss: { score: 7.4 },
          published_at: "2020-07-15T00:00:00Z",
          withdrawn_at: null,
          html_url: `https://github.com/advisories/${ghsaId}`,
          references: ["https://nvd.nist.gov/vuln/detail/CVE-2020-8203"],
          vulnerabilities: [{ package: { ecosystem: "npm", name: "lodash" }, vulnerable_version_range: "< 4.17.19", first_patched_version: "4.17.19" }],
        });
      if (p === `/osv/v1/vulns/${ghsaId}` || p === "/osv/v1/vulns/CVE-2020-8203")
        return json({
          id: ghsaId,
          aliases: ["CVE-2020-8203"],
          summary: "Prototype Pollution in lodash",
          published: "2020-07-15T00:00:00Z",
          affected: [{ package: { ecosystem: "npm", name: "lodash" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "4.17.19" }] }] }],
          references: [{ type: "WEB", url: "https://github.com/lodash/lodash/issues/4874" }],
        });
      if (p === "/osv/v1/vulns/CVE-2021-44228") return json({ message: "Bug not found." }, { status: 404 });
      if (p === "/osv/v1/vulns/PYSEC-2099-1") return json({ message: "internal" }, { status: 500 });
      if (p === "/nvd/rest/json/cves/2.0") {
        const id = u.searchParams.get("cveId");
        if (id === "CVE-2020-8203")
          return json({
            totalResults: 1,
            vulnerabilities: [
              {
                cve: {
                  id,
                  published: "2020-07-15T17:15:11.797",
                  vulnStatus: "Analyzed",
                  descriptions: [{ lang: "en", value: "Prototype pollution in zipObjectDeep" }],
                  metrics: { cvssMetricV31: [{ cvssData: { baseScore: 7.4, baseSeverity: "HIGH", vectorString: "CVSS:3.1/AV:N" } }] },
                  references: [{ url: "https://example.org/ref" }],
                },
              },
            ],
          });
        if (id === "CVE-2021-44228") return json({ message: "rate limited" }, { status: 503 });
        return json({ totalResults: 0, vulnerabilities: [] });
      }
      if (p === "/kev.json") {
        kevFetches++;
        if (kevDown) return json({ message: "down" }, { status: 502 });
        return json({
          catalogVersion: "2026.12.06",
          vulnerabilities: [
            { cveID: "CVE-2021-44228", vendorProject: "Apache", product: "Log4j2", vulnerabilityName: "Log4Shell", dateAdded: "2021-12-10", dueDate: "2021-12-24", knownRansomwareCampaignUse: "Known" },
          ],
        });
      }
      return json({ message: "Not Found" }, { status: 404 });
    },
  });
  afterAll(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  let now = 1_000_000;
  const client = new AdvisoryLookupClient(new ReadOnlyHttpClient({ isAllowedIp: allowLocal }), {
    githubApiBase: `${base}/gh`,
    osvApiBase: `${base}/osv`,
    nvdApiBase: `${base}/nvd`,
    kevUrl: `${base}/kev.json`,
    now: () => now,
  });

  test("single-source lookups", async () => {
    const g = await client.lookupGhsa(ghsaId);
    expect(g).toMatchObject({ ok: true, data: { ghsaId, cveId: "CVE-2020-8203", severity: "high", cvssScore: 7.4, affected: [{ name: "lodash", patched: "4.17.19" }] } });
    const o = await client.lookupOsv("CVE-2020-8203");
    expect(o).toMatchObject({ ok: true, data: { aliases: ["CVE-2020-8203"] } });
    const n = await client.lookupNvd("cve-2020-8203");
    expect(n).toMatchObject({ ok: true, data: { cveId: "CVE-2020-8203", baseScore: 7.4, baseSeverity: "HIGH" } });
    expect(await client.lookupNvd("CVE-2099-0001")).toMatchObject({ ok: false, gap: { area: "nvd", status: 404 } });
    expect(await client.lookupGhsa("GHSA-../../x")).toMatchObject({ ok: false, gap: { area: "ghsa" } });
  });

  test("CISA KEV is cached for 6 hours and failures are gaps", async () => {
    kevFetches = 0;
    expect(await client.isInCisaKev("CVE-2021-44228")).toMatchObject({ inKev: true, entry: { product: "Log4j2", knownRansomwareCampaignUse: "Known" } });
    expect(await client.isInCisaKev("cve-2020-8203")).toEqual({ inKev: false });
    expect(kevFetches).toBe(1);
    now += 7 * 60 * 60 * 1000;
    kevDown = true;
    const down = await client.isInCisaKev("CVE-2021-44228");
    expect(down.inKev).toBe(false);
    expect(down.gap).toMatchObject({ area: "cisa-kev", status: 502 });
    expect(kevFetches).toBe(2);
    kevDown = false;
    expect(await client.isInCisaKev("CVE-2021-44228")).toMatchObject({ inKev: true });
  });

  test("unified GHSA lookup cross-checks every source", async () => {
    const r = await client.lookupAdvisory(ghsaId);
    expect(r).toMatchObject({
      id: ghsaId,
      ghsaId,
      cveIds: ["CVE-2020-8203"],
      severity: "high",
      cvssScore: 7.4,
      inKev: false,
      withdrawn: false,
      sources: { ghsa: "ok", osv: "ok", nvd: "ok", kev: "ok" },
      gaps: [],
    });
    expect(r.affected[0]).toMatchObject({ ecosystem: "npm", name: "lodash", patched: "4.17.19" });
  });

  test("unified CVE lookup reports partial failures explicitly", async () => {
    const r = await client.lookupAdvisory("cve-2021-44228");
    expect(r.id).toBe("CVE-2021-44228");
    expect(r.inKev).toBe(true);
    expect(r.kevEntries[0]?.vulnerabilityName).toBe("Log4Shell");
    expect(r.sources).toEqual({ ghsa: "skipped", osv: "not_found", nvd: "error", kev: "ok" });
    expect(r.gaps.map((g) => [g.area, g.status])).toEqual([
      ["osv", 404],
      ["nvd", 503],
    ]);

    const viaCve = await client.lookupAdvisory("CVE-2020-8203");
    expect(viaCve.ghsaId).toBe(ghsaId);
    expect(viaCve.sources).toEqual({ ghsa: "ok", osv: "ok", nvd: "ok", kev: "ok" });

    const other = await client.lookupAdvisory("PYSEC-2099-1");
    expect(other.sources).toEqual({ ghsa: "skipped", osv: "error", nvd: "skipped", kev: "skipped" });
    expect(other.inKev).toBeNull();
    expect(other.gaps[0]).toMatchObject({ area: "osv", status: 500 });
  });
});

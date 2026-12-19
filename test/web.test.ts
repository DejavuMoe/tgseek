import { afterAll, describe, expect, test } from "bun:test";
import { decodeEntities, extractArticle, htmlToText, parseFeed } from "../src/web/extract";
import { errorText } from "../src/i18n";
import { FetchError, WebFetcher } from "../src/web/fetch";
import { assertPublicUrl, BlockedUrlError, isPublicIp } from "../src/web/ssrf";

describe("SSRF address policy", () => {
  test("classifies IPv4", () => {
    for (const ip of ["93.184.216.34", "1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1"]) expect(isPublicIp(ip)).toBe(true);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.5.5", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "192.0.2.10"]) {
      expect(isPublicIp(ip)).toBe(false);
    }
  });

  test("classifies IPv6 including embedded IPv4", () => {
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888"]) expect(isPublicIp(ip)).toBe(true);
    for (const ip of ["::1", "::", "fe80::1", "fd00::1", "fc12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "2001:db8::1", "::ffff:7f00:1"]) {
      expect(isPublicIp(ip)).toBe(false);
    }
    expect(isPublicIp("::ffff:93.184.216.34")).toBe(true);
    expect(isPublicIp("not-an-ip")).toBe(false);
  });

  test("assertPublicUrl blocks schemes, credentials, internal names and private resolutions", async () => {
    const lookup = async (host: string) => (host === "evil.example" ? ["10.0.0.5"] : host === "mixed.example" ? ["93.184.216.34", "127.0.0.1"] : ["93.184.216.34"]);
    const blocked = async (url: string) => expect(assertPublicUrl(new URL(url), lookup)).rejects.toBeInstanceOf(BlockedUrlError);
    await blocked("ftp://example.com/");
    await blocked("http://user:pw@example.com/");
    await blocked("http://localhost:8080/");
    await blocked("http://printer.local/");
    await blocked("http://127.0.0.1/");
    await blocked("http://2130706433/"); // decimal 127.0.0.1, normalized by URL
    await blocked("http://[::1]/");
    await blocked("http://169.254.169.254/latest/meta-data/");
    await blocked("http://evil.example/");
    await blocked("http://mixed.example/");
    await expect(assertPublicUrl(new URL("https://example.com/feed"), lookup)).resolves.toBeUndefined();
  });
});

test("a JSON endpoint is read as text by the clean fetch; feeds and connectors stay strict", async () => {
  const body = JSON.stringify({ name: "tgseek", note: "a <b>tag</b> stays as written" });
  const web = new WebFetcher({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (_url, init) => {
      accepts.push(new Headers(init?.headers).get("accept") ?? "");
      return new Response(body, { headers: { "content-type": "application/json; charset=utf-8" } });
    },
  });
  const accepts: string[] = [];
  expect(await web.fetchClean("https://api.example/v1/info")).toMatchObject({ kind: "article", text: JSON.stringify(JSON.parse(body), null, 2), truncated: false });
  await expect(web.fetchClean("https://api.example/v1/info", "rss")).rejects.toThrow();
  await expect(web.fetchDocument("https://api.example/v1/info")).rejects.toThrow("application/json");
  expect(accepts[0]).toContain("application/json");
  expect(accepts.at(-1)).not.toContain("application/json");
});

test("clean HTML resolves image URLs after redirects and filters duplicates and decorative images", async () => {
  const html = '<meta property="og:image" content="/cover.jpg?a=1&amp;b=2">' +
    '<meta content="//cdn.example/card.webp" name="twitter:image">' +
    '<img src="/cover.jpg?a=1&amp;b=2#duplicate"><img data-src="wrong.png" src="article.png">' +
    '<img width="1" src="tracker.png"><img src="data:image/png;base64,AAAA"><img src="logo.svg?dark=1">' +
    '<img src="/pixel.gif"><script>const image = \'<img src="/fake.png">\';</script>' +
    Array.from({ length: 15 }, (_, i) => '<img src="/photo-' + i + '.png">').join("");
  const web = new WebFetcher({
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url) => url.pathname === "/start"
      ? Response.redirect("https://article.example/posts/current")
      : new Response(html, { headers: { "content-type": "text/html" } }),
  });
  const result = await web.fetchClean("https://article.example/start");
  expect(result.images).toEqual([
    "https://article.example/cover.jpg?a=1&b=2",
    "https://cdn.example/card.webp",
    "https://article.example/posts/article.png",
    ...Array.from({ length: 7 }, (_, i) => "https://article.example/photo-" + i + ".png"),
  ]);
});

test("tweet photos and text use the configured proxy, including HTML fallback", async () => {
  const proxy = "http://proxy.example";
  const seen: string[] = [];
  const images = Array.from({ length: 10 }, (_, i) => "https://pbs.twimg.com/media/" + i + ".jpg");
  const web = new WebFetcher({
    proxy, remoteDns: true,
    fetchImpl: async (url, init) => {
      seen.push(url.href);
      expect(init.proxy).toBe(proxy);
      if (url.hostname !== "api.fxtwitter.com") return new Response('<img src="/fallback.png">');
      if (url.pathname.endsWith("/2")) return new Response(null, { status: 503 });
      return Response.json({ tweet: { text: "正文", media: { photos: [...images, images[0], "https://pbs.twimg.com/media/extra.jpg"].map((url) => ({ url })) } } });
    },
  });
  const tweet = "https://x.com/user/status/1/photo/3";
  expect(await web.fetchClean(tweet)).toMatchObject({ url: tweet, images, text: "正文" });
  expect(await web.fetchClean("https://twitter.com/user/status/2")).toMatchObject({
    images: ["https://twitter.com/fallback.png"],
  });
  expect(seen).toEqual([
    "https://api.fxtwitter.com/user/status/1",
    "https://api.fxtwitter.com/user/status/2",
    "https://twitter.com/user/status/2",
  ]);
});

test("a timed-out tweet lookup cannot start a fresh fallback request", async () => {
  const seen: string[] = [];
  const web = new WebFetcher({
    timeoutMs: 10,
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url, { signal }) => {
      seen.push(url.hostname);
      signal?.throwIfAborted();
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      return new Response(null, { status: 503 });
    },
  });
  await expect(web.fetchClean("https://x.com/user/status/1")).rejects.toThrow();
  expect(seen).toEqual(["api.fxtwitter.com"]);
});

describe("extraction", () => {
  test("decodes entities and flattens HTML", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &#x4F60;&#22909; &hellip; &unknown;")).toBe("a & b <c> 你好 … &unknown;");
    expect(htmlToText("<p>第一段<br>换行</p><script>alert(1)</script><ul><li>甲</li><li>乙</li></ul>")).toBe("第一段\n换行\n\n甲\n\n乙");
  });

  test("parses RSS 2.0 with CDATA and escaped HTML", () => {
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>
      <item><title><![CDATA[Post <One>]]></title><link>/p/1</link><guid>p1</guid><pubDate>Mon, 07 Dec 2026 10:00:00 GMT</pubDate>
        <description>&lt;p&gt;Hello &lt;b&gt;world&lt;/b&gt;&lt;/p&gt;</description></item>
      <item><title>Two</title><guid isPermaLink="true">https://blog.example/p/2</guid><description>Second</description></item>
    </channel></rss>`;
    const feed = parseFeed(rss, "https://blog.example/feed.xml");
    expect(feed?.title).toBe("Blog");
    expect(feed?.items[0]).toMatchObject({ id: "p1", title: "Post <One>", link: "https://blog.example/p/1", summary: "Hello world" });
    expect(feed?.items[1]).toMatchObject({ id: "https://blog.example/p/2", link: "https://blog.example/p/2" });
  });

  test("parses Atom with alternate links", () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Atom Feed</title>
      <entry><title>Entry</title><id>urn:1</id><link rel="self" href="/self"/><link rel="alternate" href="https://a.example/e1"/>
      <updated>2026-12-07T00:00:00Z</updated><summary type="html">&lt;i&gt;sum&lt;/i&gt;</summary></entry></feed>`;
    expect(parseFeed(atom, "https://a.example/")).toEqual({
      title: "Atom Feed",
      items: [{ id: "urn:1", title: "Entry", link: "https://a.example/e1", published: "2026-12-07T00:00:00Z", summary: "sum" }],
    });
    expect(parseFeed("<html><body>hi</body></html>", "https://a.example/")).toBeNull();
  });

  test("extracts the article region and metadata", () => {
    const html = `<html><head><title>T</title><meta property="og:title" content="OG &amp; Title"><meta name="description" content="Desc"></head>
      <body><nav>menu</nav><header>head</header><article><h1>Heading</h1><p>Body text.</p></article><footer>foot</footer></body></html>`;
    expect(extractArticle(html)).toEqual({ title: "OG & Title", description: "Desc", text: "Heading\n\nBody text.", clipped: false });
  });

  const prose = (label: string, n = 4) => Array.from({ length: n }, (_, i) => `<p>${label} paragraph ${i} has enough words in it to count as prose, with a comma or two.</p>`).join("");

  test("without an article element the container with the densest prose is the page", () => {
    const html = `<html><body>
      <div id="top"><a href="/">Home</a> <a href="/a">Section A</a> <a href="/b">Section B</a> <a href="/c">Section C</a></div>
      <div class="layout">
        <div class="content"><h1>Story</h1>${prose("story")}
          <div class="share-buttons"><a href="#">Share on X</a> <a href="#">Share by mail</a></div>
          <div class="post-related"><p>Related: something else entirely that is long enough to look like prose.</p></div>
        </div>
        <div class="sidebar"><p>Sidebar text that is also quite long and wordy, enough to be counted as prose here.</p></div>
        <div class="links"><a href="/1">One more link to another page</a><a href="/2">Yet another link to another page</a></div>
      </div>
      <div class="page-footer">Copyright and legal text that goes on for a while, long enough to be prose too.</div>
    </body></html>`;
    const { text } = extractArticle(html);
    expect(text).toStartWith("Story\n\nstory paragraph 0");
    expect(text).toContain("story paragraph 3");
    for (const noise of ["Home", "Share on X", "Related:", "Sidebar text", "One more link", "Copyright"]) expect(text).not.toContain(noise);
  });

  test("one article that dwarfs the others is the page; articles of a kind are a list", () => {
    const story = `<body><article class="post">${prose("main", 6)}</article>
      <section id="comments"><article>First comment, short.</article><article>Second comment, short.</article></section></body>`;
    const one = extractArticle(story).text;
    expect(one).toContain("main paragraph 5");
    expect(one).not.toContain("comment");
    const list = extractArticle(`<body><article>${prose("alpha", 2)}</article><article>${prose("beta", 2)}</article><article>${prose("gamma", 2)}</article></body>`).text;
    for (const label of ["alpha paragraph 1", "beta paragraph 1", "gamma paragraph 1"]) expect(list).toContain(label);
  });

  test("link lists and page furniture inside the main region are left out, the bulk of it never", () => {
    const html = `<body><main><h1>Guide</h1>${prose("guide")}
      <div class="toc-links"><a href="#a">Jump to the first chapter</a><a href="#b">Jump to the second chapter</a></div>
      <div id="newsletter"><p>Subscribe to our newsletter to get more of this in your inbox every week.</p></div>
      <div class="note"><p>A note with <a href="/x">one link</a> in a sentence stays, because it is mostly text.</p></div></main></body>`;
    const { text } = extractArticle(html);
    expect(text).toContain("guide paragraph 3");
    expect(text).toContain("A note with one link");
    expect(text).not.toContain("Jump to");
    expect(text).not.toContain("Subscribe");
    // A page that is all links (an index) is still returned rather than emptied.
    const index = `<body><main><div class="nav-list">${Array.from({ length: 6 }, (_, i) => `<a href="/${i}">Entry number ${i} of the index</a>`).join(" ")}</div></main></body>`;
    expect(extractArticle(index).text).toContain("Entry number 5");
  });

  test("a short page, unclosed cells and stray closing tags fall back to the whole body", () => {
    expect(extractArticle("<body><div>Short.</div><div>Also short.</div></body>").text).toBe("Short.\n\nAlso short.");
    expect(extractArticle("<table><tr><td>One cell<td>Next cell</tr></table></div></section>").text).toContain("Next cell");
    expect(extractArticle("plain text, no tags at all").text).toBe("plain text, no tags at all");
    expect(extractArticle(`<body><div>${"x".repeat(500)}</div></body>`, 100).text).toBe(`${"x".repeat(99)}…`);
  });
});

describe("WebFetcher page cache", () => {
  function counting(over: ConstructorParameters<typeof WebFetcher>[0] = {}) {
    const clock = { now: 1_000_000 };
    const hits: string[] = [];
    const web = new WebFetcher({
      lookup: async () => ["93.184.216.34"],
      now: () => clock.now,
      fetchImpl: async (url) => {
        hits.push(url.pathname);
        return new Response(`<body><article>${url.pathname} ${"long text ".repeat(3000)}</article></body>`, { headers: { "content-type": "text/html" } });
      },
      ...over,
    });
    return { web, hits, clock };
  }

  test("a page asked for with the cache is fetched once in ten minutes; without it every time", async () => {
    const { web, hits, clock } = counting();
    const first = await web.fetchClean("https://c.example/a", "auto", undefined, { cache: true, full: true });
    expect(first.text.length).toBeGreaterThan(12_000);
    expect(await web.fetchClean("https://c.example/a", "auto", undefined, { cache: true, full: true })).toBe(first);
    expect(hits).toEqual(["/a"]);
    // The short form, another mode and a plain request are their own fetches.
    expect((await web.fetchClean("https://c.example/a", "auto", undefined, { cache: true })).text.length).toBe(12_000);
    await web.fetchClean("https://c.example/a", "article", undefined, { cache: true, full: true });
    await web.fetchClean("https://c.example/a");
    expect(hits).toHaveLength(4);
    clock.now += 10 * 60_000;
    await web.fetchClean("https://c.example/a", "auto", undefined, { cache: true, full: true });
    expect(hits).toHaveLength(5);
  });

  test("a page is kept per route: one fetched directly is not handed out once a proxy is in use", async () => {
    let proxy: string | undefined;
    const { web, hits } = counting({ route: () => ({ remoteDns: false, unavailable: false, directAccess: "all", ...(proxy ? { proxy } : {}) }) });
    const direct = await web.fetchClean("https://c.example/r", "auto", undefined, { cache: true });
    proxy = "http://127.0.0.1:9";
    const proxied = await web.fetchClean("https://c.example/r", "auto", undefined, { cache: true });
    expect(proxied).not.toBe(direct);
    expect(hits).toEqual(["/r", "/r"]);
    expect(await web.fetchClean("https://c.example/r", "auto", undefined, { cache: true })).toBe(proxied);
    proxy = undefined;
    expect(await web.fetchClean("https://c.example/r", "auto", undefined, { cache: true })).toBe(direct);
    expect(hits).toHaveLength(2);
  });

  test("a kept page is not handed to a request the access rules refuse, and failures are not kept", async () => {
    const { web, hits } = counting({ directAccess: "owner" });
    await web.fetchClean("https://c.example/p", "auto", undefined, { cache: true, byOwner: true });
    await expect(web.fetchClean("https://c.example/p", "auto", undefined, { cache: true })).rejects.toBeInstanceOf(FetchError);
    expect(hits).toEqual(["/p"]);
    // The same rule decides whether the tool is offered at all.
    expect(web.allows({ byOwner: true })).toBe(true);
    expect(web.allows()).toBe(false);
    expect(new WebFetcher({ route: () => ({ remoteDns: false, unavailable: true, directAccess: "none" }) }).allows({ byOwner: true })).toBe(false);

    let fail = true;
    const flaky = new WebFetcher({
      lookup: async () => ["93.184.216.34"],
      fetchImpl: async () => (fail ? new Response("no", { status: 500 }) : new Response("<body><main>fine now</main></body>", { headers: { "content-type": "text/html" } })),
    });
    await expect(flaky.fetchClean("https://c.example/f", "auto", undefined, { cache: true })).rejects.toBeInstanceOf(FetchError);
    fail = false;
    expect((await flaky.fetchClean("https://c.example/f", "auto", undefined, { cache: true })).text).toBe("fine now");
  });

  test("the cache holds a bounded number of pages", async () => {
    const { web, hits } = counting();
    for (let i = 0; i < 30; i++) await web.fetchClean(`https://c.example/${i}`, "auto", undefined, { cache: true });
    await web.fetchClean("https://c.example/29", "auto", undefined, { cache: true });
    await web.fetchClean("https://c.example/0", "auto", undefined, { cache: true });
    expect(hits).toHaveLength(31);
  });
});

describe("WebFetcher against a local server", () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/feed") return new Response("<rss><channel><title>F</title><item><title>A</title><link>https://x.example/a</link></item></channel></rss>", { headers: { "content-type": "application/rss+xml" } });
      if (path === "/page") return new Response("<html><title>P</title><body><main>Main text</main></body></html>", { headers: { "content-type": "text/html; charset=utf-8" } });
      if (path === "/redirect") return new Response(null, { status: 302, headers: { location: "/page" } });
      if (path === "/to-metadata") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
      if (path === "/loop") return new Response(null, { status: 302, headers: { location: "/loop" } });
      if (path === "/image") return new Response("x", { headers: { "content-type": "image/png" } });
      if (path === "/big") return new Response("<html><body>" + "x".repeat(5000) + "</body></html>", { headers: { "content-type": "text/html" } });
      return new Response("nope", { status: 404 });
    },
  });
  afterAll(() => server.stop(true));
  const base = `http://127.0.0.1:${server.port}`;
  // Loopback is allowed only for this local server; 169.254.x stays blocked.
  const fetcher = new WebFetcher({ isAllowedIp: (ip) => ip === "127.0.0.1" || isPublicIp(ip), maxBytes: 1000 });

  test("feeds and articles", async () => {
    const feed = await fetcher.fetchClean(`${base}/feed`);
    expect(feed).toMatchObject({ kind: "feed", title: "F", items: [{ title: "A", link: "https://x.example/a" }] });
    const page = await fetcher.fetchClean(`${base}/redirect`);
    expect(page).toMatchObject({ kind: "article", title: "P", text: "Main text", url: `${base}/page` });
    await expect(fetcher.fetchClean(`${base}/page`, "rss")).rejects.toBeInstanceOf(FetchError);
  });

  test("redirects are re-validated and bounded", async () => {
    await expect(fetcher.fetchClean(`${base}/to-metadata`)).rejects.toBeInstanceOf(BlockedUrlError);
    const loop = await fetcher.fetchClean(`${base}/loop`).catch((e: unknown) => e);
    expect(loop).toBeInstanceOf(FetchError);
    expect((loop as Error).message).toBe("Too many redirects");
    expect(errorText(loop, "zh-CN")).toBe("重定向次数过多");
  });

  test("rejects binary content and caps the body", async () => {
    await expect(fetcher.fetchClean(`${base}/image`)).rejects.toThrow("Unsupported content type");
    await expect(fetcher.fetchClean(`${base}/missing`)).rejects.toThrow("HTTP 404");
    const big = await fetcher.fetchDocument(`${base}/big`);
    expect(big.truncated).toBe(true);
    expect(big.body.length).toBe(1000);
  });

  test("the default policy refuses loopback", async () => {
    await expect(new WebFetcher().fetchClean(`${base}/page`)).rejects.toBeInstanceOf(BlockedUrlError);
  });
});

describe("WebFetcher connects to the address it checked", () => {
  const page = `<body><article>${"pinned text ".repeat(40)}</article></body>`;

  test("a name is resolved once; the request goes to that address under the page's own name", async () => {
    const hosts: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        hosts.push(req.headers.get("host") ?? "");
        return new Response(page, { headers: { "content-type": "text/html" } });
      },
    });
    try {
      const lookups: string[] = [];
      // The name exists nowhere: only the pinned address can reach the server.
      const web = new WebFetcher({ lookup: async (host) => (lookups.push(host), ["127.0.0.1"]), isAllowedIp: () => true });
      const result = await web.fetchClean(`http://pinned.test:${server.port}/a`);
      expect(result.url).toBe(`http://pinned.test:${server.port}/a`);
      expect(result.text).toContain("pinned text");
      expect(hosts).toEqual([`pinned.test:${server.port}`]);
      expect(lookups).toEqual(["pinned.test"]);
    } finally {
      await server.stop(true);
    }
  });

  test("the TLS name and the Host header stay the page's; every redirect hop is pinned anew", async () => {
    const seen: Array<{ host: string; serverName?: string; header?: string }> = [];
    const addresses: Record<string, string[]> = { "a.example": ["2001:db8::1", "93.184.216.34"], "b.example": ["2606:2800:220:1:248:1893:25c8:1946"] };
    const web = new WebFetcher({
      pin: true,
      lookup: async (host) => addresses[host] ?? [],
      isAllowedIp: () => true,
      fetchImpl: async (url, init) => {
        seen.push({ host: url.host, serverName: init.tls?.serverName, header: (init.headers as Record<string, string>).host });
        return url.pathname === "/go"
          ? new Response(null, { status: 302, headers: { location: "https://b.example:8443/there" } })
          : new Response(page, { headers: { "content-type": "text/html" } });
      },
    });
    expect((await web.fetchClean("https://a.example/go")).url).toBe("https://b.example:8443/there");
    expect(seen).toEqual([
      { host: "93.184.216.34", serverName: "a.example", header: "a.example" },
      { host: "[2606:2800:220:1:248:1893:25c8:1946]:8443", serverName: "b.example", header: "b.example:8443" },
    ]);
    // An address literal, and a proxy that resolves names itself, leave nothing to pin.
    seen.length = 0;
    const remote = new WebFetcher({
      pin: true, proxy: "socks5h://127.0.0.1:9", remoteDns: true, lookup: async () => ["93.184.216.34"],
      fetchImpl: async (url, init) => (seen.push({ host: url.host, serverName: init.tls?.serverName }), new Response(page, { headers: { "content-type": "text/html" } })),
    });
    await remote.fetchClean("https://a.example/x");
    expect(seen).toEqual([{ host: "a.example", serverName: undefined }]);
  });
});

describe("main-content extraction on a page built to be slow", () => {
  test("hundreds of thousands of containers, deep nesting and stray closing tags stay one pass", () => {
    const started = performance.now();
    const siblings = `<body>${'<div class="row"><p>Some words of a paragraph that is long enough to count as prose here.</p></div>'.repeat(60_000)}</body>`;
    expect(extractArticle(siblings).text).toContain("Some words of a paragraph");
    const deep = `<body>${"<div>".repeat(40_000)}${"<p>The innermost text of a very deep page, long enough to count as prose.</p>"}${"</span></li></section>".repeat(40_000)}</body>`;
    expect(extractArticle(deep).text).toContain("The innermost text");
    const furniture = `<body>${'<div class="sidebar"><div><a href="/x">link</a></div></div>'.repeat(30_000)}<article>${"The article itself, with enough words to be the main text. ".repeat(20)}</article></body>`;
    expect(extractArticle(furniture).text).toStartWith("The article itself");
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

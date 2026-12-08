import { afterAll, describe, expect, test } from "bun:test";
import { decodeEntities, extractArticle, htmlToText, parseFeed } from "../src/web/extract";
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
    expect(extractArticle(html)).toEqual({ title: "OG & Title", description: "Desc", text: "Heading\n\nBody text." });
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
    await expect(fetcher.fetchClean(`${base}/loop`)).rejects.toThrow("重定向次数过多");
  });

  test("rejects binary content and caps the body", async () => {
    await expect(fetcher.fetchClean(`${base}/image`)).rejects.toThrow("不支持的内容类型");
    await expect(fetcher.fetchClean(`${base}/missing`)).rejects.toThrow("HTTP 404");
    const big = await fetcher.fetchDocument(`${base}/big`);
    expect(big.truncated).toBe(true);
    expect(big.body.length).toBe(1000);
  });

  test("the default policy refuses loopback", async () => {
    await expect(new WebFetcher().fetchClean(`${base}/page`)).rejects.toBeInstanceOf(BlockedUrlError);
  });
});

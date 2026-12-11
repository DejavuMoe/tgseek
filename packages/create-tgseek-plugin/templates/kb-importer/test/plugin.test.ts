import { expect, test } from "bun:test";
import { sha256Hex } from "@tgseek/sdk";
import { createTestHost } from "@tgseek/sdk/testing";
import plugin from "../src/index";

const PAGES: Record<string, string> = {
  "https://docs.example.com/guide/install": "<h1>Install</h1><p>Run the installer.</p>",
  "https://docs.example.com/faq.html": "<h1>FAQ</h1>",
};
const urls = Object.keys(PAGES);
const http = (request: { url: string }) => (PAGES[request.url] === undefined ? { status: 404 } : PAGES[request.url]!);

test("every listed page becomes a document", async () => {
  const host = await createTestHost(plugin, { http });
  const result = await host.fetchKb("pages", { urls });
  expect(result).toEqual({
    complete: true,
    unchanged: [],
    documents: [
      { path: "guide/install.html", content: PAGES[urls[0]!]!, format: "html", sourceUrl: urls[0]! },
      { path: "faq.html", content: PAGES[urls[1]!]!, format: "html", sourceUrl: urls[1]! },
    ],
  });
  expect(host.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
});

test("a page that did not change is not delivered again", async () => {
  const host = await createTestHost(plugin, { http });
  const previous = new Map([["guide/install.html", sha256Hex(PAGES[urls[0]!]!)], ["faq.html", sha256Hex("an older FAQ")]]);
  const result = await host.fetchKb("pages", { urls }, previous);
  expect(result.unchanged).toEqual(["guide/install.html"]);
  expect(result.documents.map((document) => document.path)).toEqual(["faq.html"]);
  expect(result.complete).toBe(true);
});

test("a page that fails keeps the older documents", async () => {
  const host = await createTestHost(plugin, { http });
  const result = await host.fetchKb("pages", { urls: [...urls, "https://docs.example.com/gone"] });
  expect(result.complete).toBe(false);
  expect(result.documents).toHaveLength(2);
  expect(host.logs).toMatchObject([{ level: "warn", message: "page not fetched", fields: { address: "https://docs.example.com/gone", error: "HTTP 404" } }]);
});

test("a host that is not in the permissions is out of reach", async () => {
  const host = await createTestHost(plugin, { http });
  // The importer reports the page as failed; the request never left the host.
  const result = await host.fetchKb("pages", { urls: ["https://elsewhere.example.org/page"] });
  expect(result).toEqual({ documents: [], unchanged: [], complete: false });
  expect(host.requests).toEqual([]);
  // A source the schema refuses never reaches `fetch`.
  await expect(host.fetchKb("pages", { urls: ["http://docs.example.com/plain"] })).rejects.toThrow();
});

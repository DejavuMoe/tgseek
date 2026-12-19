/**
 * Page Import: a knowledge-base importer.
 *
 * An importer only fetches documents and returns them. The core does the
 * rest: it checks and converts them, indexes them into the folder the operator
 * chose for the source, and removes documents that are gone. The operator
 * adds a source in the console (Knowledge → Sync sources), which renders a
 * form from `sourceSchema` and runs `fetch` on a schedule.
 *
 * HTTP is read-only and limited to the hosts in `permissions.network`: list
 * the hosts your documents live on.
 */
import { defineKbImporter, definePlugin, sha256Hex, z } from "@tgseek/sdk";

const sourceSchema = z.object({
  urls: z.array(z.string().url().startsWith("https://")).min(1).max(50).describe("Pages to import, one address each"),
});

/** Keep a readable path and distinguish URLs that sanitize to the same name. */
function pathOf(address: string): string {
  const url = new URL(address);
  const name = url.pathname.replace(/\/+$/, "").replace(/^\/+/, "").replace(/[^A-Za-z0-9._\-/]/g, "-") || "index";
  const extension = /\.[a-z0-9]{1,5}$/i.exec(name)?.[0] ?? "";
  const stem = name.slice(0, name.length - extension.length);
  return `${stem}-${sha256Hex(url.href).slice(0, 12)}${extension || ".html"}`;
}

export default definePlugin({
  id: "page-import",
  name: "Page Import",
  description: "Keeps chosen web pages in the knowledge base and refreshes them on a schedule.",
  version: "1.0.0",
  risk: "standard",
  category: "productivity",
  permissions: {
    network: ["docs.example.com"],
    storage: ["plugin"],
    automation: ["provider:kb-import"],
  },
  setup(api) {
    api.provide("kb-importer", defineKbImporter({
      id: "pages",
      name: "Web pages",
      description: "A list of pages, fetched again on every run.",
      sourceSchema,
      // Called by the core for one source at a time, with a time limit.
      fetch: async (source, ctx) => {
        const documents = [];
        const unchanged = [];
        const seen = new Set<string>();
        let complete = true;
        for (const address of source.urls) {
          if (ctx.signal.aborted) break;
          const path = pathOf(address);
          if (seen.has(path)) {
            complete = false;
            ctx.log.warn("duplicate document path", { path });
            continue;
          }
          seen.add(path);
          try {
            const page = await ctx.http.getText(address, { signal: ctx.signal });
            if (!page.ok) throw new Error(`HTTP ${page.status}`);
            // `previous` holds what the last successful run delivered: skip a page that did not change.
            if (ctx.previous.get(path) === sha256Hex(page.text)) unchanged.push(path);
            else documents.push({ path, content: page.text, format: "html" as const, sourceUrl: address });
          } catch (err) {
            // One page that fails must not delete the copy the knowledge base already has.
            complete = false;
            ctx.log.warn("page not fetched", { address, error: err instanceof Error ? err.message : String(err) });
          }
        }
        // `complete: true` lets the core remove documents that are no longer listed.
        return { documents, unchanged, complete: complete && !ctx.signal.aborted };
      },
    }));
  },
});

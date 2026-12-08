import { APP_CSS, APP_JS, FAVICON_SVG, INDEX_HTML } from "./assets.generated";

/*
 * Embedded Web Admin Console assets (Svelte 5 + Vite, zero CDN, strict CSP).
 * `assets.generated.ts` is produced by `pnpm run build:ui` (scripts/build-web-admin.ts)
 * as JSON string literals, never String.raw templates (see that script).
 */
const asset = (type: string, body: string) => ({ type: type + "; charset=utf-8", body });
const page = asset("text/html", INDEX_HTML);

export const ADMIN_ASSETS: ReadonlyMap<string, { type: string; body: string }> = new Map([
  ["/", page],
  ["/index.html", page],
  ["/app.css", asset("text/css", APP_CSS)],
  ["/app.js", asset("text/javascript", APP_JS)],
  ["/favicon.svg", asset("image/svg+xml", FAVICON_SVG)],
]);

/** Legacy path browsers probe on their own; redirected to the SVG so the console never logs a 404. */
export const FAVICON_FALLBACK = "/favicon.ico";

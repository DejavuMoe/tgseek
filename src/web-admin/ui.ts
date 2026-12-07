import { ADMIN_JS } from "./ui-script";
import { ADMIN_CSS } from "./ui-styles";

/*
 * Embedded Web Admin Console assets (zero CDN, strict CSP: no inline script or style).
 *
 * Never wrap these templates in String.raw tags: `bun build --compile` rewrites
 * non-ASCII characters as `\uXXXX` escapes, and inside String.raw tags those escapes
 * would be served verbatim instead of the Chinese text (the v0.2.1 regression).
 * test/web-admin.test.ts guards against that for every asset.
 */
const ADMIN_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <meta name="referrer" content="no-referrer">
  <title>tgseek 管理后台</title>
  <link rel="stylesheet" href="/app.css">
  <script src="/app.js" defer></script>
</head>
<body>
  <main id="login" class="login-screen" hidden>
    <form id="login-form" class="login-card" autocomplete="on">
      <div class="brand">
        <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
          <rect class="bg" width="32" height="32" rx="8"/>
          <path class="fg" d="M6 17.5c0-4.2 3.9-7.5 8.8-7.5 4.3 0 7.6 2.3 8.6 5.6l2.6-2.4c.5-.4 1.2 0 1 .6l-1 3.6 1 3.6c.2.6-.5 1-1 .6l-2.6-2.4c-1 3.3-4.3 5.6-8.6 5.6H9.5A3.5 3.5 0 0 1 6 21z"/>
          <circle cx="12" cy="16" r="1.3" class="bg"/>
        </svg>
        <span><span class="brand-name">tgseek</span><span class="brand-sub">管理后台</span></span>
      </div>
      <div>
        <h1>登录管理后台</h1>
        <p class="muted">请输入管理员令牌或密码。</p>
      </div>
      <p id="login-note" class="callout info small" role="status" hidden></p>
      <label class="field">
        <span class="label">登录凭据</span>
        <input id="login-credential" name="credential" type="password" autocomplete="current-password" required>
      </label>
      <p id="login-error" class="form-error" role="alert" hidden></p>
      <button id="login-submit" class="btn primary" type="submit">登录</button>
    </form>
  </main>
  <div id="app" class="shell" hidden>
    <aside class="sidebar">
      <a class="brand" href="#/overview" aria-label="tgseek 管理后台首页">
        <svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true">
          <rect class="bg" width="32" height="32" rx="8"/>
          <path class="fg" d="M6 17.5c0-4.2 3.9-7.5 8.8-7.5 4.3 0 7.6 2.3 8.6 5.6l2.6-2.4c.5-.4 1.2 0 1 .6l-1 3.6 1 3.6c.2.6-.5 1-1 .6l-2.6-2.4c-1 3.3-4.3 5.6-8.6 5.6H9.5A3.5 3.5 0 0 1 6 21z"/>
          <circle cx="12" cy="16" r="1.3" class="bg"/>
        </svg>
        <span><span class="brand-name">tgseek</span><span class="brand-sub">管理后台</span></span>
      </a>
      <nav id="nav" class="nav" aria-label="管理页面"></nav>
      <div class="sidebar-foot">
        <span id="build-meta" class="meta"></span>
        <button id="logout" class="btn ghost sm" type="button">退出登录</button>
      </div>
    </aside>
    <div class="main">
      <header class="page-head">
        <div class="titles">
          <h1 id="page-title">概览</h1>
          <p id="page-subtitle" class="subtitle"></p>
        </div>
        <div id="page-actions" class="btn-row"></div>
      </header>
      <main id="view" class="view" tabindex="-1"></main>
    </div>
  </div>
  <div id="toasts" class="toasts" aria-live="polite"></div>
</body>
</html>
`;

const asset = (type: string, body: string) => ({ type: type + "; charset=utf-8", body });
const page = asset("text/html", ADMIN_HTML);

export const ADMIN_ASSETS: ReadonlyMap<string, { type: string; body: string }> = new Map([
  ["/", page],
  ["/index.html", page],
  ["/app.css", asset("text/css", ADMIN_CSS)],
  ["/app.js", asset("text/javascript", ADMIN_JS)],
]);

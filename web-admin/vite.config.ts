import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/*
 * Deterministic single-file build for the embedded Web Admin Console.
 * Output (web-admin/dist): index.html, app.js, app.css. No hashes, no chunks,
 * no inline <script>/<style>, no external URLs (strict CSP: 'self' only).
 */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/",
  logLevel: "warn",
  plugins: [
    svelte({
      compilerOptions: { css: "external" },
      // Drawers intentionally snapshot their props into editable form state; anywhere else the warning is real.
      onwarn: (warning, handler) => {
        if (warning.code === "state_referenced_locally" && /Drawer\.svelte$/.test(warning.filename ?? "")) return;
        handler(warning);
      },
    }),
  ],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    assetsDir: "",
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    modulePreload: false,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      output: {
        format: "es",
        codeSplitting: false, // Rolldown successor of inlineDynamicImports: true (single app.js)
        entryFileNames: "app.js",
        chunkFileNames: "app.js",
        assetFileNames: (info) => (info.names?.some((name) => name.endsWith(".css")) ? "app.css" : "[name][extname]"),
      },
    },
  },
});

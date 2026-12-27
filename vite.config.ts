import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * The script that paints the theme, built under a name that changes when it
 * does, so it is kept for a year like every other asset.
 *
 * It holds the first paint back, and under the one name it has in `public/` a
 * browser has to ask whether it changed on every load, with everything else on
 * the page already in its cache. The copy at `/theme-boot.js` is still built,
 * because a page loaded before an upgrade goes on asking for it there.
 */
function hashedThemeBoot(): Plugin {
  const tag = '<script src="/theme-boot.js">';
  let source = "";
  let fileName = "";
  return {
    name: "hashed-theme-boot",
    apply: "build",
    configResolved({ publicDir }) {
      source = readFileSync(path.join(publicDir, "theme-boot.js"), "utf8");
      const hash = createHash("sha256").update(source).digest("base64url").slice(0, 8);
      fileName = `assets/theme-boot-${hash}.js`;
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source });
    },
    // After Vite's own pass, which would take the hashed name for a script it
    // was asked to bundle and could not find.
    transformIndexHtml: {
      order: "post",
      handler(html) {
        if (!html.includes(tag)) throw new Error(`index.html no longer holds ${tag}`);
        return html.replace(tag, `<script src="/${fileName}">`);
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), hashedThemeBoot()],
  build: {
    outDir: "dist/client",
  },
  server: {
    proxy: {
      "/.well-known": "http://localhost:3000",
      "/api": "http://localhost:3000",
      "/health": "http://localhost:3000",
      "/mcp": "http://localhost:3000",
    },
  },
});

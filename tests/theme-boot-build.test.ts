import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "vite";
import { afterEach, describe, expect, it } from "vitest";

/**
 * What the build makes of the script that holds the first paint back.
 *
 * It was served under the one name it has in `public/`, so a browser asked
 * whether it had changed on every load and painted nothing until it was told:
 * half a second on a slow connection, for a page whose every other file was
 * already in its cache. Everything under `/assets/` is kept for a year in both
 * deployments, so the whole of the fix is where the file is and what it is
 * called. Built from a scratch copy of the page, because the repository's own
 * `dist/` may be anybody's.
 */
const repository = path.join(import.meta.dirname, "..");
const environment = process.env.NODE_ENV;
const made: string[] = [];

async function built(script: string, page = readFileSync(`${repository}/index.html`, "utf8")) {
  const root = mkdtempSync(path.join(tmpdir(), "simple-balance-theme-boot-"));
  made.push(root);
  mkdirSync(path.join(root, "public"));
  mkdirSync(path.join(root, "src", "client"), { recursive: true });
  writeFileSync(path.join(root, "index.html"), page);
  writeFileSync(path.join(root, "public", "theme-boot.js"), script);
  writeFileSync(path.join(root, "src", "client", "main.tsx"), "document.title = 'built';");
  await build({ root, configFile: path.join(repository, "vite.config.ts"), logLevel: "silent" });
  const client = path.join(root, "dist", "client");
  const html = readFileSync(path.join(client, "index.html"), "utf8");
  return { client, html, address: /<script src="([^"]*theme-boot[^"]*)">/.exec(html)?.[1] };
}

afterEach(() => {
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
  if (environment === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = environment;
});

describe("the theme script in the built page", () => {
  it("is asked for under /assets, by a name that changes with what it says", async () => {
    const first = await built("window.one = 1;\n");
    const second = await built("window.two = 2;\n");
    expect(first.address).toMatch(/^\/assets\/theme-boot-[\w-]{8}\.js$/);
    expect(second.address).not.toBe(first.address);
    expect(readFileSync(path.join(first.client, first.address!), "utf8")).toBe("window.one = 1;\n");
    // Still ahead of the bundle, and still a classic script: the tag is matched
    // with nothing on it but the address.
    expect(first.html.indexOf(first.address!)).toBeLessThan(first.html.indexOf('type="module"'));
  });

  it("stays at its old address too, for a page loaded before an upgrade", async () => {
    const { client } = await built("window.one = 1;\n");
    expect(readdirSync(client)).toContain("theme-boot.js");
  });

  it("refuses to build a page that no longer loads it", async () => {
    await expect(
      built("window.one = 1;\n", "<!doctype html><title>x</title><body></body>"),
    ).rejects.toThrow("index.html no longer holds");
  });
});

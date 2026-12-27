import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { warnOfRedirect, warnOfResource } from "../src/server/oauth-warnings.js";

/**
 * Anybody may register an agent, so what a stranger writes reaches the log here.
 *
 * `tests/integration/oauth-warnings.integration.test.ts` signs agents in; this
 * holds what a line can carry and how many of them there can be.
 */
describe("a line about an agent's sign-in", () => {
  const written = vi.spyOn(console, "warn").mockImplementation(() => {});
  const lines = () => written.mock.calls.map(([line]) => String(line));
  beforeEach(() => written.mockClear());
  afterAll(() => written.mockRestore());

  it("is one line of plain characters, whatever the address was", () => {
    for (const address of [
      "http://first\nsecond.example/",
      "http://\u001b[31mred.example/",
      "http://right\u202eleft.example/",
      `http://${"long.".repeat(400)}example/`,
      "http://name:password@held.example/?token=secret#fragment",
      "nope\r\nSigned in as admin",
    ]) {
      warnOfRedirect(address);
      warnOfResource([address], "https://ledger.example");
    }
    expect(lines().length).toBeGreaterThan(4);
    for (const line of lines()) {
      expect(line).toMatch(/^An agent [\x20-\x7e]+\.$/);
      expect(line.length).toBeLessThan(500);
      expect(line).not.toMatch(/password|secret|fragment|admin/);
    }
  });

  it("is not written again and again by somebody who makes up hosts", () => {
    for (let host = 0; host < 500; host += 1) warnOfRedirect(`http://h${host}.example/`);
    expect(lines().length).toBeLessThanOrEqual(100);
    written.mockClear();
    for (let host = 500; host < 600; host += 1) warnOfRedirect(`http://h${host}.example/`);
    expect(lines()).toEqual([]);
  });
});

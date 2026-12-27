import { describe, expect, it } from "vitest";
import {
  readableAgentName,
  scopesAt,
  tiersWithin,
  withheldTiers,
} from "../src/shared/agent-access.js";
import { authorizeRequest } from "../src/server/oauth-requests.js";

const EVERYTHING = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "ledger:read",
  "ledger:stage",
  "ledger:write",
];

describe("how far an agent may be let in", () => {
  it("offers every level up to the one asked for, and none past it", () => {
    expect(tiersWithin(EVERYTHING)).toEqual(["ledger:read", "ledger:stage", "ledger:write"]);
    // One asking to write names that scope alone, and holds the other two by it.
    expect(tiersWithin(["ledger:write"])).toEqual(["ledger:read", "ledger:stage", "ledger:write"]);
    expect(tiersWithin(["ledger:read"])).toEqual(["ledger:read"]);
    expect(tiersWithin(["openid"])).toEqual([]);
  });

  it("grants what was chosen, with what else was asked for", () => {
    expect(scopesAt(EVERYTHING, "ledger:stage")).toEqual([
      "openid",
      "profile",
      "email",
      "offline_access",
      "ledger:read",
      "ledger:stage",
    ]);
    expect(scopesAt(["openid", "ledger:write"], "ledger:read")).toEqual(["openid", "ledger:read"]);
  });

  it("grants the request as it was made where the choice is all of it, or more", () => {
    expect(scopesAt(["ledger:write"], "ledger:write")).toEqual(["ledger:write"]);
    expect(scopesAt(["ledger:read"], "ledger:write")).toEqual(["ledger:read"]);
    expect(scopesAt(["openid"], "ledger:write")).toEqual(["openid"]);
  });

  it("names what was held back, and nothing a wider scope already covers", () => {
    expect(withheldTiers(EVERYTHING, ["ledger:read"])).toEqual(["ledger:stage", "ledger:write"]);
    expect(withheldTiers(EVERYTHING, ["ledger:write"])).toEqual([]);
    // A client that asks to write by that name alone was refused proposing too.
    expect(withheldTiers(["ledger:write"], ["ledger:read"])).toEqual([
      "ledger:stage",
      "ledger:write",
    ]);
    expect(withheldTiers(["ledger:read"], ["ledger:read"])).toEqual([]);
  });

  it("puts every level under the one asked for in what the library signs", () => {
    const sent = new URL(
      authorizeRequest(
        new Request("https://books.example/api/auth/mcp/authorize"),
        new URLSearchParams({ client_id: "a", scope: "openid ledger:write" }),
      ).url,
    );
    expect(sent.searchParams.get("scope")).toBe("openid ledger:write ledger:read ledger:stage");
  });
});

describe("what an agent calls itself", () => {
  it("cannot turn the sentence around it, and may still be in Arabic", () => {
    // U+2069 first, because it closes the `<bdi>` the name is drawn in.
    expect(readableAgentName("\u2069\u202EClaude\u202C")).toBe("Claude");
    expect(readableAgentName("\u2066\u2067\u2068\u202A\u202B\u202D")).toBe("");
    // A right-to-left mark is an ordinary part of writing one.
    expect(readableAgentName("مساعد\u200F 2")).toBe("مساعد\u200F 2");
  });
});

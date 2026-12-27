import { describe, expect, it } from "vitest";
import { storable } from "../src/shared/names.js";

describe("what a row keeps of a file", () => {
  it("is cleaned at every level, names included, and what it was given is left alone", () => {
    const given = {
      "pay\0ee": "A\0B",
      parts: [{ note: "half \ud83d" }, null, 2, ["\ude00"]],
      ["__proto__"]: { held: "\0" },
    };
    const before = structuredClone(given);
    const kept = storable(given) as Record<string, unknown>;
    expect(Object.entries(kept)).toEqual([
      ["payee", "AB"],
      ["parts", [{ note: "half \ufffd" }, null, 2, ["\ufffd"]]],
      ["__proto__", { held: "" }],
    ]);
    expect(given).toEqual(before);
  });

  it("may nest deeper than a call stack goes", () => {
    let nested: unknown = "end\0";
    for (let level = 0; level < 20_000; level++) nested = level % 2 ? [nested] : { nested };
    let at: unknown = storable({ nested });
    while (at && typeof at === "object") at = Object.values(at)[0];
    expect(at).toBe("end");
  });
});

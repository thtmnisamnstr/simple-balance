import { describe, expect, it } from "vitest";
import { bulkTagPatch } from "../src/client/bulk-edit.js";
import type { Tag } from "../src/client/api.js";
import {
  everyTag,
  joinedTags,
  linksSent,
  shownDraftTags,
  tagChoice,
  tagsSent,
  typedNames,
  withNames,
} from "../src/client/tag-choice.js";

const lisbon: Tag = { id: "11111111-1111-4111-8111-111111111111", name: "Lisbon", version: 1 };
const owed: Tag = { id: "22222222-2222-4222-8222-222222222222", name: "Owed to me", version: 1 };
const here = [lisbon, owed];

describe("what is typed into a tag field", () => {
  it("reads several names, and a full-width comma as a comma", () => {
    expect(typedNames(" Lisbon , ,owed  to me,")).toEqual(["Lisbon", "owed to me"]);
    // The server cleans a name before it stores it, and cleaning makes this one
    // a comma, which no tag may have in it.
    expect(typedNames("Lisbon，Porto")).toEqual(["Lisbon", "Porto"]);
  });

  it("finds the tag here whatever the case and spacing, and never adds one twice", () => {
    const once = withNames(tagChoice(), ["LISBON", "New", "new"], here);
    expect(once).toEqual({ tagIds: [lisbon.id], tagNames: ["New"], typed: "" });
    expect(withNames(once, ["lisbon"], here)).toEqual(once);
  });
});

describe("what a form sends of tags and links", () => {
  it("says nothing where there were none and are none", () => {
    expect(tagsSent(tagChoice())).toEqual({});
    expect(linksSent([])).toEqual({});
    expect(linksSent(["  "], null)).toEqual({});
  });

  it("says none where the last one was taken off", () => {
    expect(tagsSent(tagChoice(), true)).toEqual({ tagIds: [] });
    expect(linksSent([], ["https://example.com/a"])).toEqual({ links: [] });
  });

  it("sends a name still in the box when Save is pressed", () => {
    expect(tagsSent({ tagIds: [lisbon.id], tagNames: [], typed: "Porto, Faro" })).toEqual({
      tagIds: [lisbon.id],
      tagNames: ["Porto", "Faro"],
    });
  });

  it("keeps every tag of a split that is one category again", () => {
    expect(
      joinedTags(
        { tagIds: [lisbon.id], tagNames: ["Porto"], typed: "" },
        { tagIds: [lisbon.id, owed.id], tagNames: ["Porto"], typed: "Faro" },
      ),
    ).toEqual({ tagIds: [lisbon.id, owed.id], tagNames: ["Porto"], typed: "Faro" });
  });
});

describe("the tags a row shows", () => {
  it("shows one that is on the entry and on a part of it once", () => {
    expect(everyTag({ tags: [lisbon], legs: [{ tags: [lisbon, owed] }, {}] })).toEqual([
      lisbon,
      owed,
    ]);
  });

  it("leaves out an id nothing answers to, and shows a name nobody has made as a name", () => {
    expect(
      shownDraftTags(
        {
          tagIds: ["33333333-3333-4333-8333-333333333333"],
          tagNames: ["lisbon", "Porto"],
          typed: "",
        },
        here,
      ),
    ).toEqual([lisbon, { id: null, name: "Porto" }]);
  });
});

describe("a mass edit's tags", () => {
  const off = { addTags: false, removeTags: false };
  const values = { addTags: tagChoice(), removeTags: tagChoice() };

  it("sends nothing of a field that is off", () => {
    const typed = { ...values, addTags: { ...tagChoice(), typed: "Porto" } };
    expect(bulkTagPatch(off, typed, here)).toEqual({ patch: {}, blockedBecause: undefined });
  });

  it("adds by id what is here and by name what is not", () => {
    const typed = { ...values, addTags: { ...tagChoice(), typed: "lisbon, Porto" } };
    expect(bulkTagPatch({ ...off, addTags: true }, typed, here).patch).toEqual({
      addTagIds: [lisbon.id],
      addTagNames: ["Porto"],
    });
  });

  it("will not take off a tag nobody has, which would report rows it never changed", () => {
    const typed = { ...values, removeTags: { ...tagChoice(), typed: "Porto" } };
    expect(bulkTagPatch({ ...off, removeTags: true }, typed, here).blockedBecause).toBe(
      "There is no tag called “Porto”.",
    );
    expect(bulkTagPatch({ ...off, removeTags: true }, values, here).blockedBecause).toBe(
      "Type a tag to remove.",
    );
  });
});

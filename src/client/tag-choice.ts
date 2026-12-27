import { cleanHumanName, normalizeHumanName } from "../shared/names.js";
import type { Tag } from "./api.js";

/**
 * What a form holds of an entry's tags: the ones here by id, new ones by name,
 * and what is still being typed.
 *
 * The typed text is part of it because leaving the field does not turn it into
 * a tag. Doing that on blur moved the form under the pointer: pressing Save
 * took focus out of the field, the tag that appeared pushed Save down, and the
 * press landed on nothing.
 */
export type TagChoice = { tagIds: string[]; tagNames: string[]; typed: string };

export type HasTags = {
  tagIds?: readonly string[] | null | undefined;
  tagNames?: readonly string[] | null | undefined;
};

export const tagChoice = (from?: HasTags | null): TagChoice => ({
  tagIds: [...(from?.tagIds ?? [])],
  tagNames: [...(from?.tagNames ?? [])],
  typed: "",
});

export const hasTags = (from?: HasTags | null) =>
  Boolean(from?.tagIds?.length || from?.tagNames?.length);

/** The names in what is typed. A comma ends one, so no tag can have one in it. */
export const typedNames = (typed: string) =>
  // Cleaned first, because that is what makes a full-width comma this one.
  cleanHumanName(typed).split(",").map(cleanHumanName).filter(Boolean);

/** Puts names in the choice: as the tag here that answers to one, where any does. */
export function withNames(
  choice: TagChoice,
  names: readonly string[],
  tags: readonly Tag[],
): TagChoice {
  const next = { ...choice, tagIds: [...choice.tagIds], tagNames: [...choice.tagNames] };
  for (const name of names) {
    const normalized = normalizeHumanName(name);
    const here = tags.find((tag) => normalizeHumanName(tag.name) === normalized);
    if (here) {
      if (!next.tagIds.includes(here.id)) next.tagIds.push(here.id);
    } else if (!next.tagNames.some((one) => normalizeHumanName(one) === normalized)) {
      next.tagNames.push(name);
    }
  }
  return next;
}

/**
 * The tags as a request says them, or nothing at all where there were none and
 * still are none: a write that has nothing to say about tags is the one it was
 * before there were any.
 */
export function tagsSent(choice: TagChoice, had = false) {
  const { tagIds, tagNames } = withNames(choice, typedNames(choice.typed), []);
  if (!had && !tagIds.length && !tagNames.length) return {};
  return { tagIds, ...(tagNames.length ? { tagNames } : {}) };
}

/** Two choices as one, for a split that is one category again. */
export const joinedTags = (one: TagChoice, other: TagChoice): TagChoice => ({
  tagIds: [...new Set([...one.tagIds, ...other.tagIds])],
  tagNames: [...new Set([...one.tagNames, ...other.tagNames])],
  typed: one.typed || other.typed,
});

/** The links as a request says them, or nothing where there were none and are none. */
export function linksSent(links: readonly string[], before?: readonly string[] | null) {
  const written = links.map((link) => link.trim()).filter(Boolean);
  return written.length || before?.length ? { links: written } : {};
}

/** A tag as a list shows one: by id where it is here, and by name where it is not yet. */
export type ShownTag = { id: string | null; name: string };

/** The tags a stored draft says it has, matched to the ones here. */
export function shownDraftTags(held: TagChoice, tags: readonly Tag[]): ShownTag[] {
  const { tagIds, tagNames } = withNames({ ...held, tagNames: [] }, held.tagNames, tags);
  return [
    ...tagIds.flatMap((id) => tags.find((tag) => tag.id === id) ?? []),
    ...tagNames.map((name) => ({ id: null, name })),
  ];
}

/** Every tag on an entry: its own, and the ones on its parts. */
export const everyTag = (entry: {
  tags?: readonly ShownTag[] | undefined;
  legs: readonly { tags?: readonly ShownTag[] | undefined }[];
}): ShownTag[] => [
  ...new Map(
    [...(entry.tags ?? []), ...entry.legs.flatMap((leg) => leg.tags ?? [])].map((tag) => [
      tag.id ?? tag.name,
      tag,
    ]),
  ).values(),
];

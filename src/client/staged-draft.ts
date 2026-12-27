import {
  categoryKinds,
  isoDateSchema,
  transactionTypes,
  type CategoryKind,
  type StagedDraft,
  type TransactionTemplateDraft,
  type TransactionType,
} from "../shared/domain.js";
import { normalizeHumanName } from "../shared/names.js";
import { compareMoney } from "./money.js";
import {
  movedOn,
  partAmount,
  partFields,
  partGoesTo,
  partsKept,
  type PartInAccount,
  type SplitPartSaid,
} from "./split-parts.js";
import { hasTags, joinedTags, tagChoice, tagsSent, type TagChoice } from "./tag-choice.js";

type StageAccount = {
  id: string;
  name: string;
  currency: string;
};

/**
 * A leg while it is being typed. Every value is a string, including the amount,
 * because a half-typed "12." is a real state of the form and turning it into a
 * number would round it or throw it away.
 *
 * `id` is empty for a leg the person has just added, which is exactly what the
 * wire means by a leg without one.
 */
export type TransactionFormLeg = PartInAccount & {
  id: string;
  /**
   * A client-only key for rows the server has not named yet. New legs were
   * keyed by array index, so removing a middle row re-keyed everything behind
   * it: React reused the components, and focus stayed on a Remove button that
   * now deleted the following row. Never sent to the server.
   */
  formKey: string;
  categoryId: string;
  categoryName: string;
  /**
   * The kind this leg's category is to be created as, when its name has no
   * category behind it yet. A leg's own and not the entry's, because a split
   * can hold two answers, so editing the row must not replace them with one.
   */
  categoryKind?: string;
  note: string;
  tags: TagChoice;
};

export type TransactionFormDraft = {
  type: TransactionType;
  date: string;
  description: string;
  payee: string;
  categoryId: string;
  // A staged draft may name its category by name and no id: an agent staged it
  // that way, or a CSV import deferred the category to commit. Read here so
  // opening the row in the form does not write null over the only answer it has.
  categoryName: string;
  // The kind that name is to be created as, which is the whole difference
  // between a refund and income. The form never read it back, so opening a
  // staged refund to type its amount and saving replaced the draft with one
  // that had no answer, and it committed as income.
  categoryKind?: string;
  legs: TransactionFormLeg[];
  notes: string;
  fromAccountId: string;
  toAccountId: string;
  amount: string;
  destinationAmount: string;
  // The reference a row arrived with from a bank file, which is what keeps a
  // second import of the same statement from bringing the row back in as a new
  // transaction. A transfer's second one is the receiving bank's.
  externalId: string;
  destinationExternalId: string;
  // Carried the same way, so editing a staged row keeps the record of which
  // template it came from.
  templateId: string;
  tags: TagChoice;
  links: string[];
  /** Here to make a balance right, and not money that came in or was spent. */
  adjustment: boolean;
};

/**
 * What a row offers a new recurrence, before the person edits it.
 *
 * Loose where `RecurrenceShape` is strict: a row can be missing an account or a
 * payee the shape requires, and the form is where that is filled in. Sending it
 * as it stands is what the contract refuses.
 */
export type RecurrenceShapeSeed = {
  type: TransactionType;
  payee?: string;
  fromAccountId?: string;
  toAccountId?: string;
  amount?: string;
  categoryId?: string;
  categoryName?: string;
  categoryKind?: CategoryKind;
  legs?: {
    categoryId?: string;
    categoryName?: string;
    categoryKind?: CategoryKind;
    accountId?: string;
    amount?: string;
    note?: string;
    tagIds?: string[];
    tagNames?: string[];
  }[];
  description?: string;
  notes?: string;
  tagIds?: string[];
  tagNames?: string[];
};

export function stagedString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A stored list of text, without whatever in it is not text. */
export const stagedStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];

const stagedTags = (draft: Record<string, unknown>) =>
  tagChoice({ tagIds: stagedStrings(draft.tagIds), tagNames: stagedStrings(draft.tagNames) });

/** Every tag a stored row has: its own, and the ones on its parts. */
export const stagedRowTags = (draft: Record<string, unknown>): TagChoice =>
  stagedLegs(draft.legs).reduce((all, leg) => joinedTags(all, leg.tags), stagedTags(draft));

function stagedType(value: unknown): TransactionType | null {
  if (typeof value !== "string") return null;
  return transactionTypes.find((type) => type === value) ?? null;
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The legs a stored draft carries, as form values.
 *
 * A draft that is not a split has none, and a leg the draft cannot be read as
 * is left out rather than guessed at: a queue row with an unreadable split is
 * repaired by typing it again, not by inventing amounts for it.
 */
let stagedLegKeySeed = 0;

export const saysSomething = (leg: TransactionFormLeg) =>
  leg.accountId !== null ||
  [leg.categoryId, leg.categoryName, leg.amount, leg.note, leg.tags.typed].some((value) =>
    value.trim(),
  ) ||
  hasTags(leg.tags);

/** A stored category kind, or empty for anything that is not one. */
export function asCategoryKind(value: unknown): CategoryKind | "" {
  return categoryKinds.find((kind) => kind === value) ?? "";
}

export function stagedLegs(value: unknown): TransactionFormLeg[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isUnknownRecord).map((leg) => ({
    id: stagedString(leg.id),
    formKey: `staged-leg-${(stagedLegKeySeed += 1)}`,
    categoryId: stagedString(leg.categoryId),
    categoryName: stagedString(leg.categoryName),
    categoryKind: stagedString(leg.categoryKind),
    ...partFields(leg),
    note: stagedString(leg.note),
    tags: stagedTags(leg),
  }));
}

export function draftForTransactionForm(input: unknown): TransactionFormDraft {
  const draft = isUnknownRecord(input) ? input : {};
  const type = stagedType(draft.type) ?? "withdrawal";
  const rawDate = stagedString(draft.date);

  return {
    type,
    date: isoDateSchema.safeParse(rawDate).success ? rawDate : "",
    description: stagedString(draft.description),
    payee: stagedString(draft.payee),
    categoryId: stagedString(draft.categoryId),
    categoryName: stagedString(draft.categoryName),
    categoryKind: stagedString(draft.categoryKind),
    legs: stagedLegs(draft.legs),
    notes: stagedString(draft.notes),
    fromAccountId: stagedString(draft.fromAccountId),
    toAccountId: stagedString(draft.toAccountId),
    amount: type === "transfer" ? stagedString(draft.sourceAmount) : stagedString(draft.amount),
    destinationAmount: type === "transfer" ? stagedString(draft.destinationAmount) : "",
    externalId: stagedString(draft.externalId),
    destinationExternalId: stagedString(draft.destinationExternalId),
    templateId: stagedString(draft.templateId),
    tags: stagedTags(draft),
    links: stagedStrings(draft.links),
    adjustment: draft.adjustment === true,
  };
}

/**
 * The share a split is named by in a list: its biggest one that is a category's.
 * Money moved to an account is said beside it, and is no answer to what the
 * entry was for.
 *
 * Shared rather than repeated so the queue and the import preview name the same
 * split the same way; a list that named a split by its first leg on one screen
 * and its largest on another would look like two different rows.
 */
export function largestStagedLeg(legs: TransactionFormLeg[]) {
  return legs
    .filter((leg) => leg.accountId === null)
    .sort((left, right) => compareMoney(right.amount, left.amount))[0];
}

/**
 * The category a waiting row is listed under, or empty for none: the one its id
 * names, and otherwise the name it carries, which is all a category nobody has
 * made yet has. A split is listed under its largest part. `stageSortPlan` orders
 * the queue by the same answer.
 */
export function stagedCategoryLabel(
  draft: Record<string, unknown>,
  nameOf: (categoryId: string) => string | undefined,
) {
  const legs = stagedLegs(draft.legs);
  const held = legs.length ? largestStagedLeg(legs) : draft;
  return nameOf(stagedString(held?.categoryId)) ?? stagedString(held?.categoryName).trim();
}

/** Whether committing a waiting row makes a category that is not here yet. */
export function stagedDraftAddsCategory(
  draft: Record<string, unknown>,
  categories: readonly { name: string }[],
) {
  const here = new Set(categories.map(({ name }) => normalizeHumanName(name)));
  const legs = stagedLegs(draft.legs);
  return (legs.length ? legs : [draft]).some((held) => {
    const name = normalizeHumanName(stagedString(held.categoryName));
    return Boolean(name) && !stagedString(held.categoryId) && !here.has(name);
  });
}

export function stagedMovedParts(
  draft: Record<string, unknown>,
  accounts: readonly StageAccount[],
  categoryNameOf: (categoryId: string) => string | undefined,
): SplitPartSaid[] {
  const legs = stagedLegs(draft.legs);
  if (!legs.some((leg) => leg.accountId !== null)) return [];
  return legs.map((leg) => ({
    amount: leg.amount,
    ...(leg.accountId === null
      ? { name: categoryNameOf(leg.categoryId) ?? (leg.categoryName.trim() || null), wentTo: null }
      : {
          name: accounts.find(({ id }) => id === leg.accountId)?.name ?? null,
          wentTo: partGoesTo(stagedString(draft.type), leg),
        }),
  }));
}

/** Whether a waiting split is all in accounts, and so is not uncategorized for naming none. */
export function stagedOnlyMoved(draft: Record<string, unknown>) {
  const legs = stagedLegs(draft.legs);
  return legs.length > 0 && legs.every((leg) => leg.accountId !== null);
}

export const stagedMovedOn = (accountId: string | undefined, draft: Record<string, unknown>) =>
  movedOn(
    accountId,
    stagedString(draft.type),
    stagedLegs(draft.legs).map((leg) => ({ ...leg, amount: partAmount(leg) })),
  );

export function summarizeStagedDraft(draft: StagedDraft, accounts: StageAccount[]) {
  const type = stagedType(draft.type);
  if (type === "deposit") {
    const account = accounts.find((item) => item.id === stagedString(draft.toAccountId));
    return {
      type,
      account: account?.name ?? "Unknown account",
      amount: stagedString(draft.amount),
      currency: account?.currency ?? "",
    };
  }
  if (type === "withdrawal") {
    const account = accounts.find((item) => item.id === stagedString(draft.fromAccountId));
    return {
      type,
      account: account?.name ?? "Unknown account",
      amount: stagedString(draft.amount),
      currency: account?.currency ?? "",
    };
  }
  if (type === "transfer") {
    const source = accounts.find((item) => item.id === stagedString(draft.fromAccountId));
    const destination = accounts.find((item) => item.id === stagedString(draft.toAccountId));
    return {
      type,
      account: `${source?.name ?? "Unknown"} → ${destination?.name ?? "Unknown"}`,
      amount: stagedString(draft.sourceAmount),
      currency: source?.currency ?? "",
    };
  }
  // The type a parser could not read travels as `null`, so the figure is drawn
  // without a sign rather than with a guessed one — `movementSign` says the
  // same thing from the other side.
  return {
    type,
    account: "Unknown account",
    amount: stagedString(draft.amount) || stagedString(draft.sourceAmount),
    currency: "",
  };
}

/**
 * What a row offers a new template, before the person edits it.
 *
 * Two things a transaction carries are deliberately dropped rather than
 * offered: its date, because a template always means today; and its
 * `externalId`, a part's own among them, because that is the reference a bank
 * statement row was imported under, and copying it into a template would copy
 * it into every transaction made from the template, so the next real import of
 * that row would be swallowed as one already seen.
 */
export function templateDraftFromDraft(
  draft: Partial<TransactionFormDraft>,
): Partial<TransactionTemplateDraft> {
  const keep = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const type =
    draft.type === "deposit" || draft.type === "withdrawal" || draft.type === "transfer"
      ? draft.type
      : "withdrawal";
  const template: Partial<TransactionTemplateDraft> = { type };
  const payee = keep(draft.payee);
  if (payee) template.payee = payee;
  if (type !== "deposit") {
    const from = keep(draft.fromAccountId);
    if (from) template.fromAccountId = from;
  }
  if (type !== "withdrawal") {
    const to = keep(draft.toAccountId);
    if (to) template.toAccountId = to;
  }
  const amount = keep(draft.amount);
  if (amount) template.amount = amount;
  // Only where it says something: a transfer in one currency carries the sent
  // amount again, and a template that kept it would go on holding the old
  // figure after somebody changed the other.
  const received = type === "transfer" ? keep(draft.destinationAmount) : undefined;
  if (received && !(amount && compareMoney(received, amount) === 0)) {
    template.destinationAmount = received;
  }
  // Legs are carried explicitly. `keep` only recognizes strings, so a split
  // saved as a template would quietly become a template with no category at
  // all, on a surface nobody would think to check.
  const legs = partsKept(draft.legs ?? [], saysSomething);
  // A transfer moves money between two accounts and files nothing under a
  // category, so its legs are never carried — the same guard the shape converter
  // below applies, and the same one both forms apply.
  if (type !== "transfer" && legs.length >= 2) {
    template.legs = legs.map((leg) => ({
      ...(keep(leg.accountId) ? { accountId: keep(leg.accountId) } : {}),
      ...(keep(leg.categoryId) ? { categoryId: keep(leg.categoryId) } : {}),
      ...(!keep(leg.categoryId) && keep(leg.categoryName)
        ? { categoryName: keep(leg.categoryName) }
        : {}),
      ...(keep(leg.amount) ? { amount: partAmount(leg) } : {}),
      ...(keep(leg.note) ? { note: keep(leg.note) } : {}),
      ...tagsSent(leg.tags),
    }));
  } else if (type !== "transfer") {
    const categoryId = keep(draft.categoryId);
    const categoryName = keep(draft.categoryName);
    if (categoryId) template.categoryId = categoryId;
    else if (categoryName) template.categoryName = categoryName;
  }
  const description = keep(draft.description);
  if (description) template.description = description;
  const notes = keep(draft.notes);
  if (notes) template.notes = notes;
  if (draft.tags) Object.assign(template, tagsSent(draft.tags));
  return template;
}

/**
 * What a row offers a new recurrence, before the person edits it.
 *
 * The same three things a template drops are dropped here, and the contract
 * refuses two of them outright rather than ignoring them: the date, because the
 * occurrence supplies it; the bank's own reference, because copying it onto
 * every proposal would make the next real import of that statement row look
 * like one already seen; and a leg's id, which belongs to the transaction the
 * leg is part of.
 *
 * A category named rather than cited is kept with the kind it is to be made as,
 * because each occurrence matches the name again: without the kind, a refund
 * saved as recurring is proposed as income.
 *
 * The received amount of a cross-currency transfer is dropped as well, since a
 * rate fixed once is wrong by the second occurrence. Each proposal waits in the
 * queue for that number instead.
 */
export function recurrenceShapeFromDraft(
  draft: Partial<TransactionFormDraft>,
): RecurrenceShapeSeed {
  const keep = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const type =
    draft.type === "deposit" || draft.type === "withdrawal" || draft.type === "transfer"
      ? draft.type
      : "withdrawal";
  const shape: RecurrenceShapeSeed = { type };
  const payee = keep(draft.payee);
  if (payee) shape.payee = payee;
  if (type !== "deposit") {
    const from = keep(draft.fromAccountId);
    if (from) shape.fromAccountId = from;
  }
  if (type !== "withdrawal") {
    const to = keep(draft.toAccountId);
    if (to) shape.toAccountId = to;
  }
  const amount = keep(draft.amount);
  if (amount) shape.amount = amount;
  const kind = asCategoryKind(draft.categoryKind);
  if (kind) shape.categoryKind = kind;
  const legs = partsKept(draft.legs ?? [], saysSomething);
  if (type !== "transfer" && legs.length >= 2) {
    shape.legs = legs.map((leg) => ({
      ...(keep(leg.accountId) ? { accountId: keep(leg.accountId) } : {}),
      ...(keep(leg.categoryId) ? { categoryId: keep(leg.categoryId) } : {}),
      ...(!keep(leg.categoryId) && keep(leg.categoryName)
        ? { categoryName: keep(leg.categoryName) }
        : {}),
      ...(asCategoryKind(leg.categoryKind)
        ? { categoryKind: asCategoryKind(leg.categoryKind) as CategoryKind }
        : {}),
      ...(keep(leg.amount) ? { amount: partAmount(leg) } : {}),
      ...(keep(leg.note) ? { note: keep(leg.note) } : {}),
      ...tagsSent(leg.tags),
    }));
  } else {
    const categoryId = keep(draft.categoryId);
    if (categoryId) shape.categoryId = categoryId;
    else {
      const categoryName = keep(draft.categoryName);
      if (categoryName) shape.categoryName = categoryName;
    }
  }
  const description = keep(draft.description);
  if (description) shape.description = description;
  const notes = keep(draft.notes);
  if (notes) shape.notes = notes;
  if (draft.tags) Object.assign(shape, tagsSent(draft.tags));
  return shape;
}

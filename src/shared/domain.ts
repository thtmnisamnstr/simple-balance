import { z } from "zod";
import { plainAmount, readTypedAmount } from "./amounts.js";
import { MAX_TARGET_REPEAT_MONTHS, repeatRefusal } from "./budget-funds.js";
import { datePresets } from "./date-presets.js";
import { cleanHumanName, listed } from "./names.js";

/**
 * A UUID, published as a format and not also as a 166-character regex.
 *
 * `uuid()` emits both `"format":"uuid"` and a `pattern` spelling the
 * same constraint out. On the agent surface that pattern appears **352 times**
 * across the write tier's `tools/list` — 58,432 characters, 11% of everything an
 * agent loads to learn what this server can do, and a higher share at the two
 * smaller tiers. A client that cannot read `format: "uuid"` cannot use this API
 * anyway, since every id it will ever hold came from a list or a create.
 *
 * `.meta({ pattern: undefined })` drops it from the published schema and leaves
 * the check itself alone: the value is still refused if it is not a UUID. Here
 * rather than at sixty declaration sites, so a sixty-first cannot forget.
 */
export const uuid = (message?: string): z.ZodString =>
  // `pattern: undefined` is metadata the registry's own type does not declare,
  // and that is exactly what it is for: it lands in the JSON Schema output,
  // where an undefined value removes the key Zod would otherwise have written.
  z
    .string()
    .uuid(message)
    .meta({ pattern: undefined } as unknown as Record<string, string>);

/** Types a person can pick when creating an account. */
export const userAccountTypes = [
  "checking",
  "savings",
  "credit_card",
  "cash",
  "crypto_wallet",
  "loan",
  "investment",
  "other_asset",
  "other_liability",
] as const;

/**
 * Double-entry needs somewhere for the other half of a deposit or withdrawal to
 * land. Those counter-accounts are created by the server, never by a person, so
 * the stored enum carries one extra type the create form does not offer.
 */
export const accountTypes = [...userAccountTypes, "system"] as const;

export type UserAccountType = (typeof userAccountTypes)[number];
export type AccountType = (typeof accountTypes)[number];

/** Which side of the books a server-owned counter-account represents. */
export const systemAccountKinds = [
  "income",
  "expense",
  "exchange",
  "equity",
  "adjustment",
] as const;
export type SystemAccountKind = (typeof systemAccountKinds)[number];

export const accountTypeLabels: Record<UserAccountType, string> = {
  checking: "Checking",
  savings: "Savings",
  credit_card: "Credit card",
  cash: "Cash",
  crypto_wallet: "Crypto wallet",
  loan: "Loan",
  investment: "Investment",
  other_asset: "Other asset",
  other_liability: "Other liability",
};

/**
 * The order account types are shown in, which is not the order the enum
 * declares them. The enum is stored in the database and cannot be reordered;
 * this is how a person reads down their accounts: what they hold, then what
 * they owe, then what is invested, then the catch-alls.
 */
export const accountTypeOrder: readonly UserAccountType[] = [
  "cash",
  "checking",
  "savings",
  "credit_card",
  "loan",
  "investment",
  "crypto_wallet",
  "other_asset",
  "other_liability",
];

/**
 * Accounts under a heading each, in `accountTypeOrder`, with empty headings
 * left out.
 *
 * The type is read as a plain string because the dashboard summary sends it as
 * one. A type this does not recognize is grouped under itself and sorted to the
 * end rather than dropped, so a new type shows up unstyled instead of
 * disappearing from the page.
 */
export function groupAccountsByType<T extends { type: string }>(
  accounts: readonly T[],
): { type: string; label: string; accounts: T[] }[] {
  const groups = new Map<string, T[]>();
  for (const account of accounts) {
    const group = groups.get(account.type);
    if (group) group.push(account);
    else groups.set(account.type, [account]);
  }
  const rank = (type: string) => {
    const index = accountTypeOrder.indexOf(type as UserAccountType);
    return index === -1 ? accountTypeOrder.length : index;
  };
  return [...groups.entries()]
    .sort(([left], [right]) => rank(left) - rank(right) || left.localeCompare(right))
    .map(([type, items]) => ({
      type,
      label: accountTypeLabels[type as UserAccountType] ?? type,
      accounts: items,
    }));
}

/**
 * How often a loan's interest is worked out over the year. Monthly nearly
 * everywhere; twice a year for most Canadian fixed-rate mortgages.
 */
export const interestCompoundings = ["monthly", "twice_yearly"] as const;
export type InterestCompounding = (typeof interestCompoundings)[number];

export const loanEndings = ["paid_off", "payment_too_small", "too_long", "projected"] as const;
export type LoanEndingStatus = (typeof loanEndings)[number];

/** What the last few payments took off a loan, beside what its terms expect. */
export const loanDifferences = ["as_expected", "less", "more"] as const;
export type LoanDifference = (typeof loanDifferences)[number];

export const liabilityAccountTypes = new Set<UserAccountType>([
  "credit_card",
  "loan",
  "other_liability",
]);

/**
 * What an account's balance is called, and the figure that goes with the word.
 *
 * A card with $713.60 on it is a balance of -713.60 in the books and "Amount
 * owed $713.60" to the person who has it. The service answers it for an
 * account, and the pages that hold only a type and a signed balance ask here:
 * two copies of this rule was one debt reading as an amount owed on Accounts
 * and as a red minus on the Overview.
 *
 * A liability at zero owes nothing, and "Amount owed: $0.00" says so. It was
 * labeled a credit balance, which a card paid off to the cent is not:
 * `common.md`, "Zero is a value", and the word for it is the plain one.
 *
 * `balance` is a canonical decimal, so its sign is its first character and it is
 * zero when it holds no other digit.
 */
export function presentBalance(
  type: string,
  balance: string,
): { label: "Balance" | "Amount owed" | "Credit balance"; amount: string } {
  if (!liabilityAccountTypes.has(type as UserAccountType)) {
    return { label: "Balance", amount: balance };
  }
  return balance.startsWith("-") || !/[1-9]/.test(balance)
    ? { label: "Amount owed", amount: balance.replace(/^-/, "") }
    : { label: "Credit balance", amount: balance };
}

export const categoryKinds = ["income", "expense", "both"] as const;
export type CategoryKind = (typeof categoryKinds)[number];

export const transactionTypes = ["deposit", "withdrawal", "transfer"] as const;

/** The two types that file under a category: a transfer has no category side. */
export const entryTypes = ["deposit", "withdrawal"] as const;
export type EntryType = (typeof entryTypes)[number];

/** The two fields a draft names an account in, one per side of the movement. */
export const draftAccountFields = ["fromAccountId", "toAccountId"] as const;
export type DraftAccountField = (typeof draftAccountFields)[number];

/** Which side of a possible duplicate a record is on in the review. */
export const duplicateSideKinds = ["staged", "committed"] as const;
export type DuplicateSideKind = (typeof duplicateSideKinds)[number];

/**
 * Where a row in the staging queue has got to.
 *
 * Here rather than beside the table because it was spelled out three times —
 * in `pgEnum`, in the tool's output schema and in the client's response type —
 * and `pgEnum` is the one of the three the typechecker cannot see: it takes an
 * array literal, so a fourth value added to the other two compiles and the
 * database refuses it at run time.
 */
export const stagedStatuses = ["staged", "committed", "deleted", "joined"] as const;
export type StagedStatus = (typeof stagedStatuses)[number];
export type TransactionType = (typeof transactionTypes)[number];

/**
 * Which side of the books the non-account half of an entry lands on, and
 * whether getting there reverses the direction it was entered in.
 *
 * A deposit normally credits income and a withdrawal normally debits expense.
 * A refund is the exception in both directions: thirty dollars back from the
 * store is not income, and what should move is the spending it reverses. So the
 * kinds of the categories the entry names decide, and the direction is only the
 * default when nothing contradicts it. A `both` category contradicts nothing,
 * which is what makes it `both`.
 *
 * All the legs answer together, because they are shares of one movement. An
 * entry naming an income category and an expense category at once is refused
 * rather than split across two counter-accounts, because those would be two
 * movements and only one of them is the one somebody entered.
 *
 * One function, because the browser previews this and the server enforces it.
 * It returns a result rather than throwing so the form can put the refusal
 * beside the field while the service turns the same sentence into a 422.
 */
export type EntrySide =
  | { ok: true; counterKind: CounterKind; reversal: boolean }
  | { ok: false; message: string };

export function resolveEntrySide(type: EntryType, namedKinds: Iterable<CategoryKind>): EntrySide {
  const kinds = new Set(namedKinds);
  const forward = type === "deposit" ? "income" : "expense";
  const reverse = type === "deposit" ? "expense" : "income";
  if (kinds.has(forward) && kinds.has(reverse)) {
    return {
      ok: false,
      message:
        type === "deposit"
          ? "A deposit is either income or a refund, not both. Enter it as two transactions."
          : "A withdrawal is either spending or income coming back, not both. Enter it as two transactions.",
    };
  }
  const reversal = kinds.has(reverse);
  return { ok: true, counterKind: reversal ? reverse : forward, reversal };
}

/**
 * What an entry's other half is, in the words the reports total it under, by the
 * direction it was entered in. Said without the direction, a refund reads as
 * "spending", the opposite of what it did.
 */
export const countsAsWords: Record<EntryType, Record<CounterKind, string>> = {
  deposit: { income: "income", expense: "a refund of spending" },
  withdrawal: { expense: "spending", income: "income coming back" },
};

/**
 * Whether one category on one entry reverses it, which is the question a form
 * asks about the field somebody just changed. A transfer files under no
 * category at all, so nothing about it reverses.
 */
export function reversesEntry(type: TransactionType, kind: CategoryKind) {
  if (type === "transfer") return false;
  return type === "deposit" ? kind === "expense" : kind === "income";
}

/**
 * Which palette to paint, where `system` is a standing instruction rather than a
 * value: it means "whatever this machine is set to, including when that changes
 * at sunset", and it is what somebody has before they have chosen anything.
 *
 * The alternative was to detect the machine's setting once and store the answer,
 * which cannot work here and would have been worse if it could. It cannot work
 * because `chosen` is true for anybody who has ever saved a timezone, so the
 * detection would never fire for a single existing account — everyone already
 * using this would upgrade into a light app on a dark machine. And it would be
 * worse because a stored answer cannot be told apart from a decision, so the
 * app could either follow the machine or remember a choice, never both.
 */
export const themes = ["system", "light", "dark"] as const;
export type Theme = (typeof themes)[number];

/**
 * Which sign-in methods a deployment offers.
 *
 * In `src/shared` rather than in `src/server/config.ts` because the browser
 * renders the sign-in screen from it and cannot import from the server half, so
 * it had a hand-written copy of the same three words. `config.ts` re-exports
 * this and validates `AUTH_MODE` against it, which is what makes the two one
 * set rather than two that happen to agree.
 */
export const authModes = ["local", "google", "both"] as const;

export type AuthMode = (typeof authModes)[number];

/**
 * Who did it. A scheduler write is not a person at a screen, and saying it was
 * would be a false statement in an audit trail. `mcp` and `http` are the same
 * token at two doors: an agent calling a tool, and a program calling a route.
 */
export const actorSources = ["web", "mcp", "schedule", "http"] as const;
export type ActorSource = (typeof actorSources)[number];

export const isoDateSchema = z
  .string()
  // Year 0000 round-trips through JavaScript's Date and is out of range for
  // PostgreSQL, so the check below passes it and the cast at the far end fails,
  // which the caller sees as an unexplained 500 for a four-digit typo.
  .regex(/^(?!0000)\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().startsWith(value);
  }, "That date does not exist")
  .describe("Calendar date as YYYY-MM-DD, for example 2026-03-14.");

export const currencyCodeSchema = z
  .string()
  .regex(/^[A-Z]{2,12}$/, "Use an uppercase ISO currency code or supported crypto asset symbol")
  .describe(
    "Uppercase currency code, for example USD or EUR, or a crypto asset symbol such as BTC. An account's currency is fixed once it is in use.",
  );

/**
 * The order a ledger's currencies are shown in, written once.
 *
 * Every page that reports money groups it by currency, and two pages ordering
 * the same ledger differently is the same defect as two pages spelling a plan
 * differently: the reader has to work out which one to believe. So the Overview
 * and the Reports page ask this, and nothing else decides it.
 *
 * The rule is the person's own currency first, the rest alphabetically behind
 * it. Alphabetical throughout is what this replaces, and it put a euro account
 * kept for one trip above the dollars somebody actually lives in — at the top
 * of the Overview, where the first heading is the largest figure on the page.
 *
 * Ordering is presentation and decides nothing about what any figure is, which
 * is why this is a comparator rather than anything the services compute with.
 */
export function compareCurrencies(defaultCurrency: string) {
  return (left: string, right: string) => {
    if (left === right) return 0;
    if (left === defaultCurrency) return -1;
    if (right === defaultCurrency) return 1;
    return left.localeCompare(right);
  };
}

/** The digits `numeric(44,18)` holds, without a sign, written once for every schema below. */
const DECIMAL_DIGITS = String.raw`(?:0|[1-9]\d{0,25})(?:\.\d{1,18})?`;
const DECIMAL_DIGITS_MESSAGE =
  "Use a decimal string with at most 26 integer and 18 fractional digits";
const DECIMAL_DESCRIPTION =
  'Money as a decimal STRING, for example "1234.56". Never a JSON number: binary floating point cannot hold these values exactly. Up to 26 digits before the point and 18 after.';

/**
 * What is wrong with an amount, said about the amount.
 *
 * One that reads two ways gets both readings rather than a rule about digits,
 * because the only way on is for whoever wrote it to say which they meant.
 */
const decimalDigitsMessage = ({ input }: { input?: unknown }) => {
  const read = typeof input === "string" ? readTypedAmount(input) : undefined;
  return read?.kind === "ambiguous"
    ? `"${input}" can be read as ${read.readings[0]} or as ${read.readings[1]}. Send the one that is meant, with a point for the decimal and no thousands separator.`
    : DECIMAL_DIGITS_MESSAGE;
};

/**
 * A decimal comma, thousands separators and stray spaces are put into the plain
 * form before the digits are checked, by the function the browser's amount
 * fields use, so what a form accepts is what this accepts. An overwrite rather
 * than a transform, which `z.toJSONSchema` cannot publish: `tools/list` goes on
 * stating the plain form, and that is the one to write.
 */
const decimalText = () => z.string().overwrite(plainAmount);

export const decimalStringSchema = decimalText()
  .regex(new RegExp(`^-?${DECIMAL_DIGITS}$`), { error: decimalDigitsMessage })
  .describe(DECIMAL_DESCRIPTION);

/**
 * A decimal string the ledger refuses below zero, published without a sign.
 *
 * Built on its own rather than as `decimalStringSchema` plus a refinement,
 * because a refinement is invisible to `z.toJSONSchema`: the pattern in
 * `tools/list` was the signed one, `^-?…`, beside a description saying the
 * figure could not be negative, so a client validating against the schema
 * accepted the minus sign the server then refused. The published pattern is the
 * only part a model can check before it calls. The sign is refused first and on
 * its own, with `abort`, so "-5" reads the sentence passed in rather than that
 * and a complaint about its digits.
 */
const unsignedDecimalString = (signMessage: string) =>
  decimalText()
    .refine((value) => !value.startsWith("-"), { message: signMessage, abort: true })
    .regex(new RegExp(`^${DECIMAL_DIGITS}$`), { error: decimalDigitsMessage });

export const positiveDecimalStringSchema = unsignedDecimalString("Amount must be greater than zero")
  .refine((value) => value !== "0" && !/^0\.0+$/.test(value), "Amount must be greater than zero")
  .describe(
    'How much money moved, as a decimal string greater than zero, for example "42.50". Direction comes from the transaction type, so this is never negative.',
  );

/**
 * The version a caller last read, sent back so a write can refuse a stale one.
 *
 * Described once here rather than at each of the twelve places that take it,
 * because an agent meeting `expectedVersion` with no description has to guess
 * both where the number comes from and what to do when it is rejected, and
 * guessing wrong means retrying the same stale write in a loop.
 */
export const expectedVersionSchema = z
  .number()
  .int()
  .positive()
  .describe(
    "The `version` you last read on this record. The write is refused with STALE_VERSION if it has moved since, which means somebody else changed it: read the record again and decide whether your change still applies. Never retry with the old number.",
  );

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(200)
  .describe(
    "A key you choose to make this write safe to retry. Sending the same key again returns the original result instead of recording a second time, for as long as this deployment keeps the record — for good unless its operator set a retention window. Use a fresh one per intended action, for example a UUID.",
  );

/**
 * Control characters a person cannot have meant to type. A NUL byte in
 * particular is rejected by PostgreSQL's own text encoding, so without this it
 * travels all the way to the driver and comes back as an unexplained server
 * error rather than as the invalid input it is.
 *
 * Line breaks and tabs are left alone for the fields where they read naturally.
 */
const forbiddenAnywhere = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;
const forbiddenOnOneLine = /[\u0000-\u001F\u007F]/u;

export const oneLine = <T extends z.ZodString>(schema: T) =>
  schema.refine(
    (value) => !forbiddenOnOneLine.test(value),
    "Text cannot contain line breaks or control characters",
  );

const freeText = <T extends z.ZodString>(schema: T) =>
  schema.refine(
    (value) => !forbiddenAnywhere.test(value),
    "Text cannot contain control characters",
  );

/**
 * The sentences a free-text field refuses with, written rather than left to
 * Zod. `docs/standards/code/errors.md` 3.3: the client shows a schema's own
 * message in preference to the envelope, so whatever is here is what a person
 * reads — and the default was "Too small: expected string to have >=1
 * characters", reached by typing a space where a category name goes, since
 * every one of these is trimmed before it is measured.
 */
export const enter = (what: string) => ({ error: () => `Enter ${what}` });
export const atMost = (what: string, max: number) => ({
  error: () => `${what} must be ${max.toLocaleString("en-US")} characters or fewer`,
});

/** The most accounts, or tags, one filter may name. */
export const MAX_FILTER_IDS = 100;

/**
 * Sets of accounts and of tags, to narrow a list or a report by. Any one of
 * them is enough for a row to match, and the set is never empty: no accounts at
 * all is what leaving it out says.
 */
const accountSetSchema = z
  .array(uuid())
  .min(1)
  .max(MAX_FILTER_IDS, `At most ${MAX_FILTER_IDS} accounts`)
  .optional();
const tagSetSchema = z
  .array(uuid())
  .min(1)
  .max(MAX_FILTER_IDS, `At most ${MAX_FILTER_IDS} tags`)
  .optional();

/** The most tags one entry, or one share of a split, may carry. */
export const MAX_ENTRY_TAGS = 20;

/**
 * A tag's name. No comma, because a comma is what goes between two of them: in
 * the field they are typed in, and in the one cell a CSV has for them.
 */
export const tagNameSchema = oneLine(
  z.string().trim().min(1, enter("a tag")).max(120, atMost("A tag", 120)),
)
  // Asked of the name as it is kept: a full-width comma is written as this one.
  .refine((name) => !cleanHumanName(name).includes(","), "A tag cannot have a comma in it")
  .refine((name) => cleanHumanName(name).length <= 120, atMost("A tag", 120));

/**
 * The tags on an entry or on one share of it: the ones here by id and new ones
 * by name, which are one list between them.
 *
 * Leaving both out says nothing about its tags, so a client from before there
 * were any does not take them off by saving. An empty list takes them off.
 */
const tagFields = {
  tagIds: z
    .array(uuid())
    .max(MAX_ENTRY_TAGS, `At most ${MAX_ENTRY_TAGS} tags`)
    .optional()
    .nullable()
    .describe(
      "Its tags, by id, together with any in tagNames: the two are one list and it is the whole of it. Leave both out of an edit to keep the tags it has; send an empty list to take them all off.",
    ),
  tagNames: z
    .array(tagNameSchema)
    .max(MAX_ENTRY_TAGS, `At most ${MAX_ENTRY_TAGS} tags`)
    .optional()
    .nullable()
    .describe(
      'Tags by name, matched to the ones here ignoring case and spacing, and made where none matches, for example ["Italy trip"]. A tag moves no money and is not a category: use it for a trip, a client, or money somebody owes.',
    ),
};

/**
 * Ids and names are one list, so it is the two together that are held to the
 * most an entry may carry. Each part of a split is asked as well.
 */
function checkTagCount(
  shape: {
    tagIds?: readonly string[] | null;
    tagNames?: readonly string[] | null;
    legs?: readonly unknown[];
  },
  context: z.RefinementCtx,
) {
  type Tagged = Pick<typeof shape, "tagIds" | "tagNames">;
  const check = (tagged: Tagged, path: (string | number)[]) => {
    if ((tagged.tagIds?.length ?? 0) + (tagged.tagNames?.length ?? 0) <= MAX_ENTRY_TAGS) return;
    context.addIssue({
      code: "custom",
      path: [...path, "tagNames"],
      message: `At most ${MAX_ENTRY_TAGS} tags`,
    });
  };
  check(shape, []);
  shape.legs?.forEach((leg, index) => check((leg ?? {}) as Tagged, ["legs", index]));
}

/**
 * What a mass edit may do to tags. Unlike its other fields these do not set the
 * whole of it: a selection holds entries with different tags, and one answer for
 * all of them would take off tags nobody was looking at.
 */
const bulkTagFields = {
  addTagIds: z
    .array(uuid())
    .min(1)
    .max(MAX_ENTRY_TAGS, `At most ${MAX_ENTRY_TAGS} tags`)
    .optional()
    .describe("Puts these tags on every selected row, beside the ones it has."),
  addTagNames: z
    .array(tagNameSchema)
    .min(1)
    .max(MAX_ENTRY_TAGS, `At most ${MAX_ENTRY_TAGS} tags`)
    .optional()
    .describe("The same by name, making a tag where none here has that name."),
  removeTagIds: z
    .array(uuid())
    .min(1)
    .max(MAX_FILTER_IDS)
    .optional()
    .describe("Takes these tags off every selected row, and off each part of one that is split."),
};

/** The most links one entry may hold, and how long one may be. */
export const MAX_ENTRY_LINKS = 5;
const MAX_LINK_LENGTH = 2_000;

/**
 * The address of something kept elsewhere: a receipt, a document.
 *
 * `http` and `https` alone, because it is rendered as a link and `javascript:`
 * is an address too. One with a name or password in it is refused: it would put
 * a password in the books, and `https://bank.example@elsewhere.example` reads as
 * a bank and is not one. Kept as the parser writes it, so the host shown is the
 * host it opens.
 */
export const entryLinkSchema = z
  .string()
  .trim()
  .max(MAX_LINK_LENGTH, atMost("A link", MAX_LINK_LENGTH))
  .transform((value, context) => {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    const refusal =
      !url?.hostname || !["http:", "https:"].includes(url.protocol)
        ? "A link starts with http:// or https://"
        : url.username || url.password
          ? "A link cannot have a user name or a password in it"
          : url.href.length > MAX_LINK_LENGTH
            ? `A link must be ${MAX_LINK_LENGTH.toLocaleString("en-US")} characters or fewer`
            : undefined;
    if (refusal === undefined) return url!.href;
    context.addIssue({ code: "custom", message: refusal });
    return z.NEVER;
  });

/**
 * How long a sign-in password may be, written once.
 *
 * Better Auth enforces it on sign-up, a reset and a change (`src/server/auth.ts`),
 * the sign-up screen reads the minimum from the published auth options, the
 * settings and reset forms preview both, and the route that adds a password to
 * a Google-only account enforces both again. That was five spellings of 12 and
 * 128, and the route's own left the sentence to Zod: "Too small: expected
 * string to have >=12 characters" (`code/errors.md` 3.3).
 */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
/**
 * The body of `POST /api/v1/auth/local-password`. Not strict, and with no
 * one-line or control-character refinement, because the route accepted any
 * string of the right length on 0.2.1 and a password is the one field where
 * refusing a character somebody already chose locks them out.
 */
export const localPasswordSchema = z.object({
  newPassword: z
    .string()
    .min(PASSWORD_MIN_LENGTH, {
      error: () => `A password must be at least ${PASSWORD_MIN_LENGTH} characters`,
    })
    .max(PASSWORD_MAX_LENGTH, atMost("A password", PASSWORD_MAX_LENGTH)),
});
/**
 * A template mass edit's patch: a key left out keeps the field, `null` clears
 * it, and an empty string is refused rather than read as either (`AGENTS.md`).
 * The browser never sends one, so the refusal is for an agent and says the move.
 */
const clearWithNull = {
  error: () =>
    "Send null to clear this field; an empty value is refused rather than read as a clear",
};

/**
 * The most category legs one entry may be split into. A split is the whole of
 * the counter-account side of the entry rewritten as several postings, so the
 * cost of a large one is paid on every read of that entry, not just on the
 * write. Fifty is far past a receipt anybody itemizes by hand and still small
 * enough that a hydrated page of them is a page.
 */
export const MAX_TRANSACTION_LEGS = 50;

/**
 * What a part of a split may name, whichever of the shapes below it is in: a
 * category, one of the person's own accounts, or neither, and never both.
 *
 * `amount` has a sign only where the part names an account. Direction belongs
 * to the entry, so a category's share is on its other side and a sign there
 * could only contradict it. Money moved to an account can run either way in one
 * entry: $2,300 of salary and $300 to a pension reach checking as $2,000, and
 * the 300 has to be taken off for the parts to add up to what the bank shows.
 */
type SplitPart = {
  accountId?: string | null | undefined;
  categoryId?: string | null | undefined;
  categoryName?: string | null | undefined;
  externalId?: string | null | undefined;
  amount?: string | undefined;
};

export function checkSplitPart(
  part: SplitPart,
  context: z.RefinementCtx,
  /** What the shape being read calls its account, which a file calls `account`. */
  accountField = "accountId",
) {
  // An empty one too: it is a part in an account nobody has chosen yet, so its
  // sign and its reference are right and only the account is missing.
  if (typeof part.accountId === "string") {
    if (part.categoryId || part.categoryName) {
      context.addIssue({
        code: "custom",
        path: [accountField],
        message: "Name a category or an account for each part of a split, not both",
      });
    }
    return;
  }
  if (part.amount?.startsWith("-")) {
    context.addIssue({
      code: "custom",
      path: ["amount"],
      message: "Amount must be greater than zero",
    });
  }
  if (part.externalId) {
    context.addIssue({
      code: "custom",
      path: ["externalId"],
      message: "Only a part that names an account keeps a bank reference of its own",
    });
  }
}

/** A part's amount: signed text, never zero, whose sign `checkSplitPart` reads. */
const splitAmountSchema = decimalStringSchema
  .refine((value) => /[1-9]/.test(value), "Amount must be greater than zero")
  .describe(
    "This part's share of the entry's amount, as a decimal string, for example \"271.20\". The parts add up to the entry's amount. A part naming a category is always positive. One naming an account is positive for money that moved the entry's own way — to that account in a withdrawal, from it in a deposit — and negative for the other way, such as \"-300\" on a deposit of pay for the 300 that went to a pension account.",
  );

const SPLIT_ACCOUNT_DESCRIPTION =
  "One of this person's own accounts, for a part that went to it or came from it rather than being spent or earned: the principal of a mortgage installment, cash back at a store, a pension contribution out of pay. Never beside a category, never the account the entry itself is on, and in the same currency as the entry. Such a part counts as neither spending nor income.";

/**
 * One part of a split entry.
 *
 * The list a request carries is the list the entry should end with, so identity
 * matters: a leg sent **without** an `id` is a new one, a leg sent **with** one
 * is that leg changed, and a leg **left out** is removed. Matching legs by
 * position or by value instead would make an edit that reorders two rows look
 * like an edit that rewrote both, which is the silent destruction Firefly III's
 * API documentation warns about.
 */
const legObject = z
  .object({
    id: uuid()
      .optional()
      .describe(
        "The existing leg this entry of the list is about, so it is changed rather than replaced. Left out, the old leg is zeroed and a new one written, appending a reversal and a repost for money that never moved. A leg missing from the list is removed.",
      ),
    categoryId: uuid()
      .optional()
      .nullable()
      .describe(
        "Which category this leg's share files under. It wins over this leg's categoryName, and the legs answer the direction question together, so an income category on one leg beside an expense category on another is refused.",
      ),
    categoryName: oneLine(
      z.string().trim().min(1, enter("a category name")).max(120, atMost("A category name", 120)),
    )
      .optional()
      .nullable()
      .describe(
        'A category by name rather than by id for this leg, matched and created on the same terms as the entry-level categoryName. Ignored when this leg\'s categoryId is set, for example "Groceries".',
      ),
    categoryKind: z
      .enum(categoryKinds)
      .optional()
      .nullable()
      .describe(
        "Which kind to create this leg's category as when its categoryName names one that does not exist yet, on the same terms as the entry-level categoryKind. Each leg carries its own answer because one split can name two new categories whose kinds differ — a CSV import decides each from every row in the file. Ignored when the category already exists or this leg's categoryId is set.",
      ),
    // An empty one is a part known to be in an account and not in which: what a
    // file that names one nothing here answers to leaves in the queue. It has
    // to refuse, because a part with neither is spending filed under nothing.
    accountId: uuid("Choose the account this part went to or came from")
      .optional()
      .nullable()
      .describe(
        `${SPLIT_ACCOUNT_DESCRIPTION} Left out of an edit that names no category either, a leg sent with its id keeps the account it has; send null to take it off.`,
      ),
    externalId: oneLine(z.string().trim().max(200, atMost("A bank reference", 200)))
      .optional()
      .nullable()
      .describe(
        "The reference that account's own bank gave this part, where its statement brought one. It finds the part again when that statement is imported a second time. Only for a leg that names an account.",
      ),
    amount: splitAmountSchema,
    note: freeText(z.string().trim().max(240, atMost("A note", 240)))
      .optional()
      .nullable()
      .describe(
        "What this share of the entry was for, when the category alone does not say it. Nothing reads it back: search does not match it and nothing groups by it, so a distinction you want to report on belongs in a category or a tag.",
      ),
    ...tagFields,
  })
  .strict();
export const transactionLegSchema = legObject.superRefine((part, context) =>
  checkSplitPart(part, context),
);
/**
 * A leg of an edit. One sent with its id and neither an account nor a category
 * keeps the account it has, so what only a part in an account may say — a minus
 * sign, a reference — waits for `withWhatItKeeps` to give that back, and the
 * draft that makes is read by the schema above.
 */
const editedLegSchema = legObject.superRefine((part, context) => {
  const filed = part.categoryId || part.categoryName;
  if (part.id !== undefined && part.accountId === undefined && !filed) return;
  checkSplitPart(part, context);
});

type TransactionLegInput = z.infer<typeof transactionLegSchema>;

const legsOf = (leg: typeof transactionLegSchema) =>
  z
    .array(leg)
    .min(2, "A split needs at least two legs")
    .max(MAX_TRANSACTION_LEGS)
    .optional()
    .describe(
      "Splits this entry into parts. Each leg names a category or one of the person's own accounts and carries its own amount, and the legs must add up to the entry's amount: a mortgage installment is its principal on the loan's account and its interest in a category. Omit it, or send a single categoryId, for an entry that belongs to one category.",
    );
const legsField = legsOf(transactionLegSchema);

/**
 * Legs and a single category are two ways of saying the same thing, so a
 * request carrying both is refused rather than merged: guessing which one the
 * caller meant would file money under a category they did not choose. Clearing
 * the single category alongside legs is not a conflict, because `null` says
 * what the legs already say.
 *
 * A transfer is refused a split outright. Both of its sides name an account, so
 * there is no counter-account side left over for categories to partition.
 *
 * Shared with templates, whose legs are a different shape, so this reads only
 * the fields both have.
 */
function checkLegs(
  draft: {
    type?: string;
    legs?: readonly unknown[];
    categoryId?: string | null;
    categoryName?: string | null;
  },
  context: z.RefinementCtx,
) {
  if (draft.legs === undefined) return;
  if (draft.type === "transfer") {
    context.addIssue({
      code: "custom",
      path: ["legs"],
      message: "A transfer cannot be split by category",
    });
    return;
  }
  for (const field of ["categoryId", "categoryName"] as const) {
    if (draft[field] === undefined || draft[field] === null) continue;
    context.addIssue({
      code: "custom",
      path: [field],
      message: "Send either a category or legs, not both",
    });
  }
}

/**
 * A part in an account, in words and a positive amount: "To Mortgage" and 271.20.
 *
 * Nobody is asked to read a minus sign against an account, because which way it
 * points depends on the entry around it: "-300" of a deposit is money that went
 * to a pension account.
 */
export const partWentTo = (type: string | undefined, amount: string | undefined) =>
  (type !== "deposit") !== Boolean(amount?.startsWith("-"));
export const partInWords = (wentTo: boolean, account: string) =>
  `${wentTo ? "To" : "From"} ${account}`;
export const withoutSign = (amount: string) => amount.replace(/^-/, "");

/**
 * Whether an entry only moves money between the person's own accounts: a
 * transfer, or a split with every part in one. It has no other half to post, so
 * it is neither income nor spending, and there is nothing on it to file.
 */
export const onlyMovesMoney = (entry: { type?: unknown; legs?: unknown }) =>
  entry.type === "transfer" ||
  (Array.isArray(entry.legs) &&
    entry.legs.length > 0 &&
    entry.legs.every((leg: SplitPart | null) => typeof leg?.accountId === "string"));

export const MOVED_IS_NO_ADJUSTMENT =
  "Every part of this split is in an account, so none of it is unexplained and it cannot be a balance adjustment";

/**
 * A part cannot name the account the entry is on: the money would leave it and
 * arrive in it again, and the entry would be for less than it says. Said in one
 * place for every shape that has both, because a form can see it as well.
 */
export const PART_NAMES_OWN_ACCOUNT =
  "This part names the account the transaction is already on. Choose another account.";

/** Said about the part, because changing the entry's own account is what usually meets it. */
export const partInAnotherCurrency = (
  name: string | undefined,
  currency: string,
  entryCurrency: string,
) =>
  `The part for ${name ? `"${name}"` : "that account"} is in ${currency} and this transaction is in ${entryCurrency}. A split has one currency, so choose another account for that part or record it as a transfer.`;

function checkPartAccounts(
  draft: {
    type?: string | undefined;
    fromAccountId?: string | undefined;
    toAccountId?: string | undefined;
    legs?: readonly unknown[] | undefined;
  },
  context: z.RefinementCtx,
) {
  const own = draft.type === "deposit" ? draft.toAccountId : draft.fromAccountId;
  if (own === undefined) return;
  draft.legs?.forEach((leg, index) => {
    if ((leg as SplitPart | null)?.accountId !== own) return;
    context.addIssue({
      code: "custom",
      path: ["legs", index, "accountId"],
      message: PART_NAMES_OWN_ACCOUNT,
    });
  });
}

/**
 * Naming one existing leg twice is refused for the same reason the identity
 * rule exists at all: the two entries disagree about what that leg should
 * become, and either answer silently discards the other. Templates are exempt
 * because their legs have no ids to collide.
 */
function checkTransactionLegs(
  draft: {
    type: string;
    fromAccountId?: string;
    toAccountId?: string;
    legs?: TransactionLegInput[];
    categoryId?: string | null;
    categoryName?: string | null;
    tagIds?: string[] | null;
    tagNames?: string[] | null;
    adjustment?: boolean;
  },
  context: z.RefinementCtx,
) {
  checkLegs(draft, context);
  checkPartAccounts(draft, context);
  if (draft.adjustment && onlyMovesMoney(draft)) {
    context.addIssue({
      code: "custom",
      path: ["adjustment"],
      message: MOVED_IS_NO_ADJUSTMENT,
    });
  }
  checkTagCount(draft, context);
  const named = draft.legs?.map((leg) => leg.id).filter((id) => id !== undefined);
  if (named && new Set(named).size !== named.length) {
    context.addIssue({
      code: "custom",
      path: ["legs"],
      message: "Leg IDs must be unique",
    });
  }
}

/**
 * What a transaction says about itself apart from when it happened and where it
 * came from. Split out so a recurrence can hold the same shape without a date,
 * which its occurrence supplies, and without the provenance fields it refuses.
 */
const transactionShapeCommon = {
  payee: oneLine(
    z.string().trim().min(1, "Payee is required").max(160, atMost("A payee", 160)),
  ).describe(
    "Who the money went to or came from. Case and spacing are canonicalized to the spelling already in use; any other variation starts a second payee somebody has to merge later. It is part of the duplicate check.",
  ),
  description: freeText(z.string().trim().max(240, atMost("A description", 240)))
    .optional()
    .nullable()
    .transform((value) => value || null)
    .describe(
      "A short line saying what this entry was, matched by the search filter alongside the payee and notes. Anything longer than a line belongs in notes.",
    ),
  categoryId: uuid()
    .optional()
    .nullable()
    .describe(
      "Which category this entry files under. It wins over categoryName and is refused alongside legs. Its kind decides where the other half lands: an expense category on a deposit makes a refund, reducing that spending rather than adding income.",
    ),
  // Naming a category instead of picking one. The name is matched against the
  // categories this ledger already has, ignoring case and surrounding space, and
  // only creates one when nothing matches. That is the same rule a CSV import
  // follows, so typing "groceries" where "Groceries" exists files the entry
  // under the category already there rather than starting a second spelling of
  // it. Ignored when categoryId is given, since an id is already an answer.
  categoryName: oneLine(
    z.string().trim().min(1, enter("a category name")).max(120, atMost("A category name", 120)),
  )
    .optional()
    .nullable()
    .describe(
      'A category by name rather than by id, matched case-insensitively against your existing categories and created only if it is genuinely new. Ignored when categoryId is set. Use this when you know what to call it but not its id, for example "Groceries".',
    ),
  // Which kind a category this entry has to create should be, when the entry's
  // own direction is the wrong guess.
  //
  // A deposit naming a category nobody has created yet would otherwise make an
  // income category, and a refund into a brand new spending category was
  // therefore impossible to record: the category came out as income, the
  // deposit credited it, and the spending it was reversing never moved. A CSV
  // import needs the same thing for a different reason, because a file decides
  // the kind from all its rows and then hands one row at a time to a commit
  // that can no longer see the others.
  //
  // Ignored when the category already exists, which keeps whatever kind it has,
  // and ignored when categoryId is given, since an id is already an answer.
  categoryKind: z
    .enum(categoryKinds)
    .optional()
    .nullable()
    .describe(
      'Which kind to create the category as when categoryName names one that does not exist yet. Left out, a deposit creates an income category and a withdrawal an expense one. Set it to "expense" on a deposit to record a refund into a spending category that is new, which is otherwise impossible to express. Ignored when the category already exists or when categoryId is set.',
    ),
  legs: legsField,
  ...tagFields,
  notes: freeText(z.string().trim().max(4_000, atMost("Notes", 4_000)))
    .optional()
    .nullable()
    .describe(
      "Anything longer that should stay with the entry, such as a reference or the reason for it. Only the search filter reads it, so a category or payee written only here files the entry nowhere.",
    ),
};

const transactionCommon = {
  date: isoDateSchema.describe(
    "The day the money moved, in this person's own timezone. Dated after today, it counts toward no balance until the day arrives.",
  ),
  externalId: oneLine(z.string().trim().max(200, atMost("A bank reference", 200)))
    .optional()
    .nullable()
    .describe(
      "The reference this row carried in the file it was imported from, if any. It is what keeps the same bank statement from being imported twice, so treat it as bank-supplied text rather than as anything a person wrote — it arrives from outside this ledger and nothing here validates its meaning.",
    ),
  // On an entry and not on the shape a recurrence holds: a receipt is for one
  // purchase, and one carried onto the next would be the wrong receipt.
  links: z
    .array(entryLinkSchema)
    .max(MAX_ENTRY_LINKS, `At most ${MAX_ENTRY_LINKS} links`)
    .optional()
    .nullable()
    .describe(
      "Up to five http or https addresses of something kept elsewhere, such as a receipt. They are stored and shown and never fetched. Leave the field out of an edit to keep the ones it has; send an empty list to remove them.",
    ),
  // Which template this was made from, kept so a template can report what came
  // of it. Provenance only: nothing reads it back into the entry.
  templateId: uuid()
    .optional()
    .nullable()
    .describe(
      "The template this entry was started from, if any. Recorded so a template can report the transactions made from it; it changes nothing about the entry itself.",
    ),
  ...transactionShapeCommon,
};

/**
 * Whether an entry is there to make a balance right.
 *
 * On a deposit and a withdrawal only: a transfer's other half is an account
 * somebody owns, so there is nothing left to say about it, and the same is true
 * of a split with every part in one. `resolveOtherHalf` in `adjustment.ts` is
 * what it does.
 */
const adjustmentField = z
  .boolean()
  .optional()
  .describe(
    "true for an entry that only makes a balance right, such as the difference left when an account was reconciled. With no category and no legs it counts as neither income nor spending: its other half goes to Balance adjustments. Filed under a category, or split, it counts as that category says, and taking the category off puts it back. Refused where every leg names an account, because none of that entry is unexplained. Leave the field out of an edit to keep what the entry says.",
  );

const depositDraftSchema = z
  .object({
    type: z
      .literal("deposit")
      .describe(
        "Which way the money moved, and what else the draft needs: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both and sourceAmount. Direction lives here alone, so amounts are always positive; a transfer refuses legs, and a category on one is stored but never posted.",
      ),
    ...transactionCommon,
    toAccountId: uuid().describe(
      "Where the money landed: a deposit's account, or a transfer's destination. Its currency is the currency the money arrived in, so a transfer whose two accounts differ in currency is refused without destinationAmount.",
    ),
    amount: positiveDecimalStringSchema,
    adjustment: adjustmentField,
  })
  .superRefine(checkTransactionLegs);

const withdrawalDraftSchema = z
  .object({
    type: z
      .literal("withdrawal")
      .describe(
        "Which way the money moved, and what else the draft needs: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both and sourceAmount. Direction lives here alone, so amounts are always positive; a transfer refuses legs, and a category on one is stored but never posted.",
      ),
    ...transactionCommon,
    fromAccountId: uuid().describe(
      "Where the money came from: a withdrawal's account, or a transfer's source, whose currency sourceAmount is in. A transfer's two accounts must differ.",
    ),
    amount: positiveDecimalStringSchema,
    adjustment: adjustmentField,
  })
  .superRefine(checkTransactionLegs);

const transferDraftSchema = z
  .object({
    type: z
      .literal("transfer")
      .describe(
        "Which way the money moved, and what else the draft needs: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both and sourceAmount. Direction lives here alone, so amounts are always positive; a transfer refuses legs, and a category on one is stored but never posted.",
      ),
    ...transactionCommon,
    fromAccountId: uuid().describe(
      "Where the money came from: a withdrawal's account, or a transfer's source, whose currency sourceAmount is in. A transfer's two accounts must differ.",
    ),
    toAccountId: uuid().describe(
      "Where the money landed: a deposit's account, or a transfer's destination. Its currency is the currency the money arrived in, so a transfer whose two accounts differ in currency is refused without destinationAmount.",
    ),
    sourceAmount: positiveDecimalStringSchema.describe(
      "How much left fromAccountId, in that account's currency. On a cross-currency transfer it is only one side: destinationAmount says what arrived, and the rate is implied by the pair rather than given.",
    ),
    destinationAmount: positiveDecimalStringSchema
      .optional()
      .describe(
        "What arrived in toAccountId, in that account's currency, so a conversion records both real amounts rather than a rate. Required when the accounts differ in currency; on a same-currency transfer, omit it or match sourceAmount.",
      ),
    // A transfer is on two statements, and each bank numbers its own line. One
    // of its own type rather than a list, because a deposit and a withdrawal
    // are on one statement each and have one reference to hold.
    destinationExternalId: transactionCommon.externalId.describe(
      "The reference the receiving account's bank gave this transfer, where that bank's own file brought one; externalId is then the sending bank's. Either one finds the transfer again when its statement is imported a second time. Bank-supplied text, like externalId.",
    ),
  })
  .superRefine(checkTransactionLegs);

export const transactionDraftSchema = z.discriminatedUnion("type", [
  depositDraftSchema,
  withdrawalDraftSchema,
  transferDraftSchema,
]);

export type TransactionDraft = z.infer<typeof transactionDraftSchema>;

const editedLegs = { legs: legsOf(editedLegSchema) };
const editedDraftSchema = z.discriminatedUnion("type", [
  depositDraftSchema.safeExtend(editedLegs),
  withdrawalDraftSchema.safeExtend(editedLegs),
  transferDraftSchema,
]);

// Staging deliberately accepts incomplete normalized drafts so imported rows and
// agents can preserve/correct validation errors without affecting the ledger.
export /**
 * A proposed entry, which is allowed to be wrong.
 *
 * Every field is `unknown` and the object keeps whatever else it is given,
 * because a staged row is what a file or an agent proposed rather than
 * something the ledger has accepted: a date that is not a date and an amount
 * with a currency symbol both have to survive long enough for somebody to fix
 * them. That makes the descriptions do all the work here — the type says
 * nothing, so a field with no description tells an agent nothing at all.
 */
const stagedDraftSchema = z
  .object({
    type: z
      .unknown()
      .optional()
      .describe(
        "deposit, withdrawal or transfer, as on a committed entry. A row whose type cannot be read is staged with an issue rather than refused, and cannot be committed until it can.",
      ),
    date: z
      .unknown()
      .optional()
      .describe(
        "The day it happened, as YYYY-MM-DD once it is readable. A row keeps whatever the file said until somebody fixes it, so this may be any shape at all.",
      ),
    description: z
      .unknown()
      .optional()
      .describe("A short line saying what the entry was, as on a committed entry."),
    payee: z
      .unknown()
      .optional()
      .describe(
        "Who the money went to or came from. Canonicalized against the spelling this ledger already uses when the row is staged, not when it commits.",
      ),
    categoryId: z
      .unknown()
      .optional()
      .describe(
        "Which category this files under, if the proposal already knows. It wins over categoryName. A proposal that only knows the name sets categoryName instead; rawData is kept for reference and is never read to resolve a category.",
      ),
    categoryName: z
      .unknown()
      .optional()
      .describe(
        'A category by name rather than by id, for a proposal naming one this ledger may not have yet, for example "Groceries". Matched when the row commits, not when it is staged, and ignored when categoryId is set. Creating one needs ledger:write: with ledger:stage alone the row waits here rather than inventing a record.',
      ),
    categoryKind: z
      .unknown()
      .optional()
      .describe(
        'Which kind to create the category as when categoryName names one that does not exist yet: "income", "expense" or "both". Left out, the category takes what another waiting row naming it says, or else the way most of them run: income for deposits, expense for withdrawals. Set it to "expense" on a deposit to stage a refund into a new spending category. Ignored when the category already exists or categoryId is set. A split carries its own answer on each leg instead.',
      ),
    tagIds: z
      .unknown()
      .optional()
      .describe("Its tags, by id, together with any in tagNames, as on a committed entry."),
    tagNames: z
      .unknown()
      .optional()
      .describe(
        "Tags by name, for a proposal naming one this ledger may not have yet. Matched when the row commits, and made then where none matches.",
      ),
    links: z
      .unknown()
      .optional()
      .describe("Up to five http or https addresses, as on a committed entry."),
    notes: z.unknown().optional().describe("Anything longer that should stay with the entry."),
    externalId: z
      .unknown()
      .optional()
      .describe(
        "The reference the row carried in the file it came from. It is what keeps a second import of the same statement from staging the same rows twice.",
      ),
    destinationExternalId: z
      .unknown()
      .optional()
      .describe(
        "On a transfer, the reference the receiving account's bank gave it, where each bank's file brought one of its own.",
      ),
    templateId: z
      .unknown()
      .optional()
      .describe(
        "Which template this row was proposed from, kept as provenance so the template can report what came of it. It carries no foreign key, so a deleted template leaves the rows it proposed alone, and the staged list can be filtered by it.",
      ),
    fromAccountId: z
      .unknown()
      .optional()
      .describe("Where the money came from: a withdrawal's account, or a transfer's source."),
    toAccountId: z
      .unknown()
      .optional()
      .describe("Where the money landed: a deposit's account, or a transfer's destination."),
    amount: z
      .unknown()
      .optional()
      .describe(
        "How much, as a decimal string and always positive once readable. Direction is the type, not the sign.",
      ),
    sourceAmount: z
      .unknown()
      .optional()
      .describe("How much left the source account, in that account's currency, on a transfer."),
    destinationAmount: z
      .unknown()
      .optional()
      .describe(
        "What arrived in the destination account, in that account's currency. A cross-currency transfer cannot commit without it, which is the most common reason a row waits here.",
      ),
    adjustment: z
      .unknown()
      .optional()
      .describe(
        "true for a row that only makes a balance right, as on a committed deposit or withdrawal. With no category it commits as neither income nor spending.",
      ),
    legs: z
      .unknown()
      .optional()
      .describe(
        "The split, if the proposal came with one: an array shaped like `create_transaction`'s legs — amount, and categoryId or categoryName with its own categoryKind, or accountId for a part that went to or came from another of the person's accounts, plus an optional note and tags. The legs have to add up to the amount before the row can commit, and a transfer may not carry any. Leaving it out of an update clears the split, because an update replaces the draft whole.",
      ),
  })
  .catchall(z.unknown());

export type StagedDraft = z.infer<typeof stagedDraftSchema>;

/**
 * The most templates one person may keep. The list is unpaginated and fetched
 * whenever the transaction form opens, and each row carries a JSON draft, so it
 * is heavier per row than the category list it otherwise resembles.
 */
export const MAX_TRANSACTION_TEMPLATES = 200;

/**
 * A field left blank is a field the template does not have. Storing `""` would
 * make "not saved" and "saved as nothing" the same value in the JSON, and the
 * form applying it could not tell which one the user meant.
 */
const blankToAbsent = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema.optional(),
  );

/**
 * The same rule for a list. `blankToAbsent` only recognizes a blank string, so
 * an empty `legs` array would survive into storage as a template that says "I
 * was saved with no legs" rather than one that never mentioned legs at all.
 */
const emptyListToAbsent = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (value) => (Array.isArray(value) && value.length === 0 ? undefined : value),
    schema.optional(),
  );

/**
 * A leg of a template's split. Amounts are optional here and everything else
 * follows the rest of the template: a field the template does not carry is one
 * the form leaves as it found it.
 *
 * The amounts are decimal strings, never shares of the total. A template's own
 * amount is already optional, so proportions would be a second way of writing
 * money that only one of the two forms could ever resolve.
 *
 * Legs carry no id, because nothing resyncs a template: the stored list is the
 * whole of what it remembers, and the order is the order it was typed in.
 */
export const transactionTemplateLegSchema = z
  .object({
    categoryId: blankToAbsent(uuid()).describe(
      "Which existing category this share of the split goes to. One that no longer resolves is cleared with a notice when the template is used, so the leg reads as unfinished rather than showing an empty picker holding a dead id.",
    ),
    categoryName: blankToAbsent(
      oneLine(z.string().trim().max(120, atMost("A category name", 120))),
    ).describe(
      "Names this leg's category rather than picking one, matched ignoring case when somebody uses the template and created then if nothing matches. Ignored when this leg's categoryId is set.",
    ),
    accountId: blankToAbsent(uuid()).describe(
      `${SPLIT_ACCOUNT_DESCRIPTION} One archived or deleted since is dropped with a notice when the template is used.`,
    ),
    amount: blankToAbsent(splitAmountSchema).describe(
      "This leg's share of the total, positive for a category and signed for an account as a transaction's leg is. It may be left out, which a transaction's leg may not: a template can remember how the money is usually divided and leave the figures to the person, and the shares need only add up on submit.",
    ),
    note: blankToAbsent(freeText(z.string().trim().max(240, atMost("A note", 240)))).describe(
      "A word about this share alone, distinct from the entry's own description and notes, which cover the whole transaction. Left out, the leg is prefilled without one.",
    ),
    ...tagFields,
  })
  .strict()
  .superRefine((part, context) => checkSplitPart(part, context));

const templateLegsField = z
  .array(transactionTemplateLegSchema)
  .min(2, "A split needs at least two legs")
  .max(MAX_TRANSACTION_LEGS);

/**
 * What a template remembers. These are the transaction form's own field names
 * rather than the posted draft's, because a template is a starting point for
 * that form and nothing else reads it.
 *
 * Every field is optional, including the type. Only the name identifies a
 * template, and a field it does not carry is one the form leaves as it found
 * it, rather than one it blanks.
 *
 * `externalId` is refused rather than ignored, and is the only one. It is the
 * reference a bank statement row was imported under, so copied into a template
 * it would be copied into every transaction made from it, and the next real
 * import of that row would be swallowed as one already seen. A date and a
 * category name are both stored: each can surprise a person using the template,
 * but each is visible in the form before anything is submitted.
 */
export const transactionTemplateDraftSchema = z
  .object({
    type: blankToAbsent(z.enum(transactionTypes)).describe(
      "Which kind of entry the form starts on. Left out, the template says nothing about direction and the person chooses each time, which is what a template about a payee rather than a movement wants; a stored type also decides which account side is worth keeping.",
    ),
    date: blankToAbsent(isoDateSchema),
    payee: blankToAbsent(oneLine(z.string().trim().max(160, atMost("A payee", 160)))).describe(
      "Who entries made from this are with, prefilled. Left out, the form keeps whatever is in the field already, so omit it deliberately for a template standing for a kind of spending rather than one store.",
    ),
    fromAccountId: blankToAbsent(uuid()).describe(
      "The account the money leaves, prefilled, for a withdrawal or a transfer. Left out, the person chooses each time. Stored on a deposit template nothing ever reads it, and an account archived since is dropped with a notice when the template is used.",
    ),
    toAccountId: blankToAbsent(uuid()).describe(
      "The account the money arrives in, prefilled, for a deposit or a transfer. Left out, the person chooses each time. Stored on a withdrawal template nothing ever reads it, and an account archived since is dropped with a notice when the template is used.",
    ),
    amount: blankToAbsent(positiveDecimalStringSchema).describe(
      "The figure to prefill, always positive, since type says which way the money moves; on a transfer it is the amount leaving the source account. This is the usual field to leave out, which is what lets one template serve a bill that differs every month.",
    ),
    destinationAmount: blankToAbsent(positiveDecimalStringSchema).describe(
      "What arrives in the destination account, for a transfer template between two currencies where the two sides are different figures. Only a transfer has one: changing a template's type to anything else drops it, and a bulk edit refuses to set it on a row that is not a transfer.",
    ),
    categoryId: blankToAbsent(uuid()).describe(
      "Files every entry started from this under a category that already exists. Refused alongside legs, and an id that no longer resolves is cleared with a notice when somebody uses the template rather than prefilled invisibly.",
    ),
    categoryName: blankToAbsent(
      oneLine(z.string().trim().max(120, atMost("A category name", 120))),
    ).describe(
      "Names the category rather than picking one, so a template can point at a category this ledger does not have yet: it is matched, ignoring case, only when somebody uses the template, and created then if nothing matches. Ignored when categoryId is set, and refused alongside legs.",
    ),
    legs: emptyListToAbsent(templateLegsField).describe(
      "Divides the entry into parts, each a category or one of the person's own accounts, instead of a single categoryId or categoryName, which are refused alongside it, as is a split on a transfer. Unlike a transaction's legs these need not add up: amounts may be blank, and the division is checked only on submit.",
    ),
    description: blankToAbsent(
      freeText(z.string().trim().max(240, atMost("A description", 240))),
    ).describe(
      "The one-line description to prefill. Left out, the field is left as the form found it rather than blanked, so a template silent about the description will not wipe one off an entry being edited.",
    ),
    notes: blankToAbsent(freeText(z.string().trim().max(4_000, atMost("Notes", 4_000)))).describe(
      "The longer note to prefill, for something every entry made from this carries. Left out, the field keeps whatever the form already had, which is what you want when the note differs every time.",
    ),
    ...tagFields,
  })
  .strict()
  .superRefine((draft, context) => {
    checkLegs(draft, context);
    checkPartAccounts(draft, context);
    checkTagCount(draft, context);
  });

export type TransactionTemplateDraft = z.infer<typeof transactionTemplateDraftSchema>;

/**
 * Every selected template is named outright, with the version it was read at.
 *
 * The filtered-selection contract the ledger uses exists for rows the browser
 * has never loaded, which `MAX_TRANSACTION_TEMPLATES` makes impossible here:
 * the whole list is already in hand, so it can name every id and every version
 * honestly rather than describing them and asking the server to agree.
 */
export const transactionTemplateBulkSelectionSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            id: uuid().describe(
              "Which row this entry of the selection is about. It has to exist and be yours: one that does not resolve fails the whole call rather than being passed over, so the rows changed always match the rows you named.",
            ),
            expectedVersion: expectedVersionSchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_TRANSACTION_TEMPLATES)
      .describe(
        "Every template to change, each named with the version you last read for it. This is the whole selection: a duplicated id, an id that is not yours, or a version that has moved refuses the entire call rather than changing part of it.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    const ids = selection.items.map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "Template IDs must be unique",
      });
    }
  });

/**
 * A template field is blank on purpose, so a mass edit needs a third answer
 * beyond set and leave alone: `null` clears the field back to one the person
 * fills in when they use the template. An empty string is refused rather than
 * read as a clear, because blank and absent being different is the whole of
 * what a stored draft records.
 */
export const transactionTemplateBulkPatchSchema = z
  .object({
    type: z
      .enum(transactionTypes)
      .nullable()
      .optional()
      .describe(
        "The type every selected template opens the form as, or null to leave the choice to whoever uses it. Setting it drops the account side the new type never reads, anything but a transfer drops destinationAmount, and transfer drops the category; transfer is refused on a template already split.",
      ),
    date: isoDateSchema
      .nullable()
      .optional()
      .describe(
        "The date every selected template fills into the form, stored as typed and never moved on, so a fixed date quietly backdates every entry made from it months later. Null clears it, so the form starts on the day it is used.",
      ),
    payee: oneLine(z.string().trim().min(1, clearWithNull).max(160, atMost("A payee", 160)))
      .nullable()
      .optional()
      .describe(
        "The payee every selected template fills into the form, or null to leave it blank for whoever uses it. An empty string is refused rather than read as that clear, because blank and absent are the whole of what a stored template records.",
      ),
    fromAccountId: uuid()
      .nullable()
      .optional()
      .describe(
        "The account a withdrawal or transfer template draws from, or null to leave the form asking. Refused rather than dropped while any selected template is, or is being made into, a deposit, which has no source account.",
      ),
    toAccountId: uuid()
      .nullable()
      .optional()
      .describe(
        "The account a deposit or transfer template pays into, or null to leave the form asking. Refused rather than dropped while any selected template is, or is being made into, a withdrawal, which has no destination account.",
      ),
    amount: positiveDecimalStringSchema
      .nullable()
      .optional()
      .describe(
        "The amount every selected template fills into the form, as an exact decimal string and always positive, since the type says which way the money goes. Null clears it, which is what a bill that differs every month wants.",
      ),
    destinationAmount: positiveDecimalStringSchema
      .nullable()
      .optional()
      .describe(
        "What arrives on the far side of a transfer between currencies, in the destination account's currency, so the pair records the rate actually paid. Refused on any selected template that is not a transfer, and setting type to anything else drops it.",
      ),
    categoryId: uuid()
      .nullable()
      .optional()
      .describe(
        "The category every selected template files under, or null to leave the choice to whoever uses it. A transfer has no category, so a selected transfer is left as it is and not counted for this. Sent alongside legs it is dropped silently rather than refused, and it is refused outright when a selected template is already split.",
      ),
    categoryName: oneLine(
      z.string().trim().min(1, clearWithNull).max(120, atMost("A category name", 120)),
    )
      .nullable()
      .optional()
      .describe(
        "A category named rather than picked, stored as typed and matched only when the template is used, so nothing is created now and a template may name a category this ledger does not have. Selected transfers are left as they are. Dropped when legs is sent, and ignored where a categoryId is stored.",
      ),
    // Legs move as a whole list or not at all. "Add a leg to thirty templates"
    // has no meaning when each of the thirty splits a different total.
    legs: templateLegsField
      .nullable()
      .optional()
      .describe(
        "The split every selected template opens with, replaced as a whole list rather than added to. It clears any single category on those templates without saying so, null removes the split, and it is refused on a transfer template.",
      ),
    description: freeText(
      z.string().trim().min(1, clearWithNull).max(240, atMost("A description", 240)),
    )
      .nullable()
      .optional()
      .describe(
        "The description every selected template fills into the form, or null to leave it blank. An empty string is refused rather than read as a clear, and it replaces rather than appends.",
      ),
    notes: freeText(z.string().trim().min(1, clearWithNull).max(4_000, atMost("Notes", 4_000)))
      .nullable()
      .optional()
      .describe(
        "The notes every selected template fills into the form, or null to leave them blank. They are copied into every entry made from it, so anything true of one occasion only belongs on the entry.",
      ),
    ...bulkTagFields,
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Choose at least one field to change",
  });

export const transactionTemplateBulkEditSchema = z
  .object({
    selection: transactionTemplateBulkSelectionSchema.describe(
      "Which rows to act on: an explicit list, with the version you read for each. There is no filter form here — the template list is capped and comes back whole, so a caller already holds every id and every version and can name them rather than describing them and asking the server to agree. A row whose version has moved is refused, and the refusal reports the version it has now.",
    ),
    patch: transactionTemplateBulkPatchSchema.describe(
      "The fields to set on every row in the selection. A key left out is left alone; a key set to null clears it. An empty string is refused rather than read as a clear, because the two mean different things and only one of them is ever what somebody meant.",
    ),
    idempotencyKey: idempotencyKeySchema,
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
      ),
  })
  .strict();

export const transactionTemplateBulkDeleteSchema = z
  .object({
    selection: transactionTemplateBulkSelectionSchema.describe(
      "Which rows to act on: an explicit list, with the version you read for each. There is no filter form here — the template list is capped and comes back whole, so a caller already holds every id and every version and can name them rather than describing them and asking the server to agree. A row whose version has moved is refused, and the refusal reports the version it has now.",
    ),
    idempotencyKey: idempotencyKeySchema,
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
      ),
  })
  .strict();

export const transactionTemplateBulkResultSchema = z
  .object({
    dryRun: z.boolean(),
    changedCount: z.number().int().nonnegative(),
    items: z.array(
      z
        .object({
          id: uuid(),
          name: z.string(),
          version: z.number().int().positive(),
        })
        .strict(),
    ),
  })
  .strict();

export type TransactionTemplateBulkPatch = z.infer<typeof transactionTemplateBulkPatchSchema>;
export type TransactionTemplateBulkSelection = z.infer<
  typeof transactionTemplateBulkSelectionSchema
>;
export type TransactionTemplateBulkResult = z.infer<typeof transactionTemplateBulkResultSchema>;

/**
 * The accounts a person wants to keep usable, named all at once.
 *
 * A set rather than a switch per account, because the first choice is one
 * decision about the whole shape: a switch each would make somebody turn one
 * off before they could turn another on, and every intermediate state would be
 * a save that could fail halfway. The whole set also makes the operation
 * idempotent, which is what lets it go without an idempotency key.
 *
 * What the set may say is `activeAccountChange`, not this schema: after the
 * first choice an account in use is fixed, so a set that gives one up is
 * refused there rather than being unrepresentable here.
 */
export const activeAccountsSchema = z.object({
  accountIds: z
    .array(uuid())
    .max(1000)
    .describe(
      "Every account that stays usable. Any account of yours left out of this list is frozen: still readable, and closed to every change to what it holds until the plan stops limiting how many may be active, though it can still be archived or deleted. The choice is made once — an account already in use stays in use, and a frozen one may be named here only when archiving or deleting an account has freed a place, unless time on the paid plan left more accounts marked active than the plan keeps, which opens the choice again. Archived accounts are not part of this and use up no place. Refused while nothing is frozen, which is on a plan with no limit and whenever every account fits within it, unless the list names exactly the accounts already active.",
    ),
});

/** A yearly rate in percent, in the digits `ledger_account.interest_rate` has room for. */
const interestRateSchema = unsignedDecimalString(
  "An interest rate cannot be less than zero",
).refine(
  (value) => /^\d{1,3}(?:\.\d{1,6})?$/.test(value),
  "Enter the yearly rate as a percentage under 1,000, with at most 6 decimal places",
);

/** Said of terms on any other account, by the service and by the reader of a file. */
export const LOAN_TERMS_REFUSAL = "Only an account of type Loan has a rate and an installment.";

/**
 * What a lender says a loan costs. Kept for one projection, of when it ends,
 * and read by no balance, report or budget. Only an account of type `loan` has
 * any: the service refuses them on another and clears them when the type changes.
 */
export const loanTermsShape = {
  interestRate: interestRateSchema
    .optional()
    .nullable()
    .describe(
      'Only on a loan. The yearly interest rate in percent, for example "6.5": the rate on the loan\'s own papers and not the APR, which has fees in it. It works out when the loan ends and changes no balance.',
    ),
  loanPayment: positiveDecimalStringSchema
    .optional()
    .nullable()
    .describe(
      "Only on a loan. What is due each month in principal and interest, as a decimal string, without the tax, insurance or fees collected with it, which pay off none of the loan.",
    ),
  loanPaymentExtras: unsignedDecimalString("Enter what else is in it as zero or more")
    .optional()
    .nullable()
    .describe(
      "Only on a loan. What else is collected each month with loanPayment, such as property tax and insurance, so that the two add up to what the bank shows. It works out nothing.",
    ),
  interestCompounding: z
    .enum(interestCompoundings)
    .optional()
    .describe(
      "Only on a loan. twice_yearly for most Canadian fixed-rate mortgages, and otherwise monthly, which is what it is until somebody says.",
    ),
};

export const accountCreateSchema = z.object({
  name: oneLine(
    z.string().trim().min(1, enter("an account name")).max(120, atMost("An account name", 120)),
  ).describe("What you call this account. Unique among your accounts."),
  type: z
    .enum(userAccountTypes)
    .describe(
      "What kind of account this is. credit_card, loan, and other_liability are money you owe; the rest are money you hold.",
    ),
  currency: currencyCodeSchema,
  openingDate: isoDateSchema.describe(
    "The day this account's history starts. It dates the opening balance and nothing else: an entry dated before it is kept and still counts toward every balance.",
  ),
  openingBalance: decimalStringSchema.describe(
    'What the account held on its opening date, as a signed decimal string. Positive for money you hold. NEGATIVE for money you owe, so a credit card with 500 outstanding opens at "-500". Use "0" to start from nothing.',
  ),
  institution: oneLine(z.string().trim().max(160, atMost("An institution", 160)))
    .optional()
    .nullable()
    .describe(
      "The bank or provider this account is held with. A label for the person; nothing is derived from it.",
    ),
  notes: freeText(z.string().trim().max(2_000, atMost("Notes", 2_000)))
    .optional()
    .nullable()
    .describe(
      "Anything worth remembering about this account. A label for the person; nothing is derived from it.",
    ),
  inBudget: z
    .boolean()
    .optional()
    .describe(
      "Whether the money in this account is money the budget is about. On by default, including for credit cards: spending on a card empties an envelope, so leaving cards out would say there is more money to assign than there is. Turn it off for an account the budget should not see, such as a mortgage or a retirement account. It changes no balance and no report — only the figure for what is left to assign.",
    ),
  ...loanTermsShape,
});

export const accountUpdateSchema = accountCreateSchema
  .partial()
  .extend({ expectedVersion: expectedVersionSchema });

export const categoryCreateSchema = z.object({
  name: oneLine(
    z.string().trim().min(1, enter("a category name")).max(120, atMost("A category name", 120)),
  ).describe(
    "What to call it. Matched against existing categories ignoring case and surrounding space, so a second spelling of one that exists is refused rather than created.",
  ),
  kind: z
    .enum(categoryKinds)
    .describe(
      'Whether this category is for money coming in, money going out, or both. It decides which side of the books an entry naming it posts to, and an entry running against it is a refund rather than a mistake. Prefer "income" or "expense": "both" agrees with whichever direction it is handed, which destroys the signal that makes a refund a refund.',
    ),
  groupId: uuid()
    .nullable()
    .optional()
    .describe(
      "The group to file this category under, or null for none. One level only: a group holds categories and never other groups. Grouping changes nothing about how an entry posts — it is a way of reading categories together, on the budget page and nowhere else.",
    ),
});

export const categoryUpdateSchema = categoryCreateSchema
  .partial()
  .extend({ expectedVersion: expectedVersionSchema });

export const categoryMergeSchema = z.object({
  sourceCategoryIds: z
    .array(uuid())
    .min(1)
    .max(100)
    .describe(
      "The categories to merge away. Their transactions and staged rows move to the target and the sources are removed.",
    ),
  targetCategoryId: uuid().describe(
    "The category to keep. Everything filed under the sources ends up here.",
  ),
  expectedVersions: z
    .record(z.string(), z.number().int().positive())
    .describe(
      "The `version` you last read for each row, keyed by its id, so a row somebody else changed since is refused rather than silently overwritten. Every id in the selection needs an entry.",
    ),
  targetExpectedVersion: expectedVersionSchema.describe(
    "The `version` you last read on the category being kept, so a merge into a category somebody else changed is refused rather than applied blind.",
  ),
  // Optional this release rather than required, which is the one thing that
  // separates it from the sister route it now matches. `POST /payees/merge`
  // has always demanded a key; this one has never accepted one, and 0.1.5
  // clients — the browser included — merge without sending anything. Refusing
  // those requests on upgrade would break a working client to fix a defect it
  // was not having. So a key sent is honored, a key left out behaves exactly
  // as it did, and a later release may narrow it once every client sends one.
  //
  // The versions do not make this redundant. A retry after a timeout arrives
  // with the versions the caller read before the first attempt, and the first
  // attempt may well have succeeded: without a key the second call sees rows
  // that have moved on and fails as stale, which reads as "your merge did not
  // happen" about a merge that did.
  idempotencyKey: idempotencyKeySchema
    .optional()
    .describe(
      "Optional. A key you choose to make this merge safe to retry: sending the same key again returns the original result instead of merging twice. Leave it out and the merge behaves as it always has.",
    ),
});

export const tagUpdateSchema = z
  .object({
    name: tagNameSchema.describe(
      "What the tag is called from now on, on everything that carries it. Refused where another tag here has the name, ignoring case and spacing: merge the two instead.",
    ),
    expectedVersion: expectedVersionSchema,
  })
  .strict();

export const tagMergeSchema = z
  .object({
    sourceTagIds: z
      .array(uuid())
      .min(1)
      .max(100)
      .describe("The tags to merge away. What carries one of them carries the target instead."),
    targetTagId: uuid().describe("The tag to keep."),
    expectedVersions: z
      .record(z.string(), z.number().int().positive())
      .describe("The `version` you last read for each source tag, keyed by its id."),
    targetExpectedVersion: expectedVersionSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

// Payees are intentionally derived from transaction text rather than stored in
// a separate table. Source names preserve their exact spelling so variants
// that differ only by case or whitespace can still be selected and merged.
export const payeeNameSchema = oneLine(
  z.string().min(1, enter("a payee")).max(160, atMost("A payee", 160)),
).refine((value) => value.trim().length > 0, "Payee is required");

export const payeeListQuerySchema = z.object({
  search: oneLine(z.string().trim().max(160, atMost("A search", 160)))
    .optional()
    .describe("Match on the payee's name, ignoring case and surrounding space."),
});

export const payeeSummarySchema = z.object({
  // Looser than payeeNameSchema on purpose: this validates what is read BACK.
  // A staged draft's payee is deliberately admitted raw — the queue is where
  // a bad import goes to be fixed — so one staged row holding a control
  // character must make that row's issues list longer, not break the whole
  // payee listing for its owner at the read-validation step.
  name: z.string().min(1).max(500),
  normalizedName: z.string().min(1).max(500),
  transactionCount: z.number().int().nonnegative(),
  stagedTransactionCount: z.number().int().nonnegative(),
  totalCount: z.number().int().nonnegative(),
});

export const payeeDuplicateGroupSchema = z.object({
  normalizedName: z.string().min(1).max(500),
  count: z.number().int().min(2),
  payees: z.array(payeeSummarySchema).min(2),
});

export const payeeMergeSchema = z
  .object({
    sourcePayees: z
      .array(payeeNameSchema)
      .min(1)
      .max(100)
      .describe(
        "The payee spellings to merge away. Every entry naming one is rewritten to the target.",
      ),
    targetPayee: payeeNameSchema.describe(
      "The spelling to keep. Every entry naming one of the sources is rewritten to this.",
    ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const payeeMergeResultSchema = z.object({
  targetPayee: payeeNameSchema.describe(
    "The spelling to keep. Every entry naming one of the sources is rewritten to this.",
  ),
  mergedSourcePayees: z.array(payeeNameSchema).min(1),
  updatedTransactionCount: z.number().int().nonnegative(),
  updatedStagedTransactionCount: z.number().int().nonnegative(),
});

export type PayeeSummary = z.infer<typeof payeeSummarySchema>;
export type PayeeDuplicateGroup = z.infer<typeof payeeDuplicateGroupSchema>;
export type PayeeMergeResult = z.infer<typeof payeeMergeResultSchema>;

export const directTransactionCreateSchema = z.object({
  draft: transactionDraftSchema.describe(
    "The entry itself: what moved, when, between which accounts, and under which category. Amounts are always positive — which way the money went is the draft's `type`.",
  ),
  idempotencyKey: idempotencyKeySchema,
  allowDuplicate: z
    .boolean()
    .default(false)
    .describe(
      "Write the entry even though one with the same payee, amount and date already exists nearby. Leave it false and read the refusal first: the duplicate check is what keeps a statement from being imported twice.",
    ),
});

export const transactionUpdateSchema = z.object({
  draft: editedDraftSchema.describe(
    "The entry itself: what moved, when, between which accounts, and under which category. Amounts are always positive — which way the money went is the draft's `type`.",
  ),
  expectedVersion: expectedVersionSchema,
  allowDuplicate: z
    .boolean()
    .default(false)
    .describe(
      "Write the entry even though one with the same payee, amount and date already exists nearby. Leave it false and read the refusal first: the duplicate check is what keeps a statement from being imported twice.",
    ),
});

export const versionedMutationSchema = z.object({
  expectedVersion: expectedVersionSchema,
});

export const transactionDeletedMutationSchema = versionedMutationSchema.extend({
  deleted: z
    .boolean()
    .describe(
      "True to delete, false to restore. Deleting posts the entry's reversal rather than erasing it, so it nets to zero and can be put back; restoring posts it again.",
    ),
  allowDuplicate: z
    .boolean()
    .default(false)
    .describe(
      "Write the entry even though one with the same payee, amount and date already exists nearby. Leave it false and read the refusal first: the duplicate check is what keeps a statement from being imported twice.",
    ),
});

export const stageCreateSchema = z
  .object({
    draft: stagedDraftSchema.describe(
      "The proposed entry. Unlike a committed transaction this may be incomplete or unreadable in places — a row imported from a bank file is staged as it arrived, issues and all, because that is the row somebody opened the queue to repair.",
    ),
    idempotencyKey: idempotencyKeySchema,
    rawData: z
      .record(z.string(), z.unknown())
      .optional()
      .nullable()
      .describe(
        "The original row this draft was read from, kept beside it so somebody repairing the row can see what actually arrived. Nothing reads it back into the entry.",
      ),
  })
  .strict();

/**
 * The most rows one bulk selection may carry. Every bulk request that lists ids
 * is capped here, and the HTTP body limit for those routes is derived from it,
 * so raising the cap cannot leave the transport rejecting payloads the schemas
 * accept.
 */
export const MAX_BULK_SELECTION_ENTRIES = 10_000;

/**
 * The point at which a batch is long enough to be worth drawing a bar for.
 *
 * Not a boundary in nature, and the guide says so. It is a proxy for "long
 * enough that somebody needs telling", derived from what this repository has
 * already measured: about eleven database round trips a row on a commit, at
 * roughly a millisecond each over a network link. Fifty rows is about half a
 * second — the point where a bar starts earning its row of layout rather than
 * flashing — and ten thousand, the cap, is the minute people describe.
 *
 * Two pages decide against it, so it is a named export rather than a literal in
 * either of them.
 */
export const PROGRESS_STREAM_MIN_ROWS = 50;

export const stageUpdateSchema = z.object({
  draft: stagedDraftSchema.describe(
    "The proposed entry. Unlike a committed transaction this may be incomplete or unreadable in places — a row imported from a bank file is staged as it arrived, issues and all, because that is the row somebody opened the queue to repair.",
  ),
  expectedVersion: expectedVersionSchema,
});

/**
 * Open for the reason `bulkDeleteStageSchema` below spells out: strictness
 * lives at the tool boundary, not here, and this being the route that puts
 * money in the books does not change whose job it is.
 */
export const commitStageSchema = z.object({
  stagedIds: z
    .array(uuid())
    .min(1)
    .max(MAX_BULK_SELECTION_ENTRIES)
    .describe(
      "The staged rows to act on, named explicitly. There is no filter form here, so the caller says exactly which rows.",
    ),
  expectedVersions: z
    .record(z.string(), z.number().int().positive())
    .describe(
      "The `version` you last read for each row, keyed by its id, so a row somebody else changed since is refused rather than silently overwritten. Every id in the selection needs an entry.",
    ),
  idempotencyKey: idempotencyKeySchema,
  allowDuplicates: z
    .boolean()
    .default(false)
    .describe(
      "Write rows that look like entries already in the ledger. Leave it false and read the refusal first: the duplicate check is what keeps the same statement from landing twice.",
    ),
  suggestedCategories: z
    .record(z.string(), uuid())
    .optional()
    .describe(
      "Categories to file rows under as they are committed, by staged id: the `suggestedCategory.id` each was listed with. Send them only once the person has said to use the suggestions. A row that has one and is not named here is committed with no category.",
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe(
      "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
    ),
});

/** The category a waiting row's payee was last filed under, where nobody has given it one. */
export type SuggestedCategory = {
  id: string;
  name: string;
  /** How many of the payee's latest entries are filed there: all of those looked at. */
  entryCount: number;
};

/**
 * Open, like every other shared schema, and strict only at the tool boundary.
 *
 * An agent naming `expectedVersion` where the field is `expectedVersions` is
 * refused with the field named, because the MCP registration wraps this in
 * `.strict()`. Over HTTP the key is dropped and the request reads as one that
 * named no versions — worse, and deliberately left that way for now: making the
 * shared schema strict narrows what an existing caller may send, and a release
 * does not take something away from a client that had it. It goes in a release
 * that can carry the change, which `AGENTS.md` describes.
 */
export const bulkDeleteStageSchema = z.object({
  stagedIds: z
    .array(uuid())
    .min(1)
    .max(MAX_BULK_SELECTION_ENTRIES)
    .describe(
      "The staged rows to act on, named explicitly. There is no filter form here, so the caller says exactly which rows.",
    ),
  expectedVersions: z
    .record(z.string(), z.number().int().positive())
    .describe(
      "The `version` you last read for each row, keyed by its id, so a row somebody else changed since is refused rather than silently overwritten. Every id in the selection needs an entry.",
    ),
  // The last bulk route to get one. Every other bulk write lets a caller ask
  // what would happen before doing it; this one made you find out by doing it,
  // which is the wrong way round for the operation that removes rows.
  dryRun: z
    .boolean()
    .default(false)
    .describe(
      "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
    ),
});

export const dateRangeSchema = z.object({
  start: isoDateSchema
    .optional()
    .describe("The first day the range includes. Left out, it reaches back to the earliest entry."),
  end: isoDateSchema
    .optional()
    .describe(
      "The last day the range includes. Left out, it runs to the latest entry; a balance, summary or report still stops at today.",
    ),
});

/** What the figures for a loan are asked about, beside the loan itself. */
export const loanQuerySchema = z
  .object({
    date: isoDateSchema
      .optional()
      .describe(
        "The day to work out one month's interest for, on what is owed that day. Today when left out. When the loan ends is always worked out from today.",
      ),
    exceptTransactionId: uuid()
      .optional()
      .describe(
        "A transaction to leave out of what is owed on that day: the one being changed, whose own principal is already in the books.",
      ),
  })
  .strict();

/**
 * How far apart two dates can be and still describe the same money moving.
 *
 * A statement row and the same purchase entered by hand rarely land on one day:
 * the bank posts when it settles. Three days either side covers that without
 * making this week's groceries at the same amount look like a repeat of last
 * week's.
 */
export const LIKELY_DUPLICATE_DAYS = 3;

/**
 * How far apart the two halves of one transfer may be.
 *
 * Wider than the window above, because it is two banks rather than one bank and
 * a person: a card payment leaves on a Friday, and the card posts it after the
 * weekend and whatever days it takes to clear.
 */
export const TRANSFER_MATCH_DAYS = 10;

/** The pages a set of filters can be saved from. */
export const savedFilterPages = ["transactions", "reports"] as const;
export type SavedFilterPage = (typeof savedFilterPages)[number];

export const reportNames = [
  "net-worth",
  "income-expense",
  "categories",
  "tags",
  "cash-flow",
  "balance-sheet",
  "trial-balance",
] as const;
export type ReportName = (typeof reportNames)[number];

/**
 * The reports made of income and spending rather than of what accounts hold.
 * A tag says something about an entry, so it narrows these and no others, and
 * these are the ones with entries behind each figure.
 */
export const flowReportNames = ["income-expense", "categories", "tags"] as const;
export type FlowReportName = (typeof flowReportNames)[number];
export const isFlowReport = (name: string): name is FlowReportName =>
  flowReportNames.includes(name as FlowReportName);

export const reportBuckets = ["none", "week", "month", "quarter", "year"] as const;
export type ReportBucket = (typeof reportBuckets)[number];

/**
 * The periods a budget can run on.
 *
 * Declared as report buckets rather than merely resembling them. A limit and
 * the spending it is compared against have to land on one grid, and the only
 * way to be sure of that is for the budget to be unable to name a period the
 * report engine cannot bucket by. `satisfies` is what enforces it: add a period
 * here that is not a bucket and this stops compiling.
 *
 * `none` is deliberately absent. A budget over all of time is not a budget.
 * Pay-cycle and 4-4-5 periods are absent too, and that is a decision rather
 * than an oversight: two of the three envelope products that lead this field
 * refuse them as well.
 */
export const budgetPeriodUnits = [
  "week",
  "month",
  "quarter",
  "year",
] as const satisfies readonly ReportBucket[];
export type BudgetPeriodUnit = (typeof budgetPeriodUnits)[number];

/** What a budget is about, which is one of the two and never both. */
export const budgetSubjectKinds = ["category", "group"] as const;
export type BudgetSubjectKind = (typeof budgetSubjectKinds)[number];

/** Where a budget period stands against today, in its owner's timezone. */
export const budgetPeriodStates = ["finished", "running", "later"] as const;
export type BudgetPeriodState = (typeof budgetPeriodStates)[number];

/**
 * Whether a group's budget stands on its own or is what its members add up to.
 *
 * Declared on the group because both are defensible and picking one silently is
 * the failure: Monarch's group budget stands alone and hledger's is the sum of
 * its children, and a person who expects one and gets the other has a page of
 * figures that are all wrong in the same direction.
 */
export const budgetGroupPolicies = ["standalone", "sum_of_children"] as const;

/**
 * How a plan's per-period amount is arrived at.
 *
 * Stored, and never asked for. There is no method chooser in this product and
 * the word does not appear on the page: a budget with a target and a date is a
 * sinking fund because of what it says, not because somebody picked "sinking
 * fund" from a list. The column exists so the check constraints can hold the
 * parameters to the shape they belong to, and so a reader of the row can tell
 * which arithmetic produced the figure.
 *
 * Each rule is named by the parameter it needs and by nothing else: a lookback
 * is a trailing average, a percentage of the last period is an incremental
 * budget, a percentage of income is a share of what came in. Two of them at
 * once is refused, because the row would have to decide which one it meant.
 */
export type BudgetGroupPolicy = (typeof budgetGroupPolicies)[number];

/**
 * A group somebody names, with the one decision that cannot be silent.
 *
 * The name is normalized the way a category's is, so "Fixed costs" and "fixed
 * costs" are one group rather than two that split a budget between them.
 */
export const categoryGroupCreateSchema = z
  .object({
    name: oneLine(
      z.string().trim().min(1, enter("a group name")).max(80, atMost("A group name", 80)),
    ).describe(
      "What the group is called, as somebody would write it. Compared without case or spacing, so two spellings of one name are one group.",
    ),
    policy: z
      .enum(budgetGroupPolicies)
      .describe(
        "Whether the group holds a budget of its own (standalone) or is whatever its categories add up to (sum_of_children). It has no default because both are defensible and being given the other one silently makes every figure on the page wrong in the same direction.",
      ),
  })
  .strict();

export const categoryGroupUpdateSchema = z
  .object({
    name: oneLine(
      z.string().trim().min(1, enter("a group name")).max(80, atMost("A group name", 80)),
    )
      .optional()
      .describe("A new name. Left alone if absent."),
    policy: z
      .enum(budgetGroupPolicies)
      .optional()
      .describe(
        "Change how the group is budgeted. Moving to sum_of_children while the group has a budget of its own is refused, because that budget would stop being read and nothing would say so.",
      ),
    expectedVersion: expectedVersionSchema,
  })
  .strict();

export const budgetAmountRules = [
  "fixed",
  "sinking_fund",
  "trailing_average",
  "incremental",
  "percent_of_income",
] as const;
export type BudgetAmountRule = (typeof budgetAmountRules)[number];

/**
 * A budget may be zero, which is a real budget meaning "anything here is over".
 * It may not be negative. Without this the value traveled all the way to the
 * table's check constraint and came back as a 500 with a stack trace, for what
 * is only ever a mistyped amount.
 */
const budgetAmountSchema = unsignedDecimalString(
  "A budget cannot be negative. Use zero to budget nothing.",
).describe(DECIMAL_DESCRIPTION);

/**
 * How a date somebody sends names a period. Said wherever one is taken, because
 * the answers hold two dates for each and only one of them is safe to send back
 * for a person whose months start on another day.
 */
const PERIOD_NAMED_BY =
  "The first of a calendar month names that month, which is the periodStart every answer gives. Any other day names the period it falls in, by the days this person's months start on.";

const budgetTarget = {
  categoryId: uuid()
    .optional()
    .describe(
      "The category this budget is about. One budget per category, currency and period length. Send this or groupId, never both.",
    ),
  groupId: uuid()
    .optional()
    .describe(
      "The category group this budget is about, for a group that holds a budget of its own. A group budgeted as whatever its categories add up to is refused, because it already has an amount and a second one would have an equal claim to be the group's.",
    ),
  currency: currencyCodeSchema,
  periodUnit: z
    .enum(budgetPeriodUnits)
    .describe(
      "The length of one budget period. Both ends of the budget's window snap to the start of a period of this length, so a stored period start is the period's name rather than an arbitrary date.",
    ),
};

/**
 * A boolean that arrived as a query string.
 *
 * Exported because five routes used to compare `=== "true"` by hand, which
 * silently reads `?includeArchived=yes` as false: the caller asked for
 * something, was not refused, and got the opposite. This refuses anything that
 * is not `true` or `false`, which is the behavior a caller can learn from.
 *
 * The budget report was a sixth. It kept its own `=== "true"` in the transport
 * for two flags that default to **on**, so `?includeArchived=1` turned them off
 * without saying so — and on that report, off means every penny spent through a
 * closed account silently leaves the figures. The default is the only thing
 * that differed, so it is a parameter now rather than a reason to hand-roll it.
 */
const queryBoolean = (whenAbsent: boolean) =>
  z
    .union([
      z.boolean(),
      z.literal("true").transform(() => true),
      z.literal("false").transform(() => false),
    ])
    .default(whenAbsent);

export const queryBooleanSchema = queryBoolean(false);

/**
 * One added after a release has shipped, to something that is hashed whole.
 *
 * A list's cursor and a request sent again under its key are both recognized by
 * a hash of the parsed filter, so a field that is `false` where the last release
 * had no such field makes every one of them a different filter: a walk begun on
 * the last release was refused on its next page, and so was the retry of a mass
 * edit that had gone through. Absent says the same thing and hashes as it did.
 */
const laterQueryBoolean = queryBooleanSchema.transform((on) => on || undefined);

/**
 * What a budget does with the difference at the end of a period.
 *
 * Shared by create and update so the two cannot drift, and written as one
 * object because the three fields are one decision. Off, this is a limit that
 * starts again every period. On, it is an envelope: what was not spent belongs
 * to the next period and what was overspent is owed by it. A target turns the
 * same machinery into a sinking fund, which funds itself over the periods
 * between now and the date it is needed.
 */
const budgetRule = {
  lookbackPeriods: z
    .number()
    .int()
    .min(1)
    .max(24)
    .nullable()
    .optional()
    .describe(
      "Budget the average of what was actually spent over this many finished periods, rather than a fixed amount. The current period is never part of its own average, and early in a budget's life it averages the periods that exist rather than counting the ones before it started as nothing — until there are none at all, where the budget's own amount is used as the seed. Send null to go back to a fixed amount. Refused alongside percentOfPrevious or percentOfIncome, because a budget can only be worked out one way.",
    ),
  percentOfPrevious: decimalStringSchema
    .nullable()
    .optional()
    .describe(
      "Budget the previous period's amount plus this percentage — 3 for three percent more each period, 0 to repeat it, a negative number down to -100 to taper. The first period of the window is the plain amount itself; the step starts from the period after it. Send null to go back to a fixed amount.",
    ),
  percentOfIncome: decimalStringSchema
    .nullable()
    .optional()
    .describe(
      "Budget this percentage of the income that arrived in the previous whole period. The previous one rather than this one, because a share of a period that has not finished is a figure that changes every time you look at it. Send null to go back to a fixed amount.",
    ),
  priority: z
    .number()
    .int()
    .min(0)
    .max(9999)
    .optional()
    .describe(
      "Which budgets are funded first when a period's income will not cover them all. Lower goes first, the way nice does. Zero is the default and means unranked, and unranked is funded last — an order names what comes first, and everything in a ledger that never used this is zero. It changes no limit: what it decides is the funded figure the report works out for each row, and it is read for category budgets rather than group ones, because ranking a group and its categories would spend the same income twice.",
    ),
};

/**
 * A standing budget for one category, per period, in one currency.
 *
 * There is no amount spanning currencies here and there is nowhere to put one.
 * A budget is a vector the way net worth is, because this ledger holds no
 * exchange rate that is not the rate some transfer actually got, and a
 * converted total would be the one figure on the page nobody could check.
 */
const budgetCarry = {
  rollover: z
    .boolean()
    .optional()
    .describe(
      "Carry the difference into the next period: what is left over is added to it, and an overspend is subtracted from it as a debt. Off, which is the default, means every period starts again at the amount. This stores nothing per period — the carry is worked out from the same standing budgets, single-period entries and postings the figures already come from.",
    ),
  rolloverCap: decimalStringSchema
    .nullable()
    .optional()
    .describe(
      "The most that may be carried in either direction, or null for no limit. It is symmetric: a fund nobody has drawn on for three years and a category three thousand in debt to itself are the same runaway. Only meaningful with rollover on.",
    ),
  targetAmount: decimalStringSchema
    .nullable()
    .optional()
    .describe(
      "Turn this budget into a sinking fund saving up for this much. The amount for each period is worked out rather than fixed: what is still needed, divided by the periods left before targetDate. Requires targetDate and rollover, since a fund that does not keep what it saved saves nothing.",
    ),
  targetDate: isoDateSchema
    .nullable()
    .optional()
    .describe(
      "The day the target amount is needed by, and with targetRepeatMonths one of the days it is needed by, which the others are counted from and which may be past. Always a day, the first of a month as well. Requires targetAmount. Once the fund is full, or its only date has passed, the amount for each period is nothing.",
    ),
  targetRepeatMonths: z
    .number()
    .int()
    .min(1)
    .max(MAX_TARGET_REPEAT_MONTHS)
    .nullable()
    .optional()
    .describe(
      "How many months lie between one bill and the next, for a fund whose bill comes back: 12 for a yearly insurance bill, 6 for one twice a year. Requires targetAmount and targetDate, which is then a date it is due. It has to be longer than the budget's own period: 2 or more for a monthly budget, 6 for a quarterly one, 24 for a yearly one, 1 for a weekly one. Later dates are worked out when they are read. What is left after a bill counts toward the next, a shortfall is added to it, and a bill that comes early or late is settled against the date it is nearest. Null, or left out on a create, saves up once and stops.",
    ),
};

/**
 * The rules that hold the carry fields to each other.
 *
 * Refused here rather than by a check constraint: the constraint arrives as a
 * 500 with a stack trace for what is only ever an incomplete form, and the
 * sentence somebody reads should say which of the two halves is missing.
 *
 * Written as three predicates applied by hand at each schema rather than as a
 * wrapper around both. A wrapper would have to be generic over the schema it
 * refines, and a generic wrapper returns a plain `ZodType` — which drops
 * `.extend()`, and `src/server/mcp.ts` extends both of these to add an
 * idempotency key.
 */
type BudgetCarryFields = {
  rollover?: boolean | undefined;
  rolloverCap?: string | null | undefined;
  targetAmount?: string | null | undefined;
  targetDate?: string | null | undefined;
  targetRepeatMonths?: number | null | undefined;
};

/** Zero or below, read off the text rather than by parsing to a float. */
const decimalIsNegativeOrZero = (value: string) => {
  const trimmed = value.trim();
  if (trimmed.startsWith("-")) return true;
  return /^\+?0*(\.0*)?$/.test(trimmed);
};

const carryHalves = (value: BudgetCarryFields) =>
  (value.targetAmount == null) === (value.targetDate == null);
const carryHalvesMessage = {
  message:
    "A sinking fund needs both an amount to save and a date to have it by. Send both, or neither.",
  path: ["targetDate"],
};

const sinkingFundRolls = (value: BudgetCarryFields) =>
  value.targetAmount == null || value.rollover !== false;
const sinkingFundRollsMessage = {
  message:
    "A sinking fund has to carry what it saved into the next period, so rollover cannot be off.",
  path: ["rollover"],
};

const targetIsPositive = (value: BudgetCarryFields) =>
  value.targetAmount == null || !decimalIsNegativeOrZero(value.targetAmount);
const targetIsPositiveMessage = {
  message: "A sinking fund's target has to be more than nothing.",
  path: ["targetAmount"],
};

// Read on a create alone. A patch may name the repeat by itself, about a fund
// that is already there, and the service checks the two together.
const repeatHasTarget = (value: BudgetCarryFields) =>
  value.targetRepeatMonths == null || value.targetAmount != null;
const repeatHasTargetMessage = {
  message:
    "How often it comes round is about something being saved for. Send targetAmount and targetDate with it.",
  path: ["targetRepeatMonths"],
};

const capIsNotNegative = (value: BudgetCarryFields) =>
  value.rolloverCap == null || !value.rolloverCap.trimStart().startsWith("-");
const oneTarget = (value: { categoryId?: string | undefined; groupId?: string | undefined }) =>
  (value.categoryId === undefined) !== (value.groupId === undefined);
const oneTargetMessage = {
  message: "A budget is about a category or a group. Send exactly one of categoryId and groupId.",
  path: ["categoryId"],
};

const capIsNotNegativeMessage = {
  message: "A carry cap cannot be negative. It applies in both directions.",
  path: ["rolloverCap"],
};

type BudgetRuleFields = {
  lookbackPeriods?: number | null | undefined;
  percentOfPrevious?: string | null | undefined;
  percentOfIncome?: string | null | undefined;
  targetAmount?: string | null | undefined;
};

/**
 * One way of working out the amount, or none.
 *
 * Each rule is named by the parameter it needs, so two parameters is a row that
 * cannot say which arithmetic it meant. The target belongs in the count: a
 * sinking fund is a derived amount too, and a fund with a trailing average
 * beside it is the same contradiction one story later.
 */
const oneRuleAtMost = (value: BudgetRuleFields) =>
  [
    value.lookbackPeriods,
    value.percentOfPrevious,
    value.percentOfIncome,
    value.targetAmount,
  ].filter((parameter) => parameter != null).length <= 1;
const oneRuleAtMostMessage = {
  message:
    "A budget works out its amount one way. Send a lookback, a percentage of the last period, a percentage of income, or a savings target — not two of them.",
  path: ["lookbackPeriods"],
};

const percentagesAreNumbers = (value: BudgetRuleFields) =>
  [value.percentOfPrevious, value.percentOfIncome].every(
    (percent) => percent == null || /^[+-]?\d+(\.\d+)?$/.test(percent.trim()),
  );
const percentagesAreNumbersMessage = {
  message: "A percentage is a plain number, such as 3 or 12.5. Leave the percent sign out.",
  path: ["percentOfIncome"],
};

// Both ends, because the database checks both: a floor-only refinement let a
// mistyped 10000 pass Zod and die on the check constraint as a 500.
const incomeShareIsAShare = (value: BudgetRuleFields) =>
  value.percentOfIncome == null ||
  (Number(value.percentOfIncome) >= 0 && Number(value.percentOfIncome) <= 1000);
const incomeShareIsAShareMessage = {
  message: "A share of income is between 0 and 1000 percent.",
  path: ["percentOfIncome"],
};

/**
 * A taper is a real budget and is allowed; a period budgeting less than nothing
 * is not. Refused here rather than by the check constraint, which would arrive
 * as a 500 with a stack trace for what is only ever a mistyped percentage.
 */
const stepIsNotBelowNothing = (value: BudgetRuleFields) =>
  value.percentOfPrevious == null ||
  (Number(value.percentOfPrevious) >= -100 && Number(value.percentOfPrevious) <= 1000);
const stepIsNotBelowNothingMessage = {
  message:
    "A step is between -100 and 1000 percent. A step down of more than a hundred percent would budget less than nothing; use -100 to taper to zero.",
  path: ["percentOfPrevious"],
};

export const budgetPlanCreateSchema = z
  .object({
    ...budgetTarget,
    amount: budgetAmountSchema,
    activeFrom: isoDateSchema.describe(`The first period the budget covers. ${PERIOD_NAMED_BY}`),
    activeTo: isoDateSchema
      .nullable()
      .optional()
      .describe(
        "The last period this budget applies to, named as activeFrom is, and the budget covers the whole of it. Null or left out, the budget keeps running.",
      ),
    ...budgetCarry,
    ...budgetRule,
  })
  .strict()
  .refine((value) => value.activeTo == null || value.activeTo >= value.activeFrom, {
    message: "A budget cannot end before it starts.",
    path: ["activeTo"],
  })
  .refine(carryHalves, carryHalvesMessage)
  .refine(sinkingFundRolls, sinkingFundRollsMessage)
  .refine(targetIsPositive, targetIsPositiveMessage)
  .refine(repeatHasTarget, repeatHasTargetMessage)
  .refine(capIsNotNegative, capIsNotNegativeMessage)
  .refine(oneRuleAtMost, oneRuleAtMostMessage)
  .refine(percentagesAreNumbers, percentagesAreNumbersMessage)
  .refine(incomeShareIsAShare, incomeShareIsAShareMessage)
  .refine(stepIsNotBelowNothing, stepIsNotBelowNothingMessage)
  .refine(oneTarget, oneTargetMessage);

/** Two decimal strings compared exactly, as integers at the longer scale, the way `sumsExactly` adds them. */
function decimalLessThan(left: string, right: string) {
  const places = (value: string) => {
    const point = value.indexOf(".");
    return point < 0 ? 0 : value.length - point - 1;
  };
  const [a, b] = [left.trim().replace(/^\+/, ""), right.trim().replace(/^\+/, "")];
  const scale = Math.max(places(a), places(b));
  const asInteger = (value: string) => {
    const [integer = "0", fraction = ""] = value.split(".");
    return BigInt((integer || "0") + fraction.padEnd(scale, "0"));
  };
  return asInteger(a) < asInteger(b);
}

/**
 * The rules a budget's own fields break together, beyond the ones its schema
 * refines: the sentence the service refuses with, and the field it is about
 * when it names one, or null.
 *
 * One function for the service and for an import's preview, because a
 * Simple Balance file is read by a format schema that carries the fields and
 * none of these rules, and a rule the preview did not know is a part the
 * server refuses after the page said it was ready (`AGENTS.md`: a rule the
 * browser previews and the server enforces has to be one function). The rule
 * left to the service alone is a fund's target date, which is compared with the
 * start of the window as a period.
 */
export function budgetPlanRefusal(input: {
  periodUnit: BudgetPeriodUnit;
  amount: string;
  rollover: boolean;
  rolloverCap: string | null;
  targetAmount: string | null;
  targetRepeatMonths: number | null;
  priority: number;
  isGroup: boolean;
}): { message: string; field?: string } | null {
  const isFund = input.targetAmount !== null;
  const repeat = repeatRefusal(input);
  if (repeat !== null) return { message: repeat, field: "targetRepeatMonths" };
  // Refused rather than ignored. A fund works out each period's figure from
  // what is left to save, so an amount beside it is a number nothing reads —
  // and a number nothing reads on a budget page is a number somebody will
  // believe.
  if (isFund && !/^[+-]?0*(\.0*)?$/.test(input.amount.trim())) {
    return {
      message:
        "A sinking fund works out its own amount each period, from what is still needed and how many periods are left. Set the amount to zero, or remove the target to budget a fixed amount.",
    };
  }
  if (input.priority !== 0 && input.isGroup) {
    return {
      message:
        "A funding order is about categories. Ranking a group and the categories under it would spend the same income twice, so a group's budget carries no priority.",
    };
  }
  if (!input.rollover && input.rolloverCap !== null) {
    return {
      message:
        "A carry cap only means something when rollover is on, and this budget does not carry anything forward.",
    };
  }
  // A fund saves by carrying, so a cap under the target caps the saving: each
  // period's contribution is pinned back to the cap, the fund re-budgets what
  // the cap just discarded, and the target date arrives with the whole
  // shortfall due at once. The two numbers contradict each other, so the pair
  // is refused rather than obeyed in the wrong order — and the browser offers
  // the combination, which is exactly why the server has to say no.
  if (
    isFund &&
    input.rolloverCap !== null &&
    decimalLessThan(input.rolloverCap, input.targetAmount!)
  ) {
    return {
      message:
        "This cap is below what the fund is saving for, so it would throw away each period's contribution and leave the whole amount due at the end. Raise the cap to at least the target, or remove it.",
      field: "rolloverCap",
    };
  }
  return null;
}

export const budgetPlanUpdateSchema = z
  .object({
    amount: budgetAmountSchema.optional(),
    activeFrom: isoDateSchema
      .optional()
      .describe(
        `Moves the first period the budget covers. Left out, the start stays where it is. ${PERIOD_NAMED_BY}`,
      ),
    // Present and null takes the end off the plan, absent leaves it alone. The
    // distinction is the one the templates already draw, so it reads the same
    // way here.
    activeTo: isoDateSchema
      .nullable()
      .optional()
      .describe(
        "The last period this budget applies to, named as activeFrom is, and the budget covers the whole of it. Null removes the end, so the budget keeps running; left out, whatever is there stays.",
      ),
    ...budgetCarry,
    ...budgetRule,
    appliesFrom: isoDateSchema
      .optional()
      .describe(
        "Make the change from this period on, named as activeFrom is, and leave the periods before it, and what they carry, as they were. The period under way or a later one. The budget ends at the period before, and another takes over with the change made and everything else kept, its end date included; the answer is that one, which has an id of its own. Left out, the change is to every period the budget covers, finished ones too.",
      ),
    expectedVersion: expectedVersionSchema,
  })
  .strict()
  .refine((value) => value.appliesFrom === undefined || value.activeFrom === undefined, {
    message:
      "appliesFrom says which periods the change is about, and activeFrom moves where the whole budget starts. Send one of them.",
    path: ["appliesFrom"],
  })
  // The same four rules as a create, and they read the patch rather than the
  // row: a field left out keeps what the row already had, so the service fills
  // the gaps from the stored plan and re-checks the pair. What is caught here
  // is a patch that is wrong on its own terms — a target amount with no date
  // beside it, a fund told not to roll over.
  .refine(carryHalves, carryHalvesMessage)
  .refine(sinkingFundRolls, sinkingFundRollsMessage)
  .refine(targetIsPositive, targetIsPositiveMessage)
  .refine(capIsNotNegative, capIsNotNegativeMessage)
  .refine(oneRuleAtMost, oneRuleAtMostMessage)
  .refine(percentagesAreNumbers, percentagesAreNumbersMessage)
  .refine(incomeShareIsAShare, incomeShareIsAShareMessage)
  .refine(stepIsNotBelowNothing, stepIsNotBelowNothingMessage);

/** One period's amount, overriding whatever a plan would have said. */
export const budgetEntrySetSchema = z
  .object({
    ...budgetTarget,
    periodStart: isoDateSchema.describe(`The period this amount is for. ${PERIOD_NAMED_BY}`),
    amount: budgetAmountSchema,
    // Absent on the first set, required to change one that is already there.
    expectedVersion: expectedVersionSchema.optional(),
  })
  .strict()
  .refine(oneTarget, oneTargetMessage);

export const budgetReportQuerySchema = z
  .object({
    start: isoDateSchema
      .optional()
      .describe(
        "Any day in the first period to report. Left out, the report starts at the current period.",
      ),
    end: isoDateSchema
      .optional()
      .describe("Any day in the last period to report. Left out, it ends at today's period."),
    periodUnit: z
      .enum(budgetPeriodUnits)
      .default("month")
      .describe(
        "Report one row per period of this length. A range picks which periods to show; it never slices one in half, so spending is always counted over whole periods.",
      ),
    // On, unlike every other report, and deliberately. Elsewhere an archived
    // account's balance is genuinely closed out, so leaving it in would double
    // count. A budget compares spending against a limit that was never scoped
    // to an account, so money spent on a card since closed is money the budget
    // covered: filtering it makes a budget spent to the penny read as underspent.
    includeArchived: queryBoolean(true).describe(
      "Include spending that went through an account you have since archived. On by default, and unlike every other report: a budget was never scoped to an account, so money spent on a card you have archived is money the budget covered, and leaving it out makes a budget spent to the penny read as underspent.",
    ),
    // Spending in categories nobody budgeted. On by default, because the
    // question "where did the rest go" is the one a budget raises, and a page
    // that answered it only when asked would be hiding the gap. Turn it off to
    // see the budget alone.
    includeUnbudgeted: queryBoolean(true).describe(
      "Include categories with no budget set, so spending that nobody planned for is visible rather than quietly absent. Their limit comes back null.",
    ),
  })
  .strict();

/** The most budgets one request sets up, which is what one transaction may write. */
export const MAX_BUDGETS_AT_ONCE = 500;

/** Several standing budgets made together or not at all. */
export const budgetPlanBulkCreateSchema = z
  .object({
    budgets: z
      .array(budgetPlanCreateSchema)
      .min(1, "Name at least one budget to create.")
      .max(MAX_BUDGETS_AT_ONCE, `At most ${MAX_BUDGETS_AT_ONCE} budgets are created at once.`)
      .describe(
        "The budgets to create, each as `create_budget_plan` takes one. All of them are created or none is, and a refusal names the one it is about.",
      ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

/**
 * Planned money moved from one budget to another for one period.
 *
 * It says what moves and not what each side is to be, so nothing a page read a
 * minute ago is written over: both sides are worked out from what they are when
 * it arrives. That is what an expected version would have been for.
 */
export const budgetMoveCreateSchema = z
  .object({
    fromCategoryId: uuid()
      .optional()
      .describe("The category whose budget the amount comes out of. Send this or fromGroupId."),
    fromGroupId: uuid()
      .optional()
      .describe(
        "The group whose own budget the amount comes out of. Send this or fromCategoryId. A group budgeted as whatever its categories add up to has nothing of its own to move.",
      ),
    toCategoryId: uuid()
      .optional()
      .describe("The category whose budget the amount goes to. Send this or toGroupId."),
    toGroupId: uuid()
      .optional()
      .describe("The group whose own budget the amount goes to. Send this or toCategoryId."),
    currency: currencyCodeSchema.describe("The one currency both budgets are in."),
    periodUnit: z
      .enum(budgetPeriodUnits)
      .default("month")
      .describe("The one period length both budgets are set by."),
    periodStart: isoDateSchema.describe(
      `The period to move it in. ${PERIOD_NAMED_BY} Only that period changes: each side gets an amount of its own for it, and the standing budgets are left as they are.`,
    ),
    amount: unsignedDecimalString("Amount must be greater than zero")
      .refine((value) => !/^0+(\.0*)?$/.test(value), "Amount must be greater than zero")
      .describe(
        "How much moves, as a decimal string greater than zero. At most what the budget it comes from plans for the period: a budget cannot plan less than nothing, and what an earlier period left over is not part of the plan.",
      ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict()
  .refine((value) => (value.fromCategoryId == null) !== (value.fromGroupId == null), {
    message: "Name the budget the amount comes from: one of fromCategoryId and fromGroupId.",
    path: ["fromCategoryId"],
  })
  .refine((value) => (value.toCategoryId == null) !== (value.toGroupId == null), {
    message: "Name the budget the amount goes to: one of toCategoryId and toGroupId.",
    path: ["toCategoryId"],
  })
  .refine(
    (value) =>
      (value.fromCategoryId ?? value.fromGroupId) !== (value.toCategoryId ?? value.toGroupId),
    { message: "Choose two different budgets to move an amount between.", path: ["toCategoryId"] },
  );

export const budgetMovesQuerySchema = z
  .object({
    periodUnit: z
      .enum(budgetPeriodUnits)
      .default("month")
      .describe("Moves between budgets of this period length."),
    start: isoDateSchema
      .optional()
      .describe("Any day in the first period to list. Left out, the list starts at this period."),
    end: isoDateSchema
      .optional()
      .describe("Any day in the last period to list. Left out, it has no end."),
    cursor: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("Resume token from a previous page, taken from `nextCursor`."),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(200)
      .default(50)
      .describe("Moves per page, 1 to 200. Defaults to 50."),
  })
  .strict();

/**
 * The years a year of budgets is laid out for. A date before or after them is a
 * typo, and laying one out would ask for the hundred and twenty years before it
 * or for the day after the last there is.
 */
export const BUDGET_YEARS = { first: 1000, last: 9998 } as const;

export const budgetYearQuerySchema = z
  .object({
    year: z.coerce
      .number()
      .int()
      .min(BUDGET_YEARS.first)
      .max(BUDGET_YEARS.last)
      .optional()
      .describe(
        "The year to lay out, for example 2026: its twelve months, January to December, by the days this person's months start on. Left out, it is the one under way.",
      ),
    includeUnbudgeted: queryBoolean(true).describe(
      "Include categories with no budget that were spent on, with nothing planned beside what they cost. Turn it off to see the budgets alone.",
    ),
  })
  .strict();

export const scheduledSpendingQuerySchema = z
  .object({
    periodUnit: z
      .enum(budgetPeriodUnits)
      .default("month")
      .describe("The length of the period under way to look at the rest of."),
  })
  .strict();

/** How a report treats time: a period's own movement, or the balance it ends on. */
const reportAccumulations = ["change", "historical"] as const;
export type ReportAccumulation = (typeof reportAccumulations)[number];

/**
 * Which accounts hold money that can be spent without selling something first.
 * Cash flow is the only report that needs the distinction, and it takes it from
 * the type the person already chose rather than from a second thing to declare.
 */
export const cashAccountTypes = ["checking", "savings", "cash"] as const;

/**
 * A ledger with a long history asked for weekly buckets is a request for
 * thousands of columns nobody can read and a response nobody wants to hold in
 * memory. Refused with the coarser bucket named, rather than served slowly.
 */
export const MAX_REPORT_BUCKETS = 600;

/**
 * How far back a rollover carry is folded before the periods being reported.
 *
 * A carry depends on every period since the budget started, so a budget running
 * since 2019 asked for one month in 2026 is eighty periods of arithmetic to
 * answer a question about one. That is fine and it is also unbounded, which is
 * the shape of a page that gets slower every month it exists.
 *
 * So the fold has a bound, and a report that hit it says so rather than
 * quietly reporting a carry that started from nothing in the middle of a
 * budget's life. Ten years of months, two and a half of weeks: long enough that
 * nobody meets it by accident, short enough that the query behind it stays one
 * indexed scan.
 */
export const MAX_ROLLOVER_PERIODS = 120;

/**
 * How far ahead a forecast will project.
 *
 * Two years of months. Far enough to see a sinking fund reach its date and a
 * salary change work through; short enough that nobody mistakes the far end for
 * a prediction. Every period past the first compounds the assumption that
 * nothing changes, and the assumption is wrong before the second year.
 */
export const MAX_FORECAST_PERIODS = 24;

/**
 * How far back a forecast will look for what a ledger typically does.
 *
 * A year, so a projection can see a full cycle of seasons without reaching into
 * a period whose spending no longer describes this household. Capped for the
 * same reason `MAX_ROLLOVER_PERIODS` is: an unbounded window is an unbounded
 * scan, and the answer stops improving long before the cost does.
 */
const MAX_FORECAST_LOOKBACK = 12;

/**
 * What a projection is worked out from.
 *
 * A recurrence is a dated intention with an amount, so it projects directly. A
 * budget is what a period intends to spend, which overlaps whatever recurrences
 * already cover it — projecting both would spend the rent twice. So the default
 * is the recurrences, and the other bases add only the part of a budget or of an
 * average that nothing dated already accounts for.
 *
 * Entries already in the books and dated after today are counted under every
 * one of these rather than being a basis of their own: they are commitments
 * somebody has written down, and there is no reading of "what the balances do
 * next" in which they do not happen.
 */
export const forecastBases = [
  "recurring",
  "recurring_and_budgets",
  "recurring_and_history",
] as const;
export type ForecastBasis = (typeof forecastBases)[number];

export const forecastQuerySchema = z
  .object({
    periodUnit: z
      .enum(budgetPeriodUnits)
      .default("month")
      .describe(
        "The length of one projected period. The same grid the budget report and every other report bucket by, so a forecast month and a budget month are the same month.",
      ),
    periods: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_FORECAST_PERIODS)
      .default(6)
      .describe(
        "How many periods ahead to project, starting with the one today falls in. Every period past the first compounds the assumption that nothing changes, which is why this is capped rather than open.",
      ),
    basis: z
      .enum(forecastBases)
      .default("recurring")
      .describe(
        'What the projected balance is worked out from. Every basis counts the entries already in the books and dated after today. "recurring" adds the dated recurrences and nothing else. "recurring_and_budgets" also adds the part of each budget, a category\'s or a group\'s, that neither of those already covers, which is the pessimistic reading and the more useful one for a month with a lot of discretionary spending. "recurring_and_history" instead adds what this ledger typically does — the average of recent finished periods, per category for spending and in total for income, less whatever the period already holds — which is the only basis that says anything at all about a ledger with nothing dated ahead and no budgets. Budgeted figures are reported either way.',
      ),
    lookback: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_FORECAST_LOOKBACK)
      .default(3)
      .describe(
        'How many finished periods "recurring_and_history" averages over, or as many as this ledger has existed for when that is fewer. A period in which nothing was spent counts as one. The current period is never one of them: a period is not part of its own average, or the figure would chase the spending it is meant to be predicting. Ignored by the other two bases.',
      ),
  })
  .strict();

/**
 * The most postings one register will list. Refused rather than truncated: a
 * register is read to find the row a balance went wrong on, and one cut short
 * would close on a balance its own last row does not reach.
 */
export const MAX_REGISTER_ENTRIES = 10_000;

export const reportNameSchema = z.enum(reportNames).describe("Which report to run.");

/** What a report can be set beside. One value today, named so there can be another. */
const reportComparisons = ["previous-year"] as const;

const reportAccountsSchema = accountSetSchema.describe(
  "Only these accounts. Income and spending count on the account the money moved through, so reports of several sets of accounts add up to the report of them all. Left out, every account.",
);
const reportTagsSchema = tagSetSchema.describe(
  "Only entries carrying any of these tags, on the entry or on that part of a split. Only for income-expense, categories and tags: a balance is not made of tagged entries.",
);

export const reportQuerySchema = dateRangeSchema.extend({
  report: reportNameSchema,
  accountIds: reportAccountsSchema,
  tagIds: reportTagsSchema,
  compare: z
    .enum(reportComparisons)
    .optional()
    .describe(
      "Sets each column beside the same days a year before, as previousValues, previousTotal and previousTotals. Refused with weekly columns, which fall on different days from one year to the next.",
    ),
  bucket: z
    .enum(reportBuckets)
    .optional()
    .describe(
      "Group the report into one column per week, month, quarter or year, or into a single column with none. Left out, each report has its own default: by month for net-worth, income-expense and cash-flow, and one column for categories, tags, balance-sheet and trial-balance. Months, quarters and years are the person's own, from the day their months start on. A range needing more than 600 columns is refused; ask for a coarser bucket.",
    ),
});

export const reportEntriesQuerySchema = dateRangeSchema.extend({
  report: z
    .enum(flowReportNames)
    .describe("Which report the figure is on: income-expense, categories or tags."),
  row: z
    .string()
    .regex(
      /^(?:income|expense)(?::(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|uncategorized|untagged))?$/,
      "A row is named by its key, as the report returns it",
    )
    .optional()
    .describe(
      'One row of the report, by the `key` it came with, such as "expense" or "expense:" and a category\'s id. Left out, the entries behind every row.',
    ),
  currency: currencyCodeSchema.optional().describe("Only figures in this currency."),
  accountIds: reportAccountsSchema,
  tagIds: tagSetSchema.describe("Only entries carrying any of these tags, as on the report."),
});

export const sortDirections = ["asc", "desc"] as const;
export type SortDirection = (typeof sortDirections)[number];

/** Every column the transaction list puts on screen can order it. */
const transactionSortFields = ["date", "payee", "account", "category", "amount"] as const;
export type TransactionSortField = (typeof transactionSortFields)[number];

/** Same rule for the staged queue. */
const stageSortFields = ["date", "payee", "account", "category", "status", "amount"] as const;
export type StageSortField = (typeof stageSortFields)[number];

const clientIdSchema = z.string().trim().min(1).max(200);

/**
 * The audit log's own two parameters, which were the one list contract this
 * product did not express in Zod.
 *
 * `GET /api/v1/audit-events` read `cursor` and `limit` out of the query string
 * by hand and handed `Number(c.req.query("limit"))` to the service, so `?limit=x`
 * arrived as `NaN` and the service defended itself against it — the right
 * defense in the wrong place, and one the MCP tool's own inline shape said
 * nothing about. Shared for the same reason every other list contract is: one
 * description, and two transports that cannot come to disagree about a bound.
 *
 * Not `.strict()`. Both transports have always ignored an unknown query
 * parameter and refusing one now is a narrowing a release may not make; the
 * agent surface applies `.strict()` at the tool, exactly as it does to
 * `listQuerySchema`.
 */
export const auditListQuerySchema = z.object({
  cursor: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Resume token from a previous page, taken from `nextCursor`. This log only walks forward.",
    ),
  // Coerced because a query string carries "50" and a tool call carries 50, and
  // this schema answers both.
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Rows per page, 1 to 200. Defaults to 50."),
  clientId: clientIdSchema
    .optional()
    .describe("Only what one connected agent did, by its clientId in `list_connected_agents`."),
  transactionId: uuid()
    .optional()
    .describe("Only one transaction's history, with that of the staged row it was committed from."),
});

export const listQuerySchema = dateRangeSchema.extend({
  // Described because these five were the worst case on the whole agent
  // surface: a list published `sort`, `direction`, `cursor`, `page` and `limit`
  // with nothing on any of them, which are exactly the five an agent has to
  // guess at. They are shared by every list, so one description each covers the
  // lot.
  sort: z
    .enum(transactionSortFields)
    .default("date")
    .describe(
      "Which column to order by. Ordering is presentation only and never changes which rows match.",
    ),
  direction: z
    .enum(sortDirections)
    .default("desc")
    .describe('Ascending or descending. Defaults to newest first ("desc").'),
  cursor: z
    .string()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Resume token from a previous page, taken from `nextCursor`. It records the ordering and the filters it was issued for and is refused if either changes, so re-read from page 1 after changing `sort`, `direction` or any filter; `limit` may change between pages. Some orderings cannot be resumed and offer no cursor; page through those by number instead.",
    ),
  page: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(1)
    .describe(
      "1-based page number, for orderings that offer no cursor. Ignored when `cursor` is sent.",
    ),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .default(50)
    .describe("Rows per page, 1 to 200. Defaults to 50."),
  accountId: uuid().optional().describe("Only rows touching this account."),
  accountIds: accountSetSchema.describe(
    "Only rows touching any of these accounts. Beside categoryId or uncategorized, only the account an entry is on and not one a part of its split is in, which is how the reports count it.",
  ),
  categoryId: uuid().optional().describe("Only rows filed under this category."),
  uncategorized: laterQueryBoolean.describe(
    "Only rows nobody has filed: a deposit or withdrawal with no category, or a split with a part that has none. A transfer is never one, because it is filed under nothing, and neither is a balance adjustment, which is waiting for no category. False, or left out, narrows nothing.",
  ),
  tagIds: tagSetSchema.describe(
    "Only rows carrying any of these tags, on the entry or on one part of a split. Beside categoryId or uncategorized, on the part that is filed so.",
  ),
  templateId: uuid()
    .optional()
    .describe(
      "Only rows started from this template. Provenance only; a deleted template leaves its rows alone.",
    ),
  payee: oneLine(z.string().trim().min(1, enter("a payee")).max(160, atMost("A payee", 160)))
    .optional()
    .describe("Only rows whose payee matches, ignoring case and surrounding space."),
  type: z
    .enum(transactionTypes)
    .optional()
    .describe("Only deposits, only withdrawals, or only transfers."),
  currency: currencyCodeSchema
    .optional()
    .describe(
      "Only rows that touch this currency on either side, so a conversion matches under both the currency it left and the one it arrived in.",
    ),
  search: oneLine(z.string().trim().max(200, atMost("A search", 200)))
    .optional()
    .describe(
      "Free text matched against the payee, the description and the notes, ignoring case. It narrows the rows; it is not a filter on one named field.",
    ),
  includeDeleted: queryBooleanSchema.describe(
    "Show entries that have been deleted. A deleted entry is not erased — its reversal is posted, so it already nets to zero — and it stays visible here so it can be restored.",
  ),
});

/** The most filters one person may save. */
export const MAX_SAVED_FILTERS = 100;

/**
 * What a saved filter can open on Reports: each report, and the two pages made
 * from more than one of them.
 */
export const savedReportViews = [...reportNames, "year-summary", "account-statement"] as const;
export type SavedReportView = (typeof savedReportViews)[number];

const savedRange = {
  preset: z
    .enum(datePresets)
    .exclude(["custom"])
    .optional()
    .describe(
      "A range by name, kept as the name: a filter saved with this-month shows whichever month it is opened in. Send this or start and end, not both. None of the three is all time.",
    ),
  start: isoDateSchema.optional().describe("The first day, for a range that stays where it is."),
  end: isoDateSchema.optional().describe("The last day, for a range that stays where it is."),
  accountIds: accountSetSchema.describe("Only these accounts. Left out, every account."),
  tagIds: tagSetSchema.describe(
    "Only entries carrying any of these tags. On reports, only income-expense, categories, tags and year-summary take them.",
  ),
};
const savedTransactionFields = {
  search: listQuerySchema.shape.search,
  type: listQuerySchema.shape.type,
  uncategorized: z
    .boolean()
    .optional()
    .describe("Only entries with no category, or with a part of a split that has none."),
  includeDeleted: z.boolean().optional().describe("Show deleted entries too."),
  sort: z.enum(transactionSortFields).optional().describe("Which column to order by."),
  direction: z.enum(sortDirections).optional().describe("Ascending or descending."),
};
const savedReport = z
  .enum(savedReportViews)
  .describe(
    "Which report it opens, and required on reports. year-summary is the categories report in one column with the entries behind it, and account-statement is one account's, named in accountIds.",
  );
const savedReportFields = {
  bucket: reportQuerySchema.shape.bucket,
  compare: reportQuerySchema.shape.compare,
  includeArchived: z.boolean().optional().describe("Count or list archived accounts too."),
};

const oneRange = (filters: { preset?: unknown; start?: string; end?: string }) =>
  filters.preset === undefined || (filters.start === undefined && filters.end === undefined);
const oneRangeOnly = {
  message: "Name a range or give its days, not both",
  path: ["preset"],
};
/** Why weekly columns take no year before, said where a report is run and where one is saved. */
export const NO_WEEKLY_COMPARISON =
  "Weeks fall on different days from one year to the next. Group by month, quarter or year to compare with the year before.";
const inOrder = (filters: { start?: string; end?: string }) =>
  !(filters.start && filters.end && filters.start > filters.end);
const inOrderOnly = {
  message: "Start date must be on or before end date",
  path: ["start"],
};
const takesTags = (report: SavedReportView) => report === "year-summary" || isFlowReport(report);

/**
 * What each page can be narrowed by, which is what a filter on it may hold. A
 * field the page has no control for is refused here, or a filter an agent saved
 * would open as something wider than its name.
 */
export const savedFilterSchemas = {
  transactions: z
    .object({ ...savedRange, ...savedTransactionFields })
    .strict()
    .refine(oneRange, oneRangeOnly)
    .refine(inOrder, inOrderOnly),
  reports: z
    .object({ ...savedRange, report: savedReport, ...savedReportFields })
    .strict()
    .refine(oneRange, oneRangeOnly)
    .refine(inOrder, inOrderOnly)
    .refine((filters) => !filters.compare || filters.bucket !== "week", {
      message: NO_WEEKLY_COMPARISON,
      path: ["compare"],
    })
    .refine((filters) => !filters.tagIds || takesTags(filters.report), {
      message: "This report is about what accounts hold, and a tag is on an entry",
      path: ["tagIds"],
    }),
} as const;

/**
 * Both pages' fields in one object, for the shape a client is told. Which of
 * them the named page takes is settled by the schema above.
 */
export const savedFilterFieldsSchema = z
  .object({
    ...savedRange,
    ...savedTransactionFields,
    report: savedReport.optional(),
    ...savedReportFields,
  })
  .strict();
export type SavedFilterFields = z.infer<typeof savedFilterFieldsSchema>;

const savedFilterName = oneLine(
  z.string().trim().min(1, enter("a name")).max(80, atMost("A name", 80)),
);
const savedFilterFields = savedFilterFieldsSchema.describe(
  "What it narrows by. On transactions: search, type, uncategorized, includeDeleted, sort and direction. On reports: report, bucket, compare and includeArchived. On either: a range, accountIds and tagIds.",
);

export const savedFilterCreateSchema = z
  .object({
    page: z.enum(savedFilterPages).describe("The page it opens: transactions or reports."),
    name: savedFilterName.describe(
      "What it is called, for example Business this quarter. Two on one page cannot share a name, ignoring case and spacing.",
    ),
    filters: savedFilterFields,
  })
  .strict();

export const savedFilterUpdateSchema = z
  .object({
    name: savedFilterName.optional().describe("A new name. Left alone if absent."),
    filters: savedFilterFields
      .optional()
      .describe(
        "What it narrows by from now on, whole: a field left out is one it no longer has. Left alone if absent.",
      ),
    expectedVersion: expectedVersionSchema,
  })
  .strict();

export const savedFilterListQuerySchema = z.object({
  page: z.enum(savedFilterPages).optional().describe("Only filters on this page."),
});

// Bulk filter selections deliberately omit pagination. They describe the
// complete current view, while explicit selections carry the optimistic
// versions shown to the user on the current page. Leaving `page` in would scope
// a fingerprinted selection to whichever page happened to be open.
// Order is presentation, not scope. Leaving it in would make two requests that
// select the same rows look like different selections to the fingerprint.
const bulkTransactionFilterSchema = listQuerySchema
  .omit({ cursor: true, page: true, limit: true, sort: true, direction: true })
  .strict();

const bulkTransactionIdSelectionSchema = z
  .object({
    mode: z
      .literal("ids")
      .describe(
        'Which of the two ways of naming rows this selection uses: "ids" names each row with the version you read for it, "filter" describes a view the server resolves. Use "filter" only with the count and fingerprint a preview handed back.',
      ),
    items: z
      .array(
        z
          .object({
            id: uuid().describe(
              "Which row this entry of the selection is about. It has to exist and be yours: one that does not resolve fails the whole call rather than being passed over, so the rows changed always match the rows you named.",
            ),
            expectedVersion: expectedVersionSchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_BULK_SELECTION_ENTRIES)
      .describe(
        "The rows to act on, each with the version you last read for it, and the whole of what will change. A duplicated id, an id that is not yours, or a version that has moved refuses the entire call rather than changing part of it.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    const ids = selection.items.map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "Transaction IDs must be unique",
      });
    }
  });

const bulkTransactionFilterSelectionSchema = z
  .object({
    mode: z
      .literal("filter")
      .describe(
        'Which of the two ways of naming rows this selection uses: "ids" names each row with the version you read for it, "filter" describes a view the server resolves. Use "filter" only with the count and fingerprint a preview handed back.',
      ),
    filter: bulkTransactionFilterSchema.describe(
      "The same filters the matching list route takes. Preview it first: the preview returns the count and the fingerprint a write has to send back.",
    ),
    excludedIds: z
      .array(uuid())
      .max(MAX_BULK_SELECTION_ENTRIES)
      .default([])
      .describe(
        'Rows to leave out of an otherwise-matching filter, so somebody can say "all of these except those" without listing the rest.',
      ),
    expectedCount: z
      .number()
      .int()
      .nonnegative()
      .max(MAX_BULK_SELECTION_ENTRIES)
      .describe(
        "How many rows the preview said this filter matched. The write is refused if the filter now matches a different number, so a row added, deleted or edited into the view since the preview stops the call instead of being swept up.",
      ),
    expectedFingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe(
        "The fingerprint the preview returned for this exact set, covering every row's id and version rather than the count alone. Checked when the selection is read and again under lock, so a row changed in between fails the whole call.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    if (new Set(selection.excludedIds).size !== selection.excludedIds.length) {
      context.addIssue({
        code: "custom",
        path: ["excludedIds"],
        message: "Excluded transaction IDs must be unique",
      });
    }
  });

export const bulkTransactionSelectionSchema = z.discriminatedUnion("mode", [
  bulkTransactionIdSelectionSchema,
  bulkTransactionFilterSelectionSchema,
]);

export const bulkTransactionFilterSelectionRequestSchema = z
  .object({
    filter: bulkTransactionFilterSchema.describe(
      "The same filters the matching list route takes. Preview it first: the preview returns the count and the fingerprint a write has to send back.",
    ),
    excludedIds: z
      .array(uuid())
      .max(MAX_BULK_SELECTION_ENTRIES)
      .default([])
      .describe(
        'Rows to leave out of an otherwise-matching filter, so somebody can say "all of these except those" without listing the rest.',
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    if (new Set(selection.excludedIds).size !== selection.excludedIds.length) {
      context.addIssue({
        code: "custom",
        path: ["excludedIds"],
        message: "Excluded transaction IDs must be unique",
      });
    }
  });

const countedIn = {
  statement: z
    .boolean()
    .optional()
    .describe("Whether a finished reconciliation of this account has it ticked, whatever its day."),
  stated: z
    .boolean()
    .optional()
    .describe(
      "Whether it was in the books when the balance last set without a statement was set. That balance counts everything dated before its day, and of its own day only what was there then.",
    ),
};

export const countedInSchema = z.object(countedIn).strict();
export const entryCountedInSchema = z.object({ accountId: uuid(), ...countedIn });

export const accountDatesSchema = z
  .object({
    accountId: uuid(),
    earliest: isoDateSchema,
    latest: isoDateSchema,
    part: z
      .literal(true)
      .optional()
      .describe(
        "These are parts of splits on another account. Giving the entries another account leaves the parts where they are.",
      ),
    countedIn: countedInSchema
      .optional()
      .describe(
        "What the balances last agreed on this account had of these entries. Ones that differ in it are listed apart.",
      ),
  })
  .strict();

/** What a write did that somebody may not have meant. Never a refusal: it is written all the same. */
export const warningsSchema = z
  .array(z.string())
  .optional()
  .describe(
    "Said only where this changed what an account held on a day somebody had reconciled it to, or set its balance for. The change is made: tell the person, in these words.",
  );

export const bulkTransactionSelectionSnapshotSchema = z
  .object({
    count: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    activeCount: z.number().int().nonnegative(),
    deletedCount: z.number().int().nonnegative(),
    transferCount: z.number().int().nonnegative(),
    splitCount: z.number().int().nonnegative(),
    currencies: z.array(currencyCodeSchema),
    frozenCount: z
      .number()
      .int()
      .nonnegative()
      .describe(
        "How many of them are on an account the plan has frozen. A bulk edit or delete is refused whole while this is above zero.",
      ),
    frozenAccounts: z
      .array(z.object({ id: uuid(), name: z.string() }).strict())
      .describe("The frozen accounts those are on."),
    accountDates: z
      .array(accountDatesSchema)
      .describe(
        "The accounts they are on, with the first and last day on each. An edit or a delete reaching back to a day an account was reconciled to changes what it held then.",
      ),
  })
  .strict();

const bulkTransactionPatchSchema = z
  .object({
    date: isoDateSchema
      .optional()
      .describe(
        "Moves every selected entry to this date. The correction is appended at the new date rather than written over the old postings, so any balance read between the two changes. A date after today counts toward no balance or cash flow until it arrives.",
      ),
    payee: oneLine(z.string().trim().min(1, "Payee is required").max(160, atMost("A payee", 160)))
      .optional()
      .describe(
        'Renames the payee on every selected row to this one, canonicalized against the spellings you already use, so "walmart" files under "Walmart". Not a search and replace: rows that had different payees all end up with this one.',
      ),
    categoryId: uuid()
      .nullable()
      .optional()
      .describe(
        "Files every selected entry under this category, or under none when null. A transfer is filed under nothing and is left as it is. A selection holding a split is refused, and so is a category whose kind runs against an entry's direction: that would make those entries refunds for rows nobody looked at.",
      ),
    accountId: uuid()
      .optional()
      .describe(
        "Moves every selected entry to this account, on the side its type reads: destination for a deposit, source for a withdrawal. A selection holding a transfer is refused, and so is an account in another currency, since a bulk edit never re-denominates money.",
      ),
    description: freeText(z.string().trim().max(240, atMost("A description", 240)))
      .nullable()
      .optional()
      .transform((value) => (value === "" ? null : value))
      .describe(
        "Replaces the description on every selected row; null, or an empty string, clears it. It overwrites rather than appends, so whatever each row said is gone. Leave the key out to keep what is there.",
      ),
    notes: freeText(z.string().trim().max(4_000, atMost("Notes", 4_000)))
      .nullable()
      .optional()
      .transform((value) => (value === "" ? null : value))
      .describe(
        "Replaces the working notes on every selected row; null, or an empty string, clears them. Nothing is appended, so a long note on one row is lost to a short one applied across the selection.",
      ),
    type: z
      .enum(entryTypes)
      .optional()
      .describe(
        "Flips every selected entry between deposit and withdrawal, keeping its amount and carrying its account to the side the new type reads. A selection holding a transfer or a split is refused: flipping direction under several legs would make every one a refund.",
      ),
    ...bulkTagFields,
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Choose at least one field to update",
  });

export const bulkTransactionEditSchema = z
  .object({
    selection: bulkTransactionSelectionSchema.describe(
      "Which rows to act on: either an explicit list with the version you read for each, or a filter plus the count and fingerprint a preview handed back. The filter form is refused if the matching set changed since the preview, so a row somebody added in between is never swept up silently.",
    ),
    patch: bulkTransactionPatchSchema.describe(
      "The fields to set on every row in the selection. A key left out is left alone, and null clears one. In description and notes an empty string clears as well, on every row, so leave the key out to keep what is there. Anywhere else an empty string is refused.",
    ),
    idempotencyKey: idempotencyKeySchema,
    allowDuplicates: z
      .boolean()
      .default(false)
      .describe(
        "Write rows that look like entries already in the ledger. Leave it false and read the refusal first: the duplicate check is what keeps the same statement from landing twice.",
      ),
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
      ),
  })
  .strict();

/** Named so an agent can tell the two selection shapes apart without guessing. */
export const bulkTransactionDeleteSchema = z
  .object({
    selection: bulkTransactionSelectionSchema.describe(
      "Which rows to act on: either an explicit list with the version you read for each, or a filter plus the count and fingerprint a preview handed back. The filter form is refused if the matching set changed since the preview, so a row somebody added in between is never swept up silently.",
    ),
    idempotencyKey: idempotencyKeySchema,
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
      ),
  })
  .strict();

const bulkTransactionEditItemSchema = z
  .object({
    id: uuid(),
    previousVersion: z.number().int().positive(),
    nextVersion: z.number().int().positive(),
    type: z.enum(transactionTypes),
    date: isoDateSchema,
    payee: payeeNameSchema,
  })
  .strict();

export const bulkTransactionEditResultSchema = z
  .object({
    updatedCount: z.number().int().nonnegative(),
    dryRun: z.boolean(),
    selectionCount: z.number().int().nonnegative(),
    selectionFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    activeCount: z.number().int().nonnegative(),
    deletedCount: z.number().int().nonnegative(),
    transferCount: z.number().int().nonnegative(),
    // Defaulted because this result is replayed out of an idempotency
    // record, and one written before splits existed carries no count. A
    // retry spanning the upgrade has to return the original answer, which
    // is the whole point of the key.
    splitCount: z.number().int().nonnegative().default(0),
    currencies: z.array(currencyCodeSchema),
    itemsTruncated: z.boolean(),
    items: z.array(bulkTransactionEditItemSchema),
    warnings: warningsSchema,
  })
  .strict();

export type BulkTransactionFilter = z.infer<typeof bulkTransactionFilterSchema>;
export type BulkTransactionSelectionSnapshot = z.infer<
  typeof bulkTransactionSelectionSnapshotSchema
>;
export type BulkTransactionPatch = z.infer<typeof bulkTransactionPatchSchema>;
export type BulkTransactionEditInput = z.infer<typeof bulkTransactionEditSchema>;
export type BulkTransactionEditResult = z.infer<typeof bulkTransactionEditResultSchema>;

/**
 * A change to what is already in the books, written down for a person to decide.
 *
 * A staged row is a new entry waiting; this is everything else `ledger:stage`
 * may suggest. Each kind is one of the direct writes and holds that write's own
 * request, so committing one is making the same call. It is never edited, which
 * is why it has no version: a different change is a different proposal.
 */
export const proposalKinds = [
  "update_transaction",
  "bulk_edit_transactions",
  "bulk_delete_transactions",
  "merge_categories",
  "merge_payees",
  "join_transfer",
] as const;
type ProposalKind = (typeof proposalKinds)[number];

/** How many may wait at once, as templates and recurring transactions are capped. */
export const MAX_PROPOSALS = 200;
/**
 * As many as one transaction may write, so that a proposal is committed whole or
 * not at all. A larger change is several proposals.
 */
export const MAX_PROPOSAL_ROWS = 500;

const proposalCommon = {
  note: freeText(z.string().trim().max(1_000, atMost("A note", 1_000)))
    .optional()
    .nullable()
    .transform((value) => value || null)
    .describe(
      "Why, for whoever decides: what you noticed and what you are unsure of. They see it beside the change, and it is the only thing they have if they were not part of this conversation.",
    ),
  idempotencyKey: idempotencyKeySchema,
};

export const proposeTransactionUpdateSchema = z
  .object({
    transactionId: uuid().describe("The committed transaction to change, by its `id`."),
    expectedVersion: expectedVersionSchema,
    draft: editedDraftSchema.describe(
      "The entry as it should end up, whole: a field left out is cleared rather than kept, but for its tags, links, adjustment and destinationExternalId, so start from what you read. To take one of those off, send an empty list for the first two, false, or null. Amounts are always positive — which way the money went is the draft's `type`.",
    ),
    ...proposalCommon,
  })
  .strict();

const proposalSelectionSchema = bulkTransactionSelectionSchema.describe(
  `Which rows the change is about, at most ${MAX_PROPOSAL_ROWS}: either an explicit list with the version you read for each, or a filter plus the count and fingerprint a preview handed back. A filter is resolved now, so a row that comes to match it later is not part of the proposal.`,
);

export const proposeBulkEditSchema = z
  .object({
    selection: proposalSelectionSchema,
    patch: bulkTransactionPatchSchema.describe(
      "The fields to set on every row in the selection. A key left out is left alone; a key set to null clears it.",
    ),
    ...proposalCommon,
  })
  .strict();

export const proposeBulkDeleteSchema = z
  .object({ selection: proposalSelectionSchema, ...proposalCommon })
  .strict();

export const proposeCategoryMergeSchema = categoryMergeSchema
  .omit({ idempotencyKey: true })
  .extend(proposalCommon)
  .strict();

export const proposePayeeMergeSchema = z
  .object({
    sourcePayees: payeeMergeSchema.shape.sourcePayees,
    targetPayee: payeeMergeSchema.shape.targetPayee,
    ...proposalCommon,
  })
  .strict();

/** One of the two records a transfer is made of, as it was last read. */
const transferHalfFields = {
  kind: z
    .enum(duplicateSideKinds)
    .describe(
      "Whether the other half is still waiting in the queue (staged) or already in the books (committed).",
    ),
  id: uuid().describe("The other half: a staged row's id or a transaction's, as `kind` says."),
};

const joinTransferFields = {
  stagedId: uuid().describe(
    "One half: a deposit or a withdrawal waiting in the queue. Or a waiting split with a part in another account, where the other record is that account's own line for the part.",
  ),
  expectedVersion: expectedVersionSchema,
  other: z
    .object({ ...transferHalfFields, expectedVersion: expectedVersionSchema })
    .strict()
    .describe(
      "The other half, on another account and the other way around. Or, for a line that is one part of a split, the split: it is kept as it is and the line goes into that part.",
    ),
};

/** Two records of one transfer made into that transfer. */
export const joinTransferSchema = z.object({
  ...joinTransferFields,
  allowDuplicate: z
    .boolean()
    .default(false)
    .describe(
      "Join them even though the transfer they make looks like another entry in the books. Leave it false and read the refusal first.",
    ),
  idempotencyKey: idempotencyKeySchema,
});

export type JoinTransferInput = z.infer<typeof joinTransferSchema>;

/** Two records somebody has said are not one transfer. */
export const declineTransferSchema = z.object({
  stagedId: uuid().describe("The waiting row the pair was offered on."),
  other: z.object(transferHalfFields).strict().describe("The record it is not the other half of."),
});

export const transferMatchQuerySchema = z.object({
  wider: queryBooleanSchema.describe(
    "Also list records in another currency, whose amounts cannot say whether they match, and pairs somebody has already said are not a transfer. Both are left out unless asked for.",
  ),
});

/** As many possible halves as one answer lists. */
export const MAX_TRANSFER_MATCHES = 50;

export const proposeTransferJoinSchema = z
  .object({ ...joinTransferFields, ...proposalCommon })
  .strict();

/** The route's body: one kind, and that kind's own fields beside it. */
export const proposalCreateSchema = z.discriminatedUnion("kind", [
  proposeTransactionUpdateSchema.extend({ kind: z.literal("update_transaction") }),
  proposeBulkEditSchema.extend({ kind: z.literal("bulk_edit_transactions") }),
  proposeBulkDeleteSchema.extend({ kind: z.literal("bulk_delete_transactions") }),
  proposeCategoryMergeSchema.extend({ kind: z.literal("merge_categories") }),
  proposePayeeMergeSchema.extend({ kind: z.literal("merge_payees") }),
  proposeTransferJoinSchema.extend({ kind: z.literal("join_transfer") }),
]);
export type ProposalCreateInput = z.infer<typeof proposalCreateSchema>;

export const proposalCommitSchema = z
  .object({
    id: uuid().describe("The proposal to commit, by its `id`."),
    allowDuplicate: z
      .boolean()
      .default(false)
      .describe(
        "Commit it even though what it leaves looks like another entry in the ledger. Leave it false and read the refusal first.",
      ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

/** What a proposal can change about an entry, in the order a form shows them. */
export const proposalChangeFields = [
  "type",
  "date",
  "payee",
  "account",
  "fromAccount",
  "toAccount",
  "amount",
  "sourceAmount",
  "destinationAmount",
  "category",
  "tags",
  "split",
  "countsAs",
  "description",
  "notes",
  "links",
  "reference",
  "destinationReference",
  "template",
] as const;
export type ProposalChangeField = (typeof proposalChangeFields)[number];

/** A name, or money, or for one share of a split both. */
export type ProposalValue = {
  text?: string;
  amount?: string;
  currency?: string;
  /** Nothing here has this name yet, so committing makes it. */
  isNew?: true;
};
/** A blank is an empty list, and only a split has more than one value. */
export type ProposalFieldChange = {
  field: ProposalChangeField;
  before: ProposalValue[];
  after: ProposalValue[];
};

export type ProposalSummary = {
  id: string;
  kind: ProposalKind;
  note: string | null;
  createdAt: string;
  /** Whose name says which one it is: the payee, or what a merge merges into. */
  subject: string | null;
  /**
   * How many it changes that are in the books already. Null for a merge, which
   * takes whatever names its sources when it is committed.
   */
  transactionCount: number | null;
  /** The agent that asked for it, and the name it goes by. */
  clientId: string | null;
  clientName: string | null;
};

export type ProposedTransaction = {
  id: string;
  date: string;
  type: TransactionType;
  payee: string;
  amount: string;
  currency: string;
  /** Edited, deleted or restored since the proposal was made, so it cannot be committed. */
  stale: boolean;
  /** What would be different about it. Empty for a delete, and where it is stale. */
  changes: ProposalFieldChange[];
};

export type ProposalDetail = ProposalSummary & {
  stale: boolean;
  transactions: ProposedTransaction[];
  transactionsTruncated: boolean;
  merge: { sources: { name: string; transactionCount: number }[]; target: string } | null;
  /** The two records a proposed transfer would be made of, as they are now. */
  join: { from: TransferHalf | null; to: TransferHalf | null } | null;
  warnings?: string[];
};

/** One of two records that may be one transfer, in the names a person reads. */
export type TransferHalf = {
  kind: DuplicateSideKind;
  id: string;
  version: number;
  type: EntryType;
  date: string;
  payee: string;
  description: string | null;
  notes: string | null;
  accountId: string;
  accountName: string;
  /** Of one part, where this is a split and the other goes into that part of it. */
  amount: string;
  currency: string;
  categoryName: string | null;
  /** What the whole of a split comes to, and null for a record that is not one. */
  splitTotal: string | null;
};

/** A record that may be the other half, and what stands against it. */
export type TransferMatch = TransferHalf & {
  daysApart: number;
  /** In another currency, so nothing but somebody's word says the amounts agree. */
  otherCurrency: boolean;
  /** Somebody has said already that these two are not one transfer. */
  declined: boolean;
  /** How many other waiting rows this record could as well be the other half of. */
  alsoFitsCount: number;
};

export type TransferMatches = {
  half: TransferHalf;
  matches: TransferMatch[];
  matchesTruncated: boolean;
};

/** One of the two records a transfer was made of, as it was before. */
export type JoinedHalf = Omit<
  TransferHalf,
  "kind" | "id" | "version" | "date" | "accountId" | "accountName" | "currency"
> & {
  /** Null where a waiting split has lost its own since a line was joined to it. */
  date: string | null;
  /** Null where the account is no longer here. */
  accountName: string | null;
  currency: string | null;
};

/** A transfer made of two records, and what each of them said before. */
export type TransferJoin = {
  /** The row that went, which is what the join is known by. */
  id: string;
  /** What the two became: a transfer still waiting, or one in the books. */
  transfer: { kind: DuplicateSideKind; id: string; version: number };
  from: JoinedHalf;
  to: JoinedHalf;
  warnings?: string[];
};

export type ProposalCommitResult = {
  id: string;
  kind: ProposalKind;
  updatedTransactionCount: number;
  updatedStagedTransactionCount: number;
  warnings?: string[];
};

/**
 * `currency` and `includeDeleted` are dropped rather than inherited. A draft
 * carries no currency of its own, and a staged row is in the queue or gone
 * rather than deleted, so both would be accepted and then ignored.
 */
export const stageListQuerySchema = listQuerySchema
  .omit({ currency: true, includeDeleted: true })
  .extend({
    sort: z
      .enum(stageSortFields)
      .default("date")
      .describe(
        "Which column to order by. Ordering is presentation only and never changes which rows match.",
      ),
    importBatchId: uuid().optional().describe("Only rows from this CSV or Simple Balance file."),
    recurrenceId: uuid().optional().describe("Only rows proposed by this recurrence."),
    clientId: clientIdSchema
      .optional()
      .describe("Only rows this connected agent staged, by its clientId."),
    validity: z
      .enum(["valid", "invalid", "duplicate", "transfer"])
      .optional()
      .describe(
        "Only rows that would commit cleanly, only rows with an issue, only rows that look like something already in the ledger or the queue, or only rows that may be one half of a transfer whose other half is here too.",
      ),
  });

/**
 * Only the fields `stageFilterConditions` actually applies, with the paging and
 * ordering that describe a view rather than scope it taken out.
 *
 * `.strict()` is the load-bearing part: a filter this cannot honor is an error
 * rather than a key quietly dropped, because a selection resolves twice and an
 * ignored filter makes the count and the fingerprint agree about the wrong set.
 */
export const bulkStageFilterSchema = stageListQuerySchema
  .omit({
    cursor: true,
    page: true,
    limit: true,
    sort: true,
    direction: true,
  })
  .strict();

const bulkStageIdSelectionSchema = z
  .object({
    mode: z
      .literal("ids")
      .describe(
        'Which of the two ways of naming rows this selection uses: "ids" names each row with the version you read for it, "filter" describes a view the server resolves. Use "filter" only with the count and fingerprint a preview handed back.',
      ),
    items: z
      .array(
        z
          .object({
            id: uuid().describe(
              "Which row this entry of the selection is about. It has to exist and be yours: one that does not resolve fails the whole call rather than being passed over, so the rows changed always match the rows you named.",
            ),
            expectedVersion: expectedVersionSchema,
          })
          .strict(),
      )
      .min(1)
      .max(MAX_BULK_SELECTION_ENTRIES)
      .describe(
        "The rows to act on, each with the version you last read for it, and the whole of what will change. A duplicated id, an id that is not yours, or a version that has moved refuses the entire call rather than changing part of it.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    const ids = selection.items.map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "Staged transaction IDs must be unique",
      });
    }
  });

const bulkStageFilterSelectionSchema = z
  .object({
    mode: z
      .literal("filter")
      .describe(
        'Which of the two ways of naming rows this selection uses: "ids" names each row with the version you read for it, "filter" describes a view the server resolves. Use "filter" only with the count and fingerprint a preview handed back.',
      ),
    filter: bulkStageFilterSchema.describe(
      "The same filters the matching list route takes. Preview it first: the preview returns the count and the fingerprint a write has to send back.",
    ),
    excludedIds: z
      .array(uuid())
      .max(MAX_BULK_SELECTION_ENTRIES)
      .default([])
      .describe(
        'Rows to leave out of an otherwise-matching filter, so somebody can say "all of these except those" without listing the rest.',
      ),
    expectedCount: z
      .number()
      .int()
      .nonnegative()
      .max(MAX_BULK_SELECTION_ENTRIES)
      .describe(
        "How many rows the preview said this filter matched. The write is refused if the filter now matches a different number, so a row added, deleted or edited into the view since the preview stops the call instead of being swept up.",
      ),
    expectedFingerprint: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe(
        "The fingerprint the preview returned for this exact set, covering every row's id and version rather than the count alone. Checked when the selection is read and again under lock, so a row changed in between fails the whole call.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    if (new Set(selection.excludedIds).size !== selection.excludedIds.length) {
      context.addIssue({
        code: "custom",
        path: ["excludedIds"],
        message: "Excluded staged transaction IDs must be unique",
      });
    }
  });

export const bulkStageSelectionSchema = z.discriminatedUnion("mode", [
  bulkStageIdSelectionSchema,
  bulkStageFilterSelectionSchema,
]);

export const bulkStageFilterSelectionRequestSchema = z
  .object({
    filter: bulkStageFilterSchema.describe(
      "The same filters the matching list route takes. Preview it first: the preview returns the count and the fingerprint a write has to send back.",
    ),
    excludedIds: z
      .array(uuid())
      .max(MAX_BULK_SELECTION_ENTRIES)
      .default([])
      .describe(
        'Rows to leave out of an otherwise-matching filter, so somebody can say "all of these except those" without listing the rest.',
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    if (new Set(selection.excludedIds).size !== selection.excludedIds.length) {
      context.addIssue({
        code: "custom",
        path: ["excludedIds"],
        message: "Excluded staged transaction IDs must be unique",
      });
    }
  });

export const bulkStageSelectionSnapshotSchema = z
  .object({
    count: z.number().int().nonnegative(),
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    invalidCount: z.number().int().nonnegative(),
    duplicateCount: z.number().int().nonnegative(),
    transferCount: z.number().int().nonnegative(),
    splitCount: z.number().int().nonnegative(),
  })
  .strict();

/**
 * `null` clears a field; leaving one out leaves it alone. Account and type are
 * refused for a transfer, which has two sides and no single account to move,
 * exactly as they are on committed rows.
 */
const bulkStagePatchSchema = z
  .object({
    date: isoDateSchema
      .optional()
      .describe(
        "Sets the draft date on every selected row. Nothing posts, so no balance moves; this is the date the row carries when it is committed, and one dated ahead of today counts toward nothing until that day.",
      ),
    payee: oneLine(z.string().trim().min(1, "Payee is required").max(160, atMost("A payee", 160)))
      .optional()
      .describe(
        'Renames the payee on every selected row to this one, canonicalized against the spellings you already use, so "walmart" files under "Walmart". Not a search and replace: rows that had different payees all end up with this one.',
      ),
    categoryId: uuid()
      .nullable()
      .optional()
      .describe(
        "Files every selected draft under this category, or under none when null. A transfer is filed under nothing and is left as it is. A selection holding a split is refused, and so is a category whose kind runs against a draft's direction: that would make those rows refunds nobody looked at. With ledger:write, moving the last row off a category also removes that category when nothing else refers to it.",
      ),
    accountId: uuid()
      .optional()
      .describe(
        "Sets the account on every selected draft, on the side its type reads. A selection holding a transfer is refused, and so is an account in another currency, and a row that does not yet say which way the money went unless you set type in the same patch.",
      ),
    description: freeText(z.string().trim().max(240, atMost("A description", 240)))
      .nullable()
      .optional()
      .transform((value) => (value === "" ? null : value))
      .describe(
        "Replaces the description on every selected row; null, or an empty string, clears it. It overwrites rather than appends, so whatever each row said is gone. Leave the key out to keep what is there.",
      ),
    notes: freeText(z.string().trim().max(4_000, atMost("Notes", 4_000)))
      .nullable()
      .optional()
      .transform((value) => (value === "" ? null : value))
      .describe(
        "Replaces the working notes on every selected row; null, or an empty string, clears them. Nothing is appended, so a long note on one row is lost to a short one applied across the selection.",
      ),
    type: z
      .enum(entryTypes)
      .optional()
      .describe(
        "Flips every selected draft between deposit and withdrawal, carrying whatever account it had to the side the new type reads. A selection holding a transfer or a split is refused. Set it with accountId to finish a row that never said which way the money went.",
      ),
    ...bulkTagFields,
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Choose at least one field to update",
  });

/**
 * Changing many staged rows at once, on the same terms as committed ones.
 *
 * The selection is the same shape and carries the same guarantees: a list of
 * ids each with the version it was read at, or "everything matching this view"
 * with a count and a fingerprint of the exact set. What differs is what is being
 * changed. A staged row is a draft rather than an entry in the books, so nothing
 * here moves money; it rewrites the draft and revalidates it, and the queue
 * shows what would happen at commit.
 */
export const bulkStageEditSchema = z
  .object({
    selection: bulkStageSelectionSchema.describe(
      "Which rows to act on: either an explicit list with the version you read for each, or a filter plus the count and fingerprint a preview handed back. The filter form is refused if the matching set changed since the preview, so a row somebody added in between is never swept up silently.",
    ),
    patch: bulkStagePatchSchema.describe(
      "The fields to set on every row in the selection. A key left out is left alone, and null clears one. In description and notes an empty string clears as well, on every row, so leave the key out to keep what is there. Anywhere else an empty string is refused.",
    ),
    idempotencyKey: idempotencyKeySchema,
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "Validate the whole request and report what would happen without writing anything. Ask first when you are unsure: one row that cannot be written refuses the whole request.",
      ),
  })
  .strict();

const bulkStageEditItemSchema = z
  .object({
    id: uuid(),
    version: z.number().int().positive(),
    issueCount: z.number().int().nonnegative(),
    possiblyDuplicate: z.boolean(),
  })
  .strict();

export const bulkStageEditResultSchema = z
  .object({
    dryRun: z.boolean(),
    updatedCount: z.number().int().nonnegative(),
    // What the queue will look like afterward, which is the thing somebody is
    // usually editing in bulk to change.
    validCount: z.number().int().nonnegative(),
    invalidCount: z.number().int().nonnegative(),
    items: z.array(bulkStageEditItemSchema),
  })
  .strict();

export type BulkStagePatch = z.infer<typeof bulkStagePatchSchema>;
export type BulkStageEditResult = z.infer<typeof bulkStageEditResultSchema>;

/**
 * The codes a service raises through `AppError`: the ledger understood what was
 * asked and refused it.
 */
export const serviceErrorCodes = [
  "VALIDATION_ERROR",
  "DUPLICATE",
  "CONFLICT",
  "FORBIDDEN",
  "NOT_FOUND",
  "STALE_VERSION",
  "UNAUTHORIZED",
  "REAUTHENTICATION_REQUIRED",
  "INTERNAL_ERROR",
] as const;

/**
 * The codes the transport refuses with, before any route runs and before there
 * is an actor to refuse. Kept as their own list rather than folded into the one
 * above, because `AppError` is typed on that one alone: a service able to raise
 * `CROSS_ORIGIN_REQUEST` would be describing something that cannot have
 * happened to it, and a tool result can never carry one either. Published all
 * the same — a caller reads these off `/api/v1` in the same envelope as the
 * rest, and all five sat on the wire in no enumeration at all for a while,
 * because nothing constrained what a refusal was allowed to name.
 */
const transportErrorCodes = [
  "CROSS_ORIGIN_REQUEST",
  "UNSUPPORTED_MEDIA_TYPE",
  "PAYLOAD_TOO_LARGE",
  "INVALID_CONTENT_LENGTH",
  "REQUEST_BODY_NOT_ALLOWED",
  /**
   * A body that is not JSON at all, as against a body that is JSON and wrong.
   *
   * These were one code for a while, and it was the only code in the
   * enumeration that meant two statuses: 400 for a truncated body and 422 for a
   * schema refusal. A client cannot branch on a code that does not decide, and
   * "one code, one status" is what makes the enumeration worth publishing.
   * Adding a code is additive; moving the 400 site to 422 would have narrowed
   * what a client already handled.
   */
  "MALFORMED_BODY",
] as const;

/** Every code a caller can be handed, from either half. This is the contract. */
export const apiErrorCodes = [...serviceErrorCodes, ...transportErrorCodes] as const;

export type ServiceErrorCode = (typeof serviceErrorCodes)[number];
export type TransportErrorCode = (typeof transportErrorCodes)[number];
/**
 * The union of the two above, and nothing imports it — deliberately kept.
 *
 * A dead-code sweep finds it every time, so the answer is written here rather
 * than worked out again. It is the third of three derived types over three
 * tuples, which is the shape `typescript.md` 2.3 holds up as the model, and it
 * is the name both halves of the codebase use for the whole contract when they
 * explain themselves — `services/errors.ts:26` calls its own set "narrower than
 * the published `ApiErrorCode`". Deleting the name would leave those sentences
 * pointing at nothing, to remove a line that costs nothing.
 */
export type ApiErrorCode = (typeof apiErrorCodes)[number];

export type Actor = {
  userId: string;
  source: ActorSource;
  clientId?: string;
};

export type ValidationIssue = {
  field: string;
  message: string;
};

/** A cursor window. Used where callers only ever stream forward. */
export type Page<T> = {
  items: T[];
  nextCursor: string | null;
};

/** A cursor window that also knows where it sits in the whole result set. */
export type PaginatedPage<T> = Page<T> & {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  /**
   * Whether this ordering can be resumed with a cursor.
   *
   * `nextCursor` is null for two different reasons — the last page, or an
   * ordering with no keyset to resume from — and a caller could not tell them
   * apart. This says which, on every page.
   */
  cursorAvailable: boolean;
};

export const recurrenceFrequencies = ["daily", "weekly", "monthly", "yearly"] as const;
export type RecurrenceFrequencyName = (typeof recurrenceFrequencies)[number];
export const recurrenceMonthPolicies = ["last_day", "skip"] as const;
export const recurrenceWeekendPolicies = [
  "allow",
  "skip",
  "previous_business_day",
  "next_business_day",
] as const;
/**
 * Which relative days of the month a schedule may name. -1 is the last one, and
 * there is deliberately no fifth: a month has four of some weekdays and five of
 * others, so an ordinal of 5 would silently mean different things in different
 * months. Anybody who wants the fifth means the last.
 *
 * The position schema below and the picker in the browser both derive from
 * this, so the list exists once rather than in three places that can drift.
 */
export const recurrenceOrdinals = [1, 2, 3, 4, -1] as const;
export type RecurrenceOrdinal = (typeof recurrenceOrdinals)[number];

/**
 * The most recurrences one person may keep. Unlike a template, each of these is
 * a standing instruction: one anchored years ago proposes rows every tick until
 * it catches up, so an uncapped list is a queue-flooding amplifier reachable by
 * anything holding ledger:write.
 */
export const MAX_RECURRENCES = 200;
export const MAX_RECURRENCE_INTERVAL = 366;

/**
 * One part of a recurring split. Unlike a template's leg the amount
 * is required: legs are how the total is divided, and a division with a part
 * missing is not something a person can complete from the queue.
 */
export const recurrenceLegSchema = z
  .object({
    categoryId: uuid()
      .optional()
      .describe(
        "Which category this leg's share files under. It wins over this leg's categoryName, and the legs answer the direction question together, so an income category on one leg beside an expense category on another is refused.",
      ),
    categoryName: oneLine(
      z.string().trim().min(1, enter("a category name")).max(120, atMost("A category name", 120)),
    )
      .optional()
      .describe(
        'A category by name rather than by id for this leg, for example "Groceries", matched and created on the same terms as the entry-level categoryName. Ignored when this leg\'s categoryId is set.',
      ),
    accountId: uuid().optional().describe(SPLIT_ACCOUNT_DESCRIPTION),
    amount: splitAmountSchema.describe(
      "This leg's share of the total, positive for a category and signed for an account as a transaction's leg is. Every occurrence proposes the same division, so the legs have to add up to the amount rather than being adjusted per row.",
    ),
    note: freeText(z.string().trim().max(240, atMost("A note", 240)))
      .optional()
      .describe(
        "What this share of the entry was for, when the category alone does not say it. Nothing reads it back: search does not match it and nothing groups by it, so a distinction you want to report on belongs in a category or a tag.",
      ),
    ...tagFields,
  })
  .strict()
  .superRefine((part, context) => checkSplitPart(part, context));

/**
 * A recurring transfer has two different accounts, said when it is created.
 *
 * For the reason the legs are summed below: a recurrence is replayed. Moving
 * money within one account was accepted here and refused only by the staged
 * row each occurrence proposed, so the schedule went on filling the queue with
 * rows saying "Transfer accounts must be different" and nothing could ever
 * commit. The message is that one, so the two places read alike.
 */
function checkRecurrenceTransferSides(
  shape: { fromAccountId?: string; toAccountId?: string },
  context: z.RefinementCtx,
) {
  if (shape.fromAccountId && shape.fromAccountId === shape.toAccountId) {
    context.addIssue({
      code: "custom",
      path: ["toAccountId"],
      message: "Transfer accounts must be different",
    });
  }
}

function checkRecurrenceShape(
  shape: {
    type?: string;
    fromAccountId?: string;
    toAccountId?: string;
    legs?: readonly unknown[];
    amount?: string;
    categoryId?: string | null;
    categoryName?: string | null;
    tagIds?: string[] | null;
    tagNames?: string[] | null;
  },
  context: z.RefinementCtx,
) {
  checkLegs(shape, context);
  checkPartAccounts(shape, context);
  checkTagCount(shape, context);
  if (!shape.legs?.length) return;
  if (shape.amount === undefined) {
    context.addIssue({
      code: "custom",
      path: ["amount"],
      message: "A split recurring transaction needs an amount for its legs to divide",
    });
    return;
  }
  // Checked here and not left to the ledger, because a recurrence is replayed.
  // A template's legs may be blank and a transaction's split is refused once,
  // at the point somebody is looking; a recurrence whose legs do not add up
  // proposes a row nobody can commit on every occurrence it ever reaches, and
  // the only symptom is a queue that fills with rows carrying the same
  // complaint.
  const legs = shape.legs as readonly { amount?: string }[];
  const amounts = legs.map((leg) => leg.amount);
  // Only well-formed decimals reach the arithmetic. Zod runs an object's
  // refinements even when a field's own format check has already failed, so a
  // leg amount of "abc" or "1e2" arrives here as the string it is — and
  // BigInt("abc") is a SyntaxError, which turned a validation mistake into a
  // 500. The format error the field check already recorded is the answer;
  // this check just declines to add arithmetic on top of it.
  const wellFormed = (value: string) => /^-?\d+(?:\.\d+)?$/.test(value);
  if (
    amounts.every((amount): amount is string => typeof amount === "string" && wellFormed(amount)) &&
    wellFormed(shape.amount)
  ) {
    if (!sumsExactly(amounts, shape.amount)) {
      context.addIssue({
        code: "custom",
        path: ["legs"],
        message:
          "A split's legs must add up to the recurring transaction's amount. Every occurrence it proposes carries the same division, so one that does not balance can never be committed.",
      });
    }
  }
}

/**
 * Whether the parts add up to the whole, exactly.
 *
 * Compared as integers scaled to the longest fraction, because binary floating
 * point cannot hold these values and a split a hundredth of a penny out is
 * still one that will not commit. The schema bounds every value to a leading
 * integer part and at most 18 decimal places, so there is always something to
 * the left of the point and BigInt cannot overflow.
 */
function sumsExactly(parts: readonly string[], whole: string) {
  const places = (value: string) => {
    const point = value.indexOf(".");
    return point < 0 ? 0 : value.length - point - 1;
  };
  const scale = Math.max(places(whole), ...parts.map(places));
  const asInteger = (value: string) => {
    const [integer = "0", fraction = ""] = value.split(".");
    return BigInt(integer + fraction.padEnd(scale, "0"));
  };
  return parts.reduce((total, part) => total + asInteger(part), 0n) === asInteger(whole);
}

const recurrenceShapeFields = {
  ...transactionShapeCommon,
  legs: z
    .array(recurrenceLegSchema)
    .min(2, "A split needs at least two legs")
    .max(MAX_TRANSACTION_LEGS)
    .optional()
    .describe(
      "The split this proposes, replayed on every occurrence. The legs have to add up to the amount, because a division that does not balance proposes a row nobody can commit, over and over. A transfer may not carry any.",
    ),
};

/**
 * What a recurrence remembers about the transaction it proposes.
 *
 * The amount is optional because the electric bill recurs and its amount does
 * not. A proposal missing one lands in the queue flagged, which is the point:
 * somebody types the number and commits it.
 *
 * There is no date, because the occurrence supplies it. `externalId` is refused
 * rather than ignored, for the reason a template refuses it: copied onto every
 * proposal, the next real import of that bank row would be swallowed as one
 * already seen.
 */
export const recurrenceShapeSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z
        .literal("deposit")
        .describe(
          "Which way the money moves on every occurrence: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both. Direction lives here alone, so the amount is always positive, and a transfer carries no legs.",
        ),
      ...recurrenceShapeFields,
      toAccountId: uuid().describe(
        "Where the money landed: a deposit's account, or a transfer's destination. Its currency is the currency the money arrived in, so a transfer whose two accounts differ in currency is refused without destinationAmount.",
      ),
      amount: positiveDecimalStringSchema.optional(),
    })
    .strict()
    .superRefine(checkRecurrenceShape),
  z
    .object({
      type: z
        .literal("withdrawal")
        .describe(
          "Which way the money moves on every occurrence: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both. Direction lives here alone, so the amount is always positive, and a transfer carries no legs.",
        ),
      ...recurrenceShapeFields,
      fromAccountId: uuid().describe(
        "Where the money came from: a withdrawal's account, or a transfer's source, whose currency amount is in. A transfer's two accounts must differ.",
      ),
      amount: positiveDecimalStringSchema.optional(),
    })
    .strict()
    .superRefine(checkRecurrenceShape),
  z
    .object({
      type: z
        .literal("transfer")
        .describe(
          "Which way the money moves on every occurrence: a deposit names toAccountId, a withdrawal fromAccountId, a transfer both. Direction lives here alone, so the amount is always positive, and a transfer carries no legs.",
        ),
      ...recurrenceShapeFields,
      fromAccountId: uuid().describe(
        "Where the money came from: a withdrawal's account, or a transfer's source, whose currency amount is in. A transfer's two accounts must differ.",
      ),
      toAccountId: uuid().describe(
        "Where the money landed: a deposit's account, or a transfer's destination. Its currency is the currency the money arrived in, so a transfer whose two accounts differ in currency is refused without destinationAmount.",
      ),
      amount: positiveDecimalStringSchema.optional(),
      destinationAmount: positiveDecimalStringSchema.optional(),
    })
    .strict()
    .superRefine(checkRecurrenceShape),
]);

export type RecurrenceShape = z.infer<typeof recurrenceShapeSchema>;

/**
 * The shape as somebody states it, which is stricter than the shape as stored.
 *
 * The scheduler parses every stored shape with `recurrenceShapeSchema` before
 * it proposes anything. A recurrence made before a check existed has to go on
 * parsing there, or upgrading would turn the flagged rows it used to propose
 * into a tick that throws on it forever. So a check that is new is added here,
 * where only a create or an edit meets it.
 */
const recurrenceShapeInputSchema = recurrenceShapeSchema.superRefine((shape, context) => {
  if (shape.type === "transfer") checkRecurrenceTransferSides(shape, context);
});

const recurrenceAnchorDateSchema = isoDateSchema
  .refine(
    (value) => value >= "1900-01-01" && value <= "2999-12-31",
    "Anchor the schedule to a date between 1900 and 2999",
  )
  .describe(
    "The day the schedule is counted from: the first occurrence, and the day every later one is a whole number of intervals after.",
  );

/** "The second Tuesday", "the last Friday". */
const recurrencePositionSchema = z
  .object({
    ordinal: z
      .literal(recurrenceOrdinals)
      .describe(
        "Which one in the month the position names: 1 to 4 from the start, or -1 for the last. There is no fifth, because a 5 would mean a different date in months with only four of that weekday, and anybody wanting the fifth means the last.",
      ),
    weekday: z
      .number()
      .int()
      .min(0)
      .max(6)
      .describe(
        "Which day of the week the ordinal counts, 0 for Sunday to 6 for Saturday. An off-by-one is not refused, it moves every occurrence a day, so check the nextOccurrenceDate a read reports before leaving it.",
      ),
  })
  .strict()
  .describe(
    "A relative day of the month, such as the second Tuesday or the last Friday. Ordinal -1 is the last one; weekday 0 is Sunday. Monthly and yearly only.",
  );

function checkSchedule(
  schedule: {
    frequency: string;
    interval: number;
    weekendPolicy: string;
    position?: unknown;
  },
  context: z.RefinementCtx,
) {
  // Two nominal occurrences collide when a policy can move them onto one date,
  // and the moves are up to two days: Saturday goes forward two to Monday and
  // Sunday back two to Friday. So a daily schedule of interval one OR two
  // collides, and nothing else does; an exhaustive sweep of every frequency,
  // interval and anchor weekday finds collisions in exactly those two. The
  // queue refuses to commit a selection holding rows that alike, so either
  // makes a queue nobody can clear at once.
  const movesToABusinessDay =
    schedule.weekendPolicy === "previous_business_day" ||
    schedule.weekendPolicy === "next_business_day";
  if (schedule.frequency === "daily" && schedule.interval <= 2 && movesToABusinessDay) {
    context.addIssue({
      code: "custom",
      path: ["weekendPolicy"],
      message:
        "A daily schedule of one or two days moved onto a business day puts two occurrences on the same date, and Staged transactions refuses to commit rows that alike. Use allow or skip, or make the interval three days or more.",
    });
  }
  // A weekly rule's relative day is already the weekday of its anchor, and a
  // daily one has no month to count within.
  if (schedule.position && (schedule.frequency === "daily" || schedule.frequency === "weekly")) {
    context.addIssue({
      code: "custom",
      path: ["position"],
      message:
        schedule.frequency === "weekly"
          ? "A weekly schedule already repeats on the weekday of its anchor date, so it needs no relative day"
          : "A daily schedule has no month to count a relative day within",
    });
  }
}

export const recurrenceScheduleSchema = z
  .object({
    frequency: z
      .enum(recurrenceFrequencies)
      .describe(
        "How often it comes around, counted from anchorDate, each occurrence proposing a staged row rather than posting anything. Monthly and yearly count from the anchor and never from the occurrence before, so one anchored on the 31st gives February 28 and March 31.",
      ),
    interval: z
      .number()
      .int()
      .min(1)
      .max(MAX_RECURRENCE_INTERVAL)
      .default(1)
      .describe(
        "How many frequency units between occurrences, so 2 on a weekly schedule is every two weeks. A daily interval of one or two is refused with a business-day weekend policy: the move would put two occurrences on one date, which the queue will not commit.",
      ),
    anchorDate: recurrenceAnchorDateSchema,
    monthPolicy: z
      .enum(recurrenceMonthPolicies)
      .default("last_day")
      .describe(
        "What a monthly or yearly schedule does when the anchor's day is missing from the target month: last_day proposes the last it has, skip proposes nothing that month. Daily, weekly and positioned schedules never reach it.",
      ),
    weekendPolicy: z
      .enum(recurrenceWeekendPolicies)
      .default("allow")
      .describe(
        "Where an occurrence landing on a Saturday or Sunday goes: allow leaves it, skip proposes nothing, previous_business_day moves it to the Friday before, next_business_day to the Monday after. Only the proposed row's date moves, so the schedule never drifts.",
      ),
    position: recurrencePositionSchema
      .nullable()
      .optional()
      .describe(
        "Lands a monthly or yearly schedule on a relative day, the second Tuesday or the last Friday, and the anchor's day number is then not read at all. Daily and weekly schedules refuse it, and monthPolicy never applies to one.",
      ),
  })
  .strict()
  .superRefine(checkSchedule);

export type RecurrenceSchedule = z.infer<typeof recurrenceScheduleSchema>;

/**
 * The stored schedule needs every field, but a caller changing only the
 * frequency must not have to send the policies back or risk overwriting them
 * with a default. What is left out keeps whatever is stored, and the merged
 * result goes back through the full schema, so every refusal still applies.
 */
export const recurrenceSchedulePatchSchema = z
  .object({
    frequency: z
      .enum(recurrenceFrequencies)
      .optional()
      .describe(
        "How often it comes around, counted from anchorDate, each occurrence proposing a staged row rather than posting anything. Monthly and yearly count from the anchor and never from the occurrence before, so one anchored on the 31st gives February 28 and March 31.",
      ),
    interval: z
      .number()
      .int()
      .min(1)
      .max(MAX_RECURRENCE_INTERVAL)
      .optional()
      .describe(
        "How many frequency units between occurrences, so 2 on a weekly schedule is every two weeks. A daily interval of one or two is refused with a business-day weekend policy: the move would put two occurrences on one date, which the queue will not commit.",
      ),
    anchorDate: recurrenceAnchorDateSchema.optional(),
    monthPolicy: z
      .enum(recurrenceMonthPolicies)
      .optional()
      .describe(
        "What a monthly or yearly schedule does when the anchor's day is missing from the target month: last_day proposes the last it has, skip proposes nothing that month. Daily, weekly and positioned schedules never reach it.",
      ),
    weekendPolicy: z
      .enum(recurrenceWeekendPolicies)
      .optional()
      .describe(
        "Where an occurrence landing on a Saturday or Sunday goes: allow leaves it, skip proposes nothing, previous_business_day moves it to the Friday before, next_business_day to the Monday after. Only the proposed row's date moves, so the schedule never drifts.",
      ),
    position: recurrencePositionSchema
      .nullable()
      .optional()
      .describe(
        "Lands a monthly or yearly schedule on a relative day, the second Tuesday or the last Friday, and the anchor's day number is then not read at all. Daily and weekly schedules refuse it, and monthPolicy never applies to one.",
      ),
  })
  .strict();

/**
 * A time of day, as the person's own clock reads it.
 *
 * `HH:MM` and nothing finer. A reminder is a thing somebody reads when they next
 * look at their mail, so seconds would be a precision the delivery cannot keep
 * and the scheduler's tick interval would make a lie of.
 */
const clockTimeSchema = z
  .string()
  .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, "Use a time of day as HH:MM, from 00:00 to 23:59")
  .describe(
    'A time of day in the person\'s own timezone, as "HH:MM" on a 24-hour clock, for example "08:30".',
  );

/**
 * When to remind somebody to make a transaction from a template.
 *
 * The schedule is a recurrence's, with a time added, and with one thing a
 * recurrence has no need for: `frequency` may be null, which is a single
 * reminder on the anchor date rather than a repeating one. A template is a thing
 * somebody fills in by hand, and half the reason to be reminded of one is a
 * payment that happens once.
 *
 * The fields a one-time reminder cannot use are refused rather than ignored,
 * the same way a position on a daily schedule is: silently dropping an
 * interval somebody typed is how a reminder ends up arriving on a day nobody
 * chose.
 */
export const templateNotificationSchema = z
  .object({
    frequency: z
      .enum(recurrenceFrequencies)
      .nullable()
      .default(null)
      .describe(
        "How often the reminder repeats, on the same schedules a recurrence offers. Null, the default, is a single reminder on anchorDate; only a frequency makes one repeat, and a one-time reminder refuses an interval, a policy or a position rather than reading it as a repeat.",
      ),
    interval: z
      .number()
      .int()
      .min(1)
      .max(MAX_RECURRENCE_INTERVAL)
      .optional()
      .describe(
        "How many frequency units between reminders, so 3 on a monthly frequency is quarterly. A reminder with no frequency accepts only the stored default 1 and refuses any other value, rather than dropping an interval somebody typed.",
      ),
    anchorDate: recurrenceAnchorDateSchema,
    monthPolicy: z
      .enum(recurrenceMonthPolicies)
      .optional()
      .describe(
        "What a monthly or yearly reminder does when the anchor's day is missing from the target month: last_day sends on the last it has, skip sends nothing. A positioned reminder never reaches it, and one with no frequency accepts only the default last_day.",
      ),
    weekendPolicy: z
      .enum(recurrenceWeekendPolicies)
      .optional()
      .describe(
        "Where a reminder due on a Saturday or Sunday goes: allow leaves it, skip sends none, previous_business_day moves it to the Friday before, next_business_day to the Monday after. Only the send date moves, and a reminder with no frequency accepts only the default allow.",
      ),
    position: recurrencePositionSchema
      .nullable()
      .optional()
      .describe(
        "Lands a monthly or yearly reminder on the second Tuesday or the last Friday, and the anchor's day number is then not read. Daily and weekly frequencies refuse it, and a reminder with no frequency accepts only null.",
      ),
    time: clockTimeSchema,
    /**
     * The three fields a read reports and a write cannot set, accepted and then
     * ignored so a reminder can be sent back the way it came.
     *
     * `.strict()` below refuses anything else, which is what catches a typo. But
     * it also refused a caller its own output: an agent reads a template, changes
     * the time, and sends the object back — the only way it can, having no form
     * to fill in — and was told `repeats` was an unrecognized key. `repeats` is
     * `frequency !== null` restated, and the two dates are watermarks the
     * scheduler owns, so there is nothing here worth refusing.
     */
    repeats: z
      .boolean()
      .optional()
      .describe(
        "Whether this reminder repeats, which is frequency not being null said again. Accepted and ignored, so a stored reminder can be read, changed and sent straight back; setting it true does not make a one-time reminder repeat.",
      ),
    lastNotifiedDate: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The occurrence the last reminder went out for, which the scheduler owns. Accepted and ignored, so setting it neither suppresses a reminder nor replays one; what moves it is changing the rule, which starts the watermark afresh.",
      ),
    nextNotificationDate: z
      .string()
      .nullable()
      .optional()
      .describe(
        "When the next reminder is owed, worked out by the scheduler from the rule. Accepted and ignored, so it cannot bring a reminder forward or hold one back; null means nothing further is owed, which for a single reminder means it has gone.",
      ),
  })
  .strict()
  .describe(
    'An emailed reminder to make this transaction, or null for none. `frequency` null is a single reminder on `anchorDate`; a frequency repeats it on the same schedules a recurrence offers. `time` is "HH:MM" on this person\'s own clock. A reminder that happens once refuses an `interval`, a policy or a `position` that asks for a repeat, rather than ignoring it; sending back the stored defaults it reads is fine, so a read-modify-write of a one-time reminder works. On an update, leaving this out keeps whatever is stored and null removes it; a value replaces the whole rule. Needs a deployment with SMTP configured, which `whoami` reports.',
  )
  .superRefine((notification, context) => {
    if (notification.frequency === null) {
      // What is refused is a value that CONTRADICTS happening once, not the
      // presence of the field. The stored columns are all NOT NULL with
      // defaults, so a reminder read back always carries interval 1, `last_day`
      // and `allow` — and refusing those made the object this very schema
      // returns unsendable. An agent that read a template, changed the time and
      // sent it back got three 422 issues about fields it never touched; the
      // browser was spared only because it rebuilds the object and omits them.
      //
      // A default carries no meaning, so it is accepted and ignored. Anything
      // else is somebody asking for a repeat without saying so.
      const MEANINGLESS: Record<string, unknown> = {
        interval: 1,
        monthPolicy: "last_day",
        weekendPolicy: "allow",
        position: null,
      };
      for (const field of ["interval", "monthPolicy", "weekendPolicy", "position"] as const) {
        const value = notification[field];
        if (value !== undefined && value !== null && value !== MEANINGLESS[field]) {
          context.addIssue({
            code: "custom",
            path: [field],
            message:
              "A reminder that happens once needs only its date and time. Choose a frequency to repeat it.",
          });
        }
      }
      return;
    }
    checkSchedule(
      {
        frequency: notification.frequency,
        interval: notification.interval ?? 1,
        weekendPolicy: notification.weekendPolicy ?? "allow",
        position: notification.position,
      },
      context,
    );
  });

export type TemplateNotification = z.infer<typeof templateNotificationSchema>;

export const transactionTemplateCreateSchema = z.object({
  name: oneLine(
    z.string().trim().min(1, enter("a template name")).max(120, atMost("A template name", 120)),
  ).describe(
    "What to call this template, so a person can pick it out later. Not shown on the entries made from it.",
  ),
  draft: transactionTemplateDraftSchema.describe(
    "The entry to prefill, with anything that varies left blank — an amount left out is asked for each time the template is used.",
  ),
  /** A reminder to make this one. Null, or left out, is no reminder. */
  notification: templateNotificationSchema
    .nullable()
    .optional()
    .describe(
      "An optional reminder to use this template, by email. Null clears it. A deployment with no mail server stores the setting and sends nothing.",
    ),
});

/**
 * `notification` left out keeps whatever is stored and null removes it, which is
 * why it cannot be made optional by `.partial()` alone: an update that says
 * nothing about the reminder must not be read as asking to delete it.
 */
export const transactionTemplateUpdateSchema = transactionTemplateCreateSchema
  .partial()
  .extend({ expectedVersion: expectedVersionSchema });

/**
 * Whether to send an email when the scheduler proposes from this recurrence.
 *
 * Not part of the schedule: the schedule decides when a row is proposed, and
 * this decides whether anybody hears about it. Folded in, changing the notice
 * would look like changing the dates.
 */
const recurrenceNotifySchema = z
  .boolean()
  .describe(
    "Email when this recurrence adds a row to Staged transactions. The mail names what was proposed and links to the queue; it never commits anything. Needs a deployment with SMTP configured.",
  );

export const recurrenceCreateSchema = z
  .object({
    name: oneLine(
      z
        .string()
        .trim()
        .min(1, enter("a name for the recurring transaction"))
        .max(120, atMost("A name", 120)),
    ).describe(
      "What to call this recurrence, so a person can pick it out of a list later. Not shown on the entries it proposes.",
    ),
    shape: recurrenceShapeInputSchema.describe(
      "The entry to propose each time, without a date — the occurrence supplies that. Amounts may be left blank for something whose figure changes.",
    ),
    schedule: recurrenceScheduleSchema.describe(
      "When it comes around: how often, from when, and what to do when an occurrence lands on a weekend or in a month too short to hold it.",
    ),
    notifyOnCreate: recurrenceNotifySchema.default(false),
  })
  .strict();

export const recurrenceUpdateSchema = z
  .object({
    name: oneLine(
      z
        .string()
        .trim()
        .min(1, enter("a name for the recurring transaction"))
        .max(120, atMost("A name", 120)),
    )
      .optional()
      .describe(
        "What to call this recurrence, so a person can pick it out of a list later. Not shown on the entries it proposes.",
      ),
    shape: recurrenceShapeInputSchema
      .optional()
      .describe(
        "What each occurrence proposes. Sent whole rather than field by field: leave a field out of the shape and the proposal leaves it out too, which is how an amount that varies is asked for each time.",
      ),
    schedule: recurrenceSchedulePatchSchema
      .optional()
      .describe(
        "When it comes around. A field left out keeps what is stored — the patch is merged onto the saved schedule and the result re-checked whole — so send only what changes.",
      ),
    notifyOnCreate: recurrenceNotifySchema.optional(),
    expectedVersion: expectedVersionSchema,
  })
  .strict();

/**
 * The two plans, when a deployment sells anything at all.
 *
 * Ours rather than Stripe's, which is why this is a closed tuple and the
 * subscription status beside it in the schema is not: Stripe may add a status
 * next year and this product may not add a plan without saying so here.
 */
export const plans = ["free", "plus"] as const;
export type Plan = (typeof plans)[number];

/** What decided a plan: an operator's override, a subscription, or neither. */
const entitlementSources = ["override", "subscription", "free"] as const;
type EntitlementSource = (typeof entitlementSources)[number];

/** A price's billing interval, in Stripe's own words. */
const stripeIntervals = ["month", "year"] as const;
export type StripeInterval = (typeof stripeIntervals)[number];

/**
 * Which record produced a budget row's limit: a one-period entry, a standing
 * plan, or nothing. A group's row adds `sum`, its categories added up.
 */
export const budgetLimitSources = ["entry", "plan", "none"] as const;
export type BudgetLimitSource = (typeof budgetLimitSources)[number];
export const budgetGroupLimitSources = ["entry", "plan", "sum", "none"] as const;
export type BudgetGroupLimitSource = (typeof budgetGroupLimitSources)[number];

/**
 * How many financial accounts a free plan keeps.
 *
 * Counter-accounts the ledger owns are never counted, because a person did not
 * make them and a second currency should not cost somebody a slot. **Archived
 * accounts are not counted either, and that is the half worth explaining.**
 *
 * They used to be, to stop a quota resetting by archiving and restoring. Under
 * freezing the limit is on how many accounts somebody can *use*, and coming
 * back out of the archive needs a free place like anything else — so the reset
 * is one-way and buys nobody a fourth usable account. Somebody can accumulate
 * closed accounts they are not using; they can never use more than this many.
 */
export const MAX_FREE_ACCOUNTS = 3;

/**
 * What each plan is called where a person reads it.
 *
 * The keys are the wire values and the values are the words. They differ for
 * the paid plan — `plus` on the wire, **Premium** on screen — because
 * renaming the wire value would break every client that has seen it and
 * renaming the label would not.
 *
 * Written once because it is read in two places that cannot see each other:
 * this application, and the marketing site at smpl.money, which consumes it
 * through `docs/product/facts.json`. Two surfaces using different words at a
 * customer is the failure this prevents, and it was one string away from
 * shipping.
 */
export const PLAN_LABELS = {
  free: "Free",
  plus: "Premium",
} as const satisfies Record<Plan, string>;

/**
 * What a person may do, worked out in one place.
 *
 * A discriminated union rather than a plan with a nullable limit beside it,
 * because "this deployment sells nothing" and "this person is on the paid plan"
 * are different facts that happen to permit the same things today. Collapsing
 * them would make the browser render a plan tab for a deployment that has no
 * plan, and would make every later question — which upgrade to offer, what to
 * say when a limit is hit — start by re-deriving the distinction.
 *
 * This lives in `src/shared` because the browser previews the limit and the
 * server enforces it, and `docs/standards/code/errors.md` 4 asks that both read
 * the same function rather than two implementations that agree until they do
 * not.
 */
export type Entitlement =
  | { readonly billing: false }
  | {
      readonly billing: true;
      readonly plan: Plan;
      /** Null means unlimited, which is what the paid plan buys. */
      readonly accountLimit: number | null;
      readonly source: EntitlementSource;
    };

/**
 * Which Stripe subscription statuses entitle somebody to the paid plan.
 *
 * `trialing` is here deliberately. No trial is sold, so the only way one exists
 * is that an operator made it in Stripe's dashboard — and refusing to honor a
 * trial somebody deliberately granted would be this product overruling its own
 * operator. Everything absent from this set, including a status Stripe adds
 * after this was written, falls to the free plan: nobody loses an account they
 * already have, and the worst case is that somebody cannot add a fourth until
 * an operator looks.
 */
const entitlingStatuses = new Set(["active", "trialing"]);

/**
 * How long a failed renewal keeps the paid plan, counted from the failure.
 *
 * Stripe retries a declined card, so cutting access off at the first failure
 * would punish somebody whose card is about to succeed. Fifteen days is sized
 * to Stripe's recommended default, eight tries within two weeks, with a day
 * over for a webhook that lands after the failure it reports. It was seven,
 * which the comment here claimed outlasted the retries and did not: a default
 * Stripe account went on retrying for a week after the plan had dropped to
 * free, so a paying subscriber sat frozen out of their own books until a
 * retry that was always going to come.
 *
 * Sized to the default rather than to whatever an operator chooses, because
 * the application cannot see that setting. A retry window of three weeks or
 * more outlasts this, and `docs/deployment.md` says so beside the webhooks.
 *
 * Exported so that whatever tells a person how long this is — the Plan page's
 * past-due alert, the guide's Plans section — can be held to this number
 * rather than drift from it, as the alert did: it said "a few days" while the
 * grace went from seven to fifteen.
 */
export const BILLING_GRACE_DAYS = 15;

/**
 * The moment a failed renewal's grace runs out, from the moment it failed.
 *
 * One function, so the date the plan tab puts in its past-due alert is the date
 * `resolveEntitlement` drops the plan on. The alert said "fifteen days from
 * then" and left the arithmetic to the reader, beside a "renews" date a month
 * or a year later that nobody had paid for; a page that names the day has to
 * name this one, and a copy of the sum in the browser is the second copy
 * `AGENTS.md` warns about. Counted in UTC, which is what the grace has always
 * counted in and which has no daylight-saving change, so it is exactly fifteen
 * days of twenty-four hours wherever somebody lives; the page formats the
 * moment in their timezone and does no sum of its own.
 */
export function graceEndsAt(pastDueSince: Date | string): Date {
  const ends = new Date(pastDueSince);
  ends.setUTCDate(ends.getUTCDate() + BILLING_GRACE_DAYS);
  return ends;
}

/** What one person's plan and limits are, given what is known about them. */
export function resolveEntitlement(input: {
  /** False when the deployment sells nothing, which is the default. */
  readonly billingEnabled: boolean;
  readonly override?: { readonly plan: Plan; readonly expiresAt: Date | null } | undefined;
  /**
   * Every subscription row this person has, not the newest one.
   *
   * Somebody who canceled and resubscribed has two, and Stripe guarantees no
   * ordering between the deliveries that wrote them — so choosing by which was
   * read most recently lets a late-arriving cancellation outrank the live
   * subscription beside it. What decides the plan is whether *any* of them
   * entitles, which does not depend on arrival order at all.
   */
  readonly subscriptions?: readonly {
    readonly status: string;
    readonly pastDueSince: Date | null;
  }[];
  readonly now: Date;
}): Entitlement {
  if (!input.billingEnabled) return { billing: false };

  const paid = (source: "override" | "subscription") =>
    ({ billing: true, plan: "plus", accountLimit: null, source }) as const;
  const free = (source: EntitlementSource) =>
    ({ billing: true, plan: "free", accountLimit: MAX_FREE_ACCOUNTS, source }) as const;

  // An operator's decision outranks Stripe's, and an expiry is what makes that
  // safe to hand out: a support grant that never ends is a discount nobody
  // remembers giving.
  const { override } = input;
  if (override && (override.expiresAt === null || override.expiresAt > input.now)) {
    return override.plan === "plus" ? paid("override") : free("override");
  }

  const subscriptions = input.subscriptions ?? [];
  if (subscriptions.length === 0) return free("free");
  if (subscriptions.some((s) => entitlingStatuses.has(s.status))) return paid("subscription");
  // Only `past_due` gets the grace, and only from the moment the renewal
  // actually failed. A subscription Stripe has given up on — canceled, unpaid,
  // or one that never completed its first payment — is not a renewal in
  // progress, and treating it as one would hand two free weeks to anybody who
  // lets a subscription lapse. A `past_due` row with no recorded failure time
  // gets no grace rather than an unbounded one.
  const inGrace = subscriptions.some((s) => {
    if (s.status !== "past_due" || !s.pastDueSince) return false;
    return graceEndsAt(s.pastDueSince) > input.now;
  });
  return inGrace ? paid("subscription") : free("subscription");
}

/**
 * Whether this person may make another financial account.
 *
 * Returns the sentence rather than throwing it, so the browser can put the same
 * words on a disabled button that the server would put on a refusal — the rule
 * `docs/standards/code/errors.md` 4 states: if the browser can tell in advance
 * it must, and the sentence must be the same one.
 *
 * The message names three moves because all three work. Archiving frees a
 * place, since an archived account takes no new entry already and so uses
 * none; deleting frees one for an account nothing has been posted to, which is
 * the only kind that may be deleted at all; and upgrading lifts the limit.
 * Under the old counting policy archiving freed nothing and only upgrading was
 * worth naming — the cap counts the accounts in use now, which is what changed
 * it.
 *
 * It counts places rather than accounts, and says "an account that is in use".
 * "This ledger has 3" stood beside five cards, and "archive one" sent somebody
 * to the frozen one, which holds no place: its balance left the totals and
 * nothing was freed.
 */
export function accountAllowance(
  entitlement: Entitlement,
  current: number,
):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly message: string;
      readonly limit: number;
      readonly current: number;
    } {
  if (!entitlement.billing || entitlement.accountLimit === null) return { ok: true };
  const limit = entitlement.accountLimit;
  if (current < limit) return { ok: true };
  return {
    ok: false,
    limit,
    current,
    message:
      `All ${limit} places on the free plan are in use. ` +
      "Archive or delete an account that is in use to free one, or upgrade under Settings.",
  };
}

/**
 * An account, as the freeze rule needs to see one.
 *
 * Four fields and no more, so the browser can answer this from the accounts
 * list it already holds and the server can answer it from a row it already
 * read. Dates are accepted in either shape because one side has parsed JSON
 * and the other has a `Date` from the driver.
 */
export type FreezableAccount = {
  readonly id: string;
  /** The person's choice. Meaningless on a plan with no limit. */
  readonly active: boolean;
  readonly archivedAt: string | Date | null;
  readonly createdAt: string | Date;
};

/**
 * Which of somebody's accounts are frozen — readable, and closed to every change
 * to what they hold.
 *
 * **Derived, never stored.** The column records the *choice*; this combines it
 * with the entitlement, and it has to be that way round because entitlements
 * change with nobody present. An operator override expires at a moment no code
 * observes; a `past_due` grace runs out mid-request; a deployment that stops
 * selling hands back `{billing: false}` while Stripe goes on charging its
 * subscribers. A `frozen_at` column written on the way down would go on saying
 * what it said then, and the last of those cases would lock paying customers
 * out of their own books.
 *
 * So the predicate is spelled the way `getAdPlacement` spells its own — *a
 * limited plan is in force* — and never as "not on the paid plan". Those are
 * different questions wherever `billing` is false, which is every self-hosted
 * install and every deployment arriving from the release before this one.
 *
 * **The ordering rule is what covers the gap between a downgrade and a
 * choice.** Nobody is present when a subscription lapses, so `active` is still
 * true on everything somebody owns. Rather than have a webhook guess and write,
 * the oldest accounts keep working and the rest go quiet until the person says
 * otherwise — deterministic, explainable in one sentence on the page, and
 * costing no write at all. Choosing overwrites it, and the rule then never
 * reaches for the ordering again because the count already fits.
 *
 * **Archived accounts are outside this.** They already take no new entry, so
 * freezing one would change nothing, and letting one hold a slot would mean
 * somebody with three archived accounts could not use the one they still have.
 */
export function frozenAccountIds(
  entitlement: Entitlement,
  accounts: readonly FreezableAccount[],
): ReadonlySet<string> {
  // Both halves, and not "is this the paid plan": a deployment that sells
  // nothing has no `accountLimit` at all, and the shorter spelling only
  // happens to behave because `slice(0, undefined)` keeps everything. That is
  // an accident of one built-in rather than a property of this rule.
  if (!entitlement.billing || entitlement.accountLimit === null) return new Set();
  const limit = entitlement.accountLimit;
  const at = (value: string | Date) =>
    value instanceof Date ? value.getTime() : Date.parse(value);
  // Oldest first, and the id breaks a tie: two accounts created in the same
  // millisecond must not order differently on two machines, or the browser
  // would gray out a different row than the server refuses.
  // `sort`, not `toSorted`: this file compiles against ES2022 on the server.
  const candidates = accounts
    .filter((account) => account.archivedAt === null)
    .slice()
    .sort(
      (left, right) => at(left.createdAt) - at(right.createdAt) || left.id.localeCompare(right.id),
    );
  // Nothing needs freezing while everything fits. Without this, a stored
  // choice left over from a time when there were more accounts would go on
  // freezing one after the others were archived or deleted — and the browser
  // panel that could undo it is only shown when there are more accounts than
  // places, so the account would be unusable with nothing on screen to fix it.
  if (candidates.length <= limit) return new Set();
  const keeping = candidates.filter((account) => account.active).slice(0, limit);
  const kept = new Set(keeping.map((account) => account.id));
  return new Set(
    candidates.filter((account) => !kept.has(account.id)).map((account) => account.id),
  );
}

/**
 * Whether the one-time choice is still to be made.
 *
 * More accounts marked active than the plan keeps means the stored column
 * cannot be an answer to the question being asked now, so the question is open.
 * Two states produce it and both deserve a fresh choice:
 *
 * - **A downgrade.** The column defaults to true and nothing writes it on the
 *   way down, so every live account arrives marked active.
 * - **A spell on the paid plan.** Accounts opened while the limit was lifted
 *   are active beside a choice made before it, and that choice was made about
 *   a smaller ledger. Reading it as settled would freeze an account somebody
 *   opened and never chose about, with no way back but archiving one they are
 *   using.
 *
 * Once chosen, the count is at or under the limit — every write path holds it
 * there — so this stays false until the limit lapses again. Archiving one of
 * the accounts in use puts the count *below* the limit rather than above it,
 * which is a free place and not a fresh choice.
 *
 * Takes the live accounts and the limit rather than an `Entitlement`, because
 * the browser has the limit already and has no `createdAt` to build a
 * `FreezableAccount` from. `active` is optional for the same reason it is
 * optional on the wire: a 0.1.x server sends no such field, and the column it
 * stands for defaults to true.
 */
export function activeChoicePending(
  limit: number | null,
  liveAccounts: readonly { readonly active?: boolean }[],
): boolean {
  if (limit === null) return false;
  return liveAccounts.filter((account) => account.active !== false).length > limit;
}

/**
 * What the paid plan ending would freeze, and whether it would leave a choice.
 *
 * The plan tab is the one screen that can say this *before* the press, and it
 * takes the entitlement that would be in force **afterward** rather than the
 * one in force now — which is the free plan in every case but one: an
 * operator's grant that is still running once the plan has ended keeps the
 * limit off, and then there is no answer to give rather than a zero. A grant
 * that has expired by then is no longer an answer either, and reading
 * "override present" instead of resolving it hid the real count behind one.
 *
 * So the ending entitlement is `resolveEntitlement` again, and never a bare
 * `MAX_FREE_ACCOUNTS`. What it is asked differs from the live question in
 * exactly two ways, and both of them were wrong for a while:
 *
 * - **`endsAt`, not now.** A cancellation takes effect at the end of the paid
 *   period, so that is the moment every expiry has to be judged against. A
 *   grant running two more days beside a period running a month resolves to
 *   `plus` today and to nothing on the day it matters; judged at `now` this
 *   answered null and the tab said nothing at all about the accounts that
 *   really were going to freeze. The same moment settles a remaining
 *   subscription's `past_due` grace, which can likewise run out in between.
 * - **The subscriptions that would remain**, not none at all. Dropping every
 *   row answers "what if this person had no subscription", which is a
 *   different question wherever two are live — `resolveEntitlement` handles
 *   several on purpose — and it told somebody canceling one of two that two
 *   accounts would freeze when the other one keeps the plan open.
 *
 * Both halves of the question live in one function because they are one
 * question, and the page must not answer either half itself: the shared rule
 * keeps the accounts already marked in use, so "live minus the limit" is the
 * wrong number wherever somebody has chosen — the page had it, and said "you
 * choose which 3" to people with nothing left to choose.
 *
 * Named for the plan it lands on, as the wire fields are, because the grant is
 * the exception and a null is what it produces.
 */
export function freezeOnPlanEnd(input: {
  readonly billingEnabled: boolean;
  readonly override?: { readonly plan: Plan; readonly expiresAt: Date | null } | undefined;
  /** Every subscription except the one ending, which the caller removes. */
  readonly subscriptions?: readonly {
    readonly status: string;
    readonly pastDueSince: Date | null;
  }[];
  /** When the plan would end, which is never earlier than now. */
  readonly endsAt: Date;
  readonly accounts: readonly FreezableAccount[];
}): {
  readonly accountsFrozenOnFree: number | null;
  readonly activeChoicePendingOnFree: boolean;
} {
  const ending = resolveEntitlement({
    billingEnabled: input.billingEnabled,
    override: input.override,
    subscriptions: input.subscriptions,
    now: input.endsAt,
  });
  const limit = ending.billing ? ending.accountLimit : null;
  if (limit === null) return { accountsFrozenOnFree: null, activeChoicePendingOnFree: false };
  const live = input.accounts.filter((account) => account.archivedAt === null);
  return {
    // Only live accounts are ever frozen, so the set's size is the count.
    accountsFrozenOnFree: frozenAccountIds(ending, input.accounts).size,
    activeChoicePendingOnFree: activeChoicePending(limit, live),
  };
}

/**
 * Whether a person may make this the set of accounts they keep usable.
 *
 * The rule is not "pick any three whenever you like". Choosing happens **once**
 * — when a plan starts limiting how many accounts may be active — and after
 * that the only move is to fill a place that has opened up. An account that is
 * active stays active until it is deleted or archived; nothing lets somebody
 * park one to make room for another, because that is the same as having them
 * all and the limit would mean nothing.
 *
 * **Nobody has chosen while more live accounts are marked active than the plan
 * keeps** — `activeChoicePending`, which is what a downgrade leaves behind and
 * what a spell on the paid plan leaves behind too. So that call may name any
 * set within the limit, and every call after it may only add.
 *
 * **And there is no choice at all while nothing can be frozen**: on a plan with
 * no limit, and while the live accounts fit within the one there is. Those are
 * the states in which the Accounts page shows no chooser, and accepting a set
 * in them was a capability only an agent had. It was worse than redundant: a
 * choice written on the paid plan bound silently at the next downgrade, so the
 * free first choice that downgrade is owed never came. A request naming exactly
 * the accounts already marked active is let through, because it changes
 * nothing, and a retry of a call that was accepted a moment ago must not come
 * back as a refusal.
 *
 * `reason` is for the transport, which tells an agent something different for
 * each: "nothing to choose" wants it to stop calling, the other two want a
 * different list.
 */
export function activeAccountChange(input: {
  readonly entitlement: Entitlement;
  readonly accounts: readonly FreezableAccount[];
  readonly wanted: ReadonlySet<string>;
}):
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "nothing-frozen" | "over-limit" | "swap";
      readonly message: string;
    } {
  const { entitlement, accounts, wanted } = input;
  const live = accounts.filter((account) => account.archivedAt === null);
  const limit = entitlement.billing ? entitlement.accountLimit : null;
  if (limit === null || live.length <= limit) {
    const stored = live.filter((account) => account.active);
    if (stored.length === wanted.size && stored.every((account) => wanted.has(account.id))) {
      return { ok: true };
    }
    return {
      ok: false,
      reason: "nothing-frozen",
      message:
        limit === null
          ? "Nothing is frozen while no plan limits how many accounts may be active, so there is no choice to make."
          : `A free plan keeps ${limit} accounts active, and this ledger has ${live.length}, so nothing is frozen and there is no choice to make.`,
    };
  }
  if (wanted.size > limit) {
    return {
      ok: false,
      reason: "over-limit",
      message: `A free plan keeps ${limit} accounts active, and this names ${wanted.size}.`,
    };
  }
  // The one-time choice. Until it is made the ordering is standing in for it,
  // and standing in is not the same as having been chosen.
  if (activeChoicePending(limit, live)) return { ok: true };

  const frozen = frozenAccountIds(entitlement, accounts);
  const losing = live.filter((account) => !frozen.has(account.id) && !wanted.has(account.id));
  if (losing.length) {
    return {
      ok: false,
      reason: "swap",
      message:
        "An account that is active stays active. You can bring a frozen one back when a place " +
        "opens up — by deleting or archiving one you are using — but you cannot swap one for " +
        "another.",
    };
  }
  return { ok: true };
}

/**
 * Which live accounts to mark active again, because every one of them fits.
 *
 * `active` has to go on describing which accounts are in use, and while the
 * live accounts number no more than the free plan keeps, all of them are: that
 * is where `frozenAccountIds` stops reading the column at all. A column left
 * saying false there went stale, and stayed stale until it did damage.
 * Somebody who chose three of five and archived two had the other two back in
 * use while the column still said they were not; a paid spell that opened one
 * more then lapsed with two marked active against a limit of three, so the
 * choice stayed closed and the two accounts they had been using for months
 * were the ones frozen.
 *
 * The free plan's number, never the entitlement's limit. That limit is null on
 * the paid plan and wherever nothing is sold, which are exactly the stretches in
 * which the stale state built up — archiving down to three while subscribed
 * reached the same dead end. And nothing is rewritten while the live accounts
 * are over it: a spell that opened nothing must leave the earlier choice
 * standing, or every round trip through the paid plan would invite a swap.
 *
 * Takes every account rather than the live ones, and filters, so the server
 * can hand it the rows it already read.
 */
export function accountsToMarkActive(accounts: readonly FreezableAccount[]): string[] {
  const live = accounts.filter((account) => account.archivedAt === null);
  if (live.length > MAX_FREE_ACCOUNTS) return [];
  return live.filter((account) => !account.active).map((account) => account.id);
}

/**
 * Whether an archived account may come back, and the sentence if not.
 *
 * Coming back out of the archive needs a free place, the same as opening an
 * account would, so this is `accountAllowance` with one more sentence on the
 * end. The sentence lives here rather than in the service because the Accounts
 * page puts it beside a disabled Restore, and `docs/standards/code/errors.md` 4
 * asks for the one the refusal would give.
 */
export function restoreAllowance(
  entitlement: Entitlement,
  current: number,
): ReturnType<typeof accountAllowance> {
  const allowance = accountAllowance(entitlement, current);
  if (allowance.ok) return allowance;
  return {
    ...allowance,
    message: `${allowance.message} Bringing this one back needs one of those places.`,
  };
}

/**
 * Why an archived account cannot be deleted, said once for the server that
 * refuses it and the menu item that is gray because of it. Two copies of one
 * refusal is how a browser and its server end up disagreeing about the move;
 * this one said "Unarchive", a button nowhere in the product.
 */
export const ARCHIVED_ACCOUNT_DELETE_REFUSAL =
  "An archived account cannot be deleted. Restore it first.";

/**
 * Why an account cannot be deleted, and what to do instead.
 *
 * "In use" alone sent somebody looking through an account with no entries on
 * it, when what named it was a template. So the sentence counts what does. The
 * way out differs with what that is: entries stay in the books for good and
 * leave only the archive, while a template can be pointed somewhere else. And
 * a waiting row stops an archive too, so it is never offered over one.
 *
 * Here rather than in the service so that its cases can be tested without a
 * database.
 */
export function accountInUseRefusal(used: {
  readonly transactionCount: number;
  readonly stagedTransactionCount: number;
  readonly postingCount: number;
  readonly recurrenceCount: number;
  readonly templateCount: number;
}): string {
  const counted = (count: number, one: string, many: string) =>
    count ? [`${count} ${count === 1 ? one : many}`] : [];
  const changeable = used.stagedTransactionCount + used.recurrenceCount + used.templateCount;
  const parts = [
    ...counted(used.transactionCount, "transaction", "transactions"),
    // An entry moved to another account leaves the postings that corrected it
    // behind, so history can be all there is and no transaction names it.
    ...(used.postingCount && !used.transactionCount
      ? ["the history of transactions that have moved to another account"]
      : []),
    ...counted(used.stagedTransactionCount, "staged row", "staged rows"),
    ...counted(used.recurrenceCount, "recurring transaction", "recurring transactions"),
    ...counted(used.templateCount, "template", "templates"),
  ];
  const kept = used.transactionCount > 0 || used.postingCount > 0;
  const waiting = used.stagedTransactionCount > 0;
  const those = changeable === 1 ? "that" : "those";
  return `This account is used by ${listed(parts)}. ${
    kept
      ? waiting
        ? "Commit or discard what is staged, then archive the account instead of deleting it."
        : "Archive it instead of deleting it."
      : waiting
        ? `Change ${those} first.`
        : `Change ${those} first, or archive the account instead of deleting it.`
  }`;
}

/**
 * How a frozen account can come back into use, which depends on whether the
 * one-time choice has been made and on whether a place is free.
 */
export type FrozenWayBack = "choose" | "place" | "full";

/**
 * Which of the three it is, from the live accounts and the limit in force.
 *
 * One sentence did for all of them and was wrong in two. Right after a
 * downgrade, and again once a place had opened, it said to archive or delete an
 * account in use, which moves that account's balance out of the totals and
 * still brings nothing back; choosing the frozen one is what works there.
 *
 * `full` wherever the accounts fit or the list has not arrived: nothing is
 * known to be open, so nothing is offered.
 */
export function frozenWayBack(
  limit: number,
  accounts: readonly {
    readonly active?: boolean;
    readonly archivedAt?: string | Date | null;
  }[] = [],
): FrozenWayBack {
  const live = accounts.filter((account) => !account.archivedAt);
  if (live.length <= limit) return "full";
  if (activeChoicePending(limit, live)) return "choose";
  return live.filter((account) => account.active !== false).length < limit ? "place" : "full";
}

/**
 * What a frozen account says when somebody tries to change it.
 *
 * One sentence, shared, because `docs/standards/code/errors.md` 4 asks that a
 * disabled control and a refusal say the same thing. It ends on what works now
 * — `frozenWayBack` — and names the page that does it.
 *
 * `name` is the account the refusal is about, and it is what closes the last
 * divergence that section named. "This account" is unanswerable on a transfer,
 * which has two sides, and above a list of entries it says nothing at all: the
 * browser had grown a prefix of its own — `` `${account.name}: ` `` — so the
 * two sides were one sentence and a longer one rather than the same sentence.
 * The server knows the name at every site that throws this, so it passes it and
 * the browser reads the result back instead of building one.
 *
 * Optional, because one caller genuinely has no account to name: the Add button
 * that is dead because *every* account is frozen is about all of them, and a
 * sentence naming one of them would be worse than the general one.
 *
 * A write over many rows can meet several, so it names each, and `leaveOut` is
 * what such a write may go ahead without.
 */
export function frozenAccountRefusal(
  limit: number,
  names: string | readonly string[] = [],
  wayBack: FrozenWayBack = "full",
  leaveOut?: FrozenLeaveOut,
) {
  // Straight quotes, not typographic ones: this string is composed on the
  // server as well as in the browser, and `src/server` and `src/shared` carry
  // no curly quotes anywhere — a refusal is JSON before it is prose.
  const named = [names].flat();
  const several = named.length > 1;
  const subject = several
    ? `${frozenNames(named)} are frozen.`
    : named.length
      ? `${frozenNames(named)} is frozen.`
      : "This account is frozen.";
  const next = {
    choose: `You have not chosen which ${limit} to keep yet. Choose them on Accounts, or upgrade.`,
    place: `A place is free, so you can bring ${several ? "one" : "it"} back into use on Accounts.`,
    full: `${several ? "One" : "It"} can take the place of an account in use once that one is archived or deleted, or you can upgrade.`,
  }[wayBack];
  return (
    `${subject} A free plan keeps ${limit} accounts active and the rest readable, ` +
    `so ${several ? "their" : "its"} entries and details cannot change. ${next}` +
    (leaveOut
      ? ` ${FROZEN_LEFT_OUT[leaveOut](several ? "them" : "it")}, and the rest can go through.`
      : "")
  );
}

export type FrozenLeaveOut = "transactions" | "payees" | "categories" | "tags";

const FROZEN_LEFT_OUT: Record<FrozenLeaveOut, (them: "it" | "them") => string> = {
  transactions: (them) => `Take the transactions on ${them} out of the selection`,
  payees: (them) => `Leave the payees used on ${them} out of the merge`,
  categories: (them) => `Leave the categories used on ${them} out of the merge`,
  tags: (them) => `Leave the tags used on ${them} out of the merge`,
};

export const frozenNames = (names: readonly string[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format([
    ...names.slice(0, 3).map((name) => `"${name}"`),
    ...(names.length > 3 ? [`${names.length - 3} more`] : []),
  ]);

/**
 * Where a billing operation got to, so an ambiguous answer is recoverable.
 *
 * `pending` is the state that earns the table: it is written *before* Stripe is
 * called, so a request that times out mid-flight leaves a row saying which key
 * was already spent. Without it a retry would mint a second key and a second
 * charge.
 */
export const billingOperationStates = ["pending", "succeeded", "failed"] as const;

/**
 * The two billing periods this product sells.
 *
 * Named rather than carrying a price id, because a price id is a deployment's
 * configuration and a request that named one would let a caller ask to be put
 * on a price this deployment does not sell. The server maps the word to the id.
 */
const billingIntervals = ["monthly", "yearly"] as const;
export type BillingInterval = (typeof billingIntervals)[number];

const billingIntervalSchema = z
  .enum(billingIntervals)
  .describe("Billing period: monthly or yearly.");

export const subscriptionPutSchema = z.object({
  interval: billingIntervalSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const cancellationPutSchema = z.object({
  cancelAtPeriodEnd: z
    .boolean()
    .describe(
      "True to stop the subscription when the paid period ends, false to keep it running. Never cancels immediately: the period has been paid for.",
    ),
  idempotencyKey: idempotencyKeySchema,
});

export const paymentSetupCreateSchema = z.object({
  idempotencyKey: idempotencyKeySchema,
});

/**
 * Telling the server that a card was saved, so it can be the one billed.
 *
 * The id is all the browser may say. Confirming a SetupIntent attaches a card
 * to the customer and nothing more, so the server reads the intent back from
 * Stripe, checks it belongs to the person asking, and pins the card itself.
 */
export const paymentSetupConfirmSchema = z.object({
  setupIntentId: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe("The id of a SetupIntent this account confirmed in the browser."),
  idempotencyKey: idempotencyKeySchema,
});

/**
 * Which interval a price id is, as far as this deployment is concerned.
 *
 * Shared because the browser needs it to say "switches to monthly on the 14th"
 * about a price it only knows by id, and the server needs it to decide whether
 * a requested switch is an upgrade or a downgrade. One function, so the two
 * cannot disagree about what somebody is on.
 */
export function intervalOfPrice(
  priceId: string | null,
  prices: { readonly monthlyPriceId: string; readonly yearlyPriceId: string },
): BillingInterval | null {
  if (priceId === prices.monthlyPriceId) return "monthly";
  if (priceId === prices.yearlyPriceId) return "yearly";
  return null;
}

/**
 * Stripe statuses that mean there is an invoice waiting to be paid.
 *
 * `incomplete` is a first payment that was never finished — Stripe holds the
 * subscription for 23 hours — `unpaid` is one whose retries have run out, and
 * `past_due` is one still being retried. All three leave an open invoice, which
 * is why all three have somewhere to go rather than being dead ends.
 */
export const owesPaymentStatuses = ["incomplete", "unpaid", "past_due"] as const;

/**
 * Stripe statuses that mean a subscription is somebody's current one.
 *
 * `canceled` and `incomplete_expired` are history: Stripe keeps the object
 * forever, so anybody who resubscribes has both.
 */
export const liveSubscriptionStatuses = [
  "active",
  "trialing",
  "past_due",
  "incomplete",
  "unpaid",
  "paused",
] as const;

/**
 * The live statuses somebody has paid for at least once.
 *
 * `liveSubscriptionStatuses` without `incomplete`, for the one question that
 * set answers wrongly: whether deleting an account cancels a paid plan. An
 * incomplete subscription has never been paid, the plan tab already calls it
 * Free, and the deletion note told somebody whose first payment never went
 * through that their paid plan would be canceled. `past_due`, `unpaid` and
 * `paused` stay, because each was paid for and each is lost for good with the
 * account — an unpaid one can still be brought back by paying what is owed, up
 * to the moment the account goes. Not a replacement for the live set: the
 * resume path, the sweep and the refusal to make a second subscription all
 * depend on `incomplete` being somebody's current one.
 */
export const paidForSubscriptionStatuses = liveSubscriptionStatuses.filter(
  (status) => status !== "incomplete",
);

/**
 * Whether the period a subscription is in has been paid for, so its end is a
 * date the plan runs to — "renews" or "ending" — rather than the end of a
 * period nobody has paid.
 *
 * Only `active` and `trialing`, the two statuses `resolveEntitlement` grants
 * the plan for. Stripe dates every period from the moment it starts, paid or
 * not: an `incomplete` subscription carries a period end a month or a year out
 * from the second it is created, and expires unpaid after 23 hours; a failed
 * renewal moves the end to the close of the period whose invoice failed. The
 * plan tab printed "renews" beside all of them, which told somebody the day
 * after a declined card that they were paid up for a year. For `past_due` the
 * date the plan runs to is `graceEndsAt`, and for the rest there is none.
 */
export function periodIsPaid(status: string): boolean {
  return entitlingStatuses.has(status);
}

/** What a request to be on a given plan means, given what somebody is on now. */
export type SubscriptionAction =
  /** No subscription at all: make one. */
  | { readonly kind: "create" }
  /** Owes money on the interval they asked for: hand back the open invoice. */
  | { readonly kind: "resume" }
  /** Never paid for one interval and now wants the other: abandon and remake. */
  | { readonly kind: "replace" }
  /** Already true. Nothing is sent to Stripe. */
  | { readonly kind: "none" }
  /** Abandon a change that was scheduled, keeping what they are on. */
  | { readonly kind: "release" }
  /** Monthly to annual, now, charging the difference. */
  | { readonly kind: "upgrade" }
  /** Anything else, at the renewal. */
  | { readonly kind: "schedule" }
  /**
   * A change of interval while a cancellation is pending: refused, with
   * `PLAN_ENDING_REFUSAL`, until **Keep my plan** turns renewal back on.
   */
  | { readonly kind: "ending" };

/**
 * What a change of interval is refused with while the plan is set to end, and
 * what the plan tab puts beside the buttons it disables for the same reason —
 * one sentence, because `docs/standards/code/errors.md` 4 asks that a disabled
 * control and the refusal it stands in for say the same thing.
 */
export const PLAN_ENDING_REFUSAL =
  "Your plan is set to end. Press Keep my plan before changing it.";

/**
 * The refusal when an operator's grant is what puts somebody on their plan.
 *
 * It names no plan, for the reason `PLAN_ENDING_REFUSAL` names none: the
 * sentence is read beside a button that already says which plan it is for, and
 * a label interpolated here would be the second place a plan is named on one
 * line. `PLAN_LABELS` therefore never reaches it.
 *
 * It says who to ask rather than only what is refused, because the person
 * cannot lift this themselves and the tab is otherwise a dead end: a grant is
 * written at a `psql` prompt and expired at one, and nothing in the product
 * reaches it. `docs/billing-operations.md` Granting a plan by hand is what
 * whoever runs the server does about it.
 */
export const PLAN_GRANTED_REFUSAL =
  "Your plan was set by whoever runs this server. Ask them to change it.";

/**
 * Whether an operator's grant is what decides somebody's plan right now.
 *
 * The browser disables every press that would spend money with it and the
 * service refuses the same presses by it, which is `errors.md` 4: one
 * predicate and one sentence, so the screen cannot offer what the server will
 * refuse. `billing` is tested first because an entitlement from a deployment
 * that sells nothing carries no `source` at all.
 *
 * An in-force grant of the *free* plan locks the tab too, and that is meant
 * rather than overlooked. A grant is the operator overriding what Stripe would
 * say, in whichever direction, and `docs/billing-operations.md` says an
 * override beats everything -- so letting somebody buy their way out of one
 * would make that sentence false in the one case it most needs to be true.
 */
export function planIsGranted(entitlement: Entitlement): boolean {
  return entitlement.billing && entitlement.source === "override";
}

/**
 * Whether a cancellation is pending at all, in either of the two spellings
 * Stripe has for it.
 *
 * One predicate because there are two facts and they are not the same one.
 * `cancelAtPeriodEnd` means "it stops on the day stored as `currentPeriodEnd`",
 * which is the only thing that date is printable as an ending for, so the
 * status line goes on asking it directly and `docs/billing-operations.md`
 * goes on sanctioning "renews" for a day further out. This asks the other
 * question, and everything that decides whether the plan may be *changed* asks
 * this one: a cancellation an operator dated past the current period leaves the
 * flag false, and read off the flag alone it did not exist. A downgrade press
 * then folded it into a schedule that replaced it, so the plan renewed forever;
 * an upgrade press charged a year's difference against a subscription Stripe
 * was about to stop.
 *
 * `cancelAt` is taken as a `Date` or as the ISO string the browser is sent, so
 * the shared rule reads the same on both sides of the wire. Both fields are
 * optional, so a caller with no reason to ask about a cancellation compiles
 * unchanged and reads as none pending — the answer the rule gave before it
 * asked.
 */
export function cancellationPending(current: {
  readonly cancelAtPeriodEnd?: boolean;
  readonly cancelAt?: Date | string | null;
}): boolean {
  return current.cancelAtPeriodEnd === true || (current.cancelAt ?? null) !== null;
}

/**
 * Which of the eight things a request to change plan actually means.
 *
 * Pure, shared, and separated from the service for the reason `AGENTS.md` gives
 * about `resolveEntrySide`: the browser previews this — which button is
 * disabled, whether the note about a scheduled switch applies, whether there is
 * a payment to finish, and whether a move to annual happens now or at the
 * renewal (`planChangeTakesEffect`) — and the server enforces it. Two copies
 * would eventually disagree, and the way that shows up is a person pressing a
 * button that says one price and being charged another. It did show up: the
 * tab promised a past-due monthly subscriber that annual "takes effect now and
 * charges the difference" from a condition of its own, and the press was a
 * `schedule` for the renewal, which is what this answers for `past_due`.
 *
 * The order of the checks is the whole of it, and four of them are load-bearing:
 *
 *  - Owing money is asked *before* anything about intervals, but only for the
 *    interval they are already on. The open invoice belongs to the stored
 *    subscription, so handing it back for a different interval charges the price
 *    nobody pressed.
 *  - A first payment that never completed (`incomplete`) and a different
 *    interval is `replace`, never a change: Stripe gives one person one
 *    subscription, and changing the price on one that was never paid leaves the
 *    old invoice outstanding. An `unpaid` one asking for the other interval is
 *    a `schedule`: it has been paid before, and the switch waits for the
 *    renewal like any other.
 *  - A change that is already scheduled is `none`. Stripe gives a subscription
 *    exactly one schedule, so asking again would be refused rather than being
 *    the no-op a second press means it as. `none` catches only a repeat of a
 *    change it can name: any other schedule — a switch on a price this
 *    deployment no longer sells, or one made in the Stripe dashboard — is
 *    released by `setSubscription` before it creates the new one, because
 *    Stripe would refuse a second schedule rather than replace the first.
 *  - A change of interval while a cancellation is pending is `ending`, asked
 *    after everything that keeps the plan as it is and before anything that
 *    moves it. Each of the two moves did something nobody was shown: a
 *    schedule to monthly carries the cancellation into its phases and then
 *    replaces it, so the plan quietly renewed forever at the monthly price; an
 *    upgrade keeps the cancellation and charged the difference for a year set
 *    to end. Turning renewal back on is consent the renewal terms are shown
 *    for, beside **Keep my plan**, so it is that button's to give and never a
 *    side effect of another. Paying what is owed, a repeat of the plan they
 *    are on and letting a scheduled switch go all come first, and still work.
 *
 * Which cancellation counts is `cancellationPending`, not the flag: both
 * spellings are one, and the flag alone said no to a day past the period end.
 * Both fields are optional there, so a caller that has no reason to ask about
 * a cancellation compiles unchanged and reads as none pending, which is the
 * answer the rule gave before it asked.
 */
export function subscriptionAction(input: {
  readonly current: {
    readonly status: string;
    readonly interval: BillingInterval | null;
    readonly scheduled: BillingInterval | null;
    readonly cancelAtPeriodEnd?: boolean;
    readonly cancelAt?: Date | string | null;
  } | null;
  readonly requested: BillingInterval;
}): SubscriptionAction {
  const { current, requested } = input;
  if (!current) return { kind: "create" };

  const owes = (owesPaymentStatuses as readonly string[]).includes(current.status);
  if (owes && current.interval === requested) return { kind: "resume" };
  if (current.status === "incomplete") return { kind: "replace" };

  if (current.interval === requested) {
    return current.scheduled === null ? { kind: "none" } : { kind: "release" };
  }
  if (current.scheduled === requested) return { kind: "none" };
  if (cancellationPending(current)) return { kind: "ending" };

  // Only from a known monthly that is paid up. Two conditions, and each is
  // there for its own reason.
  //
  // A subscription on a price this deployment has stopped selling reads as
  // neither interval, and charging that person now — moving the renewal date
  // they have been billed against — is not a thing to do off a value that means
  // "I do not recognize this".
  //
  // And one that owes money already has an unpaid invoice. The upgrade path
  // bills the difference on the spot, so taking it here charges a card that is
  // failing a second time, on top of the charge it is already failing. Waiting
  // for the renewal costs the person nothing and lets them settle what is owed
  // first.
  if (current.interval === "monthly" && requested === "yearly" && !owes) {
    return { kind: "upgrade" };
  }
  return { kind: "schedule" };
}

/**
 * When the change a plan button would make takes effect, for the sentence
 * beside it: `now`, `renewal`, or null where the press changes no interval.
 *
 * Read off `subscriptionAction` rather than off the statuses, which is the
 * rule the plan tab broke by writing its own: it said "takes effect now and
 * charges the difference" whenever nothing was owed by its own reckoning, and
 * its reckoning left out `past_due`, where the press schedules the switch for
 * the renewal instead of charging a failing card twice. `create` and
 * `replace` start a subscription that begins once it is paid, which is now as
 * far as the sentence goes. `resume` pays what is owed on the plan already
 * running, `none` and `release` keep it as it is, and `ending` is refused.
 */
export function planChangeTakesEffect(action: SubscriptionAction): "now" | "renewal" | null {
  switch (action.kind) {
    case "create":
    case "replace":
    case "upgrade":
      return "now";
    case "schedule":
      return "renewal";
    case "resume":
    case "none":
    case "release":
    case "ending":
      return null;
  }
}

/**
 * What became of the invoice a replacement card was asked to pay, as the
 * confirmation reports it.
 *
 * `none` is nothing owed. `paid` is paid with the new card. `declined` is the
 * card refused — with Stripe's own sentence beside it where Stripe gave one —
 * or the payment failing for any other reason, because the one answer that
 * would be false is "nothing was owed". `needs_authentication` is a bank that
 * wants 3-D Secure, which a payment made with nobody on the page cannot give;
 * Stripe does not retry that one by itself, and **Pay now** confirms it with
 * the person present. A boolean said `false` for both "nothing owed" and
 * "declined", so a page that read it still could not tell a declined card
 * from a card replaced with nothing to pay.
 */
const owedInvoiceOutcomes = ["none", "paid", "declined", "needs_authentication"] as const;
export type OwedInvoiceOutcome = (typeof owedInvoiceOutcomes)[number];

/**
 * What the press that changed the interval on the spot actually raised, as the
 * confirmation reports it.
 *
 * Shaped after `owedInvoiceOutcomes` above and for the same reason one step
 * along: the page was writing "the difference was charged to your payment
 * method" from the button that was pressed, never from anything Stripe did.
 * Anchoring the billing cycle on now does bill on the spot in the ordinary case, so
 * the sentence was true until it was not — a subscription carrying a `cancel_at`
 * has its new term capped at the cancellation, so Stripe raises no invoice at
 * all and parks the proration as uninvoiced items for later. The person was
 * told money had left their account when none had.
 *
 * `paid` is an invoice the update raised and collected. `owed` is one it raised
 * and left to be confirmed. `none` is nothing raised — and also an invoice
 * nobody can pay (`void`, `uncollectible`), which says the same thing to the
 * person and must not send the page to mount a form for it. Deliberately not
 * the same four values as `owedInvoiceOutcomes`: a declined card there is a
 * card the person just chose, and here the charge that is left open is handed
 * back as a client secret to confirm rather than reported as a refusal.
 */
const planChangeInvoices = ["none", "paid", "owed"] as const;
export type PlanChangeInvoice = (typeof planChangeInvoices)[number];

/**
 * The two counter-accounts the other half of a deposit or a withdrawal can land
 * on, which is the answer `resolveEntrySide` gives.
 *
 * A tuple rather than the inline union `EntrySide` used to spell, because a
 * Simple Balance file records which of the two an entry's postings actually hit
 * (`postedAs`), and a second spelling of the pair in the file's schema would be
 * the same set written twice: a third counter-side added to one and not the
 * other would typecheck and then refuse every file that used it.
 *
 * Down here rather than beside `resolveEntrySide` so that adding it moved none
 * of the lines the guides cite in this file.
 */
export const counterKinds = ["income", "expense"] as const;
export type CounterKind = (typeof counterKinds)[number];

/**
 * A person's regional settings and theme, as a write states them whole.
 *
 * In `src/shared` rather than beside the service that stores them, because a
 * Simple Balance file carries them and the browser checks a file before
 * anything is sent: a timezone the import page accepted and the server then
 * refused would be the preview showing something the server refuses, which
 * `AGENTS.md` rules out by making the two one function. The service imports it
 * from here, so `set_preferences` publishes exactly the schema it did.
 *
 * The timezone is checked by asking `Intl` to use it, which is the same
 * question every date this product works out asks later. A name `Intl` does
 * not know would be stored and then fail on the first "what day is it" anybody
 * asked.
 */
export const preferencesSchema = z.object({
  timezone: z
    .string()
    // `abort`, so a blank or overlong one is told the one thing wrong with it
    // rather than that and "not recognized" after it.
    .min(1, { ...enter("a timezone"), abort: true })
    .max(100, { ...atMost("A timezone", 100), abort: true })
    .refine((value) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }, "Timezone is not recognized")
    .describe(
      "An IANA timezone name such as America/New_York. It decides what today means everywhere a date is worked out: which day an open-ended range stops at, and which day an entry dated today lands on.",
    ),
  defaultCurrency: currencyCodeSchema.describe(
    "The currency a new account and a new entry start in. It is a default and nothing else: it changes no figure already recorded, and the person may change it whenever they like.",
  ),
  theme: z
    .enum(themes)
    .describe(
      "system, light or dark. `system` follows the person's own machine and is the only one that keeps following it when they change it. Set it only when asked to: it is what their screen looks like and you cannot see it.",
    ),
  // Optional, unlike the rest, because a Simple Balance file is read with this
  // schema and one written before 0.2.3 says nothing of it.
  suggestCategories: z
    .boolean()
    .optional()
    .describe(
      "Whether a waiting row with no category is offered the one its payee was last filed under. On until turned off.",
    ),
});

/**
 * What an import batch was read from: a CSV, a Simple Balance file, or a bank's
 * own statement file (`src/shared/statement-file.ts`).
 *
 * A batch records the file it came from, and three of its columns — the
 * delimiter, the column mapping and the hash — say what a CSV was. A batch of
 * rows staged from a Simple Balance file has no delimiter and no mapping, so
 * without this a reader of the batch would take an empty mapping for a CSV
 * nobody mapped. Every batch before the ledger-file import is a CSV, which is
 * what the column's default says on a ledger that already has some.
 *
 * Down here, like the two blocks above, so that adding it moved none of the
 * lines the guides cite in this file.
 */
export const importBatchKinds = ["csv", "ledger_file", "statement"] as const;
export type ImportBatchKind = (typeof importBatchKinds)[number];

/**
 * What a later posting did to what an entry, an opening or a closing had
 * already put on an account. A posting with none of these is the first one.
 *
 * Beside `origin` and never in it: every value `origin` has is one a client
 * already reads, and a fourth would reach a program that knows three.
 */
export const postingAdjustments = ["correction", "reversal", "restore"] as const;
export type PostingAdjustment = (typeof postingAdjustments)[number];

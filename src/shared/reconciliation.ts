import { z } from "zod";
import { ADJUSTMENT_LABEL } from "./adjustment.js";
import { subtractDecimalText, sumDecimalText } from "./amounts.js";
import {
  type accountDatesSchema,
  decimalStringSchema,
  expectedVersionSchema,
  idempotencyKeySchema,
  isoDateSchema,
  MAX_BULK_SELECTION_ENTRIES,
  liabilityAccountTypes,
  type PaginatedPage,
  partWentTo,
  queryBooleanSchema,
  type TransactionDraft,
  transactionTypes,
  type UserAccountType,
  uuid,
  withoutSign,
} from "./domain.js";
import type { LedgerFigures } from "./ledger-file-import.js";
import { listed } from "./names.js";

/**
 * Agreeing an account with what a bank says it held, and setting a balance with
 * no statement at all.
 *
 * Shared because the form says what a change will do to an agreed balance
 * before it is saved, and the server says it again in its answer.
 */

/**
 * `statement`: entries were ticked against a statement. `stated`: somebody said
 * what the account held, and the books were made to agree.
 */
export const reconciliationKinds = ["statement", "stated"] as const;
export type ReconciliationKind = (typeof reconciliationKinds)[number];

/** How far past a statement's date its entries are still offered, since a bank and a person date the same money a few days apart. */
export const DAYS_AFTER_STATEMENT = 5;

/** The most entries one request ticks by name, which is what one transaction writes. */
export const MAX_TICKED_ENTRIES = 500;

export const ADJUSTMENT_PAYEE = ADJUSTMENT_LABEL;

export const TICKS_CHANGED =
  "What was ticked on an earlier statement has changed since this was finished. Those entries are in your books, so an adjustment would count them twice. Finish that reconciliation again, or reopen this one and tick what is no longer ticked.";

// ---------------------------------------------------------------------------
// What a request says.
// ---------------------------------------------------------------------------

const statementDate = isoDateSchema.describe(
  "The day the statement is up to, never later than today. A new reconciliation is dated after the account's last finished one.",
);
const statementBalance = decimalStringSchema.describe(
  "What the statement says the account held at the end of that day, in the account's currency. Money owed is negative, so a card with 500 owed on it is -500.",
);

export const reconciliationStartSchema = z.object({ statementDate, statementBalance }).strict();

export const reconciliationUpdateSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    statementDate: statementDate.optional(),
    statementBalance: statementBalance.optional(),
  })
  .strict()
  .refine(
    (input) => input.statementDate !== undefined || input.statementBalance !== undefined,
    "Send a statement date, a statement balance, or both",
  );

export const reconciliationTicksSchema = z
  .object({
    ticked: z.boolean().describe("True to tick the entries, false to take the ticks off."),
    transactionIds: z
      .array(uuid())
      .min(1)
      .max(MAX_TICKED_ENTRIES, `At most ${MAX_TICKED_ENTRIES} entries at a time`)
      .optional()
      .describe("The entries, by id. Leave it out and send `all` for every one."),
    all: z
      .literal(true)
      .optional()
      .describe(
        `Every entry on the account up to the statement date that no other reconciliation has ticked, oldest first and at most ${MAX_BULK_SELECTION_ENTRIES.toLocaleString("en-US")} in one request. Send it again while any are left. Entries dated after the statement are left alone when ticking. Not with transactionIds.`,
      ),
  })
  .strict()
  .refine(
    (input) => (input.transactionIds === undefined) !== (input.all === undefined),
    "Send either transactionIds or all, and not both",
  );

export const reconciliationFinishSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    difference: decimalStringSchema.describe(
      "The difference you last read, which has to be the one there is now. It is refused if an entry has changed since, so nothing is posted for an amount nobody saw.",
    ),
    adjust: z
      .boolean()
      .default(false)
      .describe(
        "True to record an adjusting entry for the difference, dated the statement date. Without it a reconciliation finishes only at a difference of 0. Say what is still unexplained and ask the person before sending true.",
      ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const reconciliationAlignSchema = z
  .object({
    expectedVersion: expectedVersionSchema,
    difference: decimalStringSchema.describe(
      "How far out the record is, as you last read it. It is refused if that has changed since.",
    ),
  })
  .strict();

export const statedBalanceSchema = z
  .object({
    balance: decimalStringSchema.describe(
      "What the account holds, in its own currency. Money owed is negative, so a loan with 9000 left on it is -9000.",
    ),
    date: isoDateSchema
      .optional()
      .describe(
        "The day it held that, at the end of the day. Today when left out, and never later.",
      ),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

const pageQuery = (rows: number) => ({
  page: z.coerce
    .number()
    .int()
    .min(1)
    .max(1_000_000)
    .default(1)
    .describe("1-based page number. `totalPages` says how many there are."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .default(rows)
    .describe(`Rows per page, 1 to 200. Defaults to ${rows}.`),
});

export const reconciliationListQuerySchema = z.object(pageQuery(50));

const queryFlag = () => queryBooleanSchema.unwrap().optional();

export const reconciliationEntriesQuerySchema = z.object({
  ticked: queryFlag().describe("Only the ones that are ticked, or only the ones that are not."),
  inFile: queryFlag().describe(
    "Only the ones a file imported for this account has a line for, or with false only the ones that are in the books and not on any file that covers their day.",
  ),
  ...pageQuery(100),
});

// ---------------------------------------------------------------------------
// What comes back.
// ---------------------------------------------------------------------------

const money = z
  .string()
  .describe("An exact decimal string in the account's currency. Negative is money owed.");
const day = isoDateSchema;

export const agreedBalanceSchema = z.object({ date: day, balance: money });
export type AgreedBalance = z.infer<typeof agreedBalanceSchema>;

export const reconciliationSchema = z.object({
  id: uuid(),
  accountId: uuid(),
  kind: z
    .enum(reconciliationKinds)
    .describe(
      "statement was checked entry by entry against what a bank sent. stated is a balance somebody set with no statement.",
    ),
  statementDate: day,
  statementBalance: money,
  finishedAt: z.string().nullable().describe("When it was finished, or null while it is open."),
  adjustmentId: uuid()
    .nullable()
    .describe(
      "The adjusting entry recorded when it was finished, or null. It is an ordinary transaction.",
    ),
  bookBalance: money.describe(
    "What the books hold for it now: on a statement, the opening balance and every ticked entry; on a stated balance, everything on the account up to that day.",
  ),
  difference: money.describe(
    "The statement balance less what the books hold, worked out now. On a finished one anything but 0 means entries have changed since.",
  ),
  version: z
    .number()
    .int()
    .positive()
    .describe(
      "Send this back as `expectedVersion` on the next write to it; a stale one is refused rather than applied. Ticking does not change it.",
    ),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Reconciliation = z.infer<typeof reconciliationSchema>;

const effectSchema = z.object({ date: day, amount: money });

export const reconciliationChangeSchema = z.object({
  transactionId: uuid()
    .nullable()
    .describe("The entry that changed, or null for the account's opening balance."),
  payee: z.string().nullable(),
  was: effectSchema
    .nullable()
    .describe("What it did to the account when this was finished, or null if it was not there."),
  is: effectSchema
    .nullable()
    .describe("What it does now, or null if it has been deleted or moved to another account."),
});
export type ReconciliationChange = z.infer<typeof reconciliationChangeSchema>;

export const fileRowSchema = z.object({
  id: uuid(),
  date: day.nullable(),
  payee: z.string().nullable(),
  amount: money.nullable(),
  type: z.enum(transactionTypes).nullable(),
});

const fileRowsSchema = z.object({
  count: z.number().int().nonnegative().describe("How many there are. `rows` lists the first 50."),
  rows: z.array(fileRowSchema),
});

export const reconciliationDetailSchema = reconciliationSchema.extend({
  accountName: z.string(),
  accountType: z.string(),
  currency: z.string(),
  counts: z.object({
    ticked: z.number().int().nonnegative(),
    unticked: z
      .number()
      .int()
      .nonnegative()
      .describe("Entries dated on or before the statement date that are not ticked."),
    notInFile: z
      .number()
      .int()
      .nonnegative()
      .describe(
        "Entries up to the statement date, ticked or not, that no file imported for this account has a line for although one covers their day: in the books and not on the statement. A month between two files that neither covers is not known about, and is not counted.",
      ),
  }),
  imported: z
    .object({ from: day.nullable(), through: day.nullable() })
    .nullable()
    .describe(
      "The days the files imported for this account cover, or null where none ever was, so what a bank's file holds and the books do not cannot be known. An OFX, QFX or camt.053 says which days it is for. Any other covers its lines, and on to the balance it gives where that is within a month of the last.",
    ),
  waiting: fileRowsSchema.describe(
    "Rows of the queue on this account, from a file or not, dated on or before the statement date: what is on the statement may be among them and not in the books yet.",
  ),
  thrownOut: fileRowsSchema.describe(
    "Rows a file brought that this account has nothing for now: deleted from the queue, or committed and since deleted or moved to another account. One that another import still has here is not listed, and neither is anything from a file with nothing left on this account, which was imported to the wrong one.",
  ),
  changes: z
    .object({
      count: z.number().int().nonnegative(),
      rows: z.array(reconciliationChangeSchema),
      fromTicks: money.describe(
        "How much of the change came from no entry, but from ticks taken off or put on an earlier statement since: one that was reopened, and perhaps discarded. With anything but 0 here `align_reconciliation` is refused, because an adjustment would count those entries twice. Finish that one again, or reopen this one and tick them.",
      ),
    })
    .describe("What has changed since it was finished. `rows` lists the first 50."),
});
export type ReconciliationDetail = z.infer<typeof reconciliationDetailSchema>;

export const statementOfferSchema = z.object({
  balance: money,
  date: day.describe("The day the file gives for the balance."),
  entriesThrough: day
    .nullable()
    .describe(
      "The last day the file has an entry for. Where the balance is dated later, it is what the account held when the file was made.",
    ),
  fileName: z.string(),
});
export type StatementOffer = z.infer<typeof statementOfferSchema>;

export type ReconciliationList = PaginatedPage<Reconciliation> & { offer: StatementOffer | null };

export const reconciliationEntrySchema = z.object({
  transactionId: uuid(),
  date: day,
  type: z.enum(transactionTypes),
  payee: z.string(),
  description: z.string().nullable(),
  amount: money.describe("What the entry does to this account: negative is money out."),
  ticked: z.boolean(),
  afterStatement: z
    .boolean()
    .describe(
      "Dated after the statement. Tick it only if the statement shows it: a bank may date the same money earlier.",
    ),
  adjustment: z
    .boolean()
    .describe("An adjusting entry that counts as neither income nor spending."),
  inFile: z
    .boolean()
    .nullable()
    .describe(
      "Whether a file imported for this account has a line for it. Null where that cannot be known: no file covers its day, or it is an adjusting entry, which no bank has heard of.",
    ),
});
export type ReconciliationEntry = z.infer<typeof reconciliationEntrySchema>;

// ---------------------------------------------------------------------------
// What a change does to a balance somebody has agreed.
// ---------------------------------------------------------------------------

export type Movement = {
  accountId: string;
  date: string;
  amount: string;
  /** What a part of a split did, on an account that is not the entry's own. */
  part?: true;
};

/**
 * What a draft does to the accounts somebody owns, for a form that has not sent
 * it yet: the one it is on, a transfer's two, and each that a part of its split
 * is in. An account two parts are in has a movement for each.
 */
export function movementsOf(draft: TransactionDraft): Movement[] {
  const { date } = draft;
  const parts = (draft.legs ?? []).flatMap(({ accountId, amount }): Movement[] => {
    if (!accountId) return [];
    const plain = withoutSign(amount);
    return [
      { accountId, date, amount: partWentTo(draft.type, amount) ? plain : `-${plain}`, part: true },
    ];
  });
  const out = (accountId: string, amount: string) => ({
    accountId,
    date,
    amount: subtractDecimalText("0", amount),
  });
  if (draft.type === "deposit")
    return [{ accountId: draft.toAccountId, date, amount: draft.amount }, ...parts];
  if (draft.type === "withdrawal") return [out(draft.fromAccountId, draft.amount), ...parts];
  return [
    out(draft.fromAccountId, draft.sourceAmount),
    {
      accountId: draft.toAccountId,
      date,
      amount: draft.destinationAmount ?? draft.sourceAmount,
    },
  ];
}

export type AgreedAccount = {
  id: string;
  name: string;
  type: string;
  currency: string;
  reconciledTo?: AgreedBalance | null;
  balanceSetTo?: AgreedBalance | null;
};

/** Both, the one checked line by line first: a warning speaks of one balance on an account. */
const agreedOn = (account: AgreedAccount) =>
  [
    ["statement", account.reconciledTo],
    ["stated", account.balanceSetTo],
  ] as const;

/**
 * What going from one set of movements to another changes about a balance
 * somebody agreed, an account at a time.
 *
 * Asked of what the account held at the end of that day and of nothing else, so
 * a new category, note, payee or tag never says anything, and neither does a
 * date moved from one day before it to another.
 */
export function agreedBalanceChanges<Account extends AgreedAccount>(
  accounts: readonly Account[],
  before: readonly Movement[],
  after: readonly Movement[],
): { account: Account; kind: ReconciliationKind; agreed: AgreedBalance; change: string }[] {
  const heldAt = (movements: readonly Movement[], accountId: string, date: string) =>
    sumDecimalText(
      movements.flatMap((one) =>
        one.accountId === accountId && one.date <= date ? [one.amount] : [],
      ),
    );
  return accounts.flatMap((account) => {
    for (const [kind, agreed] of agreedOn(account)) {
      if (!agreed) continue;
      const change = subtractDecimalText(
        heldAt(after, account.id, agreed.date),
        heldAt(before, account.id, agreed.date),
      );
      if (change !== "0") return [{ account, kind, agreed, change }];
    }
    return [];
  });
}

const isLiability = (type: string) => liabilityAccountTypes.has(type as UserAccountType);
const unsigned = (amount: string) => amount.replace(/^-/, "");

export function agreedInWords(
  account: Pick<AgreedAccount, "type" | "currency">,
  balance: string,
  figures: LedgerFigures,
): string {
  if (!isLiability(account.type)) return figures.money(balance, account.currency);
  const amount = figures.money(unsigned(balance), account.currency);
  return balance.startsWith("-") || balance === "0" ? `${amount} owed` : `${amount} in credit`;
}

const agreedTo = ({ account, kind, agreed }: AgreedAmong<AgreedAccount>, figures: LedgerFigures) =>
  `${kind === "statement" ? "You reconciled" : "You set the balance of"} ${account.name} to ${agreedInWords(account, agreed.balance, figures)} on ${figures.date(agreed.date)}`;

export function agreedBalanceSentence(
  changed: ReturnType<typeof agreedBalanceChanges>[number],
  figures: LedgerFigures,
): string {
  const { account, change } = changed;
  const amount = figures.money(unsigned(change), account.currency);
  const owed = isLiability(account.type);
  const more = change.startsWith("-") === owed;
  const what = owed ? "what was owed then" : "what it held then";
  return `${agreedTo(changed, figures)}. This ${more ? `adds ${amount} to` : `takes ${amount} off`} ${what}.`;
}

export type AccountDates = z.infer<typeof accountDatesSchema>;

export function accountDatesIn(drafts: readonly TransactionDraft[]): AccountDates[] {
  const spans = new Map<string, AccountDates>();
  for (const { accountId, date, part } of drafts.flatMap(movementsOf)) {
    const key = part ? `${accountId} part` : accountId;
    const span = spans.get(key) ?? {
      accountId,
      earliest: date,
      latest: date,
      ...(part ? { part } : {}),
    };
    if (date < span.earliest) span.earliest = date;
    if (date > span.latest) span.latest = date;
    spans.set(key, span);
  }
  return [...spans.values()];
}

type AgreedAmong<Account> = Pick<
  ReturnType<typeof agreedBalanceChanges<Account & AgreedAccount>>[number],
  "account" | "kind" | "agreed"
>;

/**
 * Which agreed balances a mass edit reaches, or with no patch a mass delete or
 * entries that are all new.
 *
 * Asked of the days and not of the rows, because a selection may be ten
 * thousand the page has never loaded. So it can name a balance that comes out
 * the same in the end, where two entries cancel, and never misses one.
 */
export function agreedBalancesAmong<Account extends AgreedAccount>(
  accounts: readonly Account[],
  spans: readonly AccountDates[],
  patch: { date?: string; accountId?: string; type?: string } | null,
): AgreedAmong<Account>[] {
  const reaches = (accountId: string, day: string) =>
    spans.some(({ accountId: from, earliest, latest, part }) => {
      const before = from === accountId && earliest <= day;
      if (!patch) return before;
      const to = part ? from : (patch.accountId ?? from);
      const after = to === accountId && (patch.date ?? earliest) <= day;
      const stays =
        to === from &&
        patch.type === undefined &&
        (patch.date === undefined || (patch.date <= day && latest <= day));
      return (before || after) && !stays;
    });
  return accounts.flatMap((account) => {
    for (const [kind, agreed] of agreedOn(account)) {
      if (agreed && reaches(account.id, agreed.date)) return [{ account, kind, agreed }];
    }
    return [];
  });
}

/** The same for many entries at once: which accounts, and no figure for each row. */
export function agreedAccountsSentence(
  changed: readonly AgreedAmong<AgreedAccount>[],
  figures: LedgerFigures,
): string | null {
  if (!changed.length) return null;
  const said = changed.map((one, index) => {
    const text = agreedTo(one, figures);
    return index === 0 ? text : text.replace(/^You /, "");
  });
  return `${listed(said)}. This changes what ${changed.length === 1 ? "it" : "they"} held then.`;
}

/**
 * Whether a balance was probably typed with the wrong sign: the books hold about
 * the opposite of it, which is what a difference of twice the balance means.
 * About, because an entry or two may still be unticked.
 */
export function looksLikeWrongSign(statementBalance: string, bookBalance: string): boolean {
  if (statementBalance === "0") return false;
  const apart = unsigned(sumDecimalText([statementBalance, bookBalance]));
  const tenth = sumDecimalText(Array.from({ length: 10 }, () => apart));
  return subtractDecimalText(unsigned(statementBalance), tenth).startsWith("-") === false;
}

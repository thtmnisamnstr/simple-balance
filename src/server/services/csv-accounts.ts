import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  APP_CSV_ACCOUNT_COLUMN,
  APP_CSV_LEGS_COLUMN,
  csvCell,
  MAX_CSV_ACCOUNT_NAMES,
  parseExportedLegs,
  restoreNeutralizedCell,
  type CsvAccountDecision,
  type CsvFileAccount,
  type CsvMapping,
  type CsvRowAccount,
  type ImportNewAccount,
} from "../../shared/csv.js";
import { withoutFormulaGuard } from "../../shared/csv-cells.js";
import type { Actor, UserAccountType } from "../../shared/domain.js";
import { cleanHumanName, normalizeHumanName } from "../../shared/names.js";
import type { DbTransaction } from "../db/client.js";
import { ledgerAccounts, stagedTransactions, transactions } from "../db/schema.js";
import { csvRowCurrency } from "../csv-layout.js";
import { accountFreeze, createAccount } from "./accounts.js";
import { undone } from "./batches.js";
import { validationError } from "./errors.js";
import { lockAccountReferences } from "./helpers.js";

type CsvRow = Record<string, string>;

/**
 * An account as a row names it, with the currency where the file states one.
 * `part` is set on one that a part of the row's split names, and not the row.
 */
export type NamedCsvAccount = { name: string; currency: string | null; part?: true };

/** The accounts a row is on, less the ones its split's parts name: one, or a transfer's two. */
export const accountsRowIsOn = (named: readonly NamedCsvAccount[]) =>
  named.filter((account) => !account.part);

/**
 * The accounts a row moves money between: one, or for a transfer in our own
 * export the one it left and then the one it reached. A split's own is first,
 * and then the account of each part that names one, in the order of the parts.
 */
export function accountsNamedIn(
  row: CsvRow,
  column: string,
  appExport: boolean,
  mapping: Partial<CsvMapping> = {},
): NamedCsvAccount[] {
  if (!appExport) {
    const name = cleanHumanName(withoutFormulaGuard(csvCell(row, column).trim()));
    return [{ name, currency: csvRowCurrency(row, mapping) }];
  }
  const own = cleanHumanName(restoreNeutralizedCell(row[APP_CSV_ACCOUNT_COLUMN] ?? ""));
  const source = row.source_currency || null;
  const destination = row.destination_currency || null;
  if (row.transaction_type === "transfer") {
    const other = cleanHumanName(restoreNeutralizedCell(row.destination_account_name ?? ""));
    return [
      { name: own, currency: source },
      { name: other, currency: destination },
    ];
  }
  const currency = row.transaction_type === "deposit" ? destination : source;
  return [
    { name: own, currency },
    ...(parseExportedLegs(row[APP_CSV_LEGS_COLUMN]) ?? []).flatMap((leg) =>
      "accountName" in leg
        ? [{ name: cleanHumanName(leg.accountName), currency, part: true as const }]
        : [],
    ),
  ];
}

/**
 * The column to read, held to the file. A mapping that names a heading the file
 * lacks reads blank, and here blank would send every row to one account without
 * a word.
 */
export function assertAccountColumn(column: string, headers: string[], appExport: boolean) {
  if (!headers.includes(column)) {
    throw validationError(
      appExport && column === APP_CSV_ACCOUNT_COLUMN
        ? "This export was written before exports named each row's account in one column, so its rows can only go to one account. Export it again, or choose that account and leave accountColumn out."
        : `This file has no column called "${column}". Choose one of its headings.`,
      { field: "accountColumn" },
    );
  }
  if (appExport && column !== APP_CSV_ACCOUNT_COLUMN) {
    throw validationError(
      `A Simple Balance export names each row's account in ${APP_CSV_ACCOUNT_COLUMN}.`,
      { field: "accountColumn" },
    );
  }
}

export type AccountHere = {
  id: string;
  name: string;
  currency: string;
  /** Why no row may land in it, or null when one may. */
  closed: "archived" | "frozen" | null;
  openingBalance: string;
};

export async function accountsForCsv(tx: DbTransaction, actor: Actor): Promise<AccountHere[]> {
  const rows = await tx
    .select()
    .from(ledgerAccounts)
    // A CSV can never post directly into a counter-account.
    .where(and(eq(ledgerAccounts.userId, actor.userId), isNull(ledgerAccounts.systemKind)));
  const { frozen } = await accountFreeze(tx, actor, new Map(rows.map((row) => [row.id, row])));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    currency: row.currency,
    closed: row.archivedAt ? "archived" : frozen.has(row.id) ? "frozen" : null,
    openingBalance: row.openingBalance,
  }));
}

export type PlannedCreate = {
  name: string;
  type: UserAccountType;
  currency: string;
  openingDate?: string;
};

/** Refuses an account opened by somebody who may only propose. */
export function assertMayOpenAccounts(
  mayCreateAccounts: boolean | undefined,
  {
    accountDecisions = [],
    newAccount,
  }: {
    accountDecisions?: readonly CsvAccountDecision[];
    newAccount?: ImportNewAccount;
  },
) {
  if (mayCreateAccounts !== false) return;
  if (accountDecisions.some((decision) => decision.action === "create")) {
    throw validationError(
      "Opening an account needs ledger:write. Match the name to an account here, or leave its rows for review.",
      { field: "accountDecisions" },
    );
  }
  if (newAccount) {
    throw validationError(
      "Opening an account needs ledger:write. Send defaultAccountId for one that is here.",
      { field: "newAccount" },
    );
  }
}

export type CsvAccountPlan = {
  accounts: CsvFileAccount[];
  /** Rows naming no account, which go to the one chosen for the import. */
  rowsWithoutAccount: number;
  creates: Map<string, PlannedCreate>;
};

export const either = (values: readonly string[]) => values.join(" or ");

/**
 * What every name in the file lands in, with the question said wherever it is
 * the person's to answer. Nothing is chosen that a name does not already say:
 * the same one here once case and spacing are set aside, open for new rows, and
 * in the currency the file has it in.
 */
export function planCsvAccounts(
  rows: readonly NamedCsvAccount[][],
  here: readonly AccountHere[],
  decisions: readonly CsvAccountDecision[] = [],
  /** Where a name's rows went last time, for a bank that names a number. */
  known: ReadonlyMap<string, string> = new Map(),
): CsvAccountPlan {
  const files = new Map<string, CsvFileAccount>();
  let rowsWithoutAccount = 0;
  for (const named of rows) {
    const on = accountsRowIsOn(named);
    if (on.length === 1 && !on[0]!.name) rowsWithoutAccount += 1;
    const counted = new Set<string>();
    for (const { name, currency } of named) {
      if (!name) continue;
      const key = normalizeHumanName(name);
      const file = files.get(key) ?? {
        inputName: name,
        rowCount: 0,
        currencies: [],
        resolution: "undecided" as const,
        accountId: null,
        resolvedName: null,
        message: null,
      };
      files.set(key, file);
      // Once for a row, however many of its parts are in that account.
      if (!counted.has(key)) file.rowCount += 1;
      counted.add(key);
      if (currency && !file.currencies.includes(currency)) file.currencies.push(currency);
    }
  }

  const decided = new Map<string, CsvAccountDecision>();
  for (const decision of decisions) {
    const key = normalizeHumanName(decision.key);
    const about = { field: "accountDecisions", key: decision.key };
    if (decided.has(key)) {
      throw validationError(
        `Decide once about each account: "${decision.key}" is there twice.`,
        about,
      );
    }
    if (!files.has(key)) {
      throw validationError(`The file names no account called "${decision.key}".`, about);
    }
    decided.set(key, decision);
  }

  const creates = new Map<string, PlannedCreate>();
  for (const [key, file] of files) {
    const inFileCurrency = (account: AccountHere) =>
      !file.currencies.length || file.currencies.includes(account.currency);
    const use = (account: AccountHere) =>
      Object.assign(file, {
        resolution: "existing",
        accountId: account.id,
        resolvedName: account.name,
      });
    const decision = decided.get(key);
    const about = { field: "accountDecisions", key: file.inputName };

    if (decision?.action === "leave_staged") {
      file.resolution = "deferred";
    } else if (decision?.action === "match") {
      const account = here.find((each) => each.id === decision.id);
      if (!account) {
        throw validationError(`The account chosen for "${file.inputName}" was not found.`, about);
      }
      if (account.closed) {
        throw validationError(
          `"${account.name}" is ${account.closed}, so it takes no new rows. Choose another account for "${file.inputName}", or leave its rows for review.`,
          about,
        );
      }
      if (!inFileCurrency(account)) {
        throw validationError(
          `"${account.name}" is in ${account.currency} and the file has "${file.inputName}" in ${either(file.currencies)}. Choose an account in the same currency.`,
          about,
        );
      }
      use(account);
    } else if (decision?.action === "create") {
      const currency =
        decision.currency ?? (file.currencies.length === 1 ? file.currencies[0]! : undefined);
      if (!currency) {
        throw validationError(`Say which currency to open "${file.inputName}" in.`, about);
      }
      if (file.currencies.length && !file.currencies.includes(currency)) {
        throw validationError(
          `The file has "${file.inputName}" in ${either(file.currencies)}, so it cannot be opened in ${currency}.`,
          about,
        );
      }
      const name = decision.name ?? file.inputName;
      creates.set(key, {
        name,
        type: decision.type,
        currency,
        ...(decision.openingDate ? { openingDate: decision.openingDate } : {}),
      });
      Object.assign(file, { resolution: "new", resolvedName: name });
    } else {
      const same = here.filter((account) => normalizeHumanName(account.name) === key);
      const open = same.filter((account) => !account.closed && inFileCurrency(account));
      const [closed] = same.filter((account) => account.closed);
      const before = here.find((account) => account.id === known.get(key));
      if (open.length === 1) use(open[0]!);
      else if (!same.length && before && !before.closed && inFileCurrency(before)) {
        use(before);
        file.message = "Its rows went here last time.";
      } else if (open.length) {
        file.message = `More than one account here is called "${file.inputName}".`;
      } else if (closed) {
        file.message = `"${closed.name}" here is ${closed.closed}, so it takes no new rows.`;
      } else if (same.length) {
        file.message = `"${same[0]!.name}" here is in ${same[0]!.currency}, and the file has it in ${either(file.currencies)}.`;
      } else file.message = `No account here is called "${file.inputName}".`;
    }
  }
  return { accounts: [...files.values()], rowsWithoutAccount, creates };
}

export function assertCsvAccountCount(plan: CsvAccountPlan, column: string) {
  if (plan.accounts.length <= MAX_CSV_ACCOUNT_NAMES) return;
  throw validationError(
    `"${column}" names ${plan.accounts.length.toLocaleString("en-US")} different accounts, and one import takes at most ${MAX_CSV_ACCOUNT_NAMES}. It may be another kind of column.`,
    { field: "accountColumn", limit: MAX_CSV_ACCOUNT_NAMES, count: plan.accounts.length },
  );
}

/** An account opened for a name in the file, beside that name normalized. */
export type OpenedAccount = [key: string, account: { id: string; name: string; currency: string }];

/**
 * Open the accounts a plan creates.
 *
 * A rehearsal opens them too, inside a savepoint it then throws away: the plan's
 * limit and a name already taken are `createAccount`'s refusals, and a dry run
 * that did not meet them would call a file ready that the stage then refuses.
 */
export async function openCsvAccounts(
  tx: DbTransaction,
  actor: Actor,
  input: {
    creates: readonly (readonly [string, PlannedCreate])[];
    /** The accounts here the file's rows go to as well, locked first. */
    alongside: readonly string[];
    rehearsal: boolean;
    /** The earliest day a row naming this account states, by normalized name. */
    earliest: ReadonlyMap<string, string>;
    /** What the file says each account held before its rows, by normalized name. */
    openings?: ReadonlyMap<string, { date: string | null; amount: string }>;
    /** What the history says opened an account. */
    openedBy: string;
  },
): Promise<OpenedAccount[]> {
  const { creates, alongside, rehearsal, earliest, openings, openedBy } = input;
  if (!creates.length) return [];
  const opened: OpenedAccount[] = [];
  const open = async (within: DbTransaction) => {
    for (const [key, create] of creates) {
      const held = openings?.get(key);
      const [first] = [held?.date, earliest.get(key)].filter(Boolean).sort();
      const openingDate = create.openingDate ?? first;
      if (!openingDate) {
        throw validationError(
          `No row for "${create.name}" has a date that could be read, so there is no day to open it on. Check which column the dates are in, or add the account on Accounts first.`,
          { field: key ? "accountDecisions" : "newAccount", key: create.name },
          `No row for "${create.name}" has a date that could be read, so say which day it opens with openingDate.`,
        );
      }
      const { id, name, currency } = await createAccount(
        actor,
        { ...create, openingDate, openingBalance: held?.amount ?? "0" },
        { auditOperation: openedBy },
        within,
      );
      opened.push([key, { id, name, currency }]);
    }
  };
  // Account references before the namespace, which `helpers.ts` asks for.
  await lockAccountReferences(tx, actor, [...alongside]);
  if (!rehearsal) {
    await open(tx);
    return opened;
  }
  await undone(tx, open);
  return opened;
}

/** Where each row's money is, once every name in the file has an account or an answer. */
export function csvAccountOf(
  files: readonly CsvFileAccount[],
  here: readonly AccountHere[],
  opened: readonly OpenedAccount[],
  defaultAccountId: string | undefined,
) {
  const byId = new Map(here.map((account) => [account.id, account]));
  const settled = new Map<string, { id: string; name: string; currency: string }>(opened);
  for (const file of files) {
    const account = file.accountId ? byId.get(file.accountId) : undefined;
    if (account) settled.set(normalizeHumanName(file.inputName), account);
  }
  return ({ name, currency }: NamedCsvAccount, transfer: boolean): CsvRowAccount => {
    const issue = (message: string) => ({ issue: { field: "account", message } });
    const unnamed = settled.get("") ?? byId.get(defaultAccountId ?? "");
    if (!name && (transfer || !unnamed)) {
      return issue(
        transfer
          ? "One side of this transfer names no account. Choose it here."
          : "This row names no account. Choose one here.",
      );
    }
    const account = name ? settled.get(normalizeHumanName(name)) : unnamed;
    if (!account) {
      return issue(`The file has this row in "${name}", which no account here was chosen for.`);
    }
    if (currency && currency !== account.currency) {
      return issue(
        `The file has this row in ${currency} and "${account.name}" is in ${account.currency}. Choose an account in ${currency}.`,
      );
    }
    return { id: account.id, currency: account.currency };
  };
}

/**
 * Which of a file's splits that name accounts are one entry each, by number.
 *
 * Each account has to be one a part can be in: another than the split's own, and
 * in its currency. An account nobody has settled leaves the split as the rows it
 * is read apart as, so that what is known of it is not held up by what is not;
 * a preview takes each as one that will be. A split with one of its rows here
 * already is what is left of it, and where two splits are each other's transfer
 * the first has it.
 */
export function splitsHeldWhole(
  splits: readonly { places: readonly number[]; named: readonly NamedCsvAccount[] }[],
  accountOf: (name: string) => { id: string; currency: string } | undefined,
  { here = new Set(), unsettled }: { here?: ReadonlySet<number>; unsettled: "apart" | "whole" },
): number[] {
  const taken = new Set<number>();
  return splits.flatMap(({ places, named }, number) => {
    const [own, ...parts] = named.map(({ name }) => accountOf(normalizeHumanName(name)));
    const held = parts.every((account) =>
      own && account
        ? account.id !== own.id && account.currency === own.currency
        : unsettled === "whole",
    );
    const already = places.filter((place) => here.has(place)).length;
    if (!held || (already && already < places.length) || places.some((at) => taken.has(at))) {
      return [];
    }
    for (const place of places) taken.add(place);
    return [number];
  });
}

/** A file's rows, each of those splits in place of the rows it is read apart as. */
export function withSplitsWhole<Row>(
  rows: readonly Row[],
  splits: readonly { places: readonly number[]; row: Row }[],
  whole: readonly number[],
): { row: Row; place: number }[] {
  const instead = new Map<number, Row | null>();
  for (const number of whole) {
    const { places, row } = splits[number]!;
    for (const [index, place] of places.entries()) instead.set(place, index ? null : row);
  }
  return rows.flatMap((row, place) => {
    const split = instead.get(place);
    return split === null ? [] : [{ row: split ?? row, place }];
  });
}

const cellsOf = (row: unknown) =>
  JSON.stringify(Object.entries(row as CsvRow).sort(([left], [right]) => (left < right ? -1 : 1)));

/** How a split with a part in another account is told from the text of its parts. */
const NAMES_AN_ACCOUNT = '"accountName"';

/**
 * The transfers in one of our exports that another file already brought, and the
 * splits with a part in another account.
 *
 * Either is one row in the export of each account it touches, so somebody
 * who exports two accounts and imports both files sends it twice. It is the same
 * one only where every cell agrees, its id in the ledger it came from included:
 * somebody who copies a row in a spreadsheet to add another has the id twice and
 * a different entry. A row since discarded, or whose entry was deleted, is not
 * here any more and comes in again.
 */
export async function repeatedTransfers(tx: DbTransaction, actor: Actor, rows: readonly CsvRow[]) {
  const repeated = new Set<number>();
  const transfers = rows.flatMap((row, index) =>
    (row.transaction_type === "transfer" || row[APP_CSV_LEGS_COLUMN]?.includes(NAMES_AN_ACCOUNT)) &&
    row.transaction_id
      ? [{ index, id: row.transaction_id, cells: cellsOf(row) }]
      : [],
  );
  if (!transfers.length) return repeated;
  const raw = stagedTransactions.rawData;
  const stored = await tx
    .select({ raw })
    .from(stagedTransactions)
    .leftJoin(
      transactions,
      and(
        eq(transactions.userId, stagedTransactions.userId),
        eq(transactions.id, stagedTransactions.committedTransactionId),
      ),
    )
    .where(
      and(
        eq(stagedTransactions.userId, actor.userId),
        inArray(stagedTransactions.status, ["staged", "committed", "joined"]),
        isNull(stagedTransactions.deletedAt),
        isNotNull(stagedTransactions.importBatchId),
        or(isNull(stagedTransactions.committedTransactionId), isNull(transactions.deletedAt)),
        sql`(
          ${raw} ->> 'transaction_type' = 'transfer'
          or strpos(${raw} ->> ${APP_CSV_LEGS_COLUMN}::text, ${NAMES_AN_ACCOUNT}) > 0
        )`,
        inArray(
          sql`${raw} ->> 'transaction_id'`,
          transfers.map((transfer) => transfer.id),
        ),
      ),
    );
  const seen = new Set(stored.map((row) => cellsOf(row.raw)));
  for (const { index, cells } of transfers) {
    if (seen.has(cells)) repeated.add(index);
    seen.add(cells);
  }
  return repeated;
}

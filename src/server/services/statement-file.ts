import { createHash } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  MAX_CSV_ACCOUNT_NAMES,
  type CsvFileAccount,
  type CsvRowAccount,
  type CsvSampleRow,
} from "../../shared/csv.js";
import { positiveDecimalStringSchema, type Actor } from "../../shared/domain.js";
import { cleanHumanName, cutText, normalizeHumanName } from "../../shared/names.js";
import type { ProgressEvent } from "../../shared/progress.js";
import {
  detectStatementFormat,
  statementExportSelectionSchema,
  statementFileName,
  statementFormatInfo,
  statementParts,
  statementPreviewInputSchema,
  statementStageInputSchema,
  unreadableFileAdvice,
  type StatementFormat,
  type StatementPreview,
  type StatementRow,
} from "../../shared/statement-file.js";
import { configuredCsvMaxBytes, configuredCsvMaxRows } from "../config-limits.js";
import { withTransaction, type DbTransaction } from "../db/client.js";
import { importBatches, stagedTransactions, transactions } from "../db/schema.js";
import { draftOrPartial } from "../import-draft.js";
import { parseStatementFile } from "../statement-parse.js";
import {
  accountsNamed,
  interpretStatement,
  isTransferRow,
  lineKeys,
  lineKeysOf,
  negated,
  type InterpretedRow,
  type RowSource,
} from "../statement-rows.js";
import type { ReadStatement } from "../statement-worker.js";
import { cannotHold, statementsOf, writeCamt, writeOfx, writeQif } from "../statement-write.js";
import {
  accountsForCsv,
  assertMayOpenAccounts,
  planCsvAccounts,
  splitsHeldWhole,
  withSplitsWhole,
  type CsvAccountPlan,
} from "./csv-accounts.js";
import { validationError } from "./errors.js";
import { stageImport } from "./import-export.js";
import { readLedgerFile, type LedgerFileExportLimits } from "./ledger-file.js";

export function assertStatementWithinSizeLimit(file: string) {
  const limit = configuredCsvMaxBytes();
  if (Buffer.byteLength(file, "utf8") > limit) {
    throw validationError(
      `This file is over the ${limit.toLocaleString("en-US")}-byte limit. Download a shorter range of dates from your bank and import one range at a time.`,
      { field: "file", limit },
    );
  }
}

/** A file this product cannot read, said by the name of what it is. */
function formatOf(file: string): StatementFormat {
  const format = detectStatementFormat(file);
  if (!format) {
    throw validationError(
      unreadableFileAdvice(file) ?? "This is not a QIF, OFX, QFX or camt.053 file.",
      { field: "file" },
    );
  }
  if (format === "camt053" && /BkToCstmrDbtCdtNtfctn|camt\.054\./.test(file.slice(0, 4096))) {
    throw validationError(
      "This is a camt.054 notification, which repeats lines your statement has. Download the statement itself, camt.053, and import that.",
      { field: "file" },
    );
  }
  return format;
}

async function readFile(file: string): Promise<{ format: StatementFormat; read: ReadStatement }> {
  assertStatementWithinSizeLimit(file);
  const format = formatOf(file);
  const limit = configuredCsvMaxRows();
  const read = await parseStatementFile(file, format, limit);
  if (read.lineCount && !read.lines.length) {
    throw validationError(
      `This file has more than ${limit.toLocaleString("en-US")} transactions, the most one import takes. Download a shorter range of dates and import one range at a time.`,
      { field: "file", limit },
    );
  }
  if (!read.lineCount) {
    const { label } = statementFormatInfo[format];
    const kinds = new Set(read.leftOut.map((left) => left.kind));
    throw validationError(
      kinds.has("investment")
        ? `This ${label} file is an investment statement: trades and holdings, which this ledger does not keep. Import the statement of a bank or card account.`
        : read.endsEarly
          ? `This ${label} file ends early, before any transaction. Download it again.`
          : kinds.has("pending")
            ? `Every transaction in this ${label} file is still pending at the bank. Import it once they have been booked.`
            : `This ${label} file holds no transactions.`,
      { field: "file" },
    );
  }
  return { format, read };
}

function assertAccountCount(plan: CsvAccountPlan) {
  if (plan.accounts.length <= MAX_CSV_ACCOUNT_NAMES) return;
  throw validationError(
    `This file names ${plan.accounts.length.toLocaleString("en-US")} accounts, and one import takes at most ${MAX_CSV_ACCOUNT_NAMES}.`,
    { field: "file", limit: MAX_CSV_ACCOUNT_NAMES, count: plan.accounts.length },
  );
}

const cutShort = ({ endsEarly }: ReadStatement) => (endsEarly ? { endsEarly } : {});

/** How many statement imports back an account's own answer is looked for. */
const REMEMBERED_IMPORTS = 50;

type StatementMapping = {
  format: StatementFormat;
  accounts: { name: string; id: string; kind?: string }[];
  /** Where the rows that named no account were put. */
  unnamed?: string | null;
};

/**
 * Where each account a file names had its rows put last time.
 *
 * A bank's file calls an account by its number, which nobody names one here, so
 * without this the same question would be asked every month.
 */
async function rememberedAccounts(
  tx: DbTransaction,
  actor: Actor,
  kinds: ReadonlyMap<string, string>,
) {
  const batches = await tx
    .select({ mapping: importBatches.mapping })
    .from(importBatches)
    .where(and(eq(importBatches.userId, actor.userId), eq(importBatches.kind, "statement")))
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(REMEMBERED_IMPORTS);
  const known = new Map<string, string>();
  for (const { mapping } of batches.reverse()) {
    for (const { name, id, kind } of (mapping as StatementMapping).accounts) {
      // One number may be a member's, and last time's their other account.
      const here = kinds.get(name);
      if (!kind || !here || kind === here) known.set(name, id);
    }
  }
  return known;
}

/** What the file is and what each account it names would land in. Writes nothing. */
export async function previewStatementFile(
  actor: Actor,
  input: unknown,
): Promise<StatementPreview> {
  const { file } = statementPreviewInputSchema.parse(input);
  const { format, read } = await readFile(file);
  const {
    rows: apart,
    splits,
    openings,
    covered: _covered,
    kinds,
    ...questions
  } = interpretStatement(read, format);
  const { plan, rows, named } = await withTransaction(undefined, async (tx) => {
    const here = await accountsForCsv(tx, actor);
    const known = await rememberedAccounts(tx, actor, kinds);
    const planned = (rows: readonly InterpretedRow[]) => {
      const named = rows.map(({ row }) => accountsNamed(row));
      return { rows, named, plan: planCsvAccounts(named, here, [], known) };
    };
    const { accounts } = planned(apart).plan;
    const byId = new Map(here.map((account) => [account.id, account]));
    const settled = new Map(
      accounts.map((file) => [normalizeHumanName(file.inputName), byId.get(file.accountId ?? "")]),
    );
    const whole = splitsHeldWhole(
      splits.map(({ places, row }) => ({ places, named: accountsNamed(row) })),
      (name) => settled.get(name),
      { unsettled: "whole" },
    );
    return planned(
      withSplitsWhole(
        apart,
        splits.map((split) => ({ places: split.places, row: split })),
        whole,
      ).map(({ row }) => row),
    );
  });
  assertAccountCount(plan);
  return {
    format,
    rowCount: rows.length,
    // A day that reads two ways is shown as the file has it until somebody has
    // said which, or the preview answers the question it is asking.
    rows: rows
      .slice(0, 25)
      .map(({ row, written }) =>
        written && questions.dateFormats.length > 1 ? { ...row, date: written } : row,
      ),
    accounts: plan.accounts.map((account) => ({
      ...account,
      openingBalance: openings.get(normalizeHumanName(account.inputName)) ?? null,
    })),
    rowsWithoutAccount: named.filter((names) => names.some(({ name }) => !name)).length,
    leftOut: read.leftOut,
    ...cutShort(read),
    ...questions,
  };
}

/** Neither of them a name an account can have. */
const [CHOSEN, ELSEWHERE] = ["\u0001chosen", "\u0001elsewhere"];

/**
 * A row with the account chosen for it where the file names none.
 *
 * Most QIF files say nothing of whose they are, and two accounts are charged the
 * same fee on the same day. Compared as the files have them, the second one's
 * was the first one's line again and was left out.
 */
const placed = (row: StatementRow, place = CHOSEN): StatementRow =>
  isTransferRow(row) && row.account
    ? { ...row, other_account: row.other_account || place }
    : { ...row, account: row.account || place };

/**
 * The lines an earlier import already brought, what is left of each, and the
 * references the bank had already used for some other line.
 *
 * Two statements that overlap both hold the days they share. A line is here
 * when a row still waiting, or one whose entry still stands, was read from the
 * same line; two lines alike are two lines, so each is matched once. A transfer
 * whose one half is here leaves the other.
 */
async function linesHere(
  tx: DbTransaction,
  actor: Actor,
  rows: readonly InterpretedRow[],
  source: RowSource,
  { chosen, fileHash }: { chosen: string | null; fileHash: string },
) {
  const left = new Map<number, StatementRow | null>();
  const present = (values: (string | undefined)[]) => [
    ...new Set(values.filter((value) => value !== undefined)),
  ];
  const references = present(rows.flatMap(({ row }) => [row.bank_reference, row.other_reference]));
  const dates = present(rows.map(({ row }) => row.date));
  const raw = stagedTransactions.rawData;
  const stored = await tx
    .select({
      raw,
      mapping: importBatches.mapping,
      fileHash: importBatches.fileHash,
      draft: stagedTransactions.draft,
      status: stagedTransactions.status,
      source: transactions.sourceAccountId,
      destination: transactions.destinationAccountId,
    })
    .from(stagedTransactions)
    .innerJoin(
      importBatches,
      and(
        eq(importBatches.userId, stagedTransactions.userId),
        eq(importBatches.id, stagedTransactions.importBatchId),
      ),
    )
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
        eq(importBatches.kind, "statement"),
        inArray(stagedTransactions.status, ["staged", "committed", "joined"]),
        // A half whose transfer has gone from the queue without it, which a
        // replica of the release before this one does to it during a rollout.
        sql`not exists (
          select 1 from staged_transaction kept
          where kept.user_id = ${stagedTransactions.userId}
            and kept.id = ${stagedTransactions.joinedIntoId}
            and kept.status = 'deleted'
        )`,
        isNull(stagedTransactions.deletedAt),
        isNotNull(stagedTransactions.importBatchId),
        or(isNull(stagedTransactions.committedTransactionId), isNull(transactions.deletedAt)),
        or(
          sql`${raw} ->> 'bank_reference' = any(${sql.param(references)}::text[])`,
          sql`${raw} ->> 'other_reference' = any(${sql.param(references)}::text[])`,
          sql`${raw} ->> 'date' = any(${sql.param(dates)}::text[])`,
        ),
      ),
    );
  const here = new Map<string, number>();
  const usedOn = new Map<string, Set<string>>();
  for (const { raw, mapping, draft, status, ...from } of stored) {
    const { format, unnamed = null } = mapping as StatementMapping;
    const { fromAccountId, toAccountId } = draft as Partial<Record<string, string>>;
    // What a joined line went into is on another account, and may be on no other.
    const became = status === "joined" ? { source: null, destination: null } : from;
    const now = [became.source ?? fromAccountId, became.destination ?? toAccountId].filter(Boolean);
    // Where it was put, or where somebody has moved it since. One still in no
    // account may be any account's, and the same file is the same lines
    // whatever is chosen for it the second time.
    const same =
      from.fileHash === fileHash ||
      unnamed === chosen ||
      !now.length ||
      now.includes(chosen ?? undefined);
    const row = placed(raw as StatementRow, same ? CHOSEN : ELSEWHERE);
    for (const key of lineKeys(row, { format, own: source.own })) {
      here.set(key, (here.get(key) ?? 0) + 1);
    }
    for (const [reference, use] of referencesOf(row)) {
      usedOn.set(reference, (usedOn.get(reference) ?? new Set()).add(use));
    }
  }
  const take = (key: string) => {
    const count = here.get(key) ?? 0;
    if (count) here.set(key, count - 1);
    return count > 0;
  };
  const takeLine = (row: StatementRow) => lineKeysOf(placed(row), source).some(take);
  rows.forEach(({ row: read, halves }, index) => {
    const row = placed(read);
    if (!halves || source.format === "qif") {
      const keys = isTransferRow(row) ? lineKeys(row, source).filter(take).length : takeLine(row);
      if (keys) left.set(index, null);
      return;
    }
    const missing = halves.filter((half) => !takeLine(half.row));
    if (missing.length < 2) left.set(index, missing[0]?.row ?? null);
  });
  const reused = new Set(
    source.own
      ? []
      : rows.flatMap(({ row }) =>
          referencesOf(placed(row)).flatMap(([reference, use]) =>
            [...(usedOn.get(reference) ?? [])].some((earlier) => earlier !== use)
              ? [reference]
              : [],
          ),
        ),
  );
  return { left, reused };
}

/** Each reference a row carries, with the account and the day it was used for. */
const referencesOf = (row: StatementRow) =>
  (
    [
      [row.bank_reference, row.account],
      [row.other_reference, row.other_account],
    ] as const
  ).flatMap(([reference, account]) =>
    reference
      ? [[reference, JSON.stringify([normalizeHumanName(account ?? ""), row.date])] as const]
      : [],
  );

/** A bare count, which some banks start again from one in every file. */
const countsLines = /^\d{1,5}$/;

/**
 * The references that name one line of a file each. One the bank gives several
 * lines names none of them, and as an external id would call each a duplicate
 * of the last.
 */
function referencesOnce(rows: readonly InterpretedRow[]) {
  const seen = new Map<string, number>();
  for (const { row } of rows) {
    const own = new Set([row.bank_reference, row.other_reference]);
    for (const reference of own) {
      if (reference) seen.set(reference, (seen.get(reference) ?? 0) + 1);
    }
  }
  return new Set(
    [...seen].flatMap(([reference, count]) =>
      count === 1 && !countsLines.test(reference) && reference.length <= 200 ? [reference] : [],
    ),
  );
}

function statementDraft(
  { row, problems }: InterpretedRow,
  accounts: readonly CsvRowAccount[],
  identifying: ReadonlySet<string>,
): CsvSampleRow {
  const issues = [
    ...problems,
    ...accounts.flatMap((account) => ("issue" in account ? [account.issue] : [])),
  ];
  const [own, other] = accounts.map((account) => ("id" in account ? account : undefined));
  // What the file contradicts is left blank rather than carried, as a CSV's is: a
  // row is checked again whenever it is edited, and a full one would pass then
  // without anybody having answered. An amount nothing could read stays, for the
  // form to ask about.
  const about = (field: string) => problems.some((problem) => problem.field === field);
  const written = row.amount?.replace(/^-/, "");
  const unsigned =
    about("amount") && positiveDecimalStringSchema.safeParse(written).success ? undefined : written;
  const [reference, otherReference] = [row.bank_reference, row.other_reference].map((each) =>
    each && identifying.has(each) ? each : null,
  );
  const common = {
    date: row.date,
    payee: row.payee ?? "",
    description: row.description ?? null,
    notes: row.notes ? cutText(row.notes, 4000) : null,
    externalId: reference ?? null,
  };
  let candidate: Record<string, unknown>;
  if (isTransferRow(row)) {
    const oneCurrency = own?.currency !== undefined && own.currency === other?.currency;
    candidate = {
      type: "transfer",
      fromAccountId: own?.id,
      toAccountId: other?.id,
      sourceAmount: unsigned ?? (oneCurrency ? row.other_amount : undefined),
      destinationAmount: row.other_amount ?? (oneCurrency ? unsigned : undefined),
      // One given to both halves names the transfer, and is kept once.
      destinationExternalId: otherReference === reference ? null : otherReference,
      ...common,
    };
    if (own && other && own.id === other.id) {
      issues.push({ field: "account", message: "Transfer accounts must be different" });
    } else if (own && other && !oneCurrency && !(row.amount && row.other_amount)) {
      issues.push({
        field: "amount",
        message: `This moved between ${own.currency} and ${other.currency}, and the file says only what ${row.amount ? "left" : "arrived"}. Enter the other amount.`,
      });
    }
  } else {
    const out = row.amount?.startsWith("-");
    candidate = {
      ...(about("type") ? {} : { type: out ? "withdrawal" : "deposit" }),
      ...(out ? { fromAccountId: own?.id } : { toAccountId: own?.id }),
      amount: unsigned,
      ...common,
    };
    if (row.split) {
      const holding = accounts.slice(1);
      candidate.legs = statementParts(row).map((part) => {
        const account = part.account ? holding.shift() : undefined;
        return {
          // A part that runs against the entry is one in an account, and is negative.
          amount: out ? negated(part.amount) : part.amount,
          ...(account && "id" in account ? { accountId: account.id } : {}),
          ...(part.category ? { categoryName: cleanHumanName(part.category) } : {}),
          ...(part.note ? { note: cutText(part.note, 240) } : {}),
        };
      });
    }
  }
  return draftOrPartial(candidate, issues);
}

/**
 * Put a statement's lines in the review queue, or say what doing that would
 * come to. Everything after the read is a CSV import's own (`stageImport`).
 */
export async function stageStatementFile(
  actor: Actor,
  input: unknown,
  options: {
    mayMutateCategories?: boolean;
    mayCreateAccounts?: boolean;
    onProgress?: (event: ProgressEvent) => void;
  } = {},
) {
  const { file, ...asked } = statementStageInputSchema.parse(input);
  const { accountDecisions = [], dateFormat, decimalSeparator } = asked;
  assertMayOpenAccounts(options.mayCreateAccounts, asked);
  const { format, read } = await readFile(file);
  const label = statementFormatInfo[format].label;
  for (const [field, choice] of Object.entries({ dateFormat, decimalSeparator })) {
    if (choice !== undefined && format !== "qif") {
      throw validationError(
        `${label} files write their dates and amounts one way. Leave ${field} out.`,
        { field },
      );
    }
  }
  const statement = interpretStatement(read, format, { dateFormat, decimalSeparator });
  if (!dateFormat && statement.dateFormats.length > 1) {
    throw validationError(
      statement.dateExample === null
        ? "The dates in this file are not all written in one order. Say which with dateFormat."
        : `The dates in this file can be read more than one way, such as "${statement.dateExample}". Say which with dateFormat.`,
      { field: "dateFormat", dateFormats: statement.dateFormats },
    );
  }
  if (!decimalSeparator && statement.decimalSeparators.length > 1) {
    throw validationError(
      statement.amountExample === null
        ? "The amounts in this file do not all use one decimal mark. Say which with decimalSeparator."
        : `The amounts in this file can be read more than one way, such as "${statement.amountExample}". Say which mark is the decimal with decimalSeparator.`,
      { field: "decimalSeparator", decimalSeparators: statement.decimalSeparators },
    );
  }
  const fileHash = createHash("sha256").update(file).digest("hex");
  const identifying = referencesOnce(statement.rows);
  const problemsOf = new Map(
    [...statement.rows, ...statement.splits].map((row) => [row.row, row.problems]),
  );

  const staged = await stageImport<StatementRow>(
    actor,
    {
      ...asked,
      kind: "statement",
      claims: "statement.stage",
      fileHash,
      idempotencyPayload: {
        fileHash,
        fileName: asked.fileName,
        defaultAccountId: asked.defaultAccountId,
        accountDecisions,
        dateFormat,
        decimalSeparator,
        // Only when sent, so a retry from before it could be still matches.
        ...(asked.newAccount ? { newAccount: asked.newAccount } : {}),
      },
      rows: statement.rows.map(({ row }) => row),
      splits: statement.splits,
      namedIn: accountsNamed,
      unnamedSides: true,
      dateOf: (row) => row.date ?? null,
      alreadyHere: async (tx) => {
        const { left, reused } = await linesHere(
          tx,
          actor,
          statement.rows,
          { format, own: read.own },
          { chosen: asked.defaultAccountId ?? (asked.newAccount ? "new" : null), fileHash },
        );
        // Some banks give a charge the same reference every month. As an
        // external id it would call each one a duplicate of the last.
        for (const reference of reused) identifying.delete(reference);
        return left;
      },
      known: (tx) => rememberedAccounts(tx, actor, statement.kinds),
      openings: statement.openings,
      covered: statement.covered,
      checkAccounts: assertAccountCount,
      drafts: (rows, accountsOf) =>
        rows.map((row) =>
          statementDraft(
            { row, problems: problemsOf.get(row) ?? [] },
            accountsOf(row),
            identifying,
          ),
        ),
      categoryColumn: "category",
      categoryKinds: new Map(
        read.categories.map(({ name, kind }) => [normalizeHumanName(name), kind]),
      ),
      foreignCategoryIds: false,
      delimiter: "",
      mapping: (accounts: readonly CsvFileAccount[]): StatementMapping => ({
        format,
        accounts: accounts.flatMap(({ inputName, accountId }) => {
          const name = normalizeHumanName(inputName);
          return accountId && name
            ? [{ name, id: accountId, kind: statement.kinds.get(name) }]
            : [];
        }),
        unnamed:
          asked.defaultAccountId ?? accounts.find((account) => !account.inputName)?.accountId,
      }),
    },
    { mayMutateCategories: options.mayMutateCategories ?? true, onProgress: options.onProgress },
  );
  return { ...staged, ...cutShort(read) };
}

/**
 * The ledger, or some of its accounts, as the statement file another finance
 * program reads.
 *
 * Read as a Simple Balance file is, in one snapshot, so what an account is said
 * to have held is what its lines come to. It holds what has moved: a deleted
 * entry and one dated after today are in none of them.
 */
export async function exportStatementFile(
  actor: Actor,
  input: unknown,
  { maxCharacters, ...limits }: LedgerFileExportLimits & { maxCharacters?: number },
): Promise<{ statementFile: string; rowCount: number; fileName: string }> {
  const selection = statementExportSelectionSchema.parse(input);
  const { format, accountIds, start, end } = selection;
  const { file, today } = await readLedgerFile(
    actor,
    { kinds: ["accounts", "categories", "entries"], accountIds, start, end },
    limits,
  );
  if (start && start > today) {
    throw validationError("A statement holds what has moved, so it cannot start after today.", {
      field: "start",
    });
  }
  const { statements, categories } = statementsOf(file);
  if (!statements.length) {
    throw validationError(
      "None of these accounts had opened by the last day of the range, so there is nothing to export.",
      { field: accountIds ? "accountIds" : "end" },
    );
  }
  for (const statement of statements) {
    const refusal = cannotHold(format, statement);
    if (refusal) throw validationError(refusal, { field: "format", account: statement.name });
  }
  const writers: Record<StatementFormat, () => string> = {
    qif: () => writeQif(statements, categories, selection.dateFormat ?? "MDY"),
    ofx: () => writeOfx(statements, new Date().toISOString()),
    qfx: () => writeOfx(statements, new Date().toISOString(), selection.quickenBankId),
    camt053: () => writeCamt(statements, new Date().toISOString()),
  };
  const statementFile = writers[format]();
  const characters = statementFile.length;
  if (maxCharacters !== undefined && characters > maxCharacters) {
    throw validationError(
      `That file is ${characters.toLocaleString("en-US")} characters, and ${maxCharacters.toLocaleString("en-US")} is the most one call carries. Choose fewer accounts, or export a shorter range of dates at a time.`,
      { limit: maxCharacters, characters },
    );
  }
  return {
    statementFile,
    rowCount: statements.reduce((count, { lines }) => count + lines.length, 0),
    fileName: statementFileName(today, selection),
  };
}

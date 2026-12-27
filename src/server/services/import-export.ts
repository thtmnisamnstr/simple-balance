import { createHash } from "node:crypto";
import { Decimal } from "decimal.js";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  atMost,
  categoryCreateSchema,
  isoDateSchema,
  transactionDraftSchema,
  type Actor,
  type CategoryKind,
  type ImportBatchKind,
  type Page,
  type PayeeSummary,
  type TransactionDraft,
} from "../../shared/domain.js";
import {
  APP_CSV_ACCOUNT_COLUMN,
  APP_CSV_EXTERNAL_ID_COLUMN,
  APP_CSV_FORMAT,
  APP_CSV_LEGS_COLUMN,
  APP_CSV_ADJUSTMENT_COLUMN,
  APP_CSV_LINKS_COLUMN,
  APP_CSV_TAGS_COLUMN,
  csvCell,
  csvFileLine,
  csvMappingSchema,
  csvPreviewInputSchema,
  csvRowDate,
  csvStageInputSchema,
  describeCsv,
  importBatchListQuerySchema,
  isAppExportCsv,
  normalizeCsvRows,
  parseExportedLegs,
  readCsvTags,
  restoreNeutralizedCell,
  rowsToCsv,
  suggestCsvAccountColumn,
  MAX_CSV_ACCOUNT_NAMES,
  type CsvAccountDecision,
  type CsvAccountsPreview,
  type CsvFileAccount,
  type CsvLayoutPreview,
  type CsvLeftOut,
  type CsvMapping,
  type CsvPreview,
  type CsvRememberedLayout,
  type CsvRowAccount,
  type CsvSampleRow,
  type CategoryResolution,
  type ImportNewAccount,
  type PayeeResolution,
} from "../../shared/csv.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import {
  categories,
  importBatches,
  ledgerAccounts,
  stagedTransactions,
  statementBalances,
  type CategoryRow,
} from "../db/schema.js";
import {
  configuredCsvMaxBytes,
  configuredCsvMaxRows,
  CSV_EXPORT_MAX_ROWS,
} from "../config-limits.js";
import {
  FIREFLY_ACCOUNT_COLUMN,
  fireflyAccountsNamed,
  fireflyCandidate,
  fireflyDate,
  fireflyOpenings,
} from "../csv-firefly.js";
import {
  assertStatusColumn,
  csvEntries,
  csvProgramOf,
  csvRowCurrency,
  csvStatusValues,
  feeIsNegative,
  outIsUnsigned,
  rowsRunOver,
  readCsvLayout,
  rowsThatMoved,
  suggestCsvLayout,
  type CsvOpening,
} from "../csv-layout.js";
import { parseCsvFile, previewCsvFile } from "../csv-parse.js";
import { draftOrPartial } from "../import-draft.js";
import { type CoveredAccount, coverDay } from "../statement-rows.js";
import { validationError } from "./errors.js";
import {
  accountsForCsv,
  accountsNamedIn,
  accountsRowIsOn,
  assertAccountColumn,
  assertCsvAccountCount,
  assertMayOpenAccounts,
  either,
  planCsvAccounts,
  repeatedTransfers,
  splitsHeldWhole,
  withSplitsWhole,
  csvAccountOf,
  openCsvAccounts,
  type AccountHere,
  type CsvAccountPlan,
  type NamedCsvAccount,
  type OpenedAccount,
  type PlannedCreate,
} from "./csv-accounts.js";
import {
  countAfterCommit,
  lockAccountReferences,
  lockCategoryNamespace,
  serializeRow,
  writeAudit,
} from "./helpers.js";
import { cursorInstant, decodeCursor, encodeCursor, instantMarker } from "./cursor.js";
import { cleanHumanName, cutText, normalizeHumanName } from "../../shared/names.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getPreferences } from "./preferences.js";
import type { ProgressEvent } from "../../shared/progress.js";
import { addDecimalText } from "../../shared/ledger-file-import.js";
import { payeeSummaries, preferredPayee, seedCanonicalPayeeCache } from "./payees.js";
import { BATCH_ROWS } from "../db/fair-share.js";
import { chunksOf, inBatches, rehearse } from "./batches.js";
import { kindOfMost, preferredCategory } from "./categories.js";
import {
  foreseeImportedStages,
  foreseenDuplicates,
  type ForeseenStage,
  importedStagesStand,
  insertImportedStages,
} from "./staging.js";
import { listAllTransactions } from "./transactions.js";
import { partAccountIds } from "./transaction-legs.js";
import { csvRowsStaged, statementRowsStaged } from "../metrics.js";

/**
 * The size limit, applied wherever a CSV arrives rather than only where one is
 * stored.
 *
 * The preview reads the same body the stage call does, off the same route
 * sizing, and papaparse stopping after twenty-five rows does not stop the whole
 * string being decoded and held first. Refusing here is also the earlier
 * answer: a file too large to import should say so before somebody maps its
 * columns.
 */
export function assertCsvWithinSizeLimit(csv: string) {
  const maxBytes = configuredCsvMaxBytes();
  if (Buffer.byteLength(csv, "utf8") > maxBytes) {
    // The move that works, as the row cap's refusal gives it: the preview
    // shows this before any column is mapped, so a sentence that only named
    // the limit left somebody with a 12 MB statement and nothing to try.
    throw validationError(
      `CSV exceeds the ${maxBytes.toLocaleString("en-US")}-byte limit. A larger export can be filtered by date and imported one range at a time.`,
      { field: "csv", limit: maxBytes },
    );
  }
}

/** Every heading a request already calls the file's columns by. */
const headingsIn = (mapping: Partial<CsvMapping> | undefined, accountColumn?: string | null) => {
  if (!mapping) return accountColumn ? [accountColumn] : [];
  const { positiveAmount: _, statusMoved: __, feeCategory: ___, ...columns } = mapping;
  return [accountColumn, ...Object.values(columns)].filter((heading) => heading != null);
};

/** How many imports back a layout is looked for. */
const REMEMBERED_LAYOUTS = 50;

type CsvRow = Record<string, string>;

type StoredLayout = {
  layout: Pick<CsvRememberedLayout, "accountId" | "dateFormat" | "decimalSeparator"> & {
    headings: string;
    /** The statuses that were left out, so that one never seen is not taken for one of them. */
    statusLeftOut: string[];
  };
  account?: string;
};

const headingsKey = (headers: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(headers)).digest("hex");

/**
 * The last way each account's file with these headings was read, newest first,
 * and what that comes to for the rows of this one.
 */
async function rememberedLayouts(
  tx: DbTransaction,
  actor: Actor,
  headers: readonly string[],
  rows: readonly CsvRow[],
  { status, statusMoved }: Partial<CsvMapping>,
): Promise<CsvRememberedLayout[]> {
  const batches = await tx
    .select({ mapping: importBatches.mapping, usedAt: importBatches.createdAt })
    .from(importBatches)
    .where(
      and(
        eq(importBatches.userId, actor.userId),
        eq(importBatches.kind, "csv"),
        sql`${importBatches.mapping} -> 'layout' ->> 'headings' = ${headingsKey(headers)}`,
      ),
    )
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(REMEMBERED_LAYOUTS);
  const found = new Map<string | null, CsvRememberedLayout>();
  for (const { mapping, usedAt } of batches) {
    const { layout, account } = mapping as StoredLayout;
    // Read back through the schema that took it, which drops what is not a
    // column and passes over one a later release no longer reads.
    const columns = csvMappingSchema.safeParse(mapping);
    if (!columns.success || found.has(layout.accountId)) continue;
    const { data } = columns;
    found.set(layout.accountId, {
      accountId: layout.accountId,
      accountColumn: account ?? null,
      mapping: {
        ...data,
        // What leaving it out meant, said, so that a month with no spending in
        // it is not asked about when the month before settled it.
        ...(data.amount && !data.direction ? { positiveAmount: data.positiveAmount ?? "in" } : {}),
        ...(data.status
          ? {
              statusMoved: csvStatusValues(
                rows,
                data.status,
                data.statusMoved,
                layout.statusLeftOut,
              ).flatMap(({ value, moved }) => (moved ? [value] : [])),
            }
          : // A file with nothing pending in it maps no status, and the next one
            // with the same headings may hold plenty.
            { status, statusMoved }),
      },
      dateFormat: layout.dateFormat,
      decimalSeparator: layout.decimalSeparator,
      usedAt: usedAt.toISOString(),
    });
  }
  return [...found.values()];
}

/** The most errors of a file's own the preview lists. */
const PREVIEW_ERRORS = 25;

/**
 * The preview: the first rows, how the whole file is laid out, and every
 * account it names with what each would land in.
 *
 * Read whole rather than from its first rows, because a name first met on row
 * four thousand is a question for the person like any other, and so is a date
 * that settles which way round the rest are. A file over the row cap is judged
 * on its first rows and lists no accounts: the stage refuses it whatever is
 * decided.
 */
export async function previewCsvAccounts(
  actor: Actor,
  input: unknown,
): Promise<CsvPreview & CsvAccountsPreview & CsvLayoutPreview> {
  const { csv, accountColumn: asked, mapping: askedMapping } = csvPreviewInputSchema.parse(input);
  assertCsvWithinSizeLimit(csv);
  const maxRows = configuredCsvMaxRows();
  const file = await parseCsvFile(csv, maxRows, headingsIn(askedMapping, asked));
  const { headers, linesAbove } = file;
  const sample = file.rowCount > maxRows ? (await previewCsvFile(csv)).rows : file.rows;
  const described = describeCsv({
    ...file,
    rows: sample.slice(0, 25),
    errors: file.errors.slice(0, PREVIEW_ERRORS),
    linesAbove: linesAbove.length,
  });
  const appExport = described.simpleBalanceExport;
  const { program, mapping: suggested, feeColumn } = suggestCsvLayout(headers, sample);
  const readsItself = program?.id === "firefly";
  const mapping = askedMapping ?? suggested;
  if (!appExport && mapping.status) assertStatusColumn(sample, mapping.status);
  const { here, remembered } = await withTransaction(undefined, async (tx) => ({
    here: await accountsForCsv(tx, actor),
    remembered:
      appExport || readsItself
        ? []
        : await rememberedLayouts(tx, actor, headers, sample, suggested),
  }));
  const preview = {
    ...described,
    suggestedMapping: appExport ? {} : suggested,
    linesAbove,
    program: program && { id: program.id, name: program.name, leavesOut: program.leavesOut },
    readsItself,
    ...readCsvLayout(sample, appExport ? {} : readsItself ? { date: "date" } : mapping),
    feeColumn: appExport || readsItself ? null : feeColumn,
    remembered,
  };
  const guessed = readsItself ? FIREFLY_ACCOUNT_COLUMN : suggestCsvAccountColumn(headers);
  const column = asked === undefined ? guessed : asked;
  const none = { ...preview, accountColumn: null, accounts: [], rowsWithoutAccount: 0 };
  if (column === null) return none;
  assertAccountColumn(column, headers, appExport);
  const named =
    readsItself && column === FIREFLY_ACCOUNT_COLUMN
      ? file.rows.map(fireflyAccountsNamed)
      : (appExport ? file.rows : rowsThatMoved(file.rows, mapping).about).map((row) =>
          accountsNamedIn(row, column, appExport, mapping),
        );
  const plan = planCsvAccounts(named, here);
  // A guess that lands on some other kind of column is no answer at all. A
  // column somebody chose is refused, so they know to choose another.
  if (asked === undefined && plan.accounts.length > MAX_CSV_ACCOUNT_NAMES) return none;
  assertCsvAccountCount(plan, column);
  const { accounts, rowsWithoutAccount } = plan;
  return { ...preview, accountColumn: column, accounts, rowsWithoutAccount };
}

export type ImportBatchSummary = {
  id: string;
  fileName: string;
  /**
   * What the batch was read from, so the Staged page can say "a Simple Balance
   * file" rather than show a file of JSON as though it were a CSV somebody
   * mapped.
   */
  kind: ImportBatchKind;
  rowCount: number;
  stagedCount: number;
  createdAt: string;
};

export async function listActiveImportBatches(
  actor: Actor,
  input: unknown,
): Promise<Page<ImportBatchSummary>> {
  const query = importBatchListQuerySchema.parse(input);
  const conditions = [eq(importBatches.userId, actor.userId)];
  if (query.cursor) {
    // No filter fingerprint, because this listing has no filters: its schema is
    // `cursor` and `limit`. Adding one means passing `collectionFingerprint(query)`
    // here and to `encodeCursor` below, or the walk resumes into a different
    // collection — which is the defect that member exists to prevent.
    const cursor = decodeCursor(query.cursor, { key: "created", direction: "desc" });
    // To the microsecond and as a row comparison, for the reasons
    // `listAuditEvents` gives: a millisecond marker skips rows that share the
    // boundary's millisecond, and the OR form cannot start an index scan.
    cursorInstant(cursor);
    conditions.push(
      sql`(${importBatches.createdAt}, ${importBatches.id}) < (${cursor.sort}::timestamptz, ${cursor.id}::uuid)`,
    );
  }

  const rows = await getDb()
    .select({
      id: importBatches.id,
      fileName: importBatches.fileName,
      kind: importBatches.kind,
      rowCount: importBatches.rowCount,
      createdAt: importBatches.createdAt,
      cursorSort: instantMarker(importBatches.createdAt),
      stagedCount: sql<number>`count(${stagedTransactions.id})::int`,
    })
    .from(importBatches)
    .innerJoin(
      stagedTransactions,
      and(
        eq(stagedTransactions.importBatchId, importBatches.id),
        eq(stagedTransactions.userId, actor.userId),
        eq(stagedTransactions.status, "staged"),
      ),
    )
    .where(and(...conditions))
    // Both key columns, for the reason given in accounts.ts.
    .groupBy(importBatches.userId, importBatches.id)
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(query.limit + 1);
  const hasMore = rows.length > query.limit;
  const pageRows = rows.slice(0, query.limit);
  return {
    items: pageRows.map(({ cursorSort: _cursorSort, ...row }) => ({
      ...row,
      stagedCount: Number(row.stagedCount),
      createdAt: row.createdAt.toISOString(),
    })),
    nextCursor: hasMore
      ? encodeCursor({
          key: "created",
          direction: "desc",
          sort: pageRows.at(-1)!.cursorSort,
          id: pageRows.at(-1)!.id,
        })
      : null,
  };
}

/**
 * A row of one of our own exports, filed under the accounts it is handed.
 *
 * Those are the one chosen for the import, unless the import was asked to read
 * each row's own (`named`), and then a transfer has both of its sides. Which
 * side an amount sits on comes from the row's type either way, never from which
 * account columns are filled.
 *
 * A row that cannot be made into a draft is still handed back with everything
 * that could be read, because a queue of rows missing one field can be repaired
 * and a queue of blank rows cannot.
 */
function appExportDraft(
  row: Record<string, string>,
  accounts: readonly CsvRowAccount[],
  named: boolean,
): CsvStageRow {
  const onAccounts = row.transaction_type === "transfer" ? accounts : accounts.slice(0, 1);
  const accountIssues = onAccounts.flatMap((account) =>
    "issue" in account ? [account.issue] : [],
  );
  const [accountId, otherAccountId] = accounts.map((account) =>
    "id" in account ? account.id : undefined,
  );
  if (row.simple_balance_format !== APP_CSV_FORMAT) {
    return {
      draft: null,
      issues: [
        {
          field: "simple_balance_format",
          message: "The Simple Balance CSV format marker is missing or unsupported",
        },
      ],
    };
  }
  // Parsed once and validated twice. The two schemas are deliberate — a
  // reference that is too long or the wrong shape costs the reference and not
  // the row's payee, description and notes, same rule as the split below —
  // but the JSON.parse behind them is one string read one time.
  const roundtripJson = (() => {
    try {
      return JSON.parse(row.roundtrip_text_json) as unknown;
    } catch {
      return null;
    }
  })();
  const protectedText = z
    .object({
      payee: z.string().trim().min(1).max(160),
      description: z.string().nullable(),
      notes: z.string().nullable(),
    })
    .safeParse(roundtripJson);
  const roundtripExtras = z
    .object({
      externalId: z.string().max(200).nullable().optional(),
      destinationExternalId: z.string().max(200, atMost("A reference", 200)).nullable().optional(),
      categoryName: z.string().trim().min(1).max(120).nullable().optional(),
    })
    .safeParse(roundtripJson);
  const names = z.array(z.string());
  const { tagNames, legTagNames, links } = z
    .object({
      tagNames: names.optional().catch(undefined),
      legTagNames: z.array(names).optional().catch(undefined),
      links: names.optional().catch(undefined),
    })
    .catch({})
    .parse(roundtripJson);
  const split = parseExportedLegs(row[APP_CSV_LEGS_COLUMN]);
  // The answers for the parts are after the ones for the row's own account.
  const partAccounts = accounts.slice(1);
  const partIssues: CsvStageRow["issues"] = [];
  const legs =
    split &&
    split.map((leg, index) => {
      const tagged = legTagNames?.[index]?.length ? { tagNames: legTagNames[index] } : {};
      if (!("accountName" in leg)) return { ...leg, ...tagged };
      const { accountName, ...share } = leg;
      const account = named ? partAccounts.shift() : undefined;
      if (account && "id" in account) return { ...share, ...tagged, accountId: account.id };
      // Said and left empty, never left out: a part with no account and no
      // category is spending filed under nothing.
      partIssues.push({
        field: `legs.${index}.accountId`,
        message: account
          ? account.issue.message
          : `This part is in "${accountName}", and the import put every row in one account. Choose its account here.`,
      });
      return { ...share, ...tagged, accountId: "" };
    });
  // An unreadable split costs the split, not the row. Returning here threw away
  // the date, payee, amount and account the file stated perfectly clearly, and
  // left somebody an empty row and one complaint; every other unreadable field
  // in this reader keeps what it could read and says what it could not.
  const legIssues =
    legs === null
      ? [
          {
            field: APP_CSV_LEGS_COLUMN,
            message:
              "The split on this row could not be read, so it is staged without one. Divide it again here, or commit it against a single category.",
          },
        ]
      : partIssues;
  const common = {
    date: row.date,
    // The fallbacks go through restoreNeutralizedCell like category_name and
    // external_id beside them: a file written before the JSON column carries
    // the neutralizer's apostrophe in its visible cells, and keeping it filed
    // "'=SUM(...)" under a payee nobody typed.
    payee: protectedText.success
      ? protectedText.data.payee
      : restoreNeutralizedCell(row.payee || ""),
    description: protectedText.success
      ? protectedText.data.description
      : restoreNeutralizedCell(row.description || "") || null,
    // A split says which categories the money went to, one per leg, so the
    // row's single category is left off rather than sent alongside them.
    ...(legs
      ? { legs }
      : {
          categoryId: row.category_id || null,
          // By name, because the id names a category in the ledger the file
          // came from. The name travels in the JSON where the spreadsheet
          // formula neutralizer cannot reach it; the visible column is the
          // fallback for a file written before that, and the apostrophe the
          // neutralizer may have added is taken back off.
          categoryName:
            (roundtripExtras.success ? roundtripExtras.data.categoryName : undefined) ??
            (cleanHumanName(restoreNeutralizedCell(row.category_name || "")) || null),
        }),
    notes: protectedText.success
      ? protectedText.data.notes
      : restoreNeutralizedCell(row.notes || "") || null,
    // Never the source ledger's own primary key, which means nothing here and
    // made the duplicate check key on a foreign identity.
    externalId:
      (roundtripExtras.success ? roundtripExtras.data.externalId : undefined) ||
      restoreNeutralizedCell(row[APP_CSV_EXTERNAL_ID_COLUMN] || "") ||
      null,
    tagNames: tagNames ?? readCsvTags(csvCell(row, APP_CSV_TAGS_COLUMN)),
    links: links ?? csvCell(row, APP_CSV_LINKS_COLUMN).split(/\s+/).filter(Boolean),
  };
  // The JSON alone, because a column of its own would be blank on every row of
  // a file from a release that has none.
  const destinationExternalId = roundtripExtras.data?.destinationExternalId || null;
  const adjustment = row[APP_CSV_ADJUSTMENT_COLUMN] === "yes" ? { adjustment: true } : {};

  if (row.transaction_type === "transfer" && !named) {
    return {
      draft: null,
      partial: {
        type: "transfer",
        sourceAmount: row.source_amount,
        destinationAmount: row.destination_amount,
        destinationExternalId,
        ...common,
      },
      issues: [
        ...legIssues,
        {
          field: "account",
          message:
            "A transfer moves between two accounts and an import chooses one, so pick both here",
        },
      ],
    };
  }

  let candidate: Record<string, unknown>;
  if (row.transaction_type === "transfer") {
    candidate = {
      type: "transfer",
      fromAccountId: accountId,
      toAccountId: otherAccountId,
      sourceAmount: row.source_amount,
      destinationAmount: row.destination_amount,
      destinationExternalId,
      ...common,
    };
    if (accountId && accountId === otherAccountId) {
      accountIssues.push({ field: "account", message: "Transfer accounts must be different" });
    }
  } else if (row.transaction_type === "deposit") {
    candidate = {
      type: "deposit",
      toAccountId: accountId,
      amount: row.destination_amount,
      ...adjustment,
      ...common,
    };
  } else if (row.transaction_type === "withdrawal") {
    candidate = {
      type: "withdrawal",
      fromAccountId: accountId,
      amount: row.source_amount,
      ...adjustment,
      ...common,
    };
  } else {
    return {
      draft: null,
      partial: { ...common },
      issues: [...legIssues, { field: "type", message: "Transaction type is not recognized" }],
    };
  }

  if (!protectedText.success) {
    return {
      draft: null,
      partial: candidate,
      issues: [
        ...legIssues,
        {
          field: "roundtrip_text_json",
          message:
            "The Simple Balance round-trip column cannot be read. Clear it, or export the file again.",
        },
      ],
    };
  }
  const parsed = transactionDraftSchema.safeParse(candidate);
  if (!parsed.success || accountIssues.length) {
    // A side or a part left out has its reason already, and the schema's own
    // sentence about the same blank says less.
    const said = new Set(legIssues.map((issue) => issue.field));
    const unread = (parsed.error?.issues ?? []).filter(
      (issue) =>
        !said.has(issue.path.join(".")) &&
        (!accountIssues.length ||
          !["fromAccountId", "toAccountId"].includes(String(issue.path[0]))),
    );
    return {
      draft: null,
      partial: candidate,
      issues: [
        ...legIssues,
        ...accountIssues,
        ...unread.map((issue) => ({ field: issue.path.join("."), message: issue.message })),
      ],
    };
  }
  return { draft: parsed.data, issues: legIssues };
}

type CsvStageRow = CsvSampleRow;

export type CsvReferenceResolution = {
  accounts: CsvFileAccount[];
  categories: {
    inputName: string;
    resolvedName: string;
    categoryId: string | null;
    kind: CategoryKind;
    resolution: CategoryResolution;
    unarchived: boolean;
  }[];
  payees: {
    inputPayee: string;
    resolvedPayee: string;
    resolution: PayeeResolution;
    /** The other ways the file spells it, where it has any. */
    renamedFrom?: string[];
  }[];
};

const stagedPayee = (row: CsvStageRow) => {
  // A transfer stages as a `partial` rather than a draft, because an import
  // names one account and a transfer needs two; so does any row whose date or
  // amount would not parse. Reading only `draft` skipped every one of them,
  // which is the defect the category resolver below already has fixed — see its
  // `stageTarget`. What was stored stayed right, because `insertImportedStages`
  // canonicalizes a partial on the way in; what was REPORTED did not, and the
  // two are built at different moments. So a Simple Balance export holding a
  // cross-currency transfer for `ACME  Co` showed `ACME  Co` in "As it will be
  // read" and in the MCP sample while the queue held `Acme Co`, and a file of
  // nothing but transfers reported "0 matched and 0 new" while creating payees.
  //
  // A partial holds whatever parsed, and the payee is one of the fields that
  // may not have.
  const payee: unknown = (row.draft ?? row.partial)?.payee;
  return typeof payee === "string" ? payee : null;
};

/** The payee each name in the file is, and whether anything here has it yet. */
async function resolveImportedPayees(
  tx: DbTransaction,
  actor: Actor,
  rows: readonly CsvStageRow[],
): Promise<CsvReferenceResolution["payees"]> {
  // The same query and the same comparator the payee list uses, called rather
  // than written again. Two copies of "which spelling wins" is two places for
  // the answer to drift, and an import filing entries under a spelling the
  // payee screen does not consider canonical is exactly the drift that costs.
  const groupedExisting = new Map<string, PayeeSummary[]>();
  for (const summary of await payeeSummaries(tx, actor)) {
    const group = groupedExisting.get(summary.normalizedName);
    if (group) group.push(summary);
    else groupedExisting.set(summary.normalizedName, [summary]);
  }
  const spelled = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const payee = stagedPayee(row);
    if (payee === null) continue;
    const name = cleanHumanName(payee);
    const normalized = normalizeHumanName(payee);
    const counts = spelled.get(normalized) ?? new Map<string, number>();
    spelled.set(normalized, counts.set(name, (counts.get(name) ?? 0) + 1));
  }
  return [...spelled].map(([normalized, counts]) => {
    const existing = groupedExisting.get(normalized);
    const names = [...counts.keys()];
    // The one most of the rows use, and of two used alike the first: a bank that
    // shouts a name once in a while would otherwise name every entry after it.
    const mostUsed = names.reduce((best, name) =>
      counts.get(name)! > counts.get(best)! ? name : best,
    );
    const resolvedPayee = existing ? cleanHumanName(preferredPayee(existing)!.name) : mostUsed;
    const others = names.filter((name) => name !== resolvedPayee);
    return {
      inputPayee: names[0]!,
      resolvedPayee,
      resolution: existing ? "existing" : "new",
      ...(others.length ? { renamedFrom: others } : {}),
    };
  });
}

const canonicalNames = (payees: CsvReferenceResolution["payees"]) =>
  new Map(payees.map((payee) => [normalizeHumanName(payee.inputPayee), payee.resolvedPayee]));

/** Each row under the spelling its payee resolved to, in whichever of its two shapes it has. */
function canonicalizeImportedPayees(rows: CsvStageRow[], names: ReadonlyMap<string, string>) {
  for (const row of rows) {
    const payee = stagedPayee(row);
    const resolved = payee === null ? undefined : names.get(normalizeHumanName(payee));
    if (!resolved) continue;
    if (row.draft) row.draft = { ...row.draft, payee: resolved };
    else if (row.partial) row.partial = { ...row.partial, payee: resolved };
  }
}

/** A category the file names and the kind its rows say it is, if they say. */
type CategoryAsked = { name: string; inputName: string; kind: CategoryKind | undefined };
type CategorySettled =
  | { issue: string }
  | { resolution: CsvReferenceResolution["categories"][number] };

/**
 * The category each name is here, made or brought back where `mutate` says to.
 *
 * Handed its names rather than the file, so a file naming thousands is settled
 * a batch at a time, each name once.
 */
async function settleImportedCategories(
  tx: DbTransaction,
  actor: Actor,
  asked: readonly CategoryAsked[],
  kind: ImportSource<object>["kind"],
  { mutate, mayMutate }: { mutate: boolean; mayMutate: boolean },
): Promise<CategorySettled[]> {
  if (mutate) await lockCategoryNamespace(tx, actor);
  const categoryRows = await tx
    .select()
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const categoryByName = new Map<string, CategoryRow>();
  for (const category of categoryRows.sort(preferredCategory)) {
    const normalizedName = normalizeHumanName(category.name);
    if (!categoryByName.has(normalizedName)) categoryByName.set(normalizedName, category);
  }
  const settled: CategorySettled[] = [];
  for (const { name, inputName, kind: askedKind } of asked) {
    const existing = categoryByName.get(name);
    if (existing) {
      // A category that already exists keeps its kind, whatever the file's rows
      // wanted. The kind they voted for cannot be used here: a file with a
      // withdrawal row and a deposit row for one name accumulates to `both`,
      // and a `both` handed to a widening rule widened the stored category,
      // which is how a refund stopped lowering a budget after any file that
      // happened to contain both directions. Widening still happens, but only
      // where there is nothing to preserve: creating a category below.
      const unarchived = existing.archivedAt !== null;
      const found = { inputName, resolvedName: existing.name, kind: existing.kind };
      // Bringing an archived category back is a change to the ledger's own
      // records rather than to the review queue. A caller that may only stage
      // leaves the row naming the category and lets the commit, which needs
      // ledger:write, decide.
      if (unarchived && !mayMutate) {
        settled.push({
          resolution: { ...found, categoryId: null, resolution: "deferred", unarchived: false },
        });
        continue;
      }
      if (mutate && unarchived) {
        const [updated] = await tx
          .update(categories)
          .set({ archivedAt: null, version: existing.version + 1, updatedAt: new Date() })
          .where(
            and(
              eq(categories.id, existing.id),
              eq(categories.userId, actor.userId),
              eq(categories.version, existing.version),
            ),
          )
          .returning();
        if (!updated) {
          throw validationError("Category changed while resolving the CSV import");
        }
        await writeAudit(tx, actor, {
          entityType: "category",
          entityId: existing.id,
          operation: `update_from_${kind}`,
          before: serializeRow(existing),
          after: serializeRow(updated),
        });
      }
      settled.push({
        resolution: {
          ...found,
          categoryId: existing.id,
          resolution: unarchived ? "updated" : "existing",
          unarchived,
        },
      });
      continue;
    }

    const parsedCategory = categoryCreateSchema.safeParse({
      name: inputName,
      kind: askedKind ?? "both",
    });
    if (!parsedCategory.success) {
      settled.push({
        issue: parsedCategory.error.issues[0]?.message ?? "That category name cannot be used.",
      });
      continue;
    }

    // A dry run creates nothing, so there is no id to give and the row states
    // the name and the kind the stage will use, as a deferred one does. It
    // would otherwise come back saying nothing about its category at all —
    // which is how the preview reported "Uncategorized" for exactly the
    // categories the real stage was about to create.
    let categoryId: string | null = null;
    if (mutate && mayMutate) {
      const [created] = await tx
        .insert(categories)
        .values({ userId: actor.userId, ...parsedCategory.data })
        .returning();
      categoryId = created.id;
      await writeAudit(tx, actor, {
        entityType: "category",
        entityId: created.id,
        operation: `create_from_${kind}`,
        after: serializeRow(created),
      });
    }
    settled.push({
      resolution: {
        inputName,
        resolvedName: parsedCategory.data.name,
        categoryId,
        kind: parsedCategory.data.kind,
        resolution: mayMutate ? "new" : "deferred",
        unarchived: false,
      },
    });
  }
  return settled;
}

async function categoriesGone(
  tx: DbTransaction,
  actor: Actor,
  settled: readonly CategorySettled[],
): Promise<Set<number>> {
  const ids = settled.map((one) => ("resolution" in one ? one.resolution.categoryId : null));
  const here = new Set(
    (
      await tx
        .select({ id: categories.id })
        .from(categories)
        .where(eq(categories.userId, actor.userId))
    ).map((row) => row.id),
  );
  return new Set(ids.flatMap((id, index) => (id && !here.has(id) ? [index] : [])));
}

/** Points every row at the category it names, as `settle` answers for the names. */
async function resolveImportedCategories(
  rows: CsvStageRow[],
  rawRows: readonly object[],
  source: Pick<ImportSource<object>, "categoryColumn" | "categoryKinds">,
  settle: (asked: CategoryAsked[]) => Promise<CategorySettled[]>,
) {
  const groups = new Map<
    string,
    {
      inputName: string;
      rowIndexes: number[];
      legTargets: { rowIndex: number; legIndex: number }[];
      // How many rows naming this category run each way, so the kind is the
      // direction most of them are rather than an order-dependent first guess.
      deposits: number;
      withdrawals: number;
      // Undefined until some row in the group states a type. A group that ends
      // with none is filed under "both" only if it has to create a category.
      kind: CategoryKind | undefined;
    }
  >();
  const group = (inputName: string, kind: CategoryKind | undefined) => {
    const normalizedName = normalizeHumanName(inputName);
    const existing = groups.get(normalizedName);
    if (existing) {
      // Counted rather than widened. A file holding a purchase and its refund
      // used to make the category cover both directions, and a category
      // covering both agrees with whichever direction it is handed: the refund
      // then credited income, the budget never moved, and every later refund
      // into that category was broken too. So the file's rows vote, and the
      // category is whichever direction most of them are, which is what the
      // category actually is. A refund is the minority direction by
      // construction.
      if (kind === "income") existing.deposits += 1;
      if (kind === "expense") existing.withdrawals += 1;
      existing.kind = kindOfMost(existing);
      return existing;
    }
    const created = {
      inputName,
      rowIndexes: [] as number[],
      legTargets: [] as { rowIndex: number; legIndex: number }[],
      deposits: kind === "income" ? 1 : 0,
      withdrawals: kind === "expense" ? 1 : 0,
      kind,
    };
    groups.set(normalizedName, created);
    return created;
  };

  // A transfer stages as a `partial` rather than a draft, because an import
  // names one account and a transfer needs two. Its category is on that partial
  // and reading only `draft` dropped it, silently, on a cross-ledger restore.
  const stageTarget = (row: CsvStageRow | undefined) => row?.draft ?? row?.partial;

  const writeTarget = (rowIndex: number, patch: Record<string, unknown>) => {
    const row = rows[rowIndex]!;
    if (row.draft) row.draft = { ...row.draft, ...patch } as typeof row.draft;
    else if (row.partial) row.partial = { ...row.partial, ...patch };
  };

  // A row that states no type says nothing about which kind of category may
  // carry it, so it is filed under one and can create one, but never decides
  // one on the strength of saying nothing. A transfer says nothing either: it
  // has no counter-account side, so naming a category on one is a label rather
  // than a direction, and answering "both" here was how a transfer widened
  // whatever category it named.
  const targetKind = (target: { type?: unknown }): CategoryKind | undefined =>
    target.type === "deposit" ? "income" : target.type === "withdrawal" ? "expense" : undefined;

  for (let index = 0; index < rows.length; index += 1) {
    const target = stageTarget(rows[index]);
    if (!target) continue;
    // A split says which categories the money went to, one per leg, and a row
    // carrying both would be refused at commit as a contradiction.
    if (Array.isArray(target.legs)) continue;
    // A row that already resolved to a category this ledger owns keeps it, and
    // the name goes: a draft holding both answers has the name re-applied at
    // commit, which silently undoes a mass edit that cleared the category.
    if (target.categoryId) {
      if (target.categoryName) writeTarget(index, { categoryName: undefined });
      continue;
    }
    const inputName = cleanHumanName(
      // An app export carries the name on the target, restored from the JSON
      // the neutralizer never touched. A mapped file carries it in the column
      // whoever set up the mapping named.
      typeof target.categoryName === "string" && target.categoryName
        ? target.categoryName
        : source.categoryColumn && rawRows[index]
          ? csvCell(rawRows[index] as Record<string, string>, source.categoryColumn)
          : "",
    );
    if (!inputName) continue;
    group(inputName, targetKind(target)).rowIndexes.push(index);
  }

  // A split names a category per leg rather than in a column, so its names are
  // gathered whichever way the file was mapped. Sharing the grouping means two
  // legs and a plain row asking for the same new category create it once, and
  // the preview counts it once.
  for (let index = 0; index < rows.length; index += 1) {
    const target = stageTarget(rows[index]);
    if (!Array.isArray(target?.legs)) continue;
    const kind = targetKind(target);
    for (const [legIndex, leg] of (
      target.legs as {
        categoryId?: string | null;
        categoryName?: string | null;
      }[]
    ).entries()) {
      if (leg.categoryId) continue;
      const inputName = cleanHumanName(leg.categoryName ?? "");
      if (!inputName) continue;
      group(inputName, kind).legTargets.push({ rowIndex: index, legIndex });
    }
  }

  /**
   * Point everything that named this category at the one it resolved to. A
   * leg's name is dropped once it has an id, so nothing downstream has two ways
   * of saying which category it means.
   */
  const assign = (
    group: { rowIndexes: number[]; legTargets: { rowIndex: number; legIndex: number }[] },
    categoryId: string,
  ) => {
    for (const rowIndex of group.rowIndexes) {
      // The name goes with the id, so nothing downstream carries two answers.
      // A staged row keeping both would have the name re-applied at commit and
      // undo a mass edit that cleared the category.
      writeTarget(rowIndex, {
        categoryId,
        categoryName: undefined,
        categoryKind: undefined,
      });
    }
    for (const { rowIndex, legIndex } of group.legTargets) {
      const target = stageTarget(rows[rowIndex]);
      if (!Array.isArray(target?.legs)) continue;
      const legs = (target.legs as Record<string, unknown>[]).map((leg, index) =>
        index === legIndex
          ? { ...leg, categoryId, categoryName: undefined, categoryKind: undefined }
          : leg,
      );
      writeTarget(rowIndex, { legs });
    }
  };

  /**
   * Leave the name where a category cannot be made yet.
   *
   * A `ledger:stage` caller may not create or reopen one, so the row is staged
   * saying which category it wants and the commit, which needs `ledger:write`,
   * makes it. Without this the name is dropped here and the row commits
   * uncategorized.
   */
  const defer = (group: {
    inputName: string;
    rowIndexes: number[];
    legTargets: { rowIndex: number; legIndex: number }[];
    kind: CategoryKind | undefined;
  }) => {
    // The kind travels with the name. The file decided it by counting every row
    // that names this category, and the commit sees one row at a time: without
    // carrying it, a file holding a purchase and its refund created an income
    // category if the refund happened to commit first, filed the purchases
    // against the income counter-account, and left a category no budget could
    // be set on. Which row commits first is not a fact about anybody's money.
    for (const rowIndex of group.rowIndexes) {
      writeTarget(rowIndex, {
        categoryName: group.inputName,
        categoryKind: group.kind,
      });
    }
    // The kind rides on the leg it belongs to, never on the row. Two legs of
    // one split can name two new categories whose votes differ — a purchase
    // beside its refund — and a row-level kind was one slot for two answers:
    // whichever group deferred last overwrote the other, and the commit gave
    // its kind to every leg of the row.
    for (const { rowIndex, legIndex } of group.legTargets) {
      const target = stageTarget(rows[rowIndex]);
      if (!Array.isArray(target?.legs)) continue;
      const legs = (target.legs as Record<string, unknown>[]).map((leg, index) =>
        index === legIndex
          ? { ...leg, categoryName: group.inputName, categoryKind: group.kind }
          : leg,
      );
      writeTarget(rowIndex, { legs });
    }
  };

  // The file's own list, where it has one, over a count of its rows.
  for (const [name, group] of groups) group.kind = source.categoryKinds?.get(name) ?? group.kind;

  const asked = [...groups].map(([name, { inputName, kind }]) => ({ name, inputName, kind }));
  const settled = asked.length ? await settle(asked) : [];
  const resolutions: CsvReferenceResolution["categories"] = [];
  for (const [index, group] of [...groups.values()].entries()) {
    const answer = settled[index]!;
    if ("issue" in answer) {
      for (const rowIndex of [
        ...group.rowIndexes,
        ...group.legTargets.map((target) => target.rowIndex),
      ]) {
        rows[rowIndex]!.issues.push({ field: "category", message: answer.issue });
      }
      continue;
    }
    if (answer.resolution.categoryId) assign(group, answer.resolution.categoryId);
    else defer(group);
    resolutions.push(answer.resolution);
  }

  return resolutions;
}

const draftAccountIds = (draft: TransactionDraft) => [
  ...(draft.type === "deposit"
    ? [draft.toAccountId]
    : draft.type === "withdrawal"
      ? [draft.fromAccountId]
      : [draft.fromAccountId, draft.toAccountId]),
  ...partAccountIds(draft.legs),
];

function earliestByAccount<Row>(
  rows: readonly Row[],
  namedIn: (row: Row) => { name: string }[],
  dateOf: (row: Row) => string | null,
) {
  const earliest = new Map<string, string>();
  for (const row of rows) {
    const date = dateOf(row);
    if (!isoDateSchema.safeParse(date).success) continue;
    for (const { name } of namedIn(row)) {
      const key = normalizeHumanName(name);
      if (date! < (earliest.get(key) ?? "9999-12-31")) earliest.set(key, date!);
    }
  }
  return earliest;
}

/**
 * A dry run's row with the name of an account it would open, and not the id.
 * That id belonged to the rehearsal, and an agent that kept it would be holding
 * one nothing answers to.
 */
function namingOpened(row: CsvStageRow, opened: ReadonlyMap<string, string>): CsvStageRow {
  const named = <T extends object>(fields: T): T =>
    Object.fromEntries(
      Object.entries(fields).map(([field, value]) =>
        /accountId$/i.test(field) && opened.has(value as string)
          ? [field.replace(/Id$/, "Name"), opened.get(value as string)]
          : [field, field === "legs" && Array.isArray(value) ? value.map(named) : value],
      ),
    ) as T;
  return {
    ...row,
    ...(row.draft ? { draft: named(row.draft) } : {}),
    ...(row.partial ? { partial: named(row.partial) } : {}),
  };
}

/** What a file's rows come to, whichever way they are read. */
type CsvReading = Pick<
  ImportSource<CsvRow>,
  "rows" | "about" | "namedIn" | "currencyOf" | "dateOf" | "drafts" | "categoryColumn"
> & {
  openings: CsvOpening[];
  leftOut: Omit<CsvLeftOut, "openingBalances">;
};

const nothingLeftOut = { notMoved: 0, notEntries: 0 };

const appExportReading = (rows: CsvRow[], accountColumn: string | undefined): CsvReading => ({
  rows,
  openings: [],
  leftOut: nothingLeftOut,
  namedIn: accountColumn ? (row) => accountsNamedIn(row, accountColumn, true) : null,
  currencyOf: (row) => accountsNamedIn(row, APP_CSV_ACCOUNT_COLUMN, true)[0]!.currency,
  dateOf: (row) => row.date ?? null,
  drafts: (kept, accountsOf) =>
    kept.map((row) => appExportDraft(row, accountsOf(row), Boolean(accountColumn))),
  categoryColumn: "category_name",
});

function fireflyReading(rows: CsvRow[]): CsvReading {
  return {
    rows,
    openings: fireflyOpenings(rows),
    leftOut: nothingLeftOut,
    namedIn: fireflyAccountsNamed,
    dateOf: fireflyDate,
    drafts: (kept, accountsOf) =>
      kept.map((row) => {
        const { candidate, issues } = fireflyCandidate(row, accountsOf(row));
        return draftOrPartial(candidate, issues);
      }),
    categoryColumn: "category",
  };
}

type CsvLayout = Parameters<typeof csvEntries>[2];

function mappedReading(
  fileRows: CsvRow[],
  headers: readonly string[],
  layout: CsvLayout,
  accountColumn: string | undefined,
): CsvReading {
  const { mapping, decimalSeparator } = layout;
  const { rows, fees, openings, about, ...leftOut } = csvEntries(fileRows, headers, layout);
  const outUnsigned = outIsUnsigned(rows, layout);
  const runsOver = rowsRunOver(fileRows, mapping);
  const { fee, feeCategory } = mapping;
  const feeMapping: CsvMapping | null = fee
    ? {
        date: mapping.date,
        payee: mapping.payee,
        currency: mapping.currency,
        amount: fee,
        positiveAmount: feeIsNegative(fileRows, fee, decimalSeparator) ? "in" : "out",
      }
    : null;
  const feeDraft = (row: CsvRow, accountOf: (row: CsvRow) => CsvRowAccount): CsvStageRow => {
    const [read] = normalizeCsvRows([row], {
      ...layout,
      mapping: feeMapping!,
      runsOver,
      accountOf,
    });
    const reference = csvCell(row, mapping.externalId).trim();
    const said = {
      description: "Fee",
      categoryName: feeCategory,
      // The row it was charged on has the reference itself, and two entries
      // with one between them are one entry seen twice.
      ...(reference ? { externalId: `${cutText(reference, 196)} fee` } : {}),
    };
    return read!.draft
      ? { ...read!, draft: { ...read!.draft, ...said } }
      : { ...read!, partial: { ...read!.partial, ...said } };
  };
  return {
    rows,
    about,
    openings,
    leftOut,
    namedIn: accountColumn ? (row) => accountsNamedIn(row, accountColumn, false, mapping) : null,
    currencyOf: (row) => csvRowCurrency(row, mapping),
    dateOf: (row) => csvRowDate(row, layout),
    drafts: (kept, accountsOf) => {
      const accountOf = (row: CsvRow) => accountsOf(row)[0]!;
      return kept.flatMap((row): CsvStageRow[] =>
        fees.has(row)
          ? [feeDraft(row, accountOf)]
          : normalizeCsvRows([row], { ...layout, outUnsigned, runsOver, accountOf }),
      );
    },
    categoryColumn: mapping.category,
  };
}

/**
 * How the file's dates and amounts are to be read: as asked, or as the whole of
 * their columns settles it.
 *
 * A date either order reads is refused rather than guessed, because it lands on
 * the wrong day and looks right. An amount goes on being read with a point, as
 * it was before anybody could leave this out.
 */
function settledLayout(
  rows: readonly CsvRow[],
  mapping: CsvMapping,
  asked: Partial<Pick<CsvLayout, "dateFormat" | "decimalSeparator">>,
): CsvLayout {
  const { dateFormats, decimalSeparators, dateExample } = readCsvLayout(rows, mapping);
  if (!asked.dateFormat && dateFormats.length > 1) {
    throw validationError(
      dateExample === null
        ? "The dates in this file are not all written in one order. Say which with dateFormat."
        : `The dates in this file can be read more than one way, such as "${dateExample}". Say which with dateFormat.`,
      { field: "dateFormat", dateFormats, ...(dateExample === null ? {} : { dateExample }) },
    );
  }
  return {
    mapping,
    dateFormat: asked.dateFormat ?? dateFormats[0]!,
    decimalSeparator:
      asked.decimalSeparator ?? (decimalSeparators.length > 1 ? "." : decimalSeparators[0]!),
  };
}

/** What each account held before the file starts, and the rows that said so. */
function openingsByAccount(openings: readonly CsvOpening[], namedIn: CsvReading["namedIn"]) {
  const held = new Map<string, { date: string | null; amount: string }>();
  for (const { row, date, amount } of openings) {
    const key = normalizeHumanName(namedIn?.(row)[0]?.name ?? "");
    const before = held.get(key);
    const [first = null] = [before?.date, date].filter((day) => day != null).sort();
    held.set(key, { date: first, amount: before ? addDecimalText(before.amount, amount) : amount });
  }
  return held;
}

export async function stageCsv(
  actor: Actor,
  input: unknown,
  options: {
    mayMutateCategories?: boolean;
    mayCreateAccounts?: boolean;
    onProgress?: (event: ProgressEvent) => void;
  } = {},
) {
  const mayMutateCategories = options.mayMutateCategories ?? true;
  const parsed = csvStageInputSchema.parse(input);
  const maxRows = configuredCsvMaxRows();
  assertCsvWithinSizeLimit(parsed.csv);
  const parsedCsv = await parseCsvFile(
    parsed.csv,
    maxRows,
    headingsIn(parsed.mapping, parsed.accountColumn),
  );
  if (parsedCsv.rowCount > maxRows) {
    throw validationError(
      `CSV exceeds the ${maxRows.toLocaleString("en-US")}-row limit. A larger export can be filtered by date and imported one range at a time.`,
      { field: "csv", limit: maxRows },
    );
  }
  if (
    parsedCsv.errors.some(
      (error) => error.code === "MissingQuotes" || error.code === "InvalidQuotes",
    )
  ) {
    throw validationError(
      "CSV contains malformed quoted data",
      // Through the same helper the preview uses, so an API caller and a person
      // looking at the preview are given the same line number for the same
      // fault rather than Papa Parse's two different bases.
      parsedCsv.errors.map((error) => ({
        ...error,
        row: csvFileLine(error, parsedCsv.linesAbove.length),
      })),
    );
  }
  const { headers, rows: fileRows } = parsedCsv;
  // A dry run too. It answered with every count at zero, and the import after
  // it left an empty batch behind.
  if (!fileRows.length) {
    throw validationError(
      "The file has headings and nothing under them, so there is nothing to import. Export it again for dates that have transactions.",
      { field: "csv" },
    );
  }
  const { accountDecisions = [], mapping } = parsed;
  const appExport = isAppExportCsv(headers);
  // Read by its own reader unless somebody has mapped it by hand, and then too
  // where they name the column that stands for both of its accounts: a page
  // open since before this was read that way sends both.
  const firefly =
    csvProgramOf(headers)?.id === "firefly" &&
    (!mapping || parsed.accountColumn === FIREFLY_ACCOUNT_COLUMN);
  const accountColumn = parsed.accountColumn ?? (firefly ? FIREFLY_ACCOUNT_COLUMN : undefined);
  if (accountColumn) assertAccountColumn(accountColumn, headers, appExport);
  assertMayOpenAccounts(options.mayCreateAccounts, parsed);
  if (!appExport && !firefly && !mapping) {
    throw validationError("Map the columns this file uses");
  }
  const layout = appExport || firefly ? null : settledLayout(fileRows, mapping!, parsed);
  const reading = appExport
    ? appExportReading(fileRows, accountColumn)
    : firefly
      ? fireflyReading(fileRows)
      : mappedReading(fileRows, headers, layout!, accountColumn);
  const { openings, leftOut, ...rest } = reading;
  if (reading.rows.length > maxRows) {
    throw validationError(
      `With an entry for each fee, this file comes to ${reading.rows.length.toLocaleString("en-US")} rows, over the ${maxRows.toLocaleString("en-US")}-row limit. Import one range of dates at a time.`,
      { field: "csv", limit: maxRows, rowCount: reading.rows.length },
    );
  }
  const fileHash = createHash("sha256").update(parsed.csv).digest("hex");
  const idempotencyPayload = {
    fileHash,
    fileName: parsed.fileName,
    defaultAccountId: parsed.defaultAccountId,
    mapping: parsed.mapping,
    // What leaving either out meant before it was worked out, so a retry of a
    // request made then still hashes to the record it left.
    dateFormat: parsed.dateFormat ?? "YMD",
    decimalSeparator: parsed.decimalSeparator ?? ".",
    // Only when sent, for the same reason.
    ...(parsed.accountColumn ? { accountColumn, accountDecisions } : {}),
    ...(parsed.newAccount ? { newAccount: parsed.newAccount } : {}),
  };

  const staged = await stageImport<CsvRow>(
    actor,
    {
      ...parsed,
      ...rest,
      kind: "csv",
      claims: "csv.stage",
      fileHash,
      idempotencyPayload,
      openings: openingsByAccount(openings, reading.namedIn),
      openingRows: openings,
      alreadyHere: async (tx) => {
        const repeated =
          appExport && accountColumn ? await repeatedTransfers(tx, actor, fileRows) : [];
        return new Map([...repeated].map((index) => [index, null]));
      },
      checkAccounts: (plan) => assertCsvAccountCount(plan, accountColumn!),
      foreignCategoryIds: appExport,
      delimiter: parsedCsv.delimiter,
      mapping: (accounts) => ({
        ...mapping,
        ...(accountColumn ? { account: accountColumn } : {}),
        ...(layout
          ? {
              layout: {
                headings: headingsKey(headers),
                accountId: accountColumn
                  ? null
                  : (parsed.defaultAccountId ?? openedForRest(accounts) ?? null),
                dateFormat: layout.dateFormat,
                decimalSeparator: layout.decimalSeparator,
                statusLeftOut: layout.mapping.status
                  ? csvStatusValues(
                      fileRows,
                      layout.mapping.status,
                      layout.mapping.statusMoved,
                    ).flatMap(({ value, moved }) => (moved ? [] : [value]))
                  : [],
              } satisfies StoredLayout["layout"],
            }
          : {}),
      }),
    },
    { mayMutateCategories, onProgress: options.onProgress },
  );
  const { openingBalances = 0, ...report } = staged;
  return { ...report, leftOut: { ...leftOut, openingBalances } satisfies CsvLeftOut };
}

/** What an import has read from its file, for `stageImport` to put in the queue. */
export type ImportSource<Row extends object> = {
  kind: Exclude<ImportBatchKind, "ledger_file">;
  /** The name its idempotency key is claimed under. */
  claims: "csv.stage" | "statement.stage";
  fileName: string;
  fileHash: string;
  idempotencyKey: string;
  idempotencyPayload: object;
  dryRun: boolean;
  /** Every row of the file, each kept on the staged row it becomes. */
  rows: Row[];
  /** What stands for several of them where every account it names can hold a part. */
  splits?: readonly { places: readonly number[]; row: Row }[];
  /** The rows to list the accounts of, where that is more than the ones above. */
  about?: Row[];
  /** The accounts a row names, or null where every row goes to one account. */
  namedIn: ((row: Row) => NamedCsvAccount[]) | null;
  /** The currency a row states, asked where the one above is null. */
  currencyOf?: (row: Row) => string | null;
  /** Whether a transfer's side the file leaves unnamed is the account chosen for it. */
  unnamedSides?: boolean;
  dateOf: (row: Row) => string | null;
  defaultAccountId?: string;
  /** An account to open in place of the one above. */
  newAccount?: ImportNewAccount;
  accountDecisions?: CsvAccountDecision[];
  /** The rows here already, by place, and what is left of each: nothing, or a row. */
  alreadyHere: (tx: DbTransaction) => Promise<ReadonlyMap<number, Row | null>>;
  /** Where a name's rows went last time, by normalized name. */
  known?: (tx: DbTransaction) => Promise<ReadonlyMap<string, string>>;
  /** What the file says each account held before its rows, by normalized name. */
  openings?: ReadonlyMap<string, { date: string | null; amount: string }>;
  /** The rows that say so, where it is rows of the file that do. */
  openingRows?: readonly { row: Row; amount: string }[];
  /**
   * The accounts whose statements the file is, by normalized name, where it says
   * more of them than its rows do. A row may name an account it is not about.
   */
  covered?: ReadonlyMap<string, CoveredAccount>;
  checkAccounts: (plan: CsvAccountPlan) => void;
  drafts: (rows: Row[], accountsOf: (row: Row) => CsvRowAccount[]) => CsvStageRow[];
  categoryColumn?: string;
  /** Which way the file itself says a category runs, by normalized name. */
  categoryKinds?: ReadonlyMap<string, CategoryKind>;
  /** Whether the file's category ids may be another ledger's. */
  foreignCategoryIds: boolean;
  delimiter: string;
  /** What the batch keeps of how the file was read, given where its names went. */
  mapping: (accounts: readonly CsvFileAccount[]) => Record<string, unknown>;
};

/**
 * What a file came to against this ledger before anything was written, and all
 * the writes need of it. Kept whole for a request that has to take up where an
 * earlier one stopped: by then the accounts it opened are here and its first
 * rows are in the queue, and the same questions would be answered differently.
 */
type ImportPlan<Row extends object> = {
  here: AccountHere[];
  accounts: CsvFileAccount[];
  creates: [string, PlannedCreate][];
  /** The rows here already, by place, and what is left of each. */
  alreadyHere: [number, Row | null][];
  /** The splits that are one entry each, by number. A plan kept by 0.2.2 has none. */
  whole?: number[];
  /** The opening balances the books have without a row for them, by place. */
  openingsHeld: { rows: number[]; leftOut: number };
  payees: CsvReferenceResolution["payees"];
};

/**
 * Which of the file's opening balances need no row of their own.
 *
 * An account the import opens starts at what the file says it held, and one
 * here that starts at the same figure need not be told twice. Anywhere else the
 * money is nowhere in the books, so the row goes to the queue like any other,
 * where somebody who has it another way can delete it.
 */
function openingsHeld<Row extends object>(
  { namedIn, defaultAccountId, rows, openingRows = [] }: ImportSource<Row>,
  { here, accounts, creates }: Pick<ImportPlan<Row>, "here" | "accounts" | "creates">,
): ImportPlan<Row>["openingsHeld"] {
  if (!openingRows.length) return { rows: [], leftOut: 0 };
  const opens = new Set(creates.map(([key]) => key));
  const goesTo = new Map(accounts.map((file) => [normalizeHumanName(file.inputName), file]));
  const startsAt = new Map(here.map((account) => [account.id, account.openingBalance]));
  const said = openingRows.map(({ row, amount }) => ({
    row,
    amount,
    key: normalizeHumanName(namedIn?.(row)[0]?.name ?? ""),
  }));
  const totals = new Map<string, string>();
  for (const { key, amount } of said)
    totals.set(key, addDecimalText(totals.get(key) ?? "0", amount));
  const places = new Map(rows.map((row, index) => [row, index]));
  const held: number[] = [];
  let leftOut = 0;
  for (const { row, amount, key } of said) {
    const accountId = key ? goesTo.get(key)?.accountId : defaultAccountId;
    const start = accountId ? startsAt.get(accountId) : undefined;
    const nothingNew =
      new Decimal(amount).isZero() ||
      (start !== undefined && new Decimal(start).equals(totals.get(key)!));
    if (!opens.has(key) && !nothingNew) continue;
    held.push(places.get(row)!);
    if (!opens.has(key)) leftOut += 1;
  }
  return { rows: held, leftOut };
}

/** The file's rows less the ones here already, and what is left of one half here. */
function rowsLeft<Row extends object>(
  { rows, splits = [] }: Pick<ImportSource<Row>, "rows" | "splits">,
  { alreadyHere, whole = [] }: Pick<ImportPlan<Row>, "alreadyHere" | "whole">,
  held: ReadonlySet<number> = new Set(),
) {
  const here = new Map(alreadyHere);
  return withSplitsWhole(rows, splits, whole).flatMap(({ row, place }) => {
    if (held.has(place)) return [];
    const left = here.has(place) ? here.get(place) : row;
    return left ? [left] : [];
  });
}

/** Which splits are one entry each, in the accounts this import has for the names in them. */
function splitsWhole<Row extends object>(
  { splits = [], namedIn, defaultAccountId, newAccount }: ImportSource<Row>,
  { here, accounts, creates, alreadyHere }: Omit<ImportPlan<Row>, "payees" | "openingsHeld">,
) {
  const settled = new Map<string, { id: string; currency: string }>();
  for (const [key, { currency }] of [
    ...creates,
    ...(newAccount ? [["", newAccount] as const] : []),
  ]) {
    settled.set(key, { id: `new:${key}`, currency });
  }
  const byId = new Map(here.map((account) => [account.id, account]));
  for (const [name, id] of [
    ["", defaultAccountId] as const,
    ...accounts.map((file) => [normalizeHumanName(file.inputName), file.accountId] as const),
  ]) {
    const account = byId.get(id ?? "");
    if (account) settled.set(name, account);
  }
  return splitsHeldWhole(
    splits.map(({ places, row }) => ({ places, named: namedIn?.(row) ?? [] })),
    (name) => settled.get(name),
    { here: new Set(alreadyHere.map(([place]) => place)), unsettled: "apart" },
  );
}

/** The file's rows as drafts, in the accounts and under the payees settled for them. */
function draftsOf<Row extends object>(
  source: ImportSource<Row>,
  plan: Pick<ImportPlan<Row>, "here" | "accounts" | "alreadyHere" | "whole" | "openingsHeld">,
  opened: readonly OpenedAccount[],
) {
  const rawRows = rowsLeft(source, plan, new Set(plan.openingsHeld.rows));
  const { namedIn, defaultAccountId } = source;
  const accountOf = csvAccountOf(plan.accounts, plan.here, opened, defaultAccountId);
  const accountsOf = namedIn
    ? (row: Row) => {
        const named = namedIn(row);
        const transfer = accountsRowIsOn(named).length > 1 && !source.unnamedSides;
        return named.map((account) => accountOf(account, transfer));
      }
    : (): CsvRowAccount[] => [accountOf({ name: "", currency: null }, false)];
  return { rawRows, rows: source.drafts(rawRows, accountsOf) };
}

/** The account opened for the rows that name none, once it has been. */
const openedForRest = (accounts: readonly CsvFileAccount[]) =>
  accounts.find((file) => !file.inputName)?.accountId;

/** One range over several, stopping at today: no file has what has not happened, whatever day it says. */
function rangeOver(ranges: readonly CoveredAccount["covers"][], today: string) {
  const said = ranges.flatMap((range) => (range && range.from <= today ? [range] : []));
  const [from] = said.map((range) => range.from).sort();
  const last = said
    .map((range) => range.through)
    .sort()
    .at(-1);
  return from && last ? { from, through: last < today ? last : today } : undefined;
}

/**
 * Keeps which accounts an import was about, the days it covers on each and the
 * balance its bank gave. Reconciling reads it, long after the file has gone.
 *
 * An account the file has a balance for and no line is one nobody was asked
 * about, so it is taken only where an earlier import settled whose number that is.
 */
async function noteCoveredAccounts<Row extends object>(
  tx: DbTransaction,
  actor: Actor,
  source: ImportSource<Row>,
  accounts: readonly CsvFileAccount[],
  importBatchId: string,
) {
  const { namedIn, defaultAccountId } = source;
  // A name nobody has said the account of is here too, and is nobody's.
  const places = new Map(
    accounts.map(({ inputName, accountId }) => [normalizeHumanName(inputName), accountId]),
  );
  if (defaultAccountId && !places.get("")) places.set("", defaultAccountId);
  let covered = source.covered;
  if (!covered) {
    const days = new Map<string, CoveredAccount>();
    for (const row of source.rows) {
      const date = source.dateOf(row);
      const day = isoDateSchema.safeParse(date).success ? date : null;
      for (const { name } of namedIn?.(row) ?? [{ name: "" }]) coverDay(days, name, day);
    }
    covered = days;
  }
  const known = [...covered.keys()].some((name) => !places.has(name))
    ? await source.known?.(tx)
    : undefined;
  const today = todayIn((await getPreferences(actor, tx)).timezone);
  // Two names may be one account here, and an account is noted once: the later
  // balance, over all of the days.
  const byAccount = new Map<string, CoveredAccount>();
  for (const [name, said] of covered) {
    const id = places.has(name) ? places.get(name) : known?.get(name);
    if (!id) continue;
    const { from, through, balance, covers } = byAccount.get(id) ?? { from: null, through: null };
    const days = [from, through, said.from, said.through].flatMap((day) => day ?? []).sort();
    byAccount.set(id, {
      from: days[0] ?? null,
      through: days.at(-1) ?? null,
      balance: [balance, said.balance]
        .flatMap((each) => each ?? [])
        .reduce<CoveredAccount["balance"]>(
          (latest, each) => (latest && latest.date > each.date ? latest : each),
          undefined,
        ),
      covers: rangeOver([covers, said.covers], today),
    });
  }
  if (!byAccount.size) return;
  await lockAccountReferences(tx, actor, [...byAccount.keys()]);
  const here = await tx
    .select({ id: ledgerAccounts.id })
    .from(ledgerAccounts)
    .where(
      and(
        eq(ledgerAccounts.userId, actor.userId),
        inArray(ledgerAccounts.id, [...byAccount.keys()]),
      ),
    );
  if (!here.length) return;
  await tx.insert(statementBalances).values(
    here.map(({ id }) => {
      const { from, through, balance, covers } = byAccount.get(id)!;
      return {
        userId: actor.userId,
        importBatchId,
        accountId: id,
        entriesFrom: from,
        entriesThrough: through,
        coversFrom: covers?.from ?? null,
        coversThrough: covers?.through ?? null,
        balance: balance?.amount ?? null,
        balanceDate: balance?.date ?? null,
      };
    }),
  );
}

/** What opening the accounts a plan creates needs of the file and the ledger. */
const openingsFor = <Row extends object>(
  source: ImportSource<Row>,
  plan: Pick<ImportPlan<Row>, "accounts" | "creates">,
) => ({
  creates: plan.creates,
  alongside: [
    ...plan.accounts.flatMap((file) => file.accountId ?? []),
    ...(source.defaultAccountId ? [source.defaultAccountId] : []),
  ],
  earliest: earliestByAccount(source.rows, source.namedIn ?? (() => [{ name: "" }]), source.dateOf),
  openings: source.openings,
  openedBy: `create_from_${source.kind}`,
});

/** Everything that can refuse an import, with nothing left written. */
async function planImport<Row extends object>(
  tx: DbTransaction,
  actor: Actor,
  source: ImportSource<Row>,
) {
  const { about = source.rows, namedIn, defaultAccountId, accountDecisions, dryRun } = source;
  const here = await accountsForCsv(tx, actor);
  if (defaultAccountId && !here.some((account) => account.id === defaultAccountId)) {
    throw validationError(
      "The account chosen for this file was not found. Choose one of your accounts.",
    );
  }
  const alreadyHere = [...(await source.alreadyHere(tx))];
  let accounts: CsvFileAccount[] = [];
  let creates: ImportPlan<Row>["creates"] = [];
  let whole: number[] = [];
  if (namedIn) {
    // Over the whole file, repeats included, because the preview was: a name
    // only a skipped transfer has was still asked about, and answered.
    const known = await source.known?.(tx);
    const planned = (rows: readonly Row[]) =>
      planCsvAccounts(rows.map(namedIn), here, accountDecisions, known);
    const plan = planned(about);
    source.checkAccounts(plan);
    accounts = plan.accounts;
    creates = [...plan.creates];
    whole = splitsWhole(source, { here, accounts, creates, alreadyHere });
    if (whole.length) {
      // The same accounts, each with the rows it has now that these are one.
      const read = withSplitsWhole(source.rows, source.splits!, whole);
      accounts = planned(read.map(({ row }) => row)).accounts;
    }
    const undecided = accounts.filter((account) => account.resolution === "undecided");
    if (undecided.length && !dryRun) {
      throw validationError(
        `Decide what to do about ${undecided.length === 1 ? `"${undecided[0]!.inputName}"` : `${undecided.length} accounts`} in the file before staging it.`,
        { field: "accountDecisions", count: undecided.length, accounts: undecided },
      );
    }
  }
  if (source.newAccount) {
    const unnamed = (rows: readonly Row[]) =>
      rows.flatMap((row): NamedCsvAccount[] => {
        if (!namedIn) return [{ name: "", currency: source.currencyOf?.(row) ?? null }];
        const named = accountsRowIsOn(namedIn(row));
        const blank = named.find(({ name }) => !name);
        return blank && (named.length === 1 || source.unnamedSides) ? [blank] : [];
      });
    if (about.length && !unnamed(about).length) {
      throw validationError(
        "Every row in this file names its own account, so there is no other to open. Leave newAccount out.",
        { field: "newAccount" },
      );
    }
    // Only what will be put in it: a statement whose every line is here already
    // would otherwise leave an empty account behind, on a plan that counts them.
    const arriving = unnamed(rowsLeft(source, { alreadyHere, whole }));
    const currencies = [...new Set(arriving.flatMap(({ currency }) => currency ?? []))];
    const { name, currency } = source.newAccount;
    if (currencies.length && !currencies.includes(currency)) {
      throw validationError(
        `The file has these rows in ${either(currencies)}, so "${name}" cannot be opened in ${currency}.`,
        { field: "newAccount", currencies },
      );
    }
    if (arriving.length) {
      // Under the blank name its rows have, so everything below that looks an
      // account up by name finds this one.
      accounts = [
        ...accounts,
        {
          inputName: "",
          rowCount: arriving.length,
          currencies,
          resolution: "new",
          accountId: null,
          resolvedName: name,
          message: null,
        },
      ];
      creates = [...creates, ["", source.newAccount]];
    }
  }
  const settled = {
    here,
    accounts,
    creates,
    alreadyHere,
    whole,
    openingsHeld: openingsHeld(source, { here, accounts, creates }),
  };
  const opened = await openCsvAccounts(tx, actor, {
    ...openingsFor(source, settled),
    rehearsal: true,
  });
  const { rows, rawRows } = draftsOf(source, settled, opened);

  const payees = await resolveImportedPayees(tx, actor, rows);
  const plan: ImportPlan<Row> = { ...settled, payees };
  return { plan, opened, rows, rawRows };
}

/** An export restored into another ledger carries category ids that do not
 * exist here. Drop those so the exported category_name can resolve them,
 * instead of importing every row with no category at all. What the rest name is
 * a category matched as surely as one matched by name, and is answered with. */
async function dropForeignCategoryIds(tx: DbTransaction, actor: Actor, rows: CsvStageRow[]) {
  const owned = await tx
    .select({ id: categories.id, name: categories.name, kind: categories.kind })
    .from(categories)
    .where(eq(categories.userId, actor.userId));
  const ownedById = new Map(owned.map((row) => [row.id, row]));
  const matched = new Map<string, CsvReferenceResolution["categories"][number]>();
  for (const row of rows) {
    const { categoryId, categoryName }: { categoryId?: unknown; categoryName?: unknown } =
      row.draft ?? row.partial ?? {};
    if (typeof categoryId !== "string") continue;
    const here = ownedById.get(categoryId);
    if (here) {
      matched.set(here.id, {
        inputName: typeof categoryName === "string" ? categoryName : here.name,
        resolvedName: here.name,
        categoryId: here.id,
        kind: here.kind,
        resolution: "existing",
        unarchived: false,
      });
      continue;
    }
    if (row.draft) row.draft = { ...row.draft, categoryId: null };
    if (row.partial) row.partial = { ...row.partial, categoryId: null };
  }
  return [...matched.values()];
}

/** The categories a file's names came to, and the ones its rows had by id. */
const everyCategory = (
  byId: CsvReferenceResolution["categories"],
  byName: CsvReferenceResolution["categories"],
) => {
  const named = new Set(byName.map(({ categoryId }) => categoryId));
  return [...byId.filter(({ categoryId }) => !named.has(categoryId)), ...byName];
};

/** What the queue makes of an import's rows once every check on one has run. */
type StagedStand = {
  invalidCount: number;
  /** Of the rows with no issue, the ones that look recorded already. */
  duplicateCount: number;
  /** Of the rows the sample shows. */
  first: (Pick<ForeseenStage, "issues"> & { possibleDuplicate: boolean })[];
};

/** How many rows an import shows of what it read. */
const SAMPLE_ROWS = 25;

const stagedInputs = (rows: readonly CsvStageRow[], rawRows: readonly object[]) =>
  rows.map((row, index) => ({
    draft: row.draft ?? row.partial ?? {},
    rawData: rawRows[index],
    initialIssues: row.issues,
  }));

/** How rows nobody has staged would stand. */
function standOf(foreseen: readonly ForeseenStage[], duplicates: ReadonlySet<number>): StagedStand {
  const rows = foreseen.map(({ issues }, place) => ({
    issues,
    possibleDuplicate: duplicates.has(place),
  }));
  const ready = rows.filter(({ issues }) => !issues.length);
  return {
    invalidCount: rows.length - ready.length,
    duplicateCount: ready.filter(({ possibleDuplicate }) => possibleDuplicate).length,
    first: rows.slice(0, SAMPLE_ROWS),
  };
}

/** What an import says about its file, dry run or not. */
function importReport<Row extends object>(
  source: ImportSource<Row>,
  plan: ImportPlan<Row>,
  rows: readonly CsvStageRow[],
  references: Pick<CsvReferenceResolution, "accounts" | "categories">,
  stand: StagedStand,
  shown: (row: CsvStageRow) => CsvStageRow = (row) => row,
) {
  const here = new Set(plan.alreadyHere.map(([place]) => place));
  return {
    fileName: source.fileName,
    rowCount: rows.length,
    validCount: rows.length - stand.invalidCount,
    invalidCount: stand.invalidCount,
    duplicateCount: stand.duplicateCount,
    skippedCount: withSplitsWhole(source.rows, source.splits ?? [], plan.whole ?? []).filter(
      ({ place }) => here.has(place),
    ).length,
    ...(source.openingRows ? { openingBalances: plan.openingsHeld.leftOut } : {}),
    sample: rows
      .slice(0, SAMPLE_ROWS)
      .map((row, index) => ({ ...shown(row), ...stand.first[index]! })),
    referenceResolution: { ...references, payees: plan.payees },
  };
}

type ImportReport = ReturnType<typeof importReport>;
type StagedImport = ImportReport & { importBatchId: string; stagedIds: string[] };

/**
 * Put a file's rows in the queue, or say what doing that would come to.
 *
 * One function for a CSV and a statement, because everything after the read is
 * the same: the accounts the file names, the categories and payees, the batch
 * and the retry.
 */
export async function stageImport<Row extends object>(
  actor: Actor,
  source: ImportSource<Row>,
  options: { mayMutateCategories: boolean; onProgress?: (event: ProgressEvent) => void },
): Promise<ImportReport | StagedImport> {
  const mayMutate = options.mayMutateCategories;
  const total = source.rows.length;

  if (source.dryRun) {
    return rehearse(total, async (read) => {
      const { plan, opened, rows, rawRows, categoryResolution } = await read(async (tx) => {
        const planned = await planImport(tx, actor, source);
        const { rows, rawRows } = planned;
        canonicalizeImportedPayees(rows, canonicalNames(planned.plan.payees));
        const byId = source.foreignCategoryIds ? await dropForeignCategoryIds(tx, actor, rows) : [];
        const byName = await resolveImportedCategories(rows, rawRows, source, (asked) =>
          settleImportedCategories(tx, actor, asked, source.kind, { mutate: false, mayMutate }),
        );
        return { ...planned, categoryResolution: everyCategory(byId, byName) };
      });
      const openedHere = opened.map(
        ([, { id, name, currency }]) => [id, { id, name, currency, archivedAt: null }] as const,
      );
      const broughtBack = new Set(
        categoryResolution.flatMap((each) => (each.unarchived ? (each.categoryId ?? []) : [])),
      );
      const foreseen: ForeseenStage[] = [];
      for (const chunk of chunksOf(stagedInputs(rows, rawRows))) {
        foreseen.push(
          ...(await read((tx) => {
            seedCanonicalPayeeCache(tx, canonicalNames(plan.payees));
            return foreseeImportedStages(
              tx,
              actor,
              chunk,
              (here) => ({
                ...here,
                accounts: new Map([...here.accounts, ...openedHere]),
                categories: new Map(
                  [...here.categories].map(([id, category]) => [
                    id,
                    broughtBack.has(id) ? { ...category, archivedAt: null } : category,
                  ]),
                ),
              }),
              mayMutate,
            );
          })),
        );
      }
      const duplicates = await read((tx) => foreseenDuplicates(tx, actor, foreseen));
      const names = new Map(opened.map(([, account]) => [account.id, account.name]));
      return importReport(
        source,
        plan,
        rows,
        { accounts: plan.accounts, categories: categoryResolution },
        standOf(foreseen, duplicates),
        (row) => namingOpened(row, names),
      );
    });
  }

  const { answer, replayed } = await inBatches<StagedImport>(
    {
      actor,
      operation: source.claims,
      key: source.idempotencyKey,
      payload: source.idempotencyPayload,
      rows: total,
      unfinished: (written) => ({
        message: `${written.toLocaleString("en-US")} of ${total.toLocaleString("en-US")} rows are in Staged from before that. Stage the same file again to finish: none is staged twice.`,
        forAgent: `${written} of ${total} rows are in Staged from before that. Send the same call again, with the same idempotencyKey, to finish the rest: none is staged twice.`,
      }),
    },
    async (batches) => {
      const plan = await batches.plan((read) =>
        read(async (tx) => (await planImport(tx, actor, source)).plan),
      );
      const opened = plan.creates.length
        ? await batches.write("accounts", (tx) =>
            openCsvAccounts(tx, actor, { ...openingsFor(source, plan), rehearsal: false }),
          )
        : [];
      const openedIds = new Map(opened.map(([key, account]) => [key, account.id]));
      const accounts = plan.accounts.map((file) => ({
        ...file,
        accountId: openedIds.get(normalizeHumanName(file.inputName)) ?? file.accountId,
      }));

      const { rows, rawRows } = draftsOf(source, plan, opened);
      const names = canonicalNames(plan.payees);
      canonicalizeImportedPayees(rows, names);
      const categoriesById = source.foreignCategoryIds
        ? await batches.read((tx) => dropForeignCategoryIds(tx, actor, rows))
        : [];
      const accountIds = [
        ...new Set(rows.flatMap((row) => (row.draft ? draftAccountIds(row.draft) : []))),
      ];
      const categoriesByName = await resolveImportedCategories(
        rows,
        rawRows,
        source,
        async (asked) => {
          const settle = async (tx: DbTransaction, names: readonly CategoryAsked[]) => {
            // Preserve the global mutation lock order: account references
            // first, then the category namespace, then the payees the rows
            // take below.
            await lockAccountReferences(tx, actor, accountIds);
            return settleImportedCategories(tx, actor, names, source.kind, {
              mutate: true,
              mayMutate,
            });
          };
          const settled: CategorySettled[] = [];
          for (const [index, chunk] of chunksOf(asked).entries()) {
            settled.push(
              ...(await batches.write(`categories-${index}`, (tx) => settle(tx, chunk))),
            );
          }
          // What an earlier try made may have gone since: deleting the rows it
          // staged, or filing them elsewhere, takes a category nothing else
          // names, and the rest of the file would arrive naming one that is not
          // here. Each round is recorded like any other step, by name, because
          // the next try may find more of them gone than this one did.
          for (let round = 0; batches.divided; round += 1) {
            const gone = await batches.read((tx) => categoriesGone(tx, actor, settled));
            if (!gone.size) break;
            const names = asked.filter((_, index) => gone.has(index)).slice(0, BATCH_ROWS);
            const again = await batches.write(`categories-again-${round}`, async (tx) => {
              const answers = await settle(tx, names);
              return names.map(({ name }, index) => ({ name, answer: answers[index]! }));
            });
            for (const { name, answer } of again) {
              settled[asked.findIndex((one) => one.name === name)] = answer;
            }
          }
          return settled;
        },
      );

      const importBatchId = await batches.write("batch", async (tx) => {
        const [batch] = await tx
          .insert(importBatches)
          .values({
            userId: actor.userId,
            fileName: source.fileName,
            fileHash: source.fileHash,
            delimiter: source.delimiter,
            mapping: source.mapping(accounts),
            kind: source.kind,
            rowCount: rows.length,
          })
          .returning();
        await writeAudit(tx, actor, {
          entityType: "import_batch",
          entityId: batch.id,
          operation: "create",
          after: serializeRow(batch),
        });
        await noteCoveredAccounts(tx, actor, source, accounts, batch.id);
        return batch.id;
      });

      const stagedIds: string[] = [];
      const counter = source.kind === "csv" ? csvRowsStaged : statementRowsStaged;
      const inputs = stagedInputs(rows, rawRows).map((input) => ({ ...input, importBatchId }));
      for (const [index, chunk] of chunksOf(inputs).entries()) {
        const before = stagedIds.length;
        const ids = await batches.write(
          `rows-${index}`,
          async (tx) => {
            seedCanonicalPayeeCache(tx, names);
            const staged = await insertImportedStages(
              tx,
              actor,
              chunk,
              (event) =>
                options.onProgress?.({
                  ...event,
                  done: before + event.done,
                  total: inputs.length,
                }),
              { auditOperation: `create_from_${source.kind}` },
            );
            // Rows placed in the queue, which is what an import costs this
            // deployment: a file that staged four thousand rows counts four
            // thousand, for the same reason a mass edit counts rows.
            countAfterCommit(tx, () => counter.inc(staged.length));
            return staged.map((row) => row.id);
          },
          { rows: (written) => written.length },
        );
        stagedIds.push(...ids);
      }
      const stand = await batches.read((tx) =>
        importedStagesStand(tx, actor, importBatchId, stagedIds.slice(0, SAMPLE_ROWS)),
      );
      return {
        ...importReport(
          source,
          plan,
          rows,
          { accounts, categories: everyCategory(categoriesById, categoriesByName) },
          stand,
        ),
        importBatchId,
        stagedIds,
      };
    },
  );
  if (!replayed) return answer;
  // A record from before accounts were read has neither field, and the tool's
  // output schema asks for both.
  const { skippedCount, referenceResolution, ...rest } = answer as Omit<
    typeof answer,
    "skippedCount" | "referenceResolution"
  > & {
    skippedCount?: number;
    referenceResolution: Omit<CsvReferenceResolution, "accounts"> &
      Partial<Pick<CsvReferenceResolution, "accounts">>;
  };
  return {
    ...rest,
    skippedCount: skippedCount ?? 0,
    referenceResolution: { ...referenceResolution, accounts: referenceResolution.accounts ?? [] },
  };
}

/**
 * Every column an export writes, in order.
 *
 * A populated file takes its header from the first row's keys. An empty one has
 * no first row, so it takes them from here, and the two have to agree — which
 * is why this list sits beside the row builder rather than anywhere else.
 */
const APP_CSV_EXPORT_COLUMNS = [
  "simple_balance_format",
  "transaction_id",
  "transaction_type",
  "date",
  "payee",
  "description",
  "category_id",
  "category_name",
  APP_CSV_EXTERNAL_ID_COLUMN,
  "legs_json",
  "notes",
  "roundtrip_text_json",
  APP_CSV_ACCOUNT_COLUMN,
  APP_CSV_TAGS_COLUMN,
  APP_CSV_LINKS_COLUMN,
  APP_CSV_ADJUSTMENT_COLUMN,
  "source_account_id",
  "source_account_name",
  "source_amount",
  "source_currency",
  "destination_account_id",
  "destination_account_name",
  "destination_amount",
  "destination_currency",
  "effective_rate",
] as const;

/**
 * The limits are the transport's: the route's download takes
 * `CSV_EXPORT_MAX_ROWS` and nothing else, and the MCP tool, whose reply lands in
 * a model's context, far smaller ones (`MCP_CSV_EXPORT_MAX_ROWS` and
 * `MCP_CSV_EXPORT_MAX_CHARACTERS`). Over either the export is refused, never
 * cut. The size is a limit of its own because a row is not a size: notes run
 * to four thousand characters and travel twice, in `notes` and again in
 * `roundtrip_text_json`, so a hundred rows can be a hundred times a hundred
 * rows.
 */
const tagNamesOf = (tagged: { tags: { name: string }[] }) => tagged.tags.map((tag) => tag.name);

export async function exportTransactionsCsv(
  actor: Actor,
  query: unknown,
  limits: { maxRows: number; maxCharacters?: number } = { maxRows: CSV_EXPORT_MAX_ROWS },
) {
  // An export is the whole filtered set, so the caller's window into it is
  // dropped. Left in, a `page` would start the walk partway down and quietly
  // leave the earlier rows out of the file. The walk also runs in the one order
  // a cursor can resume.
  const window = {
    ...(query as object),
    page: 1,
    cursor: undefined,
    sort: "date" as const,
    direction: "desc" as const,
    limit: 200,
    // Never the deleted ones, whatever the view being exported was showing. A
    // deleted entry is void: its postings net to zero and it is not part of the
    // balance. The file carries no column saying so, so including it would put
    // a row indistinguishable from live money in front of the importer, and
    // reading the file back would raise the voided amount from the dead.
    includeDeleted: false,
  };
  const all = await listAllTransactions(actor, window, limits.maxRows);

  const rows = all.map((transaction) => ({
    simple_balance_format: APP_CSV_FORMAT,
    transaction_id: transaction.id,
    transaction_type: transaction.type,
    date: transaction.date,
    payee: transaction.payee,
    description: transaction.description,
    category_id: transaction.categoryId,
    category_name: transaction.category?.name,
    [APP_CSV_EXTERNAL_ID_COLUMN]: transaction.externalId,
    // A split, by the name of each part's category or account. Leg ids and
    // category ids mean nothing in the ledger this file is read into, exactly
    // as account ids do not, so the names are what travel and the import
    // matches or creates them.
    //
    // The key is always present, even for rows that are not splits, because the
    // header row is taken from the first row's keys and a file whose first
    // transaction happens not to be split would otherwise lose the column for
    // every row after it.
    legs_json: transaction.legs.length
      ? JSON.stringify(
          transaction.legs.map(({ amount, note, category, account, externalId }) =>
            account
              ? { accountName: account.name, amount, note, ...(externalId ? { externalId } : {}) }
              : { categoryName: category?.name ?? null, amount, note },
          ),
        )
      : "",
    notes: transaction.notes,
    // Everything the visible columns cannot carry exactly. The spreadsheet
    // formula neutralizer rewrites a cell beginning with =, +, - or @, which is
    // right for a person opening the file and wrong for a value read back
    // mechanically: a category named "-Reimbursements" grew an apostrophe on
    // every round trip and became a second category each time.
    roundtrip_text_json: JSON.stringify({
      payee: transaction.payee,
      description: transaction.description,
      notes: transaction.notes,
      categoryName: transaction.category?.name ?? null,
      externalId: transaction.externalId ?? null,
      ...(transaction.destinationExternalId
        ? { destinationExternalId: transaction.destinationExternalId }
        : {}),
      ...(transaction.tags.length ? { tagNames: tagNamesOf(transaction) } : {}),
      ...(transaction.legs.some((leg) => leg.tags.length)
        ? { legTagNames: transaction.legs.map(tagNamesOf) }
        : {}),
      ...(transaction.links.length ? { links: transaction.links } : {}),
    }),
    [APP_CSV_ACCOUNT_COLUMN]: (transaction.sourceAccount ?? transaction.destinationAccount)?.name,
    [APP_CSV_TAGS_COLUMN]: tagNamesOf(transaction).join(", "),
    [APP_CSV_LINKS_COLUMN]: transaction.links.join(" "),
    [APP_CSV_ADJUSTMENT_COLUMN]: transaction.adjustment ? "yes" : "",
    source_account_id: transaction.sourceAccountId,
    source_account_name: transaction.sourceAccount?.name,
    source_amount: transaction.sourceAmount,
    source_currency: transaction.sourceCurrency,
    destination_account_id: transaction.destinationAccountId,
    destination_account_name: transaction.destinationAccount?.name,
    destination_amount: transaction.destinationAmount,
    destination_currency: transaction.destinationCurrency,
    effective_rate: transaction.effectiveRate,
  }));
  const csv = rowsToCsv(
    rows,
    [
      "payee",
      "description",
      "category_name",
      APP_CSV_EXTERNAL_ID_COLUMN,
      "notes",
      APP_CSV_ACCOUNT_COLUMN,
      APP_CSV_TAGS_COLUMN,
      "source_account_name",
      "destination_account_name",
    ],
    // The columns an export matching nothing still has to write. Taken from
    // the same list the rows are built from, so a column added above appears
    // in an empty file too rather than only in a populated one.
    APP_CSV_EXPORT_COLUMNS,
  );
  if (limits.maxCharacters !== undefined && csv.length > limits.maxCharacters) {
    throw validationError(
      `That export is ${csv.length.toLocaleString("en-US")} characters across ${rows.length} transactions, and ${limits.maxCharacters.toLocaleString("en-US")} is the most one call carries. Narrow it with a start and end date and export one range at a time.`,
      { limit: limits.maxCharacters, characters: csv.length, rowCount: rows.length },
    );
  }
  return {
    csv,
    rowCount: rows.length,
    // Dated in the person's own timezone, not the server's. `common.md` puts
    // every "today" in this product through `todayIn`; the route once dated
    // the download by the server clock, so somebody at UTC+13 downloading at
    // 09:00 got yesterday's date on the file. Named here rather than by the
    // route, as `exportLedgerFile` names its file, so `export_transactions_csv`
    // hands an agent the name the browser saves under instead of each surface
    // composing its own.
    fileName: `transactions-${todayIn((await getPreferences(actor)).timezone)}.csv`,
  };
}

import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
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
  csvCell,
  csvFileLine,
  csvPreviewInputSchema,
  csvRowDate,
  csvStageInputSchema,
  importBatchListQuerySchema,
  isAppExportCsv,
  normalizeCsvRows,
  parseExportedLegs,
  restoreNeutralizedCell,
  rowsToCsv,
  suggestCsvAccountColumn,
  MAX_CSV_ACCOUNT_NAMES,
  type CsvAccountDecision,
  type CsvAccountsPreview,
  type CsvFileAccount,
  type CsvPreview,
  type CsvRowAccount,
  type CsvSampleRow,
  type CategoryResolution,
  type PayeeResolution,
} from "../../shared/csv.js";
import { getDb, type DbTransaction, withTransaction } from "../db/client.js";
import { expectRows } from "../db/fair-share.js";
import { categories, importBatches, stagedTransactions, type CategoryRow } from "../db/schema.js";
import {
  configuredCsvMaxBytes,
  configuredCsvMaxRows,
  CSV_EXPORT_MAX_ROWS,
} from "../config-limits.js";
import { parseCsvFile, previewCsvFile } from "../csv-parse.js";
import { AppError, validationError } from "./errors.js";
import {
  accountsForCsv,
  accountsNamedIn,
  assertAccountColumn,
  assertCsvAccountCount,
  planCsvAccounts,
  repeatedTransfers,
  settleCsvAccounts,
  type CsvAccountPlan,
  type NamedCsvAccount,
} from "./csv-accounts.js";
import { accountFreeze, assertAccountsWritable } from "./accounts.js";
import {
  countAfterCommit,
  getIdempotent,
  lockAccountReferences,
  lockCategoryNamespace,
  lockIdempotencyKey,
  lockPayeeNamespace,
  serializeRow,
  setIdempotent,
  writeAudit,
} from "./helpers.js";
import { cursorInstant, decodeCursor, encodeCursor, instantMarker } from "./cursor.js";
import { cleanHumanName, normalizeHumanName } from "../../shared/names.js";
import { todayIn } from "../../shared/recurrence-dates.js";
import { getPreferences } from "./preferences.js";
import type { ProgressEvent } from "../../shared/progress.js";
import { payeeSummaries, preferredPayee, seedCanonicalPayeeCache } from "./payees.js";
import { preferredCategory } from "./categories.js";
import { insertImportedStages } from "./staging.js";
import { ACCOUNT_UNAVAILABLE, listAllTransactions } from "./transactions.js";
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

/**
 * The preview with every account the file names and what each would land in.
 *
 * The rest reads the first twenty-five rows; this reads the whole file, because
 * a name first met on row four thousand is a question for the person like any
 * other. A file over the row cap lists none: the stage refuses it whatever is
 * decided.
 */
export async function previewCsvAccounts(
  actor: Actor,
  input: unknown,
): Promise<CsvPreview & CsvAccountsPreview> {
  const { csv, accountColumn: asked } = csvPreviewInputSchema.parse(input);
  assertCsvWithinSizeLimit(csv);
  const preview = await previewCsvFile(csv);
  const { headers, simpleBalanceExport: appExport } = preview;
  const column = asked === undefined ? suggestCsvAccountColumn(headers) : asked;
  const none = { ...preview, accountColumn: null, accounts: [], rowsWithoutAccount: 0 };
  if (column === null) return none;
  assertAccountColumn(column, headers, appExport);
  const { rows } = await parseCsvFile(csv, configuredCsvMaxRows());
  const here = await withTransaction(undefined, (tx) => accountsForCsv(tx, actor));
  const plan = planCsvAccounts(
    rows.map((row) => accountsNamedIn(row, column, appExport)),
    here,
  );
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
  const accountIssues = accounts.flatMap((account) => ("issue" in account ? [account.issue] : []));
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
      categoryName: z.string().trim().min(1).max(120).nullable().optional(),
    })
    .safeParse(roundtripJson);
  const legs = parseExportedLegs(row[APP_CSV_LEGS_COLUMN]);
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
      : [];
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
  };

  if (row.transaction_type === "transfer" && !named) {
    return {
      draft: null,
      partial: {
        type: "transfer",
        sourceAmount: row.source_amount,
        destinationAmount: row.destination_amount,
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
      ...common,
    };
  } else if (row.transaction_type === "withdrawal") {
    candidate = {
      type: "withdrawal",
      fromAccountId: accountId,
      amount: row.source_amount,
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
    // A side left out has its reason in `accountIssues`, and the schema's own
    // sentence about the same blank says less.
    const unread = (parsed.error?.issues ?? []).filter(
      (issue) =>
        !accountIssues.length || !["fromAccountId", "toAccountId"].includes(String(issue.path[0])),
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
  }[];
};

async function canonicalizeImportedPayees(tx: DbTransaction, actor: Actor, rows: CsvStageRow[]) {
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
  const canonicalByName = new Map<string, string>();
  for (const [normalizedName, payees] of groupedExisting) {
    canonicalByName.set(normalizedName, cleanHumanName(preferredPayee(payees)!.name));
  }
  const existingNames = new Set(canonicalByName.keys());
  const resolutionByName = new Map<string, CsvReferenceResolution["payees"][number]>();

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
  for (const row of rows) {
    const target = row.draft ?? row.partial;
    // A partial is `Record<string, unknown>`: it holds whatever parsed, and the
    // payee is one of the fields that may not have.
    if (!target || typeof target.payee !== "string") continue;
    const inputPayee = target.payee;
    const normalized = normalizeHumanName(inputPayee);
    const resolvedPayee = canonicalByName.get(normalized) ?? cleanHumanName(inputPayee);
    if (!canonicalByName.has(normalized)) {
      canonicalByName.set(normalized, resolvedPayee);
    }
    // Back to whichever of the two this row has, never to both.
    if (row.draft) row.draft = { ...row.draft, payee: resolvedPayee };
    else if (row.partial) row.partial = { ...row.partial, payee: resolvedPayee };
    if (!resolutionByName.has(normalized)) {
      resolutionByName.set(normalized, {
        inputPayee: cleanHumanName(inputPayee),
        resolvedPayee,
        resolution: existingNames.has(normalized) ? "existing" : "new",
      });
    }
  }

  return {
    resolutions: [...resolutionByName.values()],
    canonicalByName,
  };
}

async function resolveImportedCategories(
  tx: DbTransaction,
  actor: Actor,
  rows: CsvStageRow[],
  rawRows: readonly object[],
  source: Pick<ImportSource<object>, "kind" | "categoryColumn" | "categoryKinds">,
  categoryRows: CategoryRow[],
  mutate: boolean,
  mayMutateCategories: boolean,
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
      existing.kind =
        existing.deposits === 0 && existing.withdrawals === 0
          ? undefined
          : existing.withdrawals >= existing.deposits
            ? "expense"
            : "income";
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

  const categoryByName = new Map<string, CategoryRow>();
  for (const category of [...categoryRows].sort(preferredCategory)) {
    const normalizedName = normalizeHumanName(category.name);
    if (!categoryByName.has(normalizedName)) {
      categoryByName.set(normalizedName, category);
    }
  }
  const resolutions: CsvReferenceResolution["categories"] = [];

  for (const [normalizedName, group] of groups) {
    const existing = categoryByName.get(normalizedName);
    if (existing) {
      // A category that already exists keeps its kind, whatever the file's rows
      // wanted. The accumulated `group.kind` cannot be used here: a file with a
      // withdrawal row and a deposit row for one name accumulates to `both`,
      // and a `both` handed to a widening rule widened the stored category,
      // which is how a refund stopped lowering a budget after any file that
      // happened to contain both directions. Widening still happens, but only
      // where there is nothing to preserve: creating a category below.
      const resolvedKind = existing.kind;
      const unarchived = existing.archivedAt !== null;
      const needsUpdate = unarchived;
      // Bringing an archived category back is a change to the ledger's own
      // records rather than to the review queue. A caller that may only stage
      // leaves the row naming the category and lets the commit, which needs
      // ledger:write, decide.
      if (needsUpdate && !mayMutateCategories) {
        defer(group);
        resolutions.push({
          inputName: group.inputName,
          resolvedName: existing.name,
          categoryId: null,
          kind: resolvedKind,
          resolution: "deferred",
          unarchived: false,
        });
        continue;
      }
      let resolved = existing;
      if (mutate && needsUpdate) {
        const [updated] = await tx
          .update(categories)
          .set({
            kind: resolvedKind,
            archivedAt: null,
            version: existing.version + 1,
            updatedAt: new Date(),
          })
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
          operation: `update_from_${source.kind}`,
          before: serializeRow(existing),
          after: serializeRow(updated),
        });
        resolved = updated;
      }
      assign(group, existing.id);
      resolutions.push({
        inputName: group.inputName,
        resolvedName: resolved.name,
        categoryId: resolved.id,
        kind: resolvedKind,
        resolution: needsUpdate ? "updated" : "existing",
        unarchived,
      });
      continue;
    }

    const parsedCategory = categoryCreateSchema.safeParse({
      name: group.inputName,
      kind: group.kind ?? "both",
    });
    if (!parsedCategory.success) {
      const message =
        parsedCategory.error.issues[0]?.message ?? "That category name cannot be used.";
      for (const rowIndex of [
        ...group.rowIndexes,
        ...group.legTargets.map((target) => target.rowIndex),
      ]) {
        rows[rowIndex]!.issues.push({ field: "category", message });
      }
      continue;
    }

    let categoryId: string | null = null;
    // A dry run creates nothing, so there is no id to assign and the row would
    // otherwise come back saying nothing about its category at all — which is
    // how the preview reported "Uncategorized" for exactly the categories the
    // real stage was about to create. Deferring here states the name and the
    // kind the stage will use, and writes nothing, because nothing is written
    // in a dry run.
    if (!mayMutateCategories || !mutate) defer(group);
    if (mutate && mayMutateCategories) {
      const [created] = await tx
        .insert(categories)
        .values({ userId: actor.userId, ...parsedCategory.data })
        .returning();
      categoryId = created.id;
      await writeAudit(tx, actor, {
        entityType: "category",
        entityId: created.id,
        operation: `create_from_${source.kind}`,
        after: serializeRow(created),
      });
      assign(group, categoryId);
    }
    resolutions.push({
      inputName: group.inputName,
      resolvedName: parsedCategory.data.name,
      categoryId,
      kind: parsedCategory.data.kind,
      resolution: mayMutateCategories ? "new" : "deferred",
      unarchived: false,
    });
  }

  return resolutions;
}

const draftAccountIds = (draft: TransactionDraft) =>
  draft.type === "deposit"
    ? [draft.toAccountId]
    : draft.type === "withdrawal"
      ? [draft.fromAccountId]
      : [draft.fromAccountId, draft.toAccountId];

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
  const named = <T extends object>(fields: T) =>
    Object.fromEntries(
      Object.entries(fields).map(([field, value]) =>
        field.endsWith("AccountId") && opened.has(value as string)
          ? [field.replace(/Id$/, "Name"), opened.get(value as string)]
          : [field, value],
      ),
    );
  return {
    ...row,
    ...(row.draft ? { draft: named(row.draft) as TransactionDraft } : {}),
    ...(row.partial ? { partial: named(row.partial) } : {}),
  };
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
  const parsedCsv = await parseCsvFile(parsed.csv, maxRows);
  if (parsedCsv.rowCount > maxRows) {
    throw validationError(
      `CSV exceeds the ${maxRows}-row limit. A larger export can be filtered by date and imported one range at a time.`,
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
      parsedCsv.errors.map((error) => ({ ...error, row: csvFileLine(error) })),
    );
  }
  const { accountColumn, accountDecisions = [], mapping } = parsed;
  const appExport = isAppExportCsv(parsedCsv.headers);
  if (accountColumn) assertAccountColumn(accountColumn, parsedCsv.headers, appExport);
  if (
    options.mayCreateAccounts === false &&
    accountDecisions.some((decision) => decision.action === "create")
  ) {
    throw validationError(
      "Opening an account needs ledger:write. Match the name to an account here, or leave its rows for review.",
      { field: "accountDecisions" },
    );
  }
  if (!appExport && !mapping) throw validationError("Map the columns this file uses");
  const fileHash = createHash("sha256").update(parsed.csv).digest("hex");
  const idempotencyPayload = {
    fileHash,
    fileName: parsed.fileName,
    defaultAccountId: parsed.defaultAccountId,
    mapping: parsed.mapping,
    dateFormat: parsed.dateFormat,
    decimalSeparator: parsed.decimalSeparator,
    // Only when sent, so a retry of a request made before these existed still
    // hashes to the record it left.
    ...(accountColumn ? { accountColumn, accountDecisions } : {}),
  };

  const { rows } = parsedCsv;
  const namedIn = accountColumn
    ? (row: Record<string, string>) => accountsNamedIn(row, accountColumn, appExport)
    : null;
  return stageImport(
    actor,
    {
      ...parsed,
      kind: "csv",
      claims: "csv.stage",
      fileHash,
      idempotencyPayload,
      rows,
      namedIn,
      dateOf: (row) =>
        appExport ? row.date : mapping ? csvRowDate(row, { ...parsed, mapping }) : null,
      alreadyHere: async (tx) => {
        const repeated = accountColumn ? await repeatedTransfers(tx, actor, rows) : [];
        return new Map([...repeated].map((index) => [index, null]));
      },
      checkAccounts: (plan) => assertCsvAccountCount(plan, accountColumn!),
      drafts: (kept, accountsOf) =>
        appExport
          ? kept.map((row) => appExportDraft(row, accountsOf(row), Boolean(accountColumn)))
          : normalizeCsvRows(kept, {
              ...parsed,
              mapping: mapping!,
              accountOf: (row) => accountsOf(row)[0]!,
            }),
      categoryColumn: appExport ? "category_name" : mapping?.category,
      foreignCategoryIds: appExport,
      delimiter: parsedCsv.delimiter,
      mapping: () => ({ ...mapping, ...(accountColumn ? { account: accountColumn } : {}) }),
    },
    { mayMutateCategories, onProgress: options.onProgress },
  );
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
  /** The accounts a row names, or null where every row goes to one account. */
  namedIn: ((row: Row) => NamedCsvAccount[]) | null;
  /** Whether a transfer's side the file leaves unnamed is the account chosen for it. */
  unnamedSides?: boolean;
  dateOf: (row: Row) => string | null;
  defaultAccountId?: string;
  accountDecisions?: CsvAccountDecision[];
  /** The rows here already, by place, and what is left of each: nothing, or a row. */
  alreadyHere: (tx: DbTransaction) => Promise<ReadonlyMap<number, Row | null>>;
  /** Where a name's rows went last time, by normalized name. */
  known?: (tx: DbTransaction) => Promise<ReadonlyMap<string, string>>;
  /** What the file says each account held before its rows, by normalized name. */
  openings?: ReadonlyMap<string, { date: string | null; amount: string }>;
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
  transaction?: DbTransaction,
) {
  const { rows: fileRows, namedIn, defaultAccountId, accountDecisions, dryRun } = source;
  let replayed = false;
  expectRows(fileRows.length);
  const outcome = await withTransaction(transaction, async (tx) => {
    if (!dryRun) {
      await lockIdempotencyKey(tx, actor, source.claims, source.idempotencyKey);
      const existing = await getIdempotent<{
        fileName: string;
        rowCount: number;
        validCount: number;
        invalidCount: number;
        skippedCount?: number;
        sample: unknown[];
        referenceResolution: Omit<CsvReferenceResolution, "accounts"> &
          Partial<Pick<CsvReferenceResolution, "accounts">>;
        importBatchId: string;
        stagedIds: string[];
      }>(tx, actor, source.claims, source.idempotencyKey, source.idempotencyPayload);
      if (existing) {
        replayed = true;
        // A record from before accounts were read has neither field, and the
        // tool's output schema asks for both.
        return {
          ...existing,
          skippedCount: existing.skippedCount ?? 0,
          referenceResolution: { accounts: [], ...existing.referenceResolution },
        };
      }
    }
    const here = await accountsForCsv(tx, actor);
    if (defaultAccountId && !here.some((account) => account.id === defaultAccountId)) {
      throw validationError(
        "The account chosen for this file was not found. Choose one of your accounts.",
      );
    }

    const alreadyHere = await source.alreadyHere(tx);
    const rawRows = fileRows.flatMap((row, index) => {
      const left = alreadyHere.has(index) ? alreadyHere.get(index) : row;
      return left ? [left] : [];
    });
    let accounts: CsvFileAccount[] = [];
    let accountsOf = (_row: Row): CsvRowAccount[] => [{ id: defaultAccountId! }];
    let opened: ReadonlyMap<string, string> = new Map();
    if (namedIn) {
      // Over the whole file, repeats included, because the preview was: a name
      // only a skipped transfer has was still asked about, and answered.
      const plan = planCsvAccounts(
        fileRows.map(namedIn),
        here,
        accountDecisions,
        await source.known?.(tx),
      );
      source.checkAccounts(plan);
      accounts = plan.accounts;
      const undecided = accounts.filter((account) => account.resolution === "undecided");
      if (undecided.length && !dryRun) {
        throw validationError(
          `Decide what to do about ${undecided.length === 1 ? `"${undecided[0]!.inputName}"` : `${undecided.length} accounts`} in the file before staging it.`,
          { field: "accountDecisions", count: undecided.length, accounts: undecided },
        );
      }
      const settled = await settleCsvAccounts(tx, actor, {
        plan,
        here,
        defaultAccountId,
        dryRun,
        earliest: earliestByAccount(fileRows, namedIn, source.dateOf),
        openings: source.openings,
        openedBy: `create_from_${source.kind}`,
      });
      opened = settled.opened;
      accountsOf = (row) => {
        const named = namedIn(row);
        return named.map((account) =>
          settled.accountOf(account, named.length > 1 && !source.unnamedSides),
        );
      };
    }

    const rows = source.drafts(rawRows, accountsOf);

    if (!dryRun) {
      // Preserve the global mutation lock order: account references first,
      // then category and payee namespaces. Stage insertion reacquires only
      // locks already held by this transaction.
      const accountIds = rows.flatMap((row) => (row.draft ? draftAccountIds(row.draft) : []));
      await lockAccountReferences(tx, actor, accountIds);
      await lockCategoryNamespace(tx, actor);
      await lockPayeeNamespace(tx, actor);
    }

    // The account chosen for the file, asked the question every row's
    // draft will be asked when it is stored. An archived or frozen account is
    // not refused here: staging onto one and reassigning the rows in the queue
    // is a path somebody can take, and refusing would narrow it. But the
    // insert files the same issue on every row with a draft, so the counts and
    // the sample have to say so, or a dry run reports a file ready to commit
    // whose every row will be blocked. The wording is the insert's own — the
    // archived sentence `getOwnedAccounts` throws and the freeze refusal
    // `assertAccountsWritable` throws — so the preview shows each row's issues
    // exactly as they will be stored.
    // Only this one: a name in the file never resolves to an account that is
    // closed to new rows.
    let accountIssue: { field: string; message: string } | null = null;
    if (here.some((account) => account.id === defaultAccountId && account.closed === "archived")) {
      accountIssue = { field: "draft", message: ACCOUNT_UNAVAILABLE };
    } else if (defaultAccountId) {
      try {
        assertAccountsWritable(await accountFreeze(tx, actor), [defaultAccountId]);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "VALIDATION_ERROR") throw error;
        accountIssue = { field: "draft", message: error.message };
      }
    }
    const issuesOf = (row: CsvStageRow) =>
      row.draft && accountIssue && draftAccountIds(row.draft).includes(defaultAccountId!)
        ? [...row.issues, accountIssue]
        : row.issues;

    const categoryRows = await tx
      .select()
      .from(categories)
      .where(eq(categories.userId, actor.userId));
    const { resolutions: payeeResolution, canonicalByName: canonicalPayees } =
      await canonicalizeImportedPayees(tx, actor, rows);
    seedCanonicalPayeeCache(tx, canonicalPayees);
    if (source.foreignCategoryIds) {
      // An export restored into another ledger carries category ids that do not
      // exist here. Drop those so the exported category_name can resolve them,
      // instead of importing every row with no category at all.
      const ownedCategoryIds = new Set(categoryRows.map((row) => row.id));
      for (const row of rows) {
        const categoryId: unknown = row.draft?.categoryId ?? row.partial?.categoryId;
        if (typeof categoryId !== "string" || ownedCategoryIds.has(categoryId)) {
          continue;
        }
        if (row.draft) row.draft = { ...row.draft, categoryId: null };
        if (row.partial) row.partial = { ...row.partial, categoryId: null };
      }
    }
    const categoryResolution = await resolveImportedCategories(
      tx,
      actor,
      rows,
      rawRows,
      source,
      categoryRows,
      !dryRun,
      options.mayMutateCategories,
    );
    const referenceResolution: CsvReferenceResolution = {
      accounts,
      categories: categoryResolution,
      payees: payeeResolution,
    };
    const validCount = rows.filter((row) => row.draft && issuesOf(row).length === 0).length;
    const preview = {
      fileName: source.fileName,
      rowCount: rows.length,
      validCount,
      invalidCount: rows.length - validCount,
      skippedCount: alreadyHere.size,
      // The stored rows are written from `rows` below, not from this, and the
      // insert adds the account's issue itself; adding it there too would store
      // it twice.
      sample: rows.slice(0, 25).map((row) => ({
        ...(dryRun ? namingOpened(row, opened) : row),
        issues: issuesOf(row),
      })),
      referenceResolution,
    };
    if (dryRun) return preview;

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

    const staged = await insertImportedStages(
      tx,
      actor,
      rows.map((normalizedRow, index) => ({
        draft: normalizedRow.draft ?? normalizedRow.partial ?? {},
        rawData: rawRows[index],
        importBatchId: batch.id,
        initialIssues: normalizedRow.issues,
      })),
      options.onProgress,
      { auditOperation: `create_from_${source.kind}` },
    );
    const stagedIds = staged.map((row) => row.id);
    const response = { ...preview, importBatchId: batch.id, stagedIds };
    await setIdempotent(
      tx,
      actor,
      source.claims,
      source.idempotencyKey,
      source.idempotencyPayload,
      response,
    );
    return response;
  });
  // Rows placed in the queue, which is what an import costs this deployment. A
  // preview stages nothing and is not counted; a file that staged four thousand
  // rows counts four thousand, for the same reason a mass edit counts rows.
  // After the commit that staged them, through the helper every other service
  // counts with: `stageImport` takes a caller's transaction, and a count taken
  // inside one that then rolled back would count rows nobody staged.
  if (!replayed && "stagedIds" in outcome) {
    const staged = outcome.stagedIds.length;
    const counter = source.kind === "csv" ? csvRowsStaged : statementRowsStaged;
    countAfterCommit(transaction, () => counter.inc(staged));
  }
  return outcome;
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
    // A split, by category name only. Leg ids and category ids mean nothing in
    // the ledger this file is read into, exactly as account ids do not, so the
    // names are what travel and the import matches or creates them.
    //
    // The key is always present, even for rows that are not splits, because the
    // header row is taken from the first row's keys and a file whose first
    // transaction happens not to be split would otherwise lose the column for
    // every row after it.
    legs_json: transaction.legs.length
      ? JSON.stringify(
          transaction.legs.map((leg) => ({
            categoryName: leg.category?.name ?? null,
            amount: leg.amount,
            note: leg.note,
          })),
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
    }),
    [APP_CSV_ACCOUNT_COLUMN]: (transaction.sourceAccount ?? transaction.destinationAccount)?.name,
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

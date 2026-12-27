import { Link } from "../router.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Download, FileSpreadsheet, FlaskConical, Upload } from "lucide-react";
import { type ChangeEvent, Fragment, useId, useMemo, useRef, useState } from "react";
import {
  APP_CSV_ACCOUNT_COLUMN,
  csvCell,
  csvDateFormats,
  csvDecimalSeparators,
  isAppExportCsv,
  suggestCsvMapping,
  type CsvFileAccount,
  type CsvLayoutPreview,
  type CsvLeftOut,
  type CsvMapping,
  type CsvRememberedLayout,
  type CategoryResolution,
  type PayeeResolution,
} from "../../shared/csv.js";
import {
  PROGRESS_STREAM_MIN_ROWS,
  type CategoryKind,
  type StagedDraft,
} from "../../shared/domain.js";
import {
  defaultLedgerFileKinds,
  ledgerFileKinds,
  ledgerFileQueryString,
  ledgerFileSelectionSchema,
  MAX_LEDGER_FILE_ACCOUNT_CHOICES,
  type LedgerFileAccountScope,
  type LedgerFileKind,
  type LedgerFileSelection,
} from "../../shared/ledger-file.js";
import { listed } from "../../shared/names.js";
import { unfiledLabel } from "../../shared/adjustment.js";
import { progressFraction, type ProgressEvent } from "../../shared/progress.js";
import {
  decodeStatementBytes,
  detectStatementFormat,
  STATEMENT_FILE_ACCEPT,
  statementFormatInfo,
  statementParts,
  type StatementPreview,
  type StatementRow,
  unreadableFileAdvice,
} from "../../shared/statement-file.js";
import { AccountChoices, refusedSelection, useAccountChoices } from "../AccountChoices.js";
import {
  api,
  ApiClientError,
  apiStreamed,
  download,
  json,
  queryString,
  writeDidNotHappen,
  type Account,
  type Category,
  type CsvPreview,
  type CsvSampleRow,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  ErrorSummary,
  Field,
  Form,
  formatCount,
  Input,
  Note,
  PageHeader,
  progressLabel,
  ProgressBar,
  Select,
  Skeleton,
  ReadFailures,
} from "../components.js";
import {
  columnsWaitFor,
  CsvColumns,
  csvLeftOutSentences,
  FileWayFields,
  LinesAbove,
  MappingField,
  settledWays,
  type FileQuestions,
  type FileWays,
} from "../CsvColumns.js";
import {
  countOf,
  CREATE,
  CREATE_ACCOUNT,
  CsvAccounts,
  csvAccountDecisions,
  DECIDE_IN_STAGED,
  newAccountOf,
  NewAccountFields,
  openedAccounts,
  withOpenedAccounts,
  type CsvAccountAnswers,
  type NewAccountAnswer,
} from "../CsvAccounts.js";
import { newIdempotencyKey, retainedIdempotencyKey } from "../idempotency.js";
import { LedgerFileImport } from "../LedgerFileImport.js";
import { StatementFileExport } from "../StatementFileExport.js";
import { formatDate, movementSign, signedMoney } from "../money.js";
import {
  largestStagedLeg,
  stagedLegs,
  stagedMovedParts,
  stagedRowTags,
  stagedString,
  stagedStrings,
  summarizeStagedDraft,
} from "../staged-draft.js";
import { splitInWords } from "../split-parts.js";
import { shownDraftTags } from "../tag-choice.js";
import { EntryMarks } from "../tags.js";

type StageResult = {
  rowCount: number;
  validCount: number;
  invalidCount: number;
  /** How many of the valid ones look recorded already. Absent from a server before 0.2.3. */
  duplicateCount?: number;
  /** Absent from a server that cannot read accounts, which skips nothing. */
  skippedCount?: number;
  /** Absent for a statement, and from a server that leaves no row of a CSV out. */
  leftOut?: CsvLeftOut;
  endsEarly?: StatementPreview["endsEarly"];
  importBatchId?: string;
  /** The first rows as the server read them. Its shape is the server's own. */
  sample: CsvSampleRow[];
  referenceResolution: {
    accounts?: CsvFileAccount[];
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
      renamedFrom?: string[];
    }[];
  };
};

/**
 * How many rows the panel draws.
 *
 * Twelve, not the twenty-five the sample carries: `.import-preview` is sticky,
 * and a table taller than the viewport pins with its last rows out of reach.
 */
const PREVIEW_ROWS = 12;

/**
 * The delimiter the preview found, as a word.
 *
 * Printed as the character itself it read "Detected , delimiter" — a bold lone
 * comma that looks like stray punctuation and that a screen reader at its
 * default punctuation level skips. Papa guesses from six, not just the three
 * the drop zone names, and two are control characters that print as nothing at
 * all. Display only: the preview's `delimiter`, the MCP's and the import
 * batch's stay the character, because there it is data. A guess outside these
 * is quoted rather than left bare.
 */
const delimiterNames: Readonly<Record<string, string>> = {
  ",": "comma",
  ";": "semicolon",
  "\t": "tab",
  "|": "pipe",
  "\u001e": "record separator",
  "\u001f": "unit separator",
};

/** A statement's lines as the file has them, under headings of our own. */
const statementColumns: readonly { field: keyof StatementRow; heading: string }[] = [
  { field: "date", heading: "Date" },
  { field: "payee", heading: "Payee" },
  { field: "amount", heading: "Amount" },
  { field: "account", heading: "Account" },
  { field: "other_account", heading: "Other account" },
  { field: "category", heading: "Category" },
  { field: "split", heading: "Split" },
  { field: "description", heading: "Description" },
];

/** A split's parts as the file has them, an account's name standing where a category's does. */
const splitAsWritten = (row: StatementRow) =>
  statementParts(row)
    .map(({ category, account, amount }) => `${category || account || "Uncategorized"} ${amount}`)
    .join(", ");

/** How many payees are named one by one before the rest are counted. */
const RENAMES_NAMED = 3;

/** The payees whose spelling in the file is not the one they go in under. */
function renamedSentence(payees: StageResult["referenceResolution"]["payees"]) {
  const renamed = payees.flatMap(({ renamedFrom = [], resolvedPayee }) =>
    renamedFrom.map((name) => `“${name}” to “${resolvedPayee}”`),
  );
  if (!renamed.length) return null;
  const named = renamed.slice(0, RENAMES_NAMED);
  const others = renamed.length - named.length;
  return `Renamed: ${listed([...named, ...(others ? [`${formatCount(others)} more`] : [])])}.`;
}

const ENDS_EARLY = "This file ends early, so download it again if anything is missing.";

/** What the file holds that stays out, and why, a sentence for each kind. */
function leftOutSentences(leftOut: StatementPreview["leftOut"]) {
  const count = (kind: StatementPreview["leftOut"][number]["kind"]) =>
    leftOut.filter((left) => left.kind === kind).reduce((sum, left) => sum + left.count, 0);
  const pending = count("pending");
  return [
    leftOut.some((left) => left.kind === "investment")
      ? "The investment accounts in this file are left out: trades and holdings are not kept here."
      : null,
    pending
      ? `${countOf(pending, "pending transaction is", "pending transactions are")} left out, and will be in a later statement once your bank has booked ${pending === 1 ? "it" : "them"}.`
      : null,
  ].filter((sentence) => sentence !== null);
}

/**
 * What the choices on the page decide about how the file is read, beside the
 * file itself: the columns its dates, amounts and statuses are in.
 */
const columnsRead = (mapping: Partial<CsvMapping>) => {
  const { date, amount, direction, currency, debit, credit, fee, status, statusMoved } = mapping;
  return { date, amount, direction, currency, debit, credit, fee, status, statusMoved };
};

/**
 * How the last file like this one was read: one that named its accounts, where
 * this one does, and otherwise the last that went to this account.
 */
const layoutFor = (
  preview: Pick<CsvPreview, "remembered"> | undefined,
  accountColumn: string | null,
  accountId: string,
): CsvRememberedLayout | undefined =>
  preview?.remembered?.find((each) =>
    accountColumn === null
      ? each.accountColumn === null && each.accountId === accountId
      : each.accountColumn !== null,
  );

/** What a file read by a server from before it could say leaves open: everything. */
const anyWay: FileQuestions = {
  dateFormats: [...csvDateFormats],
  decimalSeparators: [...csvDecimalSeparators],
  dateExample: null,
  amountExample: null,
};

export default function ImportPage({ defaultCurrency }: { defaultCurrency: string }) {
  const queryClient = useQueryClient();
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  // One of these two once a file is chosen: a CSV, or a file whose format says
  // what its own fields are.
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [statement, setStatement] = useState<StatementPreview | null>(null);
  const [mapping, setMapping] = useState<Partial<CsvMapping>>({});
  const [defaultAccountId, setDefaultAccountId] = useState("");
  // What opening an account for the file's rows still has to be told.
  const undescribed: NewAccountAnswer = { name: "", type: "", currency: defaultCurrency };
  const [described, setDescribed] = useState(undescribed);
  const [accountColumn, setAccountColumn] = useState<string | null>(null);
  const [answers, setAnswers] = useState<CsvAccountAnswers>(new Map());
  // Which file this is, so the accounts one names are never shown for another.
  // Unique rather than counted: the query cache outlives the page.
  const [fileKey, setFileKey] = useState("");
  // What the person said about a file whose dates or amounts read more than one
  // way, and blank until they have.
  const [chosenWays, setChosenWays] = useState<FileWays>({ dateFormat: "", decimalSeparator: "" });
  // Where the columns came from. The account's last file with the same headings
  // was corrected by somebody once, so it is offered before a guess, until one
  // is changed by hand or the guess is asked for again.
  const [columnsFrom, setColumnsFrom] = useState<"guess" | "remembered" | "again" | "hand">(
    "guess",
  );
  const [result, setResult] = useState<StageResult | null>(null);
  const [resultReading, setResultReading] = useState("");
  // The reading whose rows are in the queue already, so that a second press
  // does not put them there again. True from the answer until the page has
  // settled on what the import opened, which is part of the reading too.
  const [stagedReading, setStagedReading] = useState<string | true | null>(null);
  // One per reading, so that pressing again after an answer was lost finishes
  // that import, and pressing with another account chosen is another one.
  const stageKeys = useRef(new Map<string, string>());
  // A stage of this file went out and no answer came back, so its rows may be
  // in the queue whatever is said of the next one.
  const [unanswered, setUnanswered] = useState(false);

  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  // The accounts an import may post against. A row on any other cannot commit, so a frozen one stages the whole file with the same issue on every
  // row — and the list arrives in name order, so a default read off its front
  // chose a frozen account for anybody whose first one was.
  const writableAccounts = (accounts.data ?? []).filter(
    (account) => !account.archivedAt && !account.frozen,
  );

  // The server's answer, read off the preview rather than worked out here, so
  // the page and `preview_csv` cannot disagree about what a file is. The
  // fallback is for a rolling update, which briefly serves this bundle against
  // a server from before the preview said so — and it is the same shared
  // function the server calls, so the two readings are still one rule.
  const appExport = preview
    ? (preview.simpleBalanceExport ?? isAppExportCsv(preview.headers))
    : false;

  // A draft names its category by id, so the panel needs the list to show a name
  // rather than a UUID — the same reason the queue fetches it, archived ones
  // included.
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });
  const categoryNames = useMemo(
    () => new Map((categories.data ?? []).map((category) => [category.id, category.name])),
    [categories.data],
  );

  // Undefined from a server that cannot read accounts, which a rolling update
  // briefly serves this bundle against. It is offered no control it would drop.
  const accountHeadings =
    preview?.accountColumn === undefined
      ? []
      : appExport
        ? preview.headers.filter((header) => header === APP_CSV_ACCOUNT_COLUMN)
        : preview.headers;
  // Whether the file is read with nothing for anybody to map.
  const readsItself = appExport || preview?.readsItself === true;
  const saysLayout = preview?.dateFormats !== undefined;
  const columns = saysLayout && !readsItself ? columnsRead(mapping) : null;
  const guessedStatus = preview?.suggestedMapping?.status;
  const named = useQuery({
    // One reading of one file, told apart by everything that changes the answer.
    queryKey: ["csv-accounts", fileKey, accountColumn, columns],
    queryFn: async () => ({
      ...(await api<CsvPreview>(
        "/api/v1/csv/preview",
        json({ csv, accountColumn, ...(columns ? { mapping: columns } : {}) }),
      )),
      statusColumn: columns?.status,
    }),
    enabled: preview !== null && (accountColumn !== null || columns !== null),
    // Each reading sends the whole file, and only a stage changes the answer.
    staleTime: Infinity,
    // The accounts in the file stay on screen while a column that hardly ever
    // changes them is chosen. Another account column is another question.
    placeholderData: (before, query) =>
      query?.queryKey[1] === fileKey && query.queryKey[2] === accountColumn ? before : undefined,
  });
  // How the columns chosen so far read, or null from a server that cannot say.
  // What the answer before this one said a status column holds is not said of
  // another: ticked there, one of its values would leave every row out.
  const read = named.data ?? preview;
  const layout: CsvLayoutPreview | null =
    read && saysLayout
      ? ({
          ...read,
          statusValues:
            (named.data?.statusColumn ?? (named.data ? undefined : guessedStatus)) ===
            mapping.status
              ? read.statusValues
              : [],
        } as CsvLayoutPreview)
      : null;
  // A status column chosen by hand starts from what the server makes of its
  // values, as a guessed one does.
  const settledMapping: Partial<CsvMapping> =
    layout?.statusValues.length && mapping.status && !mapping.statusMoved
      ? {
          ...mapping,
          statusMoved: layout.statusValues.flatMap(({ value, moved }) => (moved ? [value] : [])),
        }
      : mapping;
  const questions: FileQuestions | null = statement ?? (preview ? (layout ?? anyWay) : null);
  const ways = questions
    ? settledWays(questions, chosenWays)
    : { dateFormat: "" as const, decimalSeparator: "" as const };
  const { dateFormat, decimalSeparator } = ways;
  const fileAccounts =
    statement?.accounts ?? ((accountColumn !== null && named.data?.accounts) || []);
  const namesAccounts = statement ? statement.accounts.length > 0 : accountColumn !== null;
  const rowsWithoutAccount = (statement ?? named.data)?.rowsWithoutAccount ?? 0;
  const { decisions: accountDecisions, waiting } = csvAccountDecisions(
    fileAccounts,
    answers,
    writableAccounts,
    defaultCurrency,
  );
  // Asked for only where a row will land on it.
  const asksForAccount = !namesAccounts || rowsWithoutAccount > 0;
  // With no account here there is one thing its rows can go to.
  const goesTo =
    defaultAccountId || (accounts.data && !writableAccounts.length && !namesAccounts ? CREATE : "");
  const opening = asksForAccount && goesTo === CREATE ? newAccountOf(described) : undefined;
  const newAccount = typeof opening === "string" ? undefined : opening;
  const accountForRows = asksForAccount && goesTo !== CREATE ? goesTo : "";

  // Everything that decides how the file is read. An interpretation made under
  // one of these and shown beside another is worse than no interpretation at
  // all, because it looks like an answer.
  const reading = JSON.stringify({
    fileKey,
    mapping: settledMapping,
    dateFormat,
    decimalSeparator,
    accountForRows,
    newAccount,
    accountColumn,
    accountDecisions,
    appExport,
  });
  const stale = Boolean(result) && resultReading !== reading;
  // `[]` is truthy and a header-only file samples nothing, so without the length
  // check the panel would replace the file's own cells with an empty table.
  const interpreted = result && !stale && result.sample.length ? result : null;

  const previewMutation = useMutation({
    mutationFn: async (file: File) => {
      // By what the file says, which is how the server tells, and in the
      // encoding it was written in: older bank files are seldom UTF-8.
      const text = decodeStatementBytes(new Uint8Array(await file.arrayBuffer()));
      const advice = unreadableFileAdvice(text);
      if (advice) throw new Error(advice);
      if (detectStatementFormat(text)) {
        const read = await api<StatementPreview>(
          "/api/v1/statement-file:preview",
          json({ file: text }),
        );
        return { contents: text, statement: read, name: file.name };
      }
      const parsed = await api<CsvPreview>("/api/v1/csv/preview", json({ csv: text }));
      return { contents: text, parsed, name: file.name };
    },
    onSuccess: ({ contents, parsed, statement: read, name }) => {
      setCsv(contents);
      setFileName(name);
      setPreview(parsed ?? null);
      setStatement(read ?? null);
      // The guess `preview_csv` hands an agent, so a person and an agent
      // importing one file start from one mapping. Worked out here only
      // against a server from before it sent one, by the function it calls.
      const guess = parsed ? (parsed.suggestedMapping ?? suggestCsvMapping(parsed.headers)) : {};
      // Chosen for them only when there is nothing to choose between. Picking
      // the alphabetically first of several put a file one press away from
      // landing in an account nobody had named, and the queue would then file
      // every row there.
      // An account to open was described for the file before this one, whose
      // bank it may not be.
      const accountId =
        (defaultAccountId === CREATE ? "" : defaultAccountId) ||
        (writableAccounts.length === 1 ? writableAccounts[0]!.id : "");
      setDefaultAccountId(accountId);
      const column =
        parsed?.remembered?.find((each) => each.accountColumn !== null)?.accountColumn ??
        parsed?.accountColumn ??
        null;
      const before = layoutFor(parsed, column, accountId);
      setMapping(before?.mapping ?? guess);
      setColumnsFrom(before ? "remembered" : "guess");
      setChosenWays(
        before ??
          // A server that cannot say how the file reads is told what this page
          // always told it.
          (parsed && !parsed.dateFormats
            ? { dateFormat: "YMD", decimalSeparator: "." }
            : { dateFormat: "", decimalSeparator: "" }),
      );
      const key = newIdempotencyKey();
      // The first answer is the guess's, so what it says about the accounts and
      // the dates needs asking again only for another way of reading the file.
      if (parsed) {
        const read =
          parsed.dateFormats && !parsed.readsItself && !parsed.simpleBalanceExport
            ? columnsRead(guess)
            : null;
        queryClient.setQueryData(["csv-accounts", key, parsed.accountColumn ?? null, read], {
          ...parsed,
          statusColumn: guess.status,
        });
      }
      setFileKey(key);
      setAccountColumn(column);
      setAnswers(new Map());
      setDescribed(undescribed);
      setResult(null);
      setResultReading("");
      stageMutation.reset();
      stageKeys.current.clear();
      setUnanswered(false);
    },
  });

  // Beside the mutation, because a mutation has no channel for anything between
  // pending and settled, and this arrives four times a second while one is in
  // flight.
  const [stageProgress, setStageProgress] = useState<ProgressEvent | null>(null);

  const stageMutation = useMutation({
    mutationFn: async (dryRun: boolean) => {
      // Read here rather than in onSuccess: React Query re-reads its options on
      // every render, so a control touched while the request was in flight would
      // stamp a stale interpretation as the current one, which is the single
      // thing the stamp exists to prevent.
      const stamped = reading;
      const about = {
        fileName,
        idempotencyKey: retainedIdempotencyKey(stageKeys.current, reading),
        defaultAccountId: accountForRows || undefined,
        newAccount,
        dryRun,
      };
      // A dry run of the most rows a file may hold is a second or two, so it
      // never asks. A real stage always asks: how
      // many rows this file holds is not known until the server has parsed
      // it, and the alternative — parsing it a second time in the browser to
      // decide — is two readings of one file, which is the thing this app
      // does not do.
      if (statement) {
        // Sent only where the file asked, since only a QIF may be told.
        const asked = (ways: readonly string[], way: string) => (ways.length > 1 ? way : undefined);
        const request = json({
          ...about,
          file: csv,
          accountDecisions,
          dateFormat: asked(statement.dateFormats, dateFormat),
          decimalSeparator: asked(statement.decimalSeparators, decimalSeparator),
        });
        return {
          reading: stamped,
          value: dryRun
            ? await api<StageResult>("/api/v1/statement-file:stage", request)
            : await apiStreamed<StageResult>(
                "/api/v1/statement-file:stage",
                request,
                setStageProgress,
              ),
        };
      }
      const request = json({
        ...about,
        csv,
        ...(accountColumn === null ? {} : { accountColumn, accountDecisions }),
        mapping: readsItself ? undefined : settledMapping,
        ...(readsItself ? {} : { dateFormat, decimalSeparator }),
      });
      return {
        reading: stamped,
        value: dryRun
          ? await api<StageResult>("/api/v1/csv/stage", request)
          : await apiStreamed<StageResult>("/api/v1/csv/stage", request, setStageProgress),
      };
    },
    // Cleared here as well as in onSettled, because onSettled runs after
    // onSuccess has awaited its refetches — long enough for the finished bar
    // and the result to sit on screen together.
    onSuccess: async ({ value, reading: stamped }, dryRun) => {
      setStageProgress(null);
      setResult(value);
      setResultReading(stamped);
      if (!dryRun) {
        setStagedReading(stamped === reading ? true : stamped);
        stageKeys.current.clear();
        setUnanswered(false);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["categories"] }),
          queryClient.invalidateQueries({ queryKey: ["tags"] }),
          queryClient.invalidateQueries({ queryKey: ["payees"] }),
          queryClient.invalidateQueries({ queryKey: ["staged"] }),
          queryClient.invalidateQueries({ queryKey: ["import-batches"] }),
        ]);
        const opened = (value.referenceResolution.accounts ?? []).filter(
          (account) => account.resolution === "new" && account.accountId,
        );
        if (opened.length) {
          // What opening one on the Accounts page refetches. It may have opened
          // at a balance the file gave it, and it took one of the plan's places.
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: ["accounts"] }),
            queryClient.invalidateQueries({ queryKey: ["summary"] }),
            queryClient.invalidateQueries({ queryKey: ["budgets"] }),
            queryClient.invalidateQueries({ queryKey: ["forecast"] }),
            queryClient.invalidateQueries({ queryKey: ["session"] }),
            queryClient.invalidateQueries({ queryKey: ["csv-accounts"] }),
          ]);
          // "Open a new account" is spent: pressed again, it would ask for a
          // second one under a name now taken.
          setAnswers((current) => {
            const next = new Map(current);
            for (const { inputName, resolvedName, accountId } of opened) {
              const before = next.get(inputName) ?? {
                name: resolvedName ?? inputName,
                type: "" as const,
                currency: defaultCurrency,
              };
              if (inputName) next.set(inputName, { ...before, goes: accountId! });
            }
            return next;
          });
          const forRows = opened.find((account) => !account.inputName);
          if (forRows) setDefaultAccountId(forRows.accountId!);
        }
      }
    },
    onError: (error, dryRun) => {
      if (!dryRun && !writeDidNotHappen(error)) setUnanswered(true);
    },
    onSettled: () => setStageProgress(null),
  });

  if (stagedReading === true && !stageMutation.isPending) setStagedReading(reading);

  // A column the server refuses is answered by another. Anything else is no
  // fault of the column's, and the same request may go through.
  const columnRefused =
    named.error instanceof ApiClientError && named.error.code === "VALIDATION_ERROR";
  const unreadBecause = columnRefused
    ? "Choose another column."
    : "The file could not be read. Try again.";
  const newAccountWaits = typeof opening === "string" ? opening : undefined;
  // The first unmet condition, in the order the steps ask for them (`web.md`
  // 12.3), rather than every condition at once. Never "choose a file": these
  // buttons exist only once a file has been previewed, and the preview refuses
  // an empty one. And our own export has nothing to map, so naming columns
  // there sent somebody looking for controls this screen hides.
  const accountsBlockedBecause = !namesAccounts
    ? goesTo
      ? newAccountWaits
      : "Choose the account to post the rows to."
    : statement
      ? (waiting ?? newAccountWaits)
      : named.error
        ? unreadBecause
        : !named.data || named.isFetching
          ? "The accounts in the file are still being read."
          : (waiting ?? newAccountWaits);
  const columnsBlockedBecause =
    readsItself || statement ? undefined : columnsWaitFor(settledMapping, layout);
  // A file that names its own fields has one way to write them and lists none.
  const unsettled = (field: "dateFormats" | "decimalSeparators", way: string) =>
    !readsItself && (questions?.[field].length ?? 0) > 1 && !way;
  const fileRows: readonly Record<string, string>[] = statement?.rows ?? preview?.rows ?? [];
  const noRows = !fileRows.length;
  const readBlockedBecause = previewMutation.isPending
    ? "The file is still being read."
    : noRows
      ? "This file has no transactions in it. Choose another."
      : named.error && preview
        ? unreadBecause
        : accountsBlockedBecause
          ? accountsBlockedBecause
          : named.isFetching && preview
            ? "The file is still being read."
            : columnsBlockedBecause
              ? columnsBlockedBecause
              : unsettled("dateFormats", dateFormat)
                ? "Choose how the file writes its dates."
                : unsettled("decimalSeparators", decimalSeparator)
                  ? "Choose how the file writes its amounts."
                  : undefined;
  const stageBlockedBecause =
    readBlockedBecause ??
    (stagedReading === reading
      ? "These rows are in Staged. To stage them again, choose the file again or change how it is read."
      : undefined);
  // One per distinct name, so a large statement's payees run to four digits
  // and group like every other count on the page (`common.md` §Prose).
  const resolved = (items: readonly { resolution: string }[], resolution: string) =>
    formatCount(items.filter((item) => item.resolution === resolution).length);
  const previewAccounts = [
    ...(accounts.data ?? []),
    ...openedAccounts(accountDecisions, newAccount),
  ];
  const sampleColumns = useMemo(
    () =>
      statement
        ? statementColumns.filter(({ field }) => statement.rows.some((row) => row[field]))
        : (preview?.headers.slice(0, 8) ?? []).map((field) => ({ field, heading: field })),
    [preview, statement],
  );

  /**
   * What to call the category a row names, whichever way it names it.
   *
   * Three cases in order, and the middle one is why the server defers a name on
   * a dry run: an id this ledger already owns, a name the stage will create the
   * category for, or an id this stage created a moment ago and the categories
   * list has not refetched yet.
   */
  const categoryLabel = (
    categoryId: string | undefined,
    categoryName: string | undefined,
    unfiled = "Uncategorized",
  ) => {
    const known = categoryNames.get(categoryId ?? "");
    if (known) return known;
    const named = (categoryName ?? "").trim();
    if (named) return named;
    const created = result?.referenceResolution.categories.find(
      (item) => item.categoryId !== null && item.categoryId === categoryId,
    );
    return created?.resolvedName ?? unfiled;
  };

  /** Read the file as one was before, or as it is guessed with nothing to go by. */
  const readAs = (before: CsvRememberedLayout | undefined) => {
    setMapping(before?.mapping ?? preview!.suggestedMapping ?? {});
    setChosenWays(before ?? { dateFormat: "", decimalSeparator: "" });
    setColumnsFrom(before ? "remembered" : "guess");
  };
  // Each account's own columns, or the guess where it has none: another
  // account's may write its signs the other way round.
  const readFor = (column: string | null, accountId: string) => {
    if (!preview || !saysLayout || !["guess", "remembered"].includes(columnsFrom)) return;
    readAs(layoutFor(preview, column, accountId));
  };
  const chooseAccount = (accountId: string) => {
    setDefaultAccountId(accountId);
    readFor(accountColumn, accountId);
  };
  const lastUsedFor =
    accountColumn === null
      ? writableAccounts.find((account) => account.id === defaultAccountId)?.name
      : undefined;

  // The one account for every row, or for the rows a named column leaves blank,
  // which may also wait in the queue for theirs.
  const accountForAll =
    asksForAccount && accounts.data ? (
      <Field
        label={
          namesAccounts
            ? `Account for ${countOf(rowsWithoutAccount, "row", "rows")} naming none`
            : "Account"
        }
      >
        <Select
          required={!namesAccounts}
          value={goesTo}
          onChange={(event) => chooseAccount(event.target.value)}
        >
          {namesAccounts ? (
            <option value="">{DECIDE_IN_STAGED}</option>
          ) : (
            <option value="" disabled>
              Choose an account
            </option>
          )}
          {writableAccounts.map((account) => (
            <option key={account.id} value={account.id}>
              {account.name} ({account.currency})
            </option>
          ))}
          <option value={CREATE}>{CREATE_ACCOUNT}</option>
        </Select>
      </Field>
    ) : null;
  const newAccountForAll =
    asksForAccount && goesTo === CREATE ? (
      <>
        <NewAccountFields
          about="New account for this file"
          answer={described}
          currencies={[]}
          onChange={(part) => {
            // Chosen, from the first thing said about it. Worked out from there
            // being no account here, it was forgotten once the import had
            // opened one, and an import cut short could not be sent again.
            setDefaultAccountId(CREATE);
            setDescribed((current) => ({ ...current, ...part }));
          }}
        />
        <Note>
          It opens on the day of the file&apos;s earliest row, at a starting balance the file gives
          or at zero. If it held money before that, edit it on Accounts afterward and change its
          opening balance.
        </Note>
      </>
    ) : null;

  const accountsInFile = fileAccounts.length ? (
    <CsvAccounts
      accounts={fileAccounts}
      open={writableAccounts}
      defaultCurrency={defaultCurrency}
      answers={answers}
      onAnswer={(inputName, answer) =>
        setAnswers((current) => new Map(current).set(inputName, answer))
      }
    />
  ) : null;
  const leftOut = leftOutSentences(statement?.leftOut ?? []);

  const csvHeading = useId();
  const fileHeading = useId();
  const statementHeading = useId();

  // The file being read, named from the moment it is chosen: `fileName` is set
  // only once the preview answers, and a large file spends seconds on the way
  // up with the panel still saying there is no file yet (`web.md` 12.2).
  const choosing = previewMutation.isPending ? previewMutation.variables.name : null;
  // A pick while a file is read or staged is refused, as the Simple Balance
  // file's drop zone refuses one while it is checked or added.
  const fileBusy = choosing !== null || stageMutation.isPending;

  const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Refused here as well as on the click, because a drop lands on the input
    // whatever the click guard says. And it has to be: every answer runs
    // `onSuccess`, so a second pick that answered first was overwritten when
    // the first one landed late, leaving the page on the file not chosen last.
    if (file && !fileBusy) previewMutation.mutate(file);
    // Cleared so the same file can be chosen again. A file input whose value
    // still names the file fires no change event for re-picking it — and
    // re-picking is exactly what somebody does after fixing the file the
    // preview just complained about.
    event.target.value = "";
  };

  return (
    <>
      <PageHeader
        eyebrow="Your data"
        title="Import and export"
        description="Bring in a bank statement or a Simple Balance file, or export your ledger as a Simple Balance file to keep or to move to another copy of Simple Balance."
      />

      {/* The CSV import's own section, and its two empty states are inside it.
          They used to replace the whole page, which was harmless while the page
          was only this import and is not now: somebody with no account yet, or
          with every account frozen, still has a ledger to export. */}
      <section className="import-section" aria-labelledby={csvHeading}>
        <div className="section-title">
          <div>
            <h2 id={csvHeading}>Import a CSV or bank file</h2>
            <p>
              {appExport || statement
                ? "Check the accounts and the preview, then stage the rows."
                : "Choose a file from your bank or another program, check the preview, then stage the rows."}
            </p>
          </div>
        </div>
        <ReadFailures reads={[["accounts", accounts.error]]} />
        {accounts.isPending ? (
          <Skeleton height={64} label="Loading accounts…" />
        ) : accounts.error ? null : accounts.data?.length && !writableAccounts.length ? (
          <EmptyState
            icon={FileSpreadsheet}
            title="Every account is frozen"
            body="An import needs an account its rows can be posted against, and a frozen account accepts no rows. Choose which ones to use on Accounts, or upgrade."
            action={
              <Link className="button button-primary" to="/accounts">
                Go to Accounts
              </Link>
            }
          />
        ) : (
          <div className="import-layout">
            <section className="panel import-steps">
              <div className="step-heading">
                <span>1</span>
                <div>
                  <h3>Choose a file</h3>
                  <p>Files are parsed in memory and the original is not stored on disk.</p>
                </div>
              </div>
              <label className="file-drop">
                <Upload size={26} />
                <strong>{choosing ?? (fileName || "Drop in a file or browse")}</strong>
                <span>CSV, QIF, OFX, QFX, or camt.053 XML.</span>
                <span>A very large export may need importing one date range at a time.</span>
                {/* Refused while busy the way `Button` refuses, never
                    `disabled`, for the reason the Simple Balance file's drop
                    zone gives: a browser blurs what it disables (`web.md`
                    13.3). */}
                <input
                  type="file"
                  accept={`.csv,text/csv,${STATEMENT_FILE_ACCEPT}`}
                  aria-disabled={fileBusy || undefined}
                  onClick={(event) => {
                    if (fileBusy) event.preventDefault();
                  }}
                  onChange={chooseFile}
                />
              </label>
              {/* Named, because the file read before it, if there was one, is
                  still the one on the page. */}
              {previewMutation.error ? (
                <Alert>
                  “{previewMutation.variables.name}” was not read. {previewMutation.error.message}
                </Alert>
              ) : null}
              {preview?.errors.length ? (
                <Alert kind="info">
                  Some lines of the file did not read cleanly. These are the first of them.
                  <ul>
                    {preview.errors.slice(0, 5).map((message, index) => (
                      // Keyed on the index as well as the message: an undetectable
                      // delimiter yields no row number, so the same sentence can
                      // appear twice.
                      <li key={`${index}-${message}`}>{message}</li>
                    ))}
                  </ul>
                </Alert>
              ) : null}
              {statement ? (
                <>
                  <div className="step-heading">
                    <span>2</span>
                    <div>
                      <h3>{namesAccounts ? "Check the accounts" : "Choose the account"}</h3>
                      <p>
                        Read as <strong>{statementFormatInfo[statement.format].label}</strong>, with{" "}
                        {countOf(statement.rowCount, "row", "rows")}. The file names its own fields,
                        so there is nothing to map.
                      </p>
                    </div>
                  </div>
                  {statement.endsEarly ? <Alert kind="info">{ENDS_EARLY}</Alert> : null}
                  {leftOut.length ? <Alert kind="info">{leftOut.join(" ")}</Alert> : null}
                  <div className="form-grid">
                    {accountForAll ? <div className="two-columns">{accountForAll}</div> : null}
                    {newAccountForAll}
                    {accountsInFile}
                    <FileWayFields questions={statement} ways={ways} onChange={setChosenWays} />
                  </div>
                </>
              ) : null}
              {preview ? (
                <>
                  <div className="step-heading">
                    <span>2</span>
                    <div>
                      <h3>
                        {!readsItself
                          ? "Map the columns"
                          : accountColumn === null
                            ? "Choose the account"
                            : "Check the accounts"}
                      </h3>
                      <p>
                        Detected a{" "}
                        <strong>
                          {delimiterNames[preview.delimiter] ?? `"${preview.delimiter}"`}
                        </strong>{" "}
                        delimiter and {formatCount(preview.headers.length)} columns.
                      </p>
                    </div>
                  </div>
                  {appExport ? (
                    <Alert kind="info">
                      This is a Simple Balance export, so its dates, amounts, categories, and text
                      are read from the columns it already names and there is nothing to map.{" "}
                      {accountColumn === null
                        ? "Every row is posted against the account you choose here, whichever account the file was exported from. Transfers name a second account, which is a choice this screen cannot make, so they arrive in the queue asking for it."
                        : "Each row goes to the account it names, and a transfer to both of its accounts. A transfer another file already brought is left out."}
                    </Alert>
                  ) : null}
                  {/* Said before the columns rather than after them: what a
                      program does not export is a reason to go back and export
                      something else. */}
                  {preview.program ? (
                    <Alert kind="info">
                      {preview.readsItself
                        ? `This is an export from ${preview.program.name}, so there is nothing to map. Each entry goes to the account of yours it names, and a transfer to both.`
                        : `This looks like an export from ${preview.program.name}.`}{" "}
                      {preview.program.leavesOut}
                    </Alert>
                  ) : null}
                  <LinesAbove lines={preview.linesAbove ?? []} />
                  {columnsFrom === "remembered" ? (
                    <div className="layout-remembered">
                      <Note>
                        These are the columns you used for the last
                        {lastUsedFor ? ` ${lastUsedFor}` : ""} file with these headings.
                      </Note>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          readAs(undefined);
                          setColumnsFrom("again");
                        }}
                      >
                        Guess them again
                      </Button>
                    </div>
                  ) : null}
                  {/* The button that asked for this has gone (`web.md` 13.3). */}
                  {columnsFrom === "again" ? (
                    <Alert kind="info" takeFocus>
                      The columns are guessed from the headings again.
                    </Alert>
                  ) : null}
                  <div className="form-grid">
                    {preview.readsItself ? null : (
                      <div className="two-columns">
                        {accountHeadings.length ? (
                          <MappingField
                            label="Account column"
                            headers={accountHeadings}
                            value={accountColumn ?? ""}
                            onChange={(column) => {
                              setAccountColumn(column || null);
                              readFor(column || null, defaultAccountId);
                            }}
                          />
                        ) : (
                          accountForAll
                        )}
                      </div>
                    )}
                    {accountHeadings.length && accountForAll ? (
                      <div className="two-columns">{accountForAll}</div>
                    ) : null}
                    {newAccountForAll}
                    {named.error ? (
                      <Alert>
                        {named.error.message}{" "}
                        {columnRefused ? null : (
                          <button
                            type="button"
                            className="link-button"
                            onClick={() => void named.refetch()}
                          >
                            Try again
                          </button>
                        )}
                      </Alert>
                    ) : null}
                    {accountColumn !== null && !named.data && named.isPending ? (
                      <Skeleton height={64} label="Reading the accounts in the file…" />
                    ) : null}
                    {accountsInFile}
                    {readsItself ? null : (
                      <CsvColumns
                        key={fileKey}
                        headers={preview.headers}
                        layout={layout}
                        questions={questions!}
                        mapping={settledMapping}
                        onChange={(next) => {
                          setMapping(next);
                          setColumnsFrom("hand");
                        }}
                        ways={ways}
                        onWays={(next) => {
                          setChosenWays(next);
                          setColumnsFrom("hand");
                        }}
                        categories={categories.data ?? []}
                      />
                    )}
                  </div>
                </>
              ) : null}
              {preview || statement ? (
                <>
                  <div className="step-heading">
                    <span>3</span>
                    <div>
                      <h3>Validate and stage</h3>
                      <p>A dry run reports problems without changing anything.</p>
                    </div>
                  </div>
                  <div className="form-actions">
                    {/* One mutation serves both, so each asks which of them is
                      running (`web.md` 12.3): the button that writes rows must
                      not spin and say "Working…" through a dry run, which
                      writes nothing. The one not pressed is held through
                      `disabled`, since a sibling that is not `loading` no
                      longer swallows a click and `mutate` would start a second
                      request, and it gives no reason then, because the
                      pressed one's spinner is the answer. */}
                    <Button
                      variant="secondary"
                      disabled={Boolean(readBlockedBecause) || stageMutation.isPending}
                      disabledReason={stageMutation.isPending ? undefined : readBlockedBecause}
                      loading={stageMutation.isPending && stageMutation.variables === true}
                      onClick={() => stageMutation.mutate(true)}
                    >
                      <FlaskConical size={16} /> Dry run
                    </Button>
                    <Button
                      disabled={Boolean(stageBlockedBecause) || stageMutation.isPending}
                      disabledReason={stageMutation.isPending ? undefined : stageBlockedBecause}
                      loading={stageMutation.isPending && stageMutation.variables === false}
                      onClick={() => stageMutation.mutate(false)}
                    >
                      Stage all rows <ArrowRight size={16} />
                    </Button>
                  </div>
                  {/* Mounted on the first frame and never before: until one
                    arrives there is no count behind a bar, and the button's own
                    busy state is the honest indicator. It is gone before the
                    result Alert below takes the same slot. */}
                  {stageProgress && stageProgress.total >= PROGRESS_STREAM_MIN_ROWS ? (
                    <ProgressBar
                      label={progressLabel(stageProgress)}
                      value={progressFraction(stageProgress)}
                    />
                  ) : null}
                  {stageMutation.error ? (
                    <Alert>
                      {stageMutation.error.message}
                      {/* A stage refused before its first row was written
                        leaves the queue exactly as it was, and somebody who
                        watched a bar climb has no other way to know that. Three
                        cases it would be wrong for: a dry run stages nothing to
                        begin with, a failure that says nothing about whether the
                        rows landed, or that counts the ones that did, and one
                        after an earlier press of either kind. */}
                      {stageMutation.variables === false &&
                      !unanswered &&
                      writeDidNotHappen(stageMutation.error)
                        ? " Nothing was staged."
                        : null}
                    </Alert>
                  ) : null}
                  {/* A dry run is a prediction and goes stale with the settings it
                    was run under. A completed stage describes rows already
                    written, so it is history and cannot. */}
                  {result && (result.importBatchId || !stale) ? (
                    <>
                      <Alert
                        kind={result.invalidCount || result.duplicateCount ? "info" : "success"}
                      >
                        <strong>
                          {formatCount(result.validCount - (result.duplicateCount ?? 0))}
                        </strong>{" "}
                        ready
                        {result.duplicateCount ? (
                          <>
                            , <strong>{formatCount(result.duplicateCount)}</strong> possible{" "}
                            {result.duplicateCount === 1 ? "duplicate" : "duplicates"},
                          </>
                        ) : null}{" "}
                        and <strong>{formatCount(result.invalidCount)}</strong> needing attention
                        out of {formatCount(result.rowCount)} rows.
                        {result.skippedCount
                          ? ` ${statement ? countOf(result.skippedCount, "row", "rows") : countOf(result.skippedCount, "transfer", "transfers")} left out, because another file already brought ${result.skippedCount === 1 ? "it" : "them"}.`
                          : null}
                        {csvLeftOutSentences(result.leftOut).map((sentence) => ` ${sentence}`)}
                        {result.endsEarly ? ` ${ENDS_EARLY}` : null}
                        {!result.importBatchId ? (
                          " Nothing was changed during this dry run."
                        ) : result.rowCount ? (
                          <>
                            {" "}
                            {/* Carries the batch through so the queue opens on
                              the rows that just arrived, rather than on
                              everything ever staged — and pins the range to
                              all-time, because the queue's default this-month
                              filter hid every imported row dated outside the
                              current month: the link said 250 rows and the
                              page showed none of them. */}
                            <Link
                              to={{
                                pathname: "/staged",
                                search: queryString({
                                  importBatchId: result.importBatchId,
                                  preset: "all-time",
                                }),
                              }}
                            >
                              {result.rowCount === 1
                                ? "Review this row"
                                : `Review these ${formatCount(result.rowCount)} rows`}
                            </Link>
                            .
                          </>
                        ) : null}
                      </Alert>
                      {result.referenceResolution.accounts?.length ||
                      result.referenceResolution.categories.length ||
                      result.referenceResolution.payees.length ? (
                        <Alert kind="info">
                          {result.referenceResolution.accounts?.length ? (
                            <>
                              Accounts: {resolved(result.referenceResolution.accounts, "existing")}{" "}
                              matched, {resolved(result.referenceResolution.accounts, "new")} new,
                              and {resolved(result.referenceResolution.accounts, "deferred")} to
                              choose in Staged.{" "}
                            </>
                          ) : null}
                          Categories: {resolved(result.referenceResolution.categories, "existing")}{" "}
                          matched, {resolved(result.referenceResolution.categories, "new")} new, and{" "}
                          {resolved(result.referenceResolution.categories, "updated")} updated.
                          Payees: {resolved(result.referenceResolution.payees, "existing")} matched
                          and {resolved(result.referenceResolution.payees, "new")} new.{" "}
                          {renamedSentence(result.referenceResolution.payees)}
                        </Alert>
                      ) : null}
                    </>
                  ) : null}
                </>
              ) : null}
            </section>

            <aside className="panel import-preview">
              <header className="panel-header">
                <h3>{interpreted && choosing === null ? "As it will be read" : "File preview"}</h3>
                {choosing !== null ? null : interpreted ? (
                  // Says what is on screen rather than what came back: twelve rows
                  // are rendered out of a sample of twenty-five out of the file.
                  <Badge tone="blue">
                    {formatCount(Math.min(interpreted.sample.length, PREVIEW_ROWS))} of{" "}
                    {formatCount(interpreted.rowCount)} rows
                  </Badge>
                ) : fileRows.length ? (
                  <Badge tone="blue">{formatCount(fileRows.length)} sampled</Badge>
                ) : null}
              </header>
              {/* The categories are read only to name each row's category here,
                  and unread they name every one Uncategorized, which states
                  something about the file that was never checked. */}
              <ReadFailures reads={[["categories", categories.error]]} />
              {/* Both preview tables are reachable, like every other scrolling
                table region (9.6). They were the only ones in the client that
                scrolled and could not be focused, so a keyboard could not read
                the columns past the edge. Each is named by the caption its
                table already carries rather than by the panel heading. */}
              {choosing !== null ? (
                <div className="import-reading">
                  {/* Said in words as well as drawn, as the Simple Balance
                      file's check is: a shimmer is a picture of waiting. */}
                  <p role="status">{`Reading ${choosing}`}</p>
                  <Skeleton height={96} />
                </div>
              ) : interpreted ? (
                <div
                  className="preview-table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label="The first rows of the file as the import will read them"
                >
                  <table className="preview-table">
                    <caption className="sr-only">
                      The first rows of the file as the import will read them
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col">Payee</th>
                        {/* Before the account and category, unlike the queue:
                            this table is in a column a third of the page wide,
                            and what somebody checks before staging was past its
                            edge. */}
                        <th scope="col" className="align-right">
                          Amount
                        </th>
                        <th scope="col">Status</th>
                        <th scope="col">Account</th>
                        <th scope="col">Category</th>
                      </tr>
                    </thead>
                    <tbody>
                      {interpreted.sample.slice(0, PREVIEW_ROWS).map((row, index) => {
                        // A row that could not be assembled is shown from its
                        // `partial`, which is exactly what the stage will store.
                        const draft: StagedDraft = row.draft ?? row.partial ?? {};
                        const opened = withOpenedAccounts(draft);
                        const summary = summarizeStagedDraft(opened, previewAccounts);
                        // The queue's own reading of an unreadable type: a string,
                        // never null, so `movementSign` takes it.
                        const { sign, className } = movementSign(stagedString(draft.type).trim());
                        const legs = stagedLegs(draft.legs);
                        const largest = largestStagedLeg(legs);
                        const parts = splitInWords(
                          stagedMovedParts(opened, previewAccounts, (id) =>
                            id ? categoryLabel(id, undefined) : undefined,
                          ),
                          summary.currency,
                        );
                        const date = stagedString(draft.date);
                        const issue = row.issues[0]?.message;
                        return (
                          <tr key={index}>
                            <td className="nowrap">{date ? formatDate(date) : "—"}</td>
                            {/* The payee heads the row, as it does in the queue
                              these same rows land in two clicks later. The
                              interpreted preview's columns are fixed, so one
                              of them is knowably the subject — the raw CSV
                              preview beside it is the named exception, because
                              its columns are whatever the file had. */}
                            <th scope="row">
                              {stagedString(draft.payee).trim() || "Incomplete row"}
                              <EntryMarks
                                payee={stagedString(draft.payee).trim() || "Incomplete row"}
                                // A file has the names of tags and never their ids.
                                tags={shownDraftTags(stagedRowTags(draft), [])}
                                links={stagedStrings(draft.links)}
                              />
                            </th>
                            <td className={`align-right money ${className}`}>
                              {/* A decimal string throughout, never through
                                `Number`. */}
                              {summary.amount
                                ? signedMoney(sign, summary.amount, summary.currency)
                                : "—"}
                            </td>
                            <td className="preview-issue">
                              {issue ? (
                                <>
                                  <Badge tone="red">Needs attention</Badge>
                                  <div className="issue-tooltip">{issue}</div>
                                </>
                              ) : row.possibleDuplicate ? (
                                <Badge tone="amber">Possible duplicate</Badge>
                              ) : (
                                <Badge tone="green">Ready</Badge>
                              )}
                            </td>
                            <td>{summary.account}</td>
                            <td>
                              {legs.length ? (
                                <div className="cell-with-badge">
                                  {largest ? (
                                    <span>
                                      {categoryLabel(largest.categoryId, largest.categoryName)}
                                    </span>
                                  ) : null}
                                  <Badge tone="blue">Split · {formatCount(legs.length)}</Badge>
                                </div>
                              ) : (
                                categoryLabel(
                                  stagedString(draft.categoryId),
                                  stagedString(draft.categoryName),
                                  unfiledLabel(draft),
                                )
                              )}
                              {parts ? <small className="table-subtitle">{parts}</small> : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : fileRows.length ? (
                <>
                  <div
                    className="preview-table-wrap"
                    tabIndex={0}
                    role="region"
                    aria-label="Preview of the file being imported"
                  >
                    <table className="preview-table">
                      <caption className="sr-only">Preview of the file being imported</caption>
                      <thead>
                        <tr>
                          {sampleColumns.map(({ field, heading }) => (
                            <th scope="col" key={field}>
                              {heading}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {fileRows.slice(0, PREVIEW_ROWS).map((row, index) => (
                          <tr key={index}>
                            {/* `csvCell`, not `row[header]`, and this is the one
                              place in the client that indexes a parsed row by a
                              name the uploaded file chose. A header line
                              containing `__proto__` leaves no own property of
                              that name — assigning a string to it on an object
                              literal sets the prototype and is dropped — so
                              indexing answers `Object.prototype`, React throws
                              rather than render an object as a child, and the
                              root boundary replaces the whole app the moment
                              the file is picked, before any mapping or
                              staging. The file is RFC 4180-conformant; the
                              server reader has used `csvCell` all along. */}
                            {sampleColumns.map(({ field }) => (
                              <td key={field}>
                                {statement && field === "split"
                                  ? splitAsWritten(row)
                                  : csvCell(row, field)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <Note>Run a dry run to see how these rows will be read.</Note>
                </>
              ) : preview || statement ? (
                <EmptyState
                  icon={FileSpreadsheet}
                  title="No rows in this file"
                  body={
                    preview?.headers.length
                      ? "The file has headings and nothing under them. Export it again for dates that have transactions, or choose another."
                      : "Nothing in the file reads as a transaction. Choose another."
                  }
                  level={4}
                />
              ) : (
                <EmptyState
                  // The subject, like every other empty state here. A checkmark
                  // meant "done" on a panel that has not started: nothing had
                  // been imported, and the screen congratulated the reader for
                  // it.
                  icon={FileSpreadsheet}
                  title="No file yet"
                  body="A sample of the file appears here before anything is staged."
                  // Under the panel's own heading, which is an h3 now that the
                  // CSV import is a section of the page rather than all of it.
                  level={4}
                />
              )}
            </aside>
          </div>
        )}
      </section>

      {/* Between the two, because it is the other half of each: an import
          like the CSV above it, of the file the export below it writes. */}
      <section className="import-section" aria-labelledby={fileHeading}>
        <div className="section-title">
          <div>
            <h2 id={fileHeading}>Import a Simple Balance file</h2>
            <p>
              Import a file exported from Simple Balance into this ledger. Accounts, categories,
              templates, recurring transactions and budgets are created and transactions go to
              Staged for review. In an empty ledger, every transaction can optionally go straight
              into the books, with the reconciliations made of them.
            </p>
          </div>
        </div>
        <LedgerFileImport />
      </section>

      <LedgerFileExport />

      <section className="import-section" aria-labelledby={statementHeading}>
        <div className="section-title">
          <div>
            <h2 id={statementHeading}>Export for another finance program</h2>
            <p>
              Your accounts as the statement files banks and other programs use, each with its
              opening balance. Notes, budgets and templates stay behind, so to keep a copy or to
              move to another Simple Balance, export a Simple Balance file instead.
            </p>
          </div>
        </div>
        <StatementFileExport />
      </section>
    </>
  );
}

/**
 * The boxes the "Everything" export ticks, in the order the page lists them.
 *
 * Every kind the format has but `deletedEntries`, which is not a record of its
 * own: a deleted entry is an entry voided by its reversal, so it is a narrowing
 * of Transactions and sits under that box rather than beside it.
 * `tests/import-export-page.test.tsx` holds this list to `ledgerFileKinds`, so a
 * kind added to the format cannot ship with nothing on the page to choose it.
 */
const KIND_CHOICES: readonly { kind: LedgerFileKind; label: string }[] = [
  { kind: "accounts", label: "Accounts" },
  { kind: "categories", label: "Categories and groups" },
  { kind: "entries", label: "Transactions" },
  { kind: "templates", label: "Templates" },
  // The glossary's two words for the record. The sidebar's one word names a
  // page to go to, and a box beside "Templates" and "Budgets" names a record.
  { kind: "recurrences", label: "Recurring transactions" },
  { kind: "budgets", label: "Budgets" },
  { kind: "staged", label: "Staged transactions" },
  // The two Settings headings that hold what this carries — timezone and
  // default currency under one, the theme under the other — so somebody
  // checking what the box means finds the same words there.
  { kind: "preferences", label: "Regional defaults and appearance" },
  { kind: "history", label: "Activity history (kept in the file, cannot be imported)" },
];

/** How much of each chosen account a "Some accounts" export carries. */
type AccountDetail = "accounts" | "entries" | "range";

/**
 * The export half of the page: a Simple Balance file of the whole ledger, or of
 * the accounts somebody picks.
 *
 * Exported because `tests/radio-groups.test.tsx` renders every exported
 * component that writes a radio, and this one writes three groups.
 *
 * The file is fetched with `download`, the way the transactions CSV is, rather
 * than followed as a link. A refusal — over the row cap, an account that is not
 * this person's, a session that lapsed — then arrives as a sentence on this page
 * instead of as a page of raw JSON in place of the app.
 */
export function LedgerFileExport() {
  const heading = useId();
  const scopeGroup = useId();
  const rangeGroup = useId();
  const detailGroup = useId();
  const [scope, setScope] = useState<LedgerFileAccountScope>("all");
  // One set for both halves, deleted entries included: somebody who unticks
  // them under Everything and then picks Some accounts meant the same there.
  const [kinds, setKinds] = useState<ReadonlySet<LedgerFileKind>>(
    () => new Set(defaultLedgerFileKinds),
  );
  const [ranged, setRanged] = useState(false);
  const [detail, setDetail] = useState<AccountDetail>("accounts");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");

  const choices = useAccountChoices(scope === "chosen");

  const entries = kinds.has("entries");
  const history = kinds.has("history");
  // What a range narrows under Everything: the entries, and the activity
  // history by the days its events happened. Either one is enough to offer it,
  // because a history too long for one file is exported a range at a time.
  const rangeable = entries || history;
  const withDeleted = kinds.has("deletedEntries");
  const range = { ...(start ? { start } : {}), ...(end ? { end } : {}) };
  const { accountIds } = choices;
  const sent: ReadonlySet<LedgerFileKind> =
    scope === "all"
      ? kinds
      : new Set<LedgerFileKind>(
          detail === "accounts"
            ? ["accounts"]
            : [
                "accounts",
                "categories",
                "entries",
                ...(withDeleted ? ["deletedEntries" as const] : []),
              ],
        );
  /**
   * What the page sends, worked out from the controls on every render rather
   * than kept beside them, so the request and the screen cannot disagree.
   *
   * In the format's own order, whichever half built it, so one choice is one
   * query string. A narrowing whose parent is off is left out rather than sent:
   * deleted entries without Transactions, and a range with neither Transactions
   * nor the activity history, are both refusals in the shared schema, and the
   * controls that set them are disabled for that reason.
   */
  const dated = scope === "all" ? rangeable && ranged : detail === "range";
  const selection: LedgerFileSelection = {
    kinds: ledgerFileKinds.filter(
      (kind) => sent.has(kind) && (kind !== "deletedEntries" || sent.has("entries")),
    ),
    ...(scope === "chosen" ? { accountIds } : {}),
    ...(dated ? range : {}),
  };

  const disabled = scope === "all" ? selection.kinds.length === 0 : accountIds.length === 0;
  const disabledReason =
    scope === "all" ? "Choose at least one kind of record to export." : choices.disabledReason;

  const exportFile = useMutation({
    mutationFn: async (asked: LedgerFileSelection) => {
      const checked = ledgerFileSelectionSchema.safeParse(asked);
      if (!checked.success) throw refusedSelection(checked.error.issues, "Everything");
      // `export_ledger_file` answers with `ledgerFile`, `rowCount` and
      // `fileName`, and the page reads none of the three by name (`web.md`
      // 11.9): the route serves the same text as the response body, which goes
      // to the download unread, and the name as `Content-Disposition`. The row
      // count is for an agent deciding whether to cut a range; a person has the
      // file. The second argument is the name to save under if the server's is
      // missing, which a proxy in front of it may strip: `download` falls back
      // to `export.csv` otherwise, JSON under a spreadsheet's name.
      await download(
        `/api/v1/ledger-file?${ledgerFileQueryString(checked.data)}`,
        "simple-balance.json",
      );
    },
  });

  /**
   * A refusal is about the form as it was sent, so a switch that changes which
   * fields are on it clears the refusal with it: the scope, the range, the
   * detail, and the two boxes the range depends on. Left up, it named a date
   * field that was no longer there — a summary link focusing nothing — or sat
   * beside a form whose own button said something else was wrong. Typing in a
   * field does not clear it; the next submit does, as everywhere else.
   */
  const reconsider = () => exportFile.reset();

  const tick = (kind: LedgerFileKind, on: boolean) => {
    if (kind === "entries" || kind === "history") reconsider();
    setKinds((current) => {
      const next = new Set(current);
      if (on) next.add(kind);
      else next.delete(kind);
      return next;
    });
  };

  // What the start date does, said on the field so a screen reader hears it
  // there (`web.md` 8.1). The carry is only in a file with accounts and their
  // entries in it, and the history is only Everything's.
  const startHint =
    [
      sent.has("accounts") && sent.has("entries")
        ? "Each account carries what it held the day before, so its balance in the file still adds up."
        : null,
      scope === "all" && history ? "The activity history covers the same days." : null,
    ]
      .filter((sentence) => sentence !== null)
      .join(" ") || undefined;

  // A ledger too large for one file is moved a range at a time, and every
  // range with recurring transactions in it creates them where it lands. One
  // created by an earlier range can propose its next occurrence into Staged
  // before the next range arrives, and a row nobody imported waiting there
  // stops the move. The agent's tool says this in its description; here it
  // is said on the choice that makes a range — the "Transactions from" radio
  // group — rather than on End date, which it says nothing about: there it
  // ran six lines in a 252px column and pushed the two date labels about
  // 65px apart, and a screen reader heard it on a date field, seven rows
  // after the checkbox it is about.
  const rangeAdvice =
    [
      scope === "all" && kinds.has("recurrences") && ranged
        ? "When a ledger moves a range at a time, only the latest range should carry recurring transactions: one an earlier range brings can propose a row into Staged before the next range is moved, which stops the move until that row is discarded."
        : null,
      dated && sent.has("accounts") && sent.has("entries")
        ? "A file with a date range leaves out what its accounts were reconciled to."
        : null,
    ]
      .filter((sentence) => sentence !== null)
      .join(" ") || undefined;

  // One start and one end for both halves, so a range typed under one is still
  // there after switching to the other. `required` is what refuses an empty
  // one, in the person's own language (`common.md` §Errors), and a disabled
  // field is not asked.
  const rangeFields = (off: boolean) => (
    <div className="two-columns ledger-export-range">
      <Field label="Start date" name="start" hint={startHint}>
        <Input
          type="date"
          required
          disabled={off}
          value={start}
          onChange={(event) => setStart(event.target.value)}
        />
      </Field>
      <Field label="End date" name="end">
        <Input
          type="date"
          required
          disabled={off}
          value={end}
          onChange={(event) => setEnd(event.target.value)}
        />
      </Field>
    </div>
  );

  return (
    <section className="import-section" aria-labelledby={heading}>
      <div className="section-title">
        <div>
          <h2 id={heading}>Export a Simple Balance file</h2>
          <p>
            Your whole ledger, or some of its accounts, in one file to keep or to move to another
            copy of Simple Balance. For a spreadsheet of transactions, export a CSV from
            Transactions instead.
          </p>
        </div>
      </div>
      <Form
        className="panel ledger-export"
        error={exportFile.error}
        onSubmit={(event) => {
          event.preventDefault();
          exportFile.mutate(selection);
        }}
      >
        <ErrorSummary error={exportFile.error} />
        <fieldset className="commit-choice">
          <legend>What to export</legend>
          <label>
            <input
              type="radio"
              name={scopeGroup}
              checked={scope === "all"}
              onChange={() => {
                reconsider();
                setScope("all");
              }}
            />
            <span>
              <strong>Everything</strong>
              <small>The kinds of record you choose, across the whole ledger</small>
            </span>
          </label>
          <label>
            <input
              type="radio"
              name={scopeGroup}
              checked={scope === "chosen"}
              onChange={() => {
                reconsider();
                setScope("chosen");
              }}
            />
            <span>
              <strong>Some accounts</strong>
              <small>The accounts you pick, with or without their transactions</small>
            </span>
          </label>
        </fieldset>

        {scope === "all" ? (
          <>
            <Field
              as="group"
              label="What the file holds"
              hint="Anything you leave out still travels by name wherever something in the file refers to it."
              name="kinds"
            >
              <div className="ledger-export-choices">
                {KIND_CHOICES.map(({ kind, label }) => (
                  <Fragment key={kind}>
                    <label className="check-label">
                      <input
                        type="checkbox"
                        checked={kinds.has(kind)}
                        onChange={(event) => tick(kind, event.target.checked)}
                      />
                      {label}
                    </label>
                    {kind === "entries" ? (
                      <label className="check-label ledger-export-nested">
                        <input
                          type="checkbox"
                          checked={withDeleted}
                          disabled={!entries}
                          onChange={(event) => tick("deletedEntries", event.target.checked)}
                        />
                        Include deleted transactions
                      </label>
                    ) : null}
                  </Fragment>
                ))}
              </div>
            </Field>
            <div className="field">
              {/* Named for what the range will narrow, so the question
                  never asks about transactions in a file holding none. */}
              <span className="field-label" id={`${rangeGroup}-question`}>
                {entries && history
                  ? "Transactions and activity from"
                  : history
                    ? "Activity history from"
                    : "Transactions from"}
              </span>
              {rangeAdvice ? (
                <span className="field-hint" id={`${rangeGroup}-advice`}>
                  {rangeAdvice}
                </span>
              ) : null}
              <div
                className="radio-row"
                role="radiogroup"
                aria-labelledby={`${rangeGroup}-question`}
                aria-describedby={rangeAdvice ? `${rangeGroup}-advice` : undefined}
              >
                <label className="check-label">
                  <input
                    type="radio"
                    name={rangeGroup}
                    checked={!ranged}
                    disabled={!rangeable}
                    onChange={() => {
                      reconsider();
                      setRanged(false);
                    }}
                  />
                  All time
                </label>
                <label className="check-label">
                  <input
                    type="radio"
                    name={rangeGroup}
                    checked={ranged}
                    disabled={!rangeable}
                    onChange={() => {
                      reconsider();
                      setRanged(true);
                    }}
                  />
                  Date range
                </label>
              </div>
            </div>
            {ranged ? rangeFields(!rangeable) : null}
          </>
        ) : (
          <>
            <AccountChoices
              choices={choices}
              hint={`Up to ${MAX_LEDGER_FILE_ACCOUNT_CHOICES} accounts in one file. Archived accounts are listed too. Where a transfer runs to an account you did not choose, that account travels by its name only.`}
            />
            <div className="field">
              <span className="field-label" id={`${detailGroup}-question`}>
                With their transactions
              </span>
              {rangeAdvice ? (
                <span className="field-hint" id={`${detailGroup}-advice`}>
                  {rangeAdvice}
                </span>
              ) : null}
              <div
                className="radio-row"
                role="radiogroup"
                aria-labelledby={`${detailGroup}-question`}
                aria-describedby={rangeAdvice ? `${detailGroup}-advice` : undefined}
              >
                <label className="check-label">
                  <input
                    type="radio"
                    name={detailGroup}
                    checked={detail === "accounts"}
                    onChange={() => {
                      reconsider();
                      setDetail("accounts");
                    }}
                  />
                  No, account details only
                </label>
                <label className="check-label">
                  <input
                    type="radio"
                    name={detailGroup}
                    checked={detail === "entries"}
                    onChange={() => {
                      reconsider();
                      setDetail("entries");
                    }}
                  />
                  All of them
                </label>
                <label className="check-label">
                  <input
                    type="radio"
                    name={detailGroup}
                    checked={detail === "range"}
                    onChange={() => {
                      reconsider();
                      setDetail("range");
                    }}
                  />
                  In a date range
                </label>
              </div>
            </div>
            {detail === "accounts" ? null : (
              <label className="check-label">
                <input
                  type="checkbox"
                  checked={withDeleted}
                  onChange={(event) => tick("deletedEntries", event.target.checked)}
                />
                Include deleted transactions
              </label>
            )}
            {detail === "range" ? rangeFields(false) : null}
          </>
        )}

        <div className="form-actions">
          <Button
            type="submit"
            loading={exportFile.isPending}
            disabled={disabled}
            disabledReason={disabledReason}
          >
            <Download size={16} /> Export file
          </Button>
        </div>
      </Form>
    </section>
  );
}

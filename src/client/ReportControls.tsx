import { SlidersHorizontal } from "lucide-react";
import { useId, type ReactNode } from "react";
import {
  isFlowReport,
  liabilityAccountTypes,
  reportBuckets,
  savedReportViews,
  type SavedFilterFields,
  type SavedReportView,
  type UserAccountType,
} from "../shared/domain.js";
import { Select } from "./components.js";
import { useDateRange } from "./date-range.js";
import { formatDate, formatMoney, isNegativeMoney } from "./money.js";
import { narrowingQuery, useNarrowing } from "./narrowing.js";
import { Link, useLocation, useSearchParams } from "./router.js";
import { savedRange } from "./saved-view.js";
import { AccountFilter, TagFilter } from "./SetFilter.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone, useToday } from "./timezone.js";

export const REPORT_TITLES: Record<SavedReportView, string> = {
  "net-worth": "Net worth",
  "income-expense": "Income and expenses",
  categories: "Categories",
  tags: "Tags",
  "cash-flow": "Cash flow",
  "balance-sheet": "Balance sheet",
  "trial-balance": "Trial balance",
  "year-summary": "Year summary",
  "account-statement": "Account statement",
};

const BUCKET_LABELS: Record<string, string> = {
  none: "One column",
  week: "Weekly",
  month: "Monthly",
  quarter: "Quarterly",
  year: "Yearly",
};

export const isReportView = (value: string | undefined): value is SavedReportView =>
  savedReportViews.includes(value as SavedReportView);

export function ReportTabs({ view }: { view: SavedReportView }) {
  const location = useLocation();
  return (
    <nav className="report-tabs" aria-label="Reports">
      {savedReportViews.map((name) => (
        <Link
          key={name}
          to={{ pathname: `/reports/${name}`, search: location.search }}
          className={name === view ? "report-tab is-current" : "report-tab"}
          aria-current={name === view ? "page" : undefined}
        >
          {REPORT_TITLES[name]}
        </Link>
      ))}
    </nav>
  );
}

/**
 * Everything a report can be asked for, read from the address and written back
 * to it, so a report somebody sends somebody else is the report they were
 * looking at. `current` is the same as a saved filter keeps it, holding only
 * what this view uses: a grouping left over from another tab is not something
 * a statement was saved with.
 */
export function useReportControls(view: SavedReportView) {
  const [params, setParams] = useSearchParams();
  const today = useToday(useTimezone());
  const monthStarts = useMonthStarts();
  const range = useDateRange();
  const { start, end } = range;
  const narrowing = useNarrowing();
  const bucket = view === "year-summary" ? "none" : (params.get("bucket") ?? "");
  const includeArchived = params.get("archived") === "1";
  // Weekly columns start on different days from one year to the next, so the
  // server refuses the two together. The choice is kept for the next grouping.
  const comparable = bucket !== "week";
  const compare = comparable && params.get("compare") === "1";
  const write = (key: string, value: string) => {
    const updated = new URLSearchParams(params);
    if (value) updated.set(key, value);
    else updated.delete(key);
    setParams(updated, { replace: true });
  };
  // A tag is on an entry, and these reports are about what accounts hold.
  const takesTags = view === "year-summary" || isFlowReport(view);
  const accountIds = narrowing.accountIds;
  const tagIds = takesTags ? narrowing.tagIds : [];
  const statement = view === "account-statement";
  const current: SavedFilterFields = {
    report: view,
    ...savedRange(range, today, monthStarts),
    ...(accountIds.length ? { accountIds } : {}),
    ...(tagIds.length ? { tagIds } : {}),
    ...(statement
      ? {}
      : {
          ...(includeArchived ? { includeArchived } : {}),
          ...(compare ? { compare: "previous-year" as const } : {}),
          ...(view !== "year-summary" && bucket
            ? { bucket: reportBuckets.find((one) => one === bucket) }
            : {}),
        }),
  };
  return {
    start,
    end,
    bucket,
    setBucket: (next: string) => write("bucket", next),
    includeArchived,
    setIncludeArchived: (next: boolean) => write("archived", next ? "1" : ""),
    comparable,
    compare,
    setCompare: (next: boolean) => write("compare", next ? "1" : ""),
    accountIds,
    setAccountIds: narrowing.setAccountIds,
    takesTags,
    tagIds,
    setTagIds: narrowing.setTagIds,
    /** What every report request takes, and what its answer is cached under. */
    asked: {
      start,
      end,
      ...narrowingQuery({ accountIds, tagIds }),
      includeArchived: includeArchived ? "true" : undefined,
    },
    current,
  };
}

/** The bar of options over a report, with the filters saved from it. */
export function ReportOptions({
  view,
  controls,
  saved,
  children,
}: {
  view: SavedReportView;
  controls: ReturnType<typeof useReportControls>;
  /** The page's saved filters, which it hands over because it says what became of them. */
  saved: ReactNode;
  /** Boxes of this view's own, after the ones they share. */
  children?: ReactNode;
}) {
  const { includeArchived } = controls;
  const why = useId();
  return (
    <div className="option-bar" role="group" aria-label="Report options">
      {/* The only `.option-bar` in the app without one, so an unlabelled
          dropdown sat directly under a bar that announces itself with a
          glyph and the word "Viewing". The group's own name is different
          from the visible word, as it is on the other two: `aria-label`
          replaces content, so a title repeating it would be read twice. */}
      <div className="option-bar-title">
        <SlidersHorizontal size={17} />
        <span>Options</span>
      </div>
      {view === "year-summary" ? null : (
        <Select
          aria-label="Group by"
          value={controls.bucket}
          onChange={(event) => controls.setBucket(event.target.value)}
        >
          <option value="">Default grouping</option>
          {reportBuckets.map((option) => (
            <option key={option} value={option}>
              {BUCKET_LABELS[option]}
            </option>
          ))}
        </Select>
      )}
      <AccountFilter chosen={controls.accountIds} onChange={controls.setAccountIds} />
      {controls.takesTags ? (
        <TagFilter chosen={controls.tagIds} onChange={controls.setTagIds} />
      ) : null}
      {saved}
      <label className="check-label">
        <input
          type="checkbox"
          checked={includeArchived}
          onChange={(event) => controls.setIncludeArchived(event.target.checked)}
        />
        Include archived accounts
      </label>
      <label className="check-label">
        <input
          type="checkbox"
          checked={controls.compare}
          disabled={!controls.comparable}
          aria-describedby={controls.comparable ? undefined : why}
          onChange={(event) => controls.setCompare(event.target.checked)}
        />
        <span>
          Compare with the year before
          {controls.comparable ? null : (
            <span className="row-note" id={why}>
              {" "}
              (not by week, which starts on a different day each year)
            </span>
          )}
        </span>
      </label>
      {children}
    </div>
  );
}

/**
 * What to say of a range that is all after today, or null for any other.
 *
 * Its emptiness is not the filters' doing. The empty screen named the archived
 * accounts box as a way out of it, which turns up nothing there.
 */
export const stillToCome = (data: { range: { start: string | null }; asOf: string } | undefined) =>
  data?.range.start && data.range.start > data.asOf
    ? {
        title: "These dates are still to come",
        body: `A report stops at today, ${formatDate(data.asOf)}, because money dated later has not moved yet. What is already entered for these dates is on Transactions.`,
      }
    : null;

/**
 * Whether a balance below zero is the ordinary state of what holds it.
 *
 * A card or a loan owes, and what the trial balance lists beside somebody's own
 * accounts is the other half of them. The minus sign says so. Red is what an
 * overdraft gets, and on these it marked nothing but the account being used.
 */
export const usuallyBelowZero = (kind: string | null) =>
  kind !== null &&
  (kind === "transfers" ||
    kind.startsWith("system:") ||
    liabilityAccountTypes.has(kind as UserAccountType));

/** One amount in a report's table. */
export function Figure({
  value,
  currency,
  expected = false,
  strong = false,
  yearBefore = false,
  leads = false,
  named,
}: {
  value: string;
  currency: string;
  /** Below zero is no surprise here, so it is not marked as one. */
  expected?: boolean;
  strong?: boolean;
  /** Set back from the figure it is beside, which is the one being read. */
  yearBefore?: boolean;
  /** Where a phone stacks the row, the figure at the top of it. */
  leads?: boolean;
  /** And what any other figure is called there, with its heading gone. */
  named?: string;
}) {
  const figure = formatMoney(value, currency);
  return (
    <td
      className={`align-right nowrap${leads ? " row-amount" : ""}${isNegativeMoney(value) && !expected ? " money-negative" : ""}${yearBefore ? " year-before" : ""}`}
      data-label={named}
    >
      {strong ? <strong>{figure}</strong> : figure}
    </td>
  );
}

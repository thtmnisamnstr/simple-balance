import { useQuery } from "@tanstack/react-query";
import { BarChart3, Download } from "lucide-react";
import { Fragment, useRef, useState } from "react";
import { BarChart, ChartLegend, LineChart } from "../charts.js";
import { api, queryString, type Account, type Report } from "../api.js";
import {
  Alert,
  Button,
  DateRangeBar,
  EmptyState,
  Note,
  PageHeader,
  ReadFailures,
  RowMenu,
  Skeleton,
  type AlertKind,
} from "../components.js";
import { formatDate } from "../money.js";
import { Link, Navigate, ReadAs, useLocation, useParams } from "../router.js";
import { isFlowReport, type ReportName } from "../../shared/domain.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import {
  Figure,
  isReportView,
  ReportOptions,
  ReportTabs,
  REPORT_TITLES,
  stillToCome,
  useReportControls,
  usuallyBelowZero,
} from "../ReportControls.js";
import { EntriesDialog, type EntriesOf } from "../ReportEntries.js";
import {
  columnName,
  reportColumns,
  reportCsv,
  reportTables,
  rowSide,
  saveCsv,
} from "../report-csv.js";
import { ByCalendarMonths } from "../ByCalendarMonths.js";
import { CategoryFigureLink } from "../CategoryFigureLink.js";
import { categoryOfRow } from "../narrowing.js";
import { OpenedFilterNotes, SavedFilters, useOpenedFilter } from "../SavedFilters.js";
import { savedFilterAddress } from "../saved-view.js";
import AccountStatementPage from "./AccountStatementPage.js";
import YearSummaryPage from "./YearSummaryPage.js";

/**
 * Where a report row's subject is, or null where it has none.
 *
 * 11.10: a summary that names something the app has a page for links to it,
 * carrying `search` so the range travels. Every row on this page was a
 * plain heading, which is the same omission the overview's spending panel had
 * for a release — and the worse one here, because this is the page that
 * provokes "why is Groceries $182?" most often.
 *
 * Read off the payload rather than off a second copy of the server's preset
 * table. `accumulation` is how `getReport` itself chooses the cell builder, so
 * the two cannot drift: historical accumulation is `balanceCells`, whose `key`
 * is the account id, and the categories report is `flowCells` with
 * `byCategory`, whose key is `"<kind>:<categoryId>"`.
 *
 * The rows that link nowhere are absences rather than oversights. Income and
 * expenses buckets by kind alone, so its key is the word "income"; cash flow's
 * keys are segments of an arithmetic; there is no page for what has no tag; and
 * on the trial balance the ledger's own accounts and the row for transfers out
 * of the accounts chosen have none either. Nor does a tag on a report narrowed to others: its figure is
 * what carries both, and its page lists everything that carries the one.
 */
function rowSubject(
  report: Report,
  { key, kind }: { key: string; kind: string | null },
  tagIds: readonly string[],
  search: string,
) {
  if (report.accumulation === "historical") {
    return kind === "transfers" || kind?.startsWith("system:")
      ? null
      : { pathname: `/accounts/${key}`, search };
  }
  const id = key.slice(key.indexOf(":") + 1);
  if (report.report !== "tags" || id === "untagged") return null;
  return !tagIds.length || tagIds.includes(id) ? { pathname: `/tags/${id}`, search } : null;
}

/**
 * What the first column holds, per report.
 *
 * It said "Row" on every one. Every body row is a `th scope="row"`, so a screen
 * reader pairs the two and announced "Row: Rent" — the table's own structure
 * read out as though it were the data. Every other first-column header in the
 * client names the thing, and `BudgetsPage` already computes one.
 *
 * One entry each rather than a categories/else pair: `income-expense` rows are the
 * literals "Income" and "Expenses" and `cash-flow` rows are activity segments,
 * so neither holds an account and both would be mislabeled by the obvious
 * two-way answer.
 */
const ROW_HEADINGS: Record<ReportName, string> = {
  "net-worth": "Account",
  "income-expense": "Line",
  categories: "Category",
  tags: "Tag",
  "cash-flow": "Movement",
  "balance-sheet": "Account",
  "trial-balance": "Account",
};

const BLURBS: Record<ReportName, string> = {
  "net-worth": "What your accounts held at the end of each period.",
  "income-expense": "What came in and what went out over each period.",
  categories: "Where the money went and where it came from, by what you filed it under.",
  tags: "What came in and what went out under each tag.",
  "cash-flow":
    "Movements in and out of the accounts you can spend from, by where the money came from and went to.",
  "balance-sheet": "What every account holds, as of one date.",
  "trial-balance":
    "Every account including the ledger's own counter-accounts. It totals zero when the books are whole.",
};

/**
 * One report, opened by name in the path or by a saved filter in the query.
 *
 * A filter says which report it is on, so while the address is the filter's id
 * and nothing else, a path naming another report gives way to it: that is the
 * bookmark of a filter somebody has since moved to a different tab.
 */
export default function ReportsPage() {
  const { report: param } = useParams<{ report?: string }>();
  const location = useLocation();
  const opened = useOpenedFilter("reports");
  if (opened.pending) {
    return (
      <>
        <PageHeader title="Reports" description="Opening a saved filter." />
        <Skeleton height={220} label="Loading the filter…" />
      </>
    );
  }
  const elsewhere =
    opened.filter && opened.short && opened.filter.filters.report !== param
      ? savedFilterAddress(opened.filter)
      : // A report name this page does not know drew Net worth under an address
        // that still said otherwise. Replaced rather than pushed, so Back does
        // not land on the bad address again.
        param !== undefined && !isReportView(param)
        ? { pathname: "/reports", search: location.search }
        : null;
  if (elsewhere) {
    return (
      <>
        <PageHeader title="Reports" description="Opening a report." />
        <Navigate to={elsewhere} replace />
      </>
    );
  }
  const view = isReportView(param) ? param : "net-worth";
  return (
    <ReadAs search={opened.search}>
      {view === "year-summary" ? (
        <ByCalendarMonths>
          {(ownMonths) => <YearSummaryPage opened={opened} ownMonths={ownMonths} />}
        </ByCalendarMonths>
      ) : view === "account-statement" ? (
        <AccountStatementPage opened={opened} />
      ) : (
        <ReportPage report={view} opened={opened} />
      )}
    </ReadAs>
  );
}

function ReportPage({
  report,
  opened,
}: {
  report: ReportName;
  opened: ReturnType<typeof useOpenedFilter>;
}) {
  const location = useLocation();
  const controls = useReportControls(report);
  const { bucket, includeArchived, compare, accountIds, tagIds, asked } = controls;
  const [notice, setNotice] = useState<{ kind: AlertKind; message: string } | null>(null);
  const [behind, setBehind] = useState<EntriesOf | null>(null);
  // Grouping is not a filter — it moves the columns, never the rows — and the
  // exclusion pills apply below the query, which is what this slot is testing.
  // Include archived is off from the start, and unnamed here a ledger whose
  // accounts are all archived was told to go and add a transaction.
  const byAccount = accountIds.length > 0;
  const byTag = tagIds.length > 0;
  const { narrowed, ways } = emptyScreen([
    { set: byAccount, clear: "clear the account filter" },
    { set: byTag, clear: "clear the tag filter" },
    {
      set: !includeArchived,
      clear: "turn on Include archived accounts to count any archived ones",
      fromTheStart: true,
    },
  ]);
  /**
   * Categories left out of THIS VIEW, keyed by row. A view choice, not a
   * change to anything stored: the server's report is untouched, an agent
   * asking over MCP sees every category, and navigating away forgets it.
   * Excluding the one huge category (rent, a tax bill) is what makes the
   * remaining lines readable, which is the whole reason it exists.
   */
  const [exclusions, setExclusions] = useState<{ report: ReportName; map: Map<string, string> }>({
    report,
    map: new Map(),
  });
  // Excluding removes the row the control sat on, and restoring removes the
  // pill: both would otherwise strand keyboard focus on <body>.
  const exclusionsNote = useRef<HTMLParagraphElement>(null);
  // Derived, not effect-synced: a set left over from another visit to the
  // categories tab must not silently thin THIS visit's rows either, so any
  // report switch reads as empty and the state is re-keyed on the next write.
  const excluded = exclusions.report === report ? exclusions.map : new Map<string, string>();
  const setExcluded = (map: Map<string, string>) => setExclusions({ report, map });
  const excludable = report === "categories";

  const sent = { ...asked, bucket, compare: compare ? "previous-year" : undefined };
  const query = useQuery({
    queryKey: ["report", report, sent],
    queryFn: () => api<Report>(`/api/v1/reports/${report}?${queryString(sent)}`),
    // Every figure here is derived from transactions edited on other pages, and
    // none of those mutations knows to invalidate a report. Refetching on mount
    // closes that window at the one place that reads it, rather than adding this
    // key to eight mutation callbacks that would each have to remember it.
    staleTime: 0,
    refetchOnMount: "always",
  });

  const data = query.data;
  const ahead = stillToCome(data);
  // Asked only once the report has come back empty, and only to choose where
  // the empty state's button goes: with no account to post against, the
  // Transactions page it used to send everybody to has its Add button disabled
  // with "Create an account first.", so the button goes there instead. Under
  // the key every other page's account list uses, so it is usually cached.
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
    enabled: Boolean(data && !data.currencies.length),
  });
  const noAccounts = accounts.data?.length === 0;
  const plotted = data ? data.buckets.length > 1 : false;

  const columns = data ? reportColumns(data) : [];
  const flow = isFlowReport(report) ? report : null;
  const hasMenu = flow !== null;

  return (
    <>
      <PageHeader
        eyebrow="Reports"
        title={REPORT_TITLES[report]}
        description={BLURBS[report]}
        actions={
          <Button
            variant="secondary"
            disabled={!data?.currencies.length}
            disabledReason={query.isPending || query.error ? undefined : "This report is empty."}
            onClick={() =>
              data
                ? saveCsv(
                    reportCsv(data, ROW_HEADINGS[report], excluded),
                    `${report}-${data.asOf}.csv`,
                  )
                : undefined
            }
          >
            <Download size={16} /> Download CSV
          </Button>
        }
      />
      <OpenedFilterNotes opened={opened} />
      {notice ? (
        <Alert kind={notice.kind} takeFocus>
          {notice.message}
        </Alert>
      ) : null}

      <ReportTabs view={report} />

      {/* The range sits directly under the picker, as it does on every other
          page that has one. It was below the options bar here alone, so the
          one control every page shares was the one in a different place. */}
      <DateRangeBar />

      <ReportOptions
        view={report}
        controls={controls}
        saved={
          <SavedFilters
            page="reports"
            opened={opened}
            current={controls.current}
            notify={setNotice}
          />
        }
      />

      {/* The flag cannot mean one thing on both kinds of report, so the page says
          which. On a balance it changes no figure — a closed account holds
          nothing, and its history is reported either way — it only decides
          whether a row flat at zero is listed. On a movement report it decides
          whether a closed account's activity is counted at all. And on the trial
          balance it decides nothing. */}
      {data ? (
        <Note>
          {report === "trial-balance"
            ? "Archived accounts are always listed here, because the total only comes to zero with every account in it."
            : data.accumulation === "historical"
              ? includeArchived
                ? "Archived accounts are listed. What they held before they were archived is in these figures either way."
                : "Archived accounts are left out of the list. What they held before they were archived is still in these figures."
              : includeArchived
                ? "What was earned and spent through archived accounts is counted here."
                : "What was earned and spent through archived accounts is left out."}
        </Note>
      ) : null}

      {report === "cash-flow" ? (
        <Alert kind="info">
          Cash flow will not match income and expenses, and the gap is widest if you use a credit
          card. A card purchase is an expense the day you make it; the cash leaves when you pay the
          bill, in a different period and under borrowing and repaying. Both figures are right.
        </Alert>
      ) : null}

      {report === "tags" ? (
        <Alert kind="info">
          An entry with two tags is counted under both, so these rows do not add up to a total. What
          came in and went out altogether is on Income and expenses.
        </Alert>
      ) : null}

      {/* The one row nobody opened: without it, money moved to an account left
          out of the report would be a trial balance that does not come to
          zero, with nothing to say why. */}
      {report === "trial-balance" && accountIds.length ? (
        <Note>
          Transfers with other accounts is what moved between the accounts chosen and the rest, so
          the total still comes to zero.
        </Note>
      ) : null}

      {excludable && excluded.size ? (
        <p className="report-exclusions" tabIndex={-1} ref={exclusionsNote}>
          Left out of this view:{" "}
          {[...excluded.entries()].map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="link-button"
              aria-label={`Put ${label} back`}
              onClick={() => {
                const next = new Map(excluded);
                next.delete(key);
                setExcluded(next);
                requestAnimationFrame(() => {
                  // The note survives while pills remain; when the last one
                  // goes, the current report tab is the honest landing.
                  if (next.size) exclusionsNote.current?.focus();
                  else document.querySelector<HTMLElement>(".report-tabs .is-current")?.focus();
                });
              }}
            >
              {label} ×
            </button>
          ))}{" "}
          <button
            type="button"
            className="link-button"
            onClick={() => {
              setExcluded(new Map());
              requestAnimationFrame(() =>
                document.querySelector<HTMLElement>(".report-tabs .is-current")?.focus(),
              );
            }}
          >
            Put all back
          </button>
        </p>
      ) : null}

      <ReadFailures reads={[["report", query.error]]} />

      {query.isPending ? (
        <div className="currency-sections">
          <Skeleton height={220} label="Loading the report…" />
        </div>
      ) : query.error ? null : !data?.currencies.length ? (
        <EmptyState
          level={2}
          icon={BarChart3}
          title={
            ahead
              ? ahead.title
              : narrowed
                ? "Nothing matches this view"
                : ways.length
                  ? "Nothing in this view to report"
                  : "Nothing to report yet"
          }
          body={
            ahead
              ? ahead.body
              : narrowed
                ? `Nothing in this date range is on what you narrowed it to. ${waysOut(ways)}`
                : `This report is worked out from the transactions in this date range. Add some, or bring in a bank file, and it fills in.${
                    ways.length ? ` ${waysOut(ways)}` : ""
                  }`
          }
          action={
            // Named as the page it lands on (16): it was "Add transaction",
            // which this link does not do — it navigates, and the page it
            // reached refused to add anything to a ledger with no account.
            noAccounts ? (
              <Link className="button button-primary" to="/accounts">
                Go to Accounts
              </Link>
            ) : (
              <Link
                className="button button-primary"
                // With the dates, when what is entered for them is why to go.
                to={
                  ahead ? { pathname: "/transactions", search: location.search } : "/transactions"
                }
              >
                Go to Transactions
              </Link>
            )
          }
          guide="net-worth"
        />
      ) : (
        <div className="currency-sections">
          {reportTables(data, excluded).map(({ currency, rows, footers }, position) => {
            const reported = data.currencies[position]!.rows;
            const series = rows.map(({ entry }) => ({
              key: entry.key,
              label: entry.label,
              values: entry.values,
              // The color it had before anything was excluded, so a line
              // does not change clothes at exactly the moment somebody is
              // comparing the view with and without a category.
              paint: reported.indexOf(entry),
            }));
            return (
              <section className="panel" key={currency}>
                <div className="panel-header">
                  <h2>{currency}</h2>
                  <span>As of {formatDate(data.asOf)}</span>
                </div>

                {plotted ? (
                  <>
                    {data.accumulation === "historical" ? (
                      <LineChart
                        buckets={data.buckets}
                        bucket={data.bucket}
                        series={series}
                        currency={currency}
                        title={`${REPORT_TITLES[report]} over time, in ${currency}`}
                      />
                    ) : (
                      <BarChart
                        buckets={data.buckets}
                        bucket={data.bucket}
                        series={series}
                        currency={currency}
                        title={`${REPORT_TITLES[report]} by period, in ${currency}`}
                      />
                    )}
                    <ChartLegend series={series} />
                  </>
                ) : null}

                <div
                  className="table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label={`${REPORT_TITLES[report]} in ${currency}`}
                >
                  <table className="data-table report-table">
                    <caption className="sr-only">
                      {REPORT_TITLES[report]} in {currency}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{ROW_HEADINGS[report]}</th>
                        {columns.map((column) => (
                          <th scope="col" className="align-right" key={columnName(column)}>
                            {column.parts.map((part, at) => (
                              <Fragment key={part}>
                                {at ? " " : null}
                                <span className="nowrap">{part}</span>
                              </Fragment>
                            ))}
                            {column.yearBefore ? (
                              <span className="row-note"> (year before)</span>
                            ) : null}
                          </th>
                        ))}
                        {hasMenu ? (
                          <th scope="col">
                            <span className="sr-only">Actions</span>
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(({ entry, cells }) => {
                        const subject = rowSubject(data, entry, tagIds, location.search);
                        const side = rowSide(data, entry);
                        return (
                          <tr key={entry.key}>
                            {/* A balance report keeps a closed account's
                                history, so without saying so its past reads as
                                money still held. */}
                            <th scope="row">
                              {data.report === "categories" ? (
                                <CategoryFigureLink
                                  className="report-row-link"
                                  {...categoryOfRow(entry.key)}
                                  search={location.search}
                                  currency={currency}
                                  countsArchived={includeArchived}
                                >
                                  {entry.label}
                                </CategoryFigureLink>
                              ) : subject ? (
                                <Link className="report-row-link" to={subject}>
                                  {entry.label}
                                </Link>
                              ) : (
                                entry.label
                              )}
                              {side ? (
                                <>
                                  {" "}
                                  <span className="row-note">({side})</span>
                                </>
                              ) : null}
                              {entry.archived ? (
                                <span className="row-note"> (archived)</span>
                              ) : null}
                            </th>
                            {cells.map((value, at) => (
                              <Figure
                                key={columnName(columns[at]!)}
                                value={value}
                                currency={currency}
                                expected={
                                  data.accumulation === "historical" && usuallyBelowZero(entry.kind)
                                }
                                strong={columns[at]!.closing}
                                yearBefore={columns[at]!.yearBefore}
                              />
                            ))}
                            {/* Last, in a column of its own, where every other
                                table puts its row menu (9.8). It sat inside the
                                row header, pushed by `space-between` to the
                                first column's right edge — the middle of a wide
                                table, and a different place in each currency's
                                table because each sizes its own columns. */}
                            {hasMenu ? (
                              <td className="row-actions">
                                <RowMenu label={`Actions for ${entry.label}`}>
                                  <button
                                    onClick={() =>
                                      setBehind({
                                        row: entry.key,
                                        label: entry.label,
                                        currency,
                                        total: entry.total,
                                      })
                                    }
                                  >
                                    Show entries
                                  </button>
                                  {excludable ? (
                                    <button
                                      onClick={() => {
                                        setExcluded(new Map(excluded).set(entry.key, entry.label));
                                        // The row this control lived on is
                                        // leaving; the pills that undo it are
                                        // where a keyboard user lands.
                                        requestAnimationFrame(() =>
                                          exclusionsNote.current?.focus(),
                                        );
                                      }}
                                    >
                                      Exclude from this view
                                    </button>
                                  ) : null}
                                </RowMenu>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                    {footers.length ? (
                      <tfoot>
                        {footers.map((footer) => (
                          <tr key={footer.label}>
                            <th scope="row">{footer.label}</th>
                            {footer.cells.map((value, at) => (
                              <Figure
                                key={columnName(columns[at]!)}
                                value={value}
                                currency={currency}
                                strong
                                yearBefore={columns[at]!.yearBefore}
                              />
                            ))}
                            {hasMenu ? <td /> : null}
                          </tr>
                        ))}
                      </tfoot>
                    ) : null}
                  </table>
                </div>
              </section>
            );
          })}
        </div>
      )}
      {flow ? (
        <EntriesDialog report={flow} asked={asked} of={behind} onClose={() => setBehind(null)} />
      ) : null}
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { BarChart3, SlidersHorizontal } from "lucide-react";
import { useRef, useState } from "react";
import { BarChart, ChartLegend, LineChart } from "../charts.js";
import { api, queryString, type Account, type Report } from "../api.js";
import {
  Alert,
  DateRangeBar,
  EmptyState,
  Note,
  PageHeader,
  RowMenu,
  Select,
  Skeleton,
} from "../components.js";
import { formatDate, formatMoney, isNegativeMoney, sumMoney } from "../money.js";
import { useDateRange } from "../date-range.js";
import { Link, Navigate, useLocation, useParams, useSearchParams } from "../router.js";
import { reportBuckets, reportNames, type ReportName } from "../../shared/domain.js";
import { emptyScreen, waysOut } from "../list-filters.js";

/**
 * Where a report row's subject lives, or null where it has none.
 *
 * 11.10: a summary that names something the app has a page for links to it,
 * carrying `location.search` so the range travels. Every row on this page was a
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
 * Three kinds of row link nowhere, and each is an absence rather than an
 * oversight. Income and expenses buckets by kind alone, so its key is the word
 * "income"; cash flow's keys are segments of an arithmetic; and an
 * uncategorized row is the absence of a category, so `/categories/uncategorized`
 * would be a 404 — the condition 11.10 names.
 */
function rowSubject(report: Report, key: string): string | null {
  if (report.accumulation === "historical") return `/accounts/${key}`;
  if (report.report !== "categories") return null;
  const categoryId = key.slice(key.indexOf(":") + 1);
  return categoryId === "uncategorized" ? null : `/categories/${categoryId}`;
}

const TITLES: Record<ReportName, string> = {
  "net-worth": "Net worth",
  "income-expense": "Income and expenses",
  categories: "Categories",
  "cash-flow": "Cash flow",
  "balance-sheet": "Balance sheet",
  "trial-balance": "Trial balance",
};

/**
 * What the first column holds, per report.
 *
 * It said "Row" on all six. Every body row is a `th scope="row"`, so a screen
 * reader pairs the two and announced "Row: Rent" — the table's own structure
 * read out as though it were the data. Every other first-column header in the
 * client names the thing, and `BudgetsPage` already computes one.
 *
 * Six entries rather than a categories/else pair: `income-expense` rows are the
 * literals "Income" and "Expenses" and `cash-flow` rows are activity segments,
 * so neither holds an account and both would be mislabeled by the obvious
 * two-way answer.
 */
const ROW_HEADINGS: Record<ReportName, string> = {
  "net-worth": "Account",
  "income-expense": "Line",
  categories: "Category",
  "cash-flow": "Movement",
  "balance-sheet": "Account",
  "trial-balance": "Account",
};

const BLURBS: Record<ReportName, string> = {
  "net-worth": "What your accounts held at the end of each period.",
  "income-expense": "What came in and what went out over each period.",
  categories: "Where the money went and where it came from, by what you filed it under.",
  "cash-flow":
    "Movements in and out of the accounts you can spend from, by where the money came from and went to.",
  "balance-sheet": "What every account holds, as of one date.",
  "trial-balance":
    "Every account including the ledger's own counter-accounts. It totals zero when the books are whole.",
};

const BUCKET_LABELS: Record<string, string> = {
  none: "One column",
  week: "Weekly",
  month: "Monthly",
  quarter: "Quarterly",
  year: "Yearly",
};

const isReportName = (value: string | undefined): value is ReportName =>
  reportNames.includes(value as ReportName);

export default function ReportsPage() {
  const { report: param } = useParams<{ report?: string }>();
  const report: ReportName = isReportName(param) ? param : "net-worth";
  const location = useLocation();
  const { start, end } = useDateRange();
  const [params, setParams] = useSearchParams();
  const bucket = params.get("bucket") ?? "";
  const includeArchived = params.get("archived") === "1";
  // The one control on this page that keeps rows out of the report, and the
  // empty state never mentioned it: a ledger whose accounts are all archived
  // was told to go and add a transaction. Grouping is not a filter — it moves
  // the columns, never the rows — and the exclusion pills apply below the
  // query, which is what this slot is testing.
  const { ways } = emptyScreen([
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

  const query = useQuery({
    queryKey: ["report", report, start, end, bucket, includeArchived],
    queryFn: () =>
      api<Report>(
        `/api/v1/reports/${report}?${queryString({
          start,
          end,
          bucket,
          ...(includeArchived ? { includeArchived: "true" } : {}),
        })}`,
      ),
    // Every figure here is derived from transactions edited on other pages, and
    // none of those mutations knows to invalidate a report. Refetching on mount
    // closes that window at the one place that reads it, rather than adding this
    // key to eight mutation callbacks that would each have to remember it.
    staleTime: 0,
    refetchOnMount: "always",
  });

  const setBucket = (next: string) => {
    const updated = new URLSearchParams(params);
    if (next) updated.set("bucket", next);
    else updated.delete("bucket");
    setParams(updated, { replace: true });
  };

  // In the URL, like the range and the grouping, so a report somebody sends
  // somebody else is the report they were looking at.
  const setIncludeArchived = (next: boolean) => {
    const updated = new URLSearchParams(params);
    if (next) updated.set("archived", "1");
    else updated.delete("archived");
    setParams(updated, { replace: true });
  };

  const data = query.data;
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

  // A balance is as of a day, the last of its period; a period's movement is
  // between two. Headed with the first, a January column of closing balances
  // said "Jan 1" over the figure for the 31st. Heading a single wide column of
  // movement with only its first day reads as a report about that day rather
  // than about everything up to now.
  const columnHeading = (entry: { start: string; end: string }) => {
    if (data?.accumulation === "historical") return formatDate(entry.end);
    if (plotted) return formatDate(entry.start);
    return `${formatDate(entry.start)} – ${formatDate(entry.end)}`;
  };

  return (
    <>
      {/* A report name this page does not know drew Net worth under an address
          that still said otherwise. Replaced rather than pushed, so Back does
          not land on the bad address again; inside the page rather than as an
          early return, so the page's first return still carries its header. */}
      {param !== undefined && !isReportName(param) ? (
        <Navigate to={{ pathname: "/reports", search: location.search }} replace />
      ) : null}
      <PageHeader eyebrow="Reports" title={TITLES[report]} description={BLURBS[report]} />

      <nav className="report-tabs" aria-label="Reports">
        {reportNames.map((name) => (
          <Link
            key={name}
            to={{ pathname: `/reports/${name}`, search: location.search }}
            className={name === report ? "report-tab is-current" : "report-tab"}
            aria-current={name === report ? "page" : undefined}
          >
            {TITLES[name]}
          </Link>
        ))}
      </nav>

      {/* The range sits directly under the picker, as it does on every other
          page that has one. It was below the options bar here alone, so the
          one control every page shares was the one in a different place. */}
      <DateRangeBar />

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
        <Select
          aria-label="Group by"
          value={bucket}
          onChange={(event) => setBucket(event.target.value)}
        >
          <option value="">Default grouping</option>
          {reportBuckets.map((option) => (
            <option key={option} value={option}>
              {BUCKET_LABELS[option]}
            </option>
          ))}
        </Select>
        <label className="check-label">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(event) => setIncludeArchived(event.target.checked)}
          />
          Include archived accounts
        </label>
      </div>

      {/* The flag cannot mean one thing on both kinds of report, so the page says
          which. On a balance it changes no figure — a closed account holds
          nothing, and its history is reported either way — it only decides
          whether a row flat at zero is listed. On a movement report it decides
          whether a closed account's activity is counted at all. */}
      {data ? (
        <Note>
          {data.accumulation === "historical"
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

      {query.error ? <Alert>{query.error.message}</Alert> : null}

      {query.isPending ? (
        <div className="currency-sections">
          <Skeleton height={220} label="Loading the report…" />
        </div>
      ) : query.error ? null : !data?.currencies.length ? (
        <EmptyState
          icon={BarChart3}
          title={ways.length ? "Nothing in this view to report" : "Nothing to report yet"}
          body={`This report is worked out from the transactions in this date range. Add some, or bring in a bank file, and it fills in.${
            ways.length ? ` ${waysOut(ways)}` : ""
          }`}
          action={
            // Named as the page it lands on (16): it was "Add transaction",
            // which this link does not do — it navigates, and the page it
            // reached refused to add anything to a ledger with no account.
            noAccounts ? (
              <Link className="button button-primary" to="/accounts">
                Go to Accounts
              </Link>
            ) : (
              <Link className="button button-primary" to="/transactions">
                Go to Transactions
              </Link>
            )
          }
          guide="net-worth"
        />
      ) : (
        <div className="currency-sections">
          {data.currencies.map((currency) => {
            const rows = excludable
              ? currency.rows.filter((entry) => !excluded.has(entry.key))
              : currency.rows;
            // Recomputed from the rows on screen — exactly, over the decimal
            // strings — because a footer summing rows the view has hidden
            // would disagree with every column above it.
            const totals =
              excludable && excluded.size
                ? currency.totals.map((_, position) =>
                    sumMoney(rows.map((entry) => entry.values[position] ?? "0")),
                  )
                : currency.totals;
            // The footer's last cell, which was left empty under the bold
            // Total column — so with one period the footer's figure sat under
            // the period and looked filed in the wrong column. A row's total
            // is its sum for a movement and its closing for a balance (the
            // server's `assemble`), so adding the totals on screen gives the
            // grand total for a flow and what is held at the close for a
            // balance with no branch, and it leaves out excluded rows as the
            // period cells beside it do.
            const columnTotal = sumMoney(rows.map((entry) => entry.total));
            const series = rows.map((entry) => ({
              key: entry.key,
              label: entry.label,
              values: entry.values,
              // The color it had before anything was excluded, so a line
              // does not change clothes at exactly the moment somebody is
              // comparing the view with and without a category.
              paint: currency.rows.indexOf(entry),
            }));
            return (
              <section className="panel" key={currency.currency}>
                <div className="panel-header">
                  <h2>{currency.currency}</h2>
                  <span>As of {formatDate(data.asOf)}</span>
                </div>

                {plotted ? (
                  <>
                    {data.accumulation === "historical" ? (
                      <LineChart
                        buckets={data.buckets}
                        bucket={data.bucket}
                        series={series}
                        currency={currency.currency}
                        title={`${TITLES[report]} over time, in ${currency.currency}`}
                      />
                    ) : (
                      <BarChart
                        buckets={data.buckets}
                        bucket={data.bucket}
                        series={series}
                        currency={currency.currency}
                        title={`${TITLES[report]} by period, in ${currency.currency}`}
                      />
                    )}
                    <ChartLegend series={series} />
                  </>
                ) : null}

                <div
                  className="table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label={`${TITLES[report]} in ${currency.currency}`}
                >
                  <table className="data-table report-table">
                    <caption className="sr-only">
                      {TITLES[report]} in {currency.currency}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{ROW_HEADINGS[report]}</th>
                        {data.buckets.map((entry) => (
                          <th scope="col" className="align-right" key={entry.start}>
                            {columnHeading(entry)}
                          </th>
                        ))}
                        <th scope="col" className="align-right">
                          {data.accumulation === "historical" ? "Closing" : "Total"}
                        </th>
                        {excludable ? (
                          <th scope="col">
                            <span className="sr-only">Actions</span>
                          </th>
                        ) : null}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((entry) => {
                        const subject = rowSubject(data, entry.key);
                        /* The name, linked where it has somewhere to go. */
                        const name = (
                          <>
                            {subject ? (
                              <Link
                                className="report-row-link"
                                to={{ pathname: subject, search: location.search }}
                              >
                                {entry.label}
                              </Link>
                            ) : (
                              entry.label
                            )}
                            {entry.archived ? <span className="row-note"> (archived)</span> : null}
                          </>
                        );
                        return (
                          <tr key={entry.key}>
                            {/* A balance report keeps a closed account's
                                history, so without saying so its past reads as
                                money still held. `name` carries that. */}
                            <th scope="row">{name}</th>
                            {entry.values.map((value, position) => (
                              <td
                                className={`align-right${isNegativeMoney(value) ? " money-negative" : ""}`}
                                key={data.buckets[position]?.start ?? position}
                              >
                                {formatMoney(value, currency.currency)}
                              </td>
                            ))}
                            <td
                              className={`align-right${isNegativeMoney(entry.total) ? " money-negative" : ""}`}
                            >
                              <strong>{formatMoney(entry.total, currency.currency)}</strong>
                            </td>
                            {/* Last, in a column of its own, where every other
                                table puts its row menu (9.8). It sat inside the
                                row header, pushed by `space-between` to the
                                first column's right edge — the middle of a wide
                                table, and a different place in each currency's
                                table because each sizes its own columns. */}
                            {excludable ? (
                              <td className="row-actions">
                                <RowMenu label={`Actions for ${entry.label}`}>
                                  <button
                                    onClick={() => {
                                      setExcluded(new Map(excluded).set(entry.key, entry.label));
                                      // The row this control lived on is
                                      // leaving; the pills that undo it are
                                      // where a keyboard user lands.
                                      requestAnimationFrame(() => exclusionsNote.current?.focus());
                                    }}
                                  >
                                    Exclude from this view
                                  </button>
                                </RowMenu>
                              </td>
                            ) : null}
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <th scope="row">
                          {report === "categories"
                            ? "Total filed"
                            : data.accumulation === "historical"
                              ? "Total held"
                              : "Net"}
                        </th>
                        {totals.map((value, position) => (
                          <td
                            className={`align-right${isNegativeMoney(value) ? " money-negative" : ""}`}
                            key={data.buckets[position]?.start ?? position}
                          >
                            <strong>{formatMoney(value, currency.currency)}</strong>
                          </td>
                        ))}
                        <td
                          className={`align-right${isNegativeMoney(columnTotal) ? " money-negative" : ""}`}
                        >
                          <strong>{formatMoney(columnTotal, currency.currency)}</strong>
                        </td>
                        {excludable ? <td /> : null}
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}

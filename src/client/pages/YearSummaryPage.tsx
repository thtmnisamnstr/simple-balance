import { useQuery } from "@tanstack/react-query";
import { Download, FileText, Printer } from "lucide-react";
import { Fragment, useState } from "react";
import { api, queryString, type Report } from "../api.js";
import {
  Alert,
  Button,
  DateRangeBar,
  EmptyState,
  Note,
  PageHeader,
  Skeleton,
  type AlertKind,
} from "../components.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { periodSearch } from "../date-range.js";
import { formatDate } from "../money.js";
import {
  Figure,
  ReportOptions,
  ReportTabs,
  stillToCome,
  useReportControls,
} from "../ReportControls.js";
import { useReportEntries } from "../ReportEntries.js";
import { saveCsv } from "../report-csv.js";
import { useLocation } from "../router.js";
import { CategoryFigureLink } from "../CategoryFigureLink.js";
import { categoryOfRow } from "../narrowing.js";
import { OpenedFilterNotes, SavedFilters, type useOpenedFilter } from "../SavedFilters.js";
import { useEveryAccount } from "../SetFilter.js";
import { useTags } from "../tags.js";
import { yearSummaries, yearSummaryCsv } from "../year-summary.js";

/**
 * Income and spending by category between any two dates, for whoever fills in a
 * tax return. It is the categories report in one column, read again with a sum
 * under each side and the entries each figure is made of, and prints as that.
 */
export default function YearSummaryPage({
  opened,
  ownMonths,
}: {
  opened: ReturnType<typeof useOpenedFilter>;
  /** Whether this person's months start on a day of their own, which these do not. */
  ownMonths: boolean;
}) {
  const location = useLocation();
  const controls = useReportControls("year-summary");
  const { includeArchived, compare, accountIds, tagIds, asked, start, end } = controls;
  // A category's page reads "Last year" by their months, so what a figure opens
  // is asked for by its days.
  const search = ownMonths ? periodSearch(location.search, { start, end }) : location.search;
  const [notice, setNotice] = useState<{ kind: AlertKind; message: string } | null>(null);
  // Component state, as the categories report's exclusions are (`web.md` 11.8):
  // how much of the answer to read, and not which answer it is.
  const [listing, setListing] = useState(false);
  const sent = { ...asked, bucket: "none", compare: compare ? "previous-year" : undefined };
  const query = useQuery({
    queryKey: ["report", "categories", sent],
    queryFn: () => api<Report>(`/api/v1/reports/categories?${queryString(sent)}`),
    // For the reason the other reports read again on every visit: nothing that
    // edits an entry knows to invalidate this.
    staleTime: 0,
    refetchOnMount: "always",
  });
  const entries = useReportEntries("categories", asked, null, listing);
  const listed = listing ? (entries.data?.entries ?? null) : null;
  const data = query.data;
  const ahead = stillToCome(data);
  const summaries = data ? yearSummaries(data, listed) : [];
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

  const everyAccount = useEveryAccount();
  const everyTag = useTags();
  const named = (ids: readonly string[], records: readonly { id: string; name: string }[]) =>
    ids.map((id) => records.find((one) => one.id === id)?.name ?? "one not listed").join(", ");

  // Not while the entries are still on their way: a file or a page of paper
  // without them looks exactly like one nobody asked to list them. Nor the
  // names, or the paper says "one not listed" of an account that is.
  const waiting =
    query.isPending ||
    (listing && entries.isPending) ||
    (byAccount && everyAccount.pending) ||
    (byTag && !everyTag.loaded && !everyTag.error);
  const why = waiting || query.error ? undefined : "This summary is empty.";

  return (
    <>
      <PageHeader
        eyebrow="Reports"
        title="Year summary"
        description="Income and spending by category between any two dates, for a calendar year or a tax year."
        actions={
          <>
            <Button
              variant="secondary"
              disabled={waiting || !summaries.length}
              disabledReason={why}
              onClick={() =>
                saveCsv(
                  yearSummaryCsv(summaries, { listing: listed !== null, compared: compare }),
                  `year-summary-${data?.asOf ?? ""}.csv`,
                )
              }
            >
              <Download size={16} /> Download CSV
            </Button>
            <Button
              variant="secondary"
              disabled={waiting || !summaries.length}
              disabledReason={why}
              onClick={() => window.print()}
            >
              <Printer size={16} /> Print
            </Button>
          </>
        }
      />
      <OpenedFilterNotes opened={opened} />
      {notice ? (
        <Alert kind={notice.kind} takeFocus>
          {notice.message}
        </Alert>
      ) : null}
      <ReportTabs view="year-summary" />
      <DateRangeBar />
      <ReportOptions
        view="year-summary"
        controls={controls}
        saved={
          <SavedFilters
            page="reports"
            opened={opened}
            current={controls.current}
            notify={setNotice}
          />
        }
      >
        <label className="check-label">
          <input
            type="checkbox"
            checked={listing}
            onChange={(event) => setListing(event.target.checked)}
          />
          List the entries behind each figure
        </label>
      </ReportOptions>

      {/* Printed with the figures, unlike the bars above, because whoever is
          handed the paper has nothing else to say what days it covers, or that
          it is about some of the accounts and not all of them. */}
      {data ? (
        <Note>
          {data.buckets[0]
            ? `${formatDate(data.buckets[0].start)} – ${formatDate(data.buckets.at(-1)!.end)}. `
            : null}
          This isn’t tax advice. It adds up what you filed under each category, and does not know
          what is taxable or what you can deduct.
          {includeArchived
            ? " Archived accounts are counted."
            : " What went through archived accounts is left out."}
          {ownMonths
            ? " Its months and years are the calendar’s, not the ones that start on the day you chose in Settings."
            : null}
          {byAccount
            ? ` Only these accounts are counted: ${named(accountIds, everyAccount.listed)}.`
            : null}
          {byTag
            ? ` Only entries with any of these tags are counted: ${named(tagIds, everyTag.tags)}.`
            : null}
        </Note>
      ) : null}

      {query.error ? <Alert>{query.error.message}</Alert> : null}
      {listing && entries.error ? (
        <Alert>The entries did not load. {entries.error.message}</Alert>
      ) : null}

      {query.isPending ? (
        <Skeleton height={220} label="Loading the summary…" />
      ) : query.error ? null : !summaries.length ? (
        <EmptyState
          level={2}
          icon={FileText}
          guide="track-your-spending"
          title={
            ahead?.title ?? (narrowed ? "Nothing matches this view" : "Nothing filed in this range")
          }
          body={
            ahead
              ? ahead.body
              : narrowed
                ? `Nothing in this date range is on what you narrowed it to. ${waysOut(ways)}`
                : `Nothing was earned or spent between these dates. Widen them to look further back. ${waysOut(ways)}`
          }
        />
      ) : (
        <div className="currency-sections print-alone">
          {listing && entries.isPending ? (
            <Skeleton height={28} label="Loading the entries…" />
          ) : null}
          {summaries.map((summary) => (
            <section className="panel" key={summary.currency}>
              <div className="panel-header">
                <h2>{summary.currency}</h2>
                <span>As of {formatDate(data!.asOf)}</span>
              </div>
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label={`Year summary in ${summary.currency}`}
              >
                <table className="data-table summary-table">
                  <caption className="sr-only">
                    Income and spending by category in {summary.currency}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">{listed ? "Category and payee" : "Category"}</th>
                      {listed ? (
                        <>
                          <th scope="col">Date</th>
                          <th scope="col">Account</th>
                        </>
                      ) : null}
                      <th scope="col" className="align-right">
                        Amount
                      </th>
                      {compare ? (
                        <th scope="col" className="align-right">
                          Year before
                        </th>
                      ) : null}
                    </tr>
                  </thead>
                  {summary.sides.map((side) => (
                    <tbody key={side.kind}>
                      <tr className="summary-side">
                        <th scope="rowgroup" colSpan={2 + (listed ? 2 : 0) + (compare ? 1 : 0)}>
                          {side.title}
                        </th>
                      </tr>
                      {side.lines.map((line) => (
                        <Fragment key={line.key}>
                          <tr>
                            <th scope="row" colSpan={listed ? 3 : undefined}>
                              <CategoryFigureLink
                                className="report-row-link"
                                {...categoryOfRow(line.key)}
                                search={search}
                                currency={summary.currency}
                                countsArchived={includeArchived}
                              >
                                {line.label}
                              </CategoryFigureLink>
                            </th>
                            <Figure value={line.amount} currency={summary.currency} />
                            {compare ? (
                              <Figure value={line.before} currency={summary.currency} yearBefore />
                            ) : null}
                          </tr>
                          {line.entries?.map((entry) => (
                            <tr
                              className="summary-entry"
                              key={`${entry.transactionId}:${entry.legId}:${entry.date}`}
                            >
                              <th scope="row">
                                {entry.payee}
                                {entry.description ? (
                                  <span className="row-note"> {entry.description}</span>
                                ) : null}
                              </th>
                              <td className="nowrap">{formatDate(entry.date)}</td>
                              <td>{entry.accountName}</td>
                              <Figure value={entry.amount} currency={entry.currency} />
                              {compare ? <td /> : null}
                            </tr>
                          ))}
                        </Fragment>
                      ))}
                      <tr className="summary-total">
                        <th scope="row" colSpan={listed ? 3 : undefined}>
                          Total {side.title.toLowerCase()}
                        </th>
                        <Figure value={side.total} currency={summary.currency} strong />
                        {compare ? (
                          <Figure
                            value={side.before}
                            currency={summary.currency}
                            strong
                            yearBefore
                          />
                        ) : null}
                      </tr>
                    </tbody>
                  ))}
                  <tfoot>
                    <tr>
                      <th scope="row" colSpan={listed ? 3 : undefined}>
                        Income less spending
                      </th>
                      <Figure value={summary.net} currency={summary.currency} strong />
                      {compare ? (
                        <Figure
                          value={summary.before}
                          currency={summary.currency}
                          strong
                          yearBefore
                        />
                      ) : null}
                    </tr>
                  </tfoot>
                </table>
              </div>
            </section>
          ))}
        </div>
      )}
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CalendarCheck, History, Tags } from "lucide-react";
import { api, queryString, type Category, type Report } from "../api.js";
import {
  Badge,
  DateRangeBar,
  MetricTile,
  Note,
  PageHeader,
  ReadFailures,
  Skeleton,
} from "../components.js";
import { formatDate, formatMoney, isNegativeMoney, isZeroMoney } from "../money.js";
import { useDateRange } from "../date-range.js";
import { namesRecord, recordFailure } from "../record-address.js";
import { betweenPages, Link, useLocation, useParams } from "../router.js";
import { TransactionBrowser } from "../TransactionBrowser.js";
import { categoryKindLabels } from "../select-options.js";

const kindLabels = categoryKindLabels;

/** The two sides of the books a category can hold money on, in the order shown. */
const sides = ["expense", "income"] as const;
type Side = (typeof sides)[number];
const sideNoun: Record<Side, string> = { expense: "Spending", income: "Income" };

type Total = { currency: string; side: Side; total: string };

/**
 * What this category holds, per currency and per side, out of a report.
 *
 * The categories report keys a row `"<kind>:<categoryId>"`, and a category that
 * covers both directions, or that did once, carries a row under each. They are
 * two figures and not two parts of one: both arrive as magnitudes, so adding
 * them reported $100 spent and $100 received as $200 of nothing in particular.
 */
function totalsOf(report: Report | undefined, categoryId: string): Total[] {
  return (report?.currencies ?? []).flatMap((currency) =>
    sides.flatMap((side) => {
      const row = currency.rows.find((one) => one.key === `${side}:${categoryId}`);
      return row && !isZeroMoney(row.total)
        ? [{ currency: currency.currency, side, total: row.total }]
        : [];
    }),
  );
}

export default function CategoryDetailPage() {
  const { categoryId = "" } = useParams();
  const location = useLocation();
  const { start, end } = useDateRange();
  const category = useQuery({
    queryKey: ["categories", categoryId],
    queryFn: () => api<Category>(`/api/v1/categories/${categoryId}`),
    enabled: namesRecord(categoryId),
  });

  /**
   * The two figures the page was missing, read out of the categories report
   * rather than out of a route of this page's own.
   *
   * A detail page with no summary reads as one that failed to load its middle,
   * and this is the page somebody opens to ask what a category costs them. The
   * report already answers exactly that — a sum per category over a range — so
   * taking it from there is a page change rather than a product change. A new
   * `/api/v1` route would have been the other way, and by `AGENTS.md`'s parity
   * invariant it would have had to arrive with an MCP tool beside it.
   *
   * Two calls, because the second is deliberately unbounded: `start` and `end`
   * are optional on the report and `queryString` drops what is falsy, so an
   * empty range is everything up to today.
   *
   * Keyed under "summary", which is what every action that moves money
   * refreshes, and the register below is one of the places money is moved from.
   * Under "report" nothing named them, so recategorizing an entry took it off
   * the list and left it in the two figures above the list until the page was
   * opened again.
   *
   * Archived accounts are counted, because the list holds what was filed on
   * them. Left out, a category last used on one had entries and no figures.
   */
  const inRange = useQuery({
    queryKey: ["summary", "category", start, end],
    queryFn: () =>
      api<Report>(
        `/api/v1/reports/categories?${queryString({ start, end, bucket: "none", includeArchived: "true" })}`,
      ),
    enabled: namesRecord(categoryId),
  });
  const allTime = useQuery({
    queryKey: ["summary", "category", "all-time"],
    queryFn: () =>
      api<Report>(
        `/api/v1/reports/categories?${queryString({ bucket: "none", includeArchived: "true" })}`,
      ),
    enabled: namesRecord(categoryId),
  });

  /**
   * The back link and the page header, before any of the four states rather
   * than after them.
   *
   * `web.md` 12.1 says four states per list, and nothing said the four states
   * are states of the page's BODY. So this page returned its skeleton and its
   * alert from above the header and took the title, the eyebrow and the way
   * back to the list down with them — and `document.title` is set inside
   * `PageHeader`, whose own comment is that two windows of this app are
   * otherwise indistinguishable in a task switcher. A fresh tab on this URL
   * read the bare app name until the query landed, and forever if it failed.
   *
   * The eyebrow waits for the name, because an eyebrow and an `h1` saying the
   * same word is decoration that reads as structure (16).
   */
  const header = (
    <>
      <Link
        className="back-link"
        to={{ pathname: "/categories", search: betweenPages(location.search) }}
      >
        <ArrowLeft size={16} /> All categories
      </Link>
      <PageHeader
        eyebrow={category.data ? "Category" : undefined}
        title={category.data?.name ?? "Category"}
        description="Transactions assigned to this category."
        actions={
          category.data ? (
            <>
              <Badge tone={category.data.kind === "expense" ? "red" : "green"}>
                <Tags size={14} /> {kindLabels[category.data.kind]}
              </Badge>
              {category.data.archivedAt ? <Badge>Archived</Badge> : null}
            </>
          ) : undefined
        }
      />
    </>
  );

  const known = category.data;
  const failure = known
    ? null
    : recordFailure({
        id: categoryId,
        error: category.error,
        what: "category",
        list: { to: "/categories", label: "Categories" },
      });
  if (failure)
    return (
      <>
        {header}
        {failure}
      </>
    );

  const ranged = totalsOf(inRange.data, categoryId);
  const ever = totalsOf(allTime.data, categoryId);
  const held = [...ranged, ...ever];
  // One tile of each per currency and side the category has ever held money on.
  const tiles = [...new Set(held.map((entry) => entry.currency))].flatMap((currency) =>
    sides
      .filter((side) => held.some((entry) => entry.currency === currency && entry.side === side))
      .map((side) => ({ currency, side })),
  );
  /* One currency is the ordinary case and reads best with a bare label; a
     category that spans two needs the code or the two tiles are a riddle. */
  const spans = new Set(tiles.map((tile) => tile.currency)).size > 1;
  const suffix = (currency: string) => (spans ? ` (${currency})` : "");
  // The side is named where it could be either. The badge beside the title
  // already says it for a category that only runs one way.
  const named = known?.kind === "both" || new Set(tiles.map((tile) => tile.side)).size > 1;
  const label = (side: Side, when: string, currency: string) =>
    `${named ? `${sideNoun[side]}, ${when.toLowerCase()}` : when}${suffix(currency)}`;
  // A figure that did not load is not zero (`common.md`, "Zero is a value"):
  // a failed read rendered $0.00 here, which is a claim about the ledger the
  // page had no grounds for. A dash, beside the alert saying why — the same
  // "—" the tiles show while loading, rather than a second placeholder.
  const totalIn = (entries: readonly Total[], tile: Omit<Total, "total">) =>
    entries.find((entry) => entry.currency === tile.currency && entry.side === tile.side)?.total;
  const figure = (total: string | undefined, currency: string, unknown: boolean) =>
    total === undefined && unknown ? "—" : formatMoney(total ?? "0", currency);
  // Both figures stop at today, like every total in the product, and the list
  // under them does not: it holds what is already entered for next month. So
  // each says the day it goes up to, and where the list can run past that day
  // the page says what the difference is.
  const upTo = (report: Report | undefined) =>
    report ? `Dated up to ${formatDate(report.asOf)}` : undefined;
  const listRunsPast = inRange.data && (end === "" || end > inRange.data.asOf);

  return (
    <>
      {header}
      {/* The all-time read can fail on its own, and its tile showed $0.00 with
          nothing saying so. */}
      <ReadFailures
        reads={[
          ["total for this range", inRange.error],
          ["all-time total", allTime.error],
        ]}
      />
      <DateRangeBar />
      {known ? null : <Skeleton height={112} label="Loading category…" />}
      {known && tiles.length ? (
        <section
          className="metric-grid"
          aria-label="What this category holds"
          aria-busy={inRange.isFetching || allTime.isFetching}
        >
          {tiles.map((tile) => {
            const total = totalIn(ranged, tile);
            return (
              <MetricTile
                key={`range-${tile.currency}-${tile.side}`}
                icon={CalendarCheck}
                label={label(tile.side, "In this range", tile.currency)}
                figure={figure(total, tile.currency, inRange.isPending || inRange.isError)}
                negative={isNegativeMoney(total ?? "0")}
                note={upTo(inRange.data)}
              />
            );
          })}
          {tiles.map((tile) => {
            const total = totalIn(ever, tile);
            return (
              <MetricTile
                key={`ever-${tile.currency}-${tile.side}`}
                icon={History}
                label={label(tile.side, "All time", tile.currency)}
                figure={figure(total, tile.currency, allTime.isPending || allTime.isError)}
                negative={isNegativeMoney(total ?? "0")}
                note={upTo(allTime.data)}
              />
            );
          })}
        </section>
      ) : null}
      {listRunsPast ? (
        <Note>
          Any entry dated after {formatDate(inRange.data!.asOf)} is listed below and not counted
          yet, because that money has not moved.
        </Note>
      ) : null}
      {/* Before the category has arrived as well as after, as on an account's
          page: its list needs only the id in the address. */}
      <section className="account-transactions">
        <TransactionBrowser
          heading={{
            kind: "section",
            title: "Transactions",
            // "Or add" only where adding is offered, as on an account's page.
            description:
              known && !known.archivedAt
                ? "Filter, search, export, or add activity in this category."
                : "Filter, search, or export activity in this category.",
          }}
          includeStaged
          fixedCategoryId={categoryId}
          initialType={known?.kind === "income" ? "deposit" : "withdrawal"}
          allowCreate={Boolean(known) && !known?.archivedAt}
          // The empty register's way out, where it would otherwise offer the
          // add this page withholds. Restore is on the list in the sidebar.
          createRefusal={
            known?.archivedAt
              ? "This category is archived. Restore it from Categories to file entries under it."
              : undefined
          }
          showDateRange={false}
        />
      </section>
    </>
  );
}

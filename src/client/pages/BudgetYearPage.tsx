import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CalendarRange, Download } from "lucide-react";
import { useState } from "react";
import { BUDGET_YEARS } from "../../shared/domain.js";
import { listed } from "../../shared/names.js";
import { periodAt, periodOf } from "../../shared/periods.js";
import {
  api,
  queryString,
  type BudgetYear,
  type BudgetYearCell,
  type BudgetYearRow,
  type BudgetYearSection,
} from "../api.js";
import { budgetsSearch, UNBUDGETED_LEFT_OUT, UNBUDGETED_PARAMETER } from "../budget-display.js";
import {
  budgetYearCsv,
  cellInWords,
  hasBudgets,
  isUnderGroup,
  MONTHS_IN,
  monthsOf,
  overColumn,
  periodOfYear,
  rowNotes,
  sectionInWords,
} from "../budget-year.js";
import { CategoryFigureLink } from "../CategoryFigureLink.js";
import {
  Badge,
  Button,
  EmptyState,
  Note,
  PageHeader,
  ReadFailures,
  Select,
  Skeleton,
} from "../components.js";
import { periodSearch } from "../date-range.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { formatDate, formatOrdinal, isNegativeMoney, roundedMoney } from "../money.js";
import { useMonthStarts } from "../month-starts.js";
import { saveCsv } from "../report-csv.js";
import { betweenPages, Link, useLocation, useSearchParams } from "../router.js";
import { useTimezone, useToday } from "../timezone.js";

const YEAR_PARAMETER = "year";

/** The year an address asks for, or none where what it holds is not one. */
const yearAsked = (params: URLSearchParams) => {
  const asked = params.get(YEAR_PARAMETER) ?? "";
  const year = /^\d{4}$/.test(asked) ? Number(asked) : Number.NaN;
  return year >= BUDGET_YEARS.first && year <= BUDGET_YEARS.last ? year : null;
};

/**
 * Twelve months of budgets at once, which is the question a month cannot
 * answer: whether the year is going to plan.
 *
 * Read and never edited. An amount is changed on Budgets, where what changing
 * it does to the months around it is said.
 */
export default function BudgetYearPage() {
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const today = useToday(useTimezone());
  const monthStarts = useMonthStarts();
  // The year of the month under way, which on 27 December is next year's for
  // somebody whose January starts on the 25th.
  const year = yearAsked(params) ?? Number(periodOf(monthStarts, "year", today).key.slice(0, 4));
  const includeUnbudgeted = params.get(UNBUDGETED_PARAMETER) !== UNBUDGETED_LEFT_OUT;
  const set = (key: string, value: string | null) => {
    const updated = new URLSearchParams(params);
    if (value === null) updated.delete(key);
    else updated.set(key, value);
    setParams(updated, { replace: true });
  };
  const query = useQuery({
    queryKey: ["budgets", "year", year, includeUnbudgeted],
    queryFn: () =>
      api<BudgetYear>(
        `/api/v1/budget-year?${queryString({
          year: String(year),
          // Both ways, because a value left out is the server's default.
          includeUnbudgeted: includeUnbudgeted ? "true" : "false",
        })}`,
      ),
    staleTime: 0,
  });
  const data = query.data;
  const offered = data?.years ?? { first: year, last: year };
  const empty = data?.currencies.length === 0;
  const { narrowed, ways } = emptyScreen([
    { set: !includeUnbudgeted, clear: "turn on Show categories with no budget" },
  ]);
  const undecided = data?.currencies.some(({ sections }) =>
    sections.some(({ rows }) => rows.some(({ cells }) => cells.some((cell) => cell.undecided))),
  );
  const carryCutAt = [
    ...new Set(
      data?.currencies.flatMap(({ sections }) =>
        sections.flatMap(({ carryCutAt: cut }) => cut ?? []),
      ),
    ),
  ];

  return (
    <>
      <Link
        className="back-link"
        to={{ pathname: "/budgets", search: betweenPages(location.search) }}
      >
        <ArrowLeft size={16} /> Budgets
      </Link>
      <PageHeader
        eyebrow="Planning"
        title={`Budgets for ${formatOrdinal(year)}`}
        description="What each month was allowed and what it spent, across the whole year. Spending stops at today, and a month still to come shows its plan."
        actions={
          <Button
            variant="secondary"
            disabled={!data || empty}
            disabledReason={empty ? "This year is empty." : undefined}
            onClick={() =>
              data
                ? saveCsv(budgetYearCsv(monthStarts, data), `budgets-${data.year}.csv`)
                : undefined
            }
          >
            <Download size={16} /> Download CSV
          </Button>
        }
      />

      <div className="option-bar" role="group" aria-label="Year view">
        <div className="option-bar-title">
          <CalendarRange size={17} />
          <span>Year</span>
        </div>
        <Select
          aria-label="Year"
          value={year}
          onChange={(event) => set(YEAR_PARAMETER, event.target.value)}
        >
          {Array.from({ length: offered.last - offered.first + 1 }, (_, back) => {
            const one = offered.last - back;
            return (
              <option key={one} value={one}>
                {formatOrdinal(one)}
              </option>
            );
          })}
        </Select>
        <label className="check-label">
          <input
            type="checkbox"
            checked={includeUnbudgeted}
            onChange={(event) =>
              set(UNBUDGETED_PARAMETER, event.target.checked ? null : UNBUDGETED_LEFT_OUT)
            }
          />
          Show categories with no budget
        </label>
      </div>

      <ReadFailures reads={[["budgets for the year", query.error]]} />
      {query.isPending ? (
        <Skeleton height={260} label="Loading the year…" />
      ) : query.error || !data ? null : empty ? (
        <EmptyState
          level={2}
          icon={CalendarRange}
          guide="make-a-budget"
          title={
            narrowed ? "Nothing is budgeted in this year" : "Nothing budgeted or spent in this year"
          }
          body={
            narrowed
              ? `Spending with no budget is left out. ${waysOut(ways)}`
              : "Choose another year above, or set a budget on Budgets and its months are laid out here."
          }
        />
      ) : (
        data.currencies.map(({ currency, sections }) => (
          <YearTable key={currency} year={data} currency={currency} sections={sections} />
        ))
      )}

      {data?.leftOut.length ? (
        <Note>
          {listed(data.leftOut.map(({ name, currency }) => `${name} (${currency})`))}{" "}
          {data.leftOut.length === 1 ? "is budgeted" : "are budgeted"} by the week, which belongs to
          no month, so {data.leftOut.length === 1 ? "it is" : "they are"} left out here. See{" "}
          {data.leftOut.length === 1 ? "it" : "them"} on{" "}
          <Link
            to={{
              pathname: "/budgets",
              search: budgetsSearch(betweenPages(location.search), "week"),
            }}
          >
            Budgets, weekly
          </Link>
          .
        </Note>
      ) : null}
      {carryCutAt.length > 0 ? (
        <Note>
          Carried-in figures start from {listed(carryCutAt.map((day) => formatDate(day)))}, which is
          as far back as this looks.
        </Note>
      ) : null}
      {undecided ? (
        <Note>
          “Not known yet” is a budget worked out from spending or income that has not happened. It
          is filled in when the period before it ends.
        </Note>
      ) : null}
    </>
  );
}

function YearTable({
  year,
  currency,
  sections,
}: {
  year: BudgetYear;
  currency: string;
  sections: readonly BudgetYearSection[];
}) {
  const location = useLocation();
  // Which rows a phone has open. How much of the answer to read and not which
  // answer it is, so it is no part of the address (`web.md` 11.8).
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const monthStarts = useMonthStarts();
  const months = monthsOf(year.year);
  const money = (amount: string) => roundedMoney(amount, currency);
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  // The month's own state and not a section's, because one heading stands over
  // quarters and months alike.
  const monthState = (month: string) => {
    const { start, end } = periodAt(monthStarts, "month", month);
    return start > year.asOf ? "planned" : end > year.asOf ? "so far" : null;
  };
  const { start, asOf } = year;
  const search = periodSearch(betweenPages(location.search), { start, end: asOf });
  return (
    <section className="panel">
      <header className="panel-header">
        <h2>{currency}</h2>
        {sections.some(hasBudgets) ? (
          <span>
            “All budgets” adds up what was planned and what was spent against it. Spending with no
            budget has a row of its own.
          </span>
        ) : null}
      </header>
      <div
        className="table-wrap"
        tabIndex={0}
        role="region"
        aria-label={`Budgets for ${formatOrdinal(year.year)} in ${currency}`}
      >
        <table className="data-table budget-year">
          <caption className="sr-only">
            Planned and spent in each month of {formatOrdinal(year.year)}, in {currency}
          </caption>
          <thead>
            <tr>
              <th scope="col">Category or group</th>
              <th scope="col" className="align-right">
                Planned
              </th>
              <th scope="col" className="align-right">
                Spent
              </th>
              <th scope="col" className="align-right">
                Left
              </th>
              {months.map((month) => {
                const state = monthState(month);
                return (
                  <th scope="col" className="align-right" key={month}>
                    {overColumn(
                      periodOfYear(monthStarts, "month", { periodStart: month }, "short"),
                    )}
                    {state ? <small> {state}</small> : null}
                  </th>
                );
              })}
            </tr>
          </thead>
          {sections.map((section) => (
            <tbody key={section.periodUnit}>
              <tr className="budget-year-section">
                <th scope="rowgroup" colSpan={4 + months.length}>
                  <span>{sectionInWords(monthStarts, section)}</span>
                </th>
              </tr>
              {section.rows.map((row) => {
                const key = `${section.periodUnit}:${row.kind}:${row.id ?? "none"}`;
                return (
                  <YearRow
                    key={key}
                    section={section}
                    row={row}
                    name={
                      row.kind === "category" && year.start <= year.asOf ? (
                        <CategoryFigureLink
                          categoryId={row.id}
                          search={search}
                          side="expense"
                          currency={currency}
                          countsArchived
                        >
                          {row.name}
                        </CategoryFigureLink>
                      ) : (
                        row.name
                      )
                    }
                    money={money}
                    open={open.has(key)}
                    onToggle={() => toggle(key)}
                  />
                );
              })}
              {hasBudgets(section) ? (
                <YearRow
                  section={section}
                  row={{ ...ALL_BUDGETS, ...section.total }}
                  name={ALL_BUDGETS.name}
                  money={money}
                  total
                  open={open.has(`${section.periodUnit}:total`)}
                  onToggle={() => toggle(`${section.periodUnit}:total`)}
                />
              ) : null}
            </tbody>
          ))}
        </table>
      </div>
    </section>
  );
}

const ALL_BUDGETS = {
  kind: "category",
  id: null,
  name: "All budgets",
  groupId: null,
  policy: null,
  carriedIn: null,
} as const;

/**
 * One budget across the year: its three sums, then its months.
 *
 * The sums come first because they are what a phone has room for. There the
 * months are put away behind a button on the row, which a wide window has no
 * use for and does not draw.
 */
function YearRow({
  section,
  row,
  name,
  money,
  total = false,
  open,
  onToggle,
}: {
  section: BudgetYearSection;
  row: BudgetYearRow;
  name: React.ReactNode;
  money: (amount: string) => string;
  total?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const monthStarts = useMonthStarts();
  const { periodUnit, periods } = section;
  const finished = periods.some(({ state }) => state === "finished");
  const notes = rowNotes(row, section, money);
  // One figure to a year is not worth a button in front of it.
  const folds = periods.length > 1;
  const sums = [
    ["Planned", row.soFar.planned],
    ["Spent", row.soFar.spent],
    ["Left", row.soFar.left],
  ] as const;
  return (
    <tr
      className={
        total ? "budget-year-total" : isUnderGroup(row, section) ? "budget-year-under" : ""
      }
      data-open={open || !folds ? "" : undefined}
    >
      <th scope="row">
        {name}
        {row.kind === "group" ? (
          <>
            {" "}
            <Badge>{row.policy === "sum_of_children" ? "Adds up" : "Own budget"}</Badge>
          </>
        ) : null}
        {notes.map((note) => (
          <small className="cell-note" key={note}>
            {note}
          </small>
        ))}
        {folds ? (
          <button
            type="button"
            className="link-button budget-year-toggle"
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? "Hide" : "Show"} {periodUnit}s <span className="sr-only">of {row.name}</span>
          </button>
        ) : null}
      </th>
      {sums.map(([label, amount]) => (
        <td
          key={label}
          className={`align-right nowrap${finished && amount !== null && isNegativeMoney(amount) ? " money-negative" : ""}`}
          data-figure={label}
        >
          {finished && amount !== null ? money(amount) : "—"}
        </td>
      ))}
      {periods.map((period, at) => (
        <YearCell
          key={period.periodStart}
          cell={row.cells[at]!}
          label={`${periodOfYear(monthStarts, periodUnit, period)}${period.state === "running" ? " so far" : period.state === "later" ? ", planned" : ""}`}
          columns={MONTHS_IN[periodUnit]}
          money={money}
        />
      ))}
    </tr>
  );
}

function YearCell({
  cell,
  label,
  columns,
  money,
}: {
  cell: BudgetYearCell;
  label: string;
  columns: number;
  money: (amount: string) => string;
}) {
  const words = cellInWords(cell, money);
  // A year's cell is as wide as twelve months, and its right-hand end is out of
  // sight until the table is scrolled.
  return (
    <td
      className={`${columns === MONTHS_IN.year ? "" : "align-right "}budget-year-cell${cell.spent === null ? " budget-year-later" : ""}`}
      colSpan={columns}
      data-figure={label}
    >
      {words ? (
        <>
          <span className="nowrap">{words.figure}</span>
          {words.beside ? (
            <small className={words.over ? "budget-year-over" : ""}> {words.beside}</small>
          ) : null}
        </>
      ) : (
        "—"
      )}
    </td>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, History } from "lucide-react";
import { Fragment, useId, useRef, useState } from "react";
import { MAX_BUDGETS_AT_ONCE } from "../../shared/domain.js";
import { listed } from "../../shared/names.js";
import {
  api,
  ApiClientError,
  json,
  type BudgetPlan,
  type BudgetSuggestion,
  type BudgetSuggestions,
} from "../api.js";
import { type MonthStarts, periodOf } from "../../shared/periods.js";
import {
  periodEdge,
  periodInSentence,
  periodName,
  repeatInWords,
  startInSentence,
  unitNoun,
} from "../budget-display.js";
import { CategoryFigureLink } from "../CategoryFigureLink.js";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  formatCount,
  Note,
  PageHeader,
  ReadFailures,
  Select,
  Skeleton,
} from "../components.js";
import { periodSearch } from "../date-range.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import { amountForInput, formatDate, moneyLabel, roundedMoney } from "../money.js";
import { useMonthStarts } from "../month-starts.js";
import { MoneyInput } from "../MoneyInput.js";
import { NoticeAlert, type Notice } from "../notice.js";
import { betweenPages, Link, useLocation } from "../router.js";

/** An amount every month, or one saved up for between the times it is paid. */
type Way = "monthly" | "fund";

/** What somebody has done to one row. A row nobody has touched has none. */
type Answer = { chosen: boolean; way: Way; amounts: Partial<Record<Way, string>> };

const keyOf = ({ categoryId, currency }: BudgetSuggestion) => `${categoryId}:${currency}`;

/** Saving up is offered first where it is offered, because a month's share of a yearly bill is a budget nobody keeps. */
const untouched = (row: BudgetSuggestion): Answer => ({
  chosen: false,
  way: row.fund ? "fund" : "monthly",
  amounts: {},
});

const amountIn = (row: BudgetSuggestion, { way, amounts }: Answer) =>
  amounts[way] ??
  amountForInput(
    way === "fund" && row.fund ? row.fund.targetAmount : row.monthly.amount,
    row.currency,
  );

type ToSave = { picked: BudgetSuggestion[]; budgets: { activeFrom: string }[] };

/** Whether a fund waits for the month after, because this month's bill is paid. */
const startsLater = ({ fund }: BudgetSuggestion, { startsIn }: BudgetSuggestions) =>
  fund !== null && fund.activeFrom !== startsIn.periodStart;

/** Which of the budgets sent a refusal is about, whichever half of the server refused it. */
const refusedAt = (error: unknown): number | null => {
  if (!(error instanceof ApiClientError)) return null;
  const { index } = (error.details ?? {}) as { index?: unknown };
  if (typeof index === "number") return index;
  const path = error.issues?.map((issue) => issue.path).find((one) => one?.startsWith("budgets."));
  return path ? Number(path.split(".")[1]) : null;
};

/**
 * A first set of budgets, from what somebody has really been spending.
 *
 * Nothing here is chosen for anybody. The figures are theirs, every row starts
 * unticked, and nothing is written until Save, which writes all of what was
 * ticked or none of it.
 */
export default function BudgetSetUpPage() {
  const location = useLocation();
  const queryClient = useQueryClient();
  const monthStarts = useMonthStarts();
  const keys = useRef(new Map<string, string>());
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map());
  const [notice, setNotice] = useState<Notice | null>(null);
  const query = useQuery({
    queryKey: ["budgets", "suggestions"],
    queryFn: () => api<BudgetSuggestions>("/api/v1/budget-suggestions"),
    staleTime: 0,
  });
  const data = query.data;
  // The ones there is something to decide about first, and the ones with a
  // budget already under them, each largest first as the server has them.
  const all = data?.suggestions ?? [];
  const rows = [
    ...all.filter(({ budgets }) => !budgets.length),
    ...all.filter(({ budgets }) => budgets.length),
  ];
  const answerTo = (row: BudgetSuggestion) => answers.get(keyOf(row)) ?? untouched(row);
  const change = (row: BudgetSuggestion, to: Partial<Answer>) =>
    setAnswers((current) =>
      new Map(current).set(keyOf(row), { ...(current.get(keyOf(row)) ?? untouched(row)), ...to }),
    );
  const offered = rows.filter(({ budgets }) => budgets.length === 0);
  // Not one whose group has a budget covering it already. It can be chosen, and
  // choosing every row at once is no way to have meant it.
  const inOneGo = offered.filter(({ coveredBy }) => coveredBy === null);
  const chosen = offered.filter((row) => answerTo(row).chosen);
  const every = inOneGo.length > 0 && inOneGo.every((row) => answerTo(row).chosen);

  /** The budget one row asks for, in the month under way unless its fund starts in another. */
  const budgetFor = (row: BudgetSuggestion, activeFrom: string) => {
    const answer = answerTo(row);
    const amount = amountIn(row, answer);
    const about = { categoryId: row.categoryId, currency: row.currency, periodUnit: "month" };
    return answer.way === "fund" && row.fund
      ? {
          ...about,
          activeFrom: row.fund.activeFrom,
          // What it puts aside each month is worked out from the target, as
          // it is for one made on Budgets.
          amount: "0",
          rollover: true,
          targetAmount: amount,
          targetDate: row.fund.targetDate,
          targetRepeatMonths: row.fund.targetRepeatMonths,
        }
      : { ...about, activeFrom, amount };
  };

  const save = useMutation({
    mutationFn: ({ budgets }: ToSave) =>
      api<{ budgets: BudgetPlan[] }>(
        "/api/v1/budget-plans:bulkCreate",
        json({ budgets, idempotencyKey: retainedIdempotencyKey(keys.current, budgets) }),
      ),
    onMutate: () => setNotice(null),
    onSuccess: ({ budgets }, { budgets: sent }) => {
      const months = [...new Set(sent.map(({ activeFrom }) => activeFrom))].sort();
      keys.current.clear();
      setAnswers(new Map());
      setNotice({
        kind: "success",
        message: `${formatCount(budgets.length)} ${budgets.length === 1 ? "budget" : "budgets"} set, from ${listed(months.map((month) => startInSentence(monthStarts, "month", month)))}.`,
        link: {
          to: { pathname: "/budgets", search: betweenPages(location.search) },
          label: "See them on Budgets",
        },
      });
      // Dropped and not only marked out of date. What Budgets read before this says
      // there are none, and it puts its form first where there are none, so the
      // link would open on one order and change to the other under the reader.
      queryClient.removeQueries({ queryKey: ["budgets"], type: "inactive" });
      void queryClient.invalidateQueries({ queryKey: ["budgets"] });
      void queryClient.invalidateQueries({ queryKey: ["forecast"] });
    },
  });
  const at = refusedAt(save.error);
  const refused = at === null ? undefined : save.variables?.picked[at];
  const currencies = [...new Set(rows.map(({ currency }) => currency))];
  const tooMany = chosen.length > MAX_BUDGETS_AT_ONCE;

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
        title="Set up from what you spent"
        description="An amount for each category, worked out from your finished months. Check the ones you want, change what you like, and nothing is saved until you press Save budgets."
      />
      {notice ? <NoticeAlert notice={notice} /> : null}
      <ReadFailures reads={[["spending", query.error]]} />
      {save.error ? (
        <Alert takeFocus>
          {save.error.message}
          {refused ? ` That one is ${refused.category}, ${refused.currency}.` : ""}
        </Alert>
      ) : null}
      {query.isPending ? (
        <Skeleton height={260} label="Working out what you spent…" />
      ) : query.error || !data ? null : rows.length === 0 ? (
        <NothingToOffer data={data} />
      ) : (
        <form
          className="currency-sections"
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending && chosen.length) {
              const { periodStart } = data.startsIn;
              save.mutate({
                picked: chosen,
                budgets: chosen.map((row) => budgetFor(row, periodStart)),
              });
            }
          }}
        >
          <Note>
            From {monthsInWords(monthStarts, data)}. A month with nothing spent counts as zero, so a
            bill paid once in the year is spread over all of it. One large purchase raises an
            average too, so look at the highest month beside it before you keep the figure. Each
            budget starts in {periodInSentence(monthStarts, "month", data.startsIn.periodStart)}
            {offered.some((row) => startsLater(row, data))
              ? ", unless its own line says another month"
              : ""}
            .
          </Note>
          {inOneGo.length > 1 ? (
            <label className="check-label">
              <input
                type="checkbox"
                checked={every}
                onChange={() =>
                  setAnswers((current) => {
                    const next = new Map(current);
                    for (const row of inOneGo) {
                      const was = current.get(keyOf(row)) ?? untouched(row);
                      next.set(keyOf(row), { ...was, chosen: !every });
                    }
                    return next;
                  })
                }
              />
              {inOneGo.length === offered.length
                ? `Choose all ${formatCount(offered.length)}`
                : `Choose the ${formatCount(inOneGo.length)} that no budget counts yet`}
            </label>
          ) : null}
          {currencies.map((currency) => (
            <section className="panel" key={currency}>
              <header className="panel-header">
                <h2>{currency}</h2>
              </header>
              <div
                className="table-wrap stacked-rows"
                tabIndex={0}
                role="region"
                aria-label={`What you spent in ${currency}`}
              >
                <table className="data-table budget-set-up-table">
                  <caption className="sr-only">
                    What each category cost in {currency}, and a budget for it
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col" className="checkbox-cell">
                        <span className="sr-only">Choose</span>
                      </th>
                      <th scope="col">Category</th>
                      <th scope="col" className="align-right">
                        Average a month
                      </th>
                      <th scope="col" className="align-right">
                        Highest month
                      </th>
                      <th scope="col">Months with spending</th>
                      <th scope="col">Budget it</th>
                      <th scope="col">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows
                      .filter((row) => row.currency === currency)
                      .map((row) => (
                        <SuggestionRow
                          key={keyOf(row)}
                          row={row}
                          data={data}
                          answer={answerTo(row)}
                          refusal={
                            refused && keyOf(refused) === keyOf(row) ? save.error!.message : null
                          }
                          onChange={(to) => change(row, to)}
                        />
                      ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
          <Unfiled data={data} />
          <div className="form-actions">
            <Button
              type="submit"
              loading={save.isPending}
              disabled={!chosen.length || tooMany}
              disabledReason={
                tooMany
                  ? `At most ${formatCount(MAX_BUDGETS_AT_ONCE)} are saved at once.`
                  : "Check at least one category first."
              }
            >
              {chosen.length
                ? `Save ${formatCount(chosen.length)} ${chosen.length === 1 ? "budget" : "budgets"}`
                : "Save budgets"}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}

/** The address of what these months hold, for a figure that links to its entries. */
const monthsSearch = (search: string, { start, end }: BudgetSuggestions) =>
  periodSearch(betweenPages(search), { start: start ?? "", end: end ?? "" });

const monthsInWords = (monthStarts: MonthStarts, { months, start, end }: BudgetSuggestions) => {
  const [first, last] = [start, end].map(
    (day) => periodOf(monthStarts, "month", day ?? "").key,
  ) as [string, string];
  return months === 1
    ? `your one finished month, ${periodName(monthStarts, "month", first)}`
    : `your last ${formatCount(months)} finished months, ${periodEdge(monthStarts, "month", first, "start")} to ${periodEdge(monthStarts, "month", last, "end")}`;
};

/** A month's name, broken where it is two days only between the two. */
const UnbrokenMonth = ({ starts, month }: { starts: MonthStarts; month: string }) =>
  periodName(starts, "month", month)
    .split(/(?<=–) /)
    .map((day, index) => (
      <Fragment key={day}>
        {index ? " " : ""}
        <span className="nowrap">{day}</span>
      </Fragment>
    ));

function SuggestionRow({
  row,
  data,
  answer,
  refusal,
  onChange,
}: {
  row: BudgetSuggestion;
  data: BudgetSuggestions;
  answer: Answer;
  refusal: string | null;
  onChange: (to: Partial<Answer>) => void;
}) {
  const id = useId();
  const monthStarts = useMonthStarts();
  const { category, currency, fund, budgets, coveredBy } = row;
  const money = (amount: string) => roundedMoney(amount, currency);
  const here = budgets.length > 0;
  const byThen =
    answer.way === "fund" && fund
      ? `By ${formatDate(fund.targetDate)}, and every ${repeatInWords(fund.targetRepeatMonths)} after.${
          startsLater(row, data)
            ? ` Starts in ${periodInSentence(monthStarts, "month", fund.activeFrom)}.`
            : ""
        }`
      : null;
  return (
    <tr>
      <td className="checkbox-cell">
        {here ? null : (
          <input
            type="checkbox"
            aria-label={`Set a budget for ${category}, ${currency}`}
            checked={answer.chosen}
            onChange={(event) => onChange({ chosen: event.target.checked })}
          />
        )}
      </td>
      <th scope="row">
        {category}
        {here ? (
          <>
            {" "}
            <Badge>Has a budget</Badge>
          </>
        ) : null}
        {coveredBy && !here ? (
          <small className="cell-note">
            The budget of the group {coveredBy.name} counts it already.
          </small>
        ) : null}
      </th>
      <td className="align-right nowrap" data-label="Average a month">
        {money(row.average)}
      </td>
      <td className="align-right" data-label="Highest month">
        <span className="nowrap">{money(row.highest.amount)}</span> in{" "}
        <UnbrokenMonth starts={monthStarts} month={row.highest.periodStart} />
      </td>
      <td data-label="Months with spending">
        {formatCount(row.monthsWithSpending)} of {formatCount(data.months)}
      </td>
      {here ? (
        <td colSpan={2}>
          Budgeted already:{" "}
          {listed(
            budgets.map(
              ({ periodUnit, activeFrom }) =>
                `every ${unitNoun[periodUnit]} from ${startInSentence(monthStarts, periodUnit, activeFrom)}`,
            ),
          )}
          .
        </td>
      ) : (
        <>
          <td className="budget-set-up-way">
            {fund ? (
              <Select
                aria-label={`How to budget for ${category}, ${currency}`}
                value={answer.way}
                onChange={(event) => onChange({ chosen: true, way: event.target.value as Way })}
              >
                <option value="fund">Save up for it</option>
                <option value="monthly">Every month</option>
              </Select>
            ) : (
              "Every month"
            )}
          </td>
          <td className="budget-set-up-amount">
            <MoneyInput
              aria-label={moneyLabel(
                answer.way === "fund" ? `Save up for ${category}` : `Every month for ${category}`,
                currency,
              )}
              {...(byThen ? { "aria-describedby": `${id}-when` } : {})}
              required={answer.chosen}
              value={amountIn(row, answer)}
              onChange={(amount) =>
                onChange({ chosen: true, amounts: { ...answer.amounts, [answer.way]: amount } })
              }
            />
            {byThen ? (
              <small className="cell-note" id={`${id}-when`}>
                {byThen}
              </small>
            ) : null}
            {refusal ? <small className="field-error">{refusal}</small> : null}
          </td>
        </>
      )}
    </tr>
  );
}

/** What was spent under no category, which no budget can be about until it is filed. */
function Unfiled({ data }: { data: BudgetSuggestions }) {
  const location = useLocation();
  if (!data.uncategorized.length) return null;
  const search = monthsSearch(location.search, data);
  return (
    <Note>
      Not in any of these, because it is filed under no category:{" "}
      {data.uncategorized.map(({ currency, average }, at) => (
        <span key={currency}>
          {at ? ", " : ""}
          <CategoryFigureLink
            categoryId={null}
            search={search}
            side="expense"
            currency={currency}
            countsArchived
          >
            {roundedMoney(average, currency)} a month
          </CategoryFigureLink>
        </span>
      ))}
      .
    </Note>
  );
}

/** Why there is nothing to offer, which is one of three things and never only "nothing". */
function NothingToOffer({ data }: { data: BudgetSuggestions }) {
  const location = useLocation();
  const monthStarts = useMonthStarts();
  const byHand = (
    <Link
      className="button button-secondary"
      to={{ pathname: "/budgets", search: betweenPages(location.search) }}
    >
      Set budgets yourself
    </Link>
  );
  if (data.months > 0) {
    return (
      <>
        <EmptyState
          level={2}
          icon={History}
          guide="budget-categories"
          title="No spending is filed under a category"
          body={`Nothing in ${monthsInWords(monthStarts, data)} was filed under one, and a budget is about a category. File what you spent, then come back.`}
          action={byHand}
        />
        <Unfiled data={data} />
      </>
    );
  }
  return (
    <EmptyState
      level={2}
      icon={History}
      guide="make-a-budget"
      title={data.firstMonthEnds ? "No month has finished yet" : "Nothing to go by yet"}
      body={
        data.firstMonthEnds
          ? `This goes by whole months, and your first one ends on ${formatDate(data.firstMonthEnds)}. Come back after it for amounts taken from what you spent, or set one yourself now.`
          : "Add or import what you spend. Once a whole month of it is here, this offers an amount for each category."
      }
      action={byHand}
    />
  );
}

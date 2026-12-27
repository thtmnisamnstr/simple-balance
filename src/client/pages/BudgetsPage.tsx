import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftRight,
  CalendarCog,
  CalendarRange,
  History,
  Pencil,
  Plus,
  Repeat,
  Target,
  Trash2,
  TrendingUp,
} from "lucide-react";
import { Fragment, useId, useRef, useState } from "react";
import {
  api,
  json,
  queryString,
  type BudgetPeriodUnitName,
  type Account,
  type BudgetEntry,
  type BudgetPlan,
  type BudgetReport,
  type Category,
  type CategoryGroup,
  type Forecast,
  type ScheduledSpending,
  type Session,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  compareForSort,
  ConfirmDialog,
  DateRangeBar,
  EmptyState,
  Field,
  formatCount,
  iconName,
  Input,
  Modal,
  Note,
  PageHeader,
  ReadFailures,
  RequiredNote,
  RowMenu,
  Select,
  Skeleton,
  SortableHeader,
  type SortState,
  useConfirm,
} from "../components.js";
import {
  budgetPeriodUnits,
  MAX_REPORT_BUCKETS,
  type BudgetAmountRule,
  type SortDirection,
} from "../../shared/domain.js";
import {
  amountHint,
  BudgetEditDialog,
  fundDateHint,
  fundDateSent,
  FundingOrderField,
  FundRepeatField,
  RuleValueField,
  ReachChoice,
} from "../BudgetEditDialog.js";
import { BudgetMoveDialog, BudgetMoves, movableIn, type MoveStarted } from "../BudgetMoves.js";
import { FundBar, goalInWords } from "../FundProgress.js";
import { RowWords, StillToComeNote, stillToComeOn } from "../StillToCome.js";
import { listed } from "../../shared/names.js";
import { periodAt, periodOf } from "../../shared/periods.js";
import { MoneyInput } from "../MoneyInput.js";
import { periodSearch, periodsBack, useDateRange } from "../date-range.js";
import { CategoryFigureLink } from "../CategoryFigureLink.js";
import { betweenPages, Link, useLocation, useSearchParams } from "../router.js";
import { useMonthStarts } from "../month-starts.js";
import { useTimezone, useToday } from "../timezone.js";
import {
  amountsKept,
  budgetInWords,
  firstBillOf,
  UNBUDGETED_LEFT_OUT,
  UNBUDGETED_PARAMETER,
  budgetPeriodUnit,
  budgetsSearch,
  fillPercent,
  groupMembers,
  keptInWords,
  movedOutInWords,
  periodEdge,
  periodInSentence,
  periodName,
  repeatInWords,
  rowState,
  runsInWords,
  startInSentence,
  stateLabel,
  stateTone,
  unitNoun,
  unitNounPlural,
  unitNounTitle,
} from "../budget-display.js";
import {
  amountForInput,
  compareMoney,
  formatDate,
  roundedMoney,
  formatOrdinal,
  formatPercent,
  isNegativeMoney,
  moneyLabel,
  isZeroMoney,
} from "../money.js";

/** The address's word for leaving archived spending out, the one choice it writes. */
const ARCHIVED_LEFT_OUT = "0";

const periodUnits: { value: BudgetPeriodUnitName; label: string }[] = [
  { value: "week", label: "Weekly" },
  { value: "month", label: "Monthly" },
  { value: "quarter", label: "Quarterly" },
  { value: "year", label: "Yearly" },
];

/** What the select calls each rule that decides an amount, against its stored name. */
const amountRules = {
  fixed: "fixed",
  average: "trailing_average",
  step: "incremental",
  income: "percent_of_income",
} as const satisfies Record<string, BudgetAmountRule>;

type PlanSortField = "target" | "amount" | "every" | "runs";
type EntrySortField = "target" | "amount" | "period";

/** An amount worked out period by period has no figure of its own to sort by. */
const statedAmount = (plan: BudgetPlan) =>
  plan.amountRule === "fixed" || plan.amountRule === "incremental" ? plan.amount : null;

/** What each column that is not an amount is ordered by, a week before a month. */
const planOrder: Record<Exclude<PlanSortField, "amount">, (plan: BudgetPlan) => string | number> = {
  target: (plan) => plan.targetName,
  every: (plan) => budgetPeriodUnits.indexOf(plan.periodUnit),
  runs: (plan) => plan.activeFrom,
};

const compareAmounts = (left: string | null, right: string | null, direction: SortDirection) =>
  left === null || right === null
    ? compareForSort(left, right, direction)
    : (direction === "asc" ? 1 : -1) * compareMoney(left, right);

/** A row of the report that something can be done to: a category's, or a group's of its own. */
type ActedOn = {
  target: { categoryId: string } | { groupId: string };
  name: string;
  limit: string | null;
  remaining: string | null;
  source: string;
};

/**
 * What can be done to one budget in one period.
 *
 * Two things, so both are in the menu and neither is an icon (`web.md` 9.8), and
 * its button is named for the row and the period, because a page of these is
 * otherwise forty buttons with one name. Both are there on every row: moving is
 * refused where there is nothing to move, and says what would change that,
 * because a menu that is shorter on some rows reads as one that failed to load.
 */
function PeriodActions({
  unit,
  period,
  row,
  onSet,
  onMove,
}: {
  unit: BudgetPeriodUnitName;
  period: BudgetReport["periods"][number];
  row: ActedOn;
  onSet: () => void;
  onMove: (started: MoveStarted) => void;
}) {
  const reason = useId();
  const monthStarts = useMonthStarts();
  const { target, name, limit, remaining } = row;
  const { currency, periodStart } = period;
  const key = "groupId" in target ? `group:${target.groupId}` : `category:${target.categoryId}`;
  // Spent past its budget, which is when an amount is wanted the other way.
  const over = limit !== null && remaining !== null && isNegativeMoney(remaining);
  const refusal =
    limit === null
      ? "It has no budget here. Set an amount first."
      : movableIn(period).length < 2
        ? "There is no other budget here to move it to or from."
        : null;
  return (
    <RowMenu
      label={`Actions for ${name} in ${periodName(monthStarts, unit, periodStart)}, ${currency}`}
    >
      <button type="button" onClick={onSet}>
        <CalendarCog size={15} /> {row.source === "entry" ? "Change amount" : "Set amount"}
      </button>
      <button
        type="button"
        disabled={refusal !== null}
        aria-describedby={refusal === null ? undefined : reason}
        onClick={() =>
          onMove(
            over
              ? { period, to: key, amount: amountForInput(remaining.slice(1), currency) }
              : { period, from: key },
          )
        }
      >
        <ArrowLeftRight size={15} />{" "}
        {over ? "Cover it from another budget" : "Move some to another budget"}
      </button>
      {refusal === null ? null : (
        <small className="button-reason menu-reason" id={reason}>
          {refusal}
        </small>
      )}
    </RowMenu>
  );
}

/**
 * Why what is left to assign is not what somebody has. Each reason only where it
 * holds: a month nobody has budgeted yet has every figure the same. Not "less
 * than", because a loan left out makes all their accounts together the smaller.
 */
function whyNotAll(
  period: { toAssign: string | null; perimeter: string },
  leftOut: readonly { name: string }[] | undefined,
) {
  const reasons = [
    compareMoney(period.toAssign ?? "0", period.perimeter) < 0
      ? "because your budgets have claimed the rest"
      : "",
    // By name, because an account left out months ago is otherwise found by
    // opening each one's Edit.
    leftOut === undefined
      ? "because accounts can be left out"
      : leftOut.length
        ? `because ${listed(leftOut.map((account) => account.name))} ${leftOut.length === 1 ? "is" : "are"} not in the budget`
        : "",
  ].filter(Boolean);
  return reasons.length
    ? ` It is not the total of all your accounts, ${reasons.join(", and ")}.`
    : null;
}

export default function BudgetsPage({ session }: { session: Session }) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const { start, end } = useDateRange();
  const monthStarts = useMonthStarts();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** What a row action in the single-periods table did, said where focus reaches it. */
  const [rowOutcome, setRowOutcome] = useState("");
  // A row's refusal, named and beside the row outcome rather than in the "Set a
  // budget" panel, which is where the shared `error` renders and which the
  // press did not come from.
  const [rowRefusal, setRowRefusal] = useState("");
  // Defaults to counting it, matching the server: a budget's limit was never
  // scoped to an account, so money spent on a card since closed is money the
  // budget covered. In the address like the four other pages' boxes, under
  // their key (`web.md` 11.8): absent is each page's own default, so here
  // only the choice to leave archived spending out is written, as `0`, and a
  // `1` carried from the Overview or Reports means what it means there.
  const [params, setParams] = useSearchParams();
  const periodUnit = budgetPeriodUnit(params);
  const setPeriodUnit = (unit: BudgetPeriodUnitName) =>
    setParams(new URLSearchParams(budgetsSearch(location.search, unit)), { replace: true });
  const includeArchived = params.get("archived") !== ARCHIVED_LEFT_OUT;
  // On, like the server's default: the question a budget raises is where the
  // rest went, and a page that answered it only when asked would be hiding the
  // gap. Under the key the whole year reads, whose link takes the address along.
  const includeUnbudgeted = params.get(UNBUDGETED_PARAMETER) !== UNBUDGETED_LEFT_OUT;
  const putInAddress = (key: string, value: string | null) => {
    const updated = new URLSearchParams(params);
    if (value === null) updated.delete(key);
    else updated.set(key, value);
    setParams(updated, { replace: true });
  };
  // One box for both kinds of target, because a budget is about one thing and
  // asking which kind first would be a mode. The value carries its own kind.
  const [target, setTarget] = useState("");
  const [amount, setAmount] = useState("");
  // Somebody with one currency should never have to type it. It is still a
  // field rather than a fixed value, because a ledger holding two currencies
  // budgets in both and there is no total across them to fall back on.
  const [currency, setCurrency] = useState(session.preferences.defaultCurrency);
  const [activeFrom, setActiveFrom] = useState("");
  const [activeTo, setActiveTo] = useState("");
  // Three fields and one checkbox, because they are one decision: what happens
  // to the difference at the end of a period. The words "envelope", "sinking
  // fund" and "rollover budget" appear nowhere — a budget is what it says it
  // is, and naming the method would make it a mode somebody has to pick.
  const [rollover, setRollover] = useState(false);
  const [rolloverCap, setRolloverCap] = useState("");
  const [targetAmount, setTargetAmount] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [targetRepeatMonths, setTargetRepeatMonths] = useState("");
  // One select and one box, because the rules are alternatives rather than a
  // set of switches. The select is not a "method": each option names what it
  // does to the amount, and picking one is what makes the budget that kind.
  const [rule, setRule] = useState<"fixed" | "average" | "step" | "income">("fixed");
  const [ruleValue, setRuleValue] = useState("");
  const [priority, setPriority] = useState("");
  const remove = useConfirm<BudgetPlan>();
  const [editing, setEditing] = useState<BudgetPlan | null>(null);
  const [override, setOverride] = useState<{
    // A category, or a group that holds a budget of its own. A group budgeted
    // as its categories added up has nothing to override, and offers nothing.
    target: { categoryId: string } | { groupId: string };
    category: string;
    currency: string;
    periodStart: string;
    existing: BudgetEntry | null;
    /** The budget under it, where that is one an amount can be given to from here on. */
    standing: BudgetPlan | null;
    /** Whether the amount is for this period alone or for every one from it on. */
    onward: boolean;
  } | null>(null);
  const [overrideAmount, setOverrideAmount] = useState("");
  const [moving, setMoving] = useState<MoveStarted | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const [planSort, setPlanSort] = useState<SortState<PlanSortField>>({
    field: "target",
    direction: "asc",
  });
  const [entrySort, setEntrySort] = useState<SortState<EntrySortField>>({
    field: "period",
    direction: "asc",
  });

  const plans = useQuery({
    queryKey: ["budgets", "plans"],
    queryFn: () => api<BudgetPlan[]>("/api/v1/budget-plans"),
  });
  // The overrides themselves, so a row can say which entry it is looking at
  // without the report having to carry an id it exists only to hand back. They
  // are the exception rather than the rule, so this list is short.
  const entries = useQuery({
    queryKey: ["budgets", "entries"],
    queryFn: () => api<BudgetEntry[]>("/api/v1/budget-entries"),
  });
  // Where "All time" starts, which the range cannot say: it holds no start, and
  // to this report no start means the period today is in. So the one preset
  // that promises everything showed the current month and nothing before it.
  // The first period anything is budgeted in is what everything means here,
  // because a budget page has nothing to say about a month with no budget.
  //
  // Never further back than the report will draw, which is said below when it
  // is what stopped it. And left out, for the server's own default, when the
  // first budget starts after the range ends: there is nothing earlier to show.
  const today = useToday(useTimezone());
  const lastDay = end !== "" && end < today ? end : today;
  const firstPeriod = [
    ...(plans.data ?? [])
      .filter((plan) => plan.periodUnit === periodUnit)
      .map((plan) => plan.activeFrom),
    ...(entries.data ?? [])
      .filter((entry) => entry.periodUnit === periodUnit)
      .map((entry) => entry.periodStart),
  ].sort()[0];
  const firstBudgeted =
    firstPeriod === undefined ? undefined : periodAt(monthStarts, periodUnit, firstPeriod).start;
  const earliestDrawn = periodsBack(monthStarts, periodUnit, lastDay, MAX_REPORT_BUCKETS);
  const startClipped = start === "" && firstBudgeted !== undefined && firstBudgeted < earliestDrawn;
  const reportStart =
    start !== "" || firstBudgeted === undefined || firstBudgeted > lastDay
      ? start
      : startClipped
        ? earliestDrawn
        : firstBudgeted;

  /**
   * Fields of the report this page deliberately does not render, named
   * here so the next reader can tell restraint from oversight (§11.9).
   *
   * `asOf` — the day the summary actually stopped at. Every period already
   * carries `partial`, which the tables render as "(so far)", and a second
   * date beside it invites the reading that the two could disagree.
   * `carriedOut` on a row and on a group — what this period hands to the next.
   * It is the next period's `carriedIn`, which is rendered, so showing both
   * prints one number twice under two names in adjacent tables.
   * `priority` and `funded` on a group row — the funding order is a
   * category-level decision here; a group is reported as a subtotal of the
   * categories beside it, and both figures are rendered on those.
   * `againstBudget` — one figure for a period's budgets, for the Overview,
   * which has one line to say it in. Here every budget has a row of its own
   * and the summary says which rows it adds up.
   */
  const report = useQuery({
    queryKey: [
      "budgets",
      "report",
      reportStart,
      end,
      periodUnit,
      includeArchived,
      includeUnbudgeted,
    ],
    // Not until the start is known, or "All time" asks for this month, draws
    // it, and replaces it a moment later.
    enabled: start !== "" || (!plans.isPending && !entries.isPending),
    queryFn: () =>
      api<BudgetReport>(
        `/api/v1/budget-report?${queryString({
          start: reportStart,
          end,
          periodUnit,
          // Always sent, both ways. `queryString` drops a falsy value, so
          // sending only "true" meant unchecked sent nothing and fell through
          // to the server default, which is now true: the box changed nothing
          // in either position while the two behaviors differ by every penny
          // spent through a closed account.
          includeArchived: includeArchived ? "true" : "false",
          // Both ways for the same reason.
          includeUnbudgeted: includeUnbudgeted ? "true" : "false",
        })}`,
      ),
  });
  const accounts = useQuery({
    queryKey: ["accounts", "list"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  // The archived ones too, because a group's spending counts what was spent on
  // one before it was put away. The picker below leaves them out itself.
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["budgets"] });
    // The projection reads the budgets too, and it is on the same page: leaving
    // it alone meant "budgets intend" and the projected balance sat there
    // describing a budget that had just been changed.
    void queryClient.invalidateQueries({ queryKey: ["forecast"] });
  };

  // Cleared whenever anything is attempted, so a success from a minute ago
  // cannot sit above the refusal of the thing just tried.
  const startAttempt = () => {
    setError("");
    setNotice("");
  };

  const createPlan = useMutation({
    mutationFn: () =>
      api<BudgetPlan>(
        "/api/v1/budget-plans",
        json({
          ...(target.startsWith("group:")
            ? { groupId: target.slice("group:".length) }
            : { categoryId: target.slice("category:".length) }),
          // Zero wherever the amount box is hidden, which is every rule that
          // works the figure out for itself. Sending an empty box would be
          // refused by the schema for a field the person was never shown, and
          // sending what was typed before they switched rules would be a number
          // nothing reads. An incremental budget is the exception: its first
          // period steps up from exactly this amount.
          amount: targetAmount === "" && rule !== "income" ? amount : "0",
          currency,
          periodUnit,
          // By the period the day typed is in, because the first of a calendar
          // month sent as it is names a month and not a day.
          activeFrom: periodOf(monthStarts, periodUnit, activeFrom).key,
          ...(activeTo !== "" ? { activeTo: periodOf(monthStarts, periodUnit, activeTo).key } : {}),
          rollover,
          ...(rollover && rolloverCap !== "" ? { rolloverCap } : {}),
          ...(targetAmount !== ""
            ? {
                targetAmount,
                targetDate: fundDateSent(monthStarts, periodUnit, {
                  targetDate,
                  targetRepeatMonths,
                }),
              }
            : {}),
          ...(targetAmount !== "" && targetRepeatMonths !== ""
            ? { targetRepeatMonths: Number(targetRepeatMonths) }
            : {}),
          // Sent as a number only when it is one. `Number("three")` is NaN,
          // which JSON writes as null, which the schema reads as "clear the
          // rule" — so a typo quietly became a fixed budget of nothing.
          ...(rule === "average" && ruleValue !== "" && Number.isInteger(Number(ruleValue))
            ? { lookbackPeriods: Number(ruleValue) }
            : {}),
          ...(rule === "step" && ruleValue !== "" ? { percentOfPrevious: ruleValue } : {}),
          ...(rule === "income" && ruleValue !== "" ? { percentOfIncome: ruleValue } : {}),
          // A group is asked for none, and one typed for a category chosen
          // before it is still held.
          ...(priority !== "" && !target.startsWith("group:")
            ? { priority: Number(priority) }
            : {}),
        }),
      ),
    onMutate: () => setRowOutcome(""),
    onSuccess: (plan) => {
      setError("");
      // The first one puts the month under way above this form, and the sentence
      // saying it was set goes where the reader is about to be: at the top.
      if (nothingYet) setRowOutcome(budgetInWords(monthStarts, plan));
      else setNotice(budgetInWords(monthStarts, plan));
      setTarget("");
      setAmount("");
      setActiveTo("");
      // Everything that decides what kind of budget this is, because the next
      // one is a different budget. A checkbox that survived the create made the
      // one after it carry silently.
      setRollover(false);
      setRolloverCap("");
      setTargetAmount("");
      setTargetDate("");
      setTargetRepeatMonths("");
      setRule("fixed");
      setRuleValue("");
      setPriority("");
      invalidate();
    },
    onError: (cause: Error) => setError(cause.message),
  });

  /** The same amount from this period on, which is a change to the budget and not to a period. */
  const setOnward = useMutation({
    mutationFn: ({ plan, from }: { plan: BudgetPlan; from: string }) =>
      api<BudgetPlan>(`/api/v1/budget-plans/${plan.id}`, {
        ...json({ amount: overrideAmount, appliesFrom: from, expectedVersion: plan.version }),
        method: "PUT",
      }),
    onMutate: () => {
      setRowOutcome("");
      setRowRefusal("");
    },
    onSuccess: (plan, { from }) => {
      setError("");
      setOverride(null);
      setRowOutcome(
        `${plan.targetName} is ${roundedMoney(overrideAmount, plan.currency)} every ${unitNoun[periodUnit]} from ${startInSentence(monthStarts, periodUnit, from)} on.`,
      );
      invalidate();
    },
    onError: (cause: Error) => setError(cause.message),
  });

  const setEntry = useMutation({
    mutationFn: () =>
      api<BudgetEntry>("/api/v1/budget-entries", {
        ...json({
          ...("groupId" in override!.target
            ? { groupId: override!.target.groupId }
            : { categoryId: override!.target.categoryId }),
          currency: override!.currency,
          periodUnit,
          periodStart: override!.periodStart,
          amount: overrideAmount,
          ...(override!.existing ? { expectedVersion: override!.existing.version } : {}),
        }),
        method: "PUT",
      }),
    onMutate: () => {
      setRowOutcome("");
      setRowRefusal("");
    },
    onSuccess: () => {
      setError("");
      setOverride(null);
      invalidate();
    },
    onError: (cause: Error) => setError(cause.message),
  });

  const clearEntry = useMutation({
    mutationFn: (entry: BudgetEntry) =>
      api<{ id: string }>(`/api/v1/budget-entries/${entry.id}`, {
        ...json({ expectedVersion: entry.version }),
        method: "DELETE",
      }),
    // The last outcome is about the last press: left up, it sat beside the next
    // one's refusal, and a repeat of the same sentence was neither announced
    // nor given focus by an alert already showing it.
    onMutate: () => {
      setRowOutcome("");
      setRowRefusal("");
    },
    onSuccess: (_result, entry) => {
      /*
       * 13.3, and the shape `web.md` 9.8 names. Removing an override takes its
       * own row out of the single-periods table, so the button that did it goes
       * with the row and focus falls to `<body>`. The `{notice}` above is a
       * different alert for a different action — it reports a standing budget
       * beside the form that made one, which is why it is registered in
       * `tests/success-alert-focus.test.ts` as leaving focus alone.
       */
      setRowOutcome(`Override for ${entry.targetName} removed.`);
      setError("");
      setOverride(null);
      invalidate();
    },
    // Pressed inside the override dialog, the refusal belongs in the dialog,
    // which is still open; pressed on a row, it belongs beside the rows.
    onError: (cause: Error, entry) =>
      override
        ? setError(cause.message)
        : setRowRefusal(`Override for ${entry.targetName} was not removed. ${cause.message}`),
  });

  const deletePlan = useMutation({
    mutationFn: (plan: BudgetPlan) =>
      api<{ id: string }>(`/api/v1/budget-plans/${plan.id}`, {
        ...json({ expectedVersion: plan.version }),
        method: "DELETE",
      }),
    // The row and its trash icon go together, so focus fell to `<body>` and
    // nothing said the budget had gone — `common.md`'s own worked example is
    // "Delete budget", then "Budget deleted", and the second half was never
    // shown (`web.md` 13.3).
    onMutate: () => {
      setRowOutcome("");
      setRowRefusal("");
    },
    onSuccess: (_result, plan) => {
      setRowOutcome(`Budget for ${plan.targetName} deleted. The books are exactly as they were.`);
      setError("");
      invalidate();
    },
    onError: (cause: Error, plan) =>
      setRowRefusal(`Budget for ${plan.targetName} was not deleted. ${cause.message}`),
  });

  // Only categories that can carry spending. An income category has nothing for
  // a limit to be compared against, and the server refuses one, so offering it
  // here would be a refusal nobody could see the cause of.
  // Its own vocabulary, and deliberately: a projection is not a balance, and
  // the panel that shows one says "projected" everywhere the rest of the page
  // says "spent".
  const [forecastPeriods, setForecastPeriods] = useState("6");
  // History, not schedules, because a schedule is the one thing a new ledger has
  // none of: a household with four months of real spending and no recurrences
  // saw $0.00 in both money columns and no way to tell that from a household
  // that spends nothing. The wire default stays "recurring" — this is the page
  // choosing what to ask for, not a change to what an unchanged request returns.
  const [forecastLookback, setForecastLookback] = useState("3");
  const [forecastBasis, setForecastBasis] = useState<Forecast["basis"]>("recurring_and_history");
  // A period's own `openingBalance` is not drawn: it is the projected balance of
  // the row above, and the first row's is what the caption starts from.
  const forecast = useQuery({
    queryKey: ["forecast", periodUnit, forecastPeriods, forecastBasis, forecastLookback],
    queryFn: () =>
      api<Forecast>(
        `/api/v1/forecast?${queryString({
          periodUnit,
          periods: forecastPeriods,
          basis: forecastBasis,
          lookback: forecastLookback,
        })}`,
      ),
  });
  // Asked for on its own and never folded into the report: what is due has not
  // happened, and a figure in the report is one that has. Kept with the
  // projection, because the same things change the two of them.
  const scheduled = useQuery({
    queryKey: ["forecast", "scheduled", periodUnit],
    queryFn: () =>
      api<ScheduledSpending>(`/api/v1/scheduled-spending?${queryString({ periodUnit })}`),
  });
  const groups = useQuery({
    queryKey: ["category-groups"],
    queryFn: () => api<CategoryGroup[]>("/api/v1/category-groups"),
  });
  const budgetable = (categories.data ?? []).filter(
    (category) => category.kind !== "income" && !category.archivedAt,
  );
  const budgetableGroups = (groups.data ?? []).filter((group) => group.policy === "standalone");
  const nothingToBudget =
    categories.isSuccess &&
    groups.isSuccess &&
    budgetable.length === 0 &&
    budgetableGroups.length === 0;

  // Both lists arrive whole, so they are put in order here. The id last,
  // because one category can have two rows that agree on everything drawn.
  const sortedPlans = [...(plans.data ?? [])].sort(
    (left, right) =>
      (planSort.field === "amount"
        ? compareAmounts(statedAmount(left), statedAmount(right), planSort.direction)
        : compareForSort(
            planOrder[planSort.field](left),
            planOrder[planSort.field](right),
            planSort.direction,
          )) ||
      left.targetName.localeCompare(right.targetName) ||
      left.activeFrom.localeCompare(right.activeFrom) ||
      left.id.localeCompare(right.id),
  );
  const sortedEntries = [...(entries.data ?? [])].sort(
    (left, right) =>
      (entrySort.field === "amount"
        ? compareAmounts(left.amount, right.amount, entrySort.direction)
        : compareForSort(
            entrySort.field === "target" ? left.targetName : left.periodStart,
            entrySort.field === "target" ? right.targetName : right.periodStart,
            entrySort.direction,
          )) ||
      left.targetName.localeCompare(right.targetName) ||
      left.periodStart.localeCompare(right.periodStart) ||
      left.id.localeCompare(right.id),
  );

  const entryFor = (
    target: { categoryId: string } | { groupId: string },
    currency: string,
    periodStart: string,
  ) =>
    (entries.data ?? []).find(
      (entry) =>
        ("groupId" in target
          ? entry.groupId === target.groupId
          : entry.categoryId === target.categoryId) &&
        entry.currency === currency &&
        entry.periodUnit === periodUnit &&
        entry.periodStart === periodStart,
    ) ?? null;

  /**
   * The one-period dialog, opened on whatever row asked for it.
   *
   * A group that holds a budget of its own is overridden the way a category
   * is; the tool always could, and the page offered it only on category rows,
   * so an agent had a move its owner did not.
   */
  const openOverride = (
    target: { categoryId: string } | { groupId: string },
    name: string,
    period: { currency: string; periodStart: string },
    limit: string | null,
  ) => {
    const existing = entryFor(target, period.currency, period.periodStart);
    const groupId = "groupId" in target ? target.groupId : null;
    const categoryId = "groupId" in target ? null : target.categoryId;
    setError("");
    setOverride({
      target,
      category: name,
      currency: period.currency,
      periodStart: period.periodStart,
      existing,
      // Only one whose amount is somebody's own figure. The other rules work
      // theirs out, and an amount given to one of them would be read by nobody.
      // And only from a period that is not over: what those were meant to be is
      // left alone here, and Standing budgets is where all of it can be changed.
      standing:
        period.periodStart < periodOf(monthStarts, periodUnit, today).key
          ? null
          : ((plans.data ?? []).find(
              (plan) =>
                statedAmount(plan) !== null &&
                plan.categoryId === categoryId &&
                plan.groupId === groupId &&
                plan.currency === period.currency &&
                plan.periodUnit === periodUnit &&
                plan.activeFrom <= period.periodStart &&
                (plan.activeTo === null || plan.activeTo >= period.periodStart),
            ) ?? null),
      onward: false,
    });
    // At the currency's decimals, as every edit field opens a stored amount
    // (`web.md` 10.2): both arrive canonical, so $12.50 opened as "12.5".
    const seed = existing?.amount ?? limit;
    setOverrideAmount(seed ? amountForInput(seed, period.currency) : "");
  };

  // A budget can only ever be compared against spending in a currency this
  // ledger actually holds, so those are the only ones offered. Free text let
  // somebody type DOLLARS, get a 201, and never see the budget again.
  const currencyChoices = [
    ...new Set([
      session.preferences.defaultCurrency,
      ...(accounts.data ?? []).map((account) => account.currency),
    ]),
  ].sort();

  // The one under way first, which is the one somebody opens this page for, and
  // the ones before it in the order they are left behind. The server's order is
  // kept inside each, so the currencies do not change places down the page.
  const periods = [...(report.data?.periods ?? [])].sort((left, right) =>
    right.periodStart.localeCompare(left.periodStart),
  );
  // What is left of a range that stopped last week is not what is left today.
  const stillDue =
    scheduled.data && report.data && report.data.asOf >= scheduled.data.from
      ? scheduled.data
      : undefined;
  // Only once both lists have answered. Until then the figures come first, as
  // they do for everybody who has a budget.
  const nothingYet =
    plans.isSuccess && entries.isSuccess && plans.data.length === 0 && entries.data.length === 0;

  const saysOf = (
    period: BudgetReport["periods"][number],
    target: { categoryId: string | null } | { groupId: string },
    {
      goal,
      limit,
      remaining,
    }: Pick<BudgetReport["periods"][number]["rows"][number], "goal" | "limit" | "remaining">,
  ) => [
    goal
      ? goalInWords(monthStarts, {
          goal,
          unit: periodUnit,
          currency: period.currency,
          periodStart: period.periodStart,
          limit,
        }).join(" ")
      : null,
    stillToComeOn(stillDue, period, target, remaining),
  ];

  const actionsFor = (period: BudgetReport["periods"][number], row: ActedOn) => (
    <PeriodActions
      unit={periodUnit}
      period={period}
      row={row}
      onSet={() => openOverride(row.target, row.name, period, row.limit)}
      onMove={(started) => {
        startAttempt();
        setMoving(started);
      }}
    />
  );

  // Empty means every figure is zero, in every period of every currency — not
  // "the server sent no currencies", which it always does for anybody with an
  // account.
  const forecastIsEmpty = (forecast.data?.currencies ?? []).every((currency) =>
    currency.periods.every(
      (period) =>
        period.occurrences === 0 &&
        (period.datedEntries ?? 0) === 0 &&
        compareMoney(period.expectedIncome, "0") === 0 &&
        compareMoney(period.expectedSpending, "0") === 0,
    ),
  );

  const keptOnward = override?.standing
    ? keptInWords(monthStarts, amountsKept(entries.data, override.standing, override.periodStart))
    : null;

  const planning = (
    <Fragment key="planning">
      <section className="panel">
        <header className="panel-header">
          <h2>Set a budget</h2>
        </header>
        {error && override === null ? <Alert kind="error">{error}</Alert> : null}
        {/* The three reads behind this form's pickers. Failed, each left its
            picker empty with nothing to say why, so a ledger with a dozen
            categories offered none to budget — a failure read as there being
            nothing, which `web.md` 12.1 is about. */}
        <ReadFailures
          reads={[
            ["categories", categories.error],
            ["category groups", groups.error],
            ["accounts", accounts.error],
          ]}
        />
        {notice ? <Alert kind="success">{notice}</Alert> : null}
        {/* Said before anything is filled in. A ledger starts with no
            categories, so the first thing a new person met here was a list of
            nothing and the browser's "Please select an item in the list". */}
        {nothingToBudget ? (
          <Note>
            A budget is about a category you spend on, and there is none here yet.{" "}
            <Link to={{ pathname: "/categories", search: betweenPages(location.search) }}>
              Add one on Categories
            </Link>
            , then set its budget here.
          </Note>
        ) : nothingYet ? (
          <Note>
            Not sure what to put?{" "}
            <Link to={{ pathname: "/budgets/set-up", search: betweenPages(location.search) }}>
              Set up from what you spent
            </Link>{" "}
            offers an amount for each category from your finished months, and you change what you
            like.
          </Note>
        ) : null}
        <form
          ref={form}
          className="budget-form"
          onSubmit={(event) => {
            event.preventDefault();
            startAttempt();
            createPlan.mutate();
          }}
        >
          {/* `web.md` 8.4: three fields here say they are optional, and what an
              unmarked one means is said once, as on every other form. */}
          <RequiredNote />
          <Field label="Category or group">
            <Select required value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="">Choose what to budget</option>
              {budgetable.map((category) => (
                <option key={category.id} value={`category:${category.id}`}>
                  {category.name}
                </option>
              ))}
              {/* Only the groups that hold a budget of their own. A group that
                  adds up its categories already has an amount, and offering it
                  here would ask for a second one with an equal claim. */}
              {budgetableGroups.map((group) => (
                <option key={group.id} value={`group:${group.id}`}>
                  {group.name} (group)
                </option>
              ))}
            </Select>
          </Field>
          {targetAmount === "" && rule !== "income" ? (
            <Field label={moneyLabel("Amount", currency)} hint={amountHint[amountRules[rule]]}>
              <MoneyInput required value={amount} onChange={setAmount} placeholder="200.00" />
            </Field>
          ) : null}
          {targetAmount === "" ? (
            <Field label="Amount decided by">
              <Select
                value={rule}
                onChange={(event) => {
                  setRule(event.target.value as typeof rule);
                  setRuleValue("");
                }}
              >
                <option value="fixed">The amount, every period</option>
                <option value="average">What the last few periods spent</option>
                <option value="step">The last period, plus a percentage</option>
                <option value="income">A share of the income before it</option>
              </Select>
            </Field>
          ) : null}
          {targetAmount === "" ? (
            <RuleValueField
              rule={amountRules[rule]}
              unit={periodUnit}
              value={ruleValue}
              onChange={setRuleValue}
            />
          ) : null}
          <Field label="Currency">
            <Select required value={currency} onChange={(event) => setCurrency(event.target.value)}>
              {currencyChoices.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Starting">
            <Input
              required
              type="date"
              value={activeFrom}
              onChange={(event) => setActiveFrom(event.target.value)}
            />
          </Field>
          {/* An agent could set a budget with an end and a person had to set it
              and then edit it, which is the same budget reached in two steps
              and a field only the tool offered. */}
          <Field label="Ends after" optional hint="Leave blank to keep running.">
            <Input
              type="date"
              value={activeTo}
              onChange={(event) => setActiveTo(event.target.value)}
            />
          </Field>
          <Field label={moneyLabel("Saving up for", currency)} optional>
            <MoneyInput
              value={targetAmount}
              onChange={(next) => {
                setTargetAmount(next);
                // A fund keeps what it saves or it is not saving. Turning the
                // carry on here rather than refusing the form later is the
                // difference between a rule and an obstacle. The other rules go
                // with it for the same reason: a budget works its amount out
                // one way, and the select that chose the other one is now
                // hidden, so leaving it set would send two and be refused with
                // nothing on screen to fix.
                if (next !== "") {
                  setRollover(true);
                  setRule("fixed");
                  setRuleValue("");
                }
              }}
              placeholder="600.00"
            />
          </Field>
          {targetAmount === "" ? null : (
            <>
              <Field label="Needed by" hint={fundDateHint(targetRepeatMonths)}>
                <Input
                  required
                  type="date"
                  value={targetDate}
                  onChange={(event) => setTargetDate(event.target.value)}
                />
              </Field>
              <FundRepeatField
                unit={periodUnit}
                value={targetRepeatMonths}
                onChange={setTargetRepeatMonths}
              />
            </>
          )}
          <label className="check-label">
            <input
              type="checkbox"
              checked={rollover}
              disabled={targetAmount !== ""}
              onChange={(event) => setRollover(event.target.checked)}
            />
            Carry what is left over into the next {unitNoun[periodUnit]}
          </label>
          {rollover ? (
            <Field
              label={moneyLabel("Most to carry", currency)}
              optional
              hint="Leave blank for no limit."
            >
              <MoneyInput value={rolloverCap} onChange={setRolloverCap} placeholder="No limit" />
            </Field>
          ) : null}
          {target.startsWith("group:") ? null : (
            <FundingOrderField value={priority} onChange={setPriority} />
          )}
          <Button
            type="submit"
            loading={createPlan.isPending}
            disabled={nothingToBudget}
            disabledReason="Add a category you spend on first."
          >
            Set budget
          </Button>
        </form>
        <Note>
          One budget covers every {unitNoun[periodUnit]} from the date it starts, so there is
          nothing to set again next {unitNoun[periodUnit]}. When you change it later you say which{" "}
          {unitNoun[periodUnit]} the change starts in, and the ones before it stay as they were.
        </Note>
        <Note>
          {targetAmount === ""
            ? rollover
              ? `What this ${unitNoun[periodUnit]} does not spend is added to the next one, and anything overspent is taken off it. Nothing is stored ${unitNoun[periodUnit]} by ${unitNoun[periodUnit]}: the figures are worked out from what you budgeted and what you spent, so turning this off leaves nothing behind.`
              : `Each ${unitNoun[periodUnit]} starts again at the amount. Check the box to carry the difference forward instead.`
            : `Each ${unitNoun[periodUnit]} puts aside what is still needed, divided by the ${unitNoun[periodUnit]}s left before the date. There is no amount to type: the figure changes as the fund fills up, and stops once it is full.${
                targetRepeatMonths === ""
                  ? ""
                  : " What is left after the bill counts toward the next one, and a shortfall is added to it."
              }`}
        </Note>
      </section>

      <section className="panel">
        <header className="panel-header">
          <h2>Standing budgets</h2>
        </header>
        {plans.isError ? (
          <ReadFailures reads={[["standing budgets", plans.error]]} />
        ) : plans.isPending ? (
          <Skeleton height={80} label="Loading standing budgets…" />
        ) : (plans.data ?? []).length === 0 ? (
          <EmptyState
            compact
            icon={Repeat}
            title="No standing budgets yet"
            body="A standing budget repeats from the date it starts, so there is nothing to set again next period."
          />
        ) : (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Standing budgets">
            <table className="data-table">
              <caption className="sr-only">Standing budgets</caption>
              <thead>
                <tr>
                  <SortableHeader
                    field="target"
                    label="Category or group"
                    sort={planSort}
                    onSort={setPlanSort}
                  />
                  <SortableHeader
                    field="amount"
                    label="Amount"
                    lean="descending"
                    className="align-right"
                    sort={planSort}
                    onSort={setPlanSort}
                  />
                  <SortableHeader
                    field="every"
                    label="Every"
                    sort={planSort}
                    onSort={setPlanSort}
                  />
                  <SortableHeader
                    field="runs"
                    label="Runs"
                    lean="descending"
                    sort={planSort}
                    onSort={setPlanSort}
                  />
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedPlans.map((plan) => (
                  <tr key={plan.id}>
                    <th scope="row">
                      {plan.targetName}{" "}
                      {plan.groupId === null ? null : <Badge tone="neutral">Group</Badge>}{" "}
                      {plan.amountRule === "sinking_fund" ? (
                        <Badge tone="neutral">
                          Saving {roundedMoney(plan.targetAmount ?? "0", plan.currency)}{" "}
                          {plan.targetRepeatMonths
                            ? `every ${repeatInWords(plan.targetRepeatMonths)}, first by ${firstBillOf(monthStarts, plan)}`
                            : `by ${periodName(monthStarts, plan.periodUnit, plan.targetDate ?? plan.activeFrom)}`}
                        </Badge>
                      ) : plan.rollover ? (
                        <Badge tone="neutral">
                          Carries over
                          {plan.rolloverCap
                            ? `, up to ${roundedMoney(plan.rolloverCap, plan.currency)}`
                            : ""}
                        </Badge>
                      ) : null}{" "}
                      {plan.amountRule === "trailing_average" ? (
                        <Badge tone="neutral">
                          Average of {formatCount(plan.lookbackPeriods ?? 0)}{" "}
                          {unitNoun[plan.periodUnit]}
                          {plan.lookbackPeriods === 1 ? "" : "s"}
                        </Badge>
                      ) : plan.amountRule === "incremental" ? (
                        <Badge tone="neutral">
                          {formatPercent(plan.percentOfPrevious ?? "0", true)} each period
                        </Badge>
                      ) : plan.amountRule === "percent_of_income" ? (
                        <Badge tone="neutral">
                          {formatPercent(plan.percentOfIncome ?? "0")} of income
                        </Badge>
                      ) : null}{" "}
                      {plan.priority === 0 ? null : (
                        <Badge tone="neutral">Funded {formatOrdinal(plan.priority)}</Badge>
                      )}
                    </th>
                    <td className="align-right money">
                      {statedAmount(plan) === null
                        ? "Calculated"
                        : roundedMoney(plan.amount, plan.currency)}
                    </td>
                    <td>{unitNoun[plan.periodUnit]}</td>
                    <td>
                      <span className="nowrap">
                        {plan.activeTo === plan.activeFrom
                          ? periodName(monthStarts, plan.periodUnit, plan.activeFrom)
                          : periodEdge(monthStarts, plan.periodUnit, plan.activeFrom, "start")}
                      </span>
                      {plan.activeTo === null ? (
                        " onward"
                      ) : plan.activeTo === plan.activeFrom ? (
                        " only"
                      ) : (
                        <>
                          {" to "}
                          <span className="nowrap">
                            {periodEdge(monthStarts, plan.periodUnit, plan.activeTo, "end")}
                          </span>
                        </>
                      )}
                    </td>
                    {/* These were text buttons reading "Change Groceries" and
                        "Delete Groceries" in a row whose first cell already
                        said Groceries, so the actions column was the widest on
                        the table and said the same word three times. They
                        became two bare icons, which 9.8 then ruled out: a row
                        with exactly two actions puts both in the menu and shows
                        no icon, as Templates and Recurring do, and this was
                        the one list drawing a third shape. The name a screen
                        reader needs is on the menu's trigger. */}
                    <td className="row-actions">
                      {/* All of what tells it from the category's other
                          budgets: one may have ended, be in euros, or be by
                          the year. */}
                      <RowMenu
                        label={`Actions for ${plan.targetName}, ${plan.currency} every ${unitNoun[plan.periodUnit]}, ${runsInWords(monthStarts, plan)}`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            startAttempt();
                            setEditing(plan);
                          }}
                        >
                          <Pencil size={15} /> Edit
                        </button>
                        <button
                          type="button"
                          className="danger"
                          onClick={() => remove.ask(plan, () => deletePlan.mutate(plan))}
                        >
                          <Trash2 size={15} /> Delete
                        </button>
                      </RowMenu>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <BudgetEditDialog
        plan={editing}
        entries={entries.data}
        onClose={() => setEditing(null)}
        onSaved={(outcome) => {
          setEditing(null);
          setRowRefusal("");
          setRowOutcome(outcome ?? "");
          invalidate();
        }}
      />

      <BudgetMoveDialog
        started={moving}
        unit={periodUnit}
        onClose={() => setMoving(null)}
        onMoved={({ amount, currency, from, to, periodStart }) => {
          setMoving(null);
          setRowRefusal("");
          setRowOutcome(
            `${roundedMoney(amount, currency)} moved from ${from.name} to ${to.name} for ${periodInSentence(monthStarts, periodUnit, periodStart)}. It is under Moved between budgets, where it can be moved back.`,
          );
          invalidate();
        }}
      />

      <ConfirmDialog
        open={remove.open}
        title={
          remove.value ? `Delete the ${remove.value.targetName} budget?` : "Delete this budget?"
        }
        confirmLabel="Delete budget"
        onConfirm={remove.confirm}
        onCancel={remove.cancel}
      >
        It wrote nothing to the books, so deleting it changes no balance and no report. This page
        stops comparing against it.
      </ConfirmDialog>

      {(entries.data ?? []).length > 0 ? (
        <section className="panel">
          <header className="panel-header">
            <h2>Single periods</h2>
          </header>
          {/* Listed because an override set in one period was invisible from
              every other, so it could be created and then lost: the figure it
              changed was somewhere nobody was looking. */}
          <div
            className="table-wrap"
            tabIndex={0}
            role="region"
            aria-label="Amounts set for one period"
          >
            <table className="data-table">
              <caption className="sr-only">
                Amounts set for one period, overriding the standing budget
              </caption>
              <thead>
                <tr>
                  <SortableHeader
                    field="target"
                    label="Category or group"
                    sort={entrySort}
                    onSort={setEntrySort}
                  />
                  <SortableHeader
                    field="amount"
                    label="Amount"
                    lean="descending"
                    className="align-right"
                    sort={entrySort}
                    onSort={setEntrySort}
                  />
                  <SortableHeader
                    field="period"
                    label="Period"
                    lean="descending"
                    sort={entrySort}
                    onSort={setEntrySort}
                  />
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedEntries.map((entry) => (
                  <tr key={entry.id}>
                    <th scope="row">
                      {entry.targetName}{" "}
                      {entry.groupId === null ? null : <Badge tone="neutral">Group</Badge>}
                    </th>
                    <td className="align-right money">
                      {roundedMoney(entry.amount, entry.currency)}
                    </td>
                    <td className="nowrap">
                      {periodName(monthStarts, entry.periodUnit, entry.periodStart)}
                    </td>
                    {/* One action, so one icon (9.8): a text button naming the
                        row made the actions column the widest on the table and
                        said the name twice. */}
                    <td className="row-actions">
                      <button
                        type="button"
                        {...iconName(
                          `Remove the override for ${entry.targetName} in ${periodName(monthStarts, entry.periodUnit, entry.periodStart)}, ${entry.currency}`,
                        )}
                        disabled={clearEntry.isPending}
                        onClick={() => clearEntry.mutate(entry)}
                      >
                        <Trash2 size={16} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <Modal
        open={override !== null}
        title={
          override
            ? `${override.category}, ${periodName(monthStarts, periodUnit, override.periodStart)}`
            : "Budget one period"
        }
        description={
          override?.onward
            ? `The amount for every ${unitNoun[periodUnit]} from this one on. The ones before it stay as they were.`
            : `An amount for this ${unitNoun[periodUnit]} alone. The standing budget is left exactly as it is, and every other ${unitNoun[periodUnit]} still follows it.`
        }
        onClose={() => {
          setError("");
          setOverride(null);
        }}
        footer={
          <>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setError("");
                setOverride(null);
              }}
            >
              Cancel
            </Button>
            {override?.existing ? (
              <Button
                type="button"
                variant="danger"
                loading={clearEntry.isPending}
                onClick={() => override.existing && clearEntry.mutate(override.existing)}
              >
                Use standing budget
              </Button>
            ) : null}
            <Button
              type="submit"
              form="budget-override"
              loading={setEntry.isPending || setOnward.isPending}
            >
              {override?.onward ? "Save amount" : "Save override"}
            </Button>
          </>
        }
      >
        {/* Inside the dialog, because a modal is a focus trap: an alert
            rendered on the page behind it is unreachable and unannounced, so
            every refusal of this form was invisible. */}
        {error ? <Alert kind="error">{error}</Alert> : null}
        {/* A form, for the same reason as the dialog above: one amount field,
            and Enter did nothing in it. */}
        <form
          id="budget-override"
          className="form-grid"
          onSubmit={(event) => {
            event.preventDefault();
            startAttempt();
            if (setEntry.isPending || setOnward.isPending) return;
            if (override?.onward && override.standing) {
              setOnward.mutate({ plan: override.standing, from: override.periodStart });
            } else setEntry.mutate();
          }}
        >
          <Field
            label={moneyLabel("Amount", override?.currency)}
            hint={
              override?.onward
                ? `Applies to every ${unitNoun[periodUnit]} from this one on.`
                : `Applies to this ${unitNoun[periodUnit]} only.`
            }
          >
            <MoneyInput autoFocus required value={overrideAmount} onChange={setOverrideAmount} />
          </Field>
          {override?.standing ? (
            <>
              <ReachChoice
                unit={periodUnit}
                period={override.periodStart}
                onward={override.onward}
                onChange={(onward) => setOverride({ ...override, onward })}
              />
              {override.onward && keptOnward ? <Note>{keptOnward}</Note> : null}
            </>
          ) : null}
        </form>
      </Modal>
    </Fragment>
  );
  const figures = (
    <Fragment key="figures">
      {(report.data?.otherPeriodUnits ?? []).length > 0 ? (
        <Alert kind="info">
          You also budget by {listed((report.data?.otherPeriodUnits ?? []).map((u) => unitNoun[u]))}
          . Those budgets are not in the figures below, because a budget belongs to one period.
          Change “Budgeting by” above to see them.
        </Alert>
      ) : null}

      {report.isError ? (
        <ReadFailures reads={[["budget figures", report.error]]} />
      ) : report.isPending ? (
        <section className="panel">
          <Skeleton height={140} label="Loading budget figures…" />
        </section>
      ) : periods.length === 0 ? (
        // Months that have not started are empty whatever is budgeted for them,
        // and the standing budgets above may list one for these very days.
        <EmptyState
          icon={Target}
          title={start > today ? "These dates are still to come" : "Nothing budgeted in this range"}
          body={
            start > today
              ? `This compares budgets with what was spent, so it stops at today, ${formatDate(today)}. What is budgeted from here on is under Standing budgets.`
              : nothingYet
                ? "Set a budget above and what you spend is shown against it here."
                : "No budget covers these dates. Widen them, or set one below."
          }
          guide="make-a-budget"
        />
      ) : (
        periods.map((period, at) => {
          // The carry columns appear only where something carries. A table of
          // dashes says a budget has a feature it does not have, and every
          // ledger that has never checked the box would grow two of them.
          const carries = period.rows.some((row) => row.carriedIn !== null);
          const groupsCarry = period.groups.some((group) => group.carriedIn !== null);
          const leftOut = accounts.data?.filter(
            (account) => account.inBudget === false && account.currency === period.currency,
          );
          // Same rule as the carry columns: the funded figure appears only
          // where somebody set an order, so a ledger that never did is not told
          // its budgets are unfunded because income landed in another period.
          const ranked = period.unfunded !== null;
          return (
            <div className="panel" key={`${period.periodStart}:${period.currency}`}>
              <header className="panel-header">
                <h2>
                  {periodName(monthStarts, periodUnit, period.periodStart)}, {period.currency}
                  {period.partial ? " (so far)" : ""}
                </h2>
                <span className="subtle">
                  {/* Named as the categories' total, because a group's own
                      budget is beside the rows rather than in them: adding both
                      would count the same money twice, and a bare "budgeted"
                      beside a group table showing another figure reads as a
                      disagreement. */}
                  {roundedMoney(period.budgeted, period.currency)} budgeted across the categories.{" "}
                  {carries
                    ? `${roundedMoney(period.carriedIn, period.currency)} carried in, ${roundedMoney(period.available, period.currency)} available. `
                    : ""}
                  {roundedMoney(period.spent, period.currency)} spent in total, budgeted or not.
                  {ranked
                    ? ` ${roundedMoney(period.income, period.currency)} came in, leaving ${roundedMoney(period.unfunded ?? "0", period.currency)} of the budget unfunded.`
                    : ""}
                  {period.toAssign === null ? null : (
                    <>
                      {" "}
                      <strong>
                        {roundedMoney(period.toAssign, period.currency)} left to assign
                      </strong>
                      , out of {roundedMoney(period.perimeter, period.currency)} in the accounts
                      this budget is about.
                      {whyNotAll(period, leftOut)}
                    </>
                  )}
                </span>
              </header>
              {period.movedOut && !isZeroMoney(period.movedOut) ? (
                <Note>{movedOutInWords(period.movedOut, period)}</Note>
              ) : null}
              {period.groups.length > 0 ? (
                <div
                  className="table-wrap"
                  tabIndex={0}
                  role="region"
                  aria-label={`Groups for ${formatDate(period.start)} to ${formatDate(period.end)}`}
                >
                  <table className="data-table">
                    <caption className="sr-only">
                      {/* Formatted, like every other date a person reads
                          (`common.md` §Dates and times). These five read
                          `2026-06-01` to a screen reader while the visible
                          heading on the same panel read "June 2026" —
                          `periodName` just above — so the two surfaces of one
                          panel disagreed, and the one that disagreed was the
                          one nobody looks at. `formatDate` rather than
                          `periodName` because `start` and `end` are the
                          period's span and may be clipped, so the span is the
                          honest thing to show and only its writing was
                          wrong. */}
                      Groups for {formatDate(period.start)} to {formatDate(period.end)} in{" "}
                      {period.currency}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Group</th>
                        <th scope="col" className="align-right">
                          Budget
                        </th>
                        {groupsCarry ? (
                          <>
                            <th scope="col" className="align-right">
                              Carried in
                            </th>
                            <th scope="col" className="align-right">
                              Available
                            </th>
                          </>
                        ) : null}
                        <th scope="col" className="align-right">
                          Spent
                        </th>
                        <th scope="col" className="align-right">
                          Remaining
                        </th>
                        {/* Last, or a phone shows a group's name and its
                            categories and none of its money. */}
                        <th scope="col">Categories</th>
                        <th scope="col">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {period.groups.map((group) => (
                        <Fragment key={group.groupId}>
                          <tr>
                            <th scope="row">
                              {group.name}{" "}
                              <Badge tone="neutral">
                                {group.policy === "sum_of_children" ? "Adds up" : "Own budget"}
                              </Badge>
                              {group.source === "entry" ? (
                                <>
                                  {" "}
                                  <Badge tone="neutral">This {unitNoun[periodUnit]} only</Badge>
                                </>
                              ) : null}
                            </th>
                            <td className="align-right money">
                              {group.limit === null
                                ? "—"
                                : roundedMoney(group.limit, period.currency)}
                            </td>
                            {groupsCarry ? (
                              <>
                                <td className="align-right money">
                                  {group.carriedIn === null
                                    ? "—"
                                    : roundedMoney(group.carriedIn, period.currency)}
                                </td>
                                <td className="align-right money">
                                  {group.available === null
                                    ? "—"
                                    : roundedMoney(group.available, period.currency)}
                                </td>
                              </>
                            ) : null}
                            <td className="align-right money">
                              {roundedMoney(group.actual, period.currency)}
                            </td>
                            {/* Marked when it is negative, like every other
                              computed total in the product. Budgets rendered
                              seventeen money cells and never once used the
                              class, on the one page where "am I over?" is the
                              only question — so the figure was the one element
                              on the row not saying what its badge and its bar
                              already said. */}
                            <td
                              className={`align-right money ${
                                group.remaining !== null && isNegativeMoney(group.remaining)
                                  ? "money-negative"
                                  : ""
                              }`}
                            >
                              {group.remaining === null
                                ? "—"
                                : roundedMoney(group.remaining, period.currency)}
                            </td>
                            <td>
                              {groupMembers(categories.data, group.groupId).length === 0
                                ? "—"
                                : null}
                              {groupMembers(categories.data, group.groupId).map((member, index) => (
                                <Fragment key={member.id}>
                                  {index === 0 ? null : ", "}
                                  <Link
                                    to={{
                                      pathname: `/categories/${member.id}`,
                                      search: periodSearch(location.search, period),
                                    }}
                                  >
                                    {member.name}
                                  </Link>
                                </Fragment>
                              ))}
                            </td>
                            <td className="row-actions">
                              {/* Only a group with a budget of its own has an
                                amount to override; one that adds up its
                                categories is overridden through them. */}
                              {group.policy === "sum_of_children"
                                ? null
                                : actionsFor(period, {
                                    target: { groupId: group.groupId },
                                    name: group.name,
                                    limit: group.limit,
                                    remaining: group.remaining,
                                    source: group.source,
                                  })}
                            </td>
                          </tr>
                          <RowWords
                            name={group.name}
                            columns={groupsCarry ? 8 : 6}
                            says={saysOf(period, { groupId: group.groupId }, group)}
                          />
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label={`Budget against spending for ${formatDate(
                  period.start,
                )} to ${formatDate(period.end)}`}
              >
                <table className="data-table">
                  <caption className="sr-only">
                    Budget against spending for {formatDate(period.start)} to{" "}
                    {formatDate(period.end)} in {period.currency}
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Category</th>
                      <th scope="col" className="align-right">
                        Budget
                      </th>
                      {carries ? (
                        <>
                          <th scope="col" className="align-right">
                            Carried in
                          </th>
                          <th scope="col" className="align-right">
                            Available
                          </th>
                        </>
                      ) : null}
                      {ranked ? (
                        <th scope="col" className="align-right">
                          Funded
                        </th>
                      ) : null}
                      <th scope="col" className="align-right">
                        Spent
                      </th>
                      <th scope="col" className="align-right">
                        Remaining
                      </th>
                      <th scope="col">Progress</th>
                      <th scope="col">
                        <span className="sr-only">Actions</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {period.rows.map((row) => {
                      const state = rowState(row, period.partial);
                      return (
                        <Fragment key={`${row.categoryId ?? "unfiled"}`}>
                          <tr>
                            <th scope="row">
                              {/* §11.10: the row names a category the app has a
                                page for, and "why is this one over?" is the
                                question this table provokes. Over this period
                                and not the page's range, so it opens on the
                                figure that was pressed. */}
                              <CategoryFigureLink
                                categoryId={row.categoryId}
                                search={periodSearch(location.search, period)}
                                side="expense"
                                currency={period.currency}
                                countsArchived={includeArchived}
                              >
                                {row.category}
                              </CategoryFigureLink>{" "}
                              {row.source === "entry" ? (
                                <Badge tone="neutral">This {unitNoun[periodUnit]} only</Badge>
                              ) : null}
                            </th>
                            <td className="align-right money">
                              {row.limit === null ? "—" : roundedMoney(row.limit, period.currency)}
                            </td>
                            {carries ? (
                              <>
                                <td className="align-right money">
                                  {row.carriedIn === null
                                    ? "—"
                                    : roundedMoney(row.carriedIn, period.currency)}
                                </td>
                                <td className="align-right money">
                                  {row.available === null
                                    ? "—"
                                    : roundedMoney(row.available, period.currency)}
                                </td>
                              </>
                            ) : null}
                            {ranked ? (
                              <td className="align-right money">
                                {row.funded === null
                                  ? "—"
                                  : roundedMoney(row.funded, period.currency)}
                              </td>
                            ) : null}
                            <td className="align-right money">
                              {roundedMoney(row.actual, period.currency)}
                            </td>
                            <td
                              className={`align-right money ${
                                row.remaining !== null && isNegativeMoney(row.remaining)
                                  ? "money-negative"
                                  : ""
                              }`}
                            >
                              {row.remaining === null
                                ? "—"
                                : roundedMoney(row.remaining, period.currency)}
                            </td>
                            <td>
                              <div className="budget-progress">
                                <Badge tone={stateTone[state]}>{stateLabel[state]}</Badge>
                                {row.goal ? (
                                  <FundBar goal={row.goal} />
                                ) : row.limit === null ? null : (
                                  <div
                                    className="budget-bar"
                                    data-state={state}
                                    role="img"
                                    aria-label={`${roundedMoney(
                                      row.actual,
                                      period.currency,
                                    )} of ${roundedMoney(
                                      row.available ?? row.limit,
                                      period.currency,
                                    )} spent`}
                                  >
                                    <span
                                      style={{
                                        width: `${fillPercent(row.available ?? row.limit, row.actual)}%`,
                                      }}
                                    />
                                  </div>
                                )}
                              </div>
                            </td>
                            <td className="row-actions">
                              {row.categoryId === null
                                ? null
                                : actionsFor(period, {
                                    target: { categoryId: row.categoryId },
                                    name: row.category,
                                    limit: row.limit,
                                    remaining: row.remaining,
                                    source: row.source,
                                  })}
                            </td>
                          </tr>
                          <RowWords
                            name={row.category}
                            columns={6 + (carries ? 2 : 0) + (ranked ? 1 : 0)}
                            says={saysOf(period, { categoryId: row.categoryId }, row)}
                          />
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <StillToComeNote scheduled={stillDue} period={period} namesLeftOut={at === 0} />
            </div>
          );
        })
      )}
      {periods.some((period) => period.partial) ? (
        <ReadFailures reads={[["entries still to come", scheduled.error]]} />
      ) : null}
      {periods.length > 0 ? (
        <BudgetMoves
          unit={periodUnit}
          start={periodAt(monthStarts, periodUnit, periods.at(-1)!.periodStart).start}
          // Open where the last of them is under way, so one made ahead of time
          // by somebody's agent is not hidden until its month begins.
          end={periods[0]!.partial ? "" : periods[0]!.end}
        />
      ) : null}
      {startClipped && report.data ? (
        <Note>
          Your first budget is from {formatDate(firstBudgeted!)}. This shows the most recent{" "}
          {MAX_REPORT_BUCKETS} {unitNoun[periodUnit].toLowerCase()}s, which is the most the report
          covers at once.
        </Note>
      ) : null}
      {report.data?.rollover ? (
        <Note>
          Carried-in figures were worked out from {formatDate(report.data.rollover.from)} onward.
          {report.data.rollover.clipped
            ? " That is as far back as this page looks, so the carry starts from nothing there rather than from the beginning of the budget."
            : ""}
        </Note>
      ) : null}

      <ReadFailures reads={[["amounts for a single period", entries.error]]} />
    </Fragment>
  );

  return (
    <>
      <PageHeader
        eyebrow="Planning"
        title="Budgets"
        description="What each category was allowed, and what it actually spent. Nothing here changes a balance."
        actions={
          <>
            <Link
              className="button button-secondary"
              to={{ pathname: "/budgets/year", search: betweenPages(location.search) }}
            >
              <CalendarRange size={16} /> Whole year
            </Link>
            <Link
              className="button button-secondary"
              to={{ pathname: "/budgets/set-up", search: betweenPages(location.search) }}
            >
              <History size={16} /> Set up from what you spent
            </Link>
            {/* With a budget here the form is under every period in the range,
                which can be sixty of them. */}
            {nothingYet ? null : (
              <Button onClick={() => form.current?.querySelector("select")?.focus()}>
                <Plus size={16} /> New budget
              </Button>
            )}
          </>
        }
      />

      <DateRangeBar />

      {/* The period is a property of the view and of every budget on it, so it
          sits beside the range rather than inside the create form, where
          changing it silently rebuilt the report below and looked like editing
          a field. */}
      {/* The group and the control inside it must not share a name: two things
          answering to "Budget period" is ambiguous to anything navigating by
          accessible name, and a browser test found it by matching both. */}
      <div className="option-bar" role="group" aria-label="Budget view">
        <div className="option-bar-title">
          <Target size={17} />
          <span>Budgeting by</span>
        </div>
        {/* Named by the words beside it, as the forecast bar's selects are: the
            name was "Budget period" under a visible "Budgeting by", so a voice
            user saying what they could see named nothing (SC 2.5.3). */}
        <Select
          aria-label="Budgeting by"
          value={periodUnit}
          onChange={(event) => setPeriodUnit(event.target.value as BudgetPeriodUnitName)}
        >
          {periodUnits.map((unit) => (
            <option key={unit.value} value={unit.value}>
              {unit.label}
            </option>
          ))}
        </Select>
        {/* Counted by default, unlike every other report, because a budget's
            limit was never scoped to an account: leaving out a closed card
            makes a budget spent to the penny read as underspent. The box is
            here so somebody can ask the other question. */}
        <label className="check-label">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(event) =>
              putInAddress("archived", event.target.checked ? null : ARCHIVED_LEFT_OUT)
            }
          />
          Count spending through archived accounts
        </label>
        {/* The guide has promised this since the first budget shipped and the
            page never had it: the API took `includeUnbudgeted` and only an
            agent could send it. */}
        <label className="check-label">
          <input
            type="checkbox"
            checked={includeUnbudgeted}
            onChange={(event) =>
              putInAddress(UNBUDGETED_PARAMETER, event.target.checked ? null : UNBUDGETED_LEFT_OUT)
            }
          />
          Show categories with no budget
        </label>
      </div>

      {rowRefusal ? <Alert takeFocus>{rowRefusal}</Alert> : null}
      {rowOutcome ? (
        <Alert kind="success" takeFocus>
          {rowOutcome}
        </Alert>
      ) : null}

      {nothingYet ? [planning, figures] : [figures, planning]}

      <section className="panel">
        <header className="panel-header">
          <h2>What happens next</h2>
          <span className="subtle">
            {forecastBasis === "recurring"
              ? "Projected from your recurring transactions and the entries you have already dated ahead."
              : forecastBasis === "recurring_and_budgets"
                ? "Projected from your recurring transactions, the entries you have already dated ahead, and what your budgets intend."
                : "Projected from your recurring transactions, the entries you have already dated ahead, and what recent months actually did."}{" "}
            Nothing here has happened yet, and none of it is a balance.
          </span>
        </header>
        {/* Bare controls with their own labels, like every other view control in
            the app. A `Field` stacks a label above and made this bar half again
            as tall as the one at the top of the page — §7.6. */}
        <div className="option-bar" role="group" aria-label="Projection options">
          <div className="option-bar-title">
            <span>{unitNounPlural[periodUnit]} ahead</span>
          </div>
          <Select
            aria-label={`${unitNounPlural[periodUnit]} ahead`}
            value={forecastPeriods}
            onChange={(event) => setForecastPeriods(event.target.value)}
          >
            {["3", "6", "12", "24"].map((count) => (
              <option key={count} value={count}>
                {formatCount(Number(count))}
              </option>
            ))}
          </Select>
          <div className="option-bar-title">
            <span>Counting</span>
          </div>
          <Select
            aria-label="Counting"
            value={forecastBasis}
            onChange={(event) => setForecastBasis(event.target.value as Forecast["basis"])}
          >
            <option value="recurring_and_history">Recurring and typical</option>
            <option value="recurring">Recurring only</option>
            <option value="recurring_and_budgets">Recurring and budgets</option>
          </Select>
          {/* Only where it changes anything. `lookback` is the window the
              history basis averages over and the other two never read it, so
              offering it beside them would be a control that does nothing —
              and leaving it off the page entirely would make it a request field
              only an agent could set, which is the defect this page just fixed
              one section up for `groupId`. */}
          {forecastBasis === "recurring_and_history" ? (
            <>
              <div className="option-bar-title">
                <span>Averaged over</span>
              </div>
              <Select
                aria-label="Averaged over"
                value={forecastLookback}
                onChange={(event) => setForecastLookback(event.target.value)}
              >
                {["3", "6", "12"].map((count) => (
                  <option key={count} value={count}>
                    {formatCount(Number(count))} {unitNoun[periodUnit]}s
                  </option>
                ))}
              </Select>
            </>
          ) : null}
        </div>
        {forecast.isError ? (
          <ReadFailures reads={[["projection", forecast.error]]} />
        ) : forecast.isPending ? (
          <Skeleton height={120} label="Loading the projection…" />
        ) : forecastIsEmpty ? (
          /* Tested on the figures, not on whether a currency came back. Anybody
             who owns an account has a currency, so the old test never fired:
             a ledger with nothing to project showed a table of zeroes and no
             sentence saying why. */
          <EmptyState
            compact
            icon={TrendingUp}
            title="Nothing to project yet"
            body={
              forecastBasis === "recurring"
                ? "There are no recurring transactions and no entries dated ahead. Set one up, or count what you usually spend instead."
                : forecastBasis === "recurring_and_budgets"
                  ? "There are no recurring transactions, no entries dated ahead and no budgets."
                  : "There is no spending or income behind this yet — a finished period has to have something in it before an average means anything."
            }
          />
        ) : (
          (forecast.data?.currencies ?? []).map((currency) => (
            <Fragment key={currency.currency}>
              {/* On screen, not only to a screen reader. One of these per
                  currency stacks up as identical tables of figures, and with
                  only the hidden caption nothing visible said which money each
                  one was counting. */}
              <h3 className="table-caption">
                Projected balances in {currency.currency}, starting from{" "}
                {roundedMoney(currency.openingBalance, currency.currency)}
                {forecast.data ? ` on ${formatDate(forecast.data.from)}` : ""}
              </h3>
              <div
                className="table-wrap"
                tabIndex={0}
                role="region"
                aria-label={`Projected balances in ${currency.currency}`}
              >
                <table className="data-table">
                  <caption className="sr-only">Projected balances in {currency.currency}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{unitNounTitle[periodUnit]}</th>
                      <th scope="col" className="align-right">
                        Expected in
                      </th>
                      <th scope="col" className="align-right">
                        Expected out
                      </th>
                      <th scope="col" className="align-right">
                        Budgets intend
                      </th>
                      {/* Only under the pessimistic basis, where the figure is
                        part of the arithmetic on screen: it is the slice of
                        each budget no recurrence covers, which is exactly what
                        that basis adds to the spending column. */}
                      {forecastBasis === "recurring_and_budgets" ? (
                        <th scope="col" className="align-right">
                          Of that, unscheduled
                        </th>
                      ) : null}
                      {/* The same rule one basis over: under the history basis
                        this is the part of the two money columns that came from
                        an average rather than from a date, and a reader who
                        cannot separate the two cannot tell a projection from a
                        schedule. */}
                      {forecastBasis === "recurring_and_history" ? (
                        <th scope="col" className="align-right">
                          Of that, typical
                        </th>
                      ) : null}
                      <th scope="col" className="align-right">
                        Scheduled
                      </th>
                      {/* Beside the count of what a schedule put here, for the
                        same reason: money in the first two columns that no
                        column accounts for is money nobody can check. */}
                      <th scope="col" className="align-right">
                        Dated ahead
                      </th>
                      <th scope="col" className="align-right">
                        Projected balance
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {currency.periods.map((period) => (
                      <tr key={period.periodStart}>
                        <th scope="row">
                          <span className="nowrap">
                            {periodName(monthStarts, periodUnit, period.periodStart)}
                          </span>
                        </th>
                        <td className="align-right money">
                          {roundedMoney(period.expectedIncome, currency.currency)}
                        </td>
                        <td className="align-right money">
                          {roundedMoney(period.expectedSpending, currency.currency)}
                        </td>
                        <td className="align-right money">
                          {roundedMoney(period.budgetedSpending, currency.currency)}
                        </td>
                        {forecastBasis === "recurring_and_budgets" ? (
                          <td className="align-right money">
                            {roundedMoney(period.uncoveredBudget, currency.currency)}
                          </td>
                        ) : null}
                        {forecastBasis === "recurring_and_history" ? (
                          <td className="align-right money money-pair">
                            <span className="nowrap">
                              {roundedMoney(period.typicalSpending, currency.currency)} out,
                            </span>{" "}
                            <span className="nowrap">
                              {roundedMoney(period.typicalIncome, currency.currency)} in
                            </span>
                          </td>
                        ) : null}
                        <td className="align-right">{formatCount(period.occurrences)}</td>
                        <td className="align-right">{formatCount(period.datedEntries ?? 0)}</td>
                        <td className="align-right money">
                          {roundedMoney(period.projectedBalance, currency.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Fragment>
          ))
        )}
        {(forecast.data?.unprojectable ?? []).length > 0 ? (
          <Alert kind="info">
            These could not be projected in full, so the figures above are short by whatever they
            are worth.
            {/* Each with the server's own reason. One sentence stood for all of
                them, about a recurring transaction with no amount, and it was
                printed under a budget that is a share of income. */}
            <ul className="ledger-import-issues">
              {(forecast.data?.unprojectable ?? []).map((entry) => (
                <li key={entry.id}>
                  <strong>{entry.name}.</strong> {entry.reason}
                </li>
              ))}
            </ul>
          </Alert>
        ) : null}
        {(forecast.data?.otherPeriodUnits ?? []).length > 0 ? (
          <Alert kind="info">
            You also budget by{" "}
            {listed((forecast.data?.otherPeriodUnits ?? []).map((u) => unitNoun[u]))}, and this
            projection reads only {unitNoun[periodUnit].toLowerCase()}ly budgets. Change “Budgeting
            by” above to see what the others intend.
          </Alert>
        ) : null}
      </section>
    </>
  );
}

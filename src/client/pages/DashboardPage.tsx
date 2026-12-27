import { Link, useLocation, useSearchParams } from "../router.js";
import { useQuery } from "@tanstack/react-query";
import { Landmark, Plus, SlidersHorizontal, Target } from "lucide-react";
import { useState } from "react";
import {
  api,
  queryString,
  type Account,
  type BudgetEntry,
  type BudgetPlan,
  type BudgetReport,
  type BudgetReportRow,
  type Category,
  type Summary,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  countInWords,
  DateRangeBar,
  EmptyState,
  formatCount,
  Modal,
  Note,
  PageHeader,
  ReadFailures,
  Skeleton,
} from "../components.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { addEntryProps, useFreeze } from "../writable-accounts.js";
import { type Notice, NoticeAlert, savedElsewhereNotice } from "../notice.js";
import { formatDate, roundedMoney } from "../money.js";
import { useMonthStarts } from "../month-starts.js";
import { listed } from "../../shared/names.js";
import { CurrencyOverview } from "../CurrencyOverview.js";
import { periodSearch, useDateRange } from "../date-range.js";
import { FirstSteps } from "../FirstSteps.js";
import { StarterCategories } from "../StarterCategories.js";
import {
  budgetsSearch,
  fillPercent,
  groupMembers,
  periodName,
  periodState,
  rowState,
  stateLabel,
  stateTone,
  unitNoun,
} from "../budget-display.js";
import { AccountForm, TransactionForm } from "../forms.js";

export default function DashboardPage({ defaultCurrency }: { defaultCurrency: string }) {
  const { start, end } = useDateRange();
  const monthStarts = useMonthStarts();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [openingAccount, setOpeningAccount] = useState(false);
  const [accountOpened, setAccountOpened] = useState(false);
  const [added, setAdded] = useState<Notice | null>(null);
  // The summary's one filter, and the Reports page's flag under the same
  // name: a view choice lives in the URL (`web.md` 11.8), and the two pages'
  // links carry it between them, so one checkbox means one thing on both.
  // Until this, `get_financial_summary` took it and nothing in the browser
  // could send it — the field-level gap `AGENTS.md` names.
  const includeArchived = params.get("archived") === "1";
  const setIncludeArchived = (next: boolean) => {
    const updated = new URLSearchParams(params);
    if (next) updated.set("archived", "1");
    else updated.delete("archived");
    setParams(updated, { replace: true });
  };
  // Archived accounts are hidden before anybody touches the box, so every
  // empty screen it can empty names it, as Reports and Accounts do.
  const { ways } = emptyScreen([
    {
      set: !includeArchived,
      clear: "turn on Include archived accounts to count any archived ones",
      fromTheStart: true,
    },
  ]);
  const summary = useQuery({
    queryKey: ["summary", start, end, includeArchived],
    queryFn: () =>
      api<Summary>(
        `/api/v1/summary?${queryString({
          start,
          end,
          ...(includeArchived ? { includeArchived: "true" } : {}),
        })}`,
      ),
  });
  const accounts = useQuery({
    queryKey: ["accounts", end],
    queryFn: () => api<Account[]>(`/api/v1/accounts?${queryString({ end })}`),
  });
  const { limit, refusal: frozenRefusal, wayBack } = useFreeze(accounts.data);
  const frozen = accounts.data?.filter((account) => account.frozen).length ?? 0;
  // Only where something is frozen, which the server decides: with no limit in
  // force `limit` is a fallback, and a dozen accounts would look like a choice.
  const choosing = frozen > 0 && wayBack === "choose";
  // Archived ones as well: the form says that naming one brings it back, and a
  // budget group's spending counts the ones in it.
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });
  // Whether there is nothing here at all, or only nothing to show: every
  // account put away reads the same as none in the summary, and somebody with
  // years of books in the archive is not starting out.
  const nothingShown = summary.isSuccess && !summary.data.currencies.length;
  const everAnAccount = useQuery({
    queryKey: ["accounts", "including-archived"],
    queryFn: () => api<Account[]>("/api/v1/accounts?includeArchived=true"),
    enabled: nothingShown,
  });
  const startingOut = nothingShown && everAnAccount.data?.length === 0;
  // The same report the budgets page reads, over the range this page is
  // showing. Keyed under "budgets" so setting one over there refreshes this.
  //
  // Some of what it carries is dropped here on purpose (§11.9), and neither
  // `rows` nor `groups` is among them anymore. "How is the budget going"
  // turned out to be two questions — how is it going, and where is it going
  // wrong — and the second needs the categories, so a reader had to leave the
  // page to learn which budget the period's red bar was about. Every budgeted
  // category and every budgeted group is shown for the period the range ends
  // in. What is still dropped: `carriedIn`, `toAssign`, `perimeter` and
  // `unfunded`, which are the budgets page's subject and are reached by the
  // link in the header. `otherPeriodUnits` is read where this panel has nothing
  // to show, because a ledger budgeted by the week was told it had no budget.
  const budgets = useQuery({
    queryKey: ["budgets", "report", start, end],
    queryFn: () => api<BudgetReport>(`/api/v1/budget-report?${queryString({ start, end })}`),
  });
  // Whether a budget was ever set. Most people never set one, and for them the
  // panel is a feature they did not ask about in the middle of their own money;
  // somebody who budgets in another month has to be told this one has none.
  const everBudgeted = useQuery({
    queryKey: ["budgets", "ever"],
    queryFn: async () => {
      const [plans, entries] = await Promise.all([
        api<BudgetPlan[]>("/api/v1/budget-plans"),
        api<BudgetEntry[]>("/api/v1/budget-entries"),
      ]);
      return plans.length + entries.length > 0;
    },
  });
  const otherUnits = budgets.data?.otherPeriodUnits ?? [];
  // A period with nothing budgeted in it is not a budget to report on, so it
  // gets a sentence saying so rather than a row of zeroes.
  //
  // `againstBudget` is null where no category and no group holds a budget, and
  // otherwise it is what the budgets allow beside what was spent on what they
  // cover, which is the one comparison this panel makes. `budgeted`, `spent` and
  // `available` add up the category rows, so `spent` holds money no budget is
  // about and the other two leave out every group's own budget: this panel
  // called a month over for its uncategorized spending, and a ledger budgeted
  // by group had no figure at all.
  const budgetPeriodsFor = (currency: string) =>
    (budgets.data?.periods ?? []).flatMap((period) =>
      period.currency === currency && period.againstBudget
        ? [{ ...period, againstBudget: period.againstBudget }]
        : [],
    );

  return (
    <>
      <PageHeader
        title="Overview"
        description="Where your money sits and how it moved."
        actions={
          <Button onClick={() => setOpen(true)} {...addEntryProps(accounts, frozenRefusal)}>
            <Plus size={16} /> Add transaction
          </Button>
        }
      />
      {/* The only page opened without a reason to, and so the one place that
          can say this first. A plan ends with nobody present, and what said so
          was a gray Edit on whatever somebody next tried to change. */}
      {choosing ? (
        <Note>
          {`The plan in force keeps ${countInWords(limit)} accounts in use, and you have not chosen which. ${formatCount(frozen)} of your accounts ${frozen === 1 ? "is" : "are"} frozen for now: still readable and counted in every total, and closed to changes. `}
          <Link to="/accounts">Choose which accounts stay usable</Link>
        </Note>
      ) : null}
      {startingOut ? null : (
        <>
          <DateRangeBar />

          {/* Under the range, as on Reports. The budget panel below keeps the
              budgets page's own default, which counts archived spending, because
              a budget's limit was never scoped to an account; this box is about
              the totals and the account list above it. */}
          <div className="option-bar" role="group" aria-label="Overview options">
            <div className="option-bar-title">
              <SlidersHorizontal size={17} />
              <span>Options</span>
            </div>
            <label className="check-label">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(event) => setIncludeArchived(event.target.checked)}
              />
              Include archived accounts
            </label>
          </div>
        </>
      )}

      <ReadFailures
        reads={[
          ["totals", summary.error],
          ["accounts", accounts.error],
          ["whether any account is archived", everAnAccount.error],
        ]}
      />

      {added ? <NoticeAlert notice={added} /> : null}
      {summary.isPending || (nothingShown && everAnAccount.isPending) ? (
        <div className="currency-sections">
          <Skeleton height={160} label="Loading the overview…" />
          <Skeleton height={160} />
        </div>
      ) : summary.error || everAnAccount.error ? null : startingOut ? (
        <FirstSteps onNewAccount={() => setOpeningAccount(true)} />
      ) : nothingShown ? (
        <EmptyState
          level={2}
          icon={Landmark}
          title={ways.length ? "No accounts in this view" : "No accounts in use"}
          body={`Every account you have is archived. Restore one, or add another, and its balance and what moved through it show up here.${
            ways.length ? ` ${waysOut(ways)}` : ""
          }`}
          action={
            // A link to the page, named as the page (16).
            <Link className="button button-primary" to="/accounts">
              Go to Accounts
            </Link>
          }
        />
      ) : (
        <div className="currency-sections">
          {/* The button that opened the form went with the first screen, so the
              answer is what takes the keyboard. */}
          {accountOpened ? (
            <Alert kind="success" takeFocus>
              Your account is open. Add transactions as they happen, or bring in its file on
              Import/Export.
            </Alert>
          ) : null}
          <StarterCategories />
          {summary.data?.currencies.map((currency) => (
            <CurrencyOverview
              key={currency.currency}
              currency={currency}
              asOf={summary.data?.asOf ?? end}
              links
              search={location.search}
              noSpendingWays={waysOut(ways)}
            >
              {/* Where the budget stands over the range above, for this
                  currency. A row per period the report returns rather than one
                  folded total: the service is explicit that "a range chooses
                  which periods to show, it does not slice them", so adding two
                  months of limits together would be arithmetic nothing else in
                  the product does. Each row says which period it is, which also
                  answers the all-time case, where the range is empty and the
                  report falls back to the period today is in. */}
              {/* Rendered for anybody who has a budget at all, whatever this range
                  holds. It used to be gated on
                  `isError || isPending || periods.length`, while the empty
                  state inside it was gated on the exact complement, so the
                  message could never appear and the whole panel vanished
                  instead. Somebody who budgets in another month, or in another
                  currency, met a page with no budget section and nothing
                  saying why. Section 12.1: a list says which kind of empty it
                  is. */}
              {everBudgeted.data || everBudgeted.isError ? (
                <section className="panel">
                  <header className="panel-header">
                    <h3>Budget</h3>
                    <span>
                      <Link to={{ pathname: "/budgets", search: location.search }}>
                        See budgets
                      </Link>
                    </span>
                  </header>
                  {budgets.isError ? (
                    <Alert kind="error">
                      The budget figures could not be loaded, so this panel is empty for a reason
                      that is not the ledger. {(budgets.error as Error).message}
                    </Alert>
                  ) : null}
                  {budgets.isPending ? <Skeleton height={54} label="Loading budgets…" /> : null}
                  {!budgets.isError &&
                  !budgets.isPending &&
                  budgetPeriodsFor(currency.currency).length === 0 ? (
                    <EmptyState
                      compact
                      icon={Target}
                      title={
                        otherUnits.length
                          ? "No monthly budget in this range"
                          : "No budget in this range"
                      }
                      body={
                        otherUnits.length
                          ? `This panel shows budgets set by the month. You have budgets set by the ${listed(
                              otherUnits.map((unit) => unitNoun[unit]),
                            )}, and they are on Budgets.`
                          : "Set one on Budgets and how it is going shows here."
                      }
                      action={
                        otherUnits.length ? (
                          <Link
                            to={{
                              pathname: "/budgets",
                              search: budgetsSearch(location.search, otherUnits[0]!),
                            }}
                          >
                            Show budgets by the {unitNoun[otherUnits[0]!]}
                          </Link>
                        ) : undefined
                      }
                    />
                  ) : null}
                  {budgetPeriodsFor(currency.currency).map((period, index, all) => {
                    const whole = period.againstBudget;
                    const state = periodState({ ...whole, partial: period.partial });
                    // Only the period the range ends in is broken down. A range
                    // of a year is twelve monthly periods, and this list is
                    // uncapped, so expanding all of them would put every budget
                    // on the page twelve times over — per currency. The newest is
                    // the one still worth acting on; the ones before it are
                    // settled, and the budgets page has them in full.
                    const expanded = index === all.length - 1;
                    // Everything with a budget, in the report's own order, and
                    // nothing else. Spend is not the filter: a category budgeted
                    // at two hundred and spent nothing on is the row this panel
                    // exists to show, and an unbudgeted category is spending
                    // "Spending by category" above already reports — a row
                    // reading "$100.00 of —" is a budget nobody set.
                    //
                    // Uncapped, because a cap on a list somebody chose the length
                    // of is a cap on their own budget: the budgets page shows all
                    // of them and this is meant to be that section, filtered. The
                    // length is bounded by the period instead — only the one the
                    // range ends in is broken down.
                    const budgetedGroups = expanded
                      ? period.groups.filter((group) => group.limit !== null)
                      : [];
                    const budgetedRows = expanded
                      ? period.rows.filter((row) => row.limit !== null)
                      : [];
                    return (
                      <div
                        className="budget-period-group"
                        key={`${period.periodStart}:${period.currency}`}
                      >
                        {/* Every budget in the period, each counted once, a
                          group's own among them and the spending nobody
                          budgeted left out. It is worked out in the service
                          (`againstBudget` in `budgets.ts`), because a group's
                          budget and its categories' are two plans over one set
                          of spending and adding the rows below would count it
                          twice. */}
                        <div className="spending-row">
                          <div>
                            <span>
                              {periodName(
                                monthStarts,
                                budgets.data!.periodUnit,
                                period.periodStart,
                              )}
                              {period.partial ? " (so far)" : ""}
                            </span>
                            {/* `available`, like the bar at the end of this row
                              and the badge beside it. It printed `budgeted`, so
                              a period carrying money forward read "$450.00 of
                              $100.00" next to a bar at 90% and a "Nearly there"
                              badge — the disagreement the category rows below
                              were written to end, left in the line above them. */}
                            <strong>
                              {roundedMoney(whole.spent, currency.currency)} of{" "}
                              {roundedMoney(whole.available, currency.currency)}
                            </strong>
                          </div>
                          <div className="budget-progress">
                            <div
                              className="budget-bar"
                              data-state={state}
                              role="img"
                              aria-label={`${stateLabel[state]}, ${roundedMoney(
                                whole.spent,
                                currency.currency,
                              )} of ${roundedMoney(whole.available, currency.currency)}`}
                            >
                              {/* Against `available`, not `budgeted`. `rowState`
                                decides the badge beside this from the same
                                figure, and a bar drawn against the bare limit
                                said "nearly there" beside a badge saying most
                                of the money was still there — a period that
                                carried something forward has more to spend than
                                its limit. */}
                              <span
                                style={{ width: `${fillPercent(whole.available, whole.spent)}%` }}
                              />
                            </div>
                            <Badge tone={stateTone[state]}>{stateLabel[state]}</Badge>
                          </div>
                        </div>
                        {/* Groups first, as on the budgets page, and badged the
                          same way. A group budgeted as the sum of its
                          categories shows beside them rather than instead of
                          them, so the badge is what says the two are not to be
                          added — the same care the budgets page takes when it
                          calls its own total "across the categories". */}
                        {budgetedGroups.map((group) => {
                          // Only these four decide a state, which is why the
                          // whole group is not passed: a group's `source` can be
                          // "sum", a value no category row ever carries.
                          // `periodState` narrows the same way for the same
                          // reason.
                          const groupIs = rowState(
                            {
                              limit: group.limit,
                              actual: group.actual,
                              remaining: group.remaining,
                              available: group.available,
                            } as BudgetReportRow,
                            period.partial,
                          );
                          const room = group.available ?? group.limit!;
                          const members = groupMembers(categories.data, group.groupId);
                          const spent = roundedMoney(group.actual, currency.currency);
                          const limit = roundedMoney(room, currency.currency);
                          return (
                            <div className="spending-row budget-category-row" key={group.groupId}>
                              <div>
                                <span>
                                  {group.name}{" "}
                                  <Badge tone="neutral">
                                    {group.policy === "sum_of_children" ? "Adds up" : "Own budget"}
                                  </Badge>
                                  {/* What its spending is the spending on,
                                      which no page with a group on it said. */}
                                  {members.length ? (
                                    <span className="row-note">
                                      {" "}
                                      {members.map((member) => member.name).join(", ")}
                                    </span>
                                  ) : null}
                                </span>
                                <strong className="nowrap">
                                  {spent} of {limit}
                                </strong>
                              </div>
                              <div className="budget-progress">
                                <div
                                  className="budget-bar"
                                  data-state={groupIs}
                                  role="img"
                                  aria-label={`${group.name}: ${stateLabel[groupIs]}, ${spent} of ${limit}`}
                                >
                                  <span style={{ width: `${fillPercent(room, group.actual)}%` }} />
                                </div>
                                <Badge tone={stateTone[groupIs]}>{stateLabel[groupIs]}</Badge>
                              </div>
                            </div>
                          );
                        })}
                        {budgetedRows.map((row) => {
                          // Each category judged by the same rule the budgets
                          // page uses, from `budget-display.ts`, so the two
                          // pages can never call one category over and fine.
                          const rowIs = rowState(row, period.partial);
                          // One denominator for the figure, the bar and the
                          // badge. `remaining` is `available` minus what was
                          // spent (`budgets.ts:1665`), so printing the bare
                          // limit beside a bar drawn against `available` made a
                          // category that carried money forward read "$245.00 of
                          // $200.00" next to a bar under half full.
                          const room = row.available ?? row.limit!;
                          const spent = roundedMoney(row.actual, currency.currency);
                          const limit = roundedMoney(room, currency.currency);
                          return (
                            <div className="spending-row budget-category-row" key={row.categoryId}>
                              <div>
                                {/* This period's days and not the page's, so
                                  the category page opens on the month the figure
                                  was read in. */}
                                <Link
                                  to={{
                                    pathname: `/categories/${row.categoryId}`,
                                    search: periodSearch(location.search, period),
                                  }}
                                >
                                  {row.category}
                                </Link>
                                <strong className="nowrap">
                                  {spent} of {limit}
                                </strong>
                              </div>
                              <div className="budget-progress">
                                <div
                                  className="budget-bar"
                                  data-state={rowIs}
                                  role="img"
                                  aria-label={`${row.category}: ${stateLabel[rowIs]}, ${spent} of ${limit}`}
                                >
                                  <span
                                    style={{
                                      width: `${fillPercent(room, row.actual)}%`,
                                    }}
                                  />
                                </div>
                                <Badge tone={stateTone[rowIs]}>{stateLabel[rowIs]}</Badge>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </section>
              ) : null}
            </CurrencyOverview>
          ))}
          {/* The carry is folded at read time and the fold is bounded, so a
              report that hit the bound has to say so — `AGENTS.md` makes that an
              invariant, and every budget figure above counts a carry. Once,
              under all of them, because it is one fold behind every currency.
              Only when it was actually clipped: the budgets page names the date
              it folded from either way, because that page is the subject; here
              it would be a sentence about method under a panel somebody is
              glancing at. */}
          {budgets.data?.rollover?.clipped ? (
            <Note>
              Carried-in budget figures start from {formatDate(budgets.data.rollover.from)}, which
              is as far back as this looks.
            </Note>
          ) : null}
        </div>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Add a transaction"
        description="Commit it now or stage it for review."
      >
        {/* Mounted only while the dialog is open, so closing it clears what was
            half typed instead of leaving it there for next time. */}
        {open ? (
          <>
            {/* Said rather than left blank. Both of these feed pickers, and a
                picker with nothing in it because a request failed looks exactly
                like a ledger with no accounts or no categories in it. */}
            {accounts.isError || categories.isError ? (
              <Alert kind="error">
                {accounts.isError ? "Accounts" : "Categories"} could not be loaded, so the picker
                below is short. Reload before entering anything.
              </Alert>
            ) : null}
            <TransactionForm
              accounts={accounts.data ?? []}
              categories={categories.data ?? []}
              onSaved={(entry) => {
                setAccountOpened(false);
                setAdded(savedElsewhereNotice(entry));
              }}
              onDone={() => setOpen(false)}
            />
          </>
        ) : null}
      </Modal>
      <Modal
        open={openingAccount}
        onClose={() => setOpeningAccount(false)}
        title="Create an account"
        description="Set the opening balance as of the date you start tracking."
      >
        {openingAccount ? (
          <AccountForm
            defaultCurrency={defaultCurrency}
            onDone={() => {
              setOpeningAccount(false);
              setAdded(null);
              setAccountOpened(true);
            }}
          />
        ) : null}
      </Modal>
    </>
  );
}

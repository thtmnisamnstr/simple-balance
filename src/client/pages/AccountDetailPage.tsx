import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, CalendarCheck, History, Landmark, Scale, TrendingUp } from "lucide-react";
import { betweenPages, Link, Navigate, useLocation, useParams } from "../router.js";
import {
  api,
  queryString,
  type Account,
  type AccountBalanceSnapshot,
  type AccountRegister,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  DateRangeBar,
  EmptyState,
  MetricTile,
  Note,
  PageHeader,
  ReadFailures,
  Skeleton,
  Updating,
} from "../components.js";
import {
  balanceInWords,
  compareMoney,
  formatDate,
  formatMoney,
  isNegativeMoney,
} from "../money.js";
import { useDateRange } from "../date-range.js";
import {
  agreedFacts,
  PastReconciliations,
  reconcilePath,
  UpdateBalanceDialog,
  useReconciliations,
} from "../Reconciliations.js";
import { liabilityAccountTypes, type PostingAdjustment } from "../../shared/domain.js";
import { onAccount } from "../narrowing.js";
import { useFreeze } from "../writable-accounts.js";
import { namesRecord, recordFailure } from "../record-address.js";
import { LoanOutlook } from "../Loan.js";
import { TransactionBrowser } from "../TransactionBrowser.js";

/**
 * The four figures, each with the glyph that says which one it is.
 *
 * One icon drawn four times is a channel carrying nothing: the band was four
 * identical saturated green squares beside four different numbers, and the
 * loudest thing on the page. `Scale` and `TrendingUp` are the same two the
 * Overview uses for the same two meanings.
 */
const balanceLabels = {
  beginning: {
    title: "Beginning balance",
    icon: History,
    description: "Immediately before this date range",
  },
  ending: {
    title: "Ending balance",
    icon: CalendarCheck,
    description: "At the end of this date range",
  },
  current: {
    title: "Current balance",
    icon: Scale,
    description: "As of today",
  },
  future: {
    title: "Future balance",
    icon: TrendingUp,
    description: "Including every future transaction",
  },
} as const;

/**
 * What a register row is, after the name of what it is about.
 *
 * A correction carries the label of the posting it corrects, so an entry put
 * right twice was three rows reading the same, two of them on no statement.
 */
const adjustmentLabels: Record<PostingAdjustment, string> = {
  correction: "correction",
  reversal: "deleted",
  restore: "restored",
};

function registerRowTitle({ origin, adjustment, payee }: AccountRegister["entries"][number]) {
  if (origin === "opening") return "Opening balance";
  // A closing taken back is an account restored, which "Closing balance"
  // twice in a row, once each way, never said.
  if (origin === "closing") {
    return adjustment === "reversal" ? "Restored from the archive" : "Closing balance";
  }
  return payee ?? "Transaction";
}

export default function AccountDetailPage() {
  const { accountId = "" } = useParams();
  // The router's location, not the window global: the global happens to
  // agree only because this router writes real URLs, and a render that reads
  // it skips the subscription — a back/forward navigation would not re-render.
  const location = useLocation();
  const { start, end } = useDateRange();
  // The list the browser below reads, under its key: what would bring this
  // account back depends on how many of the others are in use.
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const { refusal: frozenRefusal } = useFreeze(accounts.data);
  const findable = namesRecord(accountId);
  const account = useQuery({
    queryKey: ["accounts", accountId],
    queryFn: () => api<Account>(`/api/v1/accounts/${accountId}`),
    enabled: findable,
  });
  const balances = useQuery({
    queryKey: ["accounts", accountId, "balances", start, end],
    queryFn: () =>
      api<AccountBalanceSnapshot>(
        `/api/v1/accounts/${accountId}/balances?${queryString({
          start,
          end,
        })}`,
      ),
    enabled: findable,
  });

  const records = useReconciliations(accountId, findable);
  const [updatingBalance, setUpdatingBalance] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [reopened, setReopened] = useState<string | null>(null);

  // Loaded only when asked for. It is the row-by-row view somebody opens when a
  // balance is wrong, not something to fetch on every visit — and on a busy
  // account it is thousands of rows.
  const [showRegister, setShowRegister] = useState(false);
  const register = useQuery({
    queryKey: ["accounts", accountId, "register", start, end],
    queryFn: () =>
      api<AccountRegister>(`/api/v1/accounts/${accountId}/register?${queryString({ start, end })}`),
    enabled: findable && showRegister,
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
  const known = account.data;
  const canAdd = Boolean(known) && !known?.archivedAt && !known?.frozen;
  const header = (
    <>
      <Link
        className="back-link"
        to={{ pathname: "/accounts", search: betweenPages(location.search) }}
      >
        <ArrowLeft size={16} /> All accounts
      </Link>
      <PageHeader
        eyebrow={account.data ? "Account" : undefined}
        title={account.data?.name ?? "Account"}
        description="Transactions and balances for this account."
        actions={
          account.data ? (
            <>
              {/* The institution was the description until it was moved here,
                  and the move is the rule rather than taste: the description
                  slot is authored copy and a varying fact belongs in a badge
                  (web.md 7.5). As a description it rendered a bare noun —
                  "Chase" — where the other three detail pages render a
                  sentence, and it pushed the one authored sentence this page
                  has out of every account that names its bank. Beside the
                  currency it reads as what it is, and all four detail pages
                  are one shape: eyebrow, name, badges, sentence. */}
              {account.data.institution ? (
                <Badge>
                  <Landmark size={14} /> {account.data.institution}
                </Badge>
              ) : null}
              <Badge tone="blue">{account.data.currency}</Badge>
              {account.data.inBudget === false ? <Badge>Not in the budget</Badge> : null}
              {account.data.archivedAt ? <Badge>Archived</Badge> : null}
              {account.data.frozen ? <Badge tone="amber">Frozen</Badge> : null}
              {canAdd ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setSaid(null);
                      setUpdatingBalance(true);
                    }}
                  >
                    Update balance
                  </Button>
                  <Link className="button button-secondary" to={reconcilePath(accountId)}>
                    Reconcile account
                  </Link>
                </>
              ) : null}
            </>
          ) : undefined
        }
      />
    </>
  );

  const failure = known
    ? null
    : recordFailure({
        id: accountId,
        error: account.error,
        what: "account",
        list: { to: "/accounts", label: "Accounts" },
      });
  if (failure)
    return (
      <>
        {header}
        {failure}
      </>
    );
  if (reopened) return <Navigate to={reconcilePath(accountId, reopened)} />;
  // The register's own day rather than the browser's: it is the one the server
  // stopped at. "Widen the dates" was the advice here, under a list that had
  // just shown entries inside them.
  const notStarted = Boolean(start && register.data && start > register.data.asOf);

  // One tree whether the account has arrived or not. Its list needs only the id
  // in the address, and started once the account was here it cost every visit
  // another round trip; returned from two places it would be a second list.
  return (
    <>
      {header}
      {said ? (
        <Alert kind="success" takeFocus>
          {said}
        </Alert>
      ) : null}
      {/* A sentence on the page and not only the badge, whatever the page has
          on it: with entries listed the only other place this was said was the
          reason under a gray button, and the way back was said nowhere. */}
      {known && !canAdd ? (
        <Note>
          {known.archivedAt ? (
            <>
              This account is archived, so nothing can be added to it or changed. Restore it from{" "}
              <Link to="/accounts?archived=1">Accounts</Link> first.
            </>
          ) : (
            <>
              {frozenRefusal(known.name)} <Link to="/accounts">Go to Accounts</Link>
            </>
          )}
        </Note>
      ) : null}
      {/* Here because Edit was the only place they could be read, and a frozen
          account has no Edit. */}
      {known ? (
        <dl className="fact-list">
          <div>
            <dt>Opening date</dt>
            <dd>{formatDate(known.openingDate)}</dd>
          </div>
          {agreedFacts(known).map(([label, fact]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{fact}</dd>
            </div>
          ))}
          {known.notes ? (
            <div>
              <dt>Notes</dt>
              <dd className="fact-notes">{known.notes}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      <ReadFailures
        reads={[
          ["balances", balances.error],
          ["reconciliations", records.error],
        ]}
      />
      <DateRangeBar />
      {known ? (
        <section
          className="metric-grid"
          aria-label="Account balances"
          aria-busy={balances.isFetching}
        >
          {(Object.keys(balanceLabels) as (keyof typeof balanceLabels)[]).map((key) => {
            const value = balances.data?.[key];
            const prefix =
              value?.balancePresentation.label === "Amount owed"
                ? "Amount owed · "
                : value?.balancePresentation.label === "Credit balance"
                  ? "Credit balance · "
                  : "";
            // Which day "today" was, which the server has computed in the
            // account's own timezone and sent since the first release and this
            // page never printed. `AGENTS.md` makes it an invariant that a
            // summary reports the day it used, and the Overview, the reports and
            // the register three inches below all name theirs.
            // Guarded the way `value` above it is: this band already renders
            // from a response that may be missing pieces, and a snapshot without
            // a range falls back to the static words rather than taking the page
            // down.
            const today = balances.data?.range?.today;
            const asOf =
              key === "current" && today
                ? `As of ${formatDate(today)}`
                : balanceLabels[key].description;
            return (
              <MetricTile
                key={key}
                icon={balanceLabels[key].icon}
                label={balanceLabels[key].title}
                figure={value ? formatMoney(value.balancePresentation.amount, known.currency) : "—"}
                // Marked as the Accounts card marks the same figure: an asset
                // below zero is overdrawn, and a liability's figure is already
                // presented as the amount owed, which is not a warning.
                negative={
                  Boolean(value) &&
                  !liabilityAccountTypes.has(known.type) &&
                  isNegativeMoney(value!.balance)
                }
                note={`${prefix}${asOf}`}
              />
            );
          })}
        </section>
      ) : (
        <Skeleton height={112} label="Loading account…" />
      )}
      {/* An archived loan is closed at zero, which is nothing about when it was
          paid off. The terms are missing altogether from a 0.2.2 server, which
          has no such figures to ask for. */}
      {known?.interestCompounding && !known.archivedAt ? <LoanOutlook account={known} /> : null}
      <section className="account-transactions">
        <TransactionBrowser
          heading={{
            kind: "section",
            title: "Transactions",
            // "Or add" only where adding is offered: the button and the empty
            // state's offer are both withheld below, and this line one row
            // above them was the third place still promising it.
            description: canAdd
              ? "Filter, search, export, or add activity for this account."
              : "Filter, search, or export activity for this account.",
          }}
          fixedAccountId={accountId}
          // A frozen account refuses a new entry exactly as an archived one
          // does, and the form this opens is preselected to it, so offering
          // the button would be offering a save the server then refuses.
          allowCreate={canAdd}
          // Why, and the way back, are at the top of this page.
          createRefusal={known && !canAdd ? "Nothing can be added to this account." : undefined}
          showDateRange={false}
        />
      </section>

      {/* Nothing until there is one: Reconcile above says how to begin. */}
      {known && records.data?.items.length ? (
        <PastReconciliations
          account={known}
          records={records.data}
          editable={canAdd}
          onSettled={setSaid}
          onReopened={(record) => setReopened(record.id)}
        />
      ) : null}

      <section className="account-register">
        <div className="section-title">
          <div>
            <h2>Register</h2>
            <p>
              Every posting in date order with the balance before and after it, for when a balance
              is wrong and you need the row it went wrong on.
            </p>
          </div>
          {/* In `page-actions` rather than loose, which is what every other
              section heading with a button does. `.page-actions` is the thing
              carrying `flex: 0 0 auto`; a bare button is a shrinkable flex item
              beside a long description, and this one was rendering as two
              lines reading "Show" and "register". */}
          <div className="page-actions">
            <Link
              className="button button-secondary"
              to={{
                pathname: "/reports/account-statement",
                search: onAccount(location.search, accountId),
              }}
            >
              Show statement
            </Link>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setShowRegister(!showRegister)}
            >
              {showRegister ? "Hide register" : "Show register"}
            </Button>
          </div>
        </div>

        {showRegister ? (
          register.error && !register.data ? (
            <ReadFailures reads={[["register", register.error]]} />
          ) : register.isPending || !register.data ? (
            <Skeleton height={220} label="Loading the register…" />
          ) : (
            <div className="register-body" aria-busy={register.isFetching}>
              <Note>
                Opening{" "}
                {balanceInWords(
                  register.data.type,
                  register.data.openingBalance,
                  register.data.currency,
                )}
                , closing{" "}
                {balanceInWords(
                  register.data.type,
                  register.data.closingBalance,
                  register.data.currency,
                )}
                , as of {formatDate(register.data.asOf)}.
                {/* The columns stay signed, because a running balance is
                    arithmetic somebody checks down the page, so which way the
                    sign runs is said once. */}
                {liabilityAccountTypes.has(register.data.type)
                  ? " Money owed is a balance below zero in the columns below."
                  : ""}
                {register.isFetching ? <Updating /> : null}
              </Note>
              {register.data.entries.length ? (
                <div
                  className="table-wrap stacked-rows"
                  tabIndex={0}
                  role="region"
                  aria-label="Register"
                >
                  <table className="data-table">
                    <caption className="sr-only">
                      Postings on {register.data.accountName} in date order
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col">Entry</th>
                        <th scope="col" className="align-right">
                          Amount
                        </th>
                        <th scope="col" className="align-right">
                          Before
                        </th>
                        <th scope="col" className="align-right">
                          After
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {register.data.entries.map((entry) => (
                        <tr key={entry.postingId}>
                          <th scope="row" className="nowrap">
                            {formatDate(entry.date)}
                          </th>
                          <td>
                            {entry.origin === "transaction" ? (
                              entry.transactionId ? (
                                // The list narrowed to this account on this one
                                // day, which is a filter it actually has. An
                                // id in the query string would have been
                                // ignored and landed on the whole list.
                                <Link
                                  to={{
                                    pathname: "/transactions",
                                    search: queryString({
                                      accounts: register.data.accountId,
                                      start: entry.date,
                                      end: entry.date,
                                      preset: "custom",
                                    }),
                                  }}
                                  // Opens with the words on screen, so the
                                  // link can be asked for by what it says.
                                  aria-label={`${registerRowTitle(entry)}: transactions on ${formatDate(entry.date)} in ${register.data.accountName}`}
                                >
                                  {registerRowTitle(entry)}
                                </Link>
                              ) : (
                                registerRowTitle(entry)
                              )
                            ) : (
                              registerRowTitle(entry)
                            )}
                            {entry.adjustment &&
                            !(entry.origin === "closing" && entry.adjustment === "reversal") ? (
                              <span className="row-note">
                                {` (${adjustmentLabels[entry.adjustment]})`}
                              </span>
                            ) : null}
                          </td>
                          <td
                            className={`align-right nowrap row-amount${isNegativeMoney(entry.amount) ? " money-negative" : ""}`}
                          >
                            {formatMoney(entry.amount, register.data.currency)}
                          </td>
                          {/* The row before already ends on this figure, so a
                              phone's stacked row keeps it for a screen reader
                              alone. */}
                          <td className="align-right nowrap row-implied">
                            {formatMoney(entry.balanceBefore, register.data.currency)}
                          </td>
                          <td className="align-right nowrap" data-label="After">
                            {formatMoney(entry.balanceAfter, register.data.currency)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                // An `EmptyState` rather than a muted line, and two of them.
                // `web.md` 12.1: a list's empty state is this component, and
                // "nothing yet" and "nothing in this range" are different
                // sentences with different next actions — a line reading "no
                // postings in this range" told somebody looking at a brand-new
                // account to adjust a range that was never the problem.
                //
                // The opening balance tells part of them apart: it is what the
                // account held before this range began, so a non-zero one means
                // the postings exist and are outside the window. A zero one
                // does not mean there are none — an archived account closes to
                // zero, a card paid off sits at zero, and anything after the
                // range is not in the opening balance at all — so "yet" is
                // said only of a range that hides nothing, and a bounded empty
                // range says what it can know.
                <EmptyState
                  icon={Landmark}
                  title={
                    notStarted
                      ? "Nothing has moved in this range yet"
                      : compareMoney(register.data.openingBalance, "0") !== 0
                        ? "No postings in this range"
                        : start || end
                          ? "Nothing posted to this account in this range"
                          : "Nothing posted to this account yet"
                  }
                  body={
                    notStarted
                      ? `The register stops at today, ${formatDate(register.data.asOf)}, and this range starts after it. Any entries dated in it are listed above, and move money when their day comes.`
                      : compareMoney(register.data.openingBalance, "0") !== 0
                        ? "This account was not empty before this range began, so widen the dates to find what it holds."
                        : start || end
                          ? "Every deposit, withdrawal and transfer that touches this account shows up here, oldest first. Widen the dates to look outside this range."
                          : "Every deposit, withdrawal and transfer that touches this account shows up here, oldest first. Add one on Transactions, or bring in the account’s file on Import/Export."
                  }
                  guide={
                    notStarted || compareMoney(register.data.openingBalance, "0") !== 0
                      ? undefined
                      : "balance-your-checking-account"
                  }
                />
              )}
            </div>
          )
        ) : null}
      </section>
      {known ? (
        <UpdateBalanceDialog
          account={known}
          open={updatingBalance}
          onClose={() => setUpdatingBalance(false)}
          onSaved={setSaid}
        />
      ) : null}
    </>
  );
}

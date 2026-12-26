import { ArrowDownLeft, ArrowUpRight, Scale, TrendingUp } from "lucide-react";
import type { ReactNode } from "react";
import { groupAccountsByType, presentBalance } from "../shared/domain.js";
import type { Summary } from "./api.js";
import { EmptyState, formatCount, MetricTile } from "./components.js";
import { LongFigure } from "./LongFigure.js";
import {
  formatDate,
  formatMoney,
  isNegativeMoney,
  largestMoney,
  moneyRatioPercent,
  sumMoney,
} from "./money.js";
import { CategoryFigureLink } from "./CategoryFigureLink.js";
import { Link } from "./router.js";

/** How many categories the spending panel draws before it counts the rest. */
const SPENDING_SHOWN = 7;

/**
 * One currency of the Overview: its totals, its accounts and what it was spent
 * on.
 *
 * Apart from the page because the example ledger draws it too, from a recording
 * rather than from anybody's books. `links` is what tells them apart: an
 * account in the example has no page to open.
 */
export function CurrencyOverview({
  currency,
  asOf,
  links = false,
  search = "",
  noSpendingWays = "",
  children,
}: {
  currency: Summary["currencies"][number];
  asOf: string | null | undefined;
  links?: boolean;
  /** The date range, which travels with every link so the next page opens on it. */
  search?: string;
  /** How else to see some spending where there is none to show. */
  noSpendingWays?: string;
  /** Whatever else the page says about this currency. */
  children?: ReactNode;
}) {
  // Uncategorized arrives last from the server and stays last here, but it is
  // kept rather than cut: it is the one row that says there is filing left to
  // do, and losing it at rank eight would hide that.
  const filed = currency.spendingByCategory.filter((item) => item.categoryId !== null);
  const spending = [
    ...filed.slice(0, SPENDING_SHOWN),
    ...currency.spendingByCategory.filter((item) => item.categoryId === null),
  ];
  // Said rather than cut in silence, and with what they come to: a list that
  // stopped at seven was a list that did not add up to the expenses above it,
  // with nothing on it to say so.
  const rest = filed.slice(SPENDING_SHOWN);
  const restWords = `${formatCount(rest.length)} more ${rest.length === 1 ? "category" : "categories"}`;
  // The largest row on show rather than the first. With uncategorized moved off
  // the top the first row is no longer necessarily the biggest, and a ratio
  // over one is clamped to a full bar, which would draw two different amounts
  // the same width.
  const widest = largestMoney(spending.map(({ amount }) => amount)) ?? "1";
  return (
    <section className="currency-section">
      <div className="currency-heading">
        <div>
          <span className="currency-code">{currency.currency}</span>
          <h2>{formatMoney(currency.balance, currency.currency)} total</h2>
        </div>
        <span className="subtle">
          {formatCount(currency.accounts.length)} account
          {currency.accounts.length === 1 ? "" : "s"}
        </span>
      </div>
      <div className="metric-grid">
        <MetricTile
          emphasis
          icon={Scale}
          label="Balance"
          figure={formatMoney(currency.balance, currency.currency)}
          // Below zero is the one state of this figure worth a warning, as the
          // net beside it already says.
          negative={isNegativeMoney(currency.balance)}
        />
        {/* What the income and expenses report calls the same three figures.
            They were "Deposits" and "Withdrawals", which is what the register
            calls its rows, and the two did not agree: a refund is a deposit
            there and money off the expenses here. And "Net cash flow" was not
            the cash flow report's net, which counts the accounts you can spend
            from and nothing else. */}
        <MetricTile
          icon={ArrowDownLeft}
          tone="positive"
          label="Income"
          figure={formatMoney(currency.deposits, currency.currency)}
          note="Refunds not counted"
        />
        <MetricTile
          icon={ArrowUpRight}
          tone="negative"
          label="Expenses"
          figure={formatMoney(currency.withdrawals, currency.currency)}
          note="After refunds"
        />
        <MetricTile
          icon={TrendingUp}
          label="Net"
          note="Income less expenses"
          figure={formatMoney(currency.netCashFlow, currency.currency)}
          negative={isNegativeMoney(currency.netCashFlow)}
        />
      </div>
      <div className="dashboard-detail-grid">
        <article className="panel">
          <header className="panel-header">
            <h3>Accounts</h3>
            {/* Through formatDate like every date below it: raw ISO above
                formatted tables read as two different days. */}
            <span>As of {formatDate(asOf ?? "") || "today"}</span>
          </header>
          {/* Named, so the distance between two groups is the list's decision
              rather than a `+` margin on whichever group happens to be second
              (7.4). */}
          <div className="account-mini-list">
            {groupAccountsByType(currency.accounts).map((group) => (
              <div className="account-mini-group" key={group.type}>
                <h4 className="account-mini-heading">{group.label}</h4>
                {group.accounts.map((account) => {
                  // As the account's own page puts it. A debt is not a warning
                  // because it is one: the red is for money that should be
                  // there and is not, which is what an overdraft is.
                  const shown = presentBalance(account.type, account.balance);
                  const row = (
                    <>
                      <strong>
                        {account.name}
                        {account.archivedAt ? <span className="row-note"> (archived)</span> : null}
                      </strong>
                      <span className={isNegativeMoney(shown.amount) ? "money-negative" : ""}>
                        {shown.label === "Balance" ? null : (
                          <span className="row-note">{shown.label} </span>
                        )}
                        <LongFigure>{formatMoney(shown.amount, currency.currency)}</LongFigure>
                      </span>
                    </>
                  );
                  // The whole row, not just the name: the balance is what
                  // somebody is looking at when they decide to open an account.
                  return links ? (
                    <Link
                      key={account.id}
                      className="account-mini-row"
                      to={{ pathname: `/accounts/${account.id}`, search }}
                    >
                      {row}
                    </Link>
                  ) : (
                    <div key={account.id} className="account-mini-row">
                      {row}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </article>
        <article className="panel">
          <header className="panel-header">
            <h3>Spending by category</h3>
            <span>Transfers excluded</span>
          </header>
          {spending.length ? (
            <div>
              {spending.map((item) => (
                <div key={item.categoryId ?? "uncategorized"} className="spending-row">
                  <div>
                    {links ? (
                      <CategoryFigureLink
                        categoryId={item.categoryId}
                        search={search}
                        side="expense"
                        currency={currency.currency}
                        countsArchived={new URLSearchParams(search).get("archived") === "1"}
                      >
                        {item.category}
                      </CategoryFigureLink>
                    ) : (
                      // Muted as the register and the queue give the same word.
                      <span className={item.categoryId === null ? "subtle" : undefined}>
                        {item.category}
                      </span>
                    )}
                    <strong>{formatMoney(item.amount, currency.currency)}</strong>
                  </div>
                  <div className="progress-track">
                    <span style={{ width: `${moneyRatioPercent(item.amount, widest)}%` }} />
                  </div>
                </div>
              ))}
              {rest.length ? (
                <div className="spending-row">
                  <div>
                    {/* To the report that lists every one of them, over the
                        same days. */}
                    {links ? (
                      <Link to={{ pathname: "/reports/categories", search }}>{restWords}</Link>
                    ) : (
                      <span>{restWords}</span>
                    )}
                    <strong>
                      {formatMoney(sumMoney(rest.map(({ amount }) => amount)), currency.currency)}
                    </strong>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <EmptyState
              compact
              icon={ArrowUpRight}
              title="No spending in this range"
              body={`Withdrawals land here, largest category first, as soon as there are any.${
                noSpendingWays ? ` ${noSpendingWays}` : ""
              }`}
            />
          )}
        </article>
      </div>
      {children}
    </section>
  );
}

import { ArrowDownLeft, ArrowUpRight, Scale, TrendingUp } from "lucide-react";
import type { ReactNode } from "react";
import { groupAccountsByType } from "../shared/domain.js";
import type { Summary } from "./api.js";
import { EmptyState, formatCount, MetricTile } from "./components.js";
import {
  formatDate,
  formatMoney,
  isNegativeMoney,
  largestMoney,
  moneyRatioPercent,
} from "./money.js";
import { Link } from "./router.js";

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
  const spending = [
    ...currency.spendingByCategory.filter((item) => item.categoryId !== null).slice(0, 7),
    ...currency.spendingByCategory.filter((item) => item.categoryId === null),
  ];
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
          // net cash flow beside it already says.
          negative={isNegativeMoney(currency.balance)}
        />
        <MetricTile
          icon={ArrowDownLeft}
          tone="positive"
          label="Deposits"
          figure={formatMoney(currency.deposits, currency.currency)}
        />
        <MetricTile
          icon={ArrowUpRight}
          tone="negative"
          label="Withdrawals"
          figure={formatMoney(currency.withdrawals, currency.currency)}
        />
        <MetricTile
          icon={TrendingUp}
          label="Net cash flow"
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
                  const row = (
                    <>
                      <strong>
                        {account.name}
                        {account.archivedAt ? <span className="row-note"> (archived)</span> : null}
                      </strong>
                      <span className={isNegativeMoney(account.balance) ? "money-negative" : ""}>
                        {formatMoney(account.balance, currency.currency)}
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
                    {/* Linked where there is something to link to. Uncategorized
                        has no id — it is the absence of a category rather than
                        one of them — and a link to /categories/null is a 404. */}
                    {item.categoryId === null ? (
                      // In the muted type the register and the queue give the
                      // same word.
                      <span className="subtle">{item.category}</span>
                    ) : links ? (
                      <Link to={{ pathname: `/categories/${item.categoryId}`, search }}>
                        {item.category}
                      </Link>
                    ) : (
                      <span>{item.category}</span>
                    )}
                    <strong>{formatMoney(item.amount, currency.currency)}</strong>
                  </div>
                  <div className="progress-track">
                    <span style={{ width: `${moneyRatioPercent(item.amount, widest)}%` }} />
                  </div>
                </div>
              ))}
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

import { ArrowDownLeft, ArrowLeft, ArrowLeftRight, ArrowUpRight } from "lucide-react";
import type { TransactionType } from "../../shared/domain.js";
import { Badge, formatCount, Note, PageHeader, TransferCategory } from "../components.js";
import { CurrencyOverview } from "../CurrencyOverview.js";
import { rangeForPreset } from "../date-range.js";
import recorded from "../example-ledger.json";
import { formatDate, formatMoney, formatMonth, movementSign } from "../money.js";
import { Link } from "../router.js";
import { useTimezone, useToday } from "../timezone.js";
import type { Summary } from "../api.js";

type Row = {
  day: number;
  type: TransactionType;
  payee: string;
  description: string | null;
  fromAccount: string | null;
  toAccount: string | null;
  category: string | null;
  parts: number;
  amount: string;
  currency: string;
};

// JSON arrives with every string widened, so what the recorder writes is named
// here once. `tests/integration/example-ledger.integration.test.ts` works the
// file out again and compares.
const example = recorded as {
  currencies: Summary["currencies"];
  transactions: Row[];
  waiting: Row[];
};

const icons = {
  deposit: ArrowDownLeft,
  withdrawal: ArrowUpRight,
  transfer: ArrowLeftRight,
};

function Rows({
  rows,
  month,
  caption,
  waiting = false,
}: {
  rows: readonly Row[];
  /** The `YYYY-MM-` the rows are shown in. */
  month: string;
  caption: string;
  waiting?: boolean;
}) {
  return (
    <div className="table-wrap stacked-rows" tabIndex={0} role="region" aria-label={caption}>
      <table className="data-table">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Payee</th>
            <th scope="col">Account</th>
            <th scope="col">Category</th>
            {waiting ? <th scope="col">Status</th> : null}
            <th scope="col" className="align-right">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const Icon = icons[row.type];
            const { sign, className } = movementSign(row.type);
            return (
              <tr key={index}>
                <td className="nowrap">
                  {formatDate(`${month}${String(row.day).padStart(2, "0")}`)}
                </td>
                <th scope="row">
                  <div className="transaction-cell">
                    <span className={`transaction-icon ${row.type}`}>
                      <Icon size={16} />
                    </span>
                    <div>
                      <strong>{row.payee}</strong>
                      <span>{row.description}</span>
                    </div>
                  </div>
                </th>
                <td>{[row.fromAccount, row.toAccount].filter(Boolean).join(" → ")}</td>
                <td>
                  {row.parts ? (
                    <Badge tone="blue">Split · {formatCount(row.parts)}</Badge>
                  ) : row.category ? (
                    row.category
                  ) : row.type === "transfer" ? (
                    <TransferCategory />
                  ) : (
                    <span className="subtle">Uncategorized</span>
                  )}
                </td>
                {waiting ? (
                  <td>
                    <Badge tone="amber">Waiting</Badge>
                  </td>
                ) : null}
                <td className={`align-right money ${className}`}>
                  {sign}
                  {formatMoney(row.amount, row.currency)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The demo ledger, for somebody deciding whether to put their own money here.
 *
 * Drawn from a recording and never read from a ledger, which is what makes the
 * promise on it true: there is no request on this page, so there is nothing it
 * could add to anybody's books, and nothing to clear out afterward. The figures
 * are the ones this application worked out for that ledger, and a test works
 * them out again.
 */
export default function ExamplePage() {
  const timezone = useTimezone();
  // Named so that a tab left open past midnight moves on with the calendar.
  const today = useToday(timezone);
  const { end } = rangeForPreset("last-month", new Date(`${today}T12:00:00Z`), "UTC");
  const month = end.slice(0, 8);
  return (
    <>
      <Link className="back-link" to="/">
        <ArrowLeft size={16} /> Overview
      </Link>
      <PageHeader
        eyebrow="Getting started"
        title="Example ledger"
        description="One month of a made-up person’s money. Nothing here is yours, nothing here goes into your books, and nothing here can be changed."
      />
      <div className="currency-sections">
        {example.currencies.map((currency) => (
          <CurrencyOverview key={currency.currency} currency={currency} asOf={end} />
        ))}
      </div>
      <section className="panel panel-stack">
        <header className="panel-header">
          <h2>Waiting to be checked</h2>
          <span>{formatMonth(end)}</span>
        </header>
        <Note>
          What a bank file or an agent brings in waits here, and counts toward none of the figures
          above. You look at each one, fix it if it is wrong, and commit it.
        </Note>
        <Rows
          rows={example.waiting}
          month={month}
          caption="Example transactions waiting to be checked"
          waiting
        />
      </section>
      <section className="panel panel-stack">
        <header className="panel-header">
          <h2>Latest transactions</h2>
          <span>{formatMonth(end)}</span>
        </header>
        <Note>
          What has been committed, newest first. A transfer moves money between two accounts, so it
          is neither spending nor income.
        </Note>
        <Rows rows={example.transactions} month={month} caption="Example transactions" />
      </section>
    </>
  );
}

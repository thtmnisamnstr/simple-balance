import { useQuery } from "@tanstack/react-query";
import { Download, Landmark, Printer } from "lucide-react";
import { useState } from "react";
import {
  statementCsv,
  statementFiled,
  statementOrigin,
  statementSums,
} from "../account-statement.js";
import { api, queryString, type AccountStatement } from "../api.js";
import {
  Alert,
  Button,
  DateRangeBar,
  EmptyState,
  Note,
  PageHeader,
  ReadFailures,
  Select,
  Skeleton,
  type AlertKind,
} from "../components.js";
import { balanceInWords, formatDate, formatMoney } from "../money.js";
import {
  Figure,
  ReportTabs,
  stillToCome,
  useReportControls,
  usuallyBelowZero,
} from "../ReportControls.js";
import { saveCsv } from "../report-csv.js";
import { OpenedFilterNotes, SavedFilters, type useOpenedFilter } from "../SavedFilters.js";
import { useEveryAccount } from "../SetFilter.js";

/**
 * One account between two dates, the way a bank writes it: what it held, what
 * came in, what went out, what it held at the end, and each entry between with
 * the balance after it.
 */
export default function AccountStatementPage({
  opened,
}: {
  opened: ReturnType<typeof useOpenedFilter>;
}) {
  const { start, end, accountIds, setAccountIds, current } = useReportControls("account-statement");
  const [notice, setNotice] = useState<{ kind: AlertKind; message: string } | null>(null);
  const accounts = useEveryAccount();
  // A statement is one account's. An address carried over from a report on
  // several names no one of them, so it asks rather than picking the first.
  const accountId = accountIds.length === 1 ? accountIds[0]! : "";
  const query = useQuery({
    queryKey: ["accounts", accountId, "statement", start, end],
    queryFn: () =>
      api<AccountStatement>(
        `/api/v1/accounts/${accountId}/statement?${queryString({ start, end })}`,
      ),
    enabled: accountId !== "",
    staleTime: 0,
    refetchOnMount: "always",
  });
  const data = query.data;
  const ahead = stillToCome(data);
  const why = accountId ? undefined : "Choose an account first.";

  return (
    <>
      <PageHeader
        eyebrow="Reports"
        title="Account statement"
        description="What one account held, what came in and went out, and what it holds after."
        actions={
          <>
            <Button
              variant="secondary"
              disabled={!data}
              disabledReason={why}
              onClick={() =>
                data ? saveCsv(statementCsv(data), `account-statement-${data.asOf}.csv`) : undefined
              }
            >
              <Download size={16} /> Download CSV
            </Button>
            <Button
              variant="secondary"
              disabled={!data}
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
      <ReportTabs view="account-statement" />
      <DateRangeBar />
      <div className="option-bar" role="group" aria-label="Statement options">
        <div className="option-bar-title">
          <Landmark size={17} />
          <span>Account</span>
        </div>
        <Select
          aria-label="Account on the statement"
          value={accountId}
          onChange={(event) => setAccountIds(event.target.value ? [event.target.value] : [])}
        >
          <option value="">Choose an account</option>
          {accounts.listed.map((account) => (
            <option key={account.id} value={account.id}>
              {account.archivedAt ? `${account.name} (archived)` : account.name}
            </option>
          ))}
        </Select>
        <SavedFilters page="reports" opened={opened} current={current} notify={setNotice} />
      </div>

      <ReadFailures
        reads={[
          ["statement", query.error],
          ["accounts", accounts.error],
        ]}
      />

      {!accountId ? (
        <EmptyState
          level={2}
          icon={Landmark}
          title="Choose an account"
          body="A statement is about one account. Pick it above, and the days it covers in the bar over that."
        />
      ) : query.error ? null : !data ? (
        <Skeleton height={320} label="Loading the statement…" />
      ) : (
        <section className="panel print-alone">
          <div className="panel-header">
            <h2>
              {data.accountName}
              {data.archivedAt ? <span className="row-note"> (archived)</span> : null}
            </h2>
            {/* Its own days in words, because the bars above stay on the
                screen when this is printed. */}
            <span>
              {ahead
                ? `From ${formatDate(data.range.start!)}`
                : `${data.range.start ? `${formatDate(data.range.start)} to ` : "Up to "}${formatDate(data.asOf)}`}
              , in {data.currency}
            </span>
          </div>
          <dl className="statement-sums">
            {statementSums(data).map((sum) => (
              <div key={sum.label}>
                <dt>{sum.label}</dt>
                <dd>
                  {sum.balance
                    ? balanceInWords(data.type, sum.amount, data.currency)
                    : formatMoney(sum.amount, data.currency)}
                </dd>
              </div>
            ))}
          </dl>
          {data.entries.length ? (
            <div
              className="table-wrap stacked-rows"
              tabIndex={0}
              role="region"
              aria-label={`Entries on ${data.accountName}`}
            >
              <table className="data-table statement-table">
                <caption className="sr-only">
                  Entries on {data.accountName}, oldest first, with the balance after each
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Payee</th>
                    <th scope="col">Date</th>
                    <th scope="col">Category or account</th>
                    <th scope="col" className="align-right">
                      Amount
                    </th>
                    <th scope="col" className="align-right">
                      Balance
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.entries.map((entry) => (
                    <tr key={`${entry.transactionId ?? entry.origin}:${entry.date}`}>
                      <th scope="row">
                        {statementOrigin(entry) ?? entry.payee}
                        {entry.description ? (
                          <span className="row-note"> {entry.description}</span>
                        ) : null}
                      </th>
                      <td className="nowrap">{formatDate(entry.date)}</td>
                      <td>
                        {statementFiled(entry) ??
                          (entry.origin === "transaction" ? (
                            <span className="subtle">Uncategorized</span>
                          ) : (
                            "—"
                          ))}
                      </td>
                      <Figure value={entry.amount} currency={data.currency} leads />
                      <Figure
                        value={entry.balance}
                        currency={data.currency}
                        expected={usuallyBelowZero(data.type)}
                        named="Balance"
                      />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Note>
              {ahead
                ? `${ahead.title}. ${ahead.body}`
                : "Nothing moved on this account between these dates."}
            </Note>
          )}
        </section>
      )}
    </>
  );
}

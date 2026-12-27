import { useQuery } from "@tanstack/react-query";
import type { FlowReportName } from "../shared/domain.js";
import { api, queryString, type ReportEntries } from "./api.js";
import { Alert, Modal, Skeleton } from "./components.js";
import { formatDate, formatMoney, sumMoney } from "./money.js";
import { Figure } from "./ReportControls.js";
import { betweenPages, Link, useLocation } from "./router.js";

/** What a report was asked, which is what the entries behind it are asked by. */
type Asked = {
  start: string;
  end: string;
  accountIds: string | undefined;
  tagIds: string | undefined;
  includeArchived: string | undefined;
};

export type EntriesOf = { row: string; label: string; currency: string; total: string };

/** The entries behind one figure, or behind every figure when `of` is null. */
export function useReportEntries(
  report: FlowReportName,
  asked: Asked,
  of: EntriesOf | null,
  enabled: boolean,
) {
  const query = { ...asked, row: of?.row, currency: of?.currency };
  return useQuery({
    queryKey: ["report", report, "entries", query],
    queryFn: () => api<ReportEntries>(`/api/v1/reports/${report}/entries?${queryString(query)}`),
    enabled,
    // For the report's own reason: nothing that edits an entry knows to
    // invalidate this, and a list that disagrees with its figure is worse than
    // no list.
    staleTime: 0,
    refetchOnMount: "always",
  });
}

/**
 * The entries behind one figure, in a dialog over the report it is on.
 *
 * Over it and not under its row, so the table and the file downloaded from it
 * go on holding the same rows.
 */
export function EntriesDialog({
  report,
  asked,
  of,
  onClose,
}: {
  report: FlowReportName;
  asked: Asked;
  of: EntriesOf | null;
  onClose: () => void;
}) {
  const location = useLocation();
  const entries = useReportEntries(report, asked, of, of !== null);
  return (
    <Modal
      open={of !== null}
      // The row it was opened from, so each entry's own `rowLabel` would say
      // the same words down a whole column.
      title={of ? `Entries behind ${of.label}` : "Entries"}
      description={
        of
          ? `They add up to ${formatMoney(of.total, of.currency)}, the figure on the report.`
          : undefined
      }
      onClose={onClose}
    >
      {of === null ? null : entries.error ? (
        <Alert>{entries.error.message}</Alert>
      ) : !entries.data ? (
        <Skeleton height={180} label="Loading the entries…" />
      ) : (
        <div
          className="table-wrap stacked-rows"
          tabIndex={0}
          role="region"
          aria-label={`Entries behind ${of.label}`}
        >
          <table className="data-table entries-table">
            <caption className="sr-only">Entries behind {of.label}, oldest first</caption>
            <thead>
              <tr>
                <th scope="col">Payee</th>
                <th scope="col">Date</th>
                <th scope="col">Account</th>
                <th scope="col" className="align-right">
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.data.entries.map((entry) => (
                <tr key={`${entry.transactionId}:${entry.legId}:${entry.date}`}>
                  <th scope="row">
                    {entry.payee}
                    {entry.description ? (
                      <span className="row-note"> {entry.description}</span>
                    ) : null}
                  </th>
                  <td className="nowrap">{formatDate(entry.date)}</td>
                  <td>
                    <Link
                      className="report-row-link"
                      to={{
                        pathname: `/accounts/${entry.accountId}`,
                        search: betweenPages(location.search),
                      }}
                    >
                      {entry.accountName}
                    </Link>
                  </td>
                  <Figure value={entry.amount} currency={entry.currency} leads />
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" colSpan={3}>
                  Total
                </th>
                <Figure
                  value={sumMoney(entries.data.entries.map((entry) => entry.amount))}
                  currency={of.currency}
                  strong
                />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Modal>
  );
}

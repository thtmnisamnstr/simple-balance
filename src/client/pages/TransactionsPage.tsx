import { PageHeader, Skeleton } from "../components.js";
import { ReadAs } from "../router.js";
import { useOpenedFilter } from "../SavedFilters.js";
import { TransactionBrowser } from "../TransactionBrowser.js";

export default function TransactionsPage() {
  const opened = useOpenedFilter("transactions");
  if (opened.pending) {
    return (
      <>
        <PageHeader title="Transactions" description="Opening a saved filter." />
        <Skeleton height={220} label="Loading the filter…" />
      </>
    );
  }
  // The header comes from the browser rather than from here, because the two
  // buttons that belong in it are built from filter state the browser owns.
  return (
    <ReadAs search={opened.search}>
      <TransactionBrowser
        heading={{
          kind: "page",
          eyebrow: "Ledger",
          title: "Transactions",
          description: "Deposits, withdrawals, and transfers.",
        }}
        opened={opened}
      />
    </ReadAs>
  );
}

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { api, type Page, type TagSummary } from "../api.js";
import { Alert, DateRangeBar, PageHeader, Skeleton } from "../components.js";
import { Link, useLocation, useParams } from "../router.js";
import { TransactionBrowser } from "../TransactionBrowser.js";

export default function TagDetailPage() {
  const { tagId = "" } = useParams();
  const location = useLocation();
  const summaries = useQuery({
    queryKey: ["tags", "summaries"],
    queryFn: () => api<Page<TagSummary>>("/api/v1/tags/summaries"),
  });
  const tag = summaries.data?.items.find((one) => one.id === tagId);

  const header = (
    <>
      <Link className="back-link" to={{ pathname: "/tags", search: location.search }}>
        <ArrowLeft size={16} /> All tags
      </Link>
      <PageHeader
        eyebrow={tag ? "Tag" : undefined}
        title={tag?.name ?? "Tag"}
        description="Transactions that have this tag, on the whole entry or on part of a split."
      />
    </>
  );

  if (!tag)
    return (
      <>
        {header}
        {summaries.isPending ? (
          <Skeleton height={320} label="Loading tag…" />
        ) : (
          <Alert>{summaries.error?.message ?? "Tag not found."}</Alert>
        )}
      </>
    );

  return (
    <>
      {header}
      <DateRangeBar />
      <section className="account-transactions">
        <TransactionBrowser
          heading={{
            kind: "section",
            title: "Transactions",
            description: "Filter, search, export, or add activity with this tag.",
          }}
          includeStaged
          fixedTagId={tag.id}
          showDateRange={false}
        />
      </section>
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { api, type Page, type TagSummary } from "../api.js";
import { DateRangeBar, PageHeader } from "../components.js";
import { recordFailure } from "../record-address.js";
import { betweenPages, Link, useLocation, useParams } from "../router.js";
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
      <Link className="back-link" to={{ pathname: "/tags", search: betweenPages(location.search) }}>
        <ArrowLeft size={16} /> All tags
      </Link>
      <PageHeader
        eyebrow={tag ? "Tag" : undefined}
        title={tag?.name ?? "Tag"}
        description="Transactions that have this tag, on the whole entry or on part of a split."
      />
    </>
  );

  const list = { to: "/tags", label: "Tags" };
  const failure = tag
    ? null
    : recordFailure({
        // Every tag is in what was read, so one that is not there is not here.
        id: summaries.data ? "" : tagId,
        error: summaries.error,
        what: "tag",
        list,
      });
  if (failure)
    return (
      <>
        {header}
        {failure}
      </>
    );

  return (
    <>
      {header}
      <DateRangeBar />
      {/* Before the tag has arrived as well as after, as on an account's page:
          its list needs only the id in the address. */}
      <section className="account-transactions">
        <TransactionBrowser
          heading={{
            kind: "section",
            title: "Transactions",
            description: "Filter, search, export, or add activity with this tag.",
          }}
          includeStaged
          fixedTagId={tagId}
          allowCreate={Boolean(tag)}
          showDateRange={false}
        />
      </section>
    </>
  );
}

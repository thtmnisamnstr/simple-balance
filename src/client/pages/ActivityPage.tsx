import { History } from "lucide-react";
import { ActivityList } from "../ActivityList.js";
import { EmptyState, PageHeader } from "../components.js";

export default function ActivityPage() {
  return (
    <>
      <PageHeader
        eyebrow="Security"
        title="Activity history"
        description="Changes made here, by agents and by programs, kept in order and never rewritten. Newest first, a hundred at a time."
      />
      <ActivityList
        empty={
          <EmptyState
            level={2}
            icon={History}
            title="No activity yet"
            body="Every change to your books is listed here as it is made, by you, by an import or by an agent, so a figure that looks wrong can be traced. Adding an account is the first."
            guide="balance-your-checking-account"
          />
        }
      />
    </>
  );
}

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useRef, type ReactNode } from "react";
import { Bot, CalendarClock, History, Monitor, Terminal } from "lucide-react";
import { budgetPeriodUnits, type ActorSource, type BudgetPeriodUnit } from "../shared/domain.js";
import { listed } from "../shared/names.js";
import { CALENDAR_MONTHS, type MonthStarts } from "../shared/periods.js";
import { agentPath } from "./agent-access.js";
import {
  api,
  queryString,
  type Account,
  type AuditEvent,
  type Category,
  type CategoryGroup,
  type Page,
} from "./api.js";
import { periodInSentence, startInSentence } from "./budget-display.js";
import { Badge, Button, formatCount, Skeleton, ReadFailures } from "./components.js";
import { formatTimestamp, roundedMoney } from "./money.js";
import { useMonthStarts } from "./month-starts.js";
import { Link } from "./router.js";
import { useTimezone } from "./timezone.js";

/**
 * Switched on the value rather than tested against one, so a source this build
 * does not know about is not silently drawn as a person at a screen. The log is
 * the record of who did what, and a wrong attribution in it is worse than an
 * unstyled one.
 */
function actorPresentation(source: ActorSource | string) {
  if (source === "mcp") return { Icon: Bot, tone: "blue" as const, label: "Agent" };
  if (source === "http") return { Icon: Terminal, tone: "blue" as const, label: "Program" };
  if (source === "schedule") {
    return { Icon: CalendarClock, tone: "amber" as const, label: "Scheduled" };
  }
  if (source === "web") {
    return { Icon: Monitor, tone: "neutral" as const, label: "Web" };
  }
  return { Icon: History, tone: "neutral" as const, label: source };
}

/**
 * What each stored operation did, in words, as the end of a sentence.
 *
 * The stored operation is history and stays exactly as it was written — the
 * MCP returns it, and a log that rewrote its own entries would not be one — so
 * the words are made here, on the way to the screen. Splitting the identifier
 * into words was the old answer and it read as code: "create from stage
 * transaction", "payee merge transaction". An operation this table does not
 * know still falls back to that, so a newer server never shows a blank line.
 */
const operationWords: Record<string, string> = {
  create: "created",
  update: "edited",
  delete: "deleted",
  restore: "restored",
  repair: "put right: an older version of the server had recorded part of it in the wrong place",
  archive: "archived",
  unarchive: "restored from the archive",
  revoke: "disconnected",
  merge: "merged",
  merge_into: "merged into another",
  category_merge: "moved to another category by a merge",
  payee_merge: "moved to another payee by a merge",
  tag_merge: "given another tag by a merge",
  tag_rename: "kept up with a renamed tag",
  tag_delete: "left without a tag that was deleted",
  bulk_edit: "edited with others at once",
  bulk_update: "edited with others at once",
  bulk_delete: "deleted with others at once",
  create_from_csv: "imported from a CSV file",
  update_from_csv: "changed by a CSV import",
  create_from_statement: "imported from a bank file",
  update_from_statement: "changed by a bank file import",
  create_from_ledger_file: "brought in from a Simple Balance file",
  // A transaction that was deleted where the file came from, written and then
  // deleted again by the move. Said as such, so the history does not claim the
  // person deleted something on the day they moved their ledger.
  delete_from_ledger_file: "brought in deleted from a Simple Balance file",
  create_from_transaction: "created by a transaction that named it",
  update_from_transaction: "changed by a transaction that named it",
  create_from_recurrence: "proposed by a recurring transaction",
  create_from_stage: "committed from the staged queue",
  commit: "committed",
  discard: "discarded",
  finish: "finished",
  reopen: "reopened",
  set_balance: "recorded by setting a balance",
  align: "brought back into line",
  join: "joined to another as one transfer",
  unjoin: "taken back out of a transfer",
  decline_transfer: "marked as not half of a transfer",
  moveOnMerge: "moved by a category merge",
  // The two halves of changing a budget from one month on: the one that was
  // there stops, and the one with the new amount goes on from it.
  endForChange: "ended where a change to it starts",
  changeFrom: "changed from one period on",
  undo: "taken back",
  activate: "marked in use",
  // The other half of the one-time choice of accounts in use: the ones left
  // unchecked while a plan's limit was in force. Frozen is what the person was
  // shown and what the guide calls it; the stored column says only "not
  // active", and the bare verb ended the line as code.
  freeze: "frozen by the choice of accounts in use",
};

/** What each kind of record is called on screen, which is not always its table. */
const entityWords: Record<string, string> = {
  account: "account",
  budget_entry: "budget entry",
  budget_move: "budget move",
  budget_plan: "budget plan",
  category: "category",
  category_group: "category group",
  change_proposal: "proposed change",
  connected_app: "agent connection",
  import_batch: "import",
  payee: "payee",
  reconciliation: "reconciliation",
  recurrence: "recurring transaction",
  saved_filter: "saved filter",
  staged_transaction: "staged row",
  tag: "tag",
  transaction: "transaction",
  transaction_template: "template",
  user_preferences: "preferences",
};

/**
 * The record's own name, read out of what the entry recorded about it.
 *
 * "Edited transaction" said what kind of thing changed and not which one, on a
 * page whose whole job is telling somebody what happened to their books. The
 * snapshot is the record as it was stored, so this is its name as written, and
 * a record deleted since still has one.
 */
function recordName(snapshot: unknown, names?: ReadonlyMap<string, string>): string | null {
  if (!snapshot || typeof snapshot !== "object") return null;
  const record = snapshot as Record<string, unknown>;
  const draft =
    record.draft && typeof record.draft === "object"
      ? (record.draft as Record<string, unknown>)
      : {};
  // A budget has no name of its own: it is the category or the group it is for.
  // Nor has a reconciliation, which is of an account.
  const target = [record.categoryId, record.groupId, record.accountId].find(
    (id) => typeof id === "string",
  );
  const name = [
    record.name,
    record.payee,
    draft.payee,
    record.fileName,
    record.clientName,
    names?.get(String(target)),
  ].find((value): value is string => typeof value === "string" && value.trim() !== "");
  return name ? shortened(name) : null;
}

const shortened = (name: string) => {
  const trimmed = name.trim();
  return trimmed.length > 80 ? `${trimmed.slice(0, 79)}…` : trimmed;
};

/** Which spellings a payee merge joined, and what they became. */
function payeeMerge({ before, after }: Partial<Pick<AuditEvent, "before" | "after">>) {
  const sources = (before as { sourcePayees?: unknown } | null | undefined)?.sourcePayees;
  const target = (after as { targetPayee?: unknown } | null | undefined)?.targetPayee;
  if (!Array.isArray(sources) || !sources.length || typeof target !== "string") return null;
  const named = sources.slice(0, 3).map((source) => `“${shortened(String(source))}”`);
  const more = sources.length - named.length;
  return `${sources.length === 1 ? "payee" : "payees"} ${listed(
    more ? [...named, `${formatCount(more)} more`] : named,
  )} merged into “${shortened(target)}”`;
}

/** The period a budget's snapshot names, as a sentence says it. */
function periodOfSnapshot(
  unit: unknown,
  key: unknown,
  say: (unit: BudgetPeriodUnit, key: string) => string,
): string | null {
  const known = budgetPeriodUnits.find((one) => one === unit);
  return known && typeof key === "string" ? say(known, key) : null;
}

/** How much went from which budget to which, and for when. */
function budgetMove(
  { operation, after }: Pick<AuditEvent, "operation" | "after">,
  monthStarts: MonthStarts,
) {
  const move = after as {
    amount?: unknown;
    currency?: unknown;
    periodUnit?: unknown;
    periodStart?: unknown;
    from?: { name?: unknown };
    to?: { name?: unknown };
  } | null;
  const when = periodOfSnapshot(move?.periodUnit, move?.periodStart, (unit, key) =>
    periodInSentence(monthStarts, unit, key),
  );
  if (!move || !when || typeof move.amount !== "string" || !move.from || !move.to) return null;
  const amount = roundedMoney(move.amount, String(move.currency));
  const [from, to] = [move.from, move.to].map(({ name }) => `“${shortened(String(name))}”`);
  return operation === "budgetMove.undo"
    ? `${amount} moved back from the ${to} budget to the ${from} budget for ${when}`
    : `${amount} moved from the ${from} budget to the ${to} budget for ${when}`;
}

/** Which period a budget's change starts in, which is the whole of what sets it apart. */
function changedFrom(
  { operation, after }: Pick<AuditEvent, "operation" | "after">,
  monthStarts: MonthStarts,
) {
  if (operation !== "budgetPlan.changeFrom") return null;
  const plan = after as { periodUnit?: unknown; activeFrom?: unknown } | null;
  const when = periodOfSnapshot(plan?.periodUnit, plan?.activeFrom, (unit, key) =>
    startInSentence(monthStarts, unit, key),
  );
  return when && `changed from ${when} on`;
}

/**
 * An audit event as the line somebody reads: "transaction “Grocer” edited".
 *
 * Built lowercase on purpose: the stylesheet uppercases the first letter and
 * nothing else, so the record's name keeps the spelling it was given. The
 * entity prefix a dotted operation carries (`budgetPlan.create`) only names
 * the kind the line already starts with, so it is dropped.
 *
 * Exported for `tests/activity-sentence.test.ts`.
 */
export function activitySentence(
  event: Pick<AuditEvent, "operation" | "entityType"> &
    Partial<Pick<AuditEvent, "before" | "after">>,
  /** What each category, group and account is called, by id, for a line about one of them. */
  names?: ReadonlyMap<string, string>,
  /** The days months start on where this is read, for the ones a budget names. */
  monthStarts: MonthStarts = CALENDAR_MONTHS,
) {
  const merged =
    event.entityType === "payee" && event.operation === "merge" ? payeeMerge(event) : null;
  if (merged) return merged;
  const { operation: written, after = null } = event;
  const moved =
    event.entityType === "budget_move"
      ? budgetMove({ operation: written, after }, monthStarts)
      : null;
  if (moved) return moved;
  const operation = event.operation.slice(event.operation.lastIndexOf(".") + 1);
  const verb =
    changedFrom({ operation: written, after }, monthStarts) ??
    operationWords[operation] ??
    operation
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replaceAll("_", " ")
      .toLowerCase();
  const noun = entityWords[event.entityType] ?? event.entityType.replaceAll("_", " ");
  const name = recordName(event.after, names) ?? recordName(event.before, names);
  return `${noun}${name ? ` “${name}”` : ""} ${verb}`;
}

/**
 * A hundred at a time, and every one of them reachable.
 *
 * The page fetched the latest hundred once and said so, while
 * `list_audit_events` took a cursor and could walk the whole history: an agent
 * could read further back into somebody's own record than they could. The
 * route always returned `nextCursor`, so this is the same walk the tool makes.
 */
const ACTIVITY_PAGE_SIZE = 100;

/**
 * What was done, newest first: to the whole ledger, by one agent, or to one
 * transaction, whose history a dialog already frames.
 */
export function ActivityList({
  clientId,
  transactionId,
  empty,
}: {
  clientId?: string;
  transactionId?: string;
  empty: ReactNode;
}) {
  const timezone = useTimezone();
  const monthStarts = useMonthStarts();
  const events = useInfiniteQuery({
    queryKey: ["audit-events", { clientId, transactionId }],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const page = await api<Page<AuditEvent>>(
        `/api/v1/audit-events?${queryString({
          limit: String(ACTIVITY_PAGE_SIZE),
          cursor: pageParam,
          clientId,
          transactionId,
        })}`,
        { signal },
      );
      // A 0.2.2 server still running while this release rolls out reads neither
      // filter, and answers with everything: one agent's page would say it did
      // all of it. That one names nobody, which is how it is told apart.
      const [first] = page.items;
      if ((clientId || transactionId) && first && first.clientName === undefined) {
        throw new Error("The server is being updated. Try again in a minute.");
      }
      return page;
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    // Every write in the app adds a line here, so what is cached is out of date
    // as soon as anything is done, whichever page did it.
    staleTime: 0,
  });
  const items = events.data?.pages.flatMap((page) => page.items) ?? [];
  // A budget's entry holds the id of what it is for, so its name is looked up,
  // and only where a budget is on the list. One deleted since keeps the line it
  // had without it.
  const aboutBudgets = items.some((event) => event.entityType.startsWith("budget_"));
  const categories = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
    enabled: aboutBudgets,
  });
  const groups = useQuery({
    queryKey: ["category-groups"],
    queryFn: () => api<CategoryGroup[]>("/api/v1/category-groups"),
    enabled: aboutBudgets,
  });
  const accounts = useQuery({
    queryKey: ["accounts", "including-archived"],
    queryFn: () => api<Account[]>("/api/v1/accounts?includeArchived=true"),
    enabled: items.some((event) => event.entityType === "reconciliation"),
  });
  const names = new Map(
    [...(categories.data ?? []), ...(groups.data ?? []), ...(accounts.data ?? [])].map(
      ({ id, name }) => [id, name] as const,
    ),
  );
  // Where the rows a "Show older" press brings in begin. When that press was
  // the last one there is, the button goes with them and focus would fall to
  // `<body>` (`web.md` 13.3), so it lands on the first of them instead: where
  // reading carries on, and where the next Tab starts from. While there is
  // more, the button stays and keeps focus, and nothing moves.
  const arriving = useRef<number | null>(null);
  const hasOlder = events.hasNextPage;
  if (events.isPending) return <Skeleton height={120} label="Loading activity…" />;
  if (events.error && !items.length) return <ReadFailures reads={[["activity", events.error]]} />;
  if (!items.length) return empty;
  return (
    <>
      <ReadFailures reads={[["activity", events.error]]} />
      <div className={transactionId ? "activity-list" : "panel activity-list"}>
        {items.map((event, index) => {
          const { Icon, tone, label } = actorPresentation(event.actorSource);
          return (
            <div
              className="activity-row"
              key={event.id}
              tabIndex={-1}
              ref={(row) => {
                if (!row || index !== arriving.current) return;
                arriving.current = null;
                if (!hasOlder) row.focus();
              }}
            >
              <span className={`activity-icon ${event.actorSource}`}>
                <Icon size={17} />
              </span>
              <div>
                <strong>{activitySentence(event, names, monthStarts)}</strong>
                <small>
                  {/* In the account's stored timezone, not the browser's:
                    an audit trail read while traveling must agree with
                    the dates on the entries it audits. */}
                  {formatTimestamp(event.createdAt, timezone)}
                  {/* Which agent, by the name it goes by. Left off its own page,
                    where every line would repeat the title. */}
                  {event.clientId && !clientId ? (
                    <>
                      {" · "}
                      <Link to={agentPath(event.clientId)}>
                        {/* An agent chose this name, and one written right to
                            left would carry the date beside it along. */}
                        <bdi>{event.clientName ?? "An unnamed agent"}</bdi>
                      </Link>
                    </>
                  ) : null}
                </small>
              </div>
              <Badge tone={tone}>{label}</Badge>
            </div>
          );
        })}
        {/* At the list's foot, where a numbered list keeps its pages: the
          same bar, so the two ways of reaching further back look like one
          thing. */}
        {hasOlder ? (
          <div className="pagination">
            <Button
              variant="ghost"
              loading={events.isFetchingNextPage}
              onClick={() => {
                arriving.current = items.length;
                void events.fetchNextPage();
              }}
            >
              Show older activity
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ClipboardList, History } from "lucide-react";
import type { ProposalSummary } from "../../shared/domain.js";
import { ActivityList } from "../ActivityList.js";
import { accessLabel, identityAccess } from "../agent-access.js";
import {
  api,
  queryString,
  type Account,
  type AuditEvent,
  type ConnectedApp,
  type Page,
  type PaginatedPage,
  type StagedTransaction,
} from "../api.js";
import { Alert, Button, EmptyState, formatCount, PageHeader, Skeleton } from "../components.js";
import { useConnectedApps, useRevokeAgent } from "../ConnectedAgents.js";
import { formatDate, formatTimestamp, movementSign, signedMoney } from "../money.js";
import { proposalHeadline } from "../ProposedChanges.js";
import { Link, useParams } from "../router.js";
import { stagedString, summarizeStagedDraft } from "../staged-draft.js";
import { useTimezone } from "../timezone.js";

/** Enough to recognize what is waiting. The rest is one press away, where it is decided. */
const WAITING_SHOWN = 5;

/**
 * One agent: what it may do, what it is waiting on somebody for, what it did,
 * and the button that ends its access.
 *
 * It answers for one that has been disconnected as well, because what an agent
 * did is most worth reading once somebody has reason to stop it. Its name comes
 * from its history then, and there is nothing left to revoke.
 */
export default function AgentPage() {
  const { clientId = "" } = useParams();
  const timezone = useTimezone();
  const apps = useConnectedApps();
  const revoke = useRevokeAgent();
  const app = apps.data?.find((each) => each.clientId === clientId);
  const gone = apps.isSuccess && !app;
  const last = useQuery({
    queryKey: ["audit-events", { clientId }, "last"],
    queryFn: () =>
      api<Page<AuditEvent>>(`/api/v1/audit-events?${queryString({ clientId, limit: "1" })}`),
    enabled: gone,
  });
  const name = app?.name ?? last.data?.items[0]?.clientName ?? undefined;
  return (
    <>
      <Link className="back-link" to="/settings">
        <ArrowLeft size={16} /> All connected agents
      </Link>
      <PageHeader
        eyebrow={name ? "Connected agent" : undefined}
        title={name ?? "Connected agent"}
        description={
          app
            ? [
                `${accessLabel(app.scopes)}.`,
                identityAccess(app.scopes),
                app.authorizedAt ? `Approved ${formatTimestamp(app.authorizedAt, timezone)}.` : "",
                signedIn(app, timezone),
              ]
                .filter(Boolean)
                .join(" ")
            : gone
              ? "It has no access to this ledger."
              : undefined
        }
        actions={
          app ? (
            <Button
              variant="danger"
              loading={revoke.isRevoking(app.clientId)}
              onClick={() => revoke.ask(app)}
            >
              Revoke access
            </Button>
          ) : null
        }
      />
      {revoke.outcome}
      {apps.error ? <Alert>{apps.error.message}</Alert> : null}
      <Waiting clientId={clientId} />
      <section className="agent-section">
        <div className="section-title">
          <div>
            <h2>What it did</h2>
            <p>Every change it made or asked for, newest first.</p>
          </div>
        </div>
        <ActivityList
          clientId={clientId}
          empty={
            <EmptyState
              compact
              icon={History}
              title="Nothing yet"
              body="An agent that only reads your books leaves nothing here. Every change it makes or proposes is listed as it happens."
            />
          }
        />
      </section>
      {revoke.dialog}
    </>
  );
}

/** How long it stays signed in, which only one that may renew can put off. */
function signedIn({ hasLiveAccess, expiresAt, scopes }: ConnectedApp, timezone: string) {
  if (!hasLiveAccess || !expiresAt) return "It has to sign in again before it can do anything.";
  const until = `Signed in until ${formatTimestamp(expiresAt, timezone)}`;
  return scopes.includes("offline_access")
    ? `${until}, and longer each time it is used.`
    : `${until}, and then it has to ask you again.`;
}

/** A row as the queue draws it, on one line, less what only deciding it needs. */
function StagedRow({ stage, accounts }: { stage: StagedTransaction; accounts?: Account[] }) {
  const { type, account, amount, currency } = summarizeStagedDraft(stage.draft, accounts ?? []);
  const { sign, className } = movementSign(type ?? undefined);
  const date = stagedString(stage.draft.date);
  return (
    <div className="record-row">
      <div className="record-name">
        <span>
          <strong>{stagedString(stage.draft.payee).trim() || "Incomplete row"}</strong>
          <small>
            {[date ? formatDate(date) : null, accounts ? account : null]
              .filter(Boolean)
              .join(" · ")}
          </small>
        </span>
      </div>
      {amount ? (
        <span className={`money ${className}`}>{signedMoney(sign, amount, currency)}</span>
      ) : (
        <span className="subtle">No amount yet</span>
      )}
    </div>
  );
}

function Waiting({ clientId }: { clientId: string }) {
  const staged = useQuery({
    queryKey: ["staged", "agent", clientId],
    queryFn: () =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({ clientId, limit: String(WAITING_SHOWN) })}`,
      ),
  });
  const proposals = useQuery({
    queryKey: ["proposals"],
    queryFn: () => api<Page<ProposalSummary>>("/api/v1/proposals"),
  });
  // Read for the names and currencies a draft holds only the ids of. A row is
  // drawn without them until they arrive, so a slow read holds nothing up.
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const asked = proposals.data?.items.filter((proposal) => proposal.clientId === clientId) ?? [];
  const waiting = (staged.data?.totalCount ?? 0) + asked.length;
  const error = staged.error ?? proposals.error;
  return (
    <section className="agent-section">
      <div className="section-title">
        <div>
          <h2>Waiting for you</h2>
          <p>What it proposed and nobody has decided.</p>
        </div>
        {waiting ? (
          <div className="page-actions">
            {/* All-time, because the queue opens on this month and would hide a
                row dated outside it from somebody sent there to find it. */}
            <Link
              className="button button-secondary"
              to={{ pathname: "/staged", search: queryString({ clientId, preset: "all-time" }) }}
            >
              Review {formatCount(waiting)} in Staged
            </Link>
          </div>
        ) : null}
      </div>
      {error ? (
        <Alert>{error.message}</Alert>
      ) : staged.isPending || proposals.isPending ? (
        <Skeleton height={64} label="Loading what is waiting…" />
      ) : !waiting ? (
        <EmptyState
          compact
          icon={ClipboardList}
          title="Nothing is waiting"
          body="Rows and changes it proposes are listed here until you commit or delete them."
        />
      ) : (
        <div className="record-list record-list-card">
          {asked.map((proposal) => (
            <div className="record-row" key={proposal.id}>
              <div className="record-name">
                <span>
                  <strong>{proposalHeadline(proposal)}</strong>
                  {proposal.note ? <small>{proposal.note}</small> : null}
                </span>
              </div>
            </div>
          ))}
          {staged.data?.items.map((stage) => (
            <StagedRow key={stage.id} stage={stage} accounts={accounts.data} />
          ))}
        </div>
      )}
    </section>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Copy, Plug } from "lucide-react";
import { useRef, useState } from "react";
import { ledgerTiers } from "../shared/agent-access.js";
import { ACCESS_LEVELS, accessLabel, agentPath, STARTING_LEVEL } from "./agent-access.js";
import { api, json, type ConnectedApp } from "./api.js";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Field,
  formatCount,
  Input,
  Note,
  Skeleton,
  useConfirm,
  ReadFailures,
} from "./components.js";
import { formatTimestamp } from "./money.js";
import { Link } from "./router.js";
import { useTimezone } from "./timezone.js";

export const useConnectedApps = () =>
  useQuery({
    queryKey: ["connected-apps"],
    queryFn: () => api<ConnectedApp[]>("/api/v1/connected-apps"),
  });

/**
 * Ending an agent's access: the question asked first, the call, and the
 * sentence saying it worked. That one takes focus, because the button that
 * asked goes with the agent and focus fell to `<body>` (`web.md` 13.3).
 */
export function useRevokeAgent() {
  const queryClient = useQueryClient();
  const question = useConfirm<ConnectedApp>();
  const [notice, setNotice] = useState("");
  const mutation = useMutation({
    mutationFn: ({ clientId }: ConnectedApp) =>
      // The body is empty but has to be sent: /api/v1 requires a JSON content
      // type on anything that changes state, which a cross-origin form cannot
      // set. Every other destructive call in the app carries one for the same
      // reason.
      api(`/api/v1/connected-apps/${encodeURIComponent(clientId)}`, {
        ...json({}),
        method: "DELETE",
      }),
    // `revokedTokenCount` goes unread: how many tokens an authorization had
    // issued is the server's bookkeeping, and what a person asked is whether
    // the agent is gone, which the list read again here answers.
    onMutate: () => setNotice(""),
    onSuccess: async (_result, { name }) => {
      setNotice(`“${name}” can no longer reach this ledger.`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["connected-apps"] }),
        queryClient.invalidateQueries({ queryKey: ["audit-events"] }),
      ]);
    },
  });
  return {
    ask: (app: ConnectedApp) => question.ask(app, () => mutation.mutate(app)),
    isRevoking: (clientId: string) =>
      mutation.isPending && mutation.variables.clientId === clientId,
    outcome: (
      <>
        {mutation.error ? <Alert>{mutation.error.message}</Alert> : null}
        {notice ? (
          <Alert kind="success" takeFocus>
            {notice}
          </Alert>
        ) : null}
      </>
    ),
    dialog: (
      <ConfirmDialog
        open={question.open}
        title="Revoke this agent's access?"
        description={
          question.value
            ? `“${question.value.name}” loses access immediately, including any token it is already holding, and it cannot renew. Your ledger is not changed and anything it already recorded stays. To let it back in, authorize it again from the agent itself.`
            : undefined
        }
        confirmLabel="Revoke access"
        onConfirm={question.confirm}
        onCancel={question.cancel}
      />
    ),
  };
}

/**
 * The address an agent is given, as the server gives it to one: read from the
 * document a client reads, because a page opened by another name for the same
 * machine would otherwise print an address no agent can sign in at.
 */
function ConnectAddress() {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<"yes" | "by hand" | null>(null);
  const address = useQuery({
    queryKey: ["agent-address"],
    queryFn: () => api<{ resource: string }>("/api/auth/.well-known/oauth-protected-resource"),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("yes");
    } catch {
      // Refused, or not there at all: a browser offers the clipboard only over
      // HTTPS and on this machine, and a server on somebody's own network is
      // often neither. Selecting it leaves one key press.
      input.current?.select();
      setCopied("by hand");
    }
  };
  if (address.isError) return <ReadFailures reads={[["address to connect", address.error]]} />;
  if (!address.data) return <Skeleton height={62} label="Loading the address…" />;
  const { resource } = address.data;
  return (
    <div className="copy-field">
      <Field label="Address to connect" hint="Paste it into your agent.">
        <Input ref={input} readOnly value={resource} onFocus={(event) => event.target.select()} />
      </Field>
      <Button type="button" variant="secondary" onClick={() => void copy(resource)}>
        <Copy size={16} /> Copy address
      </Button>
      <p role="status" className="subtle">
        {copied === "yes" ? "Copied." : null}
        {copied === "by hand" ? "Selected. Copy it with your keyboard." : null}
      </p>
    </div>
  );
}

export function ConnectedAgents() {
  const timezone = useTimezone();
  const revoke = useRevokeAgent();
  const apps = useConnectedApps();
  return (
    <section className="panel panel-stack">
      <header className="section-title">
        <span>
          <Bot size={19} />
        </span>
        <div>
          <h2>Connected agents</h2>
          <p>
            Let an assistant such as Claude or ChatGPT read your books, and decide how far it may
            go.
          </p>
        </div>
      </header>

      <ConnectAddress />

      <div className="access-levels">
        <h3>What you can allow</h3>
        <dl className="fact-list">
          {ledgerTiers.map((tier) => (
            <div key={tier}>
              <dt>{ACCESS_LEVELS[tier].label}</dt>
              <dd>
                {ACCESS_LEVELS[tier].allows}
                {tier === STARTING_LEVEL ? <strong> Start here.</strong> : null}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      {revoke.outcome}

      {/* One chain, not three sibling expressions. 12.1's four states are
          exclusive, and written as siblings the error rendered BESIDE the
          empty state rather than in front of it — the same shape six other
          lists were fixed out of. `isPending` rather than `isLoading`, which
          is `isPending && isFetching`: this was the one list slot in the app
          keyed on the second, so a query that had not started yet showed the
          empty state instead of the skeleton. */}
      {apps.isPending ? (
        <Skeleton height={64} label="Loading connected agents…" />
      ) : apps.isError ? (
        <Alert>{apps.error.message}</Alert>
      ) : apps.data.length === 0 ? (
        <EmptyState
          compact
          icon={Plug}
          title="Nothing is connected"
          body="An agent appears here once you approve it, and you can withdraw that approval at any time."
        />
      ) : (
        apps.data.map((app) => (
          <div key={app.clientId} className="connected-app">
            <div>
              <Link to={agentPath(app.clientId)}>
                <strong>{app.name}</strong>
              </Link>
              <Badge tone={app.hasLiveAccess ? "green" : undefined}>
                {app.hasLiveAccess ? "Active" : "No live token"}
              </Badge>
              <Note>
                {accessLabel(app.scopes)}
                {app.lastIssuedAt
                  ? ` · last token ${formatTimestamp(app.lastIssuedAt, timezone)}`
                  : ""}
                {app.activeTokenCount > 1
                  ? ` · ${formatCount(app.activeTokenCount)} active tokens`
                  : ""}
              </Note>
            </div>
            {/* Named for its agent: a list of these read "Revoke, Revoke,
                Revoke" to anybody moving through the page by its buttons. */}
            <Button
              type="button"
              variant="danger"
              aria-label={`Revoke ${app.name}`}
              loading={revoke.isRevoking(app.clientId)}
              onClick={() => revoke.ask(app)}
            >
              Revoke
            </Button>
          </div>
        ))
      )}

      {revoke.dialog}
    </section>
  );
}

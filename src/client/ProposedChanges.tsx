import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CheckCheck, FilePen, Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import type {
  ProposalChangeField,
  ProposalCommitResult,
  ProposalDetail,
  ProposalSummary,
  ProposalValue,
  ProposedTransaction,
} from "../shared/domain.js";
import { api, ApiClientError, json } from "./api.js";
import { Alert, Button, formatCount, Modal, Note, Skeleton, ReadFailures } from "./components.js";
import { AgreedBalanceWarning } from "./forms.js";
import { retainedIdempotencyKey } from "./idempotency.js";
import { formatDate, formatTimestamp, movementSign, shownMoney, signedMoney } from "./money.js";
import { transactionTypeLabels } from "./pages/TemplatesPage.js";
import { useTimezone } from "./timezone.js";
import { TransferHalves } from "./TransferJoin.js";

const entries = (count: number) =>
  `${formatCount(count)} ${count === 1 ? "transaction" : "transactions"}`;

/** What the change is, in the words of the button that would make it by hand. */
export function proposalHeadline({ kind, subject, transactionCount }: ProposalSummary) {
  // Null once the category it merges into has been deleted.
  const name = subject === null ? "one that is not here anymore" : `“${subject}”`;
  if (kind === "merge_categories") return `Merge categories into ${name}`;
  if (kind === "merge_payees") return `Merge payees into ${name}`;
  if (kind === "update_transaction") return `Edit transaction ${name}`;
  if (kind === "join_transfer") {
    return subject === null ? "Join two records as a transfer" : `Join ${name} as a transfer`;
  }
  const count = transactionCount ?? 0;
  return `${kind === "bulk_delete_transactions" ? "Delete" : "Edit"} ${entries(count)}`;
}

const FIELD_LABELS: Record<ProposalChangeField, string> = {
  type: "Type",
  date: "Date",
  payee: "Payee",
  account: "Account",
  fromAccount: "From account",
  toAccount: "To account",
  amount: "Amount",
  sourceAmount: "Amount sent",
  destinationAmount: "Amount received",
  category: "Category",
  tags: "Tags",
  split: "Split",
  countsAs: "Counts as",
  description: "Description",
  notes: "Notes",
  links: "Links",
  reference: "Bank reference",
  destinationReference: "Receiving bank’s reference",
  template: "Template",
};

function shown(field: ProposalChangeField, values: ProposalValue[]) {
  if (!values.length) return "None";
  return values
    .map(({ text, amount, currency, isNew }) => {
      const words =
        text === undefined
          ? null
          : field === "type"
            ? (transactionTypeLabels[text] ?? text)
            : field === "date"
              ? formatDate(text)
              : text;
      const money = amount === undefined ? null : shownMoney(amount, currency);
      return [words, isNew ? "(new)" : null, money].filter(Boolean).join(" ");
    })
    .join(", ");
}

function ProposedEntry({ entry }: { entry: ProposedTransaction }) {
  return (
    <li>
      <strong>
        {formatDate(entry.date)} · {entry.payee} ·{" "}
        <span className="nowrap">
          {signedMoney(movementSign(entry.type).sign, entry.amount, entry.currency)}
        </span>
      </strong>
      {entry.stale ? <Note>Changed since this was proposed.</Note> : null}
      {entry.changes.length ? (
        <dl className="fact-list">
          {entry.changes.map((change) => (
            <div key={change.field}>
              <dt>{FIELD_LABELS[change.field]}</dt>
              <dd>
                <span className="subtle">{shown(change.field, change.before)}</span>
                <ArrowRight size={13} aria-hidden="true" />
                <span className="sr-only">becomes</span>
                <span>{shown(change.field, change.after)}</span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </li>
  );
}

function ProposedMerge({ kind, merge }: Pick<ProposalDetail, "kind" | "merge">) {
  if (!merge) return null;
  const what = kind === "merge_payees" ? "payee" : "category";
  return (
    <>
      <p>
        Everything under {merge.sources.length === 1 ? `this ${what}` : "each of these"} moves to “
        {merge.target}”, and {merge.sources.length === 1 ? "this name is" : "these names are"} gone
        afterward. There is no undo.
      </p>
      <ul className="proposed-changes">
        {merge.sources.map((source) => (
          <li key={source.name}>
            <strong>{source.name}</strong> · {entries(source.transactionCount)}
          </li>
        ))}
      </ul>
    </>
  );
}

const outcomeOf = (result: ProposalCommitResult) => {
  const { updatedTransactionCount: committed, updatedStagedTransactionCount: staged } = result;
  const verb = result.kind === "bulk_delete_transactions" ? "deleted" : "changed";
  const done =
    result.kind === "join_transfer"
      ? `Joined as one transfer, ${committed ? "in your books" : "still waiting below"}.`
      : `Proposed change committed. ${entries(committed)} ${verb}${
          staged ? `, and ${formatCount(staged)} staged ${staged === 1 ? "row" : "rows"}` : ""
        }.`;
  return [done, ...(result.warnings ?? [])].join(" ");
};

/**
 * The changes to what is already in the books that an agent asked for and did
 * not make, above the rows it staged: the queue is where a person looks for
 * what is waiting on them, and a page of its own would be one more to check.
 */
export function ProposedChanges({ waiting }: { waiting: ProposalSummary[] }) {
  const id = useId();
  const timezone = useTimezone();
  const queryClient = useQueryClient();
  const [reviewing, setReviewing] = useState<ProposalSummary | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>());

  const detail = useQuery({
    queryKey: ["proposals", reviewing?.id],
    queryFn: () => api<ProposalDetail>(`/api/v1/proposals/${reviewing!.id}`),
    enabled: reviewing !== null,
  });

  const settled = async (proposal: string) => {
    // That one, and not another opened while it was being answered.
    setReviewing((open) => (open?.id === proposal ? null : open));
    // Everything, because a proposal can be a change to any of it, but the
    // proposal itself, which is gone and would answer 404.
    await queryClient.invalidateQueries({ predicate: ({ queryKey }) => queryKey[1] !== proposal });
  };
  // A proposal refused for being out of date says so when it is read again.
  const refused = () => queryClient.invalidateQueries({ queryKey: ["proposals"] });
  const commit = useMutation({
    mutationFn: ({ id: proposal, allowDuplicate }: { id: string; allowDuplicate: boolean }) => {
      const request = { id: proposal, allowDuplicate };
      return api<ProposalCommitResult>(
        "/api/v1/proposals:commit",
        json({ ...request, idempotencyKey: retainedIdempotencyKey(keys.current, request) }),
      );
    },
    onMutate: () => setOutcome(null),
    onSuccess: (result, sent) => {
      setOutcome(outcomeOf(result));
      return settled(sent.id);
    },
    onError: refused,
  });
  const discard = useMutation({
    mutationFn: (proposal: string) =>
      api<{ id: string }>(`/api/v1/proposals/${proposal}`, { ...json({}), method: "DELETE" }),
    onMutate: () => setOutcome(null),
    onSuccess: (_result, proposal) => {
      setOutcome("Proposed change discarded. Nothing in your books changed.");
      return settled(proposal);
    },
    onError: refused,
  });

  const review = (proposal: ProposalSummary) => {
    commit.reset();
    discard.reset();
    setReviewing(proposal);
  };
  // Read again after a refusal, so what is on screen stays while it is.
  const change = detail.data?.id === reviewing?.id ? detail.data : undefined;
  const error = commit.error ?? discard.error;
  // Asked a second time, after being told it looks like an entry already here.
  const anyway =
    commit.variables?.allowDuplicate ||
    (commit.error instanceof ApiClientError && commit.error.code === "DUPLICATE");

  return (
    <>
      {outcome ? (
        <Alert kind="success" takeFocus>
          {outcome}
        </Alert>
      ) : null}
      {waiting.length ? (
        <section className="duplicate-groups" aria-label="Proposed changes">
          <div className="section-title">
            <span>
              <FilePen size={19} />
            </span>
            <div>
              <h2>Proposed changes</h2>
              <p>
                What an agent or a program asked to change. Nothing changes until you commit it.
              </p>
            </div>
          </div>
          <ul className="duplicate-group-list">
            {waiting.map((proposal, index) => (
              <li className="duplicate-group" key={proposal.id}>
                <FilePen size={17} aria-hidden="true" />
                <span className="duplicate-group-names" id={`${id}-${index}`}>
                  <strong>{proposalHeadline(proposal)}</strong>
                  {proposal.clientName || proposal.note ? (
                    <span className="table-subtitle">
                      {[proposal.clientName, proposal.note].filter(Boolean).join(" · ")}
                    </span>
                  ) : null}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  aria-describedby={`${id}-${index}`}
                  onClick={() => review(proposal)}
                >
                  Review change
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Modal
        open={reviewing !== null}
        title={reviewing ? proposalHeadline(reviewing) : "Proposed change"}
        description={
          reviewing
            ? `Proposed ${formatTimestamp(reviewing.createdAt, timezone)}${
                reviewing.clientName ? ` by ${reviewing.clientName}` : ""
              }.`
            : undefined
        }
        onClose={() => setReviewing(null)}
        footer={
          <>
            <Button
              type="button"
              variant="danger"
              loading={discard.isPending}
              disabled={commit.isPending}
              onClick={() => reviewing && discard.mutate(reviewing.id)}
            >
              <Trash2 size={16} /> Discard change
            </Button>
            <Button
              type="button"
              loading={commit.isPending}
              disabled={discard.isPending || !change || change.stale}
              disabledReason={
                change?.stale ? "Something it names has changed since it was proposed." : undefined
              }
              onClick={() =>
                reviewing && commit.mutate({ id: reviewing.id, allowDuplicate: Boolean(anyway) })
              }
            >
              <CheckCheck size={16} /> {anyway ? "Commit anyway" : "Commit change"}
            </Button>
          </>
        }
      >
        <div className="proposed-review">
          {error ? <Alert takeFocus>{error.message}</Alert> : null}
          <ReadFailures reads={[["proposed change", detail.error]]} />
          {reviewing?.note ? <p>“{reviewing.note}”</p> : null}
          {change ? (
            <>
              {change.kind === "bulk_delete_transactions" ? (
                <p>These leave your balances. You can restore any of them afterward.</p>
              ) : null}
              <ProposedMerge kind={change.kind} merge={change.merge} />
              {change.join ? (
                <>
                  <p>These two become one transfer. You can take it apart again afterward.</p>
                  <TransferHalves from={change.join.from} to={change.join.to} />
                </>
              ) : null}
              {/* All of them: `transactionsTruncated` is for an agent, whose
                  reply is cut short, and this route never cuts one. */}
              {change.transactions.length ? (
                <ul className="proposed-changes">
                  {change.transactions.map((entry) => (
                    <ProposedEntry key={entry.id} entry={entry} />
                  ))}
                </ul>
              ) : null}
              <AgreedBalanceWarning sentences={change.warnings ?? []} />
            </>
          ) : detail.isPending && reviewing ? (
            <Skeleton height={120} label="Loading the change…" />
          ) : null}
        </div>
      </Modal>
    </>
  );
}

import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { CheckCheck, ChevronRight, Trash2 } from "lucide-react";
import {
  api,
  json,
  type Account,
  type Category,
  type DuplicateReviewSide,
  type StagedDuplicateReview,
  type StagedTransaction,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Note,
  PageHeader,
  Skeleton,
  useConfirm,
} from "../components.js";
import { formatDate, formatTimestamp, movementSign, signedMoney } from "../money.js";
import { useTimezone } from "../timezone.js";
import { TransactionForm } from "../forms.js";
import { summarizeStagedDraft } from "../staged-draft.js";
import { ReviewQueueNav, useReviewQueue } from "../review-queue.js";
import { Link, Navigate, useParams } from "../router.js";

/**
 * Which of the two a staged row is: the sentence its panel opens with, and the
 * name a screen reader gives the panel.
 *
 * Worked out from the rows and never from the side they are on. Two lines of
 * one file arrive in the same instant, so neither of those is the new one, and
 * what is left to say is which of them was opened.
 */
function placeInPair(
  staged: StagedTransaction,
  other: StagedTransaction | null,
  openedId: string | undefined,
) {
  if (!other) return { name: "The new staged row", says: "The new one, not in the books yet." };
  const opened = staged.id === openedId;
  if (staged.createdAt === other.createdAt) {
    return opened
      ? {
          name: "The staged row you opened",
          says: "The row you opened. The other one arrived with it.",
        }
      : {
          name: "The other staged row",
          says: "The other row. It arrived with the one you opened.",
        };
  }
  const age = staged.createdAt > other.createdAt ? "newer" : "older";
  return {
    name: `The ${age} staged row`,
    says: `The ${age} of the two${opened ? ", and the row you opened" : ""}.`,
  };
}

/**
 * Two records of what might be one payment, open for editing side by side.
 *
 * Not a diff. Nothing here highlights what differs, because the fields that
 * differ are the ones that always differ — the payee the bank chose and the
 * category somebody picked — and coloring them says nothing a person reading
 * two transactions does not already see. What matters is being able to correct
 * either one and drop the copy that should not have existed.
 */
export default function DuplicateReviewPage() {
  const { id } = useParams<{ id: string }>();
  const timezone = useTimezone();
  const queryClient = useQueryClient();
  const drop = useConfirm<string>();

  const queue = useReviewQueue({ validity: "duplicate", path: "/staged/duplicates", id });
  const { query: duplicates, advanceTo } = queue;
  // The review a drop of the OTHER row happened on. That drop stays on the
  // page and swaps the pair for "Nothing repeats this anymore", and the panel
  // whose button did it is the one that went, so focus fell to `<body>` and
  // the change was announced to nobody (`web.md` 13.3).
  const [droppedOtherOn, setDroppedOtherOn] = useState<string | null>(null);

  const review = useQuery({
    queryKey: ["staged", id, "duplicate"],
    queryFn: () => api<StagedDuplicateReview>(`/api/v1/staged-transactions/${id}/duplicate`),
    enabled: Boolean(id),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const categories = useQuery({
    // Archived ones as well, so the form can say that naming one restores it.
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
  });

  const deletion = useMutation({
    mutationFn: async (side: DuplicateReviewSide) => {
      const staged = side.staged!;
      await api("/api/v1/staged-transactions/bulk-delete", {
        ...json({
          stagedIds: [staged.id],
          expectedVersions: { [staged.id]: staged.version },
        }),
      });
      return staged.id;
    },
    onSuccess: async (deletedId) => {
      // The row the address names, which is on either side: the newer of two
      // staged rows is shown first whichever one was opened.
      const wasSubject = deletedId === id;
      if (wasSubject && id) {
        queue.settle(id);
      } else if (id) {
        setDroppedOtherOn(id);
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["staged"],
          // The review itself is not worth refetching when its subject is gone:
          // the answer would be a red "Staged transaction not found" over an
          // empty screen, the failure looking exactly like the success.
          predicate: (entry) => !(wasSubject && entry.queryKey[2] === "duplicate"),
        }),
        queryClient.invalidateQueries({ queryKey: ["transactions"] }),
        // The last row of an import takes the categories the import made with it.
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
      ]);
    },
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["staged"] });
  };

  const ready = accounts.data && categories.data;
  const error = review.error ?? duplicates.error ?? accounts.error ?? categories.error;

  const caughtUp = (
    <EmptyState
      icon={CheckCheck}
      // The answer to the whole screen rather than a section of it: this
      // replaces the review, so its heading is the page's own.
      level={2}
      title="No duplicates left to review"
      body="Nothing in the queue looks like a copy of anything else. Rows still waiting on you are on the queue itself."
      action={
        <Link className="button button-primary" to={queue.back}>
          Back to queue
        </Link>
      }
    />
  );

  // Dealt with, so move on rather than back. This is the whole difference
  // between a page you visit once and a queue you work through.
  if (advanceTo) {
    return advanceTo === "done" ? (
      <>
        <PageHeader
          eyebrow="Review queue"
          title="Possible duplicates"
          description="Two records of what might be one payment, checked one pair at a time."
        />
        {/* 13.3's shape, on the branch that ends every run: the Drop button is
            inside the panel this replaces, so confirming unmounts the element
            the dialog's `close()` would have returned focus to and it falls to
            `<body>`. The neighbor case needs nothing — `<Navigate>` changes
            the pathname and the shell moves focus to `<main>` — so only the
            queue of one was bare, which is the common ending rather than an
            edge. `EmptyState` cannot take focus and `Note` is a plain `<p>`,
            so this is also the only thing here a screen reader announces. */}
        <Alert kind="success" takeFocus>
          The row was deleted. Nothing left in the queue looks like a copy of anything else.
        </Alert>
        {caughtUp}
      </>
    ) : (
      <Navigate to={advanceTo} replace />
    );
  }

  // Reached without naming a row, which is how the queue is entered from the
  // list: start at the first one that needs looking at.
  if (!id) {
    // The header first, then the state — its own loading branch was the one
    // of the three that dropped it, so the page lost its title for exactly
    // as long as the queue took to arrive.
    const entryHeader = (
      <PageHeader
        eyebrow="Review queue"
        title="Possible duplicates"
        description="Two records of what might be one payment, checked one pair at a time."
      />
    );
    if (duplicates.isPending)
      return (
        <>
          {entryHeader}
          <Skeleton height={320} label="Loading duplicates…" />
        </>
      );
    if (!queue.first) {
      return (
        <>
          {entryHeader}
          {/* One or the other, never both. An errored query is not pending and
              leaves the queue empty, so "No duplicates left to review" was
              printed over the alert saying the queue could not be read — the
              one screen that tells somebody they are finished, shown when
              nothing is known. */}
          {error ? <Alert>{error.message}</Alert> : caughtUp}
        </>
      );
    }
    return <Navigate to={queue.first} replace />;
  }

  return (
    <>
      <PageHeader
        eyebrow={queue.place ? `Possible duplicate ${queue.place}` : "Review queue"}
        title="Two records of one payment"
        description="Correct either side and save it, or delete the copy that should not be there. Only a staged row can be deleted here: a committed transaction is already in the books."
        actions={<ReviewQueueNav previous={queue.previous} next={queue.next} back={queue.back} />}
      />

      {error ? <Alert>{error.message}</Alert> : null}
      {deletion.error ? <Alert>{deletion.error.message}</Alert> : null}

      {review.isPending || !ready ? (
        <div className="duplicate-review">
          <Skeleton height={320} label="Loading the comparison…" />
          <Skeleton height={320} />
        </div>
      ) : !review.data ? null : !review.data.second ? (
        <>
          {droppedOtherOn === id ? (
            <Alert kind="success" takeFocus>
              The other row was deleted, so nothing repeats this one anymore.
            </Alert>
          ) : null}
          <EmptyState
            level={2}
            icon={CheckCheck}
            title="Nothing repeats this anymore"
            body="Whatever it looked like a copy of has been changed, committed or deleted. This row is on its own now."
            action={
              // On to the next one where there is one: this row needs nothing
              // further, and stopping here would end the run over a row that has
              // already been settled.
              queue.next ? (
                <Link className="button button-primary" to={queue.next}>
                  Next duplicate <ChevronRight size={15} />
                </Link>
              ) : (
                <Link className="button button-primary" to={queue.back}>
                  Back to queue
                </Link>
              )
            }
          />
        </>
      ) : (
        <div className="duplicate-review">
          {[review.data.first, review.data.second].map((side, index) => {
            const staged = side.staged;
            const committed = side.committed;
            const summary = staged ? summarizeStagedDraft(staged.draft, accounts.data!) : null;
            const other = index === 0 ? review.data!.second : review.data!.first;
            const place = staged ? placeInPair(staged, other?.staged ?? null, id) : null;
            return (
              <section
                className="panel duplicate-side"
                key={staged?.id ?? committed?.id ?? index}
                aria-label={place?.name ?? "Committed transaction"}
              >
                <div className="panel-header">
                  <h2>
                    {side.kind === "committed" ? (
                      <Badge tone="blue">Already recorded</Badge>
                    ) : (
                      <Badge tone="amber">Waiting in the queue</Badge>
                    )}
                  </h2>
                  {/* Signed, as every movement is (`web.md` 10.1). On the one page
                      asking whether two records are the same payment, a $50
                      deposit and a $50 withdrawal read identically without it. */}
                  <span>
                    {committed
                      ? `${formatDate(committed.date)} · ${
                          (committed.sourceAmount ?? committed.destinationAmount)
                            ? signedMoney(
                                movementSign(committed.type).sign,
                                committed.sourceAmount ?? committed.destinationAmount ?? "0",
                                committed.sourceCurrency ?? committed.destinationCurrency ?? "",
                              )
                            : ""
                        }`
                      : summary?.amount
                        ? `${formatDate(String(staged?.draft.date ?? ""))} · ${signedMoney(
                            movementSign(String(staged?.draft.type ?? "")).sign,
                            summary.amount,
                            summary.currency,
                          )}`
                        : formatDate(String(staged?.draft.date ?? ""))}
                  </span>
                </div>

                <Note>
                  {staged && place
                    ? `${place.says} Added ${formatTimestamp(staged.createdAt, timezone)}.`
                    : "In the books already, and counted in your balances."}
                </Note>

                <TransactionForm
                  accounts={accounts.data!}
                  categories={categories.data!}
                  transaction={committed ?? undefined}
                  staged={staged ?? undefined}
                  autoFocus={false}
                  onDone={refresh}
                />

                <div className="duplicate-side-actions">
                  {staged ? (
                    <Button
                      variant="danger"
                      loading={deletion.isPending}
                      onClick={() => drop.ask(staged.id, () => deletion.mutate(side))}
                    >
                      <Trash2 size={15} />
                      Delete this staged row
                    </Button>
                  ) : (
                    <Note>
                      Committed transactions are not deleted from here. If this is the copy to
                      remove, delete it from the transactions list.
                    </Note>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={drop.open}
        title="Delete this staged row?"
        description="It leaves the queue and posts nothing. The other record stays as it is."
        confirmLabel="Delete staged row"
        onConfirm={drop.confirm}
        onCancel={drop.cancel}
      />
    </>
  );
}

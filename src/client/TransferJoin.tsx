import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Unlink } from "lucide-react";
import type { JoinedHalf, TransferJoin } from "../shared/domain.js";
import { api, json } from "./api.js";
import { Alert, Button, Modal, Skeleton, ReadFailures } from "./components.js";
import { formatDate, movementSign, shownMoney, signedMoney } from "./money.js";

/** One record of a payment, in the words a statement would use for it. */
export function HalfFacts({ half }: { half: JoinedHalf }) {
  const facts = [
    ["Account", half.accountName ?? "Not here anymore"],
    ["Payee", half.payee],
    ["Date", half.date && formatDate(half.date)],
    ["Category", half.categoryName],
    // Its amount above is the part's, and the bank shows the whole.
    ["Split", half.splitTotal ? `One part of ${shownMoney(half.splitTotal, half.currency)}` : null],
    ["Description", half.description],
    ["Notes", half.notes],
  ] as const;
  return (
    <dl className="fact-list">
      {facts.map(([label, value]) =>
        value ? (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}

/** Signed, as every movement is (`web.md` 10.1), because which way each went is the question. */
export const halfAmount = (half: JoinedHalf) =>
  signedMoney(movementSign(half.type).sign, half.amount, half.currency);

/** Both records a transfer is made of, the money out first. */
export function TransferHalves({ from, to }: { from: JoinedHalf | null; to: JoinedHalf | null }) {
  const sides = [
    ["Money out", from],
    ["Money in", to],
  ] as const;
  return (
    <ul className="proposed-changes">
      {sides.map(([side, half]) => (
        <li key={side}>
          <strong>
            {side}
            {half ? <span className="nowrap"> · {halfAmount(half)}</span> : null}
          </strong>
          {half ? (
            <HalfFacts half={half} />
          ) : (
            <p>This record has changed or is not here anymore.</p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Taking a joined transfer apart, with both records on screen as they were.
 *
 * Shown rather than only described, because what comes back is what each said
 * before the join, and a change made to the transfer since goes with it. The
 * page says it is done, because the dialog and the row that opened it are gone.
 */
export function UndoJoin({
  joinId,
  onClose,
  onUndone,
}: {
  joinId: string | null;
  onClose: () => void;
  onUndone: (notice: string) => void;
}) {
  const queryClient = useQueryClient();
  const join = useQuery({
    queryKey: ["transfer-joins", joinId],
    queryFn: () => api<TransferJoin>(`/api/v1/transfer-joins/${joinId}`),
    enabled: joinId !== null,
  });
  const undo = useMutation({
    mutationFn: ({ id, transfer }: TransferJoin) =>
      api<{ warnings?: string[] }>(`/api/v1/transfer-joins/${id}`, {
        ...json({ expectedVersion: transfer.version }),
        method: "DELETE",
      }),
    onSuccess: async ({ warnings = [] }, { transfer, from, to }) => {
      onClose();
      onUndone(
        [
          from.splitTotal || to.splitTotal
            ? "Taken apart. The split is as it was, and the row that was joined to it is waiting in Staged again."
            : transfer.kind === "committed"
              ? "Transfer taken apart. One half is waiting in Staged again."
              : "Transfer taken apart. Both halves are waiting again.",
          // In the server's words, because only it knows what the transfer was
          // changed to since the two were joined.
          ...warnings,
        ].join(" "),
      );
      await queryClient.invalidateQueries({
        predicate: ({ queryKey }) => queryKey[0] !== "transfer-joins",
      });
    },
    // Changed since it was read, so read it again: the version was the old one.
    onError: () => queryClient.invalidateQueries({ queryKey: ["transfer-joins", joinId] }),
  });
  const read = join.data?.id === joinId ? join.data : undefined;
  const unread = join.error ? "These records could not be read." : "Both records are loading.";
  const close = () => {
    undo.reset();
    onClose();
  };
  return (
    <Modal
      open={joinId !== null}
      title="Take this transfer apart?"
      description={
        read?.transfer.kind === "committed"
          ? "One of these goes back to waiting in Staged. The other stays in your books as it was before."
          : "Both go back to waiting in Staged as they were before."
      }
      onClose={close}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            loading={undo.isPending}
            disabled={!read}
            disabledReason={read ? undefined : unread}
            onClick={() => read && undo.mutate(read)}
          >
            <Unlink size={16} /> Take it apart
          </Button>
        </>
      }
    >
      <div className="proposed-review">
        {undo.error ? <Alert takeFocus>{undo.error.message}</Alert> : null}
        <ReadFailures reads={[["two records", join.error]]} />
        {read ? (
          <TransferHalves from={read.from} to={read.to} />
        ) : join.isPending && joinId ? (
          <Skeleton height={160} label="Loading both records…" />
        ) : null}
      </div>
    </Modal>
  );
}

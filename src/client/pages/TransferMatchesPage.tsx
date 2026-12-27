import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftRight, CheckCheck, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  TRANSFER_MATCH_DAYS,
  type TransferHalf,
  type TransferJoin,
  type TransferMatch,
  type TransferMatches,
} from "../../shared/domain.js";
import {
  agreedBalanceChanges,
  agreedBalanceSentence,
  movementsOf,
} from "../../shared/reconciliation.js";
import { type Account, api, ApiClientError, json, queryString } from "../api.js";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  formatCount,
  Note,
  PageHeader,
  ReadFailures,
  Skeleton,
} from "../components.js";
import { AgreedBalanceWarning } from "../forms.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import { FIGURES } from "../money.js";
import { ReviewQueueNav, useReviewQueue } from "../review-queue.js";
import { Link, Navigate, useParams } from "../router.js";
import { halfAmount, HalfFacts } from "../TransferJoin.js";

const PATH = "/staged/transfers";

function HalfCard({
  half,
  name,
  children,
}: {
  half: TransferHalf;
  name: string;
  children?: React.ReactNode;
}) {
  return (
    <section className="panel duplicate-side" aria-label={name}>
      <div className="panel-header">
        <h2>
          {half.kind === "committed" ? (
            <Badge tone="blue">Already recorded</Badge>
          ) : (
            <Badge tone="amber">Waiting in the queue</Badge>
          )}
        </h2>
        <strong className="nowrap">{halfAmount(half)}</strong>
      </div>
      <HalfFacts half={half} />
      {children}
    </section>
  );
}

/** What stands against a match, for somebody deciding whether it is one. */
function doubts({ daysApart, otherCurrency, declined, alsoFitsCount }: TransferMatch) {
  return [
    daysApart === 0
      ? "The same day."
      : `${formatCount(daysApart)} ${daysApart === 1 ? "day" : "days"} apart.`,
    alsoFitsCount
      ? `It could also be the other half of ${
          alsoFitsCount === 1 ? "another row" : `${formatCount(alsoFitsCount)} other rows`
        } waiting here.`
      : null,
    otherCurrency
      ? "It is in another currency, so only you can say whether the two belong together. Each keeps its own amount."
      : null,
    declined ? "You have said these two are not a transfer." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

const inSplit = (half: TransferHalf, match: TransferMatch) =>
  Boolean(half.splitTotal ?? match.splitTotal);

/**
 * One waiting row, and every record that could be the other half of it.
 *
 * All of them and none chosen, because two card payments of one amount in one
 * week look the same from here, and a pair joined wrong is a transfer nobody
 * made and two real ones gone.
 */
export default function TransferMatchesPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const queue = useReviewQueue({ validity: "transfer", path: PATH, id });
  // Kept with the row it was asked on, so the next one starts with the offers.
  const [widened, setWidened] = useState<string | null>(null);
  const wider = widened === id;
  const keys = useRef(new Map<string, string>());
  /** What was last done, and the row it is said beside. */
  const [said, setSaid] = useState<{ at: string; text: string } | null>(null);
  const others = useRef<HTMLDivElement>(null);

  const matches = useQuery({
    queryKey: ["staged", id, "transfer-matches", wider],
    queryFn: () =>
      api<TransferMatches>(
        `/api/v1/staged-transactions/${id}/transfer-matches?${queryString({
          wider: wider ? "true" : undefined,
        })}`,
      ),
    enabled: Boolean(id),
  });
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  // The button that asked for more goes when they arrive, and focus with it.
  const widerRead = wider && !matches.isPending;
  useEffect(() => {
    if (widerRead) others.current?.focus();
  }, [widerRead]);

  const settled = () =>
    // Everything but this row's own answer, which would read as a missing row.
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) => !(queryKey[1] === id && queryKey[2] === "transfer-matches"),
    });
  const join = useMutation({
    mutationFn: ({
      half,
      match,
      allowDuplicate,
    }: {
      half: TransferHalf;
      match: TransferMatch;
      allowDuplicate: boolean;
    }) => {
      const request = {
        stagedId: half.id,
        expectedVersion: half.version,
        other: { kind: match.kind, id: match.id, expectedVersion: match.version },
        allowDuplicate,
      };
      return api<TransferJoin>(
        "/api/v1/transfer-joins",
        json({ ...request, idempotencyKey: retainedIdempotencyKey(keys.current, request) }),
      );
    },
    onMutate: () => setSaid(null),
    onSuccess: (_joined, { half, match }) => {
      const at = queue.settle(half.id, [half.id, match.id]) ?? half.id;
      setSaid({
        at,
        text: inSplit(half, match)
          ? `${half.payee} and ${match.payee} are joined now.`
          : `${half.payee} and ${match.payee} are one transfer now.`,
      });
      return settled();
    },
    onError: () => queryClient.invalidateQueries({ queryKey: ["staged"] }),
  });
  const decline = useMutation({
    mutationFn: ({ half, match }: { half: TransferHalf; match: TransferMatch }) =>
      api(
        "/api/v1/transfer-joins:decline",
        json({ stagedId: half.id, other: { kind: match.kind, id: match.id } }),
      ),
    onMutate: () => setSaid(null),
    onSuccess: (_result, { half, match }) => {
      // The last thing it could have been, so the row needs nothing more here.
      // Not so of the record beside it, which may still go with something else.
      const last = matches.data?.matches.length === 1;
      const at = (last ? queue.settle(half.id, [half.id]) : null) ?? half.id;
      setSaid({ at, text: `${half.payee} and ${match.payee} are kept separate.` });
      return queryClient.invalidateQueries({ queryKey: ["staged"] });
    },
  });
  const failure = join.error ?? decline.error;
  // Asked a second time, after being told the transfer looks like one already here.
  const anywayWith =
    join.error instanceof ApiClientError && join.error.code === "DUPLICATE"
      ? join.variables?.match.id
      : undefined;

  const place = queue.advanceTo ? null : queue.place;
  const header = (
    <PageHeader
      eyebrow={place ? `Possible transfer ${place}` : "Review queue"}
      title="Two halves of one transfer"
      description="Money moved between two of your accounts is on both statements. Until you join the two, it counts once as spending and once as income. Nothing is joined until you say so."
      actions={
        id && !queue.advanceTo ? (
          <ReviewQueueNav previous={queue.previous} next={queue.next} back={queue.back} />
        ) : undefined
      }
    />
  );
  const caughtUp = (
    <EmptyState
      icon={CheckCheck}
      level={2}
      title="No transfers left to review"
      body="Nothing waiting in the queue looks like half of a transfer."
      action={
        <Link className="button button-primary" to={queue.back}>
          Back to queue
        </Link>
      }
    />
  );

  if (queue.advanceTo) {
    return queue.advanceTo === "done" ? (
      <>
        {header}
        <Alert kind="success" takeFocus>
          {said?.at === id ? said.text : "Done."} Nothing else in the queue looks like half of a
          transfer.
        </Alert>
        {caughtUp}
      </>
    ) : (
      <Navigate to={queue.advanceTo} replace />
    );
  }

  if (!id) {
    if (!queue.first) {
      return (
        <>
          {header}
          {queue.query.isPending ? (
            <Skeleton height={320} label="Loading possible transfers…" />
          ) : queue.query.error ? (
            <ReadFailures reads={[["possible transfers", queue.query.error]]} />
          ) : (
            caughtUp
          )}
        </>
      );
    }
    return <Navigate to={queue.first} replace />;
  }

  const error = matches.error ?? queue.query.error;
  const half = matches.data?.half;
  const pending = join.isPending || decline.isPending;
  const widen = wider ? null : (
    <Button type="button" variant="secondary" onClick={() => setWidened(id)}>
      Show other currencies and pairs kept separate
    </Button>
  );

  return (
    <>
      {header}
      {/* The card that held the button is gone, or the row it was on is. */}
      {said?.at === id ? (
        <Alert kind="success" takeFocus>
          {said.text}
        </Alert>
      ) : null}
      {failure ? <Alert takeFocus>{failure.message}</Alert> : null}
      <ReadFailures
        reads={[
          ["possible transfers", error],
          ["accounts", accounts.error],
        ]}
      />
      {matches.error ? null : matches.isPending ? (
        <div className="duplicate-review">
          <Skeleton height={260} label="Looking for the other half…" />
          <Skeleton height={260} />
        </div>
      ) : half ? (
        <div className="duplicate-review">
          <HalfCard half={half} name="The row you opened">
            <Note>
              {half.type === "withdrawal" ? "Money out" : "Money in"}, waiting on you. Not in your
              books yet.
            </Note>
          </HalfCard>
          <div
            className="transfer-matches"
            ref={others}
            role="group"
            aria-label="Possible other halves"
            tabIndex={-1}
          >
            {matches.data!.matches.map((match) => (
              <HalfCard
                key={match.id}
                half={match}
                name={`${match.payee} on ${match.accountName}, a possible other half`}
              >
                <Note>
                  {doubts(match)}
                  {inSplit(half, match)
                    ? " Joining keeps the split as it is, and this part of it is counted once."
                    : match.kind === "committed"
                      ? " Joining changes this entry in your books from what it is to a transfer."
                      : ""}
                </Note>
                {/* The entry keeps its day, so what is new is this row's money on that day.
                    A split has moved it already, so there nothing is. */}
                {match.kind === "committed" && !inSplit(half, match) ? (
                  <AgreedBalanceWarning
                    sentences={agreedBalanceChanges(
                      accounts.data ?? [],
                      [],
                      movementsOf({
                        ...half,
                        date: match.date,
                        fromAccountId: half.accountId,
                        toAccountId: half.accountId,
                      }),
                    ).map((change) => agreedBalanceSentence(change, FIGURES))}
                  />
                ) : null}
                <div className="duplicate-side-actions">
                  {match.declined ? null : (
                    <Button
                      type="button"
                      variant="secondary"
                      loading={decline.isPending && decline.variables?.match.id === match.id}
                      disabled={pending}
                      onClick={() => decline.mutate({ half, match })}
                    >
                      Keep separate
                    </Button>
                  )}
                  <Button
                    type="button"
                    loading={join.isPending && join.variables?.match.id === match.id}
                    disabled={pending}
                    onClick={() =>
                      join.mutate({ half, match, allowDuplicate: anywayWith === match.id })
                    }
                  >
                    <ArrowLeftRight size={16} />
                    {anywayWith === match.id
                      ? "Join anyway"
                      : inSplit(half, match)
                        ? "Join to this part"
                        : "Join as one transfer"}
                  </Button>
                </div>
              </HalfCard>
            ))}
            {matches.data!.matches.length === 0 ? (
              <EmptyState
                icon={ArrowLeftRight}
                title="No other half to offer"
                body={
                  wider
                    ? `Nothing on another account went the other way within ${TRANSFER_MATCH_DAYS} days.`
                    : `No other account has the same amount going the other way within ${TRANSFER_MATCH_DAYS} days, apart from any you kept separate. Its statement may not be here yet.`
                }
                action={
                  widen ??
                  (queue.next ? (
                    <Link className="button button-primary" to={queue.next}>
                      Next possible transfer <ChevronRight size={15} />
                    </Link>
                  ) : (
                    <Link className="button button-primary" to={queue.back}>
                      Back to queue
                    </Link>
                  ))
                }
              />
            ) : (
              widen
            )}
            {matches.data!.matchesTruncated ? (
              <Note>
                More records than these could match. The closest{" "}
                {formatCount(matches.data!.matches.length)} are shown.
              </Note>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}

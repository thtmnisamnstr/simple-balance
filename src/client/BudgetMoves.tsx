import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  json,
  queryString,
  type BudgetMove,
  type BudgetPeriodUnitName,
  type BudgetReport,
  type Page,
} from "./api.js";
import { periodInSentence, periodName } from "./budget-display.js";
import {
  Alert,
  Badge,
  Button,
  ErrorSummary,
  Field,
  Form,
  iconName,
  Modal,
  Note,
  RequiredNote,
  Select,
} from "./components.js";
import { retainedIdempotencyKey } from "./idempotency.js";
import {
  compareMoney,
  formatTimestamp,
  isMoney,
  isNegativeMoney,
  isPositiveMoney,
  moneyLabel,
  moneyRemainder,
  roundedMoney,
  sumMoney,
} from "./money.js";
import { MoneyInput } from "./MoneyInput.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone } from "./timezone.js";

type ReportPeriod = BudgetReport["periods"][number];

/** A budget an amount can come out of or go into, by a value a select can hold. */
export type Movable = {
  key: string;
  name: string;
  planned: string;
  /** What is left of it, which is not what may be moved: that is what is planned. */
  left: string;
};

const keyOf = (side: { categoryId: string | null } | { groupId: string }) =>
  "groupId" in side ? `group:${side.groupId}` : `category:${side.categoryId}`;

const targetOf = (key: string) => {
  const [kind, id] = key.split(":") as [string, string];
  return { kind, id };
};

/**
 * The budgets of one period that hold an amount of their own.
 *
 * Not a category with no budget, which has nothing to take from or to add to,
 * and not a group that adds up its categories, whose amount is theirs.
 */
export const movableIn = (period: ReportPeriod): Movable[] => [
  ...period.groups.flatMap((group) =>
    group.limit === null || group.policy === "sum_of_children"
      ? []
      : [
          {
            key: keyOf({ groupId: group.groupId }),
            name: `${group.name} (group)`,
            planned: group.limit,
            left: group.remaining ?? group.limit,
          },
        ],
  ),
  ...period.rows.flatMap((row) =>
    row.limit === null || row.categoryId === null
      ? []
      : [
          {
            key: keyOf({ categoryId: row.categoryId }),
            name: row.category,
            planned: row.limit,
            left: row.remaining ?? row.limit,
          },
        ],
  ),
];

/** A move somebody has started: the period, and whichever side they pressed on. */
export type MoveStarted = {
  period: ReportPeriod;
  from?: string;
  to?: string;
  /** What the other side needs, where that is why it was pressed. */
  amount?: string;
};

/**
 * What a move would leave, said before it is made.
 *
 * More than is left may be moved, because a month's plan is somebody's to
 * change after the money has gone. It is never a surprise: the page says what
 * going past that leaves.
 */
export function moveInWords(
  { from, to, amount }: { from: Movable; to: Movable; amount: string },
  money: (amount: string) => string,
  when: string,
): { says: string; warns: string | null } | null {
  const after = moneyRemainder(from.planned, [amount]);
  const left = moneyRemainder(from.left, [amount]);
  if (after === null || left === null || !isPositiveMoney(amount)) return null;
  if (isNegativeMoney(after)) return null;
  return {
    says: `${from.name} goes from ${money(from.planned)} to ${money(after)}, and ${to.name} from ${money(to.planned)} to ${money(sumMoney([to.planned, amount]))}. The two still add up to the same amount for ${when}.`,
    warns: !isNegativeMoney(left)
      ? null
      : isNegativeMoney(from.left)
        ? `${from.name} is ${money(from.left.slice(1))} over already, and this leaves it ${money(left.slice(1))} over.`
        : `${from.name} has ${money(from.left)} left, so this leaves it ${money(left.slice(1))} over.`,
  };
}

/** Planned money from one budget to another, for one period and no other. */
export function BudgetMoveDialog({
  started,
  unit,
  onClose,
  onMoved,
}: {
  started: MoveStarted | null;
  unit: BudgetPeriodUnitName;
  onClose: () => void;
  onMoved: (move: BudgetMove) => void;
}) {
  const monthStarts = useMonthStarts();
  const [fields, setFields] = useState({ from: "", to: "", amount: "" });
  const keys = useRef(new Map<string, string>());
  useEffect(() => {
    // Seeded from the row that was pressed, and then the fields are the truth.
    if (started) {
      // oxlint-disable-next-line react/set-state-in-effect
      setFields({
        from: started.from ?? "",
        to: started.to ?? "",
        amount: started.amount ?? "",
      });
    }
  }, [started]);
  const move = useMutation({
    mutationFn: ({ period, from, to, amount }: MoveStarted & typeof fields) => {
      const [source, destination] = [targetOf(from), targetOf(to)];
      const request = {
        ...(source.kind === "group" ? { fromGroupId: source.id } : { fromCategoryId: source.id }),
        ...(destination.kind === "group"
          ? { toGroupId: destination.id }
          : { toCategoryId: destination.id }),
        currency: period.currency,
        periodUnit: unit,
        periodStart: period.periodStart,
        amount,
      };
      return api<BudgetMove>(
        "/api/v1/budget-moves",
        json({ ...request, idempotencyKey: retainedIdempotencyKey(keys.current, request) }),
      );
    },
    onSuccess: (moved) => {
      // The same fifty again next week is another move and not this one retried.
      keys.current.clear();
      onMoved(moved);
    },
  });
  const close = () => {
    if (move.isError) move.reset();
    onClose();
  };
  const period = started?.period;
  const choices = period ? movableIn(period) : [];
  const from = choices.find(({ key }) => key === fields.from);
  const to = choices.find(({ key }) => key === fields.to);
  const when = period ? periodInSentence(monthStarts, unit, period.periodStart) : "";
  const money = (amount: string) => roundedMoney(amount, period?.currency ?? "");
  const outcome =
    from && to && period ? moveInWords({ from, to, amount: fields.amount }, money, when) : null;
  const tooMuch =
    from !== undefined && isMoney(fields.amount) && compareMoney(fields.amount, from.planned) > 0;
  // One budget cannot be both, and the side just chosen is the one meant.
  const unless = (chosen: string, other: string) => (other === chosen ? "" : other);
  const takeFrom = (from: string) =>
    setFields((current) => ({ ...current, from, to: unless(from, current.to) }));
  const giveTo = (to: string) =>
    setFields((current) => ({ ...current, to, from: unless(to, current.from) }));
  const options = (
    <>
      <option value="">Choose a budget</option>
      {choices.map((choice) => (
        <option key={choice.key} value={choice.key}>
          {choice.name}
        </option>
      ))}
    </>
  );
  return (
    <Modal
      open={started !== null}
      title={period ? `Move an amount in ${when}` : "Move an amount"}
      description={`Both budgets change for ${when || "one period"} alone. No money moves between accounts, and the standing budgets stay as they are.`}
      onClose={close}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="budget-move" loading={move.isPending}>
            Move amount
          </Button>
        </>
      }
    >
      {period ? (
        <Form
          id="budget-move"
          className="form-grid"
          error={move.error}
          onSubmit={(event) => {
            event.preventDefault();
            if (!move.isPending) move.mutate({ period, ...fields });
          }}
        >
          <ErrorSummary error={move.error} />
          <RequiredNote />
          <Field
            label="Take it from"
            name={fields.from.startsWith("group:") ? "fromGroupId" : "fromCategoryId"}
          >
            <Select
              required
              autoFocus={started?.from === undefined}
              value={fields.from}
              onChange={(event) => takeFrom(event.target.value)}
            >
              {options}
            </Select>
          </Field>
          <Field
            label="Give it to"
            name={fields.to.startsWith("group:") ? "toGroupId" : "toCategoryId"}
          >
            <Select
              required
              autoFocus={started?.from !== undefined}
              value={fields.to}
              onChange={(event) => giveTo(event.target.value)}
            >
              {options}
            </Select>
          </Field>
          <Field
            label={moneyLabel("Amount", period.currency)}
            name="amount"
            {...(from
              ? { hint: `${from.name} plans ${money(from.planned)}, so that is the most.` }
              : {})}
            {...(tooMuch && from
              ? { error: `${from.name} plans ${money(from.planned)}, and this is more than that.` }
              : {})}
          >
            <MoneyInput
              required
              value={fields.amount}
              onChange={(amount) => setFields((current) => ({ ...current, amount }))}
            />
          </Field>
          {outcome ? <Note>{outcome.says}</Note> : null}
          {outcome?.warns ? <Alert kind="info">{outcome.warns}</Alert> : null}
        </Form>
      ) : null}
    </Modal>
  );
}

const MOVES_AT_ONCE = "50";

/**
 * What was moved in the periods on the page, so a move outlasts the visit it was
 * made on and can still be taken back.
 */
export function BudgetMoves({
  unit,
  start,
  end,
}: {
  unit: BudgetPeriodUnitName;
  start: string;
  end: string;
}) {
  const queryClient = useQueryClient();
  const timezone = useTimezone();
  const monthStarts = useMonthStarts();
  const [outcome, setOutcome] = useState("");
  const table = useRef<HTMLDivElement>(null);
  const moves = useInfiniteQuery({
    queryKey: ["budgets", "moves", unit, start, end],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api<Page<BudgetMove>>(
        `/api/v1/budget-moves?${queryString({
          periodUnit: unit,
          start,
          end,
          limit: MOVES_AT_ONCE,
          cursor: pageParam,
        })}`,
      ),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
  });
  const moveBack = useMutation({
    mutationFn: (move: BudgetMove) =>
      api<BudgetMove>(`/api/v1/budget-moves/${move.id}`, { ...json({}), method: "DELETE" }),
    onMutate: () => setOutcome(""),
    onSuccess: (move) => {
      setOutcome(
        `${roundedMoney(move.amount, move.currency)} moved back from ${move.to.name} to ${move.from.name} for ${periodInSentence(monthStarts, move.periodUnit, move.periodStart)}.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["budgets"] });
      void queryClient.invalidateQueries({ queryKey: ["forecast"] });
    },
  });
  const listed = moves.data?.pages.flatMap((page) => page.items) ?? [];
  if (moves.isError && !listed.length) {
    return <Alert>What was moved between budgets did not load. {moves.error.message}</Alert>;
  }
  if (!listed.length) return null;
  return (
    <section className="panel">
      <header className="panel-header">
        <h2>Moved between budgets</h2>
      </header>
      {moves.isError ? <Alert>{moves.error.message}</Alert> : null}
      {moveBack.isError ? <Alert takeFocus>{moveBack.error.message}</Alert> : null}
      {outcome ? (
        <Alert kind="success" takeFocus>
          {outcome}
        </Alert>
      ) : null}
      <div
        className="table-wrap"
        tabIndex={0}
        role="region"
        aria-label="Moved between budgets"
        ref={table}
      >
        <table className="data-table">
          <caption className="sr-only">Amounts moved from one budget to another</caption>
          <thead>
            <tr>
              <th scope="col">From</th>
              <th scope="col">To</th>
              <th scope="col" className="align-right">
                Amount
              </th>
              <th scope="col">For</th>
              <th scope="col">Moved</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {listed.map((move) => {
              const when = periodName(monthStarts, move.periodUnit, move.periodStart);
              const amount = roundedMoney(move.amount, move.currency);
              return (
                <tr key={move.id}>
                  <th scope="row">{move.from.name}</th>
                  <td>{move.to.name}</td>
                  <td className="align-right money">{amount}</td>
                  <td className="nowrap">{when}</td>
                  <td>
                    {formatTimestamp(move.movedAt, timezone)}{" "}
                    {move.movedBack ? <Badge tone="neutral">Moved back</Badge> : null}
                  </td>
                  <td className="row-actions">
                    {move.movedBack ? null : (
                      <button
                        type="button"
                        {...iconName(
                          `Move it back: ${amount} from ${move.to.name} to ${move.from.name}, ${when}`,
                        )}
                        disabled={moveBack.isPending}
                        onClick={() => moveBack.mutate(move)}
                      >
                        <Undo2 size={16} />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {moves.hasNextPage ? (
        <div className="pagination">
          <Button
            variant="ghost"
            loading={moves.isFetchingNextPage}
            onClick={() =>
              // The last press takes the button away with it (`web.md` 13.3).
              void moves
                .fetchNextPage()
                .then(({ hasNextPage }) => (hasNextPage ? undefined : table.current?.focus()))
            }
          >
            Show older moves
          </Button>
        </div>
      ) : null}
    </section>
  );
}

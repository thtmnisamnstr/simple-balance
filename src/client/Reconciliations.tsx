import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { subtractDecimalText } from "../shared/amounts.js";
import { liabilityAccountTypes, type PaginatedPage } from "../shared/domain.js";
import {
  agreedBalanceChanges,
  agreedBalanceSentence,
  type Reconciliation,
  type ReconciliationChange,
  type ReconciliationDetail,
  type ReconciliationKind,
  type ReconciliationList,
  TICKS_CHANGED,
} from "../shared/reconciliation.js";
import { api, json, queryString, type Account, type AccountBalanceSnapshot } from "./api.js";
import {
  Alert,
  Badge,
  Button,
  ErrorSummary,
  Field,
  Form,
  formatCount,
  Input,
  Modal,
  Note,
  ReadFailures,
  RequiredNote,
  Select,
  Skeleton,
} from "./components.js";
import { retainedIdempotencyKey } from "./idempotency.js";
import {
  balanceInWords,
  FIGURES,
  type LiabilitySide,
  formatDate,
  formatMoney,
  isMoney,
  isNegativeMoney,
  isPositiveMoney,
  isZeroMoney,
  moneyLabel,
  signedMoney,
} from "./money.js";
import { MoneyInput } from "./MoneyInput.js";
import { Link } from "./router.js";
import { useTimezone, useToday } from "./timezone.js";

/**
 * Agreeing an account with its bank, on the account's own page and on the page
 * where a statement is worked through.
 */

type AccountOf = Pick<Account, "id" | "name" | "type" | "currency">;

const withoutSign = (amount: string) => amount.replace(/^-/, "");
/** Nothing typed yet is on neither side, and the test below takes it for more than zero. */
const isMoreThanZero = (amount: string) => isMoney(amount) && isPositiveMoney(amount);

export const reconcilePath = (accountId: string, reconciliationId?: string) =>
  `/accounts/${accountId}/reconcile${reconciliationId ? `/${reconciliationId}` : ""}`;

/**
 * How many of an account's records one read asks for, which is more than fifteen
 * years of monthly statements. All of them, because which one to put right first
 * is the earliest that is out.
 */
const RECORDS_READ = 200;

export const useReconciliations = (accountId: string, enabled = true) =>
  useQuery({
    queryKey: ["accounts", accountId, "reconciliations"],
    queryFn: () =>
      api<ReconciliationList>(
        `/api/v1/accounts/${accountId}/reconciliations?${queryString({ page: "1", limit: String(RECORDS_READ) })}`,
      ),
    enabled,
  });

/**
 * One record, what changed in it and what is missing. It carries the
 * `accountType` its figures are to be worded by, for a program that has read
 * nothing else; every page here has the account.
 */
export const useReconciliation = (accountId: string, id: string | undefined) =>
  useQuery({
    queryKey: ["accounts", accountId, "reconciliations", id],
    queryFn: () => api<ReconciliationDetail>(`/api/v1/reconciliations/${id}`),
    enabled: Boolean(id),
  });

/** Everything a figure on an account may be read from, after an entry was written for it. */
export function useBooksChanged() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["accounts"] }),
      queryClient.invalidateQueries({ queryKey: ["transactions"] }),
      queryClient.invalidateQueries({ queryKey: ["summary"] }),
      queryClient.invalidateQueries({ queryKey: ["budgets"] }),
      queryClient.invalidateQueries({ queryKey: ["forecast"] }),
      queryClient.invalidateQueries({ queryKey: ["payees"] }),
    ]);
}

/**
 * What an account held on a day, typed as it is said: an amount owed on a card
 * or a loan, and otherwise the balance. Handed up in the ledger's sign.
 *
 * What is typed is kept here and not worked back out of what was handed up, so
 * an amount the field is still asking about keeps the words it was asked in.
 */
export function BalanceField({
  account,
  initial = "",
  name,
  onChange,
}: {
  account: AccountOf;
  initial?: string;
  name: string;
  onChange: (balance: string) => void;
}) {
  const owes = liabilityAccountTypes.has(account.type);
  const [typed, setTyped] = useState(owes ? withoutSign(initial) : initial);
  const [side, setSide] = useState<LiabilitySide>(isMoreThanZero(initial) ? "credit" : "owed");
  const say = (amount: string, on: LiabilitySide) => {
    setTyped(amount);
    setSide(on);
    onChange(owes && on === "owed" && isMoreThanZero(amount) ? `-${amount}` : amount);
  };
  return (
    <>
      {owes ? (
        <Field label="Balance type">
          <Select
            value={side}
            onChange={(event) => say(typed, event.target.value as LiabilitySide)}
          >
            <option value="owed">Amount owed</option>
            <option value="credit">Credit balance</option>
          </Select>
        </Field>
      ) : null}
      <Field
        label={moneyLabel(
          !owes ? "Balance" : side === "owed" ? "You owe" : "In credit",
          account.currency,
        )}
        name={name}
      >
        <MoneyInput
          required
          signed={!owes}
          value={typed}
          onChange={(amount) => say(amount, side)}
        />
      </Field>
    </>
  );
}

export const adjustingEntry = (difference: string, { name, currency }: AccountOf, date: string) =>
  `a balance adjustment of ${signedMoney(isNegativeMoney(difference) ? "−" : "+", withoutSign(difference), currency)} on ${name}, dated ${formatDate(date)}`;

export const ADJUSTING_MEANS =
  "It counts as neither income nor spending until you file it under a category.";

export function differenceInWords(account: AccountOf, difference: string) {
  const amount = formatMoney(withoutSign(difference), account.currency);
  return liabilityAccountTypes.has(account.type)
    ? `${amount} ${isNegativeMoney(difference) ? "more" : "less"} owed`
    : `${amount} ${isNegativeMoney(difference) ? "less" : "more"}`;
}

/**
 * Saying what an account holds, with no statement: one form, and the books are
 * made to agree as it is saved. What it will write is on it before that.
 */
function UpdateBalanceForm({
  account,
  onDone,
  onSaved,
}: {
  account: Account;
  onDone: () => void;
  onSaved: (message: string) => void;
}) {
  const today = useToday(useTimezone());
  const [date, setDate] = useState(today);
  const [balance, setBalance] = useState("");
  const keys = useRef(new Map<string, string>());
  const booksChanged = useBooksChanged();
  const held = useQuery({
    queryKey: ["accounts", account.id, "balances", "", date],
    queryFn: () =>
      api<AccountBalanceSnapshot>(
        `/api/v1/accounts/${account.id}/balances?${queryString({ end: date })}`,
      ),
    enabled: Boolean(date) && date >= account.openingDate && date <= today,
  });
  const inBooks = held.data?.ending.balance;
  const difference =
    inBooks !== undefined && isMoney(balance) ? subtractDecimalText(balance, inBooks) : null;
  const [agreed] =
    difference && !isZeroMoney(difference)
      ? agreedBalanceChanges([account], [], [{ accountId: account.id, date, amount: difference }])
      : [];
  const save = useMutation({
    mutationFn: () => {
      const request = { balance, date };
      return api<Reconciliation>(
        `/api/v1/accounts/${account.id}/stated-balances`,
        json({ ...request, idempotencyKey: retainedIdempotencyKey(keys.current, request) }),
      );
    },
    onSuccess: async (saved) => {
      await booksChanged();
      onSaved(
        `${account.name} is set to ${balanceInWords(account.type, saved.statementBalance, account.currency)} on ${formatDate(saved.statementDate)}. ${
          saved.adjustmentId
            ? "A balance adjustment was recorded for the difference."
            : "Your books said the same, so no entry was needed."
        }`,
      );
      onDone();
    },
  });
  return (
    <Form
      error={save.error}
      className="form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <ErrorSummary error={save.error} />
      <RequiredNote />
      <div className={liabilityAccountTypes.has(account.type) ? "three-columns" : "two-columns"}>
        <Field label="Day" name="date">
          <Input
            autoFocus
            type="date"
            required
            min={account.openingDate}
            max={today}
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </Field>
        <BalanceField account={account} name="balance" onChange={setBalance} />
      </div>
      <ReadFailures reads={[["balance on that day", held.error]]} />
      <Note>
        {inBooks === undefined
          ? "An entry for the difference makes your books agree, and nothing already in them is changed."
          : `Your books say ${balanceInWords(account.type, inBooks, account.currency)} at the end of that day. ${
              difference === null
                ? "An entry for the difference makes them agree, and nothing already in them is changed."
                : isZeroMoney(difference)
                  ? "That is the same, so no entry is recorded."
                  : `Saving records ${adjustingEntry(difference, account, date)}. ${ADJUSTING_MEANS}`
            }`}
      </Note>
      {agreed ? <Alert kind="info">{agreedBalanceSentence(agreed, FIGURES)}</Alert> : null}
      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" loading={save.isPending}>
          Update balance
        </Button>
      </div>
    </Form>
  );
}

export function agreedFacts({
  type,
  currency,
  reconciledTo,
  balanceSetTo,
  unreconciledCount,
}: Account): (readonly [label: string, said: string])[] {
  const left = unreconciledCount ?? 0;
  return [
    ...(reconciledTo
      ? [
          [
            "Reconciled to",
            `${formatDate(reconciledTo.date)}. ${
              left === 0
                ? "No entry since is left to check."
                : `${formatCount(left)} ${left === 1 ? "entry is" : "entries are"} left to check.`
            }`,
          ] as const,
        ]
      : []),
    ...(balanceSetTo
      ? [
          [
            "Balance set",
            `To ${balanceInWords(type, balanceSetTo.balance, currency)} on ${formatDate(balanceSetTo.date)}`,
          ] as const,
        ]
      : []),
  ];
}

const KIND_NAMES: Record<ReconciliationKind, string> = {
  statement: "Statement",
  stated: "Balance you set",
};

const isOut = (record: Reconciliation) =>
  record.finishedAt !== null && !isZeroMoney(record.difference);

export function RecordState({ record, currency }: { record: Reconciliation; currency: string }) {
  if (record.finishedAt === null) return <Badge tone="amber">Open</Badge>;
  if (isOut(record)) {
    return <Badge tone="red">Out by {formatMoney(withoutSign(record.difference), currency)}</Badge>;
  }
  return <Badge tone="green">Agrees</Badge>;
}

function changeInWords(change: ReconciliationChange, currency: string) {
  const said = (effect: NonNullable<ReconciliationChange["was"]>) =>
    `${signedMoney(isNegativeMoney(effect.amount) ? "−" : "+", withoutSign(effect.amount), currency)} on ${formatDate(effect.date)}`;
  if (!change.was) return `not there then, and ${said(change.is!)} now`;
  return change.is
    ? `${said(change.was)} then, and ${said(change.is)} now`
    : `${said(change.was)} then, and not on this account now`;
}

/**
 * A record that no longer comes to what was agreed: by how much, what changed,
 * and the one step that puts it right.
 */
export function OutOfLine({
  account,
  record,
  editable,
  onSettled,
  onReopened,
}: {
  account: AccountOf;
  record: Reconciliation;
  /** Not on an account that is archived or frozen, which refuses every change. */
  editable: boolean;
  onSettled: (message: string) => void;
  onReopened: () => void;
}) {
  const detail = useReconciliation(account.id, record.id);
  const booksChanged = useBooksChanged();
  const said = balanceInWords(account.type, record.statementBalance, account.currency);
  const day = formatDate(record.statementDate);
  const align = useMutation({
    mutationFn: () => {
      const request = { expectedVersion: record.version, difference: record.difference };
      return api<{ warnings?: string[] }>(`/api/v1/reconciliations/${record.id}/adjustment`, {
        ...json(request),
        method: "PUT",
      });
    },
    onSuccess: async ({ warnings = [] }) => {
      await booksChanged();
      onSettled([`${account.name} comes to ${said} on ${day} again.`, ...warnings].join(" "));
    },
    onError: booksChanged,
  });
  const reopen = useReopen(account, record, onReopened);
  const changes = detail.data?.changes;
  const ticksChanged = changes !== undefined && !isZeroMoney(changes.fromTicks);
  const canAlign =
    !detail.isPending &&
    !ticksChanged &&
    (record.kind === "stated" || record.adjustmentId !== null);
  const failure = align.error ?? reopen.error;
  return (
    <div className="proposed-review">
      <Alert kind="info">
        {`You ${record.kind === "statement" ? "reconciled" : "set the balance of"} ${account.name} to ${said} on ${day}. ${
          record.kind === "statement" ? "The entries you ticked for it" : "Your books"
        } now come to ${balanceInWords(account.type, record.bookBalance, account.currency)}.`}
      </Alert>
      <ReadFailures reads={[["changes", detail.error]]} />
      {changes?.count ? (
        <ul className="proposed-changes">
          {changes.rows.map((change) => {
            const { date } = (change.is ?? change.was)!;
            return (
              <li key={change.transactionId ?? "opening"}>
                <strong>
                  {change.transactionId ? (
                    <Link
                      to={{
                        pathname: "/transactions",
                        search: queryString({
                          accounts: change.is ? account.id : undefined,
                          start: date,
                          end: date,
                          preset: "custom",
                        }),
                      }}
                    >
                      {change.payee}
                    </Link>
                  ) : (
                    "Opening balance"
                  )}
                </strong>
                <p>{changeInWords(change, account.currency)}</p>
              </li>
            );
          })}
          {changes.count > changes.rows.length ? (
            <li>{`And ${formatCount(changes.count - changes.rows.length)} more.`}</li>
          ) : null}
        </ul>
      ) : changes ? (
        ticksChanged ? null : (
          <Note>
            No one entry explains the difference. This came with another ledger and was out already,
            or an entry was being saved as it was finished.
          </Note>
        )
      ) : detail.error ? null : (
        <Skeleton height={60} label="Looking for what changed…" />
      )}
      {ticksChanged ? <Note>{TICKS_CHANGED}</Note> : null}
      {failure ? <Alert takeFocus>{failure.message}</Alert> : null}
      {editable ? (
        <>
          <div className="form-actions">
            {record.kind === "statement" ? (
              <Button
                type="button"
                variant="secondary"
                loading={reopen.isPending}
                disabled={align.isPending}
                onClick={() => reopen.mutate()}
              >
                Reopen reconciliation
              </Button>
            ) : null}
            {canAlign ? (
              <Button
                type="button"
                loading={align.isPending}
                disabled={reopen.isPending}
                onClick={() => align.mutate()}
              >
                Bring adjustment into line
              </Button>
            ) : null}
          </div>
          {canAlign ? (
            <Note>
              {`Bringing it into line ${
                record.adjustmentId
                  ? "changes its balance adjustment"
                  : "records a balance adjustment"
              } by ${formatMoney(withoutSign(record.difference), account.currency)}, and leaves every other entry as it is.`}
            </Note>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/**
 * Opens a finished one again. The page is told at once and the lists are read
 * again behind it, so what is on screen is the record being worked on and never
 * the form for a new one.
 */
function useReopen(account: AccountOf, record: Reconciliation, onReopened: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<Reconciliation>(`/api/v1/reconciliations/${record.id}/finished`, {
        ...json({ expectedVersion: record.version }),
        method: "DELETE",
      }),
    onSuccess: (reopened) => {
      queryClient.setQueryData<ReconciliationDetail>(
        ["accounts", account.id, "reconciliations", record.id],
        (read) => read && { ...read, ...reopened },
      );
      onReopened();
      void queryClient.invalidateQueries({ queryKey: ["accounts"] });
    },
    onError: () => queryClient.invalidateQueries({ queryKey: ["accounts", account.id] }),
  });
}

/** The button for a finished one that still agrees; one that does not has it beside the rest. */
export function ReopenButton({
  account,
  record,
  onReopened,
  onRefused,
}: {
  account: AccountOf;
  record: Reconciliation;
  onReopened: () => void;
  onRefused: (error: Error) => void;
}) {
  const reopen = useReopen(account, record, onReopened);
  return (
    <Button
      type="button"
      variant="secondary"
      loading={reopen.isPending}
      onClick={() => reopen.mutate(undefined, { onError: onRefused })}
    >
      Reopen reconciliation
    </Button>
  );
}

const RECORDS_SHOWN = 6;

export function PastReconciliations({
  account,
  records,
  editable,
  onSettled,
  onReopened,
}: {
  account: Account;
  records: PaginatedPage<Reconciliation>;
  editable: boolean;
  onSettled: (message: string) => void;
  onReopened: (record: Reconciliation) => void;
}) {
  const [all, setAll] = useState(false);
  const { items, totalCount } = records;
  // The earliest, because a statement starts from where the one before it ended:
  // put that right and the ones after it usually are.
  const out = items.filter(isOut);
  const first = [...out].sort((a, b) => a.statementDate.localeCompare(b.statementDate))[0];
  const shown = all ? items : items.slice(0, RECORDS_SHOWN);
  const table = useRef<HTMLDivElement>(null);
  return (
    <section className="panel panel-stack" aria-labelledby="reconciliations-heading">
      <header className="section-title">
        <div>
          <h2 id="reconciliations-heading">Reconciliations</h2>
          <p>
            Each statement you checked this account against and each balance you set, and whether
            your books still match it.
          </p>
        </div>
      </header>
      {first ? (
        <>
          <OutOfLine
            key={first.id}
            account={account}
            record={first}
            editable={editable}
            onSettled={onSettled}
            onReopened={() => onReopened(first)}
          />
          {out.length > 1 ? (
            <Note>
              {`${formatCount(out.length)} of these are out. This is the earliest, so begin with it: a later one starts from where it ends.`}
            </Note>
          ) : null}
        </>
      ) : null}
      <div
        ref={table}
        className="table-wrap stacked-rows"
        tabIndex={0}
        role="region"
        aria-label={`Reconciliations of ${account.name}`}
      >
        <table className="data-table">
          <caption className="sr-only">Reconciliations of {account.name}, newest first</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Agreed with</th>
              <th scope="col" className="align-right">
                Balance
              </th>
              <th scope="col">Now</th>
              <th scope="col" className="align-right">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((record) => {
              const open = record.finishedAt === null;
              return (
                <tr key={record.id}>
                  <td className="nowrap">{formatDate(record.statementDate)}</td>
                  <th scope="row">{KIND_NAMES[record.kind]}</th>
                  <td className="align-right nowrap row-amount">
                    {balanceInWords(account.type, record.statementBalance, account.currency)}
                  </td>
                  <td>
                    <RecordState record={record} currency={account.currency} />
                  </td>
                  <td className="align-right">
                    <Link
                      to={open ? reconcilePath(account.id) : reconcilePath(account.id, record.id)}
                      aria-label={`${open ? "Continue" : "View"}: ${KIND_NAMES[record.kind].toLowerCase()}, ${formatDate(record.statementDate)}`}
                    >
                      {open ? "Continue" : "View"}
                    </Link>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {items.length > shown.length ? (
        <div>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              // The press takes the button away with it (`web.md` 13.3).
              setAll(true);
              table.current?.focus();
            }}
          >
            {`Show all ${formatCount(totalCount)}`}
          </Button>
        </div>
      ) : totalCount > items.length ? (
        <Note>{`The newest ${formatCount(items.length)} of ${formatCount(totalCount)} are listed.`}</Note>
      ) : null}
    </section>
  );
}

export function UpdateBalanceDialog({
  account,
  open,
  onClose,
  onSaved,
}: {
  account: Account;
  open: boolean;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Update balance"
      description={`Say what ${account.name} held at the end of a day, without a statement.`}
    >
      {open ? <UpdateBalanceForm account={account} onDone={onClose} onSaved={onSaved} /> : null}
    </Modal>
  );
}

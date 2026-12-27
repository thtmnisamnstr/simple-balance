import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ListChecks } from "lucide-react";
import { useRef, useState } from "react";
import { allTimeSearch } from "../date-range.js";
import { liabilityAccountTypes, type PaginatedPage } from "../../shared/domain.js";
import {
  agreedBalanceChanges,
  agreedBalanceSentence,
  looksLikeWrongSign,
  type Reconciliation,
  type ReconciliationDetail,
  type ReconciliationEntry,
  type StatementOffer,
} from "../../shared/reconciliation.js";
import { subtractDecimalText } from "../../shared/amounts.js";
import { ADJUSTMENT_LABEL } from "../../shared/adjustment.js";
import { api, json, queryString, type Account } from "../api.js";
import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorSummary,
  Field,
  Form,
  formatCount,
  Input,
  Modal,
  Note,
  PageHeader,
  Pagination,
  ReadFailures,
  RequiredNote,
  Select,
  SelectionBar,
  SelectionCheckbox,
  Skeleton,
  useConfirm,
} from "../components.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import {
  balanceInWords,
  FIGURES,
  formatDate,
  formatMoney,
  formatTimestamp,
  isNegativeMoney,
  isZeroMoney,
  signedMoney,
} from "../money.js";
import {
  ADJUSTING_MEANS,
  adjustingEntry,
  BalanceField,
  differenceInWords,
  OutOfLine,
  reconcilePath,
  RecordState,
  ReopenButton,
  useBooksChanged,
  useReconciliation,
  useReconciliations,
} from "../Reconciliations.js";
import { namesRecord, recordFailure } from "../record-address.js";
import { betweenPages, Link, Navigate, useLocation, useParams } from "../router.js";
import { amountSaid, useSaveOver } from "../save-over.js";
import { useTimezone, useToday } from "../timezone.js";
import { useFreeze } from "../writable-accounts.js";

const PAGE_SIZE = 100;
/** How many of the rows a file brought are named here, since the queue lists them all. */
const ROWS_NAMED = 5;

const withoutSign = (amount: string) => amount.replace(/^-/, "");
const entries = (count: number) => `${formatCount(count)} ${count === 1 ? "entry" : "entries"}`;
/** What an entry does to the account, signed as every movement is (`web.md` 10.1). */
const movement = (amount: string, currency: string) =>
  signedMoney(isNegativeMoney(amount) ? "−" : "+", withoutSign(amount), currency);

/**
 * What is chosen from the entries, as the request says it. The empty one is
 * everything, which is what keeps a printed page from naming it as a choice.
 */
const VIEWS = {
  "": { label: "All entries", ticked: undefined, inFile: undefined },
  unticked: { label: "Not ticked", ticked: "false", inFile: undefined },
  ticked: { label: "Ticked", ticked: "true", inFile: undefined },
  notInFile: { label: "Not in an imported file", ticked: undefined, inFile: "false" },
} as const;
type View = keyof typeof VIEWS;

const REOPENED = "Reopened. Its ticks and its entries are as they were.";

function StatementFields({
  account,
  date,
  balance,
  onDate,
  onBalance,
  first,
}: {
  account: Account;
  date: string;
  balance: string;
  onDate: (date: string) => void;
  onBalance: (balance: string) => void;
  /** In a dialog the cursor starts here; a page's own form leaves it alone. */
  first?: boolean;
}) {
  const today = useToday(useTimezone());
  return (
    <>
      <Note>Enter the last day the statement covers and the balance it gives for that day.</Note>
      <div className={liabilityAccountTypes.has(account.type) ? "three-columns" : "two-columns"}>
        <Field label="Statement date" name="statementDate">
          <Input
            autoFocus={first}
            type="date"
            required
            min={account.openingDate}
            max={today}
            value={date}
            onChange={(event) => onDate(event.target.value)}
          />
        </Field>
        <BalanceField
          account={account}
          name="statementBalance"
          initial={balance}
          onChange={onBalance}
        />
      </div>
    </>
  );
}

function offerSentence(
  account: Account,
  { balance, date, entriesThrough, fileName }: StatementOffer,
) {
  return `Your bank’s file says ${balanceInWords(account.type, balance, account.currency)} on ${formatDate(date)} (${fileName}).${
    entriesThrough !== null && entriesThrough < date
      ? ` Its last entry is dated ${formatDate(entriesThrough)}, so that is what the account held when the file was made.`
      : ""
  }`;
}

function StartForm({
  account,
  offer,
  onStarted,
}: {
  account: Account;
  offer: StatementOffer | null;
  onStarted: () => void;
}) {
  const queryClient = useQueryClient();
  const [statementDate, setStatementDate] = useState("");
  const [statementBalance, setStatementBalance] = useState("");
  // The balance field keeps what was typed, so filling it in draws it afresh.
  const [filled, setFilled] = useState(0);
  const start = useMutation({
    mutationFn: () =>
      api<Reconciliation>(
        `/api/v1/accounts/${account.id}/reconciliations`,
        json({ statementDate, statementBalance }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["accounts", account.id] });
      onStarted();
    },
    // Another tab may have started one, and then there is a page for it.
    onError: () => queryClient.invalidateQueries({ queryKey: ["accounts", account.id] }),
  });
  const last = account.reconciledTo;
  return (
    <Form
      error={start.error}
      className="panel form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        start.mutate();
      }}
    >
      <ErrorSummary error={start.error} />
      <RequiredNote />
      {last ? (
        <Note>
          {`Last reconciled to ${balanceInWords(account.type, last.balance, account.currency)} on ${formatDate(last.date)}. Choose a statement that ends after that day.`}
        </Note>
      ) : null}
      {offer ? (
        <Alert kind="info">
          {offerSentence(account, offer)}
          <div className="alert-action">
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setStatementDate(offer.date);
                setStatementBalance(offer.balance);
                setFilled((times) => times + 1);
              }}
            >
              Use this balance
            </Button>
          </div>
        </Alert>
      ) : null}
      <StatementFields
        key={filled}
        account={account}
        date={statementDate}
        balance={statementBalance}
        onDate={setStatementDate}
        onBalance={setStatementBalance}
      />
      <div className="form-actions">
        <Button type="submit" loading={start.isPending}>
          Start reconciliation
        </Button>
      </div>
    </Form>
  );
}

function StatementForm({
  account,
  record,
  onDone,
}: {
  account: Account;
  record: Reconciliation;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [statementDate, setStatementDate] = useState(record.statementDate);
  const [statementBalance, setStatementBalance] = useState(record.statementBalance);
  const statementSaid = (of: Pick<Reconciliation, "statementDate" | "statementBalance">) => ({
    "statement date": of.statementDate,
    "statement balance": amountSaid(of.statementBalance),
  });
  const saveOver = useSaveOver<Reconciliation>(statementSaid);
  const save = useMutation({
    mutationFn: () =>
      saveOver(
        `/api/v1/reconciliations/${record.id}`,
        record,
        { statementDate, statementBalance },
        statementSaid({ statementDate, statementBalance }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["accounts", account.id] });
      onDone();
    },
    onError: () => queryClient.invalidateQueries({ queryKey: ["accounts", account.id] }),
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
      <StatementFields
        first
        account={account}
        date={statementDate}
        balance={statementBalance}
        onDate={setStatementDate}
        onBalance={setStatementBalance}
      />
      <Note>
        An earlier date takes the ticks off entries dated after it. Your other ticks stay.
      </Note>
      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" loading={save.isPending}>
          Save statement
        </Button>
      </div>
    </Form>
  );
}

function MissingFromBooks({
  account,
  detail: { imported, waiting, thrownOut, statementDate },
}: {
  account: Account;
  detail: ReconciliationDetail;
}) {
  if (imported === null) {
    return (
      <Note>
        No bank file has been imported for this account, so this page cannot list what is on the
        statement and not in your books. Look down the statement for anything that is not below.
      </Note>
    );
  }
  const stops =
    imported.through !== null && imported.through < statementDate
      ? `The files imported for this account stop at ${formatDate(imported.through)}, so look down the statement for anything after that.`
      : null;
  if (!waiting.count && !thrownOut.count) {
    return <Note>Every line of the files imported for this account is in your books. {stops}</Note>;
  }
  const listed = ({ count, rows }: ReconciliationDetail["waiting"]) => (
    <ul className="proposed-changes">
      {rows.slice(0, ROWS_NAMED).map((row) => (
        <li key={row.id}>
          <strong>{row.payee ?? "No payee"}</strong>
          <p>
            {[
              row.date ? formatDate(row.date) : null,
              row.amount === null ? null : movement(row.amount, account.currency),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </li>
      ))}
      {count > ROWS_NAMED ? <li>{`And ${formatCount(count - ROWS_NAMED)} more.`}</li> : null}
    </ul>
  );
  return (
    <section className="panel panel-stack" aria-labelledby="missing-heading">
      <header className="section-title">
        <div>
          <h2 id="missing-heading">In a file and not in your books</h2>
          <p>Rows from an import or waiting in Staged, with no entry here to tick.</p>
        </div>
      </header>
      {waiting.count ? (
        <>
          <Note>
            {`${formatCount(waiting.count)} ${waiting.count === 1 ? "row is" : "rows are"} waiting for review. Commit what belongs here and it joins the entries below. `}
            <Link
              to={{
                pathname: "/staged",
                search: allTimeSearch(queryString({ accounts: account.id })),
              }}
            >
              Go to Staged
            </Link>
          </Note>
          {listed(waiting)}
        </>
      ) : null}
      {thrownOut.count ? (
        <>
          <Note>
            {`${formatCount(thrownOut.count)} ${thrownOut.count === 1 ? "row was" : "rows were"} deleted, or moved to another account. If the statement has ${thrownOut.count === 1 ? "it" : "one of them"}, put it back or add it as an entry.`}
          </Note>
          {listed(thrownOut)}
        </>
      ) : null}
      {stops ? <Note>{stops}</Note> : null}
    </section>
  );
}

function Unexplained({ detail }: { detail: ReconciliationDetail }) {
  const { counts, waiting, thrownOut, imported } = detail;
  const left = [
    counts.unticked ? `${entries(counts.unticked)} up to that day not ticked` : null,
    waiting.count
      ? `${formatCount(waiting.count)} ${waiting.count === 1 ? "row" : "rows"} waiting in Staged`
      : null,
    thrownOut.count
      ? `${formatCount(thrownOut.count)} ${thrownOut.count === 1 ? "row" : "rows"} from a file deleted, or moved to another account`
      : null,
    counts.notInFile ? `${entries(counts.notInFile)} that no imported file has` : null,
  ].filter((one) => one !== null);
  return left.length ? (
    <>
      <Note>Any of these may be the difference:</Note>
      <ul className="ledger-import-notes">
        {left.map((one) => (
          <li key={one}>{one}</li>
        ))}
      </ul>
    </>
  ) : (
    <Note>
      {imported === null
        ? "Every entry up to that day is ticked, so the statement has something your books do not."
        : "Every entry up to that day is ticked and nothing from a file is left out, so the statement has something neither shows."}
    </Note>
  );
}

function EntryTable({
  account,
  page,
  finished,
  onTick,
}: {
  account: Account;
  page: PaginatedPage<ReconciliationEntry>;
  /** A record that is finished lists what was ticked, and nothing in it can be. */
  finished: boolean;
  onTick?: (entry: ReconciliationEntry, ticked: boolean) => void;
}) {
  const name = finished ? "Entries on the statement" : "Entries to tick";
  return (
    <div className="table-wrap stacked-rows" tabIndex={0} role="region" aria-label={name}>
      <table className="data-table">
        <caption className="sr-only">
          {name}, {account.name}, oldest first
        </caption>
        <thead>
          <tr>
            {onTick ? (
              <th scope="col" className="checkbox-cell">
                <span className="sr-only">On the statement</span>
              </th>
            ) : null}
            <th scope="col">Date</th>
            <th scope="col">Payee</th>
            <th scope="col">Details</th>
            <th scope="col" className="align-right">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {page.items.map((entry, index) => {
            const amount = movement(entry.amount, account.currency);
            return (
              <tr key={entry.transactionId}>
                {onTick ? (
                  <td className="checkbox-cell">
                    <SelectionCheckbox
                      aria-label={`${entry.payee}, ${formatDate(entry.date)}, ${amount} is on the statement`}
                      checked={entry.ticked}
                      data-selection-home={index === 0 ? "" : undefined}
                      onChange={(event) => onTick(entry, event.target.checked)}
                    />
                  </td>
                ) : null}
                <td className="nowrap">{formatDate(entry.date)}</td>
                <th scope="row">
                  {entry.payee}
                  {entry.description ? (
                    <span className="table-subtitle">{entry.description}</span>
                  ) : null}
                </th>
                <td>
                  <div className="entry-says">
                    {entry.adjustment ? <Badge>{ADJUSTMENT_LABEL}</Badge> : null}
                    {entry.afterStatement ? <Badge tone="amber">After the statement</Badge> : null}
                    {entry.inFile === false ? <Badge>Not in an imported file</Badge> : null}
                  </div>
                </td>
                <td
                  className={`align-right nowrap money${isNegativeMoney(entry.amount) ? " withdrawal" : " deposit"}`}
                >
                  {amount}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Worksheet({
  account,
  detail,
  editable,
  say,
}: {
  account: Account;
  detail: ReconciliationDetail;
  editable: boolean;
  say: (text: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const booksChanged = useBooksChanged();
  const keys = useRef(new Map<string, string>());
  const [view, setView] = useState<View>("");
  const [page, setPage] = useState(1);
  const [refused, setRefused] = useState<Error | null>(null);
  const adjusting = useConfirm<string>();
  const { id } = detail;
  const open = detail.finishedAt === null;
  const working = open && editable;
  const { ticked, inFile } = VIEWS[open ? view : "ticked"];
  const { narrowed, ways } = emptyScreen([{ set: open && view !== "", clear: "show all entries" }]);
  const list = useQuery({
    queryKey: ["accounts", account.id, "reconciliations", id, "entries", ticked, inFile, page],
    queryFn: () =>
      api<PaginatedPage<ReconciliationEntry>>(
        `/api/v1/reconciliations/${id}/entries?${queryString({ ticked, inFile, page: String(page), limit: String(PAGE_SIZE) })}`,
      ),
    placeholderData: (previous) => previous,
  });
  // One after another, whichever button started them, so an answer that arrives
  // is always about more than the one before it.
  const scope = { id: `reconciliation-${id}` };
  const answered = (record: Reconciliation) =>
    queryClient.setQueryData<ReconciliationDetail>(
      ["accounts", account.id, "reconciliations", id],
      (read) => read && { ...read, ...record },
    );

  type Tick = { entry: ReconciliationEntry; ticked: boolean };
  /** One entry's box, in every view of the list that has been read. */
  const showTicked = ({ entry, ticked }: Tick) =>
    queryClient.setQueriesData<PaginatedPage<ReconciliationEntry>>(
      { queryKey: ["accounts", account.id, "reconciliations", id, "entries"] },
      (read) =>
        read && {
          ...read,
          items: read.items.map((one) =>
            one.transactionId === entry.transactionId ? { ...one, ticked } : one,
          ),
        },
    );
  const tick = useMutation({
    scope,
    mutationKey: ["reconciliation-ticks", id],
    mutationFn: ({ entry, ticked }: Tick) =>
      api<Reconciliation>(`/api/v1/reconciliations/${id}/entries`, {
        ...json({ ticked, transactionIds: [entry.transactionId] }),
        method: "PUT",
      }),
    // The box answers the press and the figures answer the server.
    onMutate: async (pressed) => {
      say(null);
      setRefused(null);
      // A read that began before this press knows nothing of it. Not one for a
      // page still on its way, which has nothing to go back to.
      if (!list.isPlaceholderData) {
        await queryClient.cancelQueries({
          queryKey: ["accounts", account.id, "reconciliations", id, "entries"],
        });
      }
      showTicked(pressed);
    },
    onSuccess: (record, pressed) => {
      // Again, because this waited its turn, and what it waited for reads the
      // list when it ends: ticking everything put back a box unticked while it
      // ran, on an entry the server then unticked. Not over a later press of the
      // same box, which is still to be sent.
      const pressedSince = queryClient
        .getMutationCache()
        .findAll({ mutationKey: ["reconciliation-ticks", id], status: "pending" })
        .map(({ state }) => state.variables as Tick)
        .some((one) => one !== pressed && one.entry.transactionId === pressed.entry.transactionId);
      if (!pressedSince) showTicked(pressed);
      answered(record);
    },
    onError: (error) => {
      setRefused(error);
      return queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id, "entries"],
      });
    },
    onSettled: () => {
      if (queryClient.isMutating({ mutationKey: ["reconciliation-ticks", id] }) > 1) return;
      // The row stays where it is under a view it no longer belongs to, with the
      // box still under the finger that pressed it. The other views are read
      // again when they are next opened.
      void queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id, "entries"],
        refetchType: "none",
      });
      void queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id],
        exact: true,
      });
    },
  });

  const tickAll = useMutation({
    scope,
    mutationFn: async (ticked: boolean) => {
      // One request does ten thousand, so a longer list is asked for again for as
      // long as asking does something.
      for (let left = Number.POSITIVE_INFINITY; ;) {
        const record = await api<Reconciliation>(`/api/v1/reconciliations/${id}/entries`, {
          ...json({ ticked, all: true }),
          method: "PUT",
        });
        const { counts } = await api<ReconciliationDetail>(`/api/v1/reconciliations/${id}`);
        const remaining = ticked ? counts.unticked : counts.ticked;
        if (remaining === 0 || remaining >= left) return record;
        left = remaining;
      }
    },
    onMutate: () => {
      say(null);
      setRefused(null);
    },
    onSuccess: answered,
    onError: setRefused,
    onSettled: async (_record, error, ticked) => {
      await queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id],
      });
      // With nothing left to tick the button is disabled, and lets go of focus.
      const read = queryClient.getQueryData<ReconciliationDetail>([
        "accounts",
        account.id,
        "reconciliations",
        id,
      ]);
      if (!error && ticked && read?.counts.unticked === 0)
        say(`Every entry up to ${day} is ticked.`);
    },
  });

  const finish = useMutation({
    scope,
    mutationFn: (difference: string) => {
      const request = {
        expectedVersion: detail.version,
        difference,
        adjust: !isZeroMoney(difference),
      };
      return api<Reconciliation>(
        `/api/v1/reconciliations/${id}/finished`,
        json({ ...request, idempotencyKey: retainedIdempotencyKey(keys.current, request) }),
      );
    },
    onMutate: () => {
      say(null);
      setRefused(null);
    },
    onSuccess: async (record, difference) => {
      answered(record);
      say(
        `${account.name} is reconciled to ${balanceInWords(account.type, record.statementBalance, account.currency)} on ${formatDate(record.statementDate)}.${
          isZeroMoney(difference) ? "" : " A balance adjustment was recorded for the difference."
        }`,
      );
      await booksChanged();
    },
    onError: (error) => {
      setRefused(error);
      return queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id],
      });
    },
  });

  const flip = useMutation({
    scope,
    mutationFn: () => {
      const request = {
        expectedVersion: detail.version,
        statementBalance: subtractDecimalText("0", detail.statementBalance),
      };
      return api<Reconciliation>(`/api/v1/reconciliations/${id}`, {
        ...json(request),
        method: "PUT",
      });
    },
    onSuccess: (record) => {
      answered(record);
      say(
        `The statement balance is ${balanceInWords(account.type, record.statementBalance, account.currency)} now.`,
      );
      void queryClient.invalidateQueries({ queryKey: ["accounts", account.id] });
    },
    onError: (error) => {
      setRefused(error);
      return queryClient.invalidateQueries({
        queryKey: ["accounts", account.id, "reconciliations", id],
      });
    },
  });

  const matches = isZeroMoney(detail.difference);
  const day = formatDate(detail.statementDate);
  const [agreed] = agreedBalanceChanges(
    [account],
    [],
    [{ accountId: account.id, date: detail.statementDate, amount: detail.difference }],
  );
  const choose = (next: View) => {
    setView(next);
    setPage(1);
  };

  return (
    <>
      {refused ? <Alert takeFocus>{refused.message}</Alert> : null}
      {detail.finishedAt !== null && !matches ? (
        <section className="panel panel-stack" aria-label="What has changed since">
          <OutOfLine
            account={account}
            record={detail}
            editable={editable}
            onSettled={say}
            onReopened={() => say(REOPENED)}
          />
        </section>
      ) : null}
      {open ? (
        <SelectionBar
          summary={
            matches
              ? "Nothing left to find"
              : `${formatMoney(withoutSign(detail.difference), account.currency)} left to find`
          }
          notes={
            <span>
              {`Statement ${balanceInWords(account.type, detail.statementBalance, account.currency)} · ticked ${balanceInWords(account.type, detail.bookBalance, account.currency)}`}
            </span>
          }
        >
          {working ? (
            <Button
              type="button"
              loading={finish.isPending}
              onClick={() => {
                const settle = () => finish.mutate(detail.difference);
                if (matches) settle();
                else adjusting.ask(detail.difference, settle);
              }}
            >
              Finish reconciliation
            </Button>
          ) : null}
        </SelectionBar>
      ) : null}
      {open ? (
        <>
          {looksLikeWrongSign(detail.statementBalance, detail.bookBalance) ? (
            <section className="panel panel-stack" aria-label="Check the sign">
              <Note>
                {`The difference is about twice the balance, which is what a wrong sign looks like. Did the statement say ${balanceInWords(account.type, subtractDecimalText("0", detail.statementBalance), account.currency)}?`}
              </Note>
              {working ? (
                <div>
                  <Button
                    type="button"
                    variant="secondary"
                    loading={flip.isPending}
                    onClick={() => flip.mutate()}
                  >
                    Change sign
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}
          <MissingFromBooks account={account} detail={detail} />
        </>
      ) : null}
      {detail.kind === "stated" ? null : (
        <>
          {open ? (
            <div className="filter-bar">
              <Select
                aria-label="Entries to show"
                value={view}
                onChange={(event) => choose(event.target.value as View)}
              >
                {(Object.keys(VIEWS) as View[])
                  .filter((one) => one !== "notInFile" || detail.imported !== null)
                  .map((one) => (
                    <option key={one} value={one}>
                      {VIEWS[one].label}
                    </option>
                  ))}
              </Select>
              {working ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    loading={tickAll.isPending && tickAll.variables}
                    disabled={!detail.counts.unticked}
                    disabledReason="Everything up to this date is ticked."
                    onClick={() => tickAll.mutate(true)}
                  >
                    Tick everything up to this date
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    loading={tickAll.isPending && !tickAll.variables}
                    onClick={() => tickAll.mutate(false)}
                  >
                    Clear ticks
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}
          <ReadFailures reads={[["entries", list.error]]} />
          {list.data?.items.length ? (
            <section className="table-card" aria-busy={list.isPlaceholderData}>
              <EntryTable
                account={account}
                page={list.data}
                finished={!open}
                {...(working
                  ? {
                      onTick: (entry: ReconciliationEntry, ticked: boolean) =>
                        tick.mutate({ entry, ticked }),
                    }
                  : {})}
              />
              <Pagination
                page={list.data.page}
                pageSize={PAGE_SIZE}
                totalCount={list.data.totalCount}
                totalPages={list.data.totalPages}
                onPageChange={setPage}
                itemLabel={{ one: "entry", many: "entries" }}
                busy={list.isPlaceholderData}
              />
            </section>
          ) : list.error ? null : list.data ? (
            <EmptyState
              icon={ListChecks}
              title={
                narrowed ? "No entries match" : open ? "Nothing to tick" : "No entry was ticked"
              }
              body={
                narrowed
                  ? waysOut(ways)
                  : open
                    ? `No entry on this account is dated up to ${day} and still to be checked. If the balance does not agree, add what is missing, or finish with a balance adjustment.`
                    : "The opening balance was all there was to agree."
              }
              guide={narrowed ? undefined : "balance-your-checking-account"}
            />
          ) : (
            <Skeleton height={320} label="Loading entries…" />
          )}
        </>
      )}
      <ConfirmDialog
        open={adjusting.open}
        title="Finish with a balance adjustment"
        description={`The statement says ${differenceInWords(account, adjusting.value ?? "0")} than what is ticked.`}
        confirmLabel="Record adjustment"
        confirmVariant="primary"
        onConfirm={adjusting.confirm}
        onCancel={adjusting.cancel}
      >
        <div className="form-grid">
          <Unexplained detail={detail} />
          <Note>
            {`Finishing records ${adjustingEntry(adjusting.value ?? "0", account, detail.statementDate)}. ${ADJUSTING_MEANS} Nothing already in your books is changed.`}
          </Note>
          {agreed ? <Alert kind="info">{agreedBalanceSentence(agreed, FIGURES)}</Alert> : null}
          <Note>Your ticks are saved, so you can also leave this and come back to it.</Note>
        </div>
      </ConfirmDialog>
    </>
  );
}

export default function ReconcilePage() {
  const { accountId = "", reconciliationId } = useParams<{
    accountId: string;
    reconciliationId?: string;
  }>();
  const location = useLocation();
  const queryClient = useQueryClient();
  const timezone = useTimezone();
  const accounts = useQuery({
    queryKey: ["accounts"],
    queryFn: () => api<Account[]>("/api/v1/accounts"),
  });
  const { refusal } = useFreeze(accounts.data);
  const [refused, setRefused] = useState<Error | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  const findable = namesRecord(accountId);
  const account = useQuery({
    queryKey: ["accounts", accountId],
    queryFn: () => api<Account>(`/api/v1/accounts/${accountId}`),
    enabled: findable,
  });
  // The address of one names it. Without that it is the open one, and where
  // none is open, the form that starts one.
  const records = useReconciliations(accountId, findable && !reconciliationId);
  const openOne = records.data?.items.find((record) => record.finishedAt === null);
  // The one that was open here stays on the page once it is finished.
  const [working, setWorking] = useState<string | null>(null);
  const id = reconciliationId ?? openOne?.id ?? working ?? undefined;
  const detail = useReconciliation(accountId, id && namesRecord(id) ? id : undefined);
  const [said, setSaid] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const discarding = useConfirm<ReconciliationDetail>();

  const discard = useMutation({
    mutationFn: (record: Reconciliation) =>
      api(`/api/v1/reconciliations/${record.id}`, {
        ...json({ expectedVersion: record.version }),
        method: "DELETE",
      }),
    onMutate: () => {
      setSaid(null);
      setRefused(null);
    },
    onSuccess: async (_answer, record) => {
      // Only the list, because the record itself would be asked for once more
      // while it is still on screen and answer that there is none.
      await queryClient.invalidateQueries({
        queryKey: ["accounts", accountId, "reconciliations"],
        exact: true,
      });
      setWorking(null);
      setGone(record.id);
      setSaid(`The reconciliation to ${formatDate(record.statementDate)} was discarded.`);
    },
    onError: (error) => {
      setRefused(error);
      return queryClient.invalidateQueries({ queryKey: ["accounts", accountId] });
    },
  });
  const known = account.data;
  const record = detail.data?.accountId === accountId ? detail.data : undefined;

  const open = record?.finishedAt === null;
  const editable = Boolean(known) && !known?.archivedAt && !known?.frozen;
  const starting = editable && !id && Boolean(records.data);
  const header = (
    <>
      <Link
        className="back-link"
        to={{ pathname: `/accounts/${accountId}`, search: betweenPages(location.search) }}
      >
        <ArrowLeft size={16} /> {known?.name ?? "Account"}
      </Link>
      <PageHeader
        eyebrow={record && !open ? known?.name : undefined}
        title={
          !record || open
            ? `Reconcile ${known?.name ?? "account"}`
            : record.kind === "stated"
              ? `Balance set on ${formatDate(record.statementDate)}`
              : `Statement of ${formatDate(record.statementDate)}`
        }
        description={
          starting
            ? "Check this account against a statement from your bank. Enter its date and its balance, then tick the entries that are on it."
            : record && !open
              ? record.kind === "stated"
                ? "The balance you set that day, and whether your books still match it."
                : "What you checked against this statement, and whether your books still match it."
              : known && !editable
                ? "Where this account is checked against a statement from your bank."
                : "Tick the entries your statement has, until nothing is left to find. Your ticks are saved as you make them."
        }
        actions={
          record && known ? (
            open ? (
              <>
                {editable ? (
                  <Button type="button" variant="secondary" onClick={() => setChanging(true)}>
                    Change statement
                  </Button>
                ) : null}
                {/* Taken back off an account put away with one open, too. */}
                {known.frozen ? null : (
                  <Button
                    type="button"
                    variant="ghost"
                    loading={discard.isPending}
                    onClick={() => discarding.ask(record, () => discard.mutate(record))}
                  >
                    Discard reconciliation
                  </Button>
                )}
              </>
            ) : (
              <>
                <RecordState record={record} currency={known.currency} />
                {editable && record.kind === "statement" && isZeroMoney(record.difference) ? (
                  <ReopenButton
                    account={known}
                    record={record}
                    onReopened={() => setSaid(REOPENED)}
                    onRefused={setRefused}
                  />
                ) : null}
              </>
            )
          ) : undefined
        }
      />
    </>
  );

  const failure =
    (known
      ? null
      : recordFailure({
          id: accountId,
          error: account.error,
          what: "account",
          list: { to: "/accounts", label: "Accounts" },
        })) ??
    (reconciliationId && !record
      ? recordFailure({
          // One of another account's is not at this address either.
          id: detail.data ? "" : reconciliationId,
          error: detail.error,
          what: "reconciliation",
          list: { to: "/accounts", label: "Accounts" },
        })
      : null);
  if (failure) {
    return (
      <>
        {header}
        {failure}
      </>
    );
  }
  if (reconciliationId && reconciliationId === gone) {
    return <Navigate to={reconcilePath(accountId)} replace />;
  }
  const loading = !known || (id ? !record && !detail.error : records.isPending);

  return (
    <>
      {header}
      {said ? (
        <Alert kind="success" takeFocus>
          {said}
        </Alert>
      ) : null}
      {refused ? <Alert takeFocus>{refused.message}</Alert> : null}
      <ReadFailures
        reads={[
          ["reconciliations", records.error],
          ["reconciliation", detail.error],
        ]}
      />
      {known && !editable ? (
        <Note>
          {known.archivedAt ? (
            <>
              This account is archived, so it cannot be reconciled. Restore it from{" "}
              <Link to="/accounts?archived=1">Accounts</Link> first.
            </>
          ) : (
            <>
              {refusal(known.name)} <Link to="/accounts">Go to Accounts</Link>
            </>
          )}
        </Note>
      ) : null}
      {loading ? <Skeleton height={320} label="Loading the reconciliation…" /> : null}
      {known && record ? (
        <>
          <dl className="fact-list">
            <div>
              <dt>{record.kind === "stated" ? "Date" : "Statement date"}</dt>
              <dd>{formatDate(record.statementDate)}</dd>
            </div>
            <div>
              <dt>{record.kind === "stated" ? "Balance" : "Statement balance"}</dt>
              <dd>{balanceInWords(known.type, record.statementBalance, known.currency)}</dd>
            </div>
            {record.finishedAt ? (
              <div>
                <dt>{record.kind === "stated" ? "Set" : "Finished"}</dt>
                <dd>{formatTimestamp(record.finishedAt, timezone)}</dd>
              </div>
            ) : null}
            {record.adjustmentId ? (
              <div>
                <dt>{ADJUSTMENT_LABEL}</dt>
                <dd>
                  <Link
                    to={{
                      pathname: "/transactions",
                      search: queryString({
                        accounts: accountId,
                        start: record.statementDate,
                        end: record.statementDate,
                        preset: "custom",
                      }),
                    }}
                  >
                    Entries on {formatDate(record.statementDate)}
                  </Link>
                </dd>
              </div>
            ) : null}
          </dl>
          <Worksheet
            key={record.id}
            account={known}
            detail={record}
            editable={editable}
            say={(text) => {
              // Finished, it is no longer the open one the address leads to.
              setWorking(record.id);
              setSaid(text);
            }}
          />
          <Modal
            open={changing && open && editable}
            onClose={() => setChanging(false)}
            title="Change statement"
            description="Correct the date or the balance you entered."
          >
            {changing ? (
              <StatementForm account={known} record={record} onDone={() => setChanging(false)} />
            ) : null}
          </Modal>
          <ConfirmDialog
            open={discarding.open}
            title="Discard this reconciliation?"
            description={`The ticks made for ${formatDate(record.statementDate)} are taken off and the reconciliation is gone. Your entries stay as they are${record.adjustmentId ? ", and so does the balance adjustment it recorded" : ""}. This cannot be undone.`}
            confirmLabel="Discard reconciliation"
            onConfirm={discarding.confirm}
            onCancel={discarding.cancel}
          />
        </>
      ) : null}
      {starting && known && records.data ? (
        <StartForm
          account={known}
          offer={records.data.offer}
          onStarted={() => setSaid("Reconciliation started. Tick what is on the statement.")}
        />
      ) : null}
    </>
  );
}

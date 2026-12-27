import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  accountTypeLabels,
  userAccountTypes,
  liabilityAccountTypes,
  MAX_TRANSACTION_LEGS,
  onlyMovesMoney,
  payeeListQuerySchema,
  recurrenceFrequencies,
  recurrenceOrdinals,
  recurrenceScheduleSchema,
  resolveEntrySide,
  templateNotificationSchema,
  type CategoryKind,
  type DraftAccountField,
  type EntryType,
  type RecurrenceFrequencyName,
  type RecurrenceOrdinal,
  type RecurrenceSchedule,
  type TemplateNotification,
  type UserAccountType,
  type TransactionDraft,
  type TransactionTemplateDraft,
  type TransactionType,
} from "../shared/domain.js";
import {
  addDays,
  clockTimeIn,
  latestOwed,
  nextKeptOccurrenceAfter,
  nextOccurrenceAfter,
  proposalFloorSwallows,
  scheduleCursor,
  type RecurrencePosition,
  weekdayOf,
} from "../shared/recurrence-dates.js";
import {
  api,
  ApiClientError,
  json,
  type Account,
  type AuthPublicOptions,
  type Category,
  type Recurrence,
  type StagedTransaction,
  type Transaction,
  type TransactionTemplate,
} from "./api.js";
import {
  Alert,
  Button,
  ErrorSummary,
  Form,
  Field,
  Input,
  Note,
  RequiredNote,
  Select,
  Textarea,
  useFieldDescribedBy,
} from "./components.js";
import {
  agreedBalanceChanges,
  agreedBalanceSentence,
  type Movement,
  movementsOf,
} from "../shared/reconciliation.js";
import { ADJUSTMENT_LABEL, resolveOtherHalf } from "../shared/adjustment.js";
import { useDebounced } from "./debounce.js";
import { LoanTermsFields, loanTermsOf, loanTermsSent } from "./Loan.js";
import { MoneyInput } from "./MoneyInput.js";
import { InterestOffer, PartAccount, type InterestAsk } from "./SplitAccounts.js";
import {
  partAmount,
  partFields,
  partProblem,
  partsKept,
  splitRemainder,
  withRest,
} from "./split-parts.js";
import {
  amountForInput,
  compareMoney,
  FIGURES,
  type LiabilitySide,
  formatDate,
  formatTime,
  isMoney,
  isNegativeMoney,
  isPositiveMoney,
  isZeroMoney,
  moneyLabel,
  shownMoney,
} from "./money.js";
import {
  asCategoryKind,
  draftForTransactionForm,
  saysSomething,
  type RecurrenceShapeSeed,
  type TransactionFormLeg,
} from "./staged-draft.js";
import {
  hasTags,
  joinedTags,
  linksSent,
  tagChoice,
  tagsSent,
  type TagChoice,
} from "./tag-choice.js";
import { LinksInput, TagsInput } from "./tags.js";
import { currencyOptionLabel, currencyOptions } from "./select-options.js";
import { calendarDateInTimezone, useTimezone, useToday } from "./timezone.js";
import { retainedIdempotencyKey } from "./idempotency.js";
import { accountSaid, entrySaid, recurrenceSaid, templateSaid, useSaveOver } from "./save-over.js";
import { cleanHumanName, normalizeHumanName } from "../shared/names.js";

/** Whether a transaction form writes to the books or to the staging queue. */
type SaveMode = "commit" | "stage";

// Keys for legs the server has not named yet. A counter, not an id: it only
// has to be unique within one page's lifetime, and it exists so a removed
// middle row does not re-key the rows behind it.
let legKeySeed = 0;
const nextLegKey = () => `leg-${(legKeySeed += 1)}`;

/** The notes with a part's own put after them, for a split that is one category again. */
const joinedNotes = (notes: string, note: string) =>
  note.trim() ? [notes.trim(), note.trim()].filter(Boolean).join("\n") : notes;

/** What going on will do to a balance somebody has agreed. It never stops anybody. */
export function AgreedBalanceWarning({ sentences }: { sentences: readonly (string | null)[] }) {
  const said = sentences.filter(Boolean).join(" ");
  return said ? <Alert kind="info">{said}</Alert> : null;
}

const agreedSentences = (changes: ReturnType<typeof agreedBalanceChanges>) =>
  changes.map((change) => agreedBalanceSentence(change, FIGURES));

export function AccountForm({
  account,
  defaultCurrency,
  onSaved,
  onDone,
}: {
  account?: Account;
  defaultCurrency: string;
  /** Told what was written, once it is, for the page to say so. */
  onSaved?: (saved: Account) => void;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const timezone = useTimezone();
  const [name, setName] = useState(account?.name ?? "");
  const [type, setType] = useState<UserAccountType>(account?.type ?? "checking");
  const [currency, setCurrency] = useState(account?.currency ?? defaultCurrency);
  const [openingDate, setOpeningDate] = useState(
    () => account?.openingDate ?? calendarDateInTimezone(new Date(), timezone),
  );
  const [openingBalance, setOpeningBalance] = useState(() => {
    if (!account) return "0";
    const stored = amountForInput(account.openingBalance, account.currency);
    return liabilityAccountTypes.has(account.type) ? stored.replace(/^-/, "") : stored;
  });
  const [liabilityBalanceKind, setLiabilityBalanceKind] = useState<LiabilitySide>(
    account && liabilityAccountTypes.has(account.type) && isPositiveMoney(account.openingBalance)
      ? "credit"
      : "owed",
  );
  const [institution, setInstitution] = useState(account?.institution ?? "");
  const [notes, setNotes] = useState(account?.notes ?? "");
  // On by default, and on for a card. A card is inside the budget's perimeter
  // because spending on one empties an envelope; leaving cards out would say
  // there is more money to assign than there is.
  const [inBudget, setInBudget] = useState(account?.inBudget ?? true);
  const [loanTerms, setLoanTerms] = useState(() => loanTermsOf(account));

  const changeAccountType = (nextType: UserAccountType) => {
    // Text that is still a question keeps its sign and goes on being asked
    // about. Taking the minus off "-1,234" left "1,234" with nothing said of it.
    const settled = isMoney(openingBalance);
    const wasLiability = liabilityAccountTypes.has(type);
    const willBeLiability = liabilityAccountTypes.has(nextType);

    if (settled && wasLiability && !willBeLiability) {
      const magnitude = openingBalance.replace(/^-/, "");
      setOpeningBalance(
        liabilityBalanceKind === "owed" && isPositiveMoney(magnitude) ? `-${magnitude}` : magnitude,
      );
    } else if (settled && !wasLiability && willBeLiability) {
      if (isNegativeMoney(openingBalance)) {
        setLiabilityBalanceKind("owed");
      } else if (isPositiveMoney(openingBalance)) {
        setLiabilityBalanceKind("credit");
      }
      setOpeningBalance(openingBalance.replace(/^-/, ""));
    }

    setType(nextType);
  };

  const liability = liabilityAccountTypes.has(type);
  const openingMagnitude = openingBalance.replace(/^-/, "");
  const signedOpening =
    liability && liabilityBalanceKind === "owed"
      ? isPositiveMoney(openingMagnitude)
        ? `-${openingMagnitude}`
        : openingMagnitude
      : liability
        ? openingMagnitude
        : openingBalance;
  // The opening balance is part of every balance after it, one somebody
  // reconciled to among them.
  const agreed =
    account && openingDate && isMoney(signedOpening)
      ? agreedBalanceChanges(
          [account],
          [{ accountId: account.id, date: account.openingDate, amount: account.openingBalance }],
          [{ accountId: account.id, date: openingDate, amount: signedOpening }],
        )
      : [];

  const saveOver = useSaveOver<Account>(accountSaid);
  const mutation = useMutation({
    mutationFn: async () => {
      const { interestRate, loanPayment, loanPaymentExtras, interestCompounding } =
        loanTermsSent(loanTerms);
      const payload = {
        name,
        type,
        currency: currency.toUpperCase(),
        openingDate,
        openingBalance: signedOpening,
        institution: institution || null,
        notes: notes || null,
        inBudget,
        ...(type === "loan"
          ? { interestRate, loanPayment, loanPaymentExtras, interestCompounding }
          : {}),
      };
      return account
        ? saveOver(`/api/v1/accounts/${account.id}`, account, payload, accountSaid(payload))
        : api<Account>("/api/v1/accounts", json(payload));
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      await queryClient.invalidateQueries({ queryKey: ["summary"] });
      // Budgets and the forecast read the same postings; without these two
      // the Budgets page showed pre-mutation figures for its staleTime.
      await queryClient.invalidateQueries({ queryKey: ["budgets"] });
      await queryClient.invalidateQueries({ queryKey: ["forecast"] });
      // An entry is listed with its accounts' names in it.
      await queryClient.invalidateQueries({ queryKey: ["transactions"] });
      // The session carries how much of the plan's account allowance is used,
      // and this is the only place an account is created. Without it the
      // New account button stays offered after the last one the plan allows,
      // and the person finds out by being refused.
      await queryClient.invalidateQueries({ queryKey: ["session"] });
      onSaved?.(saved);
      onDone();
    },
    // A refusal means another tab or an agent got here first. Without this the
    // form reopened on the same old version and was refused again, until a
    // reload.
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey: ["accounts"] });
      await queryClient.invalidateQueries({ queryKey: ["session"] });
    },
  });

  return (
    <Form
      error={mutation.error}
      className="form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate();
      }}
    >
      <ErrorSummary error={mutation.error} />
      <RequiredNote />
      <Field label="Account name" name="name">
        <Input
          autoFocus
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Everyday checking"
        />
      </Field>
      <div className="two-columns">
        <Field label="Account type" name="type">
          <Select
            value={type}
            onChange={(event) => changeAccountType(event.target.value as UserAccountType)}
          >
            {userAccountTypes.map((value) => (
              <option key={value} value={value}>
                {accountTypeLabels[value]}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="Currency or crypto asset"
          hint="Fixed once this account is in use"
          name="currency"
        >
          <Select required value={currency} onChange={(event) => setCurrency(event.target.value)}>
            {currencyOptions(currency).map((option) => (
              <option key={option} value={option}>
                {currencyOptionLabel(option)}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className={liabilityAccountTypes.has(type) ? "three-columns" : "two-columns"}>
        <Field label="Opening date" name="openingDate">
          <Input
            type="date"
            required
            value={openingDate}
            onChange={(event) => setOpeningDate(event.target.value)}
          />
        </Field>
        {liabilityAccountTypes.has(type) ? (
          <Field label="Starting balance type">
            <Select
              value={liabilityBalanceKind}
              onChange={(event) => setLiabilityBalanceKind(event.target.value as LiabilitySide)}
            >
              <option value="owed">Amount owed</option>
              <option value="credit">Credit balance</option>
            </Select>
          </Field>
        ) : null}
        <Field
          label={moneyLabel(
            liabilityAccountTypes.has(type) ? "Starting amount" : "Opening balance",
            currency,
          )}
          name="openingBalance"
        >
          <MoneyInput
            required
            signed={!liabilityAccountTypes.has(type)}
            value={openingBalance}
            onChange={setOpeningBalance}
          />
        </Field>
      </div>
      {type === "loan" ? (
        <LoanTermsFields terms={loanTerms} currency={currency} onChange={setLoanTerms} />
      ) : null}
      <Field label="Institution" optional name="institution">
        <Input
          value={institution}
          onChange={(event) => setInstitution(event.target.value)}
          placeholder="Your bank or card issuer"
        />
      </Field>
      <Field label="Notes" optional name="notes">
        <Textarea value={notes} onChange={(event) => setNotes(event.target.value)} rows={3} />
      </Field>
      <label className="check-label">
        <input
          type="checkbox"
          checked={inBudget}
          onChange={(event) => setInBudget(event.target.checked)}
        />
        The budget is about the money in this account
      </label>
      <Note>
        On for everything by default, cards included: spending on a card empties an envelope, so
        leaving cards out would say there is more money to assign than there is. Turn it off for
        something the budget should not see, such as a retirement account. It changes no balance and
        no report.
      </Note>
      <AgreedBalanceWarning sentences={agreedSentences(agreed)} />
      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" loading={mutation.isPending}>
          {account ? "Save account" : "Create account"}
        </Button>
      </div>
    </Form>
  );
}

const NO_PAYEES: readonly string[] = [];

/**
 * The payees already here that go with what is being typed, most used first.
 *
 * It waits for a pause, a shorter one than a search's because nothing on screen
 * is replaced by it. Each answer is worked out over every entry in the ledger,
 * and a request at each letter asked for that eight times to read "Groceries".
 */
export function usePayeeSuggestions(typed: string, enabled = true) {
  const search = useDebounced(typed.trim(), 150);
  // Longer than any payee can be, and so than anything to suggest.
  const askable = payeeListQuerySchema.safeParse({ search }).success;
  const suggestions = useQuery({
    queryKey: ["payees", "suggestions", search.toLowerCase()],
    queryFn: () => api<string[]>(`/api/v1/payees/suggestions?search=${encodeURIComponent(search)}`),
    enabled: enabled && askable,
    placeholderData: (previous) => previous,
  });
  return (askable && suggestions.data) || NO_PAYEES;
}

/**
 * The payee field, with the suggestions and the snap-to-existing-spelling
 * behavior that keeps a ledger from growing three spellings of one store. Its
 * own component because the template editor needs exactly this and a second
 * copy would be a second answer to "what counts as the same payee".
 */
export function PayeeInput({
  value,
  onChange,
  onCommit,
  onCancel,
  ariaLabel,
  required = false,
  autoFocus = false,
}: {
  value: string;
  onChange: (next: string) => void;
  /** For the queue's inline cells, whose input has no <label> around it. */
  ariaLabel?: string;
  /**
   * For the queue's click-to-edit cells, which have no Save button: called
   * with the final snapped spelling on blur. A form leaves both of these out
   * and commits on its own submit, as it always has.
   */
  onCommit?: (finalValue: string) => void;
  onCancel?: () => void;
  required?: boolean;
  autoFocus?: boolean;
}) {
  const listId = useId();
  const payees = usePayeeSuggestions(value);
  const matching = (candidate: string) =>
    payees.find((suggestion) => normalizeHumanName(suggestion) === normalizeHumanName(candidate));
  return (
    <>
      <Input
        autoFocus={autoFocus}
        required={required}
        aria-label={ariaLabel}
        list={listId}
        value={value}
        // As typed, whatever it matches on the way. Two names are one here once
        // case and spacing are set aside, so "Gas " is the "Gas" already in the
        // ledger, and putting that spelling in at the keystroke took away the
        // space somebody was typing "Gas Station" through.
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => {
          const snapped = matching(value) ?? value.trim().replace(/\s+/gu, " ");
          onChange(snapped);
          // The snapped spelling travels with the commit rather than being
          // read back from state, which one render later would still hold the
          // unsnapped keystrokes.
          onCommit?.(snapped);
        }}
        onKeyDown={(event) => {
          // Enter is deliberately not a commit: picking from the datalist
          // lands on Enter too, and committing on the keydown raced the
          // picked spelling — the category picker learned the same lesson.
          // Blur commits; Escape cancels.
          if (event.key === "Escape") onCancel?.();
        }}
        placeholder="Merchant, employer, person…"
      />
      <datalist id={listId}>
        {payees.map((suggestion) => (
          <option key={suggestion} value={suggestion} />
        ))}
      </datalist>
    </>
  );
}

export function draftFromTransaction(transaction: Transaction): TransactionDraft {
  const from = (amount: string | null | undefined) =>
    amountForInput(amount!, transaction.sourceCurrency ?? "");
  const to = (amount: string | null | undefined) =>
    amountForInput(amount!, transaction.destinationCurrency ?? "");
  // The legs are the counter-account side, so in the currency of the account
  // the money left or arrived at; a transfer is never split.
  const leg = transaction.type === "deposit" ? to : from;
  const common = {
    date: transaction.date,
    description: transaction.description ?? null,
    payee: transaction.payee,
    categoryId: transaction.categoryId,
    // Each leg carries the id it has to be sent back under, or editing one
    // would replace it with a new leg and retire the one it stood for.
    ...(transaction.legs.length
      ? {
          legs: transaction.legs.map((part) => ({
            id: part.id,
            categoryId: part.categoryId,
            ...(part.accountId ? { accountId: part.accountId, externalId: part.externalId } : {}),
            amount: leg(part.amount),
            note: part.note,
            tagIds: part.tags?.map((tag) => tag.id),
          })),
        }
      : {}),
    notes: transaction.notes,
    tagIds: transaction.tags?.map((tag) => tag.id),
    links: transaction.links,
    externalId: transaction.externalId,
    destinationExternalId: transaction.destinationExternalId,
    // Not shown and not edited, and sent back all the same: the save replaces
    // the entry whole, so one it left out was one the edit took off.
    templateId: transaction.templateId,
  };
  if (transaction.type === "deposit") {
    return {
      type: "deposit",
      toAccountId: transaction.destinationAccountId!,
      amount: to(transaction.destinationAmount),
      adjustment: transaction.adjustment,
      ...common,
    };
  }
  if (transaction.type === "withdrawal") {
    return {
      type: "withdrawal",
      fromAccountId: transaction.sourceAccountId!,
      amount: from(transaction.sourceAmount),
      adjustment: transaction.adjustment,
      ...common,
    };
  }
  return {
    type: "transfer",
    fromAccountId: transaction.sourceAccountId!,
    toAccountId: transaction.destinationAccountId!,
    sourceAmount: from(transaction.sourceAmount),
    destinationAmount: to(transaction.destinationAmount),
    ...common,
  };
}

const transactionTypeOptions: {
  type: TransactionType;
  label: string;
  icon: typeof ArrowDownLeft;
  description: string;
}[] = [
  {
    type: "withdrawal",
    label: "Withdrawal",
    icon: ArrowUpRight,
    description: "Money spent or removed",
  },
  {
    type: "deposit",
    label: "Deposit",
    icon: ArrowDownLeft,
    description: "Money received or added",
  },
  {
    type: "transfer",
    label: "Transfer",
    icon: ArrowLeftRight,
    description: "Move money between accounts",
  },
];

/**
 * The accounts a select may offer.
 *
 * Live ones, plus any archived account this record already points at, and both
 * halves matter. Offering every archived account lets somebody choose one the
 * write will refuse: the rule on the server is that an archived reference is
 * kept, never newly made, so rerouting to a closed account fails on save with
 * "One or more accounts are unavailable". Offering none of them hides the account
 * an existing record already uses, and a select whose value matches no option
 * renders blank while still holding the id — which reads as an empty required
 * field that somehow submits.
 *
 * One rule in one place because there were three, and they had already drifted:
 * two filtered archived accounts out and the third did not, so the same closed
 * account was offered on one screen and hidden on another.
 */
function selectableAccounts(accounts: Account[], ...referenced: (string | undefined)[]) {
  const kept = new Set(referenced.filter((id): id is string => Boolean(id)));
  // Frozen answers to the same rule as archived, and for the same reason: the
  // server refuses a new entry on one and keeps an entry that already names
  // it, so offering it would be offering a choice the save refuses, and
  // dropping it would hide the account an open entry is already filed under.
  return accounts.filter(
    (account) => (!account.archivedAt && !account.frozen) || kept.has(account.id),
  );
}

/**
 * What is said beside an account a form is holding that is frozen, or nothing.
 *
 * `selectableAccounts` keeps one the record already names, so a clone, a
 * template or a recurrence started from a frozen account's row showed it chosen
 * like any other, and only the refusal said otherwise.
 */
const frozenNote = (accounts: Account[], id: string, consequence: string) => {
  const account = accounts.find((one) => one.id === id && one.frozen);
  return account
    ? `“${account.name}” is frozen, so ${consequence}. Choose another account.`
    : undefined;
};

/**
 * A category as a template or a recurrence is sent one: its id, or the name of
 * one that may not be here yet.
 *
 * An id keeps the name stored beside it. Nothing reads that name while the id
 * answers, but leaving it out changed what was stored, so a save nobody had
 * typed into wrote a new version.
 */
function categorySent(
  chosen: { categoryId: string; categoryName: string },
  stored: readonly ({ categoryId?: string | null; categoryName?: string | null } | undefined)[],
) {
  const { categoryId } = chosen;
  const categoryName = categoryId
    ? stored.find((one) => one?.categoryId === categoryId)?.categoryName
    : chosen.categoryName.trim();
  return {
    ...(categoryId ? { categoryId } : {}),
    ...(categoryName ? { categoryName } : {}),
  };
}

/**
 * The accounts a form goes on naming when its type changes.
 *
 * A deposit and a withdrawal show one account each and hold two, so changing the
 * type swapped the one on screen for the one behind it — on a stored entry,
 * whichever account happened to be first in the list. The account on screen is
 * the one somebody chose, and it moves to the side the new type reads.
 *
 * `other` answers for the second account of a transfer that has only been given
 * one: a suggestion on a new entry, and blank on anything already stored, where
 * filling it in would be a choice nobody made.
 */
function carryAccounts(
  from: TransactionType | "",
  to: TransactionType | "",
  held: { fromAccountId: string; toAccountId: string },
  other: (chosen: string) => string = () => "",
) {
  if (from === to || !from || !to) return held;
  const chosen = from === "deposit" ? held.toAccountId : held.fromAccountId;
  if (to === "withdrawal") return { ...held, fromAccountId: chosen };
  if (to === "deposit") {
    return { ...held, toAccountId: from === "transfer" ? held.toAccountId : chosen };
  }
  const second = from === "deposit" ? held.fromAccountId : held.toAccountId;
  const paired = second && second !== chosen ? second : other(chosen);
  return from === "deposit"
    ? { fromAccountId: paired, toAccountId: chosen }
    : { fromAccountId: chosen, toAccountId: paired };
}

/**
 * The transaction type, as one control rather than three copies of it.
 *
 * Two shapes, because there are two behaviors. A template may hold no type at
 * all, and clicking the chosen one again is how somebody says so — which a radio
 * cannot express, since a radio has no way to become unset. That shape is a group
 * of toggles reporting `aria-pressed`.
 *
 * Where a type is always set it is a real radio group, and a real radio group
 * owes the keyboard more than a row of buttons does: the group is one tab stop
 * rather than three, and the arrows move the choice inside it. These were three
 * buttons each claiming `role="radio"` with none of that, so a screen reader was
 * told to expect arrow keys that did nothing and the tab key walked through every
 * option on the way past.
 */
type TransactionTypeChoiceProps =
  // Only the shape that permits no type can report one, so the two are separate
  // rather than one signature widened to fit both. A caller whose state cannot
  // hold "" is then not asked to handle it.
  | {
      allowNone: true;
      value: TransactionType | "";
      onChange: (type: TransactionType | "") => void;
    }
  | {
      allowNone?: false;
      value: TransactionType;
      onChange: (type: TransactionType) => void;
    };

function TransactionTypeChoice(props: TransactionTypeChoiceProps) {
  const { value, allowNone = false } = props;
  const onChange = props.onChange as (type: TransactionType | "") => void;
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const chosenIndex = transactionTypeOptions.findIndex((option) => option.type === value);

  const moveTo = (index: number) => {
    const count = transactionTypeOptions.length;
    const next = ((index % count) + count) % count;
    onChange(transactionTypeOptions[next]!.type);
    // Selection follows focus, which is what a radio group does, so the focus has
    // to travel with it or the next arrow press starts from where it was.
    buttons.current[next]?.focus();
  };

  const STEPS: Record<string, number> = {
    ArrowRight: 1,
    ArrowDown: 1,
    ArrowLeft: -1,
    ArrowUp: -1,
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = STEPS[event.key];
    if (step) {
      event.preventDefault();
      moveTo((chosenIndex < 0 ? 0 : chosenIndex) + step);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      moveTo(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveTo(transactionTypeOptions.length - 1);
    }
  };

  return (
    // The handler and the interactive role arrive together, both gated on the
    // same `allowNone`, so the element carrying a key handler is always a
    // radiogroup. The rule reads the two attributes separately and cannot see
    // that they agree.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className="transaction-type-grid"
      role={allowNone ? "group" : "radiogroup"}
      aria-label="Transaction type"
      onKeyDown={allowNone ? undefined : onKeyDown}
    >
      {transactionTypeOptions.map((option, index) => {
        const Icon = option.icon;
        const chosen = value === option.type;
        return (
          <button
            type="button"
            key={option.type}
            ref={(node) => {
              buttons.current[index] = node;
            }}
            className={`transaction-type ${chosen ? "selected" : ""}`}
            {...(allowNone
              ? { "aria-pressed": chosen }
              : {
                  role: "radio",
                  "aria-checked": chosen,
                  // One tab stop for the whole group: the chosen option, or the
                  // first when nothing is chosen yet.
                  tabIndex: chosen || (chosenIndex < 0 && index === 0) ? 0 : -1,
                })}
            onClick={() => onChange(allowNone && chosen ? "" : option.type)}
          >
            <Icon size={19} />
            <span>
              <strong>{option.label}</strong>
              <small>{option.description}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * What makes a category out of a name that has none behind it yet.
 *
 * Not always the button under the picker: a row, a template and a recurring
 * transaction all keep the name, and told that saving would add it, people went
 * looking for it on Categories.
 */
type CategoryAddedBy = "save" | "stage" | "commit" | "template" | "templates" | "proposal";

const CATEGORY_ADDED_BY: Record<CategoryAddedBy, string> = {
  save: "Saving",
  stage: "Staging these rows",
  commit: "Committing this",
  template: "An entry made from this template",
  templates: "Nothing is added now. The first entry made from one of these",
  proposal: "Committing a proposal",
};

/**
 * Naming a category rather than creating one first.
 *
 * There is no button here. What the person typed travels with the transaction
 * and the server settles it on save: an existing name matches whatever its
 * capitalization, and only a genuinely new one becomes a new category. That is
 * also why the field is controlled from above rather than holding its own copy
 * of the text, which used to be discarded every time the category list
 * refetched.
 */
export function CategoryPicker({
  categories,
  categoryId,
  categoryName,
  onChange,
  addedBy,
  ariaLabel,
  autoFocus = false,
  disabled = false,
}: {
  categories: Category[];
  categoryId: string;
  categoryName: string;
  onChange: (categoryId: string, categoryName: string) => void;
  addedBy: CategoryAddedBy;
  /** For a mass edit, whose control is drawn before anybody asks to set it. */
  disabled?: boolean;
  /** For the queue's inline cells, whose input has no <label> around it. */
  ariaLabel?: string;
  autoFocus?: boolean;
}) {
  const listId = useId();
  const compatible = useMemo(
    () =>
      // Kind no longer narrows this list. A category that runs against the
      // direction is a refund rather than a mistake, and hiding it was how the
      // picker made one impossible to enter. What it costs is that the list is
      // longer; what the filter cost was a whole shape of entry.
      categories.filter((category) => !category.archivedAt || category.id === categoryId),
    [categories, categoryId],
  );

  const normalized = normalizeHumanName(categoryName);
  // Live categories only: an archived one's id is refused by a create, while
  // its NAME revives it by design — so a typed name that only an archived
  // category answers to must travel as the name.
  const matching = (name: string) =>
    categories.find(
      (category) =>
        !category.archivedAt && normalizeHumanName(category.name) === normalizeHumanName(name),
    );
  // What the server will actually store. The hint below is a preview of the
  // result, so it has to be the server's own function rather than a
  // hand-rolled near-match: without the NFKC step this previewed a ligature
  // the server would not store.
  const cleaned = cleanHumanName(categoryName);
  // Deliberately every category, not just the ones matching the direction. A
  // name filed under the other side still names something that exists, and an
  // entry running against it is a refund: the server files it against that
  // category and leaves the category's kind alone. Filtering here is what made
  // a refund impossible to enter.
  const existing =
    matching(categoryName) ??
    categories.find((category) => normalizeHumanName(category.name) === normalized);
  // What will become of the name, pointed at by the input as well as shown
  // beside it, so a screen reader hears whether a new category is about to be
  // made — the one consequence of this field nobody can undo by retyping.
  const noteId = useId();
  const note =
    normalized && !existing
      ? `${CATEGORY_ADDED_BY[addedBy]} will add “${cleaned}” as a new category.`
      : normalized && existing && !categoryId
        ? // Brought back on purpose, and said here because the list above leaves
          // it out: the name is one somebody typed from memory, and nothing else
          // on the form says there was such a category or that it was put away.
          // Not "saving will": a template or a schedule saved restores nothing
          // until a transaction comes of it.
          existing.archivedAt
          ? `“${existing.name}” is archived. Filing a transaction under it restores it.`
          : `Will use your existing “${existing.name}”.`
        : null;
  const describedBy = useFieldDescribedBy(note ? noteId : undefined);

  return (
    <div className="category-picker">
      <Input
        list={listId}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        autoFocus={autoFocus}
        disabled={disabled}
        value={categoryName}
        onChange={(event) => {
          const next = event.target.value;
          // The id as soon as the name matches and the text as it was typed,
          // for the reason `PayeeInput` gives: a match on the way to a longer
          // name is not the end of the typing.
          onChange(matching(next)?.id ?? "", next);
        }}
        onBlur={() => {
          // The spelling already in the ledger once the field is left, so it
          // shows what the entry will actually be filed under.
          const match = matching(categoryName);
          if (match && match.name !== categoryName) onChange(match.id, match.name);
        }}
        placeholder="Type to search or add"
      />
      <datalist id={listId}>
        {compatible.map((category) => (
          <option key={category.id} value={category.name} />
        ))}
      </datalist>
      {note ? <small id={noteId}>{note}</small> : null}
    </div>
  );
}

/** What a new category can be, as each direction of an entry says it, its own first. */
type KindAnswer = readonly [CategoryKind, string];
const kindAnswers: Record<EntryType, readonly [KindAnswer, KindAnswer]> = {
  deposit: [
    ["income", "Money you earned"],
    ["expense", "A refund of money you spent"],
  ],
  withdrawal: [
    ["expense", "Money you spent"],
    ["income", "Paying back money you earned"],
  ],
};

/**
 * Which kind a category that does not exist yet is created as.
 *
 * Asked wherever one can be named, in the same words, because the direction of
 * the entry naming it only guesses: a refund into a spending category nobody has
 * made yet runs the other way.
 */
export function CategoryKindQuestion({
  name,
  type,
  kind,
  splitNoteId,
  onChange,
}: {
  name: string;
  type: EntryType;
  kind: CategoryKind;
  /**
   * In a split, the line saying which two answers exclude each other. Only there
   * is the third offered, which fits beside either of them.
   */
  splitNoteId?: string;
  onChange: (kind: CategoryKind) => void;
}) {
  const group = useId();
  const answers: KindAnswer[] = [...kindAnswers[type]];
  if (splitNoteId || kind === "both") {
    answers.push(["both", "Either, depending on the transaction"]);
  }
  return (
    <>
      {/* The question on screen, and the group named by it. It was only an
          `aria-label`, so a sighted person met two radio buttons under the
          category with nothing saying what they were choosing between. */}
      <span className="radio-question" id={`${group}-question`}>
        {`What kind of category is “${name}”?`}
      </span>
      <div
        className="radio-row"
        role="radiogroup"
        aria-labelledby={`${group}-question`}
        aria-describedby={splitNoteId}
      >
        {answers.map(([answer, label]) => (
          <label className="check-label" key={answer}>
            <input
              type="radio"
              name={group}
              checked={kind === answer}
              onChange={() => onChange(answer)}
            />
            {label}
          </label>
        ))}
      </div>
    </>
  );
}

/**
 * What a new name in a split is to be made as: the first answer a part naming it
 * holds, and the entry's own where none does.
 *
 * By name and not by part, because the first part to name a category makes it
 * for the rest, so two parts holding two answers for one name would show one of
 * them and do the other.
 */
const kindByName = (legs: readonly TransactionFormLeg[], fallback: CategoryKind) => {
  const answered = new Map<string, CategoryKind>();
  for (const leg of legs) {
    const kind = asCategoryKind(leg.categoryKind);
    const name = normalizeHumanName(leg.categoryName);
    if (kind && !answered.has(name)) answered.set(name, kind);
  }
  return (name: string) => answered.get(normalizeHumanName(name)) ?? fallback;
};

/** Legs with one name's answer on every part that names it. */
const withKindFor = (legs: TransactionFormLeg[], name: string, categoryKind: CategoryKind) =>
  legs.map((leg) =>
    normalizeHumanName(leg.categoryName) === normalizeHumanName(name)
      ? { ...leg, categoryKind }
      : leg,
  );

/**
 * That question once for each new name, however many parts of a split have it.
 *
 * Once for the whole entry could not say that one new category takes either
 * kind of money and the other only one, so an agent could save that split and a
 * person could not.
 */
function CategoryKindQuestions({
  named,
  type,
  inSplit,
  onAnswer,
}: {
  named: readonly { name: string; kind: CategoryKind }[];
  type: EntryType;
  inSplit: boolean;
  onAnswer: (name: string, kind: CategoryKind) => void;
}) {
  const asked = new Map<string, { name: string; kind: CategoryKind }>();
  for (const { name, kind } of named) {
    const key = normalizeHumanName(name);
    if (!asked.has(key)) asked.set(key, { name: cleanHumanName(name), kind });
  }
  const noteId = useId();
  const [[, forward], [, reverse]] = kindAnswers[type];
  return (
    <>
      {[...asked].map(([key, { name, kind }]) => (
        <CategoryKindQuestion
          key={key}
          name={name}
          type={type}
          kind={kind}
          splitNoteId={inSplit ? noteId : undefined}
          onChange={(answer) => onAnswer(name, answer)}
        />
      ))}
      {inSplit && asked.size > 0 ? (
        <small id={noteId} className="field-hint">
          {`“${forward}” and “${reverse}” cannot be in one transaction. If you need both, enter it as two.`}
        </small>
      ) : null}
    </>
  );
}

/**
 * The accounts a part of a split may name: the ones a select offers, in the one
 * currency a split has, without the account the entry is on. One the part holds
 * already stays whatever it is, for the reason `selectableAccounts` gives.
 */
function partAccounts(accounts: Account[], ownAccountId: string, held = "") {
  const own = accounts.find((account) => account.id === ownAccountId);
  return selectableAccounts(accounts, held).filter(
    (account) =>
      account.id === held ||
      (account.id !== ownAccountId && (!own || account.currency === own.currency)),
  );
}

/** Legs without the answers given for one direction, once the entry runs the other way. */
const withoutOwnKinds = (legs: TransactionFormLeg[]) =>
  legs.some((leg) => leg.categoryKind) ? legs.map((leg) => ({ ...leg, categoryKind: "" })) : legs;

/**
 * The category side of the form: one picker, or one row per part of a split,
 * which is a category's share or money moved to or from another account.
 *
 * A split is only ever two legs or more. Removing the second one folds the
 * remaining category back into the single picker, so "one leg is not a split"
 * is as true of what is on screen as it is of what is stored. A part in an account
 * has nothing to fold into, because an entry that only moved money is a transfer.
 *
 * The remainder is worked out in scaled integers rather than through Number,
 * because it decides whether the form may be submitted: with floats a receipt
 * of 33.33 + 33.33 + 33.34 against 100 could come out a hair short and refuse
 * a split that adds up perfectly well.
 */
function CategoryLegs({
  categories,
  categoryId,
  categoryName,
  onCategoryChange,
  legs,
  onLegsChange,
  onUnsplit,
  total,
  requireBalance = true,
  currency,
  addedBy,
  type,
  accounts,
  ownAccountId,
  accountHint,
  interest,
}: {
  categories: Category[];
  addedBy: CategoryAddedBy;
  categoryId: string;
  categoryName: string;
  onCategoryChange: (categoryId: string, categoryName: string) => void;
  legs: TransactionFormLeg[];
  onLegsChange: (legs: TransactionFormLeg[]) => void;
  /** Hands back the one part left when a split is a split no more, for its tags and its answer. */
  onUnsplit: (only: TransactionFormLeg) => void;
  total: string;
  // A template's amounts are optional by design, so its split is not asked to
  // add up to anything until it is used.
  requireBalance?: boolean;
  /**
   * The account's currency, so what is left is written as money: "10 left to
   * assign" said neither which currency nor that it was ten pounds rather than
   * ten euro, and an over-assigned split read as "-65.5 left". Absent until an
   * account is chosen, when the plain figure is all there is to say.
   */
  currency?: string;
  /** Which way the entry runs, and so what "to" is. Empty in a template that leaves it out. */
  type: TransactionType | "";
  accounts: Account[];
  /** The account the entry itself is on, which no part of it can name. */
  ownAccountId: string;
  /** What to say of a frozen account a part is holding, or nothing. */
  accountHint: (accountId: string) => string | undefined;
  /** Set where a month's interest on a loan can be offered: an entry with a day of its own. */
  interest?: InterestAsk;
}) {
  const blank = (): TransactionFormLeg => ({
    id: "",
    formKey: nextLegKey(),
    categoryId: "",
    categoryName: "",
    ...partFields({}),
    note: "",
    tags: tagChoice(),
  });
  const blankInAccount = () => ({ ...blank(), accountId: "" });
  const canNameAccount = partAccounts(accounts, ownAccountId).length > 0;
  // The parts whose tag box somebody opened. One each under up to fifty parts
  // would be fifty boxes nobody asked for.
  const [tagging, setTagging] = useState<ReadonlySet<string>>(new Set());
  const openTags = (formKey: string) => setTagging(new Set([...tagging, formKey]));
  const change = (next: TransactionFormLeg[]) => onLegsChange(withRest(total, next));
  const replace = (index: number, changes: Partial<TransactionFormLeg>) =>
    change(legs.map((leg, at) => (at === index ? { ...leg, ...changes } : leg)));
  const remainderId = useId();
  const capId = useId();
  const onlyId = useId();
  const root = useRef<HTMLDivElement>(null);
  // Where focus goes once the parts are drawn again, after a press that took
  // its own button away (`web.md` 13.3).
  const lands = useRef<string | null>(null);
  useEffect(() => {
    if (!lands.current) return;
    root.current?.querySelector<HTMLElement>(lands.current)?.focus();
    lands.current = null;
  });

  const split = (second: TransactionFormLeg) => {
    lands.current = ".category-leg:nth-child(2) :is(input, select)";
    // The category already chosen becomes the first leg, carrying the whole
    // amount, so splitting starts from what is on screen rather than from
    // nothing.
    onCategoryChange("", "");
    // A total nobody has settled yet stays the total's question: the leg would
    // show the text as an amount and not ask about it.
    const amount = isMoney(total) ? total : "";
    onLegsChange([{ ...blank(), categoryId, categoryName, amount }, second]);
  };

  if (!legs.length) {
    return (
      <div className="category-legs" ref={root}>
        {/* Named even though there is only one of it. The `<Field>` above is a
            group in both shapes — it holds a picker and a button here, and up to
            fifty rows of three controls once split — and a group labels itself
            rather than the control inside it, so a picker with no `ariaLabel`
            inside one has no accessible name at all. */}
        <CategoryPicker
          categories={categories}
          categoryId={categoryId}
          categoryName={categoryName}
          addedBy={addedBy}
          ariaLabel="Category"
          onChange={onCategoryChange}
        />
        <div className="split-add">
          <button type="button" className="link-button" onClick={() => split(blank())}>
            Split across categories
          </button>
          {canNameAccount ? (
            <button type="button" className="link-button" onClick={() => split(blankInAccount())}>
              Put part in another account
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const remainder = splitRemainder(total, legs);
  const settled = isZeroMoney(remainder);
  const atCap = legs.length >= MAX_TRANSACTION_LEGS;

  return (
    <div className="category-legs" ref={root}>
      {legs.map((leg, index) => {
        const inAccount = leg.accountId !== null;
        const part = `${inAccount ? "part" : "category"} ${index + 1}`;
        const wouldLeaveOne =
          !inAccount && legs.length === 2 && legs.some((other) => other.accountId !== null);
        return (
          <div className="category-leg" key={leg.id || leg.formKey}>
            {/* Named, like the amount and the note beside it. The `<Field>` above
              is a group precisely because it cannot name fifty controls, and
              until this prop was passed the first leg borrowed the group's
              label while every leg after it had no accessible name at all — the
              amount and note in the same row did, which is what made it look
              deliberate. */}
            {inAccount ? (
              <PartAccount
                part={leg}
                number={index + 1}
                type={type}
                options={partAccounts(accounts, ownAccountId, leg.accountId ?? "")}
                withCurrency={!currency}
                frozen={accountHint(leg.accountId ?? "")}
                onChange={(changes) => replace(index, { ...changes, takesRest: false })}
              />
            ) : (
              <CategoryPicker
                categories={categories}
                categoryId={leg.categoryId}
                categoryName={leg.categoryName}
                addedBy={addedBy}
                ariaLabel={`Category ${index + 1}`}
                onChange={(nextId, nextName) =>
                  replace(index, {
                    categoryId: nextId,
                    categoryName: nextName,
                    // An answer was about the name it was given for.
                    ...(normalizeHumanName(nextName) === normalizeHumanName(leg.categoryName)
                      ? {}
                      : { categoryKind: "" }),
                  })
                }
              />
            )}
            <MoneyInput
              value={leg.amount}
              onChange={(next) => replace(index, { amount: next, takesRest: false })}
              placeholder="0.00"
              // Which way a part ran is kept in its amount, so a template cannot
              // hold the one without the other.
              required={inAccount && (requireBalance || leg.against)}
              aria-label={moneyLabel(`Amount for ${part}`, currency)}
              // The line saying what is left to assign is about every amount
              // here, and was pointed at by none of them.
              aria-describedby={remainderId}
            />
            <Input
              value={leg.note}
              onChange={(event) => replace(index, { note: event.target.value })}
              placeholder="Note"
              aria-label={`Note for ${part}`}
            />
            <button
              type="button"
              className="link-button"
              aria-label={`Remove ${part}`}
              disabled={wouldLeaveOne}
              aria-describedby={wouldLeaveOne ? onlyId : undefined}
              onClick={() => {
                const rest = legs.filter((_, at) => at !== index);
                if (rest.length >= 2) {
                  const inItsPlace = Math.min(index + 1, rest.length);
                  lands.current = `.category-leg:nth-child(${inItsPlace}) :is(input, select)`;
                  change(rest);
                  return;
                }
                // Down to one share, which is not a split. The category that
                // survives goes back into the single picker rather than being
                // dropped along with the row.
                const [only] = rest;
                lands.current = "input";
                onCategoryChange(only?.categoryId ?? "", only?.categoryName ?? "");
                if (only) onUnsplit(only);
                onLegsChange([]);
              }}
            >
              Remove
            </button>
            <div className="category-leg-tags">
              {tagging.has(leg.formKey) || hasTags(leg.tags) ? (
                <TagsInput
                  autoFocus={tagging.has(leg.formKey)}
                  label={`Add a tag to ${part}`}
                  value={leg.tags}
                  onChange={(tags) => {
                    // Kept open, or taking the last tag off would take the box
                    // and the focus in it away.
                    openTags(leg.formKey);
                    replace(index, { tags });
                  }}
                />
              ) : (
                <button
                  type="button"
                  className="link-button"
                  aria-label={`Add tags to ${part}`}
                  onClick={() => openTags(leg.formKey)}
                >
                  Add tags
                </button>
              )}
            </div>
            {wouldLeaveOne ? (
              <small id={onlyId} className="split-part-note">
                {type === ""
                  ? "If all of it moves to another account, make this a transfer."
                  : "If all of it moved to another account, choose Transfer above."}
              </small>
            ) : null}
          </div>
        );
      })}
      {interest && type === "withdrawal" ? (
        <InterestOffer
          legs={legs}
          total={total}
          accounts={accounts}
          asks={interest}
          blank={blank}
          onFill={(filled) => {
            // The interest, which is what the statement may say otherwise about.
            const interestAt = filled.findIndex(
              ({ formKey, accountId, amount }) =>
                accountId === null &&
                amount !== legs.find((leg) => leg.formKey === formKey)?.amount,
            );
            lands.current = `.category-leg:nth-child(${interestAt + 1}) .money-input input`;
            change(filled);
          }}
        />
      ) : null}
      <div className="category-legs-footer">
        <div className="split-add">
          <button
            type="button"
            className="link-button"
            onClick={() => change([...legs, blank()])}
            disabled={atCap}
            aria-describedby={atCap ? capId : undefined}
          >
            Add category
          </button>
          {canNameAccount ? (
            <button
              type="button"
              className="link-button"
              onClick={() => change([...legs, blankInAccount()])}
              disabled={atCap}
              aria-describedby={atCap ? capId : undefined}
            >
              Put part in another account
            </button>
          ) : null}
        </div>
        {/* `web.md` 12.3: a control that is dead says why, and this one went
            dead at the cap with nothing saying so. */}
        {atCap ? (
          <small id={capId}>{`A split can have up to ${MAX_TRANSACTION_LEGS} parts.`}</small>
        ) : null}
        <small
          id={remainderId}
          className={
            settled || !requireBalance
              ? "category-legs-remainder settled"
              : "category-legs-remainder"
          }
        >
          {!requireBalance
            ? type === "" && legs.some((leg) => leg.accountId !== null)
              ? "Amounts are optional. Used for a deposit, “To” becomes “From”."
              : "Amounts are optional. Leave one blank to fill it in each time."
            : remainder === null
              ? "Enter an amount for the transaction and for each part."
              : settled
                ? "The split adds up."
                : isNegativeMoney(remainder)
                  ? `${shownMoney(remainder.slice(1), currency)} more than the total is assigned.`
                  : `${shownMoney(remainder, currency)} left to assign.`}
        </small>
      </div>
    </div>
  );
}

/** The tags field of every form that has one, asked in the same words. */
function TagsField({
  path,
  value,
  onChange,
}: {
  /** What the request calls the thing the tags are on. */
  path: "draft" | "shape";
  value: TagChoice;
  onChange: (next: TagChoice) => void;
}) {
  return (
    <Field
      label="Tags"
      optional
      hint="Mark entries across categories, such as a trip or money somebody owes you."
      as="group"
      name={[`${path}.tagIds`, `${path}.tagNames`]}
    >
      <TagsInput value={value} onChange={onChange} />
    </Field>
  );
}

/**
 * Whether this deployment can send mail, for the two forms that offer to send
 * some and the two lists that say when. Undefined until it is known, so none of
 * them claims anything before it is.
 *
 * A hook rather than the query written out in each place: the reminder form and
 * the recurrence form are two halves of one feature, and the first version of
 * this warned in one of them and not the other.
 */
export function useNotificationsAvailable() {
  const options = useQuery({
    queryKey: ["auth-methods"],
    queryFn: () => api<AuthPublicOptions>("/api/auth/methods"),
    retry: false,
  });
  return options.data ? options.data.notificationsAvailable : undefined;
}

/** Whether saving this reminder leaves the stored one's schedule as it is. */
function keepsSchedule(
  stored: NonNullable<TransactionTemplate["notification"]>,
  next: TemplateNotification,
) {
  return (
    stored.frequency === next.frequency &&
    stored.anchorDate === next.anchorDate &&
    stored.time === next.time &&
    // The rest says how it repeats, and a one-time reminder leaves it out.
    (next.frequency === null ||
      (stored.interval === (next.interval ?? 1) &&
        stored.monthPolicy === (next.monthPolicy ?? "last_day") &&
        stored.weekendPolicy === (next.weekendPolicy ?? "allow") &&
        stored.position?.ordinal === next.position?.ordinal &&
        stored.position?.weekday === next.position?.weekday))
  );
}

/**
 * A repeating reminder's rule, or null for one that goes once.
 *
 * Built out rather than spread: the contract leaves these optional, and the
 * defaults here are the ones the stored row carries, so the form walks exactly
 * the schedule the scheduler will.
 */
const repeatingRule = (rule: TemplateNotification) =>
  rule.frequency && {
    frequency: rule.frequency,
    interval: rule.interval ?? 1,
    anchorDate: rule.anchorDate,
    monthPolicy: rule.monthPolicy ?? "last_day",
    weekendPolicy: rule.weekendPolicy ?? "allow",
    position: rule.position ?? null,
  };

/**
 * The dates a reminder will actually send on, the way the schedule section of a
 * recurrence previews its own.
 *
 * Seeded from the last one sent, or from the day before the anchor when none
 * has been, which is what the scheduler does. Unlike a recurrence there is no
 * floor: a reminder anchored in the past is somebody asking to be told about
 * something they have already missed. The sweep collapses that backlog into one
 * message about the most recent, so the list starts there rather than at an
 * anchor years behind it that no message will ever name.
 */
function reminderSendDates(
  rule: TemplateNotification,
  sent: string | null,
  today: string,
): { occurrenceDate: string; postedDate: string | null }[] {
  // A one-time reminder owes exactly one, on its anchor, and refuses the
  // policies that could move it.
  const repeating = repeatingRule(rule);
  if (!repeating) {
    return sent ? [] : [{ occurrenceDate: rule.anchorDate, postedDate: rule.anchorDate }];
  }
  const dates: { occurrenceDate: string; postedDate: string | null }[] = [];
  let cursor = sent ?? addDays(rule.anchorDate, -1);
  try {
    const owed = latestOwed(repeating, sent, today, (sendDate) => sendDate <= today);
    if (owed) cursor = addDays(owed.occurrenceDate, -1);
    for (let attempts = 0; dates.length < 5 && attempts < 60; attempts += 1) {
      const next = nextOccurrenceAfter(repeating, cursor);
      cursor = next.occurrenceDate;
      dates.push(next);
    }
  } catch {
    return [];
  }
  return dates;
}

const DEFAULT_REMINDER_TIME = "09:00";

/** The day a new reminder starts on: today's nine in the morning, once past, is sent on saving. */
function nextReminderDay(timezone: string) {
  const now = new Date();
  const today = calendarDateInTimezone(now, timezone);
  return clockTimeIn(now, timezone) < DEFAULT_REMINDER_TIME ? today : addDays(today, 1);
}

/**
 * Editing what a template remembers.
 *
 * Its own form rather than the transaction form with pieces switched off,
 * because what it collects genuinely differs: every field may be left blank, no
 * date is recorded at all, and nothing here can be committed or staged. The two
 * pieces that carry real behavior - the payee suggestions and the category
 * matching - are shared components, so the rules that matter cannot drift
 * between them.
 *
 * The rule the whole form turns on: a field left blank is not saved. It is
 * filled in when the template is used.
 */
export function TemplateForm({
  accounts,
  categories,
  template,
  initialDraft,
  onSaved,
  onDone,
}: {
  accounts: Account[];
  categories: Category[];
  template?: TransactionTemplate;
  initialDraft?: Partial<TransactionTemplateDraft>;
  onSaved?: (saved: TransactionTemplate) => void;
  onDone: () => void;
}) {
  const timezone = useTimezone();
  // A shared `name` is what makes a set of radios one group to the browser: the
  // arrows move between them and the group is one tab stop rather than several.
  // It comes from useId so two instances of this form on one page stay separate
  // groups — a constant would merge them and choosing in one would clear the
  // other.
  const repeatGroup = useId();
  const monthDayGroup = useId();
  const today = useToday(timezone);
  const source = template?.draft ?? initialDraft ?? {};
  const reminder = template?.notification ?? null;
  const [name, setName] = useState(template?.name ?? "");
  const [reminding, setReminding] = useState(reminder !== null);
  const [reminderRepeats, setReminderRepeats] = useState(reminder?.repeats ?? false);
  const [reminderFrequency, setReminderFrequency] = useState<RecurrenceFrequencyName>(
    reminder?.frequency ?? "monthly",
  );
  const [reminderInterval, setReminderInterval] = useState(String(reminder?.interval ?? 1));
  const [reminderDate, setReminderDate] = useState(
    () => reminder?.anchorDate ?? nextReminderDay(timezone),
  );
  const [reminderTime, setReminderTime] = useState(reminder?.time ?? DEFAULT_REMINDER_TIME);
  const [reminderMonthPolicy, setReminderMonthPolicy] = useState(
    reminder?.monthPolicy ?? "last_day",
  );
  const [reminderWeekendPolicy, setReminderWeekendPolicy] = useState(
    reminder?.weekendPolicy ?? "allow",
  );
  const [reminderByPosition, setReminderByPosition] = useState(reminder?.position != null);
  const [reminderOrdinal, setReminderOrdinal] = useState<RecurrencePosition["ordinal"]>(
    (reminder?.position?.ordinal as RecurrencePosition["ordinal"]) ?? 1,
  );
  const [reminderWeekday, setReminderWeekday] = useState(reminder?.position?.weekday ?? 1);
  const notificationsAvailable = useNotificationsAvailable();
  const reminderPositional = reminderFrequency === "monthly" || reminderFrequency === "yearly";
  const reminderUsesPosition = reminderPositional && reminderByPosition;
  // The server's own contract rather than a second copy of it here, the same way
  // the recurrence form checks its schedule: a form that validates its own
  // fields is a weaker rule that disagrees at the edges.
  // Built once and checked once. It used to be written out twice — once here to
  // validate and once in the mutation to submit — so the two could drift and what
  // was sent was never the object that had been checked.
  const reminderInput = reminding
    ? {
        frequency: reminderRepeats ? reminderFrequency : null,
        ...(reminderRepeats
          ? {
              interval: reminderInterval.trim() === "" ? 1 : Number(reminderInterval),
              monthPolicy: reminderMonthPolicy,
              weekendPolicy: reminderWeekendPolicy,
              position: reminderUsesPosition
                ? { ordinal: reminderOrdinal, weekday: reminderWeekday }
                : null,
            }
          : {}),
        anchorDate: reminderDate,
        time: reminderTime,
      }
    : null;
  const parsedReminder = reminderInput ? templateNotificationSchema.safeParse(reminderInput) : null;
  // A daily reminder of one or two days moved on to a business day would land two
  // occurrences on one date, which the shared contract refuses. The recurrence
  // form disables the two options rather than letting somebody pick a refusal.
  const reminderBusinessDayBlocked =
    reminderRepeats &&
    reminderFrequency === "daily" &&
    !(Number.isInteger(Number(reminderInterval)) && Number(reminderInterval) >= 3);
  const [type, setType] = useState<TransactionType | "">(source.type ?? "");
  const [date, setDate] = useState(source.date ?? "");
  const [payee, setPayee] = useState(source.payee ?? "");
  const [fromAccountId, setFromAccountId] = useState(source.fromAccountId ?? "");
  const [toAccountId, setToAccountId] = useState(source.toAccountId ?? "");
  const [amount, setAmount] = useState(source.amount ?? "");
  const [destinationAmount, setDestinationAmount] = useState(source.destinationAmount ?? "");
  // The account each amount is in, for its label: the side the type reads, or,
  // with no type yet, whichever side has been filled in.
  const currencyOf = (id: string) => accounts.find((account) => account.id === id)?.currency;
  const ownAccountId =
    type === "deposit" ? toAccountId : type ? fromAccountId : fromAccountId || toAccountId;
  const amountCurrency = currencyOf(ownAccountId);
  const [categoryId, setCategoryId] = useState(source.categoryId ?? "");
  const [categoryName, setCategoryName] = useState(
    categories.find((category) => category.id === source.categoryId)?.name ??
      source.categoryName ??
      "",
  );
  const [legs, setLegs] = useState<TransactionFormLeg[]>(() =>
    (source.legs ?? []).map((leg) => ({
      id: "",
      formKey: nextLegKey(),
      categoryId: leg.categoryId ?? "",
      categoryName:
        categories.find((category) => category.id === leg.categoryId)?.name ??
        leg.categoryName ??
        "",
      ...partFields(leg),
      note: leg.note ?? "",
      tags: tagChoice(leg),
    })),
  );
  const [description, setDescription] = useState(source.description ?? "");
  const [notes, setNotes] = useState(source.notes ?? "");
  const [tags, setTags] = useState(() => tagChoice(source));
  const queryClient = useQueryClient();

  // Clearing the interval to retype it must not leave a now-blocked policy
  // selected, which would be a refusal nobody could see the cause of.
  useEffect(() => {
    if (reminderBusinessDayBlocked && reminderWeekendPolicy.endsWith("business_day")) {
      // Stored for the same reason. Once the interval that forbade the policy is
      // gone the choice stays where this put it, which is what makes the note
      // explaining the reset true; a derivation would quietly restore it.
      // oxlint-disable-next-line react/set-state-in-effect
      setReminderWeekendPolicy("allow");
    }
  }, [reminderBusinessDayBlocked, reminderWeekendPolicy]);

  // Worked out during render rather than memoized. The only honest dependency
  // is the parse result, which `safeParse` rebuilds every render, so a
  // `useMemo` keyed on it would never hit - and this one got around that by
  // stringifying the parsed rule, which costs more than the five dates it was
  // saving. Keying on the fields instead is the alternative that looks cheaper
  // and is not: it is what the recurrence preview did, and it went stale.
  const reminderPreview = parsedReminder?.success
    ? reminderSendDates(
        parsedReminder.data,
        // What was sent counts only for the schedule it was sent on: a save that
        // changes the schedule starts it afresh.
        reminder && keepsSchedule(reminder, parsedReminder.data) ? reminder.lastNotifiedDate : null,
        today,
      )
    : [];
  const reminderRule = parsedReminder?.success ? repeatingRule(parsedReminder.data) : null;
  const reminderNeverSends =
    reminderRule !== null &&
    nextKeptOccurrenceAfter(reminderRule, addDays(reminderRule.anchorDate, -1)) === null;

  const saveOver = useSaveOver<TransactionTemplate>(templateSaid);
  const mutation = useMutation({
    mutationFn: () => {
      // Built by leaving out what is blank rather than sending empty strings,
      // so "not saved" and "saved as nothing" cannot be confused later.
      const draft: Record<string, unknown> = {};
      const keep = (key: string, value: string) => {
        if (value.trim()) draft[key] = value.trim();
      };
      const trimmed = (value: string) => (value.trim() ? value.trim() : undefined);
      // A stored field this type does not show goes back as it was, for as long
      // as the type is the one it was stored under: a save nobody typed into
      // must not write, and this form cannot say what it dropped.
      const unseen: Partial<TransactionTemplateDraft> =
        template && type === (source.type ?? "") ? source : {};
      keep("type", type);
      keep("date", date);
      keep("payee", payee);
      keep("fromAccountId", type === "deposit" ? (unseen.fromAccountId ?? "") : fromAccountId);
      keep("toAccountId", type === "withdrawal" ? (unseen.toAccountId ?? "") : toAccountId);
      keep("amount", amount);
      keep(
        "destinationAmount",
        type === "transfer" ? destinationAmount : (unseen.destinationAmount ?? ""),
      );
      // Legs and a single category cannot both be stored, so whichever side the
      // form is showing is the one that is saved. A template leg may name only
      // a category: its amount is filled in when the template is used.
      const kept = partsKept(legs, saysSomething);
      // One part left is not a split. It goes back to being the category, as
      // removing the other part does; the single picker it would otherwise read
      // was emptied when the split was made.
      const only = type !== "transfer" && kept.length === 1 ? kept[0] : undefined;
      // Never for a transfer, so legs left behind by switching type are not sent
      // for a type that cannot hold them. A template with no type at all keeps
      // them, because it has not said it is a transfer.
      if (type === "transfer") {
        const { categoryId: id, categoryName: named } = unseen;
        Object.assign(draft, { categoryId: id, categoryName: named });
      } else if (kept.length >= 2) {
        draft.legs = kept.map((leg) => ({
          ...(leg.accountId ? { accountId: leg.accountId } : categorySent(leg, source.legs ?? [])),
          ...(trimmed(leg.amount) ? { amount: partAmount(leg) } : {}),
          ...(trimmed(leg.note) ? { note: trimmed(leg.note) } : {}),
          ...tagsSent(leg.tags, source.legs?.some(hasTags)),
        }));
      } else {
        Object.assign(draft, categorySent(only ?? { categoryId, categoryName }, [source]));
      }
      if (only) {
        keep("amount", amount.trim() || only.amount);
        keep("notes", joinedNotes(notes, only.note));
      } else keep("notes", notes);
      keep("description", description);
      Object.assign(draft, tagsSent(only ? joinedTags(tags, only.tags) : tags, hasTags(source)));
      const body = { name: name.trim(), draft, notification: reminderInput };
      return template
        ? saveOver(
            `/api/v1/transaction-templates/${template.id}`,
            template,
            body,
            templateSaid(body),
          )
        : api<TransactionTemplate>("/api/v1/transaction-templates", json(body));
    },
    onSuccess: async (saved) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["transaction-templates"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
      ]);
      onSaved?.(saved);
      onDone();
    },
  });

  const accountOptions = selectableAccounts(accounts, fromAccountId, toAccountId);
  const accountHint = (id: string) =>
    frozenNote(accounts, id, "an entry made from this template cannot be committed");
  const splitProblem = type === "transfer" ? undefined : partProblem(legs, accounts, ownAccountId);
  return (
    <Form
      error={mutation.error}
      className="form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        // A reminder the shared contract refuses is not submitted, so the
        // refusal shows beside the field rather than as a server error naming a
        // rule the form was offering.
        if (name.trim() && !splitProblem && parsedReminder?.success !== false) mutation.mutate();
      }}
    >
      <ErrorSummary error={mutation.error} />
      <RequiredNote />
      <Field label="Template name" hint="What you will pick it out by later." name="name">
        <Input
          autoFocus
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Weekly groceries"
        />
      </Field>

      {/* Clicking the chosen one again unsaves it, which is how a template holds
          no type at all — so these are toggles, not radios. */}
      <TransactionTypeChoice
        allowNone
        value={type}
        onChange={(next) => {
          setType(next);
          const held = carryAccounts(type, next, { fromAccountId, toAccountId });
          setFromAccountId(held.fromAccountId);
          setToAccountId(held.toAccountId);
        }}
      />
      {type ? (
        <Note>Chosen again to leave the type out, so it is picked each time.</Note>
      ) : (
        <Note>No type saved, so it is picked each time you use this template.</Note>
      )}

      <div className="two-columns">
        <Field label="Payee" hint="Leave blank to fill in each time." name="draft.payee">
          <PayeeInput value={payee} onChange={setPayee} />
        </Field>
        <Field label="Date" hint="Leave blank to use the day you apply it." name="draft.date">
          <Input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
        </Field>
      </div>

      {type !== "deposit" ? (
        <Field
          label={type === "transfer" ? "From account" : "Account"}
          hint={accountHint(fromAccountId)}
          name="draft.fromAccountId"
        >
          <Select value={fromAccountId} onChange={(event) => setFromAccountId(event.target.value)}>
            <option value="">Leave blank</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {type !== "withdrawal" ? (
        <Field
          label={type === "transfer" ? "To account" : "Account"}
          hint={accountHint(toAccountId)}
          name="draft.toAccountId"
        >
          <Select value={toAccountId} onChange={(event) => setToAccountId(event.target.value)}>
            <option value="">Leave blank</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      <Field
        label={moneyLabel("Amount", amountCurrency)}
        hint="Leave blank when it differs every time."
        name="draft.amount"
      >
        <MoneyInput value={amount} onChange={setAmount} placeholder="0.00" />
      </Field>

      {type === "transfer" ? (
        <Field
          name="draft.destinationAmount"
          label={moneyLabel("Amount received", currencyOf(toAccountId))}
          hint="For a transfer between currencies: what arrives on the other side. Leave blank when both accounts share a currency, or to fill it in each time."
        >
          <MoneyInput
            value={destinationAmount}
            onChange={setDestinationAmount}
            placeholder="0.00"
          />
        </Field>
      ) : null}

      {type === "transfer" ? null : (
        <Field
          label="Category"
          optional
          as="group"
          error={splitProblem}
          name={["draft.categoryId", "draft.categoryName", "draft.legs"]}
        >
          <CategoryLegs
            categories={categories}
            categoryId={categoryId}
            categoryName={categoryName}
            onCategoryChange={(nextId, nextName) => {
              setCategoryId(nextId);
              setCategoryName(nextName);
            }}
            legs={legs}
            onLegsChange={setLegs}
            onUnsplit={(only) => {
              setTags(joinedTags(tags, only.tags));
              setNotes(joinedNotes(notes, only.note));
            }}
            addedBy="template"
            total={amount}
            requireBalance={false}
            currency={amountCurrency}
            type={type}
            accounts={accounts}
            ownAccountId={ownAccountId}
            accountHint={accountHint}
          />
        </Field>
      )}
      <TagsField path="draft" value={tags} onChange={setTags} />
      <Field label="Description" optional name="draft.description">
        <Input
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Additional details"
        />
      </Field>
      <Field label="Notes" optional name="draft.notes">
        <Textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </Field>

      <fieldset className="form-fieldset">
        <legend>Reminder</legend>
        <label className="check-label">
          <input
            type="checkbox"
            checked={reminding}
            disabled={mutation.isPending}
            onChange={(event) => setReminding(event.target.checked)}
          />
          Email me to make this transaction
        </label>
        {/* Directly under the checkbox it explains. It used to sit at the very
            bottom, after every schedule field, where it read as a footnote to
            the weekend policy rather than as what the setting above does. */}
        <Note>
          A reminder only asks. It never records anything, because a template is something you fill
          in yourself.
        </Note>

        {reminding ? (
          <>
            <div className="radio-row" role="radiogroup" aria-label="How often">
              <label className="check-label">
                <input
                  type="radio"
                  name={repeatGroup}
                  checked={!reminderRepeats}
                  onChange={() => setReminderRepeats(false)}
                />
                Once
              </label>
              <label className="check-label">
                <input
                  type="radio"
                  name={repeatGroup}
                  checked={reminderRepeats}
                  onChange={() => setReminderRepeats(true)}
                />
                Repeatedly
              </label>
            </div>

            {reminderRepeats ? (
              <div className="two-columns">
                <Field label="Repeats" name="notification.frequency">
                  <Select
                    value={reminderFrequency}
                    onChange={(event) =>
                      setReminderFrequency(event.target.value as RecurrenceFrequencyName)
                    }
                  >
                    {FREQUENCY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field
                  name="notification.interval"
                  label={`Every N ${FREQUENCY_UNITS[reminderFrequency]}s`}
                  // Says that blank is taken, because the form's own note says
                  // every field is required unless it says otherwise and this
                  // one is neither required nor marked (`web.md` 8.4): blank is
                  // read as every one, deliberately, rather than refused.
                  hint="1 means every one, and so does leaving it blank."
                >
                  <Input
                    type="number"
                    min={1}
                    max={366}
                    value={reminderInterval}
                    onChange={(event) => setReminderInterval(event.target.value)}
                  />
                </Field>
              </div>
            ) : null}

            <div className="two-columns">
              <Field
                name="notification.anchorDate"
                label={reminderRepeats ? "Starting" : "Send on"}
                hint={
                  reminderRepeats
                    ? "The first date, and the one every later date is counted from."
                    : "The day to send it."
                }
              >
                <Input
                  type="date"
                  required
                  value={reminderDate}
                  onChange={(event) => setReminderDate(event.target.value)}
                />
              </Field>
              <Field
                label="Send at"
                hint="Your own clock, not the server's."
                name="notification.time"
              >
                <Input
                  type="time"
                  required
                  value={reminderTime}
                  onChange={(event) => setReminderTime(event.target.value)}
                />
              </Field>
            </div>

            {reminderRepeats && reminderPositional ? (
              <>
                <div
                  className="radio-row"
                  role="radiogroup"
                  aria-label="Day of the month to remind on"
                >
                  <label className="check-label">
                    <input
                      type="radio"
                      name={monthDayGroup}
                      checked={!reminderByPosition}
                      onChange={() => setReminderByPosition(false)}
                    />
                    On day {Number(reminderDate.slice(8, 10)) || 1} of the month
                  </label>
                  <label className="check-label">
                    <input
                      type="radio"
                      name={monthDayGroup}
                      checked={reminderByPosition}
                      onChange={() => setReminderByPosition(true)}
                    />
                    On a relative day
                  </label>
                </div>
                {reminderByPosition ? (
                  <div className="two-columns">
                    <Field label="Which one to remind on" name="notification.position">
                      <Select
                        value={String(reminderOrdinal)}
                        onChange={(event) =>
                          setReminderOrdinal(
                            Number(event.target.value) as RecurrencePosition["ordinal"],
                          )
                        }
                      >
                        {ORDINAL_NAMES.map((one) => (
                          <option key={one.value} value={one.value}>
                            {one.label}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="Day to remind on" name="notification.position">
                      <Select
                        value={String(reminderWeekday)}
                        onChange={(event) => setReminderWeekday(Number(event.target.value))}
                      >
                        {WEEKDAY_NAMES.map((day, index) => (
                          <option key={day} value={index}>
                            {day}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                ) : (
                  <Field label="When the month is too short">
                    <Select
                      value={reminderMonthPolicy}
                      onChange={(event) =>
                        setReminderMonthPolicy(event.target.value as Recurrence["monthPolicy"])
                      }
                    >
                      <option value="last_day">Use the last day of that month</option>
                      <option value="skip">Skip that month</option>
                    </Select>
                  </Field>
                )}
              </>
            ) : null}

            {reminderRepeats ? (
              <Field
                label="When it lands on a weekend"
                hint="A business day here means Monday through Friday. Holidays are not modeled."
              >
                <Select
                  value={reminderWeekendPolicy}
                  onChange={(event) =>
                    setReminderWeekendPolicy(event.target.value as Recurrence["weekendPolicy"])
                  }
                >
                  <option value="allow">Send it on the weekend</option>
                  <option value="skip">Skip it</option>
                  <option value="previous_business_day" disabled={reminderBusinessDayBlocked}>
                    Send it the Friday before
                  </option>
                  <option value="next_business_day" disabled={reminderBusinessDayBlocked}>
                    Send it the Monday after
                  </option>
                </Select>
              </Field>
            ) : null}
            {reminderBusinessDayBlocked ? (
              <Note>
                A daily reminder of one or two days moved on to a business day would land two on the
                same date. Make the interval three days or more to use those two.
              </Note>
            ) : null}

            {reminderPreview.length ? (
              <div className="recurrence-preview">
                <span className="recurrence-preview-label">
                  {reminderRepeats ? "Next five" : "Sends on"}
                </span>
                <ul>
                  {reminderPreview.map((one) => (
                    <li key={one.occurrenceDate}>
                      {one.postedDate ? (
                        <>
                          {formatDate(one.postedDate)} at {formatTime(reminderTime)}
                          {one.postedDate === one.occurrenceDate ? null : (
                            <small> moved from {formatDate(one.occurrenceDate)}</small>
                          )}
                        </>
                      ) : (
                        <small>{formatDate(one.occurrenceDate)} skipped</small>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {reminderNeverSends ? (
              <Alert kind="info">
                Every date on this schedule falls on a weekend and is skipped, so no reminder will
                ever be sent. Change what happens on a weekend, or pick a weekday.
              </Alert>
            ) : null}
            {parsedReminder && !parsedReminder.success ? (
              <Alert>{parsedReminder.error.issues[0]!.message}</Alert>
            ) : null}
            {notificationsAvailable === false ? (
              <Alert kind="info">
                This deployment has no mail server configured, so the reminder will be saved and
                nothing will be sent until one is.
              </Alert>
            ) : null}
          </>
        ) : null}
      </fieldset>

      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={mutation.isPending}
          disabled={!name.trim() || Boolean(splitProblem)}
          disabledReason={name.trim() ? FIX_SPLIT : "Give the template a name."}
        >
          {template ? "Save template" : "Save as template"}
        </Button>
      </div>
    </Form>
  );
}

/**
 * What a staged row was read from, beside what was read.
 *
 * Kept on the row so that a mapping mistake can be seen and corrected, and for
 * as long as only an agent could see it, that was true for an agent alone:
 * `list_staged_transactions` returned it, the instructions flagged it as text
 * from a bank, and the browser showed one key of it — a recurrence's name.
 * Free text somebody else wrote, then, that the person whose ledger it is
 * could not read. Rendered as text and never as markup, and the recurrence key
 * is left out because the row already says which recurrence proposed it.
 */
function ArrivedAs({ rawData }: { rawData: StagedTransaction["rawData"] }) {
  const heading = useId();
  const cells = Object.entries(rawData ?? {}).filter(([key]) => key !== "recurrence");
  if (!cells.length) return null;
  return (
    <section className="arrived-as" aria-labelledby={heading}>
      <h3 id={heading}>As it arrived</h3>
      <dl>
        {cells.map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const FIX_SPLIT = "Fix the split above before saving.";

const BANK_REFERENCE_HINT =
  "What the bank calls this line. If it is imported again, this is how it is found.";

/** What a `TransactionForm` wrote: an entry in the books, or a row in the queue. */
export type SavedEntry = { transaction: Transaction } | { staged: StagedTransaction };

export function TransactionForm({
  accounts,
  categories,
  transaction,
  staged,
  clone,
  initialAccountId,
  initialCategoryId,
  initialPayee,
  initialTagId,
  initialType,
  initialMode = "commit",
  autoFocus = true,
  onSaved,
  onDone,
}: {
  accounts: Account[];
  categories: Category[];
  transaction?: Transaction;
  staged?: StagedTransaction;
  /**
   * A draft to start from without being an edit of anything: saving creates a
   * new row. Leg ids are dropped so the copy grows its own legs rather than
   * claiming the source's, and the externalId is dropped for the reason a
   * template refuses one — it is a bank file's identity for one real row, and
   * a copy carrying it would be swallowed as already-imported.
   */
  clone?: unknown;
  initialAccountId?: string;
  initialCategoryId?: string;
  initialPayee?: string;
  initialTagId?: string;
  initialType?: TransactionType;
  initialMode?: SaveMode;
  /**
   * Whether the payee takes focus when the form appears. On by default,
   * because almost every form here is one somebody just opened. A page that
   * lays forms out side by side turns it off: two forms each claiming focus
   * left it in whichever rendered last, halfway down the page.
   */
  autoFocus?: boolean;
  /** Told what was written, once it is, for the page to say so. */
  onSaved?: (saved: SavedEntry) => void;
  onDone: () => void;
}) {
  const timezone = useTimezone();
  const initial = useMemo(() => {
    if (transaction) return draftForTransactionForm(draftFromTransaction(transaction));
    if (staged) return draftForTransactionForm(staged.draft);
    if (clone) {
      const source = draftForTransactionForm(clone);
      return {
        ...source,
        externalId: "",
        destinationExternalId: "",
        // Provenance is the source's, not the copy's: this row was made by
        // cloning, not by the template that made the original.
        templateId: "",
        // A receipt is for the one purchase, which is why a recurrence holds
        // none. The tags stay, because the next one is usually the same trip.
        links: [],
        legs: source.legs.map((leg) => ({ ...leg, id: "", externalId: "" })),
      };
    }
    return null;
  }, [transaction, staged, clone]);
  const createType = initialType ?? "withdrawal";
  // Chosen from the accounts a new entry may name, not from the list as it
  // arrives. The list is in name order, so `accounts[0]` put a frozen account
  // in front of anybody whose alphabetically first one was frozen — and
  // `selectableAccounts` then kept it on offer, because the form named it, for
  // a save the server refuses.
  const defaultAccountIds = (nextType: TransactionType) => {
    const writable = selectableAccounts(accounts);
    const primaryAccountId = initialAccountId ?? writable[0]?.id ?? "";
    return {
      fromAccountId: primaryAccountId,
      toAccountId:
        nextType === "transfer"
          ? (writable.find((account) => account.id !== primaryAccountId)?.id ?? "")
          : primaryAccountId,
    };
  };
  // The second side of a transfer somebody has only given one account.
  const otherAccountId = (chosen: string) =>
    initial ? "" : (selectableAccounts(accounts).find(({ id }) => id !== chosen)?.id ?? "");
  const initialFormType = initial?.type ?? createType;
  // Only a new entry is started on an account. One already written says which it
  // is on, and one that says nothing is a row waiting for somebody to choose:
  // filled in here, it was saved onto the first account in the list by anybody
  // who opened it to correct something else.
  const initialAccountIds = initial
    ? { fromAccountId: initial.fromAccountId ?? "", toAccountId: initial.toAccountId ?? "" }
    : defaultAccountIds(initialFormType);
  const [type, setType] = useState<TransactionType>(initialFormType);
  const [date, setDate] = useState(
    () => initial?.date ?? calendarDateInTimezone(new Date(), timezone),
  );
  const [description, setDescription] = useState(initial?.description ?? "");
  const [payee, setPayee] = useState(initial?.payee ?? initialPayee ?? "");
  const [categoryId, setCategoryId] = useState(initial?.categoryId ?? initialCategoryId ?? "");
  const [categoryName, setCategoryName] = useState(
    () =>
      categories.find(
        (category) => category.id === (initial?.categoryId ?? initialCategoryId ?? ""),
      )?.name ??
      // The name the draft carried, for a row filed by name and no id. Falling
      // through to "" wrote null over it on the next save, and the row then
      // committed uncategorized.
      initial?.categoryName ??
      "",
  );
  // A stored leg carries an id, not a name, and the picker shows the name, so
  // it is looked up here the same way the single category's is.
  const [legs, setLegs] = useState<TransactionFormLeg[]>(() =>
    (initial?.legs ?? []).map((leg) => ({
      ...leg,
      categoryName:
        leg.categoryName ||
        (categories.find((category) => category.id === leg.categoryId)?.name ?? ""),
    })),
  );
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const startingTags = () => tagChoice({ tagIds: initialTagId ? [initialTagId] : [] });
  const [tags, setTags] = useState(() => initial?.tags ?? startingTags());
  const [links, setLinks] = useState<string[]>(initial?.links ?? []);
  const [adjustment, setAdjustment] = useState(initial?.adjustment ?? false);
  const [externalId, setExternalId] = useState(initial?.externalId ?? "");
  const [destinationExternalId, setDestinationExternalId] = useState(
    initial?.destinationExternalId ?? "",
  );
  const [fromAccountId, setFromAccountId] = useState(initialAccountIds.fromAccountId);
  const [toAccountId, setToAccountId] = useState(initialAccountIds.toAccountId);
  const [amount, setAmount] = useState(initial?.amount ?? "");
  const [destinationAmount, setDestinationAmount] = useState(initial?.destinationAmount ?? "");
  const [mode, setMode] = useState<SaveMode>(initialMode);
  // The entry somebody said was a second one on purpose, as it was sent. Changed
  // since, it is another entry, and may repeat something nobody was asked about.
  const allowedTwice = useRef("");
  const [createAnother, setCreateAnother] = useState(false);
  const [resetAfterSave, setResetAfterSave] = useState(false);
  const [categoryPickerVersion, setCategoryPickerVersion] = useState(0);
  /**
   * Which kind a category named here should be created as.
   *
   * Only ever consulted for a name this ledger does not have yet, and only for
   * a deposit or a withdrawal. Empty means "whatever the direction implies",
   * which is what the server does on its own; setting it is how somebody says
   * this deposit is a refund of spending rather than income, in one step, on
   * the entry that is establishing the category.
   *
   * Without it the browser could file a refund against a category that already
   * existed but could not create one, so a refund into a brand new spending
   * category was the one entry the MCP could record and this form could not.
   */
  const [categoryKind, setCategoryKind] = useState<CategoryKind | "">(() =>
    asCategoryKind(initial?.categoryKind),
  );
  const [repeatNotice, setRepeatNotice] = useState("");

  const modeGroup = useId();
  // Every account except a closed one, and a closed one this transaction already
  // points at — which an edit must keep offering or saving it would reroute the
  // entry somewhere else. This select used to offer all of them, including closed
  // accounts nothing referenced, and the write refuses those.
  const accountOptions = selectableAccounts(accounts, fromAccountId, toAccountId);
  const accountHint = (id: string) => frozenNote(accounts, id, "nothing on it can be committed");
  // The account the money leaves is not one it can reach. One that is already on
  // both sides, from a file, stays on offer: a select with nothing to show for
  // the value it holds looks empty and still sends it.
  const destinationOptions = accountOptions.filter(
    (account) => type !== "transfer" || account.id !== fromAccountId || account.id === toAccountId,
  );
  // By what was sent. A commit whose answer was lost may be in the books, and
  // the same entry sent again under its own key is answered with the one that
  // is, while an entry changed since is another entry and has a key of its own.
  const submissionKeys = useRef(new Map<string, string>());
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  // Which fields the last chosen template set, so choosing another puts those
  // back rather than leaving the first one's values behind.
  const templateApplied = useRef<Set<string>>(new Set());
  // What they go back to: the form as it stood when the first of them was
  // chosen, which is what was typed or stored and not what the form opened on.
  const templateBaseline = useRef<{
    type: TransactionType;
    date: string;
    payee: string;
    description: string;
    notes: string;
    categoryId: string;
    categoryName: string;
    categoryKind: CategoryKind | "";
    legs: TransactionFormLeg[];
    fromAccountId: string;
    toAccountId: string;
    amount: string;
    destinationAmount: string;
    tags: TagChoice;
  } | null>(null);
  const [templateNotice, setTemplateNotice] = useState("");
  const queryClient = useQueryClient();
  // Read only. This form has no way to write a template, which is what makes
  // "changing this does not change the template" true rather than merely
  // intended.
  const templates = useQuery({
    queryKey: ["transaction-templates"],
    queryFn: () => api<TransactionTemplate[]>("/api/v1/transaction-templates"),
  });
  const startingAccounts = defaultAccountIds(type);
  // Never on an entry that is already written, where a blank is what it says.
  const startedOnAccounts = useRef(initial !== null);
  useEffect(() => {
    if (startedOnAccounts.current || !startingAccounts.fromAccountId) return;
    startedOnAccounts.current = true;
    // Seeding state from a query that had not resolved at mount, which is the
    // one copy `docs/standards/code/client.md` §1.1 allows. The defaults above
    // read the first writable account while the list is still empty, so without
    // this the form opens on a fresh session with no account chosen and the
    // select showing nothing. Once, and only a blank: from here the field is the
    // person's to change, and one they have cleared is one they have still to
    // choose, not one to put back on the first account in the list.
    // oxlint-disable-next-line react/set-state-in-effect
    if (!fromAccountId) setFromAccountId(startingAccounts.fromAccountId);
    if (!toAccountId) setToAccountId(startingAccounts.toAccountId);
  }, [startingAccounts, fromAccountId, toAccountId]);

  // Both options are named after the direction, so a choice made under one type
  // does not carry to another: "a refund of money you spent" is not on offer
  // for a withdrawal, and leaving the state set would go on sending expense on
  // an entry whose form never said so.
  const kindType = useRef(type);
  useEffect(() => {
    // A change, and not the first run: on mount it wiped the answer a stored
    // draft was opened with.
    if (kindType.current === type) return;
    kindType.current = type;
    // Every route into a new type resets it - the picker, a template being
    // applied, the reset after saving another - so this belongs on the change
    // rather than in the one handler somebody would remember to update. The
    // choice itself has to survive every render where the type has not moved,
    // which is what stops it being derived.
    // oxlint-disable-next-line react/set-state-in-effect
    setCategoryKind("");
    setLegs(withoutOwnKinds);
  }, [type]);

  /**
   * The name the picker shows, for a category chosen somewhere other than this
   * field - editing an existing transaction, or a link that prefills one.
   *
   * Worked out during render rather than copied into the state behind the field,
   * because an id and a name are not two facts to keep in step: while an id is
   * set the category list decides the name, and typing a different one clears the
   * id in the same change, so the typed text takes over the moment there is no
   * id. The text also stands while it is only another way of writing the same
   * name, which is what typing past it goes through. As state it was a copy that
   * lagged the categories query by a render, and the effect that kept it up to
   * date could not name the state it read without re-running on every keystroke.
   *
   * Only the field needs it, and everywhere else the two already agree. The
   * submit sends a name only when `categoryId` is empty. `namedKinds` below
   * carries the name alongside the id but resolves by id first, and only falls
   * back to the name when the id names nothing this list has - which is the
   * same case this derivation falls back in.
   */
  const chosenCategoryName = categories.find((category) => category.id === categoryId)?.name;
  const shownCategoryName =
    chosenCategoryName !== undefined &&
    normalizeHumanName(chosenCategoryName) !== normalizeHumanName(categoryName)
      ? chosenCategoryName
      : categoryName;

  const source = accounts.find((account) => account.id === fromAccountId);
  const destination = accounts.find((account) => account.id === toAccountId);
  const crossCurrency =
    type === "transfer" && source && destination && source.currency !== destination.currency;
  // A transfer has no counter-account side to partition, so its legs are never
  // sent even if switching type left some behind in the form.
  const splitting = type !== "transfer" && legs.length >= 2;
  // Whether the picker is on screen, which is not the same question as whether
  // the entry may carry a category. A transfer may carry one — it has no
  // counter-account side to file, so nothing shows it — and clearing what is
  // stored just because the form does not render it destroys a category on an
  // edit that never touched it.
  const onlyMoves = splitting && onlyMovesMoney({ legs });
  const showsCategoryPicker = !splitting && type !== "transfer";
  const splitSettled = !splitting || isZeroMoney(splitRemainder(amount, legs));
  const ownAccount = type === "deposit" ? destination : source;
  const splitProblem = splitting
    ? partProblem(legs, accounts, type === "deposit" ? toAccountId : fromAccountId)
    : undefined;

  /**
   * Every category this entry will actually be filed under.
   *
   * Which ones those are depends on whether it is a split, and it has to be
   * the same set the submit handler sends: a split sends its legs and drops
   * the single picker, and one that is not a split does the reverse. Reading
   * both at once let a name left behind in the single picker by switching to a
   * split still count toward the preview below.
   */
  const namedCategories = splitting
    ? legs.map((leg) => ({ id: leg.categoryId, name: leg.categoryName }))
    : [{ id: categoryId, name: categoryName }];

  // The kind a name with nothing behind it will be created as: what was chosen
  // if anything was, and the entry's own direction otherwise, which is what the
  // server falls back to.
  const newCategoryKind: CategoryKind = categoryKind || (type === "deposit" ? "income" : "expense");
  const kindOf = kindByName(splitting ? legs : [], newCategoryKind);

  /**
   * What each of those is, as far as the form can tell.
   *
   * By id first, then by name, because a name that matches a category this
   * ledger already has names that category whether or not an id came with it.
   * Matching on id alone read a staged draft's category name — which arrives
   * without one — as a category about to be created.
   */
  const namedKinds = namedCategories.map(({ id, name }) => {
    const known =
      categories.find((category) => category.id === id) ??
      (name.trim()
        ? categories.find(
            (category) => normalizeHumanName(category.name) === normalizeHumanName(name),
          )
        : undefined);
    if (known) return { kind: known.kind, existing: true, name };
    // A name with no category behind it yet will be created by the server under
    // the answer given for it, or under the entry's.
    if (name.trim()) return { kind: kindOf(name), existing: false, name };
    return { kind: undefined, existing: true, name };
  });

  // Names with no category behind them yet, which is the only case where the
  // choice below has anything to decide.
  const newCategories = namedKinds.flatMap(({ existing, name, kind }) =>
    existing || !kind ? [] : [{ name, kind }],
  );

  /**
   * The side of the books this entry will land on, previewed.
   *
   * `AGENTS.md` says the browser previews this rule and the services enforce
   * it, and for a while only the second half was true: the form happily offered
   * a split with one income leg and one expense leg, which the server refuses
   * with a 422 nobody could have predicted from the screen. One function, so
   * the sentence here is the sentence the service would have thrown.
   */
  const entrySide =
    type === "transfer"
      ? null
      : resolveOtherHalf(
          { type, adjustment, categoryId, categoryName, legs: splitting ? legs : [] },
          namedKinds
            // One about to be created counts as the kind it will be. Leaving
            // it out made the form approve a split naming an existing income
            // category and a new one, which the server then refused with a 422
            // the screen had not predicted.
            .map((entry) => entry.kind)
            .filter((kind): kind is CategoryKind => Boolean(kind)),
        );
  const entrySideError = entrySide && !entrySide.ok ? entrySide.message : "";

  /**
   * Forget a received amount that says nothing, and only that one.
   *
   * A same-currency transfer must balance, so its received amount is always a
   * copy of the sent amount, or of the one the entry came with once somebody has
   * typed another: it carries no rate, and revealing it on a new cross-currency
   * pair would submit a rate nobody typed. One that differs from
   * the sent amount is a real rate — a staged row restored from a CSV carries
   * 100.00 out and 92.00 in before either account has been picked — and
   * clearing that would destroy the only copy of it in the app.
   *
   * Cleared on the account change rather than in an effect on `crossCurrency`,
   * because that flag is also false while the account list is still loading and
   * an effect would wipe a stored amount on a transient render. Here the list is
   * known to be populated: somebody just chose from it.
   */
  const forgetEchoedReceivedAmount = () => {
    if (!destinationAmount) return;
    if ([amount, initial?.amount ?? ""].some((sent) => compareMoney(destinationAmount, sent) === 0))
      setDestinationAmount("");
  };

  const resetCreateDraft = () => {
    // The picker and the record of what it set go back with everything else, or
    // the next entry starts under a template it is no longer showing.
    setSelectedTemplateId("");
    setTemplateNotice("");
    templateApplied.current = new Set();
    const accountIds = defaultAccountIds(createType);
    setType(createType);
    setDate(calendarDateInTimezone(new Date(), timezone));
    setPayee(initialPayee ?? "");
    setDescription("");
    setCategoryId(initialCategoryId ?? "");
    setCategoryName(categories.find((category) => category.id === initialCategoryId)?.name ?? "");
    // The kind chosen for a brand-new category is about the entry that named
    // it, never the next one: left standing, the next entry's new category
    // silently defaulted to the refund direction somebody chose last time.
    setCategoryKind("");
    setLegs([]);
    setCategoryPickerVersion((version) => version + 1);
    setNotes("");
    setTags(startingTags());
    setLinks([]);
    setAdjustment(false);
    setFromAccountId(accountIds.fromAccountId);
    setToAccountId(accountIds.toAccountId);
    setAmount("");
    setDestinationAmount("");
  };

  /**
   * Fill the form in from a template.
   *
   * Only the fields the template carries are applied. A field it says nothing
   * about keeps whatever is in the form, which on an edit is the transaction's
   * own value and after typing is what was typed.
   *
   * The exception is a field the previously chosen template set, which goes
   * back to what the form held before any template. Without that, picking
   * "Rent" and then "Coffee" would leave Rent's amount attached to Coffee,
   * which is a wrong transaction one click from being committed.
   */
  const applyTemplate = (template: TransactionTemplate | undefined) => {
    setSelectedTemplateId(template?.id ?? "");
    setTemplateNotice("");
    if (!selectedTemplateId) {
      templateBaseline.current = {
        type,
        date,
        payee,
        description,
        notes,
        categoryId,
        categoryName,
        categoryKind,
        legs,
        fromAccountId,
        toAccountId,
        amount,
        destinationAmount,
        tags,
      };
    }
    const base = templateBaseline.current!;
    const previous = templateApplied.current;
    const draft = template?.draft ?? {};
    const missing: string[] = [];

    const take = <T,>(
      key: keyof TransactionTemplateDraft,
      value: T | undefined,
      restore: T,
      set: (next: T) => void,
    ) => {
      if (value !== undefined) set(value);
      else if (previous.has(key)) set(restore);
    };

    const nextType = draft.type ?? (previous.has("type") ? base.type : type);
    const held = carryAccounts(type, nextType, { fromAccountId, toAccountId }, otherAccountId);
    const before = carryAccounts(base.type, nextType, base, otherAccountId);

    setType(nextType);
    take("date", draft.date, base.date, setDate);
    take("payee", draft.payee, base.payee, setPayee);
    take("description", draft.description, base.description, setDescription);
    take("notes", draft.notes, base.notes, setNotes);
    take("amount", draft.amount, base.amount, setAmount);
    take(
      "destinationAmount",
      draft.destinationAmount,
      base.destinationAmount,
      setDestinationAmount,
    );

    if (hasTags(draft)) setTags(tagChoice(draft));
    else if (previous.has("tagIds") || previous.has("tagNames")) setTags(base.tags);

    // An account is taken only if it is still one the select can show.
    // Otherwise the field holds an id with no matching option: it looks empty,
    // passes the browser's own required check, and posts money to an account
    // the person cannot see.
    const frozen = new Set<string>();
    const resolveAccount = (id: string | undefined, fallback: string) => {
      if (!id) return fallback;
      if (selectableAccounts(accounts).some((account) => account.id === id)) return id;
      const kept = accounts.find((account) => account.id === id && account.frozen);
      if (kept) frozen.add(kept.name);
      else missing.push("account");
      return fallback;
    };
    const sideAfter = (side: DraftAccountField) =>
      draft[side] !== undefined
        ? resolveAccount(draft[side], before[side])
        : previous.has(side)
          ? before[side]
          : held[side];
    const from = sideAfter("fromAccountId");
    const to = sideAfter("toAccountId");
    // A transfer from one account to itself is never what was meant. The side
    // the template named is the one that stays.
    const onItself = nextType === "transfer" && from === to;
    setFromAccountId(onItself && draft.fromAccountId === undefined ? "" : from);
    setToAccountId(onItself && draft.fromAccountId !== undefined ? "" : to);

    // A split template replaces the whole category side, because legs and a
    // single category cannot both be sent. Amounts are optional on a template
    // leg, so a blank one stays blank and the remainder line asks for it.
    // The same rule both branches need: a category the picker cannot show must
    // not be carried in behind an empty-looking field.
    const usable = (id: string | undefined) =>
      // Archived reads the same as deleted here: the picker leaves it out, and
      // its id would be refused on save.
      categories.find((entry) => entry.id === id && !entry.archivedAt);
    const unfiled =
      nextType === "transfer" &&
      Boolean(draft.legs?.length || draft.categoryId || draft.categoryName);
    const filed = ["categoryId", "categoryName", "legs"].some((key) => previous.has(key));

    if (unfiled) {
      // Every kind fits a deposit or a withdrawal, one of them as a refund. A
      // transfer files under nothing, so there is nothing to choose again.
      setLegs([]);
      setCategoryId("");
      setCategoryName("");
    } else if (draft.legs?.length) {
      setCategoryId("");
      setCategoryName("");
      setLegs(
        draft.legs.map((leg) => {
          // A leg holding a dead id shows a blank picker, so the split reads as
          // merely unfinished rather than wrong. Cleared and named instead,
          // which is what the single-category branch below already does.
          const category = leg.categoryId ? usable(leg.categoryId) : undefined;
          const moved = partFields(leg);
          if (leg.categoryId && !category) missing.push("category");
          return {
            id: "",
            formKey: nextLegKey(),
            categoryId: category?.id ?? "",
            categoryName: category?.name ?? (leg.categoryId ? "" : (leg.categoryName ?? "")),
            ...moved,
            accountId: moved.accountId && resolveAccount(moved.accountId, ""),
            note: leg.note ?? "",
            tags: tagChoice(leg),
          };
        }),
      );
    } else if (draft.categoryId) {
      setLegs([]);
      const category = usable(draft.categoryId);
      if (!category) missing.push("category");
      setCategoryId(category?.id ?? "");
      setCategoryName(category?.name ?? "");
    } else if (draft.categoryName) {
      // A name rather than an id, matched or created on submit the way a typed
      // one is. Nothing is looked up here, so a template can name a category
      // this ledger does not have yet.
      setLegs([]);
      setCategoryId("");
      setCategoryName(draft.categoryName);
    } else if (filed) {
      setLegs(base.legs);
      setCategoryId(base.categoryId);
      setCategoryName(base.categoryName);
    }
    // Set here with the type, or the effect that clears it on a new type would
    // take the answer given before the template as well.
    kindType.current = nextType;
    if (draft.legs?.length || draft.categoryId || draft.categoryName) setCategoryKind("");
    else if (!template && nextType === base.type && (filed || categoryName === base.categoryName)) {
      setCategoryKind(base.categoryKind);
    } else if (nextType !== type) setCategoryKind("");
    setCategoryPickerVersion((version) => version + 1);
    templateApplied.current = new Set(Object.keys(draft));

    if (missing.length || unfiled || frozen.size) {
      setTemplateNotice(
        [
          ...[...frozen].map(
            (name) => `“${name}” is frozen, so this template's account was left out.`,
          ),
          ...(missing.length
            ? [
                `This template's ${[...new Set(missing)].join(" and ")} is no longer available. Choose again before saving.`,
              ]
            : []),
          ...(unfiled ? ["A transfer has no category, so this template's was left out."] : []),
        ].join(" "),
      );
    }
  };

  /** What the money on each account comes to with this saved, once the form says enough. */
  const there = transaction?.countedIn;
  const movements = (): Movement[] | null => {
    if (!date || !isMoney(amount)) return null;
    // A part whose account or amount is still to come says nothing yet.
    const parts = (splitting ? legs : []).flatMap((leg) =>
      leg.accountId && isMoney(partAmount(leg))
        ? [{ accountId: leg.accountId, amount: partAmount(leg) }]
        : [],
    );
    const entry = { date, payee, description, amount, legs: parts };
    if (type === "deposit") {
      return toAccountId ? movementsOf({ type, toAccountId, ...entry }, there) : null;
    }
    if (type === "withdrawal") {
      return fromAccountId ? movementsOf({ type, fromAccountId, ...entry }, there) : null;
    }
    if (!fromAccountId || !toAccountId || (crossCurrency && !isMoney(destinationAmount))) {
      return null;
    }
    return movementsOf(
      {
        type,
        date,
        payee,
        description,
        fromAccountId,
        toAccountId,
        sourceAmount: amount,
        ...(crossCurrency ? { destinationAmount } : {}),
      },
      there,
    );
  };
  const moved = movements();
  // A row in the queue moves nothing, and neither does a deleted entry.
  const reaches = moved && !staged && (transaction ? !transaction.deletedAt : mode === "commit");
  const agreed = reaches
    ? agreedBalanceChanges(
        accounts,
        transaction ? movementsOf(draftFromTransaction(transaction), there) : [],
        moved,
      )
    : [];

  const saveTransaction = useSaveOver<Transaction>((row) => entrySaid(draftFromTransaction(row)));
  const saveStaged = useSaveOver<StagedTransaction>((row) => entrySaid(row.draft));
  const mutation = useMutation<SavedEntry, Error, boolean | undefined>({
    mutationFn: async (forceDuplicate = false) => {
      setRepeatNotice("");
      const common = {
        date,
        payee,
        description: description || null,
        // A split says which categories the money went to, one per leg, so the
        // single category goes out cleared rather than alongside them. A
        // transfer keeps whatever it arrived with, carried through the way
        // externalId and templateId are: the picker is not rendered for one, and
        // "not shown" is not a reason to erase it.
        //
        // Switching the type to Transfer therefore also stops a name typed into
        // a picker that is now gone from creating a category on save.
        categoryId: splitting
          ? null
          : showsCategoryPicker
            ? categoryId || null
            : initial?.categoryId || null,
        // Only when the field did not settle on one this ledger already has.
        // The server matches it case-insensitively and creates it only if it
        // is genuinely new.
        categoryName: splitting
          ? null
          : showsCategoryPicker
            ? categoryId
              ? null
              : categoryName.trim() || null
            : initial?.categoryId
              ? null
              : initial?.categoryName || null,
        // Only ever about a name with nothing behind it. Sent as the form shows
        // it, whether or not anybody moved it: a row in the queue that says
        // nothing is settled by what the other rows naming the category do, and
        // this one was on screen as "Money you spent".
        ...(newCategories.length > 0 && (type !== "transfer" || categoryKind)
          ? { categoryKind: newCategoryKind }
          : {}),
        ...(splitting
          ? {
              legs: legs.map((leg) => {
                // As the form shows it, for a name still waiting to be created:
                // another part naming the same category may hold the answer.
                const waiting = newCategories.some(({ name }) => name === leg.categoryName);
                const kind = waiting ? kindOf(leg.categoryName) : "";
                return {
                  ...(leg.id ? { id: leg.id } : {}),
                  ...(leg.accountId === null
                    ? {
                        categoryId: leg.categoryId || null,
                        categoryName: leg.categoryId ? null : leg.categoryName.trim() || null,
                        ...(kind ? { categoryKind: kind } : {}),
                        // Said only where silence would be read as "the account
                        // it has": a part filed under nothing. A 0.2.2 server
                        // refuses the field, and a rollout has both.
                        ...(leg.id && !leg.categoryId && !leg.categoryName.trim()
                          ? { accountId: null }
                          : {}),
                      }
                    : { accountId: leg.accountId, externalId: leg.externalId.trim() || null }),
                  amount: partAmount(leg),
                  note: leg.note.trim() || null,
                  ...tagsSent(
                    leg.tags,
                    initial?.legs.some((held) => hasTags(held.tags)),
                  ),
                };
              }),
            }
          : {}),
        notes: notes || null,
        ...tagsSent(tags, hasTags(initial?.tags)),
        ...linksSent(links, initial?.links),
        // Kept while the entry is filed, so that taking the category off again
        // finds it what it was. Left out where it was never one.
        // Nor on a split that only moves money, which cannot be one.
        ...(type !== "transfer" && !onlyMoves && (adjustment || initial?.adjustment)
          ? { adjustment }
          : {}),
        // Sent whether or not it changed, because an edit that leaves it out
        // clears it, and the next import of the statement would bring the row
        // back in as a new transaction. A transfer's second one below is the
        // other way round: left out it is kept, so it goes only when changed.
        externalId: externalId.trim() || null,
        // Provenance, kept so a template can report what came of it. The
        // template last applied wins, and an entry that never had one keeps
        // whatever it arrived with rather than losing it on an edit.
        templateId: selectedTemplateId || initial?.templateId || null,
      };
      const draft: TransactionDraft =
        type === "deposit"
          ? { type, toAccountId, amount, ...common }
          : type === "withdrawal"
            ? { type, fromAccountId, amount, ...common }
            : {
                type,
                fromAccountId,
                toAccountId,
                sourceAmount: amount,
                // Only when the field that sets it is on screen. Between two
                // accounts in one currency there is no received amount to
                // state, and sending the one left in state made every edit of
                // the sent amount fail the zero-sum check against a number
                // nothing could reach.
                ...(crossCurrency && destinationAmount ? { destinationAmount } : {}),
                ...(destinationExternalId.trim() === (initial?.destinationExternalId ?? "")
                  ? {}
                  : { destinationExternalId: destinationExternalId.trim() || null }),
                ...common,
              };
      const said = JSON.stringify(draft);
      if (forceDuplicate) allowedTwice.current = said;
      const duplicateAllowed = allowedTwice.current === said;

      if (transaction) {
        return {
          transaction: await saveTransaction(
            `/api/v1/transactions/${transaction.id}`,
            transaction,
            { draft, allowDuplicate: duplicateAllowed },
            entrySaid(draft),
          ),
        };
      }
      if (staged) {
        return {
          staged: await saveStaged(
            `/api/v1/staged-transactions/${staged.id}`,
            staged,
            { draft },
            entrySaid(draft),
          ),
        };
      }
      const request = {
        draft,
        ...(mode === "commit" ? { allowDuplicate: duplicateAllowed } : {}),
      };
      const sent = json({
        ...request,
        idempotencyKey: retainedIdempotencyKey(submissionKeys.current, { mode, request }),
      });
      return mode === "stage"
        ? { staged: await api<StagedTransaction>("/api/v1/staged-transactions", sent) }
        : { transaction: await api<Transaction>("/api/v1/transactions", sent) };
    },
    onSuccess: async (saved) => {
      // The next entry may be the same again on purpose, two coffees in a day.
      submissionKeys.current.clear();
      allowedTwice.current = "";
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["transactions"] }),
        queryClient.invalidateQueries({ queryKey: ["staged"] }),
        queryClient.invalidateQueries({ queryKey: ["accounts"] }),
        queryClient.invalidateQueries({ queryKey: ["summary"] }),
        queryClient.invalidateQueries({ queryKey: ["budgets"] }),
        queryClient.invalidateQueries({ queryKey: ["forecast"] }),
        // Naming a category or a payee that does not exist yet creates it, so
        // the lists that show them are out of date the moment this returns.
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
        queryClient.invalidateQueries({ queryKey: ["payees"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
        // A template says how many entries came of it.
        queryClient.invalidateQueries({ queryKey: ["transaction-templates"] }),
      ]);
      if (!transaction && !staged && createAnother) {
        if (resetAfterSave) resetCreateDraft();
        setRepeatNotice(
          mode === "stage"
            ? "Transaction staged. Create another when ready."
            : "Transaction committed. Create another when ready.",
        );
        return;
      }
      onSaved?.(saved);
      onDone();
    },
  });

  return (
    <Form
      error={mutation.error}
      className="form-grid"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        mutation.mutate(undefined);
      }}
    >
      <ErrorSummary error={mutation.error}>
        {mutation.error instanceof ApiClientError &&
        mutation.error.code === "DUPLICATE" &&
        !staged ? (
          <Button type="button" variant="secondary" onClick={() => mutation.mutate(true)}>
            Commit anyway
          </Button>
        ) : null}
      </ErrorSummary>
      <RequiredNote />
      {templates.data?.length ? (
        <Field
          label="Start from a template"
          optional
          hint="Anything you change here stays here; the template is not touched."
        >
          <Select
            value={selectedTemplateId}
            onChange={(event) =>
              applyTemplate(templates.data?.find((entry) => entry.id === event.target.value))
            }
          >
            <option value="">No template</option>
            {templates.data.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {templateNotice ? <Alert kind="info">{templateNotice}</Alert> : null}
      <TransactionTypeChoice
        value={type}
        onChange={(next) => {
          setType(next);
          const held = carryAccounts(type, next, { fromAccountId, toAccountId }, otherAccountId);
          setFromAccountId(held.fromAccountId);
          setToAccountId(held.toAccountId);
        }}
      />
      <div className="two-columns">
        <Field label="Date" name="draft.date">
          <Input
            type="date"
            required
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </Field>
        <Field label="Payee" name="draft.payee">
          {/* The component, not a copy of it: PayeeInput's own comment says a
              second copy would be a second answer to "what counts as the same
              payee", and this form carried that second copy byte for byte. */}
          <PayeeInput autoFocus={autoFocus} required value={payee} onChange={setPayee} />
        </Field>
      </div>
      {type !== "deposit" ? (
        <Field
          label={type === "transfer" ? "From account" : "Account"}
          hint={accountHint(fromAccountId)}
          name="draft.fromAccountId"
        >
          <Select
            required
            value={fromAccountId}
            onChange={(event) => {
              setFromAccountId(event.target.value);
              // Money cannot go to where it came from, so the other side is
              // asked for again rather than kept as an answer that is refused.
              if (type === "transfer" && event.target.value === toAccountId) setToAccountId("");
              forgetEchoedReceivedAmount();
            }}
          >
            <option value="">Choose an account</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {type !== "withdrawal" ? (
        <Field
          label={type === "transfer" ? "To account" : "Account"}
          hint={accountHint(toAccountId)}
          name="draft.toAccountId"
        >
          <Select
            required
            value={toAccountId}
            onChange={(event) => {
              setToAccountId(event.target.value);
              forgetEchoedReceivedAmount();
            }}
          >
            <option value="">Choose an account</option>
            {destinationOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <div className={crossCurrency ? "two-columns" : ""}>
        <Field
          name={["draft.amount", "draft.sourceAmount"]}
          label={
            type === "transfer"
              ? moneyLabel("Amount sent", source?.currency)
              : moneyLabel("Amount", (type === "deposit" ? destination : source)?.currency)
          }
        >
          <MoneyInput
            required
            value={amount}
            onChange={(next) => {
              setAmount(next);
              setLegs(withRest(next, legs));
            }}
            placeholder="0.00"
          />
        </Field>
        {crossCurrency ? (
          <Field
            name="draft.destinationAmount"
            label={moneyLabel("Amount received", destination?.currency)}
            hint="The implied rate is saved with the transfer"
          >
            <MoneyInput
              required
              value={destinationAmount}
              onChange={setDestinationAmount}
              placeholder="0.00"
            />
          </Field>
        ) : null}
      </div>
      {/* Full width, as the template and recurrence forms draw it. It sat
          alone in a `.two-columns` row — left there when Category, its old
          partner, moved out to hold a split's legs — so it was the one
          half-width control in a column of full-width ones. */}
      <Field label="Description" optional name="draft.description">
        <Input
          value={description ?? ""}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Additional details"
        />
      </Field>
      {type === "transfer" ? null : (
        <Field
          label="Category"
          optional
          as="group"
          // The browser's preview of the server's category rule, on the field
          // it is about. It was an alert at the foot of the form, so the
          // Category group never said it was wrong and nothing pointed at the
          // sentence (`web.md` 8.1).
          error={entrySideError || splitProblem}
          name={["draft.categoryId", "draft.categoryName", "draft.categoryKind", "draft.legs"]}
        >
          <CategoryLegs
            key={categoryPickerVersion}
            categories={categories}
            categoryId={categoryId ?? ""}
            categoryName={shownCategoryName}
            onCategoryChange={(nextId, nextName) => {
              setCategoryId(nextId);
              setCategoryName(nextName);
              // The answer was about the name it was given for.
              if (normalizeHumanName(nextName) !== normalizeHumanName(categoryName)) {
                setCategoryKind("");
              }
            }}
            legs={legs}
            onLegsChange={setLegs}
            onUnsplit={(only) => {
              setTags(joinedTags(tags, only.tags));
              setNotes(joinedNotes(notes, only.note));
              setCategoryKind(asCategoryKind(only.categoryKind) || categoryKind);
            }}
            addedBy={staged || mode === "stage" ? "commit" : "save"}
            total={amount}
            currency={ownAccount?.currency}
            type={type}
            accounts={accounts}
            ownAccountId={type === "deposit" ? toAccountId : fromAccountId}
            accountHint={accountHint}
            interest={{ date, exceptTransactionId: transaction?.id }}
          />
          <CategoryKindQuestions
            named={newCategories}
            type={type}
            inSplit={splitting}
            onAnswer={(name, answer) => {
              if (splitting) setLegs(withKindFor(legs, name, answer));
              else setCategoryKind(answer);
            }}
          />
        </Field>
      )}
      {type === "transfer" || splitting || categoryId || categoryName.trim() ? null : (
        <label className="check-label">
          <input
            type="checkbox"
            checked={adjustment}
            onChange={(event) => setAdjustment(event.target.checked)}
          />
          {ADJUSTMENT_LABEL}: counts as neither income nor spending
        </label>
      )}
      <TagsField path="draft" value={tags} onChange={setTags} />
      <Field label="Notes" optional name="draft.notes">
        <Textarea rows={3} value={notes ?? ""} onChange={(event) => setNotes(event.target.value)} />
      </Field>
      <Field
        label="Links"
        optional
        hint="Web addresses of things kept elsewhere, such as a receipt."
        as="group"
        name="draft.links"
      >
        <LinksInput value={links} onChange={setLinks} />
      </Field>
      {/* Only where there is something to correct. A new entry has no statement
          line behind it, and an import brings its own. */}
      {transaction || staged ? (
        <>
          <Field
            label={type === "transfer" ? "From account’s bank reference" : "Bank reference"}
            optional
            hint={BANK_REFERENCE_HINT}
            name="draft.externalId"
          >
            <Input value={externalId} onChange={(event) => setExternalId(event.target.value)} />
          </Field>
          {type === "transfer" ? (
            <Field
              label="To account’s bank reference"
              optional
              hint={BANK_REFERENCE_HINT}
              name="draft.destinationExternalId"
            >
              <Input
                value={destinationExternalId}
                onChange={(event) => setDestinationExternalId(event.target.value)}
              />
            </Field>
          ) : null}
          {splitting
            ? legs.map((leg, index) =>
                leg.accountId === null ? null : (
                  <Field
                    key={leg.id || leg.formKey}
                    label={`${accounts.find(({ id }) => id === leg.accountId)?.name ?? `Part ${index + 1}`}’s bank reference`}
                    optional
                    hint={BANK_REFERENCE_HINT}
                    name={`draft.legs.${index}.externalId`}
                  >
                    <Input
                      value={leg.externalId}
                      onChange={(event) =>
                        setLegs(
                          legs.map((one) =>
                            one === leg ? { ...one, externalId: event.target.value } : one,
                          ),
                        )
                      }
                    />
                  </Field>
                ),
              )
            : null}
        </>
      ) : null}
      {staged ? <ArrivedAs rawData={staged.rawData} /> : null}
      {!transaction && !staged ? (
        <>
          <fieldset className="commit-choice">
            <legend>What should happen next?</legend>
            <label>
              <input
                type="radio"
                name={modeGroup}
                checked={mode === "commit"}
                onChange={() => setMode("commit")}
              />
              <span>
                <strong>Commit now</strong>
                <small>Include it in balances immediately</small>
              </span>
            </label>
            <label>
              <input
                type="radio"
                name={modeGroup}
                checked={mode === "stage"}
                onChange={() => setMode("stage")}
              />
              <span>
                <strong>Stage for review</strong>
                <small>Keep it out of balances until approved</small>
              </span>
            </label>
          </fieldset>
          <fieldset className="repeat-entry-options" aria-label="Repeat transaction entry">
            <label className="check-label">
              <input
                type="checkbox"
                checked={createAnother}
                disabled={mutation.isPending}
                onChange={(event) => {
                  setCreateAnother(event.target.checked);
                  if (!event.target.checked) setResetAfterSave(false);
                }}
              />
              After saving/staging, return to create another
            </label>
            {createAnother ? (
              <label className="check-label repeat-entry-reset">
                <input
                  type="checkbox"
                  checked={resetAfterSave}
                  disabled={mutation.isPending}
                  onChange={(event) => setResetAfterSave(event.target.checked)}
                />
                Reset after saving/staging
              </label>
            ) : null}
          </fieldset>
        </>
      ) : null}
      {repeatNotice ? <Alert kind="success">{repeatNotice}</Alert> : null}
      <AgreedBalanceWarning sentences={agreedSentences(agreed)} />
      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={mutation.isPending}
          disabled={!splitSettled || Boolean(entrySideError || splitProblem)}
          // The remainder line above already says what is left to assign, so
          // this names the other condition, which had nothing beside it.
          disabledReason={
            entrySideError
              ? "Fix the category above before saving."
              : splitProblem
                ? FIX_SPLIT
                : "The split has to add up before this can be saved."
          }
        >
          {transaction || staged
            ? "Save changes"
            : mode === "stage"
              ? "Stage transaction"
              : "Commit transaction"}
        </Button>
      </div>
    </Form>
  );
}

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

// Ordered by the shared list, so the picker cannot offer an ordinal the schema
// refuses or miss one it accepts.
const ORDINAL_LABELS: Record<RecurrenceOrdinal, string> = {
  1: "First",
  2: "Second",
  3: "Third",
  4: "Fourth",
  [-1]: "Last",
};
const ORDINAL_NAMES = recurrenceOrdinals.map((value) => ({
  value,
  label: ORDINAL_LABELS[value],
}));

const FREQUENCY_UNITS: Record<RecurrenceFrequencyName, string> = {
  daily: "day",
  weekly: "week",
  monthly: "month",
  yearly: "year",
};

/**
 * The frequency options, iterated rather than written out twice.
 *
 * Two selects spelled the same four `<option>`s by hand, so a fifth frequency
 * added to the schema would have rendered in neither and failed nowhere. The
 * `Record` is what makes the labels exhaustive: a new member is a compile error
 * here rather than a select that quietly lost an option. Same shape as
 * `ORDINAL_NAMES` above.
 */
const FREQUENCY_LABELS: Record<RecurrenceFrequencyName, string> = {
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  yearly: "Yearly",
};
const FREQUENCY_OPTIONS = recurrenceFrequencies.map((value) => ({
  value,
  label: FREQUENCY_LABELS[value],
}));

const WEEKEND_CLAUSES: Record<Recurrence["weekendPolicy"], string> = {
  allow: "",
  skip: ", skipping weekends",
  previous_business_day: ", moved off a weekend to Friday",
  next_business_day: ", moved off a weekend to Monday",
};

/**
 * How a schedule reads in a sentence, for the list.
 *
 * What it does about a weekend or a short month is said only where the schedule
 * can meet one: a rule for every Tuesday keeps whichever policy it was saved
 * with, and naming it there would describe a thing that never happens.
 */
export function scheduleSentence(
  schedule: Pick<
    Recurrence,
    "frequency" | "interval" | "anchorDate" | "monthPolicy" | "weekendPolicy"
  > & { positionOrdinal?: number | null; positionWeekday?: number | null },
) {
  const { frequency, interval, anchorDate, positionOrdinal, positionWeekday } = schedule;
  const unit = FREQUENCY_UNITS[frequency];
  const every = interval === 1 ? `Every ${unit}` : `Every ${interval} ${unit}s`;
  const month = MONTH_NAMES[Number(anchorDate.slice(5, 7)) - 1];
  const day = Number(anchorDate.slice(8, 10));
  const yearly = frequency === "yearly";

  let on = "";
  let shortMonth = "";
  let weekday: number | null = null;
  if (positionOrdinal != null && positionWeekday != null) {
    const ordinal = ORDINAL_NAMES.find((one) => one.value === positionOrdinal)?.label.toLowerCase();
    weekday = positionWeekday;
    on = `, on the ${ordinal} ${WEEKDAY_NAMES[weekday]}${yearly ? ` of ${month}` : ""}`;
  } else if (frequency === "weekly") {
    weekday = weekdayOf(anchorDate);
    on = `, on ${WEEKDAY_NAMES[weekday]}`;
  } else if (yearly) {
    on = `, on ${month} ${day}`;
    if (month === "February" && day === 29) {
      shortMonth =
        schedule.monthPolicy === "skip" ? ", in leap years only" : " or the last day of February";
    }
  } else if (frequency === "monthly") {
    on = `, on day ${day}`;
    if (day > 28) {
      shortMonth =
        schedule.monthPolicy === "skip"
          ? ", skipping shorter months"
          : " or the last day of a shorter month";
    }
  }
  const meetsWeekend = weekday === null || weekday === 0 || weekday === 6;
  return `${every}${on}${shortMonth}${meetsWeekend ? WEEKEND_CLAUSES[schedule.weekendPolicy] : ""}`;
}

/** Whether every date left on a stored schedule is one its own policies skip. */
export function neverProposes({ positionOrdinal, positionWeekday, ...recurrence }: Recurrence) {
  const position =
    positionOrdinal != null && positionWeekday != null
      ? { ordinal: positionOrdinal as RecurrencePosition["ordinal"], weekday: positionWeekday }
      : null;
  return nextKeptOccurrenceAfter({ ...recurrence, position }, scheduleCursor(recurrence)) === null;
}

/**
 * The next five dates a recurrence will actually propose on.
 *
 * The floor is the scheduler's own: it proposes nothing dated before the day the
 * recurrence may first reach back to, so a policy that moves an occurrence
 * backwards over that line produces no row. Showing it here would promise a date
 * no tick will ever write.
 */
function recurrenceProposalDates(
  rule: RecurrenceSchedule,
  watermark: { proposesFrom: string; lastOccurrenceDate: string | null },
): { occurrenceDate: string; postedDate: string | null }[] {
  const dates: { occurrenceDate: string; postedDate: string | null }[] = [];
  let cursor = scheduleCursor(watermark);
  try {
    for (let attempts = 0; dates.length < 5 && attempts < 60; attempts += 1) {
      const next = nextOccurrenceAfter(rule, cursor);
      cursor = next.occurrenceDate;
      // A skipped occurrence stays: the list says so, and "your 31st schedule
      // skips February" is worth seeing. Only a date the floor will swallow is
      // dropped, because that one is a promise no tick will keep.
      if (!proposalFloorSwallows(next.postedDate, watermark.proposesFrom)) dates.push(next);
    }
  } catch {
    return [];
  }
  return dates;
}

/**
 * A standing instruction, and its own form for the reason a template has one.
 *
 * It collects a shape with no date, because the schedule supplies that, and a
 * schedule whose awkward-date policies only make sense for some frequencies.
 * The preview is computed with the same arithmetic the scheduler runs, so what
 * it shows is what will actually be proposed rather than a second opinion.
 */
export function RecurrenceForm({
  accounts,
  categories,
  recurrence,
  initialShape,
  initialAnchorDate,
  onSaved,
  onDone,
}: {
  accounts: Account[];
  categories: Category[];
  recurrence?: Recurrence;
  initialShape?: RecurrenceShapeSeed;
  initialAnchorDate?: string;
  onSaved?: (saved: Recurrence) => void;
  onDone: () => void;
}) {
  const timezone = useTimezone();
  // A shared `name` is what makes a set of radios one group to the browser: the
  // arrows move between them and the group is one tab stop rather than several.
  // It comes from useId so two instances of this form on one page stay separate
  // groups — a constant would merge them and choosing in one would clear the
  // other.
  const monthDayGroup = useId();
  const today = useToday(timezone);
  const shape = recurrence?.shape ?? initialShape;
  const [name, setName] = useState(recurrence?.name ?? "");
  const [type, setType] = useState<TransactionType>(shape?.type ?? "withdrawal");
  const [payee, setPayee] = useState(shape?.payee ?? "");
  const [fromAccountId, setFromAccountId] = useState(
    (shape && "fromAccountId" in shape ? shape.fromAccountId : "") || "",
  );
  const [toAccountId, setToAccountId] = useState(
    (shape && "toAccountId" in shape ? shape.toAccountId : "") || "",
  );
  const [amount, setAmount] = useState(shape?.amount ?? "");
  // The received side of a cross-currency transfer, which the schema has
  // accepted since 0.1.4 and this form did not offer. An agent could pin it and
  // a person could not, which is the parity defect `AGENTS.md` names, and the
  // form argued the opposite in an alert: that the amount received is not
  // something a schedule can know. Both are true — usually it cannot, and a
  // standing order at an agreed rate can — so the field is here and optional,
  // and the alert says what leaving it blank does.
  const [destinationAmount, setDestinationAmount] = useState(
    (shape && "destinationAmount" in shape ? (shape.destinationAmount ?? "") : "") || "",
  );
  const [categoryId, setCategoryId] = useState(shape?.categoryId ?? "");
  // Seeded from the stored shape, for the reason the transaction form gives:
  // saving an edit replaces the shape whole, so an answer not read back here was
  // an answer the next proposal did not carry, and a recurring refund was
  // proposed as income.
  const [categoryKind, setCategoryKind] = useState<CategoryKind | "">(() =>
    asCategoryKind(shape && "categoryKind" in shape ? shape.categoryKind : undefined),
  );
  // A stored shape may name its category rather than cite one, the way a CSV
  // import or an agent leaves it. Seeding from the id alone dropped the name on
  // the floor, and saving then wrote the recurrence back with no category.
  const [categoryName, setCategoryName] = useState(
    categories.find((category) => category.id === shape?.categoryId)?.name ??
      shape?.categoryName ??
      "",
  );
  const [legs, setLegs] = useState<TransactionFormLeg[]>(() =>
    (shape?.legs ?? []).map((leg) => ({
      id: "",
      formKey: nextLegKey(),
      categoryId: leg.categoryId ?? "",
      categoryName:
        categories.find((category) => category.id === leg.categoryId)?.name ??
        leg.categoryName ??
        "",
      categoryKind: asCategoryKind("categoryKind" in leg ? leg.categoryKind : undefined),
      ...partFields(leg),
      note: leg.note ?? "",
      tags: tagChoice(leg),
    })),
  );
  const [description, setDescription] = useState(shape?.description ?? "");
  const [notes, setNotes] = useState(shape?.notes ?? "");
  const [tags, setTags] = useState(() => tagChoice(shape));
  const [frequency, setFrequency] = useState<RecurrenceFrequencyName>(
    recurrence?.frequency ?? "monthly",
  );
  const [interval, setInterval] = useState(String(recurrence?.interval ?? 1));
  // A row's own date, when it seeds one. The anchor is what fixes the day of
  // the month and the weekday a schedule repeats on, so rent paid on the 1st
  // anchored to whatever today happens to be would quietly become a schedule
  // for a different day, agreeing with itself in the preview.
  const [anchorDate, setAnchorDate] = useState(
    recurrence?.anchorDate ?? (initialAnchorDate || today),
  );
  const [monthPolicy, setMonthPolicy] = useState(recurrence?.monthPolicy ?? "last_day");
  const [weekendPolicy, setWeekendPolicy] = useState(recurrence?.weekendPolicy ?? "allow");
  const [byPosition, setByPosition] = useState(recurrence?.positionOrdinal != null);
  const [ordinal, setOrdinal] = useState<RecurrencePosition["ordinal"]>(
    (recurrence?.positionOrdinal as RecurrencePosition["ordinal"]) ?? 1,
  );
  const [weekday, setWeekday] = useState(recurrence?.positionWeekday ?? 1);
  const [notifyOnCreate, setNotifyOnCreate] = useState(recurrence?.notifyOnCreate ?? false);
  const notificationsAvailable = useNotificationsAvailable();
  const queryClient = useQueryClient();

  const positional = frequency === "monthly" || frequency === "yearly";
  const usesPosition = positional && byPosition;
  // The whole schedule through the contract the server parses, rather than one
  // field at a time. A form that checks its own fields is a second, weaker copy
  // of that contract: `Number(interval) || 1` admitted -1, which is a schedule
  // whose occurrences never advance and a preview that never returns.
  const parsedSchedule = recurrenceScheduleSchema.safeParse({
    frequency,
    interval: interval.trim() === "" ? 1 : Number(interval),
    anchorDate,
    monthPolicy,
    weekendPolicy,
    position: usesPosition ? { ordinal, weekday } : null,
  });
  const intervalNumber =
    Number.isInteger(Number(interval)) && Number(interval) >= 1 ? Number(interval) : null;
  // A weekend policy moves a date up to two days, so a daily schedule of one
  // or two days can put two occurrences on one date. The queue refuses to
  // commit rows that alike, so the server refuses the combination outright.
  // Disabling it here says so before the refusal does.
  //
  // An interval that cannot be read yet counts as blocked rather than allowed:
  // clearing the field to retype it would otherwise unlock the two options and
  // take away the note explaining them, and typing 1 back would silently reset
  // whichever one had been picked.
  const businessDayBlocked =
    frequency === "daily" && (intervalNumber === null || intervalNumber <= 2);

  useEffect(() => {
    if (businessDayBlocked && weekendPolicy.endsWith("business_day")) {
      // The reminder form's twin, and stored for the same reason: the reset has
      // to hold once the interval that forbade the policy is gone, or typing 3
      // back would silently return a schedule nobody asked for a second time.
      // oxlint-disable-next-line react/set-state-in-effect
      setWeekendPolicy("allow");
    }
  }, [businessDayBlocked, weekendPolicy]);

  // The same rule the transaction form applies. A category that cannot cover
  // this kind of entry is refused once per occurrence, at commit, rather than
  // here, so carrying one over would produce a queue of rows nobody can commit
  // and no explanation of why.
  useEffect(() => {
    // Only the two types that file an entry under a category. A transfer keeps
    // whatever it arrived with, the way the transaction form and a CSV round
    // trip do: the picker is hidden for a transfer rather than emptied, so
    // clearing here would delete a category somebody chose on purpose, and on
    // the edit path it would delete one already saved.
    // An archived category is refused on every occurrence, at commit, whatever
    // the type. A row filed under one still shows its name, and the picker
    // keeps a category that is already selected, so seeded it reads exactly
    // like a live one and nothing would say otherwise until the queue did,
    // once per proposal, forever.
    //
    // Kind is the type's own rule and only the two that file under a category
    // have one. A transfer keeps whatever it arrived with, the way the
    // transaction form and a CSV round trip do: its picker is hidden rather
    // than emptied, so clearing on kind would delete a category somebody chose
    // on purpose, and on the edit path one already saved.
    const usable = (category: Category) => !category.archivedAt;
    const selected = categories.find((category) => category.id === categoryId);
    if (selected && !usable(selected)) {
      // Synchronizing with the categories query: archiving happens on another
      // page and arrives here on a refetch. Cleared rather than derived because
      // somebody now has to choose again, and a name derived away on render
      // would leave the field looking merely empty on the next save.
      // oxlint-disable-next-line react/set-state-in-effect
      setCategoryId("");
      setCategoryName("");
    }
    // A split's legs each carry their own category and are refused at commit
    // exactly as the single one is.
    const keptLegs = legs.map((leg) => {
      const legCategory = categories.find((one) => one.id === leg.categoryId);
      return legCategory && !usable(legCategory)
        ? { ...leg, categoryId: "", categoryName: "" }
        : leg;
    });
    if (keptLegs.some((leg, index) => leg !== legs[index])) setLegs(keptLegs);
  }, [categories, categoryId, legs, type]);

  // What the effect above emptied, for as long as the field it was in is empty:
  // a blank Category on a schedule that has one says nothing about why.
  const categoryLeftBlank =
    legs.length > 0
      ? legs.some((leg) => leg.accountId === null && !leg.categoryId && !leg.categoryName.trim())
      : !categoryId && !categoryName.trim();
  const archivedName = categoryLeftBlank
    ? categories.find(
        (category) =>
          category.archivedAt &&
          [shape?.categoryId, ...(shape?.legs ?? []).map((leg) => leg.categoryId)].includes(
            category.id,
          ),
      )?.name
    : undefined;

  // The watermark the scheduler will seek from, not one derived from the anchor.
  // A positioned rule's first occurrence can fall earlier in the anchor's month,
  // so seeding from the anchor previewed a first date the scheduler would skip
  // straight past.
  const previewWatermark = recurrence
    ? { proposesFrom: recurrence.proposesFrom, lastOccurrenceDate: recurrence.lastOccurrenceDate }
    : { proposesFrom: today, lastOccurrenceDate: null };
  // Worked out during render rather than memoized, for the reason the reminder
  // preview is. The dependency array named the fields the schedule is built from
  // rather than the parse result it reads, and those are not the same set:
  // `intervalNumber` is null for an interval of "abc" and null again for a blank
  // field, while only the blank one parses, so typing over either with the other
  // left whichever list was already on screen.
  const preview = parsedSchedule.success
    ? recurrenceProposalDates(parsedSchedule.data, previewWatermark)
    : [];
  const everyDateSkipped =
    parsedSchedule.success &&
    nextKeptOccurrenceAfter(parsedSchedule.data, scheduleCursor(previewWatermark)) === null;

  const saveOver = useSaveOver<Recurrence>((row) =>
    recurrenceSaid({
      ...row,
      schedule: {
        ...row,
        position:
          row.positionOrdinal === null || row.positionWeekday === null
            ? null
            : { ordinal: row.positionOrdinal, weekday: row.positionWeekday },
      },
    }),
  );
  const mutation = useMutation({
    mutationFn: () => {
      const trimmed = (value: string) => (value.trim() ? value.trim() : undefined);
      // Whatever is on screen, not a filtered subset of it: `ready` above has
      // already refused a split with a blank row, so anything less than the
      // whole list here would be silently posting a different division.
      const kept = splitting ? legs : [];
      const body = {
        name: name.trim(),
        shape: {
          type,
          payee: payee.trim(),
          ...(type !== "deposit" ? { fromAccountId } : {}),
          ...(type !== "withdrawal" ? { toAccountId } : {}),
          ...(trimmed(amount) ? { amount: trimmed(amount) } : {}),
          ...(crossCurrency && trimmed(destinationAmount)
            ? { destinationAmount: trimmed(destinationAmount) }
            : {}),
          ...(kept.length >= 2
            ? {
                legs: kept.map((leg) => {
                  // The answer for its name, as the transaction form sends it, or
                  // the one stored, which goes back as the entry's own does below.
                  const waiting = newCategories.some(({ name }) => name === leg.categoryName);
                  const kind = waiting
                    ? kindOf(leg.categoryName)
                    : asCategoryKind(leg.categoryKind);
                  return {
                    ...(leg.accountId === null
                      ? {
                          ...categorySent(leg, shape?.legs ?? []),
                          ...(kind ? { categoryKind: kind } : {}),
                        }
                      : { accountId: leg.accountId }),
                    amount: partAmount(leg),
                    ...(trimmed(leg.note) ? { note: trimmed(leg.note) } : {}),
                    ...tagsSent(leg.tags, shape?.legs?.some(hasTags)),
                  };
                }),
              }
            : categorySent({ categoryId, categoryName }, [shape])),
          ...(trimmed(description) ? { description: trimmed(description) } : {}),
          ...(trimmed(notes) ? { notes: trimmed(notes) } : {}),
          ...tagsSent(tags, hasTags(shape)),
          // Asked about a name that is new, and sent as the form shows it, for
          // the reason the transaction form does. Otherwise the answer stored
          // goes back: it decides nothing while the category is here, and it is
          // what the next proposal needs if that is renamed or merged away.
          ...(newCategories.length > 0 && (type !== "transfer" || categoryKind)
            ? { categoryKind: newCategoryKind }
            : shape?.categoryKind
              ? { categoryKind: shape.categoryKind }
              : {}),
        },
        schedule: parsedSchedule.data,
        notifyOnCreate,
      };
      return recurrence
        ? saveOver(
            `/api/v1/recurrences/${recurrence.id}`,
            recurrence,
            body,
            recurrenceSaid({ ...body, schedule: parsedSchedule.data ?? {} }),
          )
        : api<Recurrence>("/api/v1/recurrences", json(body));
    },
    onSuccess: async (saved) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["recurrences"] }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
        // What is still to come is worked out from these.
        queryClient.invalidateQueries({ queryKey: ["forecast"] }),
      ]);
      onSaved?.(saved);
      onDone();
    },
  });

  const accountOptions = selectableAccounts(accounts, fromAccountId, toAccountId);
  const accountHint = (id: string) =>
    frozenNote(accounts, id, "what this proposes cannot be committed");
  const accountReady = type === "deposit" ? toAccountId : fromAccountId;
  const transferReady = type !== "transfer" || (fromAccountId && toAccountId);
  // A rate belongs to the day it was got, so a recurrence does not keep one.
  // The received amount is the one field a proposal cannot carry, and saying so
  // here beats a queue of rows refused for a reason stated once per row.
  const sendingAccount = accounts.find((account) => account.id === fromAccountId);
  const receivingAccount = accounts.find((account) => account.id === toAccountId);
  // Both have to be found. An archived account is not in this list, and
  // comparing what two misses returned made a genuinely mixed pair look like a
  // matched one, while one miss made a matched pair look mixed.
  const crossCurrency =
    type === "transfer" &&
    Boolean(sendingAccount) &&
    Boolean(receivingAccount) &&
    sendingAccount!.currency !== receivingAccount!.currency;
  // A recurrence's legs are required and must add up, unlike a template's,
  // because the same division is replayed on every occurrence: one that does
  // not balance proposes a row nobody can commit, over and over.
  const splitting = type !== "transfer" && legs.length >= 2;
  /**
   * Category names this ledger does not have yet, and what kind to make them.
   *
   * The same question `TransactionForm` asks, for the same reason and with the
   * same words: a recurring refund into a spending category nobody has created
   * yet would otherwise be filed as income, once a month, forever. The schema
   * has carried `categoryKind` since the refund work; only this form did not
   * ask, so an agent could set it and a person could not.
   */
  const newCategoryKind: CategoryKind = categoryKind || (type === "deposit" ? "income" : "expense");
  const kindOf = kindByName(splitting ? legs : [], newCategoryKind);
  const namedForKind = (
    splitting
      ? legs.map((leg) => ({ id: leg.categoryId, name: leg.categoryName }))
      : [{ id: categoryId, name: categoryName }]
  ).map(({ id, name }) => {
    const known =
      categories.find((category) => category.id === id) ??
      (name.trim()
        ? categories.find(
            (category) => normalizeHumanName(category.name) === normalizeHumanName(name),
          )
        : undefined);
    const isNew = !known && name.trim() !== "";
    const kind = known?.kind ?? (isNew ? kindOf(name) : undefined);
    return { name, kind, isNew };
  });
  const newCategories = namedForKind.flatMap(({ isNew, name, kind }) =>
    isNew && kind ? [{ name, kind }] : [],
  );
  // The same rule TransactionForm previews, for a harsher reason: a one-time
  // mixed split is refused once at the moment somebody is looking, while a
  // recurrence that saved cleanly proposes an uncommittable row every
  // occurrence forever. One function, so the sentence here is the sentence
  // the commit would eventually throw.
  const entrySide =
    type === "transfer"
      ? null
      : resolveEntrySide(
          type,
          namedForKind
            .map(({ kind }) => kind)
            .filter((kind): kind is CategoryKind => Boolean(kind)),
        );
  const entrySideError = entrySide && !entrySide.ok ? entrySide.message : "";
  const splitSettled = !splitting || isZeroMoney(splitRemainder(amount, legs));
  const splitProblem = splitting
    ? partProblem(legs, accounts, type === "deposit" ? toAccountId : fromAccountId)
    : undefined;
  // Every leg of a split has to say where it went and how much, or the save
  // silently posts fewer legs than are on screen. A row left blank used to be
  // dropped, which took the split below two and sent no category at all.
  const legsComplete =
    !splitting ||
    legs.every(
      (leg) => (leg.accountId ?? (leg.categoryId || leg.categoryName.trim())) && leg.amount.trim(),
    );
  const ready = Boolean(
    name.trim() &&
    payee.trim() &&
    accountReady &&
    transferReady &&
    splitSettled &&
    legsComplete &&
    !entrySideError &&
    !splitProblem &&
    parsedSchedule.success,
  );

  return (
    <Form
      error={mutation.error}
      className="form-grid"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) mutation.mutate();
      }}
    >
      <ErrorSummary error={mutation.error} />
      <RequiredNote />
      <Field label="Name" hint="What you will pick it out by later." name="name">
        <Input
          autoFocus
          required
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Rent"
        />
      </Field>

      <TransactionTypeChoice
        value={type}
        onChange={(next) => {
          setType(next);
          const held = carryAccounts(type, next, { fromAccountId, toAccountId });
          setFromAccountId(held.fromAccountId);
          setToAccountId(held.toAccountId);
        }}
      />

      {/* Required, as the shared schema says ("Payee is required") and as the
          transaction form's payee already was: a field neither marked optional
          nor required is the bug `web.md` 8.4 names, and the browser never
          blocked a blank one. */}
      <Field label="Payee" name="shape.payee">
        <PayeeInput required value={payee} onChange={setPayee} />
      </Field>

      {type !== "deposit" ? (
        <Field
          label={type === "transfer" ? "From account" : "Account"}
          hint={accountHint(fromAccountId)}
          name="shape.fromAccountId"
        >
          <Select
            required
            value={fromAccountId}
            onChange={(event) => setFromAccountId(event.target.value)}
          >
            <option value="">Choose an account</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {type !== "withdrawal" ? (
        <Field
          label={type === "transfer" ? "To account" : "Account"}
          hint={accountHint(toAccountId)}
          name="shape.toAccountId"
        >
          <Select
            required
            value={toAccountId}
            onChange={(event) => setToAccountId(event.target.value)}
          >
            <option value="">Choose an account</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} · {account.currency}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      <div className={crossCurrency ? "two-columns" : ""}>
        <Field
          name={["shape.amount", "shape.sourceAmount"]}
          label={
            crossCurrency
              ? moneyLabel("Amount sent", sendingAccount?.currency)
              : moneyLabel(
                  "Amount",
                  (type === "deposit" ? receivingAccount : sendingAccount)?.currency,
                )
          }
          hint="Leave blank when it differs every time. Each proposal then waits on Staged transactions for a number."
        >
          <MoneyInput value={amount} onChange={setAmount} placeholder="0.00" />
        </Field>
        {crossCurrency ? (
          <Field
            name="shape.destinationAmount"
            label={moneyLabel("Amount received", receivingAccount?.currency)}
            optional
            hint="Leave blank unless the rate is agreed in advance."
          >
            <MoneyInput
              value={destinationAmount}
              onChange={setDestinationAmount}
              placeholder="0.00"
            />
          </Field>
        ) : null}
      </div>

      {type === "transfer" ? null : (
        <Field
          label="Category"
          optional
          as="group"
          // The browser's preview of the server's category rule, on the field
          // it is about. It was an alert at the foot of the form, so the
          // Category group never said it was wrong and nothing pointed at the
          // sentence (`web.md` 8.1).
          error={entrySideError || splitProblem}
          hint={
            archivedName
              ? `“${archivedName}” is archived. Choose another category, or type its name to bring it back.`
              : undefined
          }
          name={["shape.categoryId", "shape.categoryName", "shape.categoryKind", "shape.legs"]}
        >
          <CategoryLegs
            categories={categories}
            categoryId={categoryId}
            categoryName={categoryName}
            onCategoryChange={(nextId, nextName) => {
              setCategoryId(nextId);
              setCategoryName(nextName);
              // The answer was about the name it was given for.
              if (normalizeHumanName(nextName) !== normalizeHumanName(categoryName)) {
                setCategoryKind("");
              }
            }}
            legs={legs}
            onLegsChange={setLegs}
            onUnsplit={(only) => {
              setTags(joinedTags(tags, only.tags));
              setNotes(joinedNotes(notes, only.note));
              setCategoryKind(asCategoryKind(only.categoryKind) || categoryKind);
            }}
            addedBy="proposal"
            total={amount}
            currency={(type === "deposit" ? receivingAccount : sendingAccount)?.currency}
            type={type}
            accounts={accounts}
            ownAccountId={type === "deposit" ? toAccountId : fromAccountId}
            accountHint={accountHint}
          />
          <CategoryKindQuestions
            named={newCategories}
            type={type}
            inSplit={splitting}
            onAnswer={(name, answer) => {
              if (splitting) setLegs(withKindFor(legs, name, answer));
              else setCategoryKind(answer);
            }}
          />
        </Field>
      )}
      <TagsField path="shape" value={tags} onChange={setTags} />

      <fieldset className="form-fieldset">
        <legend>Schedule</legend>
        <div className="two-columns">
          <Field label="Repeats" name="schedule.frequency">
            <Select
              value={frequency}
              onChange={(event) => setFrequency(event.target.value as RecurrenceFrequencyName)}
            >
              {FREQUENCY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={`Every N ${FREQUENCY_UNITS[frequency]}s`}
            // Blank is read as every one; see the reminder's interval above.
            hint="1 means every one, and so does leaving it blank."
            name="schedule.interval"
          >
            <Input
              type="number"
              min={1}
              max={366}
              value={interval}
              onChange={(event) => setInterval(event.target.value)}
            />
          </Field>
        </div>

        <Field
          name="schedule.anchorDate"
          label="Starting"
          hint="The first candidate date, and the one every later date is counted from. Nothing dated before today is ever proposed."
        >
          <Input
            type="date"
            required
            value={anchorDate}
            onChange={(event) => setAnchorDate(event.target.value)}
          />
        </Field>

        {positional ? (
          <>
            <div className="radio-row" role="radiogroup" aria-label="Day of the month">
              <label className="check-label">
                <input
                  type="radio"
                  name={monthDayGroup}
                  checked={!byPosition}
                  onChange={() => setByPosition(false)}
                />
                On day {Number(anchorDate.slice(8, 10)) || 1} of the month
              </label>
              <label className="check-label">
                <input
                  type="radio"
                  name={monthDayGroup}
                  checked={byPosition}
                  onChange={() => setByPosition(true)}
                />
                On a relative day
              </label>
            </div>
            {byPosition ? (
              <div className="two-columns">
                <Field label="Which one" name="schedule.position">
                  <Select
                    value={String(ordinal)}
                    onChange={(event) =>
                      setOrdinal(Number(event.target.value) as RecurrencePosition["ordinal"])
                    }
                  >
                    {ORDINAL_NAMES.map((one) => (
                      <option key={one.value} value={one.value}>
                        {one.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Day" name="schedule.position">
                  <Select
                    value={String(weekday)}
                    onChange={(event) => setWeekday(Number(event.target.value))}
                  >
                    {WEEKDAY_NAMES.map((day, index) => (
                      <option key={day} value={index}>
                        {day}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            ) : (
              <Field label="When the month is too short" name="schedule.monthPolicy">
                <Select
                  value={monthPolicy}
                  onChange={(event) =>
                    setMonthPolicy(event.target.value as Recurrence["monthPolicy"])
                  }
                >
                  <option value="last_day">Use the last day of that month</option>
                  <option value="skip">Skip that month</option>
                </Select>
              </Field>
            )}
          </>
        ) : null}

        <Field
          name="schedule.weekendPolicy"
          label="When it lands on a weekend"
          hint="A business day here means Monday through Friday. Holidays are not modeled."
        >
          <Select
            value={weekendPolicy}
            onChange={(event) =>
              setWeekendPolicy(event.target.value as Recurrence["weekendPolicy"])
            }
          >
            <option value="allow">Propose it on the weekend</option>
            <option value="skip">Skip it</option>
            <option value="previous_business_day" disabled={businessDayBlocked}>
              Move it to the Friday before
            </option>
            <option value="next_business_day" disabled={businessDayBlocked}>
              Move it to the Monday after
            </option>
          </Select>
        </Field>
        {businessDayBlocked ? (
          <Note>
            A daily schedule of one or two days moved onto a business day puts two occurrences on
            the same date, and Staged transactions refuses to commit rows that alike. Make the
            interval three days or more to use those two.
          </Note>
        ) : null}

        {preview.length ? (
          <div className="recurrence-preview">
            <span className="recurrence-preview-label">Next five</span>
            <ul>
              {preview.map((one) => (
                <li key={one.occurrenceDate}>
                  {one.postedDate ? (
                    <>
                      {formatDate(one.postedDate)}
                      {one.postedDate === one.occurrenceDate ? null : (
                        <small> moved from {formatDate(one.occurrenceDate)}</small>
                      )}
                    </>
                  ) : (
                    <small>{formatDate(one.occurrenceDate)} skipped</small>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {everyDateSkipped ? (
          <Alert kind="info">
            Every date on this schedule falls on a weekend and is skipped, so it will never propose
            anything. Change what happens on a weekend, or pick a weekday.
          </Alert>
        ) : null}
      </fieldset>

      <Field label="Description" optional name="shape.description">
        <Input
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Additional details"
        />
      </Field>
      <Field label="Notes" optional name="shape.notes">
        <Textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </Field>

      {crossCurrency ? (
        <Alert kind="info">
          These two accounts hold different currencies. Leave the amount received blank and each
          proposal waits in the queue for it, which is what you want while the rate moves. Fill it
          in only where the rate is agreed in advance: every occurrence then proposes that same
          figure.
        </Alert>
      ) : null}
      <fieldset className="form-fieldset">
        <legend>Notifications</legend>
        <label className="check-label">
          <input
            type="checkbox"
            checked={notifyOnCreate}
            disabled={mutation.isPending}
            onChange={(event) => setNotifyOnCreate(event.target.checked)}
          />
          Email me when this proposes a transaction
        </label>
        <Note>
          Sent when the scheduler adds rows to Staged transactions, not when you commit them. One
          message per proposal, however many rows it holds.
        </Note>
        {notifyOnCreate && notificationsAvailable === false ? (
          <Alert kind="info">
            This deployment has no mail server configured, so the setting will be saved and nothing
            will be sent until one is.
          </Alert>
        ) : null}
      </fieldset>

      <Alert kind="info">
        A recurrence adds a row to Staged transactions and posts nothing. Each proposal is an
        ordinary staged row you check and commit.
      </Alert>

      <div className="form-actions">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          loading={mutation.isPending}
          disabledReason={
            // The first unmet condition rather than a list, in the order the
            // form asks for them: a person reads down the form and wants to
            // know what to do next, not everything still outstanding.
            !name.trim()
              ? "Give the recurring transaction a name."
              : !payee.trim()
                ? "Enter a payee."
                : !accountReady || !transferReady
                  ? "Choose the account or accounts this moves money between."
                  : !splitSettled || !legsComplete
                    ? "The split has to add up, and every part needs a category or an account."
                    : entrySideError
                      ? "Fix the category above."
                      : splitProblem
                        ? FIX_SPLIT
                        : "Set a schedule this can repeat on."
          }
          disabled={!ready}
        >
          {recurrence ? "Save recurring transaction" : "Create recurring transaction"}
        </Button>
      </div>
    </Form>
  );
}

import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { partInWords } from "../shared/domain.js";
import { api, queryString, type Account, type Loan } from "./api.js";
import { Select } from "./components.js";
import {
  amountForInput,
  compareMoney,
  formatDate,
  formatPercent,
  isMoney,
  isPositiveMoney,
  isZeroMoney,
  shownMoney,
  sumMoney,
} from "./money.js";
import { partFields, partGoesTo, splitRemainder } from "./split-parts.js";
import type { TransactionFormLeg } from "./staged-draft.js";

const directions = {
  to: "Money to another account",
  from: "Money from another account",
} as const;

/**
 * Which account a part of a split moved money to or from, and which of the two.
 *
 * One control for both, because neither is an answer without the other, and a
 * minus on the amount would have asked somebody to work out what it means for
 * this entry. The way the entry itself runs is listed first: nearly always it
 * is that one, and the other is a pension taken out of pay.
 */
export function PartAccount({
  part,
  number,
  type,
  options,
  withCurrency,
  frozen,
  onChange,
}: {
  part: TransactionFormLeg;
  number: number;
  type: string;
  options: readonly Account[];
  /** While nothing settles which currency the entry is in. */
  withCurrency: boolean;
  frozen: string | undefined;
  onChange: (changes: Pick<TransactionFormLeg, "accountId" | "against">) => void;
}) {
  const frozenId = useId();
  const along = partGoesTo(type, { against: false });
  return (
    <div className="category-picker">
      <Select
        required
        aria-label={`Account for part ${number}`}
        aria-describedby={frozen ? frozenId : undefined}
        value={part.accountId ? `${part.against ? "against" : "along"} ${part.accountId}` : ""}
        onChange={(event) => {
          const [way, accountId = ""] = event.target.value.split(" ");
          onChange({ accountId, against: way === "against" });
        }}
      >
        {/* A file can say which way a part went and name an account nothing here
            answers to. Read as the ordinary way it would be the wrong one. */}
        <option value="">
          {part.against
            ? partInWords(partGoesTo(type, part), "an account not chosen yet")
            : "Choose an account"}
        </option>
        {[false, true].map((against) => {
          const wentTo = along !== against;
          return (
            <optgroup key={String(against)} label={directions[wentTo ? "to" : "from"]}>
              {options.map(({ id, name, currency }) => (
                <option key={id} value={`${against ? "against" : "along"} ${id}`}>
                  {partInWords(wentTo, withCurrency ? `${name} · ${currency}` : name)}
                </option>
              ))}
            </optgroup>
          );
        })}
      </Select>
      {frozen ? <small id={frozenId}>{frozen}</small> : null}
    </div>
  );
}

export type InterestAsk = {
  date: string;
  /** The entry being changed, whose own principal is not to be counted as paid already. */
  exceptTransactionId?: string;
};

/**
 * Which category part a month's interest goes in: the one named for it, or one
 * still blank, or the one whose amount is nearest to it.
 *
 * A row a recurring transaction proposes brings last month's figures, and with
 * tax beside the interest the first category is not always the interest.
 */
function interestPart(legs: readonly TransactionFormLeg[], interest: string) {
  const filed = legs.filter((leg) => leg.accountId === null);
  const apart = (leg: TransactionFormLeg) =>
    sumMoney([leg.amount, `-${interest}`]).replace("-", "");
  return (
    filed.find((leg) => /interest/i.test(leg.categoryName)) ??
    filed.find((leg) => !leg.amount.trim()) ??
    [...filed].sort((left, right) => compareMoney(apart(left), apart(right)))[0]
  );
}

/**
 * The split with a month's interest in it and the principal taking what is left.
 *
 * `extras` is what the lender collects with the payment, and gets a part of its
 * own only where nothing else in the split has an amount yet: one already typed
 * is somebody's own answer to the same question.
 */
export function splitWithInterest(
  legs: readonly TransactionFormLeg[],
  principal: string,
  {
    interest,
    extras,
    blank,
  }: { interest: string; extras: string | null; blank: TransactionFormLeg },
): TransactionFormLeg[] {
  const goesIn = interestPart(legs, interest)?.formKey;
  const filled: TransactionFormLeg[] = legs.map((leg) => ({
    ...leg,
    takesRest: leg.formKey === principal,
    ...(leg.formKey === goesIn ? { amount: interest } : {}),
  }));
  const spare = extras && legs.find((leg) => leg.accountId === null && leg.formKey !== goesIn);
  if (goesIn === undefined) filled.unshift({ ...blank, amount: interest });
  if (!extras) return filled;
  return spare
    ? filled.map((leg) => (leg.formKey === spare.formKey ? { ...leg, amount: extras } : leg))
    : [...filled, { ...blank, formKey: `${blank.formKey}-extras`, amount: extras }];
}

/**
 * A month's interest on the loan one part is paid to, offered and never put in.
 *
 * What the lender printed is the figure that counts, so this says where its own
 * came from and that the statement has the exact one. One press fills in the
 * interest and leaves the principal to take the rest, and goes on doing so while
 * the interest is put right.
 */
export function InterestOffer({
  legs,
  total,
  accounts,
  asks: { date, exceptTransactionId },
  blank,
  onFill,
}: {
  legs: readonly TransactionFormLeg[];
  total: string;
  accounts: readonly Account[];
  asks: InterestAsk;
  blank: () => TransactionFormLeg;
  onFill: (legs: TransactionFormLeg[]) => void;
}) {
  const paid = legs.filter(
    (leg) =>
      leg.accountId &&
      !leg.against &&
      accounts.some(({ id, interestRate }) => id === leg.accountId && interestRate),
  );
  // Two loans in one payment have two interests, and a part each to put them in.
  const [part] = paid.length === 1 ? paid : [];
  const loan = useQuery({
    queryKey: ["accounts", part?.accountId, "loan", date, exceptTransactionId ?? null],
    queryFn: () =>
      api<Loan>(
        `/api/v1/accounts/${part!.accountId}/loan?${queryString({ date, exceptTransactionId })}`,
      ),
    enabled: Boolean(part) && /^\d{4}-\d{2}-\d{2}$/.test(date),
  });
  if (!part || !loan.data || !isMoney(total)) return null;
  const { next, alreadyPaidOn, currency, loanPayment, loanPaymentExtras, interestRate } = loan.data;
  const settled = isZeroMoney(splitRemainder(total, legs));
  if (settled && (exceptTransactionId || part.takesRest)) return null;
  if (alreadyPaidOn) {
    if (settled && part.amount.trim()) return null;
    return (
      <p className="interest-offer">
        No interest is offered here, because a payment on {formatDate(alreadyPaidOn)} already
        lowered this loan in the same month.
      </p>
    );
  }
  if (!next || !isPositiveMoney(next.interest)) return null;

  const others = legs.filter((leg) => leg !== part);
  const goesIn = interestPart(legs, next.interest);
  if (settled && goesIn && compareMoney(goesIn.amount || "0", next.interest) === 0) return null;

  const typed = others.filter((leg) => leg !== goesIn && leg.amount.trim());
  const extras =
    loanPaymentExtras &&
    isPositiveMoney(loanPaymentExtras) &&
    !typed.length &&
    compareMoney(total, sumMoney([loanPayment ?? next.interest, loanPaymentExtras])) >= 0
      ? loanPaymentExtras
      : null;
  const interest = { ...partFields({ amount: next.interest }), takesRest: false };
  const principal = splitRemainder(total, [
    interest,
    ...typed,
    ...(extras ? [partFields({ amount: extras })] : []),
  ]);
  if (principal === null || !isPositiveMoney(principal)) return null;

  const from = `from ${formatPercent(interestRate!)} on ${shownMoney(next.owed, currency)}`;
  return (
    <p className="interest-offer">
      {extras
        ? `Interest about ${shownMoney(next.interest, currency)}, ${from}, and ${shownMoney(extras, currency)} for taxes, insurance and fees. Your statement has the exact figures. `
        : `Interest about ${shownMoney(next.interest, currency)}, ${from}. Your statement has the exact figure. `}
      <button
        type="button"
        className="link-button"
        onClick={() =>
          onFill(
            splitWithInterest(legs, part.formKey, {
              interest: amountForInput(next.interest, currency),
              extras: extras && amountForInput(extras, currency),
              blank: blank(),
            }),
          )
        }
      >
        {extras ? "Fill in both" : "Fill in interest"}
      </button>
    </p>
  );
}

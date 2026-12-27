import { useQuery } from "@tanstack/react-query";
import { interestCompoundings, type InterestCompounding } from "../shared/domain.js";
import { api, type Account, type Loan, type LoanEnding } from "./api.js";
import { Field, Note, ReadFailures, Skeleton } from "./components.js";
import { MoneyInput } from "./MoneyInput.js";
import {
  amountForInput,
  formatDate,
  formatMonth,
  formatPercent,
  isMoney,
  isPositiveMoney,
  moneyLabel,
  moneyRemainder,
  shownMoney,
  sumMoney,
} from "./money.js";
import { Link } from "./router.js";

export type LoanTermsTyped = {
  interestRate: string;
  loanPayment: string;
  loanPaymentExtras: string;
  interestCompounding: InterestCompounding;
};

export const loanTermsOf = (account?: Account): LoanTermsTyped => {
  const amount = (stored: string | null | undefined) =>
    stored ? amountForInput(stored, account!.currency) : "";
  return {
    interestRate: account?.interestRate ?? "",
    loanPayment: amount(account?.loanPayment),
    loanPaymentExtras: amount(account?.loanPaymentExtras),
    interestCompounding: account?.interestCompounding ?? interestCompoundings[0],
  };
};

/** What a save says of them: a field emptied is one taken off. */
export const loanTermsSent = (typed: LoanTermsTyped) => ({
  interestRate: typed.interestRate.trim() || null,
  loanPayment: typed.loanPayment.trim() || null,
  loanPaymentExtras: typed.loanPaymentExtras.trim() || null,
  interestCompounding: typed.interestCompounding,
});

/**
 * What a loan's papers say it costs, for the one thing worked out from it: when
 * it ends. The two halves of the payment are added up under the fields, because
 * the sum is the figure somebody can check against the line their bank shows.
 */
export function LoanTermsFields({
  terms,
  currency,
  onChange,
}: {
  terms: LoanTermsTyped;
  currency: string;
  onChange: (terms: LoanTermsTyped) => void;
}) {
  const set = (field: keyof LoanTermsTyped) => (value: string) =>
    onChange({ ...terms, [field]: value });
  const { loanPayment, loanPaymentExtras } = terms;
  const both =
    isMoney(loanPayment) && isMoney(loanPaymentExtras) && isPositiveMoney(loanPaymentExtras)
      ? sumMoney([loanPayment, loanPaymentExtras])
      : null;
  return (
    <fieldset className="form-fieldset">
      <legend>When it will be paid off</legend>
      <Note>
        With the interest rate and the payment, this account’s page works out when the loan ends.
        They change no balance, and you can leave them out.
      </Note>
      <Field
        label="Yearly interest rate (%)"
        optional
        hint="The interest rate, not the APR, which has fees in it."
        name="interestRate"
      >
        <MoneyInput value={terms.interestRate} onChange={set("interestRate")} placeholder="6.5" />
      </Field>
      <div className="two-columns">
        <Field
          label={moneyLabel("Principal and interest", currency)}
          optional
          hint="Due each month on the loan."
          name="loanPayment"
        >
          <MoneyInput value={loanPayment} onChange={set("loanPayment")} placeholder="0.00" />
        </Field>
        <Field
          label={moneyLabel("Taxes, insurance and fees", currency)}
          optional
          hint="Anything else in the same payment."
          name="loanPaymentExtras"
        >
          <MoneyInput
            value={loanPaymentExtras}
            onChange={set("loanPaymentExtras")}
            placeholder="0.00"
          />
        </Field>
      </div>
      {both ? (
        <Note>
          {shownMoney(both, currency)} a month in all, which is what your bank should show.
        </Note>
      ) : null}
      <label className="check-label">
        <input
          type="checkbox"
          checked={terms.interestCompounding === "twice_yearly"}
          onChange={(event) =>
            onChange({
              ...terms,
              interestCompounding: event.target.checked ? "twice_yearly" : "monthly",
            })
          }
        />
        Interest is compounded twice a year, as on most Canadian fixed-rate mortgages
      </label>
    </fieldset>
  );
}

const month = (endsIn: string) => formatMonth(`${endsIn}-01`, "long");

function endingInWords({ projection, loanPayment, interestRate, currency }: Loan): string {
  const { status, endsIn, interestDue } = projection!;
  const payment = shownMoney(loanPayment!, currency);
  if (status === "paid_off") return "Nothing is owed on this loan.";
  if (status === "payment_too_small") {
    return `${payment} a month does not cover the interest, about ${shownMoney(interestDue!, currency)} a month, so this loan would never be paid off. Check the rate and the payment.`;
  }
  if (status === "too_long") {
    return `At ${payment} a month this loan would take more than 300 years. Check the rate and the payment.`;
  }
  return `Paid off about ${month(endsIn!)}, if you keep paying ${payment} a month and the rate stays ${formatPercent(interestRate!)}.`;
}

function soonerInWords(left: string, sooner: LoanEnding & { extra: string }, currency: string) {
  const saved = moneyRemainder(left, [sooner.interestLeft ?? left]);
  if (!sooner.endsIn || !saved || !isPositiveMoney(saved)) return null;
  return `With ${shownMoney(sooner.extra, currency)} more a month, paid off about ${month(sooner.endsIn)} and about ${shownMoney(saved, currency)} less interest`;
}

/**
 * When a loan ends, on its account's page.
 *
 * A projection, so every figure says "about" or the day it was worked out on,
 * and it stands apart from the balances above it, which are what happened.
 */
export function LoanOutlook({ account }: { account: Account }) {
  const loan = useQuery({
    queryKey: ["accounts", account.id, "loan"],
    queryFn: () => api<Loan>(`/api/v1/accounts/${account.id}/loan`),
  });
  const { data } = loan;
  const words = () => {
    if (!data) return null;
    const { projection, withExtra, currency, owed, asOf, recorded, lastRecordedOn } = data;
    if (!projection) {
      return (
        <Note>
          {account.frozen ? (
            "This loan has no interest rate and payment saved, so this page cannot say when it will be paid off."
          ) : (
            <>
              Edit this loan on <Link to="/accounts">Accounts</Link> to add its interest rate and
              payment, and this says when it will be paid off.
            </>
          )}
        </Note>
      );
    }
    const left = projection.interestLeft;
    const sooner = left && withExtra ? soonerInWords(left, withExtra, currency) : null;
    return (
      <>
        <p className="loan-ending">{endingInWords(data)}</p>
        {projection.status === "paid_off" ? null : (
          <dl className="fact-list">
            <div>
              <dt>Worked out from</dt>
              <dd>
                {shownMoney(owed, currency)} owed on {formatDate(asOf)}
              </dd>
            </div>
            {left ? (
              <div>
                <dt>Interest to come</dt>
                <dd>About {shownMoney(left, currency)}</dd>
              </div>
            ) : null}
            {sooner ? (
              <div>
                <dt>Paying more</dt>
                <dd>{sooner}</dd>
              </div>
            ) : null}
          </dl>
        )}
        {data.noneForAMonth ? (
          <Note>
            {lastRecordedOn
              ? `Nothing has been paid off this loan here since ${formatDate(lastRecordedOn)}. If you have paid it since, what is owed is less than this.`
              : "No payment on this loan is recorded here yet. If you have made one, what is owed is less than this."}
          </Note>
        ) : null}
        {recorded && recorded.difference !== "as_expected" ? (
          <Note>
            {`Over the last ${recorded.months} months that had a payment, ${shownMoney(recorded.principal, currency)} came off this loan. These figures expect ${shownMoney(recorded.expectedPrincipal, currency)}. `}
            {recorded.difference === "less"
              ? "The payment may include taxes or insurance, or the rate may be wrong."
              : "If that was one extra payment, it is counted already. If you pay extra every month, add it to the payment. Otherwise the rate may be wrong."}
          </Note>
        ) : null}
      </>
    );
  };
  return (
    <section className="loan-outlook">
      <header className="section-title">
        <div>
          <h2>Paying it off</h2>
          <p>Worked out from the rate and the payment, and not part of any balance.</p>
        </div>
      </header>
      <ReadFailures reads={[["loan figures", loan.error]]} />
      {loan.isPending ? <Skeleton height={72} label="Working out when this loan ends…" /> : words()}
    </section>
  );
}

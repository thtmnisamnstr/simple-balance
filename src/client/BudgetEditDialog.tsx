import { useMutation } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { LEAST_TARGET_REPEAT_MONTHS, MAX_TARGET_REPEAT_MONTHS } from "../shared/budget-funds.js";
import type { BudgetAmountRule } from "../shared/domain.js";
import { type MonthStarts, periodAt, periodOf } from "../shared/periods.js";
import { type BudgetEntry, type BudgetPeriodUnitName, type BudgetPlan } from "./api.js";
import {
  amountsKept,
  changeableFrom,
  keptInWords,
  lastPeriodDay,
  periodEdge,
  periodInSentence,
  startInSentence,
  unitNoun,
  unitNounPlural,
} from "./budget-display.js";
import {
  Button,
  ErrorSummary,
  Field,
  Form,
  Input,
  Modal,
  Note,
  RequiredNote,
  Select,
} from "./components.js";
import { amountForInput, moneyLabel } from "./money.js";
import { MoneyInput } from "./MoneyInput.js";
import { amountSaid, type Said, useSaveOver } from "./save-over.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone, useToday } from "./timezone.js";

/** What the amount is for, under a rule that works the rest out from it. */
export const amountHint: Partial<Record<BudgetAmountRule, string>> = {
  incremental: "The first period's amount. The increase starts from the one after.",
  trailing_average: "Used until there are finished periods to average.",
};

/** The one number a rule is set by, for the three rules that have one. */
export function RuleValueField({
  rule,
  unit,
  value: ruleValue,
  onChange,
  autoFocus = false,
}: {
  rule: BudgetAmountRule;
  unit: BudgetPeriodUnitName;
  value: string;
  onChange: (next: string) => void;
  autoFocus?: boolean;
}) {
  if (rule === "fixed" || rule === "sinking_fund") return null;
  const counted = rule === "trailing_average";
  return (
    <Field
      label={
        counted
          ? `${unitNounPlural[unit]} to average`
          : rule === "incremental"
            ? "Increase each period by (%)"
            : "Share of income (%)"
      }
      name={
        counted
          ? "lookbackPeriods"
          : rule === "incremental"
            ? "percentOfPrevious"
            : "percentOfIncome"
      }
    >
      <Input
        required
        autoFocus={autoFocus}
        // A whole number of periods where the rule counts periods, so the
        // browser refuses "three" rather than the server refusing it after the
        // fact.
        {...(counted
          ? { type: "number", min: 1, max: 24, step: 1 }
          : { inputMode: "decimal" as const })}
        value={ruleValue}
        onChange={(event) => onChange(event.target.value)}
        placeholder={counted ? "3" : "10"}
      />
    </Field>
  );
}

/**
 * How often the bill a fund saves for comes back.
 *
 * A number of months and not a list of the usual ones, because a bill every
 * four months or every eighteen is a real bill, and a list that left it out
 * would be a budget only an agent could set.
 */
export function FundRepeatField({
  unit,
  value: months,
  onChange,
}: {
  unit: BudgetPeriodUnitName;
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <Field
      label="Comes back every (months)"
      name="targetRepeatMonths"
      optional
      hint="Once a year is 12, and twice a year is 6. Leave blank to save up once and stop."
    >
      <Input
        type="number"
        min={LEAST_TARGET_REPEAT_MONTHS[unit]}
        max={MAX_TARGET_REPEAT_MONTHS}
        step={1}
        value={months}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

/**
 * The date a fund is saving toward, as it is sent.
 *
 * To the day where the bill comes back, because the later ones are counted from
 * it. Once and no more, it is the first day of its period: that is all the fund
 * keeps, and the first of a calendar month typed there is a day like any other
 * and not the month kept under that date.
 */
export const fundDateSent = (
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  { targetDate, targetRepeatMonths }: { targetDate: string; targetRepeatMonths: string },
) =>
  targetDate === "" || targetRepeatMonths !== ""
    ? targetDate
    : periodOf(monthStarts, unit, targetDate).start;

/** What the date a fund is saving toward is, which depends on whether it is the only one. */
export const fundDateHint = (repeatMonths: string) =>
  repeatMonths === "" ? undefined : "A day it is due. The others are counted from it.";

/**
 * Whether an amount is for one period or for every one from it on.
 *
 * Asked where one period's amount is set, because that is where somebody is
 * when a cost has gone up for good, and the answer that changes one month is
 * the one that does the least where the question is not read.
 */
export function ReachChoice({
  unit,
  period,
  onward,
  onChange,
}: {
  unit: BudgetPeriodUnitName;
  period: string;
  onward: boolean;
  onChange: (onward: boolean) => void;
}) {
  const id = useId();
  const monthStarts = useMonthStarts();
  return (
    <>
      <span className="radio-question" id={`${id}-question`}>
        Which {unitNounPlural[unit].toLowerCase()} is it for?
      </span>
      <div className="radio-row" role="radiogroup" aria-labelledby={`${id}-question`}>
        {[false, true].map((reaches) => (
          <label className="check-label" key={String(reaches)}>
            <input
              type="radio"
              name={id}
              checked={onward === reaches}
              onChange={() => onChange(reaches)}
            />
            {reaches
              ? `From ${startInSentence(monthStarts, unit, period)} on`
              : `Only ${periodInSentence(monthStarts, unit, period)}`}
          </label>
        ))}
      </div>
    </>
  );
}

/**
 * A budget's place in the funding order.
 *
 * A number field for the reason the lookback is one: as text, "first" was sent
 * as `Number("first")`, which JSON writes as null, and what came back was
 * "expected number, received null".
 */
export function FundingOrderField({
  value: priority,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}) {
  return (
    <Field
      label="Funded first"
      name="priority"
      optional
      hint="A whole number. Lower goes first when a period's income will not cover everything. Leave blank for unranked, which is funded last."
    >
      <Input
        type="number"
        min={0}
        max={9999}
        step={1}
        value={priority}
        onChange={(event) => onChange(event.target.value)}
        placeholder="1"
      />
    </Field>
  );
}

/**
 * A fund's date as a form takes it: a day, and for a bill that never comes back
 * the first one of the period it is needed by, which is all such a fund keeps.
 */
const targetDay = (monthStarts: MonthStarts, plan: BudgetPlan) =>
  plan.targetDate === null
    ? ""
    : plan.targetRepeatMonths
      ? plan.targetDate
      : periodAt(monthStarts, plan.periodUnit, plan.targetDate).start;

const fieldsOf = (monthStarts: MonthStarts, plan: BudgetPlan) => ({
  amount: amountForInput(plan.amount, plan.currency),
  activeTo:
    plan.activeTo === null ? "" : lastPeriodDay(monthStarts, plan.periodUnit, plan.activeTo),
  rollover: plan.rollover,
  rolloverCap: plan.rolloverCap ? amountForInput(plan.rolloverCap, plan.currency) : "",
  priority: plan.priority === 0 ? "" : String(plan.priority),
  targetAmount: plan.targetAmount ? amountForInput(plan.targetAmount, plan.currency) : "",
  targetDate: targetDay(monthStarts, plan),
  targetRepeatMonths: plan.targetRepeatMonths ? String(plan.targetRepeatMonths) : "",
  ruleValue:
    plan.lookbackPeriods === null
      ? (plan.percentOfPrevious ?? plan.percentOfIncome ?? "")
      : String(plan.lookbackPeriods),
});

/** The answer to when a change starts that means from the budget's own beginning. */
const EVERY_PERIOD = "";

/**
 * Whether what was changed is anything a period could be told apart by.
 *
 * Where a budget ends is not: ending it in March from December on is ending it in
 * March, and asking for both would cut it in two for nothing.
 */
const startsPartWay = (
  monthStarts: MonthStarts,
  plan: BudgetPlan,
  { activeTo: _end, ...typed }: ReturnType<typeof fieldsOf>,
  from: string,
) => {
  if (from === EVERY_PERIOD) return false;
  const opened: Record<string, unknown> = fieldsOf(monthStarts, plan);
  return Object.entries(typed).some(([name, value]) => value !== opened[name]);
};

/**
 * An end and a fund's only date are said as the period each is in, because that
 * is what is kept of them: the 30th of June typed here comes back as June, and
 * compared as days it read as somebody else's change of the same field.
 */
const fieldsSaid = (
  monthStarts: MonthStarts,
  unit: BudgetPeriodUnitName,
  fields: ReturnType<typeof fieldsOf>,
): Said => ({
  amount: amountSaid(fields.amount),
  "end date": fields.activeTo && periodOf(monthStarts, unit, fields.activeTo).key,
  "carrying over": fields.rollover,
  "limit on what carries over": amountSaid(fields.rolloverCap),
  "place in the funding order": fields.priority,
  target: amountSaid(fields.targetAmount),
  "target date": fundDateSent(monthStarts, unit, fields),
  "how often it comes back": fields.targetRepeatMonths,
  rule: fields.ruleValue,
});

/**
 * Changing a budget that is running.
 *
 * What decides its amount stays what it is, and everything that decision is
 * made from can be changed: a fund's target, date and repeat, how many periods an
 * average looks back over, the step, the share of income. Those were settable
 * on the form that makes a budget and by an agent, and the dialog said to
 * delete the budget instead. Which rule it is, and where it starts, is a
 * different budget and is made as one.
 *
 * It asks when a change starts, and starts it in the period under way unless
 * somebody says otherwise. Rent goes up from January, and a dialog that quietly
 * changed every month before it as well rewrote what those months had been meant
 * to be, which is the half nobody would notice.
 */
export function BudgetEditDialog({
  plan,
  entries,
  onClose,
  onSaved,
}: {
  plan: BudgetPlan | null;
  /** The amounts set for single periods, so the ones a change leaves can be named. */
  entries: readonly BudgetEntry[] | undefined;
  onClose: () => void;
  /** Told what to say where the change made a second budget of the one it was about. */
  onSaved: (outcome: string | null) => void;
}) {
  const today = useToday(useTimezone());
  const monthStarts = useMonthStarts();
  const [fields, setFields] = useState<ReturnType<typeof fieldsOf> | null>(null);
  const [from, setFrom] = useState(EVERY_PERIOD);
  const starts = plan ? changeableFrom(monthStarts, plan, today) : [];
  const hasPast = plan !== null && plan.activeFrom < (starts[0] ?? today);
  // A change from its first period on is a change to all of it, and is offered
  // once and not under two names.
  const offered = starts.filter((start) => start !== plan?.activeFrom);
  useEffect(() => {
    // Seeded from the record once, and then the fields are the truth until
    // Save, as `CategoryDialog` does and for the reason it gives.
    if (!plan) return;
    // oxlint-disable-next-line react/set-state-in-effect
    setFields(fieldsOf(monthStarts, plan));
    const [first] = changeableFrom(monthStarts, plan, today);
    setFrom(first !== undefined && first > plan.activeFrom ? first : EVERY_PERIOD);
    // The day it opened on and not the day it is: midnight is no reason to
    // take back what somebody has typed.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [plan]);
  const set = (change: Partial<ReturnType<typeof fieldsOf>>) =>
    setFields((current) => (current ? { ...current, ...change } : current));

  const saveOver = useSaveOver<BudgetPlan>((row) =>
    fieldsSaid(monthStarts, row.periodUnit, fieldsOf(monthStarts, row)),
  );
  const save = useMutation({
    mutationFn: ({
      plan: editing,
      fields: typed,
      from: starting,
    }: {
      plan: BudgetPlan;
      fields: ReturnType<typeof fieldsOf>;
      from: string;
    }) => {
      const opened = fieldsOf(monthStarts, editing);
      const { periodUnit } = editing;
      const changed = (...names: (keyof typeof opened)[]) =>
        names.some((name) => typed[name] !== opened[name]);
      return saveOver(
        `/api/v1/budget-plans/${editing.id}`,
        editing,
        // What was changed and nothing else, so one rule's field is never sent
        // to a budget that has another: naming one is how the server is told
        // to change the rule.
        {
          ...(changed("amount") ? { amount: typed.amount } : {}),
          // An empty field means no end date, which is a clear rather than a
          // skip, so it travels as null. Absent would leave the old end in
          // place and the form would look as though it had done nothing.
          ...(changed("activeTo")
            ? {
                activeTo:
                  typed.activeTo === ""
                    ? null
                    : periodOf(monthStarts, periodUnit, typed.activeTo).key,
              }
            : {}),
          ...(changed("rollover") ? { rollover: typed.rollover } : {}),
          // Same three-way patch, and the same reason: a cap somebody cleared
          // has to travel as null or the old one stays. Turning the carry off
          // takes the cap with it, or the pair is refused.
          ...(changed("rollover", "rolloverCap")
            ? {
                rolloverCap: typed.rollover && typed.rolloverCap !== "" ? typed.rolloverCap : null,
              }
            : {}),
          // Both or neither, whichever was touched: a target without its date
          // is refused before the stored plan is looked at. And with a new
          // interval, because the date on the form is the one it says the
          // others are counted from.
          ...(changed("targetAmount", "targetDate") ||
          (changed("targetRepeatMonths") && typed.targetRepeatMonths !== "")
            ? {
                targetAmount: typed.targetAmount,
                targetDate: fundDateSent(monthStarts, periodUnit, typed),
              }
            : {}),
          ...(changed("targetRepeatMonths")
            ? {
                targetRepeatMonths:
                  typed.targetRepeatMonths === "" ? null : Number(typed.targetRepeatMonths),
              }
            : {}),
          ...(editing.amountRule === "trailing_average" && changed("ruleValue")
            ? { lookbackPeriods: Number(typed.ruleValue) }
            : {}),
          ...(editing.amountRule === "incremental" && changed("ruleValue")
            ? { percentOfPrevious: typed.ruleValue }
            : {}),
          ...(editing.amountRule === "percent_of_income" && changed("ruleValue")
            ? { percentOfIncome: typed.ruleValue }
            : {}),
          // Blank is unranked, which is zero rather than absent: absent would
          // leave a rank somebody had just cleared in place.
          ...(changed("priority")
            ? { priority: typed.priority === "" ? 0 : Number(typed.priority) }
            : {}),
          ...(startsPartWay(monthStarts, editing, typed, starting)
            ? { appliesFrom: starting }
            : {}),
        },
        Object.fromEntries(
          Object.entries(fieldsSaid(monthStarts, periodUnit, typed)).filter(
            ([part, said]) =>
              said !== fieldsSaid(monthStarts, periodUnit, opened)[part] ||
              // A change partway through moves the end of the budget it is
              // made to, so it is about the end whether or not anybody touched
              // that field. One sent again after its answer was lost finds the
              // budget ended and the amount as it was, and saving over that
              // was refused for having nothing left to change.
              (part === "end date" && startsPartWay(monthStarts, editing, typed, starting)),
          ),
        ),
      );
    },
    onSuccess: (saved, { plan: editing, fields: typed, from: starting }) =>
      onSaved(
        startsPartWay(monthStarts, editing, typed, starting) && saved.id !== editing.id
          ? `${editing.targetName} changes from ${startInSentence(monthStarts, editing.periodUnit, starting)} on. Every ${unitNoun[editing.periodUnit]} before it is as it was.`
          : null,
      ),
  });
  const close = () => {
    // Its refusal was about a change that has been given up on.
    if (save.isError) save.reset();
    onClose();
  };

  const rule = plan?.amountRule ?? "fixed";
  const unit = plan?.periodUnit ?? "month";
  const fund = rule === "sinking_fund";
  const kept = plan
    ? keptInWords(
        monthStarts,
        amountsKept(entries, plan, from === EVERY_PERIOD ? plan.activeFrom : from),
      )
    : null;
  return (
    <Modal
      open={plan !== null}
      title={plan ? `Budget for ${plan.targetName}` : "Budget"}
      onClose={close}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" form="budget-edit" loading={save.isPending}>
            Save budget
          </Button>
        </>
      }
    >
      {fields && plan ? (
        <Form
          id="budget-edit"
          className="form-grid"
          error={save.error}
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending) save.mutate({ plan, fields, from });
          }}
        >
          <ErrorSummary error={save.error} />
          <RequiredNote />
          {rule === "fixed" ? null : (
            <Note>
              {fund
                ? `Each ${unitNoun[unit]} puts aside what is still needed, divided by the ${unitNoun[unit]}s left before the date. `
                : null}
              To have the amount decided another way, delete this budget and set a new one.
            </Note>
          )}
          {fund ? (
            <>
              <Field label={moneyLabel("Saving up for", plan.currency)} name="targetAmount">
                <MoneyInput
                  autoFocus
                  required
                  value={fields.targetAmount}
                  onChange={(targetAmount) => set({ targetAmount })}
                />
              </Field>
              <Field
                label="Needed by"
                name="targetDate"
                hint={fundDateHint(fields.targetRepeatMonths)}
              >
                <Input
                  required
                  type="date"
                  value={fields.targetDate}
                  onChange={(event) => set({ targetDate: event.target.value })}
                />
              </Field>
              <FundRepeatField
                unit={unit}
                value={fields.targetRepeatMonths}
                onChange={(targetRepeatMonths) => set({ targetRepeatMonths })}
              />
            </>
          ) : rule === "percent_of_income" ? null : (
            <Field
              label={moneyLabel("Amount", plan.currency)}
              hint={amountHint[rule]}
              name="amount"
            >
              <MoneyInput
                autoFocus
                required
                value={fields.amount}
                onChange={(amount) => set({ amount })}
              />
            </Field>
          )}
          <RuleValueField
            rule={rule}
            unit={unit}
            value={fields.ruleValue}
            onChange={(ruleValue) => set({ ruleValue })}
            autoFocus={rule === "percent_of_income"}
          />
          <label className="check-label">
            <input
              type="checkbox"
              checked={fields.rollover}
              // A fund keeps what it saves or it is not saving.
              disabled={fund}
              onChange={(event) => set({ rollover: event.target.checked })}
            />
            Carry what is left over into the next {unitNoun[unit]}
          </label>
          {fields.rollover ? (
            <Field
              label={moneyLabel("Most to carry", plan.currency)}
              optional
              hint="Leave blank for no limit."
              name="rolloverCap"
            >
              <MoneyInput
                value={fields.rolloverCap}
                onChange={(rolloverCap) => set({ rolloverCap })}
              />
            </Field>
          ) : null}
          {plan.categoryId === null ? null : (
            <FundingOrderField value={fields.priority} onChange={(priority) => set({ priority })} />
          )}
          <Field label="Ends after" optional hint="Leave blank to keep running." name="activeTo">
            <Input
              type="date"
              value={fields.activeTo}
              onChange={(event) => set({ activeTo: event.target.value })}
            />
          </Field>
          {offered.length ? (
            <Field
              label="Change it from"
              name="appliesFrom"
              hint={
                from !== EVERY_PERIOD
                  ? `Every ${unitNoun[unit]} before it stays as it was, and so does what was carried over from them.`
                  : hasPast
                    ? `Finished ${unitNounPlural[unit].toLowerCase()} change too, and so does what they carried over.`
                    : `From its first ${unitNoun[unit]}, so all of it changes.`
              }
            >
              <Select value={from} onChange={(event) => setFrom(event.target.value)}>
                {offered.map((start) => (
                  <option key={start} value={start}>
                    {`${periodEdge(monthStarts, unit, start, "start")} on`}
                  </option>
                ))}
                <option value={EVERY_PERIOD}>
                  {hasPast
                    ? `Every ${unitNoun[unit]} it covers, finished ones too`
                    : `Every ${unitNoun[unit]} it covers`}
                </option>
              </Select>
            </Field>
          ) : null}
          {kept ? <Note>{kept}</Note> : null}
        </Form>
      ) : null}
    </Modal>
  );
}

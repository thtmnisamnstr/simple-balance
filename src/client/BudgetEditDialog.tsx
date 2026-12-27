import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { LEAST_TARGET_REPEAT_MONTHS, MAX_TARGET_REPEAT_MONTHS } from "../shared/budget-funds.js";
import type { BudgetAmountRule } from "../shared/domain.js";
import { type BudgetPeriodUnitName, type BudgetPlan } from "./api.js";
import { unitNoun, unitNounPlural } from "./budget-display.js";
import {
  Button,
  ErrorSummary,
  Field,
  Form,
  Input,
  Modal,
  Note,
  RequiredNote,
} from "./components.js";
import { amountForInput, moneyLabel } from "./money.js";
import { MoneyInput } from "./MoneyInput.js";
import { amountSaid, type Said, useSaveOver } from "./save-over.js";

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
      hint="12 for once a year, 6 for twice. Leave blank to save up once and stop."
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

/** What the date a fund is saving toward is, which depends on whether it is the only one. */
export const fundDateHint = (repeatMonths: string) =>
  repeatMonths === "" ? undefined : "The first date. The ones after it are counted from this day.";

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

const fieldsOf = (plan: BudgetPlan) => ({
  amount: amountForInput(plan.amount, plan.currency),
  activeTo: plan.activeTo ?? "",
  rollover: plan.rollover,
  rolloverCap: plan.rolloverCap ? amountForInput(plan.rolloverCap, plan.currency) : "",
  priority: plan.priority === 0 ? "" : String(plan.priority),
  targetAmount: plan.targetAmount ? amountForInput(plan.targetAmount, plan.currency) : "",
  targetDate: plan.targetDate ?? "",
  targetRepeatMonths: plan.targetRepeatMonths ? String(plan.targetRepeatMonths) : "",
  ruleValue:
    plan.lookbackPeriods === null
      ? (plan.percentOfPrevious ?? plan.percentOfIncome ?? "")
      : String(plan.lookbackPeriods),
});

const fieldsSaid = (fields: ReturnType<typeof fieldsOf>): Said => ({
  amount: amountSaid(fields.amount),
  "end date": fields.activeTo,
  "carrying over": fields.rollover,
  "limit on what carries over": amountSaid(fields.rolloverCap),
  "place in the funding order": fields.priority,
  target: amountSaid(fields.targetAmount),
  "target date": fields.targetDate,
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
 */
export function BudgetEditDialog({
  plan,
  onClose,
  onSaved,
}: {
  plan: BudgetPlan | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [fields, setFields] = useState<ReturnType<typeof fieldsOf> | null>(null);
  useEffect(() => {
    // Seeded from the record once, and then the fields are the truth until
    // Save, as `CategoryDialog` does and for the reason it gives.
    // oxlint-disable-next-line react/set-state-in-effect
    if (plan) setFields(fieldsOf(plan));
  }, [plan]);
  const set = (change: Partial<ReturnType<typeof fieldsOf>>) =>
    setFields((current) => (current ? { ...current, ...change } : current));

  const saveOver = useSaveOver<BudgetPlan>((row) => fieldsSaid(fieldsOf(row)));
  const save = useMutation({
    mutationFn: ({
      plan: editing,
      fields: typed,
    }: {
      plan: BudgetPlan;
      fields: ReturnType<typeof fieldsOf>;
    }) => {
      const opened = fieldsOf(editing);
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
            ? { activeTo: typed.activeTo === "" ? null : typed.activeTo }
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
          // is refused before the stored plan is looked at.
          ...(changed("targetAmount", "targetDate")
            ? { targetAmount: typed.targetAmount, targetDate: typed.targetDate }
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
        },
        Object.fromEntries(
          Object.entries(fieldsSaid(typed)).filter(
            ([part, said]) => said !== fieldsSaid(opened)[part],
          ),
        ),
      );
    },
    onSuccess: onSaved,
  });
  const close = () => {
    // Its refusal was about a change that has been given up on.
    if (save.isError) save.reset();
    onClose();
  };

  const rule = plan?.amountRule ?? "fixed";
  const unit = plan?.periodUnit ?? "month";
  const fund = rule === "sinking_fund";
  return (
    <Modal
      open={plan !== null}
      title={plan ? `Budget for ${plan.targetName}` : "Budget"}
      description="A change here applies to every period this budget covers, past ones included. To leave earlier periods as they were, give it an end date and set a new budget starting after it."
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
            if (!save.isPending) save.mutate({ plan, fields });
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
        </Form>
      ) : null}
    </Modal>
  );
}

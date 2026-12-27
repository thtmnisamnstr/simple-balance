import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CalendarDays } from "lucide-react";
import { useState } from "react";
import {
  addPeriods,
  changeMonthStart,
  monthStartDayIn,
  monthStartDayOf,
  type MonthStarts,
  periodAt,
  periodOf,
} from "../shared/periods.js";
import { api, json, type Preferences } from "./api.js";
import { periodName } from "./budget-display.js";
import { Alert, Button, Field, Note, Select } from "./components.js";
import { formatDate, formatDays, formatOrdinal } from "./money.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone, useToday } from "./timezone.js";

const DAYS = Array.from({ length: 31 }, (_, before) => before + 1);

/** The last day that no month is without. */
const LAST_DAY_IN_EVERY_MONTH = 28;

/**
 * What a day chosen does to the months around today, with the dates worked out.
 *
 * The month under way is the one it can change the length of, so that one is
 * always said to a day, and so is the month between it and the first new one
 * where there is one: choosing the 25th on the 28th cuts next month and not
 * this one.
 */
export function monthStartInWords(starts: MonthStarts, day: number, today: string): string {
  const running = periodOf(starts, "month", today);
  if (monthStartDayIn(starts, running.key) === day) {
    const from = periodAt(starts, "month", addPeriods("month", running.key, 1));
    if (monthStartDayIn(starts, from.key) === day) {
      return `The month under way is ${periodName(starts, "month", running.key)}.`;
    }
  }
  const before = [];
  let first = periodAt(starts, "month", addPeriods("month", running.key, 1));
  while (monthStartDayIn(starts, first.key) !== day) {
    before.push(first);
    first = periodAt(starts, "month", addPeriods("month", first.key, 1));
  }
  const between = before.map(({ start, end }) => `, the one after it is ${formatDays(start, end)}`);
  const every =
    day > LAST_DAY_IN_EVERY_MONTH
      ? `day ${formatOrdinal(day)} or the last day of a shorter month`
      : `day ${formatOrdinal(day)}`;
  return `The month under way runs to ${formatDate(running.end)}${between.join("")}, and from ${formatDate(first.start)} every month starts on ${every}.`;
}

/**
 * The day somebody's month starts on, asked as the day they are paid.
 *
 * Nobody keeps a "month start day" and everybody knows when their pay arrives,
 * so that is the question. It has a Save button where the theme and the
 * suggestions have none, because it moves every budget page at once and says
 * first what it will do to the month under way.
 */
export function MonthStartPreference({ preferences }: { preferences: Preferences }) {
  const queryClient = useQueryClient();
  const monthStarts = useMonthStarts();
  const today = useToday(useTimezone());
  // What has been picked and not saved, as the panel above keeps it: another
  // device may have chosen since, and that is not undone by opening this one.
  const [picked, setPicked] = useState<number | null>(null);
  const stored = preferences.monthStartDay ?? monthStartDayOf(monthStarts);
  const day = picked ?? stored;
  const saving = useMutation({
    mutationFn: (monthStartDay: number) =>
      api("/api/v1/preferences", { ...json({ monthStartDay }), method: "PUT" }),
    onSuccess: async (_, saved) => {
      // Everything, because every page says which month something is in, and one
      // left out would go on naming the old one until it was loaded again.
      await queryClient.invalidateQueries();
      setPicked((current) => (current === saved ? null : current));
    },
  });
  const pick = (next: number) => {
    if (!saving.isPending) saving.reset();
    setPicked(next);
  };
  const changing = day !== stored;
  const says =
    changing || monthStarts.length
      ? monthStartInWords(changeMonthStart(monthStarts, day, today), day, today)
      : null;
  return (
    <section className="panel panel-stack">
      <header className="section-title">
        <span>
          <CalendarDays size={19} />
        </span>
        <div>
          <h2>When your month starts</h2>
          <p>For budgets, the forecast, reports by month, and ranges such as This month.</p>
        </div>
      </header>
      <form
        className="form-grid"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving.isPending) saving.mutate(day);
        }}
      >
        <Field
          label="What day are you usually paid?"
          hint="If it moves, choose the earliest day it can arrive. For the calendar month, choose 1."
        >
          <Select required value={day} onChange={(event) => pick(Number(event.target.value))}>
            {DAYS.map((one) => (
              <option key={one} value={one}>
                {formatOrdinal(one)}
              </option>
            ))}
          </Select>
        </Field>
        {says ? (
          <p className="note" role="status">
            {says}
            {changing
              ? " Months already over stay as they are, and no budget and no transaction is changed."
              : ""}
          </p>
        ) : null}
        <Note>
          It is the same day every month. A payday that moves for a weekend, or comes twice a month
          or every two weeks, is not followed. A year summary and any dates you type yourself stay
          as they are.
        </Note>
        {saving.error ? <Alert>{saving.error.message}</Alert> : null}
        {saving.isSuccess && !changing ? <Alert kind="success">Month start saved.</Alert> : null}
        <div className="form-actions">
          <Button type="submit" loading={saving.isPending}>
            Save month start
          </Button>
        </div>
      </form>
    </section>
  );
}

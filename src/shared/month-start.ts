import { z } from "zod";
import { isoDateSchema } from "./domain.js";

/**
 * The day somebody's month starts on, as it is asked for and as it travels.
 * What the day means is `src/shared/periods.ts`; this is only what may be said.
 */
export const monthStartDaySchema = z
  .number({ error: "Choose a day from 1 to 31" })
  .int("Choose a day from 1 to 31")
  .min(1, "Choose a day from 1 to 31")
  .max(31, "Choose a day from 1 to 31")
  .describe(
    "The day of the month this person's month starts on, 1 to 31, which is usually the day they are paid. 1 is the calendar month and what everybody has until they choose. A month without that day starts on its last one. It moves where a month starts and ends for budgets, the forecast, the grouping in reports and ranges such as this-month, from the next month that has not begun; months already behind keep their days, and no budget and no entry is changed. A payday that moves is best given as the earliest day it can arrive.",
  );

/**
 * Twenty years of choosing another day every month, and few enough that taking
 * one whole history for another stays inside the rows one transaction may write.
 */
export const MAX_MONTH_STARTS = 240;

/** Every day chosen and the month it counts from, as a Simple Balance file carries them. */
export const monthStartsSchema = z
  .array(
    z
      .object({
        firstMonth: isoDateSchema
          .refine((date) => date.endsWith("-01"), "Use the first of a month")
          // Nobody chose a day before there was anywhere to choose it, and a
          // month before the year one would have to start in no year at all.
          .refine((date) => date >= "1900-01-01", "Use a month from 1900 or later")
          .describe("The first month the day counts for, written as the first of that month."),
        day: monthStartDaySchema,
      })
      .strict(),
  )
  .max(MAX_MONTH_STARTS, {
    error: () => `Give at most ${MAX_MONTH_STARTS} days a month has started on`,
  })
  .refine(
    (starts) => starts.every((one, at) => at === 0 || starts[at - 1]!.firstMonth < one.firstMonth),
    "Put the days a month has started on in order, one for each month",
  )
  .describe(
    "Every day this person's months have started on and the month each one counts from, earliest first. Left out where months have always started on the 1st.",
  );

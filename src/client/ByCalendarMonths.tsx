import type { ReactNode } from "react";
import { searchByName } from "./date-range.js";
import { MonthStartsProvider, useMonthStarts } from "./month-starts.js";
import { ReadAs, useLocation } from "./router.js";
import { useTimezone, useToday } from "./timezone.js";

/**
 * What is inside it goes by the calendar, whatever day somebody's own months
 * start on. The year summary is for a tax return, and a tax return does.
 *
 * The rest of the app reads the same names by their own months, so a range that
 * came from there by name is worked out again here.
 */
export function ByCalendarMonths({
  children,
}: {
  /** Told whether this person's months are ones of their own, which these are not. */
  children: (ownMonths: boolean) => ReactNode;
}) {
  const { search } = useLocation();
  const today = useToday(useTimezone());
  const own = useMonthStarts();
  return (
    <MonthStartsProvider>
      <ReadAs search={own.length ? searchByName(search, today, own) : null}>
        {children(own.length > 0)}
      </ReadAs>
    </MonthStartsProvider>
  );
}

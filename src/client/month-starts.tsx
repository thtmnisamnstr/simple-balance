import { createContext, type ReactNode, useContext } from "react";
import { CALENDAR_MONTHS, type MonthStarts } from "../shared/periods.js";

/**
 * The days this person's months start on, for anything that says a month or
 * works out which one a day is in. `TimezoneProvider` gives it, for the whole
 * app; with none above it, months are the calendar's.
 */
const MonthStartsContext = createContext<MonthStarts>(CALENDAR_MONTHS);

/** Given on its own by a page that goes by other months than the rest of the app. */
export function MonthStartsProvider({
  monthStarts = CALENDAR_MONTHS,
  children,
}: {
  /** Left out by a server one release back, which answers while a rollout moves. */
  monthStarts?: MonthStarts | undefined;
  children: ReactNode;
}) {
  return <MonthStartsContext.Provider value={monthStarts}>{children}</MonthStartsContext.Provider>;
}

export const useMonthStarts = () => useContext(MonthStartsContext);

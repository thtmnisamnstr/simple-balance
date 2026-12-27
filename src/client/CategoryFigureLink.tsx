import type { ReactNode } from "react";
import type { CounterKind } from "../shared/domain.js";
import { uncategorizedSearch } from "./narrowing.js";
import { Link } from "./router.js";
import { useEveryAccount } from "./SetFilter.js";
import { useMonthStarts } from "./month-starts.js";
import { useTimezone, useToday } from "./timezone.js";

type Figure = {
  /** The page's address, narrowed to the days the figure is for. */
  search: string;
  side: CounterKind;
  currency: string;
  countsArchived: boolean;
  className?: string;
  children: ReactNode;
};

/** What a figure for one category is called, as the way to what it is made of. */
export function CategoryFigureLink({
  categoryId,
  ...figure
}: Figure & {
  /** Null for what has no category, which has no page and opens the entries. */
  categoryId: string | null;
}) {
  if (categoryId === null) return <UncategorizedLink {...figure} />;
  const { search, className, children } = figure;
  return (
    <Link className={className} to={{ pathname: `/categories/${categoryId}`, search }}>
      {children}
    </Link>
  );
}

function UncategorizedLink({ search, className, children, ...figure }: Figure) {
  const today = useToday(useTimezone());
  const monthStarts = useMonthStarts();
  const { listed } = useEveryAccount();
  return (
    <Link
      className={className}
      to={{
        pathname: "/transactions",
        search: uncategorizedSearch(search, {
          ...figure,
          everyAccount: listed,
          today,
          monthStarts,
        }),
      }}
    >
      {children}
    </Link>
  );
}

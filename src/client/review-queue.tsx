import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { api, queryString, type PaginatedPage, type StagedTransaction } from "./api.js";
import { Button, formatCount } from "./components.js";
import { Link, useLocation } from "./router.js";

/**
 * The staged rows flagged one way, walked one at a time.
 *
 * Every flagged row, in the order the queue lists them, so a page built on this
 * is a queue rather than one screen you reach from one badge and leave again. A
 * window rather than the whole set: two hundred is the most a listing returns,
 * and it does not need to be the whole set, because the window refills from the
 * server every time a row leaves it.
 */
export function useReviewQueue({
  validity,
  path,
  id,
}: {
  validity: "duplicate" | "transfer";
  path: string;
  id: string | undefined;
}) {
  const query = useQuery({
    queryKey: ["staged", validity, "queue"],
    queryFn: () =>
      api<PaginatedPage<StagedTransaction>>(
        `/api/v1/staged-transactions?${queryString({
          validity,
          limit: "200",
          sort: "date",
          direction: "asc",
        })}`,
      ),
  });
  // Carried from the list through every row and back, because the list opens on
  // this month and every import where its address does not say otherwise.
  const { search } = useLocation();
  const ids = query.data?.items.map((stage) => stage.id) ?? [];
  const position = id ? ids.indexOf(id) : -1;
  const total = query.data?.totalCount ?? 0;
  const at = (index: number) => (ids[index] ? `${path}/${ids[index]}${search}` : null);

  /**
   * Where to go once the row on screen has been dealt with: the one after it, or
   * the one before when it was the last, which is what makes settling a row land
   * on more work rather than back at the list.
   *
   * Stamped with the row it was decided for, and only acted on while that row is
   * still the one on screen. Holding a bare path here navigated forever: a page
   * survives its own route parameter changing, so on arriving at the next row
   * the instruction was still set and sent it to the same place again, which
   * renders nothing at all.
   */
  const [handled, setHandled] = useState<{ from: string; to: string | "done" } | null>(null);

  return {
    query,
    back: `/staged${search}`,
    first: at(0),
    previous: at(position - 1),
    next: at(position + 1),
    /** "3 of 12", or null where this row is not one of them. */
    place: position >= 0 && total ? `${formatCount(position + 1)} of ${formatCount(total)}` : null,
    advanceTo: handled && handled.from === id ? handled.to : null,
    /**
     * Moves on from this row, past any other the same answer settled. Read
     * before a refetch, because the row is about to leave the queue and its
     * neighbors are what say where to go next. Answers with the row it goes to,
     * so a page can say there what it just did here.
     */
    settle: (from: string, settled: readonly string[] = [from]) => {
      const open = (row: string) => !settled.includes(row);
      const next =
        ids.slice(position + 1).find(open) ??
        ids
          .slice(0, position + 1)
          .filter(open)
          .at(-1);
      setHandled({ from, to: next ? `${path}/${next}${search}` : "done" });
      return next ?? null;
    },
  };
}

/**
 * The way through the queue, for a page heading's actions.
 *
 * Rendered as links rather than buttons so the browser's own back button walks
 * the queue too, and so one can be opened in a new tab. Disabled at the ends by
 * rendering a dead button instead, because a link with no destination is still
 * focusable.
 *
 * A fragment and not a wrapper element: `.page-heading > .page-actions .button`
 * divides a phone's full width between the buttons, and an element in between
 * would take that width and hand them a content-sized box (`web.md` 7.5).
 */
export function ReviewQueueNav({
  previous,
  next,
  back,
}: {
  previous: string | null;
  next: string | null;
  back: string;
}) {
  return (
    <>
      {previous ? (
        <Link className="button button-secondary" to={previous}>
          <ChevronLeft size={15} /> Previous
        </Link>
      ) : (
        <Button type="button" variant="secondary" disabled>
          <ChevronLeft size={15} /> Previous
        </Button>
      )}
      {next ? (
        <Link className="button button-secondary" to={next}>
          Next <ChevronRight size={15} />
        </Link>
      ) : (
        <Button type="button" variant="secondary" disabled>
          Next <ChevronRight size={15} />
        </Button>
      )}
      <Link className="button button-ghost" to={back}>
        Back to queue
      </Link>
    </>
  );
}

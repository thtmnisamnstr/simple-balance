import type { ReactNode } from "react";
import { uuid } from "../shared/domain.js";
import { ApiClientError } from "./api.js";
import { Alert, ReadFailures } from "./components.js";
import { Link, type To } from "./router.js";

/**
 * Whether an address could name a record at all. One cut short or mistyped
 * cannot, so nothing is asked about it: the server's answer is about ids, which
 * nobody who followed a link has ever typed.
 */
export const namesRecord = (id: string) => uuid().safeParse(id).success;

/** Whether this is about what was asked for, and would be the same asked again. */
const pointsNowhere = (error: Error | null) =>
  error instanceof ApiClientError &&
  (error.code === "NOT_FOUND" || error.code === "VALIDATION_ERROR");

/**
 * What a page about one record shows when it has none: that its address leads to
 * no such thing, or that the record did not load. Null while it may still come.
 */
export function recordFailure({
  id,
  error,
  what,
  list,
}: {
  id: string;
  error: Error | null;
  /** "account", as the sentence says it. */
  what: string;
  list: { to: To; label: string };
}): ReactNode {
  if (!namesRecord(id) || pointsNowhere(error)) {
    return (
      <Alert>
        This address does not lead to one of your {list.label.toLowerCase()}. It may have been cut
        short, or the {what} may have been deleted. <Link to={list.to}>Open {list.label}</Link>
      </Alert>
    );
  }
  return error ? <ReadFailures reads={[[what, error]]} /> : null;
}

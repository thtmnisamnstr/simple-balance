import type { StagedTransaction, Transaction } from "./api.js";
import { Alert, type AlertKind } from "./components.js";
import type { SavedEntry } from "./forms.js";
import { formatDate } from "./money.js";
import { Link, type To } from "./router.js";

/**
 * What a page says about the last thing pressed on it, and the way to what that
 * made where it is not on the page.
 */
export type Notice = {
  kind: AlertKind;
  message: string;
  link?: { to: To; label: string; onFollow?: () => void };
  /** A way to it on this page, where that is a filter to take off. */
  action?: { label: string; onPress: () => void };
};

export function NoticeAlert({ notice }: { notice: Notice }) {
  const { link, action } = notice;
  return (
    <Alert kind={notice.kind} takeFocus>
      {notice.message}
      {link ? (
        <>
          {" "}
          <Link to={link.to} onClick={link.onFollow}>
            {link.label}
          </Link>
        </>
      ) : null}
      {action ? (
        <>
          {" "}
          <button type="button" className="link-button" onClick={action.onPress}>
            {action.label}
          </button>
        </>
      ) : null}
    </Alert>
  );
}

/** What one row is called by a control that acts on it, among others alike. */
export const rowName = (payee: string, date: string | null, amount: string) =>
  [payee, date ? formatDate(date) : "", amount].filter(Boolean).join(", ");

/** The two lists of entries: what is in the books, and what waits to be. */
type EntryList = "/transactions" | "/staged";

/** A list's address with one day in it and nothing else narrowing it. */
const onDay = (pathname: EntryList, day: string): To => ({
  pathname,
  search: `?${new URLSearchParams({ preset: "custom", start: day, end: day })}`,
});

/** Whether a list of these days leaves this one out. An open end leaves none out. */
export const outsideRange = (day: string, range: { start: string; end: string }) =>
  Boolean((range.start && day < range.start) || (range.end && day > range.end));

/** An entry in the books, or a row in the queue, as a sentence about it needs it. */
type Saved = { list: EntryList; payee: string; date: string };
const inBooks = ({ payee, date }: Transaction): Saved => ({ list: "/transactions", payee, date });
const inQueue = ({ draft: { payee, date } }: StagedTransaction): Saved => ({
  list: "/staged",
  payee: typeof payee === "string" ? payee : "",
  date: typeof date === "string" ? date : "",
});

/**
 * What was just saved from a dialog. `hidden` is why the list it was added from
 * does not show it, where that is so: the default range ends today, so an entry
 * dated tomorrow was saved and nowhere to be seen, and people entered it again.
 */
export const savedNotice = (
  saved: Transaction | StagedTransaction,
  verb: "Added" | "Staged" | "Saved",
  hidden: string | null,
  onFollow?: () => void,
): Notice => {
  const { list, payee, date } = "draft" in saved ? inQueue(saved) : inBooks(saved);
  const named = [payee && `“${payee}”`, date && formatDate(date)].filter(Boolean).join(", ");
  return {
    kind: "success",
    message: `${verb} ${named || "a row"}.${hidden ? ` ${hidden}` : ""}`,
    ...(hidden
      ? {
          link: {
            to: date ? onDay(list, date) : list,
            label: date ? "Show that day" : "Show the queue",
            onFollow,
          },
        }
      : {}),
  };
};

/** The same from a page that lists neither the books nor the queue. */
export const savedElsewhereNotice = (entry: SavedEntry): Notice =>
  "staged" in entry
    ? savedNotice(entry.staged, "Staged", "It is waiting in Staged transactions.")
    : savedNotice(entry.transaction, "Added", "It is in Transactions.");

/** What a list's own dialog did to one of the things in it. */
export type SavedAs = "added" | "saved";

/**
 * What a list of named things says of one its own dialog saved. `shown` is
 * whether the list has it as it is filtered now, and `show` takes the filters
 * off. An edit that leaves it where it was is told by its row.
 */
export function tellSaved(
  tell: (notice: Notice | null) => void,
  named: string,
  verb: SavedAs,
  { shown, show }: { shown: boolean; show: () => void },
) {
  const said: Notice = { kind: "success", message: `${named} ${verb}.` };
  if (shown) tell(verb === "added" ? said : null);
  else {
    tell({
      ...said,
      message: `${said.message} The search or filter above leaves it out.`,
      action: {
        label: "Show it",
        onPress: () => {
          show();
          tell(said);
        },
      },
    });
  }
}

/** What a list's own dialogs say when they save something kept on another page. */
export const savedTemplateNotice = (name: string): Notice => ({
  kind: "success",
  message: `Template “${name}” saved.`,
  link: { to: "/templates", label: "Open Templates" },
});
export const savedRecurrenceNotice = (name: string): Notice => ({
  kind: "success",
  message: `Recurring transaction “${name}” saved.`,
  link: { to: "/recurrences", label: "Open Recurring transactions" },
});

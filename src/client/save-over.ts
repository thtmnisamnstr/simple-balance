import { useRef } from "react";
import { plainAmount } from "../shared/amounts.js";
import { cleanHumanName, listed, normalizeHumanName } from "../shared/names.js";
import type { RecurrenceSchedule } from "../shared/domain.js";
import { api, ApiClientError, changedSinceRead, json, type Account } from "./api.js";
import type { LoanTermsTyped } from "./Loan.js";
import { partAmount } from "./split-parts.js";
import { stagedLegs, stagedString, stagedStrings } from "./staged-draft.js";
import type { HasTags } from "./tag-choice.js";

/**
 * What a record says, or what a form would make it say, by the word a person
 * has for each part. A part that is `undefined` is one the save leaves alone.
 */
export type Said = Record<string, unknown>;

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

export const amountSaid = (amount: string) => {
  const plain = plainAmount(amount.trim());
  return plain.includes(".") ? plain.replace(/\.?0+$/, "") : plain;
};

const tagsSaid = ({ tagIds, tagNames }: HasTags) => [
  ...[...(tagIds ?? [])].sort(),
  ...(tagNames ?? []).map(normalizeHumanName).sort(),
];

/** A draft of an entry, whichever record holds it: one written, one waiting, a template's. */
export function entrySaid(draft: Record<string, unknown>): Said {
  const text = (key: string) => cleanHumanName(stagedString(draft[key]));
  const categorySaid = (of: { categoryId?: unknown; categoryName?: unknown }) =>
    stagedString(of.categoryId) || normalizeHumanName(stagedString(of.categoryName));
  const legs = stagedLegs(draft.legs);
  const sent = amountSaid(text("sourceAmount") || text("amount"));
  return {
    type: text("type"),
    date: text("date"),
    payee: text("payee"),
    account: [
      text("type") === "deposit" ? "" : text("fromAccountId"),
      text("type") === "withdrawal" ? "" : text("toAccountId"),
    ],
    // A transfer in one currency says what arrived as what was sent, or not at all.
    amount: [sent, amountSaid(text("destinationAmount")) || sent],
    category: legs.length
      ? legs.map((leg) => [
          leg.accountId ?? categorySaid(leg),
          amountSaid(partAmount(leg)),
          leg.note.trim(),
          tagsSaid(leg.tags),
          leg.externalId.trim(),
        ])
      : categorySaid(draft),
    description: stagedString(draft.description).trim(),
    notes: stagedString(draft.notes).trim(),
    tags:
      draft.tagIds || draft.tagNames
        ? tagsSaid({ tagIds: stagedStrings(draft.tagIds), tagNames: stagedStrings(draft.tagNames) })
        : undefined,
    links: draft.links ? stagedStrings(draft.links) : undefined,
    "balance adjustment box":
      draft.adjustment === undefined ? undefined : draft.adjustment === true,
    "bank reference": "externalId" in draft ? text("externalId") : undefined,
    "receiving bank's reference":
      "destinationExternalId" in draft ? text("destinationExternalId") : undefined,
  };
}

type Schedule = {
  [Part in keyof Omit<RecurrenceSchedule, "position">]?: RecurrenceSchedule[Part] | null;
} & { position?: { ordinal: number; weekday: number } | null };

const scheduleSaid = (of: Schedule) => [
  of.anchorDate,
  ...(of.frequency
    ? [
        of.frequency,
        of.interval,
        of.monthPolicy,
        of.weekendPolicy,
        of.position?.ordinal,
        of.position?.weekday,
      ]
    : []),
];

export const templateSaid = (of: {
  name: string;
  draft: Record<string, unknown>;
  notification: (Schedule & { time: string }) | null;
}): Said => ({
  name: cleanHumanName(of.name),
  ...entrySaid(of.draft),
  reminder: of.notification && [of.notification.time, ...scheduleSaid(of.notification)],
});

export const recurrenceSaid = (of: {
  name: string;
  shape: Record<string, unknown>;
  schedule: Schedule;
  notifyOnCreate: boolean;
}): Said => ({
  name: cleanHumanName(of.name),
  ...entrySaid(of.shape),
  schedule: scheduleSaid(of.schedule),
  "email setting": of.notifyOnCreate,
});

export const accountSaid = (
  of: Pick<Account, "name" | "type" | "currency" | "openingDate" | "openingBalance"> &
    Partial<Pick<Account, "institution" | "notes" | "inBudget" | keyof LoanTermsTyped>>,
): Said => ({
  name: cleanHumanName(of.name),
  type: of.type,
  currency: of.currency,
  "opening date": of.openingDate,
  "opening balance": amountSaid(of.openingBalance),
  institution: (of.institution ?? "").trim(),
  notes: (of.notes ?? "").trim(),
  "place in the budget": of.inBudget,
  "interest rate and payment": [
    amountSaid(of.interestRate ?? ""),
    amountSaid(of.loanPayment ?? ""),
    amountSaid(of.loanPaymentExtras ?? ""),
    of.interestCompounding ?? "monthly",
  ],
});

/**
 * Saves a form over the record it was opened on, and goes on being able to.
 *
 * The version a save is sent with was the one the form opened with, for as long
 * as it stayed open. So a record that changed in the meantime refused every
 * press after the first, with what somebody had typed still on screen and
 * reloading the only way on, and a save whose answer was lost was refused as
 * somebody else's change when it was their own.
 *
 * A record that has moved is read again. One that says what was sent is saved,
 * whoever wrote it. One changed only where this save says nothing is saved over
 * at once, because nothing of anybody's is lost by it. Any other is said to have
 * changed, and where, and the next press is about the record as it is now: that
 * one is a person's answer rather than a retry.
 */
export function useSaveOver<
  Row extends { id: string; version: number; deletedAt?: string | null | undefined },
>(saidBy: (row: Row) => Said) {
  const seen = useRef<Row | null>(null);
  return async function saveOver(path: string, opened: Row, body: object, sent: Said) {
    const latest = seen.current;
    const held = latest?.id === opened.id && latest.version > opened.version ? latest : opened;
    const send = (version: number) =>
      api<Row>(path, { ...json({ ...body, expectedVersion: version }), method: "PUT" });
    try {
      return await send(held.version);
    } catch (error) {
      if (!changedSinceRead(error)) throw error;
      const now = await api<Row>(path).catch(() => {
        throw error;
      });
      seen.current = now;
      const [before, after] = [saidBy(held), saidBy(now)];
      const said = Object.keys(sent).filter((part) => sent[part] !== undefined);
      const deleted = now.deletedAt && !held.deletedAt;
      if (!deleted && said.every((part) => same(sent[part], after[part]))) return now;
      if (deleted) {
        throw new ApiClientError(
          "STALE_VERSION",
          "This was deleted while you were editing it. Save again to change it where it is, among what is deleted, or close this to leave it.",
        );
      }
      const lost = said.filter(
        (part) => !same(before[part], after[part]) && !same(sent[part], after[part]),
      );
      if (!lost.length) return send(now.version);
      throw new ApiClientError(
        "STALE_VERSION",
        `The ${listed(lost)} of this changed while you were editing it. Save again to use what is here, or close this to keep the change.`,
      );
    }
  };
}

import { partInAnotherCurrency, partWentTo, PART_NAMES_OWN_ACCOUNT } from "../shared/domain.js";
import type { Account, Transaction } from "./api.js";
import { isNegativeMoney, isPositiveMoney, moneyRemainder, shownMoney, sumMoney } from "./money.js";

/**
 * What a part of a split in one of the person's own accounts is, while it is on
 * a form: money that moved, rather than being spent or earned.
 *
 * The amount is always the plain figure. Which way it went is `against`, because
 * a form says "To" or "From" beside it and a stored minus means the first in one
 * entry and the second in another. Held against the entry's own direction rather
 * than as "to" or "from", so that changing a withdrawal to a deposit turns every
 * part round with it and the split still adds up.
 */
export type PartInAccount = {
  /** Null for a part filed under a category, and empty for an account still to be chosen. */
  accountId: string | null;
  against: boolean;
  externalId: string;
  amount: string;
  /**
   * That this part is whatever the others leave of the total: the principal of a
   * loan payment, while the interest beside it is put right. Typing in it says
   * it is not.
   */
  takesRest?: boolean | undefined;
};

const text = (value: unknown) => (typeof value === "string" ? value : "");

export function partFields(stored: {
  accountId?: unknown;
  externalId?: unknown;
  amount?: unknown;
}): PartInAccount {
  const amount = text(stored.amount);
  const accountId = typeof stored.accountId === "string" ? stored.accountId : null;
  const against = accountId !== null && isNegativeMoney(amount);
  return {
    accountId,
    against,
    externalId: accountId === null ? "" : text(stored.externalId),
    amount: against ? amount.slice(1) : amount,
  };
}

type Part = Pick<PartInAccount, "accountId" | "against" | "amount">;

/** The amount as a request says it, and as it counts toward the entry's own. */
export const partAmount = ({ accountId, against, amount }: Part) =>
  accountId !== null && against && amount.trim() ? `-${amount.trim()}` : amount.trim();

export const partGoesTo = (type: string, { against }: Pick<Part, "against">) =>
  partWentTo(type, against ? "-" : "");

export const splitRemainder = (total: string, parts: readonly Part[]) =>
  moneyRemainder(
    total,
    parts.map((part) => partAmount(part) || "0"),
  );

/** The parts, with the one that takes the rest given what the others leave, and nothing where they leave none. */
export function withRest<T extends PartInAccount>(total: string, parts: readonly T[]): T[] {
  const others = parts.filter((part) => !part.takesRest);
  if (others.length === parts.length) return [...parts];
  const rest = splitRemainder(total, others);
  const amount = rest !== null && isPositiveMoney(rest) ? rest : "";
  return parts.map((part) => (part.takesRest ? { ...part, amount } : part));
}

/**
 * The parts to send where a part may be left blank: all of them once any names
 * an account, because one left alone is not a category that can be filed instead.
 */
export const partsKept = <T extends Part>(parts: readonly T[], says: (part: T) => boolean) =>
  parts.some(({ accountId }) => accountId !== null) ? [...parts] : parts.filter(says);

/** Why a part cannot be in the account it names, in the words the save would refuse it with. */
export function partProblem(
  parts: readonly Part[],
  accounts: readonly Account[],
  ownAccountId: string,
): string | undefined {
  const accountOf = (id: string) => accounts.find((account) => account.id === id);
  const own = accountOf(ownAccountId);
  for (const { accountId } of parts) {
    if (!accountId) continue;
    if (accountId === ownAccountId) return PART_NAMES_OWN_ACCOUNT;
    const account = accountOf(accountId);
    if (own && account && account.currency !== own.currency) {
      return partInAnotherCurrency(account.name, account.currency, own.currency);
    }
  }
  return undefined;
}

export type SplitPartSaid = {
  amount: string;
  /** The account or the category, or null for a part filed under neither. */
  name: string | null;
  wentTo: boolean | null;
};

const PARTS_SAID = 3;

/** "$271.20 to Mortgage, $1,625.00 Interest": what each part of a split was. */
export function splitInWords(parts: readonly SplitPartSaid[], currency: string | null | undefined) {
  const said = parts.slice(0, PARTS_SAID).map(({ amount, name, wentTo }) => {
    const way = wentTo ? "to" : "from";
    const about =
      wentTo === null ? (name ?? "uncategorized") : `${way} ${name ?? "an account not chosen yet"}`;
    return amount ? `${shownMoney(amount, currency)} ${about}` : about;
  });
  const more = parts.length - said.length;
  return more > 0 ? `${said.join(", ")} and ${more} more` : said.join(", ");
}

export function movedParts({ type, legs }: Pick<Transaction, "type" | "legs">): SplitPartSaid[] {
  if (!legs.some((leg) => leg.accountId)) return [];
  return legs.map((leg) =>
    leg.accountId
      ? {
          amount: leg.amount.replace(/^-/, ""),
          name: leg.account?.name ?? "an account not here anymore",
          wentTo: partWentTo(type, leg.amount),
        }
      : { amount: leg.amount, name: leg.category?.name ?? null, wentTo: null },
  );
}

/**
 * What a split did to an account only its parts are in: how much, and whether it
 * arrived there. Null for an entry that is on that account itself.
 */
export function movedOn(
  accountId: string | undefined,
  type: string,
  parts: readonly { accountId?: string | null | undefined; amount: string }[],
) {
  const here = parts.filter((part) => accountId && part.accountId === accountId);
  if (!here.length) return null;
  const sum = sumMoney(here.map(({ amount }) => amount));
  return {
    amount: sum.replace(/^-/, ""),
    arrived: partWentTo(type, isNegativeMoney(sum) ? sum : ""),
  };
}

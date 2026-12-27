/**
 * Money and dates as text, exactly.
 *
 * Its own module rather than part of `components.tsx`, because none of it is a
 * component: it is the arithmetic every page's figures go through, and it was
 * sitting under three hundred lines of JSX where nobody looks for arithmetic.
 *
 * Every amount here is a decimal string and never a JS number. A double holds
 * fifteen significant digits and the database stores forty-four, so the moment a
 * figure becomes a number the ledger stops agreeing with itself. Comparisons and
 * sums go through scaled BigInt; only pixel geometry is allowed to be lossy.
 */

import type { DecimalSeparator } from "../shared/amounts.js";
import { presentBalance, type UserAccountType } from "../shared/domain.js";
import type { LedgerFigures } from "../shared/ledger-file-import.js";

let isoCurrencyCodes: Set<string> | null = null;

/**
 * Account currencies cover both ISO codes and crypto asset symbols. Only the
 * ISO ones have a defined display precision to round to.
 */
function isoCurrency(currency: string) {
  if (!isoCurrencyCodes) {
    isoCurrencyCodes = new Set(
      typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : [],
    );
  }
  return isoCurrencyCodes.has(currency);
}

/** Half-up rounding on the decimal string, so no precision is lost to floats. */
function roundDecimal(sign: string, integer: string, fraction: string, digits: number) {
  const kept = fraction.slice(0, digits);
  const roundUp = Number(fraction[digits] ?? "0") >= 5;
  const scaled = BigInt(`${integer}${kept.padEnd(digits, "0")}`) + (roundUp ? 1n : 0n);
  const text = scaled.toString().padStart(digits + 1, "0");
  const roundedInteger = digits ? text.slice(0, -digits) : text;
  const roundedFraction = digits ? text.slice(-digits) : "";
  // Rounding a tiny negative amount to zero must not render as "-$0.00".
  const signed = scaled === 0n ? "" : sign;
  return `${signed}${roundedInteger}${roundedFraction ? `.${roundedFraction}` : ""}`;
}

/**
 * Formatters, kept rather than rebuilt.
 *
 * `Intl.NumberFormat` is expensive to construct — three times the cost of using
 * one — and `formatMoney` built up to four of them per call. A two-hundred-row
 * report with three money columns is twenty-four hundred constructions in one
 * render, which measured at 17ms: a dropped frame spent entirely on making
 * objects that are identical to the ones made a moment earlier.
 *
 * Keyed on everything that changes the answer, so nothing is shared that should
 * not be. Unbounded on purpose: the keys are locale-and-currency pairs and a
 * ledger holds a handful of currencies, so there is nothing here to grow.
 */
const numberFormatters = new Map<string, Intl.NumberFormat>();

function numberFormat(locales: string | string[] | undefined, options: Intl.NumberFormatOptions) {
  const key = `${Array.isArray(locales) ? locales.join(",") : (locales ?? "")}|${JSON.stringify(options)}`;
  let formatter = numberFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locales, options);
    numberFormatters.set(key, formatter);
  }
  return formatter;
}

/**
 * The mark this browser writes between units and their parts, for reading what
 * is typed into it. One of the two an amount here is ever written with: a locale
 * with a mark of its own is typed on a keyboard that has the point.
 */
export function ownDecimalSeparator(): DecimalSeparator {
  const mark = numberFormat(undefined, {})
    .formatToParts(1.5)
    .find((part) => part.type === "decimal");
  return mark?.value === "," ? "," : ".";
}

export function ownGroupSeparator(): string | undefined {
  // Eight digits, because Spanish and Polish leave four ungrouped.
  return numberFormat(undefined, {})
    .formatToParts(10_000_000)
    .find((part) => part.type === "group")?.value;
}

/** Hebrew and Arabic letters and digits, and the marks `Intl` writes beside them. */
const RIGHT_TO_LEFT = /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufeff]/;

/**
 * A value in its own reading order, whatever sentence it is put in.
 *
 * Every page here is an English one, laid out left to right, and a browser set
 * to Hebrew or Arabic writes the dates and figures on it right to left. Dropped
 * in bare, the two orders run together: a Hebrew date read day, year, month,
 * and "1–50 of 312" read "50–1". The characters rather than a `<bdi>` around
 * each, because half of these are in an `aria-label`, an `<option>` or a
 * template literal, where there is no element to wrap. A value with nothing in
 * it that runs right to left is returned as it is, so no other locale carries
 * marks nobody can see.
 */
export const isolated = (text: string) => (RIGHT_TO_LEFT.test(text) ? `\u2068${text}\u2069` : text);

/**
 * A whole number in this browser's own digits and with no grouping, for one
 * that names something rather than counting it: a year, or a page.
 */
export const formatOrdinal = (value: number) =>
  isolated(numberFormat(undefined, { useGrouping: false }).format(value));

/**
 * A stored percentage, "5" or "2.5", as this locale writes one. Through
 * `Number`, which no amount here may be: a percentage is a rule somebody typed,
 * and nothing is worked out from the text this makes.
 */
export const formatPercent = (value: string, signed = false) =>
  isolated(
    numberFormat(undefined, {
      style: "unit",
      unit: "percent",
      maximumFractionDigits: 10,
      ...(signed ? { signDisplay: "exceptZero" } : {}),
    }).format(Number(value)),
  );

const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function dateFormat(options: Intl.DateTimeFormatOptions, locales?: string | string[]) {
  const key = `${Array.isArray(locales) ? locales.join(",") : (locales ?? "")}|${JSON.stringify(options)}`;
  let formatter = dateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locales, options);
    dateFormatters.set(key, formatter);
  }
  return formatter;
}

/**
 * The currency `Intl` is asked about for a code it refuses, which is any that is
 * not three letters. ISO keeps this one for testing, so no locale has a symbol
 * for it and the code goes where that locale puts a code.
 */
const STAND_IN_CURRENCY = "XTS";

/**
 * A figure from the books, whole.
 *
 * At the currency's own precision, and past it where the ledger holds more: an
 * entry may carry a fraction of a cent, as a share price does, and three rows
 * of $0.005 drawn as $0.01 stood over a balance of $0.02.
 */
export function formatMoney(amount: string, currency: string, locales?: string | string[]) {
  return isolated(moneyText(amount, currency, locales));
}

/**
 * A figure this product worked out by dividing: a share of income, an average,
 * what to set aside each month. Its extra digits are the division's and nobody
 * entered them, so it is rounded to the currency's own.
 */
export function roundedMoney(amount: string, currency: string, locales?: string | string[]) {
  const match = /^(-?)(\d+)\.(\d+)$/.exec(amount);
  if (!match || !isoCurrency(currency)) return formatMoney(amount, currency, locales);
  const digits =
    numberFormat(locales, { style: "currency", currency }).resolvedOptions()
      .minimumFractionDigits ?? 0;
  const [, sign, integer, fraction] = match;
  return formatMoney(
    fraction!.length > digits ? roundDecimal(sign!, integer!, fraction!, digits) : amount,
    currency,
    locales,
  );
}

/**
 * A movement's figure with the sign `movementSign` gave it, put where this
 * locale puts a sign.
 *
 * It was written in front of whatever `formatMoney` returned, which is where
 * English puts one. Dutch writes it after the symbol and Arabic after the
 * figure, so a withdrawal had its minus on one side in a list and on the other
 * in the total under it. The minus stays U+2212, as wide as the plus, so a
 * column of both lines up.
 */
export function signedMoney(
  sign: MovementSign,
  amount: string,
  currency: string | null | undefined,
  locales?: string | string[],
) {
  if (!currency) return `${sign}${amount}`;
  return isolated(moneyText(amount, currency, locales, sign));
}

function moneyText(
  amount: string,
  currency: string,
  locales?: string | string[],
  movement: MovementSign = "",
): string {
  // "USDT" threw, and the figure came back as it is stored: no grouping, and a
  // point beside figures written with a comma.
  const asked = /^[A-Za-z]{3}$/.test(currency) ? currency : STAND_IN_CURRENCY;
  try {
    const match = /^(-?)(\d+)(?:\.(\d{1,18}))?$/.exec(amount);
    if (!match) return `${movement}${amount} ${currency}`;

    const [, minus, integer, stored = ""] = match;
    // A figure from a file can carry a minus of its own as well, and the row is
    // waiting for somebody to see that: both are drawn, never one for the two.
    if (minus && movement) return `${movement}${moneyText(amount, currency, locales)}`;
    const baseFormatter = numberFormat(locales, {
      style: "currency",
      currency: asked,
    });
    const currencyDigits = baseFormatter.resolvedOptions().minimumFractionDigits ?? 0;
    // A column read at its full scale carries eighteen digits, most of them
    // zeros nobody entered. A crypto amount keeps what it was written with.
    const fraction = isoCurrency(currency) ? stored.replace(/0+$/, "") : stored;
    const fractionDigits = Math.max(currencyDigits, fraction.length);
    const template = numberFormat(locales, {
      style: "currency",
      currency: asked,
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
      ...(movement ? { signDisplay: "always" } : {}),
    }).formatToParts(minus || movement === "−" ? -1n : 1n);
    const groupedInteger = numberFormat(locales, {
      useGrouping: true,
      maximumFractionDigits: 0,
    })
      .formatToParts(BigInt(integer))
      .filter((part) => part.type === "integer" || part.type === "group")
      .map((part) => part.value)
      .join("");
    const digitFormatter = numberFormat(locales, {
      useGrouping: false,
      maximumFractionDigits: 0,
    });
    const localizedFraction = [...fraction.padEnd(fractionDigits, "0")]
      .map((digit) => digitFormatter.format(BigInt(digit)))
      .join("");

    let insertedInteger = false;
    return template
      .map((part) => {
        if (part.type === "integer" || part.type === "group") {
          if (insertedInteger) return "";
          insertedInteger = true;
          return groupedInteger;
        }
        if (part.type === "fraction") {
          return localizedFraction;
        }
        if (part.type === "currency" && asked !== currency) return currency;
        if (part.type === "minusSign" && movement) return "−";
        return part.value;
      })
      .join("");
  } catch {
    return `${movement}${amount} ${currency}`;
  }
}

/**
 * An account's balance inside a sentence, a debt as an amount owed.
 *
 * In the words Accounts puts over the same figure. Signed, one debt was "Amount
 * owed $713.60" there and "-$713.60" on the page its card opens.
 */
export function balanceInWords(type: UserAccountType, balance: string, currency: string) {
  const { label, amount } = presentBalance(type, balance);
  const figure = formatMoney(amount, currency);
  if (label === "Amount owed") return `${figure} owed`;
  return label === "Credit balance" ? `${figure} in credit` : figure;
}

/**
 * A figure as money where the currency is known, and as the bare figure where
 * it is not.
 *
 * `formatMoney` with an empty currency falls through to `${amount} ${currency}`
 * and draws "45.00 " with a trailing space, which is what the Recurring list
 * showed for a recurring transaction whose account had been deleted. The form
 * had this answer already and kept it to itself.
 */
export function shownMoney(amount: string, currency: string | null | undefined) {
  return currency ? formatMoney(amount, currency) : amount;
}

/**
 * A stored amount as an input should start out: the currency's own decimal
 * places, like `formatMoney`, but as a plain decimal the input reads back —
 * no symbol, no grouping, ASCII digits, and the sign kept.
 *
 * What the server sends is not that. An account's opening balance arrives at
 * the column's full scale, so the edit form opened on "3250.000000000000000000",
 * and a transaction or a budget arrives canonical, so $12.50 opened as "12.5"
 * and the duplicate review put "1850.00" beside "1850" for one payment. Only
 * zeros are added or removed: a digit the currency does not have is kept rather
 * than rounded away, because an input is for changing a value, not for
 * deciding it. A crypto asset, which has no ISO precision, keeps the digits it
 * has and loses only trailing zeros.
 */
export function amountForInput(amount: string, currency: string) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(amount);
  if (!match) return amount;
  const [, sign, integer, fraction = ""] = match;
  const digits = isoCurrency(currency)
    ? (numberFormat(undefined, { style: "currency", currency }).resolvedOptions()
        .minimumFractionDigits ?? 0)
    : 0;
  const kept = fraction.replace(/0+$/, "").padEnd(digits, "0");
  return `${sign}${integer}${kept ? `.${kept}` : ""}`;
}

/**
 * A money field's label, carrying the currency whenever the form knows it.
 *
 * `web.md` 8.5, Binding on SC 3.3.2: a symbol drawn beside an input is not part
 * of its label and is not announced, so "Amount" with "$" painted in front of it
 * tells a screen reader nothing about which money. The transaction form wrote
 * "Amount (USD)" inline and every other money field in the app wrote "Amount",
 * including two dialogs that showed the currency nowhere at all. One function,
 * so the next money field is labeled the same way by default.
 *
 * The currency is left out rather than guessed while the form cannot know it —
 * an account not chosen yet, a template with no account — because a wrong code
 * in a label is worse than none.
 */
export function moneyLabel(base: string, currency?: string | null) {
  return currency ? `${base} (${currency})` : base;
}

export function isNegativeMoney(amount: string) {
  return amount.startsWith("-") && !/^-?0(?:\.0+)?$/.test(amount);
}

/**
 * Whether a figure is zero, worked out rather than spelled.
 *
 * `common.md` rules that a comparison is arithmetic. Four places asked
 * `=== "0"` or `!== "0"`, which is right only while whatever produced the
 * string happens to write zero one way — "0.00" and "-0" are zero too. Null is
 * not zero: it is a figure that could not be read.
 */
export function isZeroMoney(amount: string | null) {
  return amount !== null && compareMoney(amount, "0") === 0;
}

export function isPositiveMoney(amount: string) {
  return !amount.startsWith("-") && !/^0(?:\.0+)?$/.test(amount);
}

/**
 * A decimal money string as a scaled integer, or null if it is not money.
 *
 * Eighteen fractional digits is the scale the database stores, so scaling every
 * value to it puts any two on the same footing: 1.5 and 1.45 compare by what
 * they say rather than by which has more digits.
 */
export function moneyUnits(value: string) {
  const match = /^(-?)(\d+)(?:\.(\d{1,18}))?$/.exec(value.trim());
  if (!match) return null;
  const units = BigInt(`${match[2]}${(match[3] ?? "").padEnd(18, "0")}`);
  return match[1] === "-" ? -units : units;
}

/**
 * Orders two money strings exactly.
 *
 * Never through Number: a balance is a decimal string carrying up to eighteen
 * fractional digits, and a float cannot hold those, so two different balances
 * can compare equal and sort into whichever order they happened to arrive in.
 * Anything unparseable sorts last, the way a blank does elsewhere.
 */
export function compareMoney(left: string, right: string) {
  const a = moneyUnits(left);
  const b = moneyUnits(right);
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a === b ? 0 : a < b ? -1 : 1;
}

/**
 * Scaled units back to the decimal string they came from, trailing zeroes and
 * a bare point trimmed off.
 */
export function moneyFromUnits(units: bigint) {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(19, "0");
  const fraction = digits.slice(-18).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -18)}${fraction ? `.${fraction}` : ""}`;
}

/**
 * What is left of `total` once every share is taken out of it, or null when any
 * of the values is not money yet.
 *
 * Exact, through scaled integers, because this decides whether a split may be
 * saved. A float would let 33.33 + 33.33 + 33.34 come to something that is not
 * quite 100 and refuse a receipt that adds up perfectly well.
 */
export function moneyRemainder(total: string, shares: readonly string[]) {
  const totalUnits = moneyUnits(total);
  if (totalUnits === null) return null;
  let remaining = totalUnits;
  for (const share of shares) {
    const units = moneyUnits(share);
    if (units === null) return null;
    remaining -= units;
  }
  return moneyFromUnits(remaining);
}

/** Whether this is an amount already, rather than text still waiting to be read as one. */
export const isMoney = (text: string) => moneyUnits(text) !== null;

/** Several decimal money strings added up exactly. */
export function sumMoney(amounts: readonly string[]) {
  let total = 0n;
  for (const amount of amounts) {
    const units = moneyUnits(amount);
    if (units === null) return amounts[0] ?? "0";
    total += units;
  }
  return moneyFromUnits(total);
}

/**
 * The largest of several decimal money strings, compared exactly.
 *
 * Bar widths need the biggest row on show, and the biggest is no longer simply
 * the first now that uncategorized spending is pinned to the bottom of the
 * list. Compared as scaled integers rather than through Number, so a value with
 * eighteen fractional digits is ordered by what it says and not by what a float
 * can hold.
 */
export function largestMoney(amounts: readonly string[]) {
  let best: string | undefined;
  let bestUnits: bigint | undefined;
  for (const amount of amounts) {
    // moneyUnits rather than a private parse: the one written here rejected a
    // leading minus, so a category whose total is negative was dropped from the
    // comparison and the bars were scaled against the wrong maximum.
    const units = moneyUnits(amount);
    if (units === null) continue;
    if (bestUnits === undefined || units > bestUnits) {
      bestUnits = units;
      best = amount;
    }
  }
  return best;
}

export function moneyRatioPercent(amount: string, maximum: string) {
  // Both through moneyUnits, which scales everything to eighteen fractional
  // digits, so the ratio is taken between two numbers on one scale and a sign
  // is read rather than refused.
  const numerator = moneyUnits(amount);
  const denominatorUnits = moneyUnits(maximum);
  if (numerator === null || denominatorUnits === null) return "4";
  if (denominatorUnits <= 0n) return "4";
  if (numerator <= 0n) return "4";

  const hundredthsOfPercent = (numerator * 10_000n) / denominatorUnits;
  const bounded = hundredthsOfPercent > 10_000n ? 10_000n : hundredthsOfPercent;
  const visible = bounded < 400n ? 400n : bounded;
  const whole = visible / 100n;
  const fraction = (visible % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

export function moneyExtent(amounts: readonly string[]) {
  let low: bigint | undefined;
  let high: bigint | undefined;
  for (const amount of amounts) {
    const units = moneyUnits(amount);
    if (units === null) continue;
    if (low === undefined || units < low) low = units;
    if (high === undefined || units > high) high = units;
  }
  if (low === undefined || high === undefined) return null;
  return { low: moneyFromUnits(low), high: moneyFromUnits(high) };
}

/**
 * Where a value sits between two bounds, as a percentage.
 *
 * Not `moneyRatioPercent`, which floors at four percent and answers "4" for
 * anything at or below zero. That is right for a bar measuring spending against
 * the largest spend, and wrong for anything that can be negative: a net worth
 * below zero would plot as a short positive bar and the chart would read as the
 * opposite of the truth.
 */
export function moneyScalePercent(amount: string, low: string, high: string): string {
  const value = moneyUnits(amount);
  const bottom = moneyUnits(low);
  const top = moneyUnits(high);
  if (value === null || bottom === null || top === null) return "0";
  const span = top - bottom;
  if (span <= 0n) return "50";

  const clamped = value < bottom ? bottom : value > top ? top : value;
  const hundredths = ((clamped - bottom) * 10_000n) / span;
  const whole = hundredths / 100n;
  const fraction = (hundredths % 100n).toString().padStart(2, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** "Aug", or "August" where a page has the room. */
export type MonthLength = "short" | "long";

/**
 * A month named for an axis, "Aug 2026", or for a page that has the room,
 * "August 2026".
 *
 * Here rather than in charts.tsx because web.md 10.4's own check is a grep for
 * `Intl.DateTimeFormat` outside this module — every date rendering shares one
 * gate, and the axis label was the one path around it.
 */
export function formatMonth(value: string, month: MonthLength = "short") {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return formatDate(value);
  return isolated(dateFormat({ month, year: "numeric", timeZone: "UTC" }).format(day));
}

/** A month with no year, for a page about one year that has said which. */
export function formatMonthOfYear(value: string, month: MonthLength = "short") {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return formatDate(value);
  return isolated(dateFormat({ month, timeZone: "UTC" }).format(day));
}

/** A day with no year, "Aug 5", for an axis whose caption already says the year. */
export function formatDay(value: string) {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return formatDate(value);
  return isolated(dateFormat({ month: "short", day: "numeric", timeZone: "UTC" }).format(day));
}

/**
 * A run of days, "Jan 25 – Feb 24, 2027", for a month that is not the
 * calendar's and so has no name that says which days it covers.
 *
 * The locale decides what the two dates share and how they are joined. Its thin
 * spaces come out as ordinary ones: a file opened elsewhere draws them as boxes,
 * and nobody searching a page for what they can read on it types one.
 */
export function formatDays(start: string, end: string, year = true) {
  const [from, to] = [start, end].map((day) => new Date(`${day.slice(0, 10)}T00:00:00Z`)) as [
    Date,
    Date,
  ];
  if ([from, to].some((day) => Number.isNaN(day.getTime()))) {
    return `${formatDate(start)} – ${formatDate(end)}`;
  }
  const format = dateFormat({
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(year ? { year: "numeric" } : {}),
  });
  return isolated(format.formatRange(from, to).replace(/\s+/g, " "));
}

/**
 * A calendar year, or a quarter of one, named for a column or an axis.
 *
 * `Intl` has no quarter to ask for, so the word is ours and only the figures
 * are the locale's. The year is the calendar's own number rather than `Intl`'s
 * for the day it starts on: where the locale counts another era, one of these
 * years covers parts of two of its own.
 */
export const formatYear = (value: string) => formatOrdinal(Number(value.slice(0, 4)));

export const formatQuarterOfYear = (value: string) =>
  `Q${formatOrdinal(Math.floor((Number(value.slice(5, 7)) - 1) / 3) + 1)}`;

export const formatQuarter = (value: string) =>
  `${formatQuarterOfYear(value)} ${formatYear(value)}`;

/**
 * Total on purpose. A staged row is allowed to hold whatever a CSV put in its
 * date column, and Intl throws a RangeError on an invalid date, which unmounts
 * the tree and leaves a white page rather than a badly formatted cell. Anything
 * this cannot read is shown as it arrived, which is also what somebody needs to
 * see in order to fix it.
 */
export function formatDate(value: string) {
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return value;
  return isolated(
    dateFormat({
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(day),
  );
}

/** How a card's or a loan's balance is said, since nobody types the ledger's minus sign for a debt. */
export type LiabilitySide = "owed" | "credit";

/**
 * Money and days as the browser writes them, for a sentence the server and a
 * page both say (common.md: formatted, never raw). The server writes the same
 * one canonically.
 */
export const FIGURES: LedgerFigures = { money: formatMoney, date: formatDate };

/**
 * A reminder's time of day, "HH:MM" as stored, in the reader's own clock
 * style: "6:30 PM" for somebody in the US, "18:30" for somebody who reads a
 * 24-hour clock.
 *
 * The stored value is a wall-clock time in the person's own timezone, not an
 * instant, so it is formatted in UTC against an arbitrary date purely to borrow
 * Intl's sense of how a time is written; nothing is converted. The two places
 * that print one — a template's next reminder and the reminder preview in its
 * form — used to print it raw, so a 24-hour "18:30" sat beside a date that had
 * been written the reader's way. Total for the same reason `formatDate` is:
 * anything that is not a time is shown as it arrived.
 */
export function formatTime(value: string, locales?: string | string[]) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return value;
  return isolated(
    dateFormat({ hour: "numeric", minute: "2-digit", timeZone: "UTC" }, locales).format(
      new Date(`1970-01-01T${value}:00Z`),
    ),
  );
}

/**
 * An instant, rendered where this person lives.
 *
 * The two places that print one — the activity log and the connected-apps
 * panel — each rolled their own formatter in the browser's zone, so an audit
 * trail read while traveling disagreed with the dates on the entries it
 * audits. Total for formatDate's reason: an unreadable timestamp renders as it
 * arrived rather than unmounting the page, and an unknown zone falls back to
 * the browser's rather than throwing.
 */
export function formatTimestamp(value: string, timezone: string) {
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return value;
  try {
    return isolated(
      new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timezone,
      }).format(instant),
    );
  } catch {
    return isolated(
      new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(instant),
    );
  }
}

/** None, for a transfer seen from neither side of it, or a type nobody could read. */
export type MovementSign = "+" | "−" | "";

/**
 * Which way a movement went, as a sign and a class.
 *
 * A stored amount is always positive: `AGENTS.md` keeps direction in the
 * transaction's type rather than in the number, so nothing about the value
 * itself says whether money arrived or left. A list of movements has to say so
 * anyway, and it has to say it the same way on every page.
 *
 * It used to say it three ways. The register signed and colored by type; the
 * reports colored by the value's own sign; and the review queue, the templates
 * and the recurrences said nothing at all, so the same withdrawal read three
 * ways in three places and one of the three did not read at all.
 *
 * `inbound` is for a transfer seen from one account: the same transfer leaves
 * one side and arrives at the other, so the answer depends on which account is
 * being looked at, and a transfer seen from neither has no direction to show.
 */
export function movementSign(
  type: string | undefined,
  inbound?: boolean,
): { sign: MovementSign; className: string } {
  if (type === "deposit") return { sign: "+", className: "deposit" };
  if (type === "withdrawal") return { sign: "−", className: "withdrawal" };
  if (type === "transfer") {
    // A transfer between somebody's own accounts is not spending, so it is
    // signed but left uncolored. The inbound side reads as an arrival, which
    // is why it takes the deposit color and the outbound side takes none.
    // That asymmetry is the register's own and is preserved here rather than
    // cleaned up, because cleaning it up would repaint a screen without being
    // asked.
    if (inbound === true) return { sign: "+", className: "deposit" };
    if (inbound === false) return { sign: "−", className: "transfer" };
    return { sign: "", className: "transfer" };
  }
  // A staged row can carry a type a parser could not read, and that row is
  // exactly the one somebody opened the queue to repair. It gets no sign rather
  // than a guessed one.
  return { sign: "", className: "" };
}

import { parseLocalizedAmount, type DecimalSeparator } from "./amounts.js";
import { isoDateSchema } from "./domain.js";

/**
 * What one cell of somebody else's file says: a day, an amount, which way the
 * money went.
 *
 * Its own module because a CSV and a statement both read cells like these, and
 * because every rule in it is about a form some bank or program really writes.
 */

/** How an ambiguous date in a file is read. */
export const csvDateFormats = ["YMD", "MDY", "DMY"] as const;
export type CsvDateFormat = (typeof csvDateFormats)[number];

export const validDay = (year: string, month: string, day: string) => {
  const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isoDateSchema.safeParse(date).success ? date : null;
};

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

/** The month an English name or its first three letters says, or 0. */
export const monthNamed = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1;

/** Two digits of a year, in the century that makes it 1970 to 2069. */
export const fullYear = (year: string) =>
  year.length === 4 ? year : `${Number(year) < 70 ? "20" : "19"}${year}`;

/**
 * What an exporter puts in front of a cell a spreadsheet would run as a
 * formula. Firefly III, Actual and Sure all write one, Firefly in front of a
 * negative amount too.
 */
export const withoutFormulaGuard = (value: string) => value.replace(/^'(?=[=+\-@])/, "");

/**
 * The longest a date or an amount in any file has been, several times over.
 *
 * A column of notes mapped as the amount is an ordinary mistake, and a pattern
 * this forgiving takes long enough over a paragraph to keep everybody else on
 * the server waiting for it.
 */
const LONGEST_CELL = 100;

const oneSpaced = (value: string) => value.replace(/\s+/g, " ").trim();

const datePatterns: readonly [RegExp, (parts: string[], format: CsvDateFormat) => string | null][] =
  [
    [
      /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/,
      ([year, month, day], format) => (format === "YMD" ? validDay(year!, month!, day!) : null),
    ],
    [
      /^(\d{4})(\d{2})(\d{2})(?!\d)/,
      ([year, month, day], format) => (format === "YMD" ? validDay(year!, month!, day!) : null),
    ],
    [
      // The mark is the same both times, so a time after the date is never
      // taken for its year.
      /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/,
      ([first, , second, year], format) =>
        format === "MDY"
          ? validDay(fullYear(year!), first!, second!)
          : format === "DMY"
            ? validDay(fullYear(year!), second!, first!)
            : first!.length === 2 && year!.length === 2
              ? validDay(fullYear(first!), second!, year!)
              : null,
    ],
    // A month by name reads one way whichever order was chosen.
    [
      /^(\d{1,2})[-\s.]+([a-z]{3,9})\.?[-\s,]+(\d{4}|\d{2})(?!\d)/i,
      ([day, month, year]) => named(year!, month!, day!),
    ],
    [
      /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/i,
      ([month, day, year]) => named(year!, month!, day!),
    ],
  ];

function named(year: string, name: string, day: string) {
  const month = monthNamed(name);
  return month ? validDay(fullYear(year), String(month), day) : null;
}

/** What may follow a date: a time and the zone it is in, or a second date. */
const afterDate =
  /^(?:(?:T|,?\s+)\d{1,2}[:.]\d{2}(?:[:.]\d{2}(?:[.,]\d+)?)?\s*(?:[ap]\.?m\.?)?\s*(?:[a-z]{1,5}|(?:UTC|GMT)?[+-]\d{1,2}(?::?\d{2})?)?|\s+as of\s.*)?$/i;

/**
 * The day a cell says, under one order, or null when it says none.
 *
 * A time beside it is dropped and never converted. The day written is the day
 * in the zone the file is in, whichever one it names, and moving a midnight in
 * New York to UTC would file a purchase under the day before.
 */
export function readCsvDay(value: string, format: CsvDateFormat): string | null {
  const text = withoutFormulaGuard(oneSpaced(value));
  if (text.length > LONGEST_CELL) return null;
  for (const [pattern, read] of datePatterns) {
    const match = pattern.exec(text);
    if (match && afterDate.test(text.slice(match[0].length))) {
      return read(match.slice(1), format);
    }
  }
  return null;
}

/**
 * An amount with the forms programs write and a form's reader refuses put
 * right: a plus sign, no digit before the point, a sign after the number.
 */
export function statementAmount(raw: string, separator: DecimalSeparator): string | null {
  // One bank writes its daily balance line's amount as a bare point.
  if (!/\d/.test(raw)) return null;
  let value = raw.trim().replace(/^\+/, "");
  if (/^[^-].*-$/.test(value)) value = `-${value.slice(0, -1)}`;
  const sign = value.startsWith("-") ? "-" : "";
  const digits = value.slice(sign.length).trimStart();
  const point = separator === "." ? "\\." : ",";
  const tidy = digits
    .replace(new RegExp(`^${point}`), `0${separator}`)
    .replace(new RegExp(`${point}$`), "")
    .replace(/^0+(?=\d)/, "");
  const amount = parseLocalizedAmount(`${sign}${tidy}`, separator);
  return amount !== null && /^-0+(?:\.0+)?$/.test(amount) ? amount.slice(1) : amount;
}

/** Which way money went, as far as a file says it. */
export const csvWays = ["in", "out"] as const;
export type CsvWay = (typeof csvWays)[number];

export type CsvAmount = {
  amount: string;
  /** The currency signs and codes written beside it, as the file has them. */
  marks: string[];
  /** Whether it has a sign, which a bracket counts as. */
  signed: boolean;
  /** Which way it says the money went in a word: `500.00 DR`. */
  way: CsvWay | null;
};

// One letter at a time: a run of them inside the group could be cut up in
// twice as many ways for each letter, and every one of them would be tried.
const mark = "((?:[\\p{L}\\p{Sc}]\\.?)*)";
const amountPattern = new RegExp(
  `^([+-]?)\\s*${mark}\\s*([+-]?)\\s*([\\d.,][\\d.,\\s]*)${mark}\\s*([+-]?)$`,
  "u",
);

/**
 * An amount from a file: `$1,234.00`, `- $30.00`, `64,30 €`, `RM378.00`,
 * `(12.50)`, `+ 24`.
 *
 * What is beside the number is handed back rather than dropped, because "€" in
 * a file going into a dollar account is the file saying so.
 */
export function readCsvAmount(value: string, separator: DecimalSeparator): CsvAmount | null {
  let text = oneSpaced(
    withoutFormulaGuard(value.trim())
      // The marks that keep a figure the right way round inside right-to-left text.
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
      .replace(/\u2212/g, "-"),
  );
  if (text.length > LONGEST_CELL) return null;
  const bracketed = /^\((.*)\)$/.exec(text);
  if (bracketed) text = bracketed[1]!.trim();
  const match = amountPattern.exec(text);
  if (!match) return null;
  const [, before, left, between, number, right, after] = match;
  const signs = [bracketed ? "-" : "", before, between, after].filter(Boolean);
  // A sign said twice is a file nobody here has seen, and which was meant is
  // not a guess to make about money.
  if (signs.length > 1) return null;
  const amount = statementAmount(number!, separator);
  if (amount === null) return null;
  const zero = /^0(?:\.0+)?$/.test(amount);
  const beside = [left!, right!].filter(Boolean);
  return {
    amount: signs[0] === "-" && !zero ? `-${amount}` : amount,
    marks: beside.filter((written) => !readCsvDirection(written)),
    signed: signs.length === 1,
    way: beside.map(readCsvDirection).find(Boolean) ?? null,
  };
}

/** What `Intl` has no sign for, or has only the sign the country itself uses. */
const otherMarks: Readonly<Record<string, readonly string[]>> = {
  BTC: ["₿"],
  CAD: ["C$", "CDN$"],
  CHF: ["Fr", "SFr"],
  INR: ["Rs"],
  JOD: ["د.ا"],
  JPY: ["円"],
  MXN: ["Mex$"],
  RUB: ["руб"],
  SGD: ["S$"],
  TRY: ["TL"],
  VND: ["đ"],
};

const markKey = (written: string) => written.replace(/[.\u200e\u200f]/g, "").toLowerCase();

const marksByCurrency = new Map<string, ReadonlySet<string>>();

function marksOf(currency: string) {
  const known = marksByCurrency.get(currency);
  if (known) return known;
  const marks = new Set([currency, ...(otherMarks[currency] ?? [])].map(markKey));
  for (const locale of ["en", "en-CA", "en-AU", "de", "fr", "sv", "ja", "pt-BR", "ar"]) {
    for (const currencyDisplay of ["symbol", "narrowSymbol"] as const) {
      try {
        const parts = new Intl.NumberFormat(locale, {
          style: "currency",
          currency,
          currencyDisplay,
        }).formatToParts(1);
        for (const part of parts) if (part.type === "currency") marks.add(markKey(part.value));
      } catch {
        // A code of an account's own, such as USDT, which no locale has a sign for.
      }
    }
  }
  marksByCurrency.set(currency, marks);
  return marks;
}

/**
 * Whether a sign or a code beside an amount can be this currency.
 *
 * "$" is a dozen currencies and "kr" is four, so this asks what the account's
 * own is called rather than what the sign means.
 */
export const markMayBe = (written: string, currency: string) =>
  marksOf(currency).has(markKey(written));

const moneyIn = new Set(
  "credit,cr,c,deposit,in,incoming,money in,paid in,inflow,received,bij,eingang,haben,h,gutschrift".split(
    ",",
  ),
);
const moneyOut = new Set(
  "debit,dr,d,withdrawal,out,outgoing,money out,paid out,outflow,sent,af,ausgang,soll,s,lastschrift".split(
    ",",
  ),
);

/** Which way a cell says the money went, or null when it does not say. */
export function readCsvDirection(value: string): CsvWay | null {
  const word = value.trim().toLowerCase();
  return moneyIn.has(word) ? "in" : moneyOut.has(word) ? "out" : null;
}

/**
 * The ways that read the most of a file's values, and one value that two of
 * them read differently. There is none where the file mixes its ways, so that
 * each reads some of it and nothing reads twice.
 */
export function readings<Way extends string>(
  values: readonly string[],
  ways: readonly Way[],
  read: (value: string, way: Way) => string | null,
): { ways: Way[]; example: string | null } {
  const scores = ways.map((way) => values.filter((value) => read(value, way) !== null).length);
  const best = Math.max(...scores);
  const possible = ways.filter((_, index) => scores[index] === best);
  const differ = values.filter(
    (value) => new Set(possible.map((way) => read(value, way))).size > 1,
  );
  const example =
    differ.find((value) => new Set(possible.flatMap((way) => read(value, way) ?? [])).size > 1) ??
    null;
  return { ways: best && differ.length ? possible : possible.slice(0, 1), example };
}

function daysOf(values: readonly string[], read: (value: string) => string | null) {
  const days = values.flatMap((value) => {
    const day = read(value);
    return day ? [Date.parse(day)] : [];
  });
  const last = days.reduce((most, day) => Math.max(most, day), -Infinity);
  return { last, span: last - days.reduce((least, day) => Math.min(least, day), Infinity) };
}

const A_DAY = 86_400_000;

/**
 * How a column of dates may be read.
 *
 * Nearly every program that writes two digits of a year writes it last, so two
 * digits first are offered as one only where that puts the file in fewer days
 * than any other order does. A January of `26/01/02` to `26/01/31` is a month
 * one way and twenty-nine years the other.
 */
export function dateReadings(
  values: readonly string[],
  read: (value: string, format: CsvDateFormat) => string | null,
) {
  const all = readings(values, csvDateFormats, read);
  const [first, ...others] = all.ways;
  if (first !== "YMD" || !others.length) return all;
  const daysIn = (format: CsvDateFormat) => daysOf(values, (value) => read(value, format));
  const yearFirst = daysIn("YMD");
  const rest = others.map(daysIn);
  if (rest.every(({ span }) => span > yearFirst.span)) return all;
  // A file of one day is as short whichever way it is read, and so is one with
  // the same day of several months in it, but for a leap day. Statements are of
  // late, so year first is still a question where its last day has come and the
  // other's has not, or is longer ago: `26/03/04` was taken for 2004 without a
  // word, and `26/08/28` for 2028.
  const [other] = rest;
  const asShort = rest.length === 1 && yearFirst.span - other!.span <= A_DAY;
  // Today has come somewhere before it has in UTC.
  const come = (day: number) => day <= Date.now() + A_DAY;
  return asShort && come(yearFirst.last) && (!come(other!.last) || yearFirst.last > other!.last)
    ? all
    : readings(values, others, read);
}

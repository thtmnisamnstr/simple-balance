/**
 * An amount as a person or a file writes one, read into the form everything
 * else here uses: a plain decimal string with a point.
 *
 * Its own module, below `domain.ts` and `csv.ts`, because both need it. The
 * browser reads what is typed with it, the schemas read what arrives with it,
 * and a file's amounts go through the same rules about grouping, so there is one
 * answer to what "1.234,56" says.
 */

/** Which character sits between whole units and their parts. */
export const decimalSeparators = [".", ","] as const;
export type DecimalSeparator = (typeof decimalSeparators)[number];

/** An amount whose decimal mark is known, or null if it is not one. */
export function parseLocalizedAmount(
  value: string,
  decimalSeparator: DecimalSeparator,
): string | null {
  let unsigned = value.trim().replace(/[\u00a0\u202f]/g, " ");
  if (!unsigned) return null;
  let negative = false;
  const parenthesized = /^\((.*)\)$/.exec(unsigned);
  if (parenthesized) {
    negative = true;
    unsigned = parenthesized[1]!;
  } else if (unsigned.startsWith("-")) {
    negative = true;
    unsigned = unsigned.slice(1);
  }
  if (!unsigned || unsigned.startsWith("+") || unsigned.includes("-")) {
    return null;
  }

  const groupingSeparator = decimalSeparator === "." ? "," : ".";
  const decimalParts = unsigned.split(decimalSeparator);
  if (decimalParts.length > 2) return null;
  const [integerPart, fraction] = decimalParts;
  if (!integerPart || (fraction !== undefined && !/^\d+$/.test(fraction))) {
    return null;
  }

  const usesConfiguredGrouping = integerPart.includes(groupingSeparator);
  const usesSpaceGrouping = integerPart.includes(" ");
  if (usesConfiguredGrouping && usesSpaceGrouping) return null;
  const grouping = usesConfiguredGrouping ? groupingSeparator : usesSpaceGrouping ? " " : null;
  if (grouping && !new RegExp(`^\\d{1,3}(?:\\${grouping}\\d{3})+$`).test(integerPart)) {
    return null;
  }
  const normalizedInteger = grouping ? integerPart.replaceAll(grouping, "") : integerPart;
  if (!/^(?:0|[1-9]\d*)$/.test(normalizedInteger)) return null;

  const normalized = `${negative ? "-" : ""}${normalizedInteger}${
    fraction === undefined ? "" : `.${fraction}`
  }`;
  return normalized;
}

export type TypedAmount =
  | { kind: "amount"; amount: string }
  | { kind: "ambiguous"; readings: readonly [string, string] }
  | { kind: "unreadable" };

/**
 * An amount somebody typed, whose decimal mark nobody stated.
 *
 * Both marks are tried and the grouping rules do the deciding: "8,40" and
 * "1.234,56" are only money one way round, and so is "1,234.56". What is left is
 * a single mark with three digits after it. "1,234" is a thousand and some to
 * one person and one and a bit to another, a thousand times apart, so it is
 * handed back to be asked about and never guessed.
 *
 * A point with nothing else is the exception, because it is how every amount
 * travels between this product's own parts: "1.234" sent by a program is one and
 * a bit, by contract. Somebody whose own keyboard writes a comma means something
 * else by it, so the browser says which mark is theirs and is told to ask.
 */
export function readTypedAmount(text: string, own: DecimalSeparator = "."): TypedAmount {
  const value = text.trim();
  // Brackets mean a negative in a bank's file and nothing in a form.
  if (value.startsWith("(")) return { kind: "unreadable" };
  if (own === "." && !value.includes(",")) {
    const amount = parseLocalizedAmount(value, ".");
    if (amount !== null) return { kind: "amount", amount };
  }
  const point = parseLocalizedAmount(value, ".");
  const comma = parseLocalizedAmount(value, ",");
  if (point !== null && comma !== null && point !== comma) {
    return { kind: "ambiguous", readings: [point, comma] };
  }
  const amount = point ?? comma;
  return amount === null ? { kind: "unreadable" } : { kind: "amount", amount };
}

/** The amount in the form it is stored in, or the text as it came. */
export function plainAmount(text: string) {
  const read = readTypedAmount(text);
  return read.kind === "amount" ? read.amount : text;
}

const SCALE = 18;
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * A decimal string in the form the API writes one: no trailing zeros, no point
 * with nothing after it, and no negative zero. Two amounts are the same amount
 * exactly when this makes them the same text, which is what lets a figure read
 * back from the database — `12.500000000000000000` — be compared with the
 * `12.5` a file carries. Anything that is not a decimal comes back as it was.
 */
export function canonicalDecimalText(value: string): string {
  const match = DECIMAL.exec(value.trim());
  if (!match) return value;
  const [, sign, whole, fraction = ""] = match;
  const integer = whole!.replace(/^0+(?=\d)/, "");
  const decimals = fraction.replace(/0+$/, "");
  const text = decimals ? `${integer}.${decimals}` : integer;
  return text === "0" ? "0" : `${sign}${text}`;
}

const toUnits = (value: string): bigint => {
  const match = DECIMAL.exec(value.trim());
  if (!match) throw new Error(`Not a decimal string: ${value}`);
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > SCALE) throw new Error(`More than ${SCALE} decimal places: ${value}`);
  const units = BigInt(whole! + fraction.padEnd(SCALE, "0"));
  return sign ? -units : units;
};

const fromUnits = (units: bigint): string => {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(SCALE + 1, "0");
  return canonicalDecimalText(
    `${negative ? "-" : ""}${digits.slice(0, -SCALE)}.${digits.slice(-SCALE)}`,
  );
};

/**
 * Two decimal strings added exactly, in integer units of the ledger's own
 * eighteen places, so no binary float holds money on the way. The same way
 * `sumsExactly` in `domain.ts` checks a split, for the same reason.
 */
export function addDecimalText(left: string, right: string): string {
  return fromUnits(toUnits(left) + toUnits(right));
}

export const subtractDecimalText = (left: string, right: string): string =>
  fromUnits(toUnits(left) - toUnits(right));

export const sumDecimalText = (values: readonly string[]): string =>
  fromUnits(values.reduce((total, value) => total + toUnits(value), 0n));

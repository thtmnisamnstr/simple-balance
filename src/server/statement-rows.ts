import { Decimal } from "decimal.js";
import { parseLocalizedAmount } from "../shared/amounts.js";
import {
  csvDateFormats,
  csvDecimalSeparators,
  type CsvDateFormat,
  type CsvDecimalSeparator,
} from "../shared/csv.js";
import { isoDateSchema, MAX_TRANSACTION_LEGS } from "../shared/domain.js";
import { cleanHumanName, normalizeHumanName } from "../shared/names.js";
import type { StatementFormat, StatementRow } from "../shared/statement-file.js";
import {
  noReference,
  type ReadLine,
  type ReadSplit,
  type ReadStatement,
} from "./statement-worker.js";

/**
 * What the lines a reader found mean: the day, the amount, who it was with,
 * and which of them are the two halves of one transfer.
 */

export type StatementProblem = { field: string; message: string };
export type InterpretedRow = {
  row: StatementRow;
  problems: StatementProblem[];
  /** The line each account has of a transfer the file has twice. */
  halves?: [InterpretedRow, InterpretedRow];
};
/** One part of `StatementRow.split`, its amount signed as the row's is. */
export type SplitPart = { category: string; amount: string; note: string };

export type InterpretedStatement = {
  rows: InterpretedRow[];
  /** What each account held before its first line, by normalized name. */
  openings: Map<string, { date: string | null; amount: string }>;
  dateFormats: CsvDateFormat[];
  decimalSeparators: CsvDecimalSeparator[];
  dateExample: string | null;
  amountExample: string | null;
};

const validDay = (year: string, month: string, day: string) => {
  const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isoDateSchema.safeParse(date).success ? date : null;
};

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");

/**
 * A QIF date under one order.
 *
 * Quicken pads with spaces (`6/ 1/94`) and writes a year from 2000 on after an
 * apostrophe (`6/1'04`), which is the only thing in the format that says which
 * century two digits are in. Elsewhere they are 1970 to 2069.
 */
export function qifDate(raw: string, format: CsvDateFormat): string | null {
  // `12 May 2025` and `14/12/'08`, each of which some program writes.
  const value = raw
    .replace(/\s+/g, "")
    .replace(/^(\d{1,2})[-/.]?([a-z]{3})[a-z]*[-/.]?(?='?\d)/i, (whole, day, name) => {
      const month = MONTHS.indexOf(String(name).toLowerCase()) + 1;
      if (!month) return whole;
      return `${format === "MDY" ? `${month}/${day}` : `${day}/${month}`}/`;
    })
    .replace(/[-/.]'/, "'");
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (compact) return format === "YMD" ? validDay(compact[1]!, compact[2]!, compact[3]!) : null;
  const parts = /^(\d{1,4})[-/.](\d{1,2})([-/.'])(\d{1,4})$/.exec(value);
  if (!parts) return null;
  const [first, second, mark, third] = [parts[1]!, parts[2]!, parts[3]!, parts[4]!];
  if (first.length === 4) return format === "YMD" ? validDay(first, second, third) : null;
  const century = (year: string) =>
    year.length === 4
      ? year
      : year.length > 2
        ? null
        : `${mark === "'" || Number(year) < 70 ? "20" : "19"}${year.padStart(2, "0")}`;
  if (format === "YMD") {
    // Two digits first is a year only where neither of them can be a month.
    if (first.length !== 2 || third.length > 2 || mark === "'") return null;
    return validDay(`${Number(first) < 70 ? "20" : "19"}${first}`, second, third);
  }
  const year = century(third);
  if (!year) return null;
  return format === "MDY" ? validDay(year, first, second) : validDay(year, second, first);
}

/** The ways that read the most of a file's values, and one value they disagree about. */
function readings<Way extends string>(
  values: readonly string[],
  ways: readonly Way[],
  read: (value: string, way: Way) => string | null,
): { ways: Way[]; example: string | null } {
  const scores = ways.map((way) => values.filter((value) => read(value, way) !== null).length);
  const best = Math.max(...scores);
  const possible = ways.filter((_, index) => scores[index] === best);
  const example =
    values.find((value) => new Set(possible.map((way) => read(value, way))).size > 1) ?? null;
  return { ways: best && example !== null ? possible : possible.slice(0, 1), example };
}

/**
 * An amount with the forms programs write and a CSV's reader refuses put right:
 * a plus sign, no digit before the point, a sign after the number.
 */
export function statementAmount(raw: string, separator: CsvDecimalSeparator): string | null {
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

/**
 * OFX allows either mark for a decimal and none for thousands, one amount at a
 * time. A single comma with three digits after it is read by the specification
 * as a decimal and by the banks that ignore it as thousands, so neither.
 */
export function ofxAmount(raw: string): string | null {
  const comma = raw.lastIndexOf(",");
  if (comma < 0) return statementAmount(raw, ".");
  if (raw.includes(".")) return statementAmount(raw, comma > raw.lastIndexOf(".") ? "," : ".");
  return /,\d{3}$/.test(raw.trim()) ? null : statementAmount(raw, ",");
}

/** camt has one way to write an amount, so a comma is a file that ignores it. */
const camtAmount = (raw: string) => (raw.includes(",") ? null : statementAmount(raw, "."));

/** The day as the bank wrote it, never moved into another timezone. */
function writtenDay(raw: string): string | null {
  const [, year, month, day] = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(raw.trim()) ?? [];
  return year ? validDay(year, month!, day!) : null;
}

const negated = (amount: string) => (amount.startsWith("-") ? amount.slice(1) : `-${amount}`);
const unsigned = (amount: string) => amount.replace(/^-/, "");

const PAYEE_LIMIT = 160;
const DESCRIPTION_LIMIT = 240;

function wordsOf(line: ReadLine, transfer: boolean) {
  const memo = line.memo?.trim();
  const check = /^0*[1-9]\d*$/.test(line.number ?? "") ? `Check ${line.number}` : undefined;
  const said = line.payee?.trim() || memo || (transfer ? "Transfer" : (check ?? ""));
  const payee = said.slice(0, PAYEE_LIMIT).trim();
  const rest = memo && memo !== said ? memo : undefined;
  const notes = [
    line.through ? `Through ${line.through}` : undefined,
    check === said ? undefined : check,
    said.length > PAYEE_LIMIT ? said : undefined,
    rest && rest.length > DESCRIPTION_LIMIT ? rest : undefined,
  ].filter(Boolean);
  return {
    payee,
    description: rest && rest.length <= DESCRIPTION_LIMIT ? rest : undefined,
    notes: notes.length ? notes.join("\n") : undefined,
  };
}

/** Every field with something in it, so a kept row shows no blanks. */
const kept = (row: StatementRow): StatementRow =>
  Object.fromEntries(Object.entries(row).filter(([, value]) => value));

/** Whether a row moves money between two accounts, one of which it may not name. */
export const isTransferRow = (row: StatementRow) => Boolean(row.other_account || row.other_amount);

/** The accounts a row names: one, or the one a transfer left and the one it reached. */
export const accountsNamed = (row: StatementRow): { name: string; currency: string | null }[] => {
  const own = { name: row.account ?? "", currency: row.currency ?? null };
  if (!isTransferRow(row)) return [own];
  return [own, { name: row.other_account ?? "", currency: row.other_currency ?? null }];
};

/** What a file a row was read from says about its rows as a whole. */
export type RowSource = { format: StatementFormat; own: boolean };

/**
 * What makes a line the same one in a later file of the same account's.
 *
 * The bank's reference, the day and the amount together, because some banks
 * number each day's lines from one again. Where there is no reference, the words
 * instead. In a file of ours the reference is the entry's own id, which is
 * enough, and an entry edited since is still that entry.
 */
function lineKey(
  row: StatementRow,
  { own }: RowSource,
  [account, reference, amount]: (string | undefined)[],
  words = false,
) {
  const place = normalizeHumanName(account ?? "");
  if (reference && own) return JSON.stringify([place, reference]);
  return JSON.stringify([
    place,
    reference ?? "",
    row.date,
    amount,
    ...(words && !reference ? [row.payee, row.description] : []),
  ]);
}

/**
 * The lines a stored row stands for: one, or each end of a transfer.
 *
 * QIF gives a transfer no reference and names both its accounts, in the file of
 * either, so there the whole transfer is the line.
 */
export function lineKeys(row: StatementRow, source: RowSource): string[] {
  const near = [row.account, row.bank_reference, row.amount];
  if (!isTransferRow(row)) return [lineKey(row, source, near, true)];
  if (source.format === "qif") {
    const amount = unsigned(row.amount ?? row.other_amount ?? "");
    const ends = [row.account, row.other_account].map((name) => normalizeHumanName(name ?? ""));
    return [JSON.stringify(["transfer", ...ends, row.date, amount])];
  }
  return [near, [row.other_account, row.other_reference, row.other_amount]].flatMap((end) =>
    end[1] || end[2] ? [lineKey(row, source, end)] : [],
  );
}

/** Where to look for a line of one account: as it is, or as one end of a transfer. */
export const lineKeysOf = (row: StatementRow, source: RowSource) => [
  ...lineKeys(row, source),
  ...(isTransferRow(row)
    ? []
    : [lineKey(row, source, [row.account, row.bank_reference, row.amount])]),
];

export function interpretStatement(
  read: ReadStatement,
  format: StatementFormat,
  chosen: { dateFormat?: CsvDateFormat; decimalSeparator?: CsvDecimalSeparator } = {},
): InterpretedStatement {
  const { lines, own } = read;
  const { accounts, shared } = namedApart(read.accounts);
  const present = (values: (string | undefined)[]) =>
    values.filter((value): value is string => Boolean(value));
  const qif = format === "qif";
  const dates = qif ? qifDateReadings(present(lines.map((line) => line.date))) : null;
  const amounts = qif
    ? readings(
        present(
          lines.flatMap((line) => [
            line.amount,
            ...(line.splits ?? []).map(({ amount }) => amount),
          ]),
        ),
        csvDecimalSeparators,
        statementAmount,
      )
    : null;
  const dateFormat = chosen.dateFormat ?? dates?.ways[0] ?? "YMD";
  const separator = chosen.decimalSeparator ?? amounts?.ways[0] ?? ".";
  const dayOf = (raw: string) => (qif ? qifDate(raw, dateFormat) : writtenDay(raw));
  const amountOf = (raw: string) =>
    qif ? statementAmount(raw, separator) : format === "camt053" ? camtAmount(raw) : ofxAmount(raw);

  const classes = new Set(read.classes);
  const categoryOf = (written: string) => {
    const slash = written.lastIndexOf("/");
    const named = slash > 0 && classes.has(written.slice(slash + 1).trim());
    return cleanHumanName(named ? written.slice(0, slash) : written);
  };
  const inFile = new Set(
    accounts.flatMap(({ name }) => (shared.has(name) ? [] : [normalizeHumanName(name)])),
  );
  const rows: InterpretedRow[] = [];
  /** Rows by the account whose statement they are on, which may name another. */
  const halves: Half[] = [];

  for (const line of lines) {
    const place = line.account === null ? null : accounts[line.account]!;
    const problems: StatementProblem[] = [];
    const date = line.date ? dayOf(line.date) : null;
    if (!date) problems.push({ field: "date", message: "Date could not be parsed" });
    const read = line.amount ? amountOf(line.amount) : null;
    // A sign beside a direction is two answers to one question.
    const figure = line.direction && read?.startsWith("-") ? null : read;
    if (!figure) {
      problems.push({
        field: "amount",
        message: line.amount
          ? `The amount "${line.amount}" could not be read as a number.`
          : "Enter an amount",
      });
    } else if (line.direction === "unsaid") {
      problems.push({
        field: "type",
        message: "The file does not say whether this came in or went out.",
      });
    }
    if (line.currency && place?.currency && line.currency !== place.currency) {
      problems.push({
        field: "amount",
        message: `This line is in ${line.currency} and its account is in ${place.currency}. Enter what the account was charged.`,
      });
    }
    const amount = figure && line.direction === "out" ? negated(figure) : figure;
    const written = line.category ?? "";
    const other = line.otherAccount ?? null;
    // QIF says outright that a line is a transfer, and so does a file of ours.
    // Another bank's file names whoever was paid, and that is a transfer only
    // where the file has that account's own half of it.
    const outright = qif || own;
    const elsewhere =
      other !== null && normalizeHumanName(other) !== normalizeHumanName(place?.name ?? "");
    const common: StatementRow = {
      account: place?.name,
      currency: place?.currency || line.currency,
      date: date ?? line.date,
      amount: amount ?? line.amount,
      ...wordsOf(line, elsewhere && outright),
      bank_reference: noReference.test(line.reference ?? "") ? undefined : line.reference,
    };
    const add = ({ row, problems }: InterpretedRow, to: string | null) => {
      const added = { row: kept(row), problems };
      rows.push(added);
      if (to && place) halves.push({ added, from: place.name, to });
    };

    if (line.splits && amount && (qif || addsUp(line.splits, amount, amountOf))) {
      for (const part of splitRows(line, common, amount, amountOf, categoryOf, problems)) {
        add(part, part.row.other_account ?? null);
      }
    } else if (elsewhere && (outright || inFile.has(normalizeHumanName(other)))) {
      add({ row: { ...common, other_account: outright ? other : undefined }, problems }, other);
    } else {
      add(
        { row: { ...common, category: other ? undefined : categoryOf(written) }, problems },
        null,
      );
    }
  }

  const dropped = pairTransfers(halves);
  const openings: InterpretedStatement["openings"] = new Map();
  for (const { name, opening } of accounts) {
    const amount = opening && amountOf(opening.amount);
    if (!amount) continue;
    openings.set(normalizeHumanName(name), { date: dayOf(opening.date), amount });
  }
  return {
    rows: rows.flatMap((row) => (dropped.has(row) ? [] : [sourceFirst(row, own)])),
    openings,
    dateFormats: dates?.ways ?? [],
    decimalSeparators: amounts?.ways ?? [],
    dateExample: dates?.example ?? null,
    amountExample: amounts?.example ?? null,
  };
}

/**
 * The accounts under names that tell them apart. A bank may keep several
 * currencies under one number, and a name here lands in one account.
 */
function namedApart(accounts: ReadStatement["accounts"]) {
  const currencies = new Map<string, Set<string>>();
  for (const { name, currency } of accounts) {
    if (!name || !currency) continue;
    const known = currencies.get(name) ?? new Set();
    currencies.set(name, known.add(currency));
  }
  const shared = new Set<string>();
  const named = accounts.map((account) => {
    if ((currencies.get(account.name)?.size ?? 0) < 2 || !account.currency) return account;
    const name = `${account.name} ${account.currency}`;
    shared.add(name);
    return { ...account, name };
  });
  return { accounts: named, shared };
}

/**
 * Whether a line a bank booked as one may be shown as its parts. A bank may
 * leave out a charge, and the line is what moved.
 */
function addsUp(
  splits: readonly ReadSplit[],
  total: string,
  amountOf: (raw: string) => string | null,
) {
  if (splits.length > MAX_TRANSACTION_LEGS) return false;
  const amounts = splits.map(({ amount }) => amountOf(amount));
  if (amounts.some((amount) => !amount || amount.startsWith("-") !== total.startsWith("-"))) {
    return false;
  }
  return amounts.reduce((sum, amount) => sum.plus(amount!), new Decimal(0)).equals(total);
}

/**
 * How a QIF's dates may be read. Two digits first are a year only where the
 * file reads better that way, because nearly every program that writes two
 * digits writes the year last.
 */
function qifDateReadings(values: readonly string[]) {
  const all = readings(values, csvDateFormats, qifDate);
  const [year, ...others] = all.ways;
  return year === "YMD" && others.length ? readings(values, others, qifDate) : all;
}

/**
 * A QIF split as the entries it is made of.
 *
 * Quicken puts a paycheck in one record: the salary, the tax taken from it and
 * what went to savings, adding up to what reached the bank. Here an entry's
 * parts all run one way and a transfer is an entry of its own, so the record
 * becomes one entry for the parts that came in, one for those that went out and
 * one for each transfer. The account moves by the same total.
 */
function splitRows(
  line: ReadLine,
  common: StatementRow,
  total: string,
  amountOf: (raw: string) => string | null,
  categoryOf: (written: string) => string,
  problems: StatementProblem[],
): InterpretedRow[] {
  const parts = line.splits!.map(({ category, memo, amount, otherAccount }) => ({
    other: otherAccount ?? null,
    category: categoryOf(category),
    note: memo,
    amount: amount ? amountOf(amount) : null,
  }));
  const whole = (message: string): InterpretedRow[] => [
    { row: common, problems: [...problems, { field: "legs", message }] },
  ];
  if (parts.some((part) => part.amount === null)) {
    return whole("One part of this split has an amount that could not be read.");
  }
  const read = parts.flatMap(({ amount, ...part }) =>
    new Decimal(amount!).isZero() ? [] : [{ ...part, amount: amount! }],
  );
  const sumOf = (some: readonly { amount: string }[]) =>
    some.reduce((sum, part) => sum.plus(part.amount), new Decimal(0));
  if (!sumOf(read).equals(total)) {
    return whole(
      `The parts of this split add up to ${sumOf(read).toFixed()}, and the line says ${total}.`,
    );
  }
  const entries: InterpretedRow[] = [];
  for (const out of [false, true]) {
    const group = read.filter((part) => !part.other && part.amount.startsWith("-") === out);
    const [first] = group;
    if (!first) continue;
    const row = { ...common, amount: sumOf(group).toFixed() };
    if (group.length === 1) {
      row.category = first.category;
      row.description = first.note.slice(0, DESCRIPTION_LIMIT) || common.description;
    } else {
      row.split = JSON.stringify(
        group.map(({ category, amount, note }) => ({ category, amount, note })),
      );
    }
    const message = `This split has ${group.length} parts, and one here holds at most ${MAX_TRANSACTION_LEGS}.`;
    entries.push({
      row,
      problems:
        group.length > MAX_TRANSACTION_LEGS ? [...problems, { field: "legs", message }] : problems,
    });
  }
  for (const part of read) {
    if (!part.other) continue;
    const row = {
      ...common,
      amount: part.amount,
      description: part.note.slice(0, DESCRIPTION_LIMIT) || common.description,
      other_account: part.other,
    };
    entries.push({ row, problems });
  }
  return entries;
}

/** A row with the account whose statement it is on and the one at the other end. */
type Half = { added: InterpretedRow; from: string; to: string };

/**
 * Join the halves of transfers that both accounts in the file have.
 *
 * Each half names the other's account on the same day with the money going the
 * other way. Where several do, the same reference settles it, then the same
 * amount, and a pair in two currencies is joined only when it is the one pair
 * left. The half the money left takes the other in, which is then dropped.
 */
function pairTransfers(halves: readonly Half[]) {
  const dropped = new Set<InterpretedRow>();
  const groups = new Map<string, { out: Half[]; into: Half[] }>();
  for (const half of halves) {
    const { row, problems } = half.added;
    if (problems.length || !row.amount || !row.date) continue;
    const out = row.amount.startsWith("-");
    const ends = [half.from, half.to].map(normalizeHumanName);
    const key = JSON.stringify([row.date, ...(out ? ends : ends.reverse())]);
    const group = groups.get(key) ?? { out: [], into: [] };
    groups.set(key, group);
    (out ? group.out : group.into).push(half);
  }
  const join = (out: Half, into: Half) => {
    const { row } = out.added;
    const arrived = into.added.row;
    out.added.halves = [
      { row, problems: [] },
      { row: arrived, problems: [] },
    ];
    out.added.row = kept({
      ...row,
      description: row.description ?? arrived.description,
      notes: row.notes ?? arrived.notes,
      other_account: out.to,
      other_currency: arrived.currency,
      other_amount: arrived.amount,
      other_reference: arrived.bank_reference,
    });
    dropped.add(into.added);
  };
  for (const { out, into } of groups.values()) {
    let unpaired = out;
    const left = new Set(into);
    for (const keyOf of [
      (row: StatementRow) => row.bank_reference,
      (row: StatementRow) => new Decimal(unsigned(row.amount!)).toFixed(),
    ]) {
      const waiting = new Map<string, Half[]>();
      for (const half of left) {
        const key = keyOf(half.added.row);
        if (key === undefined) continue;
        const same = waiting.get(key);
        if (same) same.push(half);
        else waiting.set(key, [half]);
      }
      for (const same of waiting.values()) same.reverse();
      unpaired = unpaired.filter((half) => {
        const match = waiting.get(keyOf(half.added.row) ?? "")?.pop();
        if (!match) return true;
        join(half, match);
        left.delete(match);
        return false;
      });
    }
    const [last] = left;
    if (unpaired.length === 1 && left.size === 1) join(unpaired[0]!, last!);
  }
  return dropped;
}

/**
 * A transfer read from the account the money reached, turned to run from the
 * one it left, so every transfer reads one way. How much left is not known then
 * and is left out, for whoever knows both currencies to fill in.
 */
function sourceFirst(read: InterpretedRow, own: boolean): InterpretedRow {
  const { row, problems } = read;
  if (!row.other_account || row.other_amount) return read;
  // A file of ours gives both lines of a transfer the entry's one id.
  const both = own ? row.bank_reference : undefined;
  if (!row.amount || row.amount.startsWith("-") || problems.length) {
    return { row: kept({ ...row, other_reference: both }), problems };
  }
  const { account, currency, amount, other_account, bank_reference, ...rest } = row;
  return {
    row: kept({
      ...rest,
      account: other_account,
      bank_reference: both,
      other_account: account,
      other_currency: currency,
      other_amount: amount,
      other_reference: bank_reference,
    }),
    problems,
  };
}

import { Decimal } from "decimal.js";
import {
  csvDecimalSeparators,
  type CsvDateFormat,
  type CsvDecimalSeparator,
} from "../shared/csv.js";
import {
  dateReadings,
  fullYear,
  monthNamed,
  readings,
  statementAmount,
  validDay,
} from "../shared/csv-cells.js";
import { MAX_TRANSACTION_LEGS } from "../shared/domain.js";
import { cleanHumanName, cutText, normalizeHumanName } from "../shared/names.js";
import {
  statementParts,
  type StatementFormat,
  type StatementPart,
  type StatementRow,
} from "../shared/statement-file.js";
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

type StatementProblem = { field: string; message: string };
export type InterpretedRow = {
  row: StatementRow;
  problems: StatementProblem[];
  /** The day as the file has it, for while it can still be read two ways. */
  written?: string;
  /** The line each account has of a transfer the file has twice. */
  halves?: [InterpretedRow, InterpretedRow];
};
/**
 * A split that is one entry here if each account a part of it names can hold
 * one, and where the rows are that it is read as otherwise. A transfer the
 * other account's lines have as well is one of those rows, so taking them out
 * takes both halves of it.
 */
type InterpretedSplit = InterpretedRow & { places: number[] };

/** The days an account's lines run over, the days its file says it is for, and the balance it gave. */
export type CoveredAccount = {
  from: string | null;
  through: string | null;
  covers?: { from: string; through: string };
  balance?: { date: string; amount: string };
};

export function coverDay(covered: Map<string, CoveredAccount>, name: string, date: string | null) {
  const key = normalizeHumanName(name);
  const days = covered.get(key) ?? { from: null, through: null };
  if (date) {
    if (!days.from || date < days.from) days.from = date;
    if (!days.through || date > days.through) days.through = date;
  }
  covered.set(key, days);
}

export type InterpretedStatement = {
  rows: InterpretedRow[];
  splits: InterpretedSplit[];
  /** What each account held before its first line, by normalized name. */
  openings: Map<string, { date: string | null; amount: string }>;
  covered: Map<string, CoveredAccount>;
  /** What an OFX says each account is beside its number, by normalized name. */
  kinds: Map<string, string>;
  dateFormats: CsvDateFormat[];
  decimalSeparators: CsvDecimalSeparator[];
  dateExample: string | null;
  amountExample: string | null;
};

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
      const month = monthNamed(String(name));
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
    return validDay(fullYear(first), second, third);
  }
  const year = century(third);
  if (!year) return null;
  return format === "MDY" ? validDay(year, first, second) : validDay(year, second, first);
}

/**
 * OFX allows either mark for a decimal and none for thousands, one amount at a
 * time. A single comma with three digits after it is read by the specification
 * as a decimal and by the banks that ignore it as thousands, so neither.
 */
function ofxAmount(raw: string): string | null {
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

export const negated = (amount: string) =>
  amount.startsWith("-") ? amount.slice(1) : `-${amount}`;
const unsigned = (amount: string) => amount.replace(/^-/, "");

const PAYEE_LIMIT = 160;
const DESCRIPTION_LIMIT = 240;

function wordsOf(line: ReadLine, transfer: boolean, own: boolean) {
  const memo = line.memo?.trim();
  const check = /^0*[1-9]\d*$/.test(line.number ?? "") ? `Check ${line.number}` : undefined;
  const said = line.payee?.trim() || memo || (transfer ? "Transfer" : (check ?? ""));
  const payee = cutText(said, PAYEE_LIMIT).trim();
  // A bank repeats the payee where it has nothing more to say. A file of ours
  // has a description only where somebody wrote one.
  const rest = memo && (memo !== said || (own && line.payee)) ? memo : undefined;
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

/**
 * The accounts a row names: one, or the one a transfer left and the one it
 * reached. A split's own is first, and then the account of each part that names
 * one, in the order of the parts.
 */
export const accountsNamed = (
  row: StatementRow,
): { name: string; currency: string | null; part?: true }[] => {
  const own = { name: row.account ?? "", currency: row.currency ?? null };
  if (!isTransferRow(row)) {
    return [
      own,
      ...statementParts(row).flatMap(({ account }) =>
        account ? [{ name: account, currency: own.currency, part: true as const }] : [],
      ),
    ];
  }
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
 * either, so there the whole transfer is the line. A split that names accounts
 * stands for what it would have been read apart as, because the other account's
 * file has its own line for a part, and this one may be read apart next time.
 */
export function lineKeys(row: StatementRow, source: RowSource): string[] {
  const parts = statementParts(row);
  if (parts.some((part) => part.account)) {
    const { split: _split, ...common } = row;
    return readApart(common, parts).flatMap((each) => lineKeys(each, source));
  }
  const near = [row.account, row.bank_reference, row.amount];
  if (!isTransferRow(row)) return [lineKey(row, source, near, true)];
  if (source.format === "qif") {
    const amount = unsigned(row.amount ?? row.other_amount ?? "");
    const ends = [row.account, row.other_account].map((name) => normalizeHumanName(name ?? ""));
    // One not yet turned to run from the account it left (`sourceFirst`).
    if (!row.other_amount && row.amount && !row.amount.startsWith("-")) ends.reverse();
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
  const { accounts, shared, kinds } = namedApart(read.accounts);
  const present = (values: (string | undefined)[]) =>
    values.filter((value): value is string => Boolean(value));
  const qif = format === "qif";
  const dates = qif ? dateReadings(present(lines.map((line) => line.date)), qifDate) : null;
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
  const covered: InterpretedStatement["covered"] = new Map();
  /** Rows by the account whose statement they are on, which may name another. */
  const halves: Half[] = [];
  const whole: { split: InterpretedRow; apart: InterpretedRow[] }[] = [];

  for (const line of lines) {
    const place = line.account === null ? null : accounts[line.account]!;
    const problems: StatementProblem[] = [];
    const date = line.date ? dayOf(line.date) : null;
    coverDay(covered, place?.name ?? "", date);
    if (!date) {
      problems.push({
        field: "date",
        message: line.date
          ? `The date "${cutText(line.date, 40)}" could not be read. Enter the date yourself.`
          : "The file has no date for this row. Enter one.",
      });
    }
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
        message: `This line is ${figure ? unsigned(figure) : "in"} ${line.currency} and its account is in ${place.currency}. Enter what the account was charged.`,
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
      ...wordsOf(line, elsewhere && outright, own),
      bank_reference: noReference.test(line.reference ?? "") ? undefined : line.reference,
    };
    const add = ({ row, problems }: InterpretedRow, to: string | null) => {
      const added = { row: kept(row), problems, written: line.date };
      rows.push(added);
      if (to && place) halves.push({ added, from: place.name, to });
      return added;
    };

    if (line.splits && amount && (qif || addsUp(line.splits, amount, amountOf))) {
      const { entries, split } = splitRows(line, common, amount, amountOf, categoryOf, problems);
      const apart = entries.map((part) => add(part, part.row.other_account ?? null));
      if (split) {
        whole.push({ split: { row: kept(split), problems, written: line.date }, apart });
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
  const left = rows.filter((row) => !dropped.has(row));
  const places = new Map(left.map((row, place) => [row, place]));
  const openings: InterpretedStatement["openings"] = new Map();
  for (const { name, opening } of accounts) {
    const amount = opening && amountOf(opening.amount);
    if (!amount) continue;
    openings.set(normalizeHumanName(name), { date: dayOf(opening.date), amount });
  }
  for (const { name, closing } of accounts) {
    const [amount, date] = closing ? [amountOf(closing.amount), dayOf(closing.date)] : [];
    // What a file of ours says is what the books said, and no bank's word.
    if (!amount || !date || own) continue;
    coverDay(covered, name, null);
    covered.get(normalizeHumanName(name))!.balance = { date, amount };
  }
  for (const { name, covers } of accounts) {
    const [from, through] = covers ? [dayOf(covers.from), dayOf(covers.through)] : [];
    if (!from || !through || own) continue;
    coverDay(covered, name, null);
    covered.get(normalizeHumanName(name))!.covers = { from, through };
  }
  return {
    rows: left.map((row) => sourceFirst(row, own)),
    splits: whole.flatMap(({ split, apart }) => {
      const found = apart.map((row) => dropped.get(row) ?? row);
      return found.every(arrivedAsItLeft)
        ? [{ ...split, places: found.map((row) => places.get(row)!) }]
        : [];
    }),
    openings,
    covered,
    kinds,
    dateFormats: dates?.ways ?? [],
    decimalSeparators: amounts?.ways ?? [],
    dateExample: dates?.example ?? null,
    amountExample: amounts?.example ?? null,
  };
}

/**
 * The accounts under names that tell them apart, and what each says it is.
 *
 * A name here lands in one account. A bank may keep several currencies under
 * one number, and a credit union numbers a member rather than an account, so
 * that somebody's checking and savings differ by their type alone.
 */
function namedApart(accounts: ReadStatement["accounts"]) {
  const parts = ["currency", "type", "bank"] as const;
  /** Every answer the accounts of one name give to each of those. */
  const told = new Map<string, Set<string>>();
  const answers = (name: string, part: string) => JSON.stringify([name, part]);
  for (const account of accounts) {
    for (const part of parts.filter((each) => account[each])) {
      const key = answers(account.name, part);
      told.set(key, (told.get(key) ?? new Set()).add(account[part]));
    }
  }
  const shared = new Set<string>();
  const kinds: InterpretedStatement["kinds"] = new Map();
  const named = accounts.map((account) => {
    const apart = parts
      .filter((part) => account.name && (told.get(answers(account.name, part))?.size ?? 0) > 1)
      .map((part) => account[part])
      .filter(Boolean);
    const name = [account.name, ...apart].join(" ");
    if (apart.length) shared.add(name);
    const kind = [account.type, account.bank].filter(Boolean).join(" ");
    if (kind) kinds.set(normalizeHumanName(name), kind);
    return { ...account, name };
  });
  return { accounts: named, shared, kinds };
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
 * A QIF split as the entries it is made of, and as one entry where it may be.
 *
 * Quicken puts a paycheck in one record: the salary, the tax taken from it and
 * what went to savings, adding up to what reached the bank. The parts of one
 * entry here that are in categories all run its way, so that record is one entry
 * for the parts that came in, one for those that went out and one for each
 * transfer. The account moves by the same total. A loan payment has nothing
 * running against it, so it can be the one entry the bank's own line is, once
 * somebody has said which account the loan is (`splitsHeldWhole`).
 */
function splitRows(
  line: ReadLine,
  common: StatementRow,
  total: string,
  amountOf: (raw: string) => string | null,
  categoryOf: (written: string) => string,
  problems: StatementProblem[],
): { entries: InterpretedRow[]; split?: StatementRow } {
  const parts = line.splits!.map(({ category, memo, amount, otherAccount }) => ({
    ...(otherAccount ? { account: otherAccount } : { category: categoryOf(category) }),
    amount: amount ? amountOf(amount) : null,
    note: memo,
  }));
  const flagged = (message: string) => ({
    entries: [{ row: common, problems: [...problems, { field: "legs", message }] }],
  });
  if (parts.some((part) => part.amount === null)) {
    return flagged("One part of this split has an amount that could not be read.");
  }
  const read: StatementPart[] = parts.flatMap(({ amount, note, ...filed }) =>
    new Decimal(amount!).isZero() ? [] : [{ ...filed, amount: amount!, note }],
  );
  const sum = sumOf(read);
  if (!sum.equals(total)) {
    return flagged(
      `The parts of this split add up to ${sum.toFixed()}, and the line says ${total}.`,
    );
  }
  const entries = readApart(common, read).map((row) => {
    const { length } = statementParts(row);
    const message = `This split has ${length} parts, and one here holds at most ${MAX_TRANSACTION_LEGS}.`;
    return {
      row,
      problems:
        length > MAX_TRANSACTION_LEGS ? [...problems, { field: "legs", message }] : problems,
    };
  });
  const own = normalizeHumanName(common.account ?? "");
  const mayBeOne =
    !sum.isZero() &&
    read.length > 1 &&
    read.length <= MAX_TRANSACTION_LEGS &&
    read.some(({ account }) => account) &&
    read.every(({ account, amount }) =>
      account ? normalizeHumanName(account) !== own : amount.startsWith("-") === sum.isNegative(),
    );
  return {
    entries,
    ...(mayBeOne ? { split: { ...common, amount: total, split: JSON.stringify(read) } } : {}),
  };
}

const sumOf = (parts: readonly StatementPart[]) =>
  parts.reduce((sum, part) => sum.plus(part.amount), new Decimal(0));

/** The rows of a split's parts where it is not one entry: one each way, and one for each transfer. */
function readApart(common: StatementRow, parts: readonly StatementPart[]): StatementRow[] {
  const noted = ({ note }: StatementPart) => cutText(note, DESCRIPTION_LIMIT) || common.description;
  const filed = [false, true].flatMap((out): StatementRow[] => {
    const group = parts.filter((part) => !part.account && part.amount.startsWith("-") === out);
    const [first] = group;
    if (!first) return [];
    const row = { ...common, amount: sumOf(group).toFixed() };
    return group.length === 1
      ? [{ ...row, category: first.category, description: noted(first) }]
      : [{ ...row, split: JSON.stringify(group) }];
  });
  const moved = parts.flatMap((part): StatementRow[] =>
    part.account
      ? [{ ...common, amount: part.amount, description: noted(part), other_account: part.account }]
      : [],
  );
  return [...filed, ...moved];
}

/** Whether a transfer moved one amount, so that a part of a split can say all of it. */
const arrivedAsItLeft = ({ row: { amount, other_amount: other } }: InterpretedRow) =>
  !amount || !other || new Decimal(amount).abs().equals(new Decimal(other).abs());

/** A row with the account whose statement it is on and the one at the other end. */
type Half = { added: InterpretedRow; from: string; to: string };

/**
 * Join the halves of transfers that both accounts in the file have.
 *
 * Each half names the other's account on the same day with the money going the
 * other way. Where several do, the same reference settles it, then the same
 * amount, and a pair in two currencies is joined only when it is the one pair
 * left. The half the money left takes the other in, which is then dropped, and
 * the answer says which took each.
 */
function pairTransfers(halves: readonly Half[]) {
  const dropped = new Map<InterpretedRow, InterpretedRow>();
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
    dropped.set(into.added, out.added);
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

import { parentPort, workerData } from "node:worker_threads";
import type { CounterKind } from "../shared/domain.js";
import type {
  StatementFormat,
  StatementLeftOut,
  StatementLeftOutKind,
} from "../shared/statement-file.js";

/**
 * Finds the lines in a statement file, in place for a small one and as a worker
 * for a large one (`statement-parse.ts`).
 *
 * It finds and does not judge: every value leaves here as the file wrote it,
 * and `statement-rows.ts` says what it means. Like `csv-worker.ts` it imports
 * nothing of this project's but types, which are gone by the time Node runs it.
 */
export const STATEMENT_WORKER = new URL(import.meta.url);

/** Who a file of ours says wrote it: an OFX's institution, a camt's id scheme. */
export const STATEMENT_PRODUCER = "Simple Balance";

/** What a bank writes in place of a reference it has none for. */
export const noReference = /^(?:NONREF|NOTPROVIDED|NOT ?PROVIDED|0+|undefined\b.*)$/i;

/**
 * An account's or a category's name as QIF can write it, whose own marks these
 * are: brackets for an account, a slash for a class. A file of ours puts the
 * name itself in the list's description, which is where it is read back from.
 */
export const qifName = (name: string) =>
  name.replaceAll("[", "(").replaceAll("]", ")").replace(/[/|]/g, "-");

/**
 * What a file of ours says that OFX has no room for: an account's name, a payee
 * longer than either may be, and what the account held before its first line.
 * A tag with a dot in it is its writer's own, and every reader skips it.
 */
export const OWN_TAGS = {
  account: "SMPL.ACCTNAME",
  payee: "SMPL.PAYEE",
  opening: "SMPL.OPENBAL",
  openingDate: "SMPL.OPENDATE",
} as const;

export type StatementReading = { text: string; format: StatementFormat; maxLines: number };

type ReadAccount = {
  name: string;
  currency: string;
  /** What else an OFX tells one account from another by: its type, then its bank. */
  type: string;
  bank: string;
  /** What it held before its first line, where the file says so outright. */
  opening: { date: string; amount: string } | null;
  /** What it held at the end, on the day the file gives for it. */
  closing: { date: string; amount: string } | null;
  /** The days the file says it is for, as eight digits each. */
  covers: { from: string; through: string } | null;
};

export type ReadSplit = { category: string; memo: string; amount: string; otherAccount?: string };

/** One line of a statement, each field as the file has it, blank left out. */
export type ReadLine = {
  /** Its place in `accounts`, or null where the file names none. */
  account: number | null;
  date?: string;
  /** Signed, unless `direction` says which way it went. */
  amount?: string;
  direction?: "in" | "out" | "unsaid";
  currency?: string;
  payee?: string;
  memo?: string;
  number?: string;
  reference?: string;
  category?: string;
  otherAccount?: string;
  /** Who took the payment for whoever it was made to. */
  through?: string;
  splits?: ReadSplit[];
};

export type ReadStatement = {
  accounts: ReadAccount[];
  /** Whether this product wrote it, which settles what its lines may mean. */
  own: boolean;
  /** Every line in the file, counted even where `lines` was left empty. */
  lineCount: number;
  /** Empty when the file holds more than was asked for. */
  lines: ReadLine[];
  leftOut: StatementLeftOut[];
  endsEarly: boolean;
  /** A QIF's own lists: which way each category runs, and the names of classes. */
  categories: { name: string; kind: CounterKind }[];
  classes: string[];
};

const digitsOf = (date: string) => /^(\d{4})-?(\d{2})-?(\d{2})/.exec(date)?.slice(1).join("");

/** What some banks write for "from the beginning", which says nothing of when that was. */
const NO_START = "19700101";

/** What a file's splits may average before it is too large to read. */
const PARTS_PER_LINE = 5;

/** Collects what a reader finds, keeping no more lines than can be used. */
class Findings {
  readonly accounts: ReadAccount[] = [];
  readonly lines: ReadLine[] = [];
  readonly leftOut: ReadStatement["leftOut"] = [];
  readonly categories: ReadStatement["categories"] = [];
  readonly classes: string[] = [];
  lineCount = 0;
  own = false;
  endsEarly = false;
  /** Parts of splits, which one line may have any number of. */
  partCount = 0;
  private readonly byName = new Map<string, number>();
  private readonly byKind = new Map<string, ReadStatement["leftOut"][number]>();
  readonly maxLines: number;

  constructor(maxLines: number) {
    this.maxLines = maxLines;
  }

  /** One place per account, however many statements the file has of it. */
  account(name: string, currency = "", type = "", bank = ""): number {
    const key = JSON.stringify([name, currency, type, bank]);
    const known = this.byName.get(key);
    if (known !== undefined) return known;
    this.accounts.push({ name, currency, type, bank, opening: null, closing: null, covers: null });
    this.byName.set(key, this.accounts.length - 1);
    return this.accounts.length - 1;
  }

  /**
   * The latest balance a file gives an account, since one may hold a statement
   * for each day. A day written any other way than these formats write one is no
   * day to go by.
   */
  closing(place: number, said: { date: string; amount: string }) {
    const day = digitsOf(said.date);
    if (!day || !said.amount) return;
    const account = this.accounts[place]!;
    if (!account.closing || day >= digitsOf(account.closing.date)!) account.closing = said;
  }

  /** A file with a statement for each day of a month covers the month. */
  covers(place: number, said: { from: string; through: string }) {
    const [from, through] = [digitsOf(said.from), digitsOf(said.through)];
    if (!from || !through || from > through || from <= NO_START) return;
    const account = this.accounts[place]!;
    const { covers } = account;
    account.covers = {
      from: covers && covers.from < from ? covers.from : from,
      through: covers && covers.through > through ? covers.through : through,
    };
  }

  line(line: ReadLine) {
    this.lineCount += 1;
    this.partCount += line.splits?.length ?? 0;
    if (!this.tooMany()) this.lines.push(line);
  }

  leave(kind: StatementLeftOutKind, account: string | null, count = 1) {
    const key = JSON.stringify([kind, account]);
    const known = this.byKind.get(key) ?? { kind, account, count: 0 };
    if (!this.byKind.has(key)) this.leftOut.push(known);
    this.byKind.set(key, known);
    known.count += count;
  }

  private tooMany() {
    return this.lineCount > this.maxLines || this.partCount > this.maxLines * PARTS_PER_LINE;
  }

  done(): ReadStatement {
    const { accounts, own, lineCount, leftOut, endsEarly, categories, classes } = this;
    return {
      accounts,
      own,
      lineCount,
      leftOut,
      endsEarly,
      categories,
      classes,
      lines: this.tooMany() ? [] : this.lines,
    };
  }
}

const joined = (left: string | undefined, right: string) => (left ? `${left} ${right}` : right);

// ---------------------------------------------------------------------------
// QIF: a letter, then its value, one to a line, and a caret after each record.
// ---------------------------------------------------------------------------

function* linesOf(written: string) {
  // An old Mac ends a line with a return alone.
  const text = written.includes("\n") ? written : written.replaceAll("\r", "\n");
  for (let at = 0; at < text.length;) {
    const end = text.indexOf("\n", at);
    const line = text.slice(at, end < 0 ? text.length : end);
    yield line.replace(/^\uFEFF/, "").trimEnd();
    at = end < 0 ? text.length : end + 1;
  }
}

type QifSection = "lines" | "accounts" | "investment" | "categories" | "classes" | "other";

const qifSections: Readonly<Record<string, QifSection>> = {
  bank: "lines",
  cash: "lines",
  ccard: "lines",
  "oth a": "lines",
  "oth l": "lines",
  invst: "investment",
  port: "investment",
  cat: "categories",
  class: "classes",
};

function readQif(text: string, found: Findings) {
  let section: QifSection = "lines";
  let account: string | null = null;
  let record: ReadLine | null = null;
  /** An entry of one of the file's lists: an account, a category or a class. */
  let listed = { name: "", kind: "", description: "" };
  let started = false;
  let first = true;
  /** The names a file of ours had to write another way, by how it wrote them. */
  const accountNames = new Map<string, string>();
  const categoryNames = new Map<string, string>();

  /** `[Savings]` on a category's line is the account at the other end. */
  const placed = (written: string): { category?: string; otherAccount?: string } => {
    const name = /^\[([^\]]+)\]/.exec(written)?.[1]?.trim();
    return name
      ? { otherAccount: accountNames.get(name) ?? name }
      : { category: categoryNames.get(written) ?? written };
  };

  const finishLine = (record: ReadLine) => {
    // A file that lists no accounts may still say whose it is, as Money and
    // Quicken both do: its first record is an opening balance moved from the
    // account to itself.
    const itself = record.otherAccount;
    if (first && account === null && itself && /^opening balance$/i.test(record.payee ?? "")) {
      account = itself;
    }
    first = false;
    const place = account === null ? null : found.accounts[found.account(account)]!;
    if (place && !place.opening && itself === account && !record.splits && record.amount) {
      place.opening = { date: record.date ?? "", amount: record.amount };
    } else {
      found.line({ ...record, account: account === null ? null : found.account(account) });
    }
  };

  const finish = () => {
    const { description, kind } = listed;
    let { name } = listed;
    if (description && description !== name && qifName(description) === name) {
      (section === "accounts" ? accountNames : categoryNames).set(name, description);
      name = description;
    }
    if (section === "accounts" && name) account = name;
    else if (section === "categories" && name && kind && found.categories.length < found.maxLines) {
      found.categories.push({ name, kind: kind === "I" ? "income" : "expense" });
    } else if (section === "classes" && name && found.classes.length < found.maxLines) {
      found.classes.push(name);
    } else if (section === "investment" && started) found.leave("investment", account);
    else if (section === "lines" && record && (record.date || record.amount)) finishLine(record);
    listed = { name: "", kind: "", description: "" };
    record = null;
    started = false;
  };

  for (const line of linesOf(text)) {
    if (!line) continue;
    if (line.startsWith("!")) {
      finish();
      const [header, type = ""] = line.slice(1).toLowerCase().split(":", 2);
      if (header === "account") section = "accounts";
      else if (header === "type") {
        section = qifSections[type.trim().replace(/\s+/g, " ")] ?? "other";
        first = true;
      }
      continue;
    }
    if (line.startsWith("^")) {
      finish();
      continue;
    }
    started = true;
    const code = line[0]!;
    const value = line.slice(1).trim();
    if (section !== "lines") {
      if (code === "N") listed.name = value;
      else if (code === "D") listed.description = value;
      else if (code === "I" || code === "E") listed.kind = code;
      continue;
    }
    // A part of a split may be filed nowhere, and is a part all the same.
    if (!value && code !== "S") continue;
    record ??= { account: null };
    const split: ReadSplit | undefined = record.splits?.at(-1);
    if (code === "D") record.date = value;
    else if (code === "T") record.amount = value;
    else if (code === "U") record.amount ??= value;
    else if (code === "P") record.payee = value;
    else if (code === "M") record.memo = joined(record.memo, value);
    else if (code === "N") record.number = value;
    else if (code === "L") Object.assign(record, placed(value));
    else if (code === "S") {
      (record.splits ??= []).push({ category: "", memo: "", amount: "", ...placed(value) });
    } else if (code === "E" && split) split.memo = joined(split.memo, value);
    else if (code === "$" && split) split.amount = value;
  }
  finish();
}

// ---------------------------------------------------------------------------
// OFX and camt: tags. One walker for SGML and XML, which expands nothing.
// ---------------------------------------------------------------------------

const entities: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/**
 * The five entities XML defines, the one HTML adds that banks write, and
 * numbered characters. Anything else is left as it is written, because an
 * unescaped ampersand is common in OFX and a document may not define its own.
 */
const decodeEntities = (value: string) =>
  value.includes("&")
    ? value.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w{2,4}));/gi, (whole, dec, hex, name) => {
        if (name) return entities[String(name).toLowerCase()] ?? whole;
        const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
        // Half of a character is none, and PostgreSQL stores no such thing.
        const written = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
        return written ? String.fromCodePoint(code) : whole;
      })
    : value;

type Markup = {
  open: (name: string, attributes: string) => void;
  text: (value: string) => void;
  close: (name: string) => void;
};

/**
 * Answers whether the text stops before its document does. By its outermost tag
 * alone, because banks leave lists open in files that are whole, and only where
 * some tag closes: a file that closes none of them says nothing by it.
 */
function walkMarkup(text: string, on: Markup): boolean {
  let outermost = "";
  let open = false;
  let closes = false;
  const close = (name: string) => {
    closes = true;
    if (name.toUpperCase() === outermost) open = false;
    on.close(name);
  };
  for (let at = 0; at < text.length;) {
    const tag = text.indexOf("<", at);
    if (tag < 0) {
      on.text(text.slice(at));
      break;
    }
    if (tag > at) on.text(decodeEntities(text.slice(at, tag)));
    const [ends, skip] = text.startsWith("<!--", tag)
      ? ["-->", true]
      : text.startsWith("<![CDATA[", tag)
        ? ["]]>", false]
        : text.startsWith("<?", tag)
          ? ["?>", true]
          : [">", text.startsWith("<!", tag)];
    const end = text.indexOf(ends as string, tag);
    if (end < 0) break;
    at = end + (ends as string).length;
    if (skip) continue;
    if (ends === "]]>") on.text(text.slice(tag + 9, end));
    else if (text[tag + 1] === "/") close(text.slice(tag + 2, end).trim());
    else {
      const inside = text.slice(tag + 1, end);
      const [name] = /^[^\s/]*/.exec(inside)!;
      outermost ||= name.toUpperCase();
      open ||= name.toUpperCase() === outermost;
      on.open(name, inside.slice(name.length));
      if (inside.endsWith("/")) close(name);
    }
  }
  return open && closes;
}

/**
 * OFX, in either of its forms. In the older one a value has no closing tag, so
 * a value ends at the next tag whatever that is, which reads the newer one too.
 */
function readOfx(text: string, found: Findings) {
  const noAccount = { id: "", type: "", bank: "" };
  let currency = "";
  let account = { ...noAccount };
  let accountFrom = false;
  let statement = false;
  let investment = false;
  let opening = { date: "", amount: "" };
  // What is booked, and never what is available: a bank takes holds off that
  // one and may add an overdraft to it.
  let closing = { date: "", amount: "" };
  let covers = { from: "", through: "" };
  let ledger = false;
  let line: ReadLine | null = null;
  let inside = "";
  let leaf = "";
  let value = "";

  // The number, then the name it was cut from where ours was too long for one.
  const isAccount = (name: string) => name === "ACCTID" || name === OWN_TAGS.account;
  const place = () => found.account(account.id, currency, account.type, account.bank);
  const field = (name: string, content: string) => {
    if (name === "ORG" && content === STATEMENT_PRODUCER) found.own = true;
    else if (name === "CURDEF") currency = content.toUpperCase();
    else if (accountFrom && isAccount(name)) account.id = content;
    else if (accountFrom && name === "ACCTTYPE") account.type = content.toUpperCase();
    else if (accountFrom && name === "BANKID") account.bank = content;
    else if (name === OWN_TAGS.openingDate) opening.date = content;
    else if (name === OWN_TAGS.opening) opening.amount = content;
    else if (ledger && name === "BALAMT") closing.amount = content;
    else if (ledger && name === "DTASOF") closing.date = content;
    else if (name === "DTSTART") covers.from = content;
    else if (name === "DTEND") covers.through = content;
    if (!line) return;
    if (isAccount(name) && (inside === "BANKACCTTO" || inside === "CCACCTTO")) {
      line.otherAccount = content;
    } else if (name === "CURSYM" && inside === "CURRENCY") line.currency = content.toUpperCase();
    else if (name === "DTPOSTED") line.date = content;
    else if (name === "TRNAMT") line.amount = content;
    else if (name === "FITID") line.reference = content;
    else if (name === "CHECKNUM") line.number = content;
    else if (name === "NAME") line.payee ??= content;
    else if (name === "EXTDNAME" || name === OWN_TAGS.payee) line.payee = content;
    else if (name === "MEMO") line.memo = joined(line.memo, content);
  };
  const settle = () => {
    const content = value.replace(/\s+/g, " ").trim();
    if (leaf && content) field(leaf, content);
    leaf = "";
    value = "";
  };
  const finish = () => {
    if (!line) return;
    // Where a payee of ours was cut, its memo starts with the whole of it.
    const { payee, memo } = line;
    if (found.own && payee && payee.length > 32 && memo?.startsWith(payee)) {
      line.memo = memo.slice(payee.length).replace(/^: /, "") || undefined;
    }
    if (investment) found.leave("investment", account.id || null);
    else found.line({ ...line, account: place() });
    line = null;
    inside = "";
  };

  found.endsEarly = walkMarkup(text, {
    text: (part) => {
      if (leaf) value += part;
    },
    open: (raw) => {
      settle();
      const name = raw.toUpperCase();
      leaf = name;
      if (name === "STMTTRN" || name === "STMTTRNP") {
        finish();
        if (name === "STMTTRNP") found.leave("pending", account.id || null);
        else line = { account: null };
      } else if (name === "STMTRS" || name === "CCSTMTRS" || name === "INVSTMTRS") {
        finish();
        statement = true;
        investment = name === "INVSTMTRS";
        account = { ...noAccount };
        currency = "";
        opening = { date: "", amount: "" };
        closing = { date: "", amount: "" };
        covers = { from: "", through: "" };
      } else if (/^(?:BANK|CC|INV)ACCTFROM$/.test(name)) accountFrom = true;
      else if (name === "LEDGERBAL" || name === "AVAILBAL") ledger = name === "LEDGERBAL";
      else if (/^(?:BANKACCTTO|CCACCTTO|CURRENCY|ORIGCURRENCY|PAYEE)$/.test(name)) inside = name;
      // A buy, a sale or a dividend, each named for what it is.
      else if (investment && name === "INVTRAN") found.leave("investment", account.id || null);
    },
    close: (raw) => {
      settle();
      const name = raw.toUpperCase();
      if (name === "STMTTRN") finish();
      else if (/^(?:BANK|CC|INV)ACCTFROM$/.test(name)) {
        accountFrom = false;
        // Named even where it has no lines, so an empty statement still says
        // whose it was.
        if (!statement) return;
        if (!investment) place();
        else found.leave("investment", account.id || null, 0);
      } else if (name === inside) inside = "";
      else if (name === "LEDGERBAL") ledger = false;
      else if (/^(?:CC|INV)?STMTRS$/.test(name)) {
        if (opening.amount && !investment) {
          found.accounts[place()]!.opening ??= opening;
        }
        if (closing.amount && !investment) found.closing(place(), closing);
        if (!investment) found.covers(place(), covers);
        statement = investment = false;
      }
    },
  });
  finish();
}

/** The local name of a tag, whatever prefix its document gave the namespace. */
const localName = (name: string) => name.slice(name.indexOf(":") + 1);

/** Below an entry nothing worth reading is nested deeper than this. */
const CAMT_DEPTH = 12;

type Fields = Map<string, string>;

const pick = (from: Fields | undefined, ...paths: string[]) => {
  for (const path of paths) {
    const content = from?.get(path);
    if (content) return content;
  }
  return undefined;
};

/** An account number as it compares: banks space an IBAN and vary its case. */
const accountNumber = (written: string | undefined) => {
  const compact = written?.replaceAll(" ", "").toUpperCase();
  return compact && /^[A-Z]{2}\d{2}[A-Z\d]{10,30}$/.test(compact) ? compact : written;
};

const sameName = (left: string | undefined, right: string) =>
  Boolean(left && right) && left!.toLowerCase() === right.toLowerCase();

function readCamt(text: string, found: Findings) {
  const stack: string[] = [];
  let entryDepth = 0;
  let detailDepth = 0;
  let entry: Fields = new Map();
  let itemized: Fields[] = [];
  let proprietary = "";
  const noAccount = { iban: "", other: "", currency: "", owner: "" };
  let account = { ...noAccount };
  let closing: { place: number; date: string; amount: string } | null = null;
  let about: number | null = null;
  let covers = { from: "", through: "" };
  // A statement cut into pages ends each with a balance, and only the last
  // one's is the statement's. Each gives the days of the whole of it, and has
  // the lines of a part.
  let morePages = false;
  let lastPage = true;
  let laterMessage = false;
  let laterPage = false;
  let balance: {
    code: string;
    part: string;
    amount: string;
    currency: string;
    way: string;
    date: string;
  } | null = null;
  let value = "";

  const under = (from: number) => stack.slice(from, from + CAMT_DEPTH).join("/");
  const accountName = () => account.iban || account.other;
  const here = () =>
    detailDepth
      ? { fields: itemized.at(-1)!, path: under(detailDepth) }
      : { fields: entry, path: under(entryDepth) };

  const leaf = () => {
    const content = value.replace(/\s+/g, " ").trim();
    value = "";
    if (!content || stack.length > entryDepth + CAMT_DEPTH) return;
    if (entryDepth) {
      const { fields, path } = here();
      const known = fields.get(path);
      if (path === "Refs/Prtry/Tp") proprietary = content;
      // Where German savings banks keep the id that `AcctSvcrRef` is meant for.
      else if (path === "Refs/Prtry/Ref" && proprietary === "FI-UMSATZ-ID") {
        fields.set(proprietary, content);
      }
      // Free text comes in lines of its own; of anything else the first wins.
      if (known === undefined) fields.set(path, content);
      else if (path === "RmtInf/Ustrd") fields.set(path, `${known} ${content}`);
      return;
    }
    const at = stack.findIndex((name) => name === "Stmt" || name === "Rpt");
    const unfinished = /^(?:false|0)$/.test(content);
    if (at < 0) {
      const said = under(stack.length - 2);
      if (said === "MsgPgntn/LastPgInd") morePages = unfinished;
      else if (said === "MsgPgntn/PgNb") laterMessage = Number(content) > 1;
      return;
    }
    const path = under(at + 1);
    if (path === "Acct/Id/IBAN") account.iban = accountNumber(content)!;
    else if (path === "Acct/Id/Othr/Id") account.other = accountNumber(content)!;
    else if (path === "Acct/Id/Othr/SchmeNm/Prtry") found.own ||= content === STATEMENT_PRODUCER;
    else if (path === "Acct/Nm" && found.own) account.other = content;
    else if (path === "Acct/Ccy") account.currency = content.toUpperCase();
    else if (path === "Acct/Ownr/Nm") account.owner = content;
    else if (path === "StmtPgntn/LastPgInd") lastPage = !unfinished;
    else if (path === "StmtPgntn/PgNb") laterPage = Number(content) > 1;
    else if (path === "FrToDt/FrDtTm") covers.from = content;
    else if (path === "FrToDt/ToDtTm") covers.through = content;
    else if (balance) {
      if (path === "Bal/Tp/CdOrPrtry/Cd") balance.code = content;
      else if (path === "Bal/Tp/SubTp/Cd") balance.part = content;
      else if (path === "Bal/Amt") balance.amount = content;
      else if (path === "Bal/CdtDbtInd") balance.way = content;
      else if (path === "Bal/Dt/Dt" || path === "Bal/Dt/DtTm") balance.date = content;
    }
  };

  /**
   * Whoever is at the other end: the creditor of money out, the debtor of money
   * in. A payment sent back keeps the two it was first made with, so there it is
   * the other way round, and some banks turn them anyway. So never the side that
   * is this account's own.
   */
  const partyOf = (detail: Fields | undefined, out: boolean) => {
    const sides = out ? ["Cdtr", "Dbtr"] : ["Dbtr", "Cdtr"];
    const returned =
      pick(entry, "RvslInd") === "true" ||
      [...(detail?.keys() ?? [])].some((path) => path.startsWith("RtrInf/"));
    if (returned) sides.reverse();
    const parties = sides
      .map((side) => {
        const named = (role: string) =>
          pick(detail, `RltdPties/${role}/Nm`, `RltdPties/${role}/Pty/Nm`);
        const direct = named(side);
        const name = named(`Ultmt${side}`) ?? direct;
        const number = accountNumber(
          pick(
            detail,
            ...(found.own ? [`RltdPties/${side}Acct/Nm`] : []),
            `RltdPties/${side}Acct/Id/IBAN`,
            `RltdPties/${side}Acct/Id/Othr/Id`,
          ),
        );
        return { name, number, through: direct === name ? undefined : direct };
      })
      .filter(
        ({ name, number }) =>
          (name || number) &&
          number !== accountName() &&
          (number || !sameName(name, account.owner)),
      );
    return parties.find(({ name }) => name && !sameName(name, account.owner)) ?? parties[0];
  };
  const textOf = (detail: Fields | undefined) =>
    pick(
      detail,
      "RmtInf/Ustrd",
      "RmtInf/Strd/AddtlRmtInf",
      "RmtInf/Strd/CdtrRefInf/Ref",
      "RmtInf/Strd/RfrdDocInf/Nb",
      "AddtlTxInf",
    );

  /** What a line booked as one is made of, where the file says it all. */
  const partsOf = (direction: string | undefined, currency: string | undefined) => {
    const parts = itemized.map((detail) => {
      const at = ["Amt", "AmtDtls/TxAmt/Amt"].find((path) => detail.has(path));
      const amount = at && detail.get(at);
      const way = detail.get("CdtDbtInd") ?? direction;
      if (!amount || (detail.get(`${at}@Ccy`) ?? currency) !== currency) return null;
      const memo = [partyOf(detail, way === "DBIT")?.name, textOf(detail)];
      return {
        category: "",
        memo: memo.filter(Boolean).join(": "),
        amount: way === "DBIT" ? `-${amount}` : amount,
      };
    });
    return parts.includes(null) ? undefined : (parts as ReadSplit[]);
  };

  const finishEntry = () => {
    const status = pick(entry, "Sts/Cd", "Sts", "Sts/Prtry") ?? "BOOK";
    // By the codes for money that has not moved, because some banks write a word
    // of their own for money that has.
    if (/^(?:PDNG|PENDING|INFO|FUTR)$/i.test(status)) {
      found.leave("pending", accountName() || null);
      return;
    }
    const batch = itemized.length > 1;
    const detail = batch ? undefined : itemized[0];
    // This alone says which way the money went. `RvslInd` says why.
    const way = pick(entry, "CdtDbtInd");
    const currency = pick(entry, "Amt@Ccy");
    const party = partyOf(detail, way === "DBIT");
    about = found.account(accountName(), account.currency || currency || "");
    const line: ReadLine = {
      account: about,
      date: pick(entry, "BookgDt/Dt", "BookgDt/DtTm", "ValDt/Dt", "ValDt/DtTm"),
      amount: pick(entry, "Amt"),
      direction: way === "DBIT" ? "out" : way === "CRDT" ? "in" : "unsaid",
      currency,
      payee: batch ? `${itemized.length} payments` : party?.name,
      memo: textOf(detail),
      number: pick(detail, "Refs/ChqNb"),
      reference: [
        pick(detail, "FI-UMSATZ-ID"),
        pick(entry, "AcctSvcrRef"),
        pick(detail, "Refs/AcctSvcrRef"),
      ].find((reference) => reference && !noReference.test(reference)),
      otherAccount: party?.number,
      through: party?.through,
      splits: batch ? partsOf(way, currency) : undefined,
    };
    const said = pick(entry, "AddtlNtryInf");
    if (found.own && line.payee && said?.startsWith(line.payee)) {
      // Ours says the payee whole here, and then the description. Only the
      // description says where one ends, because either may hold a dash.
      const after = line.memo ? ` - ${line.memo}` : "";
      if (said.endsWith(after)) line.payee = said.slice(0, said.length - after.length);
    }
    line.payee ??= line.memo ?? said;
    if (line.memo === line.payee && !found.own) line.memo = undefined;
    if (line.payee !== said) line.memo ??= said;
    found.line(
      Object.fromEntries(
        Object.entries(line).filter(([, content]) => content !== undefined),
      ) as ReadLine,
    );
  };

  found.endsEarly = walkMarkup(text, {
    text: (part) => {
      value += part;
    },
    open: (raw, attributes) => {
      value = "";
      const name = localName(raw);
      stack.push(name);
      if ((name === "Stmt" || name === "Rpt") && !entryDepth) {
        account = { ...noAccount };
        closing = null;
        about = null;
        covers = { from: "", through: "" };
        lastPage = true;
        laterPage = false;
      } else if (name === "Ntry" && !entryDepth) {
        entryDepth = stack.length;
        entry = new Map();
        itemized = [];
      } else if (name === "TxDtls" && entryDepth && !detailDepth) {
        detailDepth = stack.length;
        itemized.push(new Map());
      } else if (name === "Bal" && !entryDepth) {
        balance = { code: "", part: "", amount: "", currency: "", way: "", date: "" };
      }
      if (name === "Amt" && attributes) {
        const [, currency] = /\bCcy\s*=\s*["']([A-Za-z]{3})["']/.exec(attributes) ?? [];
        if (currency && entryDepth) {
          const { fields, path } = here();
          if (!fields.has(`${path}@Ccy`)) fields.set(`${path}@Ccy`, currency.toUpperCase());
        } else if (currency && balance) balance.currency = currency.toUpperCase();
      }
    },
    close: (raw) => {
      const name = localName(raw);
      leaf();
      if (name === "Ntry" && stack.length === entryDepth) {
        finishEntry();
        entryDepth = 0;
      } else if (name === "TxDtls" && stack.length === detailDepth) detailDepth = 0;
      else if (name === "Bal" && balance) {
        const { code, part, way, date } = balance;
        if (/^(?:OPBD|PRCD|CLBD)$/.test(code) && balance.amount && accountName()) {
          const place = found.account(accountName(), account.currency || balance.currency);
          about = place;
          const amount = way === "DBIT" ? `-${balance.amount}` : balance.amount;
          const { opening } = found.accounts[place]!;
          if (code === "CLBD") {
            if (part !== "INTM") closing = { place, date, amount };
          } else if (!opening || date < opening.date) {
            // The first a file gives an account is what it held before its
            // lines, however many days' statements follow.
            found.accounts[place]!.opening = { date, amount };
          }
        }
        balance = null;
      } else if ((name === "Stmt" || name === "Rpt") && lastPage && !morePages) {
        if (closing) found.closing(closing.place, closing);
        if (about !== null && !laterPage && !laterMessage) found.covers(about, covers);
      }
      if (stack.at(-1) === name) stack.pop();
    },
  });
}

export function readStatement({ text, format, maxLines }: StatementReading): ReadStatement {
  const found = new Findings(maxLines);
  if (format === "qif") readQif(text, found);
  else if (format === "camt053") readCamt(text, found);
  else readOfx(text, found);
  return found.done();
}

const reading = (workerData as { readStatement?: StatementReading } | null)?.readStatement;
if (parentPort && reading) parentPort.postMessage(readStatement(reading));

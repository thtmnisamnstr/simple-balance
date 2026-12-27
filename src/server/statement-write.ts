import { createHash } from "node:crypto";
import { Decimal } from "decimal.js";
import type { CsvDateFormat } from "../shared/csv.js";
import type { CategoryKind, UserAccountType } from "../shared/domain.js";
import type { LedgerFile, LedgerFileEntry } from "../shared/ledger-file.js";
import { statementFormatInfo, type StatementFormat } from "../shared/statement-file.js";
import { OWN_TAGS, qifName, STATEMENT_PRODUCER } from "./statement-worker.js";

/**
 * A ledger as the statements a bank would have sent: one for each account, with
 * what it held before its first line, its lines, and what they came to.
 *
 * Made from the ledger file, so that a statement and a file exported together
 * cannot disagree about what is in an account.
 */
export type WrittenStatement = {
  name: string;
  type: UserAccountType;
  currency: string;
  opening: { date: string; amount: string };
  closing: { date: string; amount: string };
  lines: WrittenLine[];
};

type WrittenAccount = Pick<WrittenStatement, "name" | "type" | "currency">;

type WrittenLine = {
  date: string;
  /** Signed as the account sees it. */
  amount: string;
  payee: string;
  description: string;
  /** A check's number, which an import keeps in the notes. */
  check: string | null;
  reference: string;
  /** The account at the other end of a transfer. */
  other: WrittenAccount | null;
  /**
   * The account whose split put this here, a part of a payment recorded there.
   *
   * Only a QIF names it. The other formats have no way to write a split, so
   * there that account's line is the whole payment, and naming it here would
   * have a program take the part out of it a second time.
   */
  partOf: WrittenAccount | null;
  category: string;
  splits: { category: string; other: WrittenAccount | null; note: string; amount: string }[];
};

export type WrittenCategory = { name: string; kind: CategoryKind };

const flat = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();
const negated = (amount: string) => (amount.startsWith("-") ? amount.slice(1) : `-${amount}`);

/**
 * One reference for each entry, the same in every file it is ever in: the
 * bank's own where the entry has one no other entry has, so that a program
 * holding the bank's download already knows the line, and otherwise its origin.
 * A transfer is a line of two banks', and each has its own where it is known.
 * So is a split with a part in another account, and each part after the first
 * is numbered where it has none, because two may be on one statement and a
 * program keeps one line of each reference.
 */
function referencesOf(entries: readonly LedgerFileEntry[]) {
  const uses = new Map<string, number>();
  const given = (entry: LedgerFileEntry) => ({
    own: entry.externalId,
    arrived: entry.type === "transfer" ? entry.destinationExternalId : undefined,
    parts: entry.type === "transfer" ? [] : (entry.legs ?? []).map((leg) => leg.externalId),
  });
  for (const entry of entries) {
    const { own, arrived, parts } = given(entry);
    for (const reference of new Set([own, arrived, ...parts])) {
      if (reference) uses.set(reference, (uses.get(reference) ?? 0) + 1);
    }
  }
  const usable = (reference: string | null | undefined) =>
    reference && uses.get(reference) === 1 && /^[\w.:+-]{6,32}$/.test(reference)
      ? reference
      : undefined;
  return (entry: LedgerFileEntry) => {
    const { own, arrived, parts } = given(entry);
    const origin = entry.id.replaceAll("-", "");
    const reference = usable(own) ?? origin;
    return {
      reference,
      arrived: usable(arrived) ?? reference,
      // Cut to the 32 characters a camt.053 reference has. What is left of the
      // origin still tells it from every other.
      parts: parts.map(
        (part, index) => usable(part) ?? (index ? `${origin.slice(0, 28)}-${index}` : origin),
      ),
    };
  };
}

/** Every chosen account's statement, its lines in the order they happened. */
export function statementsOf(file: LedgerFile): {
  statements: WrittenStatement[];
  categories: WrittenCategory[];
} {
  const accounts = new Map(file.accounts.map((account) => [account.key, account]));
  const categories = new Map(file.categories.map((category) => [category.key, category]));
  const named = new Set<string>();
  const categoryOf = (key: string | null | undefined) => {
    if (!key) return "";
    named.add(key);
    return categories.get(key)!.name;
  };
  const entries = file.entries.filter((entry) => !entry.deleted && entry.date <= file.throughDate);
  const referenceOf = referencesOf(entries);
  const lines = new Map<string, WrittenLine[]>(
    file.accounts.flatMap(({ key, detail }) => (detail === "full" ? [[key, []] as const] : [])),
  );
  const add = (account: string, line: WrittenLine) => lines.get(account)?.push(line);

  for (const entry of entries) {
    const { reference, arrived, parts } = referenceOf(entry);
    const common = {
      date: entry.date,
      payee: flat(entry.payee),
      description: flat(entry.description),
      check: /^Check (\d{1,12})$/m.exec(entry.notes ?? "")?.[1] ?? null,
      reference,
      other: null,
      partOf: null,
      category: categoryOf(entry.category),
      splits: [],
    };
    if (entry.type === "transfer") {
      const amounts = [negated(entry.sourceAmount), entry.destinationAmount] as const;
      add(entry.from, { ...common, amount: amounts[0], other: accounts.get(entry.to)! });
      add(entry.to, {
        ...common,
        reference: arrived,
        amount: amounts[1],
        other: accounts.get(entry.from)!,
      });
      continue;
    }
    const signed = entry.type === "withdrawal" ? negated : (amount: string) => amount;
    const own = entry.type === "withdrawal" ? entry.from : entry.to;
    const accountOf = (key: string | null | undefined) => (key ? accounts.get(key)! : null);
    add(own, {
      ...common,
      amount: signed(entry.amount),
      splits: (entry.legs ?? []).map((leg) => ({
        category: categoryOf(leg.category),
        other: accountOf(leg.account),
        note: flat(leg.note),
        amount: signed(leg.amount),
      })),
    });
    for (const [index, leg] of (entry.legs ?? []).entries()) {
      if (!leg.account) continue;
      add(leg.account, {
        ...common,
        // What left the one arrived in the other, whichever way each part ran.
        amount: negated(signed(leg.amount)),
        description: flat(leg.note) || common.description,
        // The check was drawn on the entry's own account and is on no other's.
        check: null,
        reference: parts[index]!,
        partOf: accountOf(own),
      });
    }
  }

  const statements = file.accounts.flatMap((account): WrittenStatement[] => {
    // One that has not opened yet holds nothing to state.
    if (account.detail !== "full" || account.openingDate > file.throughDate) return [];
    const { name, type, currency, openingDate, openingBalance, carriedForward: carried } = account;
    const own = lines.get(account.key)!;
    // What it carried into the range includes its opening only where it had
    // opened by then.
    const before = carried && openingDate < carried.date ? "0" : openingBalance;
    const opened = new Decimal(carried?.amount ?? 0).plus(before);
    const closed = own.reduce((sum, line) => sum.plus(line.amount), opened);
    const from = carried && openingDate < carried.date ? carried.date : openingDate;
    const first = own[0]?.date ?? from;
    return [
      {
        name,
        type,
        currency,
        opening: { date: first < from ? first : from, amount: opened.toFixed() },
        closing: { date: file.throughDate, amount: closed.toFixed() },
        lines: own,
      },
    ];
  });
  return {
    statements,
    categories: file.categories.flatMap(({ key, name, kind }) =>
      named.has(key) ? [{ name, kind }] : [],
    ),
  };
}

/**
 * An amount with cents, which some readers take a bare whole number to be in,
 * and never with three places, which some take to be thousands.
 */
const money = (amount: string) => {
  const [whole, fraction = ""] = amount.split(".") as [string, string?];
  return `${whole}.${fraction.padEnd(fraction.length === 3 ? 4 : 2, "0")}`;
};

/** The first of a text's characters, never half of one. */
const cut = (text: string, limit: number) => {
  const characters = [...text];
  return characters.length <= limit ? text : characters.slice(0, limit).join("").trimEnd();
};

/**
 * An account's name where a format wants its number. Cut to fit it still has to
 * be the same in every file and no other account's, so what was cut leaves four
 * characters worked out from the whole of it.
 */
const accountNumber = (name: string, limit: number) => {
  if ([...name].length <= limit) return name;
  const mark = createHash("sha256").update(name).digest("hex").slice(0, 4);
  return `${cut(name, limit - 5)}~${mark}`;
};

/**
 * Why a statement cannot be written in a format without changing what it says,
 * or null. A ledger holds more digits than two of these do, and a currency
 * they have three letters for; one that reads "USDC" to three reads dollars.
 */
export function cannotHold(
  format: StatementFormat,
  { name, currency, opening, closing, lines }: WrittenStatement,
): string | null {
  if (format === "qif") return null;
  const { label } = statementFormatInfo[format];
  if (!/^[A-Z]{3}$/.test(currency)) {
    return `${name} is in ${currency}, and ${label} names a currency with three letters. Export it as QIF, or leave it out.`;
  }
  const tooLong = [opening, closing, ...lines].some(({ amount }) => {
    const [whole, fraction = ""] = amount.replace("-", "").split(".") as [string, string?];
    const digits = whole.length + Math.max(fraction.length, 2);
    return format === "camt053" ? fraction.length > 5 || digits > 18 : digits > 28;
  });
  return tooLong
    ? `${name} has an amount with more digits than ${label} can hold. Export it as QIF, or leave it out.`
    : null;
}

// ---------------------------------------------------------------------------
// QIF
// ---------------------------------------------------------------------------

const qifTypes: Readonly<Record<UserAccountType, string>> = {
  checking: "Bank",
  savings: "Bank",
  credit_card: "CCard",
  cash: "Cash",
  crypto_wallet: "Oth A",
  investment: "Oth A",
  other_asset: "Oth A",
  loan: "Oth L",
  other_liability: "Oth L",
};

/** Each name as QIF writes it, and no two of them alike. */
function qifNames(names: Iterable<string>) {
  const written = new Map<string, string>();
  const taken = new Set<string>();
  for (const name of names) {
    if (written.has(name)) continue;
    const plain = qifName(name);
    let unique = plain;
    for (let count = 2; taken.has(unique.toLowerCase()); count += 1) unique = `${plain} ${count}`;
    taken.add(unique.toLowerCase());
    written.set(name, unique);
  }
  return (name: string) => written.get(name) ?? qifName(name);
}

/**
 * QIF, in the one of its two layouts that will be read. Several accounts need
 * the blocks that say whose lines follow. One account goes without, because
 * some programs read nothing else, and its first line still names it.
 */
export function writeQif(
  statements: readonly WrittenStatement[],
  categories: readonly WrittenCategory[],
  dateFormat: CsvDateFormat,
): string {
  const out: string[] = [];
  const record = (...fields: (readonly [string, string] | null)[]) => {
    for (const field of fields) if (field) out.push(`${field[0]}${field[1]}`);
    out.push("^");
  };
  const optional = (code: string, value: string | null) =>
    value ? ([code, value] as const) : null;
  const day = (date: string) => {
    const [year, month, date_] = date.split("-") as [string, string, string];
    if (dateFormat === "YMD") return date;
    return dateFormat === "MDY" ? `${month}/${date_}/${year}` : `${date_}/${month}/${year}`;
  };
  const accountName = qifNames(
    statements.flatMap(({ name, lines }) => [
      name,
      ...lines.flatMap(({ other, partOf, splits }) =>
        [other, partOf, ...splits.map((split) => split.other)].flatMap((each) =>
          each ? [each.name] : [],
        ),
      ),
    ]),
  );
  const categoryName = qifNames(categories.map(({ name }) => name));
  const filed = (other: WrittenAccount | null, category: string) =>
    other ? `[${accountName(other.name)}]` : category && categoryName(category);
  const listed = (written: string, name: string) =>
    [["N", written], written === name ? null : (["D", name] as const)] as const;
  const several = statements.length > 1;

  if (several) {
    out.push("!Option:AutoSwitch", "!Account");
    for (const { name, type } of statements) {
      record(...listed(accountName(name), name), ["T", qifTypes[type]]);
    }
    out.push("!Clear:AutoSwitch");
    if (categories.length) out.push("!Type:Cat");
    for (const { name, kind } of categories) {
      record(
        ...listed(categoryName(name), name),
        kind === "both" ? null : [kind === "income" ? "I" : "E", ""],
      );
    }
  }
  for (const { name, type, opening, lines } of statements) {
    if (several) {
      out.push("!Account");
      record(...listed(accountName(name), name), ["T", qifTypes[type]]);
    }
    out.push(`!Type:${qifTypes[type]}`);
    record(
      ["D", day(opening.date)],
      ["T", money(opening.amount)],
      ["C", "X"],
      ["P", "Opening Balance"],
      ["L", `[${accountName(name)}]`],
    );
    for (const line of lines) {
      const { other, partOf, splits } = line;
      const first = splits[0] ?? { other: other ?? partOf, category: line.category };
      record(
        ["D", day(line.date)],
        ["T", money(line.amount)],
        optional("N", line.check),
        optional("P", line.payee),
        optional("M", line.description),
        optional("L", filed(first.other, first.category)),
        ...splits.flatMap((split) => [
          ["S", filed(split.other, split.category)] as const,
          optional("E", split.note),
          ["$", money(split.amount)] as const,
        ]),
      );
    }
  }
  return `${out.join("\r\n")}\r\n`;
}

// ---------------------------------------------------------------------------
// OFX, and Quicken's QFX
// ---------------------------------------------------------------------------

const ofxTypes: Readonly<Record<UserAccountType, string>> = {
  checking: "CHECKING",
  savings: "SAVINGS",
  credit_card: "CREDITLINE",
  cash: "CHECKING",
  crypto_wallet: "CHECKING",
  investment: "SAVINGS",
  other_asset: "SAVINGS",
  loan: "CREDITLINE",
  other_liability: "CREDITLINE",
};

/** Characters no markup may hold, which a ledger's own text should not either. */
// oxlint-disable-next-line no-control-regex
const forbidden = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;
const escaped = (text: string) =>
  text
    .replace(forbidden, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

/**
 * OFX 1.0.2, whose values have no closing tags: every program that reads OFX
 * reads this one, and several that read it stop at the newer form.
 */
export function writeOfx(
  statements: readonly WrittenStatement[],
  exportedAt: string,
  quickenBankId?: string,
): string {
  // Noon, so that a program turning it into its own timezone stays on the day.
  const at = (date: string) => `${date.replaceAll("-", "")}120000`;
  const leaf = (tag: string, value: string, limit = Infinity) =>
    `<${tag}>${escaped(cut(value, limit))}`;
  const block = (tag: string, ...inside: (string | string[] | null)[]) => [
    `<${tag}>`,
    ...inside.flat().filter((line) => line !== null),
    `</${tag}>`,
  ];
  const status = block("STATUS", leaf("CODE", "0"), leaf("SEVERITY", "INFO"));
  const isCard = ({ type }: WrittenAccount) => type === "credit_card";
  const place = (account: WrittenAccount, end: "FROM" | "TO") => {
    const number = accountNumber(account.name, 22);
    const whole = number === account.name ? null : leaf(OWN_TAGS.account, account.name);
    return isCard(account)
      ? block(`CCACCT${end}`, leaf("ACCTID", number), whole)
      : block(
          `BANKACCT${end}`,
          leaf("BANKID", "000000000"),
          leaf("ACCTID", number),
          leaf("ACCTTYPE", ofxTypes[account.type]),
          whole,
        );
  };
  const written = (line: WrittenLine) => {
    const name = line.payee || (line.other ? "Transfer" : "Unnamed");
    const short = cut(name, 32) === name;
    // What was cut is said where the other programs look for the rest of it.
    const said = [short ? "" : name, line.description].filter(Boolean).join(": ");
    const kind = line.other
      ? "XFER"
      : line.amount.startsWith("-")
        ? line.check
          ? "CHECK"
          : "DEBIT"
        : "CREDIT";
    return block(
      "STMTTRN",
      leaf("TRNTYPE", kind),
      leaf("DTPOSTED", at(line.date)),
      leaf("TRNAMT", money(line.amount)),
      leaf("FITID", line.reference),
      line.check ? leaf("CHECKNUM", line.check) : null,
      leaf("NAME", name, 32),
      line.other ? place(line.other, "TO") : null,
      said ? leaf("MEMO", [...said].length > 255 ? line.description || name : said, 255) : null,
      short ? null : leaf(OWN_TAGS.payee, name),
    );
  };
  const statement = (account: WrittenStatement, index: number) => {
    const card = isCard(account) ? "CC" : "";
    const { opening, closing, lines } = account;
    return block(
      `${card}STMTTRNRS`,
      leaf("TRNUID", String(index + 1)),
      status,
      block(
        `${card}STMTRS`,
        leaf("CURDEF", account.currency),
        place(account, "FROM"),
        block(
          "BANKTRANLIST",
          leaf("DTSTART", at(opening.date)),
          leaf("DTEND", at(closing.date)),
          ...lines.map(written),
        ),
        block("LEDGERBAL", leaf("BALAMT", money(closing.amount)), leaf("DTASOF", at(closing.date))),
        leaf(OWN_TAGS.openingDate, at(opening.date)),
        leaf(OWN_TAGS.opening, money(opening.amount)),
      ),
    );
  };
  const cards = statements.filter(isCard);
  const banks = statements.filter((account) => !isCard(account));
  const body = block(
    "OFX",
    block(
      "SIGNONMSGSRSV1",
      block(
        "SONRS",
        status,
        leaf("DTSERVER", exportedAt.replace(/\D/g, "").slice(0, 14)),
        leaf("LANGUAGE", "ENG"),
        block("FI", leaf("ORG", STATEMENT_PRODUCER), leaf("FID", quickenBankId ?? "0")),
        quickenBankId ? leaf("INTU.BID", quickenBankId) : null,
      ),
    ),
    banks.length ? block("BANKMSGSRSV1", ...banks.map(statement)) : null,
    cards.length ? block("CREDITCARDMSGSRSV1", ...cards.map(statement)) : null,
  );
  const plain = body.every((line) => !/[^ -~]/.test(line));
  const header = [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "SECURITY:NONE",
    plain ? "ENCODING:USASCII" : "ENCODING:UTF-8",
    plain ? "CHARSET:1252" : "CHARSET:NONE",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
  ];
  return `${[...header, ...body].join("\r\n")}\r\n`;
}

// ---------------------------------------------------------------------------
// camt.053
// ---------------------------------------------------------------------------

/** A text in lines no longer than a limit, broken where joining them mends it. */
function linesWithin(text: string, limit: number): string[] {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && [...last].length + 1 + [...word].length <= limit) {
      lines[lines.length - 1] = `${last} ${word}`;
      continue;
    }
    const characters = [...word];
    for (let at = 0; at < characters.length; at += limit) {
      lines.push(characters.slice(at, at + limit).join(""));
    }
  }
  return lines;
}

/**
 * camt.053.001.02, the oldest version still sent and the one in which GnuCash
 * and KMyMoney find who a line was with.
 */
export function writeCamt(statements: readonly WrittenStatement[], exportedAt: string): string {
  const leaf = (tag: string, value: string, limit = Infinity) =>
    value ? `<${tag}>${escaped(cut(value, limit))}</${tag}>` : "";
  const block = (tag: string, ...inside: string[]) => `<${tag}>${inside.join("")}</${tag}>`;
  const amountOf = (amount: string, currency: string) =>
    `<Amt Ccy="${currency}">${money(amount.replace("-", ""))}</Amt>`;
  const wayOf = (amount: string) => leaf("CdtDbtInd", amount.startsWith("-") ? "DBIT" : "CRDT");
  const dayOf = (tag: string, date: string) => block(tag, leaf("Dt", date));
  const identified = (name: string) =>
    block(
      "Id",
      block(
        "Othr",
        leaf("Id", accountNumber(name, 34)),
        block("SchmeNm", leaf("Prtry", STATEMENT_PRODUCER)),
      ),
    );
  const balance = (code: string, currency: string, { date, amount }: WrittenStatement["opening"]) =>
    block(
      "Bal",
      block("Tp", block("CdOrPrtry", leaf("Cd", code))),
      amountOf(amount, currency),
      wayOf(amount),
      dayOf("Dt", date),
    );
  const entry = (line: WrittenLine, currency: string) => {
    const out = line.amount.startsWith("-");
    const side = out ? "Cdtr" : "Dbtr";
    const { other, description } = line;
    const party = [
      line.payee ? block(side, leaf("Nm", line.payee, 140)) : "",
      other ? block(`${side}Acct`, identified(other.name), leaf("Nm", other.name, 70)) : "",
    ].join("");
    return block(
      "Ntry",
      leaf("NtryRef", line.reference),
      amountOf(line.amount, currency),
      wayOf(line.amount),
      leaf("Sts", "BOOK"),
      dayOf("BookgDt", line.date),
      dayOf("ValDt", line.date),
      leaf("AcctSvcrRef", line.reference),
      block(
        "BkTxCd",
        block(
          "Prtry",
          leaf("Cd", other ? "TRANSFER" : out ? "WITHDRAWAL" : "DEPOSIT"),
          leaf("Issr", STATEMENT_PRODUCER),
        ),
      ),
      block(
        "NtryDtls",
        block(
          "TxDtls",
          block(
            "Refs",
            leaf("EndToEndId", "NOTPROVIDED"),
            line.check ? leaf("ChqNb", line.check) : "",
          ),
          block("AmtDtls", block("TxAmt", amountOf(line.amount, currency))),
          party ? block("RltdPties", party) : "",
          description
            ? block("RmtInf", ...linesWithin(description, 140).map((text) => leaf("Ustrd", text)))
            : "",
        ),
      ),
      leaf("AddtlNtryInf", [line.payee, description].filter(Boolean).join(" - "), 500),
    );
  };
  const written = exportedAt.replace(/\.\d+Z$/, "Z");
  const id = `SB${written.replace(/\D/g, "")}`;
  const statement = (account: WrittenStatement, index: number) =>
    [
      "<Stmt>",
      leaf("Id", `${id}-${index + 1}`),
      leaf("CreDtTm", written),
      block(
        "Acct",
        identified(account.name),
        leaf("Ccy", account.currency),
        leaf("Nm", account.name, 70),
      ),
      balance("OPBD", account.currency, account.opening),
      balance("CLBD", account.currency, account.closing),
      ...account.lines.map((line) => entry(line, account.currency)),
      "</Stmt>",
    ].join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02">',
    "<BkToCstmrStmt>",
    block("GrpHdr", leaf("MsgId", id), leaf("CreDtTm", written)),
    ...statements.map(statement),
    "</BkToCstmrStmt>",
    "</Document>",
    "",
  ].join("\n");
}

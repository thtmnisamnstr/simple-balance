/**
 * Statement files: QIF, OFX, QFX and camt.053, the formats a bank or another
 * finance program states its own fields in, so nobody maps a column.
 *
 * Shared because the page reads the file's bytes and decides which import it
 * goes to, and the server decides again from the text it is sent. What a file
 * is has to be one function's answer.
 */
import { z } from "zod";
import {
  EMPTY_FILE,
  csvAccountDecisionsSchema,
  csvDateFormats,
  csvDecimalSeparators,
  importNewAccountSchema,
  NEW_OR_CHOSEN_ACCOUNT,
  type CsvDateFormat,
  type CsvDecimalSeparator,
  type CsvFileAccount,
} from "./csv.js";
import { storableText } from "./names.js";
import { atMost, enter, idempotencyKeySchema, isoDateSchema, uuid } from "./domain.js";
import { MAX_LEDGER_FILE_ACCOUNT_CHOICES } from "./ledger-file.js";

export const statementFormats = ["qif", "ofx", "qfx", "camt053"] as const;
export type StatementFormat = (typeof statementFormats)[number];

/** What a person calls each, and what a download of one is served and saved as. */
export const statementFormatInfo: Readonly<
  Record<StatementFormat, { label: string; extension: string; mediaType: string }>
> = {
  qif: { label: "QIF", extension: "qif", mediaType: "application/qif; charset=utf-8" },
  ofx: { label: "OFX", extension: "ofx", mediaType: "application/x-ofx; charset=utf-8" },
  qfx: {
    label: "QFX (Quicken)",
    extension: "qfx",
    mediaType: "application/vnd.intu.qfx; charset=utf-8",
  },
  camt053: {
    label: "camt.053 (ISO 20022)",
    extension: "xml",
    mediaType: "application/xml; charset=utf-8",
  },
};

/** What a file chooser offers beside a CSV. */
export const STATEMENT_FILE_ACCEPT = ".qif,.ofx,.qfx,.xml";

/** Far enough into a file to be past any header, and no further. */
const HEAD_CHARACTERS = 4096;

/**
 * Which format a file's text is, or null when it is none of them, which
 * leaves a CSV. By what the file says and never by its name: banks serve OFX as
 * `.txt`, and a `.xml` is anything at all.
 */
export function detectStatementFormat(text: string): StatementFormat | null {
  const head = text.slice(0, HEAD_CHARACTERS).trimStart();
  if (/^OFXHEADER\s*:/i.test(head) || (head.startsWith("<") && /<\?OFX\b|<OFX[\s>]/i.test(head))) {
    // Quicken's OFX is OFX with Intuit's own fields in its sign-on.
    return /<INTU\.BID>/i.test(text.slice(0, HEAD_CHARACTERS * 4)) ? "qfx" : "ofx";
  }
  if (head.startsWith("<") && isCamt(head)) return "camt053";
  // Some programs head a QIF with comments, which the format has no place for.
  if (/^(?:#[^\n]*\n\s*)*!(?:type|account|option|clear)\b/i.test(head)) return "qif";
  // Some banks leave the `!Type` line out, and a record is still unmistakable:
  // a date and an amount on lines of their own, and a caret to end it.
  if (/^D\s*\d[^\n]*\n(?:[A-Z][^\n]*\n){1,40}\^/i.test(head)) return "qif";
  return null;
}

/**
 * What to do about a file that is none of these and no CSV either, by what it
 * says it is. Read as a CSV instead, each came out as a table of nonsense.
 */
export function unreadableFileAdvice(text: string): string | null {
  if (!text.trim()) return EMPTY_FILE;
  const head = text.slice(0, HEAD_CHARACTERS).trimStart();
  if (head.startsWith("PK\u0003\u0004")) {
    return "This is a compressed file or a spreadsheet. Open a compressed file and choose the statement inside it, or save a spreadsheet as CSV.";
  }
  if (head.startsWith("ÐÏ\u0011à")) return "This is a spreadsheet. Save it as CSV and choose that.";
  if (head.startsWith("%PDF-")) {
    return "This is a PDF, which cannot be read as transactions. Download the statement as CSV, QIF, OFX, QFX or camt.053 instead.";
  }
  if (/<OFC>/i.test(head)) {
    return "This is an OFC file, the format OFX replaced. Download the statement as OFX, QFX, QIF or CSV instead.";
  }
  return null;
}

const isCamt = (head: string) =>
  /camt\.05\d\.\d{3}\.\d{2}/.test(head) ||
  /<[\w.-]*:?BkToCstmr(?:Stmt|AcctRpt|DbtCdtNtfctn)\b/.test(head);

/**
 * The bytes of a statement file as text.
 *
 * UTF-8 where the bytes are UTF-8, whatever the header claims, because
 * `CHARSET:1252` heads plenty of files that are not. Otherwise the encoding an
 * XML declaration names, and Windows-1252 for the rest, which is what the older
 * formats were written in and reads every byte as something.
 */
export function decodeStatementBytes(bytes: Uint8Array): string {
  const [first, second] = bytes;
  if (first === 0xff && second === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (first === 0xfe && second === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const head = new TextDecoder("windows-1252").decode(bytes.subarray(0, 200));
    const declared = /^<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head)?.[1];
    try {
      const decoder = new TextDecoder(declared);
      // Neither UTF-8, which it is not, nor UTF-16, whose declaration could not
      // have been read a byte at a time. .NET writes that one over any file.
      if (!decoder.encoding.startsWith("utf-")) return decoder.decode(bytes);
    } catch {}
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * One line of a statement as it is read, before it is anybody's transaction.
 *
 * Text throughout, and kept on the staged row as it arrived, so the queue can
 * show what the bank said. A blank field is left out. `amount` is signed the way
 * the account sees it: money out is negative.
 */
export type StatementRow = {
  account?: string;
  currency?: string;
  date?: string;
  amount?: string;
  payee?: string;
  description?: string;
  notes?: string;
  category?: string;
  /** The bank's own id for the line: OFX's `FITID`, camt's `AcctSvcrRef`. */
  bank_reference?: string;
  /** The account at the other end, where the file says the line is a transfer. */
  other_account?: string;
  other_currency?: string;
  /** What moved at the other end, unsigned, where the file says. */
  other_amount?: string;
  /** The bank's id for the other end's own line, which is another line there. */
  other_reference?: string;
  /** A split's parts, as JSON: a `StatementPart` each. */
  split?: string;
};

/**
 * One part of a split: filed under a category, or money that went to an account
 * or came from one. Its amount is signed as the row's is.
 */
export type StatementPart = { category?: string; account?: string; amount: string; note: string };

export const statementParts = ({ split }: StatementRow): StatementPart[] =>
  split ? (JSON.parse(split) as StatementPart[]) : [];

/** What a file may hold that this ledger does not take. */
export const statementLeftOutKinds = ["investment", "pending"] as const;
export type StatementLeftOutKind = (typeof statementLeftOutKinds)[number];

/** What a file held that this ledger does not take, by name and count. */
export type StatementLeftOut = {
  kind: StatementLeftOutKind;
  /** The account they belong to, where the file names it. */
  account: string | null;
  count: number;
};

export type StatementFileAccount = CsvFileAccount & {
  /**
   * What the file says the account held before its first line, signed as a
   * balance is. A new account opens with it, and one already here ignores it.
   */
  openingBalance: { date: string | null; amount: string } | null;
};

export type StatementPreview = {
  format: StatementFormat;
  rowCount: number;
  /** The first rows, as the file has them. */
  rows: StatementRow[];
  accounts: StatementFileAccount[];
  rowsWithoutAccount: number;
  leftOut: StatementLeftOut[];
  endsEarly?: true;
  /**
   * How a QIF's dates may be read: one when the file settles it, more when only
   * the person can say. Empty for a format that writes dates one way.
   */
  dateFormats: CsvDateFormat[];
  /** The same question about its amounts. */
  decimalSeparators: CsvDecimalSeparator[];
  /** A date and an amount from the file that the choice would change. */
  dateExample: string | null;
  amountExample: string | null;
};

const fileText = z
  .string()
  .overwrite(storableText)
  .min(1, { error: () => "Choose a file" });

export const statementPreviewInputSchema = z.object({
  file: fileText.describe("The file's text: QIF, OFX, QFX or a camt.053 XML document."),
});

export const statementStageInputSchema = z
  .object({
    file: fileText.describe(
      "The file's text, whole. Which of the four formats it is, is read from it.",
    ),
    fileName: z
      .string()
      .trim()
      .min(1, enter("a file name"))
      .max(240, atMost("A file name", 240))
      .describe(
        "What the file was called. Recorded on the import batch so somebody can tell one import from another later.",
      ),
    idempotencyKey: idempotencyKeySchema,
    defaultAccountId: uuid()
      .optional()
      .describe(
        "The account for rows the file names none for, which is every row of most QIF files a bank writes. Left out, they stage asking for one.",
      ),
    newAccount: importNewAccountSchema,
    accountDecisions: csvAccountDecisionsSchema.describe(
      "What to do about the accounts `preview_statement_file` reports as undecided, or to send a matched one elsewhere. Every one needs an answer before anything is staged; a dry run reports which still do. Ask the person rather than choosing for them.",
    ),
    dateFormat: z
      .enum(csvDateFormats)
      .optional()
      .describe(
        "How to read a QIF's dates, needed when the preview lists more than one dateFormats: the file cannot say whether 03/04/2026 is March or April, so ask the person. The other formats write dates one way and refuse this.",
      ),
    decimalSeparator: z
      .enum(csvDecimalSeparators)
      .optional()
      .describe(
        "Whether a QIF writes 1.234,56 or 1,234.56, needed when the preview lists both decimalSeparators. The other formats refuse this.",
      ),
    dryRun: z
      .boolean()
      .default(false)
      .describe("Read the whole file and report what would be staged, without staging anything."),
  })
  .refine((input) => !(input.defaultAccountId && input.newAccount), {
    path: ["newAccount"],
    message: NEW_OR_CHOSEN_ACCOUNT,
  });

export const statementExportSelectionSchema = z
  .object({
    format: z
      .enum(statementFormats)
      .describe(
        "qif for most desktop programs, and the only one of the four that carries categories and splits; ofx for programs that read a bank's download; qfx for Quicken; camt053 for European accounting tools.",
      ),
    accountIds: z
      .array(uuid())
      .min(1, "Choose at least one account, or leave the accounts out to export them all")
      .max(MAX_LEDGER_FILE_ACCOUNT_CHOICES, {
        error: () =>
          `Choose at most ${MAX_LEDGER_FILE_ACCOUNT_CHOICES} accounts, or leave them out to export every one`,
      })
      .optional()
      .describe(
        "Export only these accounts. Left out, every account is exported, archived ones too.",
      ),
    start: isoDateSchema
      .optional()
      .describe(
        "The first day the file covers. Each account's opening balance is what it held the day before.",
      ),
    end: isoDateSchema
      .optional()
      .describe(
        "The last day the file covers, and never after today where the person lives: a statement holds what has moved.",
      ),
    dateFormat: z
      .enum(csvDateFormats)
      .optional()
      .describe(
        "How a QIF writes its dates, and only a QIF: MDY where this is left out, as Quicken writes them. The file cannot say which it used, so tell the person, because the program they open it in will ask.",
      ),
    quickenBankId: z
      .string()
      .trim()
      .regex(/^\d{1,5}$/, "Enter a bank ID of up to five digits")
      .optional()
      .describe(
        "Quicken opens a QFX only when it names a bank Quicken knows, by the id Intuit gave it (INTU.BID). For qfx only. Left out, the file names none and only other programs read it.",
      ),
  })
  .strict()
  .superRefine((selection, context) => {
    const refuse = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (selection.start && selection.end && selection.end < selection.start) {
      refuse("end", "The range cannot end before it starts");
    }
    if (selection.dateFormat && selection.format !== "qif") {
      refuse("dateFormat", "Only a QIF can write its dates more than one way");
    }
    if (selection.quickenBankId && selection.format !== "qfx") {
      refuse("quickenBankId", "Only a QFX names a bank to Quicken");
    }
    if (
      selection.accountIds &&
      new Set(selection.accountIds).size !== selection.accountIds.length
    ) {
      refuse("accountIds", "Choose each account once");
    }
  });
export type StatementExportSelection = z.infer<typeof statementExportSelectionSchema>;

export const statementFileName = (
  today: string,
  { format, accountIds }: StatementExportSelection,
) =>
  `simple-balance-${accountIds ? "accounts-" : ""}${today}.${statementFormatInfo[format].extension}`;

export function parseStatementExportQuery(
  query: Readonly<Record<string, string | undefined>>,
): Record<string, unknown> {
  const { accountIds, ...rest } = query;
  return {
    ...rest,
    ...(accountIds === undefined
      ? {}
      : {
          accountIds: accountIds.trim() ? accountIds.split(",").map((id) => id.trim()) : [],
        }),
  };
}

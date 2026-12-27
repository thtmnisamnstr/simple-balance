/** Statement files written the way banks and programs write them, for the tests. */

type Line = {
  date: string;
  amount: string;
  id: string;
  name?: string;
  memo?: string;
  to?: string;
  check?: string;
};

const ofxLine = ({ date, amount, id, name, memo, to, check }: Line) =>
  [
    "<STMTTRN>",
    `<TRNTYPE>${amount.startsWith("-") ? "DEBIT" : "CREDIT"}`,
    `<DTPOSTED>${date.replaceAll("-", "")}120000[-5:EST]`,
    `<TRNAMT>${amount}`,
    `<FITID>${id}`,
    ...(check ? [`<CHECKNUM>${check}`] : []),
    ...(name ? [`<NAME>${name}`] : []),
    ...(to ? ["<BANKACCTTO>", "<BANKID>1", `<ACCTID>${to}`, "</BANKACCTTO>"] : []),
    ...(memo ? [`<MEMO>${memo}`] : []),
    "</STMTTRN>",
  ].join("\r\n");

export type BankStatement = {
  account: string;
  currency?: string;
  lines: Line[];
  /** What the bank says it held, and the day it says so for. */
  balance?: { amount: string; date: string };
  /** The days it says it is for, which some banks leave out. */
  days?: { from: string; through: string };
};

const OFX_HEADER = [
  "OFXHEADER:100",
  "DATA:OFXSGML",
  "VERSION:102",
  "SECURITY:NONE",
  "ENCODING:USASCII",
  "CHARSET:1252",
  "COMPRESSION:NONE",
  "OLDFILEUID:NONE",
  "NEWFILEUID:NONE",
  "",
].join("\r\n");

export const ofxFile = (statements: readonly BankStatement[], inside = "") =>
  [
    OFX_HEADER,
    `<OFX><SIGNONMSGSRSV1><SONRS><DTSERVER>20260401<FI><ORG>First Bank</FI>${inside}</SONRS></SIGNONMSGSRSV1>`,
    "<BANKMSGSRSV1>",
    ...statements.map(({ account, currency = "USD", lines, balance, days }) =>
      [
        `<STMTTRNRS><STMTRS><CURDEF>${currency}`,
        `<BANKACCTFROM><BANKID>123<ACCTID>${account}<ACCTTYPE>CHECKING</BANKACCTFROM>`,
        `<BANKTRANLIST>${days ? `<DTSTART>${days.from.replaceAll("-", "")}<DTEND>${days.through.replaceAll("-", "")}` : ""}`,
        ...lines.map(ofxLine),
        `</BANKTRANLIST><LEDGERBAL><BALAMT>${balance?.amount ?? "1.00"}<DTASOF>${balance?.date.replaceAll("-", "") ?? "20260331"}</LEDGERBAL>`,
        "<AVAILBAL><BALAMT>99999.00<DTASOF>20991231</AVAILBAL></STMTRS></STMTTRNRS>",
      ].join("\r\n"),
    ),
    "</BANKMSGSRSV1></OFX>",
  ].join("\r\n");

export const camtFile = (
  account: string,
  entries: readonly {
    date: string;
    amount: string;
    id?: string;
    name?: string;
    text?: string;
    status?: string;
  }[],
  { currency = "EUR", opening }: { currency?: string; opening?: string } = {},
) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
<Acct><Id><IBAN>${account}</IBAN></Id><Ccy>${currency}</Ccy></Acct>
${opening ? `<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="${currency}">${opening}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-02-28</Dt></Dt></Bal>` : ""}
${entries
  .map(({ date, amount, id, name, text, status = "BOOK" }) => {
    const out = amount.startsWith("-");
    const party = out ? "Cdtr" : "Dbtr";
    return `<Ntry><Amt Ccy="${currency}">${amount.replace("-", "")}</Amt><CdtDbtInd>${out ? "DBIT" : "CRDT"}</CdtDbtInd><Sts><Cd>${status}</Cd></Sts><BookgDt><Dt>${date}</Dt></BookgDt>${id ? `<AcctSvcrRef>${id}</AcctSvcrRef>` : ""}<NtryDtls><TxDtls>${name ? `<RltdPties><${party}><Pty><Nm>${name}</Nm></Pty></${party}></RltdPties>` : ""}${text ? `<RmtInf><Ustrd>${text}</Ustrd></RmtInf>` : ""}</TxDtls></NtryDtls></Ntry>`;
  })
  .join("\n")}
</Stmt></BkToCstmrStmt></Document>`;

export const qifFile = (...records: string[]) =>
  records
    .map(
      (record) =>
        `${record
          .trim()
          .split(/\s*\|\s*/)
          .join("\r\n")}\r\n`,
    )
    .join("");

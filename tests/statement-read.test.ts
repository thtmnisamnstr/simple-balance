import { describe, expect, it } from "vitest";
import {
  decodeStatementBytes,
  detectStatementFormat,
  unreadableFileAdvice,
  type StatementFormat,
} from "../src/shared/statement-file.js";
import { interpretStatement, lineKeys, lineKeysOf, qifDate } from "../src/server/statement-rows.js";
import { readStatement } from "../src/server/statement-worker.js";
import { camtFile, ofxFile, qifFile } from "./support/statement-files.js";

const read = (text: string, format: StatementFormat = detectStatementFormat(text)!) => {
  const found = readStatement({ text, format, maxLines: 1000 });
  return { ...found, ...interpretStatement(found, format) };
};
const rowsOf = (text: string) => read(text).rows.map(({ row }) => row);
const problemsOf = (text: string) => read(text).rows.map(({ problems }) => problems);

describe("telling what a file is", () => {
  it("goes by what the file says", () => {
    const bank = ofxFile([]);
    expect(detectStatementFormat(bank)).toBe("ofx");
    expect(detectStatementFormat(`\uFEFF\r\n\r\n${bank}`)).toBe("ofx");
    expect(detectStatementFormat(ofxFile([], "<INTU.BID>3000"))).toBe("qfx");
    expect(detectStatementFormat('<?xml version="1.0"?>\n<?OFX VERSION="211"?><OFX >')).toBe("ofx");
    expect(detectStatementFormat(camtFile("DE1", []))).toBe("camt053");
    expect(detectStatementFormat("!type:bank \nD1/1/26\nT1\n^")).toBe("qif");
    expect(detectStatementFormat("# made by hand\n#\n!Type:Bank\n")).toBe("qif");
    expect(detectStatementFormat("D01/02/2026\nT-4.00\nPShop\n^\n")).toBe("qif");
    for (const csv of [
      "Date,Amount\n2026-01-01,2",
      "D,T\n1,2\n",
      "<html></html>",
      "# notes\nA,B",
    ]) {
      expect(detectStatementFormat(csv)).toBeNull();
      expect(unreadableFileAdvice(csv)).toBeNull();
    }
  });

  it("says what to do about a file nobody could import", () => {
    const decoded = (...bytes: number[]) => decodeStatementBytes(new Uint8Array(bytes));
    expect(unreadableFileAdvice(decoded(0x50, 0x4b, 3, 4, 0xff))).toMatch(/^This is a compressed/);
    expect(unreadableFileAdvice(decoded(0xd0, 0xcf, 0x11, 0xe0))).toMatch(/^This is a spreadsheet/);
    expect(unreadableFileAdvice("%PDF-1.7\n")).toMatch(/^This is a PDF/);
    expect(unreadableFileAdvice("<OFC><DTD>2</OFC>")).toMatch(/^This is an OFC file/);
  });

  it("believes the bytes over a header about how they are encoded", () => {
    const header = "CHARSET:1252 ";
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(decodeStatementBytes(bytes(`${header}Café`))).toBe(`${header}Café`);
    expect(decodeStatementBytes(new Uint8Array([...bytes(header), 0x43, 0xe9, 0x80]))).toBe(
      `${header}Cé€`,
    );
    expect(decodeStatementBytes(new Uint8Array([0xff, 0xfe, 0x44, 0, 0x31, 0]))).toBe("D1");
  });

  it.each(["utf-16", "UTF-8", "martian"])("reads Windows-1252 that says it is %s", (said) => {
    const header = `<?xml version="1.0" encoding="${said}"?><OFX>`;
    const bytes = new Uint8Array([...new TextEncoder().encode(header), 0x43, 0xe9]);
    expect(decodeStatementBytes(bytes)).toBe(`${header}Cé`);
  });

  it("reads the encoding a file says it is in where it could be", () => {
    const header = '<?xml version="1.0" encoding="iso-8859-2"?>';
    const bytes = new Uint8Array([...new TextEncoder().encode(header), 0xb3]);
    expect(decodeStatementBytes(bytes)).toBe(`${header}ł`);
  });
});

describe("reading an OFX", () => {
  const line = (inside: string) =>
    `<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>1</BANKACCTFROM><BANKTRANLIST><STMTTRN>${inside}</STMTTRN></BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

  it("reads values closed, unclosed, empty, on the next line and in CDATA", () => {
    expect(
      rowsOf(
        line(
          "<TRNTYPE>DEBIT<DTPOSTED>\n\t\t20260302\n<TRNAMT>-12.50</TRNAMT><FITID>A1<CHECKNUM/><NAME></NAME><memo><![CDATA[9TH & <VICTORIA>]]></memo>",
        ),
      ),
    ).toEqual([
      expect.objectContaining({
        date: "2026-03-02",
        amount: "-12.50",
        payee: "9TH & <VICTORIA>",
        bank_reference: "A1",
      }),
    ]);
    expect(
      rowsOf(line("<DTPOSTED>20260302<TRNAMT>1<NAME>9TH & VICTORIA &amp; CO"))[0],
    ).toMatchObject({ payee: "9TH & VICTORIA & CO" });
  });

  it("takes the sign from the amount, whatever kind the bank calls it", () => {
    const [row] = rowsOf(line("<TRNTYPE>DEBIT<DTPOSTED>20260302<TRNAMT>+80.00<NAME>PAYMENT"));
    expect(row).toMatchObject({ amount: "80.00" });
  });

  it("keeps the day the bank wrote, in whatever timezone", () => {
    for (const date of ["20260302", "20260302235959[-8:PST]", "20260302000000.000[+11:AEDT]"]) {
      expect(rowsOf(line(`<DTPOSTED>${date}<TRNAMT>1<NAME>A`))[0]).toMatchObject({
        date: "2026-03-02",
      });
    }
    for (const date of ["00000000", "20260231"]) {
      expect(problemsOf(line(`<DTPOSTED>${date}<TRNAMT>1<NAME>A`))[0]).toEqual([
        expect.objectContaining({ field: "date" }),
      ]);
    }
  });

  it("reads an amount one way or says it could not", () => {
    const amounts = Object.fromEntries(
      ["-19,78", "+150,00", "1,234.56", "1.234,56", "-30.000", "(30.00)", ".50", "1 025,53"].map(
        (raw) => [raw, rowsOf(line(`<DTPOSTED>20260302<TRNAMT>${raw}<NAME>A`))[0]!.amount],
      ),
    );
    expect(amounts).toEqual({
      "-19,78": "-19.78",
      "+150,00": "150.00",
      "1,234.56": "1234.56",
      "1.234,56": "1234.56",
      "-30.000": "-30.000",
      "(30.00)": "-30.00",
      ".50": "0.50",
      "1 025,53": "1025.53",
    });
    for (const raw of [".", "$9", "56.77invalid", "1,234"]) {
      expect(problemsOf(line(`<DTPOSTED>20260302<TRNAMT>${raw}<NAME>A`))[0], raw).toEqual([
        { field: "amount", message: `The amount "${raw}" could not be read as a number.` },
      ]);
    }
  });

  it("survives a list never closed, and leaves out what is pending", () => {
    const open = line("<DTPOSTED>20260302<TRNAMT>1<NAME>A")
      .replace("</BANKTRANLIST>", "")
      .replace("</STMTRS>", "<STMTTRNP><DTTRAN>20260303<TRNAMT>9</STMTTRNP></STMTRS>");
    expect(read(open)).toMatchObject({
      rows: [expect.anything()],
      leftOut: [{ kind: "pending", account: "1", count: 1 }],
    });
  });

  it("does not take a placeholder for a reference", () => {
    for (const id of ["0", "NONREF", "undefined-1"]) {
      expect(
        rowsOf(line(`<DTPOSTED>20260302<TRNAMT>1<FITID>${id}<NAME>A`))[0]!.bank_reference,
      ).toBeUndefined();
    }
  });
});

describe("reading a QIF", () => {
  it("reads each way a program writes a date", () => {
    expect(
      (
        [
          ["6/ 1/94", "MDY"],
          ["3/29' 0", "MDY"],
          ["1/3'2002", "MDY"],
          ["14/12/'08", "DMY"],
          ["12 May 2025", "DMY"],
          ["25 December 2006", "MDY"],
          ["2013/1/5", "YMD"],
          ["20200211", "YMD"],
          ["31/2/2020", "DMY"],
          ["03/25/099Share", "MDY"],
        ] as const
      ).map(([raw, order]) => qifDate(raw, order)),
    ).toEqual([
      "1994-06-01",
      "2000-03-29",
      "2002-01-03",
      "2008-12-14",
      "2025-05-12",
      "2006-12-25",
      "2013-01-05",
      "2020-02-11",
      null,
      null,
    ]);
  });

  it("settles the order of the dates from the file where the file can", () => {
    const dated = (...dates: string[]) =>
      read(qifFile("!Type:Bank", ...dates.map((date) => `D${date} | T1.00 | PA | ^`)));
    expect(dated("03/04/2026", "03/25/2026")).toMatchObject({
      dateFormats: ["MDY"],
      dateExample: null,
    });
    expect(dated("25/03/2026").dateFormats).toEqual(["DMY"]);
    expect(dated("03/04/2026")).toMatchObject({
      dateFormats: ["MDY", "DMY"],
      dateExample: "03/04/2026",
    });
    // Either way it is the same day, so there is nothing to ask.
    expect(dated("04/04/2026").dateFormats).toHaveLength(1);
  });

  it("keeps the last record without its caret, and ends one at two of them", () => {
    expect(
      rowsOf("!type:BANK \rD1/25/2026\rT-1.00\rPOne\r^^\r\rD1/26/2026\rU-2.00\rPTwo"),
    ).toMatchObject([
      { payee: "One", amount: "-1.00" },
      { payee: "Two", amount: "-2.00" },
    ]);
  });

  it("names the account by the opening balance it moves to itself", () => {
    const found = read(
      qifFile(
        "!Type:Bank",
        "D1/13/2026 | T500.00 | POpening Balance | L[Everyday] | ^",
        "D1/14/2026 | T-4.00 | PCafe | LEating out/Holiday | ^",
      ),
    );
    expect(found.rows.map(({ row }) => row)).toEqual([
      {
        account: "Everyday",
        date: "2026-01-14",
        amount: "-4.00",
        payee: "Cafe",
        category: "Eating out/Holiday",
      },
    ]);
    expect(found.openings.get("everyday")).toEqual({ date: "2026-01-13", amount: "500.00" });
  });

  it("joins a transfer both accounts have, and tells two alike apart", () => {
    const move = (to: string, amount: string) => `D1/14/2026 | T${amount} | PMove | L[${to}] | ^`;
    const rows = rowsOf(
      qifFile(
        "!Account | NA | TBank | ^ | !Type:Bank",
        move("B", "-5.00"),
        move("B", "-5.00"),
        move("C", "-7.00"),
        "!Account | NB | TBank | ^ | !Type:Bank",
        move("A", "5.00"),
        move("A", "5.00"),
      ),
    );
    expect(rows).toHaveLength(3);
    expect(rows.map(({ other_account, other_amount }) => [other_account, other_amount])).toEqual([
      ["B", "5.00"],
      ["B", "5.00"],
      ["C", undefined],
    ]);
  });

  it("flags a split that does not come to its total, and changes neither", () => {
    const [found] = read(
      qifFile("!Type:Bank", "D1/14/2026 | T-10.00 | PShop | SFood | $-4.00 | SHome | $-5.00 | ^"),
    ).rows;
    expect(found).toMatchObject({
      row: { amount: "-10.00" },
      problems: [
        {
          field: "legs",
          message: "The parts of this split add up to -9, and the line says -10.00.",
        },
      ],
    });
  });
});

describe("a QIF split with an account in it", () => {
  const splitsOf = (...parts: string[]) =>
    read(
      qifFile(
        "!Account | NChecking | ^ | !Type:Bank",
        ...["2026-03-01 | T-5.00 | LFood", ...parts].map((record) => `D${record} | PBank | ^`),
      ),
    ).splits;

  it("says which splits may be one entry", () => {
    const [payment, ...others] = splitsOf(
      "2026-03-02 | T-300.00 | SInterest | $-200.00 | S[Loan] | $-100.00",
      // One runs against the line, one is all in one place, and one is on itself.
      "2026-03-03 | T-90.00 | SInterest | $10.00 | S[Loan] | $-100.00",
      "2026-03-04 | T-100.00 | SInterest | $0.00 | S[Loan] | $-100.00",
      "2026-03-05 | T-300.00 | SInterest | $-200.00 | S[checking] | $-100.00",
      "2026-03-06 | T-300.00 | SInterest | $-200.00 | SFees | $-100.00",
    );
    expect(others).toEqual([]);
    expect(payment!.row).toMatchObject({ account: "Checking", amount: "-300.00" });
    // The rows it is read apart as, which are the second and third of the file.
    expect(payment!.places).toEqual([1, 2]);
  });
});

describe("reading a camt.053", () => {
  const entry = (inside: string, details = "") =>
    `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Acct><Id><IBAN>de89 3704 0044 0532 0130 00</IBAN></Id><Ccy>EUR</Ccy><Ownr><Nm>Me</Nm></Ownr></Acct><Ntry>${inside}<Sts>BOOK</Sts><BookgDt><Dt>2026-03-02</Dt></BookgDt><NtryDtls>${details}</NtryDtls></Ntry></Stmt></BkToCstmrStmt></Document>`;
  const party = (side: string, name: string, account = "") =>
    `<${side}><Nm>${name}</Nm></${side}>${account ? `<${side}Acct><Id><IBAN>${account}</IBAN></Id></${side}Acct>` : ""}`;

  it("names whoever is at the other end, never the account's own side", () => {
    const paid = entry(
      '<Amt Ccy="EUR">5.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><AcctSvcrRef>REF-1</AcctSvcrRef>',
      `<TxDtls><RltdPties>${party("Dbtr", "Me", "DE89370400440532013000")}${party("Cdtr", "PayFlow", "FR7630006000011234567890189")}<UltmtCdtr><Nm>Bookshop</Nm></UltmtCdtr></RltdPties></TxDtls>`,
    );
    expect(rowsOf(paid)).toEqual([
      expect.objectContaining({
        account: "DE89370400440532013000",
        amount: "-5.00",
        payee: "Bookshop",
        notes: "Through PayFlow",
        bank_reference: "REF-1",
      }),
    ]);
    // Sent back: the money came in, and the shop is still the creditor.
    const returned = entry(
      '<Amt Ccy="EUR">5.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><RvslInd>true</RvslInd>',
      `<TxDtls><RltdPties>${party("Dbtr", "Me")}${party("Cdtr", "Bookshop")}</RltdPties></TxDtls>`,
    );
    expect(rowsOf(returned)).toEqual([
      expect.objectContaining({ amount: "5.00", payee: "Bookshop" }),
    ]);
  });

  it("shows a batch as its parts only where they come to it", () => {
    const part = (name: string, amount: string) =>
      `<TxDtls><AmtDtls><TxAmt><Amt Ccy="EUR">${amount}</Amt></TxAmt></AmtDtls><RltdPties>${party("Cdtr", name)}</RltdPties></TxDtls>`;
    const batch = (total: string) =>
      entry(
        `<Amt Ccy="EUR">${total}</Amt><CdtDbtInd>DBIT</CdtDbtInd>`,
        part("Ann", "2.00") + part("Ben", "3.00"),
      );
    const [whole] = rowsOf(batch("5.00"));
    expect(whole).toMatchObject({ amount: "-5", payee: "2 payments" });
    expect(JSON.parse(whole!.split!)).toEqual([
      { category: "", amount: "-2.00", note: "Ann" },
      { category: "", amount: "-3.00", note: "Ben" },
    ]);
    expect(rowsOf(batch("5.50"))[0]).not.toHaveProperty("split");
  });

  it("asks rather than guessing where an amount has two answers or none", () => {
    expect(problemsOf(entry('<Amt Ccy="EUR">5.00</Amt>'))[0]).toEqual([
      {
        field: "type",
        message: "The file does not say whether this came in or went out.",
      },
    ]);
    for (const amount of ["-5.00", "5,00"]) {
      expect(
        problemsOf(entry(`<Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>DBIT</CdtDbtInd>`))[0],
      ).toEqual([
        { field: "amount", message: `The amount "${amount}" could not be read as a number.` },
      ]);
    }
  });

  it("keeps two accounts under one number apart, by their type or their bank", () => {
    const lines = [{ date: "2026-03-02", amount: "1.00", id: "A" }];
    const both = ofxFile([
      { account: "123456", lines },
      { account: "123456", lines },
    ]);
    const second = (written: string, instead: string) => {
      const at = both.lastIndexOf(written);
      return both.slice(0, at) + instead + both.slice(at + written.length);
    };
    const names = (text: string) => rowsOf(text).map(({ account }) => account);
    expect(names(both)).toEqual(["123456", "123456"]);
    expect(names(second("<ACCTTYPE>CHECKING", "<ACCTTYPE>SAVINGS"))).toEqual([
      "123456 CHECKING",
      "123456 SAVINGS",
    ]);
    expect(names(second("<BANKID>123", "<BANKID>456"))).toEqual(["123456 123", "123456 456"]);
  });

  it("keeps two currencies under one number apart", () => {
    const one = (currency: string) =>
      camtFile("CH9300762011623852957", [{ date: "2026-03-02", amount: "1.00", name: "A" }], {
        currency,
      });
    const [, statement] = /<BkToCstmrStmt>([\s\S]*)<\/BkToCstmrStmt>/.exec(one("USD"))!;
    const both = one("CHF").replace("</BkToCstmrStmt>", `${statement}</BkToCstmrStmt>`);
    expect(rowsOf(both).map(({ account }) => account)).toEqual([
      "CH9300762011623852957 CHF",
      "CH9300762011623852957 USD",
    ]);
  });

  it("leaves a document's own entities as they are written", () => {
    const bomb = entry(
      '<Amt Ccy="EUR">1.00</Amt><CdtDbtInd>CRDT</CdtDbtInd>',
      `<TxDtls><RltdPties>${party("Dbtr", "&secret;")}</RltdPties></TxDtls>`,
    ).replace("<Document", '<!DOCTYPE x [<!ENTITY secret SYSTEM "file:///etc/passwd">]><Document');
    expect(rowsOf(bomb)[0]).toMatchObject({ payee: "&secret;" });
  });
});

describe("what a bank says an account held", () => {
  const coveredBy = (text: string) => Object.fromEntries(read(text).covered);
  const ofx = (inside: string) =>
    `<OFX><STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>1</BANKACCTFROM><BANKTRANLIST><DTEND>20260331<STMTTRN><DTPOSTED>20260302<TRNAMT>-5</STMTTRN></BANKTRANLIST>${inside}</STMTRS></OFX>`;
  const march = { from: "2026-03-02", through: "2026-03-02" };

  it("takes an OFX's booked balance on its own day, and never what is available", () => {
    const available = "<AVAILBAL><BALAMT>900<DTASOF>20260415</AVAILBAL>";
    const booked = "<LEDGERBAL><BALAMT>-1,234.56<DTASOF>20260408120000[-5:EST]</LEDGERBAL>";
    const balance = { date: "2026-04-08", amount: "-1234.56" };
    expect(coveredBy(ofx(booked + available))).toEqual({ "1": { ...march, balance } });
    expect(coveredBy(ofx(available + booked))).toEqual({ "1": { ...march, balance } });
    expect(coveredBy(ofx(available))).toEqual({ "1": march });
  });

  it("has no balance where the bank wrote none it could mean", () => {
    for (const written of [
      "<BALAMT><DTASOF>20260331",
      "<BALAMT/><DTASOF/>",
      "<BALAMT>5<DTASOF>00000000",
      "<BALAMT>5<DTASOF>20260231",
      "<BALAMT>5<DTASOF>30/06/2025",
      "<BALAMT>R$ 5.326,43<DTASOF>20260331",
      "<BALAMT>5",
    ]) {
      expect(coveredBy(ofx(`<LEDGERBAL>${written}</LEDGERBAL>`)), written).toEqual({ "1": march });
    }
  });

  it("goes by the latest of several statements, whichever comes first", () => {
    const statement = (amount: string, day: string) =>
      `<STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>1</BANKACCTFROM><LEDGERBAL><BALAMT>${amount}<DTASOF>${day}</LEDGERBAL></STMTRS>`;
    const file = `<OFX>${statement("2", "20260331")}${statement("1", "20260228")}</OFX>`;
    expect(coveredBy(file)).toEqual({
      "1": { from: null, through: null, balance: { date: "2026-03-31", amount: "2" } },
    });
  });

  it("does not take the word of a file this product wrote", () => {
    const booked = "<LEDGERBAL><BALAMT>5<DTASOF>20260331</LEDGERBAL>";
    const file = ofx(booked).replace("<OFX>", "<OFX><FI><ORG>Simple Balance</FI>");
    expect(coveredBy(file)).toEqual({ "1": march });
  });

  const statement = (days: string, line = "") =>
    `<STMTRS><CURDEF>USD<BANKACCTFROM><ACCTID>1</BANKACCTFROM><BANKTRANLIST>${days}${line}</BANKTRANLIST></STMTRS>`;

  it("takes the days an OFX says it is for, over several of its statements", () => {
    const line = "<STMTTRN><DTPOSTED>20260302<TRNAMT>-5</STMTTRN>";
    const said = "<DTSTART>20260301000000[-5:EST]<DTEND>20260331";
    expect(coveredBy(`<OFX>${statement(said, line)}</OFX>`)).toEqual({
      "1": { ...march, covers: { from: "2026-03-01", through: "2026-03-31" } },
    });
    const april = statement("<DTSTART>20260401<DTEND>20260430");
    expect(coveredBy(`<OFX>${april}${statement(said, line)}</OFX>`)).toEqual({
      "1": { ...march, covers: { from: "2026-03-01", through: "2026-04-30" } },
    });
  });

  it("goes by the lines where an OFX's days say nothing, or are our own", () => {
    const line = "<STMTTRN><DTPOSTED>20260302<TRNAMT>-5</STMTTRN>";
    for (const days of [
      "",
      "<DTEND>20260331",
      "<DTSTART>20260301",
      "<DTSTART>19700101<DTEND>20260331",
      "<DTSTART>20260331<DTEND>20260301",
      "<DTSTART>20260231<DTEND>20260331",
    ]) {
      expect(coveredBy(`<OFX>${statement(days, line)}</OFX>`), days).toEqual({ "1": march });
    }
    const ours = statement("<DTSTART>20260301<DTEND>20260331", line);
    expect(coveredBy(`<OFX><FI><ORG>Simple Balance</FI>${ours}</OFX>`)).toEqual({ "1": march });
  });

  const balance = (code: string, amount: string, day: string, { way = "CRDT", part = "" } = {}) =>
    `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry>${part ? `<SubTp><Cd>${part}</Cd></SubTp>` : ""}</Tp><Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>${way}</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>`;
  const camt = (inside: string, header = "") =>
    `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt>${header}<Stmt><Acct><Id><IBAN>DE1</IBAN></Id><Ccy>EUR</Ccy></Acct>${inside}</Stmt></BkToCstmrStmt></Document>`;

  it("takes a camt.053's closing booked balance, and no other", () => {
    const closing = balance("CLBD", "12.50", "2026-03-31", { way: "DBIT" });
    const others =
      balance("OPBD", "1", "2026-03-01") +
      balance("CLAV", "500", "2026-03-31") +
      balance("FWAV", "600", "2026-04-02");
    for (const file of [camt(closing + others), camt(others + closing)]) {
      expect(coveredBy(file)).toEqual({
        de1: { from: null, through: null, balance: { date: "2026-03-31", amount: "-12.50" } },
      });
    }
    expect(coveredBy(camt(others))).toEqual({});
  });

  it("offers no balance off a page that is not the last", () => {
    const closing = balance("CLBD", "12.50", "2026-03-31");
    const page = (last: string) => `<StmtPgntn><LastPgInd>${last}</LastPgInd></StmtPgntn>`;
    const message = (last: string) =>
      `<GrpHdr><MsgPgntn><LastPgInd>${last}</LastPgInd></MsgPgntn></GrpHdr>`;
    const none = [
      camt(balance("CLBD", "12.50", "2026-03-31", { part: "INTM" })),
      camt(balance("ITBD", "12.50", "2026-03-31")),
      camt(page("false") + closing),
      camt(closing + page("false")),
      camt(closing, message("false")),
    ];
    for (const file of none) expect(coveredBy(file)).toEqual({});
    for (const file of [camt(page("true") + closing), camt(closing, message("true"))]) {
      expect(coveredBy(file)["de1"]?.balance).toEqual({ date: "2026-03-31", amount: "12.50" });
    }
  });

  it("takes the days a camt.053 says it is for, and not off one page of several", () => {
    const days =
      "<FrToDt><FrDtTm>2026-03-01T00:00:00+01:00</FrDtTm><ToDtTm>2026-03-31T23:59:59+02:00</ToDtTm></FrToDt>";
    const closing = balance("CLBD", "12.50", "2026-03-31");
    const entry =
      '<Ntry><Amt Ccy="EUR">5</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-03-02</Dt></BookgDt></Ntry>';
    const covers = { from: "2026-03-01", through: "2026-03-31" };
    expect(coveredBy(camt(days + closing))["de1"]).toMatchObject({ covers });
    expect(coveredBy(camt(days + entry))).toEqual({ de1: { ...march, covers } });
    const page = (number: number, last: boolean) =>
      `<PgNb>${number}</PgNb><LastPgInd>${last}</LastPgInd>`;
    for (const [number, last] of [
      [1, false],
      [2, true],
    ] as const) {
      const ofStatement = `<StmtPgntn>${page(number, last)}</StmtPgntn>`;
      const ofMessage = `<GrpHdr><MsgPgntn>${page(number, last)}</MsgPgntn></GrpHdr>`;
      expect(coveredBy(camt(ofStatement + days + entry))).toEqual({ de1: march });
      expect(coveredBy(camt(days + entry, ofMessage))).toEqual({ de1: march });
    }
    expect(coveredBy(camt(`<StmtPgntn>${page(1, true)}</StmtPgntn>${days}${entry}`))).toEqual({
      de1: { ...march, covers },
    });
  });

  it("covers the account a QIF is of, and not the one a transfer names", () => {
    const file = qifFile(
      "!Account | NChecking | ^",
      "!Type:Bank | D3/2/26 | T-5 | PShop | ^ | D3/20/26 | T-50 | L[Savings] | ^",
    );
    expect(coveredBy(file)).toEqual({ checking: { from: "2026-03-02", through: "2026-03-20" } });
  });
});

describe("a file that was cut short", () => {
  const lines = [
    { date: "2026-03-02", amount: "-12.50", id: "A1", name: "Shop" },
    { date: "2026-03-03", amount: "9", id: "A2", name: "Work" },
  ];
  const ofx = ofxFile([
    { account: "1", lines },
    { account: "2", lines },
  ]);
  const camt = camtFile("DE89370400440532013000", lines);
  const prefixed = camt.replaceAll(/<(\/?)(?=[A-Z])/g, "<$1ns2:");
  const enveloped = camt
    .replace("<Document", "<BizMsgEnvlp><AppHdr><Fr>A</Fr></AppHdr><Document")
    .concat("</BizMsgEnvlp>");
  const whole = {
    "an OFX": ofx,
    "a QFX": ofxFile([{ account: "1", lines }], "<INTU.BID>3000"),
    "an OFX in small letters": ofx.toLowerCase().replace(/^ofxheader/, "OFXHEADER"),
    "an OFX whose lists and statements never close": ofx.replaceAll(
      /<\/(?:BANKTRANLIST|STMTRS|STMTTRNRS|BANKMSGSRSV1)>/g,
      "",
    ),
    "an OFX that closes nothing": ofx.replaceAll(/<\/\w+>/g, ""),
    "two OFX documents": `${ofx}\r\n\r\n${ofx}`,
    "an OFX with what an old program ends a file with": `${ofx}\r\n\u001a`,
    "a camt.053": camt,
    "a camt.053 with a prefix on every tag": prefixed,
    "a camt.053 in an envelope": enveloped,
    "two camt.053 documents": `${camt}\n${camt}`,
  };

  it.each(Object.entries(whole))("is not what %s is", (_, text) => {
    expect(read(text)).toMatchObject({ lineCount: expect.any(Number), endsEarly: false });
    expect(read(text).rows.length).toBeGreaterThan(0);
  });

  it.each(["an OFX", "two OFX documents", "a camt.053", "a camt.053 in an envelope"] as const)(
    "is known wherever %s was cut",
    (name) => {
      const text = whole[name];
      const last = text.trimEnd().length;
      const from = Math.max(text.indexOf("</"), text.lastIndexOf("OFXHEADER:"));
      const first = text.indexOf(">", text.indexOf("</", from));
      const missed: number[] = [];
      for (let at = first + 1; at < last; at++) {
        const cut = text.slice(0, at);
        // Between two documents there is nothing to say a second was coming.
        const between = name === "two OFX documents" && !/<OFX>/.test(cut.slice(from));
        if (!between && !read(cut, detectStatementFormat(text)!).endsEarly) missed.push(at);
      }
      expect(missed).toEqual([]);
    },
  );

  it("is not guessed at for a QIF, which has no end to miss", () => {
    const qif = qifFile("!Type:Bank | D1/2/2026 | T-1234.50 | PShop | ^");
    for (let at = 12; at <= qif.length; at++) {
      expect(read(qif.slice(0, at), "qif").endsEarly).toBe(false);
    }
  });
});

describe("the same line in two files", () => {
  const row = { account: "One", date: "2026-03-02", amount: "-5.00", payee: "Cafe" };
  const bank = { format: "ofx", own: false } as const;

  it("needs the day and the amount beside a bank's reference, and not beside ours", () => {
    const given = { ...row, bank_reference: "1" };
    const later = { ...given, date: "2026-03-09" };
    expect(lineKeys(given, bank)).not.toEqual(lineKeys(later, bank));
    const ours = { format: "ofx", own: true } as const;
    expect(lineKeys(given, ours)).toEqual(lineKeys(later, ours));
  });

  it("goes by the words where there is no reference", () => {
    expect(lineKeys(row, bank)).not.toEqual(lineKeys({ ...row, payee: "Bar" }, bank));
    expect(lineKeysOf(row, bank)).toEqual(expect.arrayContaining(lineKeys(row, bank)));
  });

  it("sees one QIF transfer in the file of either account", () => {
    const qif = { format: "qif", own: false } as const;
    const from = { ...row, other_account: "Two" };
    const into = { account: "One", other_account: "Two", date: row.date, other_amount: "5.00" };
    expect(lineKeys(from, qif)).toEqual(lineKeys(into, qif));
  });
});

import { describe, expect, it } from "vitest";
import {
  csvEntries,
  csvProgramOf,
  csvRowCurrency,
  csvStatusValues,
  feeIsNegative,
  findCsvTable,
  outIsUnsigned,
  readCsvLayout,
  suggestCsvLayout,
} from "../src/server/csv-layout.js";
import { parseCsvFile } from "../src/server/csv-parse.js";
import { readCsv } from "../src/server/csv-worker.js";
import { csvFileLine, normalizeCsvRows, type CsvMapping } from "../src/shared/csv.js";

/**
 * Small files with the headings real ones have. The exports themselves are
 * somebody else's and are not kept here.
 */
const lines = (...rows: string[]) => rows.join("\n");

function read(file: string, mapped?: string[]) {
  const { csv, delimiter, linesAbove } = findCsvTable(file, mapped);
  return { ...readCsv({ csv, delimiter, maxRows: 100 }), linesAbove };
}

/** A file read as somebody who agreed with every guess would have it read. */
function guessed(file: string, more: Partial<CsvMapping> = {}) {
  const { headers, rows } = read(file);
  const { mapping, ...rest } = suggestCsvLayout(headers, rows);
  const full = { ...mapping, ...more } as CsvMapping;
  const { dateFormats, decimalSeparators } = readCsvLayout(rows, full);
  const options = {
    mapping: full,
    dateFormat: dateFormats[0]!,
    decimalSeparator: decimalSeparators[0]!,
  };
  const entries = csvEntries(rows, headers, options);
  const drafts = normalizeCsvRows(entries.rows, { ...options, defaultAccountId: "account" });
  return {
    ...rest,
    ...entries,
    mapping,
    dateFormats,
    said: drafts.map(({ draft, partial, issues }) => {
      const entry = (draft ?? partial) as Record<string, unknown>;
      return [entry.type, entry.date, entry.payee, entry.amount, ...issues.map((i) => i.field)];
    }),
  };
}

describe("where a file's headings are", () => {
  it("finds them below what a bank puts first, and hands that back", () => {
    const file = lines(
      "Account Statement - (@sam)",
      "Account Activity",
      ",ID,Datetime,Type,Status,Note,From,To,Amount (total),Amount (fee)",
      ",417,2026-10-03T12:00:00,Payment,Complete,Rent,Sam,Alex,- $650.00,",
    );
    const { linesAbove, headers, rows } = read(file);
    expect(linesAbove).toEqual(["Account Statement - (@sam)", "Account Activity"]);
    expect(headers).toContain("Amount (total)");
    expect(rows).toHaveLength(1);
  });

  it("finds them whatever the file separates its columns with", () => {
    const file = lines(
      '"Girokonto";"DE00"',
      "",
      '"Buchungsdatum";"Status";"Zahlungsempfänger*in";"Betrag (€)"',
      '"22.10.26";"Gebucht";"Bäckerei";"-3,20 €"',
    );
    expect(read(file)).toMatchObject({ delimiter: ";", linesAbove: ['"Girokonto";"DE00"', ""] });
  });

  it("finds headings in a language nobody listed by their shape", () => {
    const file = lines("Tiliote", "Pvm,Saaja,Summa", "2026-01-02,Kauppa,-12.50");
    expect(read(file).headers).toEqual(["Pvm", "Saaja", "Summa"]);
  });

  it("reads our own export whatever is in its notes", () => {
    const own = lines(
      "simple_balance_format,date,payee,notes",
      'simple-balance-csv-1,2026-01-02,Market,"milk; eggs; bread"',
      'simple-balance-csv-1,2026-01-03,Market,"eggs; 2.50; bread"',
    );
    expect(read(own)).toMatchObject({ delimiter: ",", linesAbove: [], rowCount: 2 });
  });

  it("looks no further than a first line as wide as the rest", () => {
    const file = lines(
      "Pvm,Saaja,Viesti",
      "2026-01-02,Kauppa,maito; munat; leipä",
      "2026-01-03,Kauppa,munat; 2.50; leipä",
    );
    expect(read(file)).toMatchObject({ headers: ["Pvm", "Saaja", "Viesti"], linesAbove: [] });
  });

  it("puts headings on a file that starts with its first transaction, and keeps that", async () => {
    for (const [ending, file] of [
      ["\n", ['"01/15/2026","-5.75","*","","STORE"', '"01/14/2026","-120.00","*","","FUEL"']],
      ["\r\n", ["15.01.2026;STORE;-5,75", "16.01.2026;FUEL;-120,00"]],
      ["\r", ["01/15/2026,STORE,5.75,,94.25", "01/16/2026,PAY,,100.00,194.25"]],
    ] as const) {
      const { headers, rows, linesAbove } = await parseCsvFile(file.join(ending), 10);
      expect(headers.slice(0, 3)).toEqual(["Column 1", "Column 2", "Column 3"]);
      expect(rows).toHaveLength(2);
      expect(rows[0]!["Column 1"]).toMatch(/15/);
      expect(linesAbove).toEqual([]);
    }
    // Sent back by the names it was given, and by a client from before they were.
    const file = lines("01/15/2026,STORE,-5.75", "01/16/2026,FUEL,-9.00,x");
    const again = await parseCsvFile(file, 10, ["Column 1", "Column 2", "Column 3"]);
    expect(again.rowCount).toBe(2);
    expect(again.errors.map((error) => csvFileLine(error))).toEqual([2]);
    expect((await parseCsvFile(file, 10, ["01/15/2026", "-5.75"])).rowCount).toBe(1);
  });

  it("puts none above headings it does not know, or below a line that is not an entry", () => {
    expect(read(lines("Pvm,Saaja,Summa", "2026-01-02,Kauppa,-1.00")).headers[0]).toBe("Pvm");
    expect(read(lines("2026-01-31,100.00,Saldo", "Pvm,Saaja,Summa")).headers[0]).toBe("2026-01-31");
    const summary = ["2026-01-01;100.00", "2026-01-31;90.00"];
    const under = ["Pvm;Saaja;Viesti;Summa;Saldo", "2026-01-02;Kauppa;maito;-10.00;90.00"];
    expect(read(lines(...summary, ...under))).toMatchObject({
      headers: ["Pvm", "Saaja", "Viesti", "Summa", "Saldo"],
      linesAbove: summary,
    });
  });

  // What worked before any of this was looked for has to be read the same way.
  it("leaves a file alone whose first line will do, or that is already mapped", () => {
    const plain = lines("When,Who,How much", "2026-01-02,Shop,-1.00", "Date,Payee,Amount");
    expect(read(plain, ["When", "Who", "How much"]).linesAbove).toEqual([]);
    expect(read(lines("Date,Payee,Amount", "2026-01-02,Shop,-1.00")).linesAbove).toEqual([]);
  });
});

describe("what a file's columns are guessed to be", () => {
  it.each([
    [
      "Chase",
      "Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #",
      "DEBIT,09/30/2026,ZELLE PAYMENT TO SAM,-45.00,CHASE_TO_PARTNERFI,100.00,,",
      ["withdrawal", "2026-09-30", "ZELLE PAYMENT TO SAM", "45.00"],
    ],
    [
      "Capital One 360",
      "Account Number,Transaction Description,Transaction Date,Transaction Type,Transaction Amount",
      '5678,Payroll,09/26/26,Credit,"2,500.00"',
      ["deposit", "2026-09-26", "Payroll", "2500.00"],
    ],
    [
      "Discover",
      "Trans. Date,Post Date,Description,Amount,Category",
      "09/27/2026,09/28/2026,PEACOCK TV,7.99,Services",
      ["withdrawal", "2026-09-28", "PEACOCK TV", "7.99"],
    ],
    [
      "Apple Card",
      "Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By",
      "09/28/2026,09/29/2026,UBER *EATS,Uber Eats,Restaurants,Purchase,23.45,Sam",
      ["withdrawal", "2026-09-28", "Uber Eats", "23.45"],
    ],
    [
      "ING in the Netherlands",
      '"Datum";"Naam / Omschrijving";"Af Bij";"Bedrag (EUR)";"Mededelingen"',
      '"20260302";"Kwik-E-Mart";"Af";"29,55";"Pas 1"',
      ["withdrawal", "2026-03-02", "Kwik-E-Mart", "29.55"],
    ],
    [
      "Nationwide",
      "Date,Transactions,Description,Paid out,Paid in,Balance",
      "02 Oct 2026,Visa,Example Shop,£12.50,,£100.00",
      ["withdrawal", "2026-10-02", "Example Shop", "12.50"],
    ],
    [
      "Schwab",
      "Date,Status,Type,CheckNumber,Description,Withdrawal,Deposit,RunningBalance",
      "08/17/2022 as of 08/16/2022,Posted,DEPOSIT,,Deposit Mobile Banking,,$20.00,$20.00",
      ["deposit", "2022-08-17", "Deposit Mobile Banking", "20.00"],
    ],
  ])("reads %s with nothing to correct", (_, headings, row, entry) => {
    expect(guessed(lines(headings, row, row)).said[0]).toEqual(entry);
  });

  it("brings in only the rows whose status says the money moved", () => {
    const { mapping, said, notMoved } = guessed(
      lines(
        "Type,Completed Date,Description,Amount,Fee,Currency,State",
        "CARD,2026-10-02 12:41:00,Amazon,-45.99,0.00,EUR,COMPLETED",
        "CARD,2026-10-03 12:41:00,Hotel,-90.00,0.00,EUR,PENDING",
        "CARD,2026-10-04 12:41:00,Taxi,-9.00,0.00,EUR,REVERTED",
      ),
    );
    expect(mapping).toMatchObject({ status: "State", statusMoved: ["COMPLETED"] });
    expect(said).toEqual([["withdrawal", "2026-10-02", "Amazon", "45.99"]]);
    expect(notMoved).toBe(2);
  });

  // A word nobody has seen is a row somebody can look at in the queue.
  it("maps no status where every value might be money that moved", () => {
    const { mapping } = guessed(
      lines("Date,Payee,Amount,Status", "2026-01-02,Shop,-1.00,Posted", "2026-01-03,Shop,-2.00,Q7"),
    );
    expect(mapping.status).toBeUndefined();
  });

  it("takes a bank reference only from a column where no value repeats", () => {
    const file = (second: string) =>
      lines(
        "Date,Payee,Amount,Reference",
        "2026-01-02,Shop,-1.00,A1",
        `2026-01-03,Shop,-2.00,${second}`,
      );
    expect(guessed(file("A2")).mapping.externalId).toBe("Reference");
    expect(guessed(file("A1")).mapping.externalId).toBeUndefined();
  });

  it("reads who it was with from the description where the merchant is mostly blank", () => {
    const { mapping } = guessed(
      lines(
        "TransferWise ID,Date,Amount,Currency,Description,Merchant",
        "T-1,15-10-2026,-650.00,GBP,Sent money to Oak Lettings,",
        "T-2,14-10-2026,-1.37,GBP,Wise charges,",
        "T-3,13-10-2026,-20.31,GBP,Card transaction,Café Lumière",
      ),
    );
    expect(mapping.payee).toBe("Description");
  });

  it.each([
    ["one column of words", "Date,Description,Amount", "2026-01-02,Shop,-1.00", "Description"],
    ["a name beside a memo", "Date,Name,Memo,Amount", "2026-01-02,Shop,Card 1,-1.00", "Name"],
    [
      "a column that says debit or credit",
      "Details,Posting Date,Description,Amount",
      "DEBIT,09/30/2026,Shop,-1.00",
      "Description",
    ],
    [
      "a merchant that is mostly blank",
      "Date,Merchant,Description,Amount",
      "2026-01-02,,Shop,-1.00",
      "Description",
    ],
  ])("offers one column for one field, given %s", (_, headings, row, payee) => {
    const { mapping } = guessed(lines(headings, row));
    expect(mapping.payee).toBe(payee);
    expect(mapping.description).toBe(headings.includes("Memo") ? "Memo" : undefined);
  });

  // 1.500 is one and a half or fifteen hundred, and a file of whole amounts
  // from Germany has nothing else in it to say which.
  it("leaves the decimal mark to a person where every amount reads both ways", () => {
    const { headers, rows } = read(
      lines("Date;Payee;Amount", "01/10/2026;RND-Miete;-1.500", "02/10/2026;RND-Markt;-20"),
    );
    const { mapping } = suggestCsvLayout(headers, rows);
    expect(readCsvLayout(rows, mapping).decimalSeparators).toEqual([".", ","]);
  });

  it("points at a column of fees and never maps it by itself", () => {
    const { mapping, feeColumn } = guessed(
      lines(
        "id,created,description,amount,currency,fee",
        "ch_1,2026-02-03 10:00,Ticket,25.00,cad,1.03",
      ),
    );
    expect(feeColumn).toBe("fee");
    expect(mapping.fee).toBeUndefined();
  });

  it("goes by the column that says which way, one reversal with a minus or not", () => {
    const file = lines(
      "Date,Payee,Debit/Credit,Amount",
      "2026-01-02,Shop,Debit,12.50",
      "2026-01-03,Work,Credit,900.00",
      "2026-01-04,Shop,Debit,-1.00",
    );
    const { mapping } = guessed(file);
    expect(mapping.direction).toBe("Debit/Credit");
    const { rows } = read(file);
    const options = {
      mapping: mapping as CsvMapping,
      dateFormat: "YMD",
      decimalSeparator: ".",
    } as const;
    expect(outIsUnsigned(rows, options)).toBe(true);
    const drafts = normalizeCsvRows(rows, {
      ...options,
      outUnsigned: true,
      defaultAccountId: "account",
    });
    expect(
      drafts.map(({ draft, partial, issues }) => [(draft ?? partial)!.type, issues.length]),
    ).toEqual([
      ["withdrawal", 0],
      ["deposit", 0],
      [undefined, 1],
    ]);
  });

  it("reads a word beside the figure the same way, and asks only where there is none", () => {
    const { headers, rows } = read(
      lines("Date,Payee,Amount", "2026-01-02,Shop,500.00 DR", "2026-01-03,Pay,20.00 CR"),
    );
    const { mapping } = suggestCsvLayout(headers, rows);
    expect(readCsvLayout(rows, mapping).neverNegative).toBe(false);
    expect(guessed(lines("Date,Payee,Amount", "2026-01-02,Shop,500.00 DR")).said).toEqual([
      ["withdrawal", "2026-01-02", "Shop", "500.00"],
    ]);
  });

  it("judges a status the last file did not have for itself", () => {
    const { rows } = read(
      lines("State", "Completed", "Settled", "Pending", "Held for review", "Cancelled"),
    );
    const moved = csvStatusValues(rows, "State", ["Completed"], ["Held for review"]);
    expect(moved.flatMap((status) => (status.moved ? [status.value] : []))).toEqual([
      "Completed",
      "Settled",
    ]);
    expect(csvStatusValues(rows, "State", ["Completed"]).filter((each) => each.moved)).toHaveLength(
      1,
    );
  });

  it("says when nothing in the file tells money in from money out", () => {
    const { headers, rows } = read(
      lines("Date,Payee,Amount", "2026-01-02,Shop,1.00", "2026-01-03,Pay,2.00"),
    );
    const { mapping } = suggestCsvLayout(headers, rows);
    expect(readCsvLayout(rows, mapping).neverNegative).toBe(true);
    expect(readCsvLayout(rows, { ...mapping, direction: "Payee" }).neverNegative).toBe(false);
  });
});

describe("rows that are not one entry each", () => {
  const stripe = lines(
    "id,created,description,amount,fee,net",
    "ch_1,2026-02-03 10:00,Ticket,25.00,1.03,23.97",
    "ch_2,2026-02-04 10:00,Free ticket,0.00,0.00,0.00",
    "fee_1,2026-02-05 10:00,Monthly plan,0.00,5.00,-5.00",
  );

  it("adds a row for each fee, and keeps none for a row that is only a fee", () => {
    const { rows, fees } = guessed(stripe, { fee: "fee", feeCategory: "Card fees" });
    expect(rows.map((row) => [row.id, fees.has(row)])).toEqual([
      ["ch_1", false],
      ["ch_1", true],
      ["ch_2", false],
      ["fee_1", true],
    ]);
  });

  // A blank amount beside a fee is a fee. One nobody can read is an amount.
  it("keeps a row whose amount cannot be read beside the fee charged on it", () => {
    const { said } = guessed(
      lines("Date,Payee,Amount,Fee", "2026-02-01,Shop,-12.34.56,2.50", "2026-02-02,Bank,,1.00"),
      { fee: "Fee", feeCategory: "Bank fees" },
    );
    expect(said.map(([, date, , , ...issues]) => [date, issues[0]])).toEqual([
      ["2026-02-01", "amount"],
      ["2026-02-01", "amount"],
      ["2026-02-02", "amount"],
    ]);
  });

  it("takes whichever sign most fees have to be a charge", () => {
    const { rows } = read(stripe);
    expect(feeIsNegative(rows, "fee", ".")).toBe(false);
    const paypal = read(
      lines(
        "Date,Name,Gross,Fee",
        "10/05/2026,Sam,100.00,-3.79",
        "10/06/2026,Sam,50.00,-2.00",
        "10/07/2026,Sam,-50.00,2.00",
      ),
    );
    expect(feeIsNegative(paypal.rows, "Fee", ".")).toBe(true);
  });

  it("leaves out a line with neither a day nor an amount, but never a whole file", () => {
    const file = lines(
      "Date,Payee,Amount,Balance",
      ",Opening,,100.00",
      "2026-01-02,Shop,-1.00,99.00",
    );
    expect(guessed(file)).toMatchObject({
      notEntries: 1,
      said: [["withdrawal", "2026-01-02", "Shop", "1.00"]],
    });
    const { headers, rows } = read(file);
    const misspelled = {
      mapping: { date: "Dat", payee: "Payee", amount: "Amoun" },
      dateFormat: "YMD",
      decimalSeparator: ".",
    } as const;
    expect(csvEntries(rows, headers, misspelled)).toMatchObject({ notEntries: 0 });
    expect(csvEntries(rows, headers, misspelled).rows).toHaveLength(2);
  });
});

describe("the programs whose exports are known", () => {
  const ynab = lines(
    '"Account","Flag","Date","Payee","Category Group/Category","Category Group","Category","Memo","Outflow","Inflow","Cleared"',
    '"Visa","","01/02/2026","Starting Balance","","","","",$450.00,$0.00,"Cleared"',
    '"Visa","","01/20/2026","Transfer : Checking","","","","",$0.00,$100.00,"Cleared"',
    '"Visa","","01/21/2026","Market","Food: Groceries","Food","Groceries","",$20.00,$0.00,"Cleared"',
  );
  const actual = lines(
    "Account,Date,Payee,Notes,Category_Group,Category,Amount,Split_Amount,Cleared",
    "Card,2026-01-12,Big Store,,,,0,-100,Cleared",
    "Card,2026-01-12,Big Store,(SPLIT 1 OF 2) food,Usual,Groceries,-60,0,Cleared",
    "Card,2026-01-12,Big Store,(SPLIT 2 OF 2) soap,Usual,Household,-40,0,Cleared",
    "Card,2026-01-01,Starting Balance,,,Starting Balances,-250,0,Reconciled",
  );

  it("says which of YNAB's rows is what an account held before them", () => {
    const { program, openings, said } = guessed(ynab);
    expect(program?.id).toBe("ynab");
    expect(openings).toMatchObject([{ date: "2026-01-02", amount: "-450.00" }]);
    // Still a row, for an account that turns out not to start there.
    expect(said).toEqual([
      ["withdrawal", "2026-01-02", "Starting Balance", "450.00"],
      ["deposit", "2026-01-20", "Transfer : Checking", "100.00"],
      ["withdrawal", "2026-01-21", "Market", "20.00"],
    ]);
  });

  it("reads the parts of an Actual split and not the total beside them", () => {
    const { program, openings, said } = guessed(actual);
    expect(program?.id).toBe("actual");
    expect(openings).toMatchObject([{ date: "2026-01-01", amount: "-250" }]);
    expect(said.map(([, , , amount]) => amount)).toEqual(["60", "40", "250"]);
  });

  it("does not take a starting balance it cannot read for a balance of nothing", () => {
    const { openings, said } = guessed(ynab.replace("$450.00,$0.00", '"1,23,456.78",$0.00'));
    expect(openings).toEqual([]);
    expect(said[0]).toEqual([
      "withdrawal",
      "2026-01-02",
      "Starting Balance",
      undefined,
      "debit",
      "amount",
    ]);
  });

  it("reads Sure's spending, which it writes without a minus, as spending", () => {
    const { program, said, mapping } = guessed(
      lines(
        "date,account_name,amount,name,category,tags,notes,currency",
        "2026-01-21,Rewards Card,20.0,Hotel,Travel,,,USD",
        "2026-01-20,Checking,-3200.0,Payroll,Salary,,,USD",
      ),
    );
    expect(program?.id).toBe("sure");
    expect(mapping.tags).toBe("tags");
    expect(said.map(([type]) => type)).toEqual(["withdrawal", "deposit"]);
  });

  it("files Monarch's rows under the merchant and leaves what is pending out", () => {
    const { program, mapping, notMoved } = guessed(
      lines(
        "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags,Owner,Pending",
        "2026-01-02,Grocer,Groceries,Card,GROCER #12,,-10.00,,Sam,false",
        "2026-01-03,Grocer,Groceries,Card,GROCER #12,,-11.00,,Sam,true",
      ),
    );
    expect(program?.id).toBe("monarch");
    expect(mapping).toMatchObject({
      payee: "Merchant",
      description: "Original Statement",
      tags: "Tags",
    });
    expect(notMoved).toBe(1);
  });

  it("takes a column of labels for tags, and leaves alone one headed Label", () => {
    const row = "2026-01-02,Grocer,-10.00,Trip";
    expect(guessed(lines("Date,Payee,Amount,Labels", row)).mapping.tags).toBe("Labels");
    // Some banks head what the entry says that way.
    expect(guessed(lines("Date,Payee,Amount,Label", row)).mapping.tags).toBeUndefined();
  });

  it("knows no program from the headings any bank has", () => {
    expect(csvProgramOf(["Date", "Payee", "Category", "Amount", "Notes"])).toBeNull();
  });
});

/** A dollar sign is a dozen currencies, and one of them is not for this to pick. */
it("reads a row's currency only from what says one and no other", () => {
  const amount = (value: string) => csvRowCurrency({ Amount: value }, { amount: "Amount" });
  expect(["12.00 USD", "€12.00", "$12.00", "12.00 CR", "12.00"].map(amount)).toEqual([
    "USD",
    "EUR",
    null,
    null,
    null,
  ]);
  expect(csvRowCurrency({ Currency: "cad", Amount: "$1" }, { currency: "Currency" })).toBe("CAD");
});

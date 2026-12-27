# Statement files

QIF, OFX, QFX and camt.053: the files a bank or another finance program writes,
each stating its own fields. They come in through the review queue like a CSV,
with no column to map, and a ledger goes out in any of the four. On screen they
are "bank files" where somebody imports one and named by format where somebody
exports one; in code they are statement files.

Read [`common.md`](common.md) first. Money, dates, the error sentence and the
voice are settled there. [`csv.md`](csv.md) is the other format this product
shares with programs that are not it, and most of what happens after a file is
read is the CSV import's own; [`ledger-file.md`](ledger-file.md) is the file
that moves a whole ledger between copies of this product, and is neither.

Everything here is grounded in six places. `src/shared/statement-file.ts` says
what a file is, how its bytes are read as text and what a request holds, and the
page and the server both use it. `src/server/statement-worker.ts` finds the
lines, `src/server/statement-rows.ts` says what they mean,
`src/server/statement-write.ts` writes them, and
`src/server/services/statement-file.ts` puts them in the queue and takes them
out of the ledger. Three routes (`src/server/api.ts:2807-2835`) and the
`preview_statement_file`, `stage_statement_file` and `export_statement_file`
tools are the ways in, and **Import/Export** is the page.

## 1. Four formats, and none of them the default

**House.** CSV stays the format this product recommends, exports by default and
promises a round trip through ([`csv.md`](csv.md#1-why-csv-and-why-no-apology)).
These four are for the other end's sake: a bank that offers a better file than
its CSV, and a program that opens nothing else.

What they are worth, compared with a CSV, is the bank's own reference for each
line. A CSV rarely has one, and with it a second download over the same days
adds only what is new.

**No format is preferred to another, and a file is told by what it says.**
`detectStatementFormat` reads the head of the text and never the name, because
banks serve OFX as `.txt` and a `.xml` is anything at all. One control takes all
of them and a CSV, so nobody has to know which they were given. A file that is
none of them and no CSV either — a PDF, a spreadsheet, a ZIP, OFX's
predecessor OFC — is refused with what to download instead, because read as a
CSV each came out as a table of nonsense.

**The bytes are believed over the header.** `CHARSET:1252` heads plenty of files
that are UTF-8, so a file is UTF-8 when its bytes are, otherwise what its XML
declaration names where that could be so, otherwise Windows-1252, which is what
the older formats were written in (`decodeStatementBytes`). A declaration of
UTF-16 that can be read a byte at a time is not in UTF-16. The page decodes; an
agent sends text.

*Checked by:* `tests/statement-read.test.ts` ("telling what a file is") and
`tests/statement-file-ui.test.tsx` ("is told from a CSV by what it holds, and
has nothing to map", "reads a file older banks write in Windows-1252", "names
what to download instead of a PDF, and sends nothing").

## 2. What is read, and what is not

**House.** One line of a statement is one `StatementRow`, kept on the staged row
as `raw_data` the way the file had it.

| Field | QIF | OFX and QFX | camt.053 |
| --- | --- | --- | --- |
| `account` | The `!Account` block's `N`, or the opening balance that names its own account | `ACCTID`, told apart by `ACCTTYPE` and `BANKID` | `Acct/Id`, the IBAN before any other |
| `currency` | None. The account's here | `CURDEF` | The account's `Ccy`, or the amount's |
| `date` | `D` | `DTPOSTED`, its day as written | `BookgDt`, then `ValDt` |
| `amount` | `T`, then `U` | `TRNAMT` | `Amt`, signed by `CdtDbtInd` |
| `payee` | `P` | `NAME`, or `EXTDNAME` | Whoever is at the other end of the payment |
| `description` | `M` | `MEMO` | `RmtInf`, then `AddtlNtryInf` |
| `notes` | A check's number | A check's number | A check's number, and who a payment went through |
| `category` | `L` | None | None |
| `split` | `S`, `E`, `$` | None | `TxDtls`, where a batch's parts add up to it |
| `bank_reference` | None | `FITID` | `AcctSvcrRef` |
| `other_account` | `[Name]` as the category | `BANKACCTTO`, `CCACCTTO` | The other end's account |

- **An amount is read or refused, never repaired into a different number.** OFX
  allows either decimal mark and no thousands separator, and banks write one
  anyway, so `1,234` is neither 1234 nor 1.234: the row stages asking.
  `CdtDbtInd` alone gives camt.053 its sign, `TRNTYPE` never gives OFX one, and a
  sign beside a direction is two answers to one question, so it stages asking
  too.
- **What a line contradicts is left blank in its row.** A line in another
  currency than its account has no amount in it, and one that does not say which
  way it went has no type, and the row says why. A row is checked again when it
  is edited or committed, and a full one would pass then with nobody having
  answered.
- **A day is the day the bank wrote.** `20260301000000[-5:EST]` is March 1, and
  is not moved into anybody's timezone.
- **Which days a file covers is kept beside its lines.** `BANKTRANLIST`'s
  `DTSTART` and `DTEND`, or camt.053's `FrToDt`, for each account, on
  `statement_balance` with the balance the bank gave. Reconciling reads it to say
  that an entry is on no file though one covers its day, and a quiet month has
  no line that would. A range that starts in 1970 is a bank with nothing to say
  of the start, one page of several has a part of the lines the range is for, and
  none runs past the day the file came. A QIF, a CSV and a file of ours have no
  range to take: those cover their lines, and on to the balance a bank gave where
  it is within a month of the last. A balance from later is only the day the file
  was made.
- **What stays out is said.** Investment accounts hold trades and holdings, which
  this ledger does not keep. A pending line has not moved, and the bank sends it
  again under another reference once it has. Each is counted in `leftOut`, which
  the page puts in a sentence and an agent reads. A file of nothing else is
  refused with that as the reason, and a camt.054 is refused because it repeats
  lines the statement has.
- **A file that was cut short says so, and everything it holds still stages.** A
  download that stops part-way reads as a shorter statement, and nothing in the
  rows shows it. An OFX, a QFX or a camt.053 ends early where its outermost tag
  was opened and never closed: XML always closes it, and so does the older OFX,
  which leaves closing tags off its values and not off `</OFX>`. No other tag is
  gone by, because banks leave lists and statements open in files that are
  whole, and a file that closes no tag at all is not asked. Two documents in one
  file are each their own, and a cut between them cannot be seen. The preview
  and the stage both say `endsEarly`, and the page puts it in a sentence. Of the
  line it was cut inside, an OFX stages what there is, with the value the cut
  fell in asked for and never read as a shorter one, and a camt.053 nothing. The
  whole file then brings that line, and leaves out the ones already here. **A
  QIF is never said to end early.** It has no mark at its end, and programs
  leave off the last caret, so one cut short is the same as one that is whole.
- **Nothing in a file is expanded or fetched.** One walker reads SGML and XML
  tags and knows the five entities XML defines, `&nbsp;` and numbered
  characters. It reads no document type and follows no reference, so there is
  no entity to expand and nothing for a file to make the server ask for.

*Checked by:* `tests/statement-read.test.ts` and
`tests/integration/statement-file.integration.test.ts` ("refuses an investment
statement in words, and a file of another kind", "says a file was cut short,
stages what it holds, and adds the rest from a whole one"), and
`tests/integration/reconciliation-files.integration.test.ts` for the days. Each
format is cut at every character by `tests/statement-read.test.ts` ("is known
wherever %s was cut").

## 3. A question only the person can answer is asked

**House.** A QIF does not say whether `03/04/2026` is March or April, nor
whether `1.234` is a thousand. Every value in the file is read each way, the
ways that read the most of them are kept, and one that settles the rest —
`25/12/2026` anywhere — settles the file. **What is left ambiguous is asked,
with a value from the file as the example, and staging refuses until it is
answered.** Until then the preview shows each date as the file has it, because
the first way it could be read looks like an answer. A dry run refuses as well,
since every figure it gave would rest on the guess.

The other three formats write dates one way, and refuse `dateFormat` rather than
ignoring it.

*Checked by:* `tests/statement-read.test.ts` ("settles the order of the dates
from the file where the file can"),
`tests/integration/statement-file.integration.test.ts` ("reads a QIF's splits,
transfers and refunds, and asks which way its dates run") and
`tests/statement-file-ui.test.tsx` ("asks which way an ambiguous date runs before
anything is staged").

## 4. One record can be several entries, and two can be one

**House.** An entry here runs one way and a transfer is an entry of its own.
Neither is true of these files.

- **A split is one entry where an entry here could be it, and is read apart where
  not.** The parts of an entry that are in categories all run its way, and a part
  in another account needs that account to be here, in the same currency and not
  the one the split is on. A loan payment keeps to that, so once somebody has said
  which account the loan is, it comes in as the one line the bank has, with its
  principal in the loan. A paycheck with tax taken out of it does not: Quicken
  keeps the salary, the tax and what went to savings as one record, and here that
  is a deposit, a withdrawal and a transfer, one entry for each direction and one
  for each transfer. The account moves by the same total either way, and a file
  read apart the first time and whole the next is found to be here both times. A
  split whose parts do not come to its line stages as the line, flagged, with
  both sums in the sentence.
- **A transfer both accounts have is one entry.** Each account's statement has its
  own half, naming the other account on the same day with the money going the
  other way. The same reference pairs them, then the same amount, then being the
  one pair left, which is what a transfer between two currencies is.
- **A transfer is claimed only where the file says so.** QIF says it outright. A
  bank's file names whoever was paid, so there a line is a transfer only where
  the other account is in the same file. Otherwise it is an ordinary entry with
  that name as its payee.

*Checked by:* `tests/statement-read.test.ts` ("joins a transfer both accounts
have, and tells two alike apart", "flags a split that does not come to its total,
and changes neither", "says which splits may be one entry"),
`tests/integration/statement-file.integration.test.ts` ("makes one transfer of
the two lines two accounts have of it") and
`tests/integration/statement-file-splits.integration.test.ts`, which is all of
it for a split with an account in it.

## 5. Whose account it is

**House.** Accounts are matched, asked about and opened as a CSV's are
([`csv.md`](csv.md#9-matching-a-name-in-a-file-to-a-record-in-a-ledger)), by the
same planner and in the same preview. Two things are added.

- **An answer is remembered.** A bank calls an account by its number, which
  nobody names one here, so without this the same question came back every
  month. Where each name's rows went is kept on the import batch, and the next
  file finds it there, saying in the preview that it did.
- **An account opened from a file opens with what the file says it held** before
  its first line. An account already here ignores it, because its balance is
  this ledger's own.

A name shared by two currencies is two accounts, each with its currency after
it, because a bank may keep several under one number. So is one shared by a
checking account and a savings account, which credit unions number by the
member, or by two banks. Each is told apart by the first of the currency, the
type and the bank that differ, and what is remembered for one is not offered for
the other.

*Checked by:* `tests/integration/statement-file.integration.test.ts` ("asks once
about an account number, and remembers where its rows went", "opens an account
with what the file says it held", "keeps a member's checking and savings apart
under the one number they share").

## 6. The same line twice

**House.** Two statements that overlap both hold the days they share. **A line
already here is left out and counted, and a line is the same one when the
account, the bank's reference, the day and the amount all agree.** Not the
reference alone: some banks number each day's lines from one again. With no
reference, the payee and the description stand in for it.

- Where the file names no account, as a QIF may not, the account is the one
  chosen for it. Two accounts' files can hold the same line and neither says
  whose it is, so where the first went tells them apart. The same file brought
  in a second time is the same file wherever it is sent.
- It is compared with rows of earlier statement imports that are still waiting,
  or whose entry still stands. One somebody discarded, or deleted once
  committed, is not here any more and comes in again.
- Two lines alike are two lines. A file with three where two are here brings the
  third.
- A transfer with one half here stages the other half alone.
- A transfer somebody made of two lines answers for both, by the reference each
  bank gave its own. So does one still waiting, and one since taken apart.
- A line is not compared with an entry somebody typed, or one from a CSV. The
  duplicate checks every staged row meets do that, as they do for a CSV
  ([`csv.md`](csv.md#10-duplicates)).

**A reference becomes the entry's external id only where it names one line.** A
bank that gives each month's charge the same one, or numbers a file's lines from
one, would have every second charge refused as a duplicate of the first.

*Checked by:* `tests/statement-read.test.ts` ("the same line in two files") and
`tests/integration/statement-file.integration.test.ts` ("stages nothing twice
from two statements that share days", "counts two lines a bank gave one
reference as two", "tells lines apart where the bank gives no reference, or gives
one again", "brings back a line somebody discarded, or whose entry they
deleted", "stages only the missing half of a transfer whose other half is
here", "does not take one account's line for another's where the files name
neither").

## 7. What we write

**House.** A statement for each account: what it held before its first line, its
lines, and what they came to. It is made from the same read as a Simple Balance
file (`readLedgerFile`), so the two cannot disagree about what is in an account,
and like a statement it holds what has moved: no deleted entry, and none dated
after today.

| | QIF | OFX | QFX | camt.053 |
| --- | --- | --- | --- | --- |
| Categories and splits | Yes | No | No | No |
| Currency | No | Yes | Yes | Yes |
| Opening balance | Yes | A tag of our own | A tag of our own | Yes |
| Notes | No | No | No | No |
| A reference for each line | No | Yes | Yes | Yes |

**The page and the tool say this where the format is chosen.** Somebody who
picks OFX and finds their categories gone was let down by the form.

- **A format that would change a figure refuses it.** OFX and camt.053 name a
  currency with three letters, so `USDC` cut to fit would read as dollars, and
  each has a longest amount. The refusal names the account and points to QIF.
  QIF names no currency and holds any amount.
- **A reference is the bank's own where one entry alone has it, and otherwise the
  entry's origin.** So a program holding the bank's own download already knows
  the line, and an edited entry is still that entry.
- **A part of a split that is in another account is on that account's statement**,
  as what arrived or left there, under its own reference where that bank gave
  one. A QIF writes it as a transfer inside the split, `S[Mortgage]`, and as
  `L[Checking]` on the other side. The other three have no splits, so the paying
  account's line is the whole payment and the loan's names nobody: named, it
  read back as a transfer, and the part left the paying account twice.
- **What a format cuts is kept beside it**, in tags with a dot in their name,
  which OFX leaves to whoever writes them and every reader skips: the whole
  account name past 22 characters, the whole payee past 32, and the opening
  balance. camt.053 carries the whole of each in fields it already has. Files of
  our own are known by the producer they name.
- **OFX is written as 1.0.2 in SGML and camt.053 as `001.02`**, the oldest forms
  still in use, because more programs read those than any later one.
- **QIF is written in one of two layouts.** Several accounts need the `!Account`
  blocks that say whose lines follow. One account goes without them, because
  some programs read nothing else.
- **Quicken opens a QFX only from a bank it knows**, by an id from Intuit. The
  person may give theirs. Without one the form points to QIF.

*Checked by:* `tests/statement-write.test.ts`, which writes the demo ledger in
each format and reads it back to the same lines, and
`tests/integration/statement-file.integration.test.ts`, which stages and commits
each into an empty ledger and compares the balances. **Not checked:** that
Quicken, GnuCash or any other program opens one. No file from here has been
tried in one. The camt.053 was held to the published schema by hand, and nothing
repeats that.

## 8. Limits

**Binding.** `AGENTS.md`: "Ten thousand rows is the cap, and it is the same
number everywhere". A statement import holds to `CSV_MAX_ROWS` and
`CSV_MAX_BYTES`, the caps a CSV has, and to a CSV's hundred accounts. An export
holds to the 100,000 rows a CSV export has, and through the tool to what one
answer carries.

A file over 256 KB is read in a worker thread, in the same line as large CSV
files, so nobody else waits on it (`src/server/read-in-worker.ts`). A reader
stops keeping lines once a file has more than the cap, and goes on counting.

*Checked by:* `tests/integration/statement-file.integration.test.ts` ("reads a
file too large for the main thread the same way, up to the row cap").

## 9. What is checked, and what is not

Each section names its tests. Not checked mechanically:

1. **That another program opens what we write** (section 7). Each format would
   have to be opened by hand in one.
2. **The table in section 2.** The readers are tested value by value, and nothing
   holds the table to them.
3. **A real bank's file.** The readers were tried on files published with other
   open-source importers, which are not ours to commit, so what they taught is in
   the fixtures instead (`tests/support/statement-files.ts`).

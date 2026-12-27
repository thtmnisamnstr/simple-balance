# CSV

The import and export format for entries, and the one this product shares with
anything outside it: a spreadsheet, a bank's statement, another finance tool.
The files banks and finance programs have formats of their own for are in
[`statement-files.md`](statement-files.md), and the Simple Balance file, which
moves a whole ledger between copies of this product, has
[a guide of its own](ledger-file.md). This is the one interface whose
reader is usually somebody debugging rather than somebody building. That is why
it has its own file.

Read [`common.md`](common.md) first. Money, dates, error sentences, the glossary
and the voice are settled there and are not repeated here. What is here is what
is true of a value once it is a cell in a file that Excel, a bank and our own
importer all have opinions about.

Everything is grounded in three places: `src/shared/csv.ts`, which both the
browser preview and the server use, `src/server/services/import-export.ts`,
which reads and writes files, and `src/server/api.ts:2784-2846`, which is the
transport: preview, stage, the batch list and export. That range named the
progress-frame helpers and the commit route for a release, two screens above
the routes this file is about. It is the failure
`tests/standards-citations.test.ts` says in its own docblock it cannot catch:
it proves a cited line exists, not that it holds what the sentence claims. A
reader could catch it, because section 3 cites the export route correctly, and
a document disagreeing with itself has already said which half to check.

## 1. Why CSV, and why no apology

**House.** CSV is the interchange format this product recommends and holds to a
lossless round trip: the one a file shares with a spreadsheet, a script or a
tool nobody here has heard of.

Until 0.2.3 it was the only one, and this section said there was no plan for a
second. What changed is what the others are for. A bank that offers OFX or
camt.053 puts its own reference on each line, which its CSV rarely has, and with
one a second download over the same days adds only what is new. And there are
programs that open QIF or OFX and nothing else, so an export they can read is
part of being free to leave. Those four are read and written as
[`statement-files.md`](statement-files.md) sets out. They are not this format's
equal: none of them keeps notes, only one keeps categories, and each leaves out
something this ledger holds, so only a CSV or a Simple Balance file is promised
to come back as it went.

The Simple Balance file is not an interchange format at all, and the difference
is the reader. Nothing outside this product reads it or writes it; it is this
product's own record of a ledger — accounts, budgets, templates and all — for
moving that ledger between two copies of it, and its rules are in
[`ledger-file.md`](ledger-file.md).

Nor was this format stretched to carry a whole ledger, and the reason is in two
of its own rules. One transaction is one row (section 7), so an account, a
budget or a template has no row to be, and the recognition set is frozen
(section 6), so the columns that would describe one could never be required. A
ZIP of a CSV per kind was the other way, and it needed a zip reader in the
browser as well as the server, a recognition set and a column table per kind,
and JSON in the cells of every nested record — a spreadsheet holding a second
format anyway. So the ledger got a file of its own, and this one is unchanged
by it: what it reads and writes, and every file it ever wrote, are exactly as
they were.

Every alternative has a gatekeeper somewhere. OFX is at Banking version 2.3 under
the FDX OFX Work Group and arrives from a bank. QFX is proprietary; Quicken's
2006 release dropped QIF import for checking, savings and credit card accounts
and pointed at QFX instead, and it opens one only from a bank it knows. camt.053
is an ISO 20022 bank-to-customer statement and arrives from a bank or not at all.
CSV is the format with nobody in the middle, which is why it is still the one to
reach for first.

Three of the commercial products surveyed in [`../roadmap.md`](../roadmap.md)
charge for the exit. This format is the answer to that, so it is a feature and
it is documented like one.

*Not checked mechanically.* This is a decision, not a rule.

## 2. RFC 4180, and the six places we depart from it

**Binding.** [`index.md`](index.md) sets the conformance target: RFC 4180, with
the departures named here.

RFC 4180 is Informational and says of itself that "there is no formal
specification in existence, which allows for a wide variety of interpretations
of CSV files". Its grammar is short enough to settle the arguments outright:

```abnf
file    = [header CRLF] record *(CRLF record) [CRLF]
record  = field *(COMMA field)
field   = (escaped / non-escaped)
escaped = DQUOTE *(TEXTDATA / COMMA / CR / LF / 2DQUOTE) DQUOTE
```

Rules 4 and 6 are **SHOULD**, not MUST. Spaces "are considered part of a field
and should not be ignored", and fields containing a comma, CR, LF or a double
quote "should be enclosed in double-quotes". A guide that writes MUST there is
asserting a strictness the document does not carry, which matters because two
of our departures sit on exactly those two rules.

**The write side conforms.** `rowsToCsv` at `src/shared/csv.ts:917-941` emits
one header record, CRLF between records, no trailing CRLF, and quotes a field
only when it contains `"`, `,`, CR or LF, doubling an internal quote. Nothing
else is quoted, so the file stays readable to a human eye.

*Checked by:* `tests/domain.test.ts` ("round-trips commas, quotes, and line
breaks"), and `tests/integration/splits-roundtrip.integration.test.ts:97-103`,
which splits an exported file on `\r\n` to find its header.

The departures, all on the read side, all deliberate:

1. **We trim.** Every read of a CSV hands Papa Parse a `transform` and a
   `transformHeader` that call `trim()` (`src/server/csv-worker.ts:45-46`). Rule
   4 says a leading or trailing space is part of the field. A trailing space in
   a bank's header row is common and never meaningful, and a payee cell padded
   to a column width is the same. **House, knowing departure.** Written down so
   nobody corrects it back to the specification. Interior whitespace, including
   a newline inside a quoted note, is untouched, because collapsing it here
   would reach every column including a note; the payee is collapsed later, by
   `cleanHumanName` on the way into the ledger. *Checked by:*
   `tests/csv-guide.test.ts` ("is trimmed off the header and off the value", "is
   left alone inside the field, including a newline in a quoted note"). This
   said no test fed a padded cell through the reader, and one always had: the
   formula test in `tests/domain.test.ts` feeds it `"  +SUM(1,2)"`. It proved
   nothing, because the apostrophe the neutralizer prefixes makes the padding
   interior, so the assertion held whether the transform was there or not. Name
   the gap that is open rather than one that is closed — the gap was never the
   padded cell, it was the trim.
2. **We skip blank lines.** `skipEmptyLines: "greedy"` drops a record that is
   empty or only separators and whitespace. The grammar has no such rule. A
   trailing blank line at the end of a bank file is not a transaction with every
   field missing. **House.** *Checked by:*
   `tests/csv-departures-and-columns.test.ts` ("is dropped, trailing and
   interior alike"), which feeds both shapes through `previewCsvFile` — interior
   as well as trailing, because plain `true` would not drop a line of bare
   separators in the middle of a file and `"greedy"` does.
3. **We sniff the delimiter on read.** The grammar says comma. See section 4.
   **House.**
4. **Papa Parse renames a repeated header.** Two columns both called `Amount`
   arrive as `Amount` and `Amount_1`. The grammar says nothing about repeated
   names; the alternative in a `header: true` parse is one silently overwriting
   the other. **House, inherited from the parser rather than chosen** — which is
   exactly why it needs a test: nothing here decided it, so nothing here would
   notice a parser upgrade deciding otherwise, and the two columns a bank file
   calls `Amount` twice are usually debit and credit. *Checked by:*
   `tests/csv-departures-and-columns.test.ts` ("arrive under distinct names
   rather than overwriting each other").
5. **The headings may start below the first line.** A payment app or a bank puts
   the account, the dates or a disclaimer first. `findCsvTable`
   (`src/server/csv-layout.ts`) looks for a line that names a day and some
   money, and failing that for the first line as wide as the table with no day
   and no figure in it, below something narrower. What it passed over is handed
   back as `linesAbove` and shown, because it is not imported. It never looks
   past a first line that will do, nor past one holding every heading the caller
   has already mapped, so a file that imported before is read the same way. A
   file that starts with a transaction, as Wells Fargo's and TD's do, has no
   headings to find, and is given `Column 1`, `Column 2` and so on: its first
   transaction was taken for them and was in none of the rows. **House.**
   *Checked by:* `tests/csv-layout.test.ts` ("where a file's headings are"), and
   `tests/integration/csv-layouts.integration.test.ts` ("brings in the first
   transaction of a file with no headings").
6. **A blank field past the last heading is nothing.** Chase ends every row with
   a comma its headings do not have, and each was reported as a fault. A row
   with something in that field still is, and it is staged asking for its amount
   (`rowsRunOver`, `src/server/csv-layout.ts`): `Rent,-1,200.00` with no quotes
   is an amount of -1 that looks right. Every row alike is a column the file
   never named and is read as it stands, unless the figure goes on in the value
   after it. Nor is a file faulted for being one field short on every row alike,
   which is how Firefly III writes its own. **House.** *Checked by:*
   `tests/csv-parse.test.ts`, and `tests/integration/csv-layouts.integration.test.ts`
   ("asks for the amount of a row a comma without quotes has cut in two").

## 3. Bytes

- **UTF-8, always.** The export is a JavaScript string, served with a
  `charset=utf-8` media type (`CSV_MEDIA_TYPE`, `src/shared/csv.ts:45`). The
  import is a string by the time it reaches us: the browser decodes the file and
  an API or MCP caller sends a JSON string, which is UTF-8 by definition. The
  server reads no byte stream, so there is no `encoding` directive of the kind
  hledger has. The browser decodes a CSV as it does a statement
  (`decodeStatementBytes`): as UTF-8, or as UTF-16 where the file starts with
  that mark, and as Windows-1252 where the bytes are not valid UTF-8, because a
  German bank still writes one and its umlauts otherwise arrive as question
  marks. **House.**
- **What PostgreSQL will not keep is taken out before a file is read**
  (`storableText`, `src/shared/names.ts`). A NUL goes, which is also what makes
  a UTF-16 file saved without its mark readable, and half of a character becomes
  U+FFFD. Only a CSV and a statement are read so: anywhere else a request that
  holds either is refused and says which (`asRefusal`), because whoever sent it
  can take it out, and nobody can from a bank's file. **House.** *Checked by:*
  `tests/integration/import-export.integration.test.ts` ("keeps a row whose text
  has what PostgreSQL will not keep").
- **A payee longer than an index will hold is kept to its first 500
  characters** on the waiting row (`canonicalizeStagedDraftPayee`,
  `src/server/services/payees.ts`), which says a payee is 160 at most, and whole
  in its `rawData`. A stray quote mark makes a payee of every line up to the next
  one, and PostgreSQL refused that row and with it the file. **House.** *Checked
  by:* the same file ("asks about a payee a stray quote mark filled with half the
  file, and keeps the rest").
- **The export writes no BOM.** `rowsToCsv` starts with the first header name.
  **House.**
- **A BOM on read is stripped, unconditionally, and by two mechanisms rather
  than one.** Papa Parse 5.7.0 removes a leading U+FEFF from a string input
  before anything else reads it, and departure 1's `trim()` removes one from
  any header or any cell, because U+FEFF is ECMAScript WhiteSpace. So a file
  that has been through Excel imports the same as one that has not, and either
  mechanism alone is enough for the leading mark; only the trim reaches a mark
  leading a cell further into the file. This is load-bearing: without it the
  first header would read U+FEFF followed by `simple_balance_format`, which is
  not in `APP_CSV_COLUMNS`, and `isAppExportCsv` would stop recognizing our own
  file. The mark is named rather than written, here and in the test, for the
  reason section 13 gives for its own escapes: an invisible character does not
  survive a copy, so the example quietly stops being one. **House**, and
  load-bearing rather than tasteful: nothing in a specification or in
  `AGENTS.md` requires it. The version above is a fact about the dependency and
  not evidence for the rule. It said 5.6.0 for two releases with nothing to
  notice, which is the ordinary fate of a version doing a test's job, and
  section 16 has what building the test found instead.
- **CRLF between records, and no trailing newline.** `rowsToCsv` joins with
  `\r\n`. Reading accepts LF or CRLF, because Papa Parse detects it. **House**,
  matching the grammar's `[CRLF]` as optional.

*Checked by:* `tests/integration/splits-roundtrip.integration.test.ts:99`,
which splits an exported file on a literal `\r\n` and counts the records, so a
change of line ending fails it, and `tests/csv-guide.test.ts` ("a byte-order
mark in front of a header") for the BOM. That one asserts the consequence
rather than the byte: a file led by a mark is still recognized by
`isAppExportCsv`, and its headers are the ones the same file without a mark
produces, which the bare recognition check would not catch if the mark were
renaming some other column. Encoding is not checked and has nothing to check,
because nothing here reads a byte stream.

**Contested: whether a browser download should carry a BOM.** Three positions
are defensible. Never write one, which is clean for a program and can leave a
non-ASCII payee mangled in a spreadsheet. Always write one, which round-trips
through our own reader but hands a non-BOM-aware third-party consumer a first
column named with an invisible character. Write one only on the browser download
path, on the argument that a download is a person opening a spreadsheet and an
API response is a program. **This product picked "never", everywhere.** It is
the position the code holds today rather than one that was argued out, and the
evidence that would settle it does not exist: the widely repeated claim that
Excel on Windows decodes a BOM-less CSV with the ANSI code page is folk
knowledge, and the Unicode FAQ, which does say a BOM is "only used as a
signature" and warns that it "will interfere with any protocol or file format
that expects specific ASCII characters at the beginning", says nothing about
Excel at all. Reproduce the Excel behavior before reopening this.

**House.** RFC 4180's media type registration defines an optional `header`
parameter with the values `present` and `absent`, and it is the parameter that
decides how a reader treats the first record. The export declares it:
`CSV_MEDIA_TYPE` is `text/csv; charset=utf-8; header=present`
(`src/shared/csv.ts:45`), served by the export route in `src/server/api.ts`.
`present` is unconditionally true here because of section 12 — an export
matching nothing is a header-only file rather than the empty string — so this
product has no export whose first record is not a header.

*Checked by:* `tests/domain.test.ts` ("declares a header row, and the export
always writes one"), which pins the parameter and both halves of the
unconditional claim in one assertion: the empty-row call writes its declared
header, and a populated export's first record is that same header. Two
assertions would let the parameter stay `present` while the empty export went
back to returning the empty string, which is the exact way this becomes a lie.
This paragraph had no footer and no row in section 16 for a release while being
fully checked, which by that section's closing sentence made it a rule nobody
was responsible for — and the defect is in this guide, not in the code.

**Settled.** The download filename is dated in the person's own timezone,
through `todayIn(timezone)` like every other "today" in this product
(`src/server/services/import-export.ts:2319-2326`). It used to read the server
clock, so somebody at UTC+13 downloading at 09:00 got yesterday's date on the
file — the one thing a dated filename exists to get right.

## 4. The delimiter, and the semicolon problem

**House.** **Import sniffs. Export is always a comma.**

Papa Parse guesses the delimiter and the preview reports what it guessed, both
in the API response (`CsvPreview.delimiter`, `src/shared/csv.ts:447`) and on
screen (`src/client/pages/ImportPage.tsx:957-963`). The import screen says so
before a file is chosen: "Comma, semicolon, and tab delimiters are detected
automatically."

A locale-varying export cannot round trip, and the `simple_balance_format` token
claims a specific shape, so the export never varies. Anybody who needs
semicolons has a spreadsheet that will make them.

The reason sniffing is worth having: Excel's CSV delimiter and encoding vary by
locale settings, and semicolon-delimited CSV is ordinary wherever the comma is
the decimal mark. That statement is as strong as the evidence supports. The two
community threads usually cited for a specific Windows setting contradict each
other, one blaming the regional list separator and the other the decimal and
thousands separator, and neither is Microsoft documentation. **Name no setting
in this guide.**

**House.** **The decimal separator and the date order are worked out from the
whole column, and asked about only when the file leaves them open.** One cell
cannot settle whether `1,234` is a thousand or one and a bit, or whether
`03/04/2026` is March or April. A column usually can: `25/04/2026` is a day in
one order only, and `1.234,56` is an amount with one separator only. `readings`
(`src/shared/csv-cells.ts`) keeps the ways that read the most cells and answers
with more than one only where they disagree. A cell that reads two ways is
handed back as the example, and there is none where a file is in two orders at
once. It is one function for a CSV, an OFX and a QIF.

Two digits first may be the year. `26/01/02` is one, and `dateReadings` offers it
only where reading the column that way puts its days closer together than the
others do, because a file covers a few months and not a few decades. A file of
one day, or of the same day in several months, is as short either way, and there
it is offered where its last day has come and the other reading's is longer ago
or has not: statements are of late, and `26/08/28` is not a day in 2028.

The two are not treated alike when the file leaves them open, because the wrong
answers are not alike. An order nobody chose is **refused** at the stage, naming
`dateFormat`: a file in the wrong order is wrong in every row and looks right.
A separator nobody chose is a point, which is what every caller that left it out
got before, and the preview says there were two. The import screen asks about
both before it will stage.

Until 0.2.3 both were always asked and never worked out, and the date order
began at year-month-day whatever the file held, so an untouched control was a
file of unreadable dates.

*Checked by:* `tests/csv-cells.test.ts`, `tests/csv-columns-ui.test.tsx` ("how a
file's dates and amounts are read"), `tests/domain.test.ts` ("detects delimiters
and headers"), and `tests/integration/csv-layouts.integration.test.ts` ("refuses
to guess the order of a date it was not told").

**House.** **One of our own exports is locale-independent.** Its amounts are
read straight out of their columns and validated as decimal strings, so
`decimalSeparator` and `dateFormat` decide nothing for it. The import screen
hides both controls when it recognizes the file, along with every column
mapping, because a control that decides nothing looked like it decided the
account.

*Checked by:* `tests/import-ui.test.tsx` ("asks for the account and hides the
mapping it would ignore", "stages against the chosen account and sends no
mapping").

**House.** **What the preview works out from the file is worked out once,
on the server, and handed to both callers.** `previewCsvWithAccounts`
(`src/server/services/import-export.ts`) returns `simpleBalanceExport`, which is
`isAppExportCsv` over the headings, and `suggestedMapping`, which is
`suggestCsvLayout` (`src/server/csv-layout.ts`) and is
empty for an export, whose stage ignores any mapping. The import page reads
both off the response, and `preview_csv` returns the same object. Until 0.2.2
the guess was the page's own: the alias table and the function reading it sat
in `ImportPage.tsx`, so an agent previewing the same file was handed bare
headings and redid the guess however it liked. That is the case `AGENTS.md`'s
architecture rule exists for — a rule the browser previews has to be one
function — and leaving it in the page was the obvious alternative only because
the page was where it had first been needed. The page still works both out
itself in one case, a rolling update serving this bundle against a server from
before the preview carried them, and does it with the same two shared
functions (`src/client/pages/ImportPage.tsx:321`, `:459`), so even then there
is one rule.

It is a guess, and both callers are told so. It starts from the headings and is
then held to what the columns contain, over the whole file. A reference is
offered only where no value repeats, because one that does marks every row after
the first a duplicate. A direction is offered only where every value says one,
and only where the amounts have no sign. A payee column mostly blank gives way
to the description. No column is offered twice, the payee choosing first, so a
bank's one column of words is not also every entry's description. And what the
file leaves to a person is said rather than guessed: `neverNegative`, where
nothing tells money in from money out, and `feeColumn`, since whether an amount
already includes its fee is not in the file.

**A mapping is asked about again when a column it turns on changes.** The page
sends `mapping` with the preview, so the dates, amounts and statuses it reports
are those of the columns chosen rather than the ones guessed.

*Checked by:* `tests/csv-guide.test.ts` ("guesses each field from the headings
a bank writes, ignoring case", "leaves out a field it cannot place rather than
guessing one", "recognizes one of our own exports and offers it no mapping,
which its stage ignores"); `tests/import-ui.test.tsx` ("starts the mapping from
the server's guess", "asks only for the account when the server says the file
is an export"), each of which fails if the page goes back to guessing for
itself; and `tests/integration/ledger-file-export-route.integration.test.ts`
("hands the page and preview_csv one reading of the headings"), and
`tests/csv-layout.test.ts` ("what a file's columns are guessed to be"), over the
headings and rows some twenty banks and payment apps write.

**House.** **A program's export is recognized from its headings, and is worth a
name only where its headings do not say everything.** `programs`
(`src/server/csv-layout.ts`) lists Firefly III, Actual, YNAB, YNAB 4, Monarch
and Sure, because each has something a guess gets wrong: Sure writes spending
without a minus, Actual writes the total of a split beside its parts, YNAB and
Actual write what an account started with as an entry called Starting Balance. A
bank's file has no entry there. A better guess serves the next bank too, and a
list of banks is one to keep up to date.

Firefly III's is the one no mapping describes. Every row names two accounts, and
it keeps a shop or an employer as an account as well, so which column is the
person's own changes from row to row. `src/server/csv-firefly.ts` reads it by
the kind written beside each name, and `readsItself` tells both callers to send
no mapping.

Each was tried against a real export before it was listed. The files are not in
the repository, being other people's or made in other people's programs, and the
tests write rows of the same shape.

*Checked by:* `tests/csv-layout.test.ts` ("the programs whose exports are
known"), `tests/integration/csv-layouts.integration.test.ts` ("reads Firefly
III's entries by which side is the person's own", "starts an account where a
program says it did, once").

**House.** **The columns somebody settles on are offered for the next file with
the same headings.** Every stage stores its mapping, its headings and how it
read dates and amounts on its `import_batch`, and the preview answers with the
latest for each account as `remembered`, newest first, and with one for files
that name their own accounts. The page starts from the one for the account
chosen and says so, with **Guess them again** beside it. **It never offers one
account's for another's**: a card's file and a checking account's can have the
same headings and opposite signs. It is read from what was staged, so nothing is
saved that did not work, and there is no list of layouts to name or tidy. A dry
run leaves nothing to remember.

*Checked by:* `tests/integration/csv-layouts.integration.test.ts` ("the layout
of the last file"), `tests/csv-columns-ui.test.tsx` ("the columns used last
time").

## 5. What a cell holds

### Money

**Binding.** `AGENTS.md`: "Never represent money with JavaScript/JSON
floating-point numbers. Use validated decimal strings and PostgreSQL
`numeric(44,18)`." A CSV cell is one of the boundaries `common.md` names, and it
is the boundary where the temptation is strongest, because a spreadsheet will
happily turn the column into a float the moment it opens.

- **An amount in an exported cell is a canonical decimal string.** No thousands
  separator, `.` as the decimal mark, trailing zeros stripped, at most 26
  integer and 18 fractional digits. That is `canonicalDecimal`
  (`src/server/services/helpers.ts:109-114`), the same function the API returns.
- **An exported amount is never negative.** Direction is the `transaction_type`
  column. `positiveDecimalStringSchema` already says it: "Direction comes from
  the transaction type, so this is never negative."
- **No cell holds a figure spanning currencies.** There is no such number in
  this ledger and the format has nowhere to put one. A cross-currency transfer
  states both amounts and lets the rate be implied.

*Checked by:* `tests/domain.test.ts`, `tests/ledger.test.ts`, and the round-trip
integration tests.

### Reading an amount out of a bank file

`parseLocalizedAmount` (`src/shared/amounts.ts:16-57`) accepts, for a given
decimal separator: a bare decimal, the configured grouping separator or a space
as a thousands separator but not both, a leading minus, and a parenthesized
negative. It refuses a leading `+`, an interior minus, an inconsistent grouping
run, and anything that is not digits after the point. It returns a decimal
string or nothing. **House.**

A form's reader stays that strict. A file's is `readCsvAmount`
(`src/shared/csv-cells.ts`), which takes the forms programs write and puts them
right first: a sign or a code for the currency on either side, a plus, a sign
after the number, spaces, no digit before the point, a DR or CR, and the
apostrophe other exporters put in front of a cell a spreadsheet would run. A
sign given twice is still refused. **What was beside the number is handed back and never dropped**,
because a euro sign in a file going into a dollar account is the file saying so.

*Checked by:* `tests/domain.test.ts`, "parses US, European, and parenthesized
numbers" and "rejects malformed or mismatched thousands separators", and
`tests/csv-cells.test.ts` ("an amount in a file").

### Direction, stated exactly once

**House.** A file may state direction with a signed amount column, with a debit
and a credit column, or with an amount and a column that says which it was
(`direction`, in the words of `readCsvDirection`). It may not state it twice.
This is House rather than Contested because no published guidance covers the
case at all: a comparable product chose the loose answer and this one chose the
strict one, which is a disagreement between products rather than within a
source.

- Both columns mapped, one of them holding a value: the column decides, and a
  minus sign in it is read as redundant rather than contradictory. That is how
  nearly every two-column bank export is written.
- Both columns mapped, both holding a non-zero value: refused.
- One column mapped and its value is signed: refused, and the refusal explains
  why, because in that file the sign is the only other thing that could state
  direction and nothing says which was meant.

The disagreement is real. Actual Budget gives the loose answer, a "Flip amount"
toggle plus a preview, and lets the person look. This product gives the strict
one and refuses the row: "A negative value states a direction the column already
states, and this file has no other column to say which was meant." Since this
product has both a preview and a staging queue, the strict answer may be
stricter than it needs to be. **It is kept because a silently reversed
withdrawal is the one import error nobody catches by eye**, and half of real
files would be reversed by whichever way the guess went. Argue with that
sentence, not with the code.

**A card that writes spending without a minus is read the other way round when
somebody says so.** `positiveAmount: "out"` turns every row over. It is guessed
for the few cards known by headings nobody else has, and otherwise the preview
says `neverNegative` and the page asks, and will not stage until it is told.
This guide listed the flip as deliberately missing until 0.2.3. It is here because without
it such a file is income from top to bottom, and the only way through was a
spreadsheet.

*Checked by:* `tests/domain.test.ts`, the block "a signed value in a debit or
credit column", eleven cases including a signed zero, which is left alone, and
`tests/csv-columns-ui.test.tsx` ("says so when nothing tells money in from money
out").

### Dates

**Binding**, deferring to `common.md`. A cell holding a calendar date is
`YYYY-MM-DD` on export, straight from the transaction. On import the order is
`YMD`, `MDY` or `DMY`, worked out from the column or chosen (section 4), and
each cell is read by `readCsvDay` (`src/shared/csv-cells.ts`).

**House.** **A time beside a date is dropped and never converted.** The day
written is the day in the zone the file is in, whichever one it names. Moving a
midnight in New York to UTC would file a purchase under the day before, and the
bank's own statement would disagree with the books about when it happened.

**A month by name reads one way under every order**, and a two-digit year is one
of 1970 to 2069, first under `YMD` and last under the other two. A date the parser cannot read costs the date and nothing else:
the row still stages with its payee, amount and description.

*Checked by:* `tests/csv-cells.test.ts` ("a day in a file"),
`tests/domain.test.ts` ("turns signed bank rows into deposits and withdrawals",
which reads `MDY`, and "keeps what it read from a row it could not finish").

### Currency

**House.** **A row's currency is its account's, never the file's, and a file
that says otherwise is an issue on the row.** Importing one of our own EUR
exports into one USD account produces USD rows: somebody chose that account for
every row, and the alternative is a ledger inventing one it was not given.

From any other file, a currency column that names another, or a sign beside the
amount that cannot be the account's, leaves the row in the queue with that as
the reason. `markMayBe` asks what the account's own currency is called rather
than what the sign means, because `$` is a dozen currencies and `kr` is four.
The figure stays on the row, so giving it an account in its own currency is all
it needs. Until 0.2.3 it went in as though the two were the same.

Where a row names its own account (section 9) nobody chose, so
`source_currency` and `destination_currency` are read as a check on the match. A
name whose currency differs from the account's here is not a match, and a row
whose currency differs from the account its name was sent to is staged without
one. They still never set a currency on anything but an account the person
opens.

*Checked by:* `tests/integration/import-export.integration.test.ts:671` for one
account, `tests/integration/csv-accounts.integration.test.ts` ("matches nothing
to an archived account or one in another currency"),
`tests/integration/csv-layouts.integration.test.ts` ("puts a row in another
currency in front of somebody, and keeps it there") and
`tests/csv-cells.test.ts` ("knows a currency by its own signs and no other's").

### Empty and zero

**House**, following `common.md`. An empty cell means absent. `0` means zero. A
row with no category has an empty `category_name` and a JSON `categoryName` of
`null`, not the word `Uncategorized`, which is a report label and never a stored
value.

*Checked by:* `tests/csv-departures-and-columns.test.ts` ("are written as an
empty cell and as 0, and never as a word", and the round trip beside it). The
three are one rule because the failure is confusing them: an absent value
printed as `0` turns "no budget" into "budget nothing", a zero printed as empty
loses a row that says the balance really is nothing, and a cell carrying the
report's label re-imports as a category by that name.

## 6. The columns

**House.** An export writes these, in this order. Order is not part of the
contract: recognition and reading are both by header name (`isAppExportCsv`
compares a `Set`, `src/shared/csv.ts:117-120`; `appExportDraft` reads every
column by name, `src/server/services/import-export.ts:409-636`).

*Checked by:* `tests/csv-guide.test.ts`, "are recognized in any order, and read
by name" — the nineteen recognition columns written in reverse are still
recognized and still yield the same date, type and every other cell. It sits in
the unit tier rather than behind the integration gate, because what it is about
is the reader rather than the database. The same file holds the recognition set
itself against `APP_CSV_COLUMNS`, as set equality in both directions: a removal
would widen recognition, and an addition would make every older file
unrecognizable.

| Column | Written for | Read back |
| --- | --- | --- |
| `simple_balance_format` | The reader | Yes, per row |
| `transaction_id` | A person tracing a row home | No |
| `transaction_type` | Both | Yes, decides direction |
| `date` | Both | Yes |
| `payee` | A person, formula-neutralized | Fallback only |
| `description` | A person, formula-neutralized | Fallback only |
| `category_id` | Both | Yes, if this ledger owns it |
| `category_name` | A person, formula-neutralized | Fallback only |
| `external_id` | A person, formula-neutralized | Fallback only |
| `legs_json` | The reader | Yes |
| `notes` | A person, formula-neutralized | Fallback only |
| `roundtrip_text_json` | The reader | Yes, first |
| `account_name` | Both, formula-neutralized | When the import reads accounts |
| `tags` | A person, formula-neutralized | Fallback only |
| `links` | A person | Fallback only |
| `balance_adjustment` | Both | Yes, on a deposit or a withdrawal |
| `source_account_id` | A person | No |
| `source_account_name` | A person, formula-neutralized | No |
| `source_amount` | Both | Yes, for a withdrawal and a transfer |
| `source_currency` | Both | When the import reads accounts, to check the match |
| `destination_account_id` | A person | No |
| `destination_account_name` | Both, formula-neutralized | A transfer's, when the import reads accounts |
| `destination_amount` | Both | Yes, for a deposit and a transfer |
| `destination_currency` | Both | When the import reads accounts, to check the match |
| `effective_rate` | A person | No, recomputed from the two amounts |

**House.** **`account_name` is the account a row belongs to, in one column
whichever way the money moved.** It is the account the money left, or for a
deposit the one it reached. The four columns beside it split that by direction,
which is right and is no use to somebody filtering a spreadsheet by account.

**House.** **Accounts are read only when the import asks, and by name.** An
import that does not send `accountColumn` reads none of them and posts every row
to the one account chosen for it, which is what every import did until 0.2.3 and
what a script written before then still gets. Section 9 has what a name does
when it is read. The ids are read by nobody: they name accounts in the ledger
the file came from, and nothing anywhere else.

**House.** **`tags` and `links` are lists in a cell.** Tags have a comma between
them, which no tag's name may hold, and links a space, which no address holds.
They are the entry's own. The tags on a part of a split are in
`roundtrip_text_json` alone, under `legTagNames`, and not in `legs_json`: 0.2.2
refuses a part there that says more than it knows, and would have lost the split
over a tag. A row with neither writes neither into that JSON, so a file from
somebody who uses none is what it was.

**House.** **`balance_adjustment` is `yes` or blank.** It marks an entry that
only makes a balance right. Read back, it is an adjustment again rather than
spending or income nobody filed. A transfer is never one, and any other word in
the cell is read as blank, because an entry wrongly called an adjustment is left
out of every total.

**House.** **A column may be output-only, and this table says which.** The two
account ids are, and so is `source_account_name`, since `account_name` says the
same thing. `transaction_id` identifies nothing here either: it is compared only
with the raw rows of other files (section 10), and the comment at
`src/server/services/import-export.ts:532-533` records what happened when it was
not treated that way, which is that the duplicate check keyed on a foreign
ledger's primary key.

*Checked by:* `tests/integration/import-export.integration.test.ts:671`, which
imports an export into a different account and asserts the rows land there
rather than in the account the file names, and
`tests/integration/csv-accounts.integration.test.ts` ("reads no account from the
file unless it is asked to", "still imports an export written before the column,
into one account").

**House.** **The recognition set is frozen.** `isAppExportCsv`
(`src/shared/csv.ts:117-120`) returns true when every name in `APP_CSV_COLUMNS`
is present. That list is the recognition test, so adding to it would stop every
file written by an earlier version from being recognized. `legs_json`,
`external_id`, `account_name`, `tags`, `links` and `balance_adjustment` are
deliberately outside it. **New data goes in
a column outside the recognition set, read when present and missed when
absent.**

*Checked by:*
`tests/integration/csv-roundtrip-fidelity.integration.test.ts:217-243`, which
asserts the nineteen shipped names still satisfy `isAppExportCsv` and that
neither new column joined them. `tests/csv-guide.test.ts` holds the list to the
shipped names by set equality, out from behind the integration gate, so it
catches a removal as well as an addition.

**House.** **`simple_balance_format` is a format version in a column, and
nothing standardizes that.** Neither CSVW nor Frictionless Data's Table Dialect
defines format evolution, so this is our own invention. The rules for it:

- The token changes only when a file written under the new token cannot be read
  by the old reader.
- Adding a column does not change it. Changing what an existing column means
  does.
- When it changes, the old reader stays reachable.
- The token is checked per row, not per file
  (`src/server/services/import-export.ts:421-431`). A row whose token is missing
  or unrecognized is staged with one issue and nothing else read from it.

Today the token is `simple-balance-csv-1` (`src/shared/csv.ts:31`).

*Not checked mechanically.* Nothing pins `APP_CSV_FORMAT` against a change made
for an additive reason.
`tests/integration/import-export.integration.test.ts:634` asserts the current
literal in passing, and the recognition-set test at
`tests/integration/csv-roundtrip-fidelity.integration.test.ts:217-243` catches a
new required column, but neither would notice a token bump the rules above
forbid.

## 7. Shapes across rows

**House.** **One transaction is one row. Always.** No continuation row, no
multi-line posting block. hledger and Beancount write a transaction as several
lines and this format does not, because the file has to survive being opened,
sorted and filtered in a spreadsheet, and a sort destroys any format whose
meaning depends on adjacency.

That decision is what forces JSON into two cells, and the cost is stated rather
than hidden: `legs_json` and `roundtrip_text_json` are not readable at a glance.

*Not checked mechanically.* Nothing stops a future writer emitting a second row,
and nothing would catch it until an importer did.

**House, the per-shape column contract.** **A deposit** fills
`destination_amount` and `destination_currency`; the source columns are empty.
**A withdrawal** fills the source columns. **A transfer** fills both and
`effective_rate` (`src/server/services/transactions.ts:665-778`).

**House, the split contract.** **A split** travels in `legs_json` as an array of
at least two objects, each with `categoryName`, `amount` and `note`
(`parseExportedLegs`,
`src/shared/csv.ts:129-165`). Legs travel by category **name**: a leg id and a
category id mean nothing in the ledger the file is read into, exactly as an
account id does not. The key is written on every row, empty for rows that are
not splits, because the header comes from the first row's keys and a file whose
first transaction happened not to be split would otherwise lose the column for
every row after it. A transfer never has legs.

**House.** **A leg in an account names it in `accountName`**, with that bank's
`externalId` beside it where there is one, and no `categoryName`. Its `amount` is
signed as the services sign it, so a pension out of pay is below zero. Both keys
are written on such a leg alone, so a file with none is what it was. 0.2.2 refuses a
part that says more than it knows and stages the row without its split, which is
the safe reading: taken as a category's, the principal of a loan payment would be
spending. The name is resolved like any other the file names when the import
reads accounts (section 9). Where it does not, or nobody chose an account for the
name, the row waits with the part's account to be chosen. An entry with a leg in
another account is in the export of both, and the second to arrive is skipped as
a transfer's is.

*Checked by:* `tests/integration/split-part-csv.integration.test.ts`.

**House.** **An unreadable split costs the split, not the row.**
`parseExportedLegs` returns nothing when the column is absent and `null` when it
is present and unreadable; `null` stages the row with an issue telling the
person to divide it again or commit it against one category. Returning early
threw away a date, payee, amount and account the file had stated perfectly
clearly.

*Checked by:* `tests/integration/splits-roundtrip.integration.test.ts:105-149`,
`tests/integration/import-export.integration.test.ts:793` ("stages a row whose
split cannot be read, without the split").

**Multi-currency.** A cross-currency transfer exports both amounts and the rate
that transfer actually got. On import the two amounts travel on the staged row
and the rate does not, because the rate is `destination / source` and
recomputing it from the amounts cannot disagree with them. If the two accounts
chosen at commit share a currency, the commit refuses: "Same-currency transfer
amounts must match" (`src/server/services/transactions.ts:751-807`). That is the
right refusal. A rate is a fact about a movement, not a preference.

**Binding.** `AGENTS.md`: "Preserve audit history, transaction provenance, and
cross-currency CSV round trips."

*Checked by:* `tests/integration/import-export.integration.test.ts:605` ("marks
exports explicitly and asks for both accounts of a transfer"), which exports a
110 EUR-for-100 transfer and reads it back, and
`tests/integration/csv-roundtrip-fidelity.integration.test.ts` ("brings a
cross-currency transfer back with both of its amounts"), which carries a 110
USD-for-100 EUR transfer through export, staging and commit into another ledger
and compares both amounts and the implied rate with the original's.

## 8. What a round trip preserves

A round trip means: export, then stage the file into another ledger or a fresh
install, then commit the queue. **Preserved:**

- The date, the type, and the amounts on both sides.
- The description and notes **exactly**, including text a spreadsheet would
  treat as a formula, because they travel in `roundtrip_text_json` where the
  neutralizer cannot reach them.
- The payee to within `cleanHumanName`: NFKC, trimmed, internal whitespace
  collapsed, and rewritten to the receiving ledger's canonical spelling where it
  already has one (section 9). `canonicalizeImportedPayees`
  (`src/server/services/import-export.ts:683-738`) does that on every import, so
  `ACME  Co` comes back as `ACME Co` and a payee the receiving ledger already
  spells its own way comes back in that spelling. Byte-exact payee text is not
  preserved and is not meant to be.
- The bank's own reference, in `external_id` and in the JSON, and never the
  source ledger's primary key.
- The category, by name, matched or created in the receiving ledger. Including
  on a transfer, which stages as a partial rather than a draft and had its
  category silently dropped until the resolver learned to look there
  (`src/server/services/import-export.ts:938-941`).
- The split, leg by leg, by category name, with each leg's note.
- The account, by name, and a transfer with both of its accounts, when the
  import reads them (section 9).

*Checked by:* `tests/integration/csv-roundtrip-fidelity.integration.test.ts` end
to end, and `tests/integration/import-export.integration.test.ts:846` ("lets a
different person import an export of someone else's ledger").

**Deliberately not preserved:**

| Not preserved | Because |
| --- | --- |
| The transaction id | It is a foreign ledger's primary key |
| Account ids | A foreign ledger's primary keys |
| An account's type, opening balance and everything else about it | Not in the format. An account an import opens starts at zero, and the person says its type. A Simple Balance file carries the rest |
| The category id, where this ledger does not own it | It is dropped so the name can resolve instead, rather than importing with no category at all (`src/server/services/import-export.ts:1820-1889`) |
| Leg ids | Same reason as category ids |
| The currency | It comes from the account (section 5) |
| `effective_rate` | Recomputed from the two amounts |
| Deleted transactions | Never exported. The format has no column saying an entry is void, so a row indistinguishable from live money would go in front of the importer and reading it back would raise the amount from the dead (`src/server/services/import-export.ts:2220-2225`) |
| Version, timestamps, audit history, template and recurrence provenance | Not in the format. An import is new provenance |
| Committed status | See below |
| Byte-exact payee capitalization and spacing | `cleanHumanName` and the canonical rewrite above |

*Not checked mechanically*, except the rows that cite a test above. An addition
to this table is a format decision and there is nothing for a test to compare it
against.

**House.** **An import always lands in the review queue and never in the
books.** There is no bulk write path. The round trip is a three-step operation
and the middle step is a person or an agent looking at it.

**Narrowed in 0.2.2, for the records a Simple Balance file carries, by the
owner's decision and `AGENTS.md`.** The rule is about transactions, and it holds
for every transaction from outside, whatever file it arrives in: a Simple
Balance file's transactions stage like a CSV's rows, complete where every name
resolves. A CSV holds transactions alone — the categories its rows name are
matched or created as they stage, under the next section's rule — so for a CSV
nothing changes. A Simple Balance file also carries records that are not
transactions — accounts, categories and groups, templates, recurring
transactions, budgets — and those are created directly, with no queue, unless
one duplicates a record already here under the same name, which the person
decides in the preview before anything is written: use the one here, leave the
file's out, or bring it in under another name. The owner's reasoning, given when
the rule was narrowed: somebody bringing over only their accounts should be able
to import a new account without reviewing it, unless one by that name is already
here, and the same is true of templates, recurring transactions and categories.
The queue exists for the questions money raises — is this row a repeat, which
category is it, which account did it leave — and a new account raises none of
them; the one question it does raise, whether it is already here, is answerable
by name before anything is written, and the preview asks it. Creating any of
those records is `ledger:write`, for the reason the next section gives about a
CSV's categories: `ledger:stage` proposes and never decides.
[`ledger-file.md`](ledger-file.md#12-adding-a-file-to-a-ledger) has the whole of
it.

**And narrowed a second time, for a whole ledger moved into one that holds
nothing else.** A Simple Balance file may be moved straight into the books —
transactions and all, deleted ones voided again, archived accounts closed on
the day they closed — but only into a ledger whose every entry and waiting
staged row itself came from a Simple Balance file: a new sign-up, a fresh
install, a ledger part-way through a move. That is not outside data reaching
the books. Every transaction in such a file was reviewed and committed once
already, in the ledger it is leaving, and a ledger with nothing else in it
raises none of the questions the queue answers — there is nothing here for a
row to repeat, and no category or account here for it to be filed under but the
ones the file brings. The narrowness is the rule: once one entry has been typed
here, or one CSV row committed, a move is refused and adding, which stages, is
the way in. A CSV row still waiting in Staged stops a move only until it is
discarded, and the refusal says so rather than sending the person to add,
because discarding it leaves nothing here that did not come from a file. A CSV
never moves. The move writes through the services a person's own
writes use, and the part carrying the file's balances is refused when an
account comes out different from them.
[`ledger-file.md`](ledger-file.md#17-moving-a-ledger) has the whole of it.

*Not checked mechanically.* No test asserts that no route or tool writes a
transaction straight from a CSV, or from a Simple Balance file into a ledger
holding entries of its own. `tests/mcp-parity.test.ts` would catch a new route,
and nothing would catch a new write path inside `stageCsv` or `addLedgerFile`;
the add's own suite asserts that its entries arrive in Staged
(`tests/integration/ledger-file-add.integration.test.ts`, "adds a whole ledger
to an empty one: records at once, entries to Staged"), and the move's that it
is refused once a transaction is typed here
(`tests/integration/ledger-file-move.integration.test.ts`, "is refused once a
transaction is typed here, and the rest can still be added").

**House.** **Losslessness is a claim about a named list, not an adjective.** The
two tables above are that list. Anything not in them is undefined, and adding a
row to the second table is a format decision, not a bug fix.

## 9. Matching a name in a file to a record in a ledger

**House.** **A name matches on `normalizeHumanName`: NFKC, trimmed, internal
whitespace collapsed, lowercased** (`src/shared/names.ts`). Capitalization is
preserved on what gets stored and ignored on what gets matched.

- **Categories.** A file's category name is grouped across every row and leg
  that names it, so two rows and a leg asking for the same new category create
  it once and the preview counts it once. An existing category matches and keeps
  the kind it has: a file holding a purchase and a refund for one name does not
  widen it, because a row running against the category is a reversal rather than
  a statement that the category covers both directions, and widening it would
  stop every later refund from moving the figure it should move. An archived one
  is brought back. A name new to the ledger has nothing to preserve, so the
  file's own rows decide: they vote by direction, the category is created as
  whichever direction most of them are, and a tie goes to expense — a refund is
  the minority direction by construction, so a purchase-and-refund pair makes a
  spending category rather than one covering both. (An earlier rule created
  such names covering both directions, and a category covering both agrees
  with whichever direction it is handed: the refund credited income and the
  budget never moved.)

  A caller that may only stage cannot create a category, so the row is staged
  carrying the name **and the kind the file decided**, and the commit makes it.
  The kind has to travel: a commit sees one row at a time, so without it
  whichever row committed first decided, and a refund landing first made an
  income category that filed every purchase in the file against the income
  counter-account and could not be budgeted at all. Which row commits first is
  not a fact about anybody's money.

  *Checked by:* `tests/integration/budgets.integration.test.ts`, which imports
  one file spending and refunding against one category and asserts the kind
  survives, commits a deferred file in both orders and asserts the same answer,
  and `tests/integration/import-export.integration.test.ts`.
- **Payees.** An imported payee is rewritten to the spelling the payee screen
  already considers canonical, using the same query and the same comparator that
  screen uses (`canonicalizeImportedPayees`,
  `src/server/services/import-export.ts:683-738`). Two copies of "which spelling
  wins" is two places for the answer to drift. A payee new to the ledger takes
  the spelling most of the file's rows use, and either way the others are
  reported as `renamedFrom`.
- **Accounts**, when the import sends `accountColumn`
  (`src/server/services/csv-accounts.ts`). A name matches the one account here
  of the same normalized name that is neither archived nor frozen and is in the
  currency the file states, where it states one. **Nothing else is a match, and
  no name is settled without somebody.** A name with no match is a question with
  the three answers a Simple Balance file's import has for a record it only
  names: use another account here, open one, or leave its rows for review. A
  matched name can be sent elsewhere too, because two banks may both have a
  "Checking" and only the person can see that it is the wrong one. Until every
  name is settled a stage is refused, and a dry run says which are left.

  Opening one needs a type, because no file states it, and a currency where the
  file states none. It opens on the earliest day a row names it, at zero or at
  the balance the file says it started with, through `createAccount`, so a
  plan's limit and a name already taken refuse it there, in the dry run as well
  as in the stage.

  The column is guessed as `account` or `account name`, which is what Actual
  Budget, Quicken, Monarch and YNAB write, and Mint did. The guess is
  answered beside `suggestedMapping` and never in it: a script that sends that
  mapping back would have had its rows filed by a column it never knew of. A
  column naming more than five hundred accounts is some other column, so a guess
  is dropped and a choice refused.

  A row naming no account goes to the one chosen for the import, or to one
  opened for it with `newAccount`, or is staged asking for one. **The account
  such rows go to can be opened with the import**, on the terms a named one is,
  because a file is what most people have on their first day and it had to wait
  for a form. Sending both is refused: an import that named an account here and
  opened another would leave the second empty. Nothing is opened for a file with
  no row to put in it, one whose every line is here already among them, and one
  that states another currency than the account is to be opened in is refused, as
  a named one is. A transfer with one side blank is staged asking for it and
  never takes the chosen account, which would invent half of a movement. In
  another product's file two rows for one transfer stay two rows: those files do
  not reliably mark one, and pairing them is a guess about somebody's money.

  *Checked by:* `tests/integration/csv-accounts.integration.test.ts`,
  `tests/csv-accounts-ui.test.tsx` and, from the keyboard,
  `tests/browser/csv-import-accounts.spec.ts`.
- **What the caller gets back.** `referenceResolution` reports every account as
  `existing`, `new` or `deferred`, or on a dry run `undecided`, every category as
  `existing`, `new`, `updated` or `deferred`, and every payee as `existing` or
  `new`, before anything is committed. A dry run reports the same thing and
  writes nothing.

**Binding.** `AGENTS.md`: "`ledger:stage` proposes and never decides. Creating an
account or a category, bringing an archived category back, or widening what kind
of entry it may carry are changes to the ledger's own records and need
`ledger:write`, wherever they are reached from, including a CSV import." A `ledger:stage` caller gets
`deferred` with a null `categoryId`, and the row stages carrying the name it
came with. The commit, which needs `ledger:write` anyway, is what makes the
category. Opening an account is the same line, and it is refused outright: the
caller chose to open it, so there is nothing to defer.

*Checked by:* `tests/integration/import-export.integration.test.ts:144`, `:483`
(concurrent creation of the same normalized name), `:527` (never resolved
through another tenant), and
`tests/integration/mcp-scope-boundaries.integration.test.ts`.

**House.** **A resolved row carries an id or a name, never both.** Once a name
resolves, it is cleared from the draft and from the leg. A staged row holding
both had the name re-applied at commit, which silently undid a mass edit that
had cleared the category.

The invariant is held by `assign` and `writeTarget` in
`resolveImportedCategories` clearing `categoryName` alongside every id they
write, and by nothing else — two call sites and a convention.

*Checked by:* `tests/integration/import-resolved-category-channel.integration.test.ts`,
which stages all three shapes against a real database: a name the importer
resolved, an id the file carried beside a name, and a split leg, which resolves
through its own branch. The defect is invisible until somebody's categories come
back, so it needs a test rather than a sentence.

## 10. Duplicates

**House.** **An import never refuses a row for being a duplicate. It badges it,
and the commit refuses.**

One row is left out rather than badged, and it is not a guess. A transfer is a
row in the export of either of its accounts, so somebody who exports two
accounts and imports both files sends it twice. An import reading accounts
leaves the second one out when every cell agrees, the id it had in its own
ledger included, with a row already waiting or committed, and says how many it
left out (`skippedCount`). Every cell, because somebody who copies a row in a
spreadsheet to add another has that id twice and two different entries. A row
since discarded, or whose entry was deleted, is not here any more, and comes in
again.

*Checked by:* `tests/integration/csv-accounts.integration.test.ts` ("the same
transfer in the exports of both its accounts").

For every other row there are three mechanisms, and they are deliberately not
the same strictness:

1. **The stored fingerprint.** Every staged row gets one key: the external
   reference when the row has one, because that is an identity rather than a
   guess, otherwise a heuristic key over type, date, payee, account and amount
   (`stagedDuplicateKey`, `src/server/services/transactions.ts:4332-4335`). Two
   waiting rows repeat each other when they share it, and also when they moved
   the same money on the same day for the same payee: one bank's OFX gives a
   line a reference and its CSV of the same month gives it none.
2. **The advisory badge.** The queue also looks for a committed transaction that
   moved the same amount the same way through the same account within
   `LIKELY_DUPLICATE_DAYS`, which is three (`src/shared/domain.ts:2053`,
   `src/server/services/staged-sql.ts:495-559`). The payee is ignored outright
   and the date gets three days of latitude, on purpose: the bank posts when it
   settles rather than when the card was swiped, and it names the merchant its
   own way. An entry that already carries the row's own reference is found
   whatever its day or its amount, because a bank gives a reference once. This
   decides nothing. It opens a review.
3. **The commit guard.** `findDuplicate` demands the same day and the same
   payee, or an exact external-reference match. A commit that hits it refuses
   the whole batch unless the caller sends `allowDuplicates`.

All three compare what moved rather than the type it was filed under. A line a
bank reports as a withdrawal is one half of the transfer somebody later made of
it, so a statement imported again is matched against the transfer from either of
its accounts, on the amount that account saw. Two transfers sharing one half are
two transfers. Until then a withdrawal was never compared with a transfer, and
the line came back as new
(`tests/integration/transfer-halves.integration.test.ts`).

A part of a split that is in another account is compared the same way, with that
account's own line and with a transfer between the two accounts, which is how a
program's file for the loan has the principal of a payment. A transfer from any
other account is money of its own, and so is another split with an equal part
(`tests/integration/split-part-joins.integration.test.ts`).

Loosening the guard to match the badge would start turning down two genuine
coffees bought on one card in one week. Tightening the badge to match the guard
would stop it catching anything real. **They are two different questions and
they get two different answers.**

Actual Budget recommends OFX over CSV precisely because "They provide an id that
we can use to avoid importing duplicates". We read that id when the file has
one: map it to `externalId`, let one of our own exports carry it, or import the
OFX itself, where a line already here is left out before it is staged
([`statement-files.md`](statement-files.md#6-the-same-line-twice)).

A row that is one half of a transfer whose other half is here as a row of its
own is not a repeat, and none of the three says so. It is offered to a person as
a possible transfer, and joining the two keeps both banks' references. The second
is `destinationExternalId`, which every check above reads beside `externalId` and
which travels in `roundtrip_text_json`.

*Checked by:* `tests/integration/duplicates.integration.test.ts:63` (the
heuristic guard), the staged-against-staged case at `:283` and rows that repeat
each other at `:693`, and
`tests/integration/csv-roundtrip-fidelity.integration.test.ts:75-123` for the
external reference surviving a round trip.

## 11. Errors, addressing, and what refuses the whole

**House.** **A bad row is not an error, it is a queue entry.** Every reader in
`src/shared/csv.ts` and `src/server/services/import-export.ts` returns a row of
`{ draft, issues, rawData, partial }` and keeps every field it could read.
Returning nothing threw away five good fields because a sixth was unreadable and
left somebody retyping a date the importer had already understood.

This sidesteps the partial-success problem that HTTP 207 exists to answer, and
it sidesteps it correctly. [`http.md`](http.md#the-bulk-selection-contract)
carries the argument for why this API never returns 207; the import path is the
case where the alternative is most tempting, because a file really does arrive
part good and part bad, and the queue is what lets it.

**Binding** for the commit, **House** for the other two. Three levels, and each
refuses whole at its own level, before writing anything:

- **The file.** `stageCsv` refuses the whole file for a file-level fault: over the byte limit, over the row cap, unterminated
  quotes (`MissingQuotes` or `InvalidQuotes`,
  `src/server/services/import-export.ts:1312-1327`), an
  account the caller does not own, or no mapping for a file we do not recognize.
  It never refuses a file for a bad row.
- **The batch.** One import is one `import_batch`, and the queue can be
  filtered, mass-edited and committed by batch id.
- **The commit.** `AGENTS.md`: "Bulk commits are explicit-ID and
  validate-first". A row that fails validation, or repeats another row in the
  same selection, refuses the whole selection.

Past five hundred rows a stage and a commit are written in batches, and one that
stops after it has started is finished by sending it again
([`services.md`](code/services.md) 2.1).

*Checked by:* `tests/bulk-row-cap.test.ts` for the caps,
`tests/integration/import-export.integration.test.ts:107` for the idempotent
replay that binds a stage to the file and mapping it was run against, and
`tests/integration/duplicates.integration.test.ts:283` ("detects selected staged
duplicates in dry runs and commits atomically only with override") for the
commit that refuses whole.

**House.** **What is not an entry is left out and counted, and never staged as a
broken one.** Three things in a file are not entries, and the stage and the dry
run answer with how many of each as `leftOut`, which the page says in a sentence
apiece:

- **a row whose status says the money has not moved** (`notMoved`). The mapping
  names the column and the values that mean it has. Only a word known to mean
  otherwise is left out by default, so a status nobody has seen arrives in the
  queue, where somebody can look at it.
- **a balance the file starts an account at** (`openingBalances`). An account
  the import opens starts there. One already here is counted where it opens at
  the same figure, and so is a balance of nothing. Where it opens at another the
  row is staged like any other: left out, the account would be short by that
  much with nothing to say so.
- **a row with neither a date nor an amount** (`notEntries`), such as a closing
  balance or a disclaimer. A file in which that is every row is read whole,
  because the likelier fault is a mapping that names a column the file lacks.

**A fee is an entry of its own.** One entry cannot be both what somebody was
paid and what it cost them, so a mapped fee column adds a row for each fee under
the category named with it, on the day and with the payee of the row it was
charged on. A row that is nothing but a fee is that one entry. Whichever sign
most of the column has is a charge, since Stripe writes one without a minus and
PayPal with.

*Checked by:* `tests/csv-layout.test.ts` ("rows that are not one entry each"),
`tests/integration/csv-layouts.integration.test.ts` ("counts the rows whose
money has not moved and brings in the rest", "makes a fee an entry of its own,
under the category somebody named"), `tests/csv-columns-ui.test.tsx` ("what a
file has besides its columns").

**House.** **An issue is addressed by field, with the sentence for a person and
the field for the form**, which is the shape `common.md` sets for errors
everywhere. `{ field, message }`, where `field` is the column name for a file
fault (`simple_balance_format`, `legs_json`) and the draft field for a value
fault (`date`, `amount`, `payee`, `account`).

*Checked by:* `tests/domain.test.ts` ("keeps what it read from a row it could
not finish"), `tests/integration/import-export.integration.test.ts:605`.

**House. A row number is the file's own line.** Rows count from one with the
header as row 1, which is RFC 7111's convention, and `csvFileLine`
(`src/shared/csv.ts:539`) is the single place that says so. It is adopted as a
convention and labeled that way rather than as conformance, because RFC 7111 is
an Independent Submission carrying the disclaimer that it is "not endorsed by
the IETF and has no formal standing in the IETF standards process", and because
the header-as-row-1 half is our inference from one of its examples rather than
something it states.

It needed a helper because Papa Parse reports two bases and neither is that one.
A `FieldMismatch` counts from zero over data records with the header already
removed; a `Quotes` or `MissingQuotes` error counts from zero over physical
records with the header among them. So a file whose fourth line had too few
fields said `Row 3`, and one whose third line opened a quote it never closed
said `Row 2` — two numbers, both wrong, and wrong by different amounts. The
preview's `Row N` sentences and the `row` on the parser errors a refused file
hands back both go through the helper, so an API caller and a person reading the
panel are given the same number for the same fault.

Lines above the headings are counted, so the number is still the file's.

Blank lines are skipped before anything is counted, so an interior blank leaves
the number one low; a trailing blank, which is the common case, comes after
everything it could shift. Nothing else numbers a row at all: the queue shows no
position (`src/client/pages/StagingPage.tsx:1631-1686`) and a staged row stores
no source row number (`src/server/db/schema.ts:1179-1501`), so a queue entry is
traceable to a line only through its `raw_data`.

*Checked by:* `tests/domain.test.ts` ("reports the file's own line for a row with
too few fields", "counts the header as row 1, so the first data row is row 2",
"says nothing rather than guessing when the parser gave no row", "shifts a field
mismatch by two and a quote fault by one").

**House. The preview shows the first rows as they will be interpreted**, so a
right preview and a wrong import is a bug rather than a surprise.

Before a dry run the panel shows the file's own cells. A dry run replaces them
with the first rows as the server read them — date, payee, account, category,
amount and the issues each row carries — out of the same `sample` an MCP caller
receives (`src/server/services/import-export.ts:1911`), rendered through
`summarizeStagedDraft`, which is the queue's own summarizer rather than a second
copy of it. A row that could not be assembled is shown from its `partial`.

**What the preview says of a row is what the stored row will say.** An archived
or frozen account is not refused (the rows can still be given another account in
the queue, and refusing would narrow a path somebody can take), but every row on
one is stored with an issue, and a row that repeats an entry already here is
stored marked. So a dry run puts each row through the check a stored one gets
and writes none of them (`foreseeImportedStages`,
`src/server/services/staging.ts`), against the accounts and categories the
import would leave rather than the ones here before it. A real stage reads the
answer back off the rows it wrote. `invalidCount` is the rows with an issue,
`validCount` the rest, `duplicateCount` how many of those look recorded already
or repeat each other, and each sampled row carries `possibleDuplicate`. Counting
from the file alone called ten thousand rows ready that had all been committed
the month before.

A field the reader could not read has the reader's sentence and not the draft
schema's beside it. A date nobody could parse was stored as that and as "Enter
the date", which is what had been done.

The category is the part that had to be fixed on the server to be shown at all.
A dry run creates nothing, so a category the file names but the ledger does not
have had no id to report and no name either: the row came back saying nothing,
and the panel would have reported "Uncategorized" for precisely the categories
the real stage was about to create. A dry run now defers the name and the kind
onto the draft the same way a `ledger:stage` caller's does, which writes nothing
and is what makes the sample answerable — by the browser and by an agent alike.

`CsvPreview.errors` is shown too, which it never was. It is reported as the rows
the parser could not read among those the preview reads, not as a count over the
file: `previewCsvFile` takes twenty-five (`src/server/csv-parse.ts:38`), so a
fault past that one is not in it. The messages are shown as the parser wrote
them, `Row N` and all; what N counts is settled by the item above, which is the
file's own line with the header as row 1. Two are ours, because they are about
the file and no row of it: one with nothing in it, and one with no mark between
its columns.

An interpretation is discarded the moment a control that decides how the file is
read changes — mapping, date format, decimal separator, accounts — and it is
stamped with those settings when the request is sent rather than when it
returns, because a control touched while a dry run is in flight would otherwise
label a stale reading as current. The counts go with it. What survives is a
completed stage: it describes rows already written, so it is history rather than
a prediction and cannot go stale. The same stamp holds **Stage all rows** after
one, until the file is read another way or chosen again, because a second press
put every row in the queue twice.

This is the parity rule one level below a route: the dry run's per-row reading
reached an agent and reached a person as two counts, which is the same defect as
a request field only an agent ever sets.

*Checked by:* `tests/import-ui.test.tsx` ("shows the first rows as they will be
read", "names a category the file will create", "stops showing an interpretation
the controls no longer describe", "keeps what a completed stage reported when
the controls change", "stamps an interpretation with the settings it was run
under", "shows the parse errors the preview reported", "counts a row that looks
recorded already apart from the ready ones", "holds a file already staged until
it is read another way or chosen again") and
`tests/integration/import-export.integration.test.ts` ("names the category a dry
run has not created, without creating it", "previews a file staged onto an
archived account the way its rows are stored", which compares the dry run and
the real stage with the stored issues row for row, and "what a file is said to
come to") and
`tests/integration/account-limit.integration.test.ts` ("previews a file staged
onto a frozen account the way its rows are stored", over `stage_csv` and
`get_staged_transaction`). Whether the two screens agree in substance stays
review, and section 16 keeps it there.

## 12. Limits

**Binding.** `AGENTS.md`: "Ten thousand rows is the cap, and it is the same
number everywhere: a mass edit, a mass delete, a commit, a CSV import, and a
ledger-file part. An import that stages more than one action can clear is a cap
doing damage."

`DEFAULT_CSV_MAX_ROWS` is `MAX_BULK_SELECTION_ENTRIES`, by construction rather
than by coincidence (`src/server/config-limits.ts:14`,
`src/shared/domain.ts:1912`). `CSV_MAX_ROWS` may lower it; raising it past the
bulk cap only moves the refusal further along, so the configuration ceiling is
the same number.

- **Bytes.** `CSV_MAX_BYTES`, default 10 MiB, configuration ceiling 100 MiB,
  measured as UTF-8 bytes of the decoded string and enforced at the preview as
  well as at the stage, because a file too large to import should say so before
  somebody maps its columns (`src/server/services/import-export.ts:151-162`).
- **The request envelope.** A CSV route and `/mcp` are sized at six times
  `CSV_MAX_BYTES` plus 64 KiB, the six being the worst case for JSON string
  escaping (`src/server/http-security.ts:419-420`, `:1259`).
- **Rows.** Counted after blank lines are skipped, so a trailing newline is not
  a row.
- **Everybody else's time and memory.** A file over 256 KB is parsed in a worker
  thread (`src/server/csv-parse.ts`, `src/server/read-in-worker.ts`). Ten megabytes of rows a few characters long
  takes over a second and 740 MB to parse, and on the main thread nobody else is
  answered meanwhile. The preview's twenty-five rows go the same way, because
  Papa Parse splits the whole file once for each delimiter it tries and took
  nearly as long over them. So large files are also read one at a time, and one
  person's wait behind each other rather than ahead of somebody else's: six sent
  at once off the main thread took four gigabytes.

  *Checked by:* `tests/csv-parse.test.ts` and `tests/fair-share.test.ts` ("work
  done one piece at a time").

*Checked by:* `tests/config-limits.test.ts`, `tests/bulk-row-cap.test.ts:48-99`,
`tests/http-security.test.ts:346-445`.

**Settled, and the gap is deliberate.** An export refuses past
`CSV_EXPORT_MAX_ROWS` — 100,000 — and an import past `configuredCsvMaxRows()`,
ten thousand by default. They are not made equal, and should not be: the import
cap is a fact about what one mass action can then clear, so a file that stages
more rows than a commit can handle is a cap doing damage, while the export is
the way out and capping the way out at what one import can take would mean a
forty-thousand-row ledger cannot leave this product whole.

What closes the gap is both refusals naming the remedy rather than either
number moving. The export says to narrow it with a start and end date; the
import says a larger export can be filtered by date and taken a range at a
time. The import page says the same without a figure, because `CSV_MAX_ROWS`
can lower the server's cap and a browser promising more than the server accepts
is worse than a browser saying nothing, and `export_transactions_csv` tells an
agent the same thing. The browser's Export button fetches the file rather than
following a link, so a refusal is shown in the page as the sentence it is; as a
plain link it opened the JSON envelope as a page of raw text, and the remedy
was there only for somebody willing to read braces
(`tests/transaction-export-ui.test.tsx`).

*Checked by:* `tests/bulk-row-cap.test.ts` ("the export cap against the import
cap"), which asserts the direction rather than the numbers — an edit that
quietly makes them equal fails — and that both refusals still name the remedy.

**Settled: an empty export is a header-only file.** `rowsToCsv` used to return
the empty string for zero rows, which has no header record, so an export
matching nothing was rejected by RFC 4180 readers and by this product's own
`POST /api/v1/csv/preview` and `stage_csv` on `z.string().min(1)`. The one
export somebody is most likely to want to open — "did it work, or is my filter
wrong?" — was the one that could not be opened.

It now takes its columns from a declared list when there are no rows to take
them from (`src/server/services/import-export.ts:2164-2190`).

*Checked by:* `tests/integration/import-export.integration.test.ts`, which
asserts the empty file's header is character-for-character the header a
populated export writes. Two sources for one header is the kind of thing that
drifts, so the test compares them rather than trusting them. And by
`tests/domain.test.ts` ("declares a header row, and the export always writes
one"), which makes the same comparison on `rowsToCsv` directly, out from behind
the integration gate because it needs no database. That is the move section 16
argues for on the recognition set, made here first, so the item there now has a
worked example rather than only a case.

## 13. Formula injection

**House.** A cell beginning `=`, `+`, `-`, `@`, tab, CR or LF can execute when
the file is opened in a spreadsheet. It is House rather than Binding because it
rests on an OWASP community page rather than on a specification, and because the
failure lands in somebody else's spreadsheet rather than in this ledger. It is
not optional for that reason.

**Neutralize the human-readable column, carry the exact value in a JSON channel,
and never neutralize the channel.**

- `neutralizeSpreadsheetFormula` (`src/shared/csv.ts:887-890`) prefixes an
  apostrophe to a triggering value. Its argument is not in a docblock of its
  own: it is on `spreadsheetFormulaPattern` below, which is what the function
  is a two-line wrapper around. The citation used to open at that docblock and
  close at this function, bracketing a neighbour, while the next bullet spelled
  its own as doc-comment-plus-function — one guide, one list, two rules.
- It is applied to exactly nine columns, named at the call site
  (`src/server/services/import-export.ts:2292-2305`): `payee`, `description`,
  `category_name`, `external_id`, `notes`, `account_name`, `tags`,
  `source_account_name`, `destination_account_name`. Free text a person reads,
  and nothing else.
- It is **not** applied to an amount, a rate, a date, an id or a link. A negative
  amount is a number, not a formula, and prefixing it would break the file for
  the spreadsheet the neutralization exists to protect. A link always begins
  `http`, so there is nothing to neutralize.
- `roundtrip_text_json` is never neutralized, and it is what the importer reads
  first. A category named `-Reimbursements` grew an apostrophe on every trip and
  became a second category each time, until the exact value got its own channel.
- `restoreNeutralizedCell` (`src/shared/csv.ts:892-906`) strips the apostrophe
  back off for a file written before that channel existed. It is not injective
  and cannot be: a category genuinely named `'-Reimbursements` and one named
  `-Reimbursements` export identically. It is the best answer available for an
  old file and it beats creating a second category on every trip.

The same split, a neutralized display value beside an exact machine value,
applies wherever text is both read by a person and read back by us. **An
account's name is the exception, and is read from the visible column.** It is
looked up rather than kept, the person sees what it matched before anything is
staged, and somebody who changes an account in their spreadsheet means the
change.

OWASP is candid that no answer is complete: "Microsoft Excel may remove quotes
or escape characters from CSV cells when a file is saved and re-opened. As a
result, commonly suggested CSV injection mitigations may fail", and "There is no
universal CSV sanitization strategy that is safe for all spreadsheet
applications and all downstream consumers". The guarantee here is therefore
stated narrowly: **the exact value survives our own reader, and the visible cell
is neutralized on a best-effort basis for whatever opens it.**

**Closed.** `spreadsheetFormulaPattern` (`src/shared/csv.ts:867-885`) covers
the full-width variants OWASP names, and the leading-whitespace class it allows
in front of them now reaches past U+0020 to the no-break space, the Unicode
spaces and the zero-width space — the same defect one level down, since a wide
space in front of an `=` carried the cell past the test.
`restoreNeutralizedCell` shares the pattern on purpose and widened with it,
which is safe for a file written by an older build: nothing could have prefixed
a value the narrower pattern did not already match, so the apostrophe taken
back is exactly the one that was added.

*Checked by:* `tests/domain.test.ts` ("neutralizes spreadsheet formulas only in
designated free-text columns" and "neutralizes the full-width and wide-space
spellings too", the second written with escapes rather than the characters
themselves so that what is under test survives a copy and a paste),
`tests/integration/csv-roundtrip-fidelity.integration.test.ts:164-196`,
`tests/integration/import-export.integration.test.ts:902` ("round-trips
formula-like text without exposing formulas or changing data").

## 14. What the field does, and what we deliberately lack

**House**, every item. Named as decisions, so an absence does not read as an
oversight, and not checked, because an absence cannot be. Three stood here until
0.2.3 and are built: remembering a layout, a column that says debit or credit,
and turning the amounts over.

- **No import configuration to name, share or edit.** hledger has a rules file
  and Firefly III a saved configuration. Here the columns last used are offered
  again for the same headings (section 4), and that is all there is to keep.
- **No conditional rules.** No `if` blocks, no auto-categorization by pattern.
  The roadmap records why, and records the counter-argument: the agent is the
  rules engine, and the agent is not present during an import unless somebody
  invokes it.
- **No concatenating several columns into one field.** Firefly III allows it.
  One column feeds one field here.
- **No multiplier.** Actual has one.
- **No other format is held to a round trip.** QIF, OFX, QFX and camt.053 are
  read and written ([`statement-files.md`](statement-files.md)), and a file of
  ours read back gives the same rows, but only of what each has room for. This
  item said "no second interchange format" until 0.2.3, and section 1 has what
  changed.

*Not checked mechanically.* This section records what other tools do and what
this format deliberately lacks. There is no rule here to enforce; it exists so a
gap reads as a decision rather than an oversight.

## 15. Changing the format

**House.** In order, and all of it in one commit:

1. Decide whether the change is additive. Adding a column read when present and
   missed when absent is additive. Changing what an existing column means is
   not.
2. If it is additive, add the column **outside** `APP_CSV_COLUMNS`, and add the
   reason to the comment there, as `legs_json`, `external_id` and
   `account_name` do.
3. If it is not additive, change `APP_CSV_FORMAT` and keep the previous reader
   reachable.
4. If the new value is free text a person reads, put it in the neutralized
   visible column **and** in `roundtrip_text_json`. One or the other is a bug,
   except for a name that is only looked up (section 13).
5. Add it to the column table in section 6, saying whether it is read back.
6. Add it to one of the two tables in section 8. A field in neither is
   undefined.
7. Extend the round-trip test rather than adding a new one, so the fidelity
   claim stays in one file.

*Checked by:* `tests/integration/csv-roundtrip-fidelity.integration.test.ts`,
which pins the round trip the version token protects. *Not checked:* that
`APP_CSV_FORMAT` is left alone for an additive change, which is process. The
recognition set is checked in both directions by `tests/csv-guide.test.ts`,
and the two directions fail differently: lengthening it makes every older file
unrecognizable, and shortening it widens recognition onto files that are not
ours. An earlier version of this said shortening was the one that orphaned
older files, which is the wrong way round.

## 16. What is checked, and what is not

Checked:

| Rule | Test |
| --- | --- |
| Quoting, escaping, embedded newlines | `tests/domain.test.ts` |
| Delimiter and header detection | `tests/domain.test.ts` |
| Localized amounts, including refusals | `tests/domain.test.ts` |
| Direction stated once, eleven cases | `tests/domain.test.ts` |
| A partial row keeps what parsed | `tests/domain.test.ts` |
| Formula neutralization, by column | `tests/domain.test.ts` |
| The media type names a header, and every export writes one | `tests/domain.test.ts` |
| A BOM is stripped, and our own export is still recognized | `tests/csv-guide.test.ts` |
| Departure 1: the trim, and interior whitespace left alone | `tests/csv-guide.test.ts` |
| An inherited property name is a missing column | `tests/domain.test.ts` for the server reader, and `tests/import-preview-inherited-column.test.tsx` for the one place in the client that indexes a parsed row by a name the uploaded file chose. A `__proto__` header parses to a row with no own property of that name, so `?? ""` does not catch it, React refuses to render the object it answers with, and the error boundary replaces the whole app the moment the file is chosen |
| The recognition set, against addition | `tests/integration/csv-roundtrip-fidelity.integration.test.ts` |
| External reference, transfer category, formula-named category, same-ledger reimport | `tests/integration/csv-roundtrip-fidelity.integration.test.ts` |
| Splits across a round trip, and the always-present column | `tests/integration/splits-roundtrip.integration.test.ts` |
| Cross-tenant import, idempotent replay, deleted rows never exported | `tests/integration/import-export.integration.test.ts` |
| Scope deferral on a `ledger:stage` import | `tests/integration/mcp-scope-boundaries.integration.test.ts:113-147` |
| Duplicate guard, staged against staged, and the commit that refuses whole | `tests/integration/duplicates.integration.test.ts` |
| The recognized file hides its mapping controls | `tests/import-ui.test.tsx` |
| Section 4: the export check and the column guess are the server's, and the page and `preview_csv` are handed the same one | `tests/csv-guide.test.ts`, `tests/import-ui.test.tsx`, `tests/integration/ledger-file-export-route.integration.test.ts` |
| Section 4: the date order and the decimal separator come from the whole column, and are asked about only when the file leaves them open | `tests/csv-cells.test.ts`, `tests/csv-columns-ui.test.tsx` |
| Section 4: what the columns are guessed to be, over the headings some twenty banks and apps write, and the five programs known by theirs | `tests/csv-layout.test.ts`, `tests/integration/csv-layouts.integration.test.ts` |
| Section 11: what is not an entry is left out and counted, and a fee is an entry of its own | `tests/csv-layout.test.ts`, `tests/integration/csv-layouts.integration.test.ts` |
| Section 9: an account column files each row under the account it names, and nothing is opened or picked without somebody | `tests/integration/csv-accounts.integration.test.ts`, `tests/csv-accounts-ui.test.tsx` |
| Section 10: one transfer in two accounts' exports arrives once | `tests/integration/csv-accounts.integration.test.ts` |
| Section 12: a large file read off the main thread comes back exactly as it did on it | `tests/csv-parse.test.ts` |
| Section 11: a file staged onto an archived or frozen account is counted and sampled with the issue its rows are stored with | `tests/integration/import-export.integration.test.ts`, `tests/integration/account-limit.integration.test.ts` |
| A row number is the file's own line, whichever fault it came from | `tests/domain.test.ts` |
| The dry run's rows are shown as read, and dropped when the controls change | `tests/import-ui.test.tsx` |
| A dry run names the category it has not created, and creates nothing | `tests/integration/import-export.integration.test.ts` |
| What §9's `referenceResolution` reports about payees is what §11's preview shows and what the import stored, on a row that stages `partial` rather than as a draft | `tests/integration/import-partial-payees.integration.test.ts`, which is the identical defect the categories resolver had one field over: `canonicalizeImportedPayees` opened its loop with `if (!row.draft) continue;` and never looked at why a row had no draft |
| Row cap, byte cap, request envelope | `tests/bulk-row-cap.test.ts`, `tests/config-limits.test.ts`, `tests/http-security.test.ts` |
| The export route is a named MCP-parity exception | `tests/mcp-parity.test.ts` |
| Departures 2 and 4: a blank line is not a record, a repeated header is not overwritten | `tests/csv-departures-and-columns.test.ts` |
| Section 5: an empty cell, a zero and a label are three different things | `tests/csv-departures-and-columns.test.ts` |
| Section 9: a resolved row carries an id or a name, never both | `tests/integration/import-resolved-category-channel.integration.test.ts` |
| The neutralized column list matches the free-text columns, in the code, section 6's table and section 15's prose | `tests/csv-departures-and-columns.test.ts` |
| Section 6: the columns are recognized in any order and read by name, and the recognition set is exactly what has shipped — held as set equality, so a removal widens recognition and an addition orphans every older file | `tests/csv-guide.test.ts` |
| Section 16: a header a file chose cannot reach `row[header]` in the preview, so an inherited property name such as `__proto__` cannot replace the whole app with the error screen the moment the file is picked | `tests/import-preview-inherited-column.test.tsx` |

Not checked mechanically, in the order they are worth building:

1. **A round-trip property test** over one ledger holding a non-ASCII payee, a
   formula-triggering payee, a mixed-currency transfer and a split. The pieces
   exist in four files now, and the half of the `AGENTS.md` round-trip sentence
   that had no test — committing a restored cross-currency transfer and
   comparing the rate — is one of them. What is left is the property: one ledger
   holding all four, carried round together.
2. **Landed.** The recognition set against removal, out from behind the
   integration gate exactly as this item argued: `tests/csv-guide.test.ts`
   spells the committed set out and holds it to `APP_CSV_COLUMNS` as set
   equality, so a removal widens recognition and an addition makes every older
   file unrecognizable. The same file shuffles the nineteen columns into reverse
   order and re-imports, which is section 6's claim that order is not part of
   the contract. Kept here with its number because the items around it are cited
   by position.
3. Whether the preview shows what the import will do. That one is review, and it
   stays review, because the thing being judged is whether two screens agree.

The neutralized column list was item 3 and is in the table above. It is held
three ways round — the list the exporter passes, section 6's "formula-
neutralized" rows and section 15's "exactly eight columns" — plus the relation
to the reader: a column the reader puts through `restoreNeutralizedCell` is one
the writer neutralized, and a column the writer neutralizes that the reader does
not restore is one section 6 marks as never read back. That last pair is what a
new text column added on one side alone breaks.

Row addressing used to be item 5 here. The convention is adopted: `csvFileLine`
(`src/shared/csv.ts:539`) counts the header as row 1, which is RFC 7111's
convention, and "a row number is the file's own line, whichever fault it came
from" is in the table above with four cases behind it. Column addressing is not
adopted and is not worth a row of its own, because nothing in this format
addresses a cell by column number.

The BOM used to be item 1, and called itself the cheapest test missing from
this interface while staying unbuilt for two releases. `tests/csv-guide.test.ts`
builds it, and building it changed the rule rather than confirming it: section
3 gave the behavior to Papa Parse alone, and mutation showed our own `trim()`
holds it too, because U+FEFF is ECMAScript WhiteSpace. **That is the argument
for building the cheap one first.** A test whose only job was to pin a
dependency is what found the guide naming the wrong mechanism, and a sentence
citing a version number could not have — which is the same reason the version
in that bullet went two releases wrong with nothing to notice.

A rule that appears in neither list is a rule nobody is responsible for, and that
is a defect in this guide rather than in the code.

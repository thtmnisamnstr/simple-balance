# Upgrades

Everything persistent is in PostgreSQL. The container holds nothing you need to
keep, so upgrading is swapping it for a newer one.

## Before you upgrade to 0.2.3

**One thing to do by hand, and only on a `single` deployment whose database
machine is `medium` or `large`.** The rest is fifteen migrations, which run
themselves, and no new setting: a deployment that changes nothing starts and
serves what it did. Every agent connected before the upgrade stays connected
after it. This note is written as work lands rather than when the release is
cut.

**Give the `single` profile's database room for a large report.** A container
gets 64 MB of shared memory from Docker, whatever the machine has, and at
`medium` and `large` a report over a couple of million entries needs more and
fails with `could not resize shared memory segment`. The new
`deploy/compose/single/compose.postgres.yml` allows 2 GB, which reserves
nothing. `pulumi up` and a new image do not carry it to a machine that is
already running, so copy the file to `/opt/simple-balance/` on the database
machine and run

```sh
cd /opt/simple-balance && sudo docker compose -f compose.postgres.yml up -d --wait
```

PostgreSQL restarts once, for a few seconds. At `small` it does no harm and can
wait. The chart gives its own database the same with the upgrade.

**It closes forty-five dependency advisories**, and one is a reason not to leave the
upgrade long if people you do not know can sign up: before it, anybody signed in
could send a CSV that held the server up for minutes. The changelog has the
rest.

**A path with a backslash in it, or a dot segment written as `%2e%2e`, is
answered 400.** It was a 404, or whatever the path resolved to. No page, route
or client of this product sends one.

**The `ha` profile's database image moves from PostgreSQL 18.6 to 18.7**, which
reads the same data directory. The tag is still `14.2.0-pg18`, so a node that
already holds the image keeps running 18.6 until it pulls again. Nothing here
needs 18.7, so there is nothing to do.

**Agents sign in through a new OAuth server, in tables of its own.** better-auth
1.7 replaced the one 0.2.2 uses. `0028_oauth_provider_tables.sql` creates four
tables and copies into them every agent's registration, approval and unexpired
tokens. It is one row per agent and per grant, so it takes a moment however large
the ledger is. It holds a lock on the old tables while it copies, and a 0.2.2
server still running waits for it.

**The second migration, `0029_statement_import_kind.sql`, reads no row.** It adds
one value, `statement`, to the kinds of import. While a 0.2.2 server is still
running beside this release, it cannot answer an agent's `list_import_batches`
for somebody who has imported a bank file; the browser is not affected.

**The third, `0030_change_proposals.sql`, adds one empty table**, for changes an
agent has asked for and nobody has decided. It takes the same moment on any
ledger, and a 0.2.2 server never reads it. On a cluster it is distributed with
the rest of the ledger, which the migration does.

**The fourth, `0031_http_actor_source.sql`, reads no row.** It adds one value,
`http`, to the ways something is done to a ledger. While a 0.2.2 server is still
running beside this release, it cannot answer an agent's `list_audit_events` for
a page with something a program did on it. The browser shows such an entry as
`http`.

**The fifth, `0032_transfer_joins.sql`, rewrites no row.** It adds three empty
columns and two indexes over them to the staged rows and the transactions, two
values to the kinds of thing they may be, and one empty table, distributed with
the rest on a cluster. Building the indexes reads both tables once, about what
`0026` cost on the way to 0.2.2. Nobody can read or write either table from then
until the last of the fifteen is done, because all fifteen are one transaction.
That was 0.6 seconds with 400,000 transactions and a million entries of history.

This is also the one that can meet a 0.2.2 server's own writes the wrong way
round, on a rolling update. PostgreSQL then ends one of the two. If it is the
migration it is run again, three attempts in all, and if it is somebody's
request they are told it failed and nothing of it was written.

**The sixth, `0033_suggested_categories.sql`, rewrites no row.** It adds one
column to each person's settings: whether waiting rows are offered a category.
It is on for everybody and can be turned off in Settings. A script that commits
staged rows gets what it always did, because a suggestion is used only where the
request names it. A 0.2.2 server running beside this release has never heard of
one, so a commit it answers during the upgrade leaves the rows uncategorized
even where you said to use them. They are in the books and can be categorized
there.

**The seventh, `0034_starter_categories_answered.sql`, rewrites no row** either.
It adds one more column to each person's settings: whether they have answered
the offer of categories to begin with. Only somebody with no category at all is
ever offered it.

**The eighth, `0035_agent_access.sql`, rewrites no row.** It adds one empty
column to the agents' approvals and an index over what agents did to the
history. Building the index reads the history once, and nobody can write to it
until it is done: 0.4 seconds for a million entries that were already in memory,
and longer where they have to be read from disk.

**The ninth, `0036_entry_links.sql`, rewrites no row.** It adds one empty column
to the transactions, for links.

**The tenth, `0037_tags.sql`, rewrites no row** either. It adds one empty table of
tags, and an empty column to the transactions and to the parts of a split, with
an index over each. Building the indexes reads both tables once, as `0032` does.

**The eleventh, `0038_saved_filters.sql`, adds one empty table**, of the filters
people save by name. It and the table of tags are distributed with the rest on a
cluster.

**The twelfth, `0039_reconciliation.sql`, rewrites no row.** It adds one value to
the kinds of account the server keeps for itself, one column with a constant
default to the transactions, and three empty tables, distributed with the rest
on a cluster.

**The thirteenth, `0040_repeating_funds.sql`, rewrites no row.** It adds one empty
column to the budgets and a check that reads them once, one row to a budget.

**The fourteenth, `0041_split_parts_in_accounts.sql`, rewrites no row.** It adds
two empty columns to the parts of a split, with an index over each, and four to
the accounts, for a loan's rate and payment. It reads the parts of splits once
for the indexes and once for a foreign key, and only a split has rows there. It
reads the transactions once, for an index over the balance adjustments nobody
has filed.

**The fifteenth, `0042_month_start.sql`, adds one empty table**, of the days
people chose for their months to start on. On a cluster it is distributed with
the rest. No budget is rewritten when somebody chooses one.

**Wait for the last 0.2.2 server to stop before importing a file or using what
is new**, on a rolling update or after going back. This is what goes wrong where
a 0.2.2 server answers instead, and most of it says nothing:

- It does not know the new CSV choices and leaves them out without a word. A
  file staged with **An amount without a minus is** money out has its purchases
  waiting as deposits, and one with a column of account names has every row on a
  single account. Nothing is in the books until you commit it, so look at the
  rows, delete them if they are wrong and import the file again.
- It cannot finish an import that stopped part-way here. Sent the same request,
  it starts from the beginning, and the rows that were in are there twice.
- It fails an agent's `get_staged_transaction` for a row that is half of a
  joined transfer.
- It can edit a transfer that somebody has joined and not yet committed until it
  has one side, which loses the other. If it commits one, that is a single
  transfer in the books, as it should be, but without the second bank's
  reference: importing that statement again marks the line as a possible
  duplicate where this release would refuse it.
- It has never heard of a tag or a link. A waiting row it saves or commits loses
  both, and a template or a recurring transaction it edits loses the tags it
  had, as a split does where its parts are sent without their ids. Its own form
  sends them. An ordinary transaction it edits keeps both.
- It cannot narrow a report to some of your accounts, or anything to several
  accounts, a tag or what is uncategorized, or set a year beside the one before.
  It leaves the choice out and answers for everything, under a page that still
  shows what you chose. Transactions and Staged on one account are right from
  either server, except that it leaves out a split with only a part in that
  account: a loan's page shows the right balance and none of its payments.
- Its cash flow report is wrong where a split has a part in an account, and
  shows a balance adjustment as Other. Income and expenses and the trial balance
  are right from either server.
- It puts a part of a split that is in an account down as income or spending
  when it edits, restores or mass edits the entry, and does the same with a
  balance adjustment. This release finds those and puts them right by itself, as
  it starts and every few minutes after, and the entry's history says so. There
  are two it cannot: a split that 0.2.2 moved onto the account one of its parts
  is in, and one it moved to an account in another currency. Open those and
  choose the accounts again. The log has each one's id, and exporting your
  ledger names them by payee and date.
- A balance adjustment it commits from Staged goes in as ordinary spending or
  income, and nothing puts that right. Delete the entry and set the balance
  again.
- It cannot save a split that has a part with a minus sign, or give a category to
  a part that is in an account. It refuses and changes nothing. It cannot write a
  Simple Balance file for somebody who has the first; a CSV works.
- It cannot commit a waiting row with a part in an account. A commit of many rows
  with one of those among them puts none of them in.
- It does not propose a recurring transaction that has tags or a part in an
  account, and logs an error for it every few minutes. This release proposes it.
- It fails an agent's `list_transaction_templates` and
  `get_transaction_template` where a template has either.
- It asks a budget that saves for a repeating bill for what one that saves up
  once would ask for. If it edits one, the bill's date becomes the first day of
  its period and has to be set again. Where the bill is due on the 29th, 30th or
  31st and its budget was changed part-way, it may ask for nothing and refuses
  to edit it. Taking the target off one, or turning it into another kind of
  budget, fails and changes nothing.
- It shows calendar months to somebody who chose the day their month starts on.
  The budgets it writes are right from either server.
- It keeps no closing balance from a bank file it stages, so none is offered when
  you reconcile that account.

**The Overview no longer shows an empty Budget panel** to somebody who has never
set a budget. Budgets is still in the sidebar, and the panel is there as soon as
one is set.

**A token you gave an agent now works on `/api/v1` as well as `/mcp`**, on the
scopes you allowed it and for nothing more. Deleting an account, passwords and
billing take none. If a proxy in front of your deployment let `/mcp` through for
programs and kept everything else for people, that is still where the line is.
If a proxy adds an `Authorization: Bearer` header of its own to every request,
the browser app works as it did.

**Letting an agent in starts at less than it asked for.** The screen used to
grant everything requested. It now offers each level and starts at read and
propose, so somebody who presses **Allow access** without reading gives an agent
less than they did in 0.2.2. An agent already connected keeps what it has. If
one says it cannot write, connect it again and choose **Read, propose and
write**.

**An agent's sign-in lasts ninety days unused, where it lasted seven.** One
already connected gets the longer time when it next refreshes, which one in use
does within the hour. **Settings > Connected agents** ends any of them at once,
and changing your password ends all of them. While a 0.2.2 server is still
running beside this release, a refresh it answers is good for seven days, until
the next one.

**Look in the log for an agent that a later release will turn away.** Nothing is
refused yet. A line starting `An agent comes back to` names a machine an agent
is sent back to over plain `http`: give that agent an `https` address. One
starting `An agent asked for access to` names a server that is not yours: give
the agent this server's address, the one in `APP_BASE_URL` with `/mcp` after it.
An agent on the computer you approve it from keeps its `http://localhost`.

**An `ha` cluster starts sending reminders.** It never had, because of a defect
this release fixes. The first sweep after upgrading sends one message for each
template reminder that was missed, about the most recent day it missed.

**An import that names no date format is read differently.** `POST
/api/v1/csv/stage` and `stage_csv` took a file with no `dateFormat` to be
year-month-day, and staged every row of one that was not with an unreadable
date. They now work it out from the whole column, and answer `422` naming the
field where the file does not settle it. A script that sends `dateFormat` gets
what it always did, and a two-digit year besides. A row with neither a date nor an amount, such as a bank's
closing line, is left out and counted in `leftOut` instead of being staged.

**Agents are offered more tools.** Three are for bank files, and an MCP client
loads their descriptions with the rest, about 2,100 tokens at `ledger:read` and
5,000 above it. Nine are for proposed changes: two at `ledger:read`, about 2,000
tokens, eight at `ledger:stage` and all nine at `ledger:write`, about 15,000. Six
are for the two halves of a transfer: two at `ledger:read`, three at
`ledger:stage` and all six at `ledger:write`, about 3,900, 5,400 and 8,700.
`preview_csv` and `stage_csv` say more about a file, about 1,000 tokens at
`ledger:read` and 1,900 above it. A waiting row carries the category suggested
for it, about 700 tokens at `ledger:read`, 1,000 at `ledger:stage` and 1,300 at
`ledger:write`. The two tools that stage a file can open one account for it,
about 500 tokens above `ledger:read`. Naming the agent behind an entry or a
proposal, and what a person held back, takes about 450 tokens at `ledger:read`
and 800 above it. Ten more are for tags, account statements, the entries behind
a report and saved filters: four at `ledger:read` and all ten at `ledger:write`.
With the tags and links every tool that carries an entry now names, that is
about 6,000 tokens at `ledger:read`, 8,000 at `ledger:stage` and 22,000 at
`ledger:write`. The filter for what has no category, and descriptions that now
say more, add about 800, 1,500 and 1,800. Nineteen are for reconciling, loans and
budgets: eight at `ledger:read`, twelve at `ledger:stage` and all nineteen at
`ledger:write`. With what they add to the tools for entries, accounts and budget
reports, that is about 23,000, 29,000 and 51,500 tokens.

**`get_report` can answer with one more report, `tags`,** and only when asked for
it. The report routes and tools take more choices, all of them optional, and a
request that sends none gets what it always did.

**An agent allowed only to propose can now ask to change what is already in the
books**: an edit, a mass edit or delete, or a merge. Nothing moves until somebody
commits it, on the Staged page or through an agent with `ledger:write`. If you
allowed an agent `ledger:stage` so that it could add transactions and nothing
else, that is still all it can do to your books, and it can now also leave
requests there.

**A bulk write of more than 500 rows can stop part-way.** It used to be all or
nothing. Everything that could refuse it is still checked before anything is
written, so this takes a failure in the middle, such as the database restarting,
or somebody changing one of the rows while it runs. A script that sends these
needs one change: where a refusal has `written` in its `details`, send the same
request again with the same `idempotencyKey` to finish it. A refusal without it
wrote nothing, as before.

**Some requests that were accepted are now refused, because what they did was
wrong.** A mass edit of staged rows is refused when it would move a row to an
account in another currency or make refunds of rows, as a mass edit of committed
transactions already was. It says which rows are the reason, and nothing is
written. A mass edit that names a category no longer puts it on the transfers in
the selection, and counts only the rows it changed.

**A range of dates that ends before it starts is refused, `422`,** by everything
that reads one, over the HTTP API and to an agent. Reports always refused it.
The summary and the lists of transactions and staged rows answered with zeros or
an empty list, as if nothing had happened between the two days. A script that
can send the dates the wrong way round needs to put them in order.

**A CSV with headings and nothing under them is refused, `422`.** It was taken,
and left an import with no rows in it. A script that uploads whatever a bank
gave it needs to expect that answer for a quiet month.

**A sign-up sent with no email address is answered `400`, `EMAIL_REQUIRED`.** It
was a `403` saying registration is closed, on a deployment that is open to
anybody. One whose body is not JSON is `400`, `MALFORMED_BODY`.

**Every refusal under `/api/auth` now has the `error` object the rest of the API
answers with**, and says it is JSON. What was there is still beside it, so a
client that reads `code` and `message` from the top needs no change. The OAuth
endpoints an agent uses keep OAuth's own shape.

**One side of a transfer that is already in the books is now a duplicate of
it**: the same account, day, amount and payee, or the same bank reference. The
two were never compared, so a script that records card payments could put one in
twice. Adding, committing, editing or restoring one is refused with `409`, and
so is adding the transfer where one of its sides is in the books. Send
`allowDuplicate`, or `allowDuplicates` where the request is about several, to
keep both, as for any other duplicate. An edit that moves no money is not
affected.

**An amount sent with a comma is read where it was refused.** `"8,40"` is taken
as `8.40`, over the API and by an agent's tools, and so is one with spaces, a
currency sign or a plus. `"1,234"` could be either of
two amounts and is still refused, now with both of them in the message. A plain
`1234.56` is what to send, and means what it always did.

**An address of the server's own with a doubled slash in it, such as
`//api/v1/accounts`, is a 404.** It never reached the API: it was answered with
the app's page and a 200, whatever was asked for. A page's address may still
have one.

**Some answers change for a request that has not.** Nothing below is refused,
and every field is where it was.

- `validCount` on a CSV import or its preview leaves out rows whose account is
  frozen or archived, or that name something that is not here. They were counted
  and could not be committed.
- Sorting transactions by `amount` with one account or category asked for uses
  that account's side of a transfer or that category's part of a split, and
  sorting by `category` puts a split under its largest one.
- `bulk_edit_transaction_templates` with a category leaves the transfers in the
  selection alone and does not count them in `changedCount`, and making a
  template a transfer takes its category off.
- Deleting staged rows with `ledger:write` also deletes a category their import
  made, where nothing else uses it and nobody has changed it.
- `suggestedMapping` on a CSV preview no longer gives one column as both the
  payee and the description.
- An account's register lists its opening balance first on its day.
- When `set_active_accounts` is refused for naming too many, or because nothing
  is frozen, `details.current` is the number of places in use, as it is on every
  other refusal of that limit. How many were named is `details.named`.
- A budget group that adds up its categories says what they carried over, in
  `carriedIn` and `carriedOut`, where both were null.
- `get_forecast`, `get_budget_report` and their routes list the currency chosen
  in Settings first, as the summary does. They were in alphabetical order.
- A waiting row whose bank reference is in the books already is marked
  `possibleDuplicate` and matched by the `duplicate` filter, and
  `duplicateCount` on the preview of a mass edit counts every row so marked.
- `payees` in what `summarize_own_data` counts leaves out those only deleted
  entries name, and includes those only waiting rows do.
- `decimalSeparator` left out of a CSV import is worked out from the whole
  column. One that holds both `1.234` and `5,00` is read as 1234 and 5.00.

**Some forecast and budget figures change, with the books as they were.** The
forecast now counts transactions already dated ahead and budgets set on a group,
and its "typical" figures are the part they add rather than the whole average. A
period in the budget report has a new figure, `againstBudget`, which is what to
use for whether the period is over: `spent` beside it has always counted
categories nobody budgeted.

**An exported CSV has four more columns, `account_name`, `tags`, `links` and
`balance_adjustment`.** They come after `roundtrip_text_json`, in that order. Every other column keeps
its name and meaning, but a script that reads the file by position rather than by
heading needs a look. Older exports still import. 0.2.2 can import a file this
release writes, and leaves out the tags, the links and what marks a balance
adjustment. A row with a part of a split in an account waits in Staged there,
saying what is wrong with it.

**A part of a split can now name an account, and then its `amount` may be
negative.** Such a part has `accountId` and no category, in what the API and the
tools answer and in `legs_json` in a CSV. A script that adds up the parts of a
split as spending should leave those out. One that changes a split should send
each part's `id` back with it, because a part sent without one is a new part and
has no account. Nothing changes until somebody writes one.

**0.2.2 refuses some Simple Balance files this release writes**, because it does
not know a field in them: one with a tag, a link, a part of a split in an
account, a balance adjustment, a reconciliation, a loan's rate or payment, a
repeating budget or a chosen first day of the month anywhere in it, or with a
joined transfer whose two records both had a bank reference. It says which
field, and reads nothing. A copy you are moving to has to be on this release
first.

**Reading a large CSV takes memory for a moment.** It always did, and still does
for one file at a time in each server: about 740 MB at the default 10 MB limit,
in the worst case. `CSV_MAX_BYTES` lowers it.

**On a rolling update, an agent that is signing in while it happens may have to
start again.** That is one whose sign-in begins on one release and finishes on
the other, which the split deployment and the chart run side by side while they
roll. An agent that is already connected notices nothing, whichever release answers it,
because each reads what the other issued.

On an `ha` cluster, while both releases run, the 0.2.2 server may answer a few
refreshes with a 500, logged as `Request failed`, when several agents refresh at
once. No agent lost its access that way in testing and the next try succeeded.
It ends with the last 0.2.2 server.

**An agent that keeps using an old refresh token is signed out.** A refresh token
has always worked once. Sent again within thirty seconds it now gets the same
answer, for a client whose reply was lost. Sent again later it revokes everything
that agent holds for that person, who has to connect it again. An agent that
keeps two copies of its credentials, on two machines, is the one that meets this.

**A code sent twice disconnects the agent.** The code an approval ends in has
always worked once. Sent again, it now also ends the access the first one gave,
as the OAuth specification asks, because one of the two senders may have stolen
it. An agent that sends its code twice, or a proxy that repeats the request, has
to stop.

**A program that signs in to an agent's address may meet three more changes.** A
token request refused for its code or its refresh token answers 400 where it was
401. The `error` beside it is the same where either is unknown or used. A wrong
     `code_verifier` or `redirect_uri` is now `invalid_grant`, and a missing
     `client_id` is `invalid_request`. An address registered with a `#` or a
     username in it cannot be signed in to: register one without. And the code
     an approval ends in has to be traded while the person who gave it is still
     signed in to that browser. Where it was not, ask them to approve it again.
     An agent that is connected stays connected.

**Going back to 0.2.2 is putting the old image back.** [Rolling back from
0.2.3](#rolling-back-from-023) says what that leaves behind.

**`docs/citus-runbook.md` has more steps** for moving a database that is
already on this release onto a cluster. A cluster that upgrades to it has nothing
to do.

## Before you upgrade to 0.2.2

**Nothing to do by hand unless you want metrics exported or the house ad
shown, or you had `METRICS_ENABLED=true` on 0.2.1 with no `METRICS_TOKEN`, or
you lowered a proxy's body limit below 52 MiB and want Simple Balance files
added or moved, or a health check on the single container aims at a `/health`
path other than `/health/live`, `/health/ready` or `/health` itself, or you
want OpenAI's app portal to verify the host.** Two migrations, which run
themselves at startup — one rewrites no rows and the other fills one column on
one row per OAuth client — no new setting anybody has to set, and nothing turns
itself on: a deployment that sets nothing
new renders, starts and serves what it did, a stack that sets nothing new plans
no change beyond the text of its `nextSteps` output, and a chart upgraded with
the values it had renders the same objects. Two things change unasked: what a
search engine reads — every page and file says `noindex`, and the robots file
turns no crawler away — and what an agent is offered: six more tools, two of
them the money guides, which make every token's tool list longer, by about a
quarter at `ledger:read`, with the numbers below. Everything else new is a
metrics collector that is off until asked for, the series the application
publishes about itself, two holes in `/metrics` closed, an advertisement for
Premium of this product's own that is off until asked for, an export of a whole
ledger as one Simple Balance file and two ways to read one back — added to any
ledger, or moved into a new one — with four routes and four MCP tools between
them, two more that carry the money guides, a few new fields on replies an
older client ignores, a box on the Overview that counts archived accounts, an
agent's request to `/mcp` no longer cut off at 4 MiB, and twenty-one dependency
advisories closed. Three changes narrow what an MCP client could do on 0.2.1,
each approved as this release's exception and each under What changed under
you: a refresh retires the refresh token it was made with, one call lists at
most 200 register postings and exports at most 100 CSV rows, and `whoami`
returns a name and an email only where the grant shares them.

### What runs automatically

**One migration, `0026_ledger_file_origins.sql`, and it rewrites no rows.** It
adds `import_origin`, a nullable `uuid` with no default, to `ledger_transaction`
and to `staged_transaction`, and `import_batch.kind`, an enum of `csv` and
`ledger_file` whose default is the constant `csv`. PostgreSQL 11 and later
record all three without writing into a row, so every entry, staged row and
batch reads exactly as it did, with no origin and a kind of `csv`, and nothing
is backfilled: an entry that never came from a file has no origin to give it.
A 0.2.1 process still serving beside a new one during a rolling update writes
rows the new one reads the same way, which is what they are.

Its cost is the length of its transaction. Adding a column takes PostgreSQL's
strongest table lock, metadata-only or not, and the migrator runs every pending
file in one transaction that holds all three until it commits. So for the
whole migration, entries, staged rows and import batches can be neither read
nor written: the register, the review queue and an export wait along with
every write. What makes that time last is two partial unique indexes, which let
the database itself refuse a second entry, or a second waiting staged row, with
the same origin. `CREATE INDEX` scans its table, and it cannot be
`CONCURRENTLY` inside that transaction. Both are partial on an origin being
set, which no existing row has, so each build is one sequential scan with
nothing to sort. Measured on 2026-10-25 on PostgreSQL 18.6 against 978,000
entries in a 153 MB table and 99,900 staged rows: 44 ms warm and 117 ms cold
for the entries, under 20 ms for the queue, and no table rewritten. Scaled to
the thirty million entries `docs/capacity.md` measures, that is one and a half
to three and a half seconds during which the books can be neither read nor
written.

On a rolling update there is a wait in front of that. The lock cannot be taken
while a transaction is still open on any of the three tables, and every request
that touches one queues behind the migration while it waits, so a 0.2.1 server
partway through committing 10,000 staged rows holds the books still for
whatever that commit has left, up to about fifty seconds. If that matters,
upgrade at a quiet moment, or stop the 0.2.1 servers before the new one starts.
A Citus cluster takes it as it is, with no gate: the type, the columns and the
indexes reach every shard, and `0023`'s own gate is untouched.

**A second migration, `0027_oauth_client_first_authorized.sql`, and it touches
only the OAuth client table.** It adds `first_authorized_at`, a nullable
timestamp with no default, to `auth_oauth_application`, which PostgreSQL records
without writing a row, and then sets it on every client that holds a consent or
a token today, to the earliest of their creation times. That is one row per
registered client and nothing of anybody's ledger, so it is over in well under a
second on any deployment this product knows of. The sweep of abandoned
registrations keeps every client the column is set on. A client revoked before
the upgrade has no rows left to show it was ever used, so it stays as eligible
for the sweep as it was. On a Citus cluster the three OAuth tables are reference
tables (`0023`), and the update runs there as it does on one node. During a
rolling update a 0.2.1 server goes on sweeping without the new check, so a
client revoked in that window can still be swept once; it stops when the last
0.2.1 server does.

**Twenty-one dependency advisories are closed** by the packages this release
installs. Five ship in the image and move with it: `zod`, which validates every
request body, `nodemailer` and `fast-uri`, and `body-parser` and `ip-address`,
which arrive under the MCP SDK's Express and are never loaded. `ip-address` and
`undici` move under the Pulumi programs too, and `npm ci` in `deploy/pulumi`
installs them. The rest are used only to build and test. The changelog names
each; nothing about any of them needs an action from you.

**The application answers `/metrics` at exactly that path.** A request whose
target only resolves to it — `/api/..\metrics`, `/health/..\metrics` — is a 404,
as though there were no such route, whatever sits in front.

**The single container answers a path it does not have with a 404.** Under
`/api`, `/mcp` and `/health`, and at `/metrics` or `/ads.txt` where neither is
turned on, a path no route serves answered with the browser app's page and a
200; it answers the JSON 404 the split deployment's API image already gave. A
health check should point at `/health/live` or `/health/ready`, which are
unchanged; one pointed at bare `/health` or `/health/` keeps passing, now as
liveness. One aimed at any other `/health/…` path was passing on the page and
will now fail — which is the mistake it was hiding, and the reason to check a
probe's path before upgrading.

**More series, and nothing renamed.** With `METRICS_ENABLED` on, a scrape
carries these as well, every one named `simple_balance_…` and each labeled from
a closed set:
`http_requests_in_flight`, `http_stream_outcomes_total`,
`http_requests_aborted_total`, `csp_violations_total`,
`internal_errors_total`, `readiness_checks_total`, `ready`,
`auth_requests_total`, `rate_limited_total`, `rate_limit_store_failures_total`,
`log_messages_total`, `mcp_requests_total`, `db_transactions_total`,
`db_pool_acquire_duration_seconds`, `db_pool_errors_total`,
`scheduler_enabled`, `scheduler_tick_interval_seconds`,
`scheduler_last_success_timestamp_seconds`, `mail_send_duration_seconds`,
`stripe_request_failures_total` and `dependency_up`, and two unlabeled ones for
the Simple Balance file: `ledger_file_rows_staged_total`, the rows a file put
in Staged, and `ledger_file_rows_moved_total`, the transactions a move wrote
straight into the books, which are the only ones that reach the books without
review. A labeled one has no samples until the first thing it counts happens.
`docs/deployment.md` §What to alert on says which of them to watch.

**Three of them read in ways worth knowing before an alert is written on one.**
`dependency_up` is 1 when the last check a process made of a dependency passed,
0 when it failed, and absent for a dependency the deployment does not use.
`smtp` and `stripe_access` are checked as the process starts and not again, so
a relay fixed since then reads 0 until a restart; `stripe_prices` follows every
price check. A startup check that could not reach its dependency reads 0, and
so does `stripe_access` when Stripe could not be asked; a standard `sk_…` key
reads 1 without being asked. `http_requests_in_flight` counts the scrape that
reads it, so an idle API reads 1. And `readiness_checks_total` moves with the
platform's probes, plus one check as each process starts listening, which is
also what keeps `ready` from reading 0 before the first probe.

### What changed under you

**A refresh retires the refresh token it was made with — an approved
narrowing.** On 0.2.1 the refresh token a client presented went on working for
the rest of its seven days beside the new one it was handed. It now stops, with
the access token issued beside it, in the same response that carries the
replacement. A client that stores the refresh token each response returns, as
RFC 6749 asks and every MCP SDK does, notices nothing. One that kept refreshing
with the first token it was given gets `invalid_grant` on its second refresh
and has to sign in again; so does a client that refreshes twice at once with
one token, which only one of the two can win. Nothing an operator sets changes
this.

**One MCP call lists at most 200 register postings and exports at most 100 CSV
rows and 60,000 characters — an approved narrowing.** `get_account_register` listed up to 10,000 and
`export_transactions_csv` up to 100,000 rows of any size in one reply, and a reply that size
does not fit the context it lands in: Claude Code stops a tool result at 25,000
tokens and every reply is sent twice, structured and as text. Over the limit
the tool refuses with `VALIDATION_ERROR`, the limit and the count, and writes
nothing short; an agent asks for a shorter date range, as each tool's
description now says. The browser's register and CSV download keep 10,000 and
100,000, and `GET /api/v1/accounts/{id}/register` and `GET /api/v1/csv/export`
are unchanged.

**`whoami` returns a name and an email only where the grant shares them — an
approved narrowing.** The consent screen describes `profile` as "See your name"
and `email` as "See your email address", and 0.2.1's `whoami` returned both
whatever the token held. Each is now null for a token granted without its
scope. A client that asks for the scopes discovery publishes, or follows the
new challenge below, holds both and sees no change.

**The first refusal at `/mcp` names the scopes.** An unauthenticated request
gets `WWW-Authenticate: Bearer resource_metadata="…",
scope="openid profile email offline_access ledger:read ledger:stage
ledger:write"`, where 0.2.1 named the resource metadata alone. A client that
builds its request from the challenge rather than from discovery now asks for
what discovery has always advertised, so the person is shown write access and
offline access on the consent screen where they used to see the library's
default, read access alone, and the client now gets a refresh token.

**Discovery lists `none` as the only token endpoint method.** Registration has
made every client public since 0.1.x, whatever it asked for, and both
documents now say so. Better Auth's own copy at
`/api/auth/.well-known/oauth-authorization-server` answers with the same
document as the root one, so it also names the ledger scopes and drops the
userinfo endpoint nothing serves. A client already registered is unaffected,
including one registered as confidential before 0.1.4 made registration public:
its secret is still accepted. One that re-reads discovery and decides to drop
its secret on that account would be refused with `invalid_client`, and
registering again is the way back.

**The consent screen names the redirect host and the signed-in account.**
`GET /api/auth/oauth2/consent-request` carries `redirectHost`,
`redirectIsLoopback` and `accountEmail` beside the fields it had.

**Tool text and three agent refusals read differently.** Five tool
descriptions and the `fromAccountId` description four tools share say that
entries are bookkeeping and move no real money, and every tool's annotations
carry its title; no tool, argument, scope or hint changed. The refusals an agent
meets for a frozen account, for `create_account` at the limit, and for a file
bringing more accounts than the plan keeps no longer point at upgrading in the
browser. A client matching on the old wording of a message, which no contract
promises, would need to look again.

**Stripe is called at API version `2026-09-30.endive`.** The release takes
`stripe` 23, which pins it, so if you sell plans every request your deployment
makes to Stripe moves from `2026-08-26.dahlia` to endive with no setting of
yours involved. Leave your webhook endpoint where it is: it stays on dahlia,
which keeps working, because nothing the handler reads from an event is shaped
differently in the two. An endpoint's version cannot be changed in place, so
matching it means a new endpoint at endive and its new `whsec_…` in
`STRIPE_WEBHOOK_SECRET`, at a time of your choosing
(`docs/billing-operations.md` §The webhook endpoint). The one request endive
reshaped is the switch from monthly to annual on the spot; try it, and a
3-D Secure payment, in a sandbox before you rely on either.

**Import CSV is now Import/Export, at the same address.** The sidebar label
reads Import/Export and the page is headed Import and export; the path is still
`/import`, so a bookmark or a link in somebody's notes still lands there. The
CSV import is first on the page and behaves exactly as it did, and the CSV
export on Transactions, its route, its columns and every file it ever wrote are
untouched. Below the import is a new section, **Import a Simple Balance file**,
and after it the new export, a Simple Balance file of the whole ledger or of
chosen accounts. Adding a file creates the accounts, categories, templates,
recurring transactions and budgets nothing here is like straight away, asks in
its preview about every one that collides with a record of the same name, and
stages the file's transactions for review like any import. Moving a file,
offered only into a ledger where everything came from a Simple Balance file — a
new sign-up, a fresh install — writes its transactions straight into the books
instead, deleted ones and the days accounts were archived included, and checks
every account's balance against the file before the last part commits. A ledger
that already holds transactions typed into it, which is every ledger in use
before this upgrade, is offered adding alone. **Both copies need this release**:
a 0.2.1 copy has nothing that reads a file, so a ledger moving from one — to our
cloud app, say — has to upgrade first to make the file, and one moving to one
has to upgrade first to take it in.

**Four new routes and four new tools.** `GET /api/v1/ledger-file`
(`ledger:read`) answers with the file as `application/json`, an attachment named
for the day where the person lives. `POST /api/v1/ledger-file:preview`
(`ledger:read`) checks a file against the ledger and writes nothing.
`POST /api/v1/ledger-file:add` (`ledger:write`) adds one part of a file, and
`POST /api/v1/ledger-file:move` (`ledger:write`) moves one; both take an
`idempotencyKey` and stream progress frames when asked with
`Accept: text/event-stream`, as `POST /api/v1/csv/stage` does. A 0.2.1 client
never calls any of them, and they changed no route that client does call. The
three `POST` paths carry a literal colon, which the shipped proxies pass as the
browser sent it; a proxy of your own that rewrites `:` as `%3A` turns each into
a 404. `export_ledger_file` and `preview_ledger_file` are registered with the
read tools, so every token holding any ledger scope lists two more, and
`add_ledger_file` and `move_ledger_file` with the write tools: `tools/list` is
5,344 and 30,925 characters longer at every tier for the first two — most of
the second is the preview's reply, which plans the file for a move beside an
add — and 22,581 and 24,829 more at the write tier for the other two. None of
them needs a scope a token did not already have.

**Two more read tools, and every tool list is longer.** `list_learn_articles`
and `get_learn_article` serve the money guides smpl.money publishes at
`/learn`, from a copy in the image: nothing is fetched, nothing needs the
internet, no setting turns them on, and neither reads anything of anybody's.
They are registered with the read tools, so every token holding any ledger
scope lists them, and no route reaches them. They cost 5,523 characters of
`tools/list` at every tier. With the four Simple Balance file tools above, and
another 3,527 at `ledger:read`, 3,830 at `ledger:stage` and 5,008 at
`ledger:write` for the new fields and fuller descriptions below — the
staged-row and import-batch tools saying which kind of import staged a row
among them — and, since, each tool's title repeated in its annotations, a token's
tool list against 0.2.1's, measured on 2026-11-03:

| Token holds | 0.2.1 | 0.2.2 | Longer by |
| --- | --- | --- | --- |
| `ledger:read` | 173,131 | 220,484 | 47,353, 27% |
| `ledger:stage` | 213,653 | 261,499 | 47,846, 22% |
| `ledger:write` | 497,153 | 595,020 | 97,867, 20% |

At about four characters to a token that is some 55,000 tokens for a
read-only connection and 149,000 for a writing one. A client that loads every
tool up front and runs close to its context budget is the one to check; one
that searches its tools loads what it uses. Nothing an agent already calls has
been renamed, removed or given a new required argument.

**New fields on replies, which an older client ignores.** `preview_csv` and
`POST /api/v1/csv/preview` gain `simpleBalanceExport` and `suggestedMapping`,
the import page's own reading of a file's headings, which it now takes from
the server. `whoami` gains `activeChoicePending`, and `GET /api/v1/session`
carries it inside `plan`. `export_transactions_csv` gains `fileName`, the name
the CSV download is saved under. A 0.2.2 browser bundle served against a 0.2.1
server during a rolling update works the first two out itself, as 0.2.1 did,
so the update needs no particular order.

**A CSV staged onto an archived or frozen account is counted as it is
stored.** `stage_csv` and `POST /api/v1/csv/stage` stage such a file as they
did, every row with an issue blocking its commit, and `validCount`,
`invalidCount` and `sample`, a dry run's included, now say so rather than
counting those rows valid. A client that read `validCount` from a dry run as a
promise sees lower numbers for exactly the files that were never going to
commit; what is stored is unchanged.

**The Overview has an Include archived accounts box**, off until ticked, so the
page reads as it did. The Payees search now matches the way an agent's does,
ignoring case and repeated spaces in what was typed.

**`/mcp` takes the request bodies its route allows.** The MCP SDK reads a body
again with a limit of its own, 4 MiB unless it is told otherwise, and 0.2.0 and
0.2.1 never told it, so an agent's `stage_csv` with a larger file was refused
with a bare 413. It is now given the route's limit, which is the larger of the
CSV-derived one and the new one below.

**A commit or a mass edit takes one duplicate lock, not one per row.** 0.2.1
took an advisory lock for every transaction it compared for duplicates, and
PostgreSQL's lock table is sized by `max_connections`: allowing 50, as the
`single` profile's database does, it held 9,000 and refused 10,000, so a
commit or a mass edit near the 10,000-row cap failed with "out of shared
memory". It now takes one for the person. If you raised
`max_locks_per_transaction` to get such a commit through, it can come back
down; nothing else needs a change.

**The download is buffered, like the CSV export.** One file holds at most
100,000 rows and 16 MiB of what rows do not bound — notes and the rest of the
entries' free text, split legs, staged rows and the activity history — counted
before anything large is read and refused past either with both numbers; a file
at both limits came to about 33 MiB and peaked under 400 MiB resident in the
heap a 1 GiB container gives Node. Its query string stays under 4 KiB at the most
accounts one export may name, inside the 8 KiB request line nginx reads by
default, so no proxy in front of it needs a change.

**Adding or moving a file goes a part at a time, and the parts fit the proxies
you have.** A part is at most 10,000 rows and 16 MiB, and the browser cuts a
larger file into parts itself. The three new `POST` routes accept a body of
about 52 MiB — the part twice over, since it travels as a JSON string, and the
most decisions one request may carry — which is under the 61 MiB the frontend
image's nginx and the `single` profile's Caddy allow for a CSV as shipped, so at
their defaults neither needs a change. If you lowered `SB_MAX_UPLOAD_SIZE`,
`frontend.maxUploadSize`, the ingress's `proxy-body-size` annotation or
`MAX_BODY_SIZE` along with `CSV_MAX_BYTES`, as the CSV rule allowed, raise it to
at least 54,103,968 bytes — `52m` for nginx, `52MiB` for Caddy, not `52MB` — or
adding or moving a file whose part is larger than your limit is refused at the
proxy with a bare 413; the chart warns about it at install and upgrade, and
refuses nothing. A proxy of your own needs to allow the same for those three
paths, and for `/mcp`. Each part is one transaction of up to 10,000 rows, as a
commit is, holding one pooled connection while it runs. A move's part of 10,000
transactions took about fifty seconds on PostgreSQL 18 on a laptop, the same
order as committing as many staged rows, so the long-request settings
`docs/deployment.md` §Reverse proxy already gives a commit cover it.

**`GET /api/v1/session` carries `houseAd`, and `advertises` can be true with no
AdSense.** `houseAd` is a new field, always sent, and true only for somebody
shown the house ad, when `ads` is null. `advertises` on `GET /api/v1/billing` is
true where AdSense is configured, as before, and also where the house ad is on
and the plan is for sale. With `SB_HOUSE_AD` unset, which is every deployment
upgrading, `houseAd` is false for everybody and `advertises` answers exactly
what it did. A 0.2.1 browser bundle against this server and this bundle
against a 0.2.1 server both show no house ad, so a rolling update needs no
particular order.

**`/metrics` was reachable from the internet in two shapes, and both are
closed.** Each needed `METRICS_ENABLED=true` and no `METRICS_TOKEN`; with a
token, a request still needed it.

- **Behind the frontend nginx** — the split recipe and the chart. nginx reads a
  backslash as an ordinary character, so it proxied `/api/..\metrics` as an
  `/api` path, and the application resolved it to `/metrics` and answered. The
  0.2.2 image refuses it, so this one closes with the image and nothing else.
- **Behind the `single` profile's Caddy.** Its Caddyfile proxied every path,
  `/metrics` included, while the comment in `compose.yml` said no terminator
  there did. 0.2.2's Caddyfile answers it 404 before proxying anything. The
  image cannot close this one, because the request Caddy forwards is exactly
  `/metrics`, and a machine keeps the Caddyfile it was built with — so copy
  0.2.2's to `/opt/simple-balance/Caddyfile` and
  `sudo systemctl restart simple-balance`, or set a token.
  A proxy of your own wants the same refusal; `docs/deployment.md` §Reverse
  proxy has it for Caddy and nginx.

**Search engines are let in, and everything served tells them to leave it out of
their index.** 0.2.1's `/robots.txt` asked every crawler but AdSense's to stay
out, which kept them from reading anything that said not to list a page, so an
address somebody linked to could still turn up as a bare link. 0.2.2's lets
every crawler in, and the pages, the files beside them, `/robots.txt`,
`/ads.txt` and the API all carry `X-Robots-Tag: noindex`. Both arrive with the
images: the single container's process sets the header on everything it answers
and the frontend image's nginx on the files it serves itself, so no machine has
a file to copy, and Caddy, an ingress or a load balancer passes it through. An
error a proxy writes itself, such as a 502 while the API is down, carries none
and is never indexed. A robots file served by whatever terminates TLS replaces
this one, and if it still turns crawlers away it keeps the old problem. A search
engine drops an address it has listed when it next fetches it.

**Some series read differently.** None is renamed and no label value is removed,
but a dashboard reading one of these will see it move:

- **New label values.** `route="spa_shell"` on `http_requests_total` and
  `http_request_duration_seconds` for a page load the single-page app answered,
  the bundle-root files included; those were `unmatched`, which now means a
  method no route takes or a request refused before any route ran.
  `db_pool_connections` gains `state="max"`, the pool's ceiling.
- **New buckets.** `le="0.01"` and `le="0.05"` on
  `http_request_duration_seconds`, `mcp_tool_duration_seconds`,
  `db_transaction_duration_seconds` and `scheduler_tick_duration_seconds`;
  `le="30"` and `le="60"` on `stripe_request_duration_seconds`; and `le="60"`,
  `le="120"` and `le="300"` on the tick histogram, whose help text now says it
  times all four sweeps together. Every bucket that existed still does.
- **`db_transaction_duration_seconds` covers every transaction.** It timed the
  ones that went through one helper, from before the connection was acquired. It
  now times every transaction on the application's pool — MCP writes, the
  scheduler's sweeps, billing, and the auth library's own — from `begin` to
  `commit` or `rollback`, and the wait for a connection is
  `db_pool_acquire_duration_seconds` instead. Expect its count to rise, and its
  values to fall when the pool is contended.

**The unit on a `single` machine starts in two steps.** Its first `up` starts
everything outside the `metrics` profile and waits for it, and a second adds the
collector wherever `.env` turns it on, with a failure there logged and not
fatal, so an image registry that does not answer costs the metrics and not the
site. Without the profile the second `up` adds nothing. A machine keeps the unit
it was built with until it is copied, below.

**`.env` is installed `0600` in every hand-install recipe**, rather than copied
at the `0644` a checkout has. It holds the passwords, and on the database
machine the new node-exporter reads the host's root as an unprivileged user.
An existing hand install is worth `sudo chmod 0600 /opt/simple-balance/.env` on
both machines; a machine a program built already has it.

**On `aws-single` and `oci-single`, new machines keep the metrics exporters off
the instance metadata address.** The collector and node-exporter share the
host's network, and what answers at that address is the machine's own identity,
which on the application node reads every stack secret. On AWS the hop limit
that keeps containers away from the role does not reach a container on the
host's network. On Oracle Cloud there is no hop limit at all, and the instance
principal's certificate and key would hand them the settings secret, Stripe's
key and the auth secret among it. Both machines on both clouds now refuse the
address to every user from 10000 to 65534: AWS's at every boot, Oracle's saved
with the host firewall their image already keeps. A machine built before this
release does not have the rule, which matters only once metrics are on, and the
steps below add it.

**`oci-single` waits for every one of its vault's nameservers.** 0.2.1's wait
for a new settings vault's hostname stopped at the first nameserver that had
it, so the first `pulumi up` of a new stack could still fail with `no such host`
when the operator's resolver asked one that did not have it yet. The wait now
lasts until none of them says there is no such name, which in us-sanjose-1 is a
few minutes more. Its fifteen-minute limit, and what it says when that runs out,
are unchanged.

**The application node's address cannot be made reserved, and the documents no
longer say it can.** OCI fixes a public IP's type when it creates it. If you
need an address that outlives the instance, a reserved one swapped in from the
console is a new address, and the A record has to follow it.

### What you do by hand, to export metrics

Only to turn the collector on, and each profile's own page has the long version:
`docs/deployment.md` §Metrics for all of them. Doing none of this changes
nothing.

**A `single` stack built by `aws-single` or `oci-single` before this release.**
`pulumi up` never rewrites a running machine, so the files arrive by hand, in
this order: nothing then refuses for a file that is not there yet, and the
firewall opens only once something listens behind it. Run `pulumi` from a
checkout of this release.

1. **The application node.** Copy these from the checkout, keeping the
   `image:` line the machine's own `compose.yml` already has:

   | From | To | Mode |
   | --- | --- | --- |
   | `deploy/compose/single/compose.yml`, `compose.db-tls.yml`, `Caddyfile`, `collector.yaml` | `/opt/simple-balance/` | 0644 |
   | `deploy/systemd/simple-balance-env` | `/usr/local/sbin/simple-balance-env` | 0700 |
   | `deploy/systemd/simple-balance.service` | `/etc/systemd/system/simple-balance.service` | 0644 |

   then `sudo systemctl daemon-reload`. Nothing changes at runtime yet but the
   Caddyfile, at the next restart.

2. **Both machines, on either cloud**, the metadata rule new machines get,
   before anything on them runs on the host's network. The database node is
   reached over the shell step 3 uses.

   On AWS it lasts until the machine reboots, so keep it the way that machine
   keeps its firewall, or reapply it after a reboot:

   ```sh
   sudo iptables -I OUTPUT -d 169.254.169.254 -m owner --uid-owner 10000-65534 -j REJECT
   ```

   On Oracle Cloud, save it with the firewall the image already keeps, as a new
   machine does, and netfilter-persistent restores it at every boot before
   Docker starts. Once per machine, because a second run saves a second copy:

   ```sh
   sudo sh -c 'iptables -I OUTPUT -d 169.254.169.254 -m owner --uid-owner 10000-65534 -j REJECT && netfilter-persistent save'
   ```

   Then check it on each Oracle machine. The first line asks for the instance's
   id as the collector's user and should fail at once rather than print an
   OCID. The second asks for New Relic's address as that same user and must
   print one: on Oracle Cloud the metadata address is also the DNS server, and
   the rule refuses every port on it, so the collector's lookups only work
   because they go to `systemd-resolved` on the loopback, which asks upstream as
   a system account below the range. A machine where it prints nothing would
   scrape and never send. The third, on the application node only, is the
   settings refresh the timer runs every five minutes, run now: it reads the
   settings secret through that same address, as the OCI CLI image's own user,
   below the range, and it should return without a word.

   ```sh
   sudo setpriv --reuid 10001 --regid 10001 --clear-groups curl -sS -m 5 -H 'Authorization: Bearer Oracle' http://169.254.169.254/opc/v2/instance/id
   sudo setpriv --reuid 10001 --regid 10001 --clear-groups getent hosts otlp.nr-data.net
   sudo systemctl start simple-balance-settings
   ```

3. **The database node**, over the shell `deploy/pulumi/README.md` describes:

   | From | To | Mode |
   | --- | --- | --- |
   | `deploy/compose/single/compose.postgres.yml`, `node-exporter-web.yml` | `/opt/simple-balance/` | 0644 |
   | `deploy/systemd/simple-balance-db-firstboot` | `/usr/local/sbin/simple-balance-db-firstboot` | 0700 |
   | `deploy/systemd/simple-balance.service` | `/etc/systemd/system/simple-balance.service` | 0644 |

   then `sudo systemctl daemon-reload`, and turn its node-exporter on without
   restarting PostgreSQL. The `iptables` line is Oracle Cloud's, whose image
   ships a host firewall the security list does not reach; on AWS the security
   group is the whole firewall.

   ```sh
   echo COMPOSE_PROFILES=metrics | sudo tee -a /opt/simple-balance/env.base
   sudo sh -c 'iptables -I INPUT 1 -p tcp --dport 9100 -j ACCEPT && netfilter-persistent save'
   sudo install -d -o 61000 -g 61000 -m 0700 /opt/simple-balance/node-exporter-tls
   sudo install -o root -g root -m 0644 /opt/simple-balance/db-tls/server.crt /opt/simple-balance/node-exporter-tls/server.crt
   sudo install -o 61000 -g 61000 -m 0600 /opt/simple-balance/db-tls/server.key /opt/simple-balance/node-exporter-tls/server.key
   sudo /usr/local/sbin/simple-balance-env
   cd /opt/simple-balance && sudo docker compose -f compose.postgres.yml up -d --wait
   ```

   PostgreSQL's configuration renders the same, so that `up` creates
   node-exporter and leaves the database running. The key is copied rather than
   shared because PostgreSQL refuses a key file of its own that anybody else can
   read, and uid 61000 sits between Ubuntu's last ordinary uid and systemd's
   dynamic range, so no account on the machine is ever given it. `sudo
   /usr/local/sbin/simple-balance-db-firstboot` makes the same copy and restarts
   the deployment, PostgreSQL with it, for a few seconds.

4. **The stack.**

   ```sh
   pulumi config set --path 'simple-balance:env.SB_METRICS_EXPORT_ENDPOINT' https://otlp.nr-data.net
   pulumi config set --secret --path 'simple-balance:secrets.SB_METRICS_EXPORT_HEADERS'
   # {"api-key":"<your New Relic ingest license key>"}, typed at the prompt
   pulumi preview
   pulumi up
   ```

   The preview shows one new rule — 9100 into the database node, from the
   application subnet on Oracle Cloud and from the application node's security
   group on AWS — a new version of the settings secret, and no instance
   replaced. Within about five minutes the settings timer restarts the
   application node onto the collector, node-exporter and
   `SB_METRICS_DATABASE_TARGET`; `sudo systemctl restart simple-balance` does it
   at once. A stack that also sets `METRICS_ENABLED=false` keeps it, and the
   machine says at every start that the collector is sending none of the
   application's figures.

**A `single` deployment installed by hand.** Copy `collector.yaml`,
`compose.yml`, `compose.db-tls.yml`, the `Caddyfile` and the unit to the
application machine, and `compose.postgres.yml`, `node-exporter-web.yml` and the
unit to the database machine, with `sudo systemctl daemon-reload` on each. Then
the four lines in `.env` that `deploy/compose/single/README.md` §Metrics gives,
and the database machine's half from the same section. On AWS or Oracle
Cloud, the metadata rule from step 2 above goes on both machines first, kept
the way that step says for each.

**The split recipe.** Take the new `compose.distributed.yml` and
`collector.distributed.yaml`, and set the same four lines in
`deploy/compose/.env`.

**The chart.** Create a Secret holding the headers, then upgrade with
`--reset-then-reuse-values` (Helm 3.14 or later) or with the values file you
installed with. Not `--reuse-values`: that carries 0.2.1's defaults, which have
no `collector.image`, and the schema refuses the upgrade before anything
changes. A release whose `METRICS_TOKEN` is in `secret.metricsToken` beside an
`existingSecret` moves the token into that Secret first, because the render
refuses a token that could come from two places. Nothing has to be named in a
NetworkPolicy. The API and the scheduler roll once, because `METRICS_ENABLED`
changes under them — the chart turns it on with the collector, over an explicit
`false` too.

**The cluster programs, `aws`, `gcp` and `oci`.** The two `pulumi config` lines
from the stack step above and a `pulumi up`, which builds a Secret named
`simple-balance-metrics-export`, adds the collector, and rolls the API and the
scheduler once. A stack that sets `SB_METRICS_DATABASE_TARGET` is refused; take
it out. The chart rolls the collector when `secret.metricsToken` changes and not
when a Secret it did not build does, so rotating the headers — the program's
Secret is one of those — is `kubectl -n <namespace> rollout restart
deploy/simple-balance-collector` after the `up`.

### What you do by hand, to show the house ad

Only to turn it on, and only where the plan is already on sale —
`SB_BILLING_ENABLED=true` with Stripe configured. Without that nobody is shown
it, and the process says so at every start. `docs/monetization.md` §The house
ad, the first-party alternative has what it shows, to whom, and what it does
not do. Doing none of this changes nothing.

**Moving from AdSense is setting the one and unsetting the other.** Setting
`SB_HOUSE_AD` alone already takes the place of every AdSense unit a free account
sees, but the AdSense settings go on widening the content security policy and
serving `/ads.txt` for as long as they are set, and the process warns at every
start while both are. Unset all four `ADSENSE_*` together: an
`ADSENSE_FOOTER_SLOT_ID` left on its own refuses to start, as it always has.
`PRIVACY_POLICY_URL` can stay. Nothing requires it any more, and it is still
linked from sign-in and every page.

**First, on every `single` machine built before this release: its
`compose.yml`.** That file names every setting the container is given, and a
setting it does not name is dropped without a word; a machine keeps the one it
was built with, and 0.2.1's does not name `SB_HOUSE_AD`. Without this step the
setting below reaches `.env` and never the process, so nothing changes and
nothing says why — and with AdSense unset as well, free accounts see no
advertising at all. Copy `deploy/compose/single/compose.yml` from a checkout of
this release to `/opt/simple-balance/` (0644), keeping the `image:` line the
machine's own `compose.yml` already has. A machine that took step 1 of the
metrics section above already has it. On its own it is safe beside 0.2.1's
overlays and unit: the collector and the host exporter it adds sit behind the
`metrics` profile, so nothing new starts.

**A stack built by `aws-single`, `oci-single`, `aws`, `gcp` or `oci`.** From the
stack's directory, with `pulumi` run from a checkout of this release, whose
programs know the setting:

```sh
pulumi config set --path 'simple-balance:env.SB_HOUSE_AD' true
# Moving from AdSense: remove whichever of the four the stack sets.
pulumi config rm --path 'simple-balance:env.ADSENSE_CLIENT_ID'
pulumi config rm --path 'simple-balance:env.ADSENSE_BANNER_SLOT_ID'
pulumi config rm --path 'simple-balance:env.ADSENSE_FOOTER_SLOT_ID'
pulumi config rm --path 'simple-balance:env.ADSENSE_CONSENT_MANAGED'
pulumi up
```

On a `single` machine the settings timer picks the change up within five
minutes and restarts the deployment once; `sudo systemctl restart
simple-balance` does it at once. On a cluster the `up` changes the chart's
values and the API and scheduler roll, and the frontend's `SB_ADS_CONFIGURED`
goes back to false with `ADSENSE_CLIENT_ID`, because the chart derives one from
the other.

**The chart, by hand.** `SB_HOUSE_AD: "true"` under `config.extraEnv`, and the
`ADSENSE_*` entries taken out of it, then upgrade with the values file you
installed with. If the AdSense ids were in an `existingSecret` and you set
`frontend.adsConfigured`, set it back to `false` and take them out of that
Secret.

**A `single` deployment installed by hand, the split recipe, or one container.**
A `single` machine takes this release's `compose.yml` first, as above; the split
recipe runs the checkout's own `compose.distributed.yml`, which already names
the setting. Then `SB_HOUSE_AD=true` in `/opt/simple-balance/.env`,
`deploy/compose/.env`, or the container's environment, the `ADSENSE_*` lines
deleted from the same place, then `sudo systemctl restart simple-balance` on a
`single` machine or `docker compose up -d` for the split recipe. The split
recipe derives the frontend's `SB_ADS_CONFIGURED` from `ADSENSE_CLIENT_ID`, so
it follows.

### What you do by hand, to have OpenAI verify the host

Only when you are connecting this deployment's MCP server to an app in OpenAI's
portal. The portal shows a token at its **MCPs** > **Connect** step and fetches
`/.well-known/openai-apps-challenge` from the MCP host, expecting that token as
plain text.

**A `single` machine built before this release** takes this release's
`compose.yml` first, the same step the house ad needs, because 0.2.1's file
does not pass `SB_OPENAI_APPS_CHALLENGE` to the container. Then
`SB_OPENAI_APPS_CHALLENGE=<token>` in `/opt/simple-balance/.env` and
`sudo systemctl restart simple-balance`. **The split recipe** takes the new
`compose.distributed.yml`, then the same line in `deploy/compose/.env` and
`docker compose up -d`. **A stack built by the cloud programs** sets it with
`pulumi config set --path 'simple-balance:env.SB_OPENAI_APPS_CHALLENGE' <token>`
and `pulumi up`; **the chart** takes it under `config.extraEnv`. It is a
published value, not a secret, so it has no `_FILE` form.

### What to check afterwards

`/health/ready`, as with any upgrade; it opens once `0026` and `0027` have run.
Where the challenge is set,
`curl -sS https://your-host/.well-known/openai-apps-challenge` prints the token
and nothing else; unset, it answers 404. Signed in,
**Import/Export** shows the CSV import, then **Import a Simple Balance
file**, then **Export a Simple Balance file**; **Export file** saves
`simple-balance-` and today's date as a `.json` file, and choosing that file
under **Import a Simple Balance file** in the same ledger says everything in it
is already here, with **Move it into this ledger** disabled and saying why,
since a ledger in use holds transactions typed into it. With **Include archived
accounts** ticked, the Overview's address carries `archived=1` and its account
list marks archived accounts. An
agent connected with any ledger scope lists `list_learn_articles`, and
`get_learn_article` with the slug `net-worth` returns that guide.

On a `single` machine with the new Caddyfile in place, the site's own address
answers `/metrics` with a 404:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://your-host/metrics
```

Behind the frontend nginx the same request gets the app's own page, as it always
did, because nginx never had the path to proxy; the backslash route there is
closed by the image and has no check of its own to run.

A page says `noindex`, and the robots file turns nobody away:

```sh
curl -sI https://your-host/ | grep -i '^x-robots-tag:'
curl -s https://your-host/robots.txt | grep -c '^Disallow: /'
```

The first prints `x-robots-tag: noindex` and the second prints 0.

With the collector on, on the application machine: `curl -fsS 127.0.0.1:13133`
reports the collector's health, `journalctl -u simple-balance | grep
collector.yaml` is empty — a line there means the machine is missing the file or
a `compose.yml` that runs the collector, and no collector started — and the
database machine's exporter answers over TLS with the CA the application already
trusts:

```sh
curl -fsS --cacert /var/lib/simple-balance/tls/db-ca.pem \
  https://<the host in SB_METRICS_DATABASE_TARGET>:9100/metrics | head
```

On the chart, `kubectl -n <namespace> get deploy <fullname>-collector` —
`simple-balance-collector` for a release named `simple-balance` — reads 1/1. In
New Relic, after one scrape interval, every target reads 1:

```sql
FROM Metric SELECT latest(up) FACET service.name, service.instance.id SINCE 10 minutes ago
```

The collector's own series arrive as `service.name` `collector` at
`127.0.0.1:8888`, not as `otelcol` under a new instance at every restart, which
is what its default self-description would have made them; its `target_info`
is dropped to keep that name.

With the house ad on, first make sure the process was given it, because a log
that says nothing about `SB_HOUSE_AD` is also what a process that never got the
setting prints. On a `single` machine:

```sh
sudo docker compose -f /opt/simple-balance/compose.yml config | grep SB_HOUSE_AD
```

prints `SB_HOUSE_AD: "true"`; nothing printed means the machine's `compose.yml`
is older than this release. Then the log at start says nothing about
`SB_HOUSE_AD`. A line saying `SB_BILLING_ENABLED` is not true means nobody is
shown it; a line saying
AdSense is configured means the `ADSENSE_*` settings are still in force. Once
they are gone, every page is back on the strict policy and the stricter
referrer, and `/ads.txt` names nobody:

```sh
curl -sI https://your-host/ | grep -i -E '^(content-security-policy|referrer-policy):'
curl -s https://your-host/ads.txt | grep -c DIRECT
```

The first shows `script-src 'self';` with nothing after it, no `frame-src` or
`font-src` at all, and `same-origin`; the second prints 0. Signed in as a free
account, every page but **Settings > Plan and billing** has the bar at the foot
of the window, and that tab says the free plan comes with ads on the page.

## Before you upgrade to 0.2.1

**Nothing to do by hand.** No migration, no new setting, and nothing an
existing configuration has to change. A stack that is already up plans no
change, except two on Oracle Cloud, both below: an `oci-single` stack whose
database node is `small`, and the `oci` cluster.
What follows is what moves under a client, found by a full smoke test
of a 0.2.0 deployment and a sweep of every surface against the guides. No
route, tool or CSV column is removed.

**It closes five dependency advisories**, two of them rated critical.
`proxy-addr` is inside the images, where it arrives under the MCP SDK's Express
and is never loaded, because the server runs on Hono. `shell-quote` and
`postcss-selector-parser` are under the Pulumi programs. `sharp` and
`source-map-js` are used only to build and test, and reach no image. Nothing
about this needs an action from you: the first ships inside the image, and the
Pulumi ones are installed by `npm ci` in `deploy/pulumi`.

**Four of the changes narrow what a client could do, which `writing.md`
§Versioning counts as a break**, and they are named here rather than left to
the list: a recurring transfer naming one account on both sides is refused; a
second account whose name differs from another only in case is refused; a save
that changes nothing no longer bumps `version`; and the auth routes' JSON no
longer carries the session token. Each refused or exposed something the product
itself got wrong — a transfer that proposed a row nothing could commit, two
accounts a person could not tell apart in a picker, a version change nobody
made that made every other open copy stale, and a credential `HttpOnly` exists
to keep from page script. Nothing a ledger already holds is touched by any of
them. They ship in a patch release as an approved exception to `writing.md`
§Versioning, whose rule still counts each as a break and is not changed by
this: each corrects something that should never have been possible, rather than
taking away something a client was meant to have.

**`oci-single` waits for its settings vault to be reachable before making the
key in it.** OCI reports a new vault active minutes before it publishes the
vault's own management hostname. 0.2.0 made the key straight away, and the
first `pulumi up` of every new stack failed with `dial tcp: lookup
…-management.kms…: no such host`, after both machines' network and the vault
were built. Running `up` again failed the same way for another five minutes or
more, because the router and macOS had each remembered the "no such host".
The program now asks OCI's own nameservers until the hostname exists, so the
first lookup the provider makes succeeds and nothing has a "no" to remember. It
waits up to fifteen minutes, and says so if that runs out; the vault is kept,
and the next `up` makes the key. The question is asked on every `up`, not only
the first, and only an answer from those nameservers counts as "not yet": a
network that lets nothing reach port 53 but its own resolver — many corporate
networks and VPNs — times out instead, and the program then goes ahead as 0.2.0
did rather than waiting out the fifteen minutes on a stack whose key has existed
for months.

**`oci-single` gives a `small` database node 8 GB, and that is one change a
running stack plans.** Oracle halved its Always Free Ampere allowance on June
15, 2026, to 1,500 OCPU-hours and 9,000 GB-hours a month — 2 OCPUs and 12 GB —
so the `small` pair's four cores are about two past it whatever this release
does, and its 8 GB of memory was two thirds of what is now free. The database
node takes the other 4 GB, because there that memory is free and becomes index
cache ([`deployment-sizing.md`](deployment-sizing.md#small-on-oracle-cloud)).
Free in the tenancy's home region with the allowance otherwise unused, which is
the case this profile is built for; anywhere else the extra 4 GB is billed, at
about $4.38 a month. `pulumi up` resizes the machine in place, which OCI does by
restarting it, so the ledger is unreachable for the minute or two that takes;
neither volume is touched. Run it at a quiet moment. A stack whose database
node is `medium` or `large` plans nothing, and neither does AWS.

A resize asks Oracle for more memory, and on Always Free it can meet the
`Out of host capacity` that a first launch often does. The update then fails,
and so does every `up` at that step until there is room. Check in the console
that the database machine is running before anything else — start it there if
it is not; its disks are untouched either way — and try the resize again later.
Meanwhile `pulumi up --exclude '<the database instance's URN>'` applies
everything else, and `pulumi stack --show-urns` lists the URN.

The PostgreSQL settings that go with 8 GB reach a machine built before this
only by hand, because `oci-single` never applies a machine's user data twice.
Left alone, the server runs with 4 GB's settings in 8 GB of memory, which is
correct and slower than it needs to be. On the database node, set these three
lines in `/opt/simple-balance/env.base` and restart the unit, which rebuilds the
environment from that file:

```sh
POSTGRES_SHARED_BUFFERS=2GB
POSTGRES_EFFECTIVE_CACHE_SIZE=5632MB
POSTGRES_MAINTENANCE_WORK_MEM=512MB
```

```sh
sudo systemctl restart simple-balance
```

**The `oci` cluster attaches new volumes paravirtualized and encrypts them in
transit.** Its StorageClass asked for `attachmentType`, which Oracle's CSI
driver does not read — the key is `attachment-type` — and ignores without a
word, so every volume it made is attached over iSCSI, which OCI does not
encrypt between the node and the disk; and the node pool never asked for
in-transit encryption at all. `pulumi up` replaces the class under the same
name, removing the old one first, which touches no volume a claim already holds,
and turns the flag on in the node pool, which OCI gives to the nodes it makes
from then on. So a running cluster's volumes keep their iSCSI attachment and
its nodes keep their launch options, and both apply to what is made after. At
rest nothing changes: Oracle encrypts every block volume with its own key, and
always has.

**What an operator sees differently.** Nothing that started on 0.2.0 stops
starting, and four things are said in the log that were not, or not then: an
`IDEMPOTENCY_RETENTION_HOURS` that is not a whole number in range, at startup
rather than at the scheduler's first sweep; a
`SETUP_TOKEN` shorter than sixteen characters on an instance already claimed,
where it is never read; an `SMTP_PORT` that is not a port, which still refuses
but now names the variable; and, in the split frontend image, an
`SB_BILLING_CONFIGURED`, `SB_ADS_CONFIGURED` or `SB_CSP_REPORT_ONLY` that is
neither `true` nor `false` in any capitalization, which is still read as off,
as it always was — and `TRUE` or `True`, which nginx always read as on, still
are, passed through lowercased with nothing in the log. The
three Node images allow 300 seconds before a failing healthcheck counts, where
they allowed 20, so a first start that is still migrating reports as starting
rather than unhealthy; the compose recipe and the chart already allowed 300.

**What a client sees differently.**

- **Paging the activity history no longer skips entries.** Every audit entry
  one transaction writes shares an instant, and the page marker carried it only
  to the millisecond, so a page boundary inside an import skipped the rest of
  it. `list_audit_events` and `GET /api/v1/audit-events` now issue a marker
  that carries the microsecond, and the import-batch list does the same. A
  marker is opaque and one 0.2.0 issued is still accepted.
- **An edit that keeps an entry's `templateId` is accepted after the template
  has been deleted.** It was refused as a template not found, on every save,
  restore and mass edit of such an entry. A different id is still checked.
- **An unchanged save returns the version it was sent.** Saving a
  transaction, account, category, group, budget, template, recurrence or staged
  row without changing anything now writes nothing — no new version, no audit
  entry — where 0.2.0 bumped the version every time. Asking for the state a
  record is already in (archiving an archived account, deleting a deleted
  entry) is the same. A client that assumed `version + 1` after a save has to
  read the version the response carries, which it always should have. A mass
  edit writes only the rows its patch changes: `updatedCount` counts those, and
  an unchanged row's `nextVersion` equals its `previousVersion`.
- **Two account names that differ only in case or spacing are refused.**
  Creating "CHECKING" beside "Checking", or renaming onto it, is a `409
  DUPLICATE`, the rule categories and payees already followed. Two such
  accounts a ledger already holds are left alone and either can still be
  renamed.
- **A recurring transfer naming one account on both sides is refused** on
  create and on an edit that sends such a shape, with the message the staged
  row it would have proposed carried. One already stored goes on proposing that
  flagged row until it is edited.
- **`/mcp` answers `GET`, `DELETE` and `PUT` with `405`.** 0.2.0 answered a
  `GET` `200 text/event-stream` and held it open with nothing ever written;
  MCP SDK clients treat the `405` as "no stream here".
- **No session token in an auth route's JSON.** `get-session`,
  `list-sessions`, sign-in, sign-up and change-password no longer carry the
  session token in their bodies. The browser never read it — it uses the
  cookie — and a script that did was reading the credential `HttpOnly`
  exists to hide.
- **`GET /api/v1/session?optional=true` answers `200 null` when signed out.**
  New and opt-in; without the parameter it is the `401` it always was.
- **A failed sign-in or authorization flow lands on `/auth-error`**, a page
  that says what went wrong, rather than on `/?error=…`.
- **The account-deletion summary counts the staged queue**, the rows still
  waiting there, rather than every staged row ever kept as provenance. MCP's
  `summarize_own_data` reports the same count.
- **`/robots.txt` is a robots file** asking every crawler but AdSense's to
  stay out, where 0.2.0 answered it with the app's own page. It ships in the
  client bundle, so the decomposed profile's nginx serves it with no change.
- **`POST /api/v1/csv/stage` refuses a malformed body with a 422 before it
  streams.** A client that asked for progress frames used to get a 200 and an
  `error` frame for a request that was never a stage request; it gets the same
  JSON 422 a client that did not ask for frames gets. A refusal only reading
  the file can find, such as a row over the cap, still arrives as a frame.
- **`delete_staged_transactions` with `dryRun` records nothing.** Sending the
  real delete next with the same `idempotencyKey` now succeeds, where it was
  refused with `CONFLICT`.
- **Two messages say something useful.** A 500's message reads "This could not
  be finished because of a problem on the server. Try again, and if it keeps
  happening, tell whoever runs this server." in place of "An unexpected error
  occurred", and an MCP scope refusal names the scope and the move instead of
  "Forbidden: …". The `INTERNAL_ERROR` code and the JSON-RPC `-32000` are
  unchanged.
- **A staged row that leaves a field out names it.** Its issue reads, for
  example, "Choose the account the money comes from" where 0.2.0 passed on
  "Invalid input: expected string, received undefined". The `field` beside it
  is unchanged, and a field that is present but wrong keeps the wording it had.
- **Eight refusals carry their number in `details`.** The CSV byte and row
  caps carry `{field: "csv", limit}`, the export cap and the two report bounds
  `{limit}`, the register bound `{limit, postingCount}`, the 413
  `{limit}`, and the frozen-account refusal `{accountId, limit}`. Each was a
  refusal with no `details` at all, so nothing a client read is gone; the
  frozen refusal keeps its `422 VALIDATION_ERROR`.
- **Every response on a renamed path carries `Deprecation`, `Sunset` and
  `Link`**, including the 401, 403, 413 and 415 refused before the route,
  which went without them in 0.2.0. The `successor-version` link names the id
  the request was sent with — `</api/v1/accounts/<id>/archived>` — where it
  was the literal `{id}` template, and the `deprecation` link points at the
  0.1.6 changelog entry rather than the top of the file. The four old paths
  still answer until the sunset, March 1, 2027.
- **A cross-origin `403` and a `415` carry `Cache-Control: no-store`**, which
  every other `/api/v1` response already did.
- **`Accept: text/event-stream;q=0` gets JSON.** 0.2.0 sent frames to any
  `Accept` containing the type; a weight of zero now means no, as RFC 9110
  says. A wildcard alone never asked for frames and still does not.
- **The MCP instructions and many tool descriptions read differently.** The
  instructions no longer say deleting can be undone; they say a transaction's
  delete is a reversal and every other delete is permanent. Twenty-odd
  descriptions changed wording — delete tools say there is no undo, the
  account and category tools name their refusals, `list_staged_transactions`
  describes its paging — and every tool a description names is now in
  backticks. No tool, argument or result field was added, renamed or removed.
- **A positive amount publishes a pattern with no minus sign.** Every
  amount described as greater than zero, and a budget's amount, used to publish
  `^-?…` in `tools/list`; they publish the unsigned pattern now. The server
  refused a negative before and refuses it the same way, with the same
  sentence, so a client sending what worked yesterday is unaffected; one that
  validates against the schema now refuses a negative before sending it.
- **A liability at exactly zero is presented as `Amount owed`.**
  `balancePresentation.label` on a credit card or loan with a zero balance
  read `Credit balance`; it reads `Amount owed`, with the amount `0`. A
  positive liability balance is still a credit balance and a negative one is
  still owed. `balance` itself is unchanged.
- **Three refusals say something truer.** Deleting an archived account reads
  "An archived account cannot be deleted. Restore it first." where it said
  "Unarchive", deleting an in-use category that is already archived no longer
  advises archiving it, and the frozen-account refusal names an account in use
  being archived or deleted as the way back. Codes and statuses are unchanged.
- **Archiving or deleting a frozen account succeeds.** 0.2.0 refused both
  with `422 VALIDATION_ERROR` naming the account, over HTTP and MCP alike; they
  now behave as they do on any account, so a delete still needs nothing on the
  account and an archived one still needs a free place to be restored. Every
  other write to a frozen account is refused exactly as before, with a sentence
  that now says its entries and details cannot change rather than that nothing
  can.
- **A free-text field's refusal is a sentence.** An empty or over-long name,
  payee, description, note or search was refused with Zod's own wording, "Too
  small: expected string to have >=1 characters"; it reads "Enter a category
  name" or "A payee must be 160 characters or fewer" now, and a template mass
  edit's empty string says that `null` is the clear. The code, the status and
  the field path are unchanged; only `message` is.
- **Thirteen refusals that said a thing "is unavailable" say what happened.**
  An account, category, template, staged row or split row that could not be
  used now reads as archived or not found, with the move that works — "The
  account the money comes from is archived or was not found. Choose another
  account." — over HTTP and MCP alike. Another person's record reads exactly
  as a missing one does. Codes and statuses are unchanged.

### What to check afterwards

`/health/ready`, as with any upgrade; nothing at startup is new, so a clean
start is the whole check. A client that matched a refusal's message text rather
than its `code` should read the two lists above, because several messages are
reworded and every code is the one it was.

On an `oci-single` stack at `small`, `pulumi stack output databaseMachine`
should say 8 GB once `pulumi up` has finished. On the database node, reached as
[`deploy/pulumi/README.md`](../deploy/pulumi/README.md) describes, this says
2GB once the settings above are in:

```sh
sudo docker compose -f /opt/simple-balance/compose.postgres.yml exec postgres \
  psql -U postgres -c 'show shared_buffers'
```

## Before you upgrade to 0.2.0

**Nothing about an existing configuration has to change, and the application
refuses nothing 0.1.6 accepted.** Everything added is optional and off unless an
operator sets it.

**It closes thirty-five dependency advisories**, eleven of them rated high, in
`nodemailer`, `undici`, `ip-address` and `fast-uri` inside the images, and in
`@grpc/grpc-js`, `brace-expansion` and `http-cache-semantics` under the Pulumi
programs. Nothing about this needs an action from you — the first set ships
inside the image, and the second is installed by `npm ci` in `deploy/pulumi` —
but it is a reason to take this release rather than stay where you are.
`nodemailer` moves to its 10.x line, with no change to how mail is configured.
The Node base image moves to the current `24-alpine` build and the major stays
at 24; the split deployment's frontend image moves from nginx 1.29, which
stopped receiving builds in May, to the maintained 1.30 line.

**That includes `deploy/compose/compose.distributed.yml`,** the one recipe here
that bundles its own PostgreSQL: it still runs 0.1.6's `postgres:16-alpine` on
the volume you already have, because a container cannot read the previous major
version's data directory and a release that stops is not a release that
upgrades. Moving it to 18 is worth doing and is an opt-in, below.

**And one interruption to schedule, if you run the `aws` Pulumi program.** Its
next `pulumi up` turns proxy protocol on between the network load balancer and
ingress-nginx, which is what finally lets the API see who is signing in, and
the public address answers nothing, or a `400`, for seconds to about a minute
while the two ends change over. That same `up` also turns on envelope encryption
of Kubernetes Secrets, **which EKS cannot turn back off**, and rolls the VPC CNI
once so a `NetworkPolicy` is actually enforced. The `gcp` program moves no load
balancer and changes nothing unless you ask it for an in-cluster database. All
of it is below.

### What runs automatically

**Four migrations, none of which rewrites a row on a single PostgreSQL, and on
almost every deployment one of them does nothing at all.**

`0022_plans_and_billing.sql` is additive only: five new tables —
`billing_customer`, `billing_subscription`, `billing_override`,
`billing_operation` and `billing_webhook_event` — two new enum types, four
foreign keys onto `auth_user` and one index. It alters no existing table, adds no
column to one, and rewrites no rows, so it completes in the time it takes to
create five empty tables however large your ledger is.

`0023_citus_distribution.sql` **does nothing at all unless your database has the
Citus extension installed**, which is the `ha` profile and nothing else. It is
gated on that extension at the top and returns immediately without it, so a
deployment on one PostgreSQL records it as run and keeps exactly the schema it
had. A second gate stops it on a ledger that is already distributed and says so,
which matters because the runbook invites you to run this file by hand. Verified
on PostgreSQL 15 and 18, from an empty database and from one 0.1.6 left, and
again on 18 once `0025` joined them: twenty-six migrations recorded, and every
primary and foreign key exactly as `0022` left it.

On a Citus cluster it is the substantial one. It rewrites fourteen primary keys to
carry the owner, which rebuilds every index on them; drops five unique
constraints the new key makes redundant; and moves the ledger's seventeen tables
onto the workers while fourteen are replicated to every node. It runs as one
transaction — it either distributes everything or changes nothing — and it takes
a lock on `posting` for the duration. **Take a dump first**, and read
`docs/citus-runbook.md` §Moving an existing database onto a cluster before you
start, because a database that was already on this release when Citus arrived has
this migration recorded and will not run it again.

**And raise the startup budget before the first start**, which is the part that
bites without explaining itself. The chart's startup probe allows five minutes; a
migration that takes longer is killed mid-flight, rolls back, restarts and is
killed again, forever, with each event looking like a slow start rather than a
budget that is too small. `docs/citus-runbook.md` §Before the first start against
a cluster has the one values change that prevents it.

`0024_active_accounts.sql` adds one column, `ledger_account.active`, with a
constant default of true. A constant default rewrites no rows on any PostgreSQL
this release supports, so it is one catalog change however many accounts there
are, and on a cluster Citus carries it to the shards with no gate of its own.
Every account you already have arrives marked active, which is right: the column
records which accounts somebody chose to keep using on a limited plan, and
nobody has been asked yet. Nothing is frozen on a deployment that sells nothing,
whatever the column says.

`0025_subscription_cancel_at.sql` adds one column to `billing_subscription`, the
day a cancellation lands on, beside the flag saying it lands at the period end.
The two answer different questions and neither implies the other: a cancellation
set in Stripe's dashboard for a day past the current period is reported with
that flag false, so reading the flag alone made such a cancellation invisible
and the plan buttons went on offering changes that would have destroyed it. The
column is nullable with no default, which is metadata-only on any PostgreSQL —
no row is rewritten however many subscriptions you have — and
`billing_subscription` is a reference table by `0023`, which Citus carries
`ADD COLUMN` to on every node, so it needs no gate of its own. On a deployment
that has never set a Stripe key the table is empty and this is a catalog change
to nothing. It is its own file rather than a column folded into the
still-unreleased `0022`, for a reason worth knowing if you ever run a
pre-release build: the migrator compares only the recorded timestamp against the
folder's and never the file's hash, so a database that has already run `0022`
would record a regenerated one as done, migrate clean, and then fail at the
first billing read.

### What you must do by hand

Nothing is required. A deployment that sets none of the new variables sells
nothing, limits nobody, shows no advertising, and opens no connection to Stripe
— which is what an untouched `.env` keeps doing.

**Nothing in this release requires PostgreSQL 18**, including
`deploy/compose/compose.distributed.yml`, the one recipe that ships a `postgres`
service. It still runs 0.1.6's `postgres:16-alpine` on the volume it already
has, because a release upgrades cleanly from the one before it and a PostgreSQL
container cannot read the previous major version's data directory. Moving that
default would have met an operator pulling this release with a database that
refuses to start, behind `restart: unless-stopped` and the health gate the
server and the scheduler wait on. 18 is an opt-in below instead, and becomes the
default in a later release once the deprecation has been in the field.

#### Moving the bundled database to PostgreSQL 18

Optional, and worth doing: 18 is what the `ha` profile runs, so a dump restores
between profiles, and its image is Debian rather than Alpine. Alpine is musl,
whose `strcoll` compares text byte by byte whatever collation is declared, so
every category and payee list comes back with capitals first and accents at the
end — `deploy/compose/single/compose.yml` carries the measurement.

It is two settings in `deploy/compose/.env`, and they travel together:

```sh
POSTGRES_IMAGE=postgres:18
POSTGRES_DATA_MOUNT=/var/lib/postgresql
```

The second is needed because 18's image moved `PGDATA` into a versioned
subdirectory, so the volume is mounted at the parent. Setting only the first
leaves the container looping on `mkdir: cannot create directory
'/var/lib/postgresql': Permission denied` — the Alpine data directory belongs to
uid 70 and Debian's `postgres` is 999, so the entrypoint never reaches its own
explanatory check. Setting only the second is quieter and worse: 16 initialises
a second, empty cluster in a subdirectory of the volume, beside data it then
never reads. Set both, and take the dump first either way.

None of this applies to the single container, to the `single` profile, or to
anyone pointing `DATABASE_URL` at a database they run themselves: those connect
to whatever you already have, and the floor is still PostgreSQL 15.

Dump, recreate, restore:

```sh
cd deploy/compose
# Every command below is about this one file, and the directory holds more
# than one, so it is named once here rather than on every line. Without it the
# first command fails with "no configuration file provided" — after the shell
# has already created an empty simple-balance-16.dump.
export COMPOSE_FILE=compose.distributed.yml
# 1. With the database still on 16, take a dump. `-T` matters: without it
#    compose allocates a TTY and the dump arrives corrupted.
docker compose exec -T postgres \
  pg_dump -U simple_balance -Fc simple_balance > simple-balance-16.dump

# 2. Check the dump BEFORE destroying anything. A failed pg_dump still leaves a
#    file behind, and the next step is irreversible. This lists the objects in
#    the archive and exits non-zero if it cannot read it.
pg_restore --list simple-balance-16.dump > /dev/null && \
  echo "dump OK: $(wc -c < simple-balance-16.dump) bytes"
#    No pg_restore on the host? Ask the new image instead:
#    docker run --rm -i postgres:18 pg_restore --list < simple-balance-16.dump >/dev/null

# 3. Stop everything and discard the old data directory. `postgres-data` is the
#    only volume this file declares, so -v takes that and nothing else. Do not
#    run this until step 2 printed OK.
docker compose down -v

# 4. Set BOTH lines above in .env, then bring up an empty PostgreSQL 18.
docker compose up -d postgres
#    `-h 127.0.0.1` matters here as much as `-T` did above: the entrypoint runs a
#    temporary server while it initializes, and that one answers on the unix
#    socket alone. Without it this loop finishes against a server about to be
#    replaced, and the restore below meets `the database system is shutting down`.
until docker compose exec -T postgres \
  pg_isready -h 127.0.0.1 -U simple_balance -d simple_balance
do sleep 1; done

# 5. Restore.
docker compose exec -T postgres \
  pg_restore -U simple_balance -d simple_balance --clean --if-exists \
  < simple-balance-16.dump

# 6. Bring the rest up. `--build` is what replaces the images a previous
#    release built here; without it they are reused and nothing says so.
#    Migrations run at startup as they always do. (If you swapped in the
#    commented `image:` lines instead, move their tags to this release.)
docker compose up -d --build
```

Keep the dump until you have signed in and seen your balances. `docs/upgrades.md`
§Rolling back applies unchanged: going back means restoring that dump into a
PostgreSQL 16 container, because 16 cannot read an 18 data directory either —
which is also what unsetting the two lines above needs.

**`pg_dump` rather than `pg_upgrade --link`**, and the reason is collation.
`postgres:16-alpine` is musl and `postgres:18` is glibc; the two do not sort
text the same way, and this product compares normalized category and payee names
with the database's collation. `pg_upgrade` carries indexes across as bytes, so
a `--link` upgrade would leave every text index sorted under the old library and
a uniqueness check quietly reading the wrong page. A dump and restore rebuilds
them under the collation the new server actually has.

**One thing is worth doing, if you run the split containers behind anything
that terminates TLS**, which under Kubernetes is always. Set
`SB_TRUSTED_PROXY_CIDR` on the frontend — `frontend.trustedProxyCidr` in the
chart — to the range that terminator connects from, or to several, separated by
commas or spaces, when more than one proxy connects.

Without it the frontend tells the API that every request came from the
terminator, so with `TRUST_PROXY` on, every sign-in attempt in the deployment
counts against one allowance and four wrong passwords from anywhere lock out
everybody else. That has been true since 0.1.0; what is new is that it can now
be fixed with a setting instead of by editing the nginx template and rebuilding
the image. The chart prints a warning while it is unset and `config.trustProxy`
is on.

Name the terminator's range and nothing wider. This decides whose word is taken
for a visitor's address, so a range that includes callers lets a caller choose
their own. Leave `SB_REAL_IP_RECURSIVE` — `frontend.realIpRecursive` — off
unless every proxy in front appends to `X-Forwarded-For` and is in the list.
`docs/deployment-profiles.md` has the reasoning and the measurement.

**If you run the `aws` Pulumi program, take the next `pulumi up` at a quiet
hour.** It changes the ingress-nginx release in three ways at once, because
each end of the hop fails without the other: the controller's Service gains
`service.beta.kubernetes.io/aws-load-balancer-proxy-protocol: "*"`, which is
proxy protocol v2 on every target group; ingress-nginx's configuration gains
`use-proxy-protocol: "true"` and `proxy-real-ip-cidr` naming the three public
subnets, `10.0.0.0/24,10.0.1.0/24,10.0.2.0/24`; and the load balancer's health
check moves from port 10254 to 80, still HTTP on `/healthz`, because AWS sends
the header on health checks too and the controller's own server on 10254
cannot read it. nginx expecting the header refuses a connection that has none,
nginx not expecting it answers the header with a `400`, and the target groups'
change and ingress-nginx's reload do not land at the same instant — hence the
interruption above. Take a dump first, as before any upgrade.

What it buys is the visitor's own address at ingress-nginx, which it then puts
in `X-Forwarded-For` in place of whatever the visitor sent. It believes a proxy
protocol header only from the public subnets, where the load balancer's nodes
take their addresses, so a pod that sends one is counted as itself. The
frontend's default trust becomes the VPC's range, `10.0.0.0/16`, with recursion
off, because ingress-nginx's pods take their addresses there. A
`simple-balance:trustedProxyCidr` of your own is kept, with recursion off, and
replaces that default. If you set it to the load balancer's public subnets as a
way around the shared allowance, unset it: the frontend's peer is now an
ingress-nginx pod in the private subnets, and that value brings the shared
allowance back.

**If you run the `gcp` Pulumi program**, the next `pulumi up` moves no load
balancer. The frontend's Service gains
`cloud.google.com/neg: '{"ingress": true}'`, which GKE already applies on the
cluster the program builds, so no backend changes; it is written down because
what the frontend trusts depends on it. The frontend's default trust becomes
`130.211.0.0/22`, `35.191.0.0/16` and the Ingress's reserved address, with
recursion on, because Google's load balancer appends its own address after the
visitor's and only a walk past it reaches the visitor. A
`simple-balance:trustedProxyCidr` of your own is kept, with recursion off, and
on this load balancer that still takes its address for everybody: unset it, or
set `simple-balance:realIpRecursive=true` with a list that keeps those three.

**On either cloud, the frontend's half comes with the image.** Both programs
deploy the release image their checkout pins, which is 0.2.0 from this release,
and only a frontend of 0.2.0 or later reads either setting. On AWS the ingress half
takes effect at the next `pulumi up`, but the 0.1.6 frontend still reports
ingress-nginx's pod to the API, so the allowance stays shared until the image
is 0.2.0 or later; on GCP nothing about the frontend changes until then.
`deploy/pulumi/README.md` §Things that will surprise you has what is still
open, including the pods inside the cluster that only the chart's
`NetworkPolicy` shuts out.

**And two more things the `aws` program's next `pulumi up` does to an existing
cluster, neither of which stops it serving.** Both are about the Secrets holding
your `DATABASE_URL`, `AUTH_SECRET` and any Stripe key, and about whether a
`NetworkPolicy` is enforced at all:

- **Envelope encryption of Secrets in etcd is turned on, and it cannot be turned
  off again.** The program creates a KMS key and sets `encryptionConfigKeyArn`.
  EKS applies that to a running cluster in place — no node moves, no pod
  restarts — but it has no operation to remove it afterward. If that is not
  something you want on this cluster, take it out of `aws/index.ts` before the
  `up`, because there is no undoing it after.
- **The VPC CNI stops being the default managed add-on** so the program can turn
  its network policy agent on, which is what makes a `NetworkPolicy` mean
  anything on EKS. The `aws-node` DaemonSet is adopted and rolled once: pods keep
  running, and address assignment pauses per node while each one restarts.

**If you run the `gcp` program, nothing changes until you ask for an in-cluster
database.** `datapathProvider: ADVANCED_DATAPATH` is set only with
`simple-balance:database: in-cluster`, and the provider treats it as a property
that **replaces the cluster** — so an existing stack that switches will see a
replacement in `pulumi preview`. Do not take it. Run
`gcloud container clusters update <name> --enable-dataplane-v2` first, wait for
it, and then set the stack setting: the plan is a no-op after that.

**Moving an existing chart deployment onto the in-cluster database is a dump and
a restore, not a setting.** `simple-balance:database: in-cluster` and
`database.enabled` build a new, empty Citus cluster; nothing copies your data
into it. And the copying is not a plain `pg_dump` restore either, because `0023`
widens fourteen primary keys on the way in —
`docs/citus-runbook.md` §Moving an existing database onto a cluster is the
procedure, and **the dump has to be taken before the keys are widened**, because
every dump after that carries the widened schema. If you have no reason to move,
do not: `database: external` is the default and is exactly what you have now.

**Two deployment profiles exist, and neither is anything you have to do.**
`single` is two machines — the application container and Caddy on one, a
PostgreSQL 18 container on a second with no public address — stood up by one
`pulumi up` from `deploy/pulumi/aws-single/` or `oci-single/`, out of
`deploy/compose/single/` and `deploy/systemd/`. `ha` is a Kubernetes cluster
(`deploy/helm/simple-balance/`), and it has two shapes: one node per service and
fully redundant, which differ by a values file rather than by a migration. Both
are new shapes rather than changes to yours: **the chart's `database.enabled`
stays `false`**, so a values file written for 0.1.6 renders exactly what it
rendered before — no Citus cluster appears underneath anybody, and no pod
template churns. Verified by rendering 0.1.6's own values against both the old
chart and this one and diffing: byte-identical, in both the
`secret.databaseUrl` shape and the `secret.create: false` + `existingSecret`
shape the Pulumi programs use. `docs/deployment-profiles.md` compares the two
and says plainly that `single` is still the one to pick unless you have a
reason.

**`helm uninstall` cleans up after Patroni, and that is worth knowing before
you rely on either behaviour.** Patroni keeps its cluster state in Kubernetes
objects it creates at runtime rather than in anything the chart ships, and Helm
deletes only what it created — so without help, `helm uninstall` followed by
`helm install` under the same release name left the database permanently unable
to start: the surviving state told the new pods a cluster already existed and to
wait for a leader that could never be elected, every pod logging
`waiting for leader to bootstrap` every ten seconds, `Running` and `0/1`, with
nothing crashing or reporting an error. **Deleting the PersistentVolumeClaims is
not the fix and is exactly what causes it**; deleting the namespace was the only
recovery. The chart now runs a Job on uninstall that removes those objects for
that release and no other, so a reinstall bootstraps cleanly. Nothing about this
reaches a 0.1.6 deployment — the `ha` profile is new in this release and the
chart's `database.enabled` stays `false` — but two things are worth knowing
before you use it:

- **It changes reinstall-over-intact-claims.** That was a normal restart and
  still is, except that the cleanup removes the config object too, so the
  dynamic configuration is rebuilt from the chart's `bootstrap.dcs` and anything
  applied with `patronictl edit-config` is reverted.
  `database.patroniCleanup.enabled: false` keeps the old behaviour, and then the
  deadlock above is yours to avoid. Turning that flag off is the right switch;
  `helm uninstall --no-hooks` is not, because it disables every hook the chart
  has.
- **A hook that cannot run — no permissions, image unavailable — does not
  strand the release.** It is a `post-delete` hook, whose failure Helm collects
  rather than returns, so the uninstall completes, the history is purged, and
  the command exits non-zero. What is left is the four endpoints: the old
  behaviour, with the old recovery.
- **It can still fail a `pulumi destroy`, and that one needs a `pulumi state
  delete`.** The uninstall completes, but Helm's exit is non-zero and
  `k8s.helm.v3.Release` returns it, so the destroy stops with the Release in
  state and the release gone from the cluster. A second `destroy` cannot fix it
  — the history was purged, so Helm answers `release: not found` — and
  `pulumi state delete` on that one URN followed by `pulumi destroy` does.
  Tearing down a whole cluster, set `database.patroniCleanup.enabled: false`
  first instead: the endpoints go with the namespace, so the hook has nothing to
  do. `docs/citus-runbook.md` has the commands.

`docs/citus-runbook.md` §Uninstalling, and the state that used to outlive it has
the procedure and the reasoning, including why this could not be the
`pre-delete` hook it obviously wants to be.

**There was a third, `vps`, on this release's branch, and it is gone.** It was a
machine per service with the database among them, in `deploy/compose/vps/`. It
never shipped — 0.1.6 carried none of those files — so this breaks nobody, and
what it was for is now the `ha` profile's one-node-per-service shape: the same
chart at one replica, which grows into the redundant shape by changing a values
file rather than by moving the data. Its PostgreSQL recipe was not thrown away:
it is `deploy/compose/single/compose.postgres.yml`, the `single` profile's
database machine, with TLS added and the application no longer connecting as the
superuser.

**If you built a `single` stack from this release's branch before it was cut,
the things below changed under it.** None of this touches a 0.1.6 deployment,
because none of these programs or files was in 0.1.6.

**The `single` profile grew a second machine, and it is on by default.** A stack
built from an earlier state of this branch has one machine and a `DATABASE_URL`
you wrote in `env.local`. Its next `pulumi up` will build a database node, a
private subnet, a NAT gateway, a second data volume and a certificate — and on
AWS the NAT gateway is $36.50 a month, its hours plus the Elastic IP it holds. The application node keeps using
your `env.local` either way, because `simple-balance-env` folds `env.db` before
`env.local` and the last assignment wins, so you would be paying for a database
nothing connects to. Decide before the `up`:

- **Keep bringing your own:** `pulumi config set simple-balance:databaseNode false`
  first, and the plan is what it was.
- **Move onto the database node:** let it build, take a dump from your old
  database, restore it into the new one, and then delete the `DATABASE_URL` line
  from `/var/lib/simple-balance/env.local` so the generated one in `env.db`
  takes effect, followed by `sudo systemctl restart simple-balance`.
  `deploy/compose/single/README.md` has the restore command.

**The `single` machines' settings moved out of `env.local` and into the stack.**
SMTP, Stripe, AdSense, the legal pages and a `DATABASE_URL` of your own are now
`simple-balance:env` and `simple-balance:secrets` in the stack, and the program
writes them into the cloud's own secret store — OCI Vault for `oci-single`,
AWS Secrets Manager for `aws-single` — and lets the application machine, alone,
read them. The machine fetches them before every start and checks every five
minutes, so `pulumi up` changes a setting. `deploy/pulumi/README.md`, "The
application's settings", has both ways to set them, one at a time or from a
`.env` file with `deploy/pulumi/settings-from-env.mjs`.

A machine built before this still runs the scripts it was built with, which read
`env.local` and know nothing of the store: cloud-init runs once, and a second
`pulumi up` does not reach it. The `up` creates the vault or the Secrets Manager
secret, its key and the grant, and changes nothing on the machine. To move
over:

1. Copy every setting in `/var/lib/simple-balance/env.local` into the stack —
   `node deploy/pulumi/settings-from-env.mjs deploy/pulumi/<program> env.local`
   on a copy of the file does it, and leaves `DATABASE_URL` for you to set
   deliberately with `--secret` if you keep your own database.
2. `pulumi up`.
3. Take a backup, then replace the application instance, which keeps its data
   volume — `pulumi up --replace <the instance's URN>`, the URN from
   `pulumi stack --show-urns`. The new machine fetches every setting at its
   first start.
4. Once it is running, delete `/var/lib/simple-balance/env.local`. The new fold
   does not read it and says so on every start until it is gone.

`simple-balance:databaseSubnet`, which some branch READMEs described, is
accepted and superseded: it logs a line naming `databaseNode` and carries on.
It is never refused.

**`oci-single` now requires `oci:region` in the stack.** Its next
`pulumi preview` or `pulumi up` stops before anything is declared, and changes
nothing, until the stack sets it, with a message that says so. Set it to the
region the stack is already in: the region of the `~/.oci/config` profile it
was built with, unless `TF_VAR_region` or `OCI_REGION` was set in that shell,
and the instance's OCID (`pulumi stack output instanceId`,
`ocid1.instance.oc1.<region>…`) names it. Adding the key replaces nothing.
Never set a different region: the provider would then look for the stack's
resources where they are not. This is the one place in the release where a
configuration that ran before is refused, and it does not break the rule that
a release starts on the configuration the previous one accepted, because no
release accepted it — `oci-single` is new here. It is also the refusal that
prevents the harm: left to fall back to the shell's region, a stack run from
another machine would build, or look, somewhere else.

**The same `pulumi up` protects its data volume.** It shows `[diff: ~protect]`
with every resource unchanged, makes no call to OCI beyond one more read
(`ListVolumes`, which the README's `manage volume-family` policy already
grants), and adds the outputs `region` and `dataVolumeId`. From then on
`pulumi destroy` fails at its preview and deletes nothing, so anything scripted
as `pulumi destroy --yes` now exits 1; a new `availabilityDomain` is refused
before the machine or the volume is touched, with or without a preview; and a
resize goes through as before. `pulumi destroy --exclude-protected` and
`--skip-preview` delete only the volume's attachment and leave the machine
running without its disk, so neither is a way to tear down.
`deploy/pulumi/README.md` §Tearing down on Oracle Cloud is the way, and
`simple-balance:protectDataVolume=false` the setting. A stack that already took
a `pulumi up --skip-preview` to a new domain under the earlier program has its
machine in the new domain and its volume in the old one, and the new program
refuses to go further: set `availabilityDomain` back to the volume's domain and
run `pulumi up`, which relaunches the machine there and reattaches the volume,
and on Always Free may meet `Out of host capacity` first.

**`aws-single` now requires `aws:region` in the stack, and protects its data
volume the same way.** Its next `pulumi preview` or `pulumi up` stops before
anything is declared, and changes nothing, until the stack sets it. Set it to
the region the stack was built in, which `pulumi stack output shell` names after
`--region`: whether that came from `aws:region` or from the shell's
`AWS_REGION`, the provider recorded it, and the same region set in the stack
changes nothing — run against the provider on a stand-in of this program, every
resource came back unchanged. Never set another: version 7 of the provider
records a region on every resource, so a different one plans to replace all of
them in that region, the data volume included, which is also what running the
earlier program from a shell pointed elsewhere planned. That `up` marks the
EBS data volume with `protect`, which changes no resource, and adds the outputs
`region` and `dataVolumeId`. From then on `pulumi destroy` fails at its preview
and deletes nothing, so anything scripted as `pulumi destroy --yes` now exits 1;
a new `aws:region` is refused at the volume; a resize and a replaced machine go
through as before. `pulumi destroy --exclude-protected` and `--skip-preview`
keep the volume and the VPC and subnet it was built in, and delete everything
else, the Elastic IP included, so the next `pulumi up` comes back on a new
address. `deploy/pulumi/README.md` §Tearing down on AWS is the way, and
`simple-balance:protectDataVolume=false` the setting. Refusing a stack whose
region came from the shell alone is the same narrowing as `oci-single`'s, and
acceptable for the same reason: no release carried `aws-single`.

**A `single` machine can now verify its database.** A `DATABASE_URL` of
`?sslmode=verify-full&sslrootcert=/var/lib/simple-balance/tls/db-ca.pem` is
checked by the application, the nightly backup and the restore alike, where
before the backup could not use `verify-full` at all. A machine built before the
`compose.db-tls.yml` overlay existed needs it by hand, since a second
`pulumi up` does not reconfigure a machine: install the current
`simple-balance-backup` and `simple-balance-restore` in `/usr/local/bin` (0755)
and `simple-balance-firstboot` in `/usr/local/sbin` (0700) from
`deploy/systemd/` — the current firstboot also waits up to forty minutes for
the data volume, as long as the providers give Pulumi to attach it, where the
earlier one gave up after two — copy `deploy/compose/single/compose.db-tls.yml` to
`/opt/simple-balance` (0644), change `COMPOSE_FILE` in
`/etc/default/simple-balance` to
`compose.yml:compose.caddy.yml:compose.db-tls.yml`, run
`sudo install -d -m 0755 /var/lib/simple-balance/tls`, install the CA
certificate there as `db-ca.pem` (0644), change `DATABASE_URL` where that
machine keeps it — `/var/lib/simple-balance/env.local` on a machine that
predates the settings moving into the stack, `simple-balance:secrets` and a
`pulumi up` on one that does not — then
`sudo systemctl restart simple-balance` and
`sudo systemctl start simple-balance-backup.service` to see a verified dump. A
hand install does the same with its own copies. `sslmode=no-verify` goes on
working exactly as it did, so none of this is required.

**The backup and the restore refuse `sslmode=verify-ca` with no `sslrootcert`**,
with exit status 2 and before any client runs, because libpq would then take a
certificate any public CA issued, for any host, as the database's. They never
worked with it — libpq looked for a root file the client image does not have —
so no backup that runs today stops. The application still accepts that URL and
reads it as `verify-full`; writing `verify-full` means the same to both.

**The sizing table now sizes the two machines apart, and on an existing branch
stack the next `pulumi up` acts on it.** A row used to carry one machine shape
and one data-disk figure, read twice; it now carries an application half and a
database half. What that does to a stack depends on the row:

- **`small` on Oracle Cloud: nothing.** Both data disks are under OCI's 50 GB
  floor before and after, so the tenancy sees the same four 50 GB volumes. The
  machines are unchanged.
- **`small` on AWS:** the database node's data disk goes from 20 to 30 GiB. The
  machines are unchanged.
- **`medium` and `large`:** the **application** node comes down to a smaller
  machine — `m7g.xlarge` to `t4g.medium` at `medium`, `m7g.2xlarge` to
  `t4g.large` at `large` — because `docs/capacity.md` measured it using half a
  core and 745 MiB and the cores it was buying do nothing for a machine that
  stores no ledger. That is a resize, which both clouds make in place and which
  restarts the machine, so take it at a quiet moment. The database node's
  machine does not change. Both data disks grow.

**No disk gets smaller, and that is a rule the table is now held to**, because
AWS refuses to shrink a volume and OCI would replace one. Where the arithmetic
asked for less than a row already gave, the row keeps what it had.

**A disk that grows needs a reboot, or one command.** Both clouds enlarge the
block device in place, and first boot formats a device only when it is not
already a filesystem — so after an `up` that grew a disk the extra space is a
number in a console until the filesystem on it is grown too.

A machine built from this release does it itself: `simple-balance-growfs.service`
runs at every boot, after the data volume is mounted, and `resize2fs` on a
filesystem that already fills its device prints `Nothing to do!` and exits 0. So
rebooting the machine is enough.

**A machine built before this release has no such unit**, because cloud-init
runs once per instance and a `pulumi up` that grows a volume replaces no
machine. There, and any time you would rather not reboot, run on the machine:

```sh
sudo resize2fs "$(findmnt -no SOURCE /var/lib/simple-balance)"
df -h /var/lib/simple-balance
```

That is the same command the unit runs, and it is online — nothing has to be
stopped. It asks the mount which device it is on rather than naming one, which
is what makes it right on both clouds: neither data volume carries a partition
table (first boot runs `mkfs.ext4` on the whole device), the AWS device is a
`/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_…` symlink and the OCI one is
`/dev/oracleoci/oraclevdb`, and `lsblk` distinguishes neither from the root disk.
`growpart` has no partition to grow here and fails; reach for it only on a
volume somebody partitioned by hand, and then against that partition.

On the database node the mount point is the same path. Nothing breaks without
any of this; the disk simply stays the size it was, which matters most on the
database node, where a full `PGDATA` is a cluster that will not restart.

**`simple-balance:databaseEgress` is new, defaults to `nat`, and unset plans
nothing.** It is AWS-only and it exists for the NAT gateway, which is $36.50 a
month in a US region — more elsewhere — and 38% of a `small` bill. There are two
ways off it and they are not equivalent.

`ssm` is **$14.60 a month in us-east-1 or us-west-2**, and it gives up no shell:
`pulumi stack output databaseShell` is the same command doing the same thing. It
builds an egress-only internet gateway, which carries Ubuntu's archive and the
image registry for nothing, plus `com.amazonaws.<region>.ssm` and
`…ssmmessages` interface endpoints, which carry Session Manager. Both halves are
one setting on purpose: interface endpoints reach AWS services, and neither
Ubuntu's archive nor Docker Hub is one, so endpoints alone would build a machine
that boots, answers its shell, and never installs Docker or pulls `postgres:18`.
It needs no SSH key, which also means it avoids the rebuild described below.
Both hours are regional and the gateway's moves further than the endpoint's, so
the saving grows outside the US rather than shrinking: $16.06 against $38.69 in
eu-west-1, $18.98 against $46.72 in ap-southeast-2, and $30.66 against $71.54 in
sa-east-1 — $40.88 a month, the largest saving this setting offers anywhere.
The US $21.90 is the smallest of any commercial region, so wherever you are the
saving is at least that. `docs/deployment-costs.md` has both columns region by
region.

`ipv6` is that gateway alone, at no charge — and takes Session Manager away from
the database node, because there is then no IPv4 route out and
`ssm.<region>.amazonaws.com` publishes no IPv6 address. It therefore requires
`simple-balance:sshPublicKey` and is refused without one, and reaches the
machine by SSH from the application node instead. Decide it deliberately: it is
the only shell onto the machine holding the ledger.

**Setting `ipv6` on a stack whose machines already exist may rebuild both of
them**, and that is the half the setting's name does not warn about. `ssm` does
not have this problem, because it needs no key. If
`simple-balance:sshPublicKey` was not already set — it is optional on AWS —
then setting it is what gives both instances a `keyName`, and EC2 has no API to
give a running instance a key pair, so both plan a replacement and the database
node is deleted before its replacement is made. The data volumes are separate
protected resources and firstboot reformats nothing it finds a filesystem on, so
the ledger survives; the outage does not. Set the key on its own, run
`pulumi up`, and set `databaseEgress` afterwards. With a key already in the stack
this changes routes, a security group and one address, and replaces nothing.

**On a stack that already exists, read the plan before you accept it, under
either value.** Both `ssm` and `ipv6` give the database node an IPv6 address,
and whether the provider treats that as a modification or as a replacement is
the provider's decision rather than this program's. If the plan says `replace`
on the database instance, the data volume is a separate protected resource and
first boot reformats nothing it finds a filesystem on — so the ledger survives
and the downtime does not. On a stack that has not been created yet, none of
this arises.

**Customer-managed keys are new, optional, and on AWS you cannot add one to a
stack that already exists.** Unset, every volume is encrypted exactly as it was,
with the provider's key. `simple-balance:kmsKeyArn` on AWS and
`simple-balance:kmsVaultOcid` with `simple-balance:kmsKeyOcid` on Oracle Cloud
name one of yours.

- **A volume's key is fixed when the volume is created.** On AWS, setting
  `kmsKeyArn` on a stack that exists plans to *replace* both data volumes — a
  new empty volume and the old one deleted, which on the database node is the
  ledger — and both boot volumes with them, which replaces both machines. So
  **`kmsKeyArn` is refused unless `simple-balance:kmsKeyArnIsNewStack` is
  `true`**, which is your statement that this `up` changes no volume's key —
  they do not exist yet, or they were already created with this key, so a branch
  stack already built with one sets it and plans nothing. The refusal arrives
  before anything is declared and carries the migration in its message. The guard is that setting rather than `protectDataVolume`
  because `protect` is a flag in the state snapshot while `protectDataVolume` is
  a flag in config, and both `protectDataVolume: false` *and*
  `pulumi state unprotect` — this document's own teardown uses one or the other
  — clear it in the state while the config still reads `true`. Set the key
  before the first `up`, or migrate by snapshot copy: stop the compose stack,
  snapshot the data volume, copy the snapshot under the new key, create a volume
  from the copy, swap it in, and bring the stack's state back into line.
- **The key's policy has to allow it, and no check can see that.** On AWS the
  principal running `pulumi up` needs `kms:GenerateDataKeyWithoutPlaintext`,
  `kms:CreateGrant` with `kms:GrantIsForAWSResource`, `kms:Decrypt` and
  `kms:DescribeKey` on that key. The default policy `aws kms create-key` writes
  with no `--policy` already has them; a hand-written one may not, and then the
  volume is created and deleted moments later with nothing but an empty state
  entry to show for it.
- **On Oracle Cloud it is an in-place update** on a block volume — the data key
  is re-wrapped and the contents are untouched — so it can be added later, and
  it reaches **all four** volumes rather than only the two data ones. Both
  instances name individual properties in `ignoreChanges`
  (`sourceDetails.sourceId`, `sourceDetails.bootVolumeSizeInGbs`, `metadata`)
  precisely so a key added later is not swallowed with the parent, so there is
  no `oci bv boot-volume-kms-key update` step to run. Preview it against your
  tenancy first; it is the one behaviour here worth seeing before you rely on
  it.
- **A key you disable or schedule for deletion locks you out of your own
  ledger.** On AWS it does so silently: nothing fails while the volume stays
  attached, and the failure lands at the next detach — a stop, a resize, a
  replacement — possibly weeks later and possibly after the recovery window has
  closed, at which point the data is gone for good. Set a CloudWatch alarm on
  use of a key pending deletion on the day you set `kmsKeyArn`; nothing else
  will warn you. On Oracle Cloud it fails immediately, which is kinder, and the
  way out is to **cancel the deletion first and only then unassign the key**,
  because a key in pending deletion cannot be unassigned from anything.
  `docs/deployment-profiles.md` §Encryption is the whole of it.

### What changed under you

The bundled PostgreSQL in `deploy/compose/compose.distributed.yml` moved from 16
to 18, which is one of the two changes in this release that an operator cannot
ignore; the other is the `aws` Pulumi program's proxy protocol, above, and
everything else here is opt-in. `docs/deployment-profiles.md` has the reasoning,
and the short version is that where a deployment owns its database it runs the
newest version the `ha` cluster can also run.

Otherwise no setting changes meaning unless you opt in. `SB_TRUSTED_PROXY_CIDR`
defaults to `127.0.0.1`, which is the off position rather than a trusted range —
nothing reaches the container from loopback — so a deployment that sets nothing
behaves exactly as it did before the setting existed, and one address or CIDR
renders exactly the configuration it did before a list was accepted.
`SB_REAL_IP_RECURSIVE` defaults to off, the only behavior the image ever had,
and the chart's `frontend.realIpRecursive` to false; the two compose recipes
with a frontend pass it through from the same `.env` as
`SB_TRUSTED_PROXY_CIDR`, off when it is not set. The frontend refuses to
start on a trusted entry that is not an address, a CIDR or `unix:`, and on a
recursion value other than on, off, true or false; no release before this one
had either setting, so that narrows nothing that was accepted. The chart now
takes `frontend.trustedProxyCidr` as a YAML list as well as a string, and
`--set frontend.trustedProxyCidr=null` renders the off position where it
rendered an empty value and a pod that never started. The one default that
moves is the Pulumi programs': `simple-balance:trustedProxyCidr` left unset now
means the list each program works out for the network it built, above, rather
than the chart's `127.0.0.1`. Three new settings groups
exist and all three default to absent. Two are the five `STRIPE_*` settings with
`SB_BILLING_ENABLED` and the `ADSENSE_*` settings, and `docs/monetization.md` has
the table of what each combination turns on. The third is `PRIVACY_POLICY_URL`
with `TERMS_OF_USE_URL`, the addresses of your own privacy policy and terms of
use: each is linked from the sign-in screen and every page once it is set, and
refused at startup unless it is absolute and https. Two names join the seven that
already take a `_FILE` form, `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`,
taking that list to nine.

**Some sentences an agent reads changed, and nothing it sends or receives
did.** A handful of tool descriptions now say "every two weeks", "Monday through
Friday", "at once" and "one-time" where they used British wording, and
`set_active_accounts` is new and annotated destructive, so a client may ask the
person before it runs. A refusal naming a frozen account now carries a second
sentence written for an agent, which names `whoami` for the plan and its
ceiling, `list_accounts` for which accounts are frozen, and the person as the
one who can lift a limit, and the server's instructions say once, to every
connection, that a frozen account refuses every write. Nothing an agent sends
changes, and that refusal's code and status are unchanged. No tool, argument,
field or stored value was renamed or removed. A prompt or a test of your own
that quotes a description word for word is the one thing that notices. One more
moved late: `budget-report`'s `includeArchived` said "an account you have since
closed" and now says "since archived", which is the word the rest of the product
uses for an account that has been put away.

**One field is new on the plan and billing response, and nothing else about it
moved.** `GET /api/v1/billing` now carries `advertises`, a boolean saying
whether this deployment serves advertising at all — read from the configuration
rather than from the reader's plan, so it answers the same before and after
somebody subscribes. The tab uses it to say that the paid plan takes the ads
away, which is half of what the paid plan does and was said nowhere on that
screen. It is additive: a client that has never heard of it is unaffected, no
field was renamed or removed, and the route's scope and status codes are
unchanged. A deployment with no `ADSENSE_CLIENT_ID` sends `false` and the tab
says nothing about ads.

**The same screen stopped saying "up to 3 accounts" and now says "up to 3
accounts in use at once".** The short phrasing is the limit this product stopped
enforcing when freezing arrived two releases ago, and the marketing site had
already been corrected. Nothing about the limit itself changed.

**What this product says it is changed on every surface that says it**, which
matters to you only if you publish something downstream of `docs/product/`. The
feature list is reordered so that being able to follow a figure back leads, and
the three places that said bank statements "file themselves" — the README, the
page description and the sign-in screen — now describe the file you downloaded,
because there is no bank connection and there never was. No setting, route,
tool or stored value is involved.

**If you run your own copy of a compose file, take this release's.** Every
compose shape now passes `DIRECT_DATABASE_URL` through to the application, which
the split recipe never did — so a pooled deployment that set it got no bypass
and no word about it — and passes the new `PRIVACY_POLICY_URL`, without which a
deployment that turns AdSense on refuses to start. An older copy drops both in
silence.

**The split deployment has five new frontend settings.** nginx serves the
application shell in that shape, so it — not the API — decides the headers each
page arrives with. Two of them are the ones easiest to miss, because no
`.env.example` carries them: `SB_BILLING_CONFIGURED` and `SB_ADS_CONFIGURED`
default to false, which is exactly today's behavior. Set Stripe on the server
without the first and the plan tab opens with no card fields; set AdSense
without the second and no ad renders. The compose recipe derives both from
settings you are already providing, and so does the Helm chart:
`SB_BILLING_CONFIGURED` is on when `config.extraEnv` carries a non-blank
`STRIPE_PUBLISHABLE_KEY` or `frontend.billingConfigured` is true, and
`SB_ADS_CONFIGURED` the same way from `ADSENSE_CLIENT_ID` and
`frontend.adsConfigured`. Set a switch by hand only where its key lives in an
`existingSecret`, which the render never sees. Only a hand-assembled deployment
has to set both itself. The other three are `SB_TRUSTED_PROXY_CIDR` and
`SB_REAL_IP_RECURSIVE`, above, and `SB_CSP_REPORT_ONLY`, the plan tab's
rehearsal, which the frontend needs as well as the server. `docs/deployment.md`
lists every frontend setting.

**Building the frontend image yourself now needs BuildKit**, for the
`COPY --chmod` that makes the script checking the trusted-proxy settings
executable. It is Docker's builder by default since 23.0 and what `buildx` and
Compose use, and the published images are built with it, so only a build forced
onto the legacy builder notices: it stops with `the --chmod option requires
BuildKit`.

**The auth library's log lines look different, and carry no address.** Better
Auth's lines arrived as `<timestamp> INFO [Better Auth]: <message>`, written by
the library itself; they now come through this product's logger as
`[Better Auth] <message>`, at whatever `LOG_LEVEL` allows, with every email
address in them replaced by `[email address]`. At `info` the library used to log
the address of every sign-up that named an account already here. A log alert or
filter that matches the old prefix is the one thing that notices.

An unexpected failure inside an auth route changes with it. It was written to
the console as `# SERVER_ERROR:` and the whole error, and answered with an empty
500; it is now logged as `Request failed:` and the statement that failed,
without its values, and answered with the `INTERNAL_ERROR` body every other
route sends. An alert on `# SERVER_ERROR` stops matching, and the status is 500
either way.

**The refusal a TLS database meets at startup says something else.** When
node-postgres cannot verify the server's certificate, the process still refuses
to start, and the message now leads with naming the CA's certificate —
`?sslmode=verify-full&sslrootcert=/path/to/ca.pem` — and offers
`sslmode=no-verify` only where there is no certificate to name. For an expired
certificate it says a renewal is what fixes it, and for a name the certificate
does not carry that the CA is not what failed. A log alert that matches the old
wording word for word is the one thing that notices.

**If you do turn advertising on**, know what the policy costs before you do.
AdSense publishes no list of the hosts it loads from, so every page but the plan
tab then allows scripts, frames, styles, fonts and connections to any HTTPS
origin, plus `unsafe-eval`. Those pages also send `Referrer-Policy:
strict-origin-when-cross-origin` rather than `same-origin`, because Google's
consent message does not serve under `same-origin`: another origin is told this
site's address and never a page's path. Ads are never shown to a paying account,
never on the plan and billing tab, never on sign-in and never on paper, and the
publisher id is the only identifier of yours that leaves — but the address of
the page an ad sits on goes to Google too, and this app's addresses name
records.

An ad is shown only where a plan is for sale, so AdSense without
`SB_BILLING_ENABLED=true` and Stripe widens the policy, serves `/ads.txt`, and
shows nobody an ad — the process says so at startup rather than refusing.
`PRIVACY_POLICY_URL` is required beside the AdSense ids. `docs/monetization.md`
has the checklist, in order, of what is yours to do at Google and here.

**If you do turn billing on**, `docs/billing-operations.md` is the page to read
first: setting up the Stripe account in order, going live from test mode,
granting a plan by hand, what a refund does and does not change, what
`SB_BILLING_ENABLED=false` stops and what it deliberately does not, and the
order to shut billing down in.

**Two things about the key itself, because Stripe will not always tell you.**
§Setting up Stripe step 2 builds a restricted key, `rk_…`, and its table of
permissions now includes **PaymentIntents: Write** and **PaymentMethods:
Write**. Neither is optional and neither was in an earlier draft of the table:
paying a failed renewal from the plan tab marks the invoice's PaymentIntent so
the card that pays it becomes the card the subscription bills, and without the
grant the next renewal goes back to the card that had already failed; and
replacing a card makes the new one the default on the subscription and the
customer, which Stripe allows only with Write on Payment Methods. A key that
worked in a sandbox can still lack the second, because a sandbox whose
customers never replaced a card never made the call. And **a key is tagged for an agent when
you create it**, by answering Stripe's question about the key's intended use
with *Authorizing agent access to your account*, so a replacement key made the
same way is tagged the same way. The tag brings Stripe's default approval
rules, which cover exactly two actions — a refund created and a subscription
canceled — of which this deployment makes only the second, in one place:
abandoning an unpaid first payment when somebody asks for the other interval.
That press fails with `approval_required` rather than happening. Create the key
without that intended use, or keep it and delete the "Subscription is canceled"
rule under **Settings → Approvals → Rules**; step 2 has both. Both are also
visible after the fact, which is what answers *is the replacement key tagged
too*: a tagged key carries an **Agent** badge in the API keys list
(`docs.stripe.com/mcp`), and the rules are listed on that Approvals page, where
any of them can be deactivated or deleted at any time
(`docs.stripe.com/account/approvals`). A key belongs to one mode, so the
intended use is answered again when you make the live one; whether the rules
are per-mode Stripe does not say, so look at that page in live mode rather than
assume it either way. Stripe also sometimes answers a missing permission with
nothing more useful than "An unknown error occurred", which is why the process
now checks at startup and names any refusal as it happens;
§What to check afterwards has the lines.

**What this deployment asks Stripe for, in payment methods.** Changing a
payment method narrows the account's own list to a card — which is how Apple
Pay and Google Pay arrive — and Link, and it narrows rather than demands, so a
Stripe account with Link turned off offers a card and nothing is refused. Link
is off until it is turned on under **Wallets**, and is not offered at all in
India. Starting a subscription names no methods, so its invoices offer whatever
the Stripe account allows for invoices, narrowed to the currency. That is the
one list this deployment does not control, so keep it to cards and Link:
anything else an operator enables for invoices — a bank debit, a
buy-now-pay-later — can reach the first payment and **Pay now** untried, and a
saved method the subscription cannot be billed with is refused with a sentence
rather than charged. `docs/billing-operations.md` step 6 has it.

**Know what it does to anybody who already has more than three accounts,
because it happens the moment the process starts.** `SB_BILLING_ENABLED=true`
puts everybody without a subscription or an override on the free plan, and the
free plan keeps three accounts in use. Nobody at or under three notices
anything. Above it, nothing is archived, hidden or deleted: every account stays
listed, readable, and counted in every balance, report and export. But only three
stay usable — the three oldest, until the person makes their one-time choice on
the Accounts page, or an agent makes it with `set_active_accounts` — and the
rest are frozen. A frozen account refuses every write: a new entry, an edit, a
delete, a rename, and a payee or category merge that would touch it, which
refuses whole. A staged or imported row that names one gets an issue instead of
committing. Nothing is frozen while billing is off.

So before you set it, give everybody who should keep every account — yourself
included — an override. `docs/billing-operations.md` §Granting a plan by hand
has the statement, and `docs/monetization.md` has the whole rule, including why
the choice is made only once.

### What to check afterwards

`docs/capacity.md` is new and changes nothing about an upgrade, but it is the
answer to the question an operator asks before a big import or a second
household: one machine of the smallest size the `single` profile sells holds ten
thousand ledgers and thirty million transactions inside the stated times.
`scripts/capacity/README.md` reproduces it against your own hardware.

`/health/ready`, as with any upgrade. If you set the Stripe or AdSense
variables, the process refuses to start on a half-configured pair and names the
missing half, so a clean start is itself the check.

On the split containers, this release's frontend says what it trusts in the
first lines of its log — `18-sb-real-ip.envsh: believing X-Forwarded-For from
10.0.0.0/16, real_ip_recursive off`, say — and stops before nginx starts, naming
the entry, when a trusted address is one it cannot read. After the `aws`
program's `pulumi up`, the load balancer's target groups show every
ingress-nginx pod healthy on port 80; a target unhealthy there after a few
minutes is an end of the hop that did not get the change.

If you turned billing on, five more. **Read the log for the prices first.** Both
price ids are checked against Stripe when the API and the scheduler start, again
at most every ten minutes when they are read, before every subscription is
started, and on every reconciliation sweep — and the first check that succeeds
says `Stripe is configured, and both prices fit the plans they are sold as.` A
price that does not fit is an error line saying what is wrong with it, and until
it is fixed nothing is for sale: the plan tab offers no plan, and starting a
subscription answers `409` and charges nobody. Changing the payment method,
canceling, paying a renewal's open invoice and letting go of a switch still
waiting for the renewal keep working, because none of them sells anything.
`docs/billing-operations.md` §Setting up Stripe says what the two prices have to
be.

**Then read the log for the key.** A restricted key is asked at startup, once,
whether it can read the seven things this deployment reads — customers,
subscriptions, subscription schedules, setup intents, invoices, payment intents
and prices. It asks for one item of each, writes nothing, and never refuses to
start. A key that can read them all says
`STRIPE_SECRET_KEY can read everything this deployment uses at Stripe.` One
that cannot gets a single error line naming every resource it was refused —
`STRIPE_SECRET_KEY cannot read PaymentIntents, and this deployment uses each of
them, so the plan tab will fail where it reaches one` — and the fix is step 2's
table. A Stripe that did not answer gets a warning instead, naming what it
could not ask about; that is a slow network rather than a bad key, and the
process carries on. A standard secret key, `sk_…`, is asked nothing, because it
can already read everything.

The probe proves reads and cannot prove writes, so the other half is per call:
any call Stripe refuses for a missing permission logs one error line naming the
call, the code and the fix, and a call Stripe *holds* — `approval_required`,
which means the key is agent-tagged and that rule is still in place — says so
and says it has not happened. If either line appears, the key or a rule is
wrong rather than the deployment; nothing retries it for you.

`SB_CSP_REPORT_ONLY=true` is worth one pass before you rely on the plan tab: it
makes that page report what its content security policy would have blocked
instead of blocking it. The policy is Stripe's published Stripe.js and Link
sets plus four hosts this project added, and whether a live account contacts
those four has not been observed by anybody yet, so the pass is where the answer
shows up — in your log, rather than as a payment form that will not load. It
covers that page and no other: every page that can carry an ad goes on
enforcing, and what the ads policy refuses is read from the browser console
instead (`docs/monetization.md`). Turn it off again — the process warns at every
start while it is on.

Then two more. Open `/settings/plan` and confirm the two
prices show the figures you set in Stripe — they are read from Stripe rather than
from your settings, so a blank there means this deployment could not reach it.
And point a Stripe webhook endpoint at
`https://your-host/api/billing/webhook`, subscribed to the event types
`docs/deployment.md` lists — the selection is Stripe's and this deployment
cannot see what you chose, so an endpoint subscribed to the wrong set fails
silently. A test delivery answering `200` with `{"received": true}` means the
signature verified; it does not mean the subscription is right, because that is
also what an event with no opinion returns. A `404` there means the `STRIPE_*`
settings did not reach the container, because the route is registered only when
they did.

## Before you upgrade to 0.1.6

Nothing refuses to start that 0.1.5 accepted, and nothing about an existing
configuration has to change. Five things are worth knowing.

**It closes twenty-seven dependency advisories**, eleven of them rated high, in
`fast-uri`, `js-yaml`, `nodemailer`, `hono` and `qs`. Nothing about this needs
an action from you — they ship inside the image — but it is the strongest reason
to take this release rather than stay where you are. The Node base image moves
to the current `24-alpine` build for the same reason; the major stays at 24, so
nothing about the runtime changes under you.

**Nine migrations run at startup, and none rewrites a row.** They create the
budget tables, the category-group table and the types they use; they add
columns to `budget_plan`, `budget_entry`, `category` and `ledger_account` —
every one nullable or with a default, so nothing is backfilled; they add
indexes, including one on `idempotency_record.created_at` for the retention
sweep below; one swaps a check constraint on the new budget tables for a wider
one and another trades two unique constraints for partial unique indexes,
touching no data because the tables they sit on ship in this same release. The pause is the length of a handful of `create table`,
`alter table` and `create index` statements whatever the size of your ledger.
The one new column on an existing table anybody will notice is
`ledger_account.in_budget`, which defaults to true: every account you already
have is inside the budget's perimeter, which is what the budget page assumes
until you say otherwise.

**Settings that used to fail in silence now say so, and one that refused now
warns.** A bounded integer out of range — `CSV_MAX_ROWS=50000`,
`RECURRENCE_TICK_SECONDS=0`, and the three other bounded numbers beside them —
used to fall back to its default without a word. It still starts the container
and still runs on the default, but it now names itself in the log with the
value it was given and the number in force instead. So does a name set both
ways, such as `DATABASE_URL` beside `DATABASE_URL_FILE`, where the environment
variable wins as it always did. `DATABASE_POOL_SIZE` moved the other way:
0.1.5 refused to start over an out-of-range value, and this release starts,
warns, and runs on the default, so a container that would not boot yesterday
boots today. An empty value stays as quiet as ever on purpose, because
`.env.example` ships blanks and a blank means the default. If you have been
carrying one of these, this release tells you so for the first time; the
release that refuses it is a later one.

**Four `/api/v1` paths were renamed and the old spellings still answer.**
`POST /accounts/{id}/archive` is now `/archived`, `POST /categories/{id}/archive`
is now `/archived`, `POST /staged-transactions/delete` is now `/bulk-delete`, and
`GET /staged/{id}/duplicate` is now `/staged-transactions/{id}/duplicate`. The old
paths carry `Deprecation` and `Sunset` headers and stop answering after March 1, 2027. Nothing you run needs changing today; a browser tab left open across the
upgrade keeps working.

**An agent's arguments are checked more strictly.** Every MCP tool now declares a
closed argument object, so a tool call carrying a field the tool does not declare
comes back as an error naming it rather than having the field dropped in silence.
Nothing an agent could successfully do before is impossible now — the dropped
field never had any effect — but a call that returned success may now return a
failure, which is the point: an open object teaches a model that an argument it
invented works.

**New, and off unless you ask.** `METRICS_ENABLED=true` makes both the API and
the scheduler answer `GET /metrics` in Prometheus' format, and `METRICS_TOKEN`
puts a bearer token in front of it. A deployment that sets neither has no such
route and nothing changes. `LOG_LEVEL` now governs this application's own log
lines as well as the auth library's, so `warn` and `error` are quieter than they
were; the first-run setup code prints at every level.

**Used idempotency keys can be pruned now, and are not pruned unless you ask.**
`IDEMPOTENCY_RETENTION_HOURS` sets how long a used key keeps replaying, and it
defaults to zero, which means forever — exactly what every release before this
one did. Nothing about your data changes on upgrade. Set it if the table has
grown: every create, commit and bulk write stores a copy of its response there,
and on a busy deployment it outgrows the ledger it protects. It is safe to set
because the record makes a retry _quiet_ rather than safe — a repeated create
still meets the duplicate check, a repeated commit finds its rows already
committed, and a repeated bulk write still carries a count and fingerprint that
no longer match. The sweep rides the recurrence scheduler's tick, so it needs
`RECURRENCE_SCHEDULER` on somewhere, and it removes a bounded batch per pass so
a first sweep after a year drains rather than locking the table.

**Pagination cursors are signed now, and 0.1.5's are still accepted.** A
`nextCursor` this release hands out carries an HMAC keyed to your
`AUTH_SECRET`, so a cursor cannot be hand-built and a client cannot come to
depend on what is inside one. Nothing you do changes: a cursor a 0.1.5 client is
still holding when you swap the container keeps working, which is what makes
this safe to deploy while somebody is halfway down a list. **The unsigned form
stops being accepted on March 1, 2027**, which is the same date the four renamed
paths above stop answering — one date for everything this release deprecates —
and by then no build in the field will be issuing one. Two consequences worth knowing: replacing `AUTH_SECRET`
invalidates every outstanding cursor along with every session, so whoever is
mid-list starts again from page one — which is the same thing a sign-out already
does to them; and every replica needs the same `AUTH_SECRET`, which is already
true of everything else.

## Before you upgrade to 0.1.5

Nothing refuses to start that 0.1.4 accepted, and nothing about an existing
configuration has to change. Five things are worth knowing.

**Five migrations run at startup.** One adds the reminders table and one column
on `recurrence`, defaulting to off, so no recurrence you already have starts
emailing you. One adds a one-row table holding the first-run setup code, which
matters only on a deployment that has never been set up. One adds a `theme`
column defaulting to `system`, which is a constant default and therefore
metadata-only — no table rewrite, and every existing account lands on "follow the
machine", which is what it should be. One drops four indexes whose leading column
another unique constraint on the same table already leads with; no query loses a
plan, and the statements are `if exists`, so a database restored from a dump that
never had them upgrades cleanly. The fifth adds two indexes on the expression
payee names are compared by, which is what keeps every transaction write from
scanning your own rows to find the spelling already on file — on a large ledger
that one takes a moment to build while the container starts, before it opens
readiness.

**Emailed reminders need a mail server and the scheduler.** Setting a recurrence
to write when it proposes, or giving a template a reminder, is saved either way,
and starts sending once `SMTP_HOST` and `MAIL_FROM` are configured. Nothing
queues in the meantime: a reminder whose moment passed while there was nowhere
to send it is not sent later. On a split deployment, give the scheduler
container those settings too — it is the process that sends them, and without
them it proposes rows and sends nothing, with no error to see.

**The first-run setup code now works on more than one replica.** It used to be
generated per process and held in memory, so on a web tier running two or more
pods — which the chart does by default — the code printed in the log was rejected
by every other pod, and first-run setup failed about half the time. It is stored
now, so every replica agrees on it. This affects only a deployment whose owner
account has not been created yet; an existing one has nothing to do. An
operator-chosen `SETUP_TOKEN` still never touches the database and still takes
precedence.

**Dark mode arrives set to follow the machine.** Nobody has to do anything: an
existing account keeps looking exactly as it did on a light machine, and starts
dark on a dark one. The setting lives on the account rather than in the browser,
so it follows somebody to another device, and there is a third state — Light and
Dark, which stay put, and Follow my system, which is the default and changes when
the machine does.

Three things change in the light theme as a consequence, all of them repairs. Six
grays carrying real text were below the contrast a person needs to read them —
the input placeholder was the worst at 2.65:1 — and they now sit on one three-step
ramp that clears it. The border on an input was 1.39:1 against the field it edges,
which is not a boundary — and an input here is white on a white card, so that
border is the only thing telling you where the field is; a field's edge now holds
the 3:1 that makes it visible, and a focused field is darker again rather than
only greener.
And the focus ring was semi-transparent, so how well it showed depended on
whatever happened to be behind it; it is opaque now and the same everywhere.
Inputs, captions and the focus ring therefore look more defined than they did.

**The duplicate check on Staged transactions got looser, and only as advice.** It
now anchors on the amount with three days of latitude on the date rather than
demanding the same day and the same payee, so an import will flag rows it would
have let past before. What refuses a commit is unchanged. Nothing already in the
queue is re-examined until it is listed again.

## Before you upgrade to 0.1.4

0.1.4 refuses to start on three configurations 0.1.3 accepted. Each refusal is
deliberate: all three were ways a deployment could look fine while running with
protections silently off. Check these before you swap the image, because the
container will not start and will not tell you until it has.

| If your configuration has                                                            | 0.1.4 does                                                                                      | What to do                                                                                                            |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `AUTH_SECRET` still set to the placeholder `.env.example` shipped                    | Refuses to start, naming the variable                                                           | Generate one: `openssl rand -base64 32`                                                                               |
| `NODE_ENV` set to anything but `production`, `development` or `test`, empty included | Refuses to start                                                                                | Set `NODE_ENV=production`. The images already do.                                                                     |
| `NODE_ENV` unset                                                                     | Reads as `development`, so the setup code, sign-in rate limiting and secure cookies are all off | Set `NODE_ENV=production`. Unset is the one value that does not announce itself, which is what the row below catches. |
| `NODE_ENV` not `production` while `APP_BASE_URL` names anything but localhost        | Refuses to start                                                                                | Set `NODE_ENV=production`, and give `APP_BASE_URL` the HTTPS origin your proxy terminates                             |

**Replacing `AUTH_SECRET` signs everybody out** and disconnects every MCP
client, because sessions are signed with it. Everyone signs in again with the
password they already have, and each connected agent has to be authorized once
more from Settings. Plan the upgrade for a moment when that is acceptable.

Two other things change without stopping the server:

- `CSV_MAX_ROWS` above 10,000 is silently reduced to 10,000, which is now also
  the most rows one mass edit, commit or delete covers. If you had it higher,
  large imports now arrive in more than one file.
- MCP access tokens issued by 0.1.3 stop working. Clients holding a refresh
  token get a new one on their next call without anybody doing anything; a
  client that cannot refresh has to be authorized again.

The first start after the upgrade re-closes any account you archived while it
held a transaction dated in the future, and says so in the log. It writes
nothing for an account that is already correct, and running it again writes
nothing at all.

## How to upgrade

1. Read the [changelog](../CHANGELOG.md) for the version you are moving to, and
   check whether it asks anything new of PostgreSQL or your configuration.
2. Back the database up, and confirm the backup is good:

   ```sh
   pg_dump --format=custom \
     --file=simple-balance-before-upgrade.dump \
     "$DATABASE_URL"
   ```

   Let PostgreSQL handle the password through `~/.pgpass` or the environment
   rather than typing it into a shell that remembers it.

3. Pull the image by its version tag, not `latest`, so you know what you are
   getting.
4. Stop and remove the application container. Leave PostgreSQL running.
5. Start the new image with the same settings you had before, after checking
   the section above for anything that release refuses.
6. Watch the log, and wait for `curl -f http://127.0.0.1:3000/health/ready`.
7. Keep the backup until you have used the app enough to trust it.

The new process applies every pending migration before it opens readiness,
holding a PostgreSQL advisory lock so two containers starting at once cannot
race. Any data reshaping a release needs travels inside its migrations. You
never run a migration command, copy rows, or retype anything.

## Rolling back

Do not run two versions with different schema expectations against one database.
A migration can leave the schema unreadable to the older image, so rolling back
means stopping the app and restoring the backup you took in step 2, unless the
release you moved to says otherwise.

This is the reason step 2 is not optional.

### Rolling back from 0.2.3

**Put the 0.2.2 image back. There is nothing to restore**, on `single` or on
`ha`, with the ledger distributed or not. 0.2.2 runs on this release's schema,
and this release keeps 0.2.2's own OAuth tables up to date, so agents connected
under either stay connected. A program using `/api/v1` stops working, because
0.2.2 takes no token there.

What is new stays in the database, and 0.2.2 shows none of it: tags, links,
saved filters, reconciliations, a loan's rate and payment, the day a month
starts on and changes an agent proposed. Rows from a bank file stay as they are.
A transfer made of two records stays one, and 0.2.2 cannot take it apart or tell
that the statement its second half came from has been imported.

What it does to an entry that uses something new is the list under **Wait for the
last 0.2.2 server to stop**, in the notes for 0.2.3, and its cash flow report is
wrong for some of them. If you go back and mean to
upgrade again, do not commit a balance adjustment from Staged there, or edit a
split with a part in an account, until you have.

### Rolling back from 0.2.0

Three of this release's changes decide how far back you can go, and they are
different for each profile. The short version: **on `single`, and on `ha` while
its database is one you brought, a rollback is the ordinary restore above; on an
`ha` whose ledger is distributed it is not a rollback at all.**

**`single`, and `ha` with `database: external`.** `0022` is additive — five
tables the older image does not read — and `0024` adds one column the older
image never names: its inserts leave `ledger_account.active` to the default and
nothing it reads mentions it. So 0.1.6 runs against a 0.2.0 schema unchanged.
`0023` did nothing where there is no Citus extension, which is every
single-node PostgreSQL. You can put the older image back without restoring
anything, and the five billing tables and the new column sit unread until you
upgrade again.

Two things to undo separately on `single`. The compose recipe's PostgreSQL
version, if you moved it: a 16-series container cannot read an 18-series data
directory either, so going back there is a dump and a restore in the other
direction. And, if you moved from a database you brought onto the profile's own
database node, the older image is fine but the data is now on the new machine —
rolling the image back does not move it back, and pointing 0.1.6 at the old
database gives you the ledger as it was when you copied it.

**An `ha` deployment whose ledger is distributed cannot be rolled back to 0.1.6
by putting the old image back**, and this is the one worth knowing before you
distribute anything. That is `database.enabled` in either of its two shapes:
one node per service and highly available run the same Citus schema, so this
applies to both equally — the small shape is not a lesser case. `0023` widens
fourteen primary keys to carry the owner, and PostgreSQL then refuses a
`GROUP BY` that names only part of a key while the select list reads other
columns — which is what 0.1.6's balances, register, dashboard, category-group
and import-batch queries all do. They were corrected in this release precisely
so the widened key would be safe, and the older image does not have those
corrections. It will start, pass its health check, and fail those five reads.

So rolling back a distributed deployment means restoring a dump taken before the
cluster into a single PostgreSQL and running 0.1.6 against that. **Take that dump
before you distribute**, not after: once the keys are widened, every dump you
take carries the widened schema.

**Moving between the two `ha` shapes is not a rollback and needs none of this.**
`-f values-node-per-service.yaml` and `-f values-ha.yaml` are the same chart,
the same images and the same schema at different replica counts, so going either
way is a `helm upgrade` and a rollout. Going down, from the redundant shape to
the small one, does shed standbys and a worker group, so let a rebalance finish
first — `docs/citus-runbook.md` has it.

**The `aws` program's proxy protocol is outside the schema.** A `pulumi up` from
the previous checkout turns it off at both ends again, and the frontend's trust
back to the chart's `127.0.0.1`, with the same seconds-to-a-minute interruption
the upgrade had, and the shared sign-in allowance returns with it.

**Stripe is outside all of this.** A subscription that exists at Stripe goes on
existing after a rollback, and 0.1.6 has no code that knows about it — nobody is
charged differently, and nothing is lost, but the deployment stops reflecting
what Stripe thinks. If the rollback is permanent, cancel the subscriptions at
Stripe rather than leaving them to renew against a product that no longer reads
them.

## Cutting a release

`docs/acceptance.md` is the list of what this release claims and what closes
each claim, with a second table of what is outstanding. Read that before the
steps below: three of its open rows are gates that no amount of work in this
repository closes.

1. `npm run set-version 0.2.0`, which sets the version in the twenty files
   where it has to agree: the three manifests and their three lockfiles, all
   four Dockerfiles' default build argument, the chart's `appVersion` and its
   own `version`, the constant the MCP server reports, the product backlog, the
   release the three product-kit files in `docs/product/` say they describe,
   and the pinned image tags in the split compose file, the `single` profile's
   `compose.yml`, the Pulumi README and the single-machine Pulumi programs.
   Twenty rather than the twenty-two of the branch's earlier state: the `vps`
   profile's `compose.app.yml` and `compose.frontend.yml` went with the
   profile, and `deploy/compose/single/compose.postgres.yml` does not replace
   them — it runs `postgres:18`, which carries no tag of ours to rewrite.
   `tests/version.test.ts` checks every one of
   those against `package.json`, asserts the script names each, and runs the
   script over a scratch copy of the files to prove it rewrites them, so a
   location the script forgets fails the suite rather than shipping.
2. Give this release's upgrade note its number, and open the next one, in the
   same commit. `set-version` does not touch this file, and the moment it has
   run the suite asks for two headings the provisional one cannot supply.
   Rename the provisional heading at the top of this file — spelled as the
   next patch of the previous version, as `## Before you upgrade to 0.1.7` was
   on the way to 0.2.0 — to this release's number — a prerelease such as `0.2.0-rc.1`
   takes the release's number too, because it upgrades on to the same schema —
   and delete its paragraph saying the number is provisional. Then add
   `## Before you upgrade to 0.2.1` above it, with one paragraph saying nothing
   has landed for it yet: the shape the 0.1.6 cut gave 0.1.7 in `035da59`.

   Skip the renaming when the previous version was a prerelease of this one —
   0.2.0 after 0.2.0-rc.1. That cut already gave the note this release's number
   and opened the next patch's, so renaming the first heading here would turn
   the empty 0.2.1 placeholder into a second `## Before you upgrade to 0.2.0`,
   and `tests/version.test.ts`, which reads the first, would pass on the empty
   copy. Check only that what landed since the prerelease is written under this
   release's heading, then run that test.

   The note itself should already be written: what runs automatically, what an
   operator has to do by hand, what changed under them, and what to check
   afterward. Write it as the work lands rather than here — the suite asks for
   the _next_ version's note as well as this one's, so a release whose note was
   left to the last minute has already been failing. Write it even when the
   answer is that nothing changed, because a missing heading and an unwritten
   note look the same from the outside.
3. Confirm the product kit describes the tree being cut. `set-version` stamps
   the kit's `appVersion` rather than rebuilding it, which is honest only
   because `release-prep` phase 4a rebuilt the kit on this same tree, and a cut
   changes nothing a screen shows. The script cannot tell whether 4a ran, so
   compare the capture with the last change to the browser app, and run the
   `product-kit` skill first if a screen changed after it:

   ```sh
   grep -m1 capturedAt docs/product/screenshots.json
   git log -1 --format='%cs %h %s' -- src/client
   npx vitest run tests/product-kit.test.ts tests/product-facts.test.ts tests/version.test.ts
   ```

4. Date the `## Unreleased` heading in `CHANGELOG.md`, since nothing does that
   for you and the upgrade notes above send people there to read it.
5. Add that release's migrations to the frozen list in `AGENTS.md`, and record
   each one's SHA-256 and journal `when` in
   `tests/support/frozen-migrations.json`. Once an image has run one against
   somebody's data it can never be edited again; the list says so and the
   hashes are what notice when a body changes anyway.
6. `npm run verify`, then commit and push on the default branch. The publish
   runs the same suite first, so a failure here is one the release would have
   met anyway. Then `node scripts/sync-learn.mjs --published`, which must exit
   0: the money guides the MCP server carries have to have been written from
   smpl.money rather than from a local build of the site, because the publish
   refuses to build an image otherwise, and a release found wanting only then
   is a published release with no images. `product-kit` §6 says how to rewrite
   them.
7. Cut a release on GitHub against tag `v0.2.0`, from the UI or with
   `gh release create v0.2.0`.

Publishing keys off the release itself, not off the tag push, so it runs once
whether the tag existed beforehand or GitHub creates it. The workflow runs the
full verification suite first, refuses to publish if the tag and the manifest
disagree or if the money guides came from a local site build, and then pushes a multi-architecture image to GHCR tagged with the
version. `latest` moves to it unless the release is marked as a prerelease or
the version carries a suffix, in which case only the version tag is published.

If a publish fails for a reason that has nothing to do with the code, run the
release workflow by hand from the Actions tab and give it the tag; it publishes
the same version tag without needing a new release. It leaves `latest` alone
unless you check the box asking for it, because a run started by hand cannot see
whether the release was marked as a prerelease and should not guess.

## The schema contract

Once a migration ships in a release it is frozen, starting with the ones in
0.1.0. A released migration has run against somebody's data by then, and editing
it would leave their schema and its recorded history disagreeing.

Every schema change is therefore a new migration, and each one:

- is a new forward-only migration, checked into version control;
- preserves every ledger, authentication, provenance, idempotency, and audit
  row;
- fills in any new required column for existing rows deterministically;
- runs inside a transaction wherever PostgreSQL allows one, and states plainly
  what it does when it cannot;
- survives being interrupted and restarted, and fails readiness rather than
  leaving the schema half-changed;
- ships with an integration test that starts from the previous release's schema
  with real data in it, runs the migrations, and checks both the shape and the
  contents afterward.

Migrations run inside the application rather than as a separate step because
that is what makes an upgrade one action. Swap the image, start it, and the
database catches up on its own.

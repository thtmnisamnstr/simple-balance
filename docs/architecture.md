# Architecture

One Node process, one image, one PostgreSQL database. The browser, any MCP
client, and the scheduler inside the process all call the same ledger code, so
an agent's action and a scheduled one go through the same scoping, validation,
and audit trail as a click.

```mermaid
flowchart LR
  Browser["React browser app"] --> API["Hono /api/v1"]
  Agent["MCP client"] --> OAuth["Better Auth OAuth + PKCE"]
  OAuth --> MCP["Streamable HTTP /mcp"]
  API --> Services["Ledger services"]
  MCP --> Services
  Scheduler["Scheduler: proposals and reminders"] --> Services
  Services --> DB[("PostgreSQL 15+")]
  Auth["Local or Google sign-in"] --> OAuth
  OAuth --> DB
```

Three callers, then, and the third is the one worth knowing about: it acts
without anybody asking. What it writes is a proposal into Staged transactions
rather than a posting, and what it sends is mail about work waiting to be done.
The [scheduler](#the-scheduler) section says how that stays true.

`/api/v1` versions the HTTP contract, not the product. It changes when the
contract breaks, which is not the same as when the app does.

## Where things live

| Path | What is in it |
| --- | --- |
| `src/shared` | Zod contracts, money and date primitives, CSV normalization, and the Simple Balance file's format. Imported by both sides. |
| `src/server/services` | The ledger itself: tenancy, concurrency, idempotency, postings, summaries, staging, import/export, audit. |
| `src/server/api.ts` | HTTP transport. Resolves the user from Better Auth and calls services. |
| `src/server/mcp.ts` | MCP transport. Exposes tools and filters them by OAuth scope. |
| `src/server/stream.ts` | The other way the HTTP transport may answer: progress frames on the response doing the work, for the two writes long enough to need one. It frames and paces; the service decides what is in a frame. |
| `src/server/recurrence-scheduler.ts` | The loop, and the only thing that goes on acting unasked. One tick sweeps for recurrences that have come due, and for reminders and proposal notices that are owed. Replicas divide both sweeps by claiming rows, so there is no leader. The housekeeping rides the same tick: old idempotency records, entries a 0.2.2 server posted in the wrong place, and subscriptions Stripe stopped telling us about. |
| `src/server/scheduler.ts` | That loop as an entrypoint of its own, for a deployment that has split the single container up. It serves nothing but its own health checks. |
| `src/server/mail.ts` | The one place mail is sent from, and the one place that decides whether this deployment can send any. |
| `src/server/metrics.ts` | Every number the process publishes about itself, in one `prom-client` registry, and the rules that keep a label from naming anybody. `/metrics` serves it, and nothing else in the process knows a backend exists. |
| `src/server/db` | Drizzle schema, migration runner, connection pool. |
| `src/server/learn` | The money guides smpl.money publishes, as `learn-pack.json`, the site's words copied in by `scripts/sync-learn.mjs` and never edited here, and the map from each guide's Simple Balance steps to the tools that do them, which is this repository's. Imported as JSON, so it reaches the image inside `dist` and is read from memory; nothing in it touches the database. |
| `src/client` | The browser app. Renders what the server computed. |
| `drizzle` | Generated SQL migrations and their snapshots. |
| `tests` | Unit tests; `tests/integration` needs a real PostgreSQL; `tests/browser` drives Chromium against the real API and needs its own database. |
| `scripts` | Release helper, development database bootstrap, the money-guide sync, the Ralph loop. |

Both transports are adapters, and the scheduler is a third caller of the same
services. Anything that decides something belongs in a service, so the browser,
an agent and a scheduled write cannot drift apart. `tests/mcp-parity.test.ts`
holds the two transports to it route by route, and checks they reach the same
service rather than merely having a tool of the right name.

## What the ledger guarantees

Money is a decimal string at every JSON and MCP boundary, and `numeric(44,18)`
in PostgreSQL. No binary floating point goes anywhere near a balance.

The books are double-entry. Every transaction settles to zero in each currency it
touches, and that is checked before anything is written. A deposit credits the
destination and debits income. A withdrawal debits the source and credits
expense. A same-currency transfer moves between the two accounts. A conversion
settles through the exchange account, so each currency balances on its own
rather than netting across the pair. An opening balance credits the account and
debits equity, which is how where an account started ends up inside the books
instead of beside them.

Archiving an account is the closing entry to that opening one: whatever the
account still holds is posted out to the same equity account and the account
ends at zero. It stays at zero: correcting or deleting a transaction that ran
through a closed account re-closes it, so an ordinary correction cannot leave
money stranded somewhere no total counts. That is what lets a total leave archived accounts out without
going wrong, and restoring the account posts the balance back. The close is bucketed
by date: everything dated on or before the archive day collapses onto that day,
and each later posting gets its own mirroring pair, so the account reads zero as
of every date from the archive onward rather than only ever-after. One entry
cannot say that, and an account holding a future-dated transaction would sit
there holding money no total counted. A balance as of a day before the archive is
untouched, because the money was genuinely there then.

Those counter-accounts belong to the server, one per kind and currency. They
never appear in a list or a picker, and no transaction can name one, as a side or
as part of a split.

Postings are append-only. Correcting an entry works out the difference per
account, currency, and date, then appends only that, so changing an amount costs
one adjusting row per side. An edit that changes nothing about the movement
writes nothing at all. Deleting posts the reversal and restoring posts it back,
which is why no balance or report has to remember to filter deleted rows: a
voided entry already nets to zero.

Each posting carries its own date. Balances, cash flow, and spending by category
therefore read one table, and a balance as of a date is an indexed range rather
than a scan of the ledger. Labels are the exception. Which category an entry was
filed under is read from the transaction, or from the leg the posting belongs
to, which is why recategorizing updates past reports rather than only future
ones.

A split transaction is that counter-account side cut into legs. Each leg is a
row holding one category and one amount, and each leg's share is posted under
its own leg id, so a hundred-dollar receipt split three ways is three postings
adding to a hundred rather than one posting counted three times. Because the
legs are those postings, "the legs add up to the total" is the zero-sum check
that was already running: there is no way to write a split that satisfies one
and not the other, and no balance query changes a line. Relabeling a leg is a
single update that writes no postings at all, since the leg's identity does not
change when its label does. A leg is zeroed rather than deleted, because the
postings naming it are append-only; it falls out of every report through the
same "sums to nothing" filters that void a deleted entry. A transfer names an
account on both sides, so it has no counter-account side to partition and is
never split.

A leg may name one of the person's own accounts instead of a category, and then
its share is posted to that account rather than to income or expense. That is how
one loan payment is interest in a category and principal on the loan, and it
still settles to zero by the same check. Such an entry touches more than two
accounts, so nothing may infer from its columns which accounts it is about: what
it did to an account is the sum of its postings there, and its income and
spending belong to the account the entry is on, whose posting names no leg. The
leg's amount is signed only then, because a pension taken out of pay runs
against the deposit it is part of.

A server of the last release may still be running while a deployment changes
over, and 0.2.2 has never heard of a leg in an account or of a balance
adjustment. An entry of either kind that it edits or restores says what it said
and is posted to income or expense. So the API looks for those as it starts and
the scheduler on every tick, across every ledger at once, and appends what each
lacks, in a transaction of its own under the locks any write to that entry
takes. An entry that is right is never written to, and one put right has a line
in its history saying so. Two it cannot put right, because the entry no longer
says where its money went: one 0.2.2 moved onto the account a part of it is in,
and one it moved to an account in another currency. Those are logged once an hour,
and an export of the ledger refuses and names them, until somebody edits them.

Balances come from postings and nothing else. No query reads a running total off
an account row.

The dashboard stops at today. An open-ended range used to mean the end of time,
so an entry dated next month counted toward a figure the page called "as of
today" while the cash flow beside it counted the same entry as money that had
moved. The summary reports the day it actually used, and its balance, cash flow,
and category figures all cover the same accounts and the same days: leave
archived accounts out and their activity goes out with them, ask for them and
both come back. A closed account comes back holding zero, because that is what
it holds: its balance left for equity when it was archived, and only the
activity that ran through it returns to the flow figures.

Currencies stay put. An account's currency is fixed once it is in use, and a
posting's currency is tied to its account's by foreign key. Cross-currency
transfers keep the sent and received amounts separately; the implied rate is
metadata, not a rate applied anywhere else.

Bulk changes check everything first and then write, up to 500 rows to a
transaction, so nobody's large edit holds the database everybody shares. A
request that stops part-way says how far it got, and sending it again finishes
it without writing anything twice. Explicit selections carry
row versions. All-matching selections carry a server-issued count and a
fingerprint of the filtered `id:version` set, so a concurrent change makes the
request stale rather than quietly changing what it covers. One request covers at
most 10,000 rows, and the HTTP body limit is sized from that cap. Account changes
preserve native currency, and a transfer cannot be collapsed into a deposit or a
withdrawal in bulk.

Staged rows never touch balances. Committing validates every row first, and
writes them the same way. A staged mass edit uses the same
two selection shapes, resolved through the same filter predicates the queue
listing uses, so a selection can only ever cover rows that were on screen. It
writes drafts rather than postings, and revalidates each row it writes, so the
queue's verdict on a row is current the moment the edit lands. A row it cannot
give exactly one account to, a transfer or a row with no type yet, or one that
would change currency or become a refund, is refused
rather than skipped: skipping would report a number of rows changed that does
not match the selection.

A template is a saved starting point for the transaction form, not a record of
anything: it posts nothing and never touches a balance. The account and category
it names live inside its JSON with no foreign key, deliberately, because a key
would cascade and cleaning up an old account would take the saved template with
it. What it holds instead is an id resolved when the template is used and
dropped, with a note, when it no longer resolves. Ownership of those ids is
checked when the template is written rather than when it is read.

A transaction records which template it was started from. That is provenance
rather than current state, so it carries no foreign key: deleting a template is
allowed and leaves the transactions made from it untouched, which a restricting
key would forbid and a cascading one would turn into data loss. The count of
committed entries reads the column; the count of staged ones reads the draft
JSON, the same way category counts do, so a row carries its template through
every edit without a second write path.

Templates have their own screen, and a mass edit there names every row outright
with the version it was read at. It carries no fingerprinted filter selection,
because a person can hold two hundred templates and the browser has all of them:
the filtered contract exists for rows the client has never loaded, which cannot
happen here. A patch key left out leaves that field alone, a value sets it, and
`null` clears it back to blank so the form asks for it on use; an empty string is
refused rather than read as a clear. Changing a template's type drops whichever
account side the new type cannot hold, and only when the patch names a type at
all; setting a side the type cannot hold is refused outright, because nothing
asked for the first and something did ask for the second.

Every transaction has a payee. It is canonical text on the transaction rather
than a table of its own, and the payee list is a projection of committed and
staged text. Merging rewrites every reference at once, bumps versions, and
writes audit events.

A category is a real row, so its list is cheap and its usage counts are not.
They are read from `ledger_transaction` and `staged_transaction` rather than
from postings, which is allowed because a row count is not a monetary figure;
money still comes only from postings. The counts are served from their own
endpoint rather than added to the category list, because most callers of that
list are pickers rendering a dropdown and would be paying for two aggregates to
do it. Both are aggregated before they are joined: counting across the join
reports one for a category nothing references, and the two sides multiplied
together when both match.

Lists order by any column they show, in either direction. Order is presentation
rather than scope, so it stays out of the fingerprinted bulk selection. A cursor
records the ordering and the filters it was issued for and is refused if either
changes; orderings a keyset cannot resume page by number instead.

An entry that only makes a balance right posts its other half to a third
counter-account beside income and expense, so it is in neither total and has a
row of its own wherever counter-accounts are listed. Which entries those are is a
marker on the transaction, and a category on the entry outweighs it.

A reconciliation sits beside the ledger. It holds a statement's date and balance
and which entries were ticked, and no figure the books produce reads any of it.
Its difference is worked out from the postings each time it is read rather than
stored, so nothing has to notice that an entry behind it has changed: the
difference is no longer zero, and that is the notice. What each ticked entry came
to when it was finished is written down for one purpose, to name what is
different now. A tick is per account, because a transfer is on two statements.

Budgeting sits over the ledger and never inside it. A budget is a comparison
against the postings, not an entry among them: nothing in a budget writes a
posting, deleting every budget leaves the books exactly as they were, and a
carried-forward balance is folded at read time rather than stored, which is
what lets a back-dated correction change every period after it. Which bill a
repeating fund is saving for is worked out the same way, on read, from its first
date and what was spent since. Moving an amount between two budgets writes one
amount for each side in one transaction, and the audit entry that names both is
the only record that it was a move. Where a period starts and ends is answered
by `src/shared/periods.ts` alone, for the report, the year, the suggestions, the
forecast and the ranges a page offers. Somebody can choose the day their months
start on. The `month_start` table holds each day they chose and the first month
it counts from, so a change leaves every finished month as it was, and what a
budget stores is still the first day of a calendar month, a name that says which
period and not when it starts. A forecast is
a projection and never a balance. Money dated in the future has not moved, so
no figure the forecast produces may reach a balance, a report total or the
trial balance; only the two transports may import it, and it writes nothing.
`tests/forecast-boundary.test.ts` holds all three properties. When a loan ends is
the same kind of figure, worked out from its balance, its rate and its payment
(`src/shared/loans.ts`), and the same test holds it to the same three.

## Tenancy

Browser requests carry a same-origin secure session cookie. MCP requests carry a
scoped OAuth access token, and so does a program calling `/api/v1`. All resolve to an internal `Actor`, and every service
query is scoped by `actor.userId`. An id belonging to someone else comes back as
not found, not as forbidden.

No public input ever names a user. One deployment may hold many people; each
sees only their own accounts, transactions, categories, payees, totals, and
audit history. The counter-accounts the ledger keeps for income, expenses,
exchange, and opening balances belong to a user too, so one person's spending
can never land in another's income statement.

Deleting an account removes the row in `auth_user`, and every table holding
somebody's data references it with `on delete cascade`, so the ledger goes with
it in one statement. That is deliberately the whole mechanism: a hand-kept list
of tables to empty is a list somebody forgets to add to, and what it forgets is
data left behind after a person asked for it to be gone. A table added later
with a `user_id` and no cascade does not leave data quietly, it makes the
deletion fail, which is the safe way for that mistake to surface. The one thing
no cascade reaches is `auth_verification`, which has no user column; a pending
password reset holds the user id in its value and is removed explicitly.

Deleting is reachable only with a session cookie. A token reaches the routes
`src/server/http-scopes.ts` gives a scope to and no others, and deleting is not
one of them, so no agent and no program can delete the person whose ledger it
was lent a corner of.

`ALLOWED_EMAILS` is consulted when an account is created and at no other time.
It is optional, so making it a condition of signing in would shut everyone out
of a deployment that never set one.

## Migrations

They run at process startup under PostgreSQL advisory lock `724202607`, so two
containers starting together cannot race. Readiness stays closed until
configuration, the connection, and the migrations have all succeeded.

Migrations are forward-only, and a migration is frozen once it ships in a
release: by then it has run against somebody's data, and rewriting it would put
their schema and its recorded history out of step. Every schema change after
that is a new migration. See [upgrades](upgrades.md).

## The scheduler

One thing in this system acts without anybody asking it to, and it does two
jobs. On a recurrence's due date it puts an ordinary staged row in the review
queue and posts nothing, which is what keeps "every posting was made by somebody
who was there" true with a scheduler in the picture. And it sends the mail that
says work is waiting: a notice when a recurrence has proposed, and a reminder
about a template somebody meant to fill in today.

It lives inside the server process and is on by default, so the single container
this is documented as needs nothing extra. `RECURRENCE_SCHEDULER=false` switches
it off, which is how a Kubernetes deployment hands the job to a container of its
own — one that needs the mail settings as well, since it is the process that
sends.

The two jobs share one tick, and deliberately: a second loop would be a second
thing to configure, a second thing to notice had stopped, and a second sweep of
the same tables. Proposals go first, so a notice about what a tick proposed is
sent in the same tick that proposed it.

Two independent things keep the same occurrence from being proposed twice. Every
replica sweeps the same due list and claims each recurrence with `for update
skip locked`, so they divide the work by racing for rows rather than by electing
one of themselves to do all of it: a row another replica holds is skipped, not
queued behind, because the holder is doing exactly the work the skipper would
have. There is no leader and no lease. A replica killed mid-row ends its
transaction, PostgreSQL drops the row lock with it, and the next sweep finds the
row unclaimed. Underneath that, a partial unique index on
`(user_id, recurrence_id, occurrence_date)` means a second insert of the same
occurrence raises rather than lands, taking the watermark advance down with it,
since both are in one transaction.

Catch-up is a watermark comparison rather than a query: every occurrence strictly
after `max(last_occurrence_date, proposes_from - 1 day)` and no later than today
where that person lives, in bounded batches. `proposes_from` is fixed at creation
and never rewritten, so catch-up can only ever mean downtime and never history.

The one query in the product that does not lead with a tenant is the sweep that
finds what is due, because the scheduler has to find the work before it can know
whose it is. It reads two columns and a timezone; everything below it runs
through an `Actor` built from the user id the row carried.

Being the one loop that serves everybody makes a failure there everybody's
failure, so a recurrence that throws is counted, logged, and stepped over. It
has to be: the sweep runs most overdue first, so a row that fails every time is
first every time, and stopping on it would take every other account's schedule
down with it for good. Its own transaction has already rolled back, watermark
included, so nothing is half done. What is left is a recurrence sitting past due
with nothing proposed, which is what the Recurring page reports.

### Mail on the same tick

A reminder is due when its own date has arrived and the wall clock where that
person lives has passed the time they asked for. Both halves matter: the date
alone would send at whatever hour the tick happened to run, and the clock alone
would send every tick for the rest of the day. The same watermark discipline
applies as to a recurrence — `last_notified_date` records what has gone,
`next_notification_date` what is owed, a null next means nothing is — and the
same `for update skip locked` claim divides the work between replicas.

Mail is sent after the transaction that earned it has committed, never inside
it. A message about rows that were then rolled back is worse than no message: it
names a queue with nothing in it. So a proposal hands what it wrote to the tick
through a callback, and the tick sends once the write is durable. The cost of
that ordering is the one thing it cannot promise: a process killed between the
commit and the send loses that message, and the watermark has moved, so it is
not sent later. A missed notice about work sitting in a queue is recoverable by
opening the queue; a notice about work that was never written is not.

Nothing queues, either. A deployment with no mail server stores every reminder
setting and sends none, and the sweep leaves early rather than claiming rows it
cannot deliver — claiming them would advance watermarks past dates nobody was
ever told about. A backlog collapses to one message per rule rather than one per
missed occurrence, so a week of downtime brings one reminder instead of seven.

## Metrics, and why the process does not speak OTLP

The process counts with `prom-client` and serves what it counted as Prometheus'
text format at `/metrics`, and that is the whole of its part. Getting the
numbers to a backend is the job of an OpenTelemetry Collector that runs beside
it, off unless a deployment asks: the collector scrapes the text, turns it into
OTLP or remote write, and holds the backend's credential. So the boundary is
the text format, and a deployment can change backends, or have none, without
the application noticing.

The obvious next step is to put the OpenTelemetry SDK in the process and push
OTLP from there, since that is what the backend wants. **Decided against in
October 2026, for the release after 0.2.1: the owner judged it too heavy for
what it adds**, and the shape above is why it adds so little. The collector
already delivers OTLP, so the SDK would buy the same series at a higher price:
a metrics pipeline — readers, an export queue, its own network calls and
retries — running inside the process that serves the ledger, where a labeled
increment today is a hash and an add of about 130 nanoseconds
(`src/server/metrics.ts`, its opening docblock, measured). It would also put
the backend's credential in every API and scheduler process, which the chart
goes out of its way not to do — the collector reads its headers from a Secret
the application's pods never see. And it would trade a format any scraper can
read with no backend at all for one that needs a receiver. The case for
revisiting is a signal the text format cannot carry, which is to say traces,
and nothing in this product asks for them yet.

## MCP tokens

Access tokens are audience-bound RS256 JWTs. The signing key pair lives in
`auth_mcp_signing_key`; the JWKS endpoint publishes only the public half. A valid
JWT still has to resolve to a live Better Auth access-token row, so revoking
consent takes effect immediately rather than when the token happens to expire.

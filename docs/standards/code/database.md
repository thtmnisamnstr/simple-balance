# Database

Drizzle, PostgreSQL, and the traps this schema has actually hit.

PostgreSQL is the only supported database — `AGENTS.md`: "PostgreSQL is the only
persistent dependency. Do not add Redis, SQLite, an object store, sidecar, or
writable-volume requirement." There is no abstraction layer over it and there
should not be one: the reports lean on `date_trunc`, `generate_series` and
`numeric`, and pretending otherwise would cost more than it bought.

One vendor, two shapes. The `single` and `vps` profiles run one PostgreSQL; the
Helm chart runs PostgreSQL with Citus, and `drizzle/0023_citus_distribution.sql`
makes the two schemas differ on purpose — composite primary keys, fourteen
tables replicated whole, one foreign key that cannot be `SET NULL`.
`src/server/db/schema.ts` is the single-node schema and is the one a reader
opens, so "the primary key" below means the narrow one unless it says otherwise.
1.6 is where the difference lives.

## 1. Migrations

### 1.1 A shipped migration is frozen

**Binding.** `AGENTS.md`: "Every migration that has shipped is frozen:"
Twenty-eight migrations, `0000_initial.sql` through
`0027_oauth_client_first_authorized.sql`. Frozen is about shipping, not about
existing: every one of them went out in a released version and may never change —
the budget set, `0013` through `0021`, in 0.1.6, the plans, billing and
distribution set, `0022` through `0025`, in 0.2.0, and `0026` and `0027` in
0.2.2. `0028_oauth_provider_tables.sql`, `0029_statement_import_kind.sql`,
`0030_change_proposals.sql`, `0031_http_actor_source.sql`,
`0032_transfer_joins.sql`, `0033_suggested_categories.sql`,
`0034_starter_categories_answered.sql`, `0035_agent_access.sql`,
`0036_entry_links.sql`, `0037_tags.sql`, `0038_saved_filters.sql`,
`0039_reconciliation.sql`, `0040_repeating_funds.sql`,
`0041_split_parts_in_accounts.sql` and `0042_month_start.sql` are written and
unreleased, so they are the fifteen files that may still change, under 1.5's
condition; the next schema change after them starts at `0043`. A change to what
has shipped is a new forward-only migration, generated with `npm run db:generate`.

The freeze line moves at every cut and this paragraph has to move with it. It
did not, once: it went on naming `0013` through `0021` as the regenerable set
for a whole release after that set shipped, which reads as an invitation to
regenerate a file that databases in the field have already run. 1.5 is what
that costs and why it is a rule of its own rather than a clause here.

*Checked by:* `tests/migrations.test.ts`, which reads `AGENTS.md` as text and
fails on any `.sql` in `drizzle/` the prose does not name. That is one
direction, and it is the one that went wrong: the prose stopped at 0012 while
the directory held 0013. The other direction is not covered. A file deleted on
its own is caught by the journal and snapshot counts beside it, but a name left
in `AGENTS.md` after its file, its journal entry and its snapshot have all gone
passes, so the frozen list can still outlive what it lists. Neither direction
reads *which* of the names are shipped, which is the half 1.5 answers for.
`tests/frozen-migrations.test.ts` holds what the names alone could not: each
frozen file to the SHA-256 of the bytes that shipped and to its journal `when`,
recorded from the `v0.2.0` tag in `tests/support/frozen-migrations.json`, which
`cut-release` appends to. Editing a frozen file's body passed every test
before it.

### 1.2 A migration has a name, not a number and a slug from a generator

**House.** `0013_budget_plans_and_entries.sql` says what it did. Drizzle's
default names it after a Marvel character. Rename it on generation, and record
it in `AGENTS.md` in the same change.

*Checked by:* nothing that reads a name for what it says. The recording half is
held by 1.1: a freshly generated file that nobody listed fails the moment it
lands in `drizzle/`. `tests/migrations.test.ts` also pins the first five
journal tags to the words they shipped with, and holds every later file to its
own tag, so a rename after the fact fails. What no test does is tell
`0026_payee_merge_audit` from `0026_lucky_moon_knight`: both are strings it has
not seen before, and only review stands between the second one and the
directory. §5 carries this.

### 1.3 Additive by default

**House.** A migration adds tables, columns and indexes. Dropping a column is a
separate decision from the change that stopped using it, and they do not belong
in one migration: the deploy that stops writing a column and the deploy that
drops it should be far enough apart that a rollback is possible in between.

*Checked by:* `tests/migrations.test.ts`, file by file rather than as a rule.
Eighteen of the thirty-nine are asserted to add and never remove — `0005`
through `0011`, and eleven of the additive ones since, `0022`, `0024` through
`0026`, `0028` through `0031`, and `0036` through `0040` — and several go
further: a column added to an existing table carries a constant default, so
PostgreSQL fills it without rewriting a row. `0000` is held separately, to
adding no column to anything and running no `UPDATE`. `0010` is the one that
takes an index away rather than a constraint, and it is held to taking away only
indexes another index already covers. `0023` is not additive at all — it takes
sixty-seven constraints off and puts them back — and is held by its own gates
instead; see 1.6.

What has no mechanism is the rule, as opposed to these instances of it.
§5 carries that: the next migration is asserted by nothing, and a
`drop column` in it would be caught by review or not at all.

### 1.4 A new table names its cascade

**Binding.** `AGENTS.md`: "A table that holds somebody's data references
`auth_user` with `on delete cascade`, because deleting an account is one delete
of that row and nothing enumerates tables."

The reason runs the opposite way from how this section used to state it, and the
inversion was expensive: account deletion does **not** enumerate the tables it
clears. `src/server/services/account-deletion.ts:32` is one delete of the
person's row, and its own docstring says why — "A hand-written list of tables to
empty is a list somebody will forget to add to, and the thing it would forget is
somebody's data left behind after they asked for it to be gone." Under the old
sentence, somebody meeting a failing deletion went looking for a list that does
not exist.

A table added without its cascade makes deletion fail rather than silently
orphan rows, which is the right failure and still a bug.

One table must **not** cascade, and naming it is part of the rule rather than an
aside. `billing_webhook_event` (`src/server/db/schema.ts:2335`) carries no
`user_id` and hangs from nobody: it records which deliveries Stripe has already
been answered for, which is the deployment's fact rather than any person's.
Letting it cascade would drop that record with the account and let a retry
inside Stripe's 72-hour window be handled a second time as new.

*Checked by:* `tests/user-data-cascade.test.ts`, which reads every table the
schema declares and requires each with a `user_id` to reference `auth_user`
with `on delete cascade` — the integration test below only caught a missing
cascade on the thirteen tables its seed writes to — and holds
`billing_webhook_event` to having no `user_id` at all;
`tests/integration/account-deletion.integration.test.ts` for the delete itself;
and `tests/migrations.test.ts` for the exception, which reads
`0022_plans_and_billing.sql` and asserts that exactly four of the five billing
tables take `ON DELETE cascade` and that the fifth takes no constraint at all.
Neither is a check on the next table: the integration test catches a missing
cascade only where its fixture puts a row in the table that is missing one.

### 1.5 An unreleased migration may be regenerated, and the migrator cannot tell you which is which

**Binding**, and mechanized. `AGENTS.md`: "regenerate one only while no database
anywhere has run it, and add a file wherever one has."

1.1 says which files may still change. This says what happens when that
judgement is wrong, and the reason it needs saying is that nothing reports it.
Drizzle's migrator decides what to run by comparing the timestamp recorded for
the last applied migration against each file's folder timestamp (in
pg-core/dialect.js), and never compares the file's hash. So a database that has
already run `0022` records a regenerated `0022` as done, migrates clean, passes
readiness, and then fails at the first read of whatever the regeneration added —
`column "cancel_at" does not exist` — with nothing said at startup.

The obvious alternative is the one that was taken on this branch and undone:
fold the new column into `0022`, which 1.1 permits, because `0022` has not
shipped. Permitted is not free, and it is this branch's own databases that pay.
One did. The browser tier had `0000` through `0024` recorded and
`billing_subscription` without the column. The column is now
`drizzle/0025_subscription_cancel_at.sql`, a file of its own.

So the rule is not "unreleased means safe" but "unrun means safe": regenerate
only while no database anywhere has run the file, and add a file wherever one
has. Those differ precisely on the development databases nobody counts.

*Checked by:* `tests/migrations.test.ts`, "adds cancel_at as its own migration,
not a fold into 0022". It asserts both halves — the column is in `0025`, and it
is not in `0022` — because either one alone passes while the trap is back. What
it holds is this one column in these two files; the next fold will be into some
other unreleased migration, and only 1.1 being true stands in front of it.

### 1.6 A schema change is right on one PostgreSQL and on a cluster, and a table added after `0023` distributes nothing

**Binding.** `AGENTS.md`: "where a profile cannot enforce something in the
schema, the service enforces it everywhere rather than the behavior depending on
where it runs."

Two halves. They fail differently and are checked differently.

**Where the two schemas cannot agree, the service decides.** The worked case is
a category's group. `drizzle/0016_category_groups.sql:26` installs the foreign
key as `on delete set null`, which on a single PostgreSQL clears the column
without anybody writing code. Citus refuses `SET NULL` whenever the distribution
column is part of the constraint — in every spelling, including PostgreSQL 15's
column list — so `drizzle/0023_citus_distribution.sql:277` reinstalls the same
key as `NO ACTION`, under which deleting a group that still holds categories
fails outright rather than orphaning them. The service clears the column itself
(`src/server/services/category-groups.ts:278`), and that statement is what makes
the two schemas behave the same way. It deliberately does not bump the
category's `version`: the foreign key never did, and a cluster refusing an edit
a single node accepts is the same divergence one step along.

The obvious alternative is to let each schema do what it can — the key here, the
service there — and that is the bug rather than an economy. The behavior would
depend on which profile somebody deployed, and the profile that diverges is the
one almost nobody can reproduce.

**A table added after `0023` lands on the coordinator as a plain local table.**
`drizzle/0023_citus_distribution.sql:44` returns early once anything is
distributed. That is correct — `docs/citus-runbook.md` invites an operator to
feed the file to psql by hand, so it has to be safe twice — and it means the
migration will never pick up a table created after it ran. Nothing else picks it
up either: this repository sets no `citus.use_citus_managed_tables`, so the new
table is uncolocated, cannot carry a composite foreign key into a distributed
one, and is perfectly happy on every profile CI can run.

**So the migration that adds a table hands it to Citus itself**, behind the same
two gates: nothing where the extension is absent, and nothing on a database
`0023` never distributed. `drizzle/0028_oauth_provider_tables.sql:130-146` is the
first to need it and the one to copy. It does it while the tables are empty and
before any key names them, because Citus refuses a foreign key from a reference
table to a local one. `docs/citus-runbook.md` names the same tables for an
operator distributing a database by hand, who runs `0023` after `0028` has
already recorded itself.

*Checked by:* `tests/database-guide.test.ts` for the second half, in both
directions — every `pgTable` in `src/server/db/schema.ts` is named by `0023` as
either distributed or replicated, or by a later migration on that test's list,
and none of them names a table the schema has stopped declaring. Proven by mutation: a table added beside `billing_override`
fails the first, a distributed name spelled differently fails both.
`tests/integration/category-group-cluster-fk.integration.test.ts` holds the one
worked case of the first half, and installs the cluster's foreign key on a
scratch database before asserting anything, because on the schema the rest of
the suite runs the key would do the service's work and the test would pass with
the statement deleted.

The first half in general is not mechanizable. "This profile cannot say it, so
the service says it everywhere" is a judgement about where a rule belongs, and
review is what makes it. §5 carries it.

## 2. Columns

### 2.1 Money is `numeric(44, 18)`

**Binding.** `AGENTS.md`. Every amount column, without exception
(`src/server/db/schema.ts:525`).
Drizzle returns `numeric` as a string, which is exactly what the rest of the
codebase wants, so nothing casts.

The scale looks absurd for currency and is not for exchange rates, which is what
`effectiveRate` holds in the same precision.

*Checked by:* `tests/integration/migrations.integration.test.ts`, which asks a
migrated database what `posting.amount` really is rather than reading the
migration text back — `numeric`, precision 44, scale 18. That is the column every
balance is summed from, and the only one it names: a money column added somewhere
else at some other scale would pass.

### 2.2 An enum column is generated from the shared tuple

**Binding.** `pgEnum` takes the same `as const` array the domain and the UI use
(`src/server/db/schema.ts:392`), so there is no second list of the members —
with one exception the next paragraph owns up to.

*Checked by:* `npm run typecheck`, in both directions. A member the schema drops
is refused where a parsed value is inserted, and one the schema adds alone is
refused where a stored row is read back into shared-typed code. A copy that
agrees today is caught as well, because each of these sixteen tuples is named
exactly once outside its import, so writing the members out again leaves the
import unread and `noUnusedLocals` fails — which holds by arithmetic rather
than by design, and would stop holding the day a tuple earns a second use in
the file.

`staged_status` was the exception and no longer is. It was an inline literal
with no shared tuple behind it, written out again in
`src/server/mcp-output-schemas.ts` and `src/client/api.ts`, so the mechanism
above could not fire for it: the inline literal imports nothing for
`noUnusedLocals` to catch, and a member added to the `pgEnum` alone would have
surfaced only when a tool's output validation refused the reply in front of an
agent. It now reads `stagedStatuses` from `src/shared/domain.ts`, like the other
fifteen.

*Also checked by:* `tests/closed-sets.test.ts`, which refuses any `pgEnum` given
an array literal rather than an identifier. That is the half `npm run typecheck`
structurally cannot do — `pgEnum` takes an array, so a fourth value added to the
tuple and not to the enum compiles everywhere and is refused by the database at
run time — and it is what stops a seventeenth enum arriving the way this one did.

`billing_subscription.status` is the one column that deliberately is not an enum
and argues for itself in the schema: the set is Stripe's rather than ours, and a
`pgEnum` would refuse to store what Stripe actually said.

### 2.3 Every user-owned table carries `userId`, and every read of one is scoped by it

**Binding.** `AGENTS.md`: "Never accept a public `userId`. Derive it from the
authenticated `Actor`, and scope every finance read/write by that ID." The one
rule in this file whose violation is a security incident rather than a bug.

"Every query filters on it" is how this read, and there is now exactly one
correct unscoped read, so the absolute sentence had to go. A rule that admits no
exception on this subject has two futures and both are bad: somebody edits it
into something that cannot hold, or the next unscoped read gets waved through by
analogy to the one already there.

The exception is the webhook path, which has no actor at all. Stripe names a
customer; `src/server/services/billing.ts:494` reads `billing_customer` by
`stripe_customer_id` alone to find out whose it is. There is nothing to scope it
by, because this read is *how* the user is derived. It is safe for one reason,
and the reason is what a second unscoped read would have to supply too:
`src/server/db/schema.ts:2146` makes `stripe_customer_id` unique across the
table, and the value is issued by Stripe rather than typed by anybody, so the
row it returns is the only row it could return. A read keyed on something a
person can choose has no such argument, and everything downstream of this one is
scoped again by the id it produced.

*Checked by:* `tests/integration/tenant-isolation.integration.test.ts`.

## 3. Queries

### 3.1 A grid query lives in one place

**House.** Budgets and reports both bucket money by period, and they do it with
one shared query builder in `src/server/services/report-sql.ts` rather than two
that agree today. `periodBuckets` beside it is what puts a date in a period, so
"what is a month" has one answer: the calendar's, which PostgreSQL works out for
itself, or the months of somebody who chose the day theirs start on, which it is
handed as lists worked out by `src/shared/periods.ts`. A query that calls
`date_trunc` for a period of its own is right for everybody except them.

This is the result of an actual divergence: the budget report was written with
its own bucketing and got the period boundaries subtly different from the
reports page.

### 3.2 A period is snapped, and a stored period start is a name

**Binding.** Both ends of a plan's window are snapped to period starts on write.
A stored `periodStart` is therefore a **name for a period**, not a boundary to
compare dates against.

It is not the period's first day either. For somebody whose month starts on the
25th, the budget kept under `2027-02-01` runs from 25 January, and which days it
covers is asked of `src/shared/periods.ts` each time and stored nowhere. So a key
is compared with another key (`periodOf(…).key`) and a posting's date with a
period's `start` and `end`, and never one with the other.

The read side widens spending to whole periods at **both** ends
(`src/server/services/budgets.ts:1540`): from the first day of the first of them
to the last day of the last, or today where that is sooner.

```ts
spendingCte(actor.userId, buckets, { from: queryStart, to: countedTo }, archived)
```

Widening one end and not the other is a defect that survived two rounds of
review, because it only shows when the range starts mid-period: a month's limit
compared against part of a month's spending, and every figure looks plausible.

*Checked by:* `tests/integration/budgets.integration.test.ts`, and in
particular its `describe.each` over the four period units. Each unit gets one
plan starting mid-period and one override named by a day inside a period, and
asserts the plan covers the period its start falls in and no earlier one, with
the dates read back from what the service snapped rather than computed by hand.
`tests/integration/periods.integration.test.ts` holds what a query calls a
period to what `src/shared/periods.ts` does, over months that start on every kind
of day, and `tests/integration/month-start-budgets.integration.test.ts` compares
a whole report before and after the day is changed.
Eight cases, not every (plan, period) pair: a window starting mid-period is the
shape the defect needed, and every other test that reports a figure is monthly.
The only two naming another unit ask for a refusal and for the list of units a
monthly report left out, so neither could have seen it.

### 3.3 `ORDER BY` cannot see an expression over a `UNION`'s output

**Binding**, by PostgreSQL. This is a note rather than a rule because it is a
thing you have to learn once:

```sql
-- refused: (category_id is null) is an expression over an output column
select ... union all select ... order by (category_id is null), name
```

Wrap the union in a subquery and select the flag as a column. The budget report
does exactly that.

*Checked by:* `tests/integration/budgets.integration.test.ts`, which runs the
union arm in nearly every case because `includeUnbudgeted` defaults to true, so a
regression comes back as `invalid UNION/INTERSECT/EXCEPT ORDER BY clause` rather
than as a wrong order. It covers this query, not the trap: a union written where
no test runs one is refused just as loudly, in front of somebody using the
product.

### 3.4 A count is `::int`

**House.** `count(*)` comes back as a string, because PostgreSQL's `bigint`
does not fit a JS number. Where the count is genuinely small — rows a user owns —
cast it in SQL (`sql<number>\`count(*)::int\``) rather than parsing it in
JavaScript. Where it might not be small, keep it a string.

*Checked by:* `tests/count-casts.test.ts`, which knows which of the two each
count in this schema is rather than refusing every `count(*)` it finds, and
reads the SQL with comments blanked, because `count(*)` appears in three of them
as prose.

### 3.5 Nothing computes money from `ledger_transaction`

**Binding.** `AGENTS.md`: "Never compute a monetary figure from
`ledger_transaction` columns." Balances, cash flow and spending all read the
posting table. The transaction row holds what somebody typed; the postings hold
what the books say, and after a correction those differ on purpose.

*Checked by:* `tests/integration/account-balances.integration.test.ts`, which
keeps a voided 999 deposit in its fixture and expects a balance that leaves it
out. The transaction row still says 999 while its postings net to zero, so a
balance read from the wrong table is wrong by exactly that. One figure, though:
nothing reads the source, so a report written tomorrow is covered only once
somebody gives it a case where the two tables disagree.

### 3.6 A `GROUP BY` names the whole key it leans on

**Binding**, by PostgreSQL, and not about the cluster at run time at all.

PostgreSQL lets a select list name a column that is functionally determined by
the grouping, and only when the grouping covers the **whole** primary key.
`src/server/services/accounts.ts:637` groups by `a.user_id, a.id` and selects
`a.*`. Under the key `0023` installs — `(user_id, id)` where the single-node
schema has `(id)` — a grouping on the id alone determines nothing, and the
statement fails with `column "a.name" must appear in the GROUP BY clause`.
Widening the key to carry the owner is what turns a legal query into an error,
so this is a plain-PostgreSQL rule that happens to be triggered by a migration.

Five sites were found this way and all five name both columns:
`src/server/services/accounts.ts:637` and `:740`,
`src/server/services/summary.ts:60`, and the two written in Drizzle's builder,
`src/server/services/category-groups.ts:79` and
`src/server/services/import-export.ts:375`.

The obvious alternative is to leave it until there is a cluster to fail on.
Grouping by the id alone is legal today, passes the entire suite, and breaks the
moment one exists; naming both is correct under either key and costs a word,
because `user_id` is already fixed by the `WHERE` above. That is why the fix
shipped long before the migration did — and why the suite could never have found
it, since the suite runs the narrow key and a new site is legal everywhere it is
exercised.

A grouping that names every column the statement reads leans on nothing and
needs no owner: `src/server/services/summary.ts:124` groups
`p.currency, c.id, c.name` and selects nothing outside those three and the
aggregates over them. The rule is about the dependency, not about the word.

*Checked by:* `tests/database-guide.test.ts`, which reads both spellings and
reads the select list beside each grouping, so it asks for the owner only where
the statement reads a column the grouping does not name. Proven by mutation in
both spellings, and it holds its own population, because a scan that stopped
matching would pass in silence. What it cannot see is a grouping by ordinal —
`group by 1, 2` names no column at all, and the select list it refers to is
positional.

### 3.7 A join between two of somebody's tables names the owner

**Binding**, by Citus. A join on the id alone is right on one PostgreSQL, where an
id is unique across everybody. On a cluster it asks for a join across every
person's shard, which Citus refuses, and it refuses to lock the rows of one at
all. `user_id` is on both sides of every join, though the `WHERE` already fixes it.

It has been left out three times. The forecast's was found before a cluster ran
in production. The reminder sweep's was not: `claimDueNotification`
(`src/server/services/notifications.ts:324`) joined a reminder to its template
on the id, so on the `ha` profile no reminder was ever sent, from 0.2.0 until
this was written, and the log said so once per reminder while nothing else did.

Two more things a cluster refuses are not this rule and cannot be read off the
text: a subquery correlated on the owner, where a join would do, and a function
that is not immutable inside a `CASE` or a `coalesce` in a write. `jsonb_agg` and
`to_jsonb` are both such functions. The way to find those is to run the
integration tier against a cluster, which `docs/citus.md` says how to do.

The review queue is held to more. What it asks about its rows uses `grouping
sets`, which a cluster takes only in a query it can send to one person's shard
whole, so every table in one is held to the owner as a value and none asks the
row beside it whose it is. So is a helper given the row to ask about, because
whoever calls it can put it where a cluster refuses the other: reconciling did,
and every page of it was an error on a cluster.

*Checked by:* `tests/database-guide.test.ts`, over the raw SQL and the builder
both, and `tests/queue-owner-by-value.test.ts` for the queue.

### 3.8 A query is planned for a ledger nobody has counted yet

**House.** The rows somebody has just imported are in no statistics, and the
planner, asked how many there are, says one. For one row a loop over the other
table is the right plan. For ten thousand it is a hundred million comparisons,
and it runs in the minute after an import, when somebody is certain to be
looking. In 0.2.2 a queue of 13,800 rows beside 200,000 entries had not listed
its possible duplicates after five minutes.

So a question about the whole queue is answered once for the queue, rather than
once for each row in it, and is written so that the planner cannot loop:

- both sides are materialized, and compared by equality;
- the join is a full join with what is not a pair taken out afterward, because
  PostgreSQL can only hash or merge one of those (`paired` in
  `src/server/services/staged-sql.ts`);
- a row asks whether it is in the answer with `(id in (...)) is true`, which is
  worked out once, where a bare `in` is a join and may loop (`isAmong`).

The connection turns JIT off for the same reason (`src/server/db/client.ts`):
PostgreSQL compiles what it expects to be expensive, and spent eight seconds
compiling a query that ran in under two.

*Checked by:* nothing that times it; §5 has the row. What the queue's query
answers is held by `tests/integration/duplicates.integration.test.ts`.

## 4. Locks

### 4.1 Uniqueness by name takes an advisory lock, not a unique index

**House, with a reason.** Names are compared after normalization — case folded,
whitespace collapsed, NFKC — so a unique index on the raw column would not
express the rule. The lock serializes the read-then-create
(`src/server/services/helpers.ts:375`), and it is scoped per user so two people
naming a category at once do not queue behind each other.
`src/server/services/helpers.ts:470` is the account namespace's, taken by every
path that changes the live set.

**Where a query compares payees it uses `isPayee`**
(`src/server/services/payee-sql.ts`), which folds both sides in the database.
Folding one side in JavaScript and the other in PostgreSQL disagrees about a few
letters, the capital of "İstanbul" among them, and a payee spelled with one was
on nobody's page.

*Checked by:* `tests/name-locks.test.ts` for the shape, and
`tests/integration/account-limit.integration.test.ts` for the account
namespace, which races it four times for real: two creates, a restore against a
create, two restores, and a restore against the one-time active choice. Each
wants exactly one winner. §5 carries what is left, which is the name half
specifically.

### 4.2 Migrations run under an advisory lock at startup

**Binding.** `AGENTS.md`. Startup is the only production migration path, so two
instances starting together must not both migrate.

The lock keeps out another migration and not the release before this one, which
goes on writing while a rollout moves. Every migration there is to run is one
transaction that locks one table after another, so it can meet such a write the
other way round. PostgreSQL ends one of the two, and a migration it ended has
left nothing behind, so it is run again (`retryingDeadlocks`,
`src/server/db/deadlocks.ts`). Thirteen of twenty-five runs under constant payee
merges on 0.2.2 met one.

*Checked by:* `tests/integration/migrations.integration.test.ts` ("runs again
where a replica of the release before it locked the tables the other way") for
the second half. The lock itself is §5's.

### 4.3 A write takes its advisory locks per person or per record, never per row

**House, with a measurement.** A transaction-scoped advisory lock holds an
entry in PostgreSQL's shared lock table until commit, and that table is sized
by `max_locks_per_transaction` times the connections the server allows and
shared by every session on it. On PostgreSQL 18.6 allowing the `single`
profile's 50 connections, one transaction took 9,000 advisory locks and could
not take 10,000, failing with "out of shared memory"; allowing 100, it took
12,000 and could not take 15,000 (measured 2026-10-26). A bulk write is 500 rows
to a transaction now, which no longer reaches that by itself, and a check over
all 10,000 still reads in one. A lock per row takes room every other person's
transactions need for as long as it holds. That is
not arithmetic only: committing 10,000 staged rows against the 50-connection
server failed with "out of shared memory" and wrote nothing, and with one lock
for the person the same commit wrote all 10,000.

The duplicate check was exactly that until this release: one lock per
fingerprint, up to two per row, taken by a commit, a mass edit and every entry
a move writes. It is one lock per person now (`lockTransactionDuplicates`,
`src/server/services/helpers.ts:558-560`). The finer locks looked like the
concurrent choice and bought no concurrency at all, because every path that
took them already held the person's payee namespace lock (2.4 in
[`services.md`](services.md)), so no two of those writes ever ran at once. That
is the question to ask before keying a lock by row: what already serializes the
paths that would take it. Locks keyed by a record somebody names are fine —
`lockAccountReferences` takes one per account a write names, bounded by the
accounts a person keeps rather than by the rows they import.

*Checked by:* `tests/integration/duplicate-lock.integration.test.ts`, which
counts the advisory locks a call of two thousand drafts holds in `pg_locks` —
one — and fails against the per-fingerprint locks. A new per-row lock anywhere
else is §5's.

### 4.4 Every write to an OAuth table goes through one transaction and one lock

**Binding.** `oauthTransaction` (`src/server/db/oauth-transaction.ts:102`) is
the only way to write a table an agent's sign-in lives in, old or new, and
deleting a person ends in it because the cascade reaches those tables (4.5 has
the rest).

It does two things. **It makes an exchange atomic.** Better Auth rotates a
refresh token in several statements, each committed as it goes, so a failure
between them leaves an agent holding a spent token and nothing else — signed out,
by an error it could have retried. The library is handed `authDatabase`, which is
the open transaction while there is one.

**And it takes one advisory lock for all of them**, which is the opposite of what
4.3 asks and is measured. These are reference tables on a cluster, and Citus
takes a lock on the whole of a reference table for a write to any row of it, then
on every reference table it has a foreign key to. Two agents belonging to two
people take those in different orders and deadlock. With twenty-four agents
refreshing at once on a three-node cluster, the first version of this signed out
twenty-two; behind the lock, none in ten rounds. Finer locks would buy nothing
there, because Citus is already letting one writer through at a time.

**So who may take it, and for how long, is a rule too.** One lock for the
deployment lets one caller stop everybody's agents, and the first version did it
twice over. A flood of junk token requests waited for the lock only to be
refused, and at two hundred a second somebody else's refresh took fifty-two
seconds. A replica whose network went away mid-exchange held it until TCP gave
up. Hence:

- **An anonymous request is counted and looked up before it may wait.** The
  token endpoint's limiter runs first (`src/server/api.ts`), and
  `exchangeTokens` takes the lock only for a code or a token some row here
  answers to. Better Auth's own limiter would run inside it.
- **A person's turns wait for each other first.** `oauthTransaction` is told
  whose agent it is for, so an agent that sends one request a hundred times is
  one place in the shared line and not a hundred.
- **The holder is on a clock.** The server ends a transaction that has been
  quiet for fifteen seconds and a wait that has lasted thirty, and the queue in
  the process gives up on a turn that hangs. What is bounded is the waiting;
  the work is kept short by 4.5.

Two more follow for whoever writes the next table here:

- **No foreign key from a token to `auth_session`.** Sessions are written on
  every sign-in, outside this lock, so the key would put each one in the same
  queue in the other order. The column stays, without the reference.
- **A read before a delete that usually finds nothing.** On a cluster a `DELETE`
  matching no row takes the same lock as one that matches a thousand.

*Checked by:* `tests/integration/oauth-rollout.integration.test.ts` ("an exchange
that is interrupted") for the atomic half and for a deadlock being tried again,
`tests/integration/oauth-lock.integration.test.ts` for who waits and for how
long, and `tests/service-transactions.test.ts` for the caller's transaction being
joined. That every writer takes the lock is §5's.

### 4.5 One person's work is not something another person waits for

**Binding.** `AGENTS.md`. What makes one person wait for another is either
something the whole deployment shares, held for too long, or the connections
themselves. Measured on a ledger of 112,000 entries with a second person reading,
writing, refreshing an agent and signing in throughout (2026-12-23):

- **What everybody shares is taken last.** Deleting an account removes the rows
  that grow with use first (`GROWS_WITH_USE`,
  `src/server/services/account-deletion.ts`), and only then takes the OAuth lock
  and deletes the person, all in one transaction. The other way round somebody
  else's agent waited 5.7 seconds, and now waits 0.1. On a cluster that end is
  also where the reference tables are locked, `auth_session` among them, so
  signing in waited too: a second behind 51,000 entries, and now nothing that
  shows. The order costs one thing, which is that an entry of theirs being
  written at that moment can deadlock with it, so it is tried again.
- **The connections are shared out.** `shareFairly`
  (`src/server/db/fair-share.ts`), on the pool's one door, for every request
  `onBehalfOf` has put a name to: all of `/api/v1` and the MCP endpoint. One
  person's requests hold a third of the pool. Ten exports at once had everybody
  else waiting 9.6 seconds for a connection, and now 0.3.
- **Large writes hold half of it between everybody, one per person.** A third
  each is no help when ten people import at the same moment: somebody only
  reading waited ten seconds and two of their requests failed, and now none do
  and the longest wait is 0.2, with the ten imports finished as soon as before.
  A service says how many rows it is about to write with `expectRows`, before it
  opens its transaction, and one of five hundred or fewer never waits behind
  this. An MCP tool that opens the transaction itself says so first.

- **Large CSV files are read on a thread of their own, one at a time.**
  `inTurn`, in the same file, is the line they wait in, one person's behind each
  other's. `csv.md` §12 has what one costs in time and memory.

Whatever is over waits, with no time limit, and is not refused, because a client
that sends ten at once has always been answered. A pool of one or two cannot be
shared and is not.

One large action by itself was never the trouble: importing, committing, editing
or deleting ten thousand rows keeps everybody else under half a second.

*Checked by:* `tests/integration/nobody-waits.integration.test.ts`, which stops
one person's request on a row of theirs, table by table, and asks for things as
somebody else; and `tests/fair-share.test.ts` for the counting. What is spent on
the one thread that answers everybody is §5's.

## 5. What is not enforced

| Rule | Why it is only a sentence |
| --- | --- |
| 1.2 A name rather than a generator's slug | A test holds a name steady once it is written; none can tell a chosen name from a generated one. |
| 1.3 Additive by default | Eighteen of the thirty-nine migrations are asserted additive one file at a time, which is not the same as holding the rule: the next one is read by nobody. A migration linter could catch `drop column` in it; none exists. |
| 1.6 The service standing in for what a profile's schema cannot say | Its second half is checked. Its first is a judgement about where a rule belongs, and the only thing that makes it is somebody knowing both profiles. |
| 3.1 One grid query | Nothing stops a second one being written. |
| 3.8 Planned for rows nobody has counted | A plan is only wrong at a size and in the minutes after a write. `tests/integration/duplicates.integration.test.ts` holds what the query answers and nothing holds how long it takes; time a new one against a ledger loaded a moment before. |
| 4.2 Migrations under a lock | Only a second process starting against the same database at the same moment can tell the lock is there, and nothing starts one. The suite runs `runMigrations()` and would run it unlocked just as happily. |
| 4.3 Locks per person or per record | The duplicate lock is counted. A lock keyed by row written anywhere else fails only near the 10,000-row cap on a server allowing few connections, and the suite runs against none. |
| 4.5 Work on the one thread | The test stops a request in the database, so it cannot see one that keeps the process busy. `tests/csv-parse.test.ts` holds it for reading a CSV, which was the longest. Staging ten thousand rows still keeps it busy for a quarter of a second at a time, while they are written. |
| 4.4 One transaction for the OAuth tables | The single-node suite passes without the lock, because the deadlock it prevents is Citus's. A writer that goes around it would show only on a cluster, under load. |

4.1 used to be a row here, and its stated reason was wrong rather than merely
out of date: "a missing lock produces a rare duplicate, which no test
will reliably reproduce" is true of a name and false of a count.
`tests/integration/account-limit.integration.test.ts` races the account
namespace lock four times, and each race is deterministic in the direction that
matters — without the lock both transactions read the same count and both
succeed, so the test fails every run rather than rarely. What stays a person's
job is narrower than the row claimed: the name comparison itself, where two
transactions each find a normalized name free and the duplicate they leave is
a row rather than a count.

Nine `human` rules in this guide. Several are half of one: 1.6, 3.8, 4.3 and 4.5
each have a test for the part a test can reach, and the row says which part that
leaves. `tests/count-casts.test.ts` still holds 3.4, and it knows the shapes
this schema actually writes rather than refusing every `count(*)` it sees.

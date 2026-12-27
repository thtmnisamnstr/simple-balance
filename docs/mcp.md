# MCP server

The stateless Streamable HTTP endpoint is:

```text
https://simple-balance.example.com/mcp
```

A trailing slash works too. `/mcp` is the canonical form and the one discovery
advertises, but `/mcp/` reaches the same endpoint, because a client configured
with one used to complete the whole OAuth flow and then get a 404 on every call.

Every call is a POST. `GET`, `DELETE` and `PUT` answer `405` with `Allow: POST`
once the token checks out, which is how the transport lets a stateless server
say it offers no server-to-client stream and has no session to end. Until
0.2.1 a `GET` was answered `200 text/event-stream` and then held open with
nothing ever written to it, one connection and one server instance per client
for as long as the client kept it; MCP SDK clients treat the `405` as "no
stream here" and carry on.

Agent clients get the same ledger validation, review workflow, duplicate
protection, and audit trail the browser gets. Nothing is relaxed for automation.

OAuth discovery is available at:

```text
/.well-known/oauth-authorization-server
/.well-known/oauth-protected-resource
```

The embedded Better Auth provider supports authorization-code flow, PKCE, dynamic
client registration, consent, access/refresh tokens, and protected-resource
metadata. MCP clients should discover configuration from the server rather than
hard-code authorization endpoints.

The MCP OAuth flow uses whichever interactive sign-in methods `AUTH_MODE`
enables. In the default `local` mode, the MCP client opens the browser
authorization page, the person signs in with the same email and password they
use for the web app, approves the requested scopes, and the client completes
PKCE token exchange. The token is bound to whoever signed in, and reaches their
books alone. Google credentials are not involved. In `google` mode the same browser
flow uses Google; `both` presents both methods.

Registration is open, as RFC 7591 intends, but bounded: the text fields are
clamped to lengths a real client has no trouble with, and a registration that
after a day nobody has ever approved and that has never been issued a token is
swept away. "Ever" is the point: a client somebody approved is kept after its
approval is revoked, because a client such as ChatGPT registers once per
connection and signs in with the same registration when it reconnects. Every
client is public — registration ignores a request for a client secret — and
discovery lists `none` as the only token endpoint authentication method.

An unauthenticated request to `/mcp` is answered with a 401 whose
`WWW-Authenticate` challenge names the resource metadata and the scopes to ask
for, `openid profile email offline_access ledger:read ledger:stage
ledger:write`, the same list the discovery documents publish. A client that
wants less asks for less.

**The person decides how far a client may go, and it may be less than was
asked.** The consent screen offers every level up to the one requested, starting
at read and propose, or at what that client was given last time. The token
response's `scope` is what was granted, and `whoami` lists what was held back
under `withheldScopes`. What the person chooses is all that client may do, so
anything it already holds beyond it is taken back, a code it has not traded yet
included, and asking for less than it has gives up the rest. A page from before
this release sends no choice: it grants everything asked and takes nothing back,
as it did.

A deployment listing itself in OpenAI's app directory can answer the portal's
domain check: set `SB_OPENAI_APPS_CHALLENGE` to the token the portal shows, and
`/.well-known/openai-apps-challenge` serves it as plain text
([deployment](deployment.md)).

Every authorization request is routed through the consent screen, including
requests from already signed-in users and clients that omit `prompt=consent`.
The server decides that approval is required. A dynamically registered client
cannot waive it. The screen names the client as the client named itself, and
beside it the host the approval sends the code back to, which the client cannot
choose so freely — a loopback address is called out as a program on the
person's own machine — and the email of the account whose ledger is being
granted, since a browser still signed in to one account approves for that one.

Register an `https` address to be sent back to, a loopback one, or a scheme of
your app's own. If you send `resource`, make it this server's `/mcp`. Plain
`http` to another machine, an address that is no URL and another server's name
are taken today, with a warning in the server's log, and a later release will
refuse them. Whatever `resource` says, the token is good only here.

OAuth access tokens returned to clients are RS256 JWTs with issuer, subject,
client, scope, expiry, and an audience fixed to this deployment's `/mcp` resource.
The public key is exposed at the discovery document's `jwks_uri`. Signing keys
persist in PostgreSQL, so tokens remain valid across container restarts. After JWT
verification, the server also checks Better Auth's revocable access-token record
and whether the user still has an authentication method enabled by the current
`AUTH_MODE` before a tool can run.

A client that asked for `offline_access` is also given a refresh token, good
for ninety days, and each refresh starts the ninety again. Until 0.2.3 it was
seven, and a client approved before then gets the longer time the next time it
refreshes. Every refresh returns a new one and retires the one presented,
with the access token issued beside it, in the same response: store the new
refresh token each time. If a reply is lost, send the old one again within thirty
seconds and the same reply comes back. After that a second use is taken as a sign
that somebody else has a copy: it answers `invalid_grant`, and every token that
client holds for that person is revoked, so the person has to sign it in again.

## Scopes

- `ledger:read`: accounts, categories, payees, tags, transactions, staging,
  proposed changes, reconciliations, summaries, reports, saved filters, CSV
  export, the Simple Balance file export and its preview, audit history, and the
  money guides.
- `ledger:stage`: read access plus staged transactions, staging a CSV or a
  bank's file, proposing a change to what is already in the books, and preparing
  a reconciliation.
- `ledger:write`: every ledger operation, including direct and staged commits,
  committing a proposed change, finishing a reconciliation, and adding or moving
  a Simple Balance file.

Both discovery documents advertise all seven scopes — the three above plus
`openid`, `profile`, `email` and `offline_access` — so a client that reads them
and asks for everything arrives with write access it may have no use for. That
is more than a first connection needs, and narrowing it is a change this release
does not make: a client written against an older SDK, or by hand, may not
implement the RFC 6750 step-up, so anybody re-authorizing after the upgrade
would come back read-only with nothing on screen saying why. Taking a capability
away quietly is not something an upgrade here does.

What did land is the half that costs nobody anything. A call to a tool the
connection has no scope for answers with an `insufficient_scope` challenge
naming the tier that would have worked, so a client that *does* ask for less has
a way back up, and narrowing the first ask becomes a later release's job once
the step-up has been in the field.

Tools an agent has no scope for are left out of discovery entirely, so it never
sees a tool it cannot call, and calling one anyway comes back as a 403 naming
the scope that would have worked rather than as a missing name. A call that
reaches a tool returns both `structuredContent.result` and the same thing as
JSON text, whether it succeeded or was refused: a refusal comes back as
`result.error` with a code, a message and sometimes details, and `isError` set.
An argument that fails a tool's published input schema never reaches the tool.
The protocol refuses it first, and that refusal is a text block reading
`MCP error -32602: Input validation error: ...` naming the field, with no
`structuredContent` and no code. Read the field it names, fix the argument, and
call again.

Money is always a decimal string, never a JSON number, because binary floating
point cannot hold these values exactly. Dates are `YYYY-MM-DD`. Writes take an
idempotency key you choose: send the same key again and you get the original
result back rather than a second transaction, for as long as the deployment
keeps the record. That is for good unless an operator sets
`IDEMPOTENCY_RETENTION_HOURS`, and a retry after the window does the work
again; most writes are then refused by something else — a duplicate, a row
already committed, a stale selection — but a staged create is not.

Fields carry descriptions, so an agent reading the schema learns the
conventions that matter, including the one that trips people up: a credit card
or loan opens at a negative balance, because that is money owed.

## Accounts

`list_accounts`, `get_account`, `get_account_balances`, `create_account`,
`update_account`, `archive_account`, `set_active_accounts`, and
`delete_account`.

**A frozen account refuses every change to what it holds, and says so in
`frozen`.** A plan that limits how many accounts may be active is the only thing
that freezes one: the rest stay fully readable and keep counting toward every
balance and report, and they refuse new entries, edits, deleted entries and
renames alike. A payee or category merge that would rewrite an entry on one is
refused whole rather than applied to the rest. `archive_account` and
`delete_account` still work on one, because neither gives it a place, so an
agent asked to clear away unused accounts after a downgrade can. `whoami`
carries `plan`, `planLabel`, `accountLimit` and `accountsUsed`: `plan` is an
identifier and `planLabel` the name to use with the person, both null where
nothing is sold, and `accountLimit` and `accountsUsed` are null wherever there
is no limit, which includes Premium. `set_active_accounts` names the whole set
that stays usable, and `whoami`'s `activeChoicePending` says whether that choice
is open now — the question the Accounts page answers when it decides whether to
show its chooser.

**That choice is made once, and it belongs to the person.** While it is open,
`set_active_accounts` may name any set within the limit, and every account it
leaves out is frozen, so the tool is annotated destructive: confirm the set with
the person before sending it. Afterward an account already in use stays in use
until it is archived or deleted, and only then may a frozen one take the place
it leaves; a call that trades one for another is refused whole. The choice opens
again after a spell on the paid plan only if accounts were opened or restored
during it, leaving more marked active than the limit. While nothing is frozen —
no limit in force, or every live account fitting within it — there is no choice
to make and the call is refused with a conflict, unless it names exactly the
accounts already active, which does nothing and so succeeds. Sending the same set again does nothing either.

The refusal a frozen account gives says which of the three it is: the choice is
still open, so ask the person and then send it; a place is free, so the account
can be named along with the ones in use; or every place is taken, and nothing an
agent sends brings it back.

Opening an account and restoring an archived one each need a free place, and a
restored account takes the place it found. Archived accounts are outside all of
it and use up no place. While the live accounts number no more than the free
plan keeps, every one of them is `active`, whatever plan is in force.

An account's `balance` is every posting it holds, future-dated ones included,
which is what the accounts page shows. `get_account_balances` is what separates
them: it reports the beginning and ending balance of a range, what has actually
moved by today, and what is still to come. Reach for it before telling somebody
what they have.

An account of type `loan` may keep what its papers say: `interestRate`, a yearly
percentage and not the APR, `loanPayment` for the principal and interest due each
month, `loanPaymentExtras` for the tax, insurance or fees collected with them, and
`interestCompounding`, `twice_yearly` for most Canadian fixed-rate mortgages.
`create_account` and `update_account` set them, `null` takes one off, and no
balance reads any of them. Any other type of account refuses them.

`get_loan` works out from those and from what is owed today about when the loan
ends, the interest still to come, and what a little more each month would do. It is
a projection, so say "about" and never report it as a balance. `next` is about one
month's interest on the day in `date`, which is what to suggest while recording a
payment as a withdrawal with [a leg on the loan](#splitting-one-entry-across-categories).
Pass `exceptTransactionId` while changing one that is already here, so that it is
not counted against itself. A calendar month has one month's interest: where another
payment in it already lowered the loan, `next` is null and `alreadyPaidOn` is the
day of that payment. The lender's statement has the exact figure: ask for
it before recording a payment, and never record the projected one unseen.

An archived account still comes back from `get_account`, so read `archivedAt`
rather than treating a result as proof the account is in use. Archiving posts
whatever the account still holds out to equity, so it closes at zero and
restoring posts the balance back; that is what lets a total leave archived
accounts out and still be right. Deleting is only possible while the
account is not archived — restore it first — and while nothing references it:
no transaction, no staged row, no posting, and no recurrence or template naming
it in its schedule or draft. A category answers to the same list of holdouts, and
to templates as well, but not to the archived rule: an archived category with
nothing pointing at it can be deleted where an archived account cannot.

`reconciledTo` and `balanceSetTo` say what day an account was last agreed at and
what it held then, and `unreconciledCount` how many entries since no
reconciliation has ticked. The next section is how to get there.

## Checking an account against its bank

An account is reconciled by ticking the entries on a statement until what is
ticked comes to the balance the statement ends on. An agent can do all of the
looking with `ledger:stage`, and the person decides when it is done.

| Tool | Does | Scope |
| --- | --- | --- |
| `list_reconciliations` | Every time an account was checked, and the balance the last imported file gave | `ledger:read` |
| `get_reconciliation` | One of them, with what might explain a difference | `ledger:read` |
| `list_reconciliation_entries` | The entries it is about, and which are ticked | `ledger:read` |
| `start_reconciliation` | Starts one, from a statement date and balance | `ledger:stage` |
| `update_reconciliation` | Corrects the date or the balance of an open one | `ledger:stage` |
| `tick_reconciliation_entries` | Ticks entries, or takes ticks off | `ledger:stage` |
| `discard_reconciliation` | Drops an open one and its ticks | `ledger:stage` |
| `finish_reconciliation` | Records that the account agreed that day | `ledger:write` |
| `reopen_reconciliation` | Opens a finished one again | `ledger:write` |
| `align_reconciliation` | Corrects the adjusting entry of one that has gone out | `ledger:write` |
| `update_account_balance` | Makes an account agree with a balance, with no statement | `ledger:write` |

Ask the person for the date and the balance printed on the statement. `offer` on
`list_reconciliations` is what the last file imported for the account gave, with
the day the file gives for it, and it is something to confirm rather than an
answer. Never work the balance out from the books: a check that starts from its
own answer finds nothing. Money owed is negative, so a card with 250 on it is
`-250`.

Starting ticks the entries an imported file mentions, because the bank has
already said it had those. `difference` is the statement balance less what the
opening balance and the ticks come to, and every answer carries it worked out
again. `list_reconciliation_entries` holds everything up to the statement date
that no other reconciliation has ticked, however old, and the few dated in the
days after it. `get_reconciliation` names what might explain what is left:
`waiting` is rows still in the queue, from a file or not, `thrownOut` is lines
of a file somebody has since deleted or moved to another account,
`counts.notInFile` is how many entries no file mentions on a day one covers, and
`list_reconciliation_entries` with `inFile: false` lists those. A day is covered
where an OFX, QFX or camt.053 says it is for that day, and otherwise by where a
file's lines begin and end. A file put on the wrong account says nothing of it
once its rows are deleted or moved.

`finish_reconciliation` takes the `difference` you last read and is refused if
it has changed. At zero it is done. With anything left it is refused unless
`adjust` is true, which records an adjusting entry for exactly that amount on
the statement date. Say what is still unexplained and get a yes before sending
it. Nothing already in the books is edited to make a statement agree.

An adjusting entry is an ordinary transaction with `adjustment: true`. While it
has no category it counts as neither income nor spending: its other half goes to
Balance adjustments, which has a row of its own on `cash-flow` and
`trial-balance` and is in no total on `income-expense`. File it under a category
and it counts as that category says. `create_transaction` and
`update_transaction` take the field, and an edit that leaves it out keeps it.
Split with some of it in another account, the rest of it counts as any split's
does. With every leg in an account none of it is unexplained, so the field is
refused there, and an edit that leaves it out takes it off.

An entry with a leg in an account is on that account's reconciliation too, for
the amount of the leg, and is ticked there by itself. The sentence in `warnings`
names that account where a change to the leg changes what was agreed.

`update_account_balance` is the same without a statement: say what the account
holds on a day and the difference is recorded, or nothing is where the books
already agree. Said again for the same day, it replaces what was said before. It
counts what is in the books at that moment, so an entry of the same day that is
added afterwards comes after it.

**A finished reconciliation goes on being true or stops, and says which.** Its
`difference` is worked out each time it is read, so an entry it ticked that is
changed or deleted since puts it out by exactly that. One added since does not:
it is unreconciled, and is there to tick the next time. A balance set without a
statement counts every entry dated before its day, so one added there puts that
out too: the adjustment stood in for that money. Of its own day it counts what
was in the books when it was set. An entry of that day added since, or moved onto
it from a later day or another account, is no part of it, and one that was there
stays part of it on any day up to its own.

The write itself is never refused for it. Its answer carries `warnings`, a
sentence for each account whose balance on an agreed day it changed: pass them
on. A statement is asked by its day, and by its ticks for an entry dated after it
that was ticked anyway. `get_proposal` carries the same sentences before a
proposal is committed, and `commit_proposal` after. A transaction has `countedIn`
where its day does not say whether an agreed balance has it: `statement` true for
one ticked from after the statement, and `stated` for one a set balance has or
has not against what its day suggests.

`changes` on `get_reconciliation` names what each entry was and is. From there
`reopen_reconciliation` goes back to the ticks, and `align_reconciliation`
corrects the adjusting entry the finish recorded, by the difference you name.
Where `changes.fromTicks` is not 0 it is refused: an earlier statement was
reopened and its ticks changed, the entries are still in the books, and an
adjustment would count them twice. Finish that one again, or reopen this one and
tick them.
Reopening is in the audit history, as finishing is.

## Transactions

`list_transactions`, `get_transaction`, `create_transaction`,
`update_transaction`, `set_transaction_deleted`, and the two bulk tools below.

A transaction can name its category instead of citing an id. Send `categoryName`
and the server matches it against the categories you already have, ignoring case
and surrounding space, and creates one only when nothing matches; `categoryId`
wins if you send both. `categoryKind` says which kind to create it as when the
name is genuinely new, which is how a refund into a spending category nobody has
created yet is expressed: without it a deposit makes an income category and the
refund credits that instead of lowering the spending. Rows leaving the queue
settle it together: what the rows being committed say, then what one left
waiting says against its own direction, and otherwise the way most of them run.
It is ignored when the category already exists. A category naming the
opposite side is kept as it is, because that is what a refund looks like:
"Groceries" on a deposit lowers grocery spending rather than turning Groceries
into a category that covers both. One already covering both sides stays that
way, and an archived one named again comes back. This is the same rule a CSV
import follows, so an agent writing "groceries" cannot start a second spelling
of "Groceries".

`uncategorized: true` lists what nobody has filed: an entry with no category, or
a split with a part that has none. A transfer is never in it, having no category
to be missing, and neither is a balance adjustment, which is waiting for none.
It narrows with everything else, so `type` and a range beside it
are the uncategorized spending of a month. The same argument is on
`list_staged_transactions`, `export_transactions_csv`, the `filters` of a mass
edit in the books or in the queue, and a saved filter. An uncategorized
withdrawal counts as spending in every report and an uncategorized deposit as
income. The one refund among them is a deposit split into parts where one part
is filed under spending: a part left blank there counts against spending too.

Deleting posts the reversal rather than erasing anything, which is why the tool
is `set_transaction_deleted` and takes a boolean: the same call restores it. A
deleted entry nets to zero, so nothing filters it out of a balance.

## Splitting one entry across categories

One transaction can be split across several categories. Send `legs`, a list of
at least two, each with its own `amount` and its own `categoryId` or
`categoryName`, and leave the entry-level category off: sending both is refused
rather than merged, because guessing which you meant would file money under a
category you did not choose. The amounts must add up to the transaction's own,
and a transfer cannot be split, having no counter-account side to partition.

A leg may name one of the person's other accounts in `accountId` instead of a
category: the principal of a loan payment, cash back, or a pension taken out of
pay. It moves money there and is in no spending or income. It must be another
account than the one the entry is on, in the same currency. Its `amount` is
positive for money going the entry's own way, to that account on a withdrawal and
from it on a deposit, and negative the other way: $2,300 of salary with $300 to a
pension reaches checking as a deposit of `2000`, with legs of `2300` and `-300`. No
other leg may be negative. `externalId` on such a leg is that account's own bank's
reference for it, as `destinationExternalId` is a transfer's. An edit that sends a
leg's `id` and says nothing of its account keeps the one it has, and
`accountId: null` takes it off.

Every transaction comes back with a `legs` list, empty for the ordinary
single-category case. Each leg carries an `id`, and that id is how an edit says
which leg it means: send it back to change that leg, leave it off for a new one,
and leave a leg out to remove it. Matching legs by position instead would make
reordering two rows look like rewriting both. Sending an `id` that is not
already a leg of that transaction is refused rather than treated as a new leg,
so a copied identifier fails loudly instead of quietly rewriting the entry.

Mass edits refuse to set a category or a type on a split rather than flattening
it, and the refusal fails the whole call rather than skipping the row.
`preview_bulk_transaction_selection` reports `splitCount`, so an agent can know
before it asks. It also reports `frozenCount`, how many of the rows are on an
account the plan has frozen, and names those accounts in `frozenAccounts`: one
such row refuses the whole call, and leaving them out lets the rest through. A
transfer in the selection is left without a category, and a category or type
that would make refunds of rows nobody looked at is refused, in the queue as in
the books.

## Tags and links

A category says what money was for, and an entry has one. A tag says anything
else about it, such as a trip, a client or money somebody owes, and an entry can
have up to twenty. Each part of a split can have its own as well. A tag moves no
money, has no kind and holds no budget.

Name tags in `tagNames`, or cite them in `tagIds`. The two are one list, and it is
the whole of what the entry carries afterward: leave both out of an edit to keep
the tags it has, and send an empty `tagIds` to take them all off. A name is
matched to the tags already there, ignoring case and spacing, and a new one is
made when the entry goes into the books. A waiting row keeps a new name as text
until then, so an agent with `ledger:stage` can propose a tag and make none. A name
cannot have a comma in it. An entry comes back with `tags`, each with its `id` and
`name`, and each leg with its own.

`list_tags` gives every tag with how many transactions and waiting rows carry it.
Read it before naming one, for the reason to read categories first.
`update_tag` renames one, and nothing that carries it is touched. `merge_tags`
folds several into one and `delete_tag` takes one off everything that has it: both
leave the entries as they are otherwise, both are refused whole where one of the
entries is on a frozen account, and neither can be undone. A saved filter whose
only tag is deleted keeps it and lists it in `missing`, because without it the
filter would show everything. As with a category, a
tag whose last entry an edit takes it off is deleted by that edit, unless
something else still names it.

`bulk_edit_transactions` and `bulk_edit_staged_transactions` take `addTagIds`,
`addTagNames` and `removeTagIds`, which change the tags each row has rather than
replacing them. One added goes on the entry, and one removed comes off every part
of a split too. They work on transfers and on splits.

`links` holds up to five `http` or `https` addresses of something kept elsewhere,
such as a receipt. The server stores them and never opens one. Leave the field out
of an edit to keep what is there, and send an empty list to remove them. A
template and a recurring transaction hold tags and no links.

## Changing many rows at once

There are two ways to say which rows you mean. An explicit selection lists each
id with the `expectedVersion` you last saw, so a row someone else changed makes
the request stale instead of silently taking your value. A filter selection says
"everything matching this", and starts with
`preview_bulk_transaction_selection` (or `preview_bulk_staged_selection` for the
queue), which returns a count and a fingerprint of the exact `id:version` set
that matched. Send that fingerprint back with the change. If anything in the set
moved in between, the request is refused rather than quietly covering a
different set of rows than you were shown.

`bulk_edit_transactions` changes the date, payee, category, account,
description, notes, tags, or deposit/withdrawal type. Fields you leave out stay
as they are. Transfers accept only the shared text, date, category, and tag
fields, and
moving a transaction to another account cannot change its currency. Duplicate
checks run against the final state of the whole selection before a single row is
written.

`bulk_delete_transactions` takes the same two selection shapes. Deleting posts
the reversal rather than erasing anything, so a deleted transaction stops
counting toward balances and reports while the record of it remains.

`bulk_edit_staged_transactions` does the same job on Staged transactions, with
the same two selection shapes and the same fields. What differs is what happens
afterward, and it is simpler: a staged row is a draft, so nothing posts,
reverses, or moves a balance. Every row it touches is validated again, so
filling in the account or category an import could not resolve clears the issues
that were blocking a commit, and the reply says how many of the rows are ready
now and how many still need attention. Account and type are refused on a
transfer, which has two accounts and no single one to move. Setting an account
on a row that does not yet say whether the money came in or went out is refused
too, unless the same call sets the type; there is otherwise no side to write it
to. Both are refused rather than skipped, so the number of rows changed always
matches the selection.

Any of them covers at most 10,000 rows per request. Split larger work across
calls; each stands or falls on its own.

Pass `dryRun: true` to `bulk_edit_transactions`, `bulk_delete_transactions`,
`bulk_edit_staged_transactions`, `bulk_edit_transaction_templates`,
`bulk_delete_transaction_templates`, `delete_staged_transactions`, `stage_csv`,
`stage_statement_file`, or `commit_staged_transactions` to find out what a change would do without doing
it. A dry run stores nothing under its `idempotencyKey`, so the real call can
reuse the key you previewed with.

## Paging and ordering

Lists page two ways. A `cursor` walks forward through a stable keyset, which is
what you want for reading a whole ledger. A `page` number jumps straight to a
page and comes back with the total row count, which is what the browser uses.
Send both and the cursor wins.

Lists also take `sort` and `direction`. A cursor belongs to the ordering it was
issued under and is refused if you change the ordering underneath it, because
resuming a keyset walk in a different order silently skips and repeats rows.
Which orderings can be resumed differs by list. On the transactions list,
account and category cannot be, so those return no cursor and you page them by
number. On the staged queue only `date` can, and the other five page by
number.

## Categories

`list_categories`, `get_category`, `list_duplicate_categories`,
`merge_categories`, `create_category`, `update_category`, `archive_category`,
and `delete_category`.

Listing reports how many committed transactions and how many staged rows use
each category, and the two added together, the same three numbers `list_payees`
gives. `list_payee_suggestions` completes a partial name against the payees
already there, which is how an entry gets filed under the spelling in use rather
than a new one. Read them before creating one: the most common way a ledger ends up with
three spellings of the same category is an agent adding one it could have
reused, and a usage count is what tells you which spelling is the established
one and which is the stray to merge away. A category nothing uses comes back at
zero rather than being left out, because that is the one worth archiving.

The counts cover the whole ledger, not a date range, and leave out deleted
transactions and staged rows already committed or discarded. A row that has been
committed is counted once, as a transaction, not again as the staged row it came
from.

**A category can disappear as a side effect of an edit.** Recategorizing the last
transaction off a category deletes that category, in the same transaction, and
writes an audit event for the deletion. It happens on `update_transaction`,
`bulk_edit_transactions`, `update_staged_transaction` and
`bulk_edit_staged_transactions`, and only for a category the edit itself moved
off: one that was already standing empty is left alone, so a category made ahead
of time survives. Anything else still naming it keeps it — another transaction, a
staged row, a recurrence, a template, or a budget — and a caller holding only
`ledger:stage` never triggers it, on the same rule that keeps that scope from
creating a category. If you cached a category id before an edit, read it back
afterward rather than assuming it is still there.

## Knowing where you are

`whoami` reports whose books these are and the client id this call is authorized
under, which is how a client picks itself out of `list_connected_agents`. The
name comes back only to a token holding `profile` and the email only to one
holding `email`, the scopes the consent screen asked for them under; each is
null otherwise. It
says nothing about how the person signs in. It does say whether this deployment
can send mail at all, as `notificationsAvailable`: reminders and proposal notices
are stored whether or not it can, so this is how to tell somebody that the
reminder they just asked for will not arrive until an operator configures SMTP,
rather than leaving them to notice the silence.

It also reports `scopes`, which is what the token in hand may do. A tool outside
that grant is not in the tool list at all, so this is how to tell a capability
you were not granted from one that does not exist, and what to name when asking
somebody to reconnect the client with more. `withheldScopes` lists the levels
this client asked for and the person chose not to grant. That was a decision, so
work within `scopes`: propose what you may not write, and ask for more only when
the task cannot be done without it. It is empty when everything asked for was
granted.

And it reports the plan: `plan`, `accountLimit` and `accountsUsed`. `plan` is
`free` or `plus`, or null on a deployment that sells nothing; those are
identifiers, and a person reads `plus` as Premium, which the field's own
description says so an agent uses the word the plan tab does. The other two are
null wherever there is no limit, which includes Premium. That is what explains a refusal to
open an account, restore one, or write to a frozen one, and what to tell the
person when they ask why. `activeChoicePending` is true while the one-time
choice of accounts in use is open — more accounts marked active than the plan
keeps, as a downgrade leaves behind — and false wherever no limit is in force.
It is worked out the way `set_active_accounts` decides, so an agent reading it
need not list every account and apply the rule itself. Changing the plan is
theirs to do in the browser; see
[What an agent cannot do](#what-an-agent-cannot-do).

`get_preferences` reports their timezone, default currency and color theme, and
reading the first of those matters more than it sounds. What counts as today is
decided by their timezone rather than the server's, and `get_financial_summary`
and `get_account_balances` resolve "today" through it. Without reading it an agent
cannot explain the `asOf` it was given or predict which day an entry dated today
will land on. `chosen: false` means nobody has picked yet rather than that they
chose UTC.

`theme` is `system`, `light` or `dark`. `system` is not a color but a standing
instruction — follow whatever this person's own machine is set to, and keep
following it when it changes — which is why it is the default and why nothing
detects a theme and stores the answer. It affects nothing but what their screen
looks like, so set it when asked and not otherwise.

`suggestCategories` is whether a waiting row with no category is offered the one
its payee was last filed under. It is on until somebody turns it off.

`monthStartDay` is the day of the month this person's months start on, which is
the 1st unless they chose another, usually the day they are paid. Budgets, the
year, the forecast, a report grouped by month, quarter or year, and a saved
filter such as This month all go by it. `monthStarts` is every day they chose,
with the date the first month on each one starts, which can be still to come. A
new day counts from the next month it can start. No month already over changes,
and nor does the first day of the one under way, though its last day can.

`set_preferences` changes any of the five; what you leave out keeps its current
value. There is no version to check on this record and no undo beyond setting it
back, so confirm it with the person first.

`summarize_own_data` counts accounts, transactions, categories, staged rows,
recurring transactions, import batches, payees and connected agents, and says
whether a paid subscription is live: the same figures Settings shows before the
account is deleted. The staged rows it counts are the ones still waiting in
the queue rather than every row ever kept. It does not count templates,
budgets or category groups, which deleting the account removes too.

`get_financial_summary` answers a question about money rather than about a row.
It computes balances, deposits, withdrawals and
spending separately per currency, never mixing them, and it stops at today
whatever `end` you ask for: money dated in the future has not moved yet, and
`asOf` says which day the figures are really as of. Archived accounts are left
out by default, because archiving posts an account's balance out to equity and
counting it again would double it; `includeArchived` puts the account and its
past activity back in, which is the Overview's **Include archived accounts**
box. It is the Overview's own figures; `get_report` in [Reports](#reports)
answers the same questions over time and in more detail.

## Reports

Every tool that takes `start` and `end` refuses an `end` before its `start`,
rather than answering with zeros.

`get_report` runs one report over a date range and returns a matrix: named rows
against time buckets, separately per currency. Pass `report`, and optionally
`start`, `end`, `bucket`, `accountIds`, `tagIds`, `compare` and
`includeArchived`. Every figure is a decimal string, and nothing is ever added
across currencies.

| `report` | Rows | Answers |
| --- | --- | --- |
| `net-worth` | your accounts | what each held at the end of each bucket |
| `income-expense` | income and expenses | what came in and went out during it |
| `categories` | your categories | the same, split by what you filed it under, income as well as expense |
| `tags` | your tags, and a row for what has none | the same again, by tag, with no totals |
| `cash-flow` | where the money came from | movements in and out of spendable accounts, by counterpart |
| `balance-sheet` | your accounts | what they hold as of one date |
| `trial-balance` | every account, counter-accounts included | the same, and it totals zero when the books are whole |

`accountIds` narrows any report to some of the accounts, and the figures for the
parts add up to the figures for the whole: split the accounts any way and every
row, column and currency sums back. The trial balance gains one row when it is
narrowed, `transfers`, which is what moved between the accounts asked for and
the rest, so its total is still zero. An account that is not here is refused
rather than left out.

`tagIds` narrows `income-expense`, `categories`, `tags` and nothing else. A tag
is on an entry, and the other reports are about what accounts hold or where cash
moved, so they refuse it and say why. An entry counts when it has any of the
tags. On `tags`, an entry with two tags is counted under both, so the rows do
not add up to what was spent: `totals` is empty there, and a sum of the rows is
not a figure to give anybody.

`compare: "previous-year"` puts the same days a year earlier beside each figure,
as `previousBuckets`, `previousValues`, `previousTotal` and `previousTotals`. A
row that only had anything last year is listed with zeros now. It is refused
with `bucket: "week"`, because weeks start on different days from one year to
the next.

`includeArchived` does different things on different reports. On
`income-expense`, `categories`, `tags` and `cash-flow` it decides whether an archived
account's activity is counted at all. On `net-worth`, `balance-sheet` and
`trial-balance` it changes no figure: an archived account held what it held for
every bucket before it closed, and archiving posts that balance out to equity, so
it reads zero from the day it closed and needs no filtering to say so. Leaving it
out of those reports altogether took its money out of the months it was open too,
which is history the report had right the day before. So there the flag only
decides whether a row that is flat at zero across the whole window is listed —
and a currency with nothing left to list is left out entirely rather than coming
back as an empty section. Each row carries `archived`, so a closed account's
history is not mistaken for money still held.

The trial balance goes further and always lists archived accounts, whatever the
flag says: leaving one out would drop its side of the closing posting and keep
equity's, and the one report whose claim is that the rows total zero would stop
totaling zero for every date before the archive.

`bucket` is `none`, `week`, `month`, `quarter` or `year`. The default is
`month` for `net-worth`, `income-expense` and `cash-flow`, and `none` for
`categories`, `tags`, `balance-sheet` and `trial-balance` — so a `categories` report
asked for without a bucket comes back as one column covering the whole range,
not as a monthly series.
`accumulation` in the reply says which of the two questions the numbers answer:
`historical` is the balance a bucket ends on, `change` is what moved during it.
It also says what a row's `total` means. Movements add up, so on a `change`
report the total is the sum of the row's buckets; balances do not, so on a
`historical` one it is the balance the range closes on. Asking for more than 600
buckets is refused rather than served slowly.

A range that has not happened yet reports nothing: no buckets and no currencies,
with the range you asked for echoed back. Today's figures are never presented
under a future heading.

`buckets` gives each column's `start` and `end` clipped to the range you asked
for, so a range that opens mid-quarter reports a first column covering the part
of it you asked about rather than a whole quarter that came up short.

There is no total across currencies anywhere in the reply, and that is on
purpose. This ledger records no exchange rates. A single number spanning
currencies could only be built from the rates implied by transfers already made,
which says what those transfers cost, not what the money is worth now.

`cash-flow` needs one warning before you report it to anyone. It will not agree
with `income-expense`, and the gap is widest for whoever uses a credit card
most: a card purchase is an expense the day it is made, while the cash leaves on
the day the bill is paid, in a different bucket and under `financing`. Both
numbers are right and they answer different questions. Its rows are `operating`
(earning and spending), `investing`, `financing`, `internal` (between your own
spendable accounts, which nets to zero), `exchange`, `opening` and `adjustment`,
which is what was recorded to make an account agree with its bank. Spendable
means an account typed `checking`, `savings` or `cash`.

`get_account_register` lists one account's postings in date order with the
balance before and after each, plus the balance the window opens and closes on.
At most 200 postings in one call, so the reply fits the context it lands in; a
wider window is refused, with the count, rather than truncated, because a
register cut short would close on a balance its own last row does not reach.
The person's register in the browser lists up to ten thousand.
It is built for finding mistakes rather than for analysis: where a balance goes
wrong, this is the row it went wrong on. An archived account ends at zero and
the postings that closed it out to equity are in the list, marked `closing` in
`origin`; an account's first pair is marked `opening`, and comes before the rest
of its day however late it was put right. Each row names its entry's `payee`,
which is null on an opening or a closing.

Postings are never edited, so an entry changed since it was written is more than
one row, and only the first is a line on anybody's bank statement. The others
carry `adjustment`: `correction` where an edit put an amount, a date or an
account right, `reversal` where an entry was deleted or an archived account came
back, and `restore` where a deleted entry was put back. A row without it is what
the entry first put there.

`get_report_entries` lists what a figure on `income-expense`, `categories` or
`tags` is made of. Ask with the dates, accounts, tags and `includeArchived` the
report was asked with, the row's `key` as `row`, and its `currency`, and the
amounts add up to the figure exactly. For one column, ask with that column's
`start` and `end`. A split is listed as the part of it on that row. Leave `row`
and `currency` out for every row at once.

A year summary, such as one for a tax year from 6 April to 5 April, is
`get_report` with `categories`, those dates and `bucket: "none"`, and this for
the entries behind each line. It adds up what the person filed under each
category and knows nothing about what is taxable or deductible, so say that it
is not tax advice when you hand one over.

`get_account_statement` is one account between two dates as a bank would write
it: `openingBalance`, `moneyIn`, `moneyOut` as a positive amount,
`closingBalance`, and each entry with the balance after it. An entry corrected
since is one line at what it says now, and a deleted one is not there, which is
the difference from the register: the register shows every posting and is for
finding a mistake, and this is for reading or handing over. An account opened
inside the dates says what it opened with in `openedWith`, and one archived
inside them says what archiving moved out in `closedOut`, both apart from the
money in and out. On a loan, a payment is the part of it that reached the loan,
and `otherAccount` is the account it came from. On the account that paid it is one
line for all of it, with what went to accounts in `partAccounts`.

Both list at most 150 entries in one call and refuse more with the count, for
the register's reason.

## Saved filters

A person can keep what a page is narrowed to under a name, on Transactions and
on Reports, and open it again from its address. `list_saved_filters` returns
them, `page` narrows to one page's, and `create_saved_filter`,
`update_saved_filter` and `delete_saved_filter` keep them.

`filters` has the fields `list_transactions` and `get_report` take, under the
same names, so running one is passing them on. Take the dates from `range`
rather than from `preset`: a filter kept as `this-month` covers whichever month
it is, and `range` is the days it covers today. Two views are pages rather than
reports: `year-summary` is `get_report` with `categories` and one column, and
`account-statement` is `get_account_statement`, with the account in `accountIds`
as its `id`. One can be saved naming none or several, as the page asks for one
only when it is opened, so ask which.

`missing` lists accounts and tags the filter names that have been deleted. It
then narrows to less than its name says, so tell the person rather than running
what is left of it. Sending `filters` on an update replaces them whole.

A saved filter changes nothing in the books, and does not travel in a Simple
Balance file: it is about how somebody looks at a ledger rather than part of
one.

## Budgets

A budget sits over the ledger and never inside it. Nothing here writes a
posting, so a budget that is deleted leaves the books exactly as they were, and
no balance or report moves when one changes.

Amounts resolve in three steps. An explicit entry for the period wins, otherwise
the plan's rule says the amount — which for most plans is the fixed number on
it — otherwise the category is unbudgeted and the report says what was spent
against no limit.

A plan carries how it behaves as well as how much. `rollover` makes it an
envelope, where what a period does not spend belongs to the next one and an
overspend is owed by it, with `rolloverCap` holding that carry inside a number
in both directions. `targetAmount` with `targetDate` makes it a sinking fund,
which works out each period's figure from what is still needed and how many
periods are left. `targetRepeatMonths` beside them says the bill comes round
again, 12 for once a year, and `targetDate` is then any date it is due, past ones
included, which the others are counted from: what is left after one counts toward the next, what
it went over is added to the next, and the date the next one is due is worked
out when it is read and stored nowhere. `lookbackPeriods`, `percentOfPrevious` and `percentOfIncome`
each make it work its amount out a different way, and only one of them may be
named at a time. `priority` decides which budgets a short period funds first.
None of these is a mode anybody picks: the parameter is the choice, and
`get_budget_report` is where the worked-out figures appear.

`list_category_groups`, `create_category_group`, `update_category_group` and
`delete_category_group` handle one level of grouping over categories. A group
either holds a budget of its own (`standalone`) or is whatever its categories
add up to (`sum_of_children`), and that is declared when it is created because
both are defensible and the wrong one silently makes every figure on the page
wrong in the same direction. Put a category in a group with `update_category`'s
`groupId`; budget a standalone group by sending `groupId` instead of
`categoryId` to `create_budget_plan`. Deleting a group leaves its categories
alone and takes the group's own budget with it.

`list_budget_plans`, `get_budget_plan`, `create_budget_plan`,
`update_budget_plan` and `delete_budget_plan` handle the standing amounts. One
plan covers every period in its window, so a budget that runs all year is one
row rather than twelve, and nothing materializes the months nobody has reached.
Windows for one category, or one group, may not overlap. An update applies to
every period a plan covers, finished ones included, unless `appliesFrom` names
the period to change it from: then the plan ends before that period and the
answer is a new one from it, which keeps last March answering with what last
March intended and keeps whatever it had carried. Amounts already set for one
period stay as they are.

`suggest_budgets` is where a first set comes from: for each category and
currency, what the finished months averaged, with a month that spent nothing
counted as zero, the highest of them, and how many had any spending. Where a
category spends in only a few months of the year it also offers `fund`, a bill
to save up for, how often it comes round and the month to start saving in,
which is the next one where this month's bill is already paid. It writes
nothing. Pass what the person agreed to on to `create_budget_plans`, which
creates up to 500 together or none of them, and refuses naming the one it could
not create.

`get_budget_year` is one year at once: planned and spent for every month of
each budget, and what the finished ones came to. The year is the twelve months
named January to December, wherever this person's months start. Spending stops at today, so a
month still to come has its plan alone. A weekly budget belongs to no month and
is named in `leftOut` instead. A carry is worked out over at most 120 periods,
and `carryCutAt` is the day it starts from where a budget is older than that.

`get_scheduled_spending` says what is still to come in the period under way,
from recurring transactions and entries dated ahead. None of it has happened
and none of it is in a figure `get_budget_report` returns, so say "still to
come" and never add it to what was spent.

`get_forecast` projects the balances forward from the entries already in the
books and dated after today, and from the recurrences that have dates and
amounts. An occurrence an entry already stands for is counted once, a transfer
for the payment that is half of it included, and `datedEntries` says how many
entries each period holds. Nothing it returns is a balance: money dated in the
future has not moved, and a projection reported as a balance would make the
ledger claim something happened because somebody expected it to. Say
"projected". The projection uses those two alone unless `basis` asks for more:
`recurring_and_budgets` adds the part of each budget, a category's or a group's,
that neither covers, and `recurring_and_history` instead adds what recent
finished periods actually did — per category for spending, in total for income,
less whatever is already accounted for, over the window `lookback` names. The
current period is never part of its own average. Whichever basis is asked for,
`typicalSpending` and `typicalIncome` report the part of the total that came
from history, so an inferred figure can always be told from a scheduled one;
both are zero under the other two bases, which means the basis did not ask
rather than that the ledger does nothing. A recurrence with no amount comes back
in `unprojectable` rather than being counted as nothing.

`list_budget_entries`, `set_budget_entry` and `delete_budget_entry` handle a
single period, of a category or of a group that holds a budget of its own.
Use one for a one-time change, such as a larger food budget in December. Any day
inside the period names it.

`periodStart` in a reply is the period's name, always the first day of a calendar
month, quarter or year, or a Monday. `start` and `end` beside it are its first
and last day. The two starts differ for somebody whose month starts on another
day: with the 25th, the month named `2027-02-01` runs from 25 January to 24
February. So tell the person the days and never the name, and send back either.

`move_budget_amount` takes an amount out of one budget and puts it in another
for one period, both or neither, so the two still add up to what they did. It
is what to use when a category ran over, rather than two `set_budget_entry`
calls: it is one record, `list_budget_moves` lists it, Activity names both
sides, and `undo_budget_move` puts it back. No money moves between accounts.

`get_budget_report` is the figure anybody actually wants: what each budgeted
category was allowed and what it spent, period by period. A group's budget, and
the sum a `sum_of_children` group adds up to, come back in each period's
`groups`, beside the category rows rather than among them; a group's figure is
never added to its members', because it already is them or stands instead of
them. Spending is signed, so a refund is negative and lowers the category it
came back to. A category budgeted at two hundred and spent nothing on still
appears, because the report joins from the budget to the spending rather than
the other way. Whether a whole period is over or under is in its
`againstBudget`, which counts a group once and leaves out what nobody budgeted;
`spent` beside it counts everything. Figures stop at today where this person
lives whatever end date is asked for, and `asOf` reports the day used. A period
appears once per currency, and there is no total across currencies because this
ledger holds no exchange rate that is not one some transfer actually got.

`includeArchived` is on by default here and off everywhere else. A budget's
limit was never scoped to an account, so spending that ran through a card since
closed is spending the budget covered, and leaving it out makes a budget spent
to the penny read as underspent. Every other report defaults the other way
because an archived account's balance is genuinely closed out.

Reading a budget needs `ledger:read`. Setting one needs `ledger:write`, and
`ledger:stage` is not enough: a budget is a change to the ledger's own records
rather than a proposal about money, which is the same line categories already
sit on. Budgeting an income category is refused, because it has no spending for
a limit to be compared against.

## Staged transactions

The review queue in front of the books. Nothing on it has been posted and nothing
on it counts, which is what `ledger:stage` exists to reach.

`list_staged_transactions`, `get_staged_transaction`,
`create_staged_transaction`, `update_staged_transaction`,
`delete_staged_transactions`, `commit_staged_transactions`, and
`bulk_edit_staged_transactions`. Reading the queue is part of `ledger:read`, so
`list_staged_transactions` and `get_staged_transaction` need nothing more than
that. The four that change a row take `ledger:stage`, which is the scope to
grant an agent you want proposing work rather than posting it, and the commit
takes `ledger:write` because it is what puts the row in the books.

A staged row is a draft. Nothing about it affects a balance or a report until it
is committed, so an agent holding only `ledger:stage` can propose any entry and
post none. Each row says three separate things about whether it repeats
something:

| Field | Means |
| --- | --- |
| `duplicateOfId` | A committed transaction it matches on the same day, the same payee, the same account and the same amount. This is the strict test, and it is the one that refuses a commit. |
| `likelyDuplicateOfId` | A committed transaction that looks like the same money without matching that exactly: same account, same direction, same amount, within three days. Payee and category are ignored, being the two most likely to differ between a bank's record of a purchase and yours. Advisory — it does not refuse anything. |
| `repeatsStagedRow` | Another row still waiting in the queue says the same thing: it has the same bank reference, or it moves the same money on the same day for the same payee. A payment that is half of a waiting transfer repeats that transfer. |

`repeatsStagedRow` is only worked out by the list. `likelyDuplicateOfId` is
worked out by the list and, on the row you asked about, by
`get_staged_duplicate`. Everywhere else both come back `null`, meaning "not
compared" rather than "no".

`validity` filters the list to `valid`, `invalid`, `duplicate` or `transfer`.
`duplicate` covers all three of the above, so one filter finds everything worth a
second look, and `transfer` finds the rows whose other half is here (see
[Two halves of a transfer](#two-halves-of-a-transfer)). `importBatchId` scopes it
to one imported file and `recurrenceId` to one recurring transaction.

`get_staged_duplicate` opens a row beside the one thing it repeats, which is what
the browser's side-by-side review reads. The pair comes back oldest last, whichever
of the two you asked about: a committed transaction is always `second`, and of
two staged rows the older one is. `second` is `null` when nothing matches
anymore. Each side names its `kind` and fills either
`staged` or `committed`, never both.

A row with no category may carry `suggestedCategory`: the category's `id` and
`name`, and `entryCount`, how many of the payee's latest entries were looked at.
It is there when those entries, three at most, are all filed under that one
category. It is not in the draft and the row is still uncategorized. To use one,
put its `id` in the draft with `update_staged_transaction`, or name it at the
commit with `suggestedCategories`, a map from the row's id to the category's.
Ask the person once for the whole selection rather than row by row, and leave
the field out if they would rather not. A commit with `dryRun: true` answers
with what is suggested for each row now, which is what to ask about if the rows
were listed a while ago. `suggestCategories: false` in `set_preferences` turns
suggestions off.

Resolving a duplicate means editing one side or dropping one. Only a staged side
can be dropped: a committed transaction is already in the books, so the copy to
remove is the one that has not been recorded yet.

Committing is explicit: name the ids and the version you last saw for each.
A row that fails validation, or that repeats another row in the same selection,
refuses the whole batch rather than committing part of it. `dryRun: true` tells
you what would happen without doing it.

## Two halves of a transfer

A card payment is on the checking account's statement and on the card's. Bring
in both and there is a withdrawal and a deposit: every balance is right, and
income and spending are each too high by the payment. Joining the two makes the
one transfer they are.

| Tool | Does | Scope |
| --- | --- | --- |
| `get_transfer_matches` | Lists what could be the other half of one waiting row | `ledger:read` |
| `propose_transfer_join` | Asks for a join, for the person to commit | `ledger:stage` |
| `join_transfer` | Makes one transfer of the two | `ledger:write` |
| `decline_transfer_match` | Records that two are not a transfer, so they are not offered again | `ledger:write` |
| `get_transfer_join` | Reads both records a transfer was made of | `ledger:read` |
| `undo_transfer_join` | Gives both records back | `ledger:write` |

`list_staged_transactions` with `validity: "transfer"` finds the rows to look
at: the same amount and currency, the other way around, on another of the
person's accounts, within ten days. The other half may be waiting too or may be
in the books already. `get_transfer_matches` shows every one that fits and picks
none. `alsoFitsCount` says how many other waiting rows the same record would fit,
and more than none is a reason to ask. `wider: true` adds the pairs somebody
turned down and records in another currency, where the amounts prove nothing.

Joining to a transaction in the books changes that transaction, and is refused
for whatever `update_transaction` would be. Joining two waiting rows leaves one
waiting transfer. The transfer keeps the date and payee of the transaction in
the books, or of the money leaving, and both banks' references, `externalId` and
`destinationExternalId`, so either statement imported again is found to be here.
Two currencies keep their two amounts, and no rate is worked out.

A loan's own statement has only the principal of a payment. Its line matches that
leg, and `splitTotal` on the match says it is one part of an entry of that much.
Joining keeps the split as it is and gives the leg the lender's reference. It does
not make a transfer of the entry. Two legs in one account take a line each, or one
line for both.

`joinId` on a staged row or a transaction says it was joined and names the join.
Undoing puts the waiting row back in Staged and the other record back as it was
before. A change made to the transfer since goes with it. An edit that would
make a joined transfer a deposit or a withdrawal, or move it off the account the
other record was on, answers `CONFLICT` with the `joinId` to undo first.

## Proposed changes

A staged row is a new entry. A proposed change is about an entry that is already
in the books: the agent asks, the person decides, and nothing moves in between.
It is what `ledger:stage` is for when the answer to "these six months of
groceries are filed wrong" is not a new transaction.

| Tool | Asks for | What it would do directly |
| --- | --- | --- |
| `propose_transaction_update` | A change to one transaction, split or not | `update_transaction` |
| `propose_bulk_edit` | The same change to many | `bulk_edit_transactions` |
| `propose_bulk_delete` | One transaction or many deleted | `bulk_delete_transactions` |
| `propose_category_merge` | Categories made one | `merge_categories` |
| `propose_payee_merge` | Spellings of a payee made one | `merge_payees` |
| `propose_transfer_join` | Two halves made one transfer | `join_transfer` |

Each takes what the direct tool takes, an `idempotencyKey`, and an optional
`note` of up to 1,000 characters. The person reads the note beside the change, so
use it for why: the receipt it came from, or which entry one repeats.

A proposal is checked when it is made, as the direct tool would check it. One
that could not be made is refused to you, with the same error, and one that
would change nothing is refused too. It is checked again when it is committed.

`list_proposals` returns what is waiting, oldest first, and `get_proposal` reads
one as it would land now: each transaction with every field that would be
different, before and after, or what a merge would fold together and how many
transactions each source holds. It lists at most a hundred transactions and
says `transactionsTruncated` when there are more; the browser shows them all.

If something a proposal names has been edited, deleted or restored since, it is
out of date. `get_proposal` says `stale: true`, and committing it answers
`STALE_VERSION` and leaves it where it is. Read the transaction again and
propose again if the change still makes sense.

`commit_proposal` needs `ledger:write`. It makes the change whole or not at all,
and the proposal is gone from the list once it has. Read it to the person and
get a yes first; a merge has no undo. If the change would make an entry look
like one already in the books it is refused with `DUPLICATE`, and
`allowDuplicate: true` commits it anyway once the person has said they are two
different entries. `discard_proposal` drops one without making it. The person
does both on the Staged page, where proposed changes are listed above the queue.

A proposal names at most 500 transactions, because it lands in one piece. A
filtered selection that matches more is refused with the number it matched:
propose it in parts, such as a few months at a time, and each can be committed
or discarded on its own. Two hundred can wait at once.

A proposal is not a posting and is in no balance or report. Making one,
committing one and discarding one are each in the audit history, and a Simple
Balance file does not carry the ones still waiting.

## Imports

`preview_csv` reads a file's headings and first rows without staging anything,
and says everything the import page works out from the file, so an agent and a
person importing one file start in the same place.

Two kinds of file need no `mapping`. `simpleBalanceExport` is true for one
carrying every column a Simple Balance export writes, and `readsItself` for one
from Firefly III, which names two accounts on every row. `program` names the
program that wrote a file, for one of the five whose exports are recognized,
with a sentence in `leavesOut` to pass on to the person.

For any other file, start from the entry in `remembered` for the account the
rows are going to: how that account's last file with the same headings was read.
Another account's may have its signs the other way round, so leave those alone.
An entry with an `accountColumn` is for a file that names its own accounts.
Where there is none, start from `suggestedMapping`. That one is a guess, so
check it against `rows`.

What the file leaves open is yours to ask the person about:

- `dateFormats` with more than one entry. The file does not settle the order,
  and `dateExample` is a date in it that reads two ways, or null where its dates
  are in no one order. `stage_csv` refuses the file until you send `dateFormat`.
- `decimalSeparators` with more than one entry. Unlike the dates this is not
  refused, and a point is assumed.
- `neverNegative`. No amount has a minus and nothing else says which way the
  money went, so without `positiveAmount` every row is staged as money in.
- `feeColumn`, a column of fees the guess leaves out. Whether the amounts
  already include them is not in the file. Mapped as `fee` with a `feeCategory`,
  each becomes an entry of its own.
- `statusValues`, with how many rows have each and whether it is money that has
  moved. `statusMoved` in the mapping is the list to bring in.

Send `mapping` with a preview to have these answered for the columns you mean to
use rather than the ones guessed. `linesAbove` is what the file had above its
headings, which is not imported and is often the account and the dates.

`list_import_batches` lists the imports that still have rows waiting on Staged
transactions. A batch leaves this list once all its rows are committed or
discarded, so an empty result means the queue is clear rather than that the
import failed. The id is what scopes a staged listing or a bulk edit to one
file, which is how a whole import gets corrected at once.

## Recurring transactions

`list_recurrences`, `get_recurrence`, `create_recurrence`, `update_recurrence`,
and `delete_recurrence`. The two reads take `ledger:read`; the three writes take
`ledger:write`, which is where template editing already sits. A recurrence is a
template plus a standing instruction to keep proposing after the conversation
has ended, so nothing short of full write access can leave one behind.

A recurrence proposes and never posts. On each due date it writes an ordinary
staged row and somebody commits it from the queue like anything else. The row
carries two dates: `occurrenceDate` is where it sits in the schedule and never
moves, and the draft's `date` is where the weekend and month-length policies put
it. With the default `allow` policy they are the same day. The shape refuses a `date`, a `templateId` and an `externalId`:
the schedule supplies the date, and a bank reference copied onto every proposal
would make the next real import of that row look like one already seen.

The schedule is a frequency, an interval, an anchor date, and a policy for each
kind of awkward date. Monthly and yearly may name a relative day instead of a
day of the month. `position: { ordinal: 2, weekday: 2 }` is the second Tuesday,
and ordinal `-1` is the last one. There is no fifth ordinal, because a month has
four of some weekdays and five of others; anybody who means the fifth means the
last. `monthPolicy` decides what a schedule anchored to the 31st does in
February, and `weekendPolicy` decides what happens when a date lands on a
Saturday or Sunday. **A business day means Monday through Friday. Holidays are
not modeled**, so a proposal can land on one.

Two refusals worth knowing before you hit them. A daily schedule of one or two
days cannot use either business-day policy: a policy moves a date up to two
days, so two occurrences would land on one, and the queue refuses to commit rows
that alike. Three days apart is the first gap that survives. And a split needs
an amount on the recurrence, with legs that add up to it exactly, unlike a
template, where the amounts are left blank and filled in on use.

Updating merges the schedule rather than replacing it, so changing the frequency
does not silently reset the policies, and the merged result goes back through
every refusal above. `list_recurrences` reports what each one has proposed,
committed and discarded, and an `overdue` flag: overdue with nothing proposed
means whatever runs the schedule has stopped.

Nothing is ever proposed dated before the day the recurrence was created, so an
anchor set years back fills in no history, and moving it back later does not
either. Deleting a recurrence leaves every row it proposed alone; those rows
keep its name, so a queue entry can still say where it came from. To find them,
`list_staged_transactions` takes a `recurrenceId` filter. It takes a `clientId`
too, for the rows one agent put there.

`notifyOnCreate` sends an email when the scheduler proposes from this recurrence.
One message per proposal however many rows it holds, sent to the address on the
account, naming the dates and pointing at the queue. It says nothing on a tick
that proposes nothing, and nothing at all on a deployment with no mail server —
the setting is still stored, so it starts working when one is configured. It is
set beside the schedule rather than inside it, so changing the notice does not
look like changing the dates.

## Transaction templates

`list_transaction_templates`, `get_transaction_template`,
`create_transaction_template`, `update_transaction_template`,
`delete_transaction_template`, `bulk_edit_transaction_templates`, and
`bulk_delete_transaction_templates`.

A template is a saved starting point for a transaction, not a record of one: it
posts nothing and moves no balance. Its draft is partial on purpose, and a field
it does not carry is one to fill in each time. Reading them is how you record
something the way this person usually records it rather than guessing at their
shape.

Every field is optional, including the type: only the name identifies a
template. A field it does not carry is one the form leaves alone, so applying a
template to an entry that already exists changes only what the template names.

One key the draft refuses rather than ignores: `externalId`, the reference a
bank statement row was imported under. Copied onto every transaction made from
the template, it would make the next real import of that row look like one
already seen. A `date` and a `categoryName` are both stored, and each behaves
the way it does on a transaction once an entry is made from the template, not
before: an absent date means the day the template is used, and a category name
is stored as typed, then matched case-insensitively against the categories
there are and created only if nothing matches — when the entry is written,
never when the template is saved.

**Using a template is copying its draft.** There is no "apply" tool, because the
browser has no such request either: its form copies the draft in and saves an
ordinary transaction. So copy the template's `draft` into `create_transaction`,
or into `create_staged_transaction` to propose it, fill in what it leaves out —
an absent date is today — and set `draft.templateId` to the template's id. A
transfer template stores its figure as `amount`, which a transfer entry sends
as `sourceAmount`, so rename it on the way. Without `templateId` the entry is
written all the same but the template does not count it, and its page never
lists it.

`list_transaction_templates` reports how many committed transactions and how
many staged rows came from each template, and the two added together, the same
three numbers `list_categories` and `list_payees` give. `list_transactions`
takes a `templateId` filter, which is how you read back what a template was
actually used for. A transaction records the template it was started from in
`templateId`; it is provenance and changes nothing about the entry, and a
template that is deleted simply stops being counted rather than taking its
transactions with it.

Updating replaces the draft whole rather than merging, so a field left out of
the new draft is dropped. The account and category a template names carry no
foreign key, so a template outlives them and holds an id that is resolved when it
is used and dropped when it no longer resolves.

The two bulk tools change many at once, atomically. Each names every template
outright with the version it was read at, so one template that moved underneath
refuses the whole call rather than overwriting it; there is no filtered
selection and no fingerprint, because a person can hold two hundred templates
and naming them all is cheaper than describing them. The patch is three-valued:
a key left out leaves that field alone, a value sets it, and `null` clears it
back to blank so the person fills it in on use. An empty string is refused
rather than read as a clear. Changing `type` drops whichever account side the
new type cannot hold, and only then: a patch that does not mention the type
leaves both sides alone, because it never asked about them. Setting a side the
type cannot hold is refused instead, and names the templates that could not take
it, as is a received amount on anything that is not a transfer. A transfer is
filed under nothing, so a new category leaves the transfers in a selection as
they are, and changing `type` to `transfer` drops the category a template had.
References are checked only where the patch introduces them, so a template
naming an account since deleted can still have its payee changed. A row whose
next draft matches what it already holds is left alone and not counted in
`changedCount`.

A template can also carry a reminder, as `notification`, and null is none. It is
a recurrence's schedule with two differences: a `time`, as `HH:MM` on the
person's own clock, and a `frequency` that may be null, which is a reminder that
happens once on its `anchorDate`. A one-time reminder refuses `interval`, the
two policies and `position` rather than ignoring them, because a reminder
arriving on a day nobody chose is worse than a refusal. `repeats` in the reply
is `frequency` not being null, said outright.

The reminder asks and never writes: a template is filled in by hand, so the mail
points at the template and records nothing. `nextNotificationDate` is when the
next one goes, and null means nothing further is owed — which for a one-time
reminder is how it says it has already been sent. A backlog collapses into one
message, so coming back from a week of downtime brings one reminder rather than
seven.

On an update, `notification` left out keeps whatever is stored and null removes
it. Given a new one it replaces the old one whole rather than merging, because
the rule is refused or accepted whole: a stored monthly rule merged with an
incoming null frequency would be a one-time reminder still carrying a month
policy. Deleting the template deletes the reminder with it.

## Payees

`list_payees`, `list_duplicate_payees`, and `merge_payees`. There is no payee
record to fetch: a payee is text on a transaction, read back out of committed
and staged entries, so MCP and the browser share one spelling and one audit
trail.

The two listings answer different questions. `list_payees` is every spelling the
ledger holds, one row each as it was typed, which is why one store entered two
ways is two rows. `list_duplicate_payees` groups the spellings that collide once
Unicode form, whitespace and case are normalized, and that normalization is the
server's own rather than something an agent can reproduce from the spellings.
Reach for the grouping before a merge, and for the flat list when you want
everything. `list_payees` takes a `search`, matched against each spelling's
normalized form, which is exactly how the Payees page narrows its list as
somebody types, so "acme co" finds "ACME  Co" on both.

## CSV

`export_transactions_csv` writes the round-trip format: a file it produces reads
back into another ledger, or a fresh install, as the same transactions,
including their splits, which travel by category name. It takes the same filters
`list_transactions` does and exports the whole matching set rather than a page,
up to 100 transactions and 60,000 characters in one call — long notes reach the
second first: more is refused with the limit rather than cut short, so export a
date range at a time. The person's download from **Import
and export** carries up to 100,000.
A deleted entry is never exported whatever is asked for, because the format has
no column to say an entry is void and reading it back would raise the amount
from the dead. The reply carries the text as `csv`, with `rowCount` and the
`fileName` the browser saves the same download under, dated by today where the
person lives.

`stage_csv` accepts the same payload the browser import does, bounded by
`CSV_MAX_BYTES` and `CSV_MAX_ROWS`. The MCP request envelope allows extra room
for JSON string escaping, while the decoded CSV is still measured against the
real limits.

`defaultAccountId` is the account every row is posted against. With nothing else
sent, no account is read out of the file: a transfer in one of our own exports
needs two accounts and an import names one, so it stages with everything else it
carries and an issue asking for both.

`accountColumn` reads each row's own account from a column of the file, by name.
Call `preview_csv` first. It answers with the column it would use, and in
`accounts` every name in the whole file with what it lands in: `existing` with
the account's id, or `undecided` with a sentence saying why nothing matched.
Ask the person about each undecided one, and check the matches with them, since
two banks can use one name. Then send `accountDecisions`, one for each name to
settle or to send elsewhere:

```json
[
  { "key": "Chase Visa", "action": "match", "id": "…" },
  { "key": "Brokerage", "action": "create", "type": "investment", "currency": "USD" },
  { "key": "Old card", "action": "leave_staged" }
]
```

Creating one needs `ledger:write`. It opens on the earliest row naming it, or on
`openingDate`, at zero or at the balance the file says it started with, which
exports from Firefly III, Actual and YNAB do. It is in the audit log as
`create_from_csv`. A stage with a name still undecided is refused and writes
nothing; a dry run lists them.
`defaultAccountId` is then optional and takes only the rows that name no
account. A transfer in our own export arrives with both sides, and one that
another file already brought is left out and counted in `skippedCount`.

**With no account here for a file to go to, open one with it.** Send
`newAccount` instead of `defaultAccountId`, and ask the person for all three:

```json
{ "name": "Everyday checking", "type": "checking", "currency": "USD" }
```

It needs `ledger:write`, opens on the file's earliest row or on `openingDate`,
and starts at zero or at the balance the file gives. Its id comes back in
`referenceResolution.accounts`, under an empty `inputName`. Send one or the
other, never both. `stage_statement_file` takes it too.

Choose one that is neither archived nor frozen; `list_accounts` reports
both. Staging onto either is not refused, because the rows can still be given
another account in the queue, but every row is stored with an issue saying why
it cannot be committed, and `validCount`, `invalidCount` and `sample` — a dry
run's included — say so before anything is stored, in the same words.
`duplicateCount` is how many of the valid rows look recorded already, or repeat
each other, and those rows in `sample` have `possibleDuplicate`. Tell the person
the number before staging. A payee the file spells several ways is filed under
one, with the others in `renamedFrom`.

The reply's `leftOut` counts what was not staged and `rowCount` does not
include: rows whose status says the money has not moved, a starting balance of
nothing or of what the account here already opens with, and rows with neither a
date nor an amount. Say so to the person when it is not nothing. Any other
starting balance for an account already here is staged like a row, since the
account's balance would be out by that much without it. The total Actual writes
beside the parts of a split is neither staged nor counted. A row in another
currency than its account is staged, with an issue that says which.

A CSV names its categories by name, and matching them to the ones this ledger
already has needs no permission. Making one does. Creating a category, bringing
an archived one back, or widening what kind of entry it may carry are changes to
the ledger's own records, so they need `ledger:write`; with only `ledger:stage`
the row is staged under the name it came with and the entry in
`referenceResolution.categories` comes back as `deferred` with a null
`categoryId`. Committing the row, which needs `ledger:write` anyway, is what
makes the category.

With `ledger:write` each one is written to the audit log as `create_from_csv` or
`update_from_csv`, so they are visible in Activity and can be merged or deleted
afterward.

## Files from a bank or another program

QIF, OFX, QFX and camt.053 XML, each of which states its own fields, so there is
no mapping to choose. Pass the file's text; which of the four it is, is read from
it.

`preview_statement_file` writes nothing. It answers with the `format`, the first
rows, and:

- `accounts`: every account the file names, usually by its number, with what it
  lands in. One you have been asked about before is matched to where its rows
  went last time. Ask the person about each `undecided` one, as for a CSV.
- `rowsWithoutAccount`: the rows that name none, which is every row of most QIF
  files a bank writes. `defaultAccountId` takes them, or `newAccount` opens an
  account for them.
- `dateFormats` and `decimalSeparators`: how a QIF may be read. **More than one
  means the file cannot say**, and `dateExample` or `amountExample` is a value
  that reads two ways. Ask the person. Staging is refused until you send the
  answer.
- `leftOut`: investment lines, which this ledger does not keep, and pending
  ones, which the bank sends again once they are booked.
- `endsEarly`: only there, and `true`, when an OFX, QFX or camt.053 file stops
  before its document does, as a download that was cut off does. Tell the person,
  and to download it again if anything is missing. What it holds can still be
  staged, and `stage_statement_file` answers with it too. It is never said of a
  QIF, which has no mark at its end.

`stage_statement_file` puts the rows in Staged. `accountDecisions`,
`defaultAccountId`, `newAccount`, `dryRun` and `idempotencyKey` mean what they mean on
`stage_csv`, and so do the limits and what `ledger:stage` may do. An account it
opens starts with the balance the file says it had before its first line. A line
an earlier statement already brought is left out and counted in `skippedCount`,
so overlapping downloads are safe to stage. A transfer that both accounts in the
file show becomes one row.

`export_statement_file` needs only `ledger:read` and writes the ledger, or the
accounts and dates you name, in one of the four, for a program that opens
nothing else. It leaves things out, and which depends on the format, so tell the
person before they rely on it: only `qif` carries categories and splits, only the
other three carry currencies and a reference for each line, and none carries
notes. A currency without a three-letter code goes only into a QIF. Quicken opens
a `qfx` only with the id of a bank it knows, in `quickenBankId`. The limits are
those of `export_transactions_csv`. To move or keep a ledger, use
`export_ledger_file` instead.

## The Simple Balance file

`export_ledger_file` writes the whole ledger, or some of its accounts, as one
JSON document in the `simple-balance-ledger-1` format: accounts, categories and
groups, entries with their splits and both sides of every transfer, templates
with their reminders, recurring transactions, budgets, rows waiting in Staged
transactions, and the person's settings. Records name each other by name rather
than by id, so the file means the same thing in another copy of Simple Balance.
It is the format for moving a ledger between copies — from our cloud app to a
copy you run yourself, or back — and a CSV is still the format for a
spreadsheet or another tool. `preview_ledger_file`, `add_ledger_file` and
`move_ledger_file` read one back into this ledger, below, and [Moving a ledger
between our cloud app and a copy you run
yourself](#moving-a-ledger-between-our-cloud-app-and-a-copy-you-run-yourself)
puts the four together.

It takes the same selection the export section of **Import/Export** builds.
`kinds` says which kinds of record travel whole, and a record of a kind left out
still travels as a reference — a name, and what is needed to find it — wherever
something in the file names it. `accountIds` narrows the file to those accounts,
archived ones included, and the entries touching them, each once, so a transfer
between two of them is one entry; with accounts chosen, `kinds` may name only
`accounts`, `categories`, `entries` and `deletedEntries`, and `categories` means
only the ones those entries name. `history` adds the activity log, which nothing
reads back. An account id that is not one of this person's is `NOT_FOUND`.

`start` and `end` narrow the entries by their date and the activity history by
the days its events happened where the person lives. With entries in a range,
every account the file carries whole also carries what its postings held the
day before `start` as `carriedForward`, whenever it was opened, so the file
still adds up. Without dates, an account carried whole also carries the times it
was reconciled and which entries were ticked each time. A move brings those
back; adding a file does not, and says how many it left. Each
account's `balance` is a check as of `throughDate` — today, or `end` when that
is earlier — and is left out when entries were not asked for, or when the
range starts after today, because nothing in it has happened yet.

The result is the file as text in `ledgerFile`, exactly what the browser
downloads, with `rowCount` and the `fileName` the browser would save it under.
Pass the text on unchanged: those bytes are what a later import will check. A
call carries at most 10,000 rows — entries, staged rows, budget amounts and
history events together — at most 4 MiB of notes, split legs, staged rows and
activity history among them, and at most one import part's 16 MiB in all, so
the file is always one `add_ledger_file` takes as it is. A larger one is
refused with both numbers in the details and a sentence saying which way out
works for what was asked, usually a date range at a time. Staged rows and budget
amounts have no date to narrow them by, so a queue or a set of budget amounts
over 10,000 cannot leave through the tool: the browser's download allows
100,000 rows and 16 MiB of that content, and carries them.

### Adding a file to this ledger

`preview_ledger_file` reads a file, or one part of one, against this ledger and
writes nothing. `add_ledger_file` does what the preview says. Both take the
file as the text `export_ledger_file` returned, in `ledgerFile`, so a file from
another copy passes straight through an agent with nothing re-encoded.

Records that are not transactions — accounts, categories and groups, templates,
recurring transactions, budgets — are created at once when nothing here is like
them, and a record already here that is the same in every field the file
carries is used with nothing asked. One already here under the same name that
differs is a `duplicate`, and a record the file only names that nothing here
answers to is `missing`. Each of those needs a decision before anything is
written, and its `choices` say exactly which it takes; send nothing for a
record whose `choices` is empty.

- **A duplicate** takes `use_existing`, `skip` or `rename` with a `name`. An
  account in another currency can never be the one here, and a recurring
  transaction is never named by anything else in a file, so both offer only
  `skip` and `rename`. A budget plan that overlaps a different one here offers
  only `skip`: nothing here is ever replaced.
- **A budget's amounts** are decided once per budget, under the key the preview
  gives it, such as `category:Groceries|EUR|month`. Where some periods differ
  here and others are new, `use_existing` keeps the amounts here and adds the
  new ones and `skip` leaves all of the file's out; where none is new, `skip`
  is the only answer. `periods` says how many are new, already here and
  different.
- **A missing record** takes `match` with the `id` of one here — the preview's
  `here.ids` maps each of this ledger's keys to its id — `create`, or
  `leave_staged`. `match` is offered only where something here could be chosen,
  and for an account only one in the same currency is accepted. A group offers
  `skip` instead of `leave_staged`, because nothing staged names a group, and
  its categories then come in without one. A template the file only names is
  never asked about: its provenance is dropped. `create` takes a `name` where
  the record's own is taken here, and for an account an `openingDate`: one
  created from its name alone opens at zero, on the first day the part names
  it unless you send the earliest day across the whole file, which keeps it
  the same whichever part creates it.

`add_ledger_file` refuses with `VALIDATION_ERROR` and the preview's
`plan.problems` in `details.issues` until every such record has a decision, and
then writes all of it or none of it. Each problem names its record by `kind` and
`key` and carries the numbers its sentence states as fields. No record here is
ever changed by an import. The settings are the one exception, and only when
asked: where this copy has chosen its own settings and the file's
differ, `preferences` must say `file` or `keep`, and `file` replaces the
settings chosen here. That is why `add_ledger_file` is annotated destructive:
confirm `file` with the person, and `set_preferences` puts their own back. Where
nothing was chosen here, the file's are used.

Entries go to Staged transactions like any import, as complete drafts wherever
every name resolves, with both sides of a transfer filled in. Each carries the
id it was first written under, its origin, and an entry or staged row whose
origin is already here — as an entry, deleted ones included, as a row waiting
in Staged, or as a row that waited and has since been committed — is skipped
and counted, never staged twice and never flagged as a duplicate. So a transfer
in two accounts' files lands once, and a file added a second time stages
nothing. Two entries with different origins are never duplicates of each other,
at stage, at commit, on an edit or a restore, or in a bulk edit; one without an
origin is compared as it always was. Deleted entries are not added, and
`plan.rows.deleted` counts them.

On a plan that keeps a limited number of accounts in use, `plan.places` says
how many new accounts the file brings and how many of them have to arrive
archived; name them in `arriveArchived`, which nobody fills in for you.
Accounts archived where the file came from arrive archived anyway. Their entries
still stage, and wait until the account is restored into a free place. Archiving
or deleting an account in use is what frees one; nothing a tool sends changes
the limit.

A part carries at most 10,000 entries, staged rows and budget amounts, and at
most 10,000 accounts, categories, groups, templates, recurring transactions
and budgets, and `export_ledger_file` returns one part a call. A larger file
from the browser's download is cut into parts by the import page; sent by an
agent, each part goes in its own call with the same `decisions`,
`arriveArchived` and `preferences` and its own `idempotencyKey`, and `part`
saying which it is. An agent handed a whole download larger than one part has
to cut it the way the page does, and the refusal it meets says how: every part
carries every record section whole, the entries go across the parts in date
order with `budgets.entries` and then `staged` after them, the activity
history goes in no part, and only the last part keeps each account's
`balance`. A decision about a record that needs none in a given part —
because an earlier part created it — is passed over there. A part that failed
is sent again; one that succeeded replays its answer. Adding creates records
rather than proposing them, so `add_ledger_file` needs `ledger:write`, and the
preview, which writes nothing, needs only `ledger:read`; with `ledger:stage`,
`stage_csv` is the import there is.

### Moving a file straight into the books

`move_ledger_file` writes a file's transactions straight into the books rather
than into Staged. It is offered only while every transaction here, deleted or
not, and every row waiting in Staged came from a Simple Balance file — a new
ledger, a fresh install, or one part-way through a move — and the preview says
whether this ledger qualifies in `move.qualifies`, with the sentence why not in
`move.reason`. Once a transaction has been typed or committed from a CSV here,
a move is refused and `add_ledger_file` is the way in. A row waiting in Staged
that did not come from a file stops a move only until it is discarded:
`move.stagedRows` counts them when they are all that is in the way, and the
refusal says to discard them with `delete_staged_transactions` and preview
again — not to commit them, which would make them transactions and end the
move for good.

It takes exactly what `add_ledger_file` takes, and the preview's `movePlan` is
the same file planned for it, as a whole file or as the last part of one: read
its `problems`, `records` and `choices` rather than `plan`'s. A part before the
last also leaves its recurring transactions to the last, which the move's
result counts in `plan.move.recurrencesDeferred`. Four counts in the preview's
`rows` are there for a move: `deletedAlreadyHere`, `waiting`, `alreadyHereOn`
(by the file's account keys) and `heldHere` (by this ledger's). Records are
matched and decided as an add decides them, with fewer choices:

- An account or a category any of the file's transactions names has to come
  in, so leaving it out or leaving it for review is not offered; the question
  carries how many transactions name it as `count`.
- An account here whose opening differs from the file's cannot stand in for
  it, because its balance would never come out — except in a file exported
  for a date range that starts partway through, where using the account an
  earlier range brought is how the ranges add up.
- An account here that holds transactions this file did not bring cannot
  stand in for it either; one the same in every field then takes only another
  name, and the question carries how many as `held`. That question is asked
  only of a whole file, because a part's preview counts what the earlier
  parts brought as from elsewhere: answer it from a preview made before the
  first part goes, and send the same decisions with every part.

A move is refused before anything is written, with the problem first in
`details.issues` and its numbers as fields, while one of the file's
transactions waits in Staged from an earlier add of it (`movePlan.move.waiting`;
commit or discard those rows first), while a transaction is on an account
frozen here, while an account the file would bring in new already has some of
its transactions here on another account from a file brought in before (moving
one account's file after another's whose transfers came with it — add the
file instead), or while a category here would make one of them both income and
spending, which names the first such transaction by its `origin`, `date` and
`amount`.

Every transaction is written. A deleted one is written and deleted again, so it
is history here as it was there and nets to nothing; Activity says it arrived
deleted. An account archived where the file came from arrives archived at the
instant it was archived there, or today where the file names a later one, with
its transactions in it, and closes on that day; one named in `arriveArchived`
closes today, and restoring it into a free place posts its balance back. A
reminder already sent stays sent, and a recurring transaction starts proposing
after the last occurrence it decided; recurring transactions are created by
the file's last part only, so nothing they propose reaches Staged while a move
is under way. The file's own staged rows go to Staged as they do in an add.

A transaction's other half lands where the categories here say. Where a
category's kind changed after a refund was filed under it, that refund counts
as income here rather than as money back on spending, or the other way round;
`movePlan.move.drift` says how many and how much, by currency and by the
direction they were entered in (`type`). Account balances are unaffected.

The part carrying the file's balances — the last one — is held to them before
it is written: every account the file carries whole must come out holding, as of
`throughDate`, what the file says it held, its closing postings left out.
`movePlan.move.checks` lists the balances, and two are not compared: an
account archived where the file came from whose balance there is zero, and one
that opens after the file's last day with money from before its first. An
account that does not come out refuses the part with `CONFLICT`, naming it,
both figures and the difference in `details`, with every account that disagrees
in `details.issues` and how many as `count`, and nothing of that part is
written. The message says what to do: send an earlier part that is not in yet,
move the file for the days before this one first, or — where the account here
holds transactions that are not in the file — rename it with `update_account`
and preview again, or add the file instead. Where it holds some of this file's
transactions as an earlier copy of the file had them, only the person can
reconcile them: a move passes over a transaction already here rather than
changing it, so it is not a way to keep two copies in step.

Send the parts in order, the same decisions with every part and a fresh
`idempotencyKey` for each. A part is checked before any of it is written, and a
transaction the ledger refuses refuses the part, naming the transaction by its type, amount,
day and payee, with its `origin`, `date`, `payee` and `amount` in `details`. A
part sent again with its key replays; sent again under another key it finds
everything already here and writes nothing. The result says what the part
`written` and `skipped`, how many archived accounts it closed, and `balances` —
`checked` and `notCompared` — on the last part, or `null` on the rest.

What a move writes comes out only by deleting each transaction and record, so
the tool is annotated destructive: confirm with the person first. It needs
`ledger:write`.

### Moving a ledger between our cloud app and a copy you run yourself

Both run the same software, so a ledger goes either way the same way, and an
agent connected to both can carry it across. It needs `ledger:read` on the
copy the ledger is leaving and `ledger:write` on the one it is going to, and
both copies have to run 0.2.2 or later.

1. **The person starts the ledger it is going to**: a sign-up on our cloud
   app, or a copy they run themselves, set up and signed in to. Nothing is
   typed or imported there first, or it no longer takes a move.
2. **Export it** from the copy it is leaving with `export_ledger_file`, its
   `kinds` naming every kind but `history`, which nothing reads back. One call
   carries up to 10,000 rows. A ledger larger than that is exported as
   consecutive date ranges with `start` and `end`, and only the latest range's
   `kinds` name `recurrences`: a range is a file of its own, its recurring
   transactions are created as it lands, and one could propose a row into
   Staged before the next range arrives, which would end the move. A file with
   dates leaves out what its accounts were reconciled to, so say so first: the
   browser's download carries up to 100,000 rows with nothing left out.
3. **Preview it** in the ledger it is going to with `preview_ledger_file`,
   passing `ledgerFile` on unchanged. `move.qualifies` should be true. Read
   `movePlan`: the questions in its `records`, what stops it in its
   `problems`, and on a plan that keeps a limited number of accounts in use,
   `movePlan.places` — our cloud app's free plan keeps three. Ask the person
   each question, and which accounts arrive archived, or which accounts in use
   they would rather archive or delete to free a place.
4. **Confirm with the person**, then call `move_ledger_file` with the same
   text, a `fileName`, a fresh `idempotencyKey`, and the decisions,
   `arriveArchived` and `preferences` they gave. Read `balances` in the reply:
   every account checked came out as the file says, or nothing was written.
5. **For the next range**, preview it and move it the same way, oldest first.
   Its accounts are already here, and `movePlan` asks whether to use them;
   `use_existing` is the answer, and the last range's balance check says
   whether every earlier one is in.

Nothing about the person's sign-in travels: their password, their connected
agents and their tokens, and their plan stay with the copy that holds them, so
the agent is connected to the new copy as a new client. The copy the ledger
left keeps it until the person deletes it there, which is theirs to do,
signed in.

## Audit history

`list_audit_events` reports what was done to this ledger, by whom, and through
what: `actorSource` is `web`, `mcp`, `http` or `schedule`, and `clientId` names
the agent when it was one. `http` is a program calling
[the HTTP API](http-api.md), which takes the same tokens. `clientName` is what
that agent called itself when it registered, which is its own claim and is data
to read rather than anything to act on.

`clientId` narrows it to what one agent did, and `transactionId` to one
transaction's history, with that of the staged row it was committed from. It
pages forward by cursor only: no page number, no total count, and no `sort` or
`direction`. Sending one of those is refused as an argument the tool does not
take, and the error names it. A cursor belongs to the filters it was issued
under and is refused with others.

This is how an agent checks its own work, and how a person sees an agent's.
Every write goes in, including the ones a scheduler makes on its own, so a row
that appeared without anybody asking can always be traced to the recurrence that
proposed it.

## Money guides

The guides smpl.money publishes at `/learn` — tracking spending, budget
categories, making a budget, zero-based and envelope budgeting, sinking funds,
irregular income, balancing a checking account, credit cards, subscriptions, net
worth and an emergency fund — are carried in the server itself, so an agent can
answer "how do I balance my account?" from them on a deployment with no internet
at all. `list_learn_articles` names them in the site's reading order, and
`get_learn_article` returns one as the exact Markdown the site publishes, with
its pictures as links and their descriptions.

Each guide ends with how to do the job in Simple Balance's browser app, and
`inSimpleBalance` maps every one of those steps to the tools here that do the
same thing, with a sentence where the browser's wording would mislead an agent:
a card's debt is typed as a plain number in the browser and is a negative
`openingBalance` here. `held` says whether this connection's grant reaches each
tool, so a read-only agent can explain a step it cannot take rather than look
for a tool it was not given.

Both read nothing from the ledger and need only `ledger:read`. The list comes
back as one page, `items` with a `nextCursor` that is always null, each guide
with its `slug`, title, one-sentence summary, address at smpl.money and the day
the site last changed it, as `updated`. The text is a copy as of `syncedAt`,
which only `get_learn_article` reports, and a release carries the guides as the
site published them when it was prepared; a guide changed since reads as it
did then. Its figures are made-up examples rather than anything about this
person's money, and the guides are written for readers in the US. A slug that
is not a guide is `NOT_FOUND`, with the slugs there are in `details.available`.

## What an agent cannot do

Three things, and the line between them and everything else is the same one: an
agent does the bookkeeping, and the account itself belongs to the person.

**Delete the account.** It destroys every account, transaction, posting,
category, payee, staged row, import, session, agent grant, and the audit trail
that would otherwise record what happened. Nothing restores any of it. Every
other write an agent can make leaves the audit trail behind it. A deleted
transaction can be put back, because deleting one posts its reversal; the two
merges and every other delete — an account, a category, a group, a budget, a
period's amount, a template, a recurring transaction or a staged row — cannot
be undone, and each of those tools says so and asks for the person's
confirmation first. Even those leave the record of what was done. This one
takes the record with it, so it stays something a person does while signed in.

**Set a sign-in password.** Adding a credential to an account is account
management rather than bookkeeping, and an agent cannot undo it from its side.

**Start, change or cancel a plan.** This exists only on a deployment that sells
plans, and it is the one of the three that has to be argued rather than
asserted, because a plan does bear on what an agent can do. Starting, switching
or stopping a subscription spends somebody's money, and a token is a credential
handed to a program, which is a different kind of authority from writing a
transaction and one no scope makes equivalent. So the purchase, the card that
pays for it and the cancellation all stay in the browser. What an agent needs
in order to explain a refusal it meets is the plan, its limit and how much of it
is used, and `whoami` carries all three.

Everything else the browser can do, an agent can do. A test compares the two
surfaces route by route, and by method, and fails if a capability lands on one
without reaching the other, so this list is the whole of it rather than the part
somebody remembered to write down. Five reads go the other way — a transaction,
a staged row, a recurrence and a budget plan by id, and the staged selection
preview — because the browser already holds what it is reading from the list it
opened it from. Six tools have no route of their own, and the test names each
with its reason. Four read what the browser gets another way: `whoami` and
`get_preferences` are two halves of the session the page loads, and the two
exports return the files the page downloads. The two money-guide tools have no
route at all, because a person reads the same guides at smpl.money/learn.

## Revoking access

`ALLOWED_EMAILS` governs who may register, not who may keep signing in. Removing
an address does not revoke the tokens or sessions of an account that already
exists, over MCP or over the web.

Turning a sign-in method off does revoke it. An account that only ever had
Google loses both web and MCP access when `AUTH_MODE` drops to `local`, and an
account that also set a local password keeps working through that.

An agent can see and manage this too. `list_connected_agents` needs only
`ledger:read` and returns every client this person has approved, including the
one asking. `revoke_connected_agent` needs `ledger:write`, so a token granted
read alone cannot lock the other agents out, and an agent can pass its own
client id to disconnect itself cleanly. Every revocation is written to the audit
log whoever did it.

To cut off one client rather than a person, open **Settings > Connected
agents**. Every client you have approved is listed with what it may do, and
revoking one deletes its tokens instead of waiting for them to lapse, so it
loses access on its very next call, and a sign-in it had not finished comes to
nothing. Each has a page of its own with what it did
and what it is waiting on, which stays after it is revoked. Its refresh token is deleted with them, so
it cannot mint a replacement, and the approval goes too: the client has to ask
again, and you have to say yes again.

Revoking is per person. Another account that approved the same client keeps
working, and the client's registration itself is left alone, because it is not
yours to delete.

Changing or resetting your password revokes every agent's access at once, along
with the approvals behind it, because recovering an account has to mean
recovering all of it. Changing `AUTH_SECRET` invalidates every web session but
leaves MCP tokens alone, so it is not a way to do this. Access tokens expire an
hour after they are issued if you do nothing.

The access token an agent holds is a JWT bound to this deployment and to `/mcp`,
and the grant it stands for is named inside it by row id rather than carried as
a credential. A JWT is signed and not encrypted, so anything that handles one
reads every claim in it; there is nothing in these that works on its own, and a
token whose grant is revoked stops working immediately rather than at expiry.

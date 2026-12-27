# Simple Balance agent guide

## Architecture boundaries

- Keep shared Zod contracts, CSV primitives and name normalization in
  `src/shared`. A rule the browser previews and the server enforces has to be
  one function, or the preview eventually shows something the server refuses.
- Keep ledger behavior in `src/server/services`; both Hono routes and MCP tools
  must call the same services.
- Treat `src/server/api.ts` and `src/server/mcp.ts` as transport adapters.
- Keep the browser UI in `src/client`; server calculations are authoritative.
- PostgreSQL is the only persistent dependency. Do not add Redis, SQLite, an
  object store, sidecar, or writable-volume requirement. The metrics collector a
  deployment can run, and node-exporter beside it on a machine, are not one:
  they start only where a deployment names somewhere to send metrics, the
  application never calls either and runs the same with them gone, and neither
  keeps anything — no volume, no write-ahead log, a queue in memory — so turning
  them off loses the figures in flight and nothing else. The collector speaks
  the backend's protocol, OTLP by default, so the application does not have to:
  the application keeps `prom-client` and its text endpoint, and does not take
  the OpenTelemetry SDK (`docs/standards/code/observability.md` §1.16).

## Non-negotiable ledger invariants

- Never represent money with JavaScript/JSON floating-point numbers. Use validated
  decimal strings and PostgreSQL `numeric(44,18)`. That governs every value
  reaching a posting, a balance, a report or a stored column. A vendor's price
  is outside it and may never reach one: it arrives from Stripe as an integer
  count of the currency's minor units, is rendered once and never stored, summed
  or posted, and the plan tab divides it by the scale Stripe charged it in —
  `Intl`'s own, except for four currencies Stripe documents otherwise — in
  order to show it. The boundary belongs here rather than in a guide alone,
  because this is the books rule and an invariant that shipped code contradicts
  stops being believed: without it a reviewer quoting the first sentence either
  files working code as a violation or copies the division into something that
  really is a ledger amount. `docs/standards/common.md` §Money that is not a
  ledger amount owns the four-clause membership test, and `web.md` and
  `code/client.md` cite it rather than keeping a second copy.
- An amount somebody typed is read by one function, `readTypedAmount` in
  `src/shared/amounts.ts`: every money field in the browser is a `MoneyInput`,
  which calls it, and so does every decimal the schemas take. One that reads two
  ways, `1,234`, is asked about in the browser and refused with both readings
  elsewhere, and is never guessed.
- Never accept a public `userId`. Derive it from the authenticated `Actor`, and
  scope every finance read/write by that ID.
- Keep `AUTH_MODE=local` as the default. Google credentials are required only for
  `google` or `both`.
- One deployment holds many people. `ALLOWED_EMAILS` decides who may create an
  account, on every sign-up path, local and Google alike. It decides nothing
  after that: never make it a condition of signing in, of keeping a session, or
  of linking a second method to an account that already exists. It is optional,
  so a deployment that never set one would otherwise lock everyone out.
- Keep the first-account claim transactional, serialized outside the application
  pool, and protected by the production setup code. Never expose a first-visitor
  claim race. The setup code only ever covers an address `ALLOWED_EMAILS` would
  turn away; addresses it admits register without one.
- Mail is optional and everything that needs it degrades rather than breaks. A
  deployment with no SMTP_HOST offers no password reset, asks nobody to confirm
  an address, and sends no scheduled reminder; one with SMTP_HOST does all
  three. Never make an account that was created without a mail server unusable
  once one is added, and never refuse to store a notification setting because
  there is nowhere to send it yet.
- Decisions made inside a Better Auth database hook come from configuration,
  the request, and reads through the hook's own adapter, and never from the
  application pool. The hook runs inside the sign-up transaction, which on a
  one-connection pool is holding the only connection, so a pool read waits for
  itself; the adapter Better Auth hands the hook runs on that same connection.
  `tests/auth-policy-paths.test.ts` holds the hooks to it.
- The books are double-entry. Every transaction settles to zero in each currency
  it touches, checked before anything is written. A deposit credits the
  destination and debits income; a withdrawal debits the source and credits
  expense; a same-currency transfer moves between the two accounts; a conversion
  settles through the exchange account so each currency balances on its own. An
  opening balance posts against the equity account, so the ledger as a whole
  nets to zero rather than starting from a number kept outside it.
- Counter-accounts are server-owned, one per kind and currency, and never appear
  in account lists or pickers, and no transaction may name one, as a side or as
  a part of a split.
- A posting carries its own date and stands on its own. Balances, cash flow, and
  spending by category all read the posting table; only a label such as a
  category is looked up elsewhere. A posting names the leg it belongs to, and
  the leg holds the label, so recategorizing is one update and writes no
  postings at all. The exception says what it is: a category whose kind runs
  against the entry's direction makes it a refund, which moves the other half
  between the income and expense counter-accounts, so that one appends a delta
  like any other correction. Never compute a monetary figure from
  `ledger_transaction` columns.
- A deposit credits income and a withdrawal debits expense only when no category
  contradicts it. Money coming back into a spending category is a refund, not
  income, and it debits expense so the spending it reverses goes down; the
  mirror holds for income coming back. The rule is `resolveEntrySide` in
  `src/shared/domain.ts`, because the browser previews it and the services
  enforce it. One entry never names both an income and an expense category, and
  a bulk edit never makes rows into refunds. Naming a category that does not
  exist yet is the case the direction alone gets wrong, so `categoryKind` says
  which kind to create; the form asks for it in the same words
  (`tests/new-category-kind-ui.test.tsx`), and it is ignored when the category
  already exists, because that one has an answer already. Rows leaving the queue
  settle it over the whole queue before the first is written
  (`settleNewCategoryKinds`), because they commit in the order of random ids and
  the first one is nobody's answer.
- An entry stays on the side it was posted on until its category or its type
  changes. Widening a category to hold both kinds says nothing about the entries
  already in it, so an edit to the notes of a refund reads the side from its
  postings and does not work it out again.
- A split is the other side of one entry cut into legs, not a second record of
  the money. Each leg has its own posting, so "the legs add up to the total" is
  the zero-sum check that was already there and needs no rule of its own. A
  transfer has no such side to cut, because both of its sides are the person's
  accounts, and so is never split. A leg is zeroed, never deleted, because the
  postings that name it are append-only.
- A leg names a category, or one of the person's own accounts, or neither, and
  never both. One that names an account posts there instead of to income or
  expense, so it is money that moved and is in no spending, no income, no budget
  and no category's total: a mortgage payment is its interest in a category and
  its principal on the loan. The account is another one than the entry's own, in
  the same currency, and held to every rule a side is: archived, frozen, locked
  and owned (`partAccount` in the transactions service). Such a leg, and no
  other, may be below zero, for money that ran against the entry: $2,300 of pay
  less $300 to a pension reaches checking as $2,000. Only the legs with no account
  decide the side (`resolveEntrySide`), and one with neither is unfiled, so
  whatever asks what is uncategorized leaves the account ones out.
- What an entry did to an account is the sum of its postings there, and what its
  income and spending belong to is the account the entry is on, which is the
  posting with no `leg_id`. Asking who holds a posting of it counts the interest of a
  loan payment once for checking and once for the loan. So a payment is one line
  on checking's statement for the whole of it, and one on the loan's for its part.
- Any write that changes a leg must bump the parent transaction's `version` in
  the same transaction. A mass edit describes the set it is about to change by
  `id:version`, so a leg relabeled underneath one would leave that description
  agreeing about a row that changed.
- Postings are append-only. To correct one, work out the difference per account,
  currency, and date, and append only that. Never update a posting, and never
  delete one while its account exists. Deleting an account is allowed only while
  it has never held a transaction, and then it takes its opening pair and any
  closing pair with it: both halves of each name that account, nothing else
  refers to them, and leaving them would fail the delete on a foreign key.
  `deleteAccount` is the one place a posting is deleted, and
  `tests/postings-append-only.test.ts` keeps it the one.
  An edit that changes nothing about the movement writes nothing at all, and an
  edit that changes nothing writes nothing anywhere: no posting, no new
  `version`, no audit entry, on every record a form saves with an expected
  version. A bumped version is not free — every other form holding the record
  goes stale over a change nobody made — so each update compares first
  (`patchChangesNothing` in `src/server/services/helpers.ts`).
- Deleting voids an entry by posting its reversal, and restoring posts it back.
  Nothing filters deleted rows out of a balance, because a voided entry already
  nets to zero. Editing a deleted entry leaves it void.
- Archiving an account posts whatever it still holds out to the same equity
  account, so it closes at zero and restoring posts the balance back. That is
  what lets a total leave archived accounts out and still be right; never make
  a figure correct by filtering alone while the figures beside it do not.
- A summary stops at today in the person's own timezone, whatever end date is
  asked for, and reports the day it used. Money dated in the future has not
  moved, so it counts toward neither a balance nor a cash flow.
- A table that holds somebody's data references `auth_user` with
  `on delete cascade`, because deleting an account is one delete of that row and
  nothing enumerates tables. Add the cascade with the table; without it the
  deletion fails rather than silently leaving data, which is the right failure
  but still a bug. The tables that grow with use are emptied first, in the same
  transaction, so that nobody else waits for the size of the ledger; one left
  off that list is slow and still deleted. `billing_webhook_event` is the one table that carries no
  `user_id` and cascades from nobody, and it is not an exception to this rule
  but a case outside it: it records which deliveries Stripe has already been
  answered for, which is the deployment's fact rather than any person's. Letting
  it cascade would drop that record with the account and let Stripe's next retry
  — it retries for up to 72 hours — be handled a second time as new.
- One person's work never makes another person wait. A lock or a table the
  whole deployment shares is held for the length of one row's work and never for
  the length of somebody's ledger. One person's requests hold at most a third of
  a replica's database connections, and writes of more than five hundred rows at
  most half between everybody, one per person (`src/server/db/fair-share.ts`),
  its place given back between batches so the next one waits for a batch and not
  for the whole of it;
  what is over waits its turn and none is refused. A service that writes as many
  rows as it is asked to says how many with `expectRows` before it opens its
  transaction.
  `tests/integration/nobody-waits.integration.test.ts` stops one person's
  request part-way and asks for something as somebody else; a new kind of large
  write belongs in it.
- The MCP surface has feature parity with the web app, and `tests/mcp-parity.test.ts`
  compares them route by route. A new `/api/v1` route needs a tool in the same
  change, or a named exception carrying its reason. It runs the other way too:
  the agent surface never gets ahead of the browser, so a route no page calls
  needs a named exception of its own, and so does a tool no route reaches,
  because every comparison starts from a route and such a tool passed them all
  unseen. The money guides are two such tools: no page calls a route for them,
  because a person reads the same guides at smpl.money/learn, and they read
  nothing of anybody's. A capability a person cannot reach is not
  parity, it is a second product. Route by route is where the test can check,
  not where the rule stops: a request field only an agent ever sets is the same
  defect one level down, and it is invisible to a comparison of route lists.
  `categoryKind` was exactly that for a while — documented for the MCP, absent
  from the form, so the browser silently filed refunds as income.
- Three exceptions, all account management rather than bookkeeping: deleting an
  account, setting a sign-in password, and the billing routes are reachable from
  a session and never from a token, over MCP or HTTP. Billing is the one that has to be
  argued rather than asserted, because a plan does bear on what an agent can do.
  Starting, switching or stopping a paid subscription spends somebody's money,
  and an MCP token is a credential handed to a program — a different class of
  authority from writing a transaction, and one no amount of scope makes
  equivalent. What an agent needs in order to explain a refusal it meets is the
  plan, its ceiling and how much of it is used, and `whoami` carries all three.
  That is parity on the thing the agent is affected by; the purchase is not.
- `/api/v1` takes the token an agent gets, on the scope of the tool that does the
  same thing. `ROUTE_SCOPES` in `src/server/http-scopes.ts` says which, and a
  route missing from it answers a browser and nobody else, so one added without a
  line there is closed to programs rather than open to them. A handler whose
  service does more for `ledger:write` than for `ledger:stage` passes what the
  caller holds, never full power. The same-origin check is waived only for a
  request whose token was verified: a header that merely looks like one, beside
  a session cookie, is a browser's request and is held to it.
- What an agent may do is the person's answer and never the client's request. The
  consent screen offers every level up to the one asked for, `scopesAt` in
  `src/shared/agent-access.ts` works out what is granted, and nothing grants
  more than was asked. The level chosen is the whole of what that client may do:
  every token it already holds beyond it goes in the same transaction, from both
  sets of tables, and a code it has not traded buys nothing the approval standing
  now does not allow (`codeStillApproved`). An answer that names no level is from
  a page that offered none. It grants what was asked and takes nothing back, as
  0.2.2 did.
- A tool whose result does not satisfy its declared output schema fails the
  call with an `Output validation error` naming the offending path, so a wrong
  schema breaks the tool rather than trimming its reply. Exercise new tools over
  a real connection rather than trusting the schema alone.
- Balances derive from postings alone. Never add an account column back into a
  balance query.
- Lists order by any column they display, in either direction. Order is
  presentation, so it stays out of the fingerprinted bulk selection filter. A
  cursor records the order it was issued for and is refused under another; an
  ordering a keyset cannot resume offers no cursor and pages by number instead.
- Only ask for `nulls last` on a key that can be null. On one that cannot, it
  stops matching the index and turns a page read into a sort of the whole table.
- Per-account FX stores distinct source/destination native amounts and an implied
  audit rate only. Do not add global rates or revaluation.
- Staged transactions never affect balances or reports.
- A suggested category is not a decision. `suggestCategories`
  (`src/server/services/category-suggestions.ts`) works one out whenever a
  waiting row with no category is read, from the last three entries with that
  payee that somebody filed, and keeps it on no record: not in the draft, not on
  the row, not in the audit entry. A create sent again under its key repeats the
  one it answered with, and that is the only copy. So one function answers for a row from a file, a
  schedule, an agent and a form, and it follows the books. A commit files a row
  under one only where the request names it, and a commit that names none leaves
  the row uncategorized, which is what the clients from before it send. It is
  never a split, an archived category, or one that would make a refund, and what
  a commit sends is held to that too, because nothing says where the id came
  from.
- A tag is a label and never a second category. It has no kind and no budget, it
  writes no posting, and it appears in no total beside a category: the report by
  tag has no total at all, because an entry with two is counted under both.
  `tagIds` and `tagNames` together are the whole list an entry carries. An edit
  that says neither keeps the ones there (`withWhatItKeeps`), because a client
  from before tags has never heard of them, and an empty list takes them off. A
  mass edit adds and removes and never sets. A name becomes a tag only when an
  entry is written to the books, so `ledger:stage` makes none. Renaming a tag
  touches no entry. Merging or deleting one rewrites everything that names it —
  entries and their legs, waiting drafts, templates, recurrences and saved
  filters — or refuses whole, and a new thing that can name one belongs in that
  list and in `tagsCarried`, which is what stops an edit deleting a tag from
  under it.
- A link on an entry is an address and never a file. The server never opens one,
  it is `http` or `https` with no name or password in it, and `entryLinkSchema`
  says so both where one is written and where one is drawn. A receipt is for one
  purchase, so a template and a recurrence hold none and a clone drops them.
- An adjusting entry is an ordinary deposit or withdrawal that says nobody knows
  what the money was. Its other half posts to a counter-account of its own, of
  kind `adjustment`, which is equity, and `resolveOtherHalf` in
  `src/shared/adjustment.ts` is the one place that decides it: filed under a
  category, or split, it is an entry like any other and `resolveEntrySide`
  answers, and with the category taken off it goes back. It is never
  "Uncategorized", and reports give adjustments a line of their own. A transfer
  has no counter-account side and so is never one, and neither is a split with
  every part in an account (`onlyMovesMoney` in `src/shared/domain.ts`).
- A 0.2.2 server knows neither of those two things, and one that edits, restores
  or mass edits such an entry posts the part in an account, or the adjustment's
  other half, to income or expense. The entry goes on saying what it said, so
  `repairMispostedEntries` (`src/server/services/posting-repairs.ts`) finds one by
  what its postings lack of that, and appends the difference through the function
  a restore posts through, which is the only place that says where a leg goes.
  It runs as the API starts and on every tick of the scheduler, because a new
  replica starts before the last old one stops. It is the server putting its own
  mistake right and no edit of anybody's: the entry's `version` stays, a frozen
  account is written to, an archived one is closed again, and the history says
  what happened, as `repair` by `schedule`. One that is right is never written to,
  a deleted one is left as it is, and one that no entry here may say, such as a
  payment taken from the loan its own principal is on, is logged by its id and
  left for a person. It goes once no supported upgrade starts from 0.2.2.
- A reconciliation says what somebody agreed an account held on a day, and
  changes no entry. A tick is a (transaction, account) pair, so a transfer is
  ticked on each account by itself, a loan payment on checking and on the loan,
  and it writes no posting. What is cleared is
  the account's opening postings and every entry ticked by that statement, read
  from postings each time: a figure stored on a record says only what changed
  since, and no page shows it as a balance. The difference is posted only when
  somebody finishes with it, as one entry dated the statement date, and the
  request names the difference it saw and is refused if that has moved. So an
  agent with `ledger:stage` may start one and tick it, and finishing, reopening,
  setting a balance and correcting an adjustment need `ledger:write`. Nothing
  corrects itself: a write that changes what an account held on a day somebody
  agreed, on its own account or on one a part of it is in (`movementsOf`), says
  so (`agreedBalanceChanges`, in the browser before and in `warnings`
  after), never refuses for it, and a record whose own ticks it changed shows as
  out until somebody reopens it or brings its adjustment into line. One that is
  out because ticks changed on an earlier statement is refused the second
  (`TICKS_CHANGED`): those entries are in the books, and an adjustment would
  count them twice. A balance set without a statement is a record of its own kind
  and never counts as reconciled. It has everything dated before its day, and of
  its own day only what was in the books when it was set, because money spent
  later that day comes after it. `wasThere` in `agreed-balances.ts` is that rule
  for every figure and every warning, `dayCounts` is its half of the shared one,
  and `later_entries` carries it over an adjustment brought into line and a move
  of a file, which is all that would otherwise lose it.
- A report narrowed to some accounts is a part of the whole. The figures for any
  way of dividing the accounts add up to it, and the trial balance carries what
  moved to the other accounts as a row of its own rather than failing to come to
  zero. An account or a tag that is not here is refused by a report and matches
  nothing in a list, and is never left out: leaving it out would widen the answer
  under the name of the narrower one. A saved filter keeps to the same rule. It
  is about how somebody looks at a ledger, so it writes no posting and travels in
  no Simple Balance file, and an id in it that no longer resolves stays in it and
  is said to have gone.
- Updates/deletes require an expected version. Commits, and creates that write
  postings, require idempotency; a record somebody names is protected by its own
  name being unique, so a second submit fails rather than duplicating. Bulk
  commits are explicit-ID and validate-first, and written in batches as the next
  bullet says. The active-account choice
  is the one update to a ledger record that carries neither, and the reason is in its shape: it
  states the whole set that stays active, so sending it a second time leaves
  exactly the state the first call left, and what serializes it is
  `lockAccountNamespace` rather than a version — an expected version would not
  stop two requests both taking the last free place, and the lock does. It bumps
  no version either, because `active` is not reachable through the account edit
  schema, so a bump would invalidate the expected version in every form somebody
  had open over a column they were not editing. That is the trade the
  category-group rule below already makes. Three account-management writes take
  no version either, each argued in `docs/standards/http.md` and held to a
  register by `tests/http-version-and-idempotency.test.ts`: saving preferences,
  which writes only the fields it names; revoking an agent, where revoking twice
  is revoking; and deleting the account, which leaves nothing for a stale
  version to protect.
- No transaction a bulk write opens touches more than five hundred rows
  (`BATCH_ROWS`), because it holds its locks and its row versions on a database
  every tenant shares. Five hundred or fewer is one transaction, all or nothing.
  More goes through `inBatches` (`src/server/services/batches.ts`): **everything
  that can refuse the action refuses it before anything is written**, then each
  batch is atomic on its own and leaves a record of itself under the caller's
  key, and the same request sent again finishes what is left and writes nothing
  twice. A row that changed after the check is left out and named, never
  overwritten, and the rest go in. A check that can only be made by writing is
  worked out beforehand or made by writing and rolling back; one left for after
  the first batch is a half-done action with nothing to undo it.
- Ten thousand rows is the cap, and it is the same number everywhere: a mass
  edit, a mass delete, a commit, a CSV import, and a ledger-file part. An import
  that stages more than one action can clear is a cap doing damage. A part's
  records are held to the same number apart from its rows, because every part
  carries all of them and creates or matches each. A filtered selection is
  bounded in SQL, not after the rows have been read.
- `ledger:stage` proposes and never decides. Creating an account or a category,
  bringing an archived category back, or widening what kind of entry it may carry
  are changes to the ledger's own records and need `ledger:write`, wherever they
  are reached from, including a CSV import. An import reads accounts from a file
  only when it is asked to, and opens or picks one for a name that matches
  nothing, or for rows that name none, only when somebody says so.
- A proposed change is a direct write's own request, kept in `change_proposal`
  until a person or an agent with `ledger:write` commits it. It is never a
  posting, and nothing it says reaches a balance, a report, or a Simple Balance
  file. Committing it makes the same service call the direct change makes
  (`src/server/services/proposals.ts`), so no rule about what a valid change is
  may be written there a second time; proposing makes that call too and takes it
  back, so every refusal arrives while whoever asked can answer it. It names the
  versions it was read at, and one whose target has moved is refused whole and
  still waits, never applied to what is there now. It is all of itself or none
  in one transaction, so it holds at most `BATCH_ROWS` rows. Nobody can edit
  one: a different change is a different proposal.
- Two records are one transfer when somebody says they are, and never before.
  The queue offers a waiting row beside the other side of the same money, all of
  them and none picked, and a pair turned down is remembered. Joining keeps one
  record and makes it the transfer: an entry through the edit a person would
  make (`updateTransaction`), so that no rule about it is written twice, and
  otherwise the withdrawal's row. The other stays as a `joined` staged row
  carrying what the first one said, which is how undoing gives both back and how
  its statement, imported again, is found to be here. So a `joined` row is a
  record of money that is here: anything that asks whether a line has arrived
  counts it, and nothing that asks what is waiting does. The transfer says one
  half's day and payee and the other's are nowhere on it, so whatever refuses a
  duplicate compares both halves as well (`joinedHalvesOf`), or the half that
  went goes in a second time. And no edit may leave that half on no record: one
  that would make the transfer one-sided, or move it off the account the half
  was on, is refused and points at undoing the join. A transfer keeps both
  banks' references, `externalId` for the account it left and
  `destinationExternalId` for the one it reached, and an edit that says nothing
  of the second leaves it alone, because a client from before it had never heard
  of it.
- A loan's own statement shows one part of a payment that checking's shows whole.
  So a line there is compared with what the entry did to that account, each part
  and the sum of them, and so is a transfer, where it is between the entry's own
  account and that one. A waiting row that is the other end of a part is joined
  to it: the entry stays the split it is, the row becomes `joined`, and the leg
  keeps that bank's reference. Where one account has several parts, each takes one
  line, and a line for all of them together leaves room for no other. An entry
  with a leg in an account is never offered whole as half of a transfer, and no
  edit may drop a part a row is joined to, whatever other part that account has.
- Outside data reaches the books through the review queue. A Simple Balance
  file's transactions stage like any import — complete where every reference
  resolves, with both sides of a transfer filled in — and its deleted entries
  are not added at all. Its records that are not transactions — accounts,
  categories and groups, templates, recurring transactions, budgets — are
  created directly when nothing like them is here, because a new record raises
  none of the questions the queue is for: whether it is already here is the
  only one, and the preview asks it. One here under the same name, once case
  and spacing are set aside, that differs from the file's is the person's to
  decide in the preview, before anything is written: use the one here, leave
  the file's out, or bring it in under another name, and an account in another
  currency is never the one here. A record the file only names that nothing
  here answers to is theirs too: use another one here, create it, or leave
  what names it for review. One the same in every field the file carries is
  used with nothing asked. Nothing is decided for anybody, and no record here
  is ever overwritten; the settings are the one thing a file replaces, and
  only where this copy never chose its own or the person says to. Every direct
  creation needs `ledger:write`, so adding a file does.
- A Simple Balance file may instead be moved straight into the books, and only
  into a ledger whose every entry, deleted or not, and every waiting staged row
  came from a Simple Balance file — a new sign-up, a fresh install, a ledger
  part-way through a move. A move writes through the services a person's own
  writes use: postings are posted, never copied; a transaction's other half
  lands where `resolveEntrySide` puts it from the categories here, and where
  that is not where it landed in the file the difference is reported, never
  reproduced; a deleted entry is written and then voided by the void service. An
  account archived where the file came from arrives archived at its original
  instant, never later than now. It, one somebody chose to have arrive archived
  on a limited plan, archived now, and one archived here that the file's
  transactions name — archived categories alike — take the file's transactions
  for the length of the call, the one write into an archived record outside a
  restore, and each such account is closed by `postClosingBalance` once in each
  transaction that wrote to it, before that commits, so no reader ever finds one
  holding money. A frozen account is never let through.
  Every transaction is written or the part is refused: a choice that would leave
  one without its account or category is not offered, nor one that would write
  it into an account here whose balance could never come out as the file says;
  and a frozen account, a waiting row of the same file, an account that would
  come in new while some of its transactions are already here on another, or a
  category whose kind here would make a transaction both income and spending
  refuses the part before anything is written. Each part is at most ten thousand
  rows, written in batches, idempotent by key and by origin; the part carrying
  the file's balances is refused when an account would come out different from
  them, closing pairs left out on this side, which is worked out from the
  postings its entries would make and settled before the first is written;
  recurring transactions are created by the last
  part, so nothing proposes a row nobody imported while a move is under way. The
  archive instant, the deferred close and the archived accounts and categories
  allowed for the call are arguments, never fields, and only
  `src/server/services/ledger-file.ts` passes them
  (`tests/ledger-file-import-only-options.test.ts`).
- An entry's origin is the id it was first written under. It travels in every
  ledger file, and the same entry arriving twice — from two accounts' files, or
  back from the copy it moved to — is skipped rather than flagged. Two entries
  with different origins are never duplicates of each other: not at stage, at
  commit, on an edit or a restore, or in a mass edit. The one exception is a
  transfer's `destinationExternalId`: it is the reference of the record that was
  joined into it, whose origin the transfer does not have, so `originBehind`
  compares it as though it had none. A row without one, typed or read from a
  CSV, is compared by what moved: the same type, or one account's line and the
  transfer it is half of. An entry or a staged row is skipped and counted
  wherever its origin is found here — as an entry's id, an
  entry's `import_origin` deleted or not, a waiting staged row's id or
  `import_origin`, or the id of a row with no origin that has since been
  committed. That last is the origin its entry is exported under, worked out
  from the queue rather than stored, because a file written while the row
  waited carried it, and a stored origin would make a typed entry read as one
  that came from a file. An origin is an argument to the services that write
  it and never a draft field, so no form or tool can claim one.
- An audit entry records what changed, and for a split that includes the legs:
  relabeling one writes no posting and touches no column on the transaction.
- Budgeting sits over the ledger and never inside it. An assignment is not a
  posting: nothing in a budget writes one, so deleting a budget leaves the books
  exactly as they were, and every budget figure comes from plans, entries and
  postings alone. A carry is folded at read time and never stored, which is what
  lets a back-dated correction change every period after it; the fold is bounded
  by `MAX_ROLLOVER_PERIODS` and a report that hit the bound says so. A budget is
  about a category or a group and never both, and a group that is budgeted as
  the sum of its categories may not hold a budget of its own. No method is ever
  chosen: the parameter is the choice, and `amount_rule` is derived from the row
  rather than asked for.
- What a budget allows in a period comes from one fold,
  `src/server/services/budget-fold.ts`, and where a period starts and ends from
  `src/shared/periods.ts`, so the report, the year, a move and the forecast
  cannot disagree about a month. A fund whose bill comes back stores a date it is due and the months
  between: which one it is saving for, what was paid and the next date are worked
  out on read, because a stored next date would have to be moved by something,
  and nothing here runs when a bill is paid. An amount changed from a period on
  ends the plan before that period and starts another from it, carrying what the
  first one had, so no finished period changes. The second one's date is the next
  the bill is due, or the last before it with the same day of the month where that
  month is too short, so a bill of the 31st stays one. Moving an amount changes two
  budgets of one currency and period together or neither, and is recorded only in
  the audit history, which is what undoing reads: it leaves two ordinary amounts
  for one period, and a ledger file carries those and not the move.
- What is still to come in the period under way (`getScheduledSpending`) is the
  forecast's own, has a route and a tool of its own, and is in no figure the
  budget report returns. `tests/forecast-boundary.test.ts` holds it like
  everything else the forecast says.
- A month starts on the day somebody chose, and a stored period is still the
  calendar's. `month_start` holds each day chosen and the first month it counts
  from, and somebody who never chose has no row in it and every query, figure
  and label they had. A stored period, `budget_entry.period_start` or either end
  of a plan, is the first day of a calendar month, quarter or year: a name for
  the period and never its first day. So a change of day rewrites no budget, and
  a replica one release back reads and writes the same rows. Which days a name
  stands for is answered by `src/shared/periods.ts` and nowhere else: days 1 to
  15 start the month they are in and 16 to 31 the one after, a day some months
  lack is their last, and a quarter and a year are three and twelve of these
  months. A query gets its periods from `periodBuckets` and never calls
  `date_trunc` for one. **Nothing that has happened moves.** A change counts from
  the first month to begin after today, so no finished month changes its days,
  its figures or what it carries, and what a fund asked of one is worked out from
  the days as they stood then (`monthStartsAsOf`). A period that is not the
  calendar's is said by its days and never by a month's name, which is about
  other ones. A week, a schedule, a statement and any two dates somebody types
  are outside it, and so is the year summary, because a tax return goes by the
  calendar.
- Deleting a category group clears its categories' `group_id` in the service,
  not in the foreign key. On one PostgreSQL the key is `on delete set null` and
  would do it; on a Citus cluster it cannot be, because Citus refuses `SET NULL`
  whenever the distribution column is part of the constraint — in every spelling,
  including PostgreSQL 15's column list — so `0023` installs it as `NO ACTION`,
  under which the delete fails outright rather than orphaning anything. Doing it
  in the service is what makes the two schemas behave the same way, and it
  deliberately does not bump the category's `version`, because the foreign key
  never did and a cluster that refused an edit a single node accepted would be
  the same divergence one step along. This is the shape every such difference
  must take: where a profile cannot enforce something in the schema, the service
  enforces it everywhere rather than the behavior depending on where it runs.
- A forecast is a projection and never a balance. It counts the entries already
  in the books and dated after today beside the occurrences nobody has entered,
  and one that stands for the other is counted once: by the recurrence and
  occurrence its staged row carried, and otherwise by the rule that would call
  the two duplicates. Money dated in the future has
  not moved, so no figure `src/server/services/forecast.ts` produces may reach a
  balance, a report total, or the trial balance, nothing but the two transports
  may import it, and it writes nothing at all.
  `tests/forecast-boundary.test.ts` holds all three.
- A guess never overwrites a decision. The browser's detected timezone and
  currency are offered only while `chosen` is false, and that condition travels
  with the write as `ifUnchosen` so it is checked in the transaction that would
  do the writing. A page decides it against the session it loaded with, which
  another tab may already have made stale. It is not part of the MCP contract:
  an agent has no browser locale and nothing to be tentative about.
  `starterCategoriesAnswered` on the same request is outside it too: it records
  that somebody answered a panel on a page, and an agent that wants a category
  creates one.
- Transaction and staged mass edits share one selection contract, checked whole
  before the first batch, and each batch checks its own rows' versions again.
  Explicit rows carry expected versions; all-filtered selections carry a
  server-issued count and `id:version` fingerprint. Never silently move a
  transaction into a different currency, make a refund of a row nobody looked
  at, collapse a transfer into a single-account transaction, or flatten a split
  into one category in bulk, in the queue or in the books. A transfer is filed
  under nothing, so a new category leaves the transfers in a selection as they
  are and does not count them. A staged mass edit revalidates every row it
  writes, and refuses rather than skips a row it cannot give one account to.
- A loan's rate and payment are what somebody read off its papers, kept for one
  thing: when it ends. `src/server/services/loans.ts` works that out from the
  balance in the books, says "about" of it, and writes nothing. It is a projection
  on the forecast's terms, held to them by the same test: no figure in it may
  reach a balance, a report or a budget. A month's interest is offered from it
  in the form and by `get_loan`, and is never put in an entry unseen, because
  the lender's own figure is the one that counts.
- A transaction's `templateId` is provenance and carries no foreign key, so a
  deleted template leaves the transactions made from it untouched. Ownership is
  checked when an id is written, since nothing else constrains it, and not
  again on an edit that keeps the id the entry already has: a template deleted
  since is exactly the case the missing key is for, and re-checking it made such
  an entry impossible to edit, restore or include in a mass edit.
- A template mass edit names explicit rows with expected versions and has no
  filtered selection, because the list is capped and the browser holds all of
  it. A patch key left out leaves the field alone, a value sets it, and `null`
  clears it back to blank; an empty string is refused rather than read as a
  clear.
- A recurrence proposes and never posts. On its due date it writes an ordinary
  staged row whose draft date is the occurrence as the weekend and month-length
  policies leave it, with no import batch and no external id, and
  a reference that no longer resolves becomes an issue on that row rather than a
  reason to write nothing. Its provenance columns carry no foreign key, so
  deleting a recurrence leaves every row it proposed alone.
- A notification watermark records only what was sent. So the reminder sweep
  does nothing at all when mail is off — advancing past occurrences nobody was
  told about would let a deployment eat its own backlog — and mail is sent after
  the transaction that earned it has committed, never inside it, because a
  message about rows that were then rolled back names a queue with nothing in
  it. A backlog collapses to one message. Nothing is ever queued for later.
  A recurrence's watermark is the opposite case and must advance either way: it
  records a proposal that really happened.
- Whether it is a given day, or a given time of day, where somebody lives is
  answered in one place. PostgreSQL reads a bare offset timezone with the POSIX
  sign convention and `Intl` reads it as ISO, so the two disagree by up to
  sixteen hours for anyone whose stored timezone is an offset. Ask
  `calendarDayIn`, `clockTimeIn` or `todayIn` from `src/shared/recurrence-dates.ts`;
  never ask the database.
- A plan that limits how many accounts may be *active* freezes the rest, and
  freezing is worked out rather than stored. `ledger_account.active` is the
  person's choice and `frozenAccountIds` in `src/shared/domain.ts` combines it
  with the entitlement, because entitlements change with nobody present: an
  override expires at a moment no code observes, and a deployment that stops
  selling answers `{billing: false}` while Stripe goes on charging its
  subscribers. A column written on the way down would go on saying what it said
  then, and that last case would lock paying customers out of their own books.
  So the predicate is the one `getAdPlacement` uses — a limited plan is in
  force — and never "not on the paid plan". A frozen account is fully readable
  and counts toward every balance, summary and report: no `frozen` clause may
  enter a read, or the archive rule's warning applies, that never make a figure
  correct by filtering alone while the figures beside it do not. What it refuses
  is every change to what it holds, including the ones that name no account —
  an entry deleted by id, an edit moving money off it, a rename, and a payee or
  category merge that walks the whole ledger. Those refuse whole rather than
  skipping rows. What it never refuses is being put away: a frozen account may
  be archived, or deleted while nothing is on it, because it held no place and
  so frees none for anything else, and coming back out of the archive needs a
  free place like any restore. Refusing that left somebody who had downgraded
  with accounts they could read and could not tidy away, which is a penalty
  rather than a limit. Archived accounts are outside all of it: they already
  take no new entry, and correcting or deleting one they hold closes them at zero
  again, as a move's own writes do, so they are never frozen and use up none of
  the places.
  **The choice is made once.** An account
  in use stays in use until it is archived or deleted, and only then may a
  frozen one take its place — `activeAccountChange` is that rule, and
  `activeChoicePending` says when the question is still open: more live
  accounts marked active than the plan keeps. A downgrade leaves that behind,
  and so does a spell on the paid plan, because an account opened while the
  limit was lifted is active beside a choice made about a smaller ledger and
  nobody has been asked about it. Below the limit is a free place rather than
  a fresh choice. The cap counts the accounts in use rather than every
  account opened, which reverses the old reason for counting archived ones: the
  quota cannot be cycled because coming back out of the archive needs a free
  place too, and the restored account takes it. **There is no choice at all
  while nothing is frozen** — no limit in force, or every live account fitting
  within it — so `activeAccountChange` refuses a set then, letting through only
  one that names exactly the accounts already active; a choice written on the
  paid plan would otherwise bind silently at the next downgrade. `active` has a
  second writer that keeps it true to what is in use:
  `markFittingAccountsActive` in the accounts service, deciding with
  `accountsToMarkActive`, marks every live account active whenever they number
  no more than `MAX_FREE_ACCOUNTS`, whatever plan is in force, because a column
  left false there goes stale and freezes the accounts somebody has been using
  the next time a limit returns. Every path that changes the live set — create,
  archive, restore, delete and the choice itself, and adding or moving a Simple
  Balance file, which creates accounts live or archived — holds
  `lockAccountNamespace`, or two of them racing could both take the last place.
- **`docs/product/` is this repository's public description of itself**, and
  the marketing site at smpl.money is its only consumer. `facts.json` is the
  machine contract, `features.json` is what the product does tiered by how
  much a general reader would care, and `screenshots/` is every screen in
  both themes. That site is a separate repository that **cannot run this
  application**, so a kit not rebuilt here is not rebuilt anywhere. The
  `product-kit` skill owns it and `release-prep` phase 4a runs it. The site
  reads it from `main` once `main` carries it, and until then from the branch
  of the open release pull request, and it works out which itself — so a kit
  rebuilt on any other branch reaches nobody until it lands on one of those.
- The product's user-facing contract is published, not remembered.
  `docs/product/facts.json` names the plans, their labels, the free account
  limit, which plan sees advertising, the prices and the capability list, and
  the marketing site at smpl.money consumes it. Its `derived` half is read out
  of `src/shared/domain.ts` and `src/shared/version.ts`, and
  `tests/product-facts.test.ts` fails when the committed file disagrees with
  them — it compares rather than regenerating, because a check that rewrites
  what it is checking is not a check. Its `declared` half is what the source
  cannot know: the prices are at Stripe and only the ids are here, and the
  capability list is a description of the product rather than a property of a
  module. **A change to a plan, a limit, a label or a price is a change to
  that file in the same commit**, and the site is a separate repository that
  will otherwise go on saying the old thing.
- `PLAN_LABELS` is the one place a plan's name is written. `plus` is the wire
  value and **Premium** is the word a person reads; renaming the wire value
  would break every client that has seen it and renaming the label would not.
  The two surfaces using different words at a customer was one string away
  from shipping.
- Preserve audit history, transaction provenance, and cross-currency CSV round
  trips.
- Every migration that has shipped is frozen: `0000_initial.sql`,
  `0001_verify_existing_accounts.sql`, and `0002_account_closing_postings.sql`
  in 0.1.0, `0003_transaction_templates.sql` and
  `0004_template_provenance.sql` in 0.1.3, `0005_split_transaction_legs.sql`
  `0006_recurring_transactions.sql` and `0007_shared_rate_limit.sql` in
  0.1.4, and `0008_owner_setup_token.sql`,
  `0009_scheduled_notifications.sql`, `0010_drop_covered_user_indexes.sql`,
  `0011_user_theme.sql` and `0012_payee_normalized_indexes.sql` in 0.1.5.
  `0013_budget_plans_and_entries.sql`,
  `0014_budget_rollover_and_targets.sql`, `0015_budget_amount_rules.sql`,
  `0016_category_groups.sql`, `0017_budget_perimeter.sql`,
  `0018_incremental_taper.sql`, `0019_budget_target_pair.sql`,
  `0020_reference_indexes.sql` and `0021_idempotency_retention.sql` in 0.1.6.
  `0022_plans_and_billing.sql`, `0023_citus_distribution.sql`,
  `0024_active_accounts.sql` and `0025_subscription_cancel_at.sql` in 0.2.0,
  and `0026_ledger_file_origins.sql` and
  `0027_oauth_client_first_authorized.sql` in 0.2.2.
  `0028_oauth_provider_tables.sql`, `0029_statement_import_kind.sql`,
  `0030_change_proposals.sql`, `0031_http_actor_source.sql`,
  `0032_transfer_joins.sql`, `0033_suggested_categories.sql`,
  `0034_starter_categories_answered.sql`, `0035_agent_access.sql`,
  `0036_entry_links.sql`, `0037_tags.sql`, `0038_saved_filters.sql`,
  `0039_reconciliation.sql`, `0040_repeating_funds.sql`,
  `0041_split_parts_in_accounts.sql` and `0042_month_start.sql` are written and
  unreleased; the next schema change after them starts at `0043`.
  A migration written between releases may be regenerated only while no
  database anywhere has run it, and permitted is not the same as free:
  drizzle's migrator runs a file only where the recorded timestamp is older
  than the folder's and never compares the hash, so a database that has already
  run one records the regenerated one as done, migrates clean, and then fails at
  the first read of whatever was added, with no signal at startup. `0025` is a
  column on `billing_subscription` that was briefly folded into `0022` for that
  reason and then unfolded, after the fold left the browser tier's database a
  migration behind its own schema. So: regenerate one only while no database
  anywhere has run it, and add a file wherever one has.
  `0024` adds one column with a constant default, which rewrites no rows on any
  PostgreSQL and which Citus propagates to the shards without a gate; `0025`
  adds a nullable one with no default, which is metadata-only for the same
  reason. `0026` adds three columns on the same terms and two partial unique
  indexes, and its cost is the length of its transaction: each added column
  takes a lock that blocks reads as well as writes, the migrator's one
  transaction holds it through both index scans, and on a rolling update it
  first waits for any transaction already open on the three tables — all
  said in the file's header, which measures the scans. `0027` adds a nullable
  column with no default to `auth_oauth_application` and backfills it from the
  consent and token rows, which touches one row per OAuth client and nothing of
  anybody's ledger; all three OAuth tables are reference tables on a cluster.
  `0028` adds better-auth 1.7's four OAuth tables and copies every live grant
  into them, hashing its tokens; the old three stay, because a 0.2.2 replica
  reads them by name while a rollout moves, and it makes the new ones reference
  tables itself where `0023` has distributed the database. `0029` adds one value
  to an enum, which reads no row and which Citus carries to every worker.
  `0030` adds one empty table, of proposed changes, and distributes it itself on
  a cluster for the reason `0028` replicates its own: `0023` has already run.
  `0031` adds one value to an enum, as `0029` does. `0032` adds two more, three
  nullable columns, two partial indexes on columns that are empty when it runs,
  and one empty table, of transfers somebody turned down, distributed as
  `0030`'s is. It replaces a check, and names the check's columns bare: Citus
  adds a check to every shard, and a table name in one is no shard's. `0033` adds
  one column with a constant default to `user_preferences`, on `0024`'s terms, and
  `0034` another. `0035` adds a nullable column to `auth_agent_consent` and one
  partial index to `audit_event`, whose cost its header measures. `0036` adds one
  nullable column. `0037` adds one empty table, of tags, one nullable column to
  the entries and one to their legs, and an index on each that is partial on it;
  `0038` adds one empty table, of saved filters. Both tables are distributed as
  `0030`'s is. `0039` adds one value to an enum, one column with a constant
  default, on `0024`'s terms, and three empty tables — reconciliations, what was
  ticked in them, and what a bank's file said an account held — distributed as
  `0030`'s is.
  `0040` adds one nullable column to the budgets and a check that reads them
  once, a row per budget. `0041` adds two nullable columns to the legs and four
  columns to the accounts, a foreign key and two partial indexes on columns that
  are empty when it runs, checks on both tables, and a partial index on the
  entries, of the adjustments nobody has filed, which reads them once; its header
  says what each costs. `0042` adds one empty table, of the days somebody's
  months start on, distributed as `0030`'s is.
  `0023` is
  the one migration that does nothing on most
  deployments and says so at the top: it distributes the ledger and is gated on
  the Citus extension being installed, so the `single` profile — whose database
  machine runs a plain PostgreSQL 18 — records it as run and keeps the schema it
  had, and so does any deployment pointed at a database of its own. That gate is
  what let the profile grow a database of its own with no migration at all. But
  for the tables `0028`, `0030`, `0032`, `0037`, `0038`, `0039` and `0042` add, it is also the only
  place the cluster's schema is written down, which is why `deploy/citus/` no longer holds a second
  copy — `docs/citus-runbook.md` points an operator at the migration itself for
  the by-hand path. Two references
  break the composite-key habit on a single node, and the schema says why for
  each. A category's group (`0016`) is single-column because `on delete set
  null` nulls every column of the constraint it is on and the tenant is not
  nullable. A template's reminder (`0009`) points at its template by id alone;
  the reminder is written only from a template the person owns, and `0023`
  makes the key composite on a cluster, where Citus needs the tenant in it.
  `tests/migrations.test.ts` holds this list to what is on disk, because a list
  of what may never change is worth nothing if it can quietly fall behind.
  Never edit or regenerate one: someone's database has already run it, and
  changing it would leave their schema and its recorded history disagreeing.
  Every schema
  change from here is its own forward-only migration, generated with
  `npm run db:generate`, carrying whatever backfill it needs.
- A release upgrades cleanly from the one before it. A deployment running the
  previous release starts on this one with the configuration it already has, and
  every client that worked against it still works. A setting that was accepted
  stays accepted — warn and carry on rather than refusing. A precedence that
  existed is kept. A renamed route stays registered under its old spelling with
  `Deprecation` and `Sunset` headers. A capability a client had does not narrow.
  Removing any of those is a later release's job, after the deprecation has been
  in the field. `docs/standards/writing.md` has the reasoning.
- An agent's sign-in is kept in two sets of tables for one release, and
  `src/server/services/oauth-legacy.ts` is what keeps them agreeing: what a
  0.2.2 replica issued is copied across the first time it is needed, and what is
  issued here is written back for it. The release after 0.2.3 stops using the
  old three and the one after that drops them, with every `legacy_id`; the steps
  are under SB-031 in `docs/roadmap.md`. Everything that writes either set goes
  through `oauthTransaction` (`src/server/db/oauth-transaction.ts`), which makes
  an exchange one transaction and lets one writer through at a time: on a
  cluster these are reference tables, and agents refreshing together deadlock
  there without it. It is told whose agent it is for, so that one person's burst
  is one place in the line and nobody else waits for all of it. Every endpoint
  better-auth's OAuth provider publishes that this product does not use answers
  404, by prefix.
- Startup must remain the only production migration path. Keep migrations safe
  under the advisory lock and fail readiness on migration failure.
- Where a deployment provisions the database, nothing on the internet may reach
  it and the **server** is what insists on TLS. `hostssl` in a `pg_hba.conf` the
  deployment mounts, never the image's generated `host` lines, and never a
  client remembering to ask: an `sslmode` is in a URL an operator may edit, so a
  client-side rule is one that can be dropped in a hurry and never noticed. The
  application connects as a role that is not the superuser and owns only its own
  database, so one leaked connection string cannot drop every database on the
  machine. A generated connection string names the host and never its address,
  because node-postgres sends no server name for an IP literal and checks the
  certificate against `localhost` instead — so `verify-full` against an address
  fails however many IP SANs the certificate carries. Every volume that holds
  data is encrypted at rest, and says so as a property wherever the provider
  makes that optional — on AWS, encrypting by default is an account setting
  that is off on a fresh account — because there the property is the whole
  guarantee, it is visible in a plan where a setting is not, and it can be
  tested. Where the provider encrypts every volume and offers no way not to, as
  Google's persistent disks and Oracle's block volumes do, there is nothing to
  say short of a customer-managed key, and no program creates one, because a
  key the stack made is a way to lock a deployment out of its own ledger volume.
  On Oracle the hop between a machine and its disks is encrypted too, which is
  a launch option there and off unless asked for. None of this is enforced in `src/`: a URL that
  was accepted stays accepted, warned about rather than refused, per the rule
  above. TLS is insisted on wherever the connection crosses a machine; a
  connection that never leaves one is not that case. **One provisioned database
  is outside the rest of it, by name:** `deploy/compose/compose.distributed.yml`
  bundles a PostgreSQL so a trial on one machine is one command, and it runs as
  the image's superuser over the image's own `host` lines. It publishes no
  port, its only network is the compose project's own, and the file's header
  says to point `DATABASE_URL` at a real server and delete the service when the
  trial ends. It stays as it is because fixing it in place is not upgrade-safe:
  `initdb` never runs again on an existing volume, so a new role would exist
  only for trials started after the change.
- No metric label carries somebody's identity: not a user id, an email, an
  account name or an amount. A metric is read by whoever can reach the scrape
  endpoint, which is not the person whose ledger it counts, and the same rule
  keeps the cardinality bounded — a path with an id in it is counted under its
  route pattern, never under the path. It holds on the way out too: what a
  collector adds to a series names the deployment, the job and the address or
  pod it scraped, and never anything of anybody's. `/metrics` is off unless
  asked for and registered rather than refusing, so a deployment that never set
  `METRICS_ENABLED` has no such route.

## Standards

This file holds the invariants: break one and the books are wrong. Two guide
sets sit below it and neither restates it.

- **[`docs/standards/`](docs/standards/index.md)** — the interfaces. What the
  browser app, the MCP surface, the HTTP API, the CSV format and the container
  do the same way everywhere. Read the one for the surface you are changing.
- **[`docs/standards/code/`](docs/standards/code/index.md)** — the source.
  Strictness, services, queries, React, errors, tests, metrics and logging,
  comments, and the linter and formatter settings the whole repository is
  checked with.

Where a guide and this file disagree, this file wins and the guide records the
disagreement rather than quietly losing it.

Two habits from those guides are worth knowing before the first edit, because
both look like mistakes:

- **Comments are dense on purpose** — 23.2% of non-blank lines in `src`. They
  carry why the obvious alternative is wrong. Do not tidy them away.
  (`docs/standards/code/comments.md`.)
- **Some loops must not be parallelized.** Legs resolve one at a time so two
  naming the same new category land on one category. `no-await-in-loop` is off
  for this reason. (`docs/standards/code/services.md`.)
- **Nothing outside the configuration layer names `console`.** Every line goes
  through `log` (`src/server/log.ts`) so `LOG_LEVEL` means something, and that
  includes handing `console` to something else as a default parameter, which is
  how two modules sat outside the gate for a release.
  (`docs/standards/code/observability.md`.)

## Commands

```sh
npm run typecheck
npm run lint
npm run format
npm test
npm run build
npm run verify
TEST_DATABASE_URL=postgresql://... npm run test:integration
BROWSER_DATABASE_URL=postgresql://... npm run test:browser
docker build -t simple-balance:test .
npm run ralph -- --dry-run
```

`npm run verify` is `typecheck → lint → format:check → test → build`. The
integration and browser suites are not in it because both need a PostgreSQL to
point at.

`npm run ralph -- --dry-run` is a local command and is deliberately not part of
CI. Its Git guard refuses a repository whose config pulls in another file,
because an included config can set an executable hook. `actions/checkout` does
exactly that to store its credentials, so the guard is right to object and CI is
the wrong place to ask it. The guard itself is covered by unit tests, which do
run in CI.

## Recurring tasks

Six skills in `.claude/skills/` hold the procedures for work that repeats, so
the order and the traps do not have to be rediscovered:

- `guides-update` — bring the guides, `AGENTS.md`, `CHANGELOG.md` and
  `docs/upgrades.md` back to true after work lands.
- `guides-comply` — sweep every page section, route, tool and service against
  the guides, and mechanize rules nothing checks.
- `design-review` — review the browser app against `docs/standards/web.md`,
  comparing each section across pages rather than reading a page at a time.
- `release-prep` — the one procedure before a merge or a release, over what
  the branch changed and reached: upgrade-safety audit, then `guides-update`,
  `guides-comply` with the defect hunt in the same reading, and
  `design-review`, dead code, `product-kit`, recount, three test tiers, commit
  and push. Cuts nothing.
- `cut-release` — the procedure in `docs/upgrades.md`, and only on an explicit
  go-ahead.
- `product-kit` — rebuild `docs/product/`: the tiered feature list, and a
  screenshot of every screen of the demo ledger.

Each points at the guides rather than restating them, because a copied rule
drifts.

**Synthetic data is the demo ledger, and nothing else.** Screenshots, a design
review, a smoke test or a look at the app with something in it all load
`scripts/demo-ledger/demo-ledger.json`, a Simple Balance file exported from
this application, with `scripts/demo-ledger/load.mjs` or `demoLedgerMove` —
never a generator, and never a ledger typed in through the forms or the API for
the occasion. A screen or record it does not reach is added to the file and
saved back with `save.mjs`, so the next use has it too; its README has the
loop. A browser or integration test that needs one exact shape still builds
that shape itself, because a test that depends on a fixture's figures breaks
whenever the fixture grows.

## Definition of done

- Add focused tests for changed domain behavior and run the story verification
  commands from `tasks/product.prd.json`.
- Run `npm run verify` before declaring a story complete.
- For database behavior, run the PostgreSQL integration suite when a test URL is
  available. For UI changes, verify keyboard use and responsive layouts.
- Keep changes story-scoped. Do not reset, discard, or overwrite existing work.
- Never use `--yolo`, `--dangerously-bypass-approvals-and-sandbox`, or deprecated
  `--full-auto` in automation.

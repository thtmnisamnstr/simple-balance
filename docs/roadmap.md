# Roadmap

What is planned, in the order it is planned, and the evidence each item rests
on. Stories continue the numbering in `tasks/product.prd.json`, which records
the product as built rather than the product as intended; nothing here is
committed to until it moves there.

Two questions decide whether something belongs on this list. Does it make the
product more complete? And does it make it simpler to explain? A feature that
only answers the first is how a ledger turns into a suite.

The plan comes first, then what is deliberately not planned, then what the owner
has decided about it. The stories already built, with how each was met, are
at the end.

## Where the evidence comes from

Two research passes in August 2026, each fanning out across web sources and then
putting every claim to independent reviewers whose task was to refute it. The
first covered the self-hosted and open-source field: Firefly III, Actual Budget,
and the plain-text accounting engines (Ledger, hledger, Beancount). The second
covered the commercial products: Monarch, YNAB, Copilot, Quicken Simplifi,
Rocket Money, PocketGuard, PocketSmith.

Six more in December 2026: the commercial field again, the open-source field
again, the products people use beside a ledger, what people are trying to get
done, what the next round of budgets should hold, and what to build next. They
read vendor pages, release notes, help centers, source code and public request
boards. They were not put to reviewers the way the August ones were, so a
December claim here is one somebody read on a page, and no more than that. A
link beside a claim is where it was read, on 23 or 24 December 2026.

Vote counts are quoted from other products' request boards. They compare within
one board and never across two, old requests have had longer to collect them,
and none of them is from this product's own users.

**Not established, and not to be treated as covered:** Reddit, which could not
be read. How many people refuse to link a bank account: there are votes and
comments and no figure. Where Mint's users went after it shut down. Which of our
own users would pay for what. Whether any single feature keeps people, which
nobody publishes. And whether the bank data ChatGPT and Claude now read may be
passed on to another connector, which decides how bank sync is built (SB-021).

### What the field looks like

**Asking where the money went is now free.** ChatGPT has read bank accounts for
its free users in the United States [since October 2026][openai], and Claude for
its paid ones [since November][claude-pf]. Neither page describes a ledger, a
correction that balances, or books somebody owns. So a dashboard and a chat box
are no longer reasons to choose anything, and books that can be checked are. The
place for this product is to be what the assistant reads and proposes to.

**A subscription costs between about $60 and $200 a year.** Monarch is [$99.99,
or $199.99 for Plus][monarch-price]; YNAB [$109][ynab-price]; Copilot
[$109][copilot-price]; Quicken Simplifi [$6.99 a month billed yearly, and less
in the first year][simplifi-price]; PocketGuard [$74.99][pocketguard-price];
Lunch Money [from $60][lunchmoney-price]; Tiller [$99][tiller-price]. This
product's hosted plan is $30, no yearly subscription read costs less at full
price, and the free one holds back only how many accounts are in use. Three of
the others charge for the exit: [PocketGuard][pocketguard-price] and
[EveryDollar][everydollar] list export under the paid plan, and Rocket Money did
when it was read in August.

**An official connector for an AI assistant is ordinary.**
[Monarch's][monarch-mcp], [YNAB's][ynab-mcp] and
[PocketSmith's][pocketsmith-mcp] can write if they are allowed to, and
[Copilot's][copilot-mcp] and [Simplifi's][simplifi-mcp] only read. Among the
self-hosted, Sure, ezBookkeeping and Beancount.io ship their own, where Firefly
III and Actual have community ones. This page used to say that Monarch had no
official way in and that nobody had a staging tier in any form. The first
stopped being true in October. The second was too broad: YNAB holds imported
entries for approval, though an unapproved one [still counts in the
plan][ynab-approve], and Copilot's own assistant asks before it edits.

What still holds is narrower. **We found no other connector whose proposals wait
in a queue, touching no balance and no report, until a person commits them, and
which an outside assistant cannot skip.** Open Net Worth comes closest, with a
setting that asks for approval, and its documentation says a tool set to ask
[runs straight away when another app calls it][opennetworth].

**People who will not link a bank are poorly served, and they say so.** Rocket
Money's request for accounts without one has [1,429 votes and no
answer][rocket-manual]. YNAB shipped a [CSV converter][ynab-csv] in September
and [file import on the iPhone][ynab-ios] in December for people who cannot
connect a bank or would rather not. Among people who budget at all, one survey
has pen and paper at 37%, spreadsheets at 27% and phone apps at [22%][debtcom].
This is the group the product already fits best.

**Most are still not double-entry.** They are single-entry categorized registers
with budget overlays, which is why so much of what they do has no analog here
and needs none.

## Who the plan is for

Eleven situations were walked through the product in December, by reading the
code rather than by watching anybody. These are the ones that ordered the plan.

| Somebody who | Is held up today by | What answers it |
| --- | --- | --- |
| Is starting with nothing | Nothing, since the story beside this was built | SB-040 |
| Refuses to link a bank | Nothing, since the three stories beside this were built | SB-037, SB-038, SB-039 |
| Is leaving another product | Nothing, since the two stories beside this were built | SB-037, SB-038 |
| Pays a card, a loan or a mortgage | Nothing, since the two stories beside this were built | SB-037, SB-045 |
| Keeps books they must be able to defend | Nothing, since the story beside this was built | SB-024 |
| Works for themselves, or answers for somebody else's money | One set of books to a login, since the first story beside this was built | SB-043, SB-047 |
| Shares some money and not all of it | One set of books to a login | SB-047, SB-022 |
| Works through an assistant | Nothing, since the story beside this was built, but it is in no assistant's directory | SB-042 |
| Runs it at home | A plain address on a home network is refused | SB-041, SB-048 |

## The plan at a glance

Size is of the work: S is one area of the code, M a new page, table or
credential, L a change that reaches most services. Every item is on both plans
unless it says otherwise, because only the number of accounts and the
advertising differ between them (`docs/monetization.md`).

| Order | Story | | Size | Why it is here |
| --- | --- | --- | --- | --- |
| 1 | SB-041 | Single sign-on, a second factor and passkeys | M | The largest gap for a self-hoster, and owed to anybody |
| 2 | SB-049 | A token for programs that cannot sign in | S | A spreadsheet or a dashboard can send one and cannot refresh one |
| 3 | SB-047 | Several sets of books for one login | L | Three situations need it before anybody shares anything |
| 4 | SB-022 | Account sharing with roles | L | Rests on SB-047 |
| 5 | SB-021 | Bank sync, with the person's own connection | M | Wanted by many, and what is built already makes it better |
| 6 | SB-048 | Installing at home | S | Rivals are in the home-server stores and this is in none we looked at |
| 7 | SB-023 | Attachments | L | After SB-046 has shown whether a link is enough |
| 8 | SB-051 | Investments | L | The owner wants it in time. Nothing about it is decided yet |

The order is a judgment, and the owner agreed to it on 24 December 2026. Two
days later the owner asked for four stories ahead of SB-041, which were SB-024,
SB-032, SB-045 and SB-050, and they are built. Bank sync was second on this page
until December and is fifth. What a sync gets wrong is duplicates, transfers
that arrive as two entries, and entries that never arrive, and it needed the
stories that deal with those to come first: SB-037, SB-038 and SB-024.

## SB-041 — Single sign-on, a second factor and passkeys

**Priority 211. Depends on SB-031.**

A password or Google is all there is. Firefly III's most wanted open request is
[sign-in through any OpenID Connect server][firefly-oidc], at three times the
next, and home servers run Authentik, Authelia and Pocket ID in numbers.
Actual's request for a second factor and passkeys has [189 votes][actual-2fa],
and Simplifi's has 317. Copilot added one in March. Sharing and bank sync both
raise what a stolen password is worth, so it comes before them.

**Acceptance criteria**

- A deployment names an OpenID Connect issuer, a client and a label, and the
  sign-in page offers it. `ALLOWED_EMAILS` decides who may create an account by
  it, as on every other path, and nothing after that
- An address is linked to an account that already exists only when the issuer
  says it verified it
- Anybody may add a one-time code app or a passkey to their own account, and
  take it off again after proving who they are
- Recovery codes are shown once. A deployment with no mail server needs them,
  and an operator has a documented way to help somebody who lost everything
- A second factor is asked for at sign-in and before a connection is approved,
  and never of a token already issued
- All of it is session-only, with a named exception in the parity test

## SB-049 — A token for programs that cannot sign in

**Priority 213. Depends on SB-030.**

SB-030 serves a program that can sign in and refresh. Google Sheets, Excel,
Grafana and a phone's shortcut can send a token and can do neither, so today
they are left with the CSV export and a person to press the button.

A token that lasts is worth more to whoever steals it than one that lasts an
hour, so this one does less, for a time somebody chose, under a name they will
know it by.

**Acceptance criteria**

- Somebody signed in makes one in Settings: a name, what it may do, and the day
  it ends. It only reads unless they say otherwise, and never lasts for good
- It is shown once. What is kept is a digest of it
- It works on `/api/v1` and `/mcp`, on the scope of whatever it calls, and it
  can never make another token
- Settings lists each one with when it was last used, and ends it at once.
  Changing a password ends all of them, as it does every agent's sign-in
- Activity names the token that did a thing
- A guide shows one in a spreadsheet, and was followed before it was published

## SB-047 — Several sets of books for one login

**Priority 220. Depends on SB-043. First half of SB-022.**

Somebody who mixes joint money with their own, a freelancer, and an executor
each need two sets of books that never touch. A login has one, so the second
needs a second email address. In a 2026 survey [36% of couples mix joint and
separate money][couples] and 38% pool everything: sharing one set of books whole
does not serve the first group.

Building this before sharing separates the two hard parts. Every query is scoped
by the person today, and gains a book here with only one person ever in it.
Roles come after, over something already proven.

**Acceptance criteria**

- A person may have several books, each with its own accounts, categories,
  budgets, queue and history, and nothing crosses from one to another
- Everything there today is the person's first book, with no change to any
  address, token or file
- Which book is open is always on screen, is in the address, and is named by
  every MCP reply
- A token is for the books it was granted, and an older one is for the first
- Isolation is proven between books as it is between people
- A plan's limit counts the accounts in use across all of a person's books, or a
  second book would be a way around it

## SB-022 — Account sharing with roles

**Priority 221. Depends on SB-047.**

More than one person in one set of books, with a role deciding what each may do.

YNAB, Copilot, Lunch Money and Origin include it in the price, and shared
accounts are the most wanted request in [ezBookkeeping][ezbookkeeping-share].
The smallest useful slice is a guest who can only read: a partner who wants to
look, a relative, an accountant.

The hard part is not the sharing. Authorization has one dimension today: a row
belongs to a `userId` and every service query is scoped by it. SB-047 adds the
book. This adds the role, and every one of the MCP tools then asks a per-book,
per-role question. That multiplies against the three scopes already there, and
the resulting matrix is the thing most likely to develop a hole nobody notices.

Worth settling before any of it is built: whether a role is a property of the
book or of the invitation, and what happens to shared data when one participant
deletes their account.

**Acceptance criteria**

- A book may be shared with named people, each holding a role, beginning with
  one that only reads
- Roles are enforced in the services rather than in the UI, so an agent and a
  browser get the same answer
- Tenant isolation still holds for everything unshared, proven the way it is
  proven now
- An agent's scopes intersect with its holder's role, and never widen it
- Every action records who did it, in which book, in the audit log
- Withdrawing access takes effect immediately, for sessions and agent tokens
  alike
- Deleting an account removes that person's own books and their access to
  others', and takes nobody else's data with it
- The owner of a book pays for it. A guest never does, and a book they were let
  into uses none of their own places

## SB-021 — Bank sync, with the person's own connection

**Priority 230. Depends on SB-037 and SB-024.**

Its absence rules this product out for many people, and it is what the users of
products that have it complain about most: duplicates, missing entries and
broken connections, at Monarch, PocketSmith and Rocket Money alike. So it comes
after the things that make its mistakes easy to see and put right.

**The hosted price cannot carry a provider the operator pays.** A yearly
subscriber nets $28.62. Teller and Stripe list $0.30 a connection a month, so
five connections cost $18 of it. What works for a hosted and a self-hosted copy
alike is a connection the person brings and pays for. In the United States that
is [SimpleFIN][simplefin], at $15 a year. In Europe, for a self-hosted copy, it
is Enable Banking's free use of one's own accounts, which Firefly III documents
and Actual now uses.

**Try the free one first.** ChatGPT and Claude read bank accounts themselves
now. If an assistant may pass what it read to this product's connector, new
entries land in the queue with no key stored, nothing to run and nobody to pay.
Neither company says whether it may. One afternoon with a subscriber's account
settles it, and a yes makes the rest of this story smaller.

Whatever is chosen arrives as another importer feeding the review queue rather
than as a second way to write to the ledger.

**Acceptance criteria**

- Synced rows land on Staged transactions and are committed the same way
  imported ones are
- Duplicate detection covers rows that arrive by sync and by file, including the
  same row arriving both ways
- A connection that fails, expires or is revoked says so plainly and loses
  nothing already staged, and one that has brought nothing for a while says that
  too
- **No bank password is ever held.** What is held is a read-only key, encrypted,
  that the person can cancel at the provider. The owner agreed to that, in place
  of "no bank credential is stored in a form the deployment can use on its own
  behalf", which rules out every provider, including the ones that work this way
- Before anybody starts, the page says that the connection costs $15 a year, who
  it is paid to, and that it is not this product
- The provider's balance is offered to reconciliation and never written
- Sync is optional, and every part of the product works without it

## SB-048 — Installing at home

**Priority 235. Depends on SB-041.**

Actual, Firefly III and Sure are in the app stores for Umbrel, TrueNAS, Unraid,
CasaOS and Proxmox, and this product is in none that was checked. The obstacle
is a decision rather than packaging: in production `APP_BASE_URL` has to be
HTTPS unless it is localhost, and those stores open an app at a plain address on
a home network, so the container would refuse to start there.

**Acceptance criteria**

- One compose file runs the application and a PostgreSQL that is fit to keep,
  with its backup, for one household
- Plain HTTP is allowed on a private address alone, by a setting named for what
  it gives up. It warns at every start, and refuses to run beside billing
- It is listed in two of the stores, by the routes they publish
- The app can be added to a phone's home screen, and says plainly that it needs
  a connection

## SB-023 — Attachments

**Priority 240. Depends on SB-046.**

A receipt or a statement kept against the entry it belongs to.

Commonly asked for, and it brings things this product has been able to avoid: a
place to put bytes, a much larger backup, content types and everything that
comes with accepting files, and a new class of material an agent could be handed
by somebody else. At two hundred receipts of 500 KB a year, one person adds 100
MB to the database and to every copy of its backup. SB-046 comes first to find
out how much of the need is left.

If it is built, an agent should get metadata and never the file, and never the
ability to upload one.

**Acceptance criteria**

- A file is attached to a transaction and survives export and re-import, or its
  absence is stated plainly
- Deleting a transaction and deleting an account both dispose of attached files
- Backup and restore are documented for whatever storage this introduces
- Uploads are bounded in size and type, and a rejected upload changes nothing
- An agent may learn that an attachment exists and never read or write one

## SB-051 — Investments

**Priority 230. Depends on SB-024. Not yet scoped.**

Shares and funds held as what they are, a quantity bought at a price, where today
an account holds one currency and nothing else. On 26 December 2026 the owner
asked for it to be on the way rather than ruled out, and it is why an amount goes
on being taken with a fraction of a cent. It needs research before it needs
criteria: what a holding is in these books, whether a gain is income, and where a
price comes from, which the list below argues against fetching.

## Smaller things, for when there is room

Each is worth doing and none is worth an arc. They go in beside a story that
touches the same page.

| | Why |
| --- | --- |
| Group and order accounts, one level, with a subtotal | [152 votes at Actual][actual-groups], 207 at Simplifi |
| An entry's history, on the entry, and Activity by record | Monarch shipped the first as a headline in July. An agent can read what an edit changed and a person cannot |
| Sort, page and deleted entries in the address | Going back to a list loses the three. What it is narrowed to is kept. The forecast's three choices are lost the same way |
| Tell an agent which fields of a draft were ignored | `note` where `notes` was meant takes the notes off an entry and says nothing. `/api/v1` refuses it from the start; an agent's tool took it in 0.2.2, so name it in `warnings` for a release and refuse it in the next |
| Ask which way a card's amounts go | A card's CSV from a program nobody has listed, with purchases as positive and payments as negative, is read the usual way round. The choice is on the page, and nothing asks |
| Saying when a paid plan ended | The Overview asks which accounts to keep, and nothing says what ended or when: no mail, and nothing in Activity |
| What a recurring transaction has made | Its page counts what was committed and discarded, and neither number opens anything. It needs a filter on `list_transactions` |
| Skip one occurrence of an expected bill | 209 votes, first on Lunch Money's recurring board. Makes the forecast honest |
| What people owe you, as a list | Small and steady in Sure and Actual; a view over SB-044 |
| Hide amounts | Monarch and YNAB both shipped it this year |
| Undo, after a delete or a mass edit | 65 votes and 53, and everything needed is in the books already |
| Bulk restore | The one mass action with no way back |
| A refund marked as one, in the lists and the CSV | It reads as a deposit like any other, and only the reports count it against spending. The CSV half is a new column |
| Keyboard shortcuts for the queue | 126 votes at Lunch Money |
| A weekly or monthly email | Three rivals send one. No vote counts found |
| A plain page on who can read what | Whether a bank password is needed, who sees the books, how to leave |
| A feed of what is coming, for a calendar | [2 votes at Actual][actual-calendar], against 67 for a calendar inside the app |
| Amounts typed the way a page here writes them in India, Switzerland and in Arabic digits | `12,34,567.89` and `1'234.56` are refused, never misread, beside the same figure shown that way |
| The last cramped places on a phone | The import preview's status takes a swipe to see, and at 320px the picker that says a group adds up its categories' budgets is cut short |
| Refuse what 0.2.3 only warns of in an agent's sign-in | Plain `http` to another machine, an address that is no URL, and another server's name. The log names each from 0.2.3 on. The first stops an agent on a home network with no certificate, so ask who has seen the line before taking it away |
| A stated screen reader promise, tested | Blind users choose on it, and no rival read makes one |

## Deliberately not planned

Each of these has been asked for somewhere. The case against the decision is
written beside it, because that is what would reopen it.

**A feed of market prices.** This is about where a price would come from, and not
about holding investments, which is SB-051. A price feed is a live external
dependency, a rate limit, and a source of numbers that can be wrong in a product
whose whole argument is that its numbers are right. Holding crypto as a native
quantity says exactly what is known and nothing more. Demand is real, at 86
votes on Actual's board, and Wealthfolio and Ghostfolio serve it well. What most
people need from it is to say what an account holds today, which SB-024 does.

**One total across currencies.** 359 people have asked [Actual for
it][actual-currencies]. It needs a rate, and any rate here would be a number
nobody can check against a statement. The first people in that thread complain
of the opposite: their francs and euros being added together.

**A rules engine for auto-categorization.** The agent is the rules engine. One
holding `ledger:read` and `ledger:stage` categorizes better than any pattern
list and leaves its work somewhere it can be looked at. A second, dumber
automation path would duplicate the surface and undercut the reason MCP is here.
The counter-argument used to be recorded here as real: the agent is not present
during an import unless somebody invokes it. SB-039 answered the common case of
it without a rule list. If that turns out not to be enough, this is the entry to
revisit first.

**Tax forms, and filing.** TurboTax reads a TXF file on the desktop and not
online, the codes in one are a year's tax law to keep up with, and HMRC has
[paused applications][hmrc] from new software. A year summary by category
(SB-043) serves the same people in every country.

**Invoices, customers, payroll and stock.** That is where a ledger becomes a
suite. GnuCash's own guide calls receivables and payables too complicated to be
worthwhile for most people at home, and users of the personal ledgers read in
December are not asking.

**A chat inside the app.** ChatGPT gives one away. The assistant somebody
already has can do more here than one we could pay for, and Sure's users asked
for a way to hide theirs.

**Bill negotiation, retailer orders, receipts by email, paid receipt reading.**
Each is a service with a running cost or somebody else's website to keep up
with. At $0.08 a receipt and two hundred receipts a year, the last would cost
more than half of what a subscriber brings in.

**Splitwise and Home Assistant.** [Splitwise's terms][splitwise] keep a paid
service from using its interface. Under five hundred homes run Home Assistant
with any finance product at all.

**Native phone apps.** The pages work on a phone since SB-036, and SB-048 puts
them on the home screen. What only a native app gets is Apple's own feed of
transactions, which needs Apple's approval.

**OpenTelemetry inside the application.** Metrics reach New Relic, or any
other backend, through a collector that scrapes the Prometheus text format the
process already serves, so moving the process itself onto the OpenTelemetry SDK
would buy the same series again at the cost of an export pipeline in the
request path and the backend's credential in every process. Decided in October
2026, for the release after 0.2.1; `docs/architecture.md` §Metrics, and why the
process does not speak OTLP has the argument. The counter-argument is real:
traces are a signal the text format cannot carry, and if this product ever
needs one request followed across the API, the database and Stripe, the SDK is
the way to get it and this is the entry to revisit.

**Lead generation, and anything that monetizes the data.** Not a product
decision.

**Advertising was in that sentence until 0.2.0, and half of it still is.** This
entry used to read "Advertising, lead generation, and anything that monetizes the
data", and it is edited rather than deleted because the reasoning is what
changed, not the mind.

What shipped is an operator's choice, off unless they set `ADSENSE_CLIENT_ID`
and sell the paid plan — an ad goes only to an account on a limited plan — and
it monetizes no data: the server decides placement and the browser is never
told the rule, so a subscriber's page never fetches Google's script at all;
requests are non-personalized unless a consent platform is collecting consent;
and nothing about anybody's ledger leaves the deployment. `docs/monetization.md`
states the cost to the operator in their own words before they turn it on, and
`docs/standards/operations.md` §One process, one database counts what the browser
reaches separately from what the server does, precisely because they are
different promises to different people. A second kind is built and unreleased:
the house ad, this product's own advertisement for its paid plan, off unless
`SB_HOUSE_AD` is set, on the same placement rule, and loading nothing from
anywhere, so there is no third party in it at all.

The part of the original position that stands is the part that was really load
bearing: this product does not sell what it knows about anybody. An operator
choosing to show advertisements on their own deployment is a different thing from
this project turning a ledger into an audience, and the design is what keeps the
two apart rather than the intention.

## What the owner has decided

Eight questions stood here, each holding up a story. They were answered on 24
December 2026, and each answer is now an acceptance criterion where it applies.

| Asked | Decided | Where |
| --- | --- | --- |
| Is the order right? | Yes. SB-042 was the first to move up if agents turned out to be how this wins people, and is built | The plan |
| A token that lasts, for a spreadsheet? | Yes, as a story of its own: named, read-only unless somebody says otherwise, shown once, with an end | SB-049 |
| Three choices for budgets? | Yes to each: the month under way above the form, a bill's difference rolled on, and a month that starts on payday afterward | SB-032, SB-050 |
| Hold a read-only bank key, and let sync cost $15 a year paid to somebody else? | Yes to both, said plainly first | SB-021 |
| How long may an agent go unused? | Ninety days | SB-042 |
| A copy at home without HTTPS? | On a private address only, by a named setting that warns, never beside billing | SB-048 |
| Several books, and sharing: what counts, and who pays? | The limit counts accounts across all of a person's books. The owner of a book pays | SB-047, SB-022 |
| No outside advertising on the hosted service? | Promised | SB-040 |

## What is built

The stories behind the product as it stands, newest first. A heading marked
**done** is in a release. The first nineteen are written, tested and waiting for
the next one. Each says how it was met, and what was relaxed on the way, because
that is where the decisions are.

## SB-050 — A month that starts on payday

**Priority 215. Done, unreleased, carrying migration 0042. Depends on SB-032.**

Somebody paid on the 25th budgets from the 25th. A budget's month started on the
1st, so their rent and the pay that covers it fell in different months. Two
ideas of a month on one page would have been worse than either, so every period
in a budget, a report and the forecast had to move together.

**What was built**

- The day is chosen once in Settings, and it holds for budgets, the forecast,
  reports by month, quarter and year, and the ranges the pages offer. An agent
  and a program can read it and set it.
- A day some months do not have is their last one, worked out from the chosen
  day each time, so the 31st gives 28 February and then 31 March.
- A change counts from the first month to begin after today, and the page gives
  both dates before it is saved. Months that are over keep the days they had,
  and no budget, posting or carry is touched.
- A budget is still kept under the first of a calendar month, which is its name
  and not its first day. That is what lets a 0.2.2 server go on reading it.
- Somebody who never chooses has the queries they had.

**What was relaxed**

- **The year summary stays on the calendar year,** because that is what it is
  printed for, and it says so to somebody who chose a day. Any two dates can
  still be typed.
- **A budget that saves up once keeps its date as a period.** Changing the day
  afterward can move which days that period covers. One that repeats keeps its
  date.

## SB-045 — Loan payments, and a split part that lands in an account

**Priority 218. Done but for one part, unreleased, carrying migration 0041.
Depends on SB-017 and SB-036. Reversed two rules in `AGENTS.md`, on the
record.**

A bank shows a mortgage payment as one line. In the books it is principal, which
moves to the loan, and interest and escrow, which are spent. An entry could not
be part transfer and part spending, so it was two entries, neither matching the
bank's line. A paycheck with a retirement contribution, a dinner a friend owes
half of, and cash back at a till are the same shape.

The ledger could already settle it, since a split is one side of an entry cut
into legs. What it touched was everything that assumed a leg has a category, and
everything that assumed an entry reaches two accounts at most.

**What was built**

- A part of a split is filed under a category or goes to another of the person's
  accounts in the same currency, and never both. A retirement contribution runs
  the other way from the pay it came out of, so a part in an account may.
- Spending counts the parts with a category. The loan's own page shows the
  principal as money that arrived, and opens the whole payment.
- The bank's one line is compared with the payment as a whole, and the lender's
  with the part that reached the loan. That second line is offered as the other
  end of the part, and joining it leaves one entry that remembers both banks'
  references. Undoing gives it back.
- Templates, recurring transactions, the queue, a CSV and a Simple Balance file
  all hold one. A mass edit refuses it, as it refuses any split.
- A loan holds a rate and a payment. Its page says about when it ends, how much
  interest is still to come, and what paying more would do. It reads the balance
  and enters none.
- The form offers a payment's interest from the rate and the balance, and works
  out the principal. Nothing is filled in until somebody presses it.
- Budgets says what moved to accounts outside the budget, which lowered what was
  left to assign with nothing to show for it.

**What was relaxed**

- **The guide is written and not published.** The guides live on smpl.money, in
  another repository, and one that describes this has to wait for the release
  that carries it. The steps are in `docs/how-to.md` until then.
- **A line that is already in the books is not joined to a part.** Joining would
  have to delete an entry, so it says what to do instead.
- **Cards and credit lines have no projection.** What is owed and what is paid
  both move, and a date worked out from either would be wrong.
- **The projection takes a twelfth of the yearly rate each month,** or half of
  it twice a year for a Canadian mortgage. A lender that counts days is out by a
  month at most over a loan's life, one that adds interest once a year by about
  six, and either by up to 8% in a single month. So the page says "about", and
  the form says the statement has the exact figure.

## SB-032 — Budgets, the next round

**Priority 214. Done, unreleased, carrying migration 0040. Depends on SB-019,
SB-025 through SB-029, and SB-036.**

The model already covered the budgeting methods, as the table under SB-019
shows. What was missing is what people do with a budget every month: saving for
bills that come back, asked for on [Simplifi's board (162
votes)][simplifi-annual] and
[Lunch Money's (146)][lunchmoney-annual]; starting from what was really spent,
because [people underestimate spending by picturing a typical
month][expense-bias]; a year on one page, with [178 votes at Lunch
Money][lunchmoney-year]; changing a budget part-way; and what is left to spend,
which over 90% of a [2017 panel][cfpb] wanted to see and about 2% had anything
that showed.

**What was built**

- A budget saving toward a date says how often it comes round. Each payment is
  settled against the due date it is nearest, so one that is early or late does
  not empty the fund for the next. What is left over counts toward the next bill
  and a shortfall is added to it. The next date is worked out when the budget is
  read, and nothing stores it.
- A saving goal is a line of progress, "$860.00 of $3,000.00. 14 months to go.",
  which is Lunch Money's most wanted request, at [517 votes][lunchmoney-goals].
- **Set up from what you spent** shows each category's average and highest
  month, counts a month with nothing as nothing, and offers a repeating fund
  where the spending comes a few times a year. It saves all of the budgets or
  none, and leaves the ones there alone.
- **Whole year** has a table for each currency, stops spending at today, and
  names a weekly budget as left out.
- An amount moves from one budget to another, both or neither, and can be moved
  back. One changed from a chosen month on leaves the months before it, and what
  they carried, as they were.
- What is still to come this month comes from the forecast, is marked as not
  having happened, and enters no other figure.
- The month under way comes first on the page once somebody has a budget.
- Agents have all of it, in seven tools.

**What was relaxed**

- **A move between budgets does not travel in a Simple Balance file.** It is
  kept in the history. The two amounts it left do travel.
- **A group and a category inside it cannot trade amounts,** because the group's
  amount already covers the category.
- **A fund cannot tell a bill from other spending in its category.** It says
  which month it took the bill to have been paid in, so that a wrong guess can
  be seen.

## SB-024 — Reconciliation, and setting a balance

**Priority 209. Done, unreleased, carrying migration 0039. Depends on SB-018.**

This was last on the list, on the argument that the review queue already catches
most of what reconciling is for. The evidence went the other way. **A queue
shows what arrived, and cannot show what never did.** That is the complaint in
Lunch Money's request, which has [173 votes and people leaving over
it][lunchmoney-reconcile], and every double-entry product read has it. Quicken
is [adding it to its web product][quicken-reconcile] now.

Others lock what has been reconciled. These books are append-only and audited,
so nothing needs locking: a warning is enough.

**What was built**

- An account is reconciled to a statement's date and balance. The balance a
  bank's file carried is offered, with the day the file gives for it.
- Entries are ticked, and what is left to find is on screen all the while. What
  the file has and the books do not is listed, and the other way round.
- What cannot be found is recorded as one entry dated the statement date, only
  when somebody asks. It is neither income nor spending until it is filed under
  a category, and has a line of its own in the cash flow and the trial balance.
- **Update balance** does the same on any account with no statement.
- Each account says when it was last reconciled and how many entries since are
  not. A finished reconciliation can be reopened, and that is recorded.
- Changing an entry that alters a balance somebody agreed says so before it is
  saved. The reconciliation then says how far out it is and what changed, and
  offers to correct its adjustment.
- An agent with `ledger:stage` prepares one. Finishing it needs `ledger:write`.

**What was relaxed**

- **Nothing puts a stated balance right by itself.** Adding an older entry could
  have shrunk the adjustment to make room for it, as some products do. Here it
  warns and offers, because nothing in these books changes a figure unasked.
- **A QIF carries no closing balance,** so none is offered from one.
- **The balance sheet has no line for adjustments,** because it lists accounts
  and has no equity section to put one in.

## SB-046 — A link on an entry

**Priority 219. Done, unreleased, carrying migration 0036. Depends on nothing.**

Most of the demand for attachments is old, and the newer requests are for less:
a link to a receipt, or to a document in Paperless-ngx. The comments under
Actual's [219-vote request][actual-attachments] ask for that by name. It keeps
every byte out of the database and every file away from an agent, and it may be
all that is needed (SB-023).

**What was built**

- An entry holds up to five links, `http` or `https` only. One with a name or a
  password in it is refused, because it would put a password in the books.
- Each is on its transaction's row by the name of the site it leads to, and opens
  in a new tab that is told nothing about where it came from.
- The server never opens one, which a test holds by listening for it.
- They travel in a CSV and in a Simple Balance file, and an agent writes them
  under the scope that writes the entry.

**What was relaxed**

Nothing in the criteria. A template and a recurring transaction hold none, and a
copy of an entry leaves them behind: a receipt is for one purchase.

## SB-044 — Tags

**Priority 217. Done, unreleased, carrying migration 0037. Depends on nothing.
The README said tags were not planned; this reversed it.**

A category says what the money was for, and an entry has one. A tag says
anything else: a trip, a client, "owed to me", "for my taxes". Firefly III,
Sure, ezBookkeeping, hledger, Beancount, Monarch, Copilot and Lunch Money all
have them, so an import from any of them lost something. They also do several
jobs that would otherwise each want a feature: business spending kept apart, a
holiday's cost, money somebody will pay back.

The danger is the second way to say the same thing. So a tag has no kind, holds
no budget, and appears in no total beside a category.

**What was built**

- An entry carries up to twenty tags, and so does each part of a split. Typing a
  name makes one when the entry is saved, as a payee is made.
- Putting a tag on or taking one off writes no posting. It moves the entry's
  version, as relabeling a part of a split does.
- Transactions, saved filters and reports can be narrowed to any number of them,
  and a mass edit adds some or takes some off. The report by tag counts an entry
  with two under both, says so, and gives no total.
- They travel in a CSV and in a Simple Balance file, and come in from Firefly
  III, Monarch and Sure. Any other CSV can say which of its columns holds them.
- The Tags page renames, merges and deletes them. A tag is taken off everything
  that names it, templates, recurring transactions and saved filters among them,
  and nothing else about an entry changes.
- An agent with `ledger:stage` proposes them on a new entry or on one in the
  books. A new name is made only when somebody commits it.

**What was relaxed**

- **A tag's name has no comma in it**, because a comma is what goes between two of
  them, in the form and in a CSV's cell. One that arrives in a file with a comma
  is read as two.
- **A tag goes when an edit takes it off its last entry**, as a category does, so a
  misspelling does not stay in the list.

## SB-043 — Reports for chosen accounts, that leave the page whole

**Priority 216. Done, unreleased, carrying migration 0038. Depends on SB-018 and
SB-036.**

A report covered every account or none, and it could not be downloaded.
Somebody who works for themselves needs the business accounts alone, a couple
the joint one, an executor something to hand to a lawyer, and all of them were
held up by the same two things.

**What was built**

- Every report takes a set of accounts, in the browser, over MCP and in the
  address. Split the accounts any way and the figures for the parts add up to the
  figures for the whole. A narrowed trial balance has a row for what moved between
  the accounts chosen and the rest, so it still comes to zero.
- Every report downloads as a CSV holding what is on screen.
- **Account statement** is one account between two dates as a bank would write it,
  and prints.
- Any report but a weekly one can stand beside the year before, column by column.
- **Year summary** is income and spending by category between any two dates, with
  the entries behind each figure when they are asked for, to print or download. It
  says it is not tax advice. The same entries are one press away on the reports
  they belong to.
- What Transactions or a report is narrowed to can be saved by name. Its address
  holds the filter's id and nothing the filter says. A range such as This month
  is kept by name and moves on with the calendar.
- Archived accounts, and today, are treated as every report already treated them.

**What was relaxed**

- **A year before is not offered by week**, because weeks start on different days
  from one year to the next.
- **A saved filter does not travel in a Simple Balance file.** It is about how
  somebody looks at a ledger rather than part of one.
- **A saved filter cannot name a category or a payee.** Each of those has a page
  of its own with an address to keep.
- **The entries behind a figure stop at 10,000 in the browser and 150 for an
  agent.** A longer list is refused with the number there are, never cut short.

## SB-042 — Connecting an agent, from the product itself

**Priority 212. Done but for two parts, unreleased, carrying migration 0035.
Depends on SB-020.**

Settings said nothing was connected and never gave the address to connect to. A
client that did not ask for less was given write access. Activity said "Agent"
and not which. And a sign-in that went unused for seven days ended, which cut
off anybody who asks their assistant something every other week and any
automation that runs monthly.

**What was built**

- Settings shows the address, with a button to copy it, and what each level of
  access allows, with reading and proposing named as the place to start.
- The consent screen offers every level up to the one asked for. Choosing less
  takes back what that agent held beyond it, and `whoami` tells the agent what
  was held back.
- Activity and each transaction's history name the agent that acted. Its name is
  looked up from its registration, which never changes and is never deleted once
  somebody has approved it, so it is the name it had at the time.
- An agent has a page: what it is waiting on, what it did, and the button that
  ends its access. It is still there afterward.
- A sign-in lasts ninety days unused, and the consent screen says so. One
  already approved gets the longer time at its next refresh.
- Guides for n8n and for a photo of a receipt, each written from having done it.

**What is not done**

- **Neither directory listing has been submitted.** Only the owner of the hosted
  service can. [Agent directories](agent-directories.md) has the text, the test
  cases and the steps for [Claude's][claude-directory] and ChatGPT's.
- **There is no guide for an assistant's own bank link**, because it was not
  tried. It takes a real bank account linked to an assistant.

**What was relaxed**

Used refresh tokens are remembered for seven days and not ninety. That memory is
only how a second use is told from a token nobody had, and an agent in use would
otherwise leave two thousand rows.

## SB-040 — A first screen with somewhere to go

**Priority 210. Done, unreleased, carrying migration 0034. Depends on SB-036.**

A new account opened on an Overview that said there were no accounts and offered
one button. In a random sample of an expense tracker's users, [76% made their
first record on the day they signed up][expense-study]. The money guides this
product carries could be read by an agent, and nothing in the pages told a
person they exist.

**What was built**

- An empty Overview offers three ways to start: bring in a bank file, add an
  account by hand, or look at an example first. Somebody whose accounts are all
  archived is told that instead.
- Importing a file with no account here asks what to call the one it came from
  and opens it with the import, on the day of the file's earliest row. An agent
  does the same with `newAccount`, and needs `ledger:write` for it.
- The example is one month of the demo ledger, recorded, on a page of its own
  that calls no route. A test works the recording out again from the file.
- Twelve starter categories are offered to somebody who has none, with nothing
  ticked, and the answer is kept with their settings.
- Every page with nothing on it yet says what will be there and how to put it
  there, and links a guide on smpl.money. The titles are held to the copies an
  agent reads.
- The first screen mentions no budget, and the Overview's Budget panel is shown
  only to people who have set one. In the same study [6 to 7% had ever set a
  limit][expense-study].
- The sign-in page says "No bank login, ever". Where a plan is sold and no
  AdSense account is named it adds that no other company advertises there.

**What was relaxed**

The Categories page still speaks of budgets, in its Groups section, because a
group is for budgeting several categories together. And the page saying there is
no outside advertising works it out from the deployment's settings, so it is
true of the hosted service while no AdSense account is named there, which is for
whoever runs it to keep.

## SB-039 — Suggest a category from the payee's last

**Priority 208. Done, unreleased, carrying migration 0033. Depends on nothing.
Narrowed "a rules engine" under "Deliberately not planned".**

An imported row arrives with a payee and no category. The person filed the same
payee last week. Most requests for rules on the boards read in December are for
this one case. Tiller shipped it as [Description Match][tiller-new], and YNAB
changes a payee's default only when [two of the last three agree][ynab-csv].

**What was built**

- A waiting row with no category is offered the one its payee's last three
  entries are filed under. All three have to agree, and where there are fewer
  the ones there are do. An entry nobody filed is passed over, and a split
  counts as disagreeing.
- It is worked out when the row is read and kept on no record, so it is the same
  for a file, a recurring transaction, an agent and a form, and it changes as
  rows are committed.
- The row says **Suggested** and how many times the payee was filed there. A
  commit asks once about every suggestion nobody touched, with neither answer
  picked, and an agent names the ones to use. The page asks the server what is
  suggested at that moment first, because a row ticked a while ago can have
  gained a suggestion since, or lost one.
- Only entries that went the same way are looked at, so it is never a refund,
  and never an archived category.
- Settings turns it off, and that travels in a Simple Balance file.

**What was relaxed**

Nothing in the criteria. Three in agreement is stricter than YNAB's two of
three: a suggestion that is wrong one time in three has to be read every time,
and one that has to be read every time saves nothing.

## SB-038 — Files that come in right the first time

**Priority 207. Done, unreleased, no migration. Depends on nothing. Reverses
three things `docs/standards/csv.md` listed as deliberately missing.**

In a study of people who stopped tracking their money, [57% named the work of
collecting it][why-quit]. Import is that work here. A CSV's columns were guessed
afresh every time, the date format began at year-month-day whatever the file
held, and the files payment apps give people mostly failed outright.

**What was built**

- The date order and the decimal mark are worked out from the whole column, and
  asked about only when the file does not settle them. A date order nobody chose
  is then refused rather than assumed.
- A time beside a date is read and dropped. The day kept is the one written, so
  it is the day in whatever zone the file is in.
- An amount may carry a currency sign, a code, a plus, spaces, or its sign after
  it. A column may say debit or credit. A currency that is not the account's is
  an issue on the row.
- Headings below the first line are found, and what was above them is shown.
- A status column says which rows are money that has moved, and the rest are
  left out and counted. A fee column makes each fee an entry of its own.
- The columns last used for an account are offered for its next file with the
  same headings, and never for another account's.
- Exports from Firefly III, Actual, YNAB, Monarch and Sure are recognized, and
  [the how-to](how-to.md#come-from-another-finance-program) has a guide for
  each. An account one of them creates opens at the balance the file gives it,
  where it gives one.

**What was relaxed**

Firefly III, Actual and Sure were each run, given a small ledger, and exported
from. YNAB and Monarch are paid services, so theirs were tried only against
exports other people have published, some of them edited before they were.

**What is left**

Pairing the two rows a transfer makes in every one of these files but Firefly
III's is SB-037's queue, one pair at a time. A history with hundreds of
transfers is hundreds of presses.

## SB-037 — Match the two halves of a transfer

**Priority 206. Done, unreleased, carrying migration 0032. Depends on nothing.**

A card payment is on the checking statement and on the card's. Import both and
the books held a withdrawal and a deposit: every balance right, and income and
spending both too high by the payment, once a month for everybody with a card.
Actual's request for this has [397 votes][actual-transfers]. YNAB [rebuilt its
own][ynab-cards] in August.

**What was built**

- A waiting row is marked where another record on another of the person's
  accounts moved the same amount and currency the other way within ten days,
  whether that one is waiting or in the books. A page goes through them, showing
  every record that fits and picking none.
- Joining keeps one of the two and makes it the transfer. An entry in the books
  is changed through the edit a person would make, and refused for what that
  would be refused for. Two waiting rows leave one waiting transfer.
- The transfer keeps both banks' references, so either statement imported again
  adds nothing, before it is committed, after it, and after it is taken apart.
- Records in another currency are shown only when somebody asks, and both
  amounts are kept. No rate is worked out.
- A pair turned down is not offered again, though it can still be asked for.
- Taking a transfer apart gives both records back as they were.
- An agent with `ledger:write` can do each of these. One with `ledger:stage` can
  propose a join, which a person commits.

**What is left**

A split is not offered, because a transfer is filed under nothing and joining
would lose how it was divided. A join does not travel in a Simple Balance file:
the transfer does, with both references, and it cannot be taken apart in the
copy it arrives in.

## SB-036 — Fix what is already known to be wrong

**Priority 205. Done, unreleased, no migration. Depends on nothing.**

A smoke test of 0.2.1 on a hosted deployment left 249 findings. In December the
code behind the 6 high and 48 medium ones was read again: three had been fixed
since, and the cause of the rest was still there. They came before new features
because four of them shut whole groups of people out, and because several put
the wrong thing in somebody's books. All six high ones are fixed, and 37 of the
medium.

**What was built**

*Wrong things in the books:*

- A staged row with no account opens with the account empty, and changing an
  entry's type keeps the account already chosen.
- A staged mass edit refuses to turn rows into refunds, and to move one to an
  account in another currency, as a committed one already did.
- A category named in the queue asks whether it is for income or spending. The
  answer is settled over every waiting row that names it before the first is
  written, where the first row committed used to decide.
- An edit keeps the template an entry came from, and the side of the books it
  was posted on, until its category or its type changes.
- A mass category change leaves the transfers in a selection as they are.
- Duplicate review says which of the two rows is the new one, and a statement
  imported again recognizes a line that has since been made a transfer.

*What shut people out:*

- Every amount is read by one function, `readTypedAmount`. A decimal comma is
  read as one, and `1,234` is asked about in the browser and refused with both
  readings everywhere else.
- The menu scrolls. On a phone a list stacks its rows, so a name, its amount and
  what can be done to it are on screen together, and a table of figures holds
  its names at the left.
- A payee or a category can be typed to the end. The field settles on a match
  when somebody leaves it and not while they type.
- A file can be dropped where the page says to drop one.
- An amount still being asked about keeps its row from being committed, and
  stays on screen whatever is pressed next.

*Figures that misled, with the books right:*

- The forecast counts entries dated ahead and budgets set on a group, and
  "typical" is a part of the total it is printed under. An entry dated ahead
  that stands for a scheduled occurrence is counted once, a transfer for the
  payment that is half of it included.
- "All time" on Budgets starts at the first budgeted period, and Overview
  compares the budgets with what was spent on what they cover.
- A category's figures say the day they stop at, keep income and spending apart,
  and follow an edit made on the same page.
- A net worth column is headed with the day its balance is from, one entry with
  a mistyped year no longer breaks every all-time report, and a report prints
  whole.

**What is left**

Seven medium findings, on purpose. Six are in the list of smaller things above,
because each is something to add rather than something to mend. The seventh is a
choice: an agent may still register an address that is not encrypted on another
machine, because refusing one would disconnect agents that work today, and the
consent screen names the address.

The low findings were gone through as well, one page at a time, and all but
these are closed:

- *Taken on purpose.* An amount in dollars may carry a fraction of a cent. It was
  filed as a fault because three entries of half a cent were drawn as a cent each
  over a balance of two. They are drawn whole now, and stay accepted, because
  investments will need them.
- *Not ours.* The MCP SDK answers a parse error to JSON that parses and lacks a
  `jsonrpc` field.
- *Needs a live Stripe account.* What switching from monthly to annual will
  cost, shown before the press.
- *In the table above.* Undo, what a recurring transaction has made, and a
  refund marked as one.
- *Not needed for now.* A figure under the pointer on a chart, because the table
  under every chart has them all.

## SB-030 — Programmatic HTTP access

**Priority 202. Done, unreleased, carrying migration 0031. Depends on nothing.**

`/api/v1` authenticated with a cookie and nothing else, and every state-changing
request had to be same-origin, so nothing outside a browser could reach it. That
was a reasonable place to stop while MCP was the answer for programmatic access,
and it stopped being one the moment the HTTP contract was documented as public.

**What was built**

- The routes take the token the MCP server issues, on the same three scopes. No
  second authentication system and no new token format.
- One table of the scope each route needs, `src/server/http-scopes.ts`, held to
  the scope of the tool that does the same thing and to the published list. A
  route missing from it answers a browser only. That is where deleting an
  account, setting a password and billing stay.
- A refusal names the scope it needed, and a token that has run out is told so.
- The same-origin check is waived only for a token that verified, so a cookie is
  held to it exactly as before.
- Activity marks a program apart from an agent and a browser. Disconnecting one
  in Settings stops it over both on its next request.
- [How to sign a program in](http-api.md), with commands that were run.

**What is left**

It serves programs that can sign in and refresh. A spreadsheet, a dashboard or a
phone's shortcut can hold a token and cannot do either, and a token for those is
SB-049. A page on another site still cannot call the
API from a browser, and nobody has asked for that.

## SB-020 — Widen what an agent may propose

**Priority 200. Done, unreleased, carrying migration 0030. Depends on SB-016.**

`ledger:stage` covered new transactions and nothing else. So the useful thing
people actually want had no home, which is to let an agent suggest
recategorizing six months of groceries and look at the suggestion before it
lands. That needed `ledger:write`, and granting it also grants deleting every
one of them, deleting an account, and everything else.

The prize is a default posture worth recommending: grant `ledger:read` and
`ledger:stage`, never `ledger:write`, and the agent can do useful work all day
without being able to change the books. Monarch, YNAB and PocketSmith offer read
and write with nothing between, and we found no connector that offers this.
Demand for it by name is thin. What is wanted is an assistant that can be
trusted, and this is how: in October 2026, 77% of the adults in [a bank trade
group's survey][aba] were concerned about letting one act on their money.

**What was built**

- One new record, a proposed change, holding the request the direct write would
  have been sent: an edit, a mass edit, a mass delete, or a merge of categories
  or payees. It is never a posting, and it is not in a Simple Balance file.
- Five tools that propose one, two that read them, one that discards and one
  that commits, over `src/server/services/proposals.ts`. Committing calls the
  service the direct change calls, so there is one set of rules. Proposing calls
  it as well and takes it back, so an agent is told every reason a change would
  be refused while it can still ask for a different one.
- **Proposed changes** on the Staged page, with what each would change, before
  and after, in names rather than ids.

**What was settled on the way**

- *What happens when the target moves.* The proposal is refused whole and still
  waits, marked as out of date. Applying it to what is there now would commit
  something nobody looked at.
- *How large one may be.* Five hundred transactions, because it is committed
  whole or not at all and that is as many rows as one database transaction here
  may write (SB-034). An agent with more to suggest sends several.
- *Whether a discarded one is kept.* The record goes, and the audit log keeps
  what it was. Two hundred may wait at once.
- *Who may discard.* An agent with `ledger:stage`, any of them and not only its
  own, as it may with a staged row today. Saying which agent asked is left to
  SB-042, which is about telling agents apart.
- *A mass edit by filter* is stored as the transactions the filter found, so one
  that matches it later is not swept in.

**What is left.** An edit to an account, a budget, a template or a recurring
transaction still needs `ledger:write`. The criteria asked for transactions and
merges, which are what an assistant is asked to tidy.

`tests/integration/proposals.integration.test.ts` takes each kind through
proposing, committing and discarding and compares the books, and
`tests/integration/mcp-proposals.integration.test.ts` does it over a connection
as an agent allowed only to propose.

## SB-035 — QIF, OFX, QFX and camt import and export, beside CSV

**Priority 199. Done, unreleased, carrying migration 0029. Depends on SB-033;
reverses `docs/standards/csv.md` §1 and §14, on the record.**

A CSV was the only file a statement could arrive in, and every bank's needs its
columns mapped by hand the first time. Most banks also offer OFX, QFX or QIF,
and European ones camt.053, all with the same fields in fixed places. And
somebody leaving Quicken, Money or GnuCash holds their history in QIF or OFX.

The CSV guide had decided against a second format, because nobody is promised an
OFX file. That argues against relying on one, not against reading one a bank
hands over.

**What was built**

- One import on the page for all five, told apart by what the file holds.
  `preview_statement_file`, `stage_statement_file` and `export_statement_file`
  over MCP, with their routes. [`statement-files.md`](standards/statement-files.md)
  has the rules.
- The same staging as a CSV's (`stageImport`), and SB-033's account matching.
  An account is remembered, so the second statement from a bank asks nothing.
- A line already here is left out and counted, so statements may overlap. It is
  told by the account, the reference, the day and the amount together, because
  some banks number each day's lines from one again.
- A QIF whose dates or decimals read two ways is asked about.
- An export to each of the four, made from the same read as a Simple Balance
  file. The demo ledger written as each reads back to the same rows.

**What was settled on the way.** Investment lines are refused where a file holds
nothing else, and left out and counted where it does. camt.053 is written as a
statement with this product named as neither bank nor servicer, and validates
against the published schema. QFX needs a bank's Quicken ID, which only the
person can supply. A transfer both of whose accounts are in a file is one row.

**What is not established.** No file this writes has been opened in Quicken,
Money or GnuCash, and the reader was tried on published samples rather than on
downloads from a range of banks.

## SB-034 — Bulk writes in batches of 500

**Priority 198. Done, unreleased, needing no migration. Depends on nothing;
rewrote three invariants in `AGENTS.md`, on the record.**

Committing more than about seven thousand staged rows at once failed on
app.smpl.money while it ran 0.2.1. The likeliest cause, one advisory lock per
row, went in 0.2.2 (`docs/standards/code/database.md` §4.3), and was not the
argument for this. The argument was the shape of the write: every bulk action
was one database transaction over everything it touched, and for its whole
length it held its locks and its row versions on a database every tenant shares.
**Five hundred rows is the unit of one transaction**, chosen by the owner as a
size that is safe on a multi-tenant deployment. Ten thousand stays the limit on
one action.

**What was built**

- One module, `src/server/services/batches.ts`, that a commit, a CSV or bank
  file stage, the staged mass edit and delete, the transaction mass edit and
  delete, and a Simple Balance file's add and move all write through. Five
  hundred rows or fewer is still one transaction and still all or nothing.
- The batching is in the server, inside one request, so a client that sends ten
  thousand rows changes nothing, and the browser and an agent get one behavior.
- Everything that can refuse the action is checked before the first batch. A
  move's balance check was the hard one: it read the books after writing them,
  and now adds up the postings the part's entries would make.
- Each batch records itself under the caller's idempotency key. The same request
  sent again reads those records and finishes what is left.
- A row that changed between the check and its batch is left out and named, and
  the rest go in.

**Measured** at 10,000 rows, on PostgreSQL 18 allowing 50 connections, with
another tenant listing and creating throughout (2026-12-24):

| Action | Before | After | Longest transaction after |
| --- | --- | --- | --- |
| Stage a CSV | 10.4 s | 7.4 s | 0.4 s |
| Staged mass edit | 13.6 s | 12.4 s | 1.2 s |
| Commit | 47.7 s | 45.6 s | 2.2 s |
| Mass edit | 40.1 s | 19.5 s | 2.6 s |
| Mass delete | 17.3 s | 15.9 s | 0.9 s |
| Add a file | 13.4 s | 8.0 s | 0.4 s |
| Move a file | 25.6 s | 23.5 s | 1.3 s |

Before, the longest transaction was the whole action. The other tenant's
requests took 9 to 11 ms at the median and at most 82, and none failed.

**What is left.** A commit is still the slowest, at 45 seconds. Where that time
goes has not been profiled, and shortening it would be a story of its own.

`tests/integration/bulk-batches.integration.test.ts` stops each of the eight
actions part-way, sends it again and compares what is in the books. The ten
thousand rows are a benchmark rather than a test, because it takes minutes.

## SB-033 — CSV export and import across accounts

**Priority 197. Done, unreleased. Depends on nothing; reverses a rule in
`docs/standards/csv.md` §6, on the record.**

A CSV export named accounts in four columns split by direction, which nobody
filtering a spreadsheet by account could use, and every import landed in one
account. So a whole-ledger CSV came back one account at a time, by hand, and a
file listing several accounts had to be split before it could be imported.

**What was built**

- `account_name` in every export: the account a row belongs to, whichever way
  the money moved. It is outside the recognition set, so every older file still
  imports.
- `accountColumn` and `accountDecisions` on the import, and a list of every
  account the file names on the preview (`src/server/services/csv-accounts.ts`).
  `docs/standards/csv.md` §9 has the rules. A name that matches nothing has the
  three answers a Simple Balance file's import already offered.
- A transfer in one of our exports arrives with both sides, and one that is in
  two accounts' exports arrives once (§10).
- The page offers all of it, and a ledger with no account can use it.
- A CSV over 256 KB is parsed off the main thread, one at a time (§12). That was
  not in the story: finishing SB-031 found that a crafted file could still hold
  the server for a second.

**What was settled on the way.** Reading accounts is asked for and never
assumed, because a script that imports into one account would otherwise have
started filing its rows elsewhere. The defaults come from what other products
write: Actual Budget, Quicken, Monarch and YNAB call the column
`Account`, and Mint called it `Account Name`. Actual's was read in its source,
the rest in documentation or guides, and no real file from any of them has been
imported here.

**What was relaxed.** "A transfer between two accounts in the file stages once,
complete on both sides" holds for our own exports. Another product's file has a
row for each side and nothing reliable saying they are one movement, so they
stage as two rows, as they always have. Matching the two halves up is a feature
of its own.

## SB-031 — Sign-in on better-auth 1.7

**Priority 195. Done, unreleased; two removals are left for later releases.
Depends on nothing.**

Every security fix better-auth publishes lands on 1.7 only, and 0.2.2 is pinned
to the last of the 1.6 line. Five advisories against it had no 1.6 fix. One
reached this product: a burst of simultaneous sign-in attempts could pass the
limit kept in PostgreSQL.

This page called it a rename, and it was not one. 1.7 drops the MCP plugin for a
separate OAuth provider with its own endpoints, four tables where there were
three, tokens stored as hashes, and an authorization code 0.2.2 cannot redeem. So
the choice was between that server and keeping a copy of the old one, and it is
the new server, with a bridge for one release.

**What was built**

- The provider sits behind the addresses 0.2.2 published
  (`src/server/oauth-provider.ts`, `src/server/oauth-requests.ts`), and every
  endpoint of its own that nothing here uses answers 404.
- `0028_oauth_provider_tables.sql` copies every live grant across.
- `src/server/services/oauth-legacy.ts` keeps the two sets of tables agreeing, so
  a replica of either release honors, refreshes and revokes what the other
  issued.
- What an agent may still send and a later release will refuse is said in the log
  (`src/server/oauth-warnings.ts`).
- Everything that writes them is one transaction behind one lock
  (`src/server/db/oauth-transaction.ts`). Without it, agents refreshing together
  on a Citus cluster deadlocked and were signed out.

**What was relaxed.** The acceptance criteria said a rolling update leaves no
replica unable to sign an agent in at any point. An agent whose sign-in begins on
one release and finishes on the other has to start again, because neither can
redeem the other's code. And the OAuth integration tests did not pass unchanged:
a refused token request is a 400 where it was a 401, a retried refresh inside
thirty seconds is answered rather than refused, and the ones that read the old
tables read the new.

**Removing the bridge, over two releases**

1. The release after 0.2.3 copies across whatever grant is still waiting, in a
   migration, then stops reading and writing `auth_oauth_application`,
   `auth_oauth_access_token` and `auth_oauth_consent`, and takes `legacy_id` out
   of `src/server/db/schema.ts`. `oauth-legacy.ts` goes, with
   `tests/integration/oauth-rollout.integration.test.ts`'s half about 0.2.2. The
   tables and columns stay, because a 0.2.3 replica beside it still names them.
2. The one after that drops the three tables and every `legacy_id`.

## SB-029 — Forecast — **done**

**Priority 290. Depends on SB-016 and SB-025. Released in 0.1.6. It carries
no migration: a projection stores nothing.**

Balances projected forward from the recurrences already generating dated
occurrences and the plans already saying what each period intends.

Money dated in the future has not moved. So this is a projection surface with
its own vocabulary, and no figure it produces may reach a balance, a report
total, or the trial balance. That is the invariant this story is at risk of, and
it gets a test rather than a paragraph.

**How it was met**

`tests/forecast-boundary.test.ts` is the paragraph made mechanical. Nothing
outside the two transports may import the forecast, so no balance and no report
can hold one of its figures; the service writes nothing at all, so no projection
can become a posting; and a field with `balance` in its name has to be either
the one fact in the reply — what the accounts hold today — or explicitly
`projectedBalance`.

The two sources are kept apart because they overlap. A recurrence is a dated
intention with an amount and projects directly; a budget is what a period
intends to spend, and most of that is already covered by the recurrences that
pay it. Counting both would spend the rent twice. So the projection is the
recurrences, `basis: "recurring_and_budgets"` adds only the part of each
category's budget its recurrences do not cover, and the budgeted figure is
reported either way — a period whose budgets dwarf its recurrences is a period
whose projection is optimistic, and nothing else on the page says so.

**A third basis was added after the story shipped, because the first two share
a blind spot.** Both read intentions — a schedule or a budget — and a ledger
that has neither yet has months of real spending the projection was ignoring: it
answered $0.00 in both money columns, which is a confident wrong answer rather
than a cautious one. `basis: "recurring_and_history"` averages recent *finished*
periods, per category for spending and in total for income, and subtracts what a
recurrence already covers by the same rule the budget arm uses. The current
period is never part of its own average — the rule `trailing_average` already
follows on the budgets side, so the two surfaces cannot answer one question with
two numbers. The history term is reported on its own as `typicalSpending` and
`typicalIncome`, so an inferred figure can always be told from a dated one, and
the page defaults to this basis while the wire default stays `recurring`, so no
client's answer moved.

Two smaller decisions worth recording. A recurrence with no amount is a real
schedule with no figure: it comes back in `unprojectable` with the reason,
because counting it as nothing would quietly flatter every period it falls in. A
transfer between two accounts in one currency changes no total in that currency
and is counted nowhere; across currencies it uses the schedule's own destination
amount, because this ledger holds no exchange rate of its own and a projection
is not the place to invent one.

## SB-028 — Envelopes — **done**

**Priority 280. Depends on SB-025 and SB-027. Released in 0.1.6, carrying
migration 0017.**

Income assigned to categories before it is spent, and what is unspent rolls
forward. It is SB-025's fold read differently, plus one figure: what is left to
assign.

That figure needs a perimeter, and the perimeter includes credit cards. A card
sits outside the cash flow statement's set deliberately, but leaving it out here
would mean spending on a card empties an envelope while no cash leaves the
perimeter, so the product would say there is more money than there is. Each
account can be taken out of the perimeter, and the page explains why the figure
sits below the bank balance.

**How it was met**

One column — `ledger_account.in_budget`, on by default and on for cards — and
one figure. What is left to assign is what the perimeter held at the end of the
period, less every envelope with money still in it. An overspent envelope claims
nothing, because the money has already left the accounts and counting it again
would take it twice.

An envelope is a budget that carries, so this story added no new kind of budget:
it is SB-025's fold read differently, exactly as the plan said. A budget that
does not carry is a limit rather than a claim on cash, which is why a ledger
with no envelopes is told nothing about assigning rather than being told its
whole balance is unassigned.

The perimeter balance is a running total over the same grid the rest of the
report uses, with everything before the window folded into its first bucket, so
it is a real balance rather than a balance of the window — and it is one pass
rather than a correlated subquery per period, which is the shape this repository
prices out of its reports.

## SB-027 — Category groups — **done**

**Priority 270. Depends on SB-019. Released in 0.1.6, carrying migration
0016.**

One level. A category belongs to at most one group, and a group may hold a
budget of its own, which is what bucket budgeting, flex budgeting and 50/30/20
are.

Whether a group's budget stands alone or is the sum of its children is declared
on the group. Monarch's is standalone and hledger's is the sum, both are
defensible, and the failure is picking one silently.

Arbitrary depth is refused. hledger shows what it costs: spending in an
unbudgeted grandchild rolls up to the nearest budgeted ancestor, and the totals
stop agreeing with themselves. One level has no grandchild, so there is nothing
to misattribute.

**How it was met**

A `category_group` table, a nullable `group_id` on a category, and a budget
target that is a category or a group and never both. **A group is filled from
the categories list**: every row carries a group picker and the add-category form
takes one, which is the half this story shipped without — the only way in was a
select inside an edit modal behind an unlabeled pencil, and a page showing a
group with "0 categories" and no visible way to change that reads as a feature
that does not work. `groupId` on create was also a request field only an agent
could set until then. The policy is declared when
the group is created and has no default, because the whole point of writing this
story down was that having Monarch's behavior and expecting hledger's is a page
of figures all wrong in the same direction. A `sum_of_children` group is refused
a budget of its own: it already has an amount, and a second one would have an
equal claim to be the group's with nothing on the page able to say which was
being shown.

A group's line sits beside the category rows rather than among them. Both are
readings of the same money, so a period's `budgeted` and `spent` count the
category rows alone and no total counts a grocery bill twice.

**The one place this departs from the composite-key habit**, and it is written
where somebody will hit it: a category's group is a single-column foreign key.
`on delete set null` nulls *every* column of the constraint it is on, so the
usual `(user_id, id)` pair would null the tenant as well and fail against
`user_id not null`. PostgreSQL 15 can name the column to clear and Drizzle
cannot emit that, so the tenant check moved to `resolveCategoryGroup`, on the
one path that writes the column, with
`tests/integration/tenant-isolation.integration.test.ts` holding it there.

A group's history follows its current members: moving a category into a group
changes what that group spent last March too. Dating the membership would be a
second history to keep straight for a figure nothing reconciles against, and
what makes the choice safe is that no money moves — the categories' own rows are
untouched and the ledger says exactly what it said before.

Deleting a group leaves every category exactly where it was and takes the
group's own budget with it. Both fall out of the foreign keys rather than out of
a sweep somebody has to remember, which is what keeps them true of a delete that
arrives from anywhere.

## SB-026 — Derived amounts — **done**

**Priority 260. Depends on SB-019. Released in 0.1.6, carrying migrations
0015 and 0018.**

A trailing average of what was actually spent, last period plus a percentage, a
share of income, and a funding order for when there is not enough to go around.
Two columns and a small evaluator over aggregates the reports already compute.

Deliberately few, and typed rather than a language. Actual built a template
grammar in a free-text field and is migrating away from it. The position here is
already that the agent is the rules engine, and a stage-scoped agent proposing a
limit from a trailing window is the most natural thing on this surface.

**How it was met**

Two columns, as designed: a lookback and a percentage, with the rule derived
from whichever one the row carries. Three rules and no chooser — a lookback is a
trailing average, a percentage of the last period is an incremental budget, a
percentage of income is a share of what came in — and naming two of them is
refused rather than resolved, because a row that named both would have to decide
which one it meant.

The evaluator is a `switch` in the same fold SB-025 built, over aggregates the
report already reads. A trailing average uses the finished periods before this
one and never this one, or a budget would chase the spending it is meant to be
measuring; it averages the periods that exist rather than treating the ones
before the budget started as zeroes. An incremental budget compounds on the
period before rather than on the original amount. A share of income takes the
period before, because a share of a period still running is a figure that
changes every time somebody looks at it.

An amount somebody typed for one period beats every rule, and the chain carries
on from what they typed. That falls out of the fold reading the resolved limit
rather than the plan's column, and it is the behavior anybody would expect from
an override that did not have to be argued for.

**The funding order is the fourth rule, and the one with an opinion.** Lower
goes first; zero means unranked, and unranked is funded last — because a funding
order names what comes first, and every budget in a ledger that never used the
feature defaults to zero. Whether a period funds anything is answered per period
rather than per report, so a priority set on a budget starting in June says
nothing about March. A ledger that never ranked anything gets `funded: null` and
no shortfall figure at all: a report that told everybody their budgets were
unfunded because income landed in a different period would be true, useless and
alarming.

## SB-025 — Rollover and sinking funds — **done**

**Priority 250. Depends on SB-019. Released in 0.1.6, carrying migrations
0014 and 0019.**

Two columns on the plan and a fold at read time. Unspent money carries forward,
overspending carries forward as a debt, and a cap keeps either from running
away. A sinking fund is the same machinery with a target and a date, funding
itself over the periods remaining.

This is the first budget figure that depends on more than one period, which
means a back-dated correction changes every later period. That is correct and it
will surprise people, so the page says so.

**It does not ship without a measurement.** The reporting work priced its
queries against a hundred thousand postings on PostgreSQL 15 and 16, with plan
assertions that answer whether an index can serve a query rather than whether
the planner bothers on a handful of rows. The research behind this story did not
meet that standard and said so. If the recursive CTE will not hold, the fallback
is a bounded window with the bound stated on the page, and never a cache.

**How it was met**

The fold is not a recursive CTE and not a cache. It is one widened read and a
loop: the report already asks for spending and limits per period, so a carry
asks for the same thing over more periods and walks them in order. Each period's
available money is its own limit plus what the period before handed it; what it
does not spend it hands on; what it overspends it hands on as a debt. Nothing is
stored, so turning rollover off leaves no rows behind and no figure to recompute
— which is also what lets a back-dated correction change every later period
correctly rather than only the one it landed in.

**The bound is the fallback the story named, and it is stated.**
`MAX_ROLLOVER_PERIODS` is 120, so a fold reaches ten years of months or two and
a half of weeks before it stops, and a report that stopped there says so in
`rollover.clipped` and on the page. Ten years of months over a hundred thousand
postings costs **292ms** on the development machine, and
`tests/integration/budgets-scale.integration.test.ts` holds the shape rather
than that number: the spending behind a folded report comes from one indexed
pass with no `SubPlan`, which is what a per-period subquery would look like from
the database's side, and the carry it produces is checked against the ledger's
own sum rather than against a number somebody typed.

A sinking fund is the same fold with the amount worked out instead of read: what
is still needed, over the periods left before the target date. Nothing about it
is a mode anybody picks. A budget with a target and a date is a sinking fund
because of what it says, and the stored `amount_rule` column is derived from
that rather than chosen — the word "method" appears nowhere on the page, which
is the rule SB-019 set for all six of these stories.

Three refusals rather than three silent behaviors: a fund whose rollover is off
(it would save nothing), a fund with an amount beside its target (a number
nothing reads), and a cap on a budget that carries nothing. Each says which half
is missing.

## SB-019 — Budgeting — **done**

**Priority 190. Depends on SB-018. Released in 0.1.6, carrying migration
0013.** The first of six. SB-025 to SB-029 are the other five and are all built,
carrying migrations 0014 to 0019 between them, with 0020 adding the indexes the
audit priced. 0021 is not part of this arc: it indexes the idempotency keys a
deployment may now prune.

Every kind of budgeting, from one model. That sounds like scope and it is
mostly arithmetic: of the sixteen rows in the table below, four need no storage
at all, five are one column each, two share a column, the sinking fund takes
two, and the rest are the same two tables — and the group table — read
differently. The expensive decision was never which methods to support. It was
whether an assignment is a posting, and it is not.

**A method is not a mode anybody picks.** There is no method chooser and the
word does not appear in the product. Set two hundred a month on Groceries and
that is a category limit, without hearing a name for it. Turn rollover on for
that category and it is an envelope. Set its amount from a rule instead of a
number and it is a trailing average. Put it in a group with a percentage and
that group is 50/30/20. The unit of choice is the category, because a global
mode forces a durable selector, a migration path, and a totals row that means
two different things depending on it.

### The fourteen methods, and where each one went

Sixteen rows for fourteen named methods, because the build added two the survey
had folded into others: an amount for one period only, and 50/30/20 as a
reading of three groups.

All six stories are built, so the claim at the top of this section can be
checked rather than promised. Nothing below is a mode: each is what the product
does when a plan carries a particular parameter.

| Method | How it is done | What it needed |
| --- | --- | --- |
| A limit per category per period | A plan with an amount | SB-019 |
| An amount for one period only | A `budget_entry` | SB-019 |
| Rollover budgeting | `rollover` on the plan | SB-025, one column |
| A cap on what carries | `rollover_cap` | SB-025, one column |
| Sinking funds | `target_amount` with `target_date` | SB-025, two columns |
| Trailing average | `rule_lookback` | SB-026, one column |
| Incremental budgeting | `rule_percent` as a step on the period before | SB-026, shares a column |
| Percent-of-income | `rule_percent` as a share of the period before's income | SB-026, shares a column |
| Priority-order funding | `priority` | SB-026, one column |
| Pay yourself first | A savings category ranked first | SB-026, no storage |
| Anti-budget | Budget the savings and rank it first; leave the rest unbudgeted | No storage |
| Bucket and flex budgeting | A group with its own budget | SB-027 |
| 50/30/20 | Three groups, each with its own budget | SB-027, no extra storage |
| Hierarchical budgeting | A group budgeted as the sum of its categories | SB-027 |
| Zero-based envelopes | Rollover, plus what is left to assign | SB-028, one column |
| Forecasting | A projection over recurrences and plans | SB-029, no storage |

Four need no storage at all, five are one column each, two share a column, the
sinking fund takes two, and the rest are the same two tables — and the group
table — read differently: which is what "mostly arithmetic" meant when this
section was written before any of it existed.

### The model

**As designed, across the six stories.** `budget_plan` is the standing
instruction for one target: how the amount is decided, whether it rolls over,
its funding priority, and the window it is active in. One row covers every
period, so nothing is materialized and no scheduler writes a budget figure.
`budget_entry` is an explicit amount for one target in one period, which is the
exception rather than the rule: three hundred for December only is a row, two
hundred a month is not. `category_group` is one level of grouping, and a target
is a category or a group, never both.

Resolving an amount is three lines. An explicit entry wins; otherwise the plan's
rule is evaluated; otherwise nothing is budgeted and the row shows what was
spent against no limit.

**As built, in this story.** `budget_plan` carried the amount, the period unit,
the currency and the window, and nothing else: no rule column, no rollover flag,
no priority. `budget_entry` was the per-period override, as designed. There was
no `category_group` table. Resolving an amount was therefore two of the three
lines — an explicit entry wins, otherwise the plan's amount, otherwise nothing
is budgeted.

**As built across all six.** The third line arrived with SB-026, and the model
is now the one this section describes: a plan says how the amount is decided
(fixed, a trailing average, last period plus a percentage, a share of income, or
a sinking fund's own arithmetic), whether it rolls over and how far, its funding
priority, and the window it is active in. A target is a category or a group.
`category_group` exists with the one-level rule and the two policies. Nothing
materializes a period, nothing stores a carry, and no budget figure comes from
anywhere but plans, entries and postings.

### An assignment is not a posting

The acceptance criteria below used to say it was. That was written when
envelopes were hypothetical, and it is wrong.

Actual Budget implements the whole YNAB model with no postings and no stored
balance, and fava-envelope does the same inside a real double-entry journal. The
one system that does post assignments, refried, documents what it costs: the
movements "will wreak havoc with your (non-budgeting) expense reports", so every
assignment carries an automatic tag and ordinary reports exclude it. This ledger
would inherit that exclusion on every report built after this story, and a trial
balance that excluded something would not be a trial balance.

The schema also refuses the specific shape. `ledger_account_system_kind_unique`
permits one equity account per user per currency, accounts have no parent
column, and no transaction may name a counter-account as a side. Envelopes as
equity sub-accounts means amending an index from the initial migration and
relaxing a rule recorded as non-negotiable. It would also cost the property that
relabeling a leg writes no postings, because depleting an envelope by posting
would make recategorizing write compensating postings.

The justification the plan rested on does not hold either. Equity sub-accounts
are not how plain-text accounting has always done it: hledger's three placements
are real accounts, virtual subaccounts of a real account, and virtual accounts
off to the side, and the only primary source using equity is the Ledger manual,
which uses balanced virtual postings behind a `--real` escape hatch this ledger
does not have.

The counter-argument is real and is recorded rather than dropped. Postings would
put an envelope balance in the trial balance and in the audit log as a movement,
and for a product whose argument is auditability that is a genuine benefit. It
is a choice, and the evidence runs the other way.

### What refunds cost, settled first

A budget that cannot see a refund is wrong in the way somebody notices first,
and until this story the ledger could not represent one: a deposit's other half
always credited income, so thirty dollars back from the store raised income
instead of lowering groceries.

Settled before any budget code, as its own change. A deposit credits income and
a withdrawal debits expense only when no category contradicts it. A category
whose kind runs against the direction makes the entry a refund, and its other
half goes to the counter-account the direction would not have chosen. The rule
is one function the browser previews and the services enforce. An entry naming
an income category and an expense category at once is refused, because two
counter-accounts would be two movements and only one of them is the one somebody
entered, and a bulk edit will not turn rows into refunds for the same reason it
will not flatten a split.

Nothing in the reports needed changing, which is the part worth recording. Both
counter-accounts already segment as operating in the cash flow statement, and
spending by category already sums signed postings, so a refund lowers the
category it came from without any figure being taught what a refund is.

### Acceptance criteria

- A limit is set per category per period and compared against spending computed
  the same way the reports compute it
- Deleting or archiving a category leaves no orphaned limit, and a limit is
  never a reason a category cannot be deleted
- Nothing in this story writes a posting, and no budget figure is derived from
  anything except postings, plans and entries
- An assignment is not a posting, and a rollover is derived rather than stored
- A standing budget needs no row per period and nothing materializes one
- Reachable over MCP, reads and writes on the same scope rules as everything else

**How it was met**

The budget is a standing rule and the period is the unit. A plan covers
every period in its window from one row, both ends snapped to whole periods in
PostgreSQL rather than in JavaScript, so a limit and the spending it is compared
against cannot land on different months. Nothing materializes a period and no
scheduler writes a budget figure, which is what makes an open-ended budget one
row rather than one row a month forever.

Spending is the reports' own query. It sums signed postings on the expense
counter-account over the same `date_trunc` grid the reports bucket by, so a
refund is negative and lowers the category it came back to, a split attributes
each leg through its own `leg_id`, and a transfer contributes nothing — none of
which needed a rule of its own, because none of them is a special case once the
figure comes from postings.

Two decisions worth writing down rather than leaving implied:

An assignment is not a posting, and the acceptance criteria above used to say it
was. Actual Budget implements the whole YNAB model with no postings, and the one
system that does post assignments documents what it costs. This ledger would
have inherited that cost on every report built after this story.

Archived accounts are counted, unlike every other report. Elsewhere an archived
account's balance is closed out and leaving it in would double count; a budget
was never scoped to an account, so money spent on a card since closed is money
the budget covered, and filtering it makes a budget spent to the penny read as
underspent.

## SB-018 — Reporting — **done**

**Priority 180. Depends on SB-015. Shipped in 0.1.5, needing no migration.**

Net worth over time, income against expense, and category trends across a range.

This is the cheapest item on the list and among the most visible. Postings carry
their own dates, so a balance as of any past date is already an indexed range
query — the data has been there since the ledger was built and nothing reads it
back out. There is no write surface, no new invariant, and nothing an agent
could damage, which makes it the only item here with essentially no risk
attached.

The dashboard currently stops at balances, cash flow, and spending by category.

**Acceptance criteria**

- Net worth over a range, per currency, derived from postings alone
- Income against expense over a range, agreeing with the dashboard's cash flow
  for the same range and accounts
- Category trends over time, agreeing with the existing spending-by-category
  figures for a single period
- Every figure stops at today in the person's own timezone, like every other
  figure in the product
- Archived accounts are included or excluded consistently across every report,
  with a closed account contributing the zero it actually holds
- The range lives in the URL, as it does elsewhere
- Every report is reachable over MCP as a read tool

**How it was met**

One parameterized aggregation with named presets, after hledger: a statement is
a preset over one query differing by which accounts it reads, whether it reports
a period's movement or the balance it ends on, and how time is bucketed. That is
why six reports cost one route and one tool, and why the seventh will cost an
enum value.

Net worth is a vector, never a scalar. There is no exchange rate in this ledger,
so a figure spanning currencies could only come from the rates implied by
transfers already made — what those transfers cost, not what the money is worth.
The response has no field above `currencies` for such a number to occupy, so it
cannot be added back by accident.

Two things were measured rather than assumed, against a seeded ledger of a
hundred thousand postings on PostgreSQL 15 and 16. A balance series accumulates
with a window function over one pass of the postings; asking the database for a
balance as of each bucket's end instead is fifty times slower and worsens as the
series lengthens. And no index was added: the candidate for the register's
ordering costs fifteen megabytes, buys under a millisecond, and the planner
declines to use it. Both properties are pinned by plan assertions that price
sorts and sequential scans out of the way, so they answer whether an index can
serve the query rather than whether the planner bothers on a handful of rows.

**Beyond the criteria**

A cash flow statement, asked for after the plan was drawn. It is the direct
method — the movements themselves, not net income adjusted for non-cash items,
which would need accruals this ledger does not record. Its segmentation is
structural rather than a classification anybody maintains: every posting on a
spendable account belongs to a transaction whose other side in the same currency
names exactly one account, and that account's type decides whether the money was
earned, invested, borrowed, moved between your own accounts, or converted. It
goes further than the field ships — hledger and GnuCash segment nothing, and
Fava has no cash flow report at all — so it carries its one caveat on the page:
it will not agree with income and expense wherever a credit card is involved,
and both figures are right.

Also a per-account register, which Firefly III positions as an error-finding
tool rather than an analytical one, and the two canonical statements every
strict double-entry tool ships. The balance sheet is net worth with one column,
and the trial balance is the same query with the counter-accounts left in, so
both were nearly free once the engine existed.

## SB-016 — Recurring transactions — **done**

**Priority 170. Depends on SB-015. Shipped as migration 0006.**

A recurrence is a saved shape, a schedule, and a policy for the awkward dates.
On its due date it puts an ordinary transaction onto Staged transactions, where
it waits with everything else until somebody commits it.

It proposes rather than posts, and that is the whole design. A scheduler that
writes to the ledger unattended is the one thing genuinely in tension with books
that are append-only and audited: it is a writer nobody watched, running when
nobody was there. Proposing into the queue removes the tension completely, and
makes the scheduler simply another thing that suggests work.

It also turns the failure mode inside out. Firefly III's recurrences fire only
when an operator-configured cron calls `firefly-iii:cron`, and forgetting that
entry is a frequent and frequently-reported way to end up with a ledger quietly
missing months of rent. A recurrence that proposes into a visible queue fails
where somebody can see it.

**Research.** Firefly III's own documentation says a recurring transaction "can
be a withdrawal, deposit or a transfer" — exactly the three shapes already
modeled here, so no new accounting primitive is required and generated rows
travel the same zero-sum validation as any other. Its how-to documents the
mechanics real creation needs and reminding does not: month-length fallback for
the 29th through 31st, four weekend policies, and skipping every N occurrences.
Firefly III itself draws the line between creating a transaction and reminding
you about a bill.

The claim that recurring transactions matter only to people who do not import
CSVs was put to three reviewers and **refuted 3-0**. It must not be used to
defer this.

The cost is the execution path rather than the schedule arithmetic. There is no
scheduler here at all today — no cron, no `setInterval`, no worker, nothing.

**Acceptance criteria**

- A recurrence names a shape, its accounts, an optional amount, a schedule, and
  policies for month length and weekends
- On its due date it writes an ordinary staged row, and never a posting
- A recurrence that has never run and one that ran and was discarded are
  distinguishable, so a silent scheduler is visible rather than inferred
- Catch-up after downtime proposes each missed occurrence once, and running the
  scheduler twice for the same occurrence proposes it once
- Generated rows carry no bank import reference, and are dated their occurrence
  rather than the day the scheduler happened to run
- A recurrence naming an account or category that no longer resolves proposes
  the row anyway, flagged, rather than failing silently
- Deleting a recurrence leaves rows already proposed or committed untouched
- Reachable over MCP under the same scope rules as everything else

**How it was met**

The scheduler runs inside the server process and is on by default, so the
documented single container keeps working with nothing added to it.
`RECURRENCE_SCHEDULER=false` turns it off on replicas that serve the API, which
is what a Kubernetes deployment does when it runs the scheduler container from
`deploy/docker/scheduler.Dockerfile`. Every replica sweeps the due list and
claims each recurrence with `for update skip locked`, so they divide the work
rather than wait on one another, and a per-occurrence unique key refuses a
second proposal of the same date even if a claim were bypassed entirely.

A recurrence naming an account that has since been archived or deleted proposes
its row anyway, with the issue against the field at fault rather than against the
draft as a whole. Nobody was watching when it fired, so the row itself has to say
what to fix.

Two decisions worth writing down rather than leaving implied:

- **No holiday calendar.** A business day means Monday through Friday, said in
  the tool description and beside the weekend-policy picker, because per-country
  holiday data aging inside a container nobody updates is worse than not having
  it.
- **A proposed row points back at its recurrence and is not owned by it.**
  `staged_transaction.recurrence_id` carries no foreign key, so deleting a
  recurrence leaves every row it already proposed alone. Two check constraints
  keep the provenance honest instead: `recurrence_id` and `occurrence_date` are
  null together or not at all, and a row may not claim both a recurrence and a
  bank import batch.

## SB-017 — Split transactions — **done**

**Priority 160. Depends on SB-015. Shipped as migration 0005.**

One transaction, several category legs, still settling to zero in each currency
it touches. The grocery receipt that is partly food, partly household, partly
something else.

The ledger is ready for this. Arbitrary balanced posting sets are already
validated before anything is written, and cross-currency settlement already
routes through the exchange account, so a split is cardinality inside a shape
rather than a fourth shape. What it costs is everything around the ledger: the
entry form, the CSV round trip, and making mass edit and the fingerprinted
selection mean something sensible when a row has several legs.

It is parity rather than differentiation. Firefly III, Actual, and every
commercial product examined have it, and a double-entry ledger that cannot
represent one receipt across three categories is hard to defend as one.

**Acceptance criteria**

- A transaction may carry several category legs whose amounts sum to its total
- Every existing invariant holds unchanged: zero-sum per currency, append-only
  postings, corrections as deltas, deletion as reversal
- Spending by category attributes each leg to its own category
- CSV export of a split reads back as the same split, with no legs lost or
  merged
- Mass edit either handles split rows correctly or refuses them explicitly, and
  never silently flattens one
- A split is editable back down to a single leg, and a single-leg transaction is
  not shown as a split
- Reachable over MCP, with the leg structure in the tool schema rather than
  implied

**How it was met**

A split is the counter-account side of one entry cut into legs, each leg a row
in `transaction_leg` carrying one category and one amount, and each leg's share
posted under its own `posting.leg_id`. Because the legs *are* those postings,
the sum rule is the zero-sum check the ledger already ran, and every balance
query is unchanged. `assertLegsCoverTotal` adds no guarantee, only a sentence
about the receipt instead of one about postings.

Migration 0005 is additive only, so a ledger upgrading from 0.1.3 reads
identically the moment it finishes: every existing posting keeps a null leg and
goes on taking the transaction's own category.

Two decisions worth writing down rather than leaving implied:

- **A transfer carries no legs.** Both of its sides name an account, so there is
  no counter-account side left over for categories to partition. The draft
  schema, the check constraint and the form all refuse it rather than any one of
  them being the only guard.
- **Legs are deliberately out of the duplicate fingerprint.** That fingerprint
  answers whether the same money moved twice, and how somebody carved up the
  receipt afterward does not change the answer. Re-importing a statement has to
  keep catching rows that were split last month.

Mass editing category or type is refused on a split rather than flattening it,
on committed and staged rows alike, and both selection summaries report how many
splits are in the set. A split is editable back to one category, and a
single-leg transaction cannot be represented at all: the wire schema, the check
constraint and the form each fold it back to a plain category.

[aba]: https://www.aba.com/about-us/press-room/press-releases/oct-2026-morning-consult-survey-us-consumers-are-wary-of-ai-agents--handling-their-money
[actual-2fa]: https://github.com/actualbudget/actual/issues/2042
[actual-attachments]: https://github.com/actualbudget/actual/issues/530
[actual-calendar]: https://github.com/actualbudget/actual/issues/7216
[actual-currencies]: https://github.com/actualbudget/actual/issues/1132
[actual-groups]: https://github.com/actualbudget/actual/issues/1683
[actual-transfers]: https://github.com/actualbudget/actual/issues/1628
[cfpb]: https://files.consumerfinance.gov/f/documents/201702_cfpb_Consumer-Insights-on-Managing-Spending.pdf
[claude-directory]: https://claude.com/docs/connectors/building/submission.md
[claude-pf]: https://claude.com/resources/articles/introducing-personal-finance-in-claude
[copilot-mcp]: https://www.copilot.money/dispatch
[copilot-price]: https://www.copilot.money/pricing
[couples]: https://www.bankrate.com/press-releases/most-couples-keep-at-least-some-of-their-money-separate/
[debtcom]: https://www.debt.com/research/best-way-to-budget/
[everydollar]: https://www.ramseysolutions.com/money/everydollar
[expense-bias]: https://doi.org/10.1177/00222437211068025
[expense-study]: https://asset.library.wisc.edu/1711.dl/63XZYPDLKMY638S/R/file-908a3.pdf
[ezbookkeeping-share]: https://github.com/mayswind/ezbookkeeping/issues/53
[firefly-oidc]: https://github.com/firefly-iii/firefly-iii/issues/10662
[hmrc]: https://www.gov.uk/government/publications/edition-8-making-tax-digital-for-income-tax-software-developer-newsletter/edition-8-making-tax-digital-for-income-tax-software-developer-newsletter
[lunchmoney-annual]: https://feedback.lunchmoney.app/budget/p/set-a-budget-for-a-year
[lunchmoney-goals]: https://feedback.lunchmoney.app/general-feature-request/p/savings-and-goals
[lunchmoney-price]: https://lunchmoney.app/pricing
[lunchmoney-reconcile]: https://feedback.lunchmoney.app/transactions/p/reconcile-transactions-and-account-balances
[lunchmoney-year]: https://feedback.lunchmoney.app/budget/p/12-month-view-for-budgeting
[monarch-mcp]: https://www.monarch.com/blog/monarch-mcp
[monarch-price]: https://www.monarch.com/pricing
[opennetworth]: https://github.com/open-net-worth-ai/open-net-worth
[openai]: https://openai.com/index/personal-finance-chatgpt/
[pocketguard-price]: https://pocketguard.com/pricing/
[pocketsmith-mcp]: https://claude.com/marketplace/connectors/pocketsmith-complete-access
[quicken-reconcile]: https://info.quicken.com/sim/how-to-reconcile-your-accounts
[rocket-manual]: https://rocketmoney.canny.io/feature-requests/p/manually-add-info-for-unlinkable-accounts
[simplefin]: https://beta-bridge.simplefin.org/
[simplifi-annual]: https://community.simplifimoney.com/discussion/1199/break-down-annual-bi-annual-expenses-to-a-monthly-amount-in-spending-plan-edited-6-merged-votes
[simplifi-mcp]: https://info.quicken.com/sim/connect-quicken-to-your-ai-tools
[simplifi-price]: https://www.quicken.com/products/simplifi/
[splitwise]: https://dev.splitwise.com/
[tiller-new]: https://tiller.com/whats-new-tiller-2026/
[tiller-price]: https://tiller.com/pricing/
[why-quit]: https://pmc.ncbi.nlm.nih.gov/articles/PMC5428074
[ynab-approve]: https://support.ynab.com/en_us/approving-and-matching-transactions-a-guide-ByYNZaQ1i.md
[ynab-cards]: https://www.ynab.com/whats-new/title-credit-card-payments-have-met-their-match
[ynab-csv]: https://www.ynab.com/whats-new/file-based-import-elevated
[ynab-ios]: https://www.ynab.com/whats-new/file-based-import-on-ios
[ynab-mcp]: https://support.ynab.com/en_us/mcp-S1wvNaXAMe.md
[ynab-price]: https://www.ynab.com/pricing

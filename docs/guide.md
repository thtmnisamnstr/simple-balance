# Using it

What each part of Simple Balance is for, and the decisions behind the ones that
are not obvious. Read it end to end once, or jump to what you are doing. For
step-by-step instructions — which buttons, in what order, and a budgeting
walkthrough that starts from nothing — see [How to use it](how-to.md).

- [Accounts and transactions](#accounts-and-transactions)
- [Splitting one receipt across categories](#splitting-one-receipt-across-categories)
- [Importing and exporting](#importing-and-exporting)
- [Templates](#templates)
- [Recurring transactions](#recurring-transactions)
- [Reminders](#reminders)
- [Changing many rows at once](#changing-many-rows-at-once)
- [Reading it back](#reading-it-back)
- [Budgets](#budgets)
- [How it looks](#how-it-looks)
- [Plans](#plans)
- [Signing in, and leaving](#signing-in-and-leaving)

## Accounts and transactions

Accounts hold anything you file as an asset or a liability, each in its own
currency: checking, savings, credit cards, cash, loans, investments, crypto
wallets. A credit card or a loan opens at a negative balance, because that is
money owed. Crypto wallets track native quantities; nothing here quotes a market
price.

Retiring an account archives it. That posts whatever it still holds out to
equity, so the account ends at zero and stops counting toward your totals
without the books going out of balance. Restoring it posts the balance back, and
its history stays readable throughout. On a plan that limits how many accounts
are usable, restoring one needs a free place, the same as opening one does; see
[Plans](#plans).

Transactions are deposits, withdrawals, and transfers, same-currency or
converted. A date, an account, an amount and a payee are required; the category,
description and notes are not. A conversion keeps the sent and received amounts
apart rather than applying a rate, because the rate you got is a fact about that
transfer and not about your ledger.

Nothing is typed over. Correcting an entry posts the difference, and deleting one
posts its reversal, so a figure you saw last month still reconciles with the
entries that produced it.

The last field of the edit form is **Bank reference**: what the bank calls that
line on its statement, which is how the same line is found if it is imported
again. A transfer has one from each bank. Correct it there if it is wrong, or
clear it to take it off.

Any row can be cloned, from its menu on either list. The copy opens the staging
form prefilled and lands on Staged rather than in the books, because a copy is a
proposal until somebody has looked at it — and it deliberately leaves the
original's bank reference behind, or the next import of that statement would
recognize its own row in the copy and stay silent.

## Splitting one receipt across categories

A grocery run that is partly food, partly household and partly something for the
dog is one transaction with three category legs. Press **Split across categories** on the category
field, give each row its own amount, and the form tells you what is left to
assign until it comes to nothing. A row may name a category you do not have yet,
and the form asks what kind each new one is.

Each leg is attributed to its own category everywhere the money is reported:
Overview, the category pages, the reports, and over MCP. Nothing is counted
twice — the categories add up to exactly what left the account, because a split
cuts the entry's existing counter-side into pieces rather than recording the money
again.

Splits work on staged rows and on templates too, where the categories are stored
and the amounts left for you. An export carries a split by category name and
reads back as the same split in another ledger. A transfer names an account on
both sides, so there is no counter-side to divide and a transfer is never split.

A leg can also land in another of your own accounts. A mortgage payment is one
withdrawal: its interest is a category, and its principal goes to the loan, where
it lowers what you owe and is in no spending. Each account shows what the entry did
to it, so checking has the whole payment and the loan has its part. A paycheck
that puts something in a pension on the way is the same thing seen from the other
side: all of the salary is income, and what reached checking is the rest of it.

A loan's account can hold its interest rate and its payment. With both, its page
says about when it will be paid off, and the form offers a month's interest to
start from. The lender's statement has the exact figure, so nothing is filled in
until you ask for it.

## Importing and exporting

Imported transactions go through **Staged transactions**, which is the review
queue in front of the books: nothing on it has been posted and nothing on it
counts. Simple
Balance reads the CSV, works out the format, maps the columns, parses whatever
date and number conventions your bank uses, and creates categories and payees as
it goes. You look at the result before any of it counts, and every row you
commit is checked before the first one is written.

It asks only what the file leaves open, such as whether 03/04 is March or April
where every date in it could be either. A line that says the money has not moved
yet is left out and counted, and one in another currency than its account waits
for you. The columns you settle on are used again for the next file with the
same headings. Exports from Firefly III, Actual Budget, YNAB, Monarch and Sure
are recognized, and [the how-to](how-to.md#come-from-another-finance-program)
says which file to ask each for and what does not come across.

A bank that offers **OFX, QFX, QIF** or **camt.053** saves you the mapping:
those say what each field is, and usually which account they are for. A statement
that overlaps the last one brings in only the lines that are new. Where a QIF
leaves it open whether 03/04 is March or April, you are asked, because a wrong
guess would put every transaction in the wrong month.

A file of a few thousand rows takes a minute or so to stage, and the same again
to commit. Both say how far along they are while they work, row by row, so a
long wait looks like a long wait rather than like nothing happening. When a
commit is refused, nothing was written, and the message says so. More than 500
rows are written 500 at a time, so if one stops after it has started, the message
says how many are in, and pressing the button again finishes the rest. If the
connection goes instead, the
message says that too and asks you to reload — the work is never canceled
because a browser went away, so it may well have finished.

A row that arrives without a category is offered the one you last used for that
payee: **Use Groceries**, with how many times you filed it there. It appears when
the last transactions you categorized for the payee, up to three, all have the
same category, and not when they differ. Press it to use it, or set another as usual. When you
commit rows that still have one, you are asked once for all of them whether to
use the suggestions or leave the rows uncategorized. It works the same for a
row from a file, a recurring transaction or an agent, and there are no rules to
write or look after. **Suggested categories** in Settings turns it off.

Staged transactions flags a row that repeats something you already have. The
check anchors on the amount, with the account and the direction to keep two
unrelated spends of the same size apart, and three days of latitude on the date
— because a bank posts when a purchase settles and names the merchant its own
way, so the same day and the same payee is a test a real import fails. Payee and
category are ignored for exactly that reason. A line you have since made into a
transfer is recognized from either of its accounts.

A flagged row opens beside the entry it resembles, both editable, each saying
which it is and when it was added, and you drop whichever copy is the spare.
Press **Review N possible duplicates** at the top of Staged transactions to work
through all of them in one run: each comparison has Previous and Next, and
dropping a copy lands you on the next pair rather than back at the list. The
badge on any single row still opens that pair directly, for when you only care
about one.

A card payment is on two statements, the account's and the card's, so importing
both leaves a withdrawal and a deposit that are one transfer. Such a row is
marked **Possible transfer** when something on another of your accounts, within
ten days, moved the same amount the other way. Press **Review N possible
transfers** to go through them. Every record that fits is shown and none is
picked, because two payments of one amount in one week look the same from here.
**Join as one transfer** makes them one, and **Keep separate** stops the pair
being offered again. The menu on a joined transfer takes it apart, in Staged or
on Transactions, and both records go back to what they were. Take it apart
before turning it back into a deposit or a withdrawal, because otherwise one of
the two records would be nowhere.

One of Simple Balance's own exports needs no mapping at all. It says which
account each row belongs to, and so can a file from a bank or another app: every
account it names is listed before anything is staged, matched to yours by name,
and one that matches nothing is yours to match, create or leave for review. So a
file exported from one ledger imports into another, or into somebody else's, or
into a fresh install, and a transfer arrives with both of its accounts. A file
that names no account goes into the one you pick.

The same four formats can be written, for a finance program that opens nothing
else. Each leaves something out, and the form says what.

A CSV carries transactions and nothing else — no opening balances, budgets,
templates or recurring transactions — so it was never a way to move a ledger,
only its entries. **Import/Export** also makes a **Simple Balance file**: one
file holding everything you wrote, accounts and their opening balances,
categories and groups, every transaction with its splits and both sides of every
transfer, templates with their reminders, recurring transactions, budgets, rows
still waiting in Staged transactions, and your regional defaults, your theme and
the day your month starts once you have chosen them. Records name each other by
name rather than by an id that means something in only one copy, so the file
means the same thing in our cloud app and in a copy you run yourself.

Take everything, with a box for each kind of record, or some accounts — their
details alone, or with their transactions, all of them or a date range. Anything
left out still travels by name wherever something in the file refers to it, so
the file is never broken by what you unticked. A transfer between two accounts
you chose is in it once, and one to an account you did not choose names that
account and nothing more. A date range keeps a long ledger's file small, and
each account in it carries what it held the day before the range, so its
figures still add up. The activity history can come along too, unticked to
begin with: it is kept in the file, and nothing ever reads it back.

What stays behind is what another copy works out for itself or should never
have: postings and balances, which are worked out from the entries rather than
copied, and your sign-in, your connected agents and your plan.

**Bringing a file in adds it to the ledger you are in**, which may already
hold things of its own. Its accounts, categories and groups, templates,
recurring transactions and budgets come straight in when nothing here is like
them, without a trip through the review queue: a new account has nothing to
review except whether you already have it, and that is asked before anything
is written. Where you do already have something by the same name, the preview
asks what you want — use the one you have, leave the file's out, or bring it
in under another name — and nothing is decided for you or overwritten. A record
here that is the same in every way is simply used. The file's transactions go
to Staged transactions like any import, complete with both sides of every
transfer, for you to look over and commit.

Every transaction carries the id it was first written under, so the same one
arriving twice is recognized and left out rather than flagged: a transfer in two
accounts' files lands once, a file added a second time adds nothing, and a
ledger moved away and back brings nothing twice. Two transactions that merely
look alike, two coffees on the same morning, are never taken for each other.
Deleted transactions are not added, and an account that was archived arrives
archived, put away today rather than on the day it was; moving a file, below,
brings both as they were. A file of more than
10,000 transactions goes in parts, each checked before any of it is written, and
choosing the file again after one stopped picks up where it left off. On the free plan, which
keeps three accounts in use, you choose which of the file's new accounts arrive
archived; their transactions wait in Staged until there is room to restore them.
Your regional defaults, your theme and the day your month starts come from the
file only where this copy has none of its own yet, or if you say so; your account
takes your browser's timezone and currency the first time you open it, so you are
usually asked.

**Moving a file brings everything, into a ledger that holds nothing else.** A
new sign-up on our cloud app, or a copy you have just set up yourself, has
nothing of its own for a file's transactions to be checked against, so the file
can be moved in rather than added: every transaction goes straight into the
books, without the review queue, because each was reviewed and committed once
already in the ledger it came from. Deleted transactions come too, deleted as
they were, and an account that was archived arrives archived on the day it
was, holding its transactions, so restoring it posts its balance back. The page
offers moving beside adding, with neither chosen for you, and only while
everything in the ledger came from a Simple Balance file — which a ledger
partway through a move still has. Once you type a transaction in or commit one
from a CSV, a file can only be added. Rows still waiting in Staged stop a move
only until you discard them, and the page says so: commit them and they are
transactions like any other.

A move asks the same questions an add does, with fewer answers. An account or
a category the file's transactions are filed under has to come in, since a
transaction cannot be written without one, and an account here that could
never end at the file's balance — it opens differently, or already holds
transactions from somewhere else — cannot stand in for the file's. On the free
plan, the accounts you choose to arrive archived take their transactions with
them instead of leaving them in Staged. Once the last part is in, every
account's balance is checked against the figure the file carries, and a part
that does not come out is not written at all. A transaction's other side is
decided by your categories as they are here, which only matters for a refund
filed under a category you later let take both income and spending: the move
says how many such refunds count as income here rather than as money back, and
every balance is the same either way. Recurring transactions start with the
last part, so nothing they propose lands in Staged while a large file is still
moving.

A move is a one-time trip, not a sync. Once you are using the copy it went to,
the two are separate ledgers, and the new one takes no second move. Both copies
have to run a release that has this: our cloud app does, and a copy you run
yourself needs 0.2.2 or later before it can make a file, add one or take one
in.

## Agreeing with your bank

An account's balance is only as good as what was entered, so you can check it
against a statement. Open an account and press **Reconcile account**, give it the
date and the balance printed on the statement, and tick what is on it. The
difference still to find is on screen the whole time and moves with each tick.
Where a bank's file has been imported, its lines arrive ticked, and the page lists
what the file has and your books do not, and the other way round. It can read a
balance out of the file too, and says which day the file gives for it, because
that is often the day you downloaded it.

If the last of a difference cannot be found, finishing records a **balance
adjustment**: an ordinary entry, dated the statement date, and only when you ask.
It is neither income nor spending, because nothing is known about it but its size.
It posts against a counter-account of its own, as an opening balance does, and the
cash flow and the trial balance show it on a line of its own. File it under a
category when you learn what it was and it counts as that from then on. If some
of it turns out to have gone to another of your accounts, split it and put that
part there: the rest then counts as spending or income like any other. Nothing
that was already in the books is ever edited to make a statement agree.

An entry on two accounts is on two statements, and is ticked on each. A loan
payment is the whole amount on your checking account's statement and only its
principal on the lender's.

**Update balance** does the same in one step without a statement, for cash or an
account you only follow roughly. It counts what is in your books at that moment,
so money you spend later the same day comes after it.

What was agreed stays true, or says that it is not. The statement balance, the
date and the ticks are kept, and the difference is worked out again whenever the
page is read. So a ticked entry changed or deleted since shows up as exactly how
far out the reconciliation is now, beside what that entry was and is. One added
since was not on the statement, and waits to be ticked on the next.
You are told before you save such a change, and it is never refused: the books are
yours to correct. From there you can reopen the reconciliation, which is recorded
as finishing it was, or let its adjustment take up the difference.

An agent can do all of the looking, and it is a person, or an agent given the
right to write, who finishes one.

## Templates

A transaction you enter often can be saved as a template from any row and picked
from a dropdown next time. It fills the form in and then gets out of the way:
what you change afterward is yours alone, and the template is not touched.

Only the name is required. A template holds whatever subset of a transaction's
fields you give it, and applying one fills in those fields and leaves the rest as
they were — so you can apply a template to an entry that already exists as well
as to a new one. Each template reports how many transactions have come from it,
and links to them.

Templates have a screen of their own, where you can make one, change one, or
change many at once. A mass edit there can also clear a field rather than set it,
which is how a template stops carrying an amount and starts asking for one each
time you use it.

## Recurring transactions

Rent, a salary, a subscription: anything that arrives on a schedule can be set up
once and left. Daily, weekly, monthly or yearly, every N of those, on a day of the
month or on a relative day such as the second Tuesday or the last Friday. You
choose what happens when the month is too short for the day you picked, and what
happens when a date lands on a weekend.

A business day here means Monday through Friday. Holidays are not modeled, so a
proposal can land on one.

Make one on the Recurring screen, or from the menu on any row, on the
transactions list or Staged transactions, the same way you save a template. The
row supplies the payee, the account, the amount and the category, and its own
date becomes the day of the month the schedule repeats on. You give it a name
and pick how often.

On its due date it puts an ordinary row on Staged transactions, dated its own
occurrence, and posts nothing. You check it and commit it like anything else.
Leave the amount out and each proposal waits for a number, which is what the
electric bill wants. A split recurrence divides the same way every time, so its
legs have to add up to the amount before it is saved rather than each proposal
being refused later.

That it proposes rather than posts is the whole design. A scheduler writing to the
ledger unattended is a writer nobody watched; a scheduler filling a queue is just
another thing suggesting work. It also turns the usual failure inside out: when
the schedule stops running, the Recurring page says a recurrence is past due
rather than the ledger quietly missing months of rent.

## Reminders

Two kinds of email, both on the same schedule machinery, and the difference
between them is what you are being told.

**A recurrence can write when it proposes**, so a queue you check weekly does not
quietly grow. One message per proposal however many rows it holds, naming the
dates and pointing at the queue. The Recurring list says which recurrences are
set to send one, and the column sorts, so you can see them together.

**A template can carry a reminder**, which is the other half of the same idea. A
template is filled in by hand, so nothing can make it for you — but something can
tell you when it is due. Once on a date, or repeating on the same schedules a
recurrence offers, and either way at a time of day on your own clock rather than
the server's. The Templates list says which templates have one and whether it
repeats.

So a recurrence proposes a row and asks you to check it, and a reminder asks you
to make one. The reminder's mail records nothing.

Both need a mail server configured. Without one the setting is saved and nothing
is sent, and it starts sending when one is configured — but nothing queues in the
meantime, so a reminder whose moment passed while there was nowhere to send it is
not sent later. A backlog collapses into one message either way: coming back from
a week of downtime brings one reminder, not seven.

## Changing many rows at once

You can change or delete up to 10,000 rows at once, from any view, after seeing
what it will touch. Everything that could refuse the change is checked before the
first row is written, and more than 500 rows are written in batches of that many.

That works on the queue as well as on committed rows, which is how you fix a file
whose account or category column meant nothing to the importer: one edit over the
whole batch, and the rows it repairs come back ready to commit.

Single-field repairs are cheaper still: a staged row's date, payee, category and
amount edit in place on the list, with the same editors and the same server
checks the full form uses. The fields that depend on parts the list cannot show
— a split's division, a transfer's two amounts — keep the full editor, so an
in-place edit can never quietly decide something off screen.

Categories and payees match case-insensitively, flag their own near-duplicates,
and merge by rewriting every reference at once. Recategorizing the last
transaction off a category removes that category, unless something still names
it — a recurrence, a template, or a budget — or unless it was made ahead of
time and is standing empty on purpose.

## Changes an agent asked for

An agent you allowed only to propose cannot change your books, so it asks. What
it asks for waits under **Proposed changes** at the top of Staged transactions:
an edit to one transaction, a mass edit or delete of up to 500, or a merge of
categories or payees, with a note of why. **Review change** shows each
transaction before and after, or what a merge would fold in. Committing makes
that change whole or not at all, and discarding it changes nothing. If something
it names has changed since it was asked for, it says so and can only be
discarded.

## Reading it back

**Overview** covers balances, income and expenses, spending by category and,
once you have set one, where your budget stands, over any date range, and the
range is in the URL, so you can link to it. A refund comes off the expenses it
gives back and is never counted as income. It stops at today whatever range you
pick, because money dated next month is not money you have. Each category in the
spending panel links to its own page, carrying the range with it, and where
there are more than the panel has room for it says how many and what they come
to.

**Reports** go further. Net worth and a balance sheet for what the accounts hold,
income against expense and categories for what moved, a cash flow statement for
where the money you can spend came from and went to, and a trial balance that
totals zero when the books are whole. Group by week, month, quarter or year, or
not at all.

Any of them can be about some of your accounts instead of all of them, and the
figures for the parts add up to the figures for the whole. The trial balance
still comes to zero then, with a row for what moved between the accounts you
chose and the rest. What was earned and spent can be counted by tag as well,
without a total: an entry with two tags is counted under both. Any report but a
weekly one can stand beside the year before, in columns of its own, and any of
them downloads as a CSV of exactly what is on the screen.

A figure on income and expense, categories or tags lists the entries it is made
of, from its row's menu. The **year summary** does that for a whole year at once:
income and spending by category between any two dates, a tax year among them,
with the entries under each figure if you want them, to print or hand over. It is
not tax advice. It adds up what you filed, and knows nothing about what is
taxable. The **account statement** is one account between two dates the way a
bank would write it, and prints.

A figure called **Uncategorized**, on a report, the Overview or Budgets, opens
the entries that have no category yet, ready to be filed.

What you have a report or the transactions list narrowed to can be saved under a
name and opened again from the menu or a bookmark. The address holds the filter's
id and nothing it says, so a name you searched for is never in one. A range such
as **This month** is kept by name and moves on with the calendar.

Every figure is per currency and none is ever added across them, because there are
no exchange rates here to add them with.

On the categories report income and spending are added up apart, and each row
says which of the two it is. The chart over it draws ten and adds the rest into
one called Other, which the table under it lists in full. Any category can be
excluded from the view from its row's menu, because one outsized line flattens
the rest of the chart. The excluded ones are named above the report and put back
with a click; the report itself is not recalculated on the server and an agent
reading over MCP sees every category either way — this is a reading choice, not
a filter with consequences.

The cash flow statement will not agree with income and expense, and the gap is
widest for whoever uses a credit card most: a purchase is an expense the day the
card is swiped, while the cash leaves when the bill is paid, in a different period
and as borrowing rather than spending. Both figures are right, and the page says
so rather than leaving it to be discovered.

**An account's register** is every posting in date order with the balance before
and after it. It is for finding mistakes rather than for analysis: where a balance
is wrong, this is the row it went wrong on. Each row names the payee, and one
that corrected, deleted or restored an entry says so. Open an account and press
**Show register**; it is fetched only when you ask, because most visits do not
need it.

**Lists**: the transactions list, Staged transactions and the templates list
sort by any column they show and page by number, and so does the recurring list.
Transactions and Staged can be narrowed to **Uncategorized only**: what has no
category, or has a part of a split without one. Transfers are never in it, since
they have no category to be missing. Activity is newest first and does not sort.
It shows a hundred at a time, back to the first, and names the agent that did
each thing. **View history** in a transaction's menu shows what happened to that
one, from the staged row it came from.

## Budgets

Set an amount for a category and a period — a month, a week, a quarter, a year —
and **Budgets** compares it against what you actually spent on that category in
each period. A budget is a standing instruction rather than a row per month: two
hundred a month on Groceries is one line, and it covers every period from the day
it starts until you end it. Both ends snap to whole periods, so a budget set on
the 14th applies to that whole month rather than to half of it.

**One month can differ without changing the rest.** December's grocery bill is
not November's, so an amount set for a single period overrides the standing one
for that period alone, and the report says which of the two produced each figure.
Clearing the override puts the standing amount back.

**A running budget can be changed in place.** **Edit** in its menu changes
whatever its amount is worked out from — the amount itself, a fund's target and
date, how many periods an average looks back over, the percentage — and whether
it carries, when it ends and where it comes in the funding order. "Change it
from" says which period the change starts in, and starts on the one you are in:
the periods before it stay as they were, and so does what they carried over. It
ends the budget there and sets another after it, which is why the list then has
two. Choose every period instead and past ones change too. Deciding the amount
another way is also a new budget: delete this one, or end it.

**An amount can move between two budgets for one period.** The menu on a row
takes from it, or covers it where it is over, and both sides change or neither
does. The two still add up to what they did, no money moves between accounts,
and what was moved is listed so it can be moved back.

**A refund lowers the category it came back to**, rather than raising income.
Thirty back from the store makes groceries thirty lighter, because spending is
summed signed from the postings and a refund is the negative one. A split
receipt lands each leg on its own category, and a transfer between your own
accounts is not spending, so neither needs a rule here.

**A category you budgeted and never spent on still appears**, at zero against
its limit, because a category dropped for being empty is the one you most want
to see. Spending in categories nobody budgeted for is shown too — the question a
budget raises is where the rest went — and can be turned off.

Figures stop at today in your own timezone, whatever range you ask for, and a
period still running is marked "so far" rather than reported as though it had
finished. Nothing here writes to the ledger: a budget is a plan, and deleting one
changes no balance and no report.

**What is left over can carry into the next period.** Check "Carry what is left
over" and the budget becomes an envelope: the fifty you did not spend on
groceries in March is fifty more to spend in April, and going over is carried
the same way, as a debt against the next period rather than something the
calendar forgives. A cap holds it inside a number in both directions, for the
fund nobody ever draws on and the debt nobody ever repays. Nothing is stored
period by period — the figures are worked out from what you budgeted and what
you spent — so turning it off leaves nothing behind, and correcting a
transaction from last year changes every period after it, which is the honest
answer rather than a comfortable one.

**A budget can be saving up for something.** Put six hundred in "Saving up for"
with the date you need it by, and there is no amount to type: each period puts
aside what is still needed divided by the periods left, the figure adjusts as
the fund fills, and it stops asking once the fund is full. Carrying is part of
what a fund is, so it is turned on for you.

**A bill that comes back is saved for again.** Say how many months there are
between one and the next, and the fund starts on the next one by itself. What
is left after paying counts toward it, and a bill that came to more than was
saved adds the difference to it. Which bill a payment was for is worked out
from the date it is nearest, and the row says what it settled on. Without a
number of months, a fund saves up once and stops.

Carried figures are worked out from the budget's own start. Where that is more
than 120 periods back — ten years of months, or a little over two of weeks —
the page says how far it looked, because a number with a boundary is worth
having and a boundary nobody mentions is not.

**A budget can decide its own amount.** Under "Amount decided by" there are
three alternatives to typing a number, and picking one is all there is to it:

- **What the last few periods spent.** Say how many, and the budget is their
  average. The period being budgeted is never part of its own average, and
  early on it averages the periods that exist rather than counting the months
  before you started as nothing. The amount you type is what it uses until
  there is anything to average.
- **The last period, plus a percentage.** Ten percent more each month, or a
  negative number to taper. The amount you type is the first period's, and the
  increase starts from the one after it, compounding on the period before
  rather than on the original.
- **A share of the income before it.** Fifteen percent of what came in last
  month. Last month rather than this one, because a share of a month still
  running changes every time you look at it.

An amount you set for a single period beats any of them, and the chain carries
on from what you set.

**When there is not enough to go around, you can say what comes first.**
"Funded first" takes a number — lower goes first — and the report then shows how
much of each budget the period's income actually covers, filling them in that
order until it runs out. Anything you did not rank is funded last, after
every ranked budget, and shows its funded figure like the rest; the column
only appears where somebody asked the question.

**Categories can be grouped, one level deep.** Make a group on the Categories
page and say how it is budgeted: either it has a budget of its own, or it is
whatever the budgets of the categories in it add up to. There is no default,
because the two answer differently and being given the wrong one makes every
figure on the page wrong in the same direction. Put a category in a group by
editing it.

A group's line appears above the categories on the budget page, naming the
categories in it, with what they spent between them and what they carried in.
Moving a category into a group changes what that group spent in every past
period too, because a group is a way of reading categories rather than a record
of where they used to be. Nothing about the categories themselves changes.
Nothing on a transaction ever names a group, so grouping changes no figure until
you budget one, and deleting a group leaves every category exactly where it was.

**A budget that carries is an envelope, and the page says what is left to
assign.** That figure is the money in the accounts the budget is about, less
what every envelope with money still in it has already claimed. It sits below
your bank balance on purpose, for two reasons: envelopes have claimed the rest,
and an account can be left out of the budget entirely — uncheck "The budget is
about the money in this account" when you add or edit one. The page names the
ones that are left out. Cards are counted by
default, because spending on a card empties an envelope even though no cash has
moved yet.

**What is still to come this period is beside what is left.** It is read from
your recurring transactions and the entries you have dated ahead, and it is in
no figure: the row says what is left, what is due, and what would be left after
that. A recurring transaction with no amount is named instead of guessed at.

**A year of budgets is one page.** Every month is beside the others, planned
and spent, with a table for each currency. Spending stops at today, so a month
still to come has only its plan, and the sums at the start of a row are over
finished months alone. A budget by the quarter or the year has rows of its own;
one by the week belongs to no month, so it is left out and named.

**Your month can start on the day you are paid.** Somebody paid on the 25th has
February's money in January, and a month that starts on the 1st splits it from
what it is for. Settings asks which day you are usually paid, and says before you
save how long the month you are in will run and when the new ones start. Budgets,
the year, the forecast, reports by month and ranges such as This month then go by
those months, and call each by its days instead of by a name that is about other
ones. No budget is rewritten and no month that is over changes, its carry
included. Weeks, a statement, the year summary and any dates you type yourself
are as they were. It is one fixed day: it does not move for a weekend, and it
does not follow pay that comes twice a month or every two weeks.

**A first set of budgets can come from what you spent.** "Set up from what you
spent" lists each category with its average over your finished months, its
highest month and how many months had any spending. A month with none counts as
zero, or a bill paid once a year would read as due every month. Nothing is
chosen for you, and saving writes all of what you chose or none of it.

**"What happens next" projects your balances forward.** It walks each period
from what your accounts hold today, which is written over the table. Nothing in
it has happened: it is what the balances would do if nothing changed, and the
page never calls a projected figure a balance.

Choose how far ahead, and what to count. By default it counts your recurring
transactions plus what you usually spend — the average of recent finished
months, category by category, wherever no recurring transaction already covers
it. That is what lets the panel say something on a ledger that has months of
real spending and no schedules yet, which used to show zero in both columns
without explaining why. The other two readings are there when you want them:
schedules alone, or schedules plus everything your budgets intend, which is the
pessimistic one. Whichever you pick, a figure that came from history is reported
separately from one that came from a date, so you can always tell them apart. A
recurring transaction with no amount cannot be projected — the page names it,
because leaving it out silently would make every period look better than it is.

## How it looks

There is a light theme and a dark one, and by default the app takes whichever the
machine is set to — so it goes dark with the rest of the screen at sunset without
being told. The moon in the bottom corner of the sidebar switches it, and Settings
has all three choices: **Light** and **Dark**, which stay where you put them, and
**Follow my system**, which is the default.

The choice is saved to the account rather than to the browser, so signing in on a
different device brings it along. It is applied before the page draws, so there is
no flash of the wrong theme on the way in.

Every figure means the same thing in both themes. Money out is red and money in is
green in each of them, and the report charts keep each account on the same color
family when the theme changes, so a chart you have learned to read still reads the
same way.

## Plans

A deployment sells plans only if its operator sets that up, and one that does
not includes everything: no account is ever frozen and no advertisement is
shown. Where payments were never set up at all, Settings has no **Plan and
billing** tab either. The rest of this section is for a deployment that does
sell them.

There are two plans, and only accounts and advertising set them apart. **Free**
keeps three accounts usable at a time and may show an advertisement: below the
page, or a bar across the foot of the window offering Premium, depending on what
the deployment's operator chose. **Premium** keeps every account usable and
shows none. Everything else in
this guide — budgets, imports, reports, recurring transactions, the MCP server —
is the same on both, because what you pay for is the use of every account, not
a feature held back.

**Settings > Plan and billing** says which plan you are on and how many of its
places are in use, and it is where you upgrade, switch between monthly and
annual, change the payment method, or cancel. Before you cancel it says what
ending the plan would freeze, where anything would: how many of your accounts,
and whether you would then choose which three stay usable or keep the ones you
chose before. A canceled plan runs to the end of the period you paid for. When
a renewal fails, Premium continues for fifteen days, and paying from that tab,
or changing the payment method, settles it right away. The tab says why the
last attempt failed and when Stripe will try again. A payment your bank wants
you to confirm is the one Stripe does not retry on its own: press **Pay now**
to confirm it there. An operator can also grant a plan directly, and the tab
says so when one has. While a granted plan is in force the tab stops selling:
both plan buttons are disabled and say to ask whoever runs the server, because
the grant already gives you that plan and paying for it again would change
nothing. Cancelling a subscription you are still being charged for stays
available, and so does paying off a renewal that failed.

**A card is not the only way to pay.** The form offers a card — which is also
how Apple Pay and Google Pay arrive — and Link, Stripe's saved-details wallet,
which can be funded from a bank account. Which of them you see depends on what
the deployment's Stripe account has turned on, and the card is always there.

**A frozen account is still all there.** On Free, the accounts past the three
in use are frozen. Each stays on the Accounts page with a **Frozen** badge, is
readable in full, and counts toward every balance and report: nothing is hidden
and nothing is deleted. What it refuses is change. No new entry, no edit to or
deletion of an entry it holds, and no rename; a payee or category merge that
would rewrite one of its entries is refused whole rather than done in part. It
can still be put away: archived, or deleted while nothing is on it. Upgrading makes every account usable
again. While you have not yet chosen which three to keep, Overview says so and
how many are frozen.

**Which accounts stay usable is chosen once.** When a plan starts limiting you,
the Accounts page opens a panel headed **Choose which accounts stay usable**,
and until you answer it your oldest accounts in use are the usable ones, so
those are the ones checked to begin with. Check the ones you want, up to three,
and press **Save which accounts are usable**. It asks first, naming the ones
that stay in use and how many freeze. Keeping the three already checked is an
answer like any other, so the button is ready for it, and the question stays
open until you press it. Once you have saved, the panel reads **Accounts you are
using**, the chosen accounts are marked **In use**, and they stay in use until
you archive or delete one. Nothing trades an account in use for a frozen one,
because being able to swap them back and forth whenever you liked would be the
same as having all of them.

Archiving or deleting an account you are using opens up its place. A frozen
account can then take it: check it in the same panel and press **Bring these
back**. Restoring an archived account needs a free place too, and the restored
account takes it. **New account** does the same, so with every place in use it
is disabled and says why. While every account you have fits within the three,
all of them are in use and there is nothing to choose.

Time on Premium leaves an earlier choice standing unless you opened or restored
accounts during it. If you did, going back to Free asks the question again,
because the choice you made before was about a smaller ledger.

An agent can read which plan you are on, its limit and how many places are in
use, which is what it needs to explain a refusal. Starting, changing or
canceling a plan is yours alone, signed in; see
[MCP](mcp.md#what-an-agent-cannot-do).

## Signing in, and leaving

Sign in with an email and password, with Google, or with both on the same account.
One deployment can hold any number of people, each with their own separate books,
and `ALLOWED_EMAILS` decides who may join. Two people on one deployment cannot
see each other's accounts, transactions, categories, payees, or totals.

An agent signs in as you and does only what you let it. It asks for a level and
you choose one, up to what it asked for: read only, read and propose, or read,
propose and write. Proposing is the place to start, because everything it does
then waits for you. An agent given less than it asked for is told so. It stays
signed in until ninety days go by without it being used, and its page under
**Settings > Connected agents** shows what it is waiting on, what it did, and
the button that ends its access.
[How to connect one](how-to.md#connect-an-assistant) has the steps, and
[MCP](mcp.md) says what an agent can and cannot do. A program you write signs in
the same way and is held to the same levels; [the HTTP API](http-api.md) says
how.

Leaving is yours to do. Settings deletes the account and everything in it, after
counting what that is and asking you to type your address. Nothing is kept, and
no agent can do it for you. A Simple Balance file from **Import/Export**
taken first is the copy of it you keep.

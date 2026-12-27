# How to use it

Step-by-step instructions for everyday work, written for someone opening Simple
Balance for the first time. Every button named here is the button on the
screen. The [guide](guide.md) is the companion that explains *why* things work
the way they do; this page only tells you *what to do*.

- [Set up your accounts](#set-up-your-accounts)
- [Choose which accounts stay usable](#choose-which-accounts-stay-usable)
- [Record a transaction](#record-a-transaction)
- [The three kinds of transaction](#the-three-kinds-of-transaction)
- [Record a refund](#record-a-refund)
- [Split one receipt across categories](#split-one-receipt-across-categories)
- [Record a loan or mortgage payment](#record-a-loan-or-mortgage-payment)
- [Fix a mistake](#fix-a-mistake)
- [Import a bank file](#import-a-bank-file)
- [Check an account against its statement](#check-an-account-against-its-statement)
- [Come from another finance program](#come-from-another-finance-program)
- [Take your ledger with you](#take-your-ledger-with-you)
- [Bring a Simple Balance file in](#bring-a-simple-balance-file-in)
- [Move your ledger to our cloud app, or to a copy you run yourself](#move-your-ledger-to-our-cloud-app-or-to-a-copy-you-run-yourself)
- [Save time with templates](#save-time-with-templates)
- [Set up recurring transactions](#set-up-recurring-transactions)
- [Budgeting, from nothing](#budgeting-from-nothing)
- [See where you stand](#see-where-you-stand)
- [Connect an assistant](#connect-an-assistant)

## Set up your accounts

When you first sign in, **Overview** offers three ways to start: bring in a bank
file, add an account by hand, or look at an example first. The example is a made-up
household. Nothing on it is in your books, and there is nothing to clear out
afterward. This section is the second way. The first is
[Import a bank file](#import-a-bank-file).

An account is anywhere money sits or is owed: a checking account, a savings
account, a credit card, a loan, cash in a drawer.

1. Open **Accounts** in the sidebar and press **New account**.
2. Give it a name and a type, and pick its currency. The currency is fixed once
   the account is in use, so a euro account and a dollar account are two
   accounts.
3. Enter the **opening balance**: what the account holds *today*, or held on
   whatever **opening date** you choose. For a credit card or a loan the form
   asks for a **Starting amount** instead. Enter what you owe as a plain
   positive number and leave **Starting balance type** on **Amount owed**.
4. Press **Create account**.

Once you have an account, **Overview** and **Categories** offer a few categories
to begin with. Tick any that fit and press **Add chosen categories**, or press
**No thanks**. You are asked once, and you can add your own whenever you like.

Start with the accounts you actually use. You can add more whenever you like,
unless you are on the **Free** plan of a deployment that sells plans and every
place it keeps is in use: then **New account** is disabled and says why, and
[the next section](#choose-which-accounts-stay-usable) says what to do. An
account you stop using can be archived from its row menu; its history stays
readable, and its balance stops counting toward your totals.

## Choose which accounts stay usable

This only happens on a deployment that sells plans, while you are on **Free**
with more accounts than it keeps usable. Anywhere else the Accounts page shows
no such panel and there is nothing to do. The [guide](guide.md#plans) explains
the plans and why this choice is made once.

1. Open **Accounts**. The panel above your accounts is headed **Choose which
   accounts stay usable**. Until you choose, your oldest accounts in use are
   the usable ones, so those are the ones checked.
2. Check the accounts you want to keep using, up to the number the panel
   names, and clear the rest. Each one shows its type, its currency and what
   it holds, and the count beside the button says how many you have checked.
3. Press **Save which accounts are usable**, read which accounts stay in use
   and how many freeze, and confirm. This is the one time you choose.
   The accounts you saved are marked **In use** and stay that way until you
   archive or delete one. The rest are marked **Frozen**: still listed, still
   readable, still counted in every balance and report, and closed to every
   change until they are back in use. If the checked accounts are already the
   ones you want, save them as they are: the question stays open until you do.

To bring a frozen account back later:

1. Archive or delete an account you are using, from its row menu. That opens
   up its place. Archiving the frozen account itself is allowed too, and frees
   nothing.
2. In the same panel, now headed **Accounts you are using**, check the frozen
   account and press **Bring these back**.

Restoring an archived account and pressing **New account** each take a free
place too, and each says so when there is none. **Settings > Plan and billing**
shows how many places are in use, and upgrading to **Premium** there makes
every account usable.

## Record a transaction

1. Open **Transactions** and press **Add transaction**.
2. Pick which way the money moved: deposit, withdrawal, or transfer.
3. Fill in the date, the account, the amount, and the payee, meaning who the
   money went to or came from. Payees you have used before are offered as you
   type.
4. Optionally pick a **category** (type to search; typing a new name creates
   it), and add a description or notes.
5. Optionally type **tags**, and add **links** to things kept elsewhere, such as
   a receipt. See [below](#mark-entries-with-tags).
6. Press **Commit transaction**.

That is the whole job. Categories are what the reports and budgets group
spending by, so the more consistently you categorize, the more the rest of the
app can tell you.

## The three kinds of transaction

- **Deposit**: money arriving. Salary, interest, a gift. It lands in one
  account and usually carries an income category such as Salary.
- **Withdrawal**: money leaving. Shopping, rent, fees. It leaves one account
  and usually carries a spending category such as Groceries.
- **Transfer**: money moving between two of *your own* accounts, like paying
  the credit card from the checking account or adding to savings. A transfer
  is not income and not spending, so it carries no category and never appears
  in spending reports.

A transfer between two currencies asks for both sides: what left one account
and what arrived in the other. There is no exchange rate to configure, because
the two amounts you type *are* the rate you actually got.

## Record a refund

Money coming back from a store is not income; it is spending undone. Record it
as a **deposit** into your account, and give it the **same spending category**
the original purchase had. The category's spending goes down by that amount,
which is what your budget wants to know. Nothing special to press: picking a
spending category on a deposit is what makes it a refund.

If the refund's category does not exist yet (say you are entering history),
the form asks what the new name is. Answer **A refund of money you spent** so
it is created as a spending category and lowers spending, instead of counting
as income.

## Split one receipt across categories

One supermarket receipt that is partly food, partly household:

1. In the transaction form, press **Split across categories** under the
   category field.
2. Give each row its own category and amount. The form shows what is left to
   assign until the rows add up to the total.
3. Commit as usual.

Each part is reported under its own category, and the parts always add up to
exactly what left the account. Transfers cannot be split, because they have no
category side to divide.

A part can go to another of your accounts instead of a category: cash back at
the supermarket, or the part of your pay that goes to a pension. Press **Put
part in another account**, choose where it went to or came from, and type the
amount. That part is money you still have, so it is not spending and not income.

## Record a loan or mortgage payment

One payment to a lender is two things. The **interest** is what the loan cost you
this month, and it is spending. The **principal** pays the loan down, and it is
not spending, because you owe that much less.

Your loan needs an account of its own first: [add one](#set-up-your-accounts) with
the type **Loan** and what you owe today. Then, for each payment:

1. Press **Add transaction** and record a withdrawal from the account you pay
   from, for the whole payment your bank shows.
2. Press **Put part in another account** under the category field, and choose
   **To** and the name of the loan. That part is the principal.
3. Give the other part a category for the interest, such as Mortgage interest.
4. Copy both amounts from your lender's statement. If the loan's account has an
   interest rate, the form offers the interest instead: press **Fill in interest**,
   and correct it if the statement says something else. The principal takes the
   rest. For a second payment in the same month no interest is offered, and the
   form says so.
5. If the payment also covers property tax or insurance, press **Add category**
   for each.
6. Press **Commit transaction**.

The payment is one entry. Your bank's statement finds it as one line, and the
loan's page lists its part, with what you still owe after it.

If you import the lender's statement too, its line shows only the principal. At
the top of **Staged**, press **Review 1 row for transfers**, then
**Join to this part**, and it is not counted a second time.

You can check the loan against the lender's statement as you would
[any other account](#check-an-account-against-its-statement). Each payment is
listed there for its principal, and ticking it says nothing about your bank's own
statement.

To save typing, keep the payment as a
[recurring transaction](#set-up-recurring-transactions) and correct the two
amounts each month, since the interest falls a little every time.

### See when a loan will be paid off

1. On **Accounts**, edit the loan. Under **When it will be paid off**, type its
   yearly interest rate and the monthly **Principal and interest**. Use the
   interest rate and not the APR, which has fees in it.
2. If your payment also collects taxes, insurance or fees, type those under
   **Taxes, insurance and fees**. The form adds the two up, so you can check the
   sum against the line your bank shows.
3. Open the loan's page. **Paying it off** says about when the loan ends, how
   much interest is still to come, and what paying a little more each month
   would do.

It is a projection, worked out from what your books say you owe today. It changes
no balance and no report.

## Mark entries with tags

A category says what money was for, and an entry has one. A tag says anything
else about it, and an entry can have up to 20: a trip, a client, "owed to me",
"for the tax return".

1. In the transaction form, type a name under **Tags** and press Enter, or put a
   comma after it. Tags you have used before are offered as you type. A new name
   is made when you save.
2. For a split, press **Add tags** on the part it is about. A tag under **Tags**
   covers the whole entry.
3. To tag many at once, check the rows on **Transactions**, press **Edit
   selected** and turn on **Add tags** or **Remove tags**.

Press a tag on a transaction's row, or open it from **Tags** in the sidebar, for
every entry that has it. **Tags** is also where you rename one, merge two that
mean the same thing, or delete one. Your entries stay as they are.

A tag moves no money and changes no total. It has no budget either: that is what
a category is for.

## File what has no category

1. On the **Overview**, press **Uncategorized** under the spending. It opens
   those entries on **Transactions**, for the same dates. Or tick
   **Uncategorized only** there yourself.
2. Check the ones that belong together. The box at the top of the list takes the
   page, and then offers everything that matches.
3. Press **Edit selected**, turn on **Change category** and choose one.

They leave the list as they are filed. A split with one part left blank is in it
too, and that one is filed by opening it. Transfers are not, because a transfer
has no category.

**Staged** has the same checkbox, for rows still waiting. To come back to it,
save it with **Saved filters** on **Transactions**.

## Keep a link with an entry

Under **Links** in the transaction form, press **Add link** and paste a web
address, such as a receipt in your cloud storage. An entry can have five. The
link opens in a new tab from the transaction's row. Simple Balance never opens
one itself, and the site it leads to is not told where you came from.

## Fix a mistake

- **Edit**: press the pencil button on the row. Change anything and save. The
  books stay consistent because a correction is posted as a difference, never
  typed over.
- **Delete**: the trash button beside it, with a confirmation. A deleted
  transaction can be restored later; both moves keep every balance you have
  ever seen reconcilable.
- **Find where a balance went wrong**: open the account from **Accounts** and
  press **Show register**. Every movement is listed with its payee and the
  balance before and after it. Read down until the running balance stops
  matching your statement, and that is the row to fix.
- **Change many rows at once**: check the rows you want on Transactions (or use
  the select-all box), then use the bulk bar to recategorize, redate, rename
  the payee, or delete. Up to 10,000 rows, after being told exactly how many
  the change will touch. If one of them can't take it, none are changed.
- **Repeat something similar**: open the row's ⋯ menu and choose **Clone
  transaction**. The staging form opens prefilled with everything the original
  carried except its links, ready to adjust; saving puts the copy on **Staged**
  for review rather than straight into the books. (For something you repeat often, a
  template is the better tool. See below.)
- **Check what an agent wants to change**: open **Staged** and look under
  **Proposed changes**. Press **Review change** to see it before and after, then
  **Commit change** or **Discard change**. Nothing moves until you commit.

## Import a bank file

You can do this first, before there is any account here.

1. Download a statement from your bank. OFX, QFX (often called Quicken or
   Web Connect), QIF and camt.053 files need no setting up, so take one of
   those if your bank offers it. A CSV works too.
2. Open **Import/Export** and, under **Import a CSV or bank file**, choose the
   file. For a CSV, check the columns it found: which one is the date, the
   amount (or debit/credit pair), the payee.
3. Choose the account the rows go to, or **Create a new account** and give it a
   name, a type and a currency. A new one opens on the day of the file's
   earliest row, at a starting balance the file gives or at zero. If it held
   money before that, change its opening balance on **Accounts** afterward.
4. Press **Dry run** to see how each row will be read before anything is saved,
   and open anything the file asks about.
5. Press **Stage all rows**. They land in **Staged**, a review queue where
   nothing counts toward balances yet.
6. Press the **Review these N rows** link, look the batch over, fix anything
   the importer flagged (a row missing an account, an unreadable date), and
   press **Commit selected**. If a row can't be committed, none are, and the
   message says which.

Staging and committing fifty rows or more at once both show a bar counting
the rows as they go, so a batch of several thousand tells you where it is
instead of leaving you guessing. If either is refused partway, nothing was
written and the message beside the bar says so. If the connection drops instead,
nobody can say — the work continues at the server whatever the browser does —
so the message asks you to reload and look.

A row without a category may say **Use Groceries** or whatever you last filed that
payee under. Press it to file the row there. Commit rows that still have a
suggestion and you are asked once whether to use them all or none.

Small repairs happen right in the list: click a row's **date, payee, category
or amount** and it turns into the same editor the full form uses. Click away
to save (for the date and amount, Enter saves too); Escape cancels. A split's
category and amount still edit through the row's pencil button, because their
answer lives on the parts the list cannot show, and a transfer carries no
category at all. Cloning works here too: a staged row's ⋯ menu has the same
**Clone transaction** entry.

Rows that look like something you already have are flagged as possible
duplicates and open side by side with the entry they resemble, so you can drop
the staged copy. If the committed one is the spare, delete it from
Transactions. Categories and payees named by the file are matched
case-insensitively and created if new.

A file exported from Simple Balance itself (Transactions → **Export CSV**)
needs no column mapping at all. Splits, both amounts of a conversion, and
descriptions a spreadsheet would mangle all come back as they left, and each row
goes to the account it names. To move a whole ledger, with its opening balances,
budgets and templates, use a Simple Balance file instead.

### What a CSV may ask you

Most of a CSV is worked out from the file. A currency sign, a plus, a time
beside the date and lines of text above the headings are all read as they are,
and what was above the headings is shown to you. You are asked only for what the
file leaves open:

- **Date format.** Asked when nothing in the file says whether 03/04/2026 is
  March or April.
- **Decimal separator.** Asked when nothing in it says whether 1,234 is a
  thousand or one and a bit.
- **An amount without a minus is.** Some cards write what you spent without a
  minus. If nothing in the file has one, you have to say whether they are money
  in or money out before you can go on.
- **Status.** If a column says whether the money has moved, tick the values to
  bring in. Rows marked Pending, Declined and so on start out unticked, and the
  page says how many rows were left out.
- **Fee.** If a column holds fees the amounts do not include, choose it and a
  category. Each fee becomes an entry of its own. PayPal and Stripe both write
  one.

Status and Fee are under **Show less usual columns**, with a column for the
direction and one for the currency.

A row in another currency than its account waits in **Staged** with that as the
reason. Move it to an account in its own currency.

The next file with the same headings starts from the columns you used last time
for the account it goes to, once you choose the account. **Guess them again**
starts over.

Two files need something from you that others do not:

- **Venmo** names both people on every row, and which one is the other person
  changes. Choose **Note**, or **To** if you mostly pay, as the payee. Your
  choice is remembered.
- **PayPal** leaves the name blank on its own transfers and conversions. Those
  rows wait in Staged for you to name.

### OFX, QFX, QIF and camt files

These say which part of each line is the date, the amount and the payee, so
there is nothing to match. You are asked for two things at most:

- **Which account.** Most name the account, usually by its number. Choose where
  it goes the first time and the next file from that bank remembers. A new
  account opens with the balance the file says it had before its first line.
- **How to read a QIF.** A QIF does not say whether 03/04/2026 is March or
  April. If nothing in the file settles it, choose the date format before you
  stage. The same goes for a decimal comma.

Statements that overlap are fine: a line you already imported is left out, and
the page says how many were. A CSV works differently: its repeated lines are
flagged in **Staged**, for you to drop.

Investment accounts are not kept here. A file of nothing but trades is refused,
and trades in a file with other lines are left out and counted.

### A file with more than one account in it

If a column says which account each row belongs to, pick it as **Account
column**. One called Account or Account Name is found for you, and a file from
Simple Balance has one already. Every account the file names is then listed with
where its rows will go:

- a name you already have here is matched. Check it, because two banks can both
  call an account Checking.
- for any other, choose an account you have, create a new one, or decide later
  in **Staged**. A new account starts at zero on its first row in the file, or
  at the starting balance if the file has one. If it held money before that,
  edit its opening balance afterward. For an account you have already, a
  starting balance in the file waits in **Staged** like any other row, unless
  the account opens at that same figure.

Nothing is staged until every name has an answer. Set **Account column** to Not
mapped to put every row in one account instead.

If you export two accounts separately from Simple Balance and import both files,
a transfer between them is in both. It comes in once.

## Check an account against its statement

This is how you find out that nothing is missing, doubled or wrong.

1. Open the account from **Accounts** and press **Reconcile account**.
2. Enter the **Statement date** and the balance printed on the statement. If a
   file you imported gave a balance, press **Use this balance** to take it. It
   says which day the file gives for it, which is often the day you downloaded
   the file rather than the last day it covers.
3. Press **Start reconciliation**. Everything your bank's file mentioned is
   ticked already.
4. Tick the other entries that are on the statement. The bar at the top says how
   much is **left to find**, and it changes with each tick. If they are all on
   it, press **Tick everything up to this date**.
5. While something is left, look at what the page lists: rows from a file that
   are still in **Staged** or have been deleted since, and, under **Not in an
   imported file**, entries your bank never mentioned. Add what is missing, or
   fix the entry that is wrong, and come back. Your ticks are saved.
6. When it says **Nothing left to find**, press **Finish reconciliation**.

If you cannot find the last of it, press **Finish reconciliation** anyway. It
says what is still unexplained and offers to **Record adjustment**: one entry for
the difference, dated the statement date. Nothing already in your books is
changed. That entry counts as neither income nor spending, and reports show it on
a line of its own, **Balance adjustments**. File it under a category later if you
find out what it was.

The account's page then says what day it is **Reconciled to** and how many
entries are left to check.

**If something older changes.** Editing, deleting or adding an entry on or
before that day still works, and so does changing one from a few days after it
that you ticked. You are told first which balance it changes and by how much. If
the entry was ticked, the reconciliation then says **Out by** that amount and
names what changed. A new entry was never on the statement, so it is left for
you to tick the next time. **Reopen reconciliation** takes you back to
the ticks, and **Bring adjustment into line** changes the adjustment it recorded
so the two agree again. That button is not there when what changed is the ticks
on an earlier statement, because you reopened that one: the entries are still in
your books, and an adjustment would count them twice. Finish the earlier one
again, or reopen this one and tick them.

### Set a balance without a statement

For cash in a drawer, or an account you do not keep every entry for:

1. Open the account and press **Update balance**.
2. Enter what it holds, and the day it held that. For a card or a loan, choose
   whether that is an amount owed.
3. The form says what your books have for that day and the entry it will record.
   Press **Update balance**.

The balance counts what is in your books when you set it. Set it at lunch, buy
dinner that evening, and the dinner comes after it: nothing warns you and the
balance still holds. An entry from an earlier day that you had missed is
different. The adjustment stood in for that money, so you are told, and the
balance shows as out until you bring its adjustment into line.

The same goes for a change to an entry dated the day of the balance:

- One that was there when you set it is part of the balance. Changing its amount,
  deleting it, or moving it to a later day changes what you agreed. Moving it
  between that day and an earlier one does not.
- One you added since is not, however you change it, unless you give it an earlier
  day. Then it is money the balance missed.
- One you move onto that day from a later day, or from another account, is not
  part of it either.

If you got it wrong, set it again. The last one you set for a day is the one that
counts, and it counts everything there by then.

### Adjustments in a CSV

A CSV exported from Simple Balance says `yes` for these entries in its
`balance_adjustment` column, and importing the file marks them again. Anything
else in that column reads as blank, and a transfer is never one.

## Come from another finance program

Five programs' exports are recognized from their headings, and their columns are
matched for you. Choose the file on **Import/Export** under **Import a CSV or
bank file**, say where each account goes, press **Dry run**, then **Stage all
rows** and commit them from **Staged**.

A few things are the same for all of them:

- Only transactions come across, with their dates, payees, categories, notes and
  accounts. Tags do too, from the programs whose files have them: Firefly III,
  Monarch and Sure. Budgets, rules and attachments do not.
- Each part of a split arrives as an entry of its own.
- From every program but Firefly III, a transfer arrives as two rows, the money
  leaving and the money arriving. Staged marks them **Possible transfer**. Press
  **Review N rows for transfers** to join each pair, or they count as
  spending and as income.
- Compare each account's balance with the old program's when you are done. If
  one is out by a fixed amount, its opening balance is what to change.

### Firefly III

Open **Export data** and press **Export all transactions**. The file is called
something like `2026_12_24_transaction_export.csv`.

Every entry goes to the account of yours it names, and a transfer goes to both.
An account you create here from the file opens with the balance Firefly III says
it opened with. Budgets, bills and attachments do not come across. The title of a split is kept in the notes of each of its parts.

### Actual Budget

Open **All accounts**, then the **⋯** menu, and choose **Export**. An export
made from one account works too.

The file has no currencies in it, so every row is taken to be in the currency of
the account it goes to. An account you create here opens at Actual's Starting
Balance. Budgets, schedules and rules do not come across.

### YNAB

In a browser, open the menu under the plan's name and choose **Export Plan**.
You get two files. Choose the one whose name ends in **Register**. The one that
ends in **Plan** is the budget, and it is not read.

The file has no currencies in it, so every row is taken to be in the currency of
the account it goes to. An account you create here opens at YNAB's Starting
Balance. Flags, targets and the plan itself do not come across. The older YNAB 4
writes the same two files, and its Register is read too.

### Monarch Money

In a browser, download your transactions as a CSV. A long history may need more
than one file.

The merchant becomes the payee, and the bank's own wording is kept as the
description. The file has no currencies and no opening balances in it, so set
each account's opening balance afterward. Pending rows are left out and counted.
Goals, budgets and rules do not come across.

### Sure

Open **Settings**, then **Exports**, and make a new export. The download is a
ZIP. Open it and choose the file called `transactions.csv`.

The file has no opening balances in it, so set each account's afterward.
Budgets, rules and trades do not come across.

## Take your ledger with you

A Simple Balance file is one file holding everything you have written in this
ledger, for keeping or for moving to another copy of Simple Balance: our cloud
app, or a copy you run yourself.

1. Open **Import/Export**. The export is the last section, **Export a
   Simple Balance file**.
2. Under **What to export**, choose **Everything** for the whole ledger, or
   **Some accounts** for the ones you pick.
3. For **Everything**, untick any kind of record you do not want. Every box
   starts ticked but **Activity history**, which is kept in the file and cannot
   be imported. **Transactions from** is **All time** unless you choose a
   **Date range**.
4. For **Some accounts**, tick up to 100 of them — archived ones are listed
   too — and choose how much of each to take under **With their
   transactions**: **No, account details only**, **All of them**, or **In a
   date range**.
5. Press **Export file**. It downloads as `simple-balance-` and today's date,
   or `simple-balance-accounts-` and the date for chosen accounts.

Anything you leave out still travels by name wherever something in the file
refers to it. Leave out categories, and each one a transaction files under or a
budget is about still comes along by name; a transfer to an account you did not
choose names that account and nothing more. A transfer between two accounts you
did choose is in the file once. With a date range, each account carries what it
held the day before the range starts, so its balance in the file still adds up.

One file holds up to 100,000 transactions, staged rows, budget amounts and
history events together, and up to 16 MiB of what is not the same size on every
row: notes and the rest of a transaction's text, the lines of a split, staged
rows and the history. A larger ledger is refused with a sentence saying what to
narrow — usually a date range at a time.

To bring the file into another copy, see the two sections after it; that copy
needs this release or a later one. For a spreadsheet of your transactions,
Transactions → **Export CSV** is still the one to use, and the next section is
for another finance program.

## Open your transactions in another finance program

1. Open **Import/Export** and go to **Export for another finance program**.
2. Choose the **File format** the other program opens. **QIF** is the one most
   desktop programs read, and the only one of the four that carries categories
   and splits. It has no currencies. **OFX**, **QFX** and **camt.053** carry
   currencies and no categories.
3. Choose **All accounts** or **Some accounts**, and **All time** or a **Date
   range**. Each account opens with what it held the day before the range.
4. Press **Export file**.

For QIF, pick the date order the other program expects. Some programs read one
account from a file, so export those one at a time. Quicken opens a QFX only if
it carries the ID of a bank Quicken knows: open a QFX from your own bank in a
text editor, find the number after `INTU.BID`, and put it in **Quicken bank
ID**. Without one, use QIF.

These files leave things out, and notes are in none of them. To keep a copy or
move to another Simple Balance, export a Simple Balance file instead.

## Bring a Simple Balance file in

This adds the file to the ledger you are signed in to, whether it is empty or
already has accounts and transactions of its own. Nothing is written until you
press the button at the end.

1. Open **Import/Export**. The middle section is **Import a Simple Balance
   file**.
2. Choose the file. The page reads it first, and a file it cannot read is
   refused with each problem beside the place in the file it points at. Then it
   checks the file against this ledger, a part at a time for a large one.
3. Under **How should this file come in?**, choose **Add it to this ledger**.
   Where this ledger has transactions of its own it is chosen already, and
   **Move it into this ledger** says why it is not offered. Where it has none,
   nothing is chosen, and moving, in the next section, is usually what you
   want.
4. Read **What the file holds**: for each kind of record, how many are in the
   file, how many are new, already here, need a choice, or are left out, and
   below it how many transactions will go to **Staged**. **Show all N
   records** lists every record and what will happen to it.
5. Answer every record that needs a choice. One already here under the same
   name offers **Use the one here**, **Leave it out**, or **Bring it in as**
   with a new name; one the file only names, such as the account on the far
   side of a transfer, offers **Use another here**, **Create it**, or **Leave
   for review**. Only the answers that work for that record are offered, and
   **Still to decide** lists whatever is left, each linked to its question.
6. On the free plan, if the file brings more accounts in use than you have room
   for, tick at least as many as it says under **Accounts to arrive archived**.
   Nothing is ticked for you.
7. If this copy has regional defaults of its own — set in Settings, or taken
   from your browser when it was first opened — and the file's differ, choose
   under **Regional defaults and appearance**: the file's, or this copy's.
8. Press **Add to this ledger**. A file in parts says which part it is on, with
   a bar counting the rows as they are staged.
9. Press **Review N staged rows** (one for each part, for a file in parts) to
   look over the transactions in **Staged** and commit them, as with any
   import. **Open Accounts** shows what arrived.

Accounts, categories, templates, recurring transactions and budgets that were
new are in the ledger as soon as the add finishes; only the transactions wait
for review. A transfer in two accounts' files lands once, and adding a file
again adds nothing it already brought. Deleted transactions are not brought,
and an account that was archived arrives archived. The times an account was
reconciled are not brought either, because its transactions are still waiting
for you: move the file instead to keep them. An account you chose to arrive
archived keeps its transactions in **Staged** until you restore it from
**Accounts** into a free place.

If an add is refused partway, nothing from that part was written, and the
parts before it are in; if the connection drops instead, the page says it
cannot tell whether the part finished. Either way the same button becomes
**Try part 2 of 3 again** (**Try again** for a file of one part), which sends
that part again with the same answers, and a part that did finish is not added
twice. **Check file again**, or choosing the same file again, reads the
ledger afresh and keeps what you decided: what earlier parts brought in is
recognized and skipped.

To bring the transactions straight into the books instead, deleted ones and
the days accounts were archived included, move the file into a ledger that has
nothing else in it yet: the next section.

## Move your ledger to our cloud app, or to a copy you run yourself

Moving works the same in both directions, because both run the same software:
you export a Simple Balance file from the copy you are leaving and move it into
a new, empty ledger on the other. Every transaction goes straight into the
books, so there is nothing to review afterwards, and every account's balance is
checked against the file before the move is finished.

1. **Get the side you are moving to ready, and leave it empty.** For our cloud
   app, sign up. For a copy you run yourself, set it up and sign in; it needs
   this release or a later one, and so does a copy you are moving away from.
   Do not enter a transaction or import a CSV there first: a move is offered
   only while everything in the ledger came from a Simple Balance file.
2. **Export the ledger you are leaving.** Open **Import/Export** there,
   choose **Everything** under **What to export**, and press **Export file**
   (see [Take your ledger with you](#take-your-ledger-with-you)). Leave
   **Include deleted transactions** ticked if you want them to come too.
3. **On the new side**, open **Import/Export** and choose the file under
   **Import a Simple Balance file**.
4. Under **How should this file come in?**, choose **Move it into this
   ledger**. Nothing is chosen for you, and the button stays disabled until
   you choose.
5. Read what the move will do: how many transactions go straight into the
   books, how many deleted ones come with them, which balances are checked
   against the file, and, if any, how many refunds count as income here rather
   than as money back because a category's kind was widened after them.
6. Answer anything under **Still to decide**. A move offers fewer answers than
   an add: an account or a category the file's transactions are filed under
   has to come in, so **Leave it out** is not offered for it.
7. On our cloud app's free plan, which keeps three accounts in use, a ledger
   with more than three accounts you still use needs either Premium, from
   **Settings > Plan and billing** before you move, or some of them ticked
   under **Accounts to arrive archived**. An archived account holds its
   transactions and uses no place, and restoring it later posts its balance
   back. Accounts that were already archived come over archived and need no
   place.
8. If the new side has regional defaults of its own — your browser sets them
   the first time you sign in — choose the file's or this copy's under
   **Regional defaults and appearance**.
9. Press **Move into this ledger**. A large file goes in parts, with
   **Part 2 of 3** above a bar counting the transactions written.
10. When it finishes, the page says how many transactions went into the books
    and that every balance came out as the file says. **Open Accounts** shows
    them. Rows that were waiting in Staged on the old side are waiting in
    **Staged** again, behind **Review N staged rows**.

**If it stops.** Nothing from the part that stopped was written, and the parts
before it are in. If an account's balance did not come out, the page lists
each one with both figures, and trying again would meet the same figures, so
**Try again** is disabled: the account on this side probably holds
transactions that are not in the file. Rename it under **Accounts** and press
**Check file again**, so the file's comes in as a new account, or add the
file instead. If anything else stopped it, **Try part 2 of 3 again** (**Try
again** for a file in one part) sends that part again, and a part that did
finish is not moved twice.

**What does not move.** Your sign-in, your password, the agents you connected
and your plan stay with the copy that holds them, so connect your agents to the
new side again. The ledger you left is not touched: delete it there, under
**Settings**, once you are happy with the new one.

A move is a one-time trip rather than a way to keep two copies in step. Once
you use the new side, it takes no second move; to bring later transactions
across, export them from the old side with a date range and add them instead.

## Save time with templates

For transactions you type often but irregularly, like the vet, the barber, or
a transit card reload:

1. Open the ⋯ menu on any transaction and choose **Save as template**, or make
   one from scratch on **Templates**.
2. A template stores whatever fields you give it and leaves the rest blank. A
   blank amount means "ask me each time".
3. Next time, pick the template in the transaction form: it fills the form in
   and gets out of the way.

A template can also carry an email **reminder**, once on a date or repeating,
for the things nothing can enter for you but something can nag you about.
Reminders need the deployment to have a mail server; without one the setting
is kept and nothing is sent.

## Set up recurring transactions

For money that moves on a schedule, like rent, salary, and subscriptions:

1. Open **Recurring** and press **New recurring transaction**, or choose **Save as
   recurring transaction** from any row's ⋯ menu to start from a real example.
2. Set the schedule: daily, weekly, monthly or yearly, every N of those, on a
   day of the month or a relative day such as the last Friday. Choose what
   happens when the date lands on a weekend or a too-short month.
3. Leave the amount blank if it varies. The electric bill recurs; its
   amount does not.

On each due date the recurrence **proposes** a row in Staged. It never posts
to your books by itself: you check the proposal and commit it like anything
else. If the number waiting grows, the Recurring page's count links straight
to those rows; if the schedule stops running, the page says the recurrence is
past due rather than letting rent go quietly missing.

## Budgeting, from nothing

A budget here is a comparison, not a constraint: you say what a category
should cost per month (or week, quarter, year), and the **Budgets** page holds
that against what you actually spent. Nothing about a budget ever touches your
books. Deleting one changes no balance and no report.

If you have never budgeted before, do it in this order and stop wherever it
stops being useful. Each step works on its own.

### Step 1: put a number on one category

1. Spend normally for a month or two first, so the reports can tell you what
   things actually cost. Guessed budgets get abandoned; measured ones stick.
2. Open **Budgets**. Under **Set a budget**, pick a category (Groceries is the
   classic), type a monthly amount, set when it starts, and press **Set
   budget**. Once you have a budget, the month you are in comes first on this
   page and the form is below it: press **New budget** to go to it.
3. Read the row it produces: **Budget** is the limit, **Spent** is the signed
   truth from your entries (refunds lower it), **Remaining** is the
   difference, and **So far** marks a month still running. A month you are
   halfway through is not yet a month you stayed within.

A budget is a standing instruction: one line covers every month until you end
it. December is allowed to be different. Open the menu at the end of the row
and press **Set amount** to set one for that period alone. It says **Change
amount** once there is one, and **Use standing budget** in the same dialog
takes it away again.

Add categories one at a time as the numbers teach you something. A category
you budgeted and never spent on still shows, at zero. That is usually the
interesting row.

### Or start from what you already spend

With a few months in your books, press **Set up from what you spent** on
Budgets. It lists every category you spent on over your last finished months,
up to twelve, with three figures beside each other: what it averages a month,
its highest month, and how many months had any spending.

1. Check the ones you want. Nothing is chosen for you and nothing is saved
   until you press **Save budgets**, which saves all of them or none.
2. Change any amount. A month with no spending counts as zero, so a bill paid
   once a year is spread over all twelve. One large purchase raises an average
   the same way, which is what the highest month is there to show you.
3. For a category you spend on in only a few months of the year, **Save up for
   it** is offered in place of **Every month**, with the amount, the date and
   how often it comes back already filled in. If you have paid this month's
   already, saving for the next one starts next month, and the line says so.

A category that has a budget is listed underneath and left alone. If your first
month has not finished, the page says when it does.

### Step 2: make the leftovers mean something (envelopes)

Check **Carry what is left over into the next month** on a budget and it
becomes an envelope: the $50 you did not spend on groceries in March is $50
more grocery money in April, and overspending carries forward too, as a debt
the calendar does not forgive. This is the whole of "envelope budgeting".
Money you did not spend stays earmarked instead of evaporating at month end.

Once anything carries, the page says what is left to assign: what the accounts
your budget is about hold, minus what the envelopes have already claimed.
Getting that figure to zero is "zero-based budgeting", where every dollar has a
job. Two dials control whose money counts:

- On each account's form, **The budget is about the money in this account**
  decides whether it is inside the budget's perimeter. Leave your retirement
  account out; keep the credit card in (spending on a card empties an envelope
  even though no cash moved yet).
- A **Most to carry** cap keeps an envelope from hoarding without limit, in
  both directions: the fund nobody draws on, the debt nobody repays.

### Step 3: save toward a date (sinking funds)

For a known future expense, like insurance in June or a vacation in August:

1. Set a budget on the category and fill **Saving up for** with the target
   amount and the date you need it by.
2. There is no amount to type. Each month the budget works out what is still
   needed divided by the months left, adjusts as the fund fills, and stops
   asking when it is full. Carrying is turned on for you, because saving *is*
   carrying.
3. For a bill that comes back, fill in **Comes back every (months)**: 12 for
   once a year, 6 for twice. The date can then be any day it is due, the last one
   it was paid included, and the others are counted from it. When it has been paid, the fund starts on the next
   one by itself. What is left over counts toward it, and what the bill went
   over by is added to what the next one needs. Leave it blank to save up once
   and stop.

The line under the row says how far it has got, such as "$860.00 of $3,000.00.
14 months to go." When a change in the amount or a missed month leaves it
behind, the same line says how much more a month reaches it in time.

### Step 4: let the amount decide itself

Under **Amount decided by**, three alternatives to typing a number:

- **What the last few periods spent**: the budget becomes a trailing average.
  The amount you type is used only until there is history to average.
- **The last period, plus a percentage**: for planned growth or a deliberate
  taper. 10 steps it up each month; -10 squeezes it down.
- **A share of the income before it**: "groceries get 15% of what came in last
  month". The [guide](guide.md#budgets) explains why it reads last month and
  not this one.

An amount you set for a single month beats any rule, and the rule continues
from what you set.

### Step 5: when there is not enough to go around

Give your most important budgets a **Funded first** rank (lower goes first).
The report then shows how much of each budget the month's income actually
covers, filling them in your order until the money runs out. Rank savings
first and you have "pay yourself first"; budget *only* savings and rank it,
leaving everything else unbudgeted, and you have the anti-budget. Budgets you
never ranked are funded last, after every ranked one, and the column only
appears once you rank something.

### When a category runs over

Take it from somewhere you have spare. Open the menu at the end of the row and
press **Cover it from another budget**, or **Move some to another budget** on a
row that is not over. Choose the two budgets and the amount, and the dialog
says what each one becomes before you press **Move amount**. Both change for
that month alone, or neither does, and no money moves between your accounts.

You can move more than a budget has left. The dialog says how far over that
leaves it first. What you moved is listed under **Moved between budgets**,
where the arrow at the end of its row moves it back.

### When a cost changes for good

**Edit** in a budget's menu, under **Standing budgets**, asks what month to
change it from, and starts on the one you are in. The months before it stay as
they were, and so does anything they carried over. Choose **Every month it
covers, finished ones too** to change all of it, as if it had always been so.

Setting one month's amount asks the same thing the other way round: **Only
December 2026**, or **From December 2026 on**.

An amount you already set for one later month stays, and the dialog names it.

### What is still to come

In the month you are in, a row with something due before the end of it says so:
"$60.00 left, $45.00 still to come, $15.00 after that." It comes from your
recurring transactions and from entries you have dated ahead. None of it has
happened, so it is in no figure on the page. A recurring transaction with no
amount is named underneath, because nobody can say what it will come to.

### The whole year

**Whole year** on Budgets puts every month beside each other, one table for
each currency. A finished month has what it spent and what was planned, the
month you are in is marked **so far**, and the ones after it have their plan
alone. The three figures at the start of each row add up the finished months
and no others.

On a phone each budget shows those three figures, and **Show months** opens the
rest. **Download CSV** gives you the same table as a file. A weekly budget
belongs to no month, so it is left out and named at the bottom.

### Start your month on the day you are paid

If you are paid on the 25th, the money for February arrives in January, and a
month that starts on the 1st counts it in the wrong one. Open **Settings**, find
**When your month starts**, and answer **What day are you usually paid?** If it
moves, choose the earliest day it can arrive.

Before you save, the page says how long the month you are in will run and which
day the new ones start. Nothing that has already happened changes: no budget, no
transaction, and nothing a finished month carried over. Changing your mind later
works the same way.

From then on a month is called by its days, "Jan 25 – Feb 24, 2027". That goes
for Budgets and the whole year, the forecast, reports grouped by month, and
ranges such as **This month**. A quarter is three of these months, and a year is
twelve of them. If you choose a day some months do not have, such as the 31st,
those months start on their last day.

It is one day a month. It does not move for a weekend, and it cannot follow pay
that comes twice a month or every two weeks. Weeks keep to the calendar, and so
does the year summary, because a tax return does. Any two dates you type stay
the dates you typed.

### Grouping categories

On **Categories**, press **Add group**. Every category row then has a **group
picker** on it: choose the group there, or pick one on the add-category form to
file a new category as you make it. A group is budgeted one of two ways, chosen
when you make it:

- **Has a budget of its own**: one number for the whole group ("Eating out:
  $200 across restaurants, takeout, coffee"). Bucket budgeting; three such
  groups make 50/30/20. The Budgets page badges these **Own budget**.
- **Adds up its categories' budgets**: the group is whatever its member
  budgets total, badged **Adds up**. Hierarchical budgeting; the group line is
  a subtotal, never a second claim.

### What happens next (the forecast)

The **What happens next** panel projects your balance per currency, month by
month. Nothing in it has happened; it is what the balances would do if nothing
changed. **Counting** decides what it reads:

- **Recurring and typical** — the default. Dated recurrences,
  plus the average of what each category has actually spent over recent finished
  months where no recurrence already covers it, and the same for income. This is
  the only one that says anything at all before you have set up a recurrence.
  The month you are in is never part of its own average.
- **Recurring only** — schedules and nothing more. Empty until you have
  some, and honest about it.
- **Recurring and budgets** — the pessimistic reading: it adds the
  part of each budget, a category's or a group's, that nothing scheduled already
  covers, so the rent is never counted twice.

Transactions you have already entered with a later date count under all three,
and the panel says how many are in each month. One that a recurring transaction
also expects is counted once.

A recurring transaction with no amount cannot be projected, and the panel names
it rather than quietly flattering every month.

### A starter recipe

For a first real month of budgeting: import or enter last month's spending;
set plain budgets on your five biggest spending categories at roughly what
they cost; check **Carry what is left over** on the two you most want to
control; add one sinking fund for the next known bill; then come back weekly
and read **Left to assign** and the **So far** rows. Adjust the numbers, not
your honesty. The report only works if the entries are true.

## See where you stand

- **Overview**: balances, cash flow, and spending by category for any date
  range. It stops at today whatever range you pick, because money dated next
  week has not moved. Archived accounts are left out until you tick **Include
  archived accounts** under the range, which counts them and what moved
  through them and marks each one "(archived)"; the choice is kept in the
  page's address, as it is on Reports. Below those, once you have set a budget,
  **Budget** shows where the period stands —
  what it has spent against what it may spend — and under it every group and
  category you have budgeted, whether or not anything has been spent against
  them yet, each category linking to its own page. Categories with no budget are
  left out: the panel above already reports that spending. Only the period your
  range ends in is broken down; **See budgets** opens the rest. When no category
  is budgeted in the range it says so rather than disappearing.
- **Reports**: net worth, income against expenses, spending by category and by
  tag, a cash flow statement, a balance sheet, and a trial balance that totals
  zero when the books are whole. Beside them are a
  [year summary](#add-up-a-year) and an
  [account statement](#print-a-statement-of-one-account). On the categories report, one outsized category
  (rent, a tax bill) can flatten every other line in the chart: open its row's
  ⋯ menu and choose **Exclude from this view** to read the rest at their own
  scale. Pills above the report name what is left out and put it back, and
  nothing stored changes.
- **Activity**: everything you, an import or a connected agent did, newest
  first, a hundred at a time. **View history** in any transaction's ⋯ menu is
  the same for that one.

Every figure is per currency; nothing is ever added across currencies, because
there is no exchange rate here to add them with.

### Look at some of your accounts

On **Reports**, **Transactions** and **Staged**, open **All accounts** and tick
the ones you want. Every report counts only those, and split your accounts any
way you like, the parts add up to the whole. The choice stays with you from one
report to the next, and a category's name on a report opens the entries that
figure counted. **Show all accounts** in the same menu puts everything back.

Once you have tags, **All tags** beside it does the same for them. It is on the
reports about income and spending, and not on the ones about what an account
holds, because a tag is on an entry and not on a balance.

### Compare with last year

Tick **Compare with the year before** on any report. Each column gets the same
days a year earlier beside it. It is not offered for weekly columns, because
weeks start on different days from one year to the next.

### See what a figure is made of

On **Income and expenses**, **Categories** or **Tags**, open a row's ⋯ menu and
choose **Show entries**. They add up to the figure on the report. A split entry
is listed as the part of it on that row.

On **Tags**, an entry with two tags is counted under both, so the rows do not
add up to what you spent. That is why there is no total there.

### Take a report away

**Download CSV** on any report saves what is on the screen: the same rows, the
same columns, and nothing you have left out of the view. Amounts are written in
full, with no currency sign, so a spreadsheet can add them up.

### Add up a year

**Reports > Year summary** is income and spending by category between any two
dates, with what is left at the foot. Pick **Last year** for the calendar year,
or set the two dates for a tax year, such as 6 April to 5 April.

1. Choose the dates, and the accounts if it is not all of them.
2. Tick **List the entries behind each figure** if whoever reads it will want
   to check them.
3. Press **Print**, or **Download CSV**.

It isn't tax advice. It adds up what you filed under each category, and does not
know what is taxable or what you can deduct.

### Print a statement of one account

**Reports > Account statement** reads like one from a bank: the opening balance,
money in, money out, the closing balance, and every entry between with the
balance after it. Choose the account and the dates, then **Print**. The account's
own page has **Show statement**, which opens it on that account.

If you have corrected an entry since, the statement shows it once, as it is now.
**Show register** on the account's own page shows each correction.

### Save filters you come back to

When a report or the transactions list is showing what you want, open **Saved
filters** and choose **Save as a new filter**. It keeps everything the page is
narrowed to: the dates, the accounts, the search, the report and how its columns
are grouped. A range such as **This month** is kept as that, so next month it
shows next month.

Open one from the same menu, or bookmark the page while it is open. Change
something while one is open and the menu offers **Save changes**. Renaming one
keeps the bookmark working. Deleting one changes nothing in your ledger.

You can keep a hundred. They stay with this copy of Simple Balance: a file you
export does not carry them.

## Connect an assistant

Claude, ChatGPT, an automation tool, or anything else that speaks MCP can work
in your books, as far as you let it.

1. Open **Settings > Connected agents** and press **Copy address**.
2. Paste it where your assistant asks for an MCP server or a custom connector.
   It opens this app and asks you to sign in.
3. Choose what it may do:
   - **Read only**: it answers questions and changes nothing.
   - **Read and propose**: it can also put transactions and changes in your
     staged queue. Nothing reaches your books until you commit it. Start here.
   - **Read, propose and write**: it changes your books directly, without
     asking first.
4. Press **Allow access**.

An assistant that runs on somebody else's computers has to be able to reach the
address. One at `localhost`, or on your home network only, works with programs
on that machine or network and not with an assistant on the web.

It stays signed in until ninety days go by without it being used. To let it do
more or less, have it sign in again: the screen starts where you left it, and
what you choose is all it can do from then on.

Select its name in **Connected agents** for a page of its own: what it is
waiting for you to decide, everything it did, and **Revoke access**. The page is
still there after you revoke it.

### Enter a receipt from a photo

You need an assistant that can read pictures, connected as above. **Read and
propose** is enough.

1. Take a photo of the whole receipt, or have one ready.
2. Give it to the assistant and say how you paid, because a receipt rarely says
   which of your accounts that was: *Add this receipt to Simple Balance. I paid
   with my Travel Card.*
3. To file parts of it under different categories, say so: *Split it: the
   coffees in one category and the food in another.*
4. Open **Staged**, check the row against the receipt, and commit it.

Check these before you commit:

- **The currency.** An entry is in its account's currency. A receipt in another
  one does not say what your bank charged, so the row should be waiting for an
  amount. Take it from your statement.
- **The date**, on an old receipt or a faded one.
- **A tip** you wrote in after it was printed.

Commit the receipt before you import the bank's file. The bank's line for the
same purchase is then marked **Possible duplicate**, whatever the bank calls the
shop, when the amount is the same and the dates are within three days. Delete
that line and keep yours, which knows what you bought.

*Tried in December 2026 with Claude and photographs of two receipts. One was in
Swiss francs and paid from a dollar account.*

### Add transactions from n8n

[n8n](https://n8n.io) runs a list of steps when something happens. Any of them
can put a transaction in your queue. This one makes a page to fill in on your
phone when you spend something.

**Connect it once.**

1. Make a workflow that starts with **Trigger manually**, and add an **MCP
   Client** step after it.
2. Paste the address from **Copy address** into **MCP Endpoint URL**, and set
   **Authentication** to **MCP OAuth2**.
3. Press **Connect to**. Paste the same address into **Server URL**, leave
   **Register Client Automatically** on, and press **Connect**.
4. Leave **Read and propose** chosen and press **Allow access**.
5. Under **Tool** choose `list_accounts` and press **Execute step**. Copy the
   `id` of the account you spend from.

**Make the page.**

1. Make another workflow that starts with **On form submission**. Give it a
   title and two form elements, `Payee` and `Amount`.
2. Add an **MCP Client** step set up as before. The connection you made is
   already there to choose.
3. Under **Tool** choose `create_staged_transaction`.
4. Switch **draft** to **Expression** and enter this, with the id you copied:

   ```text
   {{ { type: "withdrawal", date: $today.toISODate(), payee: $json.Payee,
   amount: $json.Amount, fromAccountId: "the id you copied" } }}
   ```

5. Switch **idempotencyKey** to **Expression** and enter
   `spent-{{ $execution.id }}`. A step that runs twice then adds one
   transaction, not two. If one run adds several, give each its own.
6. Open the workflow's ⋯ menu, choose **Settings**, and set **Timezone** to
   yours. It was New York when this was tried, and with the wrong one an evening
   purchase is dated tomorrow.
7. Press **Publish**, and open the form's **Production URL** on your phone.

Anybody who has that address can fill it in, so keep it to yourself. What they
send waits in your queue like the rest.

An amount that is not a number still arrives, marked **Needs attention**, for
you to correct. If the step fails the form does not say so: **Executions** in
n8n lists it.

If you revoke n8n and want it back, open its credential in n8n and press
**Switch account**. It comes back as a new agent, and what it did before stays
on the old one's page.

*Tried in December 2026 with n8n 3.7.6, running on the same machine.*

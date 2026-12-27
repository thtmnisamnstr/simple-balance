# The demo ledger

`demo-ledger.json` is the one synthetic ledger this repository uses. The
product kit's screenshots are taken of it, a design review or a smoke test
loads it, and anyone who wants to see the app with something in it loads it
too. **Don't write a new generator, and don't seed an account through the forms
or the API by hand.** When something needs data the file doesn't have, add it
to the file (see [Changing it](#changing-it)) so every later use gets it too.

It's a Simple Balance file (`docs/standards/ledger-file.md`), exported from this
application rather than written by hand. A move holds it to every rule it holds
any file to, and checks every account's balance after writing.

## What's in it

Alex Rivera's books: everything from January 2025 to the end of January 2027,
which is the file's last finished month, and what Alex has already written down
for the six months after it, February through July 2027.

- **Accounts:** seven, in two currencies. In USD there's everyday checking,
  savings, a credit card, a brokerage account, cash and a car loan; the
  brokerage and the loan are left out of the budget. In EUR there's a euro
  checking account. The loan has its rate and payment, so its page says when it
  ends.
- **Reconciliations:** Everyday Checking is reconciled to three statements in a
  row. An entry was changed after the second, so that one is out, and the third
  was finished with a small balance adjustment. Travel Card has one finished and
  one still open, with some of its entries ticked. Savings and Cash each had
  their balance set, and Savings' adjustment was filed later.
- **Categories:** twenty-eight, five of them income. Three groups: *Essentials*
  and *Getting around* are budgeted as the sum of their categories, and
  *Lifestyle* holds a budget of its own. *Coworking* is archived.
- **Transactions:** about 1,420, with entries on all seven accounts in every
  finished month. Each has a salary, rent, bills, weekly groceries, dining out,
  fuel, a car loan payment with its interest, savings and brokerage transfers,
  a card payment, interest, Italian lessons and other euro-account spending.
  Beyond that pattern there are:
  - a raise and a rent increase in March 2026, and a year-end bonus each
    December
  - freelance invoices in both currencies, and quarterly estimated taxes, set
    aside in savings each month and moved back when they are due
  - a trip to Italy each June, paid in euros
  - twenty-six splits, including the December paychecks. In the last twelve car
    loan payments one part is the interest and the other goes to the loan, where
    2025's are a transfer and the interest on its own. The latest payday has a
    retirement contribution taken out of it.
  - six conversions between euros and dollars
  - refunds into spending categories, and one returned overpayment out of
    an income category
  - three deleted entries
  - about three hundred and sixty-five entries made from templates
  - sixty-one entries dated ahead, about ten in each of the six months after
    the last finished one: booked trips, invoices that are due, transfers
    already arranged. None is something a recurring transaction proposes.
- **Tags:** seven, on eighty-six entries. Three trips to Italy, what goes on the
  tax return, what a health account pays back, the holidays, and what friends
  owe Alex. Two entries have two tags, two splits have one on a single part, and
  a template, two recurring transactions and four rows in Staged have one too.
- **Links:** on seven entries, to a booking, a receipt or a document. Every one is
  under `example.com`, which nobody can register.
- **Budgets:** thirty-one monthly plans across both currencies, a weekly one and
  a yearly one, with eighteen single-month amounts for holidays and travel. The
  plans use every way of working out an amount: fixed, a trailing average, a
  monthly taper, a share of income, saving up once and saving up for a bill that
  comes round again. Some carry what's left over, with and without
  a cap. Some categories have a funding order, and some plans change partway
  through.
- **Other records:**
  - sixteen templates, two of them splits and one with a reminder
  - thirty-one recurring transactions: weekly, every two and every six weeks,
    monthly, quarterly, twice a year and yearly. Some land on a weekday of the
    month (the first Tuesday, the last Friday), some move off a weekend, three
    have no amount because the figure changes, three are splits, and two send an
    email when they come up.
  - thirty-five rows waiting in Staged. Eleven are in the last finished month,
    one of them a refund into a spending category, two of them the halves of one
    card payment, and one the lender's own line for the principal in that month's
    car loan payment. Four more are in each of the six months after it, some
    with an account or a category still to choose.

`tests/demo-ledger.test.ts` fails if a screen the product kit photographs
would come out empty.

The person isn't in the file, because a file carries no users. Their details
are `DEMO_PERSON` in `rebase.mjs`: `alex@example.com` /
`correct-horse-battery-staple-9`.

## Loading it

Use a fresh database every time. Start the application against it, with mail
off and `ALLOWED_EMAILS` admitting the address. The product-kit skill's
runbook has the full command. Then run:

```sh
npx tsx scripts/demo-ledger/load.mjs --url http://localhost:3000
```

The script signs the demo person up, then moves the file into their books. The
move goes through `POST /api/v1/ledger-file:move`, the route a person moving
their own file uses. Pass `--url` the application itself, not Vite. If the
server's `APP_BASE_URL` is somewhere else, such as Vite's `:5173`, set
`APP_BASE_URL` to match so the request comes from the origin the server
expects.

The product kit's `build.mjs` does the same move itself, from the browser it
signs up in. A browser spec can call `demoLedgerMove({ today })` and post the
result the same way.

**The dates move.** The file was exported on one day and is read on another.
Every page opens on this month, so a three-month-old ledger would look empty.
To prevent that, `rebaseLedgerFile` moves every date by the same whole number
of months, so the file's last finished month becomes the current month. That
month is the one its `throughDate` is the last day of. What Alex has written
down for later moves with it and stays ahead: the month after this one, and the
five after that.

An entry of the last finished month that lands after today is dated today
instead. That's because the app doesn't count money dated in the future, so
leaving those entries ahead would make the current month come out short. Nothing
after that month is touched, and neither are schedules and budgets, so every
recurring transaction is anchored next month and none shows as past due. A
weekly one keeps its weekday. `rebase.mjs` has the reasoning.

**Reloading:**

- **Same day:** loading again replays the first load under the same
  idempotency key.
- **Later day:** loading again skips every entry that's already there (by its
  origin) and leaves those entries on their old dates. Start from a fresh
  database instead.

**On a deployment that sells plans,** the free plan keeps three accounts in
use and this ledger has seven. The move will be refused until the account has a
subscription. The product-kit skill shows how to give it one.

## Changing it

Make the change in the app, then save the result over the file:

```sh
# a fresh database, the application running against it
npx tsx scripts/demo-ledger/load.mjs --months-back 1
# … change what needs changing, in the browser or through the API …
npx tsx scripts/demo-ledger/save.mjs
git diff scripts/demo-ledger/demo-ledger.json
```

**Load with `--months-back 1`.** This puts the last finished month wholly in
the past, so no entry gets clamped to today. If you save a copy loaded at the
current month, every entry after today ends up dated today, permanently.
`save.mjs` refuses to save such a copy.

**Run the application with `RECURRENCE_SCHEDULER=false`.** A month back, some
of the recurring transactions are already due, and the scheduler would add the
rows they propose to Staged, and to the file.

**Date nothing after the 28th.** A month too short to hold a day moves it to
its last one, and moving back can't tell that it did. That goes for the day of a
statement too. Start a weekly budget in the middle of a month, because its day
moves to the nearest one of the same name.

`save.mjs` makes the diff show only what changed, and keeps the file loadable,
in three ways:

- **It moves the dates back.** It finds an entry that's in both files and
  shifts every date by however many months that entry moved. A reconciliation
  made in the copy is dated as finished two days after its statement.
- **It reads the balances at the end of the last finished month,** from a
  second export that stops there. By the time you save, some of what was dated
  ahead has come due in the copy you changed.
- **It keeps the committed order.** Records already in the file stay where they
  were. Without this, a move creates each kind of record in a single
  transaction, so the export would list them in a different order.

After an unchanged round trip, the diff is just `exportedAt`. Read the diff
before committing.

**Record the example page again.** `src/client/example-ledger.json` is the last
finished month of this file as the application reads it, and is what a new
account sees under **See example**. It's a recording, so it goes stale when the
file changes, and `tests/integration/example-ledger.integration.test.ts` fails
until it's taken again:

```sh
# the application running against a fresh database, loaded as above
npx tsx scripts/demo-ledger/record-example.mjs
```

**When to change it:**

- **A feature lands with a screen or record the file doesn't reach.** Add it
  here in the same change, rather than seeding it somewhere else.
- **A test fails over the file.** If the format or a move's rules change and
  the file no longer meets them, `tests/integration/demo-ledger.integration.test.ts`
  fails. `tests/demo-ledger.test.ts` fails when the file isn't exactly what this
  release's writer produces. In either case, load and save it again.

Whatever you add should still be shaped for a screenshot:

- Use plausible names and amounts.
- Keep both currencies populated, since the overview shows one block per
  currency.
- Keep the person's settings unset. A timezone in the file would become the
  server's "today" for them, while the product kit works its dates out in the
  machine's zone.

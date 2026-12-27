---
name: product-kit
description: Rebuild docs/product — the tiered feature list and a screenshot of every screen — which the marketing site at smpl.money reads, and sync the money guides the MCP server carries back from smpl.money/learn. Use when the app's look or capabilities change, as part of release-prep, or when asked to refresh the marketing screenshots, the feature list or the learn guides.
---

# Rebuild what the marketing site reads

`docs/product/` is this repository's public description of itself:

| File | What it is |
| --- | --- |
| `facts.json` | The plans, their labels, the free account limit and the prices. Half of it is read out of the source and half of it is declared — see below. |
| `features.json` | What the product does, tiered by how much a general reader would care. **Declared** — a judgment, not a property of a module. |
| `screenshots/` | Every screen, both themes, 1600px WebP. |
| `screenshots.json` | The manifest tying the two together. |

**`facts.json` is generated, and only half of it is checked against the
source.** `derived` — the plans, their labels and the free account limit — is
read out of `src/shared/`, and `tests/product-facts.test.ts` fails when the
committed file disagrees with those constants. `declared` — the prices and the capability list — is written
by hand in `scripts/build-product-facts.mjs`, because the prices live at Stripe
and only the ids are here. The test holds the whole file to what that script
writes, so an edit to the JSON alone fails, but whether a declared price is the
one Stripe charges is nothing it can know. `docs/guide.md`'s Plans section is
held to the same labels and limit. So **a price, plan, label or limit change is
an edit to that script and a re-run of it, in the same commit as the change
itself**:

```sh
npx tsx scripts/build-product-facts.mjs   # `node` cannot: it imports TypeScript
```

Nothing in CI runs it. The test compares rather than regenerating, so a stale
file fails instead of being quietly rewritten by the thing checking it.

The marketing site is a separate repository at
`https://github.com/thtmnisamnstr/simple-balance-web`. It **cannot run this
application**, so if the kit is not built here it is not built anywhere, and
that site falls back to describing screens nobody has looked at.

**One file comes back the other way, and §6 runs every time this skill does.**
`src/server/learn/learn-pack.json` is the site's money guides as smpl.money
publishes them, which the MCP server hands an agent. It is the one thing this
skill owns that the site writes and this repository reads, so it has no screen
or capability to wait for: a guide the site edited last week is stale here
whether or not anything in this branch changed.

## 1. The feature list

Edit `docs/product/features.json` when a capability lands, changes or goes.

**Tiers are about the reader, not the engineering.**

- **A** — the reason somebody would use this at all. If a stranger reads
  three things, these are the three. Keep it to four or five; a tier A of ten
  is not a tier, and `tests/product-kit.test.ts` caps it.
- **B** — matters once they are using it. Not why they arrive; why they stay.
- **C** — depth. Only some people need these, and those people need them a
  lot.

`rank` orders within a tier, from 1, no gaps and no ties — the marketing site
presents them in that order, so a tie makes the order arbitrary.

**Write `plain` for somebody with no accounting background.** It is the
starting point the marketing site rewrites from, and a sentence written for
whoever wrote the code gives it nothing to work with. Say what the person
gets, not what the system does: "Upload the file your bank gives you", not
"CSV ingestion with format inference".

**`why` is the half the marketing site cannot invent honestly**, because it
is a claim about who uses this and what goes wrong for them. One sentence.

## 2. The screenshots

They need this application running against a fresh database, and the block
below is the whole runbook; no guide holds a longer one. What they photograph
is the demo ledger, `scripts/demo-ledger/demo-ledger.json`: an export from
this application, committed rather than generated, because a screenshot of
random data cannot be reproduced, so two captures a month apart cannot be
compared and a layout regression hides in the noise. The build signs the demo
person up and moves the file into their books. **A screen that photographs
empty is a gap in that file** — add to it through the loop in
`scripts/demo-ledger/README.md`, never by seeding something here.

```sh
# 1. a throwaway database — not your development one, and not on 5432
docker run -d --name sb-kit-pg -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_USER=postgres -e POSTGRES_DB=sb_kit -p 55434:5432 postgres:18-alpine

# 2. this application against it
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55434/sb_kit \
APP_BASE_URL=http://localhost:5173 PORT=3000 AUTH_MODE=local ALLOWED_EMAILS='*' \
AUTH_SECRET=product-kit-secret-long-enough-for-the-config-validator-01 \
NODE_ENV=development RECURRENCE_SCHEDULER=false npx tsx src/server/index.ts &
npx vite --port 5173 --strictPort &

# 3. build it — `tsx`, because it asks `calendarDayIn` what day it is
npx tsx scripts/product-kit/build.mjs

# 4. and put the database away
docker rm -f sb-kit-pg
```

### The traps, all paid for already

- **Do not pipe the output through `head`.** SIGPIPE kills it mid-capture and
  leaves a partial set that looks complete. Redirect to a file.
- **The demo ledger's dates move on the way in.** Every page defaults to a
  this-month range, so the file's dates are moved by whole months until its
  last finished month is the current one, and an entry of that month that lands
  past today is dated today (`scripts/demo-ledger/rebase.mjs`). Early in a
  month the current one is thin for that reason, as it always was. What the
  file holds for the six months after stays ahead of today, so "This month"
  never shows it and "All time" opens on it.
- **Both currencies need budgets.** The overview renders a block per
  currency; a file with budgets in one leaves the other reporting "no budget
  set" beside a populated one, which reads as a broken feature.
  `tests/demo-ledger.test.ts` holds the file to having both.
- **The identity is fixed and visible** in the sidebar of every shot, so a
  re-run meets an account that already exists. The script signs in instead of
  failing.
- **Start from a fresh database every time.** A re-run on the same day
  replays the move under the same idempotency key and changes nothing. A re-run
  on a later day passes over every entry already there by its origin, so they
  keep the dates they were first given and the current month comes out wrong
  with nothing on screen to say so. Step 4 of the block above puts the
  database away; do it.
- **The demo ledger has seven accounts and the free plan keeps three.** This
  is the trap that costs the most time, because each wrong answer looks like a
  different problem. With `SB_BILLING_ENABLED=true` and no entitlement, the
  build stops at the move, which is refused because seven accounts are coming
  and there are three places, and writes nothing. The file has more than three
  on purpose — two currencies, since the overview renders a block per
  currency, and enough account types to fill the accounts page — so this is
  not a ledger that grew carelessly.

  Turning billing off clears it and produces something worse: the plan tab
  photographs as *"This deployment is not selling subscriptions at the
  moment"*, which is exactly the picture §4 says not to publish.

  So give the kit's account a subscription before capturing: run the build
  once to sign up, let the move be refused, insert the row, and run it again. `price_id` has to be
  the id in `STRIPE_PRICE_YEARLY_ID`, or the tab cannot tell which interval the
  row is for and shows the plan as one it no longer sells:

  ```sh
  docker exec sb-kit-pg psql -U postgres -d sb_kit -c "insert into billing_subscription (user_id, stripe_subscription_id, status, price_id, current_period_end, synced_at) select id, 'sub_kit', 'active', '<STRIPE_PRICE_YEARLY_ID>', now() + interval '1 year', now() from auth_user;"
  ```

  **Not a `billing_override`, and the reason is the picture.** A grant is the
  other way to lift the cap and it was how this was first done, but an in-force
  grant makes the plan tab refuse to sell — both plan buttons disabled, reading
  *"Your plan was set by whoever runs this server"* — so the one screen that
  exists to say what the product costs photographs as the screen that will not
  sell it. It also carried *"An operator granted you Premium with no end
  date"*, a mechanism a general reader has no context for. A subscription row
  gives the ordinary paid state instead: the plan named, a real renewal date,
  the annual button reading as the plan already held and the monthly one live.
  Nothing reaches Stripe — `resolveEntitlement` reads this table, and the row
  is the same shape `tests/integration/billing-stripe.integration.test.ts`
  writes with its own `subscribe()` helper.

- **Mail settings leak in if you load the whole `.env`.** Reaching for
  `node --env-file=.env` to get the five `STRIPE_*` values also brings
  `SMTP_HOST` and its four companions, which turns email verification on — and
  the build then hangs for thirty seconds waiting for a navigation that never
  renders, because the new account is stuck at an unconfirmed address. Pass
  `SMTP_HOST=` and the rest empty alongside it.

- **One clock, or the current month comes out short.** The demo ledger's
  rebased dates and the browser's "today" have to be the same day. They were not: the dates
  were computed in UTC and the browser used the machine's zone, so a capture
  run in the evening in California dated the month's last entries into
  tomorrow — and this application correctly declines to count money that has
  not moved, so the dashboard, the budgets and the reports were all quietly
  a hundred and seventy dollars light with nothing on screen to say so — two
  entries, and no sign of them anywhere. The script now asks
  `calendarDayIn` for the day it rebases to and hands the browser the same
  zone. The file carries no settings for the same reason: a timezone in it
  would be the server's "today" for the demo person. If `capturedAt` in
  `screenshots.json` disagrees with the "As of" date in the pictures, this is
  what has come apart again.

## 3. Check the output, do not assume it

The suite holds the shape. It cannot see whether a picture is any good.

```sh
npx vitest run tests/product-kit.test.ts
```

Then **open several of them**, in both themes. `docs/standards/web.md` is what
they are being judged against, and nothing in this suite can see any of it. A screen that rendered an
error, an empty state, or a loading skeleton is a screen the marketing site
will publish. The file size will not tell you.

## 4. When a screen is added or removed

The script photographs whatever the main navigation contains, so a new screen
appears without being listed. What does *not* update itself is
`features.json` — a new screen with no feature pointing at it is a picture
nobody will use, and a feature pointing at a screen that has gone fails the
build. The test catches the second; the first is worth a thought.

**Seven screens are photographed that the navigation does not reach**, and the
script names them. The example month is offered on an empty Overview, which the
demo ledger never shows. The year summary and the account statement are pages
behind Reports, and are the two somebody hands to somebody else. The year of
budgets is behind Budgets. The loan's page and a reconciliation half done each
belong to one account, so the script looks the account up: the demo ledger has
one loan, and leaves its travel card's last statement unfinished for this.

The plan tab is reached from Settings, so the route walk misses it, and for a
long time the kit carried no picture of the only screen that says what the paid
plan costs.
It is photographed now, but only where the deployment being photographed
answers `billingAvailable` — so to get that picture, run the app with the five
`STRIPE_*` settings and `SB_BILLING_ENABLED=true` before running this script.
Without them the run says so, captures the other screens, and leaves the plan
tab's last pictures and their two manifest entries alone, because a picture of a
tab reading "this deployment is not selling subscriptions at the moment"
advertises the opposite of what it is for. Look at them: they are still right
only while that tab has not changed.

## 5. Finish

The kit is committed, and `AGENTS.md` records it as this repository's public
description of itself. The marketing site reads it from `main` once `main`
carries it, and until then from the branch of the open release pull request;
the site works out which of the two itself. So **a kit pushed anywhere else
does not reach that site** until it lands on one of them — say where it went
when handing over, because the obvious assumption is that pushing is enough.

Then §6, which runs every time, then `npm run verify`, and `release-prep` if
this is part of one.

## 6. The other direction: the money guides

`src/server/learn/learn-pack.json` is the guides smpl.money publishes at
`/learn`, each as the plain-Markdown copy the site serves beside its page, in
the order `/llms.txt` lists them. `list_learn_articles` and `get_learn_article`
serve it, from memory, so a deployment with no internet has it too. **The site
owns the words; this repository owns `src/server/learn/in-simple-balance.ts`**,
which maps each guide's "How to do it in Simple Balance" steps to the tools that
do them. `AGENTS.md`'s `docs/product/` bullet is the contract between the two
repositories, and this is the half of it that runs this way.

Run it every time, including on a branch where no screen and no capability
changed. It takes seconds and needs neither the database nor a browser:

```sh
node scripts/sync-learn.mjs --check     # 0 in sync, 1 drifted, 2 could not tell
```

- **0** — nothing to do. Say so in the readiness report.
- **1** — the report lists what moved. Rewrite the pack from the published site,
  then run the three suites that hold it:

  ```sh
  node scripts/sync-learn.mjs --write
  npx vitest run tests/learn-pack.test.ts tests/learn-sync.test.ts tests/mcp-learn.test.ts
  ```

  What the report says decides what else to edit, **in the same commit as the
  pack**:

  | The report says | Edit |
  | --- | --- |
  | `Changed: … wording only` | Nothing. The pack is the whole change. |
  | `Changed: … its steps changed` | `in-simple-balance.ts`: the guide's steps, in the site's order and words, each with its tools and a `how`. `tests/learn-pack.test.ts` names the guide until they agree. |
  | `Added:` | The same, for every step the new guide has, and a decision about whether `list_learn_articles`' description should name its topic. That description is what a client's tool search matches "how do I…?" against. Changing it moves `docs/standards/mcp.md`'s pinned figures, so re-pin them from `tests/mcp-measurements.test.ts` in the same commit. |
  | `Removed:` | Its entry in `in-simple-balance.ts`. |
  | `Reordered:` | Nothing. The order is the site's. |
  | `Restamp:` | Nothing but the `--write`. The bytes already match; the pack came from a local build and `source.from` says so until it is written from the site. |

- **2** — conclude nothing, and never `--write` over the pack on a 2. The note
  names what failed: the site unreachable, `/llms.txt` listing no guides (which
  is also what a site that has not deployed them yet looks like), or a copy
  whose header is not the shape the sync reads. The first two are the site's
  state, and the third is a change to `src/lib/markdown.ts` there that
  `scripts/lib/learn-sync.mjs` has to learn, with a case in
  `tests/learn-sync.test.ts`.

**When the site and the pack disagree, the site is right about its words and
this repository is right about its product.** The pack is never edited by
hand: each copy carries the hash of its bytes, and `tests/learn-pack.test.ts`
fails an edit. So a guide that is wrong about this application — a page it
names by an old label, a step that no longer works that way — is fixed on the
site, by its `sync-from-app` skill, and reaches this repository at the next
`--write` after the site deploys. Until then, name it in the readiness report.
What this repository can fix itself is `in-simple-balance.ts`: where a guide's
browser wording would mislead an agent, the `how` beside that step says what
the tool takes instead.

**A release's pack comes from the published site.** One written from a local
build is a preview, and it says so in `source.from`:

```sh
node scripts/sync-learn.mjs --write --from ../simple-balance-web/out
```

That is for a branch that has to ship tools before the site deploys its guides,
and the guides' links lead nowhere until it does. `--check` against the site
then reports `Restamp:` until the pack is written again from smpl.money.
`node scripts/sync-learn.mjs --published` asks the release question offline —
exit 0 for a pack written from the site, 1 for a preview — and the release
workflow runs it before it publishes an image, so a preview can merge but
cannot be cut. Run it before tagging rather than finding out after.

**A sync never moves `docs/standards/mcp.md`'s payload figures.** Neither tool
publishes anything a guide decides — the slug is a string, not an enum of the
guides there are — so if `tests/mcp-measurements.test.ts` fails after a sync,
something other than the guides changed. The one exception is the table row
above: an edited `list_learn_articles` description.

One line for the readiness report, whichever is true:

- `learn pack: in sync with smpl.money (llms.txt <first 8 of llmsSha256>, synced <syncedAt>)`
- `learn pack: from a local site build <source.from> — guides not yet published`
- `learn pack: could not check — <the note>`

The second whenever `--published` exits 1, **even when `--check` exits 2**: a
site that has not deployed its guides answers `/llms.txt` with a 404, and
"could not check" would hide that the pack is a preview whose every guide
address leads nowhere.

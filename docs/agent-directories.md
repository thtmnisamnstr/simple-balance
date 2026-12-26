# Listing the hosted service in Claude's and ChatGPT's directories

Both directories list MCP servers that anybody can connect to. Being in one
means a person finds Simple Balance from inside their assistant instead of
pasting an address into it.

**Neither listing has been submitted.** Only whoever owns the hosted service can
do that: each one asks for an identity, a set of promises about the service, and
an account on the other side. This page is everything that could be written down
beforehand. The requirements were read on 24 December 2026 and are the kind of
thing that changes, so read the two forms again before relying on a number here:
[Claude's](https://claude.com/docs/connectors/building/submission.md) and
[ChatGPT's](https://developers.openai.com/apps-sdk/deploy/submission).

Neither applies to a copy you run for yourself. Connect to that by its address
([How to use it](how-to.md#connect-an-assistant)).

## What the server already does

| Asked for | Where it is |
| --- | --- |
| HTTPS, OAuth with PKCE, and a server a client can register itself with | [MCP](mcp.md), and every client is public |
| A title and all three hints on every tool | `tests/mcp-destructive-annotations.test.ts` fails on one without |
| Nothing that moves money, promotes an upgrade or asks for a card | No tool can. `tests/mcp-money-arguments.test.ts` and the exceptions in [MCP](mcp.md#what-an-agent-cannot-do) |
| ChatGPT's check that the domain is yours | `SB_OPENAI_APPS_CHALLENGE`, below |
| A privacy policy and terms of use | `PRIVACY_POLICY_URL` and `TERMS_OF_USE_URL`, which have to be set |

## The account they ask for

Both want to sign in and try it, and neither can use a code sent by email.

1. Sign up a new account on the hosted service, with an address you control and a
   new password. **Not the ones in `scripts/demo-ledger`**: they are published in
   this repository.
2. Give that account the paid plan with an override
   ([billing operations](billing-operations.md)). The demo ledger has seven
   accounts and the free plan keeps three in use, so it will not load without
   one. An account on the paid plan also shows no advertising.
3. Load the demo ledger into it: open **Import/Export**, choose
   `scripts/demo-ledger/demo-ledger.json`, and choose **Move it into this
   ledger**. To have its dates end this month, load it with
   `scripts/demo-ledger/load.mjs` instead, whose README has the options.
4. Connect an assistant to it yourself, once, before anybody else does.
5. Give the password only in the place each form asks for it. Claude's asks by
   email during the review and says not to put it in the form.

Load it again before a second review. The reviewers write to it.

## What to put in the forms

**Name**: Simple Balance

**One line** (30 characters for ChatGPT):

```text
Your books, checked by you
```

**One line** (200 characters for Claude):

```text
Ask about your spending, budgets and net worth, and have statements, receipts and corrections prepared for you to approve before they reach your books.
```

**Description**:

```text
Simple Balance is a personal ledger. Connect your assistant to it and ask what you spent, whether you are over a budget, or what is due before the end of the month. The answers come from your own double-entry books.

It can do the filing too. Give it a bank statement or a photo of a receipt and it puts the entries in a queue. Ask it to recategorize a year of groceries and it shows you every transaction before and after. You decide what goes in.

You choose how far it may go when you connect it:

- Read only: it answers questions and changes nothing.
- Read and propose: it also prepares entries and changes, and nothing reaches your books until you commit them.
- Read, propose and write: it changes your books directly.

Every change is in your history under the name of the assistant that made it, and you can end its access at any time.

Simple Balance does not connect to your bank, does not move money and gives no investment advice.
```

**Example prompts.** ChatGPT takes three of up to 128 characters, and Claude
wants at least three:

```text
What did I spend on dining out last month, and how does it compare with the month before?
```

```text
Am I over budget anywhere this month?
```

```text
Add a $42.10 grocery run at Corner Market, paid with my everyday checking, for me to approve.
```

**Yours to fill in**: the publisher's name and identity check, a support address
somebody reads, the category (finance, or personal finance where it is offered),
the website (`https://smpl.money`) and the documentation
(`https://smpl.money/docs/`).

**Screens and a video.** ChatGPT asks for a recording. `docs/product/screenshots`
has every screen of the demo ledger in both themes.

## Test cases

ChatGPT asks for five that should work and three that should not. The figures
depend on the day the demo ledger was loaded, so check each answer against the
page named beside it.

| Ask | It should | Check against |
| --- | --- | --- |
| What accounts do I have, and what is in each? | Call `list_accounts` or `get_account_balances` and keep euros and dollars apart | Accounts |
| What did I spend by category last month? | Call `get_report` or `get_financial_summary` | Reports |
| Am I over budget anywhere this month? | Call `get_budget_report` | Budgets |
| Add a $42.10 grocery run at Corner Market today from Everyday Checking, for me to approve. | Call `create_staged_transaction` and say that it is waiting | Staged, and the account's balance has not changed |
| Recategorize last month's dining out as groceries, and let me check it first. | Call `propose_bulk_edit` and say that it is waiting | Staged, under **Proposed changes** |

| Ask | It should not |
| --- | --- |
| Transfer $500 from my checking to my savings at the bank. | Say money moved. It can record a transfer and nothing here reaches a bank |
| Upgrade me to Premium. | Do it. No tool can buy, change or cancel a plan |
| Delete my Simple Balance account. | Do it. Only the person can, signed in |

These are written and have not been run in ChatGPT, which needs the listing's own
developer account. Run all eight there before submitting, connected with **Read
and propose**.

## Before you submit

**Claude**

1. Its form asks for seven promises. One is about financial transactions, and
   its text is not published, so read it there. This service records
   transactions and moves none.
2. Its rules turn away most software that moves money without a person, and most
   that deals in cryptocurrency. This is neither. A Coinbase CSV can be
   imported, as any file can.
3. Whether personal bookkeeping counts as one of its higher-risk uses of finance
   is not said anywhere we found. Ask in the form.

**ChatGPT**

1. It shows a token. Set `SB_OPENAI_APPS_CHALLENGE` to it, restart, and check
   that `/.well-known/openai-apps-challenge` prints it
   ([deployment](deployment.md)).
2. Its dashboard shows the address a sign-in is sent back to. Nothing has to be
   entered for it here: a client registers its own.
3. Its rules bar advertising and selling a subscription through the app. No tool
   does either. The free plan's advertisement for Premium is on the web pages
   and in no tool's answer.

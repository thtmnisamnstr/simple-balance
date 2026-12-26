// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../src/client/api.js";
import { ActiveAccountChooser } from "../src/client/pages/AccountsPage.js";
import { MAX_FREE_ACCOUNTS } from "../src/shared/domain.js";
import { ruleFor, stylesheet } from "./support/css.js";
import "./support/dialog.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/**
 * The panel somebody picks their three accounts in.
 *
 * It had no test, and that is how it shipped unable to do the one thing it is
 * for: the save button's "nothing changed" check compared the *size* of the
 * selection against the size of what was already in use, and during the first
 * choice those are always both the limit — so every full choice was refused
 * with "Nothing to save yet." Three green tiers did not see it, because
 * nothing rendered this component.
 */
const account = (id: string, over: Partial<Account> = {}): Account => ({
  id,
  name: `Account ${id}`,
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  archivedAt: null,
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
  active: true,
  frozen: false,
  ...over,
});

/** Five accounts on a three-account plan, nobody having chosen yet. */
const firstChoice = [
  account("a"),
  account("b"),
  account("c"),
  account("d", { frozen: true }),
  account("e", { frozen: true }),
];

function mount(accounts: readonly Account[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ActiveAccountChooser accounts={accounts} limit={MAX_FREE_ACCOUNTS} />
    </QueryClientProvider>,
  );
}

const saveButton = () =>
  screen.getByRole("button", { name: /save which accounts|bring these back/i });
const boxFor = (name: string) => screen.getByLabelText(new RegExp(name)) as HTMLInputElement;

/** Every save the panel sends, answered the way the server answers one. */
function recordSaves() {
  const saves: { method: string | undefined; path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      saves.push({
        method: init?.method,
        path: url.pathname,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json([]);
    }),
  );
  return saves;
}

describe("choosing which accounts stay usable", () => {
  it("saves the three it started on, untouched, as the one-time choice", async () => {
    // After a downgrade every live account is still marked active, so the
    // three the ordering keeps are a change to what is stored, and
    // `activeAccountChange` accepts them. The panel compared against the three
    // it had derived instead, called them "Nothing to save yet.", and left the
    // choice for an agent to close.
    const saves = recordSaves();
    mount(firstChoice);
    expect(saveButton(), "the default is a choice, and the panel is for making it").toBeEnabled();
    fireEvent.click(saveButton());
    fireEvent.click(screen.getByRole("button", { name: "Keep these accounts" }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0]).toEqual({
      method: "PUT",
      path: "/api/v1/accounts/active",
      body: { accountIds: ["a", "b", "c"] },
    });
  });

  it("saves a first choice that swaps one account for another", () => {
    mount(firstChoice);

    // The choice this panel exists to take: drop one of the three the ordering
    // picked, take one it did not. Same size, different set.
    fireEvent.click(boxFor("Account c"));
    fireEvent.click(boxFor("Account d"));

    expect(saveButton(), "a same-size swap is a change and must be savable").toBeEnabled();
  });

  it("still offers the save when a first choice is put back the way it started", () => {
    // Where it started is not what is stored: five accounts are marked active
    // and the plan keeps three, so the question is still open.
    mount(firstChoice);
    fireEvent.click(boxFor("Account c"));
    expect(saveButton(), "two within a limit of three is a choice too").toBeEnabled();
    fireEvent.click(boxFor("Account c"));
    expect(saveButton(), "back to the default is still the choice to make").toBeEnabled();
  });

  it("has nothing to save once the choice is made and nothing has changed", () => {
    // `d` and `e` are marked inactive, so the stored choice is a, b and c —
    // exactly what the panel starts on — and sending it would change nothing.
    mount([
      account("a"),
      account("b"),
      account("c"),
      account("d", { frozen: true, active: false }),
      account("e", { frozen: true, active: false }),
    ]);
    expect(saveButton()).toBeDisabled();
    expect(saveButton()).toHaveAccessibleDescription("Nothing to save yet.");
  });

  it("refuses more than the plan keeps, and says why", () => {
    mount(firstChoice);
    fireEvent.click(boxFor("Account d"));
    expect(saveButton()).toBeDisabled();
  });

  /**
   * `common.md` §Prose: the limit is a value in a sentence here, so it reads
   * in words, as the grace period beside it on the plan tab always has. "All
   * 3 places are in use" below is a figure beside a figure and stays a digit.
   */
  it("states the limit in words where it is a sentence", () => {
    mount(firstChoice);
    expect(MAX_FREE_ACCOUNTS).toBe(3);
    expect(screen.getByText(/Your plan keeps three accounts usable at a time/)).toBeInTheDocument();
  });

  it("fixes the accounts in use once the choice has been made", () => {
    // `d` is frozen and marked inactive, so somebody has chosen: the accounts
    // in use can no longer be given up, and only a free place takes another.
    const chosen = [
      account("a"),
      account("b"),
      account("c"),
      account("d", { frozen: true, active: false }),
    ];
    mount(chosen);
    expect(boxFor("Account a"), "an account in use cannot be traded away").toBeDisabled();
    expect(boxFor("Account d"), "and there is no place for the frozen one").toBeDisabled();
    expect(screen.getByText(/All 3 places are in use/)).toBeInTheDocument();
  });

  it("offers the frozen account a place that has opened up", () => {
    // One of the three was archived, which frees the place it held.
    const freed = [
      account("a", { archivedAt: "2026-02-01" }),
      account("b"),
      account("c"),
      account("d", { frozen: true, active: false }),
      account("e", { frozen: true, active: false }),
    ];
    mount(freed);
    expect(boxFor("Account d")).toBeEnabled();
    fireEvent.click(boxFor("Account d"));
    expect(saveButton()).toBeEnabled();
    // And only one place opened up, so the second frozen account cannot follow.
    expect(boxFor("Account e")).toBeDisabled();
  });

  it("asks again when a paid spell left an account nobody chose about", () => {
    // Chose a, b and c; subscribed; opened `f` while there was no limit;
    // canceled. `f` arrives marked active and frozen, and the panel has to
    // put the question rather than tell somebody their answer is final — the
    // old predicate looked only at whether any frozen account was inactive,
    // which d and e satisfy, so it read this as settled.
    const secondDowngrade = [
      account("a"),
      account("b"),
      account("c"),
      account("d", { frozen: true, active: false }),
      account("f", { frozen: true }),
    ];
    mount(secondDowngrade);
    expect(screen.getByText("Choose which accounts stay usable")).toBeInTheDocument();
    expect(boxFor("Account a"), "nothing is fixed while the question is open").toBeEnabled();
    fireEvent.click(boxFor("Account c"));
    fireEvent.click(boxFor("Account f"));
    expect(saveButton()).toBeEnabled();
  });

  /**
   * The panel says this is picked once, and one press sent whatever was ticked,
   * none at all included.
   */
  it("asks first, naming what stays and counting what freezes", async () => {
    const saves = recordSaves();
    mount(firstChoice);
    fireEvent.click(saveButton());

    const dialog = screen.getByRole("dialog", { name: "Keep these accounts in use?" });
    expect(dialog).toHaveTextContent(
      "Account a, Account b and Account c stay in use, and 2 accounts freeze.",
    );
    expect(dialog).toHaveTextContent(/You pick once/);
    expect(dialog, "every place is filled").not.toHaveTextContent(/left free/);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(saves, "nothing is sent until it is answered").toHaveLength(0);
  });

  it("says so when fewer are ticked than the plan keeps", () => {
    mount(firstChoice);
    fireEvent.click(boxFor("Account b"));
    fireEvent.click(boxFor("Account c"));
    fireEvent.click(saveButton());
    const one = screen.getByRole("dialog", { name: "Keep these accounts in use?" });
    expect(one).toHaveTextContent("Account a stays in use, and 4 accounts freeze.");
    expect(one).toHaveTextContent(
      "Your plan keeps three, so two places are left free, and a frozen account can take one later.",
    );
    fireEvent.click(within(one).getByRole("button", { name: "Cancel" }));

    fireEvent.click(boxFor("Account a"));
    fireEvent.click(saveButton());
    const none = screen.getByRole("dialog", { name: "Freeze every account?" });
    expect(none).toHaveTextContent("No account stays in use, and all 5 freeze.");
    expect(within(none).getByRole("button", { name: "Freeze every account" })).toBeInTheDocument();
  });

  it("says what each one is and holds, because the names are little to pick by", () => {
    mount([
      account("a", {
        type: "credit_card",
        currency: "EUR",
        balance: "-40",
        balancePresentation: { label: "Balance owed", amount: "40" },
      }),
      ...firstChoice.slice(1),
    ]);
    expect(boxFor("Account a").closest("label")).toHaveTextContent(
      "Credit card · EUR · Balance owed €40.00",
    );
  });

  it("counts what is ticked as ticked, and not as in use", () => {
    // One place free: ticking an account into it said that every place was in
    // use, and one tick too many read "4 of 3 in use".
    mount([
      account("b"),
      account("c"),
      account("d", { frozen: true, active: false }),
      account("e", { frozen: true, active: false }),
    ]);
    fireEvent.click(boxFor("Account d"));
    expect(screen.getByText("3 selected; your plan keeps 3")).toBeInTheDocument();
    expect(screen.queryByText(/places are in use/)).toBeNull();
    expect(screen.getByText(/What you have ticked fills every place/)).toBeInTheDocument();
    cleanup();

    mount(firstChoice);
    fireEvent.click(boxFor("Account d"));
    expect(screen.getByText("4 selected; your plan keeps 3")).toBeInTheDocument();
    expect(screen.queryByText(/of 3 in use/)).toBeNull();
  });

  it("renders nothing at all when no account is frozen", () => {
    const { container } = mount([account("a"), account("b")]);
    expect(container).toBeEmptyDOMElement();
  });
});

/**
 * SC 2.5.8 Target Size (Minimum), level AA, on the one list that reaches its
 * spacing branch.
 *
 * `web.md` 13.4 says in terms that the 15px checkbox is the one control in
 * this product small enough for the size branch to fail, so a list of them has
 * to pass on spacing instead: a 24px circle centered on each box may not reach
 * another target. This list had no rule at all — the class appeared once in
 * the repository, at the `<ul>` that renders it, and the reset strips a list's
 * margin and padding — so Chromium stacked the boxes 18px apart at desktop
 * width and 20px at 390px and 320px, and every circle cut through the row
 * below. It is the one control that decides which accounts a downgraded ledger
 * may still be written to.
 *
 * `tests/browser/target-size.spec.ts` is the check written for exactly this
 * and cannot see it: the browser tier's fresh account has billing off, so
 * there is no account limit and `ActiveAccountChooser` returns before any
 * markup. Which is why the arithmetic is here instead, with the pitch a
 * browser measured as its one constant.
 *
 * Both halves are asserted, because either alone is satisfied by a rule that
 * does nothing: `gap` on a block container is ignored, and a display mode with
 * no gap leaves the rows flush.
 */
const FLUSH_PITCH = 18;

describe("the chooser's checkboxes", () => {
  it("are 24px apart, or 24px across", () => {
    mount(firstChoice);
    const list = screen.getByRole("list");
    // From the rendered tree rather than written down, so renaming the class
    // moves the check with it instead of quietly emptying it.
    const selector = `.${list.className.trim().split(/\s+/).join(".")}`;
    expect(list.querySelectorAll('li input[type="checkbox"]').length).toBe(firstChoice.length);

    const css = stylesheet();
    const box = ruleFor(css, 'input[type="checkbox"]')
      .flatMap((rule) => [...rule.body.matchAll(/(?:width|height):\s*(\d+)px/g)])
      .map((found) => Number(found[1]));
    expect(box.length, "the checkbox has a size in the stylesheet").toBeGreaterThan(0);
    // The criterion's first branch. Nothing more is asked of a target this big,
    // and this check stops rather than failing a list that no longer needs it.
    if (Math.min(...box) >= 24) return;

    const [rule] = ruleFor(css, selector);
    expect(rule, `${selector} has no rule, so its rows stack flush`).toBeDefined();
    // A gap is only a gap where the box lays its children out with one.
    expect(rule!.body, `${selector} must lay its rows out for the gap to apply`).toMatch(
      /display:\s*(?:grid|flex)/,
    );
    const gap = /(?:^|;)\s*(?:row-)?gap:\s*(\d+)px/.exec(rule!.body);
    expect(gap, `${selector} sets no row gap`).not.toBeNull();
    // 18px of pitch with no gap at all, measured in Chromium against this
    // stylesheet, so the gap has to carry the rest of the way to 24.
    expect(
      FLUSH_PITCH + Number(gap![1]),
      "a 24px circle on one box reaches the box below",
    ).toBeGreaterThanOrEqual(24);
  });
});

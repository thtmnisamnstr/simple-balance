// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, PaginatedPage, StagedTransaction } from "../src/client/api.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

/**
 * The queue's click-to-edit cells, at the wire.
 *
 * The queue is where imports get repaired, and the repair used to cost a trip
 * through the full modal for a one-word change. What these hold: the editor a
 * cell opens is prefilled with the draft's own value, the write it sends is
 * the same PUT the modal sends — whole draft, expected version — and the
 * fields whose answer lives elsewhere (a split's category and amount, a
 * transfer's category) offer no editor rather than a lying one.
 */
function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

const checkingAccount: Account = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  openingDate: "2026-01-01",
  openingBalance: "0",
  version: 1,
  balance: "0",
  balancePresentation: { label: "Balance", amount: "0" },
};

const groceries: Category = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Groceries",
  kind: "expense",
  version: 1,
} as Category;

const plainRow: StagedTransaction = {
  id: "33333333-3333-4333-8333-333333333333",
  draft: {
    type: "withdrawal",
    date: "2026-07-30",
    payee: "Corner shop",
    description: null,
    fromAccountId: checkingAccount.id,
    amount: "10.00",
    notes: "keep me",
  },
  validationIssues: [],
  importBatchId: null,
  version: 4,
  status: "staged",
  createdAt: "2026-07-30T12:00:00.000Z",
} as unknown as StagedTransaction;

const splitRow: StagedTransaction = {
  ...plainRow,
  id: "44444444-4444-4444-8444-444444444444",
  draft: {
    type: "withdrawal",
    date: "2026-07-29",
    payee: "Split shop",
    description: null,
    fromAccountId: checkingAccount.id,
    amount: "30.00",
    legs: [
      { categoryId: groceries.id, amount: "20.00" },
      { categoryName: "Household", amount: "10.00" },
    ],
  },
} as unknown as StagedTransaction;

/**
 * The queue at the wire. `rows` replaces the two-row page for a case that needs
 * another, and each path in `failing` answers 500 with the server's envelope.
 */
function stubQueue({
  rows = [plainRow, splitRow],
  failing = [],
  outage,
}: { rows?: StagedTransaction[]; failing?: string[]; outage?: string } = {}) {
  const puts: { path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (failing.includes(url.pathname)) {
        return new Response(
          JSON.stringify({
            error: {
              code: "INTERNAL_ERROR",
              message: outage ?? `${url.pathname} could not be read.`,
            },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
      if (init?.method === "PUT" || url.pathname.endsWith("/commit")) {
        puts.push({ path: url.pathname, body: JSON.parse(String(init!.body)) });
        return json({});
      }
      if (
        url.pathname === "/api/v1/staged-transactions" &&
        url.searchParams.get("validity") === "duplicate"
      ) {
        return json({
          items: [],
          nextCursor: null,
          page: 1,
          pageSize: 200,
          totalCount: 0,
          cursorAvailable: false,
          totalPages: 1,
        } satisfies PaginatedPage<StagedTransaction>);
      }
      if (url.pathname === "/api/v1/staged-transactions") {
        return json({
          items: rows,
          nextCursor: null,
          page: 1,
          pageSize: 50,
          totalCount: rows.length,
          cursorAvailable: false,
          totalPages: 1,
        } satisfies PaginatedPage<StagedTransaction>);
      }
      if (url.pathname === "/api/v1/import-batches") return json({ items: [], nextCursor: null });
      if (url.pathname === "/api/v1/proposals") return json({ items: [], nextCursor: null });
      if (url.pathname === "/api/v1/accounts") return json([checkingAccount]);
      if (url.pathname === "/api/v1/categories") return json([groceries]);
      if (url.pathname === "/api/v1/payees/suggestions") return json([]);
      return new Response("Not found", { status: 404 });
    }),
  );
  return puts;
}

function renderStaging() {
  window.history.replaceState(null, "", "/staged?start=2026-07-01&end=2026-07-31");
  return render(
    <QueryClientProvider client={queryClient()}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <StagingPage />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("editing staged fields in place", () => {
  it("edits the payee where it is, sending the whole draft and the version", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(await screen.findByRole("button", { name: /edit the payee of Corner shop$/i }));
    const editor = screen.getByPlaceholderText(/merchant, employer/i);
    expect(editor).toHaveValue("Corner shop");
    fireEvent.change(editor, { target: { value: "Corner Bakery" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.path).toBe(`/api/v1/staged-transactions/${plainRow.id}`);
    // The whole draft travels, not a patch: nothing else moved, and the
    // version is the one the row was read at.
    expect(puts[0]!.body).toEqual({
      draft: { ...(plainRow.draft as object), payee: "Corner Bakery" },
      expectedVersion: 4,
    });
  });

  it("edits the date, and Escape closes without writing", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(await screen.findByRole("button", { name: /edit the date of Corner shop$/i }));
    const editor = screen.getByLabelText("Date of Corner shop");
    expect(editor).toHaveValue("2026-07-30");
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(puts).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /edit the date of Corner shop$/i }));
    const reopened = screen.getByLabelText("Date of Corner shop");
    fireEvent.change(reopened, { target: { value: "2026-07-15" } });
    fireEvent.keyDown(reopened, { key: "Enter" });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toMatchObject({
      draft: { date: "2026-07-15", payee: "Corner shop", notes: "keep me" },
      expectedVersion: 4,
    });
  });

  it("edits the amount in place", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(
      await screen.findByRole("button", { name: /edit the amount of Corner shop$/i }),
    );
    const editor = screen.getByLabelText("Amount of Corner shop (USD)");
    expect(editor).toHaveValue("10.00");
    fireEvent.change(editor, { target: { value: "12.50" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toMatchObject({ draft: { amount: "12.50" }, expectedVersion: 4 });
  });

  /**
   * `web.md` 10.1 and 8.10 rule 6. The queue has no Type column, so on a row
   * with a description the sign is the only thing saying which way the money
   * went, and the name used to be built from the bare figure: a deposit and a
   * withdrawal of the same amount were one name apart only by their payee. The
   * minus is U+2212, the one `movementSign` writes.
   */
  it("names the amount with the sign it shows", async () => {
    stubQueue();
    renderStaging();
    const trigger = await screen.findByRole("button", {
      name: "−$10.00, edit the amount of Corner shop",
    });
    expect(trigger).toHaveTextContent(/^−\$10\.00$/);
  });

  it("names a deposit's amount with its plus", async () => {
    stubQueue({
      rows: [
        {
          ...plainRow,
          draft: {
            ...(plainRow.draft as object),
            type: "deposit",
            description: "Refund for the returned kettle",
            fromAccountId: null,
            toAccountId: checkingAccount.id,
          },
        } as unknown as StagedTransaction,
      ],
    });
    renderStaging();
    const trigger = await screen.findByRole("button", { name: /edit the amount of Corner shop$/ });
    expect(trigger).toHaveAccessibleName("+$10.00, edit the amount of Corner shop");
    expect(trigger).toHaveTextContent(/^\+\$10\.00$/);
  });

  it("edits the category to an existing one by id, clearing the name", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(
      await screen.findByRole("button", { name: /edit the category of Corner shop$/i }),
    );
    const editor = screen.getByLabelText("Category of Corner shop");
    fireEvent.change(editor, { target: { value: "Groceries" } });
    // Blur, not Enter: the datalist's own pick lands on Enter, and committing
    // on the keydown raced the picked value — so blur is the commit gesture.
    fireEvent.blur(editor);
    await waitFor(() => expect(puts).toHaveLength(1));
    // The picker's contract carried through: a name that matches a live
    // category travels as its id, and the name key is settled to null so the
    // draft never holds two answers.
    expect(puts[0]!.body).toMatchObject({
      draft: { categoryId: groceries.id, categoryName: null },
      expectedVersion: 4,
    });
  });

  /**
   * The amount cell has no form around it, so nothing refused a value it could
   * not read: it was saved, the row gained a problem, and the text was gone.
   */
  it("reads an amount typed with a comma, and asks about one that reads two ways", async () => {
    const puts = stubQueue();
    renderStaging();
    const open = async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /edit the amount of Corner shop$/i }),
      );
      return screen.getByLabelText("Amount of Corner shop (USD)");
    };
    const editor = await open();
    fireEvent.change(editor, { target: { value: "8,40" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.body).toMatchObject({ draft: { amount: "8.40" } });

    const again = await open();
    fireEvent.change(again, { target: { value: "1,234" } });
    fireEvent.blur(again);
    expect(screen.getByLabelText("Amount of Corner shop (USD)")).toHaveValue("1,234");
    expect(puts).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Use 1234.00" }));
    fireEvent.blur(screen.getByLabelText("Amount of Corner shop (USD)"));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.body).toMatchObject({ draft: { amount: "1234" } });
  });

  it("keeps an amount that is not one open, and says so", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(
      await screen.findByRole("button", { name: /edit the amount of Corner shop$/i }),
    );
    const editor = screen.getByLabelText("Amount of Corner shop (USD)");
    fireEvent.change(editor, { target: { value: "abc" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    fireEvent.blur(editor);
    expect(screen.getByLabelText("Amount of Corner shop (USD)")).toHaveAccessibleDescription(
      "“abc” is not an amount. Write it like 1234.56.",
    );
    expect(puts).toEqual([]);
  });

  it("shows the amount of a row whose account it cannot find", async () => {
    stubQueue({
      rows: [
        {
          ...plainRow,
          draft: { ...(plainRow.draft as object), fromAccountId: crypto.randomUUID() },
        } as unknown as StagedTransaction,
      ],
    });
    renderStaging();
    const trigger = await screen.findByRole("button", { name: /edit the amount of Corner shop$/ });
    expect(trigger).toHaveAccessibleName("−10.00, edit the amount of Corner shop");
    expect(trigger).toHaveTextContent(/^−10\.00$/);
  });

  /**
   * A split naming its categories read "Uncategorized", and nothing on any row
   * said that committing it makes a category.
   */
  it("lists a row under the category it names, and says when that is a new one", async () => {
    const named = (draft: object, id: string) =>
      ({
        ...plainRow,
        id,
        draft: { ...(plainRow.draft as object), ...draft },
      }) as unknown as StagedTransaction;
    stubQueue({
      rows: [
        named({ payee: "Known", categoryName: "groceries" }, "row-known"),
        named({ payee: "Single", categoryName: "Gadgets" }, "row-single"),
        named(
          {
            payee: "Split",
            legs: [
              { categoryId: groceries.id, amount: "3.00" },
              { categoryName: "Gadgets", amount: "7.00" },
            ],
          },
          "row-split",
        ),
      ],
    });
    renderStaging();
    const cellOf = async (payee: string) =>
      within((await screen.findByText(payee)).closest("tr")!).getAllByRole("cell")[3]!;
    expect(await cellOf("Known")).toHaveTextContent(/^groceries$/);
    expect(await cellOf("Single")).toHaveTextContent(/^GadgetsCommit adds this category$/);
    expect(await cellOf("Split")).toHaveTextContent(/^GadgetsSplit · 2Commit adds a new category$/);
  });

  /**
   * A commit sends the row as it is stored, and an amount with a question under
   * it is still only on screen: "1,250" over ten dollars, Commit, and ten
   * dollars was in the books.
   */
  describe("an amount nobody has settled yet", () => {
    const other = {
      ...plainRow,
      id: "55555555-5555-4555-8555-555555555555",
      draft: { ...(plainRow.draft as object), payee: "Bakery" },
    } as unknown as StagedTransaction;
    const leaveHalfTyped = async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /edit the amount of Corner shop$/i }),
      );
      const editor = screen.getByLabelText("Amount of Corner shop (USD)");
      fireEvent.change(editor, { target: { value: "1,250" } });
      fireEvent.blur(editor);
    };
    const stillAsking = () => {
      const editor = screen.getByLabelText("Amount of Corner shop (USD)");
      expect(editor).toHaveValue("1,250");
      expect(editor).toHaveFocus();
      expect(screen.getByRole("button", { name: "Use 1250.00" })).toBeInTheDocument();
    };

    it("keeps its row from being committed, alone or in a selection", async () => {
      const sent = stubQueue({ rows: [plainRow, other] });
      renderStaging();
      await leaveHalfTyped();
      fireEvent.click(screen.getByRole("button", { name: /^Commit Corner shop,/ }));
      stillAsking();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Settle the amount of Corner shop first. Nothing was committed.",
      );
      fireEvent.click(screen.getByLabelText(/^Select Corner shop,/));
      fireEvent.click(screen.getByRole("button", { name: "Commit selected" }));
      stillAsking();
      expect(sent).toEqual([]);
      // The rest of the queue has no question over it.
      fireEvent.click(screen.getByRole("button", { name: /^Commit Bakery,/ }));
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.body).toMatchObject({ stagedIds: [other.id] });
    });

    it("is not dropped by opening another cell, and Escape lets it go", async () => {
      const sent = stubQueue({ rows: [plainRow, other] });
      renderStaging();
      await leaveHalfTyped();
      fireEvent.click(screen.getByRole("button", { name: /edit the payee of Bakery$/i }));
      stillAsking();
      fireEvent.keyDown(screen.getByLabelText("Amount of Corner shop (USD)"), { key: "Escape" });
      expect(screen.queryByLabelText("Amount of Corner shop (USD)")).not.toBeInTheDocument();
      expect(sent).toEqual([]);
    });

    it("keeps its row from being committed while the answer is being saved", async () => {
      const sent = stubQueue();
      renderStaging();
      await leaveHalfTyped();
      fireEvent.click(screen.getByRole("button", { name: "Use 1250.00" }));
      fireEvent.blur(screen.getByLabelText("Amount of Corner shop (USD)"));
      fireEvent.click(screen.getByRole("button", { name: /^Commit Corner shop,/ }));
      expect(screen.getByRole("alert")).toHaveTextContent(/still being saved/);
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.body).toMatchObject({ draft: { amount: "1250" } });
    });
  });

  /**
   * The full form asks what a new category is and this cell did not, so the kind
   * came from whichever row of the commit went first.
   */
  describe("naming a category nobody has made yet", () => {
    const refund = {
      ...plainRow,
      draft: {
        ...(plainRow.draft as object),
        type: "deposit",
        fromAccountId: null,
        toAccountId: checkingAccount.id,
      },
    } as unknown as StagedTransaction;
    const openCategory = async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /edit the category of Corner shop$/i }),
      );
      return screen.getByLabelText("Category of Corner shop");
    };

    it("asks for its kind and sends the answer", async () => {
      const puts = stubQueue({ rows: [refund] });
      renderStaging();
      const editor = await openCategory();
      expect(screen.queryByRole("radiogroup")).toBeNull();
      fireEvent.change(editor, { target: { value: "Gadgets" } });
      const question = screen.getByRole("radiogroup", {
        name: "What kind of category is “Gadgets”?",
      });
      expect(within(question).getByLabelText("Money you earned")).toBeChecked();
      const answer = within(question).getByLabelText("A refund of money you spent");
      // The press must not blur the cell before the answer lands: a browser that
      // gives a clicked radio no focus would save it as it was.
      expect(fireEvent.mouseDown(answer)).toBe(false);
      fireEvent.click(answer);
      fireEvent.blur(editor);
      await waitFor(() => expect(puts).toHaveLength(1));
      expect(puts[0]!.body).toMatchObject({
        draft: { categoryId: null, categoryName: "Gadgets", categoryKind: "expense" },
      });
    });

    it("sends the answer that starts out chosen", async () => {
      const puts = stubQueue({ rows: [refund] });
      renderStaging();
      const editor = await openCategory();
      fireEvent.change(editor, { target: { value: "Salary" } });
      fireEvent.blur(editor);
      await waitFor(() => expect(puts).toHaveLength(1));
      expect(puts[0]!.body).toMatchObject({
        draft: { categoryName: "Salary", categoryKind: "income" },
      });
    });

    it("forgets the answer when the name becomes another one", async () => {
      stubQueue({ rows: [refund] });
      renderStaging();
      const editor = await openCategory();
      fireEvent.change(editor, { target: { value: "Gadgets" } });
      fireEvent.click(screen.getByLabelText("A refund of money you spent"));
      fireEvent.change(editor, { target: { value: "Gadgets " } });
      expect(screen.getByLabelText("A refund of money you spent")).toBeChecked();
      fireEvent.change(editor, { target: { value: "Gadgets & repairs" } });
      expect(screen.getByLabelText("Money you earned")).toBeChecked();
    });

    it("shows and changes the answer a row arrived with", async () => {
      const puts = stubQueue({
        rows: [
          {
            ...refund,
            draft: { ...refund.draft, categoryName: "Gadgets", categoryKind: "expense" },
          },
        ],
      });
      renderStaging();
      const editor = await openCategory();
      expect(screen.getByLabelText("A refund of money you spent")).toBeChecked();
      // Looked at and left, it is not a change.
      fireEvent.blur(editor);
      await screen.findByRole("button", { name: /edit the category of Corner shop$/i });
      expect(puts).toHaveLength(0);
      const reopened = await openCategory();
      fireEvent.click(screen.getByLabelText("Money you earned"));
      fireEvent.blur(reopened);
      await waitFor(() => expect(puts).toHaveLength(1));
      expect(puts[0]!.body).toMatchObject({
        draft: { categoryName: "Gadgets", categoryKind: "income" },
      });
    });
  });

  it("writes nothing when the value did not change", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(await screen.findByRole("button", { name: /edit the payee of Corner shop$/i }));
    const editor = screen.getByPlaceholderText(/merchant, employer/i);
    // Opened and left alone: a same-value blur must not bump the version,
    // invalidate a bulk selection's fingerprint, or write an audit entry
    // saying an edit happened.
    fireEvent.blur(editor);
    await screen.findByRole("button", { name: /edit the payee of Corner shop$/i });
    expect(puts).toHaveLength(0);
  });

  it("drops a stored categoryKind when the category is re-chosen inline", async () => {
    const puts = stubQueue();
    renderStaging();
    fireEvent.click(
      await screen.findByRole("button", { name: /edit the category of Corner shop$/i }),
    );
    const editor = screen.getByLabelText("Category of Corner shop");
    fireEvent.change(editor, { target: { value: "Groceries" } });
    fireEvent.blur(editor);
    await waitFor(() => expect(puts).toHaveLength(1));
    // The stored kind was somebody's answer about the OLD name; riding along
    // it would file a brand-new category on a side nobody chose here.
    expect(puts[0]!.body).toMatchObject({ draft: { categoryKind: null } });
  });

  it("offers no category or amount editor on a split", async () => {
    stubQueue();
    renderStaging();
    await screen.findByRole("button", { name: /edit the payee of Split shop$/i });
    // A split's categories and total live on its legs; the modal is the only
    // honest editor for them. Date and payee still edit in place.
    expect(
      screen.queryByRole("button", { name: /edit the category of Split shop$/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /edit the amount of Split shop$/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /edit the date of Split shop$/i }),
    ).toBeInTheDocument();
  });

  it("clones a staged row into the stage form, prefilled", async () => {
    stubQueue();
    renderStaging();
    const menu = await screen.findByRole("button", { name: /^Actions for Corner shop,/ });
    fireEvent.click(menu);
    // Scoped to the row: a details-based menu keeps its items in the document
    // for every row, open or not.
    const row = menu.closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: /clone transaction/i }));
    const dialog = await screen.findByRole("dialog", { name: "Stage a transaction" });
    // Prefilled from the source, as a new row: the payee travels, and the
    // submit button offers staging rather than saving an edit. Scoped to the
    // dialog, because the page's own header carries a Stage button too.
    expect(within(dialog).getByDisplayValue("Corner shop")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Stage transaction" })).toBeInTheDocument();
  });
});

/**
 * The type under the payee is the word the register prints, not the wire value.
 * The queue printed `draft.type` as it came, so a staged row read "withdrawal"
 * one page over from a register that read "Withdrawal" for the same entry.
 */
describe("the type under a staged payee", () => {
  it("reads as the register reads it", async () => {
    stubQueue();
    renderStaging();
    const trigger = await screen.findByRole("button", { name: /edit the payee of Corner shop$/i });
    const subtitle = trigger.closest("th, td")!.querySelector(".table-subtitle");
    expect(subtitle).toHaveTextContent(/^Withdrawal$/);
  });
});

/**
 * `web.md` 12.1: the rows are read through the accounts and the categories as
 * well as the queue itself. With either unread, every row said "Unknown
 * account", "—" for its amount or "Uncategorized", and nothing on the page said
 * the read had failed — the queue stating that something was absent when it
 * only had not loaded. The register shows an alert for exactly these two.
 */
describe("a lookup the queue could not read", () => {
  it.each([
    ["/api/v1/accounts", "accounts"],
    ["/api/v1/categories", "categories"],
  ])("says %s failed, and keeps the rows that did load", async (path, subject) => {
    stubQueue({ failing: [path] });
    renderStaging();
    // Opening with what failed, which is the half the server's sentence
    // cannot carry and what explains the rows' "Unknown account".
    expect(
      await screen.findByText(`Your ${subject} did not load. ${path} could not be read.`),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /edit the payee of Corner shop$/i }),
    ).toBeInTheDocument();
  });

  /**
   * An outage answers every read with one sentence, and the queue stacked four
   * identical red boxes of it — four `role="alert"` regions reading the same
   * words, none saying what had failed. Said once now, naming all four.
   */
  it("says an outage once, naming every read it took", async () => {
    const outage = "This could not be finished because of a problem on the server.";
    stubQueue({
      failing: [
        "/api/v1/proposals",
        "/api/v1/staged-transactions",
        "/api/v1/import-batches",
        "/api/v1/accounts",
        "/api/v1/categories",
      ],
      outage,
    });
    renderStaging();
    const said = await screen.findByText(
      `Your proposed changes, staged rows, import batches, accounts, and categories did not load. ${outage}`,
    );
    expect(screen.getAllByRole("alert")).toEqual([said.closest("[role=alert]")]);
  });
});

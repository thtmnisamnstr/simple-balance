// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, Tag, TagSummary, Transaction } from "../src/client/api.js";
import { TransactionForm } from "../src/client/forms.js";
import TagDetailPage from "../src/client/pages/TagDetailPage.js";
import TagsPage from "../src/client/pages/TagsPage.js";
import { BrowserRouter, Route, Routes } from "../src/client/router.js";
import { createQueryClient } from "../src/client/query-client.js";
import { tagChoice } from "../src/client/tag-choice.js";
import { EntryMarks, TagsInput } from "../src/client/tags.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { MAX_ENTRY_LINKS, MAX_ENTRY_TAGS } from "../src/shared/domain.js";

const checking: Account = {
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
const travel: Category = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Travel",
  kind: "expense",
  version: 1,
};
const food: Category = { ...travel, id: "44444444-4444-4444-8444-444444444444", name: "Food" };
const lisbon: Tag = { id: "55555555-5555-4555-8555-555555555555", name: "Lisbon", version: 1 };
const owed: Tag = { id: "66666666-6666-4666-8666-666666666666", name: "Owed to me", version: 3 };

const answer = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

type Sent = { method: string; path: string; body: Record<string, unknown> };

/** Answers what the forms and the page read, and keeps what they write. */
function serve(tags: readonly Tag[], write: (sent: Sent) => unknown = () => ({ id: "x" })) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), window.location.origin).pathname;
      if (init?.body) {
        const one = {
          method: init.method ?? "GET",
          path,
          body: JSON.parse(String(init.body)) as Record<string, unknown>,
        };
        sent.push(one);
        return answer(write(one));
      }
      if (path === "/api/v1/tags") return answer({ items: tags, nextCursor: null });
      if (path === "/api/v1/accounts") return answer([checking]);
      if (path === "/api/v1/tags/summaries") {
        return answer({
          items: tags.map((tag, index): TagSummary => ({
            ...tag,
            transactionCount: index + 1,
            stagedTransactionCount: index,
            totalCount: 2 * index + 1,
          })),
          nextCursor: null,
        });
      }
      return answer([]);
    }),
  );
  return sent;
}

const plainClient = () =>
  new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

function show(children: ReactNode, client = plainClient()) {
  window.history.replaceState(null, "", "/tags?preset=this-month&start=2026-01-01");
  return render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{children}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
}

const showForm = (transaction?: Transaction) =>
  show(
    <TransactionForm
      accounts={[checking]}
      categories={[travel, food]}
      transaction={transaction}
      onDone={vi.fn()}
    />,
  );

const entry = (over: Partial<Transaction> = {}): Transaction =>
  ({
    id: "77777777-7777-4777-8777-777777777777",
    type: "withdrawal",
    date: "2026-03-01",
    payee: "Hotel Avenida",
    description: null,
    notes: null,
    categoryId: travel.id,
    sourceAccountId: checking.id,
    sourceAmount: "120.00",
    sourceCurrency: "USD",
    version: 4,
    legs: [],
    ...over,
  }) as Transaction;

const save = () => fireEvent.submit(document.querySelector("form")!);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the tags of an entry", () => {
  it("takes a name as Enter ends it, as the tag here where one answers to it", async () => {
    const sent = serve([lisbon, owed]);
    showForm(entry());
    const box = await screen.findByLabelText("Add a tag");
    await waitFor(() => expect(document.querySelector('option[value="Lisbon"]')).not.toBeNull());
    fireEvent.change(box, { target: { value: "LISBON" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "Remove tag Lisbon" })).toBeVisible();
    expect(box).toHaveValue("");

    fireEvent.change(box, { target: { value: "Porto, Fa" } });
    expect(screen.getByRole("button", { name: "Remove tag Porto" })).toBeVisible();
    expect(box).toHaveValue("Fa");
    // The one Enter or a comma finished as well: it looks like any other tag by
    // then, and a name spelled wrong is seen here or not at all.
    expect(box).toHaveAccessibleDescription("Saving will add “Porto”, “Fa” as new tags.");

    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toMatchObject({ tagIds: [lisbon.id], tagNames: ["Porto", "Fa"] });
  });

  it("asks nothing of tags or links where there are none and never were", async () => {
    const sent = serve([lisbon]);
    showForm(entry());
    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    const written = JSON.stringify(sent[0]!.body);
    expect(written).not.toContain("tag");
    expect(written).not.toContain("links");
  });

  it("keeps focus in the field when a tag is taken off, and says the list is empty", async () => {
    const sent = serve([lisbon]);
    showForm(entry({ tags: [lisbon], links: ["https://example.com/r"] }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove tag Lisbon" }));
    expect(screen.getByLabelText("Add a tag")).toHaveFocus();
    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toMatchObject({ tagIds: [], links: ["https://example.com/r"] });
  });

  it("gives a part of a split its own, and keeps them when the split is undone", async () => {
    serve([lisbon, owed]);
    showForm(
      entry({
        categoryId: null,
        tags: [lisbon],
        legs: [
          { id: "a", categoryId: travel.id, amount: "70.00", note: null, tags: [owed] },
          { id: "b", categoryId: food.id, amount: "50.00", note: null },
        ] as Transaction["legs"],
      }),
    );
    const part = await screen.findByRole("button", { name: "Remove tag Owed to me" });
    expect(part.closest(".category-leg")).not.toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Remove category 2" })[0]!);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Remove tag Owed to me" }).closest(".category-leg"),
      ).toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Remove tag Lisbon" })).toBeVisible();
  });

  it("stops at the most an entry can have, without losing focus to nothing", async () => {
    const many = Array.from({ length: MAX_ENTRY_TAGS }, (_, index): Tag => ({
      id: `88888888-8888-4888-8888-${String(index).padStart(12, "0")}`,
      name: `Tag ${index}`,
      version: 1,
    }));
    serve(many);
    showForm(entry({ tags: many }));
    const box = await screen.findByLabelText("Add a tag");
    expect(box).toHaveAttribute("readonly");
    expect(box).toHaveAccessibleDescription(/up to 20 tags/);
  });

  it("does not finish a tag on the Enter that accepts a conversion", async () => {
    serve([lisbon]);
    showForm(entry());
    const box = await screen.findByLabelText("Add a tag");
    fireEvent.change(box, { target: { value: "旅" } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    fireEvent.keyDown(box, { key: "Enter", keyCode: 229 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(box).toHaveValue("旅");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("button", { name: "Remove tag 旅" })).toBeVisible();
  });

  it("keeps all of what was pasted where there are more than an entry can have", async () => {
    serve([lisbon]);
    showForm(entry());
    const names = (count: number) =>
      Array.from({ length: count }, (_, index) => `Q${index + 1}`).join(",");
    const box = await screen.findByLabelText("Add a tag");
    const most = `An entry can have up to ${MAX_ENTRY_TAGS} tags.`;
    fireEvent.change(box, { target: { value: names(MAX_ENTRY_TAGS + 5) } });
    expect(box).toHaveValue(names(MAX_ENTRY_TAGS + 5));
    expect(screen.queryByRole("button", { name: /^Remove tag/ })).toBeNull();
    expect(screen.getByText(most)).toBeInTheDocument();

    // One too many: the last is left in the box, where it can still be cleared.
    fireEvent.change(box, { target: { value: names(MAX_ENTRY_TAGS + 1) } });
    expect(screen.getAllByRole("button", { name: /^Remove tag/ })).toHaveLength(MAX_ENTRY_TAGS);
    expect(box).toHaveValue(`Q${MAX_ENTRY_TAGS + 1}`);
    expect(box).not.toHaveAttribute("readonly");
    fireEvent.change(box, { target: { value: "" } });
    expect(box).toHaveAttribute("readonly");
  });

  it("keeps every name pasted to be taken off when one of them is not a tag", async () => {
    serve([lisbon, owed]);
    function Removing() {
      const [value, setValue] = useState(tagChoice());
      return <TagsInput existingOnly label="Tag to remove" value={value} onChange={setValue} />;
    }
    show(<Removing />);
    const box = await screen.findByLabelText("Tag to remove");
    await waitFor(() => expect(document.querySelector('option[value="Lisbon"]')).not.toBeNull());
    fireEvent.change(box, { target: { value: "Lisbon,Nope,Owed to me" } });
    expect(box).toHaveValue("Lisbon,Nope,Owed to me");
    expect(screen.getByText("There is no tag called “Nope”.")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "Lisbon,Owed to me" } });
    expect(await screen.findByRole("button", { name: "Remove tag Lisbon" })).toBeVisible();
    expect(box).toHaveValue("Owed to me");
  });

  it("says which tag has gone when saving is refused over one deleted elsewhere", async () => {
    let here = [lisbon, owed];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), window.location.origin).pathname;
        if (path === "/api/v1/tags") return answer({ items: here, nextCursor: null });
        if (!init?.body) return answer([]);
        here = [lisbon];
        return Response.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "That tag was not found. It may have been deleted.",
              details: { tagIds: [owed.id] },
            },
          },
          { status: 422 },
        );
      }),
    );
    show(
      <TransactionForm
        accounts={[checking]}
        categories={[travel, food]}
        transaction={entry({ tags: [lisbon, owed] })}
        onDone={vi.fn()}
      />,
      createQueryClient(),
    );
    expect(await screen.findByRole("button", { name: "Remove tag Owed to me" })).toBeVisible();
    fireEvent.change(screen.getByLabelText(/^Payee/), { target: { value: "Hotel" } });
    save();
    expect(await screen.findByText(/That tag was not found/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Remove tag A deleted tag" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove tag Lisbon" })).toBeVisible();
  });
});

describe("the links of an entry", () => {
  it("adds up to five, and focuses the one just added", async () => {
    const sent = serve([]);
    showForm(entry());
    for (let index = 1; index <= MAX_ENTRY_LINKS; index += 1) {
      fireEvent.click(screen.getByRole("button", { name: "Add link" }));
      const box = screen.getByLabelText(`Link ${index}`);
      expect(box).toHaveFocus();
      fireEvent.change(box, { target: { value: `https://example.com/${index}` } });
    }
    expect(screen.getByRole("button", { name: "Add link" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove link 2" }));
    expect(screen.getByRole("button", { name: "Add link" })).toHaveFocus();
    save();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body.draft).toHaveProperty(
      "links",
      [1, 3, 4, 5].map((index) => `https://example.com/${index}`),
    );
  });

  it("opens one in a tab told nothing, and never makes a link of anything else", () => {
    serve([]);
    show(
      <EntryMarks
        payee="Hotel Avenida"
        tags={[lisbon, { id: null, name: "Porto" }]}
        links={["https://docs.example.com/r?id=1", "javascript:alert(1)", "not an address"]}
      />,
    );
    const list = screen.getByRole("list", { name: "Tags and links on Hotel Avenida" });
    const link = within(list).getByRole("link", { name: "docs.example.com" });
    expect(link).toHaveAttribute("href", "https://docs.example.com/r?id=1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(within(list).getAllByRole("link")).toHaveLength(2);
    expect(within(list).getByRole("link", { name: "Lisbon" })).toHaveAttribute(
      "href",
      `/tags/${lisbon.id}?preset=all-time`,
    );
    expect(within(list).getByText("javascript:alert(1)")).toBeVisible();
  });
});

describe("the page of one tag", () => {
  const open = async (id: string) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    window.history.replaceState(null, "", `/tags/${id}?preset=all-time`);
    render(
      <QueryClientProvider client={client}>
        <TimezoneProvider timezone="UTC">
          <BrowserRouter>
            <Routes>
              <Route path="/tags/:tagId" element={<TagDetailPage />} />
            </Routes>
          </BrowserRouter>
        </TimezoneProvider>
      </QueryClientProvider>,
    );
    return screen.findByRole("heading", { level: 1 });
  };

  it("starts a new transaction with the tag already on it", async () => {
    serve([lisbon, owed]);
    await open(lisbon.id);
    expect(await screen.findByRole("heading", { level: 1, name: "Lisbon" })).toBeVisible();
    const [add] = await screen.findAllByRole("button", { name: "Add transaction" });
    fireEvent.click(add!);
    expect(await screen.findByRole("button", { name: "Remove tag Lisbon" })).toBeInTheDocument();
  });

  it("says so when there is no such tag", async () => {
    serve([lisbon]);
    await open(owed.id);
    expect(
      await screen.findByText(/This address does not lead to one of your tags\./),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Tags" })).toHaveAttribute("href", "/tags");
  });
});

describe("the page of tags", () => {
  it("renames one, and will not give it a name another has", async () => {
    const sent = serve([lisbon, owed], () => ({ ...lisbon, name: "Portugal", version: 2 }));
    show(<TagsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename Lisbon" }));
    const box = screen.getByLabelText("Name");
    fireEvent.change(box, { target: { value: "owed TO me" } });
    expect(
      screen.getByRole("button", { name: "Save tag", hidden: true }),
    ).toHaveAccessibleDescription("“Owed to me” is already a tag. Merge the two instead.");
    fireEvent.change(box, { target: { value: "Lisbon, spring" } });
    expect(
      screen.getByRole("button", { name: "Save tag", hidden: true }),
    ).toHaveAccessibleDescription("A tag cannot have a comma in it.");
    fireEvent.change(box, { target: { value: "Portugal" } });
    fireEvent.submit(box.closest("form")!);
    const said = await screen.findByText("“Lisbon” is now called “Portugal”.");
    expect(said.closest("[tabindex]")).toHaveFocus();
    expect(sent).toEqual([
      {
        method: "PUT",
        path: `/api/v1/tags/${lisbon.id}`,
        body: { name: "Portugal", expectedVersion: 1 },
      },
    ]);
  });

  it("keeps the dialog and the name in it when the server refuses a rename", async () => {
    serve([lisbon, owed]);
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "PUT"
        ? Response.json(
            { error: { code: "STALE_VERSION", message: "This changed while you were editing." } },
            { status: 409 },
          )
        : answer(input, init),
    );
    show(<TagsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Rename Lisbon" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Portugal" } });
    fireEvent.submit(screen.getByLabelText("Name").closest("form")!);
    const said = await screen.findByText("This changed while you were editing.");
    expect(screen.getByLabelText("Name").closest("dialog")).toContainElement(said);
    expect(screen.getByLabelText("Name")).toHaveValue("Portugal");
    fireEvent.click(
      within(screen.getByLabelText("Name").closest("dialog")!).getByRole("button", {
        name: "Cancel",
        hidden: true,
      }),
    );
    expect(screen.queryByText(/This changed/)).not.toBeInTheDocument();
  });

  it("says what deleting one takes it off before doing it", async () => {
    const sent = serve([lisbon, owed], () => ({
      updatedTransactionCount: 2,
      updatedStagedTransactionCount: 1,
    }));
    show(<TagsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Owed to me" }));
    expect(screen.getByText(/comes off 2 entries and 1 staged row\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete tag", hidden: true }));
    expect(
      await screen.findByText("“Owed to me” deleted, and taken off 2 entries and 1 staged row."),
    ).toBeVisible();
    expect(sent[0]).toEqual({
      method: "DELETE",
      path: `/api/v1/tags/${owed.id}`,
      body: { expectedVersion: 3 },
    });
  });

  it("merges the ones checked into the one kept, at the versions it read", async () => {
    const sent = serve([lisbon, owed], () => ({
      targetTag: lisbon,
      mergedSourceTagIds: [owed.id],
      updatedTransactionCount: 2,
      updatedStagedTransactionCount: 0,
    }));
    show(<TagsPage />);
    fireEvent.click(await screen.findByLabelText("Select Lisbon for merging"));
    fireEvent.click(screen.getByLabelText("Select Owed to me for merging"));
    fireEvent.change(screen.getByLabelText("Tag to keep"), { target: { value: lisbon.id } });
    fireEvent.click(screen.getByRole("button", { name: "Merge" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge tags", hidden: true }));
    expect(
      await screen.findByText(
        "1 tag merged into “Lisbon”. 2 entries and 0 staged rows now have it.",
      ),
    ).toBeVisible();
    expect(sent[0]!.body).toMatchObject({
      sourceTagIds: [owed.id],
      targetTagId: lisbon.id,
      expectedVersions: { [owed.id]: 3 },
      targetExpectedVersion: 1,
    });
  });
});

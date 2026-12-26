// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, Session, StagedTransaction } from "../src/client/api.js";
import SettingsPage from "../src/client/pages/SettingsPage.js";
import StagingPage from "../src/client/pages/StagingPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

const checking = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Checking",
  type: "checking",
  currency: "USD",
  version: 1,
} as Account;

const category = (id: string, name: string) =>
  ({ id: `${id.repeat(8)}-2222-4222-8222-222222222222`, name, kind: "expense" }) as Category;
const groceries = category("a", "Groceries");
const household = category("b", "Household");

const row = (
  n: number,
  payee: string,
  suggested: Category | null = null,
  rest: Record<string, unknown> = {},
) =>
  ({
    id: `${String(n).repeat(8)}-3333-4333-8333-333333333333`,
    draft: {
      type: "withdrawal",
      date: "2026-07-30",
      payee,
      fromAccountId: checking.id,
      amount: `${n}0.00`,
    },
    validationIssues: [],
    importBatchId: null,
    version: n,
    status: "staged",
    createdAt: "2026-07-30T12:00:00.000Z",
    suggestedCategory: suggested && { id: suggested.id, name: suggested.name, entryCount: 3 },
    ...rest,
  }) as unknown as StagedTransaction;

const shop = row(1, "Corner shop", groceries);
const bakery = row(2, "Bakery", { ...groceries });
const hardware = row(3, "Hardware", household);
const unknown = row(4, "Somebody new");

type Sent = { path: string; method: string; body: Record<string, unknown> };

/** The queue, where `now` is what the server would suggest by the time of a commit. */
function stubQueue(rows: StagedTransaction[], now = rows) {
  const sent: Sent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      if (init?.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sent.push({ path: url.pathname, method: init.method, body });
        if (body.dryRun) {
          return json({
            valid: true,
            items: (body.stagedIds as string[]).map((stagedId) => ({
              stagedId,
              suggestedCategory:
                now.find(({ id }) => id === stagedId)?.suggestedCategory ?? undefined,
            })),
          });
        }
        const saved = rows.find(({ id }) => url.pathname.endsWith(id));
        return json(
          saved
            ? { ...saved, draft: body.draft, version: saved.version + 1, suggestedCategory: null }
            : {},
        );
      }
      const items =
        url.pathname === "/api/v1/staged-transactions" &&
        url.searchParams.get("validity") !== "duplicate"
          ? rows
          : [];
      if (url.pathname === "/api/v1/accounts") return json([checking]);
      if (url.pathname === "/api/v1/categories") return json([groceries, household]);
      if (url.pathname === "/api/v1/tags") return json({ items: [], nextCursor: null });
      if (url.pathname === "/api/v1/connected-apps") return json([]);
      return json({ items, nextCursor: null, page: 1, totalCount: items.length, totalPages: 1 });
    }),
  );
  return sent;
}

const wrapped = (page: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
        })
      }
    >
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>{page}</BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );

const openQueue = async (rows: StagedTransaction[], now = rows) => {
  const sent = stubQueue(rows, now);
  window.history.replaceState(null, "", "/staged");
  wrapped(<StagingPage />);
  await screen.findByRole("checkbox", {
    name: new RegExp(`^Select ${(rows[0]!.draft as { payee: string }).payee},`),
  });
  return sent;
};

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const commit = (payee: string) => press(new RegExp(`^Commit ${payee},`));
const tick = (payee: string) =>
  fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(`^Select ${payee},`) }));
const question = () => screen.findByRole("dialog", { name: /^Use the suggested categor/ });
const commits = (sent: Sent[]) =>
  sent.filter(({ path, body }) => path.endsWith("/commit") && !body.dryRun);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a suggested category in the queue", () => {
  it("is offered under a category that still says it has none, with where it is from", async () => {
    await openQueue([shop, unknown]);
    const cell = screen.getByRole("button", {
      name: "Uncategorized, edit the category of Corner shop",
    }).parentElement!;
    expect(cell).toHaveTextContent("Suggested: filed there the last 3 times");
    expect(
      screen.getByRole("button", { name: /^Use Groceries for Corner shop/ }),
    ).toHaveTextContent("Use Groceries");
    expect(screen.getAllByText(/^Suggested:/)).toHaveLength(1);
  });

  it("files one row under it as the cell's own editor would", async () => {
    const sent = await openQueue([shop]);
    press(/^Use Groceries for Corner shop/);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      path: `/api/v1/staged-transactions/${shop.id}`,
      method: "PUT",
      body: { expectedVersion: 1, draft: { ...shop.draft, categoryId: groceries.id } },
    });
  });

  it("asks once for the whole selection, and sends only the rows that have one", async () => {
    const sent = await openQueue([shop, bakery, hardware, unknown]);
    for (const payee of ["Corner shop", "Bakery", "Hardware", "Somebody new"]) tick(payee);
    press("Commit selected");
    const dialog = await question();
    expect(commits(sent)).toHaveLength(0);
    expect(dialog).toHaveAccessibleDescription(/^3 of these 4 rows have categories suggested/);
    const [first, second] = within(dialog).getAllByRole("listitem");
    expect(first).toHaveTextContent("GroceriesCorner shop, Bakery2 rows");
    expect(second).toHaveTextContent("HouseholdHardware1 row");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use them and commit" }));
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body).toMatchObject({
      stagedIds: [shop.id, bakery.id, hardware.id, unknown.id],
      suggestedCategories: {
        [shop.id]: groceries.id,
        [bakery.id]: groceries.id,
        [hardware.id]: household.id,
      },
    });
  });

  it("commits without them when that is the answer, and nothing when there is none", async () => {
    const sent = await openQueue([shop, unknown]);
    tick("Corner shop");
    tick("Somebody new");
    press("Commit selected");
    fireEvent.click(within(await question()).getByRole("button", { name: "Cancel" }));
    expect(commits(sent)).toHaveLength(0);
    press("Commit selected");
    fireEvent.click(within(await question()).getByRole("button", { name: "Commit without it" }));
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body).not.toHaveProperty("suggestedCategories");
  });

  it("asks nothing where no row has one", async () => {
    const sent = await openQueue([unknown]);
    commit("Somebody new");
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
  });

  it("asks about what is suggested now, not when the row was ticked", async () => {
    const sent = await openQueue(
      [shop, unknown],
      [
        { ...shop, suggestedCategory: null },
        { ...unknown, suggestedCategory: hardware.suggestedCategory },
      ],
    );
    tick("Corner shop");
    tick("Somebody new");
    press("Commit selected");
    const dialog = await question();
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it and commit" }));
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body.suggestedCategories).toEqual({ [unknown.id]: household.id });
  });

  it("asks the server about one row of each payee, and answers for them all", async () => {
    const again = row(6, "Corner shop", groceries);
    const sent = await openQueue([hardware, shop, again]);
    fireEvent.click(screen.getByRole("checkbox", { name: /^Select all/ }));
    press("Commit selected");
    const dialog = await question();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.stagedIds).toHaveLength(2);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use them and commit" }));
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body.suggestedCategories).toEqual({
      [shop.id]: groceries.id,
      [again.id]: groceries.id,
      [hardware.id]: household.id,
    });
  });

  it("asks the server nothing about rows that already say, or once it is turned off", async () => {
    const filed = row(6, "Rent", null, {
      draft: { ...unknown.draft, payee: "Rent", categoryId: household.id },
    });
    const sent = await openQueue([filed]);
    commit("Rent");
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(sent).toHaveLength(1);
  });

  it("takes one row after another without waiting for the first to be saved", async () => {
    const sent = await openQueue([shop, bakery]);
    press(/^Use Groceries for Corner shop/);
    press(/^Use Groceries for Bakery/);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ path }) => path)).toEqual(
      [shop, bakery].map(({ id }) => `/api/v1/staged-transactions/${id}`),
    );
  });

  it("stops offering it once it is used, before the queue is read again", async () => {
    const sent = await openQueue([shop]);
    // The queue is not answered a second time, so only what was saved can say.
    const answered = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) =>
      init?.method === "PUT" || init?.method === "POST"
        ? answered(input, init)
        : new Promise<Response>(() => {}),
    );
    press(/^Use Groceries for Corner shop/);
    await waitFor(() => expect(screen.queryByText(/^Suggested:/)).toBeNull());
    commit("Corner shop");
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body).toMatchObject({ expectedVersions: { [shop.id]: 2 } });
  });

  it("commits one row after another without waiting for the first to be checked", async () => {
    const sent = await openQueue([shop, bakery]);
    commit("Corner shop");
    commit("Bakery");
    // One question at a time, and neither row is dropped for the other's.
    for (const payee of ["Corner shop", "Bakery"]) {
      await waitFor(async () =>
        expect(await question()).toHaveAccessibleDescription(
          `${payee} has no category. It was filed under Groceries the last 3 times.`,
        ),
      );
      fireEvent.click(within(await question()).getByRole("button", { name: "Use it and commit" }));
    }
    await waitFor(() => expect(commits(sent)).toHaveLength(2));
    expect(commits(sent).map(({ body }) => body.suggestedCategories)).toEqual([
      { [shop.id]: groceries.id },
      { [bakery.id]: groceries.id },
    ]);
  });

  it("reads the categories again, since the one it was filed under may be new", async () => {
    await openQueue([shop, unknown]);
    const read = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith("/api/v1/categories"))
        .length;
    for (const button of [/^Use Groceries for Corner shop/, /^Commit Somebody new,/]) {
      const before = read();
      press(button);
      await waitFor(() => expect(read()).toBeGreaterThan(before));
    }
  });

  it("asks about a single row by name, after whether it is a repeat", async () => {
    const repeat = row(5, "Corner shop", groceries, { likelyDuplicateOfId: shop.id });
    const sent = await openQueue([repeat]);
    commit("Corner shop");
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Commit this anyway?" })).getByRole(
        "button",
        { name: "Commit anyway" },
      ),
    );
    const dialog = await question();
    expect(dialog).toHaveAccessibleDescription(
      "Corner shop has no category. It was filed under Groceries the last 3 times.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it and commit" }));
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body).toMatchObject({
      allowDuplicates: true,
      suggestedCategories: { [repeat.id]: groceries.id },
    });
  });

  it("gives focus back to the row's Commit, after one question or two", async () => {
    const repeat = row(5, "Corner shop", groceries, { likelyDuplicateOfId: shop.id });
    await openQueue([repeat]);
    const button = screen.getByRole("button", { name: /^Commit Corner shop,/ });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("button", { name: "Commit anyway" }));
    fireEvent.click(within(await question()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("stops holding a ticked row back once it is no longer like another", async () => {
    const repeat = row(5, "Corner shop", groceries, { likelyDuplicateOfId: shop.id });
    const rows = [repeat];
    const sent = await openQueue(rows);
    tick("Corner shop");
    expect(screen.getByRole("button", { name: "Commit selected" })).toBeDisabled();
    // Fixed, and so out of the list, as it is where only duplicates are shown.
    press(/^Use Groceries for Corner shop/);
    await waitFor(() => expect(sent).toHaveLength(1));
    rows.length = 0;
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Commit selected" })).toBeEnabled(),
    );
  });

  it("says one thing at a time, and never an old refusal beside a new success", async () => {
    await openQueue([unknown, row(6, "Bus")]);
    const answered = vi.mocked(fetch).getMockImplementation()!;
    let refuse = true;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      refuse && String(init?.body).includes('"dryRun":false')
        ? Response.json({ error: { code: "CONFLICT", message: "Not this one." } }, { status: 409 })
        : answered(input, init),
    );
    tick("Somebody new");
    press("Commit selected");
    await screen.findByText(/Not this one\./);
    refuse = false;
    commit("Bus");
    await screen.findByText("Bus committed.");
    expect(screen.queryByText(/Not this one\./)).toBeNull();
  });

  it("commits a ticked row as it was just changed here", async () => {
    const sent = await openQueue([shop, unknown]);
    tick("Corner shop");
    press(/^Use Groceries for Corner shop/);
    // Where focus lands once the change is in.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /edit the category of Corner shop$/ }),
      ).toHaveFocus(),
    );
    press("Commit selected");
    await waitFor(() => expect(commits(sent)).toHaveLength(1));
    expect(commits(sent)[0]!.body).toMatchObject({ expectedVersions: { [shop.id]: 2 } });
  });
});

it("is turned off in Settings with one press", async () => {
  const sent = stubQueue([]);
  wrapped(
    <SettingsPage
      session={
        {
          user: { email: "alex@example.com" },
          preferences: {
            timezone: "UTC",
            defaultCurrency: "USD",
            theme: "system",
            suggestCategories: true,
            chosen: true,
          },
          auth: { localEnabled: false, googleEnabled: false },
        } as unknown as Session
      }
    />,
  );
  const box = screen.getByRole("checkbox", { name: /^Suggest what the payee was last filed/ });
  expect(box).toBeChecked();
  box.focus();
  const answered = vi.mocked(fetch).getMockImplementation()!;
  let save = () => {};
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (init?.method === "PUT") await new Promise<void>((resolve) => (save = resolve));
    return answered(input, init);
  });
  fireEvent.click(box);
  // Refused while it saves, and never disabled, which would drop focus.
  await waitFor(() => expect(box).toHaveAttribute("aria-disabled", "true"));
  fireEvent.click(box);
  expect(box).toHaveFocus();
  save();
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({
    path: "/api/v1/preferences",
    method: "PUT",
    body: { suggestCategories: false },
  });
});

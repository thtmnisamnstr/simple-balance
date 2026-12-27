// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CategoryGroup, CategorySummary } from "../src/client/api.js";
import CategoriesPage from "../src/client/pages/CategoriesPage.js";
import { BrowserRouter } from "../src/client/router.js";

const summary = (
  id: string,
  name: string,
  transactionCount: number,
  stagedTransactionCount: number,
  extra: Partial<CategorySummary> = {},
): CategorySummary => ({
  id,
  name,
  kind: "expense",
  version: 1,
  transactionCount,
  stagedTransactionCount,
  totalCount: transactionCount + stagedTransactionCount,
  ...extra,
});

const groceries = summary("11111111-1111-4111-8111-111111111111", "Groceries", 4, 1);
const rent = summary("22222222-2222-4222-8222-222222222222", "Rent", 1, 0);
const unused = summary("33333333-3333-4333-8333-333333333333", "Unused", 0, 0);
const salary = summary("44444444-4444-4444-8444-444444444444", "Salary", 2, 7, {
  kind: "income",
});

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

function stubCategories(
  rows: CategorySummary[],
  options: { groups?: CategoryGroup[] | "error" } = {},
) {
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      if (url.pathname === "/api/v1/categories/duplicates") return Response.json([]);
      if (url.pathname === "/api/v1/category-groups") {
        if (options.groups === "error") {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "No." } },
            { status: 500 },
          );
        }
        return Response.json(options.groups ?? []);
      }
      if (url.pathname === "/api/v1/categories/summaries") {
        requested.push(url.search);
        return Response.json(rows);
      }
      if (url.pathname.startsWith("/api/v1/categories")) {
        writes.push({
          path: url.pathname,
          method: init?.method ?? "POST",
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        return Response.json({ ...rows[0], id: "written" });
      }
      return new Response("Not found", { status: 404 });
    }),
  );
  return requested;
}

/** Every write the page made, so a request field can be asserted rather than implied. */
let writes: { path: string; method: string; body: Record<string, unknown> }[] = [];

const household: CategoryGroup = {
  id: "99999999-9999-4999-8999-999999999999",
  name: "Household",
  policy: "sum_of_children",
  categoryCount: 0,
  version: 1,
};

function renderCategories() {
  window.history.replaceState(null, "", "/categories");
  render(
    <QueryClientProvider client={queryClient()}>
      <BrowserRouter>
        <CategoriesPage />
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

const rowFor = (name: string) => screen.getByText(name).closest(".record-row") as HTMLElement;

const listedNames = () =>
  screen
    .getAllByRole("link")
    .map((link) => link.textContent)
    .filter((text): text is string => Boolean(text));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  writes = [];
  window.history.replaceState(null, "", "/");
});

describe("how much each category is used", () => {
  it("splits the count into committed and staged, and totals them", async () => {
    stubCategories([groceries, rent]);
    renderCategories();

    expect(await screen.findByText("Groceries")).toBeInTheDocument();
    const row = within(rowFor("Groceries"));
    expect(row.getByText(/4 committed · 1 staged/)).toBeInTheDocument();
    expect(row.getByText("5 transactions")).toBeInTheDocument();
  });

  it("says one transaction rather than one transactions", async () => {
    stubCategories([rent]);
    renderCategories();

    expect(await screen.findByText("1 transaction")).toBeInTheDocument();
    expect(screen.queryByText("1 transactions")).not.toBeInTheDocument();
  });

  // The row somebody opened this page to find. A count query that inner-joined
  // would drop it, and the page would quietly stop listing categories.
  it("still lists a category nothing has been filed under", async () => {
    stubCategories([groceries, unused]);
    renderCategories();

    expect(await screen.findByText("Unused")).toBeInTheDocument();
    const row = within(rowFor("Unused"));
    expect(row.getByText(/0 committed · 0 staged/)).toBeInTheDocument();
    expect(row.getByText("0 transactions")).toBeInTheDocument();
  });

  /**
   * The badge column is hidden on a narrow screen, so anything that lives only
   * in a badge is invisible there. The counts and the kind both have to be in
   * the first column's subtitle to survive.
   */
  it("keeps the kind alongside the counts, where a narrow screen can still read it", async () => {
    stubCategories([salary]);
    renderCategories();

    expect(await screen.findByText("Salary")).toBeInTheDocument();
    const row = within(rowFor("Salary"));
    expect(row.getByText(/Income · 2 committed · 7 staged/)).toBeInTheDocument();
  });

  it("orders by whichever count is asked for", async () => {
    stubCategories([groceries, rent, unused, salary]);
    renderCategories();
    expect(await screen.findByText("Groceries")).toBeInTheDocument();

    const sortBy = screen.getByRole("combobox", { name: "Sort by" });
    // Each count starts largest-first, as the same column would in a table
    // (`web.md` 9.4); it used to keep whatever direction Name had.
    fireEvent.change(sortBy, { target: { value: "total" } });
    // Descending: 9, 5, 1, 0.
    expect(listedNames()).toEqual(["Salary", "Groceries", "Rent", "Unused"]);

    fireEvent.change(sortBy, { target: { value: "staged" } });
    // Descending: 7, 1, 0, 0. Ties fall back to name.
    expect(listedNames()).toEqual(["Salary", "Groceries", "Rent", "Unused"]);

    fireEvent.change(sortBy, { target: { value: "committed" } });
    // Descending: 4, 2, 1, 0.
    expect(listedNames()).toEqual(["Groceries", "Salary", "Rent", "Unused"]);
  });

  it("asks the server for archived rows rather than filtering them out here", async () => {
    const requested = stubCategories([groceries]);
    renderCategories();
    expect(await screen.findByText("Groceries")).toBeInTheDocument();
    expect(requested).toEqual([""]);

    fireEvent.click(screen.getByRole("checkbox", { name: /Show archived/ }));
    await screen.findByText("Groceries");
    expect(requested).toContain("?includeArchived=true");
  });
});

/**
 * Putting a category in a group.
 *
 * The control existed before this: a "Group" select inside the edit modal,
 * behind a pencil icon whose only label was "Edit Groceries". Nothing on the
 * page said a category had a group, nothing on the Groups panel led to one, and
 * the reasonable conclusion — the one that was reported — was that groups
 * cannot be filled at all. None of that was reachable by a test either, because
 * nothing in this file mentioned a group.
 */
describe("filing a category under a group", () => {
  it("offers the group on the row, and says which one it is already in", async () => {
    stubCategories([{ ...groceries, groupId: household.id }, rent], { groups: [household] });
    renderCategories();
    await screen.findByText("Groceries");

    expect(screen.getByLabelText("Group of Groceries")).toHaveValue(household.id);
    expect(screen.getByLabelText("Group of Rent")).toHaveValue("");
  });

  it("sends the group and the version it was read at", async () => {
    stubCategories([groceries], { groups: [household] });
    renderCategories();
    await screen.findByText("Groceries");

    fireEvent.change(screen.getByLabelText("Group of Groceries"), {
      target: { value: household.id },
    });

    await waitFor(() => expect(writes.some((one) => one.method === "PUT")).toBe(true));
    const write = writes.find((one) => one.method === "PUT");
    expect(write?.path).toBe(`/api/v1/categories/${groceries.id}`);
    expect(write?.body["groupId"]).toBe(household.id);
    // Without it the write is a lost update waiting for two tabs.
    expect(write?.body["expectedVersion"]).toBe(groceries.version);
  });

  it("clears a group with null rather than by leaving the field out", async () => {
    stubCategories([{ ...groceries, groupId: household.id }], { groups: [household] });
    renderCategories();
    await screen.findByText("Groceries");

    fireEvent.change(screen.getByLabelText("Group of Groceries"), { target: { value: "" } });

    await waitFor(() => expect(writes.some((one) => one.method === "PUT")).toBe(true));
    const write = writes.find((one) => one.method === "PUT");
    // The server reads an absent key as "leave the group alone", so omitting it
    // would silently do nothing at all.
    expect(write?.body).toHaveProperty("groupId", null);
  });

  it("files a new category on the way in", async () => {
    stubCategories([groceries], { groups: [household] });
    renderCategories();
    await screen.findByText("Groceries");

    fireEvent.change(screen.getByLabelText("Category name"), { target: { value: "Water" } });
    fireEvent.change(screen.getByLabelText("Category group"), { target: { value: household.id } });
    fireEvent.click(screen.getByRole("button", { name: /Add category/ }));

    // `create_category` has always taken a groupId. Until this the browser did
    // not send one, which made it a request field only an agent could set.
    await waitFor(() => expect(writes.some((one) => one.path === "/api/v1/categories")).toBe(true));
    const write = writes.find((one) => one.path === "/api/v1/categories");
    expect(write?.body).toMatchObject({ name: "Water", groupId: household.id });
  });

  it("says the groups could not be read rather than that there are none", async () => {
    stubCategories([groceries], { groups: "error" });
    renderCategories();
    await screen.findByText("Groceries");

    // The failure used to render as "No groups yet." beside a picker offering
    // only "No group" — indistinguishable from a product that cannot group.
    expect(await screen.findByText(/^Your category groups did not load/)).toBeInTheDocument();
    expect(screen.queryByText("No groups yet.")).toBeNull();
  });
});

/**
 * `web.md` 12.3: only the work that is running spins. Add category shares its
 * mutation with every row's change, and asked only whether it was pending, so
 * filing a row under a group drew "Working…" on the create button.
 */
describe("the create buttons while a row's change is in flight", () => {
  /** Every request answered at once, except the one write held until released. */
  function holdWrites() {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), window.location.origin);
        if (url.pathname === "/api/v1/categories/duplicates") return Response.json([]);
        if (url.pathname === "/api/v1/category-groups") return Response.json([household]);
        if (url.pathname === "/api/v1/categories/summaries") return Response.json([groceries]);
        await held;
        return Response.json({ ...groceries, id: "written", method: init?.method });
      }),
    );
    return () => release();
  }

  it("holds Add category without drawing it as working", async () => {
    const release = holdWrites();
    renderCategories();
    await screen.findByText("Groceries");

    fireEvent.change(screen.getByLabelText("Group of Groceries"), {
      target: { value: household.id },
    });

    const add = screen.getByRole("button", { name: /Add category/ });
    await waitFor(() => expect(add).toBeDisabled());
    expect(add).not.toHaveAttribute("aria-busy");
    expect(add).not.toHaveTextContent("Working");
    release();
    await waitFor(() => expect(add).toBeEnabled());
  });

  it("draws it as working for its own press, and keeps focus on it", async () => {
    const release = holdWrites();
    renderCategories();
    await screen.findByText("Groceries");

    fireEvent.change(screen.getByLabelText("Category name"), { target: { value: "Water" } });
    const add = screen.getByRole("button", { name: /Add category/ });
    add.focus();
    fireEvent.click(add);

    await waitFor(() => expect(add).toHaveAttribute("aria-busy", "true"));
    // Working is `aria-disabled`, never `disabled`, so focus stays where it was.
    expect(add).toBeEnabled();
    expect(add).toHaveFocus();
    release();
    await waitFor(() => expect(add).not.toHaveAttribute("aria-busy"));
  });
});

/**
 * A server that holds these and answers each write as it is told to, so the
 * page is read against what a refusal or a save really leaves behind.
 */
function serveCategories(
  state: { categories: CategorySummary[]; groups: CategoryGroup[] },
  answer: (path: string, method: string, body: Record<string, unknown>) => Response,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if (init?.method && init.method !== "GET") {
        const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        writes.push({ path: pathname, method: init.method, body });
        return answer(pathname, init.method, body);
      }
      if (pathname === "/api/v1/category-groups") return Response.json(state.groups);
      if (pathname === "/api/v1/categories/summaries") return Response.json(state.categories);
      return Response.json([]);
    }),
  );
}

const refusal = (message: string) =>
  Response.json({ error: { code: "DUPLICATE", message } }, { status: 409 });

/**
 * The dialog used to close on the press, so a name already taken threw away the
 * kind and the group chosen beside it, and the refusal was read on a row that
 * said nothing of what had been asked for.
 */
describe("editing a category in its dialog", () => {
  const editDialog = () => screen.queryByRole("dialog", { name: /Edit category/, hidden: true });
  const openGroceries = async () => {
    renderCategories();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Groceries" }));
    return within(editDialog()!);
  };

  it("stays open with what was typed when the server refuses it", async () => {
    serveCategories({ categories: [groceries, rent], groups: [household] }, () =>
      refusal("A category called Rent already exists."),
    );
    const dialog = await openGroceries();
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "rent" } });
    fireEvent.change(dialog.getByLabelText(/Applies to/), { target: { value: "both" } });
    fireEvent.change(dialog.getByLabelText(/^Group/), { target: { value: household.id } });
    fireEvent.submit(dialog.getByLabelText("Name").closest("form")!);

    expect(await dialog.findByText("A category called Rent already exists.")).toBeInTheDocument();
    // Said once, and where it was asked.
    expect(screen.getAllByText(/already exists/)).toHaveLength(1);
    expect(dialog.getByLabelText("Name")).toHaveValue("rent");
    expect(dialog.getByLabelText(/Applies to/)).toHaveValue("both");
    expect(dialog.getByLabelText(/^Group/)).toHaveValue(household.id);

    // Given up on, it is over: the next one opened says nothing of it.
    fireEvent.click(dialog.getByRole("button", { name: "Cancel", hidden: true }));
    expect(screen.queryByText(/already exists/)).not.toBeInTheDocument();
  });

  it("closes when the save has worked, and leaves a name half typed elsewhere alone", async () => {
    const state = { categories: [groceries, rent], groups: [] as CategoryGroup[] };
    serveCategories(state, () => {
      state.categories = [{ ...groceries, name: "Food", version: 2 }, rent];
      return Response.json({ ...groceries, name: "Food", version: 2 });
    });
    renderCategories();
    fireEvent.change(await screen.findByLabelText("Category name"), { target: { value: "Wat" } });
    fireEvent.click(await screen.findByRole("button", { name: "Edit Groceries" }));
    const name = within(editDialog()!).getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Food" } });
    fireEvent.submit(name.closest("form")!);

    expect(await screen.findByText("Food")).toBeInTheDocument();
    await waitFor(() => expect(editDialog()?.hasAttribute("open") ?? false).toBe(false));
    expect(screen.getByLabelText("Category name")).toHaveValue("Wat");
  });
});

describe("a group's name, edited where it stands", () => {
  const pets: CategoryGroup = {
    ...household,
    id: "88888888-8888-4888-8888-888888888888",
    name: "Pets",
    policy: "standalone",
    categoryCount: 3,
  };

  it("saves on Enter and keeps focus on the field", async () => {
    const state = { categories: [groceries], groups: [household] };
    serveCategories(state, (_path, _method, body) => {
      state.groups = [{ ...household, name: String(body["name"]), version: 2 }];
      return Response.json(state.groups[0]);
    });
    renderCategories();
    const field = await screen.findByLabelText("Name of Household");
    field.focus();
    fireEvent.change(field, { target: { value: "Home" } });
    fireEvent.keyDown(field, { key: "Enter" });

    const saved = await screen.findByLabelText("Name of Home");
    expect(saved).toHaveValue("Home");
    expect(saved).toHaveFocus();
    // And leaving it is not a second rename.
    fireEvent.blur(saved);
    expect(writes).toHaveLength(1);
  });

  it("does not ask twice when the field is left before the answer comes", async () => {
    const state = { categories: [groceries], groups: [household] };
    serveCategories(state, () => refusal("A group called Pets already exists."));
    renderCategories();
    const field = await screen.findByLabelText("Name of Household");
    fireEvent.change(field, { target: { value: "pets" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.blur(field);
    await screen.findByText(/A group called Pets already exists\./);
    expect(writes).toHaveLength(1);
  });

  it("sends one rename for Enter pressed twice, and another once that is answered", async () => {
    const state = { categories: [groceries], groups: [household] };
    serveCategories(state, (_path, _method, body) => {
      if (writes.length === 1) return refusal("A group called Pets already exists.");
      state.groups = [{ ...household, name: String(body["name"]), version: 2 }];
      return Response.json(state.groups[0]);
    });
    renderCategories();
    const field = await screen.findByLabelText("Name of Household");
    fireEvent.change(field, { target: { value: "Pets" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText(/A group called Pets already exists\./);
    expect(writes).toHaveLength(1);

    fireEvent.keyDown(field, { key: "Enter" });
    expect(await screen.findByLabelText("Name of Pets")).toHaveValue("Pets");
    expect(writes).toHaveLength(2);
  });

  it("keeps a refused name to be changed, and Escape puts the stored one back", async () => {
    serveCategories({ categories: [groceries], groups: [household, pets] }, () =>
      refusal("A group called Pets already exists."),
    );
    renderCategories();
    const field = await screen.findByLabelText("Name of Household");
    fireEvent.change(field, { target: { value: "pets" } });
    fireEvent.keyDown(field, { key: "Enter" });

    await waitFor(() =>
      expect(field).toHaveAccessibleDescription(
        "“Household” was not renamed. A group called Pets already exists.",
      ),
    );
    expect(field).toHaveValue("pets");
    expect(field).toHaveAttribute("aria-invalid", "true");

    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(field).not.toHaveAttribute("aria-invalid"));
    expect(field).toHaveValue("Household");
    expect(screen.queryByText(/was not renamed/)).not.toBeInTheDocument();
  });

  /** A list the browser holds whole is sorted here, by any column it shows. */
  it("sorts the groups by any of their columns", async () => {
    stubCategories([groceries], { groups: [household, pets] });
    renderCategories();
    await screen.findByLabelText("Name of Household");
    const names = () =>
      screen.getAllByLabelText(/^Name of/).map((field) => (field as HTMLInputElement).value);
    expect(names()).toEqual(["Household", "Pets"]);
    fireEvent.click(screen.getByRole("button", { name: /^Categories/ }));
    expect(names()).toEqual(["Pets", "Household"]);
    fireEvent.click(screen.getByRole("button", { name: /^Budgeted as/ }));
    // "Adds up its categories' budgets" before "Has a budget of its own".
    expect(names()).toEqual(["Household", "Pets"]);
  });

  it("sorts the categories by the group they are in, and those in none last", async () => {
    stubCategories(
      [groceries, { ...rent, groupId: pets.id }, { ...unused, groupId: household.id }],
      {
        groups: [household, pets],
      },
    );
    renderCategories();
    await screen.findByText("Groceries");
    fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "group" } });
    expect(listedNames()).toEqual(["Unused", "Rent", "Groceries"]);
  });
});

/**
 * The count beside a name is of everything ever filed there, and the link kept
 * whatever range the page was opened with, so it opened on a shorter list.
 */
it("opens a category over all time, because that is what its count is of", async () => {
  stubCategories([groceries]);
  renderCategories();
  expect(await screen.findByRole("link", { name: "Groceries" })).toHaveAttribute(
    "href",
    `/categories/${groceries.id}?preset=all-time`,
  );
});

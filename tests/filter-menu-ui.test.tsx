// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilterMenu, MenuButton, SetFilter, type SetOption } from "../src/client/SetFilter.js";

/**
 * A filter by any number of accounts, and the menu it is drawn as. A native
 * select picks one, and one with `multiple` is a scrolling box that loses
 * everything on a press without a modifier key.
 */
afterEach(cleanup);

const options: SetOption[] = [
  { id: "a", name: "Checking" },
  { id: "b", name: "Savings" },
  { id: "c", name: "Old card", note: "archived" },
];

function Harness({
  start = [],
  loading = false,
  error = null,
  onChange = () => undefined,
}: {
  start?: string[];
  loading?: boolean;
  error?: Error | null;
  onChange?: (ids: string[]) => void;
}) {
  const [chosen, setChosen] = useState(start);
  return (
    <QueryClientProvider client={new QueryClient()}>
      <SetFilter
        noun={{ one: "account", many: "accounts" }}
        options={loading || error ? [] : options}
        chosen={chosen}
        onChange={(ids) => {
          setChosen(ids);
          onChange(ids);
        }}
        loading={loading}
        error={error}
      />
      <button type="button">After</button>
    </QueryClientProvider>
  );
}
const trigger = () => screen.getByRole("button", { name: /^Filter by account/ });

describe("filtering by several accounts", () => {
  it("says what it is set to while it is shut", () => {
    render(<Harness />);
    expect(trigger()).toHaveAccessibleName("Filter by account: All accounts");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("checkbox", { name: "Savings" }));
    expect(trigger()).toHaveTextContent("Savings");
    fireEvent.click(screen.getByRole("checkbox", { name: "Checking" }));
    expect(trigger()).toHaveTextContent("2 accounts");
  });

  it("adds, takes away and clears, and stays open while boxes are ticked", () => {
    const changed = vi.fn();
    render(<Harness onChange={changed} />);
    fireEvent.click(trigger());
    fireEvent.click(screen.getByRole("checkbox", { name: "Savings" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Old card\s*\(archived\)/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Savings" }));
    expect(changed.mock.calls.map(([ids]) => ids as string[])).toEqual([["b"], ["b", "c"], ["c"]]);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "Show all accounts" }));
    expect(changed).toHaveBeenLastCalledWith([]);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveFocus();
  });

  /** Left out of the list, it would go on narrowing the page with nothing to untick. */
  it("lists an account that has been deleted, so it can be let go", () => {
    render(<Harness start={["gone"]} />);
    expect(trigger()).toHaveTextContent("A deleted account");
    fireEvent.click(trigger());
    const box = screen.getByRole("checkbox", { name: "A deleted account" });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(trigger()).toHaveTextContent("All accounts");
  });

  it("calls nothing deleted while the list has not arrived, or did not", () => {
    render(<Harness start={["a"]} loading />);
    expect(trigger()).toHaveTextContent("One account");
    fireEvent.click(trigger());
    expect(screen.getByRole("status")).toHaveTextContent("Loading accounts…");
    cleanup();
    render(<Harness start={["a"]} error={new Error("The server is away.")} />);
    fireEvent.click(trigger());
    expect(screen.getByRole("alert")).toHaveTextContent("The server is away.");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});

describe("the menu a filter opens", () => {
  it("closes on Escape and gives focus back to what opened it", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    screen.getByRole("checkbox", { name: "Savings" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it("closes when focus or a press goes elsewhere, and leaves focus there", () => {
    render(<Harness />);
    const after = screen.getByRole("button", { name: "After" });
    fireEvent.click(trigger());
    after.focus();
    fireEvent.focusIn(after);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(after).toHaveFocus();

    fireEvent.click(trigger());
    fireEvent.pointerDown(screen.getByRole("checkbox", { name: "Savings" }));
    expect(screen.getByRole("checkbox", { name: "Savings" })).toBeInTheDocument();
    fireEvent.pointerDown(after);
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  /** A dialog takes note of where focus was as it opens, and hands it back there. */
  it("has focus back on its button before an item does anything", () => {
    let held: Element | null = null;
    render(
      <FilterMenu label="Saved filters" summary="Saved filters">
        <MenuButton onPress={() => (held = document.activeElement)}>Rename</MenuButton>
      </FilterMenu>,
    );
    const opener = screen.getByRole("button", { name: "Saved filters" });
    fireEvent.click(opener);
    const item = screen.getByRole("button", { name: "Rename" });
    item.focus();
    fireEvent.click(item);
    expect(held).toBe(opener);
  });

  it("puts its list where the button says it is", () => {
    render(<Harness />);
    fireEvent.click(trigger());
    const popover = document.getElementById(trigger().getAttribute("aria-controls")!)!;
    expect(within(popover).getAllByRole("checkbox")).toHaveLength(options.length);
  });
});

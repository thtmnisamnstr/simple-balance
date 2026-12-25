// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Field } from "../src/client/components.js";
import { MoneyInput } from "../src/client/MoneyInput.js";
import type { DecimalSeparator } from "../src/shared/amounts.js";

const locale = vi.hoisted(() => ({ own: "." as DecimalSeparator }));
vi.mock("../src/client/money.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/client/money.js")>()),
  ownDecimalSeparator: () => locale.own,
}));

afterEach(() => {
  cleanup();
  locale.own = ".";
});

/**
 * A form around one field, because half of what the field does is refuse to be
 * sent. `held` is the last value the form was handed, which is what it would
 * save and what every total beside it adds up.
 */
function Form({
  opened = "",
  signed,
  onSend = () => {},
}: {
  opened?: string;
  signed?: boolean;
  onSend?: (amount: string) => void;
}) {
  const [amount, setAmount] = useState(opened);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSend(amount);
      }}
    >
      <Field label="Amount" hint="What it cost.">
        <MoneyInput required value={amount} onChange={setAmount} signed={signed} />
      </Field>
      <output aria-label="held">{amount}</output>
      <button type="button" onClick={() => setAmount("99.00")}>
        Use a template
      </button>
      <button type="submit">Save</button>
    </form>
  );
}

const field = () => screen.getByLabelText<HTMLInputElement>("Amount");
const held = () => screen.getByLabelText("held").textContent;
const type = (value: string) => fireEvent.change(field(), { target: { value } });

describe("typing an amount of money", () => {
  it("keeps what was typed on screen and hands up the plain amount", () => {
    render(<Form />);
    type("1.234,56");
    expect(field()).toHaveValue("1.234,56");
    expect(held()).toBe("1234.56");
    expect(field()).toBeValid();
  });

  it("asks which was meant once the field is left, and sends neither until told", () => {
    const sent = vi.fn();
    render(<Form onSend={sent} />);
    type("1,234");
    // On the way to "1,234.56" is not a question yet.
    expect(screen.queryByText(/two ways/)).toBeNull();
    fireEvent.blur(field());
    expect(field()).toHaveAccessibleDescription(/“1,234” can be read two ways\./);
    // The hint was there first and still is.
    expect(field()).toHaveAccessibleDescription(/What it cost\./);
    expect(field()).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(sent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Use 1.234" }));
    expect(held()).toBe("1.234");
    expect(field()).toBeValid();
    expect(field()).toHaveFocus();
    expect(screen.queryByText(/two ways/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(sent).toHaveBeenCalledWith("1.234");
  });

  it("offers the thousands with cents, so the answer reads one way", () => {
    render(<Form />);
    type("1,234");
    fireEvent.blur(field());
    fireEvent.click(screen.getByRole("button", { name: "Use 1234.00" }));
    expect(field()).toHaveValue("1234.00");
    expect(held()).toBe("1234");
  });

  /**
   * Somebody whose keyboard writes a comma types a thousand as "1.234", and that
   * is also how every amount here is stored. Handed up as typed it would be saved
   * as one and a bit with nothing asked.
   */
  it("asks about a point where a comma is the person's own mark", () => {
    locale.own = ",";
    render(<Form />);
    type("1.234");
    expect(held()).not.toBe("1.234");
    fireEvent.blur(field());
    expect(screen.getByRole("button", { name: "Use 1,234" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use 1234,00" }));
    expect(field()).toHaveValue("1234,00");
    expect(held()).toBe("1234");
  });

  it("judges what is typed and never what the form opened with", () => {
    locale.own = ",";
    render(<Form opened="1.234" />);
    fireEvent.blur(field());
    expect(field()).toBeValid();
    expect(screen.queryByText(/two ways/)).toBeNull();
  });

  it("gives way to a value the form puts there", () => {
    render(<Form />);
    type("1,234");
    fireEvent.click(screen.getByRole("button", { name: "Use a template" }));
    expect(field()).toHaveValue("99.00");
    expect(field()).toBeValid();
    expect(screen.queryByText(/two ways/)).toBeNull();
  });

  it("says what is wrong with something that is not an amount", () => {
    render(<Form />);
    type("lots");
    fireEvent.blur(field());
    expect(field()).toHaveAccessibleDescription(
      /“lots” is not an amount\. Write it like 1234\.56\./,
    );
    expect(field()).toBeInvalid();
    type("");
    fireEvent.blur(field());
    // Blank is the browser's own "fill in this field", said by `required`.
    expect(screen.queryByText(/is not an amount/)).toBeNull();
    expect(field()).toBeInvalid();
  });

  it("refuses more digits than the ledger holds rather than losing them", () => {
    render(<Form />);
    type("0.1234567890123456789");
    expect(field()).toBeInvalid();
  });

  it("takes a minus sign only where an amount may be below zero", () => {
    render(<Form />);
    type("-8,40");
    fireEvent.blur(field());
    expect(field()).toHaveAccessibleDescription(/Leave out the minus sign\./);
    cleanup();
    render(<Form signed />);
    type("-8,40");
    expect(field()).toBeValid();
    expect(held()).toBe("-8.40");
  });
});

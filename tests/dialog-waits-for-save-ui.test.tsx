// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, Modal } from "../src/client/components.js";

/**
 * A save outlives the dialog it was pressed in. Closed over one, the dialog took
 * with it the only place the refusal could be read: the entry was not there, and
 * nothing said why.
 */
afterEach(cleanup);

function Dialog({ onClose, onOther }: { onClose: () => void; onOther: () => void }) {
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState(false);
  return (
    <>
      <button onClick={() => (setSaving(false), setRefused(true))}>The server refuses</button>
      <Modal
        open
        onClose={onClose}
        title="Add a transaction"
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="secondary" onClick={onOther}>
              Stage for review
            </Button>
            <Button loading={saving} onClick={() => setSaving(true)}>
              Commit transaction
            </Button>
          </>
        }
      >
        {refused ? <p>That account is archived.</p> : <p>Amount</p>}
      </Modal>
    </>
  );
}

describe("a dialog with a save running in it", () => {
  const start = () => {
    const onClose = vi.fn();
    const onOther = vi.fn();
    render(<Dialog onClose={onClose} onOther={onOther} />);
    return { onClose, onOther };
  };
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const escape = () => {
    const event = new Event("cancel", { cancelable: true });
    fireEvent(screen.getByRole("dialog"), event);
    return event;
  };

  it("is not closed by Close, Cancel or Escape until the answer is in", () => {
    const { onClose, onOther } = start();
    press("Commit transaction");
    press("Close");
    press("Cancel");
    press("Stage for review");
    expect(escape().defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(onOther).not.toHaveBeenCalled();
    // Held as a button at work is, so none of them drops the focus it has.
    for (const name of ["Close", "Cancel", "Stage for review"]) {
      const button = screen.getByRole("button", { name });
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toBeEnabled();
    }

    press("The server refuses");
    expect(screen.getByText("That account is archived.")).toBeInTheDocument();
    press("Cancel");
    expect(onClose).toHaveBeenCalledTimes(1);
    press("Close");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("stays when the browser closes it anyway, as it does on a second Escape", () => {
    const { onClose } = start();
    press("Commit transaction");
    const dialog = screen.getByRole("dialog") as HTMLDialogElement;
    dialog.close();
    expect(dialog).toHaveAttribute("open");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes at once while nothing is running", () => {
    const { onClose } = start();
    escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

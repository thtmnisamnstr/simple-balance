// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Modal } from "../src/client/components.js";

const close = HTMLDialogElement.prototype.close;

describe("a dialog opened again as the last one closes", () => {
  beforeEach(() => {
    // As a browser does it: closed at once, and said so in a later task.
    HTMLDialogElement.prototype.close = function later() {
      this.removeAttribute("open");
      setTimeout(() => this.dispatchEvent(new Event("close")));
    };
  });
  afterEach(() => {
    cleanup();
    HTMLDialogElement.prototype.close = close;
  });

  const modal = (open: boolean, onClose: () => void) => (
    <Modal open={open} title="Edit account" onClose={onClose}>
      A form
    </Modal>
  );
  const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("stays open", async () => {
    const onClose = vi.fn();
    const { rerender } = render(modal(true, onClose));
    rerender(modal(false, onClose));
    rerender(modal(true, onClose));
    await settled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toHaveAttribute("open");
  });

  it("still says so when the browser closed it", async () => {
    const onClose = vi.fn();
    render(modal(true, onClose));
    screen.getByRole<HTMLDialogElement>("dialog").close();
    await settled();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

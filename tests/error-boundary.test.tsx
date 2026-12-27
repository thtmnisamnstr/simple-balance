// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClientError } from "../src/client/api.js";
import { ErrorBoundary, PageBoundary } from "../src/client/error-boundary.js";
import { BrowserRouter, Link, Route, Routes } from "../src/client/router.js";

/**
 * A render throw must not blank the page.
 *
 * Before this boundary existed one bad render unmounted the whole tree and left
 * white — no message, no way back, and nothing saying whether the ledger was
 * affected. That last part is why the copy says so explicitly: somebody whose
 * accounting app just vanished wants to know their money is still there before
 * they want anything else.
 */
function Boom({ error }: { error: Error }): never {
  throw error;
}

// React logs a caught render error to the console on purpose. Silencing it here
// keeps a passing run readable; the boundary's own logging is asserted below.
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  consoleError.mockRestore();
  cleanup();
});

describe("the error boundary", () => {
  it("shows the children when nothing throws", () => {
    render(
      <ErrorBoundary>
        <p>All well</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("All well")).toBeInTheDocument();
  });

  it("catches a render throw and says the data is safe", () => {
    render(
      <ErrorBoundary>
        <Boom error={new Error("kaboom")} />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(/Your data is safe/)).toBeInTheDocument();
    // The raw message is a stack-trace fragment, not a sentence for a person.
    expect(screen.queryByText(/kaboom/)).not.toBeInTheDocument();
  });

  it("shows an API error's own sentence, because somebody wrote it to be read", () => {
    render(
      <ErrorBoundary>
        <Boom error={new ApiClientError("VALIDATION_ERROR", "A budget cannot be negative.")} />
      </ErrorBoundary>,
    );
    expect(screen.getByText("A budget cannot be negative.")).toBeInTheDocument();
  });

  it("offers a way back", () => {
    render(
      <ErrorBoundary>
        <Boom error={new Error("kaboom")} />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Overview" })).toHaveAttribute("href", "/");
  });

  it("retries, and shows the children again when the throw has stopped", () => {
    let shouldThrow = true;
    function Sometimes() {
      if (shouldThrow) throw new Error("kaboom");
      return <p>Recovered</p>;
    }
    render(
      <ErrorBoundary>
        <Sometimes />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeInTheDocument();
    shouldThrow = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Recovered")).toBeInTheDocument();
  });

  it("logs what it caught", () => {
    render(
      <ErrorBoundary>
        <Boom error={new Error("kaboom")} />
      </ErrorBoundary>,
    );
    expect(consoleError).toHaveBeenCalledWith(
      "Unhandled render error",
      expect.objectContaining({ message: "kaboom" }),
      expect.anything(),
    );
  });
});

/**
 * The boundary around a page, which has what it takes to recover from the throw:
 * the answer the page threw on, and somewhere else to go.
 */
describe("the boundary around the page", () => {
  type Answers = { name?: string }[];
  function Fragile({ answers }: { answers: Answers }) {
    const { data } = useQuery({
      queryKey: ["fragile"],
      queryFn: () => Promise.resolve(answers.shift() ?? { name: "Nothing left" }),
      staleTime: Infinity,
    });
    return data === undefined ? <p>Loading</p> : <p>{data.name!.toUpperCase()}</p>;
  }
  function Pages({ answers }: { answers: Answers }) {
    return (
      <QueryClientProvider client={new QueryClient()}>
        <BrowserRouter>
          <nav>
            <Link to="/other">Other page</Link>
          </nav>
          <PageBoundary>
            <Routes>
              <Route path="/other" element={<p>The other page</p>} />
              <Route path="*" element={<Fragile answers={answers} />} />
            </Routes>
          </PageBoundary>
        </BrowserRouter>
      </QueryClientProvider>
    );
  }
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("asks for the page's data again rather than showing it the same answer", async () => {
    render(<Pages answers={[{}, { name: "here" }]} />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("HERE")).toBeInTheDocument();
  });

  it("leaves the way to every other page working", async () => {
    render(<Pages answers={[{}]} />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "Other page" }));
    expect(await screen.findByText("The other page")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

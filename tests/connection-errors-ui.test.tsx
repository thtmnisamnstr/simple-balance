// @vitest-environment jsdom

import { QueryClientProvider, QueryObserver, useMutation, useQuery } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/client/App.js";
import { api, ApiClientError, json, writeDidNotHappen } from "../src/client/api.js";
import { ReadFailures } from "../src/client/components.js";
import { createQueryClient } from "../src/client/query-client.js";
import { BrowserRouter } from "../src/client/router.js";

/**
 * What a person is told, and what the app does next, when a request goes wrong.
 *
 * Three things go wrong and they need three different next steps: nothing
 * answered, something answered too late, or the server said no. Only the last of
 * them says whether a save happened, and only the first two are worth asking
 * again.
 */
const session = {
  user: { id: "u", name: "Sam", email: "sam@example.com" },
  preferences: { userId: "u", timezone: "UTC", defaultCurrency: "USD", chosen: true },
  auth: {
    localEnabled: true,
    localPasswordConfigured: true,
    googleEnabled: false,
    googleLinked: false,
  },
  entitlements: { billing: false },
};
const options = {
  mode: "local",
  localEnabled: true,
  googleEnabled: false,
  localRegistrationOpen: false,
  minimumPasswordLength: 12,
};
const refusal = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

type Answer = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
let asked: string[] = [];
let answer: Answer = () => undefined;

beforeEach(() => {
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin);
      asked.push(`${init?.method ?? "GET"} ${url.pathname}`);
      const given = await answer(url, init);
      if (given) return given;
      if (url.pathname === "/api/auth/methods") return Response.json(options);
      if (url.pathname === "/api/v1/session") return Response.json(session);
      return Response.json([]);
    }),
  );
});
afterEach(() => {
  cleanup();
  answer = () => undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const failure = async (init?: RequestInit) =>
  api("/api/v1/accounts", init).then(
    () => expect.unreachable("the request was expected to fail"),
    (error: unknown) => error as ApiClientError,
  );
const save = json({ name: "Checking" });

describe("the sentence for a request that went wrong", () => {
  it("says a save may not have happened when nothing answered", async () => {
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    const written = await failure(save);
    expect(written.message).toBe(
      "The server could not be reached, so this may not have been saved. Check your connection and try again.",
    );
    expect(writeDidNotHappen(written)).toBe(false);
    expect((await failure()).message).toBe(
      "The server could not be reached. Check your connection and try again.",
    );
  });

  it("says a slow answer is a different thing, and that the save may have happened", async () => {
    for (const late of [
      () => Promise.reject(new DOMException("signal timed out", "TimeoutError")),
      () => new Response("<h1>504</h1>", { status: 504 }),
    ]) {
      answer = late;
      const written = await failure(save);
      expect(written.message).toMatch(/took too long to answer, so this may or may not have been/);
      expect(writeDidNotHappen(written)).toBe(false);
    }
  });

  it("keeps the server's own sentence for a refusal, which did not happen", async () => {
    answer = () => refusal(409, "CONFLICT", "An account with that name exists.");
    const written = await failure(save);
    expect(written.message).toBe("An account with that name exists.");
    expect(written.status).toBe(409);
    expect(writeDidNotHappen(written)).toBe(true);
  });

  it("never shows what the browser or a proxy says", async () => {
    // HTTP/2 carries no status text, so this one used to be an empty alert.
    answer = () => new Response("<html>", { status: 502, statusText: "" });
    expect((await failure(save)).message).toMatch(
      /^The server is not answering \(error 502\), so this may not have been saved\./,
    );
    answer = () => new Response("<html>", { status: 200 });
    const unread = await failure(save);
    expect(unread.message).toMatch(/could not be read, so this may or may not have been saved/);
    expect(unread.message).not.toMatch(/token/i);
  });
});

describe("asking again", () => {
  const reads = async (given: Answer, machine = () => {}) => {
    answer = given;
    const client = createQueryClient();
    // As a page's provider does, which is what listens for "offline".
    client.mount();
    machine();
    const observer = new QueryObserver(client, {
      queryKey: ["accounts"],
      queryFn: () => api("/api/v1/accounts"),
      retryDelay: 0,
    });
    const stop = observer.subscribe(() => {});
    await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
    stop();
    client.unmount();
    return asked.filter((one) => one === "GET /api/v1/accounts").length;
  };

  it("does not repeat a request that was refused", async () => {
    expect(await reads(() => refusal(404, "NOT_FOUND", "Account not found"))).toBe(1);
  });

  it("repeats one that got no answer, once", async () => {
    expect(await reads(() => Promise.reject(new TypeError("Failed to fetch")))).toBe(2);
  });

  it("asks although the machine says it is offline, as a ledger on it needs no network", async () => {
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    try {
      const offline = () => void window.dispatchEvent(new Event("offline"));
      expect(await reads(() => Response.json([]), offline)).toBe(1);
    } finally {
      window.dispatchEvent(new Event("online"));
    }
  });

  it("offers it on the page, in one sentence for everything that did not load", async () => {
    let down = true;
    answer = (url) =>
      url.pathname.startsWith("/api/v1/")
        ? down
          ? Promise.reject(new TypeError("Failed to fetch"))
          : Response.json([url.pathname])
        : undefined;
    function Page() {
      const accounts = useQuery({
        queryKey: ["accounts"],
        queryFn: () => api<string[]>("/api/v1/accounts"),
        retry: false,
      });
      const categories = useQuery({
        queryKey: ["categories"],
        queryFn: () => api<string[]>("/api/v1/categories"),
        retry: false,
      });
      return (
        <main tabIndex={-1}>
          <ReadFailures
            reads={[
              ["accounts", accounts.error],
              ["categories", categories.error],
            ]}
          />
          <p>{accounts.data?.[0]}</p>
        </main>
      );
    }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Page />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/categories/));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("The server could not be reached.");
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("/api/v1/accounts")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a write whose refusal says the screen is out of date", () => {
  const readsAfter = async (given: Answer) => {
    answer = (url, init) => (init?.method === "POST" ? given(url, init) : undefined);
    function Page() {
      useQuery({ queryKey: ["accounts"], queryFn: () => api("/api/v1/accounts") });
      const change = useMutation({ mutationFn: () => api("/api/v1/transactions", save) });
      return (
        <>
          <button onClick={() => change.mutate()}>Save</button>
          <p>{change.error?.message}</p>
        </>
      );
    }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <Page />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(asked).toEqual(["GET /api/v1/accounts"]));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText(/\w/, { selector: "p" })).toBeInTheDocument());
    await act(async () => {});
    return asked.filter((one) => one === "GET /api/v1/accounts").length;
  };

  it("reads the page again where the row changed, or where nobody knows", async () => {
    expect(await readsAfter(() => refusal(409, "STALE_VERSION", "It changed."))).toBe(2);
    cleanup();
    asked = [];
    expect(await readsAfter(() => Promise.reject(new TypeError("Failed to fetch")))).toBe(2);
  });

  it("leaves it alone where the write was simply turned down", async () => {
    expect(await readsAfter(() => refusal(422, "VALIDATION_ERROR", "No."))).toBe(1);
  });
});

describe("the app when the session or the connection goes", () => {
  const open = async (address: string) => {
    window.history.replaceState(null, "", address);
    const client = createQueryClient();
    render(
      <QueryClientProvider client={client}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>,
    );
    await screen.findByRole("heading", { level: 1, name: "Tags" });
    return client;
  };

  it("shows the sign-in screen at the same address, and says what was lost", async () => {
    const client = await open("/tags?preset=all-time");
    // Signed out in another tab: every read is refused, and the session is gone.
    answer = (url) =>
      url.pathname === "/api/v1/session"
        ? Response.json(null)
        : url.pathname.startsWith("/api/v1/")
          ? refusal(401, "UNAUTHORIZED", "Sign in is required")
          : undefined;
    await act(() => client.refetchQueries({ queryKey: ["tags"] }));
    const said = await screen.findByText(/You are signed out\./);
    expect(said).toHaveTextContent("Anything you were typing was not saved.");
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Tags" })).toBeNull();
    expect(window.location.pathname + window.location.search).toBe("/tags?preset=all-time");
  });

  it("does not say so to somebody arriving", async () => {
    answer = (url) => (url.pathname === "/api/v1/session" ? Response.json(null) : undefined);
    window.history.replaceState(null, "", "/tags");
    render(
      <QueryClientProvider client={createQueryClient()}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/You are signed out/)).toBeNull();
  });

  it("keeps the page up when only the connection has gone", async () => {
    const client = await open("/tags");
    answer = () => Promise.reject(new TypeError("Failed to fetch"));
    await act(() => client.refetchQueries({ queryKey: ["session"] }));
    expect(screen.getByRole("heading", { level: 1, name: "Tags" })).toBeInTheDocument();
  });
});

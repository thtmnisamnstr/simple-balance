// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthConsent, samePagePath } from "../src/client/App.js";
import { BrowserRouter } from "../src/client/router.js";

function queryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
}

function renderConsent(search: string) {
  window.history.replaceState({}, "", `/oauth/consent${search}`);
  return render(
    <QueryClientProvider client={queryClient()}>
      <BrowserRouter>
        <OAuthConsent />
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

/**
 * The link that opens this screen is written by whoever wants consent, so
 * every claim it makes about the client and the access being granted has to
 * come back from the server instead.
 */
describe("the MCP consent screen", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/auth/oauth2/consent-request")) {
          return new Response(
            JSON.stringify({
              clientId: "real-client",
              clientName: "Some Unfamiliar Agent",
              scopes: ["ledger:read", "ledger:write"],
              redirectHost: "agent.example",
              redirectIsLoopback: false,
              accountEmail: "owner@example.com",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected fetch to ${url}`);
      }),
    );
  });

  it("shows the client and scopes the server resolved, not the ones in the link", async () => {
    renderConsent("?consent_code=abc&client_id=Claude%20Desktop&scope=ledger%3Aread");
    await waitFor(() => expect(screen.getByText("Some Unfamiliar Agent")).toBeInTheDocument());
    expect(screen.queryByText("Claude Desktop")).not.toBeInTheDocument();
    expect(screen.getByText(/ledger:write/)).toBeInTheDocument();
  });

  /**
   * Registration is open, so the name is whatever the client chose to call
   * itself, and the host is the part it cannot choose freely: it is where the
   * code goes. The account is there because a browser still signed in to one
   * person's ledger approves for that ledger, whoever started the connection.
   */
  it("names where approving sends the code, and whose ledger it grants", async () => {
    renderConsent("?consent_code=abc");
    await waitFor(() => expect(screen.getByText("agent.example")).toBeInTheDocument());
    expect(screen.getByText("owner@example.com")).toBeInTheDocument();
    expect(screen.getByText(/only if you recognize it/)).toBeInTheDocument();
    expect(screen.queryByText(/this computer/)).not.toBeInTheDocument();
  });

  it("says a loopback address is a program on this machine", async () => {
    vi.mocked(fetch).mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            clientId: "local-client",
            clientName: "Local Agent",
            scopes: ["ledger:read"],
            redirectHost: "127.0.0.1",
            redirectIsLoopback: true,
            accountEmail: "owner@example.com",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    renderConsent("?consent_code=abc");
    await waitFor(() => expect(screen.getByText("127.0.0.1")).toBeInTheDocument());
    expect(screen.getByText(/running on your own machine/)).toBeInTheDocument();
  });

  // A bundle newer than its server — the split deployment mid-rollout — gets
  // no account email, and must not render "the private ledger of ." for it.
  it("reads as it did before when the server names no account", async () => {
    vi.mocked(fetch).mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ clientId: "old", clientName: "Older Server", scopes: ["ledger:read"] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    renderConsent("?consent_code=abc");
    await waitFor(() => expect(screen.getByText("Older Server")).toBeInTheDocument());
    expect(screen.getByText(/your private ledger\./)).toBeInTheDocument();
    expect(screen.queryByText(/sends you back/)).not.toBeInTheDocument();
  });

  it("asks the server about the consent code and nothing else in the link", async () => {
    renderConsent("?consent_code=abc&client_id=Claude%20Desktop");
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    const [requested] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(requested)).toBe("/api/auth/oauth2/consent-request?consent_code=abc");
  });

  it("refuses to offer a decision when the link carries no consent code", async () => {
    renderConsent("?client_id=Claude%20Desktop&scope=ledger%3Aread");
    await waitFor(() => expect(screen.getByText(/not one this server issued/)).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Allow access/ })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    // An old link leads somewhere: this was a sentence with nothing to press.
    expect(screen.getByRole("button", { name: /^Go to / })).toBeEnabled();
  });

  it("keeps the name's own direction out of the sentence around it", async () => {
    renderConsent("?consent_code=abc");
    const name = await screen.findByText("Some Unfamiliar Agent");
    expect(name.tagName).toBe("BDI");
  });
});

/** The screen for one request, and what it sends when somebody answers. */
async function asked(
  request: Record<string, unknown>,
  refusal = () => Response.json({ message: "Not today." }, { status: 400 }),
) {
  const sent: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/auth/oauth2/consent-request")) {
        return Response.json({ clientId: "agent", clientName: "Kitchen agent", ...request });
      }
      sent.push(JSON.parse(String(init?.body)));
      // Refused, so the screen stays: approving would leave the page.
      return refusal();
    }),
  );
  renderConsent("?consent_code=abc");
  await screen.findByRole("button", { name: "Allow access" });
  return {
    sent,
    async allow() {
      fireEvent.click(screen.getByRole("button", { name: "Allow access" }));
      await screen.findByText("Not today.");
    },
  };
}

describe("an answer that did not go through", () => {
  it.each([
    [
      "the envelope alone",
      () =>
        Response.json({ error: { code: "X", message: "The database is down." } }, { status: 500 }),
      "The database is down.",
    ],
    [
      "a proxy's page",
      () => new Response("<html>Bad Gateway</html>", { status: 502 }),
      "Your answer did not go through. Try again in a moment.",
    ],
  ])("says why where the refusal is %s", async (_shape, refusal, sentence) => {
    await asked({ scopes: ["ledger:read"], grantedScopes: null }, refusal);
    fireEvent.click(screen.getByRole("button", { name: "Allow access" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(sentence);
    expect(screen.getByRole("button", { name: "Allow access" })).toBeEnabled();
  });
});

describe("how much of what was asked is given", () => {
  const every = ["openid", "offline_access", "ledger:read", "ledger:stage", "ledger:write"];

  it("starts at reading and proposing, and names it as the place to", async () => {
    const { sent, allow } = await asked({ scopes: every, grantedScopes: null });
    const levels = screen.getAllByRole("radio");
    expect(levels).toHaveLength(3);
    const propose = screen.getByRole("radio", { name: /^Read and propose/ });
    expect(propose).toBeChecked();
    expect(propose).toHaveAccessibleName(/A good place to start\.$/);
    // The ledger is what the choice is about, so it is not listed again below.
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "openid — Confirm who you are",
    ]);
    await allow();
    expect(sent).toEqual([{ accept: true, consent_code: "abc", access: "ledger:stage" }]);
  });

  it("sends the level somebody chose", async () => {
    const { sent, allow } = await asked({ scopes: every, grantedScopes: null });
    fireEvent.click(screen.getByRole("radio", { name: /^Read, propose and write/ }));
    await allow();
    expect(sent).toMatchObject([{ access: "ledger:write" }]);
  });

  it("starts where the agent was left last time, and says when that is taken away", async () => {
    await asked({ scopes: every, grantedScopes: every });
    expect(screen.getByRole("radio", { name: /^Read, propose and write/ })).toBeChecked();
    expect(screen.queryByText(/It loses the rest/)).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /^Read only/ }));
    expect(screen.getByText(/It loses the rest/)).toBeInTheDocument();
  });

  it("never offers more than was asked, or a choice of one", async () => {
    await asked({ scopes: ["ledger:read", "ledger:stage"], grantedScopes: every });
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: /^Read and propose/ })).toBeChecked();
    // It asked for less than it has, and what is chosen here is all it keeps.
    expect(screen.getByText(/It loses the rest/)).toBeInTheDocument();
    cleanup();
    const { sent, allow } = await asked({ scopes: ["ledger:read"], grantedScopes: null });
    expect(screen.queryByText(/It loses the rest/)).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText(/See your accounts/)).toBeInTheDocument();
    await allow();
    expect(sent).toMatchObject([{ access: "ledger:read" }]);
  });

  // The server of the release before grants everything asked, whatever it is sent.
  it("offers no choice a server would not keep", async () => {
    const { sent, allow } = await asked({ scopes: every });
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText(/Change your books directly/)).toBeInTheDocument();
    await allow();
    expect(sent).toEqual([{ accept: true, consent_code: "abc" }]);
  });

  it("says how long the agent stays signed in", async () => {
    await asked({ scopes: every, grantedScopes: null });
    expect(screen.getByText(/until it goes 90 days without being used/)).toBeInTheDocument();
    cleanup();
    await asked({ scopes: ["ledger:read"], grantedScopes: null });
    expect(screen.getByText(/ends after one hour/)).toBeInTheDocument();
  });
});

describe("where signing in is allowed to land", () => {
  it.each(["/transactions", "/staged?page=2"])("keeps the path %s", (path) => {
    expect(samePagePath(path)).toBe(path);
  });

  it.each([
    "//elsewhere.example/steal",
    "/\\elsewhere.example/steal",
    "///elsewhere.example",
    "",
    "https://elsewhere.example",
  ])("sends %s to the overview instead", (path) => {
    expect(samePagePath(path)).toBe("/");
  });
});

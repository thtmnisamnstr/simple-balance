// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../src/client/api.js";
import App, { returnAddress } from "../src/client/App.js";
import SettingsPage from "../src/client/pages/SettingsPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";

// Mocked whole: the real client is a proxy, so it has no method to spy on.
const auth = vi.hoisted(() => ({
  signIn: { social: vi.fn() },
  signOut: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  changePassword: vi.fn(),
}));
vi.mock("../src/client/auth-client.js", () => ({ authClient: auth }));

const PROBLEM = "This could not be finished because of a problem on the server.";
/** As the library's client hands over a refusal that came as the envelope alone. */
const FAILED = {
  data: null,
  error: { status: 500, error: { code: "INTERNAL_ERROR", message: PROBLEM } },
};

/**
 * The screens somebody meets on the way in: signing in, choosing a password
 * from a reset link, and adding one to an account that never had one.
 */
const methods = {
  mode: "both",
  localEnabled: true,
  googleEnabled: true,
  localRegistrationOpen: true,
  passwordResetAvailable: true,
  minimumPasswordLength: 12,
};

function show(path: string, page = <App />, session: unknown = null, over: object = {}) {
  window.history.replaceState({}, "", path);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if (pathname === "/api/auth/methods") return Response.json({ ...methods, ...over });
      if (pathname === "/api/v1/session") return Response.json(session);
      if (pathname === "/api/v1/auth/local-password") return Response.json({});
      return Response.json([]);
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <BrowserRouter>
        <TimezoneProvider timezone="UTC">{page}</TimezoneProvider>
      </BrowserRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("where signing in goes back to", () => {
  const at = (address: string) => returnAddress(new URL(address, "https://books.example"));

  it("is the page it stands on, without the fragment that would stop it loading", () => {
    expect(at("/transactions?q=rent&page=2#main")).toBe("/transactions?q=rent&page=2");
    expect(at("/#main")).toBe("/");
    // Better Auth refuses to return to an address holding one.
    expect(at("/transactions?q=a\\b")).toBe("/transactions?q=a%5Cb");
  });

  it("is the authorization an agent started, whole, and never another site", () => {
    const asked = "client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&state=x";
    expect(at(`/sign-in?${asked}`)).toBe(`/api/auth/mcp/authorize?${asked}`);
    expect(at("/sign-in?auth_error=google")).toBe("/");
    expect(returnAddress({ pathname: "//elsewhere.example/steal", search: "" })).toBe("/");
  });
});

describe("signing in with Google", () => {
  it("says so when it could not start, and can be pressed again", async () => {
    auth.signIn.social.mockResolvedValue({
      data: null,
      error: { status: 403, message: "INVALID_CALLBACK_URL" },
    });
    show("/transactions#main");
    const button = await screen.findByRole("button", { name: "Continue with Google" });
    fireEvent.click(button);
    expect(await screen.findByText(/Google sign-in could not start/)).toBeInTheDocument();
    expect(screen.queryByText(/INVALID_CALLBACK_URL/)).toBeNull();
    expect(auth.signIn.social.mock.calls[0]![0]).toMatchObject({ callbackURL: "/transactions" });
    expect(button).toBeEnabled();
  });
});

describe("coming back from Google without being signed in", () => {
  const back = "/sign-in?auth_error=google";

  it("says a password account has to be connected first, which trying again never does", async () => {
    show(`${back}&error=account_not_linked`);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That Google account is not connected to an account here. Sign in with your password, then connect Google under Settings.",
    );
  });

  it("offers a password where one can be typed", async () => {
    show(back);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Google sign-in did not complete. Try again, or sign in with your email and password.",
    );
    expect(screen.getByText(/connect Google once in Settings/)).toBeInTheDocument();
  });

  it("offers none on a server that takes none", async () => {
    show(back, <App />, null, { mode: "google", localEnabled: false });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Google sign-in did not complete. Try again in a moment.",
    );
    expect(document.body).not.toHaveTextContent(/password|Settings/);
    cleanup();

    show(`${back}&error=account_not_linked`, <App />, null, {
      mode: "google",
      localEnabled: false,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Ask whoever runs this server.");
  });
});

/** The link in the mail opens a tab of its own, and somebody signs in there. */
describe("a tab an agent sent here, looked at again once signed in", () => {
  const session = {
    user: { id: "u1", name: "Ada", email: "ada@example.com" },
    preferences: { timezone: "UTC", defaultCurrency: "USD", chosen: true, theme: "system" },
    auth: { localEnabled: true, googleEnabled: true },
  };

  it("goes on to what the agent asked, and not to the Overview", async () => {
    show("/sign-in?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb", <App />, session);
    expect(await screen.findByText("Opening the request to connect…")).toBeInTheDocument();
    expect(window.location.search).toContain("client_id=abc");
    cleanup();

    show("/sign-in", <App />, session);
    expect(await screen.findByRole("navigation", { name: "Main navigation" })).toBeInTheDocument();
  });
});

describe("the panels that stand in for the sign-in form", () => {
  it("put the cursor in the address, going and coming back, and never on a load", async () => {
    show("/");
    const forgot = await screen.findByRole("button", { name: "Forgot your password?" });
    expect(document.body).toHaveFocus();
    fireEvent.click(forgot);
    expect(screen.getByRole("heading", { name: "Reset your password" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email address")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(screen.getByRole("heading", { name: "Sign in with your email" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email address")).toHaveFocus();
  });
});

describe("choosing a new password from a reset link", () => {
  it("says it is changed, and who that signed out, where focus lands", async () => {
    auth.resetPassword.mockResolvedValue({ data: {}, error: null });
    show("/reset-password?token=abc");
    for (const label of [/^New password/, "Confirm new password"]) {
      fireEvent.change(screen.getByLabelText(label), {
        target: { value: "a-password-long-enough" },
      });
    }
    fireEvent.submit(screen.getByLabelText("Confirm new password").closest("form")!);
    expect(await screen.findByRole("heading")).toHaveTextContent("Your password is changed.");
    const said = screen.getByRole("status");
    expect(said).toHaveTextContent(/^Sign in with the new password\. Every browser and agent/);
    expect(said).toHaveFocus();
  });

  it("puts a mismatch on the field it is about, and moves focus there", () => {
    show("/reset-password?token=abc");
    fireEvent.change(screen.getByLabelText(/^New password/), {
      target: { value: "first-password-long-enough" },
    });
    const confirm = screen.getByLabelText("Confirm new password");
    fireEvent.change(confirm, { target: { value: "second-password-long-enough" } });
    fireEvent.submit(confirm.closest("form")!);
    expect(confirm).toHaveAttribute("aria-invalid", "true");
    expect(confirm).toHaveAccessibleDescription("Passwords do not match");
    expect(confirm).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(auth.resetPassword).not.toHaveBeenCalled();
  });

  it("says why it was refused, which is not always the link", async () => {
    auth.resetPassword.mockResolvedValue(FAILED);
    show("/reset-password?token=abc");
    for (const label of [/^New password/, "Confirm new password"]) {
      fireEvent.change(screen.getByLabelText(label), {
        target: { value: "a-password-long-enough" },
      });
    }
    fireEvent.submit(screen.getByLabelText("Confirm new password").closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(PROBLEM);
  });

  it("does not promise a link that was not sent", async () => {
    auth.requestPasswordReset.mockResolvedValue({
      data: null,
      error: { status: 429, message: "Too many requests. Please try again later." },
    });
    show("/");
    fireEvent.click(await screen.findByRole("button", { name: "Forgot your password?" }));
    fireEvent.change(screen.getByLabelText("Email address"), {
      target: { value: "ada@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many requests.");
    expect(screen.queryByText(/is on its way/)).toBeNull();
  });
});

/**
 * Only changing a password signs anybody out. The set branch showed the same
 * two sentences, so somebody who signs in with Google was told their agents
 * had been cut off while every one of them still had access.
 */
describe("a first password, on an account that had none", () => {
  const session = (localPasswordConfigured: boolean) =>
    ({
      user: { id: "u1", name: "Ada", email: "ada@example.com" },
      preferences: { timezone: "UTC", defaultCurrency: "USD", chosen: true, theme: "system" },
      auth: {
        localEnabled: true,
        googleEnabled: true,
        googleLinked: true,
        localPasswordConfigured,
      },
    }) as unknown as Session;
  const fill = (button: string) => {
    for (const [label, value] of [
      [/^(New|Set a) password/, "a-password-long-enough"],
      ["Confirm new password", "a-password-long-enough"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.submit(screen.getByRole("button", { name: button }).closest("form")!);
  };

  it("says that sessions and agents stay as they are, before and after", async () => {
    show("/settings", <SettingsPage session={session(false)} />);
    expect(screen.getByRole("button", { name: "Set password" })).toHaveAccessibleDescription(
      /connected agents stay as they are/,
    );
    fill("Set password");
    expect(await screen.findByText(/^Password set\./)).toBeInTheDocument();
    expect(screen.queryByText(/been disconnected/)).toBeNull();
  });

  it("still says what changing one does", async () => {
    auth.changePassword.mockResolvedValue({ data: {}, error: null });
    show("/settings", <SettingsPage session={session(true)} />);
    expect(screen.getByRole("button", { name: "Change password" })).toHaveAccessibleDescription(
      /disconnects every MCP client/,
    );
    fill("Change password");
    expect(await screen.findByText(/agents have been disconnected/)).toBeInTheDocument();
  });

  it("repeats what the server said when it could not", async () => {
    auth.changePassword.mockResolvedValue(FAILED);
    show("/settings", <SettingsPage session={session(true)} />);
    fill("Change password");
    expect(await screen.findByText(PROBLEM)).toBeInTheDocument();
  });

  it("says that signing out did not work", async () => {
    auth.signOut.mockResolvedValue(FAILED);
    show("/activity", <App />, session(true));
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    expect(await screen.findByText(/^You may still be signed in\./)).toHaveTextContent(PROBLEM);
  });
});

// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, type Session } from "../src/client/api.js";
import SettingsPage from "../src/client/pages/SettingsPage.js";
import { BrowserRouter } from "../src/client/router.js";
import {
  currencyOptionLabel,
  currencyOptions,
  timezoneOptionLabel,
  timezoneOptions,
} from "../src/client/select-options.js";
import { useThemeSetting } from "../src/client/theme.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import "./support/dialog.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-theme");
  window.localStorage.clear();
});

const stored = {
  userId: "u1",
  timezone: "Europe/Paris",
  defaultCurrency: "EUR",
  theme: "light",
  suggestCategories: true,
  chosen: true,
};

/** The second reader of the theme, as the sidebar is in the app. */
function Sidebar({ session }: { session: Session }) {
  return <p>sidebar: {useThemeSetting(session).preference}</p>;
}

/** The page under a session read the way the app reads it, over a server that keeps what it is sent. */
async function open({
  save,
  chosen = true,
}: {
  save?: (body: Record<string, unknown>) => Promise<Response>;
  chosen?: boolean;
} = {}) {
  const server = { preferences: { ...stored, chosen } as Record<string, unknown> };
  const sent: Record<string, unknown>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(input), window.location.origin);
      if (pathname === "/api/v1/preferences") {
        const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
        sent.push(body);
        const answer = await save?.(body);
        if (answer && !answer.ok) return answer;
        Object.assign(server.preferences, body);
        return Response.json(server.preferences);
      }
      if (pathname === "/api/v1/session") {
        return Response.json({
          user: { id: "u1", name: "Ada", email: "ada@example.com" },
          preferences: server.preferences,
          auth: { localEnabled: false, googleEnabled: false },
        });
      }
      return Response.json(pathname === "/api/auth/methods" ? {} : []);
    }),
  );
  function App() {
    const session = useQuery({
      queryKey: ["session"],
      queryFn: () => api<Session>("/api/v1/session"),
    });
    return session.data ? (
      <>
        <Sidebar session={session.data} />
        <SettingsPage session={session.data} />
      </>
    ) : null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TimezoneProvider timezone="UTC">
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </TimezoneProvider>
    </QueryClientProvider>,
  );
  const timezone = await screen.findByLabelText("Timezone");
  return {
    server,
    sent,
    client,
    timezone,
    currency: screen.getByLabelText("Default account currency or crypto asset"),
    save: () => fireEvent.click(screen.getByRole("button", { name: "Save preferences" })),
  };
}

const choose = (field: HTMLElement, value: string) =>
  fireEvent.change(field, { target: { value } });

describe("the regional defaults", () => {
  it("sends the field that was changed and leaves the other to whoever changed it", async () => {
    const page = await open();
    // On a phone, or by an agent, while this page is open.
    page.server.preferences.defaultCurrency = "GBP";
    choose(page.timezone, "America/New_York");
    page.save();

    expect(await screen.findByText("Preferences saved.")).toBeInTheDocument();
    expect(page.sent).toEqual([{ timezone: "America/New_York" }]);
    // And the page then says what is stored, the other change included.
    await waitFor(() => expect(page.currency).toHaveValue("GBP"));
    expect(page.timezone).toHaveValue("America/New_York");
  });

  it("undoes nothing when it is saved with nothing changed", async () => {
    const page = await open();
    page.server.preferences.defaultCurrency = "GBP";
    page.save();
    expect(await screen.findByText("Preferences saved.")).toBeInTheDocument();
    expect(page.sent).toEqual([]);
    expect(page.currency).toHaveValue("GBP");
  });

  it("records a guess somebody saved as it was", async () => {
    const page = await open({ chosen: false });
    page.save();
    expect(await screen.findByText("Preferences saved.")).toBeInTheDocument();
    expect(page.sent).toEqual([{ timezone: "Europe/Paris", defaultCurrency: "EUR" }]);
  });

  it("takes back that it was saved once something is changed again", async () => {
    const page = await open();
    choose(page.currency, "USD");
    page.save();
    expect(await screen.findByText("Preferences saved.")).toBeInTheDocument();

    choose(page.currency, "JPY");
    expect(screen.queryByText("Preferences saved.")).toBeNull();
    expect(page.currency).toHaveValue("JPY");
  });
});

describe("the appearance choice", () => {
  const radio = (name: string) => screen.getByRole("radio", { name });

  it("moves with the click, in both places that show it", async () => {
    let answer = () => {};
    await open({
      save: () => new Promise((resolve) => (answer = () => resolve(Response.json({})))),
    });
    fireEvent.click(radio("Dark"));
    // The save has not come back.
    await waitFor(() => expect(radio("Dark")).toBeChecked());
    expect(screen.getByText("sidebar: dark")).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    answer();
    await waitFor(() => expect(radio("Dark")).toBeChecked());
  });

  it("goes back in both when the save is refused", async () => {
    await open({
      save: async () =>
        Response.json({ error: { code: "INTERNAL", message: "Not saved." } }, { status: 500 }),
    });
    fireEvent.click(radio("Dark"));
    expect(await screen.findByText("Not saved.")).toBeInTheDocument();
    await waitFor(() => expect(radio("Light")).toBeChecked());
    expect(screen.getByText("sidebar: light")).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute("data-theme", "light");
  });
});

/** What Chrome's own lists hold, which is not what Node's do. */
function asInChrome(kind: "currency" | "timeZone", values: string[]) {
  const real = Intl.supportedValuesOf.bind(Intl);
  vi.spyOn(Intl, "supportedValuesOf").mockImplementation((asked) =>
    asked === kind ? values : real(asked),
  );
}

describe("the choices in the two lists", () => {
  it("offers the currencies Chrome's own list leaves out, each with a name", () => {
    asInChrome("currency", ["EUR", "SLL", "USD", "ZWL"]);
    expect(currencyOptions("USD")).toEqual(expect.arrayContaining(["SLE", "XCG", "ZWG"]));

    // What it answers for a currency it has no name for.
    vi.spyOn(Intl.DisplayNames.prototype, "of").mockImplementation((code) => code);
    expect(currencyOptionLabel("SLE")).toBe("Sierra Leonean Leone (SLE)");
    expect(currencyOptionLabel("ZWG")).toBe("Zimbabwe Gold (ZWG)");
    expect(currencyOptionLabel("QQQ")).toBe("QQQ");
  });

  it("offers UTC, and every zone under the name it has now", () => {
    asInChrome("timeZone", ["America/Los_Angeles", "Asia/Calcutta", "Europe/Kiev"]);
    expect(timezoneOptions("America/Los_Angeles")).toEqual([
      "America/Los_Angeles",
      "Asia/Kolkata",
      "Europe/Kyiv",
      "UTC",
    ]);
  });

  it("keeps the one somebody has under the value it was stored as, once", () => {
    asInChrome("timeZone", ["Asia/Calcutta", "Asia/Tokyo"]);
    expect(timezoneOptions("Asia/Calcutta")).toEqual(["Asia/Calcutta", "Asia/Tokyo", "UTC"]);
    expect(timezoneOptionLabel("Asia/Calcutta")).toBe("Asia / Kolkata (UTC+05:30)");
  });

  it("spaces a three-part name the same way all along", () => {
    expect(timezoneOptionLabel("America/Argentina/Buenos_Aires")).toBe(
      "America / Argentina / Buenos Aires (UTC-03:00)",
    );
  });
});

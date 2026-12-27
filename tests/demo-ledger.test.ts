import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  parseLedgerFileText,
  serializeLedgerFile,
  type LedgerFile,
} from "../src/shared/ledger-file.js";
import { CALENDAR_MONTHS, periodOf } from "../src/shared/periods.js";
import {
  DEMO_LEDGER_PATH,
  demoLedgerMove,
  monthEnd,
  monthsBetween,
  rebaseLedgerFile,
  shiftDay,
  shiftLedgerFile,
} from "../scripts/demo-ledger/rebase.mjs";

/**
 * The demo ledger: the one synthetic ledger this repository seeds anything
 * with, kept as an export and moved into the books with its dates brought up
 * to this month. `tests/integration/demo-ledger.integration.test.ts` moves it
 * into a real database; this holds the file and the date arithmetic.
 */
const text = readFileSync(DEMO_LEDGER_PATH, "utf8");

function read(source: string): LedgerFile {
  const parsed = parseLedgerFileText(source);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.file;
}

const committed = read(text);
/** A staged draft may be missing its date or carry one nobody could read. */
const waitingDay = (row: LedgerFile["staged"][number]) =>
  typeof row.draft.date === "string" ? row.draft.date : "";
const rebased = (today: string, monthsBack = 0) =>
  read(JSON.stringify(rebaseLedgerFile(committed, { today, monthsBack })));

describe("the committed demo ledger", () => {
  it("is a Simple Balance file exactly as this release writes one", () => {
    // Saved through the export and the writer, so a hand edit that changed
    // the layout, or a field the reader no longer takes, shows here.
    expect(serializeLedgerFile(committed)).toBe(text);
  });

  it("carries balances for the end of a month, with whole months of entries before it and after", () => {
    // What comes before that day has happened and what comes after is written
    // down for later, so the day the balances are for is the line between them.
    expect(committed.throughDate).toBe(monthEnd(committed.throughDate));
    const finished = committed.throughDate.slice(0, 7);
    const ahead = [1, 2, 3, 4, 5, 6].map((n) => shiftDay(`${finished}-01`, n).slice(0, 7));
    for (const month of ahead) {
      const committedThen = committed.entries.filter((entry) => entry.date.startsWith(month));
      const waitingThen = committed.staged.filter((row) => waitingDay(row).startsWith(month));
      expect(committedThen.length, `entries dated ahead in ${month}`).toBeGreaterThanOrEqual(5);
      expect(waitingThen.length, `rows waiting in ${month}`).toBeGreaterThanOrEqual(3);
    }
  });

  it("has every account in use in every month from January 2025 to the last finished one", () => {
    const months = monthsBetween("2025-01-01", committed.throughDate);
    for (let n = 0; n <= months; n += 1) {
      const month = shiftDay("2025-01-01", n).slice(0, 7);
      const used = new Set(
        committed.entries
          .filter((entry) => entry.date.startsWith(month))
          .flatMap((entry) => [
            "from" in entry ? entry.from : undefined,
            "to" in entry ? entry.to : undefined,
            ...("legs" in entry && entry.legs ? entry.legs.map((leg) => leg.account) : []),
          ])
          .filter((account) => account !== undefined),
      );
      expect([...used].sort(), month).toEqual(
        committed.accounts.map((account) => account.key).sort(),
      );
    }
  });

  it("dates nothing on a day some month is too short for", () => {
    // Moving it by whole months would put it on that month's last day, and
    // moving it back could not tell that it had been.
    const days = committed.entries.map((entry) => entry.date);
    const waiting = committed.staged.map(waitingDay);
    const anchors = committed.recurrences.map((recurrence) => recurrence.schedule.anchorDate);
    const statements = committed.accounts.flatMap((account) =>
      account.detail === "full"
        ? (account.reconciliations ?? []).map((each) => each.statementDate)
        : [],
    );
    expect(statements.length).toBeGreaterThan(0);
    expect(
      [...days, ...waiting, ...anchors, ...statements].filter((day) => day.slice(8) > "28"),
    ).toEqual([]);
  });

  it("has something on every screen the product kit photographs", () => {
    // Each of these was once an empty state in a marketing picture, or a
    // record kind a design review had nothing to look at for.
    expect(committed.accounts.map((account) => account.currency)).toEqual(
      expect.arrayContaining(["USD", "EUR"]),
    );
    expect(committed.groups.length).toBeGreaterThan(0);
    expect(committed.templates.length).toBeGreaterThan(0);
    expect(committed.recurrences.length).toBeGreaterThan(0);
    expect(committed.staged.length).toBeGreaterThan(0);
    const currencies = new Set(committed.budgets.plans.map((plan) => plan.currency));
    expect([...currencies].sort()).toEqual(["EUR", "USD"]);
    const entries = committed.entries;
    expect(entries.some((entry) => "legs" in entry && entry.legs !== undefined)).toBe(true);
    expect(entries.some((entry) => entry.deleted === true)).toBe(true);
    expect(
      entries.some(
        (entry) => entry.type === "transfer" && entry.sourceAmount !== entry.destinationAmount,
      ),
    ).toBe(true);
    const owned = entries.map((entry) => entry.tagNames ?? []);
    const shared = entries.flatMap((entry) =>
      "legs" in entry && entry.legs ? entry.legs.map((leg) => leg.tagNames ?? []) : [],
    );
    expect(new Set([...owned, ...shared].flat()).size).toBeGreaterThan(3);
    expect(owned.some((names) => names.length > 1)).toBe(true);
    expect(shared.some((names) => names.length > 0)).toBe(true);
    // An account checked against its statements, one still being checked, and
    // one whose balance somebody set.
    const checked = committed.accounts.flatMap((account) =>
      account.detail === "full" ? (account.reconciliations ?? []) : [],
    );
    expect(new Set(checked.map((each) => each.kind))).toEqual(new Set(["statement", "stated"]));
    expect(checked.some((each) => each.finishedAt === null)).toBe(true);
    expect(entries.some((entry) => "adjustment" in entry && entry.adjustment)).toBe(true);
    // A loan with its terms, and what is paid on it as one entry in two parts.
    expect(
      committed.accounts.some(
        (account) => account.detail === "full" && account.interestRate && account.loanPayment,
      ),
    ).toBe(true);
    const parts = (sign: string) =>
      entries.filter(
        (entry) =>
          "legs" in entry &&
          entry.legs?.some(
            (leg) => leg.account !== undefined && leg.amount.startsWith("-") === (sign === "-"),
          ),
      ).length;
    expect(parts("+")).toBeGreaterThanOrEqual(12);
    expect(parts("-")).toBeGreaterThan(0);
    // Budgets by the week and the year beside the months, and a bill that
    // comes round again.
    const units = committed.budgets.plans.map((plan) => plan.periodUnit);
    expect(units).toEqual(expect.arrayContaining(["week", "month", "year"]));
    expect(committed.budgets.plans.some((plan) => plan.targetRepeatMonths)).toBe(true);
  });

  it("links to nowhere anybody could put a page", () => {
    // It is loaded where people click things, and a screenshot of it is public.
    const links = committed.entries.flatMap((entry) => entry.links ?? []);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(new URL(link).hostname).toMatch(/\.example\.com$/);
  });

  it("carries no settings, so the browser that opens it offers its own zone and currency", () => {
    // A timezone in the file would be the server's "today" for the demo
    // person, and the kit's dates are worked out in the machine's zone.
    expect(committed.preferences).toBeNull();
  });
});

describe("bringing the demo ledger up to this month", () => {
  const today = "2027-03-12";
  const file = rebased(today);

  const months = monthsBetween(committed.throughDate, today);

  it("puts the last finished month on the current one, with nothing in it past today", () => {
    expect(file.throughDate).toBe(today);
    const thisMonth = monthEnd(today);
    const settled = (dates: string[]) => dates.filter((day) => day <= thisMonth);
    expect(settled(file.entries.map((entry) => entry.date)).every((day) => day <= today)).toBe(
      true,
    );
    expect(settled(file.staged.map(waitingDay)).every((d) => d <= today)).toBe(true);
  });

  it("dates an entry of this month the shift puts ahead of today today, and moves every other whole months", () => {
    const byOrigin = new Map(file.entries.map((entry) => [entry.id, entry.date]));
    for (const entry of committed.entries) {
      const moved = shiftDay(entry.date, months);
      const clamped = moved > today && entry.date <= committed.throughDate;
      expect(byOrigin.get(entry.id)).toBe(clamped ? today : moved);
    }
  });

  it.each(["2027-03-01", "2027-03-31", "2027-04-01", "2027-04-30"])(
    "leaves what is written down for later in a later month when it is loaded on %s",
    (day) => {
      const loaded = rebased(day);
      const byOrigin = new Map(loaded.entries.map((entry) => [entry.id, entry.date]));
      const later = committed.entries.filter((entry) => entry.date > committed.throughDate);
      expect(later.length).toBeGreaterThan(0);
      for (const entry of later) expect(byOrigin.get(entry.id)! > monthEnd(day)).toBe(true);
    },
  );

  it("keeps every balance check, since nothing lands after the day they describe", () => {
    expect(file.accounts.map((account) => "balance" in account && account.balance)).toEqual(
      committed.accounts.map((account) => "balance" in account && account.balance),
    );
  });

  it("anchors every recurrence ahead of today, so none photographs as past due", () => {
    for (const recurrence of file.recurrences) {
      expect(recurrence.schedule.anchorDate > today).toBe(true);
    }
  });

  it("keeps the weekday of a weekly schedule, and finds it again on the way back", () => {
    const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
    const weekly = committed.recurrences.filter((r) => r.schedule.frequency === "weekly");
    expect(weekly.length).toBeGreaterThan(0);
    for (const by of [-3, -2, -1, 1, 2, 3, 7, 12]) {
      const there = shiftLedgerFile(committed, by);
      const back = shiftLedgerFile(there, -by);
      for (const { key, schedule } of weekly) {
        const anchor = (source: LedgerFile) =>
          source.recurrences.find((r) => r.key === key)!.schedule.anchorDate;
        expect(weekdayOf(anchor(there))).toBe(weekdayOf(schedule.anchorDate));
        expect(anchor(there).slice(0, 7)).toBe(shiftDay(schedule.anchorDate, by).slice(0, 7));
        expect(anchor(back)).toBe(schedule.anchorDate);
      }
    }
  });

  it("starts every budget on the first day of one of its own periods, and finds it again", () => {
    const startsItsPeriod = (plan: LedgerFile["budgets"]["plans"][number]) =>
      periodOf(CALENDAR_MONTHS, plan.periodUnit, plan.activeFrom).start === plan.activeFrom;
    expect(committed.budgets.plans.every(startsItsPeriod)).toBe(true);
    for (const by of [-13, -7, -6, -2, -1, 1, 2, 3, 5, 6, 7, 18]) {
      const there = shiftLedgerFile(committed, by);
      expect(
        there.budgets.plans.filter((plan) => !startsItsPeriod(plan)),
        `${by}`,
      ).toEqual([]);
      expect(shiftLedgerFile(there, -by).budgets, `${by}`).toEqual(committed.budgets);
    }
  });

  it("keeps every tick on a statement its account still has", () => {
    for (const loaded of [file, rebased("2027-04-30"), rebased(today, 1)]) {
      const statements = new Map(
        loaded.accounts.map((account) => [
          account.key,
          account.detail === "full"
            ? (account.reconciliations ?? []).map((each) => each.statementDate)
            : [],
        ]),
      );
      const ticks = loaded.entries.flatMap((entry) => Object.entries(entry.reconciled ?? {}));
      expect(ticks.length).toBeGreaterThan(0);
      for (const [account, day] of ticks) expect(statements.get(account)).toContain(day);
    }
  });

  it("finished no reconciliation after today", () => {
    for (const day of ["2027-03-01", today]) {
      const finished = rebased(day).accounts.flatMap((account) =>
        account.detail === "full"
          ? (account.reconciliations ?? []).flatMap((each) => each.finishedAt ?? [])
          : [],
      );
      expect(finished.length).toBeGreaterThan(0);
      expect(finished.filter((at) => at.slice(0, 10) > day)).toEqual([]);
    }
  });

  it("comes out the same on the same day, so a second load replays the first", () => {
    expect(demoLedgerMove({ today })).toEqual(demoLedgerMove({ today }));
    expect(demoLedgerMove({ today }).idempotencyKey).not.toBe(
      demoLedgerMove({ today: "2027-03-13" }).idempotencyKey,
    );
  });

  it("clamps nothing a month back, which is the load that may be saved again", () => {
    const kept = rebased(today, 1);
    expect(kept.throughDate).toBe("2027-02-28");
    const back = shiftLedgerFile(kept, -monthsBetween(committed.throughDate, kept.throughDate));
    expect(back.entries.map((entry) => entry.date)).toEqual(
      committed.entries.map((entry) => entry.date),
    );
    expect(back.staged.map(waitingDay)).toEqual(committed.staged.map(waitingDay));
  });

  it("refuses a file whose balances are not for the end of a month", () => {
    // An entry later in that month would land before the balances' day on some
    // loads and after it on others.
    const midway = { ...structuredClone(committed), throughDate: "2027-01-15" };
    expect(() => rebaseLedgerFile(midway, { today })).toThrow(/not the last day of a month/);
  });
});

describe("moving a day by whole months", () => {
  it.each([
    ["2026-01-31", 1, "2026-02-28"],
    ["2028-01-31", 1, "2028-02-29"],
    ["2026-10-17", 3, "2027-01-17"],
    ["2026-03-31", -1, "2026-02-28"],
    ["2026-01-05", -13, "2024-12-05"],
  ])("%s moved %i is %s", (day, months, expected) => {
    expect(shiftDay(day, months)).toBe(expected);
  });
});

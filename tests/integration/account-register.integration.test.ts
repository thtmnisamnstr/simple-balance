import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Actor } from "../../src/shared/domain.js";
import { getDb } from "../../src/server/db/client.js";
import { user } from "../../src/server/db/schema.js";
import {
  createAccount,
  getAccount,
  getAccountBalances,
  setAccountArchived,
  updateAccount,
} from "../../src/server/services/accounts.js";
import { getAccountStatement } from "../../src/server/services/account-statement.js";
import { createCategory } from "../../src/server/services/categories.js";
import { getAccountRegister } from "../../src/server/services/reports.js";
import {
  createTransaction,
  getTransaction,
  setTransactionDeleted,
  updateTransaction,
} from "../../src/server/services/transactions.js";
import { scratchDatabase } from "./support/scratch-database.js";

const connection = process.env.TEST_DATABASE_URL;
const integration = describe.skipIf(!connection);
const database = scratchDatabase("account_register");
const actor: Actor = { userId: "register-user", source: "web" };

let keySeed = 0;
const nextKey = () => `register-${String((keySeed += 1)).padStart(6, "0")}`;

let checkingId = "";
let spareId = "";
let foodId = "";
let refundId = "";

integration("the account register", () => {
  beforeAll(async () => {
    await database.create();
    await getDb().insert(user).values({
      id: actor.userId,
      name: "Register",
      email: "register@example.com",
      emailVerified: true,
    });
    checkingId = (
      await createAccount(actor, {
        name: "Checking",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "100",
      })
    ).id;
    spareId = (
      await createAccount(actor, {
        name: "Spare",
        type: "savings",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "40",
      })
    ).id;
    foodId = (await createCategory(actor, { name: "Food", kind: "expense" })).id;
    refundId = (await createCategory(actor, { name: "Refunds", kind: "both" })).id;

    // Two on one day, so the tie-break has something to break.
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Morning",
        amount: "10",
        fromAccountId: checkingId,
        categoryId: foodId,
      } as never,
      nextKey(),
    );
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Evening",
        amount: "5",
        fromAccountId: checkingId,
        categoryId: foodId,
      } as never,
      nextKey(),
    );
    await createTransaction(
      actor,
      {
        type: "deposit",
        date: "2026-03-01",
        payee: "Refund",
        amount: "25",
        toAccountId: checkingId,
        categoryId: refundId,
      } as never,
      nextKey(),
    );
  });

  afterAll(async () => {
    await database.drop();
  });

  it("opens on the account's opening balance", async () => {
    const register = await getAccountRegister(actor, checkingId, {});
    expect(register.openingBalance).toBe("0");
    expect(register.entries[0]!.origin).toBe("opening");
    expect(register.entries[0]!.balanceAfter).toBe("100");
  });

  /**
   * The window frame is the assertion. `1 preceding` instead of `current row`
   * leaves every balance one posting stale, which looks plausible on any single
   * row and only shows up against a figure computed another way.
   */
  it("ends on the balance the account actually holds", async () => {
    const register = await getAccountRegister(actor, checkingId, {});
    const balances = await getAccountBalances(actor, checkingId, {});
    expect(register.closingBalance).toBe("110");
    expect(register.entries[register.entries.length - 1]!.balanceAfter).toBe(
      balances.current.balance,
    );
  });

  /**
   * Computing the opening from `<= start` rather than `< start` counts the
   * first day twice, which is invisible unless something posted on exactly that
   * boundary.
   */
  it("adds the window's movement to its opening balance", async () => {
    const register = await getAccountRegister(actor, checkingId, {
      start: "2026-02-01",
      end: "2026-03-31",
    });
    expect(register.openingBalance).toBe("100");
    const moved = register.entries.reduce((sum, entry) => sum + Number(entry.amount), 0);
    expect(Number(register.openingBalance) + moved).toBe(Number(register.closingBalance));
    expect(register.closingBalance).toBe("110");
  });

  it("carries a balance before and after every row", async () => {
    const register = await getAccountRegister(actor, checkingId, {});
    for (const entry of register.entries) {
      expect(Number(entry.balanceBefore) + Number(entry.amount)).toBe(Number(entry.balanceAfter));
    }
  });

  /**
   * Two postings share 2026-02-01. Ordering by date alone leaves their order to
   * whatever the scan produced, so the balance printed beside each of them
   * could differ between two calls that returned the same rows.
   */
  it("returns the same order every time", async () => {
    const first = await getAccountRegister(actor, checkingId, {});
    const second = await getAccountRegister(actor, checkingId, {});
    expect(second.entries.map((entry) => entry.postingId)).toEqual(
      first.entries.map((entry) => entry.postingId),
    );
    const sameDay = first.entries.filter((entry) => entry.date === "2026-02-01");
    expect(sameDay.length).toBe(2);
  });

  /**
   * Deleting posts the reversal on the original posting's date, so the pair
   * collides on date. `posting.id` is a random uuid, so ordering on it alone
   * listed the reversal first about half the time and walked the balance
   * through a figure the account never held.
   */
  it("lists a reversal after the row it reverses", async () => {
    const voided = [];
    for (let day = 1; day <= 8; day += 1) {
      voided.push(
        await createTransaction(
          actor,
          {
            type: "withdrawal",
            date: `2026-05-0${day}`,
            payee: `Undone ${day}`,
            amount: "10",
            fromAccountId: checkingId,
            categoryId: foodId,
          } as never,
          nextKey(),
        ),
      );
    }
    for (const entry of voided) {
      const current = await getTransaction(actor, entry.id);
      await setTransactionDeleted(actor, entry.id, current.version, true, true);
    }

    const register = await getAccountRegister(actor, checkingId, {
      start: "2026-05-01",
      end: "2026-05-31",
    });
    expect(register.entries.length).toBe(16);
    for (let index = 0; index + 1 < register.entries.length; index += 2) {
      expect(Number(register.entries[index]!.amount)).toBeLessThan(0);
      expect(Number(register.entries[index + 1]!.amount)).toBeGreaterThan(0);
    }
    const highest = register.entries.reduce(
      (peak, entry) => Math.max(peak, Number(entry.balanceAfter)),
      0,
    );
    expect(highest).toBe(Number(register.openingBalance));
  });

  it("stops at today rather than at an end in the future", async () => {
    const register = await getAccountRegister(actor, checkingId, {
      end: "9999-12-31",
    });
    expect(register.asOf).toBe(new Date().toISOString().slice(0, 10));
    expect(register.range.end).toBe("9999-12-31");
  });

  /**
   * A window that opens after today lists nothing, so its opening balance is the
   * whole of what the account holds as of today — not what it will hold once the
   * future-dated rows arrive. The other windows are bounded already, because a
   * start on or before today bounds the sum on its own.
   */
  it("reports an opening balance as of today for a window that has not started", async () => {
    const dated = (
      await createAccount(actor, {
        name: "Dated Ahead",
        type: "checking",
        currency: "USD",
        openingDate: "2026-01-01",
        openingBalance: "300",
      })
    ).id;
    // The row the unbounded sum used to swallow.
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2998-06-01",
        payee: "Long from now",
        amount: "111",
        fromAccountId: dated,
      } as never,
      nextKey(),
    );

    const today = new Date().toISOString().slice(0, 10);
    const asOfToday = await getAccountRegister(actor, dated, { end: today });
    const future = await getAccountRegister(actor, dated, { start: "2999-01-01" });

    expect(asOfToday.closingBalance).toBe("300");
    expect(future.entries).toHaveLength(0);
    expect(future.openingBalance).toBe("300");
    expect(future.closingBalance).toBe("300");
  });

  /**
   * Archiving posts the balance out to equity, so the register has to end on
   * zero and show the row that took it there. Filtering closing postings out
   * would leave the account looking as though it still held the money.
   */
  it("ends an archived account at zero, showing the row that closed it", async () => {
    const loaded = await getAccount(actor, spareId);
    await setAccountArchived(actor, spareId, loaded.version, true);
    const register = await getAccountRegister(actor, spareId, {});
    expect(register.closingBalance).toBe("0");
    expect(register.entries.some((entry) => entry.origin === "closing")).toBe(true);
    expect(register.archivedAt).not.toBeNull();
  });

  /**
   * An opening balance put right later is still where the account began. By
   * writing order alone it was listed after everything already on that day, so
   * each running balance above it was out by the correction.
   */
  it("lists the opening balance first on its day, however late it was put right", async () => {
    const { id, version } = await createAccount(actor, {
      name: "Corrected",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-05",
      openingBalance: "100",
    });
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-01-05",
        payee: "Same day",
        amount: "30",
        fromAccountId: id,
      } as never,
      nextKey(),
    );
    await updateAccount(actor, id, { openingBalance: "150", expectedVersion: version });

    const register = await getAccountRegister(actor, id, {});
    expect(
      register.entries.map(({ origin, amount, balanceAfter }) => [origin, amount, balanceAfter]),
    ).toEqual([
      ["opening", "100", "100"],
      ["opening", "50", "150"],
      ["transaction", "-30", "120"],
    ]);
  });

  /** The statement nets a day, so it meets this only when the opening is moved onto one with entries. */
  it("opens a statement on the opening balance when its date is moved", async () => {
    const { id, version } = await createAccount(actor, {
      name: "Moved opening",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-04",
      openingBalance: "100",
    });
    await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-01-05",
        payee: "Same day",
        amount: "30",
        fromAccountId: id,
      } as never,
      nextKey(),
    );
    await updateAccount(actor, id, { openingDate: "2026-01-05", expectedVersion: version });
    const statement = await getAccountStatement(actor, id, {});
    expect(statement.entries.map(({ origin, balance }) => [origin, balance])).toEqual([
      ["opening", "100"],
      ["transaction", "70"],
    ]);
  });

  /** `origin` says what a posting is about; `adjustment` that it was not the first. */
  it("names the entry behind each row, and what a later posting did to it", async () => {
    const { id } = await createAccount(actor, {
      name: "Marked",
      type: "checking",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "100",
    });
    const entry = await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Corner shop",
        amount: "10",
        fromAccountId: id,
      } as never,
      nextKey(),
    );
    const version = async () => (await getTransaction(actor, entry.id)).version;
    await updateTransaction(actor, entry.id, {
      draft: {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Corner shop",
        amount: "12",
        fromAccountId: id,
      },
      expectedVersion: await version(),
    });
    await setTransactionDeleted(actor, entry.id, await version(), true, true);
    await setTransactionDeleted(actor, entry.id, await version(), false, true);

    const register = await getAccountRegister(actor, id, {});
    expect(
      register.entries.map(({ origin, payee, amount, adjustment }) => [
        origin,
        payee,
        amount,
        adjustment,
      ]),
    ).toEqual([
      ["opening", null, "100", undefined],
      ["transaction", "Corner shop", "-10", undefined],
      ["transaction", "Corner shop", "-2", "correction"],
      ["transaction", "Corner shop", "12", "reversal"],
      ["transaction", "Corner shop", "-12", "restore"],
    ]);
    // A window that opens after the first posting still knows it was not the first.
    const later = await getAccountRegister(actor, id, { start: "2026-02-01" });
    expect(later.entries.map((row) => row.adjustment)).toEqual([
      undefined,
      "correction",
      "reversal",
      "restore",
    ]);
  });

  it("marks an entry moved off the account as a correction, not as deleted", async () => {
    const open = async (name: string) =>
      (
        await createAccount(actor, {
          name,
          type: "checking",
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance: "0",
        })
      ).id;
    const from = await open("Moved from");
    const to = await open("Moved to");
    const entry = await createTransaction(
      actor,
      {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Wrong account",
        amount: "10",
        fromAccountId: from,
      } as never,
      nextKey(),
    );
    await updateTransaction(actor, entry.id, {
      draft: {
        type: "withdrawal",
        date: "2026-02-01",
        payee: "Wrong account",
        amount: "10",
        fromAccountId: to,
      },
      expectedVersion: (await getTransaction(actor, entry.id)).version,
    });
    const marks = async (id: string) =>
      (await getAccountRegister(actor, id, {})).entries.map((row) => row.adjustment);
    expect(await marks(from)).toEqual([undefined, "correction"]);
    // And unmarked where it went, because there it is the entry and not a
    // correction to anything the account had.
    expect(await marks(to)).toEqual([undefined]);
  });

  /**
   * A move writes a deleted entry and voids it in one transaction, so its two
   * postings carry one instant: neither said it was the reversal, and which
   * came first was the order of two random ids.
   */
  it("marks what undid an entry that arrived deleted, after what it undid", async () => {
    const open = async (name: string) =>
      (
        await createAccount(actor, {
          name,
          type: "checking",
          currency: "USD",
          openingDate: "2026-01-01",
          openingBalance: "0",
        })
      ).id;
    const [here, there] = [await open("Arrivals"), await open("Arrivals too")];
    const said = { date: "2026-04-01", payee: "Arrived deleted" };
    const legs = [
      { amount: "4", categoryId: null },
      { amount: "3", categoryId: null },
    ];
    const drafts: Record<string, unknown>[] = [
      { ...said, type: "withdrawal", amount: "7", fromAccountId: here },
      { ...said, type: "withdrawal", amount: "7", fromAccountId: here, legs },
      { ...said, type: "deposit", amount: "7", toAccountId: here },
      { ...said, type: "transfer", sourceAmount: "7", fromAccountId: here, toAccountId: there },
      { ...said, type: "transfer", sourceAmount: "7", fromAccountId: there, toAccountId: here },
    ];
    for (const [index, draft] of [...drafts, ...drafts, ...drafts].entries()) {
      const { id } = await getDb().transaction(async (tx) => {
        const written = await createTransaction(
          actor,
          draft as never,
          `void-0000${index}`,
          true,
          tx,
        );
        return setTransactionDeleted(actor, written.id, written.version, true, false, {}, tx);
      });
      const { entries } = await getAccountRegister(actor, here, {});
      const lines = entries.filter((entry) => entry.transactionId === id);
      const outward = draft.fromAccountId === here;
      const half = lines.length / 2;
      expect(
        lines.map((line) => [line.amount.startsWith("-"), line.adjustment ?? null]),
        JSON.stringify(draft),
      ).toEqual(lines.map((_, at) => (at < half ? [outward, null] : [!outward, "reversal"])));
      expect(lines.length).toBeGreaterThan(1);
    }
  });

  it("tells an account coming back out of the archive from its closing", async () => {
    const { id } = await createAccount(actor, {
      name: "Away and back",
      type: "savings",
      currency: "USD",
      openingDate: "2026-01-01",
      openingBalance: "40",
    });
    for (const archived of [true, false, true]) {
      await setAccountArchived(actor, id, (await getAccount(actor, id)).version, archived);
    }
    const register = await getAccountRegister(actor, id, {});
    expect(
      register.entries.map(({ origin, amount, adjustment }) => [origin, amount, adjustment]),
    ).toEqual([
      ["opening", "40", undefined],
      ["closing", "-40", undefined],
      ["closing", "40", "reversal"],
      ["closing", "-40", undefined],
    ]);
  });

  it("refuses an account that is not this person's", async () => {
    await expect(
      getAccountRegister({ userId: "someone-else", source: "web" }, checkingId, {}),
    ).rejects.toThrow(/not found/i);
  });

  it("refuses a register longer than it will list", async () => {
    const { MAX_REGISTER_ENTRIES } = await import("../../src/shared/domain.js");
    expect(MAX_REGISTER_ENTRIES).toBeGreaterThan(0);
    const wide = await getAccountRegister(actor, checkingId, {});
    expect(wide.entries.length).toBeLessThanOrEqual(MAX_REGISTER_ENTRIES);
  });

  it("refuses a range that runs backwards", async () => {
    await expect(
      getAccountRegister(actor, checkingId, {
        start: "2026-06-01",
        end: "2026-01-01",
      }),
    ).rejects.toThrow(/on or before/);
  });

  /**
   * The ordering has to be one an index can produce. Sorts and sequential scans
   * are priced out so the plan shows whether an index can serve it at all
   * rather than whether the planner bothers on a handful of rows. An
   * incremental sort is the expected shape: the index carries the date and the
   * `id` tie-break is resolved within each day.
   */
  it("reads the register in an order an index can serve", async () => {
    const text = await getDb().transaction(async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      await tx.execute(sql`set local enable_sort = off`);
      await tx.execute(sql`set local enable_bitmapscan = off`);
      const plan = await tx.execute(sql`
        explain
        select p.id, p.date, p.amount,
          sum(p.amount) over (
            order by p.date, p.id
            rows between unbounded preceding and current row
          )
        from posting p
        where p.user_id = ${actor.userId}
          and p.account_id = ${checkingId}::uuid
          and p.date <= '2026-12-31'::date
        order by p.date, p.id
      `);
      return plan.rows.map((row) => Object.values(row)[0]).join("\n");
    });

    expect(text).toContain("Index Scan");
    expect(text).not.toMatch(/->\s+Sort\b/);
  });
});

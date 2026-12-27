import { describe, expect, it } from "vitest";
import {
  accountAllowance,
  accountInUseRefusal,
  graceEndsAt,
  MAX_FREE_ACCOUNTS,
  resolveEntitlement,
} from "../src/shared/domain.js";

const now = new Date("2026-06-15T12:00:00.000Z");

/**
 * The rule the browser previews and the server enforces, which is why it is one
 * function. The cases worth writing are the ones where getting it wrong either
 * charges somebody who should be free or gives the paid plan away.
 */
describe("what a plan allows", () => {
  it("limits nobody where nothing is sold", () => {
    // The default, and every deployment upgrading into this release.
    expect(resolveEntitlement({ billingEnabled: false, now })).toEqual({ billing: false });
  });

  it("puts somebody with no subscription on the free plan", () => {
    expect(resolveEntitlement({ billingEnabled: true, now })).toEqual({
      billing: true,
      plan: "free",
      accountLimit: MAX_FREE_ACCOUNTS,
      source: "free",
    });
  });

  it("honors an active subscription", () => {
    expect(
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "active", pastDueSince: null }],
        now,
      }),
    ).toMatchObject({ plan: "plus", accountLimit: null, source: "subscription" });
  });

  it("honors a trial an operator created, because nothing else could have made one", () => {
    expect(
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "trialing", pastDueSince: null }],
        now,
      }),
    ).toMatchObject({ plan: "plus" });
  });

  it("keeps a failed renewal for fifteen days from the failure, to the minute", () => {
    // Literal dates rather than arithmetic on BILLING_GRACE_DAYS: a test that
    // derives its boundary from the constant it is checking passes for any
    // value of that constant, and says nothing about whether the comparison is
    // inclusive. `now` is 2026-06-15T12:00:00Z.
    const failedAt = (iso: string) =>
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "past_due", pastDueSince: new Date(iso) }],
        now,
      });

    expect(failedAt("2026-06-15T11:59:00.000Z"), "just now").toMatchObject({ plan: "plus" });
    // Stripe's recommended default retries eight times within two weeks, so a
    // subscriber whose last retry lands on day fourteen must still be paid for
    // when it does. Seven days froze them halfway through that schedule.
    expect(failedAt("2026-06-01T12:00:00.000Z"), "fourteen days in").toMatchObject({
      plan: "plus",
    });
    expect(failedAt("2026-05-31T12:00:01.000Z"), "a second inside").toMatchObject({ plan: "plus" });
    // Exactly fifteen days is over, not still running: the boundary is strict.
    expect(failedAt("2026-05-31T12:00:00.000Z"), "exactly fifteen days").toMatchObject({
      plan: "free",
    });
    expect(failedAt("2026-05-31T11:59:59.000Z"), "a second past").toMatchObject({ plan: "free" });
  });

  /**
   * The date the plan tab puts in its past-due alert, which has to be the
   * moment the plan above drops — one function, rather than the page doing its
   * own sum beside a "renews" date nobody had paid for. Literal dates again,
   * for the reason above, and a failure at a daylight-saving change still ends
   * fifteen days of twenty-four hours later.
   */
  it("names the moment the grace ends, and the plan drops exactly then", () => {
    expect(graceEndsAt("2026-05-31T12:00:00.000Z")).toEqual(new Date("2026-06-15T12:00:00.000Z"));
    expect(graceEndsAt(new Date("2026-10-25T00:30:00.000Z"))).toEqual(
      new Date("2026-11-09T00:30:00.000Z"),
    );
    const at = (moment: Date) =>
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "past_due", pastDueSince: new Date("2026-05-31T12:00:00.000Z") }],
        now: moment,
      });
    const ends = graceEndsAt("2026-05-31T12:00:00.000Z");
    expect(at(new Date(ends.getTime() - 1))).toMatchObject({ plan: "plus" });
    expect(at(ends)).toMatchObject({ plan: "free" });
  });

  it("gives a past_due row with no recorded failure time no grace at all", () => {
    // The column is nullable and the writer owns it. An unbounded grace on a
    // missing timestamp would be the worst of the options.
    expect(
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "past_due", pastDueSince: null }],
        now,
      }),
    ).toMatchObject({ plan: "free" });
  });

  it("gives no grace to a subscription Stripe has given up on", () => {
    for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"]) {
      expect(
        resolveEntitlement({
          billingEnabled: true,
          subscriptions: [{ status, pastDueSince: new Date("2026-06-15T11:59:00.000Z") }],
          now,
        }),
        status,
      ).toMatchObject({ plan: "free" });
    }
  });

  it("treats a status it has never heard of as unpaid rather than guessing", () => {
    expect(
      resolveEntitlement({
        billingEnabled: true,
        subscriptions: [{ status: "something_stripe_added_later", pastDueSince: null }],
        now,
      }),
    ).toMatchObject({ plan: "free" });
  });

  it("takes the live subscription when a canceled one sits beside it, in either order", () => {
    // Somebody who canceled and resubscribed has two rows, and Stripe
    // guarantees no ordering between the deliveries that wrote them.
    const active = { status: "active", pastDueSince: null } as const;
    const canceled = { status: "canceled", pastDueSince: null } as const;

    for (const subscriptions of [
      [canceled, active],
      [active, canceled],
    ]) {
      expect(resolveEntitlement({ billingEnabled: true, subscriptions, now })).toMatchObject({
        plan: "plus",
      });
    }
  });

  it("lets an operator's grant outrank Stripe, in both directions", () => {
    const withOverride = (plan: "free" | "plus") =>
      resolveEntitlement({
        billingEnabled: true,
        override: { plan, expiresAt: null },
        subscriptions: [{ status: plan === "plus" ? "canceled" : "active", pastDueSince: null }],
        now,
      });

    expect(withOverride("plus")).toMatchObject({ plan: "plus", source: "override" });
    // A forced-free override changes what somebody may do and does not stop
    // Stripe charging them, which is why the operator documentation says so.
    expect(withOverride("free")).toMatchObject({ plan: "free", source: "override" });
  });

  it("falls back to Stripe once an override has expired, at the moment it expires", () => {
    const expiring = (expiresAt: Date) =>
      resolveEntitlement({
        billingEnabled: true,
        override: { plan: "plus", expiresAt },
        subscriptions: [{ status: "canceled", pastDueSince: null }],
        now,
      });

    expect(expiring(new Date("2026-06-15T12:00:01.000Z"))).toMatchObject({ source: "override" });
    // Exactly now is expired, not still running.
    expect(expiring(new Date("2026-06-15T12:00:00.000Z"))).toMatchObject({
      plan: "free",
      source: "subscription",
    });
  });
});

describe("whether another account may be made", () => {
  const free = resolveEntitlement({ billingEnabled: true, now });
  const plus = resolveEntitlement({
    billingEnabled: true,
    subscriptions: [{ status: "active", pastDueSince: null }],
    now,
  });

  it("allows everything where nothing is sold", () => {
    expect(accountAllowance({ billing: false }, 99)).toEqual({ ok: true });
  });

  it("allows everything on the paid plan", () => {
    expect(accountAllowance(plus, 500)).toEqual({ ok: true });
  });

  it("allows up to the limit and refuses at it", () => {
    for (let used = 0; used < MAX_FREE_ACCOUNTS; used += 1) {
      expect(accountAllowance(free, used), `${used} used`).toEqual({ ok: true });
    }
    expect(accountAllowance(free, MAX_FREE_ACCOUNTS).ok).toBe(false);
  });

  it("keeps refusing somebody already over the limit, and takes nothing away", () => {
    // Somebody who had five accounts before an operator turned billing on keeps
    // all five. Only the sixth is refused, and the sentence still says the
    // number rather than pretending they are at three.
    const refusal = accountAllowance(free, 5);

    expect(refusal.ok).toBe(false);
    if (refusal.ok) throw new Error("expected a refusal");
    expect(refusal.current).toBe(5);
    expect(refusal.limit).toBe(MAX_FREE_ACCOUNTS);
    expect(refusal.message.toLowerCase()).toContain("upgrade");
  });

  it("names the moves that work, which is now more than one", () => {
    const refusal = accountAllowance(free, MAX_FREE_ACCOUNTS);
    if (refusal.ok) throw new Error("expected a refusal");
    /*
     * This assertion used to read the other way, and the reversal is the
     * point. The limit counted every account ever opened, so archiving freed
     * nothing and naming it would have offered a move that fails. It now
     * counts the accounts somebody is *using*: archiving one frees a place,
     * and coming back out of the archive needs a free place too, so the
     * reset that counting archived accounts existed to prevent cannot happen.
     * Three moves work, and the sentence names all three.
     */
    expect(refusal.message).toMatch(/archiv/i);
    expect(refusal.message).toMatch(/delete/i);
    expect(refusal.message.toLowerCase()).toContain("upgrade");
  });

  it("counts places rather than accounts, and says which account frees one", () => {
    // "This ledger has 3" beside five cards read as a wrong count, and
    // "archive one" sent somebody to the frozen one, which holds no place.
    const refusal = accountAllowance(free, MAX_FREE_ACCOUNTS);
    if (refusal.ok) throw new Error("expected a refusal");
    expect(refusal.message).toBe(
      "All 3 places on the free plan are in use. Archive or delete an account that is in use to free one, or upgrade under Settings.",
    );
  });
});

describe("why an account cannot be deleted", () => {
  const nothing = {
    transactionCount: 0,
    stagedTransactionCount: 0,
    postingCount: 0,
    recurrenceCount: 0,
    templateCount: 0,
  };

  it.each([
    [
      { ...nothing, transactionCount: 3, postingCount: 6 },
      "This account is used by 3 transactions. Archive it instead of deleting it.",
    ],
    [
      { ...nothing, postingCount: 2 },
      "This account is used by the history of transactions that have moved to another account. Archive it instead of deleting it.",
    ],
    [
      { ...nothing, recurrenceCount: 1, templateCount: 2 },
      "This account is used by 1 recurring transaction and 2 templates. Change those first, or archive the account instead of deleting it.",
    ],
    // A waiting row stops an archive too, so archiving is not offered over one.
    [
      { ...nothing, stagedTransactionCount: 1 },
      "This account is used by 1 staged row. Change that first.",
    ],
    [
      { ...nothing, transactionCount: 1, stagedTransactionCount: 2 },
      "This account is used by 1 transaction and 2 staged rows. Commit or discard what is staged, then archive the account instead of deleting it.",
    ],
  ])("says what names it and what to do instead: %o", (used, sentence) => {
    expect(accountInUseRefusal(used)).toBe(sentence);
  });
});

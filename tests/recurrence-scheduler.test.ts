import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  billingSweeps,
  idempotencySweeps,
  postingRepairs,
  SCHEDULER_SWEEPS,
  schedulerEnabled,
  schedulerLastSuccess,
  schedulerTickInterval,
  type SchedulerSweep,
} from "../src/server/metrics.js";
import {
  createRecurrenceScheduler,
  FIRST_TICK_DELAY_MS,
  FIRST_TICK_JITTER_MS,
  STOP_GRACE_MS,
  type RecurrenceSchedulerOptions,
} from "../src/server/recurrence-scheduler.js";
import type { TickSummary } from "../src/server/services/recurrences.js";
import type { BillingSweepSummary } from "../src/server/services/billing.js";

const nothing: TickSummary = {
  examined: 0,
  proposed: 0,
  failed: 0,
  notified: 0,
  capped: false,
};

const failing = async (): Promise<never> => {
  throw new Error("the database is having a bad minute");
};

function schedulerHarness(options: Partial<RecurrenceSchedulerOptions> = {}) {
  const armed: { delay: number; fire: () => void; timer: ReturnType<typeof timerFor> }[] = [];
  const timerFor = () => ({ clear: vi.fn(), unref: vi.fn() });
  const schedule = vi.fn((callback: () => void, delay: number) => {
    const timer = timerFor();
    armed.push({ delay, fire: callback, timer });
    return timer;
  });
  const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), failure: vi.fn() };
  const runTick = vi.fn(async () => nothing);
  // Stubbed, or the default reaches the real sweep and the real database. It
  // would be swallowed by the loop's own guard, which is exactly why leaving it
  // out would make these tests pass while proving nothing about it.
  const runReminders = vi.fn(async () => ({ examined: 0, sent: 0, failed: 0 }));
  // Stubbed for the same reason, and the same hazard: the real sweep reaches a
  // real database, the loop's own guard would swallow the failure, and these
  // tests would pass while proving nothing about the third thing on the tick.
  const runIdempotencySweep = vi.fn(async () => ({ swept: 0, capped: false }));
  // And this one writes into the books.
  const runRepairs = vi.fn(async () => ({ repaired: 0, failed: 0, capped: false }));
  // Stubbed for a fourth reason on top of the other two: the real sweep talks
  // to Stripe. A test that reached it would be a test that needs an account.
  const runBillingSweep = vi.fn(async () => ({
    examined: 0,
    written: 0,
    failed: 0,
    capped: false,
    skipped: true,
  }));
  const scheduler = createRecurrenceScheduler({
    enabled: true,
    tickSeconds: 60,
    runTick,
    runReminders,
    runIdempotencySweep,
    runRepairs,
    runBillingSweep,
    schedule,
    jitter: () => 0,
    logger,
    ...options,
  });
  const fireLast = async () => {
    armed.at(-1)!.fire();
    await vi.waitFor(() => expect(armed.length).toBeGreaterThan(1));
  };
  return {
    armed,
    fireLast,
    logger,
    runTick,
    runReminders,
    runIdempotencySweep,
    runRepairs,
    runBillingSweep,
    schedule,
    scheduler,
  };
}

describe("the recurrence scheduler loop", () => {
  it("arms the first tick soon after start, and unreferences every timer", async () => {
    const harness = schedulerHarness();

    expect(harness.scheduler.enabled).toBe(true);
    expect(harness.armed).toHaveLength(1);
    expect(harness.armed[0]!.delay).toBe(FIRST_TICK_DELAY_MS);
    expect(harness.armed[0]!.timer.unref).toHaveBeenCalledTimes(1);

    await harness.fireLast();
    expect(harness.armed[1]!.timer.unref).toHaveBeenCalledTimes(1);
  });

  /**
   * Every replica reaching for the same lock in the same millisecond after a
   * rolling restart leaves one working and the rest woken for nothing.
   */
  it("spreads the first tick over a window rather than firing on the dot", () => {
    const spread = new Set(
      Array.from({ length: 8 }, (_, index) => {
        const harness = schedulerHarness({
          jitter: () => (index / 8) * FIRST_TICK_JITTER_MS,
        });
        return harness.armed[0]!.delay;
      }),
    );
    expect(spread.size).toBe(8);
    expect(Math.max(...spread)).toBeLessThan(FIRST_TICK_DELAY_MS + FIRST_TICK_JITTER_MS);
  });

  /**
   * Re-armed after the tick resolves rather than on an interval, so a tick
   * slower than the interval runs less often instead of stacking behind itself.
   */
  it("waits for the tick to finish before arming the next one", async () => {
    let release: (summary: TickSummary) => void = () => {};
    const harness = schedulerHarness({
      runTick: () => new Promise<TickSummary>((resolve) => (release = resolve)),
    });

    harness.armed[0]!.fire();
    await Promise.resolve();
    expect(harness.armed).toHaveLength(1);

    release(nothing);
    await vi.waitFor(() => expect(harness.armed).toHaveLength(2));
    expect(harness.armed[1]!.delay).toBe(60_000);
  });

  it("comes straight back when a tick stopped at its catch-up cap", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({
        examined: 1,
        proposed: 1,
        failed: 0,
        notified: 0,
        capped: true,
      })),
    });

    await harness.fireLast();
    expect(harness.armed[1]!.delay).toBe(0);
  });

  it("logs a failing tick and keeps ticking", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => {
        throw new Error("database is away");
      }),
    });

    await harness.fireLast();
    // Through the narrowing log, because a tick's error can be a database
    // error whose message carries someone's draft in its bound parameters.
    expect(harness.logger.failure).toHaveBeenCalledWith(
      "Recurrence scheduler tick failed",
      expect.any(Error),
    );
    expect(harness.armed[1]!.delay).toBe(60_000);
  });

  it("tells a running tick to stop, and waits for it", async () => {
    let observed: boolean | undefined;
    let release: (summary: TickSummary) => void = () => {};
    let finished = false;
    const harness = schedulerHarness({
      runTick: (stopped) =>
        new Promise<TickSummary>((resolve) => {
          release = (summary) => {
            observed = stopped();
            finished = true;
            resolve(summary);
          };
        }),
    });

    harness.armed[0]!.fire();
    await Promise.resolve();
    const stopping = harness.scheduler.stop();
    expect(finished).toBe(false);

    release(nothing);
    await stopping;
    expect(observed).toBe(true);
    expect(finished).toBe(true);
    expect(harness.armed[0]!.timer.clear).toHaveBeenCalledTimes(1);
    expect(harness.armed).toHaveLength(1);
  });

  /**
   * Shutdown exits non-zero if closing resources throws, and a scheduler is
   * never a good enough reason for a container to report a failed stop.
   */
  it("resolves when the in-flight tick rejects", async () => {
    let reject: (error: Error) => void = () => {};
    const harness = schedulerHarness({
      runTick: () => new Promise<TickSummary>((_, no) => (reject = no)),
    });

    harness.armed[0]!.fire();
    await Promise.resolve();
    const stopping = harness.scheduler.stop();
    reject(new Error("torn off mid-transaction"));
    await expect(stopping).resolves.toBeUndefined();
  });

  it("gives up on a tick that outlasts the grace period", async () => {
    vi.useFakeTimers();
    try {
      const harness = schedulerHarness({ runTick: () => new Promise<TickSummary>(() => {}) });
      harness.armed[0]!.fire();
      await Promise.resolve();

      const stopping = harness.scheduler.stop();
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
      await expect(stopping).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("arms nothing at all when it is switched off", async () => {
    const harness = schedulerHarness({ enabled: false });

    expect(harness.scheduler.enabled).toBe(false);
    expect(harness.schedule).not.toHaveBeenCalled();
    await expect(harness.scheduler.stop()).resolves.toBeUndefined();
    expect(harness.runTick).not.toHaveBeenCalled();
    expect(harness.runReminders).not.toHaveBeenCalled();
  });

  it("sweeps template reminders on the same tick, after the proposals", async () => {
    const order: string[] = [];
    const harness = schedulerHarness({
      runTick: vi.fn(async () => {
        order.push("propose");
        return nothing;
      }),
      runReminders: vi.fn(async () => {
        order.push("remind");
        return { examined: 0, sent: 0, failed: 0 };
      }),
      runIdempotencySweep: vi.fn(async () => {
        order.push("prune");
        return { swept: 0, capped: false };
      }),
      runRepairs: vi.fn(async () => {
        order.push("repair");
        return { repaired: 0, failed: 0, capped: false };
      }),
      runBillingSweep: vi.fn(async () => {
        order.push("reconcile");
        return { examined: 0, written: 0, failed: 0, capped: false, skipped: true };
      }),
    });

    await harness.fireLast();

    // Proposals, then reminders, then the prune, then the repairs, then the
    // billing sweep. The order is the order somebody is waiting on: a
    // recurrence that proposes and a template that reminds on one day arrive in
    // that order, nobody is waiting on the retention sweep, and the billing
    // sweep goes last because it is the only one that depends on somebody
    // else's server being up.
    expect(order).toEqual(["propose", "remind", "prune", "repair", "reconcile"]);
  });

  /**
   * And the third sweep cannot stop the other two either.
   *
   * Three things share one tick and each has its own `try`, so a database that
   * refuses the prune costs the proposals nothing. This is the same case as the
   * reminder one below it, written out because "the same reasoning applies" is
   * how the third one comes to have no guard.
   */
  it("keeps ticking when the idempotency sweep throws", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({ ...nothing, capped: true })),
      runIdempotencySweep: vi.fn(async () => {
        throw new Error("the database is having a bad minute");
      }),
    });

    await harness.fireLast();

    expect(harness.logger.failure).toHaveBeenCalledWith(
      "Idempotency retention sweep failed",
      expect.any(Error),
    );
    // Still armed, and still armed immediately, because the tick that threw was
    // capped and its own signal must survive a failure beside it.
    expect(harness.armed.at(-1)!.delay).toBe(0);
  });

  it("says how many records it pruned, and says nothing when it pruned none", async () => {
    const quiet = schedulerHarness();
    await quiet.fireLast();
    expect(quiet.logger.debug).toHaveBeenCalled();
    expect(String(quiet.logger.debug.mock.calls.at(-1))).not.toContain("idempotency");

    const busy = schedulerHarness({
      runIdempotencySweep: vi.fn(async () => ({ swept: 12, capped: false })),
    });
    await busy.fireLast();
    // A tick that pruned something acted, so it is `info` rather than `debug`:
    // an operator who turned retention on should see it working without
    // enabling metrics.
    expect(String(busy.logger.info.mock.calls.at(-1))).toContain("pruned 12 idempotency records");
  });

  it("keeps ticking when looking for misposted entries throws", async () => {
    const harness = schedulerHarness({ runRepairs: failing });

    await harness.fireLast();

    expect(harness.logger.failure).toHaveBeenCalledWith(
      "Looking for wrongly posted entries failed",
      expect.any(Error),
    );
    expect(harness.runBillingSweep).toHaveBeenCalledOnce();
    expect(harness.armed.at(-1)!.delay).toBe(60_000);
  });

  it("comes straight back after a full pass of repairs, and says what it did", async () => {
    const quiet = schedulerHarness();
    await quiet.fireLast();
    expect(String(quiet.logger.debug.mock.calls.at(-1))).not.toContain("wrongly posted");

    const busy = schedulerHarness({
      runRepairs: vi.fn(async () => ({ repaired: 199, failed: 1, capped: true })),
    });
    await busy.fireLast();

    const line = String(busy.logger.info.mock.calls.at(-1));
    expect(line).toContain("put right 199 wrongly posted entries, 1 failed");
    expect(line).toContain("capped, so the next tick follows immediately");
    expect(busy.armed.at(-1)!.delay).toBe(0);
  });

  /**
   * And the last cannot stop the other four.
   *
   * This one is the likeliest of the five to fail, because it is the only one
   * that depends on a server nobody here operates. A Stripe outage must cost
   * the proposals, the reminders and the prune nothing at all.
   */
  it("keeps ticking when the billing sweep throws", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({ ...nothing, capped: true })),
      runBillingSweep: vi.fn(async () => {
        throw new Error("Stripe is unreachable");
      }),
    });

    await harness.fireLast();

    expect(harness.logger.failure).toHaveBeenCalledWith(
      "Billing reconciliation sweep failed",
      expect.any(Error),
    );
    expect(harness.armed.at(-1)!.delay).toBe(0);
  });

  it("says how many subscriptions it re-read, and says nothing when it re-read none", async () => {
    const quiet = schedulerHarness();
    await quiet.fireLast();
    expect(String(quiet.logger.debug.mock.calls.at(-1))).not.toContain("subscriptions");

    const busy = schedulerHarness({
      runBillingSweep: vi.fn(async () => ({
        examined: 4,
        written: 3,
        failed: 1,
        capped: false,
        skipped: false,
      })),
    });
    await busy.fireLast();
    // Written plus failed, not examined: a sweep that read four rows and found
    // all four already correct did nothing worth an operator's log line, and
    // counting examined would make every tick on a selling deployment `info`.
    expect(String(busy.logger.info.mock.calls.at(-1))).toContain("re-read 4 subscriptions");
  });

  /**
   * And the predicate the last job is handed is the live one, not `() => false`.
   *
   * `stopped` is passed separately to four of the five jobs on a tick, and
   * only the recurrence tick's copy was ever asserted — the billing one could
   * be replaced with a literal `false` and the whole file stayed green. It is
   * the job that most needs it: `stop()` gives up after STOP_GRACE_MS and
   * `closeDb()` then closes the pool, while the sweep is fifty sequential
   * Stripe round trips that cannot finish in five seconds. A sweep that never
   * hears about the stop runs on into a closed pool, and every row it has not
   * reached is counted failed and stamped as read, which puts it to the back of
   * a twelve-hour line for no reason but a restart.
   */
  it("tells a running billing sweep to stop, and not only the recurrence tick", async () => {
    let observed: boolean | undefined;
    let release: (summary: BillingSweepSummary) => void = () => {};
    const sweeping = vi.fn(
      (stopped: () => boolean) =>
        new Promise<BillingSweepSummary>((resolve) => {
          release = (summary) => {
            observed = stopped();
            resolve(summary);
          };
        }),
    );
    const harness = schedulerHarness({ runBillingSweep: sweeping });

    harness.armed[0]!.fire();
    // Last on the tick, so the four jobs in front of it have to resolve
    // before the sweep is the thing `stop()` is interrupting. Waiting on the
    // call rather than on a microtask or two, because how many of those the
    // four ahead of it take is not this test's business.
    await vi.waitFor(() => expect(sweeping).toHaveBeenCalled());
    const stopping = harness.scheduler.stop();

    release({ examined: 0, written: 0, failed: 0, capped: false, skipped: false });
    await stopping;
    // Read inside the sweep, after the stop: the predicate is live rather than
    // a boolean sampled when the tick began, which is the other way to get this
    // wrong and reads identically at the call site.
    expect(observed).toBe(true);
  });

  /**
   * The two sweeps share a tick, so neither may be able to stop the other. A
   * reminder that throws must not cost the proposals their catch-up signal, and
   * proposals that throw must not stop reminders being tried next time round.
   */
  it("keeps ticking when the reminder sweep throws", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({ ...nothing, capped: true })),
      runReminders: vi.fn(async () => {
        throw new Error("no mail server");
      }),
    });

    await harness.fireLast();

    expect(harness.logger.failure).toHaveBeenCalledWith(
      "Template reminder sweep failed",
      expect.any(Error),
    );
    // Still zero, which is the catch-up signal surviving a failed reminder.
    expect(harness.armed.at(-1)!.delay).toBe(0);
  });

  it("still sweeps reminders when a tick has nothing to propose", async () => {
    const harness = schedulerHarness();

    await harness.fireLast();

    expect(harness.runReminders).toHaveBeenCalledTimes(1);
  });

  /**
   * What a tick leaves in the log, which for a long time was nothing.
   *
   * `/metrics` is off unless a deployment asks for it, so a scheduler that is
   * proposing rows and one that stopped ticking a week ago produced identical
   * output. The counts are the answer, and the level is the other half of it: a
   * tick that did something is worth an operator's ordinary log and a tick that
   * found nothing due is not, or five minutes of silence becomes twelve lines
   * an hour saying so.
   */
  it("says at info what a tick actually did", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({
        examined: 4,
        proposed: 2,
        failed: 1,
        notified: 1,
        capped: false,
      })),
      runReminders: vi.fn(async () => ({ examined: 3, sent: 2, failed: 0 })),
    });

    await harness.fireLast();

    const said = String(harness.logger.info.mock.calls.at(-1)?.[0]);
    expect(said).toContain("examined 4 recurrences");
    expect(said).toContain("proposed 2");
    expect(said).toContain("failed 1");
    expect(said).toContain("notified 1");
    expect(said).toContain("sent 2 reminders");
    expect(harness.logger.debug).not.toHaveBeenCalled();
  });

  it("drops a quiet tick to debug rather than to nothing", async () => {
    const harness = schedulerHarness();

    await harness.fireLast();

    expect(harness.logger.info).not.toHaveBeenCalled();
    // Not silence. At `debug` an operator can still tell a schedule that looked
    // and found nothing from one that is not running at all, which is the
    // question this line exists to answer.
    expect(String(harness.logger.debug.mock.calls.at(-1)?.[0])).toContain("examined 0 recurrences");
  });

  it("names the catch-up cap in the same line, since the next tick is immediate", async () => {
    const harness = schedulerHarness({
      runTick: vi.fn(async () => ({ ...nothing, proposed: 5, capped: true })),
    });

    await harness.fireLast();

    expect(String(harness.logger.info.mock.calls.at(-1)?.[0])).toContain("capped");
  });
});

/** What a scrape reads off a gauge with no labels. */
const reading = async (gauge: typeof schedulerEnabled) => (await gauge.get()).values[0]?.value;

/** Each sweep's last stamp, keyed by sweep, as a scrape reads them. */
async function stamps(): Promise<Partial<Record<SchedulerSweep, number>>> {
  const { values } = await schedulerLastSuccess.get();
  return Object.fromEntries(values.map((sample) => [sample.labels.sweep, sample.value]));
}

/** How many times a sweep's own counter said `off`. */
const offCount = async (counter: typeof billingSweeps) =>
  (await counter.get()).values.find((sample) => sample.labels.outcome === "off")?.value ?? 0;

const noon = new Date("2026-10-24T12:00:00Z");
// Worked by hand rather than as `noon.getTime() / 1000`, so a stamp written in
// milliseconds cannot agree with it by construction: 2026-10-24 is day 20,750
// after 1970-01-01, and 20,750 × 86,400 + 12 × 3,600 = 1,792,843,200.
const NOON_SECONDS = 1_792_843_200;

/**
 * A stamp so many seconds after noon, to within half a second. Not exact,
 * because `vi.waitFor` moves a faked clock on by its fifty-millisecond interval
 * each time it polls; half a second still tells seconds from milliseconds by a
 * factor of a thousand.
 */
const atNoon = (seconds = 0) => expect.closeTo(NOON_SECONDS + seconds, 0);

/**
 * Whether anything is proposing, answerable on every profile.
 *
 * A single machine runs the scheduler inside the API process, so its ticks
 * arrive under `component="api"`; a split deployment turns it off there and
 * runs it alone. An alert written against either component was silent on the
 * other, and the staleness alert the deployment guide offered was `absent()`
 * over the tick counter, which fires for up to twenty seconds after every
 * restart because the first tick waits a delay and a jitter.
 */
describe("what the scheduler publishes about itself", () => {
  beforeEach(() => {
    for (const metric of [
      schedulerEnabled,
      schedulerTickInterval,
      schedulerLastSuccess,
      idempotencySweeps,
      postingRepairs,
      billingSweeps,
    ]) {
      metric.reset();
    }
    // The clock and nothing else, so `vi.waitFor` and the harness's timers
    // stay real and a stamp is a number known in advance.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(noon);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("says this process runs it, and how long it waits between ticks", async () => {
    schedulerHarness({ tickSeconds: 90 });

    expect(await reading(schedulerEnabled)).toBe(1);
    expect(await reading(schedulerTickInterval)).toBe(90);
  });

  /**
   * A gauge with no labels reads 0 before anything sets it, so a 0 read on its
   * own passes with the branch deleted. An enabled scheduler makes it 1 first,
   * and the one told not to run has to put it back.
   */
  it("says 0 where the process was told not to run it, and stamps nothing", async () => {
    await schedulerHarness().scheduler.stop();
    expect(await reading(schedulerEnabled)).toBe(1);

    const off = schedulerHarness({ enabled: false });
    await off.scheduler.stop();

    expect(await reading(schedulerEnabled)).toBe(0);
    expect(await reading(schedulerTickInterval)).toBe(0);
    expect(await stamps()).toEqual({});
  });

  it("stamps every sweep that ran to the end, in Unix seconds", async () => {
    vi.stubEnv("IDEMPOTENCY_RETENTION_HOURS", "24");
    const harness = schedulerHarness({
      runIdempotencySweep: vi.fn(async () => ({ swept: 3, capped: false })),
      runBillingSweep: vi.fn(async () => ({
        examined: 2,
        written: 1,
        failed: 0,
        capped: false,
        skipped: false,
      })),
    });

    await harness.fireLast();

    expect(await stamps()).toEqual({
      recurrences: atNoon(),
      reminders: atNoon(),
      idempotency: atNoon(),
      repairs: atNoon(),
      billing: atNoon(),
    });
  });

  /**
   * The alert this exists for is the time since a sweep's last success against
   * a multiple of the interval, and it must never fire for a sweep nobody
   * turned on. Retention is off unless a deployment asks for it and billing is
   * off wherever nothing is sold, so on most deployments two of the five return
   * at once on every tick — and left unstamped, both would read as stopped
   * since the day the process started.
   */
  it("stamps a sweep that found itself switched off, so no staleness alert reads it as stuck", async () => {
    vi.stubEnv("IDEMPOTENCY_RETENTION_HOURS", "");
    const harness = schedulerHarness({ tickSeconds: 300 });

    await harness.fireLast();

    // Both really were off on this tick, or the stamps prove nothing about it.
    expect(await offCount(idempotencySweeps)).toBe(1);
    expect(await offCount(billingSweeps)).toBe(1);
    const stamped = await stamps();
    expect(Object.keys(stamped).sort()).toEqual([...SCHEDULER_SWEEPS].sort());
    // One interval on, the last moment before the next tick is due, evaluated
    // the way the alert is: `time() - last_success > 3 * interval`.
    vi.setSystemTime(new Date(noon.getTime() + 300_000));
    const interval = (await reading(schedulerTickInterval))!;
    for (const sweep of SCHEDULER_SWEEPS) {
      expect(Date.now() / 1000 - stamped[sweep]! > 3 * interval, sweep).toBe(false);
    }
  });

  /**
   * A sweep that threw keeps the stamp it had, which is what lets the gap
   * since its last success grow until an alert notices. The recurrence tick is
   * the one the other four run behind, so when it throws none of them runs.
   */
  it.each<[SchedulerSweep, Partial<RecurrenceSchedulerOptions>, SchedulerSweep[]]>([
    ["recurrences", { runTick: failing }, []],
    ["reminders", { runReminders: failing }, ["billing", "idempotency", "recurrences", "repairs"]],
    [
      "idempotency",
      { runIdempotencySweep: failing },
      ["billing", "recurrences", "reminders", "repairs"],
    ],
    ["repairs", { runRepairs: failing }, ["billing", "idempotency", "recurrences", "reminders"]],
    [
      "billing",
      { runBillingSweep: failing },
      ["idempotency", "recurrences", "reminders", "repairs"],
    ],
  ])(
    "leaves %s unstamped when it throws, and stamps what ran beside it",
    async (_sweep, options, ran) => {
      const harness = schedulerHarness(options);

      await harness.fireLast();

      expect(Object.keys(await stamps()).sort()).toEqual(ran);
    },
  );

  it("keeps a sweep's last success when a later run of it throws", async () => {
    let unreachable = false;
    const harness = schedulerHarness({
      runBillingSweep: vi.fn(async () => {
        if (unreachable) throw new Error("Stripe is unreachable");
        return { examined: 1, written: 0, failed: 0, capped: false, skipped: false };
      }),
    });
    await harness.fireLast();

    unreachable = true;
    vi.setSystemTime(new Date(noon.getTime() + 60_000));
    harness.armed.at(-1)!.fire();
    await vi.waitFor(() => expect(harness.armed).toHaveLength(3));

    const stamped = await stamps();
    expect(stamped.recurrences).toEqual(atNoon(60));
    expect(stamped.billing).toEqual(atNoon());
  });
});

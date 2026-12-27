import { getConfig } from "./config.js";
import {
  configuredIdempotencyRetentionHours,
  configuredRecurrenceTickSeconds,
} from "./config-limits.js";
import { runBillingReconciliation, type BillingSweepSummary } from "./services/billing.js";
import { pruneIdempotencyRecords } from "./services/helpers.js";
import { runDueNotifications, type NotificationTickSummary } from "./services/notifications.js";
import { repairMispostedEntries, type RepairSummary } from "./services/posting-repairs.js";
import { runDueRecurrences, type TickSummary } from "./services/recurrences.js";
import { log } from "./log.js";
import {
  billingSweeps,
  idempotencySweeps,
  postingRepairs,
  recurrenceOccurrences,
  reminderSweeps,
  schedulerEnabled,
  schedulerLastSuccess,
  schedulerTickDuration,
  schedulerTickInterval,
  schedulerTicks,
  type SchedulerSweep,
} from "./metrics.js";

/**
 * How long after the process starts listening the first tick fires.
 *
 * Short, so a container restarted after downtime shows its backlog right away
 * rather than an interval later, and after `serve()` has returned so a slow
 * first tick can never delay a readiness probe.
 */
export const FIRST_TICK_DELAY_MS = 5_000;

/**
 * Spread over the first tick so a rolling restart does not have every replica
 * read the same due list in the same millisecond. They would still divide the
 * work, each skipping what another holds, but they would all pay for the scan
 * and most would come away with the leavings.
 */
export const FIRST_TICK_JITTER_MS = 15_000;

/**
 * How long `stop()` waits for a tick already in flight.
 *
 * Under the shutdown deadline, because overrunning it force-exits the process
 * with a non-zero code. A tick torn off mid-transaction rolls back whole and
 * the next start resumes from the watermark, so waiting longer buys nothing.
 */
export const STOP_GRACE_MS = 5_000;

type Timer = { clear: () => void; unref: () => void };

/**
 * Injectable so a test can read what was said, and defaulted to `log` rather
 * than to `console` — see the same note in `server-lifecycle.ts`. A default of
 * `console` is a `LOG_LEVEL` gate this module simply is not behind.
 *
 * `debug` is here because a tick that found nothing due is worth a line and is
 * not worth an operator's `info` log every five minutes: at the default level a
 * quiet schedule says nothing, and at `debug` it says it looked.
 */
type SchedulerLogger = {
  debug: (message: string) => void;
  info: (message: string) => void;
  error: (message: string, error?: unknown) => void;
  /** The narrowing log for caught database errors; see log.failure. */
  failure: (context: string, error: unknown) => void;
};

export type RecurrenceScheduler = { enabled: boolean; stop: () => Promise<void> };

export type RecurrenceSchedulerOptions = {
  enabled?: boolean;
  tickSeconds?: number;
  runTick?: (stopped: () => boolean) => Promise<TickSummary>;
  /**
   * Typed by what it returns, not as `unknown`, since a tick now counts it.
   * The three numbers are the sweep's whole report and a caller substituting a
   * fake has to produce them, which is what stops a test's stub and the real
   * sweep drifting into meaning different things.
   */
  runReminders?: (stopped: () => boolean) => Promise<NotificationTickSummary>;
  /** Substitutable for the same reason the other two are: a test needs a fake. */
  runIdempotencySweep?: () => Promise<{ swept: number; capped: boolean }>;
  /** Substitutable like the rest, and the only one here to write into the books. */
  runRepairs?: (stopped: () => boolean) => Promise<RepairSummary>;
  /**
   * The fifth job, and the only one that talks to anything outside this
   * deployment. Substitutable so a test can drive it without a Stripe account.
   */
  runBillingSweep?: (stopped: () => boolean) => Promise<BillingSweepSummary>;
  schedule?: (callback: () => void, milliseconds: number) => Timer;
  jitter?: () => number;
  logger?: SchedulerLogger;
};

function defaultSchedule(callback: () => void, milliseconds: number): Timer {
  const timer = setTimeout(callback, milliseconds);
  return { clear: () => clearTimeout(timer), unref: () => timer.unref() };
}

/**
 * Marks one sweep as having run to the end, in the seconds Prometheus' `time()`
 * answers in, so `time()` minus it is how long ago with no conversion. In
 * milliseconds that difference is a large negative number that never crosses
 * a threshold, and the alert written against it never fires.
 *
 * Called inside each sweep's own `try`, after it resolved, and never from a
 * `finally`: a sweep that threw on every tick would otherwise read as fresh
 * forever, which is the stopped scheduler this exists to show. Per sweep rather
 * than once per tick for the same reason one level down. The five share a tick
 * and each has its own `try`, so a reminder sweep that has failed for a week
 * sits beside proposals that succeed every five minutes, and one stamp at the
 * end of the tick would call that tick healthy.
 *
 * A sweep that returned because it is switched off — retention left at
 * forever, billing where nothing is sold — is stamped like one that did work.
 * It ran to the end, and left unstamped it reads as a sweep that stopped on the
 * day the process started, to the same staleness alert written for the other
 * three: every deployment that sells nothing would page for it. How often each
 * sweep finds itself off is `idempotency_sweeps_total` and
 * `billing_sweeps_total`, as `off`.
 */
function ranToTheEnd(sweep: SchedulerSweep) {
  schedulerLastSuccess.set({ sweep }, Date.now() / 1000);
}

export function createRecurrenceScheduler(
  options: RecurrenceSchedulerOptions = {},
): RecurrenceScheduler {
  const {
    enabled = getConfig().recurrenceSchedulerEnabled,
    tickSeconds = configuredRecurrenceTickSeconds(),
    runTick = runDueRecurrences,
    runReminders = runDueNotifications,
    runIdempotencySweep = pruneIdempotencyRecords,
    runRepairs = repairMispostedEntries,
    runBillingSweep = runBillingReconciliation,
    schedule = defaultSchedule,
    jitter = () => Math.random() * FIRST_TICK_JITTER_MS,
    logger = log,
  } = options;

  // Said either way, because which process runs this differs by profile and
  // nothing else says which. A single machine runs it inside the API, so its
  // ticks arrive under `component="api"`; a split deployment turns it off there
  // and runs it in a process of its own. An alert pinned to one component is
  // silent on the other profile, and the sum of this across a deployment is
  // not: zero is a deployment where nothing is proposing anything.
  if (!enabled) {
    schedulerEnabled.set(0);
    schedulerTickInterval.set(0);
    return { enabled: false, stop: async () => {} };
  }
  schedulerEnabled.set(1);
  schedulerTickInterval.set(tickSeconds);

  let stopping = false;
  let timer: Timer | undefined;
  let inFlight: Promise<unknown> | undefined;

  const arm = (milliseconds: number) => {
    if (stopping) return;
    timer = schedule(() => void cycle(), milliseconds);
    // Never the reason a finished process stays open.
    timer.unref();
  };

  const cycle = async () => {
    const running = (async () => {
      const stopTimer = schedulerTickDuration.startTimer();
      try {
        const summary = await runTick(() => stopping);
        // The three numbers a tick produces, each as its own outcome rather
        // than three metrics: examined without proposed is a schedule that is
        // running and finding nothing due, which is the healthy case and looks
        // identical to a broken one in a count of proposals alone.
        recurrenceOccurrences.inc({ outcome: "examined" }, summary.examined);
        recurrenceOccurrences.inc({ outcome: "proposed" }, summary.proposed);
        recurrenceOccurrences.inc({ outcome: "failed" }, summary.failed);
        recurrenceOccurrences.inc({ outcome: "notified" }, summary.notified);
        if (summary.capped) recurrenceOccurrences.inc({ outcome: "capped" });
        ranToTheEnd("recurrences");
        // Reminders ride the same tick rather than a loop of their own. They are
        // due on a schedule of the same shape, read by a query of the same shape,
        // and a second timer would be a second thing to configure, a second
        // thing to shut down, and a second thing to notice had stopped.
        //
        // After the proposals, so a recurrence that proposes and a template that
        // reminds on one day arrive in that order. Its own try, because a
        // reminder that fails must not cost the proposals their catch-up signal.
        let sent = 0;
        let sweepFailed = 0;
        try {
          const reminders = await runReminders(() => stopping);
          reminderSweeps.inc({ outcome: "examined" }, reminders.examined);
          reminderSweeps.inc({ outcome: "sent" }, reminders.sent);
          reminderSweeps.inc({ outcome: "failed" }, reminders.failed);
          sent = reminders.sent;
          sweepFailed = reminders.failed;
          ranToTheEnd("reminders");
        } catch (error) {
          reminderSweeps.inc({ outcome: "swept_failed" });
          logger.failure("Template reminder sweep failed", error);
        }
        // And the idempotency sweep, on the same tick and for the same reason
        // the reminders ride it: due on a schedule of the same shape, and a
        // second timer would be a second thing to configure, shut down and
        // notice had stopped.
        //
        // Its own try, so a sweep that fails costs the proposals and the
        // reminders nothing — and after them, because it is the only one of the
        // three nobody is waiting on. It returns without a query when retention is
        // off, which is the default, so a deployment that never asked pays a
        // function call per tick.
        let sweptRecords = 0;
        try {
          const pruned = await runIdempotencySweep();
          if (configuredIdempotencyRetentionHours() === 0) {
            idempotencySweeps.inc({ outcome: "off" });
          } else {
            idempotencySweeps.inc({ outcome: "swept" }, pruned.swept);
            if (pruned.capped) idempotencySweeps.inc({ outcome: "capped" });
          }
          sweptRecords = pruned.swept;
          ranToTheEnd("idempotency");
        } catch (error) {
          idempotencySweeps.inc({ outcome: "failed" });
          logger.failure("Idempotency retention sweep failed", error);
        }
        // And what a 0.2.2 server posted in the wrong place, which the pass at
        // startup is too early to have seen the last of. Its own try, as above,
        // and before billing, which can spend minutes on somebody else's server
        // while a balance is out.
        let repaired = 0;
        let unrepaired = 0;
        let moreToRepair = false;
        try {
          const repairs = await runRepairs(() => stopping);
          repaired = repairs.repaired;
          unrepaired = repairs.failed;
          moreToRepair = repairs.capped;
          if (repairs.capped) postingRepairs.inc({ outcome: "capped" });
          ranToTheEnd("repairs");
        } catch (error) {
          postingRepairs.inc({ outcome: "swept_failed" });
          logger.failure("Looking for wrongly posted entries failed", error);
        }
        // And the billing sweep, last of the five and for the same reasons: the
        // schedule it is due on has the same shape, and a second timer would be
        // a second thing to configure, shut down and notice had stopped.
        //
        // Its own try, so Stripe being unreachable costs the other four
        // nothing — this is the only job that depends on somebody else's server
        // being up. It returns without a query where no Stripe is configured,
        // which is the default, so a deployment that sells nothing pays a
        // function call per tick.
        let reconciled = 0;
        try {
          const billing = await runBillingSweep(() => stopping);
          if (billing.skipped) {
            billingSweeps.inc({ outcome: "off" });
          } else {
            billingSweeps.inc({ outcome: "examined" }, billing.examined);
            billingSweeps.inc({ outcome: "written" }, billing.written);
            billingSweeps.inc({ outcome: "failed" }, billing.failed);
            if (billing.capped) billingSweeps.inc({ outcome: "capped" });
          }
          reconciled = billing.written + billing.failed;
          ranToTheEnd("billing");
        } catch (error) {
          billingSweeps.inc({ outcome: "swept_failed" });
          logger.failure("Billing reconciliation sweep failed", error);
        }
        // Said out loud, and not only counted.
        //
        // `/metrics` is off unless a deployment asks for it, so without this a
        // working scheduler and a stopped one produce identical logs — which is
        // the failure this whole feature exists to avoid, one level up. The
        // level splits on whether anything happened: a tick that proposed a row,
        // sent a reminder or failed at either is `info` and belongs in an
        // ordinary log, and a tick that found nothing due is `debug`, because
        // most of them find nothing due and an operator did not ask to hear
        // about it every five minutes.
        //
        // Counts and no identities. Which recurrence proposed what is the audit
        // trail's business and the ledger's; this line is about whether the
        // schedule is running.
        const acted =
          summary.proposed +
          summary.notified +
          summary.failed +
          sent +
          sweepFailed +
          sweptRecords +
          repaired +
          unrepaired +
          reconciled;
        const line =
          `Scheduler tick: examined ${summary.examined} recurrence${summary.examined === 1 ? "" : "s"}, ` +
          `proposed ${summary.proposed}, failed ${summary.failed}, notified ${summary.notified}; ` +
          `sent ${sent} reminder${sent === 1 ? "" : "s"}, ${sweepFailed} failed` +
          (sweptRecords > 0 ? `; pruned ${sweptRecords} idempotency records` : "") +
          (repaired + unrepaired > 0
            ? `; put right ${repaired} wrongly posted entr${repaired === 1 ? "y" : "ies"}, ${unrepaired} failed`
            : "") +
          (reconciled > 0 ? `; re-read ${reconciled} subscriptions` : "") +
          (summary.capped || moreToRepair ? "; capped, so the next tick follows immediately" : "");
        if (acted > 0) logger.info(line);
        else logger.debug(line);
        // A recurrence that filled its catch-up cap has strictly advanced its
        // watermark, so coming straight back drains a backlog at full speed and
        // still terminates. So does a full pass of repairs, which takes every
        // entry it tried out of the next one. Everything else waits out the
        // interval.
        schedulerTicks.inc({ outcome: "ok" });
        return summary.capped || moreToRepair;
      } catch (error) {
        schedulerTicks.inc({ outcome: "failed" });
        // A tick that throws must not take the process with it and must not
        // stop the next one. A database that is down comes back; a loop that
        // died does not, and a silently stopped scheduler is the whole failure
        // this feature exists to avoid.
        logger.failure("Recurrence scheduler tick failed", error);
        return false;
      } finally {
        stopTimer();
      }
    })();
    inFlight = running;
    const capped = await running;
    if (inFlight === running) inFlight = undefined;
    arm(capped ? 0 : tickSeconds * 1000);
  };

  arm(FIRST_TICK_DELAY_MS + jitter());

  return {
    enabled: true,
    stop: async () => {
      stopping = true;
      timer?.clear();
      // Bounded and never rejecting. `complete()` exits 1 if closeResources
      // throws, and a second signal during draining force-exits without waiting
      // at all: neither is something a scheduler should be able to cause.
      await Promise.race([
        inFlight ?? Promise.resolve(),
        new Promise((resolve) => {
          const bound = setTimeout(resolve, STOP_GRACE_MS);
          bound.unref();
        }),
      ]).catch(
        // Nothing reaches this: a tick catches and logs its own failure and
        // answers false. It is here so that stopping cannot reject, as above.
        () => undefined,
      );
    },
  };
}

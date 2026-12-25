import { and, eq, sql } from "drizzle-orm";
import type { RecurrenceFrequencyName } from "../../shared/domain.js";
import {
  addDays,
  calendarDayIn,
  clockTimeIn,
  latestOccurrence,
  nextOccurrenceAfter,
  type RecurrenceMonthPolicy,
  type RecurrencePosition,
  type RecurrenceWeekendPolicy,
} from "../../shared/recurrence-dates.js";
import { getConfig } from "../config.js";
import { configuredRecurrenceClaimLimit } from "../config-limits.js";
import { getDb } from "../db/client.js";
import { templateNotifications, transactionTemplates, user } from "../db/schema.js";
import { log } from "../log.js";
import {
  mailEnabled,
  recurrenceProposedMessage,
  sendMail,
  templateReminderMessage,
} from "../mail.js";

/**
 * A reminder's rule, which is a recurrence's with one addition: `frequency` may
 * be null, and that means it happens once.
 */
export type NotificationRule = {
  frequency: RecurrenceFrequencyName | null;
  interval: number;
  anchorDate: string;
  monthPolicy: RecurrenceMonthPolicy;
  weekendPolicy: RecurrenceWeekendPolicy;
  position: RecurrencePosition | null;
};

/**
 * How far ahead to look past occurrences a policy passed over.
 *
 * A monthly rule on the 31st with `skip` misses seven months of a year, and a
 * weekend policy of `skip` can miss several in a row for a weekly rule that
 * lands on a Saturday. Beyond a year of consecutive skips there is no schedule
 * left to speak of, and the bound is what stops a rule nobody can satisfy
 * spinning inside a scheduler tick.
 */
const MAX_SKIPPED_LOOKAHEAD = 400;

export type NotificationOccurrence = {
  /** The instance's identity in the schedule, which the watermark records. */
  occurrenceDate: string;
  /** The day the mail goes, which a weekend policy can move. */
  sendDate: string;
};

/**
 * The next reminder this rule owes after `cursor`, or null when it owes none.
 *
 * A one-time reminder owes exactly one, on its anchor, and nothing afterward —
 * which is what a null return means and what leaves `nextNotificationDate` null
 * so the scheduler stops looking at the row.
 */
function nextNotificationAfter(
  rule: NotificationRule,
  cursor: string | null,
): NotificationOccurrence | null {
  if (rule.frequency === null) {
    if (cursor !== null) return null;
    return { occurrenceDate: rule.anchorDate, sendDate: rule.anchorDate };
  }
  // The day before the anchor, so the anchor itself is the first thing owed. The
  // shared helper is strictly-after by design, because for a recurrence the
  // cursor is always something already decided.
  let after = cursor ?? addDays(rule.anchorDate, -1);
  const repeating = { ...rule, frequency: rule.frequency };
  for (let step = 0; step < MAX_SKIPPED_LOOKAHEAD; step += 1) {
    const occurrence = nextOccurrenceAfter(repeating, after);
    if (occurrence.postedDate !== null) {
      return {
        occurrenceDate: occurrence.occurrenceDate,
        sendDate: occurrence.postedDate,
      };
    }
    after = occurrence.occurrenceDate;
  }
  return null;
}

/**
 * The furthest a weekend policy sends a reminder ahead of the day it is for:
 * the Friday before a Sunday.
 */
const SENT_AHEAD_DAYS = 2;

/**
 * The most recent reminder that is due and has not been sent, which is the whole
 * backlog in one message.
 *
 * It was reached by stepping forward from the last one sent, fifty at a time, so
 * a monthly reminder started years back caught up over several sweeps and sent a
 * message for each.
 */
function latestOwed(
  rule: NotificationRule,
  cursor: string | null,
  today: string,
  isDue: (sendDate: string) => boolean,
): NotificationOccurrence | null {
  if (rule.frequency === null) {
    const only = nextNotificationAfter(rule, cursor);
    return only && isDue(only.sendDate) ? only : null;
  }
  const found = latestOccurrence(
    { ...rule, frequency: rule.frequency },
    cursor ?? addDays(rule.anchorDate, -1),
    addDays(today, SENT_AHEAD_DAYS),
    ({ postedDate }) => postedDate !== null && isDue(postedDate),
  );
  return found && { occurrenceDate: found.occurrenceDate, sendDate: found.postedDate! };
}

export const notificationRuleOf = (row: {
  frequency: RecurrenceFrequencyName | null;
  interval: number;
  anchorDate: string;
  monthPolicy: RecurrenceMonthPolicy;
  weekendPolicy: RecurrenceWeekendPolicy;
  positionOrdinal: number | null;
  positionWeekday: number | null;
}): NotificationRule => ({
  frequency: row.frequency,
  interval: row.interval,
  anchorDate: row.anchorDate,
  monthPolicy: row.monthPolicy,
  weekendPolicy: row.weekendPolicy,
  position:
    row.positionOrdinal !== null && row.positionWeekday !== null
      ? {
          ordinal: row.positionOrdinal as RecurrencePosition["ordinal"],
          weekday: row.positionWeekday,
        }
      : null,
});

/**
 * Whether a reminder dated `sendDate` at `notifyAt` has come around yet, on
 * this person's clock.
 *
 * The date on its own is not enough — that is the whole difference between this
 * and a recurrence — so a reminder set for the evening does not go out at one in
 * the morning to somebody who asked for eight.
 */
function notificationIsDue(sendDate: string, notifyAt: string, today: string, nowTime: string) {
  if (sendDate < today) return true;
  return sendDate === today && nowTime >= notifyAt;
}

/**
 * The address to write to, and null when there is nobody to write to.
 *
 * An unverified address is written to anyway. Verification exists so a stranger
 * cannot claim somebody else's address at sign-up; this is mail to an account
 * that already exists, asked for from inside it, and a deployment with
 * verification off has no unverified state to speak of.
 */
async function recipientOf(userId: string) {
  const [row] = await getDb()
    .select({ email: user.email, name: user.name })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row ?? null;
}

/**
 * Tell somebody the scheduler proposed from their recurrence.
 *
 * Reports whether anything was sent rather than throwing, and every reason for
 * not sending is a quiet one: mail is a courtesy on top of a schedule that has
 * already done its work, and a deployment with no SMTP must not have its
 * scheduler fail on every tick.
 */
export async function notifyRecurrenceProposed(
  userId: string,
  proposed: { recurrenceId: string; recurrenceName: string; occurrenceDates: string[] },
) {
  if (!mailEnabled() || !proposed.occurrenceDates.length) return false;
  const recipient = await recipientOf(userId);
  if (!recipient) return false;
  const message = recurrenceProposedMessage(
    proposed.recurrenceName,
    proposed.occurrenceDates,
    getConfig().baseUrl,
  );
  return sendMail({
    to: recipient.email,
    ...message,
    // After the spread, so it overrides the kind the message carries. A failed
    // send names the row rather than "a recurrence proposal notice", which on a
    // deployment with several recurrences is no help at all.
    about: `recurrence proposal ${proposed.recurrenceId}`,
  });
}

export type NotificationTickSummary = {
  examined: number;
  sent: number;
  failed: number;
};

/**
 * One pass over every template reminder that has come around, for everybody.
 *
 * The same shape as the recurrence sweep and for the same reasons: a prefilter
 * that over-selects by a day because a calendar date is "today" somewhere from
 * UTC-12 to UTC+14, the claim taken row by row with `skip locked` so replicas
 * divide the work instead of queueing behind each other, and one row's failure
 * never ending the sweep.
 */
export async function runDueNotifications(
  stopped: () => boolean = () => false,
): Promise<NotificationTickSummary> {
  // Nothing at all when there is nowhere to send, because the watermark here
  // exists only to record what has been sent. Sweeping without a mail server
  // would move it past every occurrence and call them done, so configuring SMTP
  // a month later would find a schedule that had quietly eaten its own backlog —
  // and the form promises the opposite, that a reminder is kept until there is
  // somewhere to send it.
  //
  // Unlike a recurrence, whose watermark records a proposal that really happened
  // and must advance whether or not anybody was told.
  if (!mailEnabled()) return { examined: 0, sent: 0, failed: 0 };

  const due = await getDb().execute<{
    id: string;
    user_id: string;
    timezone: string;
    next_notification_date: string;
    notify_at: string;
  }>(sql`
    select n.id,
           n.user_id,
           -- Read here so a row the prefilter over-selected can be passed over
           -- without opening a transaction and taking a row lock for it. The
           -- recurrence sweep does the same with its own next date.
           n.next_notification_date,
           n.notify_at,
           coalesce(p.timezone, 'UTC') as timezone
      from ${templateNotifications} n
      left join user_preferences p on p.user_id = n.user_id
     where n.next_notification_date is not null
     -- The same bound the recurrence sweep uses, and the same reason it is not
     -- AGENTS.md's forbidden move: this database date bounds candidates and
     -- decides nothing. +1 is wide enough to catch every zone ahead of UTC, a
     -- zone behind waits for a later tick, and whether a row is really due is
     -- answered per row below by calendarDayIn and clockTimeIn against the
     -- person's own timezone. Asking the database what day it is for them is
     -- the move the invariant forbids; asking it for a wide enough window is
     -- not.
       and n.next_notification_date <= ((now() at time zone 'UTC')::date + 1)
     order by n.next_notification_date, n.user_id, n.id
     limit ${configuredRecurrenceClaimLimit()}
  `);

  let examined = 0;
  let sent = 0;
  let failed = 0;
  for (const row of due.rows) {
    if (stopped()) break;
    examined += 1;
    // Read out here rather than inside the transaction, so a one-connection
    // deployment cannot deadlock on a preference lookup it already holds a
    // connection for.
    const now = new Date();
    const timezone = String(row.timezone);
    const today = calendarDayIn(now, timezone);
    const nowTime = clockTimeIn(now, timezone);
    // The prefilter deliberately over-selects by a day, because a calendar date
    // is "today" somewhere from UTC-12 to UTC+14, and it knows nothing about the
    // hour asked for. Deciding here costs a comparison; deciding inside the
    // claim cost a transaction and a row lock on every tick for a reminder that
    // was hours away.
    if (
      !notificationIsDue(String(row.next_notification_date), String(row.notify_at), today, nowTime)
    ) {
      continue;
    }
    try {
      const owed = await claimDueNotification(String(row.id), String(row.user_id), today, nowTime);
      if (owed) {
        if (await deliver(String(row.user_id), owed)) {
          sent += 1;
        } else {
          // sendMail reports refusal by returning false, never by throwing, so
          // a refusing relay used to land in neither count: the sweep said
          // "0 failed" while the watermark had already advanced and the
          // reminder was gone. A consumed reminder that reached nobody is a
          // failure, and the operator's count is the only place it can show.
          failed += 1;
          log.warn(
            `Template reminder ${row.id} was claimed but the relay refused the message. ` +
              "The watermark has advanced, so this occurrence will not be retried.",
          );
        }
      }
    } catch (error) {
      // One reminder must never end the sweep, for the same reason one
      // recurrence must not: this loop serves every tenant at once and runs the
      // most overdue first, so a row that throws every time is first every time.
      failed += 1;
      log.failure(`Template reminder ${row.id} could not be sent`, error);
    }
  }
  return { examined, sent, failed };
}

type OwedReminder = {
  /** Carried for the same reason a recurrence carries its own: a failed send
   * should name the row, and the template's name is somebody's own text. */
  templateId: string;
  templateName: string;
  occurrenceDate: string;
  repeats: boolean;
};

/**
 * Advance the watermark, and say what to write about.
 *
 * The watermark moves in the same transaction that claims the row, before
 * anything is sent. That way a mail server that is refusing connections costs
 * one missed reminder rather than one per tick forever, which is the trade the
 * password reset path already makes: a message is a courtesy, and a queue of
 * retries nobody can see is worse than a gap.
 *
 * A backlog collapses to its most recent occurrence. Somebody coming back from
 * a week of downtime wants to know they were meant to do this, not to read seven
 * copies of it.
 */
async function claimDueNotification(
  id: string,
  userId: string,
  today: string,
  nowTime: string,
): Promise<OwedReminder | null> {
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({
        notification: templateNotifications,
        templateName: transactionTemplates.name,
      })
      .from(templateNotifications)
      .innerJoin(
        transactionTemplates,
        // The owner as well, though the id alone is unique: a cluster refuses
        // to lock rows joined on anything but what they are distributed by.
        and(
          eq(transactionTemplates.userId, templateNotifications.userId),
          eq(transactionTemplates.id, templateNotifications.templateId),
        ),
      )
      .where(and(eq(templateNotifications.id, id), eq(templateNotifications.userId, userId)))
      .for("update", { skipLocked: true });
    if (!row) return null;

    const rule = notificationRuleOf(row.notification);
    const owed = latestOwed(rule, row.notification.lastNotifiedDate, today, (sendDate) =>
      notificationIsDue(sendDate, row.notification.notifyAt, today, nowTime),
    );
    if (!owed) return null;

    const following = nextNotificationAfter(rule, owed.occurrenceDate);
    await tx
      .update(templateNotifications)
      .set({
        lastNotifiedDate: owed.occurrenceDate,
        nextNotificationDate: following?.sendDate ?? null,
        updatedAt: new Date(),
      })
      // Scoped by owner as well as id, though the select above already held
      // this row under `for update` and the id is unique on its own. Two
      // reasons it is spelled out rather than left to the reader: a write whose
      // safety depends on the statement above it loses that safety silently the
      // day somebody changes the statement above it, and `0023` makes
      // `template_notification`'s primary key `(user_id, id)` and distributes
      // it by `user_id`, so without the owner this is the one write in the
      // directory a Citus cluster cannot route to a single shard.
      .where(
        and(
          eq(templateNotifications.id, row.notification.id),
          eq(templateNotifications.userId, userId),
        ),
      );

    return {
      templateId: row.notification.templateId,
      templateName: row.templateName,
      occurrenceDate: owed.occurrenceDate,
      repeats: rule.frequency !== null,
    };
  });
}

async function deliver(userId: string, owed: OwedReminder) {
  if (!mailEnabled()) return false;
  const recipient = await recipientOf(userId);
  if (!recipient) return false;
  const message = templateReminderMessage(
    owed.templateName,
    owed.occurrenceDate,
    getConfig().baseUrl,
    owed.repeats,
  );
  return sendMail({
    to: recipient.email,
    ...message,
    about: `template reminder ${owed.templateId}`,
  });
}

/** For a caller writing the row: where the schedule starts from. */
export function firstNotificationDate(rule: NotificationRule) {
  return nextNotificationAfter(rule, null)?.sendDate ?? null;
}

/**
 * For a caller writing a row whose watermark it already knows: the day the
 * next reminder after `lastNotifiedDate` goes, by the sweep's own rule, or
 * null when the rule owes nothing more.
 *
 * The one caller is a template arriving in a Simple Balance file, which brings
 * the watermark of the copy that sent it. Seeding the next date from the first
 * occurrence instead would put a one-time reminder that already went back on
 * the schedule, and the sweep would send it a second time.
 */
export function notificationDateAfter(rule: NotificationRule, lastNotifiedDate: string) {
  return nextNotificationAfter(rule, lastNotifiedDate)?.sendDate ?? null;
}

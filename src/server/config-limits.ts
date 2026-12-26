import { MAX_BULK_SELECTION_ENTRIES } from "../shared/domain.js";

export const DEFAULT_CSV_MAX_BYTES = 10 * 1024 * 1024;
const MAX_CSV_CONFIGURATION_BYTES = 100 * 1024 * 1024;
/**
 * One import stages at most what one mass action can then commit, edit or
 * delete. A larger import produced a queue that could only be cleared a
 * selection at a time, which is a cap doing damage rather than protecting
 * anything. Lowering it with CSV_MAX_ROWS is a deployment's business; asking
 * for more than the bulk cap warns and runs at the default, which is the cap,
 * because the extra rows could only ever have staged a queue no single action
 * clears.
 */
export const DEFAULT_CSV_MAX_ROWS = MAX_BULK_SELECTION_ENTRIES;
export const MAX_CSV_CONFIGURATION_ROWS = MAX_BULK_SELECTION_ENTRIES;

/**
 * The most rows one export writes, and deliberately not the import cap.
 *
 * They are answers to different questions. The import cap is a fact about what
 * one mass action can then clear — ten thousand rows is the number a commit, a
 * mass edit and a mass delete all share, so a file that stages more than one
 * action can clear is a cap doing damage. The export is the exit, and capping
 * the exit at what one import can take would mean a forty-thousand-row ledger
 * cannot leave this product whole, which is a worse failure than a file its own
 * importer asks you to split.
 *
 * So the gap stays, and what closes it is both refusals naming the remedy
 * rather than either number moving.
 */
export const CSV_EXPORT_MAX_ROWS = 100_000;

/**
 * The most one tool reply lists of a register, and of a CSV export.
 *
 * A route streams a download to a browser that saves it; a tool reply lands in
 * a model's context, whole, and is sent twice — `structuredContent` and its
 * JSON text copy. Claude Code stops a tool result at 25,000 tokens and claude.ai
 * at about 150,000 characters, and the directories ask for frugal output. A
 * register row is about 240 characters, its payee among them, and a CSV row
 * about 370 once it is escaped into JSON, so these keep one copy of either near
 * 48,000 and 37,000 characters. Over them the tool refuses and says to ask for a shorter range,
 * as the route already does at its own larger limits, rather than truncating:
 * a CSV missing its tail reads back as a ledger missing money.
 *
 * The transport passes them, as `exportLedgerFile`'s limits are passed, so the
 * browser's download and register keep the limits they had.
 */
export const MCP_REGISTER_MAX_ENTRIES = 200;
/** Fewer of an account statement's entries and a report figure's, which carry names as well as amounts. */
export const MCP_NAMED_ENTRIES_MAX = 150;
export const MCP_CSV_EXPORT_MAX_ROWS = 100;
/**
 * And a size beside the row count, because a row is not a size: a note runs to
 * 4,000 characters and a CSV row carries it twice, so a hundred long-noted rows
 * came to about 800,000 characters a copy. Sixty thousand is the hundred rows
 * above at their ordinary width with room to spare.
 */
export const MCP_CSV_EXPORT_MAX_CHARACTERS = 60_000;
/**
 * And the same two for the transactions a proposed change lists. It carries as
 * many as fit and says there are more, where the two above refuse: what was
 * proposed is whole wherever it is shown, and the first of its rows are enough
 * to recognize it by.
 */
export const MCP_PROPOSAL_MAX_TRANSACTIONS = 100;
export const MCP_PROPOSAL_MAX_CHARACTERS = 60_000;

/**
 * The most content one Simple Balance file carries beyond each row's fixed
 * fields, counted in bytes beside the row cap rather than instead of it: the
 * free text of its entries — payee, description, notes and bank reference —
 * every leg of a split, staged rows' drafts and the source rows they were read
 * from, and the activity history's before and after snapshots.
 *
 * The row cap bounds what is the same size on every row and nothing else. It
 * was written as though every row were about the same size, and none of these
 * is: an entry's notes run to four thousand characters, a split to fifty legs,
 * a staged row's source data to whatever its CSV held, and an event about an
 * edited split is two kilobytes. A hundred thousand entries with the longest
 * notes is a 450 MB file, and fifty noted legs on a third of that many is past
 * the longest string V8 will build, so the export ended in a 500 or took the
 * server's heap with it, every tenant's requests too, where it should have said
 * which date range to export instead. Counted before anything is read, so a
 * file over it is refused after a handful of sums. The history alone was
 * bounded this way first, at the same size: the worst file it allowed, a
 * hundred thousand events filling sixteen mebibytes of snapshots, came to
 * 33 MiB and peaked under 400 MiB resident in the heap Node gives a
 * one-gibibyte container. A hundred thousand entries carrying sixteen
 * mebibytes of notes, built and read back the way the export does it under a
 * 560 MiB old space, came to 32 MiB and peaked at 384 MiB on 2026-10-26.
 */
export const LEDGER_FILE_CONTENT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The same bound for an agent, a quarter of the download's, for the reason its
 * row cap is a tenth: a tool's reply is serialized twice with no streaming. At
 * this size the content adds about as much to a reply as its row cap's worth
 * of entries already does.
 */
export const MCP_LEDGER_FILE_CONTENT_MAX_BYTES = 4 * 1024 * 1024;

export const DEFAULT_DATABASE_POOL_SIZE = 10;
const MAX_DATABASE_POOL_SIZE = 100;
const DEFAULT_RECURRENCE_TICK_SECONDS = 300;
const MAX_RECURRENCE_TICK_SECONDS = 3_600;
const DEFAULT_RECURRENCE_CATCH_UP_LIMIT = 50;
const MAX_RECURRENCE_CATCH_UP_LIMIT = 500;
const DEFAULT_RECURRENCE_CLAIM_LIMIT = 500;
const MAX_RECURRENCE_CLAIM_LIMIT = 5_000;

/**
 * A bounded integer falls back to its default and says so, once, by name.
 *
 * The defect this fixes was the silence, not the fallback. A deployment that
 * meant `CSV_MAX_ROWS=1000` and typed `1O00` imported ten thousand rows and said
 * nothing, so the operator learned the number they set was never the number in
 * force only if they went looking.
 *
 * It warns rather than refusing, and that is a deliberate reversal. Refusing
 * reads better in a guide and is wrong here: a typo in a tuning knob would stop
 * a ledger from starting, and it would stop it *on upgrade*, on a value the
 * previous release accepted. Nobody types a cap wrong and wants their accounts
 * offline for it. The warning is what the operator needed; the outage was not.
 *
 * `DATABASE_POOL_SIZE` used to throw here on its own and now falls back with
 * the rest. That is strictly more permissive, so nothing that started before
 * fails to start now, and one rule across six variables is easier to hold than
 * five and an exception.
 *
 * Unset means the default and says nothing. An empty value means the same and
 * also says nothing, because `.env.example` ships blanks and a compose file
 * ships `${SETUP_TOKEN:-}`; warning about those would train everybody to ignore
 * the warning that matters.
 */
const warned = new Set<string>();

function boundedEnvironmentInteger(name: string, fallback: number, maximum: number) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const configured = Number(value);
  if (!Number.isSafeInteger(configured) || configured < 1 || configured > maximum) {
    // Once per name per process. These are read on a schedule as well as at
    // startup — `configuredRecurrenceTickSeconds` runs on every scheduler tick —
    // so warning on every read would fill a log with one mistake.
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(
        `${name} is set to ${JSON.stringify(value)}, which is not an integer between 1 and ${maximum}. ` +
          `Using ${fallback} instead. Fix the value or remove it; it is having no effect.`,
      );
    }
    return fallback;
  }
  return configured;
}

/**
 * How long a used idempotency key keeps replaying, in hours. Zero is forever.
 *
 * Zalando is blunt about the cost of forever: the key cache "is not intended as
 * request log, and therefore should have a limited lifetime, else it could
 * easily exceed the data resource in size". Every create, commit and bulk write
 * stores a full JSONB copy of its response, so on a busy deployment this table
 * outgrows the ledger it protects.
 *
 * **Off by default, and that is the whole of what makes this release-safe.** A
 * deployment that sets nothing keeps every record exactly as it does today, so
 * nothing an operator relied on changes on upgrade — the same rule
 * `METRICS_ENABLED` follows. Turning it on is a decision somebody makes, and
 * the sources do not settle the number: 24 hours is Stripe's figure for a
 * payments API, and an agent retrying a commit a week later is plausible here.
 *
 * What a pruned key costs is worth writing down, because it is the reason this
 * can be offered at all. A retry whose record has gone does the work again, and
 * for every operation that stores one the second attempt is refused by
 * something else: a repeated `transaction.create` meets the duplicate guard,
 * `stage.commit` finds its rows already committed rather than staged, a bulk
 * edit or delete carries a count and fingerprint that no longer describe the
 * set, and a merge finds its sources gone. The record makes a retry *quiet*; it
 * is not the only thing making it safe.
 */
export const MAX_IDEMPOTENCY_RETENTION_HOURS = 24 * 365;

/**
 * How many records one sweep removes.
 *
 * A deployment turning retention on after a year has a year of records to
 * remove, and one unbounded `delete` would hold a lock over the whole table
 * while it ran. The scheduler comes back every few minutes, so a bounded batch
 * drains a backlog rather than rushing it — the same shape as the recurrence
 * catch-up cap, and for the same reason.
 */
export const IDEMPOTENCY_SWEEP_BATCH = 5_000;

/**
 * The same bounded read, with zero admitted and meaning off.
 *
 * `boundedEnvironmentInteger` refuses anything below 1, which is right for a
 * cap — a limit of zero rows is a broken deployment — and wrong for a window,
 * where zero is the honest spelling of "do not prune". Written as a sibling
 * rather than a flag on the shared reader, so the meaning of zero is stated
 * where it applies rather than becoming a mode every caller has to know about.
 */
export function configuredIdempotencyRetentionHours() {
  const value = process.env["IDEMPOTENCY_RETENTION_HOURS"];
  if (value === undefined || value === "") return 0;
  const configured = Number(value);
  if (
    !Number.isSafeInteger(configured) ||
    configured < 0 ||
    configured > MAX_IDEMPOTENCY_RETENTION_HOURS
  ) {
    if (!warned.has("IDEMPOTENCY_RETENTION_HOURS")) {
      warned.add("IDEMPOTENCY_RETENTION_HOURS");
      console.warn(
        `IDEMPOTENCY_RETENTION_HOURS is set to ${JSON.stringify(value)}, which is not an integer ` +
          `between 0 and ${MAX_IDEMPOTENCY_RETENTION_HOURS}. Keeping every record instead. ` +
          "Fix the value or remove it; it is having no effect.",
      );
    }
    return 0;
  }
  return configured;
}

export function configuredCsvMaxBytes() {
  return boundedEnvironmentInteger(
    "CSV_MAX_BYTES",
    DEFAULT_CSV_MAX_BYTES,
    MAX_CSV_CONFIGURATION_BYTES,
  );
}

export function configuredCsvMaxRows() {
  return boundedEnvironmentInteger(
    "CSV_MAX_ROWS",
    DEFAULT_CSV_MAX_ROWS,
    MAX_CSV_CONFIGURATION_ROWS,
  );
}

export function configuredDatabasePoolSize() {
  return boundedEnvironmentInteger(
    "DATABASE_POOL_SIZE",
    DEFAULT_DATABASE_POOL_SIZE,
    MAX_DATABASE_POOL_SIZE,
  );
}

export function configuredRecurrenceTickSeconds() {
  return boundedEnvironmentInteger(
    "RECURRENCE_TICK_SECONDS",
    DEFAULT_RECURRENCE_TICK_SECONDS,
    MAX_RECURRENCE_TICK_SECONDS,
  );
}

/**
 * Most occurrences one recurrence catches up in one tick.
 *
 * Nothing is dropped by the cap. A tick that hits it has moved the watermark by
 * exactly what it proposed, and the scheduler comes straight back rather than
 * waiting out the interval, so a long backlog drains in bounded transactions
 * instead of one enormous one.
 */
export function configuredRecurrenceCatchUpLimit() {
  return boundedEnvironmentInteger(
    "RECURRENCE_CATCH_UP_LIMIT",
    DEFAULT_RECURRENCE_CATCH_UP_LIMIT,
    MAX_RECURRENCE_CATCH_UP_LIMIT,
  );
}

export function configuredRecurrenceClaimLimit() {
  return boundedEnvironmentInteger(
    "RECURRENCE_CLAIM_LIMIT",
    DEFAULT_RECURRENCE_CLAIM_LIMIT,
    MAX_RECURRENCE_CLAIM_LIMIT,
  );
}

/**
 * Read every bounded integer once, at startup, so a typo is reported in front of
 * whoever just deployed rather than on the first CSV import or the first
 * scheduler tick — which for a tick interval could be minutes later and in a
 * different container's log, and for a variable nothing on the deployment
 * exercises, never at all. `getConfig()` calls this, so every entrypoint reaches
 * it before it serves anything, rather than resting on the accident that made
 * `DATABASE_POOL_SIZE` work: a query that happened to run before the listener
 * opened.
 *
 * It reports; it does not refuse. See `boundedEnvironmentInteger` for why, which
 * is the upgrade rule rather than a softer view of typos.
 */
export function assertConfiguredLimits() {
  configuredCsvMaxBytes();
  configuredCsvMaxRows();
  configuredDatabasePoolSize();
  configuredRecurrenceTickSeconds();
  configuredRecurrenceCatchUpLimit();
  configuredRecurrenceClaimLimit();
  // The seventh, and the one most likely to be found late: the sweep that reads
  // it rides the scheduler's tick, so a typo was reported in the scheduler's
  // log after its first tick, or never, on a deployment whose scheduler runs
  // somewhere nobody reads. It warns like the rest and never refuses.
  configuredIdempotencyRetentionHours();
}

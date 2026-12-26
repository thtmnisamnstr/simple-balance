/**
 * Record the example page from a running copy with the demo ledger in it.
 *
 *   npx tsx scripts/demo-ledger/load.mjs --months-back 1
 *   npx tsx scripts/demo-ledger/record-example.mjs [--url http://localhost:3000]
 *
 * Writes `src/client/example-ledger.json`, the last finished month of the file
 * as this application reads it. Run it whenever `demo-ledger.json` changes: the
 * integration test that works the recording out again fails until it is.
 *
 * `--months-back 1` for the reason `save.mjs` has: the month has to be wholly
 * past, or whatever is dated after today is missing from it.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { exampleFrom } from "./example-ledger.mjs";
import { DEMO_PERSON, monthEnd, monthsBetween, readDemoLedger, shiftDay } from "./rebase.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--url");
const url = (at === -1 ? (process.env.APP_URL ?? "http://localhost:3000") : args[at + 1]).replace(
  /\/$/,
  "",
);
const origin = (process.env.APP_BASE_URL ?? url).replace(/\/$/, "");

const signIn = await fetch(`${url}/api/auth/sign-in/email`, {
  method: "POST",
  headers: { "content-type": "application/json", origin },
  body: JSON.stringify({ email: DEMO_PERSON.email, password: DEMO_PERSON.password }),
});
if (!signIn.ok) throw new Error(`Signing in failed: ${signIn.status} ${await signIn.text()}`);
const cookie = signIn.headers
  .getSetCookie()
  .map((line) => line.split(";")[0])
  .join("; ");

async function read(path) {
  const response = await fetch(`${url}/api/v1/${path}`, { headers: { cookie, origin } });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

// The month this copy's last finished one became, read from its own file.
const exported = await read("ledger-file?kinds=accounts,entries");
const committed = readDemoLedger();
const dates = new Map(committed.entries.map((entry) => [entry.id, entry.date]));
const shared = exported.entries.find((entry) => dates.has(entry.id));
if (!shared) throw new Error("This copy does not hold the demo ledger.");
const ahead = monthsBetween(dates.get(shared.id), shared.date);
const end = monthEnd(shiftDay(committed.throughDate, ahead));
if (end >= exported.throughDate) {
  throw new Error(
    "The month to record has not finished in this copy. Load it with `load.mjs --months-back 1` into a fresh database.",
  );
}
const month = `start=${end.slice(0, 8)}01&end=${end}`;

const [summary, transactions, staged, accounts, categories] = await Promise.all([
  read(`summary?${month}`),
  read(`transactions?${month}&limit=100`),
  read(`staged-transactions?${month}&limit=100`),
  read("accounts"),
  read("categories"),
]);
const path = fileURLToPath(new URL("../../src/client/example-ledger.json", import.meta.url));
const recording = exampleFrom({
  summary,
  transactions: transactions.items,
  staged: staged.items,
  accounts,
  categories,
});
writeFileSync(path, `${JSON.stringify(recording, null, 2)}\n`);
console.log(`wrote ${path} from ${month}`);

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  joinedRowOf,
  likelyDuplicateOfId,
  possibleDuplicateIds,
  possibleDuplicatesProposed,
  possibleTransferIds,
  repeatedInQueueIds,
  stagedRowRepeated,
  transferMatchesOf,
} from "../src/server/services/staged-sql.js";

/**
 * On a cluster a query goes to one person's shard only where every table in it is
 * held to an owner given as a value. One that takes the owner from another row
 * goes to a planner that refuses `grouping sets`, and listing the queue or
 * importing a file is then an error for everybody. One PostgreSQL answers both
 * alike and CI has no cluster, so this reads the queries as they are sent.
 */
const queries: Record<string, SQL> = {
  stagedRowRepeated: stagedRowRepeated("somebody"),
  joinedRowOf: joinedRowOf("somebody"),
  likelyDuplicateOfId: likelyDuplicateOfId("somebody"),
  repeatedInQueueIds: repeatedInQueueIds("somebody"),
  possibleDuplicateIds: possibleDuplicateIds("somebody"),
  possibleDuplicatesProposed: possibleDuplicatesProposed("somebody", []),
  possibleTransferIds: possibleTransferIds("somebody", []),
  transferMatchesOf: transferMatchesOf(
    "somebody",
    { id: "a row", day: "2026-01-02", currency: "USD", accountId: "an account" },
    [{ type: "deposit", amount: "1", partAccountId: null }],
    { wider: false, limit: 10, frozen: [] },
  ),
};

describe("a question about the review queue names its owner by value", () => {
  it.each(Object.entries(queries))("%s", (_name, query) => {
    const owners = new PgDialect().sqlToQuery(query).sql.match(/"?user_id"?\s*=\s*\S+/g) ?? [];
    expect(owners.length).toBeGreaterThan(0);
    expect(owners.filter((owner) => !/=\s*\$\d+/.test(owner))).toEqual([]);
  });
});

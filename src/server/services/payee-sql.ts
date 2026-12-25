import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { cleanHumanName } from "../../shared/names.js";

/** A payee as both indexes on one spell it, so it may not be respelled. */
export const foldedPayee = (value: SQL) =>
  sql`lower(regexp_replace(trim(normalize(${value}, NFKC)), '\\s+', ' ', 'g'))`;

/**
 * Whether the payee in this column is the one named.
 *
 * The database lowercases both sides. JavaScript does not agree with it about
 * every letter, so a key it lowercased would find nothing for "İstanbul Kebap":
 * an empty page, an empty filter, and a second spelling the duplicate check does
 * not see.
 */
export const isPayee = (column: SQL | PgColumn, name: string) =>
  sql`${foldedPayee(sql`${column}`)} = ${foldedPayee(sql`${cleanHumanName(name)}::text`)}`;

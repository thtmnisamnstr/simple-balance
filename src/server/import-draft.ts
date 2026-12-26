import type { CsvSampleRow } from "../shared/csv.js";
import { transactionDraftSchema } from "../shared/domain.js";

/**
 * What a file says about an entry, as the entry or as the parts of one that
 * could be read, with a reason for each part that could not.
 */
export function draftOrPartial(
  candidate: Record<string, unknown>,
  issues: CsvSampleRow["issues"],
): CsvSampleRow {
  const parsed = transactionDraftSchema.safeParse(candidate);
  if (parsed.success && !issues.length) return { draft: parsed.data, issues };
  const said = new Set(issues.map((issue) => issue.field));
  for (const issue of parsed.error?.issues ?? []) {
    const field = issue.path.join(".");
    const about = field.endsWith("AccountId")
      ? "account"
      : field.endsWith("Amount")
        ? "amount"
        : field;
    if (!said.has(about)) issues.push({ field, message: issue.message });
  }
  return { draft: null, partial: candidate, issues };
}

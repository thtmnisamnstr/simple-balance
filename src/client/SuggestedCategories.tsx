import type { StagedTransaction } from "./api.js";
import { Button, formatCount, Modal } from "./components.js";
import { stagedString } from "./staged-draft.js";

export const payeeOf = (stage: StagedTransaction) =>
  stagedString(stage.draft.payee).trim() || "This row";

/** How far back a suggestion's payee was filed the one way. */
const times = (entryCount: number) =>
  entryCount === 1 ? "last time" : `the last ${formatCount(entryCount)} times`;

/**
 * The offer under a waiting row's empty category.
 *
 * The category cell above it still says Uncategorized, because that is what the
 * row is until somebody takes this.
 */
export function SuggestedCategory({
  stage,
  onUse,
}: {
  stage: StagedTransaction;
  onUse: () => void;
}) {
  const suggestion = stage.suggestedCategory;
  if (!suggestion) return null;
  return (
    <div className="suggested-category">
      <button
        type="button"
        className="link-button"
        data-suggestion={stage.id}
        aria-label={`Use ${suggestion.name} for ${payeeOf(stage)}, filed there ${times(suggestion.entryCount)}`}
        onClick={onUse}
      >
        Use {suggestion.name}
      </button>
      <span>Suggested: filed there {times(suggestion.entryCount)}</span>
    </div>
  );
}

/** How many rows each suggestion would file, the most first. */
function bySuggestion(rows: readonly StagedTransaction[]) {
  const groups = new Map<string, { id: string; name: string; payees: string[]; rows: number }>();
  for (const stage of rows) {
    const { id, name } = stage.suggestedCategory!;
    const group = groups.get(id) ?? { id, name, payees: new Array<string>(), rows: 0 };
    group.rows += 1;
    if (!group.payees.includes(payeeOf(stage))) group.payees.push(payeeOf(stage));
    groups.set(id, group);
  }
  return [...groups.values()].sort((left, right) => right.rows - left.rows);
}

const PAYEES_NAMED = 3;

const payeesNamed = (payees: readonly string[]) => {
  const more = payees.length - PAYEES_NAMED;
  return `${payees.slice(0, PAYEES_NAMED).join(", ")}${more > 0 ? ` and ${formatCount(more)} more` : ""}`;
};

/**
 * The one question a commit asks about suggestions nobody touched, whether it is
 * of one row or of ten thousand.
 *
 * Neither answer is preselected, and there is no way past without one: rows
 * filed under a guess in silence and rows left uncategorized in silence are the
 * same mistake.
 */
export function SuggestedCategoriesQuestion({
  rows,
  total,
  onAnswer,
  onCancel,
}: {
  /** The rows with a suggestion, among those being committed. */
  rows: readonly StagedTransaction[];
  total: number;
  onAnswer: (use: boolean) => void;
  onCancel: () => void;
}) {
  const [first] = rows;
  const single = total === 1 && first;
  return (
    <Modal
      open={rows.length > 0}
      title={single ? "Use the suggested category?" : "Use the suggested categories?"}
      description={
        single
          ? `${payeeOf(first)} has no category. It was filed under ${first.suggestedCategory!.name} ${times(first.suggestedCategory!.entryCount)}.`
          : `${formatCount(rows.length)} of these ${formatCount(total)} rows ${rows.length === 1 ? "has a category" : "have categories"} suggested, from what you last filed ${rows.length === 1 ? "its payee" : "their payees"} under.`
      }
      onClose={onCancel}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" variant="secondary" onClick={() => onAnswer(false)}>
            Commit without {rows.length === 1 ? "it" : "them"}
          </Button>
          <Button type="button" onClick={() => onAnswer(true)}>
            Use {rows.length === 1 ? "it" : "them"} and commit
          </Button>
        </>
      }
    >
      {single ? null : (
        <ul className="suggested-category-list">
          {bySuggestion(rows).map((group) => (
            <li key={group.id}>
              <span>
                <strong>{group.name}</strong>
                <small>{payeesNamed(group.payees)}</small>
              </span>
              <span>
                {formatCount(group.rows)} {group.rows === 1 ? "row" : "rows"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

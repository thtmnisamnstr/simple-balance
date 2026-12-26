import { BulkEditToggle, Input, Textarea } from "./components.js";
import type { EntryType } from "../shared/domain.js";
import type { Tag } from "./api.js";
import { tagChoice, typedNames, withNames, type TagChoice } from "./tag-choice.js";
import { TagsInput } from "./tags.js";

/**
 * The parts of a mass-edit panel that are the same on both screens.
 *
 * The two panels are not interchangeable: a committed row and a staged one
 * offer different accounts and refuse for different reasons, which is why the
 * category, account, and type controls stay where they are. Everything above
 * that line is identical, and two copies of it had already drifted apart in
 * five places.
 */
export const bulkEditFields = [
  "date",
  "payee",
  "categoryId",
  "accountId",
  "description",
  "notes",
  "type",
  "addTags",
  "removeTags",
] as const;

export type BulkEditField = (typeof bulkEditFields)[number];

export type BulkEditValues = {
  date: string;
  payee: string;
  categoryId: string;
  accountId: string;
  description: string;
  notes: string;
  type: EntryType;
  addTags: TagChoice;
  removeTags: TagChoice;
};

export const emptyBulkEditEnabled = (): Record<BulkEditField, boolean> => ({
  date: false,
  payee: false,
  categoryId: false,
  accountId: false,
  description: false,
  notes: false,
  type: false,
  addTags: false,
  removeTags: false,
});

export const emptyBulkEditValues = (accountId = ""): BulkEditValues => ({
  date: "",
  payee: "",
  categoryId: "",
  accountId,
  description: "",
  notes: "",
  type: "withdrawal",
  addTags: tagChoice(),
  removeTags: tagChoice(),
});

type FieldProps = {
  values: BulkEditValues;
  enabled: Record<BulkEditField, boolean>;
  onEnabled: (field: BulkEditField, on: boolean) => void;
  onValue: (patch: Partial<BulkEditValues>) => void;
};

export function BulkEditDateField({ values, enabled, onEnabled, onValue }: FieldProps) {
  return (
    <BulkEditToggle
      label="Change date"
      enabled={enabled.date}
      onToggle={(on) => onEnabled("date", on)}
    >
      <Input
        aria-label="New date"
        type="date"
        value={values.date}
        disabled={!enabled.date}
        required={enabled.date}
        onChange={(event) => onValue({ date: event.target.value })}
      />
    </BulkEditToggle>
  );
}

export function BulkEditPayeeField({
  values,
  enabled,
  onEnabled,
  onValue,
  listId,
  suggestions,
}: FieldProps & { listId: string; suggestions: readonly string[] }) {
  return (
    <BulkEditToggle
      label="Change payee"
      enabled={enabled.payee}
      onToggle={(on) => onEnabled("payee", on)}
    >
      <Input
        aria-label="New payee"
        list={listId}
        value={values.payee}
        disabled={!enabled.payee}
        required={enabled.payee}
        placeholder="Start typing a payee"
        onChange={(event) => onValue({ payee: event.target.value })}
      />
      <datalist id={listId}>
        {suggestions.map((payee) => (
          <option key={payee} value={payee} />
        ))}
      </datalist>
    </BulkEditToggle>
  );
}

export function BulkEditDescriptionField({ values, enabled, onEnabled, onValue }: FieldProps) {
  return (
    <BulkEditToggle
      label="Change description"
      enabled={enabled.description}
      onToggle={(on) => onEnabled("description", on)}
      hint={enabled.description ? "Leave blank to clear." : undefined}
    >
      <Input
        aria-label="New description"
        value={values.description}
        disabled={!enabled.description}
        placeholder="Leave blank to clear"
        onChange={(event) => onValue({ description: event.target.value })}
      />
    </BulkEditToggle>
  );
}

export function BulkEditNotesField({ values, enabled, onEnabled, onValue }: FieldProps) {
  return (
    <BulkEditToggle
      label="Change notes"
      enabled={enabled.notes}
      onToggle={(on) => onEnabled("notes", on)}
      hint={enabled.notes ? "Leave blank to clear." : undefined}
    >
      <Textarea
        aria-label="New notes"
        rows={3}
        value={values.notes}
        disabled={!enabled.notes}
        placeholder="Leave blank to clear"
        onChange={(event) => onValue({ notes: event.target.value })}
      />
    </BulkEditToggle>
  );
}

type BulkTagsEnabled = Pick<Record<BulkEditField, boolean>, "addTags" | "removeTags">;
type BulkTagValues = Pick<BulkEditValues, "addTags" | "removeTags">;

/**
 * The two tag fields of a mass edit, which add and take off and never replace:
 * the rows selected have tags of their own, and one answer over all of them
 * would throw those away.
 */
export function BulkEditTagFields({
  values,
  enabled,
  onEnabled,
  onValue,
}: {
  values: BulkTagValues;
  enabled: BulkTagsEnabled;
  onEnabled: (field: keyof BulkTagsEnabled, on: boolean) => void;
  onValue: (patch: Partial<BulkTagValues>) => void;
}) {
  return (
    <>
      <BulkEditToggle
        label="Add tags"
        enabled={enabled.addTags}
        onToggle={(on) => onEnabled("addTags", on)}
        hint={enabled.addTags ? "Added to the tags each one has." : undefined}
      >
        <TagsInput
          label="Tag to add"
          value={values.addTags}
          disabled={!enabled.addTags}
          onChange={(addTags) => onValue({ addTags })}
        />
      </BulkEditToggle>
      <BulkEditToggle
        label="Remove tags"
        enabled={enabled.removeTags}
        onToggle={(on) => onEnabled("removeTags", on)}
        hint={enabled.removeTags ? "Taken off each one, and off the parts of a split." : undefined}
      >
        <TagsInput
          label="Tag to remove"
          existingOnly
          value={values.removeTags}
          disabled={!enabled.removeTags}
          onChange={(removeTags) => onValue({ removeTags })}
        />
      </BulkEditToggle>
    </>
  );
}

/**
 * What the two fields say, as a mass edit's patch, and why it cannot be sent
 * where it cannot.
 */
export function bulkTagPatch(
  enabled: BulkTagsEnabled,
  values: BulkTagValues,
  tags: readonly Tag[],
) {
  const settled = (choice: TagChoice) => withNames(choice, typedNames(choice.typed), tags);
  const added = settled(values.addTags);
  const removed = settled(values.removeTags);
  return {
    patch: {
      ...(enabled.addTags && added.tagIds.length ? { addTagIds: added.tagIds } : {}),
      ...(enabled.addTags && added.tagNames.length ? { addTagNames: added.tagNames } : {}),
      ...(enabled.removeTags && removed.tagIds.length ? { removeTagIds: removed.tagIds } : {}),
    },
    blockedBecause:
      enabled.addTags && !added.tagIds.length && !added.tagNames.length
        ? "Type a tag to add."
        : enabled.removeTags && removed.tagNames.length
          ? `There is no tag called “${removed.tagNames[0]}”.`
          : enabled.removeTags && !removed.tagIds.length
            ? "Type a tag to remove."
            : undefined,
  };
}

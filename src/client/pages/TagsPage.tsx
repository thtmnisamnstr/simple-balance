import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Combine, Hash, Pencil, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  json,
  type Page,
  type TagDeleteResult,
  type TagMergeResult,
  type TagSummary,
} from "../api.js";
import {
  Alert,
  Badge,
  Button,
  compareForSort,
  ConfirmDialog,
  EmptyState,
  ErrorSummary,
  Field,
  Form,
  formatCount,
  iconName,
  Input,
  MergePanel,
  Modal,
  PageHeader,
  ReadFailures,
  SearchBox,
  Select,
  Skeleton,
  SortMenu,
  type SortState,
  useConfirm,
} from "../components.js";
import { allTimeSearch } from "../date-range.js";
import { retainedIdempotencyKey } from "../idempotency.js";
import { emptyScreen, waysOut } from "../list-filters.js";
import { Link, useLocation } from "../router.js";
import { tagNameSchema } from "../../shared/domain.js";
import { nameSearch, normalizeHumanName } from "../../shared/names.js";

const tagSortFields = [
  { field: "name", label: "Name" },
  { field: "committed", label: "Committed", lean: "descending" },
  { field: "staged", label: "Staged", lean: "descending" },
  { field: "total", label: "Total transactions", lean: "descending" },
] as const;
type TagSortField = (typeof tagSortFields)[number]["field"];

const NO_TAGS: TagSummary[] = [];

const entries = (count: number) => `${formatCount(count)} ${count === 1 ? "entry" : "entries"}`;
const stagedRows = (count: number) =>
  `${formatCount(count)} staged ${count === 1 ? "row" : "rows"}`;
const uses = (tag: TagSummary) =>
  `${entries(tag.transactionCount)} and ${stagedRows(tag.stagedTransactionCount)}`;

/** Open until the server has said yes, so a refusal does not throw the name away. */
function RenameTagDialog({
  tag,
  tags,
  error,
  saving,
  onClose,
  onSave,
}: {
  tag: TagSummary | null;
  tags: readonly TagSummary[];
  error: Error | null;
  saving: boolean;
  onClose: () => void;
  onSave: (name: string) => void;
}) {
  const [name, setName] = useState("");
  useEffect(() => {
    // The dialog stays mounted so it can close, so the tag it opens on seeds the
    // field here and the field is the truth from then on.
    // oxlint-disable-next-line react/set-state-in-effect
    if (tag) setName(tag.name);
  }, [tag]);
  const normalized = normalizeHumanName(name);
  const taken = tags.find(
    (other) => other.id !== tag?.id && normalizeHumanName(other.name) === normalized,
  );
  const issue = tagNameSchema.safeParse(name).error?.issues[0]?.message;
  const refused = !normalized
    ? "Give the tag a name."
    : taken
      ? `“${taken.name}” is already a tag. Merge the two instead.`
      : issue && `${issue}.`;
  return (
    <Modal
      open={Boolean(tag)}
      title="Rename tag"
      description="Every entry that has it keeps it, under the new name."
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="tag-rename"
            loading={saving}
            disabled={Boolean(refused)}
            disabledReason={refused}
          >
            Save tag
          </Button>
        </>
      }
    >
      <Form
        id="tag-rename"
        className="form-grid"
        error={error}
        onSubmit={(event) => {
          event.preventDefault();
          if (!refused && !saving) onSave(name.trim());
        }}
      >
        <ErrorSummary error={error} />
        <Field label="Name" name="name">
          <Input
            autoFocus
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </Form>
    </Modal>
  );
}

type TagChange =
  | { action: "rename"; tag: TagSummary; name: string }
  | { action: "delete"; tag: TagSummary };

export default function TagsPage() {
  const location = useLocation();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const { ways } = emptyScreen([{ set: Boolean(search.trim()), clear: "clear the search" }]);
  const [sort, setSort] = useState<SortState<TagSortField>>({ field: "name", direction: "asc" });
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [targetId, setTargetId] = useState("");
  const [editing, setEditing] = useState<TagSummary | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const merge = useConfirm<string>();
  const removal = useConfirm<TagSummary>();
  // By what was asked, for the reason Categories gives for its own.
  const mergeKeys = useRef(new Map<string, string>());

  const summaries = useQuery({
    queryKey: ["tags", "summaries"],
    queryFn: () => api<Page<TagSummary>>("/api/v1/tags/summaries"),
  });
  const tags = summaries.data?.items ?? NO_TAGS;
  const selected = tags.filter((tag) => selectedIds.has(tag.id));
  const target = selected.find((tag) => tag.id === targetId);

  // All of it, because a tag is on entries, waiting rows, templates, recurring
  // transactions, reports and saved filters, and any of them may be showing one.
  const readAgain = () => queryClient.invalidateQueries();

  const change = useMutation({
    mutationFn: async (asked: TagChange) => {
      const expectedVersion = asked.tag.version;
      if (asked.action === "rename") {
        await api(`/api/v1/tags/${asked.tag.id}`, {
          ...json({ name: asked.name, expectedVersion }),
          method: "PUT",
        });
        return `“${asked.tag.name}” is now called “${asked.name}”.`;
      }
      const taken = await api<TagDeleteResult>(`/api/v1/tags/${asked.tag.id}`, {
        ...json({ expectedVersion }),
        method: "DELETE",
      });
      return `“${asked.tag.name}” deleted, and taken off ${entries(
        taken.updatedTransactionCount,
      )} and ${stagedRows(taken.updatedStagedTransactionCount)}.`;
    },
    onMutate: () => setOutcome(null),
    onSuccess: async (said, { action, tag }) => {
      setOutcome(said);
      // Unless it has been closed and opened on another one since.
      if (action === "rename") setEditing((open) => (open?.id === tag.id ? null : open));
      if (action === "delete") {
        setSelectedIds((current) => new Set([...current].filter((id) => id !== tag.id)));
      }
      await readAgain();
    },
  });

  const renaming =
    editing !== null &&
    change.variables?.action === "rename" &&
    change.variables.tag.id === editing.id;
  const closeRename = () => {
    setEditing(null);
    // Its refusal was about a name that has been given up on.
    if (renaming && change.isError) change.reset();
  };

  const mergeMutation = useMutation({
    mutationFn: () => {
      if (!target || selected.length < 2) {
        throw new Error("Select at least two tags and choose the one to keep");
      }
      const sources = selected.filter((tag) => tag !== target);
      const request = {
        sourceTagIds: sources.map((tag) => tag.id),
        targetTagId: target.id,
        expectedVersions: Object.fromEntries(sources.map((tag) => [tag.id, tag.version])),
        targetExpectedVersion: target.version,
      };
      return api<TagMergeResult>(
        "/api/v1/tags:merge",
        json({ ...request, idempotencyKey: retainedIdempotencyKey(mergeKeys.current, request) }),
      );
    },
    onMutate: () => setOutcome(null),
    onSuccess: async (result) => {
      const merged = result.mergedSourceTagIds.length;
      setOutcome(
        `${formatCount(merged)} ${merged === 1 ? "tag" : "tags"} merged into “${
          result.targetTag.name
        }”. ${entries(result.updatedTransactionCount)} and ${stagedRows(
          result.updatedStagedTransactionCount,
        )} now have it.`,
      );
      mergeKeys.current.clear();
      setSelectedIds(new Set());
      setTargetId("");
      await readAgain();
    },
  });

  const filtered = useMemo(() => {
    const matches = nameSearch(search);
    const of = (tag: TagSummary) =>
      ({
        name: tag.name,
        committed: tag.transactionCount,
        staged: tag.stagedTransactionCount,
        total: tag.totalCount,
      })[sort.field];
    return tags
      .filter((tag) => matches(normalizeHumanName(tag.name)))
      .sort(
        (left, right) =>
          compareForSort(of(left), of(right), sort.direction) ||
          left.name.localeCompare(right.name),
      );
  }, [tags, search, sort]);

  return (
    <>
      <PageHeader
        eyebrow="Organization"
        title="Tags"
        description="A second way to group what your categories split up, such as everything one trip cost. An entry can have several, and a tag changes no total."
      />

      <div className="filter-bar">
        <SearchBox
          label="Search tags"
          placeholder="Search by name"
          value={search}
          onChange={setSearch}
        />
        <SortMenu fields={tagSortFields} sort={sort} onSort={setSort} />
      </div>

      {selected.length >= 2 ? (
        <MergePanel>
          <div>
            <strong>Merge {formatCount(selected.length)} selected tags</strong>
            <small>Everything that has one of the others will have the tag you keep.</small>
          </div>
          <Select
            aria-label="Tag to keep"
            value={targetId}
            onChange={(event) => setTargetId(event.target.value)}
          >
            <option value="">Choose tag to keep</option>
            {selected.map((tag) => (
              <option key={tag.id} value={tag.id}>
                {tag.name}
              </option>
            ))}
          </Select>
          <Button
            type="button"
            variant="danger"
            loading={mergeMutation.isPending}
            disabled={!target}
            disabledReason="Choose the tag to keep."
            onClick={() => merge.ask(target?.name ?? "", () => mergeMutation.mutate())}
          >
            <Combine size={16} /> Merge
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setSelectedIds(new Set());
              setTargetId("");
            }}
          >
            Clear selection
          </Button>
          {mergeMutation.error ? <Alert>{mergeMutation.error.message}</Alert> : null}
        </MergePanel>
      ) : null}
      {outcome ? (
        <Alert kind="success" takeFocus>
          {outcome}
        </Alert>
      ) : null}
      {change.error && change.variables && !renaming ? (
        <Alert takeFocus>
          {`“${change.variables.tag.name}” was not ${
            change.variables.action === "rename" ? "renamed" : "deleted"
          }. ${change.error.message}`}
        </Alert>
      ) : null}

      <ReadFailures reads={[["tags", summaries.error]]} />
      {filtered.length ? (
        <div className="record-list record-list-card">
          {filtered.map((tag, index) => (
            <div className="record-row" key={tag.id}>
              <div className="record-name">
                <input
                  type="checkbox"
                  aria-label={`Select ${tag.name} for merging`}
                  data-selection-home={index === 0 || undefined}
                  checked={selectedIds.has(tag.id)}
                  onChange={(event) => {
                    const next = new Set(selectedIds);
                    if (event.target.checked) next.add(tag.id);
                    else next.delete(tag.id);
                    setSelectedIds(next);
                    if (!event.target.checked && targetId === tag.id) setTargetId("");
                  }}
                />
                <span className="record-icon">
                  <Hash size={16} />
                </span>
                <span>
                  <strong>
                    {/* All of it, whatever this page's range: what somebody
                        opens a tag for is the whole trip, and the count beside
                        it is of everything. */}
                    <Link
                      to={{ pathname: `/tags/${tag.id}`, search: allTimeSearch(location.search) }}
                    >
                      {tag.name}
                    </Link>
                  </strong>
                  <small>
                    {formatCount(tag.transactionCount)} committed ·{" "}
                    {formatCount(tag.stagedTransactionCount)} staged
                  </small>
                </span>
              </div>
              <div>
                <Badge tone="blue">
                  {formatCount(tag.totalCount)} transaction{tag.totalCount === 1 ? "" : "s"}
                </Badge>
              </div>
              <div className="row-actions">
                <button
                  type="button"
                  {...iconName(`Rename ${tag.name}`)}
                  onClick={() => setEditing(tag)}
                >
                  <Pencil size={16} />
                </button>
                <button
                  type="button"
                  {...iconName(`Delete ${tag.name}`)}
                  onClick={() => removal.ask(tag, () => change.mutate({ action: "delete", tag }))}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : summaries.error ? null : summaries.isPending ? (
        <Skeleton height={120} label="Loading tags…" />
      ) : (
        <EmptyState
          level={2}
          icon={Hash}
          title={tags.length ? "No tags match" : "No tags yet"}
          body={
            tags.length
              ? waysOut(ways)
              : "Type one in the Tags field of any transaction, and it is made when you save. Every entry that has it is listed under it here."
          }
        />
      )}

      <RenameTagDialog
        tag={editing}
        tags={tags}
        error={renaming ? change.error : null}
        saving={renaming && change.isPending}
        onClose={closeRename}
        onSave={(name) => {
          if (!editing) return;
          if (name === editing.name) closeRename();
          else change.mutate({ action: "rename", tag: editing, name });
        }}
      />
      <ConfirmDialog
        open={merge.open}
        title="Merge these tags?"
        description={
          merge.value
            ? `Every entry and staged row with one of the others gets “${merge.value}” instead, and the others are removed. This cannot be undone.`
            : undefined
        }
        confirmLabel="Merge tags"
        onConfirm={merge.confirm}
        onCancel={merge.cancel}
      />
      <ConfirmDialog
        open={removal.open}
        title="Delete this tag?"
        description={
          removal.value
            ? `“${removal.value.name}” comes off ${uses(removal.value)}. The entries stay as they are otherwise, and no total changes. This cannot be undone.`
            : undefined
        }
        confirmLabel="Delete tag"
        onConfirm={removal.confirm}
        onCancel={removal.cancel}
      />
    </>
  );
}

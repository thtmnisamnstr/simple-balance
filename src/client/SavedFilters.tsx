import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Page, SavedFilterFields, SavedFilterPage } from "../shared/domain.js";
import { api, json, type SavedFilter } from "./api.js";
import {
  Alert,
  Button,
  ConfirmDialog,
  countInWords,
  ErrorSummary,
  Field,
  Form,
  Input,
  Modal,
  ReadFailures,
  Skeleton,
  useConfirm,
  type AlertKind,
} from "./components.js";
import { useLocation, useSearchParams } from "./router.js";
import { sameFilters, savedFilterAddress, savedFilterSearch } from "./saved-view.js";
import { FilterMenu, MenuButton, MenuLink } from "./SetFilter.js";

const savedFiltersOf = (page: SavedFilterPage) =>
  queryOptions({
    queryKey: ["saved-filters", page],
    queryFn: async () => (await api<Page<SavedFilter>>(`/api/v1/saved-filters?page=${page}`)).items,
  });

/**
 * The saved filter the address opens, if it opens one.
 *
 * `search` is what the page reads in place of the address while the address
 * says only which filter it is. Once a control has been moved the address says
 * everything itself, `preset` always among it, and is read as it stands.
 *
 * The page's one read of its saved filters, handed on as `saved`. A menu that
 * read them for itself asked again as it mounted where the first read had
 * failed, which put the page back to waiting and took the menu down, for good.
 */
export function useOpenedFilter(page: SavedFilterPage) {
  const [params] = useSearchParams();
  const id = params.get("view");
  const saved = useQuery(savedFiltersOf(page));
  const filter = id ? saved.data?.find((one) => one.id === id) : undefined;
  const short = filter !== undefined && !params.has("preset");
  return {
    saved,
    filter,
    short,
    search: short ? savedFilterSearch(filter) : null,
    /** Wait for this one: until it is known, the page would show everything. */
    pending: id !== null && saved.isPending,
    gone: id !== null && saved.data !== undefined && !filter,
    error: id === null ? null : saved.error,
  };
}

/**
 * The address as the page under it reads it, for the links around the page: a
 * filter opened by its id says no range there, and the page is showing one.
 */
export function useSearchAsRead(): string {
  const { pathname, search } = useLocation();
  const page = pathname.startsWith("/reports") ? "reports" : "transactions";
  const { data } = useQuery({ ...savedFiltersOf(page), enabled: false });
  const params = new URLSearchParams(search);
  const filter = params.has("preset")
    ? undefined
    : data?.find((one) => one.id === params.get("view"));
  return filter ? savedFilterSearch(filter) : search;
}

/** What somebody who opened a filter has to be told before they read the page. */
export function OpenedFilterNotes({ opened }: { opened: ReturnType<typeof useOpenedFilter> }) {
  const { filter, gone, error } = opened;
  const lost = filter
    ? [
        [filter.missing.accountIds.length, "account"] as const,
        [filter.missing.tagIds.length, "tag"] as const,
      ]
        .filter(([count]) => count > 0)
        .map(([count, noun]) => `${countInWords(count)} deleted ${noun}${count === 1 ? "" : "s"}`)
    : [];
  return (
    <>
      <ReadFailures reads={[["saved filters", error]]} />
      {gone ? (
        <Alert kind="info">
          That saved filter has been deleted, so this page is showing what it shows without one.
        </Alert>
      ) : null}
      {filter && lost.length ? (
        <Alert kind="info">
          “{filter.name}” still names {lost.join(" and ")}.{" "}
          {filter.filters.report === "account-statement"
            ? "Choose another account"
            : "Untick what was deleted"}
          , then choose Save changes under Saved filters.
        </Alert>
      ) : null}
    </>
  );
}

/**
 * The saved filters of one page, to open and to change.
 *
 * It sits in the bar with the controls it saves. Each filter is a link, so one
 * can be bookmarked or opened in another tab from here, and its address is its
 * id alone: a search it holds is somebody's own text and never goes in one.
 */
export function SavedFilters({
  page,
  opened: { saved, filter: opened },
  current,
  notify,
}: {
  page: SavedFilterPage;
  opened: ReturnType<typeof useOpenedFilter>;
  /** What the page is narrowed to now, as a filter would keep it. */
  current: SavedFilterFields;
  notify: (notice: { kind: AlertKind; message: string } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [, setParams] = useSearchParams();
  const [naming, setNaming] = useState<"new" | SavedFilter | null>(null);
  const [name, setName] = useState("");
  const removal = useConfirm<SavedFilter>();

  const open = (filter: SavedFilter | null) =>
    setParams(new URLSearchParams(filter ? { view: filter.id } : {}), { replace: true });
  const reread = () => queryClient.invalidateQueries({ queryKey: ["saved-filters"] });
  const refused = (filter: SavedFilter, what: string) => (error: Error) =>
    notify({ kind: "error", message: `“${filter.name}” was not ${what}. ${error.message}` });

  const keep = useMutation({
    mutationFn: (input: { of: "new" | SavedFilter; name: string }) =>
      input.of === "new"
        ? api<SavedFilter>(
            "/api/v1/saved-filters",
            json({ page, name: input.name, filters: current }),
          )
        : api<SavedFilter>(`/api/v1/saved-filters/${input.of.id}`, {
            ...json({ name: input.name, expectedVersion: input.of.version }),
            method: "PUT",
          }),
    onMutate: () => notify(null),
    onSuccess: async (filter, input) => {
      await reread();
      if (input.of === "new") open(filter);
      setNaming(null);
      notify({
        kind: "success",
        message:
          input.of === "new"
            ? `Saved as “${filter.name}”.`
            : `“${input.of.name}” is now “${filter.name}”.`,
      });
    },
  });
  const change = useMutation({
    mutationFn: (filter: SavedFilter) =>
      api<SavedFilter>(`/api/v1/saved-filters/${filter.id}`, {
        ...json({ filters: current, expectedVersion: filter.version }),
        method: "PUT",
      }),
    onMutate: () => notify(null),
    onSuccess: async (filter) => {
      await reread();
      open(filter);
      notify({ kind: "success", message: `“${filter.name}” now opens what is on this page.` });
    },
    onError: (error, filter) => refused(filter, "changed")(error),
  });
  const remove = useMutation({
    mutationFn: (filter: SavedFilter) =>
      api<{ id: string }>(`/api/v1/saved-filters/${filter.id}`, {
        ...json({ expectedVersion: filter.version }),
        method: "DELETE",
      }),
    onMutate: () => notify(null),
    onSuccess: async (_, filter) => {
      open(null);
      await reread();
      notify({
        kind: "success",
        message: `“${filter.name}” deleted. Nothing it showed has changed.`,
      });
    },
    onError: (error, filter) => refused(filter, "deleted")(error),
  });

  const changed = opened !== undefined && !sameFilters(page, opened.filters, current);
  const startNaming = (of: "new" | SavedFilter) => {
    keep.reset();
    setName(of === "new" ? "" : of.name);
    setNaming(of);
  };

  return (
    <>
      <FilterMenu
        label="Saved filters"
        summary={opened ? `${opened.name}${changed ? " (changed)" : ""}` : "Saved filters"}
        narrows={Boolean(opened)}
      >
        <ReadFailures reads={[["saved filters", saved.error]]} />
        {saved.isPending ? <Skeleton height={28} label="Loading saved filters…" /> : null}
        {saved.data?.length ? (
          <ul className="filter-menu-choices" aria-label="Saved filters">
            {saved.data.map((filter) => (
              <li key={filter.id}>
                <MenuLink
                  to={savedFilterAddress(filter)}
                  aria-current={filter.id === opened?.id ? "true" : undefined}
                >
                  {filter.name}
                </MenuLink>
              </li>
            ))}
          </ul>
        ) : saved.data ? (
          <p>Save what this page is narrowed to, and open it again by name.</p>
        ) : null}
        <div className="filter-menu-actions">
          {opened && changed ? (
            <MenuButton onPress={() => change.mutate(opened)}>Save changes</MenuButton>
          ) : null}
          <MenuButton onPress={() => startNaming("new")}>Save as a new filter</MenuButton>
          {opened ? (
            <>
              <MenuButton onPress={() => startNaming(opened)}>Rename “{opened.name}”</MenuButton>
              <MenuButton
                className="danger"
                onPress={() => removal.ask(opened, () => remove.mutate(opened))}
              >
                Delete “{opened.name}”
              </MenuButton>
            </>
          ) : null}
        </div>
      </FilterMenu>

      <Modal
        open={naming !== null}
        title={naming === "new" ? "Save as a new filter" : "Rename this filter"}
        description={
          naming === "new"
            ? "Everything this page is narrowed to, under a name. A range such as This month is kept as that, and moves on with the calendar."
            : "Only its name changes. A bookmark of it still opens it."
        }
        onClose={() => setNaming(null)}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setNaming(null)}>
              Cancel
            </Button>
            <Button
              type="submit"
              form="saved-filter-name"
              loading={keep.isPending}
              disabled={!name.trim()}
              disabledReason="Give the filter a name."
            >
              {naming === "new" ? "Save filter" : "Rename filter"}
            </Button>
          </>
        }
      >
        {naming ? (
          <Form
            id="saved-filter-name"
            className="form-grid"
            error={keep.error}
            onSubmit={(event) => {
              event.preventDefault();
              if (name.trim()) keep.mutate({ of: naming, name: name.trim() });
            }}
          >
            <ErrorSummary error={keep.error} />
            <Field label="Name" name="name">
              <Input
                required
                maxLength={80}
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoFocus
              />
            </Field>
          </Form>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={removal.open}
        confirmLabel="Delete filter"
        title="Delete this filter?"
        description={
          removal.value
            ? `“${removal.value.name}” is removed, and a bookmark of it opens the page without it. Nothing in your ledger changes.`
            : undefined
        }
        onCancel={removal.cancel}
        onConfirm={removal.confirm}
      />
    </>
  );
}

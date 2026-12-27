import { useQuery } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { api, type Account } from "./api.js";
import { formatCount, ReadFailures, Skeleton } from "./components.js";
import { Link } from "./router.js";
import { useTags } from "./tags.js";

const CloseMenu = createContext<() => void>(() => undefined);

/**
 * A control drawn as a select that opens onto more than a list of options.
 *
 * As wide as its trigger, so it can never run past the edge of a window its
 * trigger fits in, and in the page rather than fixed to the window, so a list
 * longer than the screen is read by scrolling to it. It closes on Escape, on a
 * press outside it, and when focus moves on: left open behind a keyboard user,
 * it would cover the control they had reached.
 */
export function FilterMenu({
  label,
  summary,
  narrows = false,
  children,
}: {
  /** The control's name, "Filter by account". */
  label: string;
  /** What it is set to, which is all it shows while it is shut. */
  summary: string;
  /**
   * Whether what it is set to leaves anything out of the page. For paper, which
   * drops a control still at everything; a native select says so by its value.
   */
  narrows?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useId();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    const onLeave = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onLeave);
    document.addEventListener("focusin", onLeave);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onLeave);
      document.removeEventListener("focusin", onLeave);
    };
  }, [open]);

  // Focus goes home first, because closing takes the item pressed with it. A
  // dialog the item opens then has somewhere to hand focus back to.
  const close = () => {
    trigger.current?.focus();
    setOpen(false);
  };

  return (
    <span className="select-wrap filter-menu" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="input select filter-menu-trigger"
        aria-label={label === summary ? label : `${label}: ${summary}`}
        data-narrows={narrows ? "" : undefined}
        aria-expanded={open}
        aria-controls={open ? popover : undefined}
        onClick={() => setOpen(!open)}
      >
        {summary}
      </button>
      <ChevronDown size={15} aria-hidden />
      {open ? (
        <div className="filter-menu-popover" id={popover}>
          <CloseMenu.Provider value={close}>{children}</CloseMenu.Provider>
        </div>
      ) : null}
    </span>
  );
}

/** An item that does something and shuts the menu it is in. */
export function MenuButton({
  className,
  onPress,
  children,
}: {
  className?: string;
  onPress: () => void;
  children: ReactNode;
}) {
  const close = useContext(CloseMenu);
  return (
    <button
      type="button"
      className={className}
      onClick={() => {
        close();
        onPress();
      }}
    >
      {children}
    </button>
  );
}

/** An item that goes somewhere, and shuts the menu, which outlives a move within its page. */
export function MenuLink(props: Omit<ComponentProps<typeof Link>, "onClick">) {
  return <Link {...props} onClick={useContext(CloseMenu)} />;
}

/**
 * One option's box. Unticked, a deleted record leaves the list and takes its
 * box along, so the menu shuts and focus has the trigger to go to.
 */
function Tick({
  checked,
  onceOnly,
  onTick,
}: {
  checked: boolean;
  onceOnly: boolean;
  onTick: (on: boolean) => void;
}) {
  const close = useContext(CloseMenu);
  return (
    <input
      type="checkbox"
      checked={checked}
      onChange={(event) => {
        if (onceOnly) close();
        onTick(event.target.checked);
      }}
    />
  );
}

export type SetOption = { id: string; name: string; note?: string | undefined };

/**
 * A filter by any number of one kind of record: none chosen is all of them.
 *
 * An id with no record is listed and stays ticked, because it is still
 * narrowing the page: a saved filter can name an account deleted since, and
 * left out of the list there would be nothing to untick.
 */
export function SetFilter({
  noun,
  options,
  chosen,
  onChange,
  loading,
  error,
}: {
  noun: { one: string; many: string };
  options: readonly SetOption[];
  chosen: readonly string[];
  onChange: (ids: string[]) => void;
  loading: boolean;
  error: Error | null;
}) {
  const known = new Map(options.map((option) => [option.id, option]));
  const everything = `All ${noun.many}`;
  const gone = loading || error ? [] : chosen.filter((id) => !known.has(id));
  const only = chosen.length === 1 ? chosen[0]! : undefined;
  const summary =
    only === undefined
      ? chosen.length
        ? `${formatCount(chosen.length)} ${noun.many}`
        : everything
      : (known.get(only)?.name ?? (gone.length ? `A deleted ${noun.one}` : `One ${noun.one}`));
  const listed: SetOption[] = [
    ...gone.map((id) => ({ id, name: `A deleted ${noun.one}` })),
    ...options,
  ];

  return (
    <FilterMenu label={`Filter by ${noun.one}`} summary={summary} narrows={chosen.length > 0}>
      <ReadFailures reads={[[noun.many, error]]} />
      {loading ? <Skeleton height={28} label={`Loading ${noun.many}…`} /> : null}
      {listed.length ? (
        <ul className="filter-menu-choices" aria-label={noun.many}>
          {listed.map((option) => (
            <li key={option.id}>
              <label className="check-label">
                <Tick
                  checked={chosen.includes(option.id)}
                  onceOnly={gone.includes(option.id)}
                  onTick={(on) =>
                    onChange(on ? [...chosen, option.id] : chosen.filter((id) => id !== option.id))
                  }
                />
                <span>
                  {option.name}
                  {option.note ? <span className="row-note"> ({option.note})</span> : null}
                </span>
              </label>
            </li>
          ))}
        </ul>
      ) : loading || error ? null : (
        <p>There are no {noun.many} yet.</p>
      )}
      {chosen.length ? (
        <MenuButton className="link-button" onPress={() => onChange([])}>
          Show all {noun.many}
        </MenuButton>
      ) : null}
    </FilterMenu>
  );
}

/** The accounts in use, then the archived ones, each in the server's name order. */
export function useEveryAccount() {
  const accounts = useQuery({
    queryKey: ["accounts", "including-archived"],
    queryFn: () => api<Account[]>("/api/v1/accounts?includeArchived=true"),
  });
  const all = accounts.data ?? [];
  return {
    pending: accounts.isPending,
    error: accounts.error,
    listed: [
      ...all.filter((account) => !account.archivedAt),
      ...all.filter((account) => account.archivedAt),
    ],
  };
}

/** Archived accounts among them, because their history is still in the ledger. */
export function AccountFilter({
  chosen,
  onChange,
}: {
  chosen: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const accounts = useEveryAccount();
  return (
    <SetFilter
      noun={{ one: "account", many: "accounts" }}
      options={accounts.listed.map((account) => ({
        id: account.id,
        name: account.name,
        note: account.archivedAt ? "archived" : undefined,
      }))}
      chosen={chosen}
      onChange={onChange}
      loading={accounts.pending}
      error={accounts.error}
    />
  );
}

/** Not there for somebody with no tags, to whom it would be one more thing to read past. */
export function TagFilter({
  chosen,
  onChange,
}: {
  chosen: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const { tags, loaded, error } = useTags();
  if (!chosen.length && !tags.length) return null;
  return (
    <SetFilter
      noun={{ one: "tag", many: "tags" }}
      options={tags}
      chosen={chosen}
      onChange={onChange}
      loading={!loaded && !error}
      error={error}
    />
  );
}

/**
 * Only the entries nobody has filed. There is no filter by category beside it,
 * because a category has a page of its own; what has none had nowhere.
 */
export function UncategorizedOnly({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (only: boolean) => void;
}) {
  return (
    <label className="check-label">
      <input type="checkbox" checked={on} onChange={(event) => onChange(event.target.checked)} />
      Uncategorized only
    </label>
  );
}

import { useQuery } from "@tanstack/react-query";
import { ExternalLink, X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { MAX_ENTRY_LINKS, MAX_ENTRY_TAGS, entryLinkSchema } from "../shared/domain.js";
import { api, type Page, type Tag } from "./api.js";
import { iconName, Input, useFieldDescribedBy } from "./components.js";
import { allTimeSearch } from "./date-range.js";
import { betweenPages, Link, useLocation } from "./router.js";
import { typedNames, withNames, type ShownTag, type TagChoice } from "./tag-choice.js";

const NO_TAGS: readonly Tag[] = [];
const NO_LINKS: readonly string[] = [];

export function useTags() {
  const tags = useQuery({
    queryKey: ["tags"],
    queryFn: () => api<Page<Tag>>("/api/v1/tags"),
  });
  return { tags: tags.data?.items ?? NO_TAGS, loaded: tags.isSuccess, error: tags.error };
}

/**
 * The tags on one thing, with a field to add more.
 *
 * Enter and a comma each finish a name. Enter with nothing typed is left to the
 * form, which it submits like any other field here.
 */
export function TagsInput({
  value,
  onChange,
  label = "Add a tag",
  existingOnly = false,
  disabled = false,
  autoFocus = false,
}: {
  value: TagChoice;
  onChange: (next: TagChoice) => void;
  /** The text box's name. The field around it is a group and names no control. */
  label?: string;
  /** For taking tags off, where a name nothing has would do nothing. */
  existingOnly?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const { tags, loaded, error } = useTags();
  const listId = useId();
  const noteId = useId();
  const input = useRef<HTMLInputElement>(null);
  const held = value.tagIds.length + value.tagNames.length;

  const chosen = [
    ...value.tagIds.map((id) => ({
      key: id,
      name:
        tags.find((tag) => tag.id === id)?.name ??
        (loaded ? "A deleted tag" : error ? "A tag" : "…"),
      rest: { ...value, tagIds: value.tagIds.filter((one) => one !== id) },
    })),
    ...value.tagNames.map((name) => ({
      key: `new ${name}`,
      name,
      rest: { ...value, tagNames: value.tagNames.filter((one) => one !== name) },
    })),
  ];

  // Every one that saving will make, and not only the one being typed: a name
  // spelled wrong looks like any other tag here once Enter has finished it.
  const { tagNames: made } = withNames(
    { ...value, tagNames: [] },
    [...value.tagNames, ...typedNames(value.typed)],
    tags,
  );
  const all = withNames(value, typedNames(value.typed), tags);
  const full = held >= MAX_ENTRY_TAGS || all.tagIds.length + all.tagNames.length > MAX_ENTRY_TAGS;
  const quoted = (list: readonly string[]) => list.map((name) => `“${name}”`).join(", ");
  const note = full
    ? `An entry can have up to ${MAX_ENTRY_TAGS} tags.`
    : error
      ? "Your tags could not be loaded. One typed here is still saved, as the tag it names."
      : made.length && loaded
        ? existingOnly
          ? `There is no tag called ${quoted(made)}.`
          : `Saving will add ${quoted(made)} as ${made.length === 1 ? "a new tag" : "new tags"}.`
        : null;
  const describedBy = useFieldDescribedBy(note ? noteId : undefined);

  // What cannot be added stays in the box to be put right, all of it: a list
  // pasted here is the only copy somebody may have.
  const add = (typed: string, left = "", box = typed) => {
    const next = withNames(value, typedNames(typed), tags);
    const refused =
      (existingOnly && next.tagNames.length > 0) ||
      next.tagIds.length + next.tagNames.length > MAX_ENTRY_TAGS;
    onChange(refused ? { ...value, typed: left ? box : typed } : { ...next, typed: left });
  };

  return (
    <div className="tags-input">
      {chosen.length ? (
        <ul className="tag-list">
          {chosen.map((tag) => (
            <li className="tag" key={tag.key}>
              {tag.name}
              {disabled ? null : (
                <button
                  type="button"
                  className="tag-remove"
                  {...iconName(`Remove tag ${tag.name}`)}
                  onClick={() => {
                    onChange(tag.rest);
                    // The button goes with its tag, and focus would go to `<body>`.
                    input.current?.focus();
                  }}
                >
                  <X size={13} aria-hidden />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <Input
        ref={input}
        list={listId}
        aria-label={label}
        aria-describedby={describedBy}
        autoFocus={autoFocus}
        disabled={disabled}
        // Read-only rather than disabled at the most there can be: taking the
        // last tag off by its button hands focus here.
        readOnly={held >= MAX_ENTRY_TAGS && !value.typed}
        value={value.typed}
        onChange={(event) => {
          const typed = event.target.value;
          const end = typed.lastIndexOf(",");
          if (end < 0) onChange({ ...value, typed });
          else add(typed.slice(0, end), typed.slice(end + 1).trimStart(), typed);
        }}
        onKeyDown={(event) => {
          // The Enter that accepts what an input method offers ends the word,
          // and not the tag. Safari ends the composition before it sends this
          // key, and says so by the code alone.
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key !== "Enter" || !value.typed.trim()) return;
          event.preventDefault();
          const box = event.currentTarget;
          // Once the browser has done with the key. Picking from the list lands
          // on Enter too, and the pick reaches the box after this event does.
          setTimeout(() => add(box.value), 0);
        }}
        placeholder="Type a tag"
      />
      <datalist id={listId}>
        {tags
          .filter((tag) => !value.tagIds.includes(tag.id))
          .map((tag) => (
            <option key={tag.id} value={tag.name} />
          ))}
      </datalist>
      {note ? <small id={noteId}>{note}</small> : null}
    </div>
  );
}

/** One box for each link, and none until one is asked for. */
export function LinksInput({
  value,
  onChange,
}: {
  value: readonly string[];
  onChange: (next: string[]) => void;
}) {
  const capId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  const full = value.length >= MAX_ENTRY_LINKS;
  useEffect(() => {
    // Once the row has gone. At the most there can be, the button is disabled
    // until then, and a disabled one takes no focus.
    if (removed.current) addButton.current?.focus();
    removed.current = false;
  }, [value]);
  return (
    <div className="links-input">
      {value.map((link, index) => (
        <div className="link-row" key={index}>
          <Input
            type="url"
            autoFocus={link === ""}
            aria-label={`Link ${index + 1}`}
            value={link}
            placeholder="https://"
            onChange={(event) =>
              onChange(value.map((one, at) => (at === index ? event.target.value : one)))
            }
          />
          <button
            type="button"
            className="link-button"
            aria-label={`Remove link ${index + 1}`}
            onClick={() => {
              removed.current = true;
              onChange(value.filter((_, at) => at !== index));
            }}
          >
            Remove
          </button>
        </div>
      ))}
      <div className="links-input-footer">
        <button
          type="button"
          className="link-button"
          ref={addButton}
          disabled={full}
          aria-describedby={full ? capId : undefined}
          onClick={() => onChange([...value, ""])}
        >
          Add link
        </button>
        {full ? (
          <small id={capId}>{`An entry can have up to ${MAX_ENTRY_LINKS} links.`}</small>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A row's tags and links, under its payee. Nothing where it has neither.
 *
 * A link is shown by the host it opens and never by a name somebody gave it, so
 * one an agent or a file brought cannot pass for somewhere else. One that is
 * not an address a browser should open — a row can wait in the queue with
 * anything in it — is shown as the text it is.
 */
export function EntryMarks({
  payee,
  tags,
  links = NO_LINKS,
}: {
  /** What the row is called, for the name of the list. */
  payee: string;
  tags: readonly ShownTag[];
  links?: readonly string[];
}): ReactNode {
  const location = useLocation();
  if (!tags.length && !links.length) return null;
  return (
    <ul className="tag-list" aria-label={`Tags and links on ${payee}`}>
      {tags.map((tag) => (
        <li className="tag" key={tag.id ?? tag.name}>
          {tag.id ? (
            <Link
              to={{
                pathname: `/tags/${tag.id}`,
                search: allTimeSearch(betweenPages(location.search)),
              }}
            >
              {tag.name}
            </Link>
          ) : (
            tag.name
          )}
        </li>
      ))}
      {links.map((link) => {
        const { data: href } = entryLinkSchema.safeParse(link);
        return (
          <li key={link}>
            {href ? (
              <a
                className="entry-link"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
              >
                <ExternalLink size={12} aria-hidden />
                {new URL(href).host}
              </a>
            ) : (
              link
            )}
          </li>
        );
      })}
    </ul>
  );
}

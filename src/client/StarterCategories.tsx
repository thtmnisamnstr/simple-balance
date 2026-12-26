import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import type { CategoryKind } from "../shared/domain.js";
import { api, ApiClientError, json, type Category, type Session } from "./api.js";
import { Alert, Button, formatCount } from "./components.js";
import { detectedCurrency, detectedTimezone } from "./locale.js";

/**
 * Enough to file a first statement under and few enough to read. Somebody who
 * needs one of their own adds it, and the guide linked from the Categories page
 * has the long list.
 */
export const STARTER_CATEGORIES: readonly { name: string; kind: CategoryKind }[] = [
  { name: "Groceries", kind: "expense" },
  { name: "Dining out", kind: "expense" },
  { name: "Housing", kind: "expense" },
  { name: "Utilities", kind: "expense" },
  { name: "Transportation", kind: "expense" },
  { name: "Health", kind: "expense" },
  { name: "Shopping", kind: "expense" },
  { name: "Entertainment", kind: "expense" },
  { name: "Travel", kind: "expense" },
  { name: "Gifts", kind: "expense" },
  { name: "Paycheck", kind: "income" },
  { name: "Interest", kind: "income" },
];

const kinds: readonly { kind: CategoryKind; label: string }[] = [
  { kind: "expense", label: "Money going out" },
  { kind: "income", label: "Money coming in" },
];

/**
 * A few categories to begin with, offered once to somebody who has none.
 *
 * Nothing is ticked, so nothing is made that nobody chose. Either answer is
 * remembered in their settings, on every device, and it is never asked again.
 */
export function StarterCategories() {
  const queryClient = useQueryClient();
  // Read from what the app shell already loaded and never fetched from here.
  const session = useQuery({
    queryKey: ["session"],
    queryFn: () => api<Session>("/api/v1/session"),
    enabled: false,
  });
  const id = useId();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const unanswered = session.data?.preferences.starterCategoriesAnswered === false;
  const existing = useQuery({
    queryKey: ["categories", true],
    queryFn: () => api<Category[]>("/api/v1/categories?includeArchived=true"),
    enabled: unanswered,
  });
  /** Over every press, since one that was cut short left some of them made. */
  const added = useRef(0);
  const answer = useMutation({
    mutationFn: async (names: ReadonlySet<string>) => {
      // One at a time, so that a list cut short has made the first of them and
      // pressing again makes the rest: one that is already here is what was
      // asked for.
      for (const { name, kind } of STARTER_CATEGORIES) {
        if (!names.has(name)) continue;
        try {
          await api("/api/v1/categories", json({ name, kind }));
          added.current += 1;
        } catch (error) {
          if (!(error instanceof ApiClientError && error.code === "DUPLICATE")) throw error;
        }
      }
      // Answering keeps their settings, and settings kept before the region the
      // browser says was offered would be UTC and dollars as though somebody
      // had picked them.
      if (!session.data!.preferences.chosen) {
        await api("/api/v1/preferences", {
          ...json({
            timezone: detectedTimezone(),
            defaultCurrency: detectedCurrency(),
            ifUnchosen: true,
          }),
          method: "PUT",
        });
      }
      await api("/api/v1/preferences", {
        ...json({ starterCategoriesAnswered: true }),
        method: "PUT",
      });
      return { asked: names.size, added: added.current };
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["session"] }),
        queryClient.invalidateQueries({ queryKey: ["categories"] }),
      ]),
  });
  if (answer.isSuccess) {
    return (
      <Alert kind="success" takeFocus>
        {answer.data.added
          ? `${formatCount(answer.data.added)} ${answer.data.added === 1 ? "category" : "categories"} added.`
          : answer.data.asked
            ? "You already have the categories you chose, so nothing was added."
            : "Nothing was added. You can make your own on Categories whenever you like."}
      </Alert>
    );
  }
  // Until the answer is in and while a part-made list is being finished, the
  // categories it has already made are not a reason to stop offering the rest.
  if (!unanswered || (existing.data?.length !== 0 && answer.isIdle)) return null;
  const every = chosen.size === STARTER_CATEGORIES.length;
  return (
    <section className="panel panel-stack" aria-labelledby={id}>
      <header className="section-title">
        <div>
          <h2 id={id}>Start with a few categories?</h2>
          <p>
            A category says what money was for. Choose any that fit, or none: you can add, rename
            and archive them on Categories whenever you like.
          </p>
        </div>
      </header>
      {kinds.map(({ kind, label }) => (
        <fieldset className="form-fieldset" key={kind}>
          <legend>{label}</legend>
          <div className="starter-category-list">
            {STARTER_CATEGORIES.filter((one) => one.kind === kind).map(({ name }) => (
              <label className="check-label" key={name}>
                <input
                  type="checkbox"
                  checked={chosen.has(name)}
                  disabled={answer.isPending}
                  onChange={(event) => {
                    const next = new Set(chosen);
                    if (event.target.checked) next.add(name);
                    else next.delete(name);
                    setChosen(next);
                  }}
                />
                {name}
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      {answer.error ? <Alert>{answer.error.message}</Alert> : null}
      <div className="form-actions">
        <Button
          loading={answer.isPending && answer.variables.size > 0}
          disabled={!chosen.size || answer.isPending}
          disabledReason={answer.isPending ? undefined : "Choose at least one, or press No thanks."}
          onClick={() => answer.mutate(chosen)}
        >
          Add chosen categories
        </Button>
        <Button
          variant="secondary"
          disabled={answer.isPending}
          onClick={() =>
            setChosen(every ? new Set() : new Set(STARTER_CATEGORIES.map((one) => one.name)))
          }
        >
          {every ? "Choose none" : "Choose all"}
        </Button>
        <Button
          variant="ghost"
          loading={answer.isPending && answer.variables.size === 0}
          disabled={answer.isPending}
          onClick={() => answer.mutate(new Set())}
        >
          No thanks
        </Button>
      </div>
    </section>
  );
}

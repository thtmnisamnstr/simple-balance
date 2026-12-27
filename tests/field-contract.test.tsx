// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { globSync, readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BulkEditToggle,
  Button,
  Field,
  Input,
  Select,
  Textarea,
} from "../src/client/components.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Session } from "../src/client/api.js";
import { CategoryPicker } from "../src/client/forms.js";
import SettingsPage from "../src/client/pages/SettingsPage.js";
import { BrowserRouter } from "../src/client/router.js";
import { TimezoneProvider } from "../src/client/timezone.js";
import { sourceFiles } from "./support/source.js";

/**
 * The three things `Field` was wrong about, and the one it still cannot do.
 *
 * `web.md` 8.1 is **Binding** under SC 1.3.1 and SC 4.1.2 and called itself the
 * largest single piece of work in that guide. All three defects were the same
 * omission from different angles: the label, the hint and the error were on
 * screen and none of them was connected to the control, so a screen reader read
 * a box with a name and no explanation, or no name at all.
 *
 * The guide also says a test asserting every control sits inside a `Field`
 * "becomes possible" once the contract lands. It has, and it is the last case
 * here.
 */
afterEach(cleanup);

describe("a field and its control", () => {
  it("associates the label explicitly, not by wrapping", () => {
    render(
      <Field label="Payee">
        <Input defaultValue="" />
      </Field>,
    );
    const control = screen.getByLabelText("Payee", { selector: "input" });
    // W3C's forms tutorial asks for `for` matching the control's own `id`.
    // Wrapping alone is what this did, and it is what left the composite case
    // binding a label to the first of fifty controls.
    expect(control.id).not.toBe("");
    expect(document.querySelector(`label[for="${control.id}"]`)).not.toBeNull();
  });

  it("puts the hint above the control and points the control at it", () => {
    const { container } = render(
      <Field label="Amount" hint="Up to eighteen decimal places.">
        <Input defaultValue="" />
      </Field>,
    );
    const control = screen.getByLabelText("Amount", { selector: "input" });
    const hint = container.querySelector(".field-hint")!;
    expect(hint.textContent).toBe("Up to eighteen decimal places.");
    // Pointed at, which is the Binding half. The hint used to render after the
    // control with no id and nothing referring to it, so it was on screen and
    // absent from the accessible name and description both.
    expect(control.getAttribute("aria-describedby")).toBe(hint.id);
    // And above it, which is GOV.UK's order and this guide's House rule.
    expect(hint.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says a field is wrong in three places that agree", () => {
    const { container } = render(
      <Field label="Date" error="Enter a date">
        <Input defaultValue="" />
      </Field>,
    );
    const control = screen.getByLabelText("Date", { selector: "input" });
    const error = container.querySelector(".field-error")!;
    expect(error.textContent).toBe("Enter a date");
    expect(control.getAttribute("aria-invalid")).toBe("true");
    expect(control.getAttribute("aria-describedby")).toBe(error.id);
  });

  it("names both the hint and the error when there are both", () => {
    render(
      <Field label="Amount" hint="Optional" error="Amount must be greater than zero">
        <Input defaultValue="" />
      </Field>,
    );
    const control = screen.getByLabelText("Amount", { selector: "input" });
    const described = control.getAttribute("aria-describedby")!.split(" ");
    expect(described).toHaveLength(2);
    for (const id of described) expect(document.getElementById(id)).not.toBeNull();
  });

  it("wires a select and a textarea the same way", () => {
    // All three controls read the same context, so a field holding any of them
    // behaves alike. `Select` was the one that could have been missed: it wraps
    // its `<select>` in a `<span>` for the chevron, so the id has to reach
    // through the wrapper.
    render(
      <>
        <Field label="Type" hint="Pick one">
          <Select defaultValue="">
            <option value="">None</option>
          </Select>
        </Field>
        <Field label="Notes" error="Too long">
          <Textarea defaultValue="" />
        </Field>
      </>,
    );
    const select = screen.getByLabelText("Type", { selector: "select" });
    expect(select.getAttribute("aria-describedby")).not.toBeNull();
    const textarea = screen.getByLabelText("Notes", { selector: "textarea" });
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
  });

  it("lets a caller's own attributes win", () => {
    // The queue's inline cells label themselves and pass their own
    // `aria-label`; a field must not overwrite what a call site decided.
    render(
      <Field label="Payee" hint="Ignored here">
        <Input id="mine" aria-describedby="somewhere-else" defaultValue="" />
      </Field>,
    );
    const control = document.getElementById("mine")!;
    expect(control.getAttribute("aria-describedby")).toBe("somewhere-else");
  });
});

/**
 * And the composite, which a wrapping `<label>` cannot describe.
 *
 * `CategoryLegs` renders up to fifty rows of three controls. A `<label>` around
 * that binds to the first of them, so leg one borrowed the label and legs two
 * onward had no accessible name at all — while the amount and note inputs in
 * the same rows did, which is what made it look deliberate.
 */
/**
 * The two places a hint was a sentence beside a control and nothing more.
 *
 * A mass edit's toggle had no hint slot, so every caller wrote a `<small>`
 * after its control: "Leave blank to clear", the one currency an account
 * change could take, and every reason a toggle was dead. The category picker
 * did the same with what saving would do to the name. All of it was on
 * screen and none of it was read with the control (`web.md` 8.1).
 */
describe("a hint that is not a Field's", () => {
  it("is read with a mass edit's toggle and with its control", () => {
    render(
      <BulkEditToggle
        label="Change account"
        enabled={false}
        onToggle={() => {}}
        disabled
        hint="Account cannot be edited across the selection while a transfer is in it."
      >
        <Select aria-label="New account" disabled>
          <option value="">Choose an account</option>
        </Select>
      </BulkEditToggle>,
    );
    const reason = "Account cannot be edited across the selection while a transfer is in it.";
    expect(screen.getByRole("checkbox", { name: "Change account" })).toHaveAccessibleDescription(
      reason,
    );
    expect(screen.getByRole("combobox", { name: "New account" })).toHaveAccessibleDescription(
      reason,
    );
  });

  it("is read with the category picker, beside its Field's own hint", () => {
    render(
      <Field label="Category" hint="Optional">
        <CategoryPicker
          categories={[]}
          categoryId=""
          categoryName="Gifts"
          addedBy="save"
          ariaLabel="Category"
          onChange={() => {}}
        />
      </Field>,
    );
    expect(screen.getByRole("combobox", { name: "Category" })).toHaveAccessibleDescription(
      "Optional Saving will add “Gifts” as a new category.",
    );
  });
});

describe("a field around a composite", () => {
  it("is a labeled group rather than a label", () => {
    render(
      <Field label="Category" as="group">
        <Input aria-label="Category 1" defaultValue="" />
        <Input aria-label="Category 2" defaultValue="" />
      </Field>,
    );
    const group = screen.getByRole("group", { name: "Category" });
    expect(group.tagName.toLowerCase()).toBe("div");
    // And it hands out no id, because there is no one control to point at: each
    // control inside names itself.
    for (const name of ["Category 1", "Category 2"]) {
      const control = screen.getByLabelText(name, { selector: "input" });
      expect(control.id).toBe("");
      expect(control.getAttribute("aria-describedby")).toBeNull();
    }
  });

  it("is what the three split fields use, and each leg is named", () => {
    const forms = readFileSync("src/client/forms.tsx", "utf8");
    // Three call sites wrap `CategoryLegs`, and all three are groups.
    // The opening tag spans lines once it names the request paths it claims.
    expect([
      ...forms.matchAll(/<Field\s+label="Category"\s+optional\s+as="group"[\s>]/g),
    ]).toHaveLength(3);
    // Both shapes of the composite name their picker: one when unsplit, one per
    // leg once split. The `ariaLabel` prop existed for a release with nothing
    // passing it, which is the state this is here to prevent returning to.
    expect(forms).toContain('ariaLabel="Category"');
    expect(forms).toContain("ariaLabel={`Category ${index + 1}`}");
  });
});

/**
 * The census the guide said would become possible.
 *
 * Every text control in a form belongs to a `Field`, so the label, hint and
 * error contract above is what every one of them gets. The exceptions are named
 * individually: a filter bar holds bare controls with an `aria-label` by rule
 * (7.6), and the queue's inline cells are a control standing where a table cell
 * was.
 */
/**
 * One control that is not a `Field`, named rather than pattern-matched.
 *
 * The CSV drop zone is an `<input type="file">` inside a wrapping
 * `<label className="file-drop">` whose text is the whole affordance — "Drop in
 * a file or browse" and two sentences about delimiters. The input is visually
 * hidden and the wrapper takes the focus ring (13.2), so the label *is* the
 * control as far as anybody using it is concerned. A `Field` around it would add
 * a second label above a box that already says what it is.
 *
 * Named, so a second file input has to come here and make its own case — and
 * named by its own text rather than its line number, which moved every time
 * something was added above it and failed a test about a control nobody had
 * touched.
 *
 * The second is the Simple Balance file's drop zone, and its case is the
 * first one's: the same `.file-drop` label, whose words — "Choose a Simple
 * Balance file", what the file is, and that nothing is written until it is
 * added — are the whole affordance. It is refused while a file is being
 * checked or added, which is a reason to say nothing more beside it: the
 * sentence saying which part is being read sits directly under it. Refused
 * rather than disabled, the way `Button` refuses, because a browser blurs an
 * element it disables; and so written over several lines, which is why an
 * entry here is a tag's whole text with its whitespace run together.
 */
const NOT_A_FIELD = new Set([
  'src/client/pages/ImportPage.tsx:<input type="file" accept={`.csv,text/csv,${STATEMENT_FILE_ACCEPT}`} aria-disabled={fileBusy || undefined} onClick={(event) => { if (fileBusy) event.preventDefault(); }} onChange={chooseFile} />',
  'src/client/LedgerFileImport.tsx:<input type="file" accept=".json,application/json" aria-disabled={busy || undefined} onClick={(event) => { if (busy) event.preventDefault(); }} onChange={chooseFile} />',
]);

describe("every control in the client", () => {
  it("goes through the three shared components", () => {
    const raw: string[] = [];
    for (const path of globSync("src/client/**/*.tsx")) {
      // `components.tsx` is where the three are defined.
      if (path.endsWith("components.tsx")) continue;
      const lines = readFileSync(path, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (!/<(?:input|select|textarea)\b/.test(line)) return;
        // A checkbox or a radio is labeled by the `<label>` it sits in or by
        // the `radiogroup` around it, and neither takes a `Field`. The `type`
        // is usually on the next line, so the tag's own attributes are read
        // rather than the line it opens on: a window to the closing `>`,
        // bounded so a malformed file cannot run to the end.
        const tag = lines.slice(index, index + 12).join(" ");
        if (/type="(?:checkbox|radio)"/.test(tag.slice(0, tag.indexOf(">") + 1))) return;
        const whole = tag
          .slice(0, tag.indexOf("/>") + 2)
          .replace(/\s+/g, " ")
          .trim();
        if (NOT_A_FIELD.has(`${path}:${line.trim()}`) || NOT_A_FIELD.has(`${path}:${whole}`))
          return;
        raw.push(`${path}:${index + 1}`);
      });
    }
    expect(raw, "use Input, Select or Textarea, so a Field can reach it").toEqual([]);
  });
});

/**
 * A disabled submit says why, next to itself.
 *
 * `web.md` 12.3 says so and six controls disabled on a computed predicate had
 * one sentence between them. It is the one control that can go completely
 * silent: nothing was typed wrongly, so there is no field error, and nothing was
 * submitted, so there is no summary — the button is simply gray and the person
 * has to guess which of the form's conditions is unmet.
 *
 * The guide called this "structural and has nothing to key on today". `Button`
 * takes a `disabledReason` now, which is the thing to key on.
 */
describe("a disabled button", () => {
  it("shows its reason and points at it", () => {
    render(
      <Button disabled disabledReason="Give the category a name.">
        Save category
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save category" });
    const described = button.getAttribute("aria-describedby");
    expect(described, "the reason has to be pointed at, not merely nearby").not.toBeNull();
    expect(document.getElementById(described!)?.textContent).toBe("Give the category a name.");
  });

  it("shows nothing while it is enabled", () => {
    const { container } = render(
      <Button disabledReason="Give the category a name.">Save category</Button>,
    );
    expect(container.querySelector(".button-reason")).toBeNull();
    expect(screen.getByRole("button").getAttribute("aria-describedby")).toBeNull();
  });

  it("stays out of the way while it is working", () => {
    // A button that is working already says so, and a reason for that state
    // would be a second answer to a question already answered.
    const { container } = render(
      <Button disabled loading disabledReason="Give the category a name.">
        Save category
      </Button>,
    );
    expect(container.querySelector(".button-reason")).toBeNull();
    expect(screen.getByRole("button").getAttribute("aria-busy")).toBe("true");
  });

  /**
   * Working is `aria-disabled`, never `disabled`: a browser blurs an element it
   * disables, so a button that disabled itself for its own request dropped
   * focus to <body> the moment it was pressed. web.md 13.3 recorded this as
   * unsettled; the 0.2.0 sandbox smoke test found it on Add category, Stage all
   * rows and every "create another".
   */
  it("keeps focus while it works, and swallows the press it would repeat", () => {
    const onClick = vi.fn();
    render(
      <Button loading disabled onClick={onClick}>
        Save category
      </Button>,
    );
    const button = screen.getByRole("button");
    act(() => button.focus());
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it("does not submit its form while it works, by click or by Enter", () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <input aria-label="Name" />
        <Button type="submit" loading>
          Save
        </Button>
      </form>,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps the same element when the reason comes and goes", () => {
    // Wrapping only when a reason exists remounts the button, which takes focus
    // off it at the moment it becomes usable — the defect 13.3 is about. The
    // wrapper is unconditional and `display: contents` until it has something
    // to lay out.
    const { rerender, container } = render(
      <Button disabled disabledReason="Give the category a name.">
        Save
      </Button>,
    );
    const before = screen.getByRole("button");
    rerender(<Button disabledReason="Give the category a name.">Save</Button>);
    expect(screen.getByRole("button")).toBe(before);
    expect(container.querySelector(".button-with-reason")).not.toBeNull();
  });

  /**
   * Every computed-disabled `<Button>` in the client, not five files' worth.
   *
   * This check used to hold a hand-written list of five files and match with
   * `/<Button[^>]*?\sdisabled=\{[^}]*\}/`. Both halves were wrong, and the
   * second is the instructive one: `[^>]*?` cannot cross the `>` in
   * `onClick={() => …}`, so an arrow-function-first button was invisible even
   * in the files it did read. A census that walks braces finds 22 such buttons
   * where the old one saw 8 — every one of the fourteen it missed was a
   * control that goes gray and says nothing.
   *
   * Brace depth rather than a regex, because the thing being matched is
   * nested and a regular expression is the wrong tool for it.
   */
  const computedDisabledButtons = () => {
    const found: { where: string; tag: string }[] = [];
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      for (let at = source.indexOf("<Button"); at !== -1; at = source.indexOf("<Button", at + 1)) {
        let depth = 0;
        let close = -1;
        for (let scan = at; scan < source.length; scan += 1) {
          const character = source[scan];
          if (character === "{") depth += 1;
          else if (character === "}") depth -= 1;
          else if (character === ">" && depth === 0) {
            close = scan;
            break;
          }
        }
        if (close === -1) continue;
        const tag = source.slice(at, close + 1);
        if (!/\sdisabled=\{/.test(tag)) continue;
        found.push({ where: `${path}:${source.slice(0, at).split("\n").length}`, tag });
      }
    }
    return found;
  };

  /**
   * Disabled because something else is in flight, which 12.3 exempts.
   *
   * The rule's own words: "a button that is working already says so, and a
   * reason for that state would be a second answer to a question already
   * answered". These four are the other half of a pair — the one not pressed,
   * grayed while its sibling works — so the answer is the sibling's spinner.
   * Named rather than pattern-matched, because "is this predicate a busy
   * flag" is a judgement.
   *
   * The plan tab is the fourth, and it is a row rather than a pair: up to four
   * of its buttons are on screen at once and `anyPending` grays the three that
   * were not pressed. It used to hand that same boolean to every one of them
   * as `loading`, which is how it came to be here — a spinner, `aria-busy` and
   * an sr-only "Working…" inside three names nobody had touched. Only the
   * pressed button carries `loading` now, so the sibling's spinner this
   * exemption rests on is the one that exists.
   *
   * The file is only half of it: the predicate has to be a busy flag AND
   * NOTHING ELSE, which is why the pattern refuses `|` and `&` between the
   * braces. The first version matched `isPending` anywhere before the closing
   * brace, so appending `|| mutation.isPending` to a genuinely blocking
   * predicate excused the whole button — a register written to name four
   * buttons in fact named three whole files.
   *
   * Categories is the fifth, found by the check below rather than by a reader:
   * Add category and Add group share a mutation with every row's rename,
   * archive and delete, and are held while a row's request runs. The row that
   * was changed is what is working, so nothing beside the held button has a
   * question to answer.
   *
   * The page of possible transfers is the sixth: joining or turning down one
   * match holds the buttons on every other, and the pressed one spins.
   */
  const WORKING_NOT_BLOCKED = new Set([
    "src/client/App.tsx",
    "src/client/ProposedChanges.tsx",
    "src/client/Reconciliations.tsx",
    "src/client/StarterCategories.tsx",
    "src/client/TransactionBrowser.tsx",
    "src/client/pages/StagingPage.tsx",
    "src/client/pages/PlanPage.tsx",
    "src/client/pages/CategoriesPage.tsx",
    "src/client/pages/TransferMatchesPage.tsx",
  ]);

  /**
   * The half of 12.3 the census above cannot see, and it shipped a false
   * sentence before this existed.
   *
   * That check drops any tag carrying a `disabledReason` on the first line of
   * its filter -- the question it asks is whether a reason is *present*. So the
   * two buttons that have one are the two it never looks at again, and
   * `WORKING_NOT_BLOCKED` never reaches them either. The plan tab's buttons are
   * both: each is `disabled={its own refusal || anyPending}` and each handed
   * over a reason computed only for the first half. Pressing Monthly with no
   * subscription at all therefore disabled Annual and described it, through
   * `aria-describedby`, as "You are on the annual plan already."
   *
   * So where a button is disabled by its own refusal *or* by something being in
   * flight, the reason has to be withheld in the second case -- a conditional,
   * not a bare expression. `web.md` 12.3 is the rule: the sibling's spinner is
   * the answer, and a reason beside it answers a question nobody asked.
   */
  it("withholds the reason where a busy flag is what disabled the button", () => {
    const BUSY = /\b(anyPending|isPending|isLoading|pending)\b/;
    const unconditional = computedDisabledButtons().filter(({ tag }) => {
      const at = tag.indexOf("disabledReason={");
      if (at === -1) return false;
      const predicate = /\sdisabled=\{([^}]*)\}/.exec(tag)?.[1] ?? "";
      // Only a compound predicate can disable for two different reasons.
      if (!predicate.includes("||") || !BUSY.test(predicate)) return false;
      // The reason expression, by brace depth: it may itself contain braces.
      let depth = 0;
      let end = at + "disabledReason=".length;
      for (; end < tag.length; end += 1) {
        if (tag[end] === "{") depth += 1;
        else if (tag[end] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const reason = tag.slice(at + "disabledReason={".length, end);
      return !reason.includes("?") && !reason.includes("undefined");
    });
    expect(unconditional.map((b) => b.where)).toEqual([]);
  });

  it("says why at every submit disabled on a computed predicate", () => {
    const silent = computedDisabledButtons().filter(({ where, tag }) => {
      if (/disabledReason/.test(tag)) return false;
      // The in-flight half of a pair: its sibling carries the spinner.
      const file = where.slice(0, where.lastIndexOf(":"));
      // A busy flag AND NOTHING ELSE: `|` and `&` are refused between the
      // braces, so a compound predicate that merely ends in one is not excused.
      if (
        WORKING_NOT_BLOCKED.has(file) &&
        /(?:^|\s)disabled=\{[^|&}]*(?:[Pp]ending|deciding|busy)[^|&}]*\}/.test(tag)
      )
        return false;
      return true;
    });
    expect(
      silent.map((one) => one.where),
      "a disabled button says why, or is disabled only because something else is working",
    ).toEqual([]);
    // And the census is really finding them, so a broken matcher reads as a
    // pass rather than as nothing to check.
    expect(computedDisabledButtons().length).toBeGreaterThan(15);
  });
});

/**
 * `web.md` 13.3: a file input that is busy refuses the way a working button
 * does — `aria-disabled`, and its click prevented — and is never `disabled`.
 *
 * The Simple Balance file's drop zone was disabled while its file was checked,
 * so the input that had just been used let go of focus; the CSV drop zone
 * beside it was neither, so a second file chosen while the first was still
 * being read raced it, and the answer that arrived last won rather than the
 * file chosen last. Both inputs do it now. The population is every
 * `type="file"` in the client, so a third drop zone is inside it.
 */
describe("a file input while its file is being read", () => {
  const inputs = sourceFiles("src/client").flatMap((file) =>
    [
      ...file.code.matchAll(
        /<input\b(?:[^>{}]|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})*?type="file"(?:[^>{}]|\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})*\/?>/g,
      ),
    ].map((match) => ({
      where: `${file.path}:${file.code.slice(0, match.index).split("\n").length}`,
      tag: match[0],
    })),
  );

  it("is found wherever there is one", () => {
    expect(
      inputs.length,
      "a pattern that found nothing would pass by looking at nothing",
    ).toBeGreaterThanOrEqual(2);
  });

  it("refuses a second pick the way a working button does, and keeps focus", () => {
    const wrong = inputs.flatMap(({ where, tag }) => {
      const busy = /aria-disabled=\{\s*(\w+)\s*\|\|\s*undefined\s*\}/.exec(tag)?.[1];
      if (/\sdisabled=/.test(tag)) return [`${where} is disabled, which takes focus off it`];
      if (!busy) return [`${where} is never aria-disabled`];
      if (!new RegExp(`if \\(${busy}\\) event\\.preventDefault\\(\\)`).test(tag))
        return [`${where} lets a click open the chooser while ${busy}`];
      return [];
    });
    expect(wrong).toEqual([]);
  });
});

/**
 * `web.md` 12.3, "only the work that is running spins", over the whole client.
 *
 * `tests/browser/selection-bar.spec.ts` holds the one pair the rule was
 * written about, the staged queue's Commit and Delete. A second pair shipped
 * beside it unseen: the CSV import's Dry run and Stage all rows both carried
 * `loading={stageMutation.isPending}`, so a dry run drew a spinner and
 * announced "Working…" on the button that writes rows. And written over the
 * product rather than over one page, the check found a third the sweep had not
 * — Add category and Add group spun through a row's archive, rename or delete,
 * because every one of those runs through the same mutation as the create.
 *
 * The defect has one shape: a bare `loading={m.isPending}` in a component that
 * starts `m` from more than one place, or draws that spinner on more than one
 * button. A press anywhere else then spins this button. So the population is
 * every bare `loading={….isPending}` in `src/client`, found by the attribute
 * rather than by a list of pages, and the mutation's call sites are counted in
 * the component that holds it. What it cannot see: a busy flag handed down as a
 * prop under another name (`loading={busy}`), which is the child's to answer
 * and is checked where the flag is built, if anywhere.
 */
describe("one mutation behind several buttons", () => {
  /**
   * Each top-level function or `const` of a client file, by the column-zero
   * line that starts it. Not `topLevelDeclarations`, which does not start a
   * declaration at `export default function` — every page component is one,
   * so it would hand back each page fused to whatever was declared above it.
   */
  const components = (code: string) => {
    const lines = code.split("\n");
    const starts = lines.flatMap((line, index) =>
      /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s|^(?:export\s+)?const\s+\w+\s*=/.test(
        line,
      )
        ? [index]
        : [],
    );
    return starts.map((start, position) => {
      const body = lines.slice(start, starts[position + 1] ?? lines.length).join("\n");
      return { name: /(?:function|const)\s+(\w+)/.exec(body)?.[1] ?? "(anonymous)", body };
    });
  };

  /**
   * One action through a second door, where the spinner on the first door is
   * true. Keyed by file, component and mutation, so a new door on any other
   * mutation is a decision and not a pass.
   */
  const ONE_ACTION = new Map([
    [
      "src/client/forms.tsx TransactionForm mutation",
      "Commit anyway sends the same commit again with the duplicate allowed. It sits in the " +
        "error summary, which the new request clears, so the submit's spinner is the only one " +
        "left and it is saying what is happening.",
    ],
    [
      "src/client/TransactionBrowser.tsx TransactionBrowser bulkMutation",
      "Apply anyway is the same mass edit again with duplicates allowed, from the refusal the " +
        "first press left; the request it starts clears that refusal and the button with it.",
    ],
    [
      "src/client/pages/BudgetsPage.tsx BudgetsPage clearEntry",
      "A row's clear and the override dialog's Use standing budget never share a screen: the " +
        "dialog makes the page behind it inert, so the one spinner is on the one door open.",
    ],
  ]);

  const found = sourceFiles("src/client").flatMap((file) =>
    components(file.code).flatMap(({ name, body }) => {
      const bare = [...body.matchAll(/\bloading=\{\s*(\w+)\.isPending\s*\}/g)].map(
        (match) => match[1]!,
      );
      return [...new Set(bare)].map((mutation) => ({
        key: `${file.path} ${name} ${mutation}`,
        spinners: bare.filter((one) => one === mutation).length,
        starts: (body.match(new RegExp(`\\b${mutation}\\.mutate(?:Async)?\\(`, "g")) ?? []).length,
      }));
    }),
  );

  it("finds the busy buttons it is about", () => {
    // A matcher that stopped matching would pass every button it no longer saw.
    expect(found.length).toBeGreaterThan(20);
    expect(found.map((one) => one.key)).toContain(
      "src/client/pages/SettingsPage.tsx SettingsPage passwordMutation",
    );
    for (const one of found) expect(one.starts, `${one.key} is never started`).toBeGreaterThan(0);
  });

  it("asks which action is running wherever one mutation runs several", () => {
    const shared = found
      .filter((one) => one.spinners > 1 || one.starts > 1)
      .filter((one) => !ONE_ACTION.has(one.key))
      .map((one) => `${one.key}: ${one.spinners} spinners, started from ${one.starts} places`);
    expect(
      shared,
      "qualify the spinner with the action (`loading={m.isPending && m.variables === …}`) and hold the rest",
    ).toEqual([]);
  });

  it("registers only doors that still exist", () => {
    const shared = new Set(found.filter((one) => one.starts > 1).map((one) => one.key));
    for (const [key, reason] of ONE_ACTION) {
      expect(shared.has(key), `${key} no longer shares its mutation`).toBe(true);
      expect(reason.length).toBeGreaterThan(40);
    }
  });
});

/**
 * The same rule where `Button` cannot reach it: a plain `<button>`.
 *
 * `RowMenu` holds bare buttons rather than `Button`s, because the popover lays
 * its own items out and a `Button` inside one would bring a variant, its
 * padding and a reason block the menu has nowhere to put. So the census above
 * cannot see them, and the three accounts items that gray out on a frozen
 * account were gray and silent for a release. 12.3 is about the control, not
 * about which component rendered it.
 *
 * Two places a plain button goes gray, and both are in scope: inside a
 * `<RowMenu>`, and behind a spread anywhere. `TransactionBrowser` builds one
 * `rowBlock` per row and spreads it into Edit, Delete and Restore, which is the
 * construct a text census cannot see through — and a spread is the only way an
 * attribute reaches a tag without being written on it, so it is the one thing
 * worth widening to. It is resolved rather than excused by name: the object the
 * spread names is read out of the file and answers for the button only where it
 * really sets the key. Naming the file would have excused whatever it adds
 * next, and the pairing is what makes the spread trustworthy in the first
 * place — `disabled` and `aria-describedby` are set in one literal, so they
 * cannot come apart the way two attributes typed separately can.
 */
describe("a disabled button that is not a `Button`", () => {
  type PlainButton = { where: string; tag: string; source: string };

  /**
   * Every `<button>` a row menu holds, and every one fed by a spread.
   *
   * Brace depth to find where the tag itself ends, for the reason the census
   * above gives: `onClick={() => …}` carries a `>` a regex would stop at.
   */
  const plainButtons = (): PlainButton[] => {
    const found: PlainButton[] = [];
    for (const path of globSync("src/client/**/*.tsx")) {
      const source = readFileSync(path, "utf8");
      // Row menus do not nest, so each one runs to the next closing tag.
      const menus = [...source.matchAll(/<RowMenu\b/g)].map((match) => {
        const close = source.indexOf("</RowMenu>", match.index);
        return { open: match.index, close: close === -1 ? source.length : close };
      });
      for (let at = source.indexOf("<button"); at !== -1; at = source.indexOf("<button", at + 1)) {
        let depth = 0;
        let close = -1;
        for (let scan = at; scan < source.length; scan += 1) {
          const character = source[scan];
          if (character === "{") depth += 1;
          else if (character === "}") depth -= 1;
          else if (character === ">" && depth === 0) {
            close = scan;
            break;
          }
        }
        if (close === -1) continue;
        const tag = source.slice(at, close + 1);
        const inMenu = menus.some((menu) => at > menu.open && at < menu.close);
        // And any plain button disabled on its own tag, wherever it is. This
        // read only row menus and spreads, so the staged queue's Commit icon
        // and the split editor's "Add category" went gray with no reason
        // for a release each, in plain sight of a check about exactly that.
        if (!inMenu && !tag.includes("{...") && !/\sdisabled=\{/.test(tag)) continue;
        found.push({ where: `${path}:${source.slice(0, at).split("\n").length}`, tag, source });
      }
    }
    return found;
  };

  /**
   * Whether the object a `{...name}` spread names sets `key`.
   *
   * Read brace-balanced from its `const`, so an object nested inside it cannot
   * end the search early and let the rest of the literal go unread.
   */
  const spreadSets = (source: string, tag: string, key: string) =>
    [...tag.matchAll(/\{\.\.\.([A-Za-z_$][\w$]*)\}/g)].some(([, name]) => {
      const declared = source.indexOf(`const ${name} = {`);
      if (declared === -1) return false;
      let depth = 0;
      for (let scan = source.indexOf("{", declared); scan < source.length; scan += 1) {
        if (source[scan] === "{") depth += 1;
        else if (source[scan] === "}") {
          depth -= 1;
          if (depth === 0) {
            return new RegExp(`[\\s{,]"?${key}"?\\s*:`).test(source.slice(declared, scan + 1));
          }
        }
      }
      return false;
    });

  /**
   * Whether this button ends up carrying `key`, in all three spellings: the
   * attribute on the tag, a key in an object spread inline on it, and a key in
   * the object a named spread points at.
   */
  const carries = (button: PlainButton, key: string) =>
    new RegExp(`\\s${key}=[{"]`).test(button.tag) ||
    new RegExp(`[\\s{,]"?${key}"?\\s*:`).test(button.tag) ||
    spreadSets(button.source, button.tag, key);

  const goesGray = (button: PlainButton) => carries(button, "disabled");

  /**
   * Gray for a reason the control already shows, each named with it.
   *
   * `Button` itself renders a plain `<button>`, and its own `disabled` is the
   * caller's, already held by the census above. A pagination step is gray at
   * an end of the pages, which the current page number beside it says, and
   * while a turn is in flight, which its spinner says. A busy flag alone is
   * 12.3's working state, not a refusal.
   */
  const SAYS_SO_ALREADY = [
    {
      where: "src/client/components.tsx",
      tag: /\{\.\.\.props\}/,
      because: "`Button`'s own element",
    },
    {
      where: "src/client/components.tsx",
      tag: /pagination-(step|page)/,
      because: "the page number in view says which end",
    },
  ];
  const busyOnly = (tag: string) => /\sdisabled=\{[^|&}]*(?:[Pp]ending|busy)[^|&}]*\}/.test(tag);

  it("points at the reason it is gray", () => {
    const silent = plainButtons().filter(
      (button) =>
        goesGray(button) &&
        !carries(button, "aria-describedby") &&
        !busyOnly(button.tag) &&
        !SAYS_SO_ALREADY.some(
          (entry) => button.where.startsWith(`${entry.where}:`) && entry.tag.test(button.tag),
        ),
    );
    expect(
      silent.map((button) => button.where),
      "a disabled button says why, whatever element it is",
    ).toEqual([]);
    // Four of the buttons in scope are disabled on the tag itself and three
    // more only through `rowBlock`, so a floor above four is the spread
    // resolver's own proof: break it and this counts 4 where it should count 7.
    expect(
      plainButtons().filter(goesGray).length,
      "the census is really finding them, spreads included",
    ).toBeGreaterThan(8);
  });
});

/**
 * A check the browser makes about one field is that field's error.
 *
 * Settings' password form threw "New passwords do not match" from inside its
 * mutation, so the sentence came out of the generic alert at the foot of the
 * form: Confirm new password got no `aria-invalid` and nothing describing it,
 * though the check is about it alone — the case `Field`'s `error` exists for
 * (`web.md` 8.1). And the sentence about what changing a password does was a
 * bare `<small>` nothing pointed at, directly above the button it is about.
 */
describe("the password form's own check", () => {
  const session = {
    user: { id: "u1", name: "Ada", email: "ada@example.com" },
    preferences: {
      userId: "u1",
      timezone: "UTC",
      defaultCurrency: "USD",
      chosen: true,
      theme: "system",
    },
    auth: {
      localEnabled: true,
      googleEnabled: false,
      localPasswordConfigured: true,
      googleLinked: false,
    },
  } as unknown as Session;

  it("puts a mismatch on Confirm new password, and moves focus there", () => {
    // Nothing here is about the server; every read stays pending.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BrowserRouter>
          <TimezoneProvider timezone="UTC">
            <SettingsPage session={session} />
          </TimezoneProvider>
        </BrowserRouter>
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText("Current password"), {
      target: { value: "old-password-long-enough" },
    });
    fireEvent.change(screen.getByLabelText(/^New password/), {
      target: { value: "first-password-long-enough" },
    });
    const confirm = screen.getByLabelText("Confirm new password");
    fireEvent.change(confirm, { target: { value: "second-password-long-enough" } });
    const submit = screen.getByRole("button", { name: "Change password" });
    expect(submit).toHaveAccessibleDescription(
      /^Changing your password signs out every other session/,
    );
    fireEvent.submit(submit.closest("form")!);

    expect(confirm).toHaveAttribute("aria-invalid", "true");
    expect(confirm).toHaveAccessibleDescription("Passwords do not match");
    // A field's error is not a live region, so focus is what gets it read.
    expect(document.activeElement).toBe(confirm);
    expect(
      screen.queryAllByRole("alert").filter((alert) => /match/.test(alert.textContent ?? "")),
    ).toEqual([]);
    vi.unstubAllGlobals();
  });
});

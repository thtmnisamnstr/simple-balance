import { useId, useState } from "react";
import { csvWays } from "../shared/csv-cells.js";
import type {
  CsvDateFormat,
  CsvDecimalSeparator,
  CsvLayoutPreview,
  CsvLeftOut,
  CsvMapping,
} from "../shared/csv.js";
import type { Category } from "./api.js";
import { Button, Field, formatCount, Note, Select } from "./components.js";
import { countOf } from "./CsvAccounts.js";
import { CategoryPicker } from "./forms.js";

const dateFormatLabels: Readonly<Record<CsvDateFormat, string>> = {
  YMD: "YYYY-MM-DD",
  MDY: "MM/DD/YYYY",
  DMY: "DD/MM/YYYY",
};

const separatorLabels: Readonly<Record<CsvDecimalSeparator, string>> = {
  ".": "1,234.56",
  ",": "1.234,56",
};

export function MappingField({
  label,
  hint,
  value,
  headers,
  required,
  onChange,
}: {
  label: string;
  hint?: string;
  value?: string;
  headers: readonly string[];
  required?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field label={label} hint={hint}>
      <Select
        required={required}
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{required ? "Choose a column…" : "Not mapped"}</option>
        {headers.map((header) => (
          <option value={header} key={header}>
            {header}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** How a file's dates and amounts are written, each blank until it is said. */
export type FileWays = {
  dateFormat: CsvDateFormat | "";
  decimalSeparator: CsvDecimalSeparator | "";
};

/** What a file's own dates and amounts leave open. */
export type FileQuestions = Pick<
  CsvLayoutPreview,
  "dateFormats" | "decimalSeparators" | "dateExample" | "amountExample"
>;

/**
 * The choice a file settles for itself, or the person's where it does not.
 *
 * Worked out from both rather than kept, so an answer given about one date
 * column is not still standing once another is chosen that reads only one way.
 */
export const settledWays = (questions: FileQuestions, chosen: FileWays): FileWays => {
  const settle = <Way extends string>(ways: readonly Way[], way: Way | ""): Way | "" =>
    ways.length === 1 ? ways[0]! : way && ways.includes(way) ? way : "";
  return {
    dateFormat: settle(questions.dateFormats, chosen.dateFormat),
    decimalSeparator: settle(questions.decimalSeparators, chosen.decimalSeparator),
  };
};

const readEitherWay = (example: string | null) =>
  example === null
    ? "The file does not say which. A row this does not fit waits for you in Staged."
    : `"${example}" can be read more than one way, and the file does not say which.`;

/** The two questions, each asked only where the file can be read either way. */
export function FileWayFields({
  questions,
  ways,
  onChange,
}: {
  questions: FileQuestions;
  ways: FileWays;
  onChange: (ways: FileWays) => void;
}) {
  const { dateFormats, decimalSeparators, dateExample, amountExample } = questions;
  if (dateFormats.length < 2 && decimalSeparators.length < 2) return null;
  return (
    <div className="two-columns">
      {dateFormats.length > 1 ? (
        <Field label="Date format" hint={readEitherWay(dateExample)}>
          <Select
            required
            value={ways.dateFormat}
            onChange={(event) =>
              onChange({ ...ways, dateFormat: event.target.value as CsvDateFormat })
            }
          >
            <option value="" disabled>
              Choose a format
            </option>
            {dateFormats.map((format) => (
              <option key={format} value={format}>
                {dateFormatLabels[format]}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {decimalSeparators.length > 1 ? (
        <Field label="Decimal separator" hint={readEitherWay(amountExample)}>
          <Select
            required
            value={ways.decimalSeparator}
            onChange={(event) =>
              onChange({ ...ways, decimalSeparator: event.target.value as CsvDecimalSeparator })
            }
          >
            <option value="" disabled>
              Choose a separator
            </option>
            {decimalSeparators.map((separator) => (
              <option key={separator} value={separator}>
                {separatorLabels[separator]}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
    </div>
  );
}

type Mapping = Partial<CsvMapping>;

/** The most lines above the headings that are drawn. */
const LINES_SHOWN = 6;

/** What a bank put before its headings, so nobody wonders whether it was read. */
export function LinesAbove({ lines }: { lines: readonly string[] }) {
  const heading = useId();
  if (!lines.length) return null;
  const said = lines.filter((line) => line.trim());
  return (
    <div className="lines-above">
      <p id={heading}>
        The headings are on line {formatCount(lines.length + 1)}. What is above them is not imported
        {said.length ? ":" : "."}
      </p>
      {said.length ? (
        <pre tabIndex={0} role="region" aria-labelledby={heading}>
          {said.slice(0, LINES_SHOWN).join("\n")}
          {said.length > LINES_SHOWN ? "\n…" : ""}
        </pre>
      ) : null}
    </div>
  );
}

const isMoved = ({ statusMoved = [] }: Mapping, value: string) =>
  statusMoved.some((each) => each.toLowerCase() === value.toLowerCase());

/** The columns a file has only sometimes, kept out of the way until asked for. */
const LESS_USUAL = ["direction", "currency", "status", "fee"] as const;

/** Which of a file's columns is which, and what is in the ones that need saying. */
export function CsvColumns({
  headers,
  layout,
  questions,
  mapping,
  onChange,
  ways,
  onWays,
  categories,
}: {
  headers: readonly string[];
  /** What the file's columns hold, or null from a server that cannot say. */
  layout: CsvLayoutPreview | null;
  questions: FileQuestions;
  mapping: Mapping;
  onChange: (mapping: Mapping) => void;
  ways: FileWays;
  onWays: (ways: FileWays) => void;
  categories: Category[];
}) {
  const feeColumn = layout?.feeColumn ?? null;
  const usesMore = LESS_USUAL.some((field) => mapping[field]) || feeColumn !== null;
  // Opened when the file starts to use one, and closed only by somebody: closing
  // it as the last of them is set to Not mapped took the control being used
  // away with it.
  const [showsMore, setShowsMore] = useState(usesMore);
  const [usedMore, setUsedMore] = useState(usesMore);
  if (usesMore !== usedMore) {
    setUsedMore(usesMore);
    if (usesMore) setShowsMore(true);
  }
  const moreId = useId();
  const column = (field: Exclude<keyof CsvMapping, "statusMoved" | "positiveAmount">) => ({
    headers,
    value: mapping[field],
    onChange: (value: string) => onChange({ ...mapping, [field]: value || undefined }),
  });
  const statusValues = layout?.statusValues ?? [];
  const feeCategory = mapping.feeCategory ?? "";

  return (
    <>
      <div className="two-columns">
        <MappingField label="Date" required {...column("date")} />
        <MappingField label="Payee" required {...column("payee")} />
      </div>
      <FileWayFields questions={questions} ways={ways} onChange={onWays} />
      <div className="three-columns">
        <MappingField label="Signed amount" {...column("amount")} />
        <MappingField label="Debit" {...column("debit")} />
        <MappingField label="Credit" {...column("credit")} />
      </div>
      {layout && mapping.amount && !mapping.direction ? (
        <Field
          label="An amount without a minus is"
          hint={
            layout.neverNegative
              ? "No amount in this file has a minus, so the file does not say which way the money went."
              : "Some cards write what you spent without a minus, and a payment with one."
          }
        >
          <Select
            required
            value={mapping.positiveAmount ?? (layout.neverNegative ? "" : "in")}
            onChange={(event) =>
              onChange({
                ...mapping,
                positiveAmount: csvWays.find((way) => way === event.target.value),
              })
            }
          >
            {layout.neverNegative ? (
              <option value="" disabled>
                Choose one
              </option>
            ) : null}
            <option value="in">Money in</option>
            <option value="out">Money out</option>
          </Select>
        </Field>
      ) : null}
      <div className="two-columns">
        <MappingField label="Category" {...column("category")} />
        <MappingField
          label="Tags"
          hint="Several in one cell are read with a comma, a semicolon or a bar between them."
          {...column("tags")}
        />
      </div>
      {/* Guessed from four headings and sent, and until 0.2.1 never shown: a
          reference column under any other heading could not be chosen, and a
          wrong guess could not be undone, which an agent's mapping could do
          both of. */}
      <div className="two-columns">
        <MappingField label="Description" {...column("description")} />
        <MappingField label="Notes" {...column("notes")} />
      </div>
      <MappingField
        label="Bank reference"
        hint="The column your bank identifies each transaction by, which stops the same statement being imported twice. Leave it Not mapped if that column repeats from row to row."
        {...column("externalId")}
      />
      {layout ? (
        <>
          <div>
            <Button
              type="button"
              variant="ghost"
              aria-expanded={showsMore}
              aria-controls={moreId}
              onClick={() => setShowsMore(!showsMore)}
            >
              {showsMore ? "Hide less usual columns" : "Show less usual columns"}
            </Button>
          </div>
          {showsMore ? (
            <div id={moreId} className="form-grid">
              <div className="two-columns">
                <MappingField
                  label="Direction"
                  hint="A column that says debit or credit, or in or out, for amounts with no minus."
                  {...column("direction")}
                />
                <MappingField
                  label="Currency"
                  hint="A row in another currency than its account waits for you in Staged."
                  {...column("currency")}
                />
              </div>
              <MappingField
                label="Status"
                hint="A column that says whether the money has moved, such as Pending or Completed."
                headers={headers}
                value={mapping.status}
                onChange={(status) =>
                  onChange({ ...mapping, status: status || undefined, statusMoved: undefined })
                }
              />
              {mapping.status && statusValues.length ? (
                <fieldset className="form-fieldset">
                  <legend>Bring in the rows marked</legend>
                  {statusValues.map(({ value, rowCount }) => (
                    <label className="check-label" key={value}>
                      <input
                        type="checkbox"
                        checked={isMoved(mapping, value)}
                        onChange={(event) =>
                          onChange({
                            ...mapping,
                            statusMoved: event.target.checked
                              ? [...(mapping.statusMoved ?? []), value]
                              : (mapping.statusMoved ?? []).filter(
                                  (each) => each.toLowerCase() !== value.toLowerCase(),
                                ),
                          })
                        }
                      />
                      {value || "No status"} ({countOf(rowCount, "row", "rows")})
                    </label>
                  ))}
                </fieldset>
              ) : null}
              <div className="two-columns">
                <MappingField
                  label="Fee"
                  hint={
                    feeColumn !== null && !mapping.fee
                      ? `"${feeColumn}" has fees in it. Choose it only if the amounts do not include them already.`
                      : "Fees the amounts do not include already. Each becomes an entry of its own."
                  }
                  {...column("fee")}
                />
                {mapping.fee ? (
                  <Field label="Category for the fees">
                    <CategoryPicker
                      categories={categories}
                      categoryId=""
                      categoryName={feeCategory}
                      onChange={(_, name) =>
                        onChange({ ...mapping, feeCategory: name.trimStart() || undefined })
                      }
                    />
                  </Field>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      {/* An instruction, not an error: nothing has been submitted, so it is a
          note beside the mapping rather than a red `alert` that interrupted a
          screen reader the moment a file was chosen (`web.md` 8.2, 12.4). The
          buttons that cannot run yet already carry it as their reason. */}
      {mapping.amount || mapping.debit || mapping.credit ? null : (
        <Note>Map a signed amount column or one or both debit/credit columns.</Note>
      )}
    </>
  );
}

/** The first thing the columns still need, or undefined when they need nothing. */
export function columnsWaitFor(
  mapping: Mapping,
  layout: CsvLayoutPreview | null,
): string | undefined {
  if (!mapping.date) return "Map the date column.";
  if (!mapping.payee) return "Map the payee column.";
  if (!mapping.amount && !mapping.debit && !mapping.credit) {
    return "Map a signed amount column or one or both debit/credit columns.";
  }
  if (layout?.neverNegative && mapping.amount && !mapping.direction && !mapping.positiveAmount) {
    return "Say whether the amounts are money in or money out.";
  }
  if (mapping.status && !layout?.statusValues.some(({ value }) => isMoved(mapping, value))) {
    return "Choose which rows to bring in by their status.";
  }
  if (mapping.fee && !mapping.feeCategory?.trim()) return "Choose a category for the fees.";
  return undefined;
}

/** The rows of a CSV that stay out, a sentence for each reason. */
export function csvLeftOutSentences(leftOut: CsvLeftOut | undefined) {
  const { notMoved = 0, openingBalances = 0, notEntries = 0 } = leftOut ?? {};
  return [
    notMoved
      ? `${countOf(notMoved, "row was", "rows were")} left out by ${notMoved === 1 ? "its" : "their"} status.`
      : null,
    openingBalances
      ? `${countOf(openingBalances, "opening balance was", "opening balances were")} left out, for being zero or what the account here already opens with.`
      : null,
    notEntries
      ? `${countOf(notEntries, "row was", "rows were")} left out for having neither a date nor an amount.`
      : null,
  ].filter((sentence) => sentence !== null);
}

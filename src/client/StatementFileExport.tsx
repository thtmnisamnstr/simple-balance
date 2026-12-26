import { useMutation } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useId, useState } from "react";
import { csvDateFormats, type CsvDateFormat } from "../shared/csv.js";
import {
  MAX_LEDGER_FILE_ACCOUNT_CHOICES,
  type LedgerFileAccountScope,
} from "../shared/ledger-file.js";
import {
  statementExportSelectionSchema,
  statementFormatInfo,
  statementFormats,
  type StatementExportSelection,
  type StatementFormat,
} from "../shared/statement-file.js";
import { AccountChoices, refusedSelection, useAccountChoices } from "./AccountChoices.js";
import { download, queryString } from "./api.js";
import { Button, ErrorSummary, Field, Form, Input, Select } from "./components.js";

/** Who each is for and what it leaves out, which is what somebody picks one by. */
const FORMAT_CHOICES: Readonly<Record<StatementFormat, string>> = {
  qif: "Most desktop finance programs. The only one of the four with categories and splits, and the only one without currencies.",
  ofx: "Programs that open a bank's download. No categories or splits.",
  qfx: "Quicken's own OFX. Quicken opens it only with the ID of a bank it knows; without one, choose QIF.",
  camt053: "Accounting programs, mostly in Europe. No categories or splits.",
};

const DATE_ORDERS: Readonly<Record<CsvDateFormat, string>> = {
  MDY: "Month, day, year (12/31/2026)",
  DMY: "Day, month, year (31/12/2026)",
  YMD: "Year, month, day (2026-12-31)",
};

const ACCOUNT_CHOICES: readonly { scope: LedgerFileAccountScope; label: string }[] = [
  { scope: "all", label: "All accounts" },
  { scope: "chosen", label: "Some accounts" },
];

/** The accounts of this ledger as the statements another program imports. */
export function StatementFileExport() {
  const formatGroup = useId();
  const scopeGroup = useId();
  const rangeGroup = useId();
  const [format, setFormat] = useState<StatementFormat>("qif");
  const [dateFormat, setDateFormat] = useState<CsvDateFormat>("MDY");
  const [quickenBankId, setQuickenBankId] = useState("");
  const [scope, setScope] = useState<LedgerFileAccountScope>("all");
  const [ranged, setRanged] = useState(false);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const choices = useAccountChoices(scope === "chosen");

  const exportFile = useMutation({
    mutationFn: async (asked: StatementExportSelection) => {
      const checked = statementExportSelectionSchema.safeParse(asked);
      if (!checked.success) throw refusedSelection(checked.error.issues, "All accounts");
      const sent = checked.data;
      // `export_statement_file` answers with `statementFile`, `rowCount` and
      // `fileName`. The route sends the first as the download and the last as
      // its name, and the count is for an agent, since a person has the file.
      await download(
        `/api/v1/statement-file?${queryString({
          format: sent.format,
          accountIds: sent.accountIds?.join(","),
          start: sent.start,
          end: sent.end,
          dateFormat: sent.dateFormat,
          quickenBankId: sent.quickenBankId,
        })}`,
        `simple-balance.${statementFormatInfo[sent.format].extension}`,
      );
    },
  });
  const change = (apply: () => void) => () => {
    exportFile.reset();
    apply();
  };

  const none = scope === "chosen" && choices.accountIds.length === 0;
  return (
    <Form
      className="panel ledger-export"
      error={exportFile.error}
      onSubmit={(event) => {
        event.preventDefault();
        exportFile.mutate({
          format,
          ...(format === "qif" ? { dateFormat } : {}),
          ...(format === "qfx" && quickenBankId ? { quickenBankId } : {}),
          ...(scope === "chosen" ? { accountIds: choices.accountIds } : {}),
          ...(ranged ? { start, end } : {}),
        });
      }}
    >
      <ErrorSummary error={exportFile.error} />
      <fieldset className="commit-choice">
        <legend>File format</legend>
        {statementFormats.map((choice) => (
          <label key={choice}>
            <input
              type="radio"
              name={formatGroup}
              checked={format === choice}
              onChange={change(() => setFormat(choice))}
            />
            <span>
              <strong>{statementFormatInfo[choice].label}</strong>
              <small>{FORMAT_CHOICES[choice]}</small>
            </span>
          </label>
        ))}
      </fieldset>
      {format === "qif" ? (
        <Field
          label="Dates in the file"
          hint="The program you open it in may ask. Some read one account from a file, so export accounts one at a time for those."
          name="dateFormat"
        >
          <Select
            value={dateFormat}
            onChange={(event) => setDateFormat(event.target.value as CsvDateFormat)}
          >
            {csvDateFormats.map((order) => (
              <option key={order} value={order}>
                {DATE_ORDERS[order]}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      {format === "qfx" ? (
        <Field
          label="Quicken bank ID"
          hint="The number after INTU.BID in a QFX file your own bank gave you. Left blank, Quicken may not open the file."
          name="quickenBankId"
        >
          <Input
            inputMode="numeric"
            value={quickenBankId}
            onChange={(event) => setQuickenBankId(event.target.value)}
          />
        </Field>
      ) : null}
      <div className="field">
        <span className="field-label" id={`${scopeGroup}-question`}>
          Which accounts
        </span>
        <div className="radio-row" role="radiogroup" aria-labelledby={`${scopeGroup}-question`}>
          {ACCOUNT_CHOICES.map((choice) => (
            <label className="check-label" key={choice.scope}>
              <input
                type="radio"
                name={scopeGroup}
                checked={scope === choice.scope}
                onChange={change(() => setScope(choice.scope))}
              />
              {choice.label}
            </label>
          ))}
        </div>
      </div>
      {scope === "chosen" ? (
        <AccountChoices
          choices={choices}
          hint={`Up to ${MAX_LEDGER_FILE_ACCOUNT_CHOICES} accounts in one file. Archived accounts are listed too.`}
        />
      ) : null}
      <div className="field">
        <span className="field-label" id={`${rangeGroup}-question`}>
          Transactions from
        </span>
        <div className="radio-row" role="radiogroup" aria-labelledby={`${rangeGroup}-question`}>
          <label className="check-label">
            <input
              type="radio"
              name={rangeGroup}
              checked={!ranged}
              onChange={change(() => setRanged(false))}
            />
            All time
          </label>
          <label className="check-label">
            <input
              type="radio"
              name={rangeGroup}
              checked={ranged}
              onChange={change(() => setRanged(true))}
            />
            Date range
          </label>
        </div>
      </div>
      {ranged ? (
        <div className="two-columns ledger-export-range">
          <Field
            label="Start date"
            name="start"
            hint="Each account opens with what it held the day before."
          >
            <Input
              type="date"
              required
              value={start}
              onChange={(event) => setStart(event.target.value)}
            />
          </Field>
          <Field label="End date" name="end">
            <Input
              type="date"
              required
              value={end}
              onChange={(event) => setEnd(event.target.value)}
            />
          </Field>
        </div>
      ) : null}
      <div className="form-actions">
        <Button
          type="submit"
          loading={exportFile.isPending}
          disabled={none}
          disabledReason={choices.disabledReason}
        >
          <Download size={16} /> Export file
        </Button>
      </div>
    </Form>
  );
}

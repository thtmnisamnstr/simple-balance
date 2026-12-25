import type { CsvAccountDecision, CsvFileAccount } from "../shared/csv.js";
import {
  accountTypeLabels,
  userAccountTypes,
  type StagedDraft,
  type UserAccountType,
} from "../shared/domain.js";
import { cleanHumanName } from "../shared/names.js";
import type { StatementFileAccount } from "../shared/statement-file.js";
import type { Account } from "./api.js";
import { Field, formatCount, Input, Select } from "./components.js";
import { formatMoney } from "./money.js";
import { currencyOptionLabel, currencyOptions } from "./select-options.js";

export type CsvAccountAnswer = {
  /** An account's id, or one of the two other answers. */
  goes: string;
  name: string;
  type: UserAccountType | "";
  currency: string;
};

/**
 * By the name in the file. A map, because a file may name an account
 * `constructor`, and an object would answer for it.
 */
export type CsvAccountAnswers = ReadonlyMap<string, CsvAccountAnswer>;

const CREATE = "create";
const LEAVE = "leave_staged";
export const DECIDE_IN_STAGED = "Decide in Staged";

export const countOf = (count: number, one: string, many: string) =>
  `${formatCount(count)} ${count === 1 ? one : many}`;

/** The accounts here a name may go to: any, unless the file says its currency. */
const mayGoTo = ({ currencies }: CsvFileAccount, open: readonly Account[]) =>
  open.filter(({ currency }) => !currencies.length || currencies.includes(currency));

/**
 * An answer as it stands for the file read this way.
 *
 * Another column can put the same name in another currency, and an account
 * chosen before that is no longer one of the choices. Left as it was, the page
 * would show one account and send the other.
 */
function standing(
  file: CsvFileAccount,
  answer: CsvAccountAnswer | undefined,
  open: readonly Account[],
): CsvAccountAnswer | undefined {
  if (!answer) return undefined;
  const { currencies } = file;
  const currency =
    currencies.length && !currencies.includes(answer.currency) ? currencies[0]! : answer.currency;
  const goes =
    [CREATE, LEAVE].includes(answer.goes) ||
    mayGoTo(file, open).some(({ id }) => id === answer.goes)
      ? answer.goes
      : "";
  return { ...answer, goes, currency };
}

/** The answer as the stage takes it, or what is still missing from it. */
function decisionOf(
  file: CsvFileAccount,
  answer: CsvAccountAnswer | undefined,
): CsvAccountDecision | string {
  const key = file.inputName;
  if (!answer?.goes) return `Choose where "${key}" goes.`;
  if (answer.goes === LEAVE) return { key, action: "leave_staged" };
  if (answer.goes !== CREATE) return { key, action: "match", id: answer.goes };
  if (!answer.name.trim()) return `Name the new account for "${key}".`;
  if (!answer.type) return `Choose a type for the new account "${key}".`;
  return {
    key,
    action: "create",
    name: answer.name,
    type: answer.type,
    currency: answer.currency,
  };
}

/**
 * The decisions to send, and what the first unfinished one still needs. A name
 * that matched and was left alone sends nothing: the server matches it again.
 */
export function csvAccountDecisions(
  accounts: readonly CsvFileAccount[],
  answers: CsvAccountAnswers,
  open: readonly Account[],
): { decisions: CsvAccountDecision[]; waiting: string | null } {
  const decisions: CsvAccountDecision[] = [];
  let waiting: string | null = null;
  for (const file of accounts) {
    const answer = standing(file, answers.get(file.inputName), open);
    if (!answer && file.resolution === "existing") continue;
    const decision = decisionOf(file, answer);
    if (typeof decision === "string") waiting ??= decision;
    else decisions.push(decision);
  }
  return { decisions, waiting };
}

/**
 * The accounts a dry run would open, for a table that looks accounts up by id.
 * A dry run names one where its id would be, since it has none until the stage.
 */
export const openedAccounts = (decisions: readonly CsvAccountDecision[]) =>
  decisions.flatMap((decision) => {
    if (decision.action !== "create") return [];
    const name = cleanHumanName(decision.name ?? decision.key);
    return [{ id: name, name, currency: decision.currency ?? "" }];
  });

export function withOpenedAccounts(draft: StagedDraft): StagedDraft {
  const { fromAccountName, toAccountName } = draft as Record<string, unknown>;
  return {
    ...draft,
    ...(fromAccountName ? { fromAccountId: fromAccountName } : {}),
    ...(toAccountName ? { toAccountId: toAccountName } : {}),
  } as StagedDraft;
}

/**
 * Every account the file names, and what its rows land in.
 *
 * One list rather than a question for each name that matched nothing: a match
 * is by name alone, and somebody whose two banks both have a "Checking" is the
 * only one who can see that it is the wrong one.
 */
export function CsvAccounts({
  accounts,
  open,
  defaultCurrency,
  answers,
  onAnswer,
}: {
  accounts: readonly (CsvFileAccount & Partial<Pick<StatementFileAccount, "openingBalance">>)[];
  /** The accounts here that take new rows. */
  open: readonly Account[];
  defaultCurrency: string;
  answers: CsvAccountAnswers;
  onAnswer: (inputName: string, answer: CsvAccountAnswer) => void;
}) {
  return (
    <Field
      as="group"
      label="Accounts in the file"
      hint="A name is matched to the account here of the same name, or to the one its rows went to last time. Check each one, since two banks can use the same name."
    >
      <div className="ledger-import-decisions">
        {accounts.map((file) => {
          const { inputName, currencies, openingBalance } = file;
          const answer = standing(file, answers.get(inputName), open) ?? {
            goes: file.accountId ?? "",
            name: inputName,
            type: "" as const,
            currency: currencies[0] ?? defaultCurrency,
          };
          const change = (part: Partial<CsvAccountAnswer>) =>
            onAnswer(inputName, { ...answer, ...part });
          const rows = countOf(file.rowCount, "row", "rows");
          const hint = [
            currencies.length ? `${rows} in ${currencies.join(" and ")}.` : `${rows}.`,
            file.message,
            openingBalance && answer.goes === CREATE
              ? `The new account opens with ${formatMoney(openingBalance.amount, answer.currency)}, as the file says.`
              : null,
          ]
            .filter(Boolean)
            .join(" ");
          return (
            <div className="ledger-import-decision" key={inputName}>
              <Field label={`"${inputName}" goes to`} hint={hint}>
                <Select
                  required
                  value={answer.goes}
                  onChange={(event) => change({ goes: event.target.value })}
                >
                  <option value="" disabled>
                    Choose an account
                  </option>
                  {mayGoTo(file, open).map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name} ({account.currency})
                    </option>
                  ))}
                  <option value={CREATE}>Create a new account</option>
                  <option value={LEAVE}>{DECIDE_IN_STAGED}</option>
                </Select>
              </Field>
              {answer.goes === CREATE ? (
                <div
                  className="three-columns"
                  role="group"
                  aria-label={`New account for "${inputName}"`}
                >
                  <Field label="Account name">
                    <Input
                      required
                      value={answer.name}
                      onChange={(event) => change({ name: event.target.value })}
                    />
                  </Field>
                  <Field label="Account type">
                    <Select
                      required
                      value={answer.type}
                      onChange={(event) => change({ type: event.target.value as UserAccountType })}
                    >
                      <option value="" disabled>
                        Choose a type
                      </option>
                      {userAccountTypes.map((type) => (
                        <option key={type} value={type}>
                          {accountTypeLabels[type]}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  <Field label="Currency">
                    <Select
                      required
                      value={answer.currency}
                      onChange={(event) => change({ currency: event.target.value })}
                    >
                      {(currencies.length ? currencies : currencyOptions(answer.currency)).map(
                        (currency) => (
                          <option key={currency} value={currency}>
                            {currencyOptionLabel(currency)}
                          </option>
                        ),
                      )}
                    </Select>
                  </Field>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Field>
  );
}

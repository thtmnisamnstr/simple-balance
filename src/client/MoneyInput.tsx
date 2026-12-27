import { useEffect, useId, useRef, useState, type InputHTMLAttributes } from "react";
import { readTypedAmount, type TypedAmount } from "../shared/amounts.js";
import { Input, useFieldDescribedBy } from "./components.js";
import { isNegativeMoney, ownDecimalSeparator } from "./money.js";

/** What the ledger holds: `decimalStringSchema`'s digits, sign aside. */
const STORABLE = /^-?(?:0|[1-9]\d{0,25})(?:\.\d{1,18})?$/;

/** A reading in the reader's own mark, with cents where it has none. */
const written = (amount: string) => {
  const [whole, fraction = "00"] = amount.split(".");
  return `${whole}${ownDecimalSeparator()}${fraction}`;
};

/**
 * An amount of money, typed however the person typing it writes one.
 *
 * What is on screen is what they typed, and what the form is handed is the plain
 * decimal string everything else here uses, so "8,40" stays "8,40" to look at
 * while the split under it adds up. Both come from `readTypedAmount`, which the
 * server reads the same field with.
 *
 * "1,234" is a thousand and some or one and a bit, and nothing in the text says
 * which. The field asks once it is left, or when the form is sent, and not on
 * the way past: "1,234.56" goes through "1,234" while it is being typed. Until it
 * is answered the form is handed the text, which no total here will add up and
 * the server refuses, and the browser will not send the form.
 *
 * Only what is typed is judged. An amount the form opened with came from the
 * ledger, and 1.234 of something there is one and a bit whatever mark the person
 * looking at it writes.
 */
export function MoneyInput({
  value,
  onChange,
  signed = false,
  onBlur,
  "aria-describedby": describedBy,
  ...props
}: Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type" | "inputMode" | "pattern"
> & {
  value: string;
  onChange: (amount: string) => void;
  /** An opening balance may be below zero; nothing else that is typed may. */
  signed?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<{ text: string; sent: string; read: TypedAmount } | null>(
    null,
  );
  const [asking, setAsking] = useState(false);
  // A value that is not the one this field last handed up was put there by the
  // form — a template, a reset, the rest of a split — and replaces the typing.
  const current = typed?.sent === value ? typed : null;
  const read = current?.read;
  const problem =
    read === undefined || !current?.text.trim()
      ? ""
      : read.kind === "ambiguous"
        ? `“${current.text.trim()}” can be read two ways.`
        : read.kind === "unreadable"
          ? `“${current.text.trim()}” is not an amount. Write it like ${written("1234.56")}.`
          : isNegativeMoney(read.amount) && !signed
            ? "Leave out the minus sign."
            : "";
  useEffect(() => {
    input.current?.setCustomValidity(problem);
  }, [problem]);
  const noteId = useId();
  const showing = asking && problem !== "";
  const describes = useFieldDescribedBy(
    [describedBy, showing ? noteId : undefined].filter(Boolean).join(" ") || undefined,
  );

  const settle = (text: string, reading: TypedAmount) => {
    const plain =
      reading.kind === "amount" && STORABLE.test(reading.amount) ? reading.amount : null;
    // Handed up with a comma, which nothing takes for a plain amount. Where the
    // comma is somebody's own mark the text is "1.234", and that is one.
    const sent = plain ?? (reading.kind === "ambiguous" ? text.trim().replace(".", ",") : text);
    setTyped({
      text,
      sent,
      read: plain === null && reading.kind === "amount" ? UNREADABLE : reading,
    });
    setAsking(false);
    onChange(sent);
  };

  return (
    <div className="money-input">
      <Input
        {...props}
        ref={input}
        inputMode="decimal"
        value={current ? current.text : value}
        aria-describedby={describes}
        {...(showing ? { "aria-invalid": true } : {})}
        onChange={(event) =>
          settle(event.target.value, readTypedAmount(event.target.value, ownDecimalSeparator()))
        }
        onInvalid={() => setAsking(true)}
        onBlur={(event) => {
          afterPress(() => setAsking(true));
          onBlur?.(event);
        }}
      />
      {showing ? (
        <small id={noteId}>
          {problem}
          {read?.kind === "ambiguous"
            ? read.readings.map((amount) => (
                <button
                  key={amount}
                  type="button"
                  className="link-button"
                  onClick={() => {
                    settle(written(amount), { kind: "amount", amount });
                    input.current?.focus();
                  }}
                >
                  {`Use ${written(amount)}`}
                </button>
              ))
            : null}
        </small>
      ) : null}
    </div>
  );
}

const UNREADABLE: TypedAmount = { kind: "unreadable" };

/**
 * Now, or once whatever is being pressed has been let go.
 *
 * The question takes a line of its own, and a field is mostly left by pressing
 * something else. Asked in the middle of the press it moved that something, the
 * release landed elsewhere, and the browser made no click of the two: the first
 * press of Save, Edit or another row's cell did nothing.
 */
function afterPress(ask: () => void) {
  if (!document.querySelector(":active")) {
    ask();
    return;
  }
  const once = new AbortController();
  const released = () => {
    once.abort();
    // The click follows the release, and the question follows the click.
    setTimeout(ask);
  };
  for (const end of ["pointerup", "pointercancel", "dragend"])
    window.addEventListener(end, released, { signal: once.signal });
}

import { currentTimezoneName, knownTimezones } from "../shared/timezones.js";

const fallbackCurrencies = [
  "AUD",
  "CAD",
  "CHF",
  "CNY",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "INR",
  "JPY",
  "KRW",
  "MXN",
  "NOK",
  "NZD",
  "SEK",
  "SGD",
  "USD",
] as const;

/**
 * Currencies in use now that the list Chrome ships leaves out, with the names
 * it has none for. Sierra Leone and Zimbabwe were offered only the currency
 * each has replaced, and an agent could open an account in the new one.
 */
const recentCurrencyNames: Readonly<Record<string, string>> = {
  SLE: "Sierra Leonean Leone",
  VED: "Digital Bolívar",
  XCG: "Caribbean Guilder",
  ZWG: "Zimbabwe Gold",
};

const popularCryptocurrencies = [
  "BTC",
  "ETH",
  "SOL",
  "USDC",
  "USDT",
  "XRP",
  "ADA",
  "DOGE",
  "LTC",
  "AVAX",
  "DOT",
  "LINK",
  "XLM",
  "BCH",
] as const;

const cryptocurrencyNames: Record<(typeof popularCryptocurrencies)[number], string> = {
  BTC: "Bitcoin",
  ETH: "Ether",
  SOL: "Solana",
  USDC: "USD Coin",
  USDT: "Tether",
  XRP: "XRP",
  ADA: "Cardano",
  DOGE: "Dogecoin",
  LTC: "Litecoin",
  AVAX: "Avalanche",
  DOT: "Polkadot",
  LINK: "Chainlink",
  XLM: "Stellar",
  BCH: "Bitcoin Cash",
};

function supportedCurrencies(): readonly string[] {
  try {
    return Intl.supportedValuesOf("currency");
  } catch {
    return fallbackCurrencies;
  }
}

export function currencyOptions(selected: string) {
  return [
    ...new Set([
      ...supportedCurrencies(),
      ...Object.keys(recentCurrencyNames),
      ...popularCryptocurrencies,
      selected.toUpperCase(),
    ]),
  ].sort((left, right) => left.localeCompare(right));
}

/**
 * One option for each zone, under the name it has now.
 *
 * The one somebody has keeps the value it was stored under, whatever that is
 * called today, so the select shows it as chosen and saving the form does not
 * count as changing it.
 */
export function timezoneOptions(selected: string) {
  const options = new Map(
    knownTimezones().map((timezone) => {
      const current = currentTimezoneName(timezone);
      return [current, current] as const;
    }),
  );
  options.set(currentTimezoneName(selected), selected);
  return [...options]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => value);
}

// Built once. Making one is most of what a label costs, and a list of them made
// one for each of its four hundred options at every render of its form.
let currencyNames: Intl.DisplayNames | undefined;

export function currencyOptionLabel(code: string) {
  const cryptoName = cryptocurrencyNames[code as keyof typeof cryptocurrencyNames];
  if (cryptoName) return `${cryptoName} (${code})`;
  try {
    currencyNames ??= new Intl.DisplayNames(undefined, { type: "currency" });
    const name = currencyNames.of(code);
    // A currency it has no name for comes back as its own code.
    const known = name && name !== code ? name : recentCurrencyNames[code];
    return known ? `${known} (${code})` : code;
  } catch {
    return code;
  }
}

function timezoneOffset(timezone: string) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "shortOffset" })
      .formatToParts(new Date())
      .find((part) => part.type === "timeZoneName")?.value;
  } catch {
    return undefined;
  }
}

function utcOffset(value: string | undefined) {
  if (!value || value === "UTC" || value === "GMT") return "UTC+00:00";
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(value);
  if (!match) return value.replace("GMT", "UTC");
  return `UTC${match[1]}${match[2]!.padStart(2, "0")}:${match[3] ?? "00"}`;
}

// Kept for the hour they were made in, because that is when a zone's clocks can
// change and its offset with them.
let timezoneLabels = { hour: "", byZone: new Map<string, string>() };

export function timezoneOptionLabel(timezone: string) {
  const hour = new Date().toISOString().slice(0, 13);
  if (timezoneLabels.hour !== hour) timezoneLabels = { hour, byZone: new Map() };
  const made = timezoneLabels.byZone.get(timezone);
  if (made) return made;
  const place = currentTimezoneName(timezone).replaceAll("_", " ").replaceAll("/", " / ");
  const label = `${place} (${utcOffset(timezoneOffset(timezone))})`;
  timezoneLabels.byZone.set(timezone, label);
  return label;
}

export const categoryKindLabels = {
  income: "Income",
  expense: "Expense",
  both: "Income or expense",
} as const;

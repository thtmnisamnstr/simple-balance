/**
 * Timezone names: one spelling of each, and the current name where `Intl` lists an old one.
 *
 * V8 lists and resolves to the names CLDR froze years ago — Asia/Calcutta,
 * Europe/Kiev — while accepting the ones the IANA database uses now. The two
 * mean the same clock, so nothing here changes a date.
 */

/** The names `Intl.supportedValuesOf` gives in Chrome and Node that IANA has since replaced. */
const renamed: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** The zone `Intl` answers with, or null for a name it does not know. */
function resolved(timezone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * What a zone is called now. The name it was given, wherever this `Intl` does
 * not know the new one: a browser offering a name it cannot use would throw on
 * the next date it drew.
 */
export function currentTimezoneName(timezone: string): string {
  const current = renamed[timezone];
  return current !== undefined && resolved(current) !== null ? current : timezone;
}

/** The zones there are to choose from, UTC among them, which `Intl` leaves out in Chrome. */
export function knownTimezones(): string[] {
  let supported: string[] = [];
  try {
    supported = Intl.supportedValuesOf("timeZone");
  } catch {
    // An older browser has no list. UTC and whatever is stored still work.
  }
  return ["UTC", ...supported.filter((timezone) => timezone !== "UTC")];
}

/**
 * A timezone in its own spelling.
 *
 * Not `resolvedOptions().timeZone` for all of them, which was the obvious way
 * and answers Asia/Kolkata with Asia/Calcutta: somebody who asked for a name
 * would read back one they did not ask for, and an older one. So a name is
 * matched to the one it spells whatever its case, and only what is in no list
 * is asked of `Intl` — and then only where it is all in lower case, which no
 * zone's name is. `US/Pacific` is a name and stays; `us/pacific` is not.
 */
export function canonicalTimezone(timezone: string): string {
  const wanted = timezone.toLowerCase();
  const known = [...knownTimezones(), ...Object.values(renamed)];
  const spelled = known.find((name) => name.toLowerCase() === wanted);
  if (spelled !== undefined) return spelled;
  return timezone === wanted ? (resolved(timezone) ?? timezone) : timezone;
}

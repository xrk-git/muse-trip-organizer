// The app's language and the traveller's home settings, as the server code
// sees them while an action runs.
//
// Every user-facing string is written with both of its wordings side by
// side — tr("English", "中文") — and resolved when it is used, never when
// the module loads: actions call loadSettings() (settings.ts) first, which
// sets the values here. They are the same for the whole app (one database,
// one owner), so module state is enough.

export const LANGS = ["en", "zh"] as const;
export type Lang = (typeof LANGS)[number];
export const TEMP_UNITS = ["C", "F"] as const;
export type TempUnit = (typeof TEMP_UNITS)[number];

export type Locale = { lang: Lang; homeZone: string; tempUnit: TempUnit };

/** Before the owner's settings are known: English, UTC, Celsius. */
export const DEFAULT_LOCALE: Locale = { lang: "en", homeZone: "UTC", tempUnit: "C" };

let current: Locale = DEFAULT_LOCALE;

export function setLocale(next: Partial<Locale>): void {
  current = { ...current, ...next };
}

export function locale(): Locale {
  return current;
}

/** The wording for the app's language. */
export function tr(en: string, zh: string): string {
  return current.lang === "zh" ? zh : en;
}

/** `fn`'s result in every language: for recognising text that was stored
 *  while the app was set to another one. `fn` must be synchronous. */
export function inEveryLang<T>(fn: () => T): T[] {
  const before = current;
  try {
    return LANGS.map((lang) => {
      current = { ...before, lang };
      return fn();
    });
  } finally {
    current = before;
  }
}

/** "" for one, "s" otherwise: `${n} night${plural(n)}`. */
export function plural(n: number, one = "", many = "s"): string {
  return n === 1 ? one : many;
}

/** A temperature stored in °C, as a number in the unit the owner reads. */
export function tempValue(celsius: number): number {
  return Math.round(current.tempUnit === "F" ? (celsius * 9) / 5 + 32 : celsius);
}

/** "72°F" / "22°C" */
export function temp(celsius: number): string {
  return `${tempValue(celsius)}°${current.tempUnit}`;
}

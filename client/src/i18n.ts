// The app's language and temperature unit, on the client.
//
// Every user-facing string carries both of its wordings side by side —
// tr("English", "中文") — and is resolved while rendering, never when a
// module loads (tests/server/i18n.test.ts checks that). The settings live on
// the server; the last known ones are remembered on this device, so the
// first paint, and an offline start, are already in the right language.
// server/src/i18n.ts is its counterpart in the actions.

export type Lang = "en" | "zh";
export type TempUnit = "C" | "F";
export type ClientLocale = { lang: Lang; homeZone: string | null; tempUnit: TempUnit | null };

const STORAGE_KEY = "app-locale";
const DEFAULT_LOCALE: ClientLocale = { lang: "en", homeZone: null, tempUnit: null };

function remembered(): ClientLocale {
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<ClientLocale> | null;
    return {
      lang: raw?.lang === "zh" ? "zh" : "en",
      homeZone: typeof raw?.homeZone === "string" ? raw.homeZone : null,
      tempUnit: raw?.tempUnit === "F" || raw?.tempUnit === "C" ? raw.tempUnit : null,
    };
  } catch {
    return DEFAULT_LOCALE;
  }
}

let current: ClientLocale = remembered();

export function locale(): ClientLocale {
  return current;
}

/** Put the server's settings into effect; the caller re-renders the app. */
export function setLocale(next: ClientLocale): void {
  current = next;
  document.documentElement.lang = next.lang === "zh" ? "zh-CN" : "en";
  document.title = appName();
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage unavailable: the settings still apply to this visit.
  }
}

/** The wording for the app's language. */
export function tr(en: string, zh: string): string {
  return current.lang === "zh" ? zh : en;
}

export function appName(): string {
  return tr("Trip Organizer", "行囊");
}

/** "" for one, "s" otherwise: `${n} night${plural(n)}`. */
export function plural(n: number, one = "", many = "s"): string {
  return n === 1 ? one : many;
}

/** The unit the owner reads temperatures in; US devices start with °F. */
export function deviceTempUnit(): TempUnit {
  return /-(?:US|LR|MM|BS|BZ|KY|PW)\b/i.test(navigator.language ?? "") ? "F" : "C";
}

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: Record<Lang, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  zh: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
};

/** month 1–12 → "May 20" / "5月20日" */
export function monthDay(month: number, day: number): string {
  return tr(`${MONTHS_EN[month - 1] ?? month} ${day}`, `${month}月${day}日`);
}

/** 0 = Sunday → "Tue" / "周二" */
export function weekdayName(day: number): string {
  return WEEKDAYS[current.lang][day] ?? "";
}

/** "May 20 08:12" / "5月20日 08:12", in the device's own time zone. */
export function monthDayTime(d: Date): string {
  return `${monthDay(d.getMonth() + 1, d.getDate())} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

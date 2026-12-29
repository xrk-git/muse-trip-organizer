// Date helpers shared by the server modules.
//
// Segment times are stored as local wall-clock strings at the venue
// ("YYYY-MM-DD" or "YYYY-MM-DDTHH:MM"), exactly as the confirmation prints
// them — no time zone. Day-granular windows on the server (what counts as
// "today" for a reminder, a weather refresh or a scan range) use the
// traveller's home zone.


import { locale, plural, tr, type Lang } from "./i18n";

// A real calendar date "YYYY-MM-DD" (rejects "T12:00", "2027/05/20",
// "2026-02-30" …). Every value written into trips.startDate / endDate, and
// every segment start used to place an item on a day, must pass this.
export function isValidYmd(s: string | null | undefined): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Segment start / end values: "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" with a real date.
export function hasValidDatePart(s: string | null | undefined): boolean {
  return typeof s === "string" && isValidYmd(s.slice(0, 10)) && (s.length === 10 || s[10] === "T");
}

// Never throws: an invalid input (a corrupt row, model output that slipped
// past validation) is returned unchanged instead of failing every dashboard
// load with RangeError.
export function addDays(ymd: string, n: number): string {
  if (!isValidYmd(ymd)) return ymd;
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetweenYmd(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((b - a) / 86400000);
}

/** Today's date in the traveller's home zone. */
export function todayHome(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: locale().homeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** "HH:MM" in the traveller's home zone. */
export function clockHome(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: locale().homeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
}

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS: Record<Lang, string[]> = {
  en: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  zh: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
};

/** "May 21" / "5月21日" */
export function fmtDate(ymd: string): string {
  const [, m = "1", d = "1"] = ymd.split("-");
  return tr(`${MONTHS_EN[Number(m) - 1] ?? m} ${Number(d)}`, `${Number(m)}月${Number(d)}日`);
}

export function weekdayOf(ymd: string): string {
  if (!isValidYmd(ymd)) return "";
  return WEEKDAYS[locale().lang][new Date(`${ymd}T00:00:00Z`).getUTCDay()] ?? "";
}

/** "Fri, May 21" / "5月21日 周五" */
export function fmtDateWeekday(ymd: string): string {
  const w = weekdayOf(ymd);
  return w ? tr(`${w}, ${fmtDate(ymd)}`, `${fmtDate(ymd)} ${w}`) : fmtDate(ymd);
}

const EN_DATE_RE = new RegExp(`(?:\\b(${WEEKDAYS.en.join("|")}), )?\\b(${MONTHS_EN.join("|")}) (\\d{1,2})(?!\\d)`, "g");
const ZH_DATE_RE = new RegExp(`(?<!\\d)(\\d{1,2})月(\\d{1,2})日(?: ?(${WEEKDAYS.zh.join("|")}))?`, "g");

/** The dates (and nights) this module wrote into a label, reworded for `lang`. */
export function translateDates(text: string, lang: Lang): string {
  if (lang === "en") {
    return text
      .replace(ZH_DATE_RE, (whole, m: string, d: string, w?: string) => {
        const month = MONTHS_EN[Number(m) - 1];
        if (!month) return whole;
        const day = w ? WEEKDAYS.en[WEEKDAYS.zh.indexOf(w)] : undefined;
        return `${day ? `${day}, ` : ""}${month} ${Number(d)}`;
      })
      .replace(/(?:住 ?)?(\d+) ?晚/g, (_whole, n: string) => `${n} night${plural(Number(n))}`);
  }
  return text
    .replace(EN_DATE_RE, (_whole, w: string | undefined, m: string, d: string) => {
      const day = w ? WEEKDAYS.zh[WEEKDAYS.en.indexOf(w)] : undefined;
      return `${MONTHS_EN.indexOf(m) + 1}月${Number(d)}日${day ? ` ${day}` : ""}`;
    })
    .replace(/(\d+) nights?\b/g, "$1 晚");
}

/** The date part of a stored segment time, or "" when it has none. */
export function datePartOf(at: string | null | undefined): string {
  if (typeof at !== "string") return "";
  const d = at.slice(0, 10);
  return isValidYmd(d) ? d : "";
}

/** The "HH:MM" of a stored segment time, or null when it is date-only. */
export function timePartOf(at: string | null | undefined): string | null {
  if (typeof at !== "string") return null;
  const m = at.match(/^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/);
  return m ? (m[1] ?? null) : null;
}

/** "May 21 13:30" / "5月21日 13:30", or just the date when the value carries no time. */
export function fmtDateTime(at: string): string {
  const d = datePartOf(at);
  if (!d) return at;
  const t = timePartOf(at);
  return t ? `${fmtDate(d)} ${t}` : fmtDate(d);
}

// "2027-05-21 09:30" → "2027-05-21T09:30"; anything else is kept as-is and
// judged by hasValidDatePart where it matters.
export function normalizeDateTime(v: string): string {
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(t)) return `${t.slice(0, 10)}T${t.slice(11, 16)}`;
  return t;
}

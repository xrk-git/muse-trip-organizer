// Keeping a segment's display labels in step with its times.
//
// A segment stores its schedule twice: as sortable values (startAt / endAt)
// and as the short labels the card shows ("09:15 芝加哥 ORD · Terminal 1").
// When a time changes — a schedule-change email, or the user editing the
// segment — the labels must follow, or the card keeps showing the old time.
// Pure.
import { addDays, datePartOf, daysBetweenYmd, fmtDate, fmtDateWeekday, isValidYmd, timePartOf, weekdayOf } from "./dates";
import { inEveryLang, plural, tr } from "./i18n";

/** `next` when it carries a time; otherwise its date with the stored time of day. */
export function mergeAt(stored: string | null | undefined, next: string): string {
  if (timePartOf(next) || !stored) return next;
  const date = datePartOf(next);
  const time = timePartOf(stored);
  return date && time ? `${date}T${time}` : next;
}

/** The stored end moved by as much as the start moved, so the duration is kept. */
export function shiftEnd(oldStart: string, newStart: string, oldEnd: string): string {
  const os = datePartOf(oldStart);
  const ns = datePartOf(newStart);
  const oe = datePartOf(oldEnd);
  if (!os || !ns || !oe) return oldEnd;
  const ost = timePartOf(oldStart);
  const nst = timePartOf(newStart);
  const oet = timePartOf(oldEnd);
  if (ost && nst && oet) {
    const ms = (d: string, t: string): number => Date.parse(`${d}T${t}:00Z`);
    const shifted = new Date(ms(oe, oet) + (ms(ns, nst) - ms(os, ost)));
    return shifted.toISOString().slice(0, 16);
  }
  const moved = addDays(oe, daysBetweenYmd(os, ns));
  return oet ? `${moved}T${oet}` : moved;
}

/** A start / end label with the old time and date swapped for the new ones.
 *  The label may have been written in either language. */
export function retimeLabel(label: string, oldAt: string | null | undefined, newAt: string | null | undefined): string {
  if (!label || !oldAt || !newAt) return label;
  let out = label;
  const ot = timePartOf(oldAt);
  const nt = timePartOf(newAt);
  if (ot && nt && ot !== nt) out = out.replace(ot, nt);
  const od = datePartOf(oldAt);
  const nd = datePartOf(newAt);
  if (od && nd && od !== nd) {
    const swap = (from: string, to: string): void => {
      // "May 2" must not match inside "May 20", nor "Fri" inside "Friday".
      if (from && to && from !== to) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${from}(?![A-Za-z0-9])`, "g"), to);
    };
    const words = (ymd: string): string[] => [...inEveryLang(() => fmtDate(ymd)), ...inEveryLang(() => weekdayOf(ymd))];
    const next = words(nd);
    words(od).forEach((from, i) => swap(from, next[i] ?? ""));
  }
  return out;
}

/** The date line of a card: a stay shows its range and nights, anything else its day. */
export function dateLabelFor(type: string, startAt: string, endAt: string | null | undefined): string {
  const start = datePartOf(startAt);
  if (!start) return "";
  const end = datePartOf(endAt);
  if (type === "hotel" && end && isValidYmd(end) && end > start) {
    return tr(`${fmtDate(start)} – ${fmtDate(end)} · ${daysBetweenYmd(start, end)} night${plural(daysBetweenYmd(start, end))}`, `${fmtDate(start)} – ${fmtDate(end)} · ${daysBetweenYmd(start, end)} 晚`);
  }
  return fmtDateWeekday(start);
}

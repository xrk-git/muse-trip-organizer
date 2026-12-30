// What needs the traveller's attention now or in the next few days, across
// every trip that is not over: a booking an email changed or cancelled, a
// deadline, check-in opening, something still unbooked, a departure.
//
// The same list feeds the in-app reminder panel and the daily digest text a
// scheduled job can push to chat. Pure.
import { addDays, datePartOf, daysBetweenYmd, fmtDate, isValidYmd, timePartOf } from "./dates";
import { isTransportType } from "./identity";
import { plural, tr } from "./i18n";

export type ReminderSegment = {
  id: number;
  type: string;
  title: string;
  startAt: string;
  dateLabel: string;
  isPlan: boolean;
  status: string;
  changeNote: string | null;
  changedAt: unknown;
};

export type ReminderCheck = {
  id: number;
  label: string;
  detail: string;
  dueLabel: string;
  dueDate: string | null;
  category: string;
  isDone: boolean;
  segmentId: number | null;
};

export type ReminderTrip = {
  id: number;
  title: string;
  startDate: string;
  endDate: string;
  /** Live rows: bookings, plan cards and "missing" cards. */
  segments: ReminderSegment[];
  cancelledSegments: ReminderSegment[];
  checklist: ReminderCheck[];
};

export type ReminderKind = "change" | "cancelled" | "deadline" | "prepare" | "weather" | "gap" | "plan" | "departure";
export type ReminderUrgency = "overdue" | "today" | "soon" | "later";

export type Reminder = {
  key: string;
  tripId: number;
  tripTitle: string;
  kind: ReminderKind;
  urgency: ReminderUrgency;
  title: string;
  detail: string;
  date: string | null;
  segmentId: number | null;
  checklistId: number | null;
};

/** A "missing booking" card's title without its suffix, in either language. */
export function missingWhat(title: string): string {
  return title.replace(/\s*·\s*(?:(?:交通|返程|住宿)待补|(?:transport|way home|stay) missing)$/, "");
}

const URGENCY_ORDER: Record<ReminderUrgency, number> = { overdue: 0, today: 1, soon: 2, later: 3 };
/** On the same day: what changed first, then what has a deadline, then the rest. */
const KIND_ORDER: Record<ReminderKind, number> = { change: 0, cancelled: 1, deadline: 2, departure: 3, prepare: 4, gap: 5, plan: 6, weather: 7 };

/** How far ahead things are worth raising. */
const SOON_DAYS = 3;
const UNBOOKED_HORIZON_DAYS = 14;
const UNDATED_PREP_HORIZON_DAYS = 7;

function urgencyFor(days: number): ReminderUrgency {
  return days < 0 ? "overdue" : days === 0 ? "today" : days <= SOON_DAYS ? "soon" : "later";
}

export function buildReminders(trips: ReminderTrip[], today: string): Reminder[] {
  const out: Reminder[] = [];
  for (const trip of trips) {
    if (!isValidYmd(trip.startDate) || !isValidYmd(trip.endDate) || trip.endDate < today) continue;
    const base = { tripId: trip.id, tripTitle: trip.title };
    const segById = new Map(trip.segments.map((s) => [s.id, s]));

    // A booking an email changed or cancelled, until the user has seen it.
    for (const s of trip.segments) {
      if (s.type === "gap" || s.isPlan || s.changedAt == null || !s.changeNote) continue;
      out.push({ ...base, key: `change-${s.id}`, kind: "change", urgency: "today", title: tr(`Booking changed: ${s.title}`, `预订有变：${s.title}`), detail: s.changeNote, date: datePartOf(s.startAt) || null, segmentId: s.id, checklistId: null });
    }
    for (const s of trip.cancelledSegments) {
      if (s.changedAt == null) continue;
      out.push({ ...base, key: `cancelled-${s.id}`, kind: "cancelled", urgency: "today", title: tr(`Booking canceled: ${s.title}`, `预订已取消：${s.title}`), detail: s.changeNote ?? "", date: datePartOf(s.startAt) || null, segmentId: s.id, checklistId: null });
    }

    // Checklist items coming due. A missing-booking to-do is raised by its
    // card below, not twice.
    const daysToStart = daysBetweenYmd(today, trip.startDate);
    for (const c of trip.checklist) {
      if (c.isDone || c.category === "gap") continue;
      const seg = c.segmentId != null ? segById.get(c.segmentId) : undefined;
      const segDate = seg ? datePartOf(seg.startAt) : "";
      const kind: ReminderKind = c.category === "deadline" ? "deadline" : c.category === "weather" ? "weather" : "prepare";
      if (c.dueDate == null || !isValidYmd(c.dueDate)) {
        // Undated preparation (choose seats…): worth a line once the trip is close.
        if (kind !== "prepare" || daysToStart < 0 || daysToStart > UNDATED_PREP_HORIZON_DAYS) continue;
        if (segDate && segDate < today) continue;
        out.push({ ...base, key: `check-${c.id}`, kind, urgency: "soon", title: c.label, detail: c.dueLabel || c.detail, date: null, segmentId: c.segmentId, checklistId: c.id });
        continue;
      }
      const days = daysBetweenYmd(today, c.dueDate);
      if (days > SOON_DAYS) continue;
      if (days < 0) {
        // A deadline that has passed can no longer be acted on. Preparation
        // stays overdue until the thing it prepares for has itself passed.
        if (kind !== "prepare") continue;
        if (segDate ? segDate < today : days < -SOON_DAYS) continue;
      }
      out.push({ ...base, key: `check-${c.id}`, kind, urgency: urgencyFor(days), title: c.label, detail: c.dueLabel || c.detail, date: c.dueDate, segmentId: c.segmentId, checklistId: c.id });
    }

    // Still unbooked and coming up.
    for (const s of trip.segments) {
      if (s.type !== "gap" && !s.isPlan) continue;
      const date = datePartOf(s.startAt);
      if (!date || date < today) continue;
      const days = daysBetweenYmd(today, date);
      if (days > UNBOOKED_HORIZON_DAYS) continue;
      const isGap = s.type === "gap";
      out.push({
        ...base,
        key: `${isGap ? "gap" : "plan"}-${s.id}`,
        kind: isGap ? "gap" : "plan",
        urgency: urgencyFor(days),
        title: isGap ? tr(`Not booked yet: ${missingWhat(s.title)}`, `还没订：${missingWhat(s.title)}`) : tr(`To book: ${s.title}`, `待预订：${s.title}`),
        detail: s.dateLabel || fmtDate(date),
        date,
        segmentId: s.id,
        checklistId: null,
      });
    }

    // Leaving today or tomorrow.
    if (daysToStart === 0 || daysToStart === 1) {
      const booked = trip.segments.filter((s) => s.type !== "gap" && !s.isPlan && datePartOf(s.startAt) === trip.startDate).sort((a, b) => (a.startAt < b.startAt ? -1 : 1));
      const first = booked.find((s) => isTransportType(s.type)) ?? booked[0];
      const time = first ? timePartOf(first.startAt) : null;
      out.push({
        ...base,
        key: `depart-${trip.id}`,
        kind: "departure",
        urgency: daysToStart === 0 ? "today" : "soon",
        title: daysToStart === 0 ? tr(`Leaving today: ${trip.title}`, `今天出发：${trip.title}`) : tr(`Leaving tomorrow: ${trip.title}`, `明天出发：${trip.title}`),
        detail: first ? `${time ? `${time} ` : ""}${first.title}` : fmtDate(trip.startDate),
        date: trip.startDate,
        segmentId: first ? first.id : null,
        checklistId: null,
      });
    }
  }
  return out.sort((a, b) => {
    const u = URGENCY_ORDER[a.urgency] - URGENCY_ORDER[b.urgency];
    if (u !== 0) return u;
    const da = a.date ?? "9999-12-31";
    const db = b.date ?? "9999-12-31";
    if (da !== db) return da < db ? -1 : 1;
    const k = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    return k !== 0 ? k : a.key < b.key ? -1 : 1;
  });
}

const groupTitles = (): Array<[ReminderUrgency, string]> => [
  ["overdue", tr("Overdue", "已到期，还没处理")],
  ["today", tr("Today", "今天")],
  ["soon", tr(`Within ${SOON_DAYS} days`, `${SOON_DAYS} 天内`)],
];

/** What a pre-trip briefing already covers. */
const IN_BRIEFING: ReadonlySet<ReminderKind> = new Set(["departure", "weather", "gap", "plan"]);

/** A booking a scan put into a trip without asking. */
export type AutoSaved = { title: string; date: string; tripTitle: string };
/** How many of them the digest names; a first scan can bring in dozens. */
const AUTO_SAVED_SHOWN = 8;

// The daily digest: what is due today or within a few days, as plain text
// for a chat message. Things further out stay in the app.
export function formatDigest(
  reminders: Reminder[],
  today: string,
  extras: { pendingScanItems: number; scanProblem: string | null; autoSaved?: AutoSaved[]; briefings?: Array<{ tripId: number; lines: string[] }> },
): { hasContent: boolean; message: string; count: number } {
  const lines: string[] = [];
  let count = 0;
  // A trip about to start comes first, told in one piece (briefing.ts); what
  // that says is not repeated below.
  const briefings = extras.briefings ?? [];
  const briefed = new Set(briefings.map((b) => b.tripId));
  for (const b of briefings) {
    lines.push(...b.lines);
    count += 1;
  }
  const rest = reminders.filter((r) => !(briefed.has(r.tripId) && IN_BRIEFING.has(r.kind)));
  for (const [urgency, heading] of groupTitles()) {
    const items = rest.filter((r) => r.urgency === urgency);
    if (items.length === 0) continue;
    lines.push(tr(`[${heading}]`, `【${heading}】`));
    for (const r of items) {
      lines.push(tr(`· ${r.title}${r.detail ? ` — ${r.detail}` : ""} (${r.tripTitle})`, `· ${r.title}${r.detail ? ` — ${r.detail}` : ""}（${r.tripTitle}）`));
      count += 1;
    }
  }
  const saved = extras.autoSaved ?? [];
  if (saved.length > 0) {
    lines.push(tr("[Saved from your email]", "【已从邮件自动保存】"));
    for (const s of saved.slice(0, AUTO_SAVED_SHOWN)) lines.push(tr(`· ${s.title} — ${fmtDate(s.date)} (${s.tripTitle})`, `· ${s.title} — ${fmtDate(s.date)}（${s.tripTitle}）`));
    if (saved.length > AUTO_SAVED_SHOWN) lines.push(tr(`· and ${saved.length - AUTO_SAVED_SHOWN} more`, `· 另有 ${saved.length - AUTO_SAVED_SHOWN} 条`));
    count += saved.length;
  }
  if (extras.pendingScanItems > 0) {
    lines.push(tr("[Email]", "【邮箱】"), tr(`· ${extras.pendingScanItems} new booking${plural(extras.pendingScanItems)} found, waiting for you to confirm in Trip Organizer`, `· 发现 ${extras.pendingScanItems} 条新的预订信息，待你在行囊里确认`));
    count += 1;
  }
  if (extras.scanProblem) {
    lines.push(tr("[Email scan]", "【邮箱检索】"), `· ${extras.scanProblem}`);
    count += 1;
  }
  if (count === 0) return { hasContent: false, message: "", count: 0 };
  return { hasContent: true, message: [tr(`Trip reminders · ${fmtDate(today)}`, `行囊提醒 · ${fmtDate(today)}`), ...lines].join("\n"), count };
}

/** Days from today a date is, for callers that label it ("明天", "3 天后"). */
export function relativeDayLabel(date: string, today: string): string {
  if (!isValidYmd(date)) return "";
  const days = daysBetweenYmd(today, date);
  if (days === 0) return tr("Today", "今天");
  if (days === 1) return tr("Tomorrow", "明天");
  if (days === -1) return tr("Yesterday", "昨天");
  if (days > 1) return tr(`In ${days} days`, `${days} 天后`);
  return tr(`${-days} days ago`, `${-days} 天前`);
}

export function withinDays(date: string, today: string, days: number): boolean {
  return isValidYmd(date) && date >= today && date <= addDays(today, days);
}

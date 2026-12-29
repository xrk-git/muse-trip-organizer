// “Add to calendar”: one .ics file with a trip's booked segments, each carrying
// reminders, so the phone's own calendar notifies before every departure —
// no server push needed.
//
// Times: when the segment's zone is known (tz.ts) an event is written in UTC,
// so reminders fire at the right moment wherever the phone is and a flight
// crossing zones keeps its true length. Unknown zone → a "floating" local
// time, which calendars show as written (the venue's wall clock).
import { segmentZones, wallClockInstant } from "./tz";
import { tr } from "./i18n";

export type CalSegment = {
  id: number;
  type: string;
  title: string;
  subtitle: string;
  startAt: string;
  endAt: string | null;
  startLabel: string;
  endLabel: string;
  address: string | null;
  bookingRef: string | null;
  provider: string;
  detailText: string;
  isPlan: boolean;
};
export type CalTrip = { id: number; title: string; segments: CalSegment[] };

type When = { kind: "utc"; ms: number } | { kind: "floating"; local: string } | { kind: "date"; ymd: string };
type Alarm = { trigger: string; text: string };
type CalEvent = { uid: string; summary: string; start: When; end: When; location: string; description: string; alarms: Alarm[] };

function compactLocal(local: string): string {
  return `${local.slice(0, 4)}${local.slice(5, 7)}${local.slice(8, 10)}T${local.slice(11, 13)}${local.slice(14, 16)}00`;
}
function compactUtc(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}
function addMinutesLocal(local: string, minutes: number): string {
  const d = new Date(Date.UTC(Number(local.slice(0, 4)), Number(local.slice(5, 7)) - 1, Number(local.slice(8, 10)), Number(local.slice(11, 13)), Number(local.slice(14, 16)) + minutes));
  return d.toISOString().slice(0, 16);
}
function nextDay(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const hasClock = (v: string | null | undefined): boolean => !!v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v);
const isYmd = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v.slice(0, 10));

// When + matching end (default length `minutes` when there is no usable end).
function span(startLocal: string, endLocal: string | null, startZone: string | null, endZone: string | null, minutes: number): { start: When; end: When } | null {
  if (!hasClock(startLocal)) {
    if (!isYmd(startLocal)) return null;
    const ymd = startLocal.slice(0, 10);
    return { start: { kind: "date", ymd }, end: { kind: "date", ymd: nextDay(ymd) } };
  }
  const local = startLocal.slice(0, 16);
  const endL = endLocal && hasClock(endLocal) ? endLocal.slice(0, 16) : null;
  if (startZone) {
    const s = wallClockInstant(local, startZone);
    if (s != null) {
      const e = endL ? wallClockInstant(endL, endZone ?? startZone) : null;
      return { start: { kind: "utc", ms: s }, end: { kind: "utc", ms: e != null && e > s ? e : s + minutes * 60000 } };
    }
  }
  const end = endL && endL > local ? endL : addMinutesLocal(local, minutes);
  return { start: { kind: "floating", local }, end: { kind: "floating", local: end } };
}

function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

// RFC 5545 line folding at 75 octets, never splitting a UTF-8 character.
const encoder = new TextEncoder();
function fold(line: string): string {
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const b = encoder.encode(ch).length;
    const limit = parts.length === 0 ? 75 : 74; // continuation lines start with a space
    if (bytes + b > limit) {
      parts.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += b;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

function whenLine(name: "DTSTART" | "DTEND", w: When): string {
  if (w.kind === "date") return `${name};VALUE=DATE:${w.ymd.replace(/-/g, "")}`;
  if (w.kind === "utc") return `${name}:${compactUtc(w.ms)}`;
  return `${name}:${compactLocal(w.local)}`;
}

function describe(seg: CalSegment): string {
  return [
    seg.subtitle,
    seg.type === "hotel" ? [seg.startLabel, seg.endLabel].filter(Boolean).join(" · ") : [seg.startLabel, seg.endLabel].filter(Boolean).join(" → "),
    seg.bookingRef ? tr(`Ref ${seg.bookingRef}`, `预订号 ${seg.bookingRef}`) : "",
    seg.provider,
    seg.detailText,
  ]
    .map((s) => s.trim())
    .filter(Boolean)
    .join("\n");
}

function eventsFor(trip: CalTrip, seg: CalSegment): CalEvent[] {
  // Calendar entries are for what is actually booked: gaps and plan
  // placeholders are not appointments yet.
  if (seg.type === "gap" || seg.isPlan) return [];
  const zones = segmentZones(seg);
  const uid = (part: string) => `xingnang-trip${trip.id}-seg${seg.id}-${part}@xingnang`;
  const location = seg.address ?? "";
  const description = describe(seg);
  if (seg.type === "hotel") {
    const out: CalEvent[] = [];
    const checkIn = span(seg.startAt, null, zones.start, zones.start, 30);
    if (checkIn) out.push({ uid: uid("checkin"), summary: tr(`🏨 Check in · ${seg.title}`, `🏨 入住 · ${seg.title}`), ...checkIn, location, description, alarms: [] });
    if (seg.endAt) {
      const checkOut = span(seg.endAt, null, zones.end, zones.end, 30);
      if (checkOut) {
        const timed = checkOut.start.kind !== "date";
        out.push({ uid: uid("checkout"), summary: tr(`🧳 Check out · ${seg.title}`, `🧳 退房 · ${seg.title}`), ...checkOut, location, description, alarms: timed ? [{ trigger: "-PT1H", text: tr(`Check-out in 1 hour: ${seg.title}`, `1 小时后退房：${seg.title}`) }] : [] });
      }
    }
    return out;
  }
  const s = span(seg.startAt, seg.endAt, zones.start, zones.end, 60);
  if (!s) return [];
  const timed = s.start.kind !== "date";
  if (seg.type === "flight") {
    return [{
      uid: uid("flight"),
      summary: `✈️ ${seg.title}`,
      ...s,
      location,
      description,
      alarms: timed
        ? [
            { trigger: "-P1D", text: tr(`Departs this time tomorrow: ${seg.title} · online check-in is open`, `明天此时起飞：${seg.title} · 可以办理网上值机了`) },
            { trigger: "-PT3H", text: tr(`Departs in 3 hours: ${seg.title} · time to head to the airport`, `3 小时后起飞：${seg.title} · 该出发去机场了`) },
          ]
        : [],
    }];
  }
  // A leg departs; a meal, a show or a car pickup starts.
  const isLeg = seg.type === "train" || seg.type === "bus" || seg.type === "ferry" || seg.type === "manual";
  const label = isLeg ? tr("Departs", "出发") : tr("Starts", "开始");
  return [{ uid: uid("start"), summary: seg.title, ...s, location, description, alarms: timed ? [{ trigger: "-PT1H", text: tr(`${label} in 1 hour: ${seg.title}`, `1 小时后${label}：${seg.title}`) }] : [] }];
}

export function buildTripCalendar(trip: CalTrip, now: Date = new Date()): { ics: string; eventCount: number } {
  const events = trip.segments.flatMap((seg) => eventsFor(trip, seg));
  const stamp = compactUtc(now.getTime());
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Xingnang//Trip Calendar//ZH",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(trip.title)}`,
  ];
  for (const ev of events) {
    lines.push("BEGIN:VEVENT", `UID:${ev.uid}`, `DTSTAMP:${stamp}`, whenLine("DTSTART", ev.start), whenLine("DTEND", ev.end), `SUMMARY:${escapeText(ev.summary)}`);
    if (ev.location) lines.push(`LOCATION:${escapeText(ev.location)}`);
    if (ev.description) lines.push(`DESCRIPTION:${escapeText(ev.description)}`);
    for (const a of ev.alarms) lines.push("BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(a.text)}`, `TRIGGER:${a.trigger}`, "END:VALARM");
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return { ics: lines.map(fold).join("\r\n") + "\r\n", eventCount: events.length };
}

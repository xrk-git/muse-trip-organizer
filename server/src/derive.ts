// What a trip's bookings imply but nobody has written down yet:
//   - gaps: a leg or a night that is plainly missing between the bookings;
//   - checklist items: online check-in, seat selection, a free-cancellation
//     deadline, a deposit due at the property.
// They come from the bookings alone, so every trip gets them. Pure functions — actions.ts stores the result and
// remembers what the user removed.
import { addDays, datePartOf, daysBetweenYmd, fmtDate, fmtDateTime, fmtDateWeekday, hasValidDatePart, isValidYmd, timePartOf } from "./dates";
import { CITY_PAIRS, cityForDisplay, cityFromRouteEnd, flightCodeOf, isTransportType, normalizeCity, routeOf, sameCity } from "./identity";
import { plural, tr } from "./i18n";

export type DerivSegment = {
  id: number;
  type: string;
  title: string;
  subtitle: string;
  startAt: string;
  endAt: string | null;
  address: string | null;
  bookingRef: string | null;
  provider: string;
  detailText: string;
  alertText: string | null;
  isPlan: boolean;
  status: string;
  city: string;
  fromCity: string;
  toCity: string;
  cancelBy: string | null;
};

export type DerivTrip = { startDate: string; endDate: string };

// ---------- places ----------

function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// A city's name followed by one of these is a street, not the city:
// "Washington St", "Houston Street", "南京东路".
const STREET_AFTER_EN = /^\s+(?:st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|way|pkwy|parkway|hwy|highway|sq|square|pl|place|ct|court|ter|terrace)\b/;
const STREET_AFTER_ZH = /^[东西南北中]?(?:路|街|大道|大街|巷|道)(?=$|[\s,，、。0-9０-９号弄段口与和及])/;
// Names that are a city and also the province or state another city is in:
// "Montréal, Québec", "Seattle, Washington", "Melbourne, Victoria". After
// another city in the same address, they are the region.
const ALSO_A_REGION = new Set(["魁北克", "华盛顿", "纽约", "维多利亚"]);

// The city a text names, in Chinese. An address written in Latin script
// ends with the city, so the last one named wins ("12 Paris Ave, Houston,
// TX" is Houston); one written in Chinese starts with it ("上海市黄浦区南京
// 东路 20 号" is Shanghai).
function knownCityIn(text: string): string {
  const hay = stripAccents(text).toLowerCase();
  const latin: Array<{ index: number; length: number; zh: string }> = [];
  let firstZh = { index: Number.POSITIVE_INFINITY, zh: "" };
  for (const [en, zh] of CITY_PAIRS) {
    const re = new RegExp(`(?<![a-z])${en.replace(/ /g, "\\s+")}(?![a-z])`, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(hay)) !== null) {
      if (STREET_AFTER_EN.test(hay.slice(m.index + m[0].length))) continue;
      const at = m.index;
      const len = m[0].length;
      // A longer name covering the same place wins ("quebec city" over "quebec").
      if (latin.some((f) => at >= f.index && at + len <= f.index + f.length)) continue;
      for (let k = latin.length - 1; k >= 0; k -= 1) {
        const f = latin[k];
        if (f && f.index >= at && f.index + f.length <= at + len) latin.splice(k, 1);
      }
      latin.push({ index: at, length: len, zh });
    }
    for (let at = text.indexOf(zh); at >= 0; at = text.indexOf(zh, at + 1)) {
      if (STREET_AFTER_ZH.test(text.slice(at + zh.length))) continue;
      if (at < firstZh.index) firstZh = { index: at, zh };
    }
  }
  if (firstZh.zh) return firstZh.zh;
  latin.sort((a, b) => a.index - b.index);
  const last = latin[latin.length - 1];
  if (!last) return "";
  const before = latin[latin.length - 2];
  return before && ALSO_A_REGION.has(last.zh) ? before.zh : last.zh;
}

// "…, Asheville, NC 28801, USA" → "Asheville": the part before a
// state / province code. Only used when no known city is named.
function cityBeforeRegion(address: string): string {
  const parts = address.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
  for (let i = 1; i < parts.length; i += 1) {
    if (/^[A-Z]{2}(\s+[A-Z0-9][A-Z0-9 -]{2,8})?$/.test(parts[i] ?? "")) {
      const candidate = parts[i - 1] ?? "";
      if (candidate && !/\d/.test(candidate) && candidate.length <= 40) return candidate;
    }
  }
  return "";
}

/** The city a stay (or a meal, an activity) is in; "" when it cannot be told. */
export function stayCity(s: Pick<DerivSegment, "city" | "title" | "address">): string {
  return cityForDisplay(cityOfStay(s));
}

function cityOfStay(s: Pick<DerivSegment, "city" | "title" | "address">): string {
  if (s.city.trim()) return s.city.trim();
  if (s.address) {
    const known = knownCityIn(s.address);
    if (known) return known;
    const parsed = cityBeforeRegion(s.address);
    if (parsed) return parsed;
  }
  return knownCityIn(s.title);
}

/** Where a transport leg starts and ends; "" for an end it does not state. */
export function legCities(s: Pick<DerivSegment, "fromCity" | "toCity" | "title">): { from: string; to: string } {
  const r = routeOf(s.title);
  return {
    from: cityForDisplay(s.fromCity.trim() || (r ? cityFromRouteEnd(r.from) : "")),
    to: cityForDisplay(s.toCity.trim() || (r ? cityFromRouteEnd(r.to) : "")),
  };
}

// ---------- gaps ----------

export type DerivedGap = {
  /** Stable identity of the missing booking. */
  autoKey: string;
  kind: "move" | "return" | "stay";
  title: string;
  startAt: string;
  /** A missing stay ends on its checkout day; a missing leg has no end. */
  endAt: string | null;
  dateLabel: string;
  startLabel: string;
  endLabel: string;
  city: string;
  fromCity: string;
  toCity: string;
  todoLabel: string;
  todoDueLabel: string;
};

const EDGE_NIGHTS = 7;
/** A departure before this hour takes the place of the night before it. */
const EARLY_DEPARTURE = "06:00";
/** The longest span searched night by night for one without a bed. */
const MAX_TRIP_NIGHTS = 366;

const byStart = (a: DerivSegment, b: DerivSegment): number => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : a.id - b.id);

function stayOut(s: DerivSegment): string {
  return datePartOf(s.endAt) || datePartOf(s.startAt);
}

// Missing bookings a trip's own bookings point at. Deliberately cautious —
// a card nobody needs is noise, and the user has to dismiss it:
//   - only for trips that are not over, and only for dates still ahead;
//   - never for a trip still being planned (its plan cards already list
//     what is left to book);
//   - only when the trip has at least one booked leg, i.e. it is travelled
//     on tickets (a road trip in one's own car has no missing legs);
//   - a move between two stays needs both cities known and different;
//   - the way home needs a known starting city and a stay to leave from;
//   - a missing night needs at least one booked stay.
export function deriveGaps(trip: DerivTrip, segments: DerivSegment[], today: string): DerivedGap[] {
  if (!isValidYmd(trip.endDate) || trip.endDate < today) return [];
  const live = segments.filter((s) => s.status !== "cancelled" && s.type !== "gap" && hasValidDatePart(s.startAt));
  if (live.some((s) => s.isPlan)) return [];
  const legs = live.filter((s) => isTransportType(s.type)).sort(byStart);
  const stays = live.filter((s) => s.type === "hotel").sort(byStart);
  const cars = live.filter((s) => s.type === "car");
  const firstLeg = legs[0];
  const lastLeg = legs[legs.length - 1];
  if (!firstLeg || !lastLeg) return [];
  const gaps: DerivedGap[] = [];

  // 1) A move between two consecutive stays in different cities.
  for (let i = 0; i + 1 < stays.length; i += 1) {
    const a = stays[i] as DerivSegment;
    const b = stays[i + 1] as DerivSegment;
    const ca = stayCity(a);
    const cb = stayCity(b);
    if (!ca || !cb || sameCity(ca, cb)) continue;
    const out = stayOut(a);
    const inn = datePartOf(b.startAt);
    if (!out || !inn || inn < out) continue;
    const covered = legs.some((t) => {
      const d = datePartOf(t.startAt);
      if (d < addDays(out, -1) || d > inn) return false;
      const { from, to } = legCities(t);
      if (to !== "" && sameCity(to, cb)) return true; // arrives where the next stay is
      // Leaving a day early only counts when it is plainly the way there.
      if (d < out) return false;
      if (!from && !to) return true; // a leg that states no route: trust the date
      if (from === "" || !sameCity(from, ca)) return false;
      // Leaves the first city for somewhere else — the airport one town over,
      // the first leg of several. Unless it is followed by a leg straight
      // back: that is a day out, not the move.
      return !legs.some((r) => r !== t && sameCity(legCities(r).to, ca) && datePartOf(r.startAt) >= d && datePartOf(r.startAt) <= inn);
    });
    if (covered) continue;
    // With a rental car in hand when leaving the first city and still on
    // arriving in the next, the move is a drive. A car given back before
    // leaving, or collected in the city being travelled to, is not how one
    // got there.
    const leave = `${out}T${timePartOf(a.endAt) ?? "12:00"}`;
    const drives = cars.some((c) => {
      const backDay = datePartOf(c.endAt) || trip.endDate;
      const back = c.endAt && c.endAt.length > 10 ? c.endAt : `${backDay}T23:59`;
      // Collected by the day of leaving (often just after checking out),
      // kept past checkout, and still in hand on the day of arriving.
      if (datePartOf(c.startAt) > out || back <= leave || backDay < inn) return false;
      const where = c.city.trim();
      return !(where !== "" && sameCity(where, cb) && !sameCity(where, ca));
    });
    if (drives) continue;
    const outTime = timePartOf(a.endAt) ?? "12:00";
    const inTime = timePartOf(b.startAt);
    gaps.push({
      autoKey: `gap:move:${out}:${normalizeCity(ca)}>${normalizeCity(cb)}`,
      kind: "move",
      title: tr(`${ca} → ${cb} · transport missing`, `${ca} → ${cb} · 交通待补`),
      startAt: `${out}T${outTime}`,
      endAt: null,
      dateLabel: fmtDateWeekday(out),
      startLabel: tr(`${fmtDate(out)} ${outTime} leave ${ca} after check-out`, `${fmtDate(out)} ${outTime} ${ca} 退房后出发`),
      endLabel: inn === out ? tr(`${cb} hotel check-in the same day${inTime ? ` from ${inTime}` : ""}`, `当天${inTime ? ` ${inTime} 起` : ""}可入住 ${cb} 的酒店`) : tr(`Check in at ${cb} on ${fmtDate(inn)}`, `${fmtDate(inn)} 入住 ${cb}`),
      city: "",
      fromCity: ca,
      toCity: cb,
      todoLabel: tr(`Book transport ${ca} → ${cb} (${fmtDate(out)})`, `预订 ${ca} → ${cb} 的交通（${fmtDate(out)}）`),
      todoDueLabel: tr(`Departs ${fmtDate(out)}`, `${fmtDate(out)} 出发`),
    });
  }

  // 2) The way home: the first leg leaves from somewhere no later leg
  //    returns to, and the last stay ends in another city.
  const firstStay = stays[0];
  const lastStay = stays[stays.length - 1];
  const home = legCities(firstLeg).from;
  const firstLegIsOutbound = !firstStay || datePartOf(firstLeg.startAt) <= datePartOf(firstStay.startAt);
  if (home && lastStay && firstLegIsOutbound) {
    const returned = legs.some((t, i) => i > 0 && sameCity(legCities(t).to, home));
    const endDate = stayOut(lastStay);
    const endCity = stayCity(lastStay) || legCities(lastLeg).to;
    if (!returned && endDate && endCity && !sameCity(endCity, home)) {
      const outTime = timePartOf(lastStay.endAt) ?? "12:00";
      gaps.push({
        autoKey: `gap:return:${normalizeCity(endCity)}>${normalizeCity(home)}`,
        kind: "return",
        title: tr(`${endCity} → ${home} · way home missing`, `${endCity} → ${home} · 返程待补`),
        startAt: `${endDate}T${outTime}`,
        endAt: null,
        dateLabel: fmtDateWeekday(endDate),
        startLabel: tr(`${fmtDate(endDate)} ${outTime} after check-out in ${endCity}`, `${fmtDate(endDate)} ${outTime} ${endCity} 退房后`),
        endLabel: tr(`Back to ${home}`, `返回 ${home}`),
        city: "",
        fromCity: endCity,
        toCity: home,
        todoLabel: tr(`Confirm the way home ${endCity} → ${home} (${fmtDate(endDate)})`, `确认 ${endCity} → ${home} 的返程（${fmtDate(endDate)}）`),
        todoDueLabel: tr(`Way home ${fmtDate(endDate)}`, `${fmtDate(endDate)} 返程`),
      });
    }
  }

  // 3) Nights with no bed: between arriving and leaving, every night should
  //    fall inside a stay or an overnight leg.
  if (firstStay && lastStay) {
    const firstIn = datePartOf(firstStay.startAt);
    const lastOut = stays.reduce((m, s) => (stayOut(s) > m ? stayOut(s) : m), "");
    // When the first leg lands is only known if it says so: an overnight
    // flight that states no arrival would otherwise leave its own night
    // looking unbooked.
    const arrive = datePartOf(firstLeg.endAt);
    // Leaving in the small hours means the night before was spent getting
    // to the airport, not in a bed that should have been booked.
    const departDay = datePartOf(lastLeg.startAt);
    const departTime = timePartOf(lastLeg.startAt);
    const depart = departTime != null && departTime < EARLY_DEPARTURE ? addDays(departDay, -1) : departDay;
    // Nights between landing and the first stay, and between the last stay
    // and leaving, count too — up to a week either side; further apart, the
    // leg and the stay are probably not about the same visit.
    const from = arrive && arrive < firstIn && daysBetweenYmd(arrive, firstIn) <= EDGE_NIGHTS ? arrive : firstIn;
    const until = depart > lastOut && daysBetweenYmd(lastOut, depart) <= EDGE_NIGHTS ? depart : lastOut;
    const covered = (night: string): boolean =>
      stays.some((s) => datePartOf(s.startAt) <= night && night < stayOut(s)) ||
      legs.some((t) => datePartOf(t.startAt) <= night && night < (datePartOf(t.endAt) || datePartOf(t.startAt)));
    const runs: Array<{ first: string; last: string }> = [];
    // A span of more than a year is a mistyped date, not an itinerary: it
    // is not walked night by night.
    const walkable = isValidYmd(from) && isValidYmd(until) && daysBetweenYmd(from, until) <= MAX_TRIP_NIGHTS;
    for (let night = from; walkable && night < until && runs.length < 20; night = addDays(night, 1)) {
      if (covered(night)) continue;
      const current = runs[runs.length - 1];
      if (current && addDays(current.last, 1) === night) current.last = night;
      else runs.push({ first: night, last: night });
    }
    for (const run of runs) {
      const nights = daysBetweenYmd(run.first, run.last) + 1;
      if (nights > 10) continue; // not a trip slept in booked rooms
      const checkout = addDays(run.last, 1);
      // Where the traveller is that night. Between two stays it is only
      // known when both are in the same city (otherwise the move between
      // them is itself unbooked). Before the first stay it is where the
      // latest leg landed; after the last one, where that stay was.
      const landed = [...legs].reverse().find((t) => datePartOf(t.startAt) <= run.first);
      const before = [...stays].reverse().find((s) => stayOut(s) <= run.first);
      const after = stays.find((s) => datePartOf(s.startAt) >= checkout);
      const beforeCity = before ? stayCity(before) : "";
      const afterCity = after ? stayCity(after) : "";
      const landedCity = landed ? legCities(landed).to : "";
      const city =
        before && after
          ? sameCity(beforeCity, afterCity)
            ? beforeCity
            : ""
          : before
            ? beforeCity
            : landedCity && !sameCity(landedCity, home)
              ? landedCity
              : afterCity;
      const range = tr(`${fmtDate(run.first)} – ${fmtDate(checkout)} · ${nights} night${plural(nights)}`, `${fmtDate(run.first)} – ${fmtDate(checkout)} · ${nights} 晚`);
      gaps.push({
        autoKey: `gap:stay:${run.first}:${checkout}`,
        kind: "stay",
        title: tr(`${city ? `${city} · ` : ""}stay missing`, `${city ? `${city} · ` : ""}住宿待补`),
        startAt: `${run.first}T15:00`,
        endAt: `${checkout}T11:00`,
        dateLabel: range,
        startLabel: tr(`Check-in ${fmtDate(run.first)}`, `入住 ${fmtDate(run.first)}`),
        endLabel: tr(`Check-out ${fmtDate(checkout)}`, `退房 ${fmtDate(checkout)}`),
        city,
        fromCity: "",
        toCity: "",
        todoLabel: tr(`Book ${nights} night${plural(nights)} from ${fmtDate(run.first)}${city ? ` (${city})` : ""}`, `预订 ${fmtDate(run.first)} 起 ${nights} 晚的住宿${city ? `（${city}）` : ""}`),
        todoDueLabel: tr(`Check-in ${fmtDate(run.first)}`, `${fmtDate(run.first)} 入住`),
      });
    }
  }

  // Only what is still ahead: yesterday's missing leg was travelled somehow.
  // A missing stay is still ahead while any of its nights is.
  return gaps.filter((g) => (g.kind === "stay" && g.endAt ? g.endAt.slice(0, 10) > today : g.startAt.slice(0, 10) >= today));
}

// ---------- checklist ----------

export type DerivedCheck = {
  autoKey: string;
  segmentId: number | null;
  category: "deadline" | "prepare" | "gap";
  label: string;
  detail: string;
  dueLabel: string;
  dueDate: string | null;
  /** False once the moment has passed: an item is never created late, but
   *  one created in time is kept (and shown as overdue) rather than removed. */
  creatable: boolean;
};

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function ymdOf(year: number, month: number, day: number): string {
  const s = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return isValidYmd(s) ? s : "";
}

function clock(h: string | undefined, m: string | undefined, meridiem?: string): string {
  if (h == null || m == null) return "";
  let hour = Number(h);
  const mer = (meridiem ?? "").toLowerCase();
  if (mer === "pm" && hour < 12) hour += 12;
  if (mer === "am" && hour === 12) hour = 0;
  if (hour > 23 || Number(m) > 59) return "";
  return `T${String(hour).padStart(2, "0")}:${m}`;
}

const CANCEL_FREE_RE =
  /免费取消|可(?:免费)?取消|取消截止|取消免费|取消不收费|免费退订|不收取消费|free\s+cancell?ation|cancel(?:lation)?\s+(?:is\s+)?(?:for\s+)?free|cancel(?:lation)?\s+(?:by|before|until|deadline)|free\s+to\s+cancel|refundable\s+(?:until|before)/i;
const CANCEL_NEVER_RE = /不可取消|不能取消|无法取消|不可退|不予退|non-?refundable|cannot\s+be\s+cancell?ed|no\s+free\s+cancell?ation/i;

type FoundDate = { index: number; value: string };

// Every date a text states, in the order it states them. A date written
// without a year is taken as the latest one on or before `beforeYmd`.
function datesIn(text: string, beforeYmd: string): FoundDate[] {
  const refYear = Number(beforeYmd.slice(0, 4));
  const withYear = (month: number, day: number, explicit?: string): string => {
    if (explicit) return ymdOf(Number(explicit), month, day);
    const sameYear = ymdOf(refYear, month, day);
    return sameYear && sameYear <= beforeYmd ? sameYear : ymdOf(refYear - 1, month, day);
  };
  const found: FoundDate[] = [];
  let rest = text;
  // Each pattern reads what the ones before it left: "8 March 2027" is taken
  // whole, so "March 20" is never read out of its year.
  const take = (re: RegExp, read: (m: RegExpMatchArray) => string): void => {
    for (const m of rest.matchAll(re)) {
      const value = read(m);
      if (value && m.index != null) found.push({ index: m.index, value });
    }
    rest = rest.replace(re, (whole) => " ".repeat(whole.length));
  };
  const month = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";
  const time = "(?:[,\\s]+(?:at\\s+)?(\\d{1,2}):(\\d{2})\\s*(am|pm)?)?";
  const monthNo = (name: string | undefined): number => MONTHS[(name ?? "").slice(0, 3).toLowerCase()] ?? 0;
  take(/(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?/g, (m) => {
    const d = ymdOf(Number(m[1]), Number(m[2]), Number(m[3]));
    return d ? `${d}${clock(m[4], m[5])}` : "";
  });
  take(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日(?:\s*(?:\S{0,3}?)\s*(\d{1,2})[:：](\d{2}))?/g, (m) => {
    const d = withYear(Number(m[2]), Number(m[3]), m[1]);
    return d ? `${d}${clock(m[4], m[5])}` : "";
  });
  take(new RegExp(`(?<![\\d:])(\\d{1,2})(?:st|nd|rd|th)?\\s+${month}(?:,?\\s*(\\d{4}))?${time}`, "gi"), (m) => {
    const d = withYear(monthNo(m[2]), Number(m[1]), m[3]);
    return d ? `${d}${clock(m[4], m[5], m[6])}` : "";
  });
  take(new RegExp(`${month}\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?${time}`, "gi"), (m) => {
    const d = withYear(monthNo(m[1]), Number(m[2]), m[3]);
    return d ? `${d}${clock(m[4], m[5], m[6])}` : "";
  });
  return found.sort((a, b) => a.index - b.index);
}

// Where a text says until when the booking can be cancelled for free, and
// the date it gives: the first one after the words, else the last one
// before them ("3月8日 16:00 前可免费取消"). Null when it says no such thing —
// "不可取消 · 3月10日入住" names a date but no deadline, while "免费取消至
// 3月8日，之后不可退款" does state one.
function cancelStatement(text: string, beforeYmd: string): string | null {
  for (const clause of text.split(/[·•;；。\n]/)) {
    const free = clause.match(CANCEL_FREE_RE);
    if (!free || free.index == null) continue;
    const never = clause.match(CANCEL_NEVER_RE);
    if (never && never.index != null && never.index < free.index) continue;
    const at = free.index;
    const dates = datesIn(clause, beforeYmd);
    const date = dates.find((d) => d.index >= at) ?? [...dates].reverse().find((d) => d.index < at);
    return date ? date.value : "";
  }
  return null;
}

// A cancellation deadline stated in free text ("免费取消至 11月22日 16:00",
// "Free cancellation until Nov 22, 2026 4:00 PM"). A date written without a
// year is taken as the latest one on or before `beforeYmd` (the booking's
// own date — a deadline never falls after it). Returns "" when the text
// names no date or does not say the booking can be cancelled for free.
export function parseCancelDeadline(raw: string | null | undefined, beforeYmd: string): string {
  if (!raw || !isValidYmd(beforeYmd)) return "";
  return cancelStatement(raw, beforeYmd) ?? "";
}

function shortTitle(title: string): string {
  const base = title.split(/\s*[·•]\s*/)[0]?.trim() || title.trim();
  return base.length > 26 ? `${base.slice(0, 26)}…` : base;
}

const NO_DEPOSIT_RE =
  /无需押金|无须押金|不需要?押金|免押金|免收押金|不收押金|无押金|押金已免|押金\s*[:：]?\s*无|no\s+(?:security\s+)?deposit|deposit\s*[:：]?\s*(?:is\s+)?(?:none|n\/a|not\s+required|waived)|without\s+(?:a\s+)?deposit/i;
const SEAT_UNSET_RE = /座位未选|未选座|尚未选座|未分配座位|no seats? (?:selected|assigned)|seats? not (?:selected|assigned)|seats? unassigned/i;

// Checklist items the bookings themselves call for. Each carries a stable
// key built from the booking it is about, so re-deriving never duplicates
// an item and never brings back one the user removed.
export function deriveChecklist(segments: DerivSegment[], gaps: DerivedGap[], today: string): DerivedCheck[] {
  const out: DerivedCheck[] = [];
  const booked = segments.filter((s) => s.status !== "cancelled" && s.type !== "gap" && !s.isPlan && hasValidDatePart(s.startAt));

  // Flights: one check-in (and one seat reminder) per booking per departure
  // day — a connection on the same ticket is checked in together.
  const groups = new Map<string, DerivSegment[]>();
  for (const f of booked.filter((s) => s.type === "flight").sort(byStart)) {
    const key = `${f.bookingRef?.trim() || `seg${f.id}`}|${datePartOf(f.startAt)}`;
    const list = groups.get(key) ?? [];
    list.push(f);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    const first = group[0] as DerivSegment;
    const depDate = datePartOf(first.startAt);
    const depTime = timePartOf(first.startAt);
    const codes = [...new Set(group.map((f) => flightCodeOf(`${f.subtitle} ${f.title}`)).filter((c): c is string => c != null))];
    const name = codes.length > 0 ? codes.join(" / ") : first.provider.trim() || tr("your flight", "航班");
    const opens = addDays(depDate, -1);
    const ref = first.bookingRef?.trim() ? tr(` · ref ${first.bookingRef.trim()}`, ` · 预订号 ${first.bookingRef.trim()}`) : "";
    out.push({
      autoKey: `checkin:${first.id}`,
      segmentId: first.id,
      category: "prepare",
      label: tr(`Check in online for ${name}`, `办理 ${name} 在线值机`),
      detail: tr(`Departs ${fmtDate(depDate)}${depTime ? ` ${depTime}` : ""} · ${first.title}${ref}`, `${fmtDate(depDate)}${depTime ? ` ${depTime}` : ""} 起飞 · ${first.title}${ref}`),
      dueLabel: depTime ? tr(`From ${fmtDate(opens)} ${depTime} (24 hours before departure)`, `${fmtDate(opens)} ${depTime} 起（起飞前 24 小时）`) : tr(`From ${fmtDate(opens)} (the day before departure)`, `${fmtDate(opens)} 起（起飞前一天）`),
      dueDate: opens,
      creatable: depDate >= today,
    });
    if (group.some((f) => SEAT_UNSET_RE.test(`${f.alertText ?? ""} ${f.detailText}`))) {
      out.push({
        autoKey: `seat:${first.id}`,
        segmentId: first.id,
        category: "prepare",
        label: tr(`Choose seats for ${name}`, `为 ${name} 选座`),
        detail: tr(`${first.bookingRef?.trim() ? `Ref ${first.bookingRef.trim()} · ` : ""}On the airline's website or app`, `${first.bookingRef?.trim() ? `预订号 ${first.bookingRef.trim()} · ` : ""}在航司官网或 App 选座`),
        dueLabel: tr("As early as you can", "建议尽早"),
        dueDate: null,
        creatable: depDate >= today,
      });
    }
  }

  for (const s of booked) {
    const start = datePartOf(s.startAt);
    // Free-cancellation deadline: the stated field first, the alert text second.
    const stated = s.cancelBy && hasValidDatePart(s.cancelBy) ? s.cancelBy : "";
    const deadline = stated || parseCancelDeadline(s.alertText, start);
    const deadlineDate = datePartOf(deadline);
    if (deadlineDate) {
      out.push({
        autoKey: `cancel:${s.id}`,
        segmentId: s.id,
        category: "deadline",
        label: tr(`${shortTitle(s.title)}: free cancellation ends`, `${shortTitle(s.title)} 免费取消截止`),
        detail: s.alertText && cancelStatement(s.alertText, start) != null ? s.alertText.trim() : tr(`Free cancellation until ${fmtDateTime(deadline)}`, `${fmtDateTime(deadline)} 前可免费取消`),
        dueLabel: tr(`By ${fmtDateTime(deadline)}`, `${fmtDateTime(deadline)} 截止`),
        dueDate: deadlineDate,
        creatable: deadlineDate >= today,
      });
    }
    // A deposit or a balance due at the property.
    if (s.type === "hotel") {
      const clause = `${s.alertText ?? ""}·${s.detailText}`
        .split(/[·•;；。\n]/)
        .map((c) => c.trim())
        .find((c) => /押金|deposit/i.test(c) && !NO_DEPOSIT_RE.test(c));
      if (clause) {
        out.push({
          autoKey: `deposit:${s.id}`,
          segmentId: s.id,
          category: "prepare",
          label: tr(`${shortTitle(s.title)}: deposit at check-in`, `${shortTitle(s.title)} 到店押金`),
          detail: clause.length > 60 ? `${clause.slice(0, 60)}…` : clause,
          dueLabel: tr(`At check-in, ${fmtDate(start)}`, `${fmtDate(start)} 入住时`),
          dueDate: start,
          creatable: start >= today,
        });
      }
    }
  }

  for (const g of gaps) {
    const date = g.startAt.slice(0, 10);
    out.push({
      autoKey: `todo:${g.autoKey}`,
      segmentId: null,
      category: "gap",
      label: g.todoLabel,
      detail: "",
      dueLabel: g.todoDueLabel,
      dueDate: date,
      creatable: date >= today,
    });
  }
  return out;
}

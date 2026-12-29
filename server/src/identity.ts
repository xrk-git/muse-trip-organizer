// Booking identity: deciding whether two records describe the same booking,
// and what changed between an older and a newer statement of it.
//
// Everything here is pure (no database, no platform) so it can be tested on
// its own; actions.ts applies the results.
import { datePartOf, fmtDate, fmtDateTime, timePartOf } from "./dates";
import { tr } from "./i18n";

// ---------- segment types ----------

/** Every kind of booking a segment can be ("gap" rows are system cards). */
export const BOOKING_TYPES = ["flight", "hotel", "train", "bus", "ferry", "car", "restaurant", "activity", "manual"] as const;
export type BookingType = (typeof BOOKING_TYPES)[number];

// A leg that moves the traveller between places. "manual" is the older
// catch-all for ground transport (trains and transfers recorded before the
// specific types existed), so it still counts. A rental car or a dinner
// reservation is not a leg: it must never fill a missing-transport card.
export function isTransportType(type: string): boolean {
  return type === "flight" || type === "train" || type === "bus" || type === "ferry" || type === "manual";
}

export const TYPE_LABEL: Record<string, string> = {
  get flight() { return tr("Flight", "航班"); },
  get hotel() { return tr("Hotel", "酒店"); },
  get train() { return tr("Train", "火车"); },
  get bus() { return tr("Bus", "巴士"); },
  get ferry() { return tr("Ferry", "轮渡"); },
  get car() { return tr("Car rental", "租车"); },
  get restaurant() { return tr("Restaurant", "餐厅"); },
  get activity() { return tr("Activity", "活动"); },
  get manual() { return tr("Transport", "交通"); },
  get gap() { return tr("Missing", "待补充"); },
};

// ---------- city names ----------

// English (lower-case, no diacritics) ↔ Chinese names of cities travellers
// commonly book. Confirmations and scans name the same place in either
// language; these pairs let titles and routes be compared across both.
// Longer names come first so "quebec city" wins over "quebec".
const CITY_PAIRS_RAW: Array<[string, string]> = [
  ["quebec city", "魁北克城"], ["ho chi minh city", "胡志明"], ["rio de janeiro", "里约热内卢"], ["salt lake city", "盐湖城"],
  ["san francisco", "旧金山"], ["buenos aires", "布宜诺斯艾利斯"], ["san antonio", "圣安东尼奥"], ["new orleans", "新奥尔良"],
  ["philadelphia", "费城"], ["kuala lumpur", "吉隆坡"], ["mexico city", "墨西哥城"], ["los angeles", "洛杉矶"],
  ["minneapolis", "明尼阿波利斯"], ["ho chi minh", "胡志明"], ["washington", "华盛顿"], ["copenhagen", "哥本哈根"],
  ["sacramento", "萨克拉门托"], ["queenstown", "皇后镇"], ["amsterdam", "阿姆斯特丹"], ["barcelona", "巴塞罗那"],
  ["stockholm", "斯德哥尔摩"], ["edinburgh", "爱丁堡"], ["reykjavik", "雷克雅未克"], ["melbourne", "墨尔本"],
  ["vancouver", "温哥华"], ["las vegas", "拉斯维加斯"], ["nashville", "纳什维尔"], ["asheville", "阿什维尔"],
  ["charlotte", "夏洛特"], ["anchorage", "安克雷奇"], ["san diego", "圣迭戈"], ["frankfurt", "法兰克福"],
  ["singapore", "新加坡"], ["hong kong", "香港"], ["chiang mai", "清迈"], ["abu dhabi", "阿布扎比"],
  ["cape town", "开普敦"], ["sao paulo", "圣保罗"], ["guangzhou", "广州"], ["chongqing", "重庆"],
  ["florence", "佛罗伦萨"], ["brussels", "布鲁塞尔"], ["budapest", "布达佩斯"], ["helsinki", "赫尔辛基"],
  ["istanbul", "伊斯坦布尔"], ["honolulu", "檀香山"], ["san jose", "圣何塞"], ["portland", "波特兰"],
  ["new york", "纽约"], ["montreal", "蒙特利尔"], ["victoria", "维多利亚"], ["brisbane", "布里斯班"],
  ["auckland", "奥克兰"], ["shanghai", "上海"], ["shenzhen", "深圳"], ["hangzhou", "杭州"],
  ["sapporo", "札幌"], ["fukuoka", "福冈"], ["okinawa", "冲绳"], ["bangkok", "曼谷"],
  ["jakarta", "雅加达"], ["houston", "休斯顿"], ["chicago", "芝加哥"], ["seattle", "西雅图"],
  ["orlando", "奥兰多"], ["atlanta", "亚特兰大"], ["phoenix", "凤凰城"], ["detroit", "底特律"],
  ["toronto", "多伦多"], ["calgary", "卡尔加里"], ["halifax", "哈利法克斯"], ["beijing", "北京"],
  ["chengdu", "成都"], ["nanjing", "南京"], ["nagoya", "名古屋"], ["mumbai", "孟买"],
  ["dallas", "达拉斯"], ["austin", "奥斯汀"], ["boston", "波士顿"], ["denver", "丹佛"],
  ["ottawa", "渥太华"], ["cancun", "坎昆"], ["london", "伦敦"], ["venice", "威尼斯"],
  ["madrid", "马德里"], ["lisbon", "里斯本"], ["berlin", "柏林"], ["munich", "慕尼黑"],
  ["vienna", "维也纳"], ["prague", "布拉格"], ["zurich", "苏黎世"], ["geneva", "日内瓦"],
  ["dublin", "都柏林"], ["athens", "雅典"], ["moscow", "莫斯科"], ["taipei", "台北"],
  ["phuket", "普吉"], ["manila", "马尼拉"], ["sydney", "悉尼"], ["quebec", "魁北克"],
  ["miami", "迈阿密"], ["banff", "班夫"], ["paris", "巴黎"], ["milan", "米兰"],
  ["tokyo", "东京"], ["osaka", "大阪"], ["kyoto", "京都"], ["seoul", "首尔"],
  ["busan", "釜山"], ["macau", "澳门"], ["hanoi", "河内"], ["dubai", "迪拜"],
  ["delhi", "德里"], ["cairo", "开罗"], ["rome", "罗马"], ["oslo", "奥斯陆"],
  ["jeju", "济州"], ["bali", "巴厘岛"], ["doha", "多哈"], ["lima", "利马"],
  ["xian", "西安"],
];

export const CITY_PAIRS: Array<[string, string]> = [...CITY_PAIRS_RAW].sort((a, b) => b[0].length - a[0].length);

const CITY_EN_RE: Array<[RegExp, string]> = CITY_PAIRS.map(([en, zh]) => [new RegExp(`(?<![a-z])${en.replace(/ /g, "\\s+")}(?![a-z])`, "g"), zh]);

function stripDiacritics(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, ""); // combining marks U+0300–U+036F
}

/** Lower-case, accent-free text with known English city names rewritten in Chinese. */
function unifyCities(text: string): string {
  let t = stripDiacritics(text).toLowerCase().replace(/[’']/g, "");
  for (const [re, zh] of CITY_EN_RE) t = t.replace(re, zh);
  return t;
}

/** A comparison key for a city name ("Québec City", "魁北克城" → "魁北克城"). */
export function normalizeCity(name: string | null | undefined): string {
  if (!name) return "";
  // Airport codes and terminals ride along in route labels ("芝加哥 ORD · Terminal E").
  const cleaned = name.replace(/\b[A-Z]{3}\b/g, " ").replace(/[·•|（(].*$/u, " ");
  return unifyCities(cleaned).replace(/[^a-z0-9一-鿿]+/g, "");
}

export function sameCity(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeCity(a);
  const nb = normalizeCity(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // "魁北克" / "魁北克城", "quebec" / "quebeccity".
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= 2 && long.includes(short);
}

/** A known city's name in English ("休斯顿" → "Houston"); any other name as given. */
export function cityNameInEnglish(name: string): string {
  const key = normalizeCity(name);
  const pair = CITY_PAIRS.find(([, zh]) => zh === key);
  return pair ? pair[0].replace(/\b[a-z]/g, (c) => c.toUpperCase()) : name.trim();
}

/** A city's name in the app's language: a known Chinese name is given in
 *  English when the app is; every other name stays as the booking wrote it. */
export function cityForDisplay(name: string): string {
  return tr(/[一-鿿]/.test(name) ? cityNameInEnglish(name) : name, name);
}

/** True when `text` names the city `token` in either language. */
export function cityInText(text: string, token: string): boolean {
  const tk = unifyCities(token).replace(/[^a-z0-9一-鿿]+/g, "");
  if (!tk) return false;
  return unifyCities(text).replace(/[^a-z0-9一-鿿]+/g, "").includes(tk);
}

/** The two ends of a "A → B" title, or null when the title is not a route. */
export function routeOf(title: string): { from: string; to: string } | null {
  if (!title.includes("→")) return null;
  const [from = "", to = ""] = title.split("→");
  return { from: from.trim(), to: to.trim() };
}

/** A display-ready city from one end of a route label ("芝加哥 ORD · T3" → "休斯顿"). */
export function cityFromRouteEnd(end: string): string {
  return end.replace(/\b[A-Z]{3}\b/g, " ").replace(/[·•|（(].*$/u, " ").replace(/\s+/g, " ").trim();
}

// ---------- titles, flight codes, hotel names ----------

// Title identity for duplicate detection. A re-scan of the same confirmation
// often restyles the title — it may prepend the flight number, drop the
// airport codes, or write a city name in English instead of Chinese — so an
// exact title comparison misses the duplicate even when the booking
// reference, source message and start time are identical. Normalization
// strips diacritics, flight numbers and airport codes, maps English city
// names to Chinese, and drops all punctuation/spacing.
export function normalizeSegmentTitle(title: string): string {
  let t = stripDiacritics(title);
  t = t.replace(/\b[A-Z]{2}\s?\d{2,4}\b/g, " "); // flight numbers: AC640, AC 715, UA1259
  t = t.replace(/\b[A-Z]{3}\b/g, " "); // airport codes: IAH, YUL, YQB, YYZ
  return unifyCities(t).replace(/[^a-z0-9一-鿿]+/g, "");
}

// An airline-style service number: a two-character carrier code written in
// capitals, then two to four digits — "AC 640", "UA1259", "9C8515", "B6 123".
// The text is read as written: lower-case words ("departs at 08:06") are
// not carrier codes, and neither is the AM / PM of a clock time that happens
// to be followed by a day of the month ("11:35 AM 20 May"). Aircraft types
// look like a carrier code that starts with a letter and has a digit
// ("A220-300", "B737", "E175") and are left out.
const SERVICE_CODE_RE = /(?<![A-Za-z0-9])([A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])(\s?)(\d{2,4})(?![A-Za-z0-9]|[:.]\d|-\d)/g;
const AIRCRAFT_RE = /^(?:A[23]\d{2}|B7\d{2}|E1\d{2})$/;

export function flightCodeOf(text: string): string | null {
  for (const m of text.matchAll(SERVICE_CODE_RE)) {
    const carrier = m[1] ?? "";
    const number = m[3] ?? "";
    if ((carrier === "AM" || carrier === "PM") && /\d{1,2}[:.]\d{2}\s*$/.test(text.slice(0, m.index))) continue;
    if (m[2] === "" && AIRCRAFT_RE.test(`${carrier}${number}`)) continue;
    // No flight is numbered zero: "Q400" is an aircraft, not flight 00.
    if (Number(number) === 0) continue;
    // "AC 0640" is AC640. A code with a digit in it keeps its number as
    // written: "G102" and "G1002" must not read as the same thing.
    return /^[A-Z]{2}$/.test(carrier) ? `${carrier}${Number(number)}` : `${carrier}${number}`;
  }
  return null;
}

/** `text` with the service number `oldCode` rewritten as `newCode`, keeping its spacing ("AC 640" → "AC 642"). */
export function renumberService(text: string, oldCode: string, newCode: string): string {
  const carrier = oldCode.slice(0, 2);
  const number = oldCode.slice(2);
  const re = new RegExp(`(?<![A-Za-z0-9])${carrier}(\\s?)0*${number}(?![A-Za-z0-9])`, "g");
  return text.replace(re, (_whole, space: string) => `${newCode.slice(0, 2)}${space}${newCode.slice(2)}`);
}

const HOTEL_GENERIC_TOKENS = ["grand", "royal", "plaza", "central", "international", "national", "premier", "palace", "tower", "towers", "park", "city", "holiday", "comfort", "quality", "express"];
// Chains with many properties in one city: the brand alone names none of them.
const HOTEL_BRAND_TOKENS = [
  "hilton", "marriott", "hyatt", "sheraton", "westin", "radisson", "novotel", "ibis", "mercure", "sofitel", "intercontinental", "ritz", "carlton", "fairmont", "courtyard",
  "hampton", "doubletree", "wyndham", "ramada", "accor", "best", "western", "renaissance", "residence", "crowne", "kimpton", "shangri", "mandarin", "oriental", "regency",
  "希尔顿", "万豪", "凯悦", "喜来登", "威斯汀", "洲际", "香格里拉", "如家", "汉庭", "全季", "亚朵", "锦江", "华住",
];
const HOTEL_NOISE_TOKENS = ["hotel", "hotels", "motel", "inn", "resort", "suites", "suite", "the", "a", "an", "by", "酒店", "旅馆", "宾馆", "民宿"];
const HOTEL_CHANNEL_RE = /酒店直发入住确认|酒店直发确认|直发入住确认|入住确认|直发|确认|预订|预定/g;

// The distinctive name tokens of a hotel title: what remains once
// diacritics, city names (either language), generic lodging words and
// booking-source decorations are removed. The same stay is often confirmed
// twice through different channels — once by the booking platform (its own
// itinerary number) and once by the hotel directly (a different booking id,
// a restyled title) — so reference, message id and full normalized title
// all differ while the hotel is plainly the same. Unlike
// normalizeSegmentTitle this must not strip 3-letter words: a hotel's own
// name can be one ("NOA" in Hotel NOA Quebec). A hotel named after a city
// ("Paris Las Vegas") keeps its name: cities are only removed when
// something else is left.
export function hotelNameTokens(title: string): string[] {
  const base = stripDiacritics(title).toLowerCase().replace(HOTEL_CHANNEL_RE, " ");
  const tokenize = (t: string): string[] => t.split(/[^a-z0-9一-鿿]+/g).filter((tok) => tok !== "" && !HOTEL_NOISE_TOKENS.includes(tok));
  let withoutCities = base;
  for (const [en, zh] of CITY_PAIRS) {
    withoutCities = withoutCities.replace(new RegExp(`(?<![a-z])${en.replace(/ /g, "\\s+")}(?![a-z])`, "g"), " ");
    withoutCities = withoutCities.split(zh).join(" ");
  }
  const tokens = tokenize(withoutCities);
  return tokens.length > 0 ? tokens : tokenize(base);
}

export function hotelCoreEq(aTitle: string, bTitle: string): boolean {
  const ta = hotelNameTokens(aTitle);
  const tb = hotelNameTokens(bTitle);
  if (ta.length === 0 || tb.length === 0) return false;
  const ja = ta.join("");
  const jb = tb.join("");
  if (ja === jb) return true;
  // A name that is only a chain's brand ("Hilton Toronto") is a different
  // hotel from the chain's other properties in town ("Hilton Garden Inn
  // Toronto Downtown"): nothing short of the same name will do.
  const fewer = ta.length <= tb.length ? ta : tb;
  if (fewer.every((tok) => HOTEL_BRAND_TOKENS.includes(tok) || HOTEL_GENERIC_TOKENS.includes(tok))) return false;
  const [short, long] = ja.length <= jb.length ? [ja, jb] : [jb, ja];
  if (short.length >= 4 && (long.startsWith(short) || long.endsWith(short))) return true;
  // One title is the other plus a brand/collection suffix ("Hotel NOA
  // Quebec" vs "Hotel NOA Quebec, a Tribute Portfolio Hotel"): the smaller
  // token set is a subset of the larger. Every token must be at least 3
  // chars and at least one must be a distinctive (non-generic) name token,
  // so names built only from generic words ("Grand …") never match this way.
  const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return (
    small.every((tok) => tok.length >= 3) &&
    small.some((tok) => !HOTEL_GENERIC_TOKENS.includes(tok)) &&
    small.every((tok) => big.includes(tok))
  );
}

// ---------- same booking? ----------

export type SegmentIdentity = {
  type: string;
  title: string;
  subtitle?: string | null;
  startAt: string;
  endAt?: string | null;
  bookingRef: string | null;
  sourceMessageId: string | null;
  fromCity?: string | null;
  toCity?: string | null;
  /** Who issued it — used only to tell a vendor's name from the name of a thing. */
  provider?: string | null;
};

type Relation = "same" | "different" | "unknown";

const GROUND_TYPES = new Set(["train", "bus", "ferry"]);

// Whether two records can be the same booking at all, going by their type.
// A hotel is only ever a hotel and a flight a flight. Records written before
// the specific types existed store ground transport (and whatever else
// moved the traveller) as "manual" and anything attended as "activity", so
// those two still pair with what they used to stand for.
export function kindCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === "hotel" || b === "hotel") return false;
  const pairs = (x: string, y: string): boolean =>
    (GROUND_TYPES.has(x) && GROUND_TYPES.has(y)) ||
    (x === "manual" && (y === "flight" || y === "car" || GROUND_TYPES.has(y))) ||
    (x === "activity" && y === "restaurant");
  return pairs(a, b) || pairs(b, a);
}

/** A booking reference reduced to what identifies it ("ab-123 " → "AB123"). */
function refKey(ref: string | null | undefined): string {
  return (ref ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

/** Both are the same booking reference. */
export function sameReference(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = refKey(a);
  return ka !== "" && ka === refKey(b);
}

// Two references of the same kind: both with letters or both digits only,
// and of about the same length — two airline booking codes, two itinerary
// numbers of one platform. A platform's 14-digit trip number and an
// airline's six-character code are not: they number different things.
export function comparableReferences(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = refKey(a);
  const kb = refKey(b);
  if (ka === "" || kb === "") return false;
  return /[A-Z]/.test(ka) === /[A-Z]/.test(kb) && Math.abs(ka.length - kb.length) <= 1;
}

function refRelation(a: SegmentIdentity, b: SegmentIdentity): Relation {
  const ra = refKey(a.bookingRef);
  const rb = refKey(b.bookingRef);
  if (ra === "" || rb === "") return "unknown";
  return ra === rb ? "same" : "different";
}

// A flight's number. Trains and buses are told apart by their route: their
// numbers ("G102", "D35") read too much like other things.
function codeOf(s: SegmentIdentity): string | null {
  return s.type === "flight" || s.type === "manual" ? flightCodeOf(`${s.subtitle ?? ""} ${s.title}`) : null;
}

/** The two ends a transport record runs between, when it states them. */
function routeEnds(s: SegmentIdentity): { from: string; to: string } | null {
  if (s.fromCity && s.toCity) return { from: s.fromCity, to: s.toCity };
  const r = routeOf(s.title);
  return r && r.from && r.to ? { from: cityFromRouteEnd(r.from), to: cityFromRouteEnd(r.to) } : null;
}

// Whether two transport records run the same way. Place names from the
// confirmations decide when both sides carry them; otherwise the titles do.
// "unknown" means the records give no usable route to compare.
function routeRelation(a: SegmentIdentity, b: SegmentIdentity): Relation {
  const ea = routeEnds(a);
  const eb = routeEnds(b);
  if (!ea || !eb) {
    const na = normalizeSegmentTitle(a.title);
    return na !== "" && na === normalizeSegmentTitle(b.title) ? "same" : "unknown";
  }
  return sameCity(ea.from, eb.from) && sameCity(ea.to, eb.to) ? "same" : "different";
}

function sameName(a: string, b: string): boolean {
  const na = normalizeSegmentTitle(a);
  const nb = normalizeSegmentTitle(b);
  if (na === "" || nb === "") return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= 4 && long.includes(short);
}

// Words that say what kind of thing a ticket or a table is, not which one.
const EVENT_GENERIC_RE =
  /门票|当日票|一日票|半日游|一日游|套票|联票|通票|入场券|车票|船票|预订|预约|订位|订座|订单|租车|取车|导览|游览|体验|您的|你的|我的|已经|成功|通知|确认|ticket(?:s)?|admission|general|entry|entrance|pass|tour|reservation|booking|rental|experience|order/gi;

/** A name reduced to what tells one event from another. */
function eventNameKey(title: string): string {
  return normalizeSegmentTitle(title.replace(EVENT_GENERIC_RE, " "));
}

// Two event names with nothing in common: no run of two Chinese characters,
// or four letters or digits, that both contain. Two tickets on one order
// are told apart this way; one ticket worded twice ("CN Tower 门票", "CN
// Tower General Admission") is not. A name that is only generic words says
// nothing either way.
function namesDisjoint(a: string, b: string): boolean {
  const ka = eventNameKey(a);
  const kb = eventNameKey(b);
  if (ka === "" || kb === "") return false;
  for (let i = 0; i < ka.length; i++) {
    const pair = ka.slice(i, i + 2);
    if (pair.length === 2 && /^[一-鿿]{2}$/.test(pair) && kb.includes(pair)) return false;
    const run = ka.slice(i, i + 4);
    if (run.length === 4 && /^[a-z0-9]{4}$/.test(run) && kb.includes(run)) return false;
  }
  return true;
}

// Whether two records of compatible type are about the same hotel, the same
// leg or the same event — leaving aside when it happens and under which
// reference it was booked.
function thingRelation(a: SegmentIdentity, b: SegmentIdentity): Relation {
  if (a.type === "hotel") {
    if (hotelNameTokens(a.title).length === 0 || hotelNameTokens(b.title).length === 0) return "unknown";
    return hotelCoreEq(a.title, b.title) ? "same" : "different";
  }
  if (isTransportType(a.type) && isTransportType(b.type)) {
    // Another route, or another flight number, is another leg (the return,
    // a connection) — even inside one booking.
    if (routeRelation(a, b) === "different") return "different";
    const ca = codeOf(a);
    const cb = codeOf(b);
    if (ca != null && cb != null) return ca === cb ? "same" : "different";
    return routeRelation(a, b) === "same" ? "same" : "unknown";
  }
  // A rental, a table, a ticket: only the name tells two apart, and every
  // scan words names a little differently — a name worded differently
  // proves nothing; two names with nothing in common are two things.
  if (sameName(a.title, b.title)) return "same";
  return namesDisjoint(a.title, b.title) ? "different" : "unknown";
}

/** Two records plainly about different things: another hotel, another leg, another ticket. */
export function differentThings(a: SegmentIdentity, b: SegmentIdentity): boolean {
  return !kindCompatible(a.type, b.type) || thingRelation(a, b) === "different";
}

const dayOf = (at: string): string => at.slice(0, 10);

// How two records turned out to be the same booking:
//   ref    they carry the same booking reference;
//   plain  one of them carries none: the same thing at the same time;
//   alias  the same thing at the same time under two different references
//          (a platform's itinerary number and the hotel's own, or a booking
//          made again). The caller decides what that means.
export type BookingMatch = "ref" | "plain" | "alias";

// Two records, looked at on their own. A shared reference is not enough by
// itself — one reference can cover several hotels, a flight and a car, two
// tickets — and neither is a look-alike under another reference.
function relate(a: SegmentIdentity, b: SegmentIdentity): BookingMatch | null {
  if (!kindCompatible(a.type, b.type)) return null;
  const ref = refRelation(a, b);
  const thing = thingRelation(a, b);
  const sameStart = a.startAt === b.startAt;
  const sameDay = dayOf(a.startAt) === dayOf(b.startAt);
  const msgEq = a.sourceMessageId != null && a.sourceMessageId !== "" && a.sourceMessageId === b.sourceMessageId;
  const na = normalizeSegmentTitle(a.title);
  const titleEq = na !== "" && na === normalizeSegmentTitle(b.title);

  if (a.type === "hotel") {
    const ea = a.endAt ? dayOf(a.endAt) : null;
    const eb = b.endAt ? dayOf(b.endAt) : null;
    const sameNights = sameDay && (!ea || !eb || ea === eb);
    if (ref === "same") {
      // One reference and one check-in date is one stay, however the hotel
      // is named — two emails name it two ways. (One email naming two
      // hotels names two hotels.) With other dates it is the same stay only
      // when it is the same hotel: a platform reference can cover several.
      return (sameDay && !(msgEq && thing === "different")) || thing === "same" ? "ref" : null;
    }
    if (thing === "same" && sameNights) return ref === "different" ? "alias" : "plain";
    if (ref === "unknown" && sameStart && (msgEq || titleEq)) return "plain";
    return null;
  }

  if (isTransportType(a.type) && isTransportType(b.type)) {
    if (thing === "different") return null;
    if (ref === "same") return thing === "same" || sameDay ? "ref" : null;
    if (ref === "different") return thing === "same" && sameDay ? "alias" : null;
    if (thing === "same" && sameDay) return "plain";
    if (sameStart && (msgEq || titleEq)) return "plain";
    if (msgEq && titleEq) return "plain";
    return null;
  }

  // Two tickets on one order can start at the same time: the same
  // reference and start is the same booking unless the names share nothing.
  if (ref === "same") return (sameStart && thing !== "different") || thing === "same" ? "ref" : null;
  if (ref === "different") return thing === "same" && sameStart ? "alias" : null;
  if (thing === "same" && sameDay) return "plain";
  if (sameStart && msgEq && thing !== "different") return "plain";
  return null;
}

/** Two records describe the same booking (its schedule may have been restated). */
export function sameSegmentIdentity(a: SegmentIdentity, b: SegmentIdentity): boolean {
  return relate(a, b) != null;
}

/** How two records are the same booking, or null when they are not. */
export function bookingRelation(a: SegmentIdentity, b: SegmentIdentity): BookingMatch | null {
  return relate(a, b);
}

// The stored booking an incoming record is about, even when its schedule
// has since changed — the question a change notice needs answered. A match
// by reference is preferred, then one without a reference to compare, then
// a look-alike under another reference (only those `acceptAlias` lets
// through: whether two references are one booking is the caller's call).
// Within a reference, when no row matches outright, a live row still does
// when it is plainly the one meant:
//   - a leg renumbered by the airline: the record's number is new to the
//     booking and exactly one leg runs the same way;
//   - a change notice about the reference's only stay, however it names it;
//   - the reference's only record, when neither side says anything that
//     could tell two apart.
// A cancelled row is never matched this way: what arrives under its
// reference with another flight number or other dates is a new booking.
// Returns null when no single stored booking can be told apart — the caller
// then treats the record as a new booking rather than guess.
export function matchBooking<T extends SegmentIdentity & { status?: string }>(
  stored: T[],
  item: SegmentIdentity,
  opts: { change?: boolean; acceptAlias?: (row: T) => boolean } = {},
): { row: T; via: BookingMatch } | null {
  const related = stored.map((row) => ({ row, via: relate(row, item) }));
  const itemDay = dayOf(item.startAt);
  const best = (via: BookingMatch): T | null => {
    const rows = related.filter((r) => r.via === via && (via !== "alias" || !opts.acceptAlias || opts.acceptAlias(r.row))).map((r) => r.row);
    if (rows.length <= 1) return rows[0] ?? null;
    return (
      rows.find((r) => r.startAt === item.startAt) ??
      rows.find((r) => thingRelation(r, item) === "same" && dayOf(r.startAt) === itemDay) ??
      rows.find((r) => thingRelation(r, item) === "same") ??
      null
    );
  };

  if (related.some((r) => r.via === "ref")) {
    const row = best("ref");
    return row ? { row, via: "ref" } : null;
  }
  const sameRef = stored.filter((s) => s.status !== "cancelled" && kindCompatible(s.type, item.type) && refRelation(s, item) === "same");
  if (sameRef.length > 0) {
    const only = sameRef.length === 1 ? sameRef[0] : undefined;
    const sameEmail = (s: T): boolean => s.sourceMessageId != null && s.sourceMessageId !== "" && s.sourceMessageId === item.sourceMessageId;
    if (item.type === "hotel") {
      if (only && (opts.change === true || thingRelation(only, item) === "unknown")) return { row: only, via: "ref" };
    } else if (isTransportType(item.type)) {
      const legs = sameRef.filter((s) => isTransportType(s.type));
      const itemCode = codeOf(item);
      const sameWay = legs.filter((s) => routeRelation(s, item) === "same");
      const renumbered = itemCode != null && !legs.some((s) => codeOf(s) === itemCode) && sameWay.length === 1 ? sameWay[0] : undefined;
      if (renumbered && (opts.change === true || dayOf(renumbered.startAt) === itemDay)) return { row: renumbered, via: "ref" };
      if (only && isTransportType(only.type) && thingRelation(only, item) === "unknown" && !routeEnds(only) && !routeEnds(item)) return { row: only, via: "ref" };
    } else {
      // A ticket, a table, a rental: the same day under the same reference
      // is the same one only when it is the same email read again or a
      // change notice — two tickets on one order share a day too.
      const thatDay = sameRef.filter((s) => dayOf(s.startAt) === itemDay);
      const restated = thatDay.length === 1 ? thatDay[0] : undefined;
      if (restated && (opts.change === true || sameEmail(restated)) && thingRelation(restated, item) !== "different") return { row: restated, via: "ref" };
      if (only && opts.change === true && thingRelation(only, item) !== "different") return { row: only, via: "ref" };
    }
  }
  const plain = best("plain");
  if (plain) return { row: plain, via: "plain" };
  const alias = best("alias");
  return alias ? { row: alias, via: "alias" } : null;
}

export function findSameBooking<T extends SegmentIdentity & { status?: string }>(stored: T[], item: SegmentIdentity): T | null {
  return matchBooking(stored, item)?.row ?? null;
}

// Words a cancellation notice wraps around the name of what was cancelled,
// and the names of the platforms that send such notices.
const CANCEL_WORDS_RE =
  /(?:您的|你的|我们已?为您)?(?:预订|订单|行程|酒店|住宿)?已?(?:取消|退订)(?:通知|确认)?|携程|飞猪|去哪儿|同程|美团|\b(?:we(?:'ve| have)?|you(?:'re| are)?|cancell?ed|cancell?ation|has|have|been|was|were|is|of|for|the|your|booking|reservation|confirmation|itinerary|trip|order|stay|number|notice|expedia|booking\.com|hotels\.com|agoda|airbnb|trip\.com|ctrip|priceline|amex|travel)\b|#/gi;

// The stored bookings a cancellation notice is about.
//
// A notice that names a reference touches only what is stored under that
// reference — never a booking with a different one, however alike: the same
// hotel and dates can be booked again under a new reference before the old
// one is cancelled, and two travellers can hold separate bookings on one
// flight. Within the reference it is narrowed to what the notice names: a
// flight number, a hotel, or (for trains and buses, which have no number to
// go by) a route. When what it names is not stored — that leg was deleted,
// that hotel never imported — nothing else under the reference is touched.
// A notice that names nothing more covers everything under the reference.
//
// `noticeDay` is the day the notice was sent: a notice dated that day
// states no date of travel (the scanner fills in the sending date when the
// email gives none), so its date says nothing about which stay it means.
//
// A notice without a reference, or about something stored without one,
// matches the same thing on the same day.
//
// `exact` is for testing one booking against a notice taken note of earlier:
// "the only stay under the reference" and "the only leg without a number"
// mean nothing for a single candidate, so only what the notice plainly
// names counts, and a notice without a reference is not pinned on a booking
// that has one.
export function cancelTargets<T extends SegmentIdentity>(stored: T[], cancel: SegmentIdentity, opts: { noticeDay?: string | null; exact?: boolean } = {}): T[] {
  const pool = stored.filter((s) => kindCompatible(s.type, cancel.type));
  const key = refKey(cancel.bookingRef);
  let title = cancel.title.replace(CANCEL_WORDS_RE, " ");
  if (cancel.bookingRef?.trim()) title = title.split(cancel.bookingRef.trim()).join(" ");
  const named: SegmentIdentity = { ...cancel, title: title.replace(/\s+/g, " ").trim() };
  const sameRef = key === "" ? [] : pool.filter((s) => refKey(s.bookingRef) === key);
  if (sameRef.length > 0) {
    if (cancel.type === "hotel") {
      if (hotelNameTokens(named.title).length === 0) return sameRef;
      const hotels = sameRef.filter((s) => hotelCoreEq(s.title, named.title));
      if (hotels.length > 0) return hotels;
      // Named in a way no stored hotel answers to (another language, a
      // platform's wording). The stay of that date, if it gives one; and when
      // it gives none, the reference's only stay.
      const day = dayOf(cancel.startAt);
      const sameDay = sameRef.filter((s) => dayOf(s.startAt) === day);
      if (sameDay.length > 0) return sameDay;
      return !opts.exact && opts.noticeDay != null && opts.noticeDay === day && sameRef.length === 1 ? sameRef : [];
    }
    const code = codeOf(named);
    if (code != null) {
      const numbered = sameRef.filter((s) => codeOf(s) === code);
      if (numbered.length > 0 || opts.exact) return numbered;
      // No leg carries that number. One whose record shows none may be the
      // one meant — when it is the only such leg that day.
      const day = dayOf(cancel.startAt);
      const unnumbered = sameRef.filter((s) => codeOf(s) == null && dayOf(s.startAt) === day);
      return unnumbered.length === 1 ? unnumbered : [];
    }
    if (cancel.type !== "flight" && routeEnds(named)) return sameRef.filter((s) => routeRelation(s, named) === "same");
    if (!isTransportType(cancel.type)) {
      // A ticket, a table, a rental: one order can hold several. A notice
      // that names one cancels the items its name fits — none when it fits
      // none. The vendor's name on its own names nothing: the whole order.
      let name = named.title;
      for (const vendor of [cancel.provider, ...sameRef.map((s) => s.provider)]) {
        const v = (vendor ?? "").trim();
        if (v.length >= 2) name = name.split(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")).join(" ");
      }
      if (eventNameKey(name) === "") return sameRef;
      return sameRef.filter((s) => !namesDisjoint(s.title, name));
    }
    return sameRef;
  }
  const sameWhen = (s: SegmentIdentity): boolean => {
    if (dayOf(s.startAt) !== dayOf(cancel.startAt)) return false;
    if (cancel.type !== "hotel" || !s.endAt || !cancel.endAt) return true;
    return dayOf(s.endAt) === dayOf(cancel.endAt);
  };
  return pool.filter((s) => (refKey(s.bookingRef) === "" || (key === "" && !opts.exact)) && thingRelation(s, named) === "same" && sameWhen(s));
}

// ---------- what changed? ----------

// "bookingRef" is not a schedule fact: it is shown when a booking whose own
// number was cancelled is kept under its other number.
export type ScheduleChange = { field: "startAt" | "endAt" | "code" | "bookingRef"; label: string; oldValue: string; newValue: string };

type Scheduled = { type: string; startAt: string; endAt?: string | null };

function timeChanged(oldAt: string | null | undefined, newAt: string | null | undefined, dateOnly: boolean): boolean {
  const od = datePartOf(oldAt);
  const nd = datePartOf(newAt);
  if (!od || !nd) return false; // a side that states no date changes nothing
  if (od !== nd) return true;
  if (dateOnly) return false;
  const ot = timePartOf(oldAt);
  const nt = timePartOf(newAt);
  return ot != null && nt != null && ot !== nt;
}

// The schedule facts a newer statement of a booking changes: when it starts
// and when it ends. Wording is ignored on purpose: every scan phrases
// titles and details a little differently, and only a moved time is news.
// Hotels compare dates only (a restated "check-in from 15:00 / 16:00" is
// policy, not a change). A value the newer statement leaves out never
// counts as a change.
export function scheduleChanges(stored: Scheduled, next: Scheduled): ScheduleChange[] {
  const out: ScheduleChange[] = [];
  const isStay = stored.type === "hotel";
  const startLabel = isStay ? tr("Check-in", "入住") : tr("Departure / start", "出发 / 开始");
  const endLabel = isStay ? tr("Check-out", "退房") : tr("Arrival / end", "到达 / 结束");
  const show = (at: string | null | undefined): string => (at ? (isStay ? fmtDate(datePartOf(at) || at) : fmtDateTime(at)) : tr("(none)", "（无）"));
  if (timeChanged(stored.startAt, next.startAt, isStay)) {
    out.push({ field: "startAt", label: startLabel, oldValue: show(stored.startAt), newValue: show(next.startAt) });
  }
  if (timeChanged(stored.endAt, next.endAt, isStay)) {
    out.push({ field: "endAt", label: endLabel, oldValue: show(stored.endAt), newValue: show(next.endAt) });
  }
  return out;
}

// A flight or train number the newer statement changes (the airline put the
// booking on another flight).
export function serviceChange(stored: SegmentIdentity, next: SegmentIdentity): ScheduleChange[] {
  const before = codeOf(stored);
  const after = codeOf(next);
  if (before == null || after == null || before === after) return [];
  return [{ field: "code", label: stored.type === "flight" ? tr("Flight number", "航班号") : tr("Service number", "班次"), oldValue: before, newValue: after }];
}

/** One line for the card: "出发 / 开始 5月20日 11:35 → 5月20日 13:35；…". */
export function describeChanges(changes: ScheduleChange[]): string {
  return changes.map((c) => `${c.label} ${c.oldValue} → ${c.newValue}`).join(tr("; ", "；"));
}

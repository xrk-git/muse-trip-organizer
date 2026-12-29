// Time zones of trip segments.
//
// Stored times are the venue's own wall clock ("2027-05-21T09:30" at Gare du
// Palais) without a zone. The zone is derived from what the segment itself
// names — the address's state / province + postal code, a flight's airport
// codes, a city or country name. Nothing found → null, and callers fall back
// to the phone's clock (which follows the local zone while travelling), i.e.
// exactly the behaviour before zones existed.

import { locale, tr } from "./i18n";

/** Where the owner lives: the setting, else the device's own zone. */
export function homeZoneOf(): string {
  return locale().homeZone ?? deviceZone() ?? "UTC";
}

const CA_PROVINCES: Record<string, string> = {
  QC: "America/Toronto", ON: "America/Toronto", BC: "America/Vancouver", AB: "America/Edmonton", MB: "America/Winnipeg",
  SK: "America/Regina", NS: "America/Halifax", NB: "America/Moncton", PE: "America/Halifax", NL: "America/St_Johns",
  YT: "America/Whitehorse", NT: "America/Yellowknife", NU: "America/Iqaluit",
};

// Majority zone of each US state (a few states straddle two zones).
const US_STATES: Record<string, string> = {
  AL: "America/Chicago", AK: "America/Anchorage", AZ: "America/Phoenix", AR: "America/Chicago", CA: "America/Los_Angeles",
  CO: "America/Denver", CT: "America/New_York", DE: "America/New_York", DC: "America/New_York", FL: "America/New_York",
  GA: "America/New_York", HI: "Pacific/Honolulu", ID: "America/Boise", IL: "America/Chicago", IN: "America/Indiana/Indianapolis",
  IA: "America/Chicago", KS: "America/Chicago", KY: "America/New_York", LA: "America/Chicago", ME: "America/New_York",
  MD: "America/New_York", MA: "America/New_York", MI: "America/Detroit", MN: "America/Chicago", MS: "America/Chicago",
  MO: "America/Chicago", MT: "America/Denver", NE: "America/Chicago", NV: "America/Los_Angeles", NH: "America/New_York",
  NJ: "America/New_York", NM: "America/Denver", NY: "America/New_York", NC: "America/New_York", ND: "America/Chicago",
  OH: "America/New_York", OK: "America/Chicago", OR: "America/Los_Angeles", PA: "America/New_York", RI: "America/New_York",
  SC: "America/New_York", SD: "America/Chicago", TN: "America/Chicago", TX: "America/Chicago", UT: "America/Denver",
  VT: "America/New_York", VA: "America/New_York", WA: "America/Los_Angeles", WV: "America/New_York", WI: "America/Chicago",
  WY: "America/Denver", PR: "America/Puerto_Rico",
};

// IATA codes. Only read inside flight segments, where a three-letter code
// really is an airport (elsewhere "SEA VIEW" or "MAN" would mislead).
const AIRPORTS: Record<string, string> = {
  IAH: "America/Chicago", HOU: "America/Chicago", DFW: "America/Chicago", DAL: "America/Chicago", AUS: "America/Chicago",
  SAT: "America/Chicago", MSY: "America/Chicago", ORD: "America/Chicago", MDW: "America/Chicago", MSP: "America/Chicago",
  STL: "America/Chicago", MCI: "America/Chicago", BNA: "America/Chicago", MEM: "America/Chicago",
  JFK: "America/New_York", LGA: "America/New_York", EWR: "America/New_York", BOS: "America/New_York", DCA: "America/New_York",
  IAD: "America/New_York", BWI: "America/New_York", PHL: "America/New_York", ATL: "America/New_York", CLT: "America/New_York",
  AVL: "America/New_York", RDU: "America/New_York", MIA: "America/New_York", FLL: "America/New_York", MCO: "America/New_York",
  TPA: "America/New_York", PIT: "America/New_York", DTW: "America/Detroit",
  DEN: "America/Denver", SLC: "America/Denver", PHX: "America/Phoenix", LAS: "America/Los_Angeles", LAX: "America/Los_Angeles",
  SFO: "America/Los_Angeles", SJC: "America/Los_Angeles", OAK: "America/Los_Angeles", SAN: "America/Los_Angeles",
  SEA: "America/Los_Angeles", PDX: "America/Los_Angeles", HNL: "Pacific/Honolulu", OGG: "Pacific/Honolulu", ANC: "America/Anchorage",
  YUL: "America/Toronto", YQB: "America/Toronto", YYZ: "America/Toronto", YTZ: "America/Toronto", YOW: "America/Toronto",
  YVR: "America/Vancouver", YYJ: "America/Vancouver", YYC: "America/Edmonton", YEG: "America/Edmonton", YWG: "America/Winnipeg",
  YHZ: "America/Halifax",
  MEX: "America/Mexico_City", GDL: "America/Mexico_City", CUN: "America/Cancun", SJD: "America/Mazatlan", PVR: "America/Mexico_City",
  SJU: "America/Puerto_Rico",
  NRT: "Asia/Tokyo", HND: "Asia/Tokyo", KIX: "Asia/Tokyo", ITM: "Asia/Tokyo", NGO: "Asia/Tokyo", CTS: "Asia/Tokyo",
  FUK: "Asia/Tokyo", OKA: "Asia/Tokyo",
  PEK: "Asia/Shanghai", PKX: "Asia/Shanghai", PVG: "Asia/Shanghai", SHA: "Asia/Shanghai", CAN: "Asia/Shanghai",
  SZX: "Asia/Shanghai", CTU: "Asia/Shanghai", TFU: "Asia/Shanghai", HGH: "Asia/Shanghai", XIY: "Asia/Shanghai",
  CKG: "Asia/Shanghai", KMG: "Asia/Shanghai", XMN: "Asia/Shanghai", NKG: "Asia/Shanghai", SYX: "Asia/Shanghai",
  HKG: "Asia/Hong_Kong", MFM: "Asia/Macau", TPE: "Asia/Taipei", TSA: "Asia/Taipei", KHH: "Asia/Taipei",
  ICN: "Asia/Seoul", GMP: "Asia/Seoul", PUS: "Asia/Seoul", CJU: "Asia/Seoul",
  SIN: "Asia/Singapore", BKK: "Asia/Bangkok", DMK: "Asia/Bangkok", HKT: "Asia/Bangkok", CNX: "Asia/Bangkok",
  KUL: "Asia/Kuala_Lumpur", MNL: "Asia/Manila", SGN: "Asia/Ho_Chi_Minh", HAN: "Asia/Ho_Chi_Minh", DAD: "Asia/Ho_Chi_Minh",
  DPS: "Asia/Makassar", CGK: "Asia/Jakarta", DEL: "Asia/Kolkata", BOM: "Asia/Kolkata", DXB: "Asia/Dubai", DOH: "Asia/Qatar",
  LHR: "Europe/London", LGW: "Europe/London", STN: "Europe/London", LCY: "Europe/London", MAN: "Europe/London",
  EDI: "Europe/London", DUB: "Europe/Dublin", CDG: "Europe/Paris", ORY: "Europe/Paris", NCE: "Europe/Paris",
  FRA: "Europe/Berlin", MUC: "Europe/Berlin", BER: "Europe/Berlin", AMS: "Europe/Amsterdam", BRU: "Europe/Brussels",
  ZRH: "Europe/Zurich", GVA: "Europe/Zurich", VIE: "Europe/Vienna", FCO: "Europe/Rome", MXP: "Europe/Rome",
  VCE: "Europe/Rome", MAD: "Europe/Madrid", BCN: "Europe/Madrid", LIS: "Europe/Lisbon", CPH: "Europe/Copenhagen",
  ARN: "Europe/Stockholm", OSL: "Europe/Oslo", HEL: "Europe/Helsinki", KEF: "Atlantic/Reykjavik", PRG: "Europe/Prague",
  BUD: "Europe/Budapest", WAW: "Europe/Warsaw", ATH: "Europe/Athens", IST: "Europe/Istanbul",
  SYD: "Australia/Sydney", MEL: "Australia/Melbourne", BNE: "Australia/Brisbane", PER: "Australia/Perth",
  AKL: "Pacific/Auckland",
};

// City / region names (Chinese, English, French spellings). Latin names are
// whole words, so "Korean BBQ" or "Paris Baguette" are not places by word
// fragments; the place named LAST wins (an address ends with its city).
const CITIES: Array<[RegExp, string]> = [
  [/休斯顿|\bhouston\b/gi, "America/Chicago"],
  [/达拉斯|\bdallas\b|奥斯汀|\baustin\b|圣安东尼奥|\bsan antonio\b|芝加哥|\bchicago\b|新奥尔良|\bnew orleans\b|纳什维尔|\bnashville\b|明尼阿波利斯|\bminneapolis\b/gi, "America/Chicago"],
  [/纽约|\bnew york\b|波士顿|\bboston\b|华盛顿特区|\bwashington,?\s*d\.?c\b|费城|\bphiladelphia\b|亚特兰大|\batlanta\b|迈阿密|\bmiami\b|奥兰多|\borlando\b|阿什维尔|\basheville\b|夏洛特|\bcharlotte\b|匹兹堡|\bpittsburgh\b/gi, "America/New_York"],
  [/底特律|\bdetroit\b/gi, "America/Detroit"],
  [/丹佛|\bdenver\b|盐湖城|\bsalt lake\b/gi, "America/Denver"],
  [/凤凰城|\bphoenix\b/gi, "America/Phoenix"],
  [/洛杉矶|\blos angeles\b|旧金山|\bsan francisco\b|\boakland\b|圣地亚哥|\bsan diego\b|西雅图|\bseattle\b|拉斯维加斯|\blas vegas\b/gi, "America/Los_Angeles"],
  [/檀香山|\bhonolulu\b|夏威夷|\bhawaii\b|茂宜|\bmaui\b/gi, "Pacific/Honolulu"],
  [/魁北克|\bqu[eé]bec\b|蒙特利尔|\bmontr[eé]al\b|多伦多|\btoronto\b|渥太华|\bottawa\b|尼亚加拉|\bniagara\b/gi, "America/Toronto"],
  [/温哥华|\bvancouver\b|惠斯勒|\bwhistler\b/gi, "America/Vancouver"],
  [/卡尔加里|\bcalgary\b|班夫|\bbanff\b|埃德蒙顿|\bedmonton\b|贾斯珀|\bjasper\b/gi, "America/Edmonton"],
  [/坎昆|\bcanc[uú]n\b/gi, "America/Cancun"],
  [/墨西哥城|\bmexico city\b|\bciudad de m[eé]xico\b/gi, "America/Mexico_City"],
  [/东京|\btokyo\b|大阪|\bosaka\b|京都|\bkyoto\b|札幌|\bsapporo\b|福冈|\bfukuoka\b|名古屋|\bnagoya\b|冲绳|\bokinawa\b|奈良/gi, "Asia/Tokyo"],
  [/香港|\bhong kong\b/gi, "Asia/Hong_Kong"],
  [/澳门|\bmacau\b|\bmacao\b/gi, "Asia/Macau"],
  [/台北|\btaipei\b|高雄|\bkaohsiung\b|台中|\btaichung\b/gi, "Asia/Taipei"],
  [/首尔|\bseoul\b|釜山|\bbusan\b|济州|\bjeju\b/gi, "Asia/Seoul"],
  [/北京|\bbeijing\b|上海|\bshanghai\b|广州|\bguangzhou\b|深圳|\bshenzhen\b|成都|\bchengdu\b|杭州|\bhangzhou\b|西安|\bxi'?an\b|重庆|\bchongqing\b|南京|\bnanjing\b|苏州|\bsuzhou\b|厦门|\bxiamen\b|昆明|\bkunming\b|三亚|\bsanya\b/gi, "Asia/Shanghai"],
  [/新加坡|\bsingapore\b/gi, "Asia/Singapore"],
  [/曼谷|\bbangkok\b|普吉|\bphuket\b|清迈|\bchiang mai\b/gi, "Asia/Bangkok"],
  [/吉隆坡|\bkuala lumpur\b/gi, "Asia/Kuala_Lumpur"],
  [/河内|\bhanoi\b|胡志明|\bho chi minh\b|岘港|\bda nang\b/gi, "Asia/Ho_Chi_Minh"],
  [/巴厘|\bbali\b/gi, "Asia/Makassar"],
  [/迪拜|\bdubai\b/gi, "Asia/Dubai"],
  [/伦敦|\blondon\b|爱丁堡|\bedinburgh\b/gi, "Europe/London"],
  [/都柏林|\bdublin\b/gi, "Europe/Dublin"],
  [/巴黎|\bparis\b|尼斯/gi, "Europe/Paris"],
  [/柏林|\bberlin\b|慕尼黑|\bmunich\b|\bm[uü]nchen\b|法兰克福|\bfrankfurt\b/gi, "Europe/Berlin"],
  [/阿姆斯特丹|\bamsterdam\b/gi, "Europe/Amsterdam"],
  [/布鲁塞尔|\bbrussels\b/gi, "Europe/Brussels"],
  [/苏黎世|\bz[uü]rich\b|日内瓦|\bgeneva\b/gi, "Europe/Zurich"],
  [/维也纳|\bvienna\b/gi, "Europe/Vienna"],
  [/罗马|\brome\b|米兰|\bmilan\b|威尼斯|\bvenice\b|佛罗伦萨|\bflorence\b/gi, "Europe/Rome"],
  [/马德里|\bmadrid\b|巴塞罗那|\bbarcelona\b/gi, "Europe/Madrid"],
  [/里斯本|\blisbon\b/gi, "Europe/Lisbon"],
  [/布拉格|\bprague\b/gi, "Europe/Prague"],
  [/雅典|\bathens\b/gi, "Europe/Athens"],
  [/伊斯坦布尔|\bistanbul\b/gi, "Europe/Istanbul"],
  [/雷克雅未克|\breykjav[ií]k\b/gi, "Atlantic/Reykjavik"],
  [/悉尼|\bsydney\b/gi, "Australia/Sydney"],
  [/墨尔本|\bmelbourne\b/gi, "Australia/Melbourne"],
  [/布里斯班|\bbrisbane\b/gi, "Australia/Brisbane"],
  // 奥克兰 is left out on purpose: it is both Auckland and Oakland.
  [/\bauckland\b/gi, "Pacific/Auckland"],
];

// Country names: only when no city is named, and never in text about food
// ("韩国烤肉", "Japanese ramen" name a cuisine, not where the user is).
const COUNTRIES: Array<[RegExp, string]> = [
  [/日本|\bjapan\b/gi, "Asia/Tokyo"],
  [/台湾|\btaiwan\b/gi, "Asia/Taipei"],
  [/韩国|\b(?:south )?korea\b/gi, "Asia/Seoul"],
  [/中国|\bchina\b/gi, "Asia/Shanghai"],
  [/泰国|\bthailand\b/gi, "Asia/Bangkok"],
  [/马来西亚|\bmalaysia\b/gi, "Asia/Kuala_Lumpur"],
  [/越南|\bvietnam\b/gi, "Asia/Ho_Chi_Minh"],
  [/英国|\bunited kingdom\b|\bengland\b|\bscotland\b/gi, "Europe/London"],
  [/爱尔兰|\bireland\b/gi, "Europe/Dublin"],
  [/法国|\bfrance\b/gi, "Europe/Paris"],
  [/德国|\bgermany\b/gi, "Europe/Berlin"],
  [/荷兰|\bnetherlands\b/gi, "Europe/Amsterdam"],
  [/比利时|\bbelgium\b/gi, "Europe/Brussels"],
  [/瑞士|\bswitzerland\b/gi, "Europe/Zurich"],
  [/奥地利|\baustria\b/gi, "Europe/Vienna"],
  [/意大利|\bitaly\b/gi, "Europe/Rome"],
  [/西班牙|\bspain\b/gi, "Europe/Madrid"],
  [/葡萄牙|\bportugal\b/gi, "Europe/Lisbon"],
  [/希腊|\bgreece\b/gi, "Europe/Athens"],
  [/冰岛|\biceland\b/gi, "Atlantic/Reykjavik"],
  [/新西兰|\bnew zealand\b/gi, "Pacific/Auckland"],
];
const DINING_HINT = /料理|菜|餐|烤肉|火锅|拉面|面馆|寿司|烧烤|小吃|cuisine|\bfood\b|restaurant|\bbbq\b|barbecue|\bgrill\b|bistro|caf[eé]|bakery|\bbar\b|ramen|sushi|\bpho\b/i;

// Neighbourhoods named after another country are not that country.
const ENCLAVES = /chinatown|china\s*town|中国城|唐人街|koreatown|korea\s*town|韩国城|japantown|japan\s*town|日本城|little\s+(?:italy|tokyo|saigon|india)|小东京|小意大利|小西贡/gi;

// Cities in states that straddle two zones, where the state's majority
// zone would be an hour off.
const STATE_EXCEPTIONS: Array<[RegExp, string]> = [
  [/\bel paso\b/i, "America/Denver"],
  [/\b(?:knoxville|chattanooga|gatlinburg|pigeon forge)\b/i, "America/New_York"],
  [/\b(?:pensacola|destin|panama city beach)\b/i, "America/Chicago"],
];

// "…, QC, G1R2B5 Canada" / "…, ON M5T 1A1" / "Chicago, IL 60666".
const ADDRESS_CODE_RE = /,\s*([A-Z]{2}),?\s*(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)\b/;

function lastNamed(table: Array<[RegExp, string]>, text: string): string | null {
  let best: { index: number; zone: string } | null = null;
  for (const [re, zone] of table) {
    for (const m of text.matchAll(re)) {
      if (best == null || (m.index ?? 0) >= best.index) best = { index: m.index ?? 0, zone };
    }
  }
  return best && isValidZone(best.zone) ? best.zone : null;
}

const validZones = new Map<string, boolean>();
export function isValidZone(zone: string): boolean {
  let ok = validZones.get(zone);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: zone });
      ok = true;
    } catch {
      ok = false;
    }
    validZones.set(zone, ok);
  }
  return ok;
}

export function zoneFromText(text: string | null | undefined, opts: { airports?: boolean } = {}): string | null {
  if (!text) return null;
  const pick = (z: string | undefined): string | null => (z && isValidZone(z) ? z : null);
  const t = text.replace(ENCLAVES, " ");
  for (const [re, zone] of STATE_EXCEPTIONS) if (re.test(t)) return pick(zone);
  const addr = ADDRESS_CODE_RE.exec(t);
  if (addr?.[1]) {
    const z = pick(CA_PROVINCES[addr[1]] ?? US_STATES[addr[1]]);
    if (z) return z;
  }
  if (opts.airports) {
    for (const m of t.matchAll(/\b([A-Z]{3})\b/g)) {
      const z = pick(AIRPORTS[m[1] ?? ""]);
      if (z) return z;
    }
  }
  return lastNamed(CITIES, t) ?? (DINING_HINT.test(t) ? null : lastNamed(COUNTRIES, t));
}

export type ZonedSegmentLike = { type: string; title: string; startLabel: string; endLabel: string; address: string | null };

// Departure and arrival zones: a leg (flight / train / transfer, or any
// "A → B" title) can end in another zone than it starts; a stay or an
// activity has one place.
export function segmentZones(seg: ZonedSegmentLike): { start: string | null; end: string | null } {
  const air = seg.type === "flight";
  const isLeg = air || seg.type === "train" || seg.type === "bus" || seg.type === "ferry" || seg.type === "manual" || seg.type === "gap" || /→|->/.test(seg.title);
  if (isLeg) {
    const [from = "", to = ""] = seg.title.split(/→|->/);
    const start = zoneFromText(seg.startLabel, { airports: air }) ?? zoneFromText(from, { airports: air }) ?? zoneFromText(seg.address, { airports: air });
    const end = zoneFromText(seg.endLabel, { airports: air }) ?? zoneFromText(to, { airports: air }) ?? start;
    return { start, end };
  }
  const zone = zoneFromText(seg.address) ?? zoneFromText(seg.title) ?? zoneFromText(seg.startLabel);
  return { start: zone, end: zone };
}

export function deviceZone(): string | null {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return z && isValidZone(z) ? z : null;
  } catch {
    return null;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function partsIn(zone: string, instant: number): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(zone, f);
  }
  const parts = f.formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute"), s: get("second") };
}

// Milliseconds the zone is ahead of UTC at that instant.
function offsetAt(zone: string, instant: number): number {
  const p = partsIn(zone, instant);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

// The instant of a local wall-clock "YYYY-MM-DDTHH:MM" in `zone`; with no
// zone, the phone's own zone. Null for a date-only or malformed value.
export function wallClockInstant(local: string, zone: string | null): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  if (!zone || !isValidZone(zone)) {
    const t = new Date(y, mo - 1, d, h, mi).getTime();
    return Number.isNaN(t) ? null : t;
  }
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  // Candidates from the offsets in force a day before and a day after (a
  // day, not half: zones reach UTC+14): the same instant normally. Across a
  // DST change, the candidate whose wall clock reads back as asked wins (the
  // earlier one for a repeated autumn hour); a spring-forward gap time moves
  // forward, as Date() does.
  const candidates = [asUtc - offsetAt(zone, asUtc - 86400000), asUtc - offsetAt(zone, asUtc + 86400000)].sort((a, b) => a - b);
  const matches = candidates.filter((t) => {
    const p = partsIn(zone, t);
    return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi;
  });
  return matches[0] ?? candidates[candidates.length - 1]!;
}

export function clockIn(zone: string, instant: number): string {
  const p = partsIn(zone, instant);
  return `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
}

export function dateIn(zone: string, instant: number): string {
  const p = partsIn(zone, instant);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

// Short name of a zone for "“there / home”" labels.
const ZONE_NAMES: Record<string, string> = {
  get "America/Chicago"() { return tr("Central", "美中"); }, get "America/New_York"() { return tr("Eastern", "美东"); }, get "America/Toronto"() { return tr("Toronto", "加东"); }, get "America/Vancouver"() { return tr("Vancouver", "温哥华"); },
  get "America/Los_Angeles"() { return tr("Pacific", "美西"); }, get "America/Denver"() { return tr("Mountain", "美国山区"); }, get "America/Phoenix"() { return tr("Phoenix", "凤凰城"); }, get "Pacific/Honolulu"() { return tr("Hawaii", "夏威夷"); },
  get "Asia/Tokyo"() { return tr("Tokyo", "东京"); }, get "Asia/Shanghai"() { return tr("Beijing", "北京"); }, get "Asia/Hong_Kong"() { return tr("Hong Kong", "香港"); }, get "Asia/Taipei"() { return tr("Taipei", "台北"); }, get "Asia/Seoul"() { return tr("Seoul", "首尔"); },
  get "Asia/Singapore"() { return tr("Singapore", "新加坡"); }, get "Asia/Bangkok"() { return tr("Bangkok", "曼谷"); }, get "Europe/London"() { return tr("London", "伦敦"); }, get "Europe/Paris"() { return tr("Paris", "巴黎"); }, get "Europe/Berlin"() { return tr("Berlin", "柏林"); },
  get "Europe/Rome"() { return tr("Rome", "罗马"); }, get "Europe/Madrid"() { return tr("Madrid", "马德里"); }, get "Australia/Sydney"() { return tr("Sydney", "悉尼"); },
};
export function zoneLabel(zone: string): string {
  return ZONE_NAMES[zone] ?? zone.split("/").pop()?.replace(/_/g, " ") ?? zone;
}

// The local currency of a zone, for trip expenses defaults.
const ZONE_CURRENCY: Array<[RegExp, string]> = [
  [/^America\/(Toronto|Vancouver|Edmonton|Winnipeg|Regina|Halifax|Moncton|St_Johns|Whitehorse|Yellowknife|Iqaluit)$/, "CAD"],
  [/^America\/(Mexico_City|Cancun|Mazatlan|Monterrey|Tijuana)$/, "MXN"],
  [/^Asia\/Tokyo$/, "JPY"], [/^Asia\/Shanghai$/, "CNY"], [/^Asia\/Hong_Kong$/, "HKD"], [/^Asia\/Macau$/, "MOP"],
  [/^Asia\/Taipei$/, "TWD"], [/^Asia\/Seoul$/, "KRW"], [/^Asia\/Singapore$/, "SGD"], [/^Asia\/Bangkok$/, "THB"],
  [/^Asia\/Kuala_Lumpur$/, "MYR"], [/^Asia\/Ho_Chi_Minh$/, "VND"], [/^Asia\/(Makassar|Jakarta)$/, "IDR"], [/^Asia\/Dubai$/, "AED"],
  [/^Europe\/London$/, "GBP"], [/^Europe\/Zurich$/, "CHF"], [/^Europe\/(Copenhagen)$/, "DKK"], [/^Europe\/Stockholm$/, "SEK"],
  [/^Europe\/Oslo$/, "NOK"], [/^Europe\/Prague$/, "CZK"], [/^Europe\/Budapest$/, "HUF"], [/^Europe\/Warsaw$/, "PLN"],
  [/^Europe\/Istanbul$/, "TRY"], [/^Atlantic\/Reykjavik$/, "ISK"], [/^Europe\//, "EUR"],
  [/^Australia\//, "AUD"], [/^Pacific\/Auckland$/, "NZD"],
];
export function currencyForZone(zone: string | null): string {
  if (!zone) return "USD";
  for (const [re, cur] of ZONE_CURRENCY) if (re.test(zone)) return cur;
  return "USD";
}

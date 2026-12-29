import { describe, expect, test } from "bun:test";
import {
  cancelTargets,
  describeChanges,
  findSameBooking,
  flightCodeOf,
  hotelCoreEq,
  hotelNameTokens,
  isTransportType,
  kindCompatible,
  normalizeCity,
  renumberService,
  normalizeSegmentTitle,
  sameCity,
  sameSegmentIdentity,
  scheduleChanges,
  type SegmentIdentity,
} from "../../server/src/identity";

const seg = (over: Partial<SegmentIdentity> & Pick<SegmentIdentity, "type" | "title" | "startAt">): SegmentIdentity => ({
  subtitle: "",
  endAt: null,
  bookingRef: null,
  sourceMessageId: null,
  ...over,
});

const outbound = seg({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada", startAt: "2027-03-10T11:35", endAt: "2027-03-10T16:25", bookingRef: "REF001", sourceMessageId: "m1" });
const connection = seg({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "AC 1830 · Air Canada", startAt: "2027-03-10T19:00", endAt: "2027-03-10T20:05", bookingRef: "REF001", sourceMessageId: "m1" });
const returnLeg = seg({ type: "flight", title: "蒙特利尔 YUL → 芝加哥 ORD", subtitle: "AC 641 · Air Canada", startAt: "2027-03-16T08:00", endAt: "2027-03-16T11:20", bookingRef: "REF001", sourceMessageId: "m1" });
const hotel = seg({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H-777", sourceMessageId: "h1" });

describe("city names", () => {
  test("the same city matches across languages, accents and suffixes", () => {
    expect(sameCity("Québec City", "魁北克城")).toBe(true);
    expect(sameCity("魁北克", "Quebec City")).toBe(true);
    expect(sameCity("Tokyo", "东京")).toBe(true);
    expect(sameCity("Montréal", "蒙特利尔")).toBe(true);
    expect(sameCity("芝加哥 ORD · Terminal E", "Chicago")).toBe(true);
  });
  test("different cities do not match, and an unknown name never matches", () => {
    expect(sameCity("Toronto", "蒙特利尔")).toBe(false);
    expect(sameCity("", "蒙特利尔")).toBe(false);
    expect(sameCity("New York", "York")).toBe(false);
  });
  test("a city name is only recognized as a whole word", () => {
    expect(normalizeCity("Romeoville")).toBe("romeoville");
    expect(normalizeSegmentTitle("The New Yorker")).toBe("thenewyorker");
  });
});

describe("unchanged bookings", () => {
  test("a restyled title in the other language is still the same booking", () => {
    const again = seg({ ...outbound, title: "AC640 Chicago → Montreal", sourceMessageId: "m1" });
    expect(sameSegmentIdentity(outbound, again)).toBe(true);
  });
  test("two legs of one booking are never the same record", () => {
    expect(sameSegmentIdentity(outbound, connection)).toBe(false);
  });
  test("a train stored under the old catch-all type matches the same booking typed as a train", () => {
    const legacy = seg({ type: "manual", title: "魁北克城 QBEC → 蒙特利尔 MTRL", startAt: "2027-03-13T08:06", bookingRef: "VIA123" });
    const rescanned = seg({ type: "train", title: "魁北克城 → 蒙特利尔", startAt: "2027-03-13T08:06", bookingRef: "VIA123" });
    expect(sameSegmentIdentity(legacy, rescanned)).toBe(true);
  });
  test("a hotel never matches a non-hotel record", () => {
    const dinner = seg({ type: "restaurant", title: "Hotel NOA Quebec", startAt: hotel.startAt, bookingRef: "H-777" });
    expect(sameSegmentIdentity(hotel, dinner)).toBe(false);
  });
  test("one stay confirmed by the platform and by the hotel is the same stay", () => {
    const platform = seg({ type: "hotel", title: "Brisson Hotel · 蒙特利尔", startAt: "2027-03-13T15:00", endAt: "2027-03-15T11:00", bookingRef: "72000000000001" });
    const direct = seg({ type: "hotel", title: "Brisson Hotel · 酒店直发入住确认", startAt: "2027-03-13T16:00", endAt: "2027-03-15T11:00", bookingRef: "10000001" });
    expect(sameSegmentIdentity(platform, direct)).toBe(true);
    expect(hotelCoreEq("Hotel NOA Quebec", "Hotel NOA Quebec, a Tribute Portfolio Hotel")).toBe(true);
  });
  test("a chain's brand alone does not make two of its hotels the same hotel", () => {
    expect(hotelCoreEq("Hilton Toronto", "Hilton Garden Inn Toronto Downtown")).toBe(false);
    expect(hotelCoreEq("Marriott Montreal", "Marriott Montreal Chateau Champlain")).toBe(false);
    expect(hotelCoreEq("Hilton Toronto", "Hilton Toronto Hotel")).toBe(true);
    expect(hotelCoreEq("Fairmont Banff Springs", "Fairmont Banff Springs Hotel & Spa")).toBe(true);
  });
  test("a hotel named after a city keeps its name", () => {
    expect(hotelNameTokens("Paris Las Vegas Hotel")).toEqual(["paris", "las", "vegas"]);
    expect(hotelCoreEq("Paris Las Vegas Hotel", "Paris Las Vegas")).toBe(true);
    expect(hotelCoreEq("Paris Las Vegas Hotel", "The Venetian Las Vegas")).toBe(false);
  });
});

describe("finding the booking a newer email is about", () => {
  const stored = [outbound, connection, returnLeg, hotel];

  test("a schedule change keeps pointing at its own leg, whatever the title looks like", () => {
    const sameStyle = seg({ ...outbound, startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25", sourceMessageId: "m2" });
    const restyled = seg({ ...sameStyle, title: "Air Canada AC640 Chicago to Montreal (schedule change)" });
    expect(findSameBooking(stored, sameStyle)).toBe(outbound);
    expect(findSameBooking(stored, restyled)).toBe(outbound);
  });
  test("a flight moved to another day is matched by its number", () => {
    const moved = seg({ ...outbound, startAt: "2027-03-11T11:35", endAt: "2027-03-11T16:25", sourceMessageId: "m2" });
    expect(findSameBooking(stored, moved)).toBe(outbound);
  });
  test("a leg that is not stored yet is a new booking, not a change to another leg", () => {
    const onlyOutbound = [outbound];
    expect(findSameBooking(onlyOutbound, connection)).toBeNull();
    expect(findSameBooking(onlyOutbound, returnLeg)).toBeNull();
  });
  test("a return leg without a flight number is not mistaken for the outbound", () => {
    const out = seg({ type: "train", title: "魁北克城 → 蒙特利尔", startAt: "2027-03-13T08:06", bookingRef: "VIA9" });
    const back = seg({ type: "train", title: "蒙特利尔 → 魁北克城", startAt: "2027-03-15T17:00", bookingRef: "VIA9" });
    expect(findSameBooking([out], back)).toBeNull();
  });
  test("a hotel whose dates moved is matched by its reference", () => {
    const moved = seg({ ...hotel, startAt: "2027-03-11T16:00", endAt: "2027-03-14T12:00", sourceMessageId: "h2" });
    expect(findSameBooking(stored, moved)).toBe(hotel);
  });
  test("a booking with no route (a tour) moved to another day is matched by its reference", () => {
    const tour = seg({ type: "activity", title: "老城徒步导览", startAt: "2027-03-11T10:00", bookingRef: "TOUR5" });
    const moved = seg({ ...tour, startAt: "2027-03-12T10:00" });
    expect(findSameBooking([tour], moved)).toBe(tour);
  });
  test("the same flight number on the same day matches without a reference", () => {
    const noRef = seg({ type: "flight", title: "Chicago → Montreal", subtitle: "AC640", startAt: "2027-03-10T13:35" });
    expect(findSameBooking(stored, noRef)).toBe(outbound);
  });
  test("an unrelated booking matches nothing", () => {
    const other = seg({ type: "flight", title: "芝加哥 → 东京", subtitle: "NH 173", startAt: "2027-05-01T10:00", bookingRef: "ZZZ999" });
    expect(findSameBooking(stored, other)).toBeNull();
  });
});

describe("flight numbers", () => {
  test("are read as written", () => {
    expect(flightCodeOf("AC 640 · Air Canada")).toBe("AC640");
    expect(flightCodeOf("UA1259")).toBe("UA1259");
    expect(flightCodeOf("JetBlue B6 123")).toBe("B6123");
    expect(flightCodeOf("AC 0640")).toBe("AC640");
    expect(flightCodeOf("Aeromexico AM 58 to Cancún")).toBe("AM58");
  });
  test("ordinary words and times are not flight numbers", () => {
    expect(flightCodeOf("Departs at 08:06")).toBeNull();
    expect(flightCodeOf("DEPARTS AT 08:06")).toBeNull();
    expect(flightCodeOf("11:35 AM 20 May")).toBeNull();
    expect(flightCodeOf("VIA Rail 35")).toBeNull();
    expect(flightCodeOf("芝加哥 ORD → 蒙特利尔 YUL")).toBeNull();
    expect(flightCodeOf("May 20 2027")).toBeNull();
  });
  test("aircraft types and train numbers are not flight numbers", () => {
    expect(flightCodeOf("A220-300 · AC 640")).toBe("AC640");
    expect(flightCodeOf("B737-800 AC 640")).toBe("AC640");
    expect(flightCodeOf("E175 · UA 4411")).toBe("UA4411");
    expect(flightCodeOf("A320")).toBeNull();
    // No flight is numbered 00: "Q400" is the aircraft.
    expect(flightCodeOf("Q400 · AC 8905")).toBe("AC8905");
    expect(flightCodeOf("Dash 8 Q400")).toBeNull();
    // A train number reads as written, so two of them never collide (trains are matched by route, not by number).
    expect(flightCodeOf("G102")).not.toBe(flightCodeOf("G1002 北京南 → 上海虹桥"));
  });
  test("carrier codes with a digit are read with or without a space", () => {
    expect(flightCodeOf("9C8515 · 春秋航空")).toBe("9C8515");
    expect(flightCodeOf("B6123")).toBe("B6123");
    expect(flightCodeOf("3U8888 成都 → 北京")).toBe("3U8888");
    expect(flightCodeOf("B6 123")).toBe("B6123");
  });
  test("a number is rewritten in place, keeping how it was written", () => {
    expect(renumberService("AC 640 · Air Canada · 经济舱", "AC640", "AC642")).toBe("AC 642 · Air Canada · 经济舱");
    expect(renumberService("AC640 芝加哥 → 蒙特利尔", "AC640", "AC642")).toBe("AC642 芝加哥 → 蒙特利尔");
    expect(renumberService("AC 6401", "AC640", "AC642")).toBe("AC 6401");
  });
});

describe("types that can be the same booking", () => {
  test("only like with like, plus what the older catch-all types stood for", () => {
    expect(kindCompatible("flight", "flight")).toBe(true);
    expect(kindCompatible("manual", "train")).toBe(true);
    expect(kindCompatible("manual", "flight")).toBe(true);
    expect(kindCompatible("activity", "restaurant")).toBe(true);
    expect(kindCompatible("train", "bus")).toBe(true);
    expect(kindCompatible("flight", "car")).toBe(false);
    expect(kindCompatible("flight", "train")).toBe(false);
    expect(kindCompatible("hotel", "activity")).toBe(false);
    expect(kindCompatible("restaurant", "car")).toBe(false);
  });
});

describe("what a cancellation notice covers", () => {
  const legs = [outbound, connection, returnLeg];
  const notice = (over: Partial<SegmentIdentity>): SegmentIdentity => seg({ type: "flight", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "REF001", ...over });
  test("everything under its reference, or the one flight it names", () => {
    expect(cancelTargets([...legs, hotel], notice({}))).toEqual(legs);
    expect(cancelTargets(legs, notice({ subtitle: "AC 1830" }))).toEqual([connection]);
    expect(cancelTargets(legs, notice({ bookingRef: "ref-001" }))).toEqual(legs);
  });
  test("nothing stored under another reference, however alike", () => {
    expect(cancelTargets(legs, notice({ bookingRef: "OTHER9", subtitle: "AC 640", startAt: "2027-03-10T11:35" }))).toEqual([]);
    expect(cancelTargets([hotel], seg({ type: "hotel", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", endAt: "2027-03-13", bookingRef: "H-OLD" }))).toEqual([]);
  });
  test("the hotel it names when one reference covers several", () => {
    const other = seg({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", bookingRef: "H-777" });
    expect(cancelTargets([hotel, other], seg({ type: "hotel", title: "Your booking was cancelled - Le Cormier Hotel Toronto", startAt: "2027-03-15", bookingRef: "H-777" }))).toEqual([other]);
    expect(cancelTargets([hotel, other], seg({ type: "hotel", title: "预订已取消", startAt: "2027-03-10", bookingRef: "H-777" }))).toEqual([hotel, other]);
  });
  test("a booking stored without a reference, by what and when it is", () => {
    const typed = seg({ type: "manual", title: "魁北克城 → 蒙特利尔", startAt: "2027-03-13T08:06" });
    expect(cancelTargets([typed], seg({ type: "train", title: "魁北克城 → 蒙特利尔 预订已取消", startAt: "2027-03-13", bookingRef: "VIA5" }))).toEqual([typed]);
    expect(cancelTargets([typed], seg({ type: "train", title: "魁北克城 → 蒙特利尔 预订已取消", startAt: "2027-03-14", bookingRef: "VIA5" }))).toEqual([]);
  });
});

describe("what changed", () => {
  test("a moved departure and arrival are reported with old and new values", () => {
    const changes = scheduleChanges(outbound, { type: "flight", startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25" });
    expect(changes.map((c) => c.field)).toEqual(["startAt", "endAt"]);
    expect(describeChanges(changes)).toBe("出发 / 开始 3月10日 11:35 → 3月10日 13:35；到达 / 结束 3月10日 16:25 → 3月10日 18:25");
  });
  test("a restated time with no change, or a statement without a time, changes nothing", () => {
    expect(scheduleChanges(outbound, { type: "flight", startAt: "2027-03-10T11:35", endAt: null })).toEqual([]);
    expect(scheduleChanges(outbound, { type: "flight", startAt: "2027-03-10", endAt: null })).toEqual([]);
  });
  test("hotels compare dates only", () => {
    expect(scheduleChanges(hotel, { type: "hotel", startAt: "2027-03-10T15:00", endAt: "2027-03-13T11:00" })).toEqual([]);
    const moved = scheduleChanges(hotel, { type: "hotel", startAt: "2027-03-11T16:00", endAt: "2027-03-14T12:00" });
    expect(describeChanges(moved)).toBe("入住 3月10日 → 3月11日；退房 3月13日 → 3月14日");
  });
});

describe("segment types", () => {
  test("only legs count as transport", () => {
    for (const t of ["flight", "train", "bus", "ferry", "manual"]) expect(isTransportType(t)).toBe(true);
    for (const t of ["car", "restaurant", "activity", "hotel", "gap"]) expect(isTransportType(t)).toBe(false);
  });
});

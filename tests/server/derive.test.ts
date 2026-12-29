import { describe, expect, test } from "bun:test";
import { deriveChecklist, deriveGaps, legCities, parseCancelDeadline, stayCity, type DerivSegment } from "../../server/src/derive";

let nextId = 1;
const seg = (over: Partial<DerivSegment> & Pick<DerivSegment, "type" | "title" | "startAt">): DerivSegment => ({
  id: nextId++,
  subtitle: "",
  endAt: null,
  address: null,
  bookingRef: null,
  provider: "",
  detailText: "",
  alertText: null,
  isPlan: false,
  status: "confirmed",
  city: "",
  fromCity: "",
  toCity: "",
  cancelBy: null,
  ...over,
});

const TODAY = "2027-02-01";
const trip = { startDate: "2027-03-10", endDate: "2027-03-16" };

// The shape of a typical trip: fly out, three hotels in
// three cities, nothing booked in between or back — as the confirmations
// state it (addresses and route titles, no extra place fields).
function threeCityTrip(): DerivSegment[] {
  return [
    seg({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada", startAt: "2027-03-10T11:35", endAt: "2027-03-10T16:25", bookingRef: "REF001", alertText: "座位未选 · 建议提前选座" }),
    seg({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "AC 1830 · Air Canada Rouge", startAt: "2027-03-10T19:00", endAt: "2027-03-10T20:05", bookingRef: "REF001", alertText: "座位未选" }),
    seg({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", address: "100 rue du Marché, Québec City, QC, G1R2B5 Canada", bookingRef: "H1", detailText: "2 位成人 · 押金 CAD 200 · 电话 1 (418) 555-0142", alertText: "免费取消至 3月8日 16:00 · 逾期收首晚+税" }),
    seg({ type: "hotel", title: "Brisson Hotel · 蒙特利尔", startAt: "2027-03-13T15:00", endAt: "2027-03-15T11:00", address: "12 Rue des Érables, Montréal, QC, H2X 1Y4 Canada", bookingRef: "H2", alertText: "免费取消至 3月10日 15:00" }),
    seg({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", address: "40 Linden St, Toronto, ON, M5T1A1 Canada", bookingRef: "H3" }),
  ];
}

describe("places", () => {
  test("a stay's city comes from its address, the last city named winning", () => {
    expect(stayCity({ city: "", title: "Hotel NOA Quebec", address: "100 rue du Marché, Québec City, QC, G1R2B5 Canada" })).toBe("魁北克城");
    expect(stayCity({ city: "", title: "Hotel", address: "12 Paris Ave, Chicago, TX 77002, USA" })).toBe("芝加哥");
    expect(stayCity({ city: "", title: "The Inn", address: "100 Main St, Savannah, GA 31401, USA" })).toBe("Savannah");
    expect(stayCity({ city: "京都", title: "Hotel", address: "somewhere in Tokyo" })).toBe("京都");
    expect(stayCity({ city: "", title: "Cozy Cabin", address: null })).toBe("");
  });
  test("a street named after a city is not that city", () => {
    expect(stayCity({ city: "", title: "Hyatt Regency Jersey City", address: "100 Washington St, Jersey City, NJ 07302, USA" })).toBe("Jersey City");
    expect(stayCity({ city: "", title: "Hotel", address: "12 Chicago Street, New York, NY 10012" })).toBe("纽约");
    expect(stayCity({ city: "", title: "和平饭店", address: "上海市黄浦区南京东路20号" })).toBe("上海");
    expect(stayCity({ city: "", title: "Hotel", address: "100 Washington St" })).toBe("");
  });
  test("a province or state named after the city is not the city", () => {
    expect(stayCity({ city: "", title: "Hotel", address: "1228 Sherbrooke St W, Montréal, Québec H3G 1H6, Canada" })).toBe("蒙特利尔");
    expect(stayCity({ city: "", title: "Hotel", address: "1 Place Ville Marie, Montréal (Québec) H3B 4A5" })).toBe("蒙特利尔");
    expect(stayCity({ city: "", title: "Hotel", address: "900 Boulevard René-Lévesque, Montréal, Québec, Canada" })).toBe("蒙特利尔");
    expect(stayCity({ city: "", title: "Hotel", address: "1900 5th Ave, Seattle, Washington 98101" })).toBe("西雅图");
    expect(stayCity({ city: "", title: "Hotel", address: "8 Whiteman St, Melbourne, Victoria 3006" })).toBe("墨尔本");
    // On its own, the same name is the city.
    expect(stayCity({ city: "", title: "Hotel", address: "700 14th St NW, Washington, DC 20005" })).toBe("华盛顿");
    expect(stayCity({ city: "", title: "Hotel", address: "100 rue du Marché, Québec City, Québec, Canada" })).toBe("魁北克城");
  });
  test("a city followed by its postal code is still the city", () => {
    expect(stayCity({ city: "", title: "Hotel", address: "2 Sukhumvit Soi 13, Bangkok 10110, Thailand" })).toBe("曼谷");
    expect(stayCity({ city: "", title: "Hotel", address: "40 Linden St, Toronto M5T1A1" })).toBe("多伦多");
    expect(stayCity({ city: "", title: "Hotel", address: "350 5th Ave, New York 10118" })).toBe("纽约");
    expect(stayCity({ city: "", title: "Hotel", address: "Blvd. Kukulcan Km 9, Cancún 77500" })).toBe("坎昆");
    expect(stayCity({ city: "", title: "Hotel", address: "Jalan Sultan Ismail, Kuala Lumpur 50450" })).toBe("吉隆坡");
  });
  test("a Chinese place name that merely starts like a street is still the place", () => {
    expect(stayCity({ city: "", title: "威尼斯人", address: "澳门路氹金光大道 威尼斯人" })).toBe("澳门");
    expect(stayCity({ city: "", title: "酒店", address: "北京市朝阳区上海路 8 号" })).toBe("北京");
  });
  test("a leg's ends come from its place fields, else its route title", () => {
    expect(legCities({ fromCity: "", toCity: "", title: "芝加哥 ORD → 蒙特利尔 YUL" })).toEqual({ from: "芝加哥", to: "蒙特利尔" });
    expect(legCities({ fromCity: "Chicago", toCity: "Tokyo", title: "NH 173" })).toEqual({ from: "Chicago", to: "Tokyo" });
    expect(legCities({ fromCity: "", toCity: "", title: "AC 640" })).toEqual({ from: "", to: "" });
  });
});

describe("gaps", () => {
  test("three hotels in three cities with only the flight out: two moves and the way home", () => {
    const gaps = deriveGaps(trip, threeCityTrip(), TODAY);
    expect(gaps.map((g) => g.title)).toEqual(["魁北克城 → 蒙特利尔 · 交通待补", "蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"]);
    expect(gaps.map((g) => g.startAt)).toEqual(["2027-03-13T12:00", "2027-03-15T11:00", "2027-03-16T12:00"]);
    expect(gaps[0]?.startLabel).toBe("3月13日 12:00 魁北克城 退房后出发");
    expect(gaps[0]?.endLabel).toBe("当天 15:00 起可入住 蒙特利尔 的酒店");
    expect(new Set(gaps.map((g) => g.autoKey)).size).toBe(3);
  });

  test("booking a leg removes exactly its gap", () => {
    const segs = threeCityTrip();
    segs.push(seg({ type: "train", title: "魁北克城 QBEC → 蒙特利尔 MTRL", startAt: "2027-03-13T08:06", endAt: "2027-03-13T11:26" }));
    expect(deriveGaps(trip, segs, TODAY).map((g) => g.kind)).toEqual(["move", "return"]);
    segs.push(seg({ type: "manual", title: "VIA Rail 57", startAt: "2027-03-15T08:46", fromCity: "Montréal", toCity: "Toronto" }));
    segs.push(seg({ type: "flight", title: "多伦多 YYZ → 芝加哥 ORD", subtitle: "AC 715", startAt: "2027-03-16T14:10" }));
    expect(deriveGaps(trip, segs, TODAY)).toEqual([]);
  });

  test("a dinner on the travel day is not a leg; a rental car held over the move is how one gets there", () => {
    const dinner = seg({ type: "restaurant", title: "La Bûche", startAt: "2027-03-13T19:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), dinner], TODAY)).toHaveLength(3);
    // Picked up on the 13th and returned on the 14th: the first move is a drive, the second is not.
    const shortRental = seg({ type: "car", title: "Hertz 租车", startAt: "2027-03-13T09:00", endAt: "2027-03-14T09:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), shortRental], TODAY).map((g) => g.title)).toEqual(["蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"]);
    // No return time stated: held to the end of the trip. The way home is still not a drive.
    const openRental = seg({ type: "car", title: "Hertz 租车", startAt: "2027-03-13T09:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), openRental], TODAY).map((g) => g.kind)).toEqual(["return"]);
  });

  test("a car picked up where one is going, after setting off, or given back before leaving does not make the move a drive", () => {
    const expected = ["魁北克城 → 蒙特利尔 · 交通待补", "蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"];
    // Collected in Toronto on the day of arriving there.
    const atDestination = seg({ type: "car", title: "Hertz · Toronto", startAt: "2027-03-15", endAt: "2027-03-16", city: "多伦多" });
    expect(deriveGaps(trip, [...threeCityTrip(), atDestination], TODAY).map((g) => g.title)).toEqual(expected);
    // Collected in Montréal at 17:00, after the trip there was made.
    const afterArriving = seg({ type: "car", title: "Hertz · Montréal", startAt: "2027-03-13T17:00", endAt: "2027-03-14T17:00", city: "蒙特利尔" });
    expect(deriveGaps(trip, [...threeCityTrip(), afterArriving], TODAY).map((g) => g.title)).toEqual(expected);
    // Collected an hour after checking out and returned in the next city: that is the drive.
    const afterCheckout = seg({ type: "car", title: "Hertz", startAt: "2027-03-13T13:00", endAt: "2027-03-13T18:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), afterCheckout], TODAY).map((g) => g.title)).toEqual(expected.slice(1));
    // Given back at 09:00 on the day of checking out at noon.
    const givenBack = seg({ type: "car", title: "Hertz", startAt: "2027-03-10T21:00", endAt: "2027-03-13T09:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), givenBack], TODAY).map((g) => g.title)).toEqual(expected);
  });

  test("flying in, renting a car and driving between two towns raises no missing leg", () => {
    const roadTrip = [
      seg({ type: "flight", title: "芝加哥 ORD → 卡尔加里 YYC", subtitle: "AC 300", startAt: "2027-03-10T09:00", endAt: "2027-03-10T12:30" }),
      seg({ type: "car", title: "Hertz · 卡尔加里机场", startAt: "2027-03-10T13:00", endAt: "2027-03-16T10:00" }),
      seg({ type: "hotel", title: "Fairmont Banff Springs", startAt: "2027-03-10T16:00", endAt: "2027-03-13T11:00", city: "班夫" }),
      seg({ type: "hotel", title: "Jasper Park Lodge", startAt: "2027-03-13T16:00", endAt: "2027-03-16T11:00", city: "贾斯珀" }),
      seg({ type: "flight", title: "卡尔加里 YYC → 芝加哥 ORD", subtitle: "AC 301", startAt: "2027-03-16T14:00", endAt: "2027-03-16T19:10" }),
    ];
    expect(deriveGaps(trip, roadTrip, TODAY)).toEqual([]);
  });

  test("a day out and back does not stand in for the move to the next city", () => {
    const out = seg({ type: "ferry", title: "魁北克城 → 莱维", startAt: "2027-03-12T10:00", endAt: "2027-03-12T10:20" });
    const back = seg({ type: "ferry", title: "莱维 → 魁北克城", startAt: "2027-03-12T17:00", endAt: "2027-03-12T17:20" });
    expect(deriveGaps(trip, [...threeCityTrip(), out, back], TODAY).map((g) => g.kind)).toEqual(["move", "move", "return"]);
    // The same on the checkout day itself.
    const outLate = { ...out, id: 901, startAt: "2027-03-13T08:00", endAt: "2027-03-13T08:20" };
    const backLate = { ...back, id: 902, startAt: "2027-03-13T10:00", endAt: "2027-03-13T10:20" };
    expect(deriveGaps(trip, [...threeCityTrip(), outLate, backLate], TODAY).map((g) => g.kind)).toEqual(["move", "move", "return"]);
    // A leg out of the city on the day, with nothing coming back, is the way onward (an airport one town over).
    const onward = seg({ type: "bus", title: "魁北克城 → 多瓦尔", startAt: "2027-03-13T13:00" });
    expect(deriveGaps(trip, [...threeCityTrip(), onward], TODAY).map((g) => g.title)).toEqual(["蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"]);
  });

  test("a flight home just after midnight, or an outbound that states no arrival, leaves no night without a bed", () => {
    const lateFlight = [
      seg({ type: "flight", title: "芝加哥 → 东京", startAt: "2027-03-10T10:00", endAt: "2027-03-11T14:00" }),
      seg({ type: "hotel", title: "Hotel A", startAt: "2027-03-11T15:00", endAt: "2027-03-16T11:00", city: "东京" }),
      seg({ type: "flight", title: "东京 → 芝加哥", startAt: "2027-03-17T00:05" }),
    ];
    expect(deriveGaps({ startDate: "2027-03-10", endDate: "2027-03-17" }, lateFlight, TODAY)).toEqual([]);
    const noArrival = [
      seg({ type: "flight", title: "芝加哥 → 伦敦", startAt: "2027-03-10T19:00" }),
      seg({ type: "hotel", title: "Hotel L", startAt: "2027-03-11T15:00", endAt: "2027-03-15T11:00", city: "伦敦" }),
      seg({ type: "flight", title: "伦敦 → 芝加哥", startAt: "2027-03-15T12:00" }),
    ];
    expect(deriveGaps(trip, noArrival, TODAY)).toEqual([]);
    // A flight home the next afternoon does leave a night open.
    const nextDay = [lateFlight[0] as DerivSegment, lateFlight[1] as DerivSegment, seg({ type: "flight", title: "东京 → 芝加哥", startAt: "2027-03-17T15:00" })];
    expect(deriveGaps({ startDate: "2027-03-10", endDate: "2027-03-17" }, nextDay, TODAY).map((g) => g.autoKey)).toEqual(["gap:stay:2027-03-16:2027-03-17"]);
  });

  test("a lodging gap of several nights stays, under the same key, until its last night has passed", () => {
    const segs = [
      seg({ type: "flight", title: "芝加哥 → 东京", startAt: "2027-03-10T10:00", endAt: "2027-03-11T14:00" }),
      seg({ type: "hotel", title: "Hotel A", startAt: "2027-03-11T15:00", endAt: "2027-03-13T11:00", city: "东京" }),
      seg({ type: "hotel", title: "Hotel B", startAt: "2027-03-17T15:00", endAt: "2027-03-19T11:00", city: "东京" }),
      seg({ type: "flight", title: "东京 → 芝加哥", startAt: "2027-03-19T17:00" }),
    ];
    const long = { startDate: "2027-03-10", endDate: "2027-03-19" };
    for (const day of ["2027-02-01", "2027-03-13", "2027-03-14", "2027-03-16"]) {
      expect(deriveGaps(long, segs, day).map((g) => [g.autoKey, g.dateLabel])).toEqual([["gap:stay:2027-03-13:2027-03-17", "3月13日 – 3月17日 · 4 晚"]]);
    }
    expect(deriveGaps(long, segs, "2027-03-17")).toEqual([]);
  });

  test("a cancelled leg leaves its gap open again", () => {
    const segs = threeCityTrip();
    segs.push(seg({ type: "train", title: "魁北克城 → 蒙特利尔", startAt: "2027-03-13T08:06", status: "cancelled" }));
    expect(deriveGaps(trip, segs, TODAY)).toHaveLength(3);
  });

  test("no gaps for a trip with no booked leg, a trip still being planned, or a trip that is over", () => {
    const hotelsOnly = threeCityTrip().filter((s) => s.type === "hotel");
    expect(deriveGaps(trip, hotelsOnly, TODAY)).toEqual([]);
    const planning = [...threeCityTrip(), seg({ type: "flight", title: "多伦多 → 芝加哥", startAt: "2027-03-16T16:00", isPlan: true })];
    expect(deriveGaps(trip, planning, TODAY)).toEqual([]);
    expect(deriveGaps(trip, threeCityTrip(), "2027-03-20")).toEqual([]);
  });

  test("mid-trip, only what is still ahead is listed", () => {
    expect(deriveGaps(trip, threeCityTrip(), "2027-03-14").map((g) => g.kind)).toEqual(["move", "return"]);
  });

  test("two hotels in the same city, or a stay whose city is unknown, give no move", () => {
    const sameCity = [
      seg({ type: "flight", title: "芝加哥 → 东京", startAt: "2027-03-10T10:00", endAt: "2027-03-11T14:00" }),
      seg({ type: "hotel", title: "Hotel A", startAt: "2027-03-11T15:00", endAt: "2027-03-13T11:00", city: "东京" }),
      seg({ type: "hotel", title: "Hotel B", startAt: "2027-03-13T15:00", endAt: "2027-03-15T11:00", city: "Tokyo" }),
      seg({ type: "flight", title: "东京 → 芝加哥", startAt: "2027-03-15T17:00" }),
    ];
    expect(deriveGaps(trip, sameCity, TODAY)).toEqual([]);
    const unknown = [
      seg({ type: "flight", title: "芝加哥 → 某地", startAt: "2027-03-10T10:00" }),
      seg({ type: "hotel", title: "Cozy Cabin", startAt: "2027-03-10T15:00", endAt: "2027-03-12T11:00" }),
      seg({ type: "hotel", title: "Lake House", startAt: "2027-03-12T15:00", endAt: "2027-03-14T11:00" }),
      seg({ type: "flight", title: "某地 → 芝加哥", startAt: "2027-03-14T17:00" }),
    ];
    expect(deriveGaps(trip, unknown, TODAY)).toEqual([]);
  });

  test("a night with no bed between two stays is a lodging gap; an overnight flight is not", () => {
    const segs = [
      seg({ type: "flight", title: "芝加哥 → 东京", startAt: "2027-03-10T10:00", endAt: "2027-03-11T14:00" }),
      seg({ type: "hotel", title: "Hotel A", startAt: "2027-03-11T15:00", endAt: "2027-03-13T11:00", city: "东京" }),
      seg({ type: "hotel", title: "Hotel B", startAt: "2027-03-14T15:00", endAt: "2027-03-16T11:00", city: "东京" }),
      seg({ type: "flight", title: "东京 → 芝加哥", startAt: "2027-03-16T17:00" }),
    ];
    const gaps = deriveGaps(trip, segs, TODAY);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: "stay", title: "东京 · 住宿待补", startAt: "2027-03-13T15:00", dateLabel: "3月13日 – 3月14日 · 1 晚", autoKey: "gap:stay:2027-03-13:2027-03-14" });
  });
});

describe("cancellation deadlines in free text", () => {
  test("Chinese, English and ISO dates are read; the year comes from the booking", () => {
    expect(parseCancelDeadline("免费取消至 3月8日 16:00 · 逾期收首晚+税", "2027-03-10")).toBe("2027-03-08T16:00");
    expect(parseCancelDeadline("Free cancellation until Mar 8, 2027 4:00 PM (property time)", "2027-03-10")).toBe("2027-03-08T16:00");
    expect(parseCancelDeadline("Cancel free of charge before 8 March", "2027-03-10")).toBe("2027-03-08");
    expect(parseCancelDeadline("可免费取消，截止 2027-03-08 18:00", "2027-03-10")).toBe("2027-03-08T18:00");
  });
  test("a deadline before New Year for a January stay lands in the previous year", () => {
    expect(parseCancelDeadline("免费取消至 12月30日 18:00", "2028-01-03")).toBe("2027-12-30T18:00");
  });
  test("text that is not about cancelling, or names no date, gives nothing", () => {
    expect(parseCancelDeadline("入住 3月10日 16:00 起", "2027-03-10")).toBe("");
    expect(parseCancelDeadline("不可取消", "2027-03-10")).toBe("");
    expect(parseCancelDeadline(null, "2027-03-10")).toBe("");
  });
  test("day-month-year is read as written", () => {
    expect(parseCancelDeadline("Free cancellation until 8 March 2027", "2027-03-25")).toBe("2027-03-08");
    expect(parseCancelDeadline("Free cancellation until March 8, 2027 6:00 PM", "2027-03-25")).toBe("2027-03-08T18:00");
    expect(parseCancelDeadline("Cancel by 23 Aug 2026 at 4:00 pm for a full refund", "2026-08-25")).toBe("2026-08-23T16:00");
  });
  test("the date may come before the words", () => {
    expect(parseCancelDeadline("3月8日 16:00 前可免费取消", "2027-03-10")).toBe("2027-03-08T16:00");
    expect(parseCancelDeadline("2027年3月8日18:00前可免费取消", "2027-03-10")).toBe("2027-03-08T18:00");
    expect(parseCancelDeadline("Until March 8, 2027 4:00 PM: free cancellation", "2027-03-10")).toBe("2027-03-08T16:00");
    expect(parseCancelDeadline("入住日期 3月10日，3月8日前可免费取消", "2027-03-10")).toBe("2027-03-08");
  });
  test("other ways of saying it is free", () => {
    expect(parseCancelDeadline("Cancel for free until March 8", "2027-03-10")).toBe("2027-03-08");
    expect(parseCancelDeadline("Cancellation is free until 8 March 2027", "2027-03-10")).toBe("2027-03-08");
    expect(parseCancelDeadline("Free to cancel before Mar 8, 2027", "2027-03-10")).toBe("2027-03-08");
    expect(parseCancelDeadline("3月8日前取消免费", "2027-03-10")).toBe("2027-03-08");
    expect(parseCancelDeadline("取消政策：3月8日 16:00 前取消不收费", "2027-03-10")).toBe("2027-03-08T16:00");
  });
  test("a booking that cannot be cancelled has no deadline, whatever dates its terms mention", () => {
    expect(parseCancelDeadline("不可取消、不可退款 · 3月10日 16:00 后入住", "2027-03-10")).toBe("");
    expect(parseCancelDeadline("Non-refundable · check-in Mar 10, 2027", "2027-03-10")).toBe("");
    expect(parseCancelDeadline("No free cancellation. Stay starts 10 March 2027", "2027-03-10")).toBe("");
    // A deadline followed by what happens after it is still a deadline.
    expect(parseCancelDeadline("免费取消至 3月8日 16:00，之后不可退款", "2027-03-10")).toBe("2027-03-08T16:00");
  });
});

describe("checklist", () => {
  test("the three-city trip yields check-in, seats, two deadlines, a deposit and three to-dos", () => {
    const segs = threeCityTrip();
    const gaps = deriveGaps(trip, segs, TODAY);
    const checks = deriveChecklist(segs, gaps, TODAY);
    expect(checks.map((c) => c.label)).toEqual([
      "办理 AC640 / AC1830 在线值机",
      "为 AC640 / AC1830 选座",
      "Hotel NOA Quebec 免费取消截止",
      "Hotel NOA Quebec 到店押金",
      "Brisson Hotel 免费取消截止",
      "预订 魁北克城 → 蒙特利尔 的交通（3月13日）",
      "预订 蒙特利尔 → 多伦多 的交通（3月15日）",
      "确认 多伦多 → 芝加哥 的返程（3月16日）",
    ]);
    const checkin = checks[0];
    expect(checkin).toMatchObject({ dueDate: "2027-03-09", dueLabel: "3月9日 11:35 起（起飞前 24 小时）", category: "prepare", creatable: true });
    expect(checks[2]).toMatchObject({ dueDate: "2027-03-08", dueLabel: "3月8日 16:00 截止", category: "deadline" });
    expect(checks[3]?.detail).toBe("押金 CAD 200");
    expect(new Set(checks.map((c) => c.autoKey)).size).toBe(checks.length);
  });

  test("a stated cancel-by field wins over the alert text", () => {
    const s = seg({ type: "hotel", title: "Hotel X", startAt: "2027-03-10T15:00", endAt: "2027-03-12T11:00", cancelBy: "2027-03-07T18:00", alertText: "免费取消至 3月8日 16:00" });
    expect(deriveChecklist([s], [], TODAY)[0]).toMatchObject({ dueDate: "2027-03-07", dueLabel: "3月7日 18:00 截止" });
  });

  test("an item whose moment has passed is still described but not creatable", () => {
    const segs = threeCityTrip();
    const checks = deriveChecklist(segs, [], "2027-03-09");
    expect(checks.find((c) => c.autoKey.startsWith("cancel:") && c.dueDate === "2027-03-08")?.creatable).toBe(false);
    expect(checks.find((c) => c.autoKey.startsWith("checkin:"))?.creatable).toBe(true);
    expect(deriveChecklist(segs, [], "2027-03-11").find((c) => c.autoKey.startsWith("checkin:"))?.creatable).toBe(false);
  });

  test("terms that rule a deadline or a deposit out create no reminder for one", () => {
    const strict = seg({ type: "hotel", title: "Hotel Strict", startAt: "2027-03-10T16:00", endAt: "2027-03-12T11:00", alertText: "不可取消、不可退款 · 3月10日入住", detailText: "无需押金 · 2 位成人" });
    expect(deriveChecklist([strict], [], TODAY)).toEqual([]);
    const english = seg({ type: "hotel", title: "Hotel Plain", startAt: "2027-03-10T16:00", endAt: "2027-03-12T11:00", alertText: "Non-refundable", detailText: "No deposit required" });
    expect(deriveChecklist([english], [], TODAY)).toEqual([]);
    for (const wording of ["不需要押金", "无须押金", "押金：无", "免收押金", "No security deposit required", "Deposit: none"]) {
      expect(deriveChecklist([seg({ type: "hotel", title: "Hotel", startAt: "2027-03-10T16:00", endAt: "2027-03-12T11:00", detailText: wording })], [], TODAY)).toEqual([]);
    }
    const due = seg({ type: "hotel", title: "Hotel Due", startAt: "2027-03-10T16:00", endAt: "2027-03-12T11:00", detailText: "Deposit: CAD 200 due at check-in" });
    expect(deriveChecklist([due], [], TODAY).map((c) => c.label)).toEqual(["Hotel Due 到店押金"]);
  });

  test("cancelled bookings and plan cards call for nothing", () => {
    const cancelled = seg({ type: "flight", title: "A → B", subtitle: "UA 100", startAt: "2027-03-10T09:00", status: "cancelled" });
    const plan = seg({ type: "flight", title: "A → B", startAt: "2027-03-10T09:00", isPlan: true });
    expect(deriveChecklist([cancelled, plan], [], TODAY)).toEqual([]);
  });
});

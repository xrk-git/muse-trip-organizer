// What the app works out and lets the user change on a stored trip:
// missing-booking cards, the checklist, reminders, manual edits, weather.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, scanItem } from "../harness";
import { freezeTime, harnessWithTrip, scanAndStage, threeCityTrip } from "./fixtures";

beforeEach(() => freezeTime());
afterAll(() => setSystemTime());

const train = () =>
  scanItem({
    type: "train",
    title: "魁北克城 → 蒙特利尔",
    subtitle: "VIA Rail 35",
    startAt: "2027-03-13T08:06",
    endAt: "2027-03-13T11:26",
    bookingRef: "VIA35",
    provider: "VIA Rail",
    fromCity: "魁北克城",
    toCity: "蒙特利尔",
    sourceMessageId: "msg-train",
  });

describe("what a trip's bookings imply", () => {
  test("a trip made by a scan gets the cards and the checklist the first trip had written by hand", async () => {
    const { h } = await harnessWithTrip();
    const trip = (await h.call("getDashboard", {})).trips[0];
    const gaps = trip?.segments.filter((s) => s.type === "gap") ?? [];
    expect(gaps.map((g) => [g.title, g.startAt, g.isAuto, g.alertText])).toEqual([
      ["魁北克城 → 蒙特利尔 · 交通待补", "2027-03-13T12:00", true, "尚未预订"],
      ["蒙特利尔 → 多伦多 · 交通待补", "2027-03-15T11:00", true, "尚未预订"],
      ["多伦多 → 芝加哥 · 返程待补", "2027-03-16T12:00", true, "返程未确认"],
    ]);
    const auto = trip?.checklist.filter((c) => c.isAuto) ?? [];
    expect(auto.map((c) => [c.category, c.label, c.dueDate])).toEqual([
      ["prepare", "办理 AC640 / AC1830 在线值机", "2027-03-09"],
      ["prepare", "为 AC640 / AC1830 选座", null],
      ["deadline", "Hotel NOA Quebec 免费取消截止", "2027-03-08"],
      ["prepare", "Hotel NOA Quebec 到店押金", "2027-03-10"],
      ["gap", "预订 魁北克城 → 蒙特利尔 的交通（3月13日）", "2027-03-13"],
      ["gap", "预订 蒙特利尔 → 多伦多 的交通（3月15日）", "2027-03-15"],
      ["gap", "确认 多伦多 → 芝加哥 的返程（3月16日）", "2027-03-16"],
    ]);
    // Weather reminders are still there, and loading again adds nothing.
    expect(trip?.checklist.filter((c) => c.category === "weather")).toHaveLength(2);
    const again = (await h.call("getDashboard", {})).trips[0];
    expect(again?.segments).toHaveLength(trip?.segments.length ?? -1);
    expect(again?.checklist).toHaveLength(trip?.checklist.length ?? -1);
  });

  test("a train found by a scan fills its card and closes its to-do; undo reopens both", async () => {
    const { h } = await harnessWithTrip();
    const preview = await scanAndStage(h, [train()], { daily: true });
    expect(preview?.items[0]).toMatchObject({ status: "fill", reason: "补充缺失行程段：魁北克城 → 蒙特利尔 · 交通待补" });
    const confirmed = await h.call("confirmScanPreview", {});
    expect(confirmed).toMatchObject({ ok: true, filled: 1 });
    let trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.type === "gap").map((g) => g.title)).toEqual(["蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"]);
    expect(trip?.segments.find((s) => s.type === "train")).toMatchObject({ title: "魁北克城 → 蒙特利尔", fromCity: "魁北克城" });
    expect(trip?.checklist.some((c) => c.label.includes("魁北克城 → 蒙特利尔"))).toBe(false);
    await h.call("undoImportBatch", { batchId: confirmed.batchId });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.type === "gap")).toHaveLength(3);
    expect(trip?.checklist.filter((c) => c.category === "gap" && !c.isDone)).toHaveLength(3);
  });

  test("a card or a reminder the user removes stays removed", async () => {
    const { h } = await harnessWithTrip();
    let trip = (await h.call("getDashboard", {})).trips[0];
    const gap = trip?.segments.find((s) => s.title.startsWith("多伦多 → 芝加哥"));
    const seat = trip?.checklist.find((c) => c.label.includes("选座"));
    expect(await h.call("deleteSegment", { segmentId: gap?.id as number })).toEqual({ ok: true });
    expect(await h.call("deleteChecklistItem", { itemId: seat?.id as number })).toEqual({ ok: true });
    for (let i = 0; i < 2; i += 1) {
      trip = (await h.call("getDashboard", {})).trips[0];
      expect(trip?.segments.filter((s) => s.type === "gap").map((g) => g.title)).toEqual(["魁北克城 → 蒙特利尔 · 交通待补", "蒙特利尔 → 多伦多 · 交通待补"]);
      expect(trip?.checklist.some((c) => c.label.includes("选座") || c.label.includes("返程"))).toBe(false);
    }
  });

  test("a ticked reminder stays ticked, and one the user typed is never touched", async () => {
    const { h, tripId } = await harnessWithTrip();
    let trip = (await h.call("getDashboard", {})).trips[0];
    const checkin = trip?.checklist.find((c) => c.label.includes("在线值机"));
    await h.call("toggleChecklist", { itemId: checkin?.id as number, isDone: true });
    await h.call("addChecklistItem", { tripId, label: "带转换插头" });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.checklist.find((c) => c.id === checkin?.id)?.isDone).toBe(true);
    expect(trip?.checklist.find((c) => c.label === "带转换插头")).toMatchObject({ isAuto: false, isDone: false });
  });

  test("a trip planned from an idea keeps its plan cards and gets no missing-booking cards", async () => {
    const h = createHarness();
    const made = await h.call("createIdeaTrip", { origin: "芝加哥", destinations: ["休斯顿"], startDate: "2027-05-01", endDate: "2027-05-04", partySize: 2 });
    const trip = (await h.call("getDashboard", {})).trips.find((t) => t.id === made.tripId);
    expect(trip?.segments.filter((s) => s.isPlan).length).toBeGreaterThan(0);
    expect(trip?.segments.some((s) => s.type === "gap")).toBe(false);
    expect(trip?.status).toBe("planning");
  });
});

describe("reminders", () => {
  test("nothing is raised weeks ahead; close to the dates, each thing is raised when it matters", async () => {
    const { h } = await harnessWithTrip();
    expect((await h.call("getDashboard", {})).reminders).toEqual([]);
    expect(await h.call("dailyReminderDigest", {})).toMatchObject({ ok: true, hasContent: false, message: "" });

    freezeTime(new Date("2027-03-08T15:00:00Z")); // two days before departure
    const dash = await h.call("getDashboard", {});
    expect(dash.reminders.map((r) => [r.urgency, r.kind, r.title])).toEqual([
      ["today", "deadline", "Hotel NOA Quebec 免费取消截止"],
      ["soon", "prepare", "办理 AC640 / AC1830 在线值机"],
      ["soon", "weather", "出发前 1 天：天气预报复查"],
      ["soon", "prepare", "Hotel NOA Quebec 到店押金"],
      ["soon", "prepare", "为 AC640 / AC1830 选座"],
      ["later", "gap", "还没订：魁北克城 → 蒙特利尔"],
      ["later", "gap", "还没订：蒙特利尔 → 多伦多"],
      ["later", "gap", "还没订：多伦多 → 芝加哥"],
    ]);
    const digest = await h.call("dailyReminderDigest", {});
    expect(digest.hasContent).toBe(true);
    // The trip itself first, in one piece; then what is due.
    expect(digest.message.split("\n").slice(0, 8)).toEqual([
      "行囊提醒 · 3月8日",
      "【2 天后出发 · 魁北克城 · 蒙特利尔 · 多伦多之行】",
      "· 第一站：3月10日 11:35 芝加哥 ORD → 蒙特利尔 YUL",
      "· 证件：护照或身份证（需要签证的话一并带上）；交押金用的信用卡（Hotel NOA Quebec）",
      "· 还没订：魁北克城 → 蒙特利尔（3月13日）；蒙特利尔 → 多伦多（3月15日）；多伦多 → 芝加哥（3月16日）",
      "【今天】",
      "· Hotel NOA Quebec 免费取消截止 — 3月8日 16:00 截止（魁北克城 · 蒙特利尔 · 多伦多之行）",
      "【3 天内】",
    ]);
    // What is not booked yet is said once, not again further down.
    expect(digest.message.match(/还没订/g)).toHaveLength(1);
  });

  test("the day before leaving, the departure itself is raised; a passed deadline is not", async () => {
    const { h } = await harnessWithTrip();
    freezeTime(new Date("2027-03-09T15:00:00Z"));
    const reminders = (await h.call("getDashboard", {})).reminders;
    expect(reminders.find((r) => r.kind === "departure")).toMatchObject({ urgency: "soon", title: "明天出发：魁北克城 · 蒙特利尔 · 多伦多之行", detail: "11:35 芝加哥 ORD → 蒙特利尔 YUL" });
    expect(reminders.some((r) => r.kind === "deadline")).toBe(false);
    expect(reminders.find((r) => r.title.includes("在线值机"))?.urgency).toBe("today");
  });

  test("the digest mentions a preview waiting for a decision", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [train()], { daily: true });
    const digest = await h.call("dailyReminderDigest", {});
    expect(digest).toMatchObject({ hasContent: true, count: 1 });
    expect(digest.message).toContain("发现 1 条新的预订信息，待你在行囊里确认");
  });
});

describe("editing by hand", () => {
  test("a trip can be renamed", async () => {
    const { h, tripId } = await harnessWithTrip();
    expect(await h.call("renameTrip", { tripId, title: "  春假加拿大  " })).toEqual({ ok: true, message: "已改名。" });
    expect((await h.call("getDashboard", {})).trips[0]?.title).toBe("春假加拿大");
  });

  test("a booking's time can be corrected; its labels and the trip's dates follow, and a scan does not undo it", async () => {
    const { h } = await harnessWithTrip();
    const hotel = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "Le Cormier Hotel Toronto");
    const saved = await h.call("updateSegment", {
      segmentId: hotel?.id as number,
      type: "hotel",
      title: "Le Cormier Hotel Toronto",
      startDate: "2027-03-15",
      startTime: "15:00",
      endDate: "2027-03-18",
      endTime: "12:00",
      address: "40 Linden St, Toronto, ON, M5T1A1 Canada",
      bookingRef: "H-TORONTO",
      provider: "Expedia",
      priceText: "USD $470.00",
    });
    expect(saved).toEqual({ ok: true, message: "已保存修改。" });
    const dash = await h.call("getDashboard", {});
    const trip = dash.trips[0];
    expect(trip?.endDate).toBe("2027-03-18");
    expect(trip?.segments.find((s) => s.id === hotel?.id)).toMatchObject({ endAt: "2027-03-18T12:00", dateLabel: "3月15日 – 3月18日 · 3 晚", endLabel: "退房 3月18日 12:00", priceText: "USD $470.00" });
    // The way home now leaves from the new checkout day.
    expect(trip?.segments.find((s) => s.title.includes("返程待补"))?.startAt).toBe("2027-03-18T12:00");
    // The original email (older than the edit, same message) is not news.
    expect(await scanAndStage(h, threeCityTrip(), { daily: true })).toBeNull();
  });

  test("an edit with an end before its start is refused with the reason", async () => {
    const { h } = await harnessWithTrip();
    const flight = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.type === "flight");
    const res = await h.call("updateSegment", { segmentId: flight?.id as number, type: "flight", title: flight?.title ?? "", startDate: "2027-03-10", startTime: "11:35", endDate: "2027-03-10", endTime: "09:00" });
    expect(res).toEqual({ ok: false, message: "结束时间早于开始时间，请检查后再保存。" });
  });

  test("a booking can be split off into a new trip, or moved into another one", async () => {
    const { h, tripId } = await harnessWithTrip();
    const toronto = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "Le Cormier Hotel Toronto");
    const split = await h.call("moveSegment", { segmentId: toronto?.id as number, targetTripId: null });
    expect(split.ok).toBe(true);
    let dash = await h.call("getDashboard", {});
    expect(dash.trips.map((t) => [t.title, t.startDate, t.endDate, t.segments.filter((s) => s.type !== "gap").length])).toEqual([
      ["魁北克城 · 蒙特利尔 · 多伦多之行", "2027-03-10", "2027-03-15", 4],
      ["多伦多之行", "2027-03-15", "2027-03-16", 1],
    ]);
    const back = await h.call("moveSegment", { segmentId: toronto?.id as number, targetTripId: tripId });
    expect(back).toMatchObject({ ok: true, tripId });
    expect(back.message).toContain("「多伦多之行」里已没有行程段，可在首页删除。");
    dash = await h.call("getDashboard", {});
    expect(dash.trips[0]).toMatchObject({ endDate: "2027-03-16" });
    expect(dash.trips[0]?.segments.filter((s) => s.type === "hotel")).toHaveLength(3);
  });

  test("a booking stored with a long price line or a long list of details can still be edited", async () => {
    const { h } = await harnessWithTrip();
    const flight = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"));
    const price = `USD $365.20（两段航班总价：票价 $301.00 + 税费 $88.40；${"托运行李另计 · ".repeat(12)}）`;
    const details = "乘客与票号 · ".repeat(400);
    h.sqlite.run("UPDATE segments SET price_text = ?, detail_text = ? WHERE id = ?", [price, details, flight?.id as number]);
    const saved = await h.call("updateSegment", { segmentId: flight?.id as number, type: "flight", title: flight?.title ?? "", subtitle: flight?.subtitle ?? "", startDate: "2027-03-10", startTime: "11:55", endDate: "2027-03-10", endTime: "16:25", bookingRef: "REF001", provider: "Air Canada", priceText: price, detailText: details });
    expect(saved).toEqual({ ok: true, message: "已保存修改。" });
    expect((await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.id === flight?.id)).toMatchObject({ startAt: "2027-03-10T11:55", priceText: price });
  });

  test("the places a booking was read with follow a corrected title or address", async () => {
    const { h, tripId } = await harnessWithTrip();
    await scanAndStage(h, [train()]);
    await h.call("confirmScanPreview", {});
    let trip = (await h.call("getDashboard", {})).trips.find((t) => t.id === tripId);
    const leg = trip?.segments.find((s) => s.type === "train");
    expect(leg).toMatchObject({ fromCity: "魁北克城", toCity: "蒙特利尔" });
    await h.call("updateSegment", { segmentId: leg?.id as number, type: "train", title: "魁北克城 a railway station → 渥太华", subtitle: leg?.subtitle ?? "", startDate: "2027-03-13", startTime: "08:06", endDate: "2027-03-13", endTime: "11:26", bookingRef: "VIA35" });
    const stay = trip?.segments.find((s) => s.title === "Le Cormier Hotel Toronto");
    await h.call("updateSegment", { segmentId: stay?.id as number, type: "hotel", title: "Le Cormier Hotel", startDate: "2027-03-15", startTime: "15:00", endDate: "2027-03-16", endTime: "12:00", address: "30 Daly Ave, Ottawa, ON, K1N 6E2 Canada", bookingRef: "H-TORONTO" });
    trip = (await h.call("getDashboard", {})).trips.find((t) => t.id === tripId);
    expect(trip?.segments.find((s) => s.id === leg?.id)).toMatchObject({ fromCity: "魁北克城 a railway station", toCity: "渥太华" });
    expect(trip?.segments.find((s) => s.id === stay?.id)).toMatchObject({ city: "渥太华" });
    // An address in a place the app has no name for clears the old city instead of keeping it.
    await h.call("updateSegment", { segmentId: stay?.id as number, type: "hotel", title: "Le Cormier Hotel", startDate: "2027-03-15", startTime: "15:00", endDate: "2027-03-16", endTime: "12:00", address: "1 Rue Principale, Wakefield", bookingRef: "H-TORONTO" });
    expect((await h.call("getDashboard", {})).trips.find((t) => t.id === tripId)?.segments.find((s) => s.id === stay?.id)?.city).toBe("");
    await h.call("updateSegment", { segmentId: stay?.id as number, type: "hotel", title: "Le Cormier Hotel", startDate: "2027-03-15", startTime: "15:00", endDate: "2027-03-16", endTime: "12:00", address: "30 Daly Ave, Ottawa, ON, K1N 6E2 Canada", bookingRef: "H-TORONTO" });
    trip = (await h.call("getDashboard", {})).trips.find((t) => t.id === tripId);
    // The cards follow: the trip now moves on to Ottawa, and comes home from there.
    expect(trip?.segments.filter((s) => s.type === "gap").map((g) => g.title).sort()).toEqual(["渥太华 → 芝加哥 · 返程待补", "蒙特利尔 → 渥太华 · 交通待补"]);
  });

  test("a manual segment can be any kind of booking", async () => {
    const { h, tripId } = await harnessWithTrip();
    const added = await h.call("addManualSegment", { tripId, type: "car", title: "Hertz 租车", startAt: "2027-03-13T09:00", dateLabel: "3月13日" });
    const seg = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.id === added.id);
    expect(seg).toMatchObject({ type: "car", subtitle: "租车 · 手动补录", source: "manual" });
    // With a car in hand from that day, the moves between cities are drives;
    // only the way home is still missing.
    expect((await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "gap").map((g) => g.title)).toEqual(["多伦多 → 芝加哥 · 返程待补"]);
  });
});

describe("cards and reminders that were dealt with stay dealt with", () => {
  test("a missing way home filled by hand, in the user's own words, is not asked for again", async () => {
    const { h, tripId } = await harnessWithTrip();
    const gap = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.includes("返程待补"));
    const added = await h.call("addManualSegment", { tripId, gapSegmentId: gap?.id as number, type: "flight", title: "回家的航班", startAt: "2027-03-16T14:10", dateLabel: "3月16日" });
    let trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.find((s) => s.id === added.id)).toMatchObject({ fromCity: "多伦多", toCity: "芝加哥" });
    expect(trip?.segments.some((s) => s.title.includes("返程待补"))).toBe(false);
    // A title that states its own route keeps it.
    const move = trip?.segments.find((s) => s.title === "魁北克城 → 蒙特利尔 · 交通待补");
    const train = await h.call("addManualSegment", { tripId, gapSegmentId: move?.id as number, type: "train", title: "魁北克城 → 三河城", startAt: "2027-03-13T08:06" });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.find((s) => s.id === train.id)).toMatchObject({ fromCity: "", toCity: "" });
    // Deleting the hand-entered flight brings the missing way home back.
    await h.call("deleteSegment", { segmentId: added.id });
    expect((await h.call("getDashboard", {})).trips[0]?.segments.some((s) => s.title.includes("返程待补"))).toBe(true);
  });

  test("removing a hand-made card from an older trip does not make the app derive the same card", async () => {
    const { h, tripId } = await harnessWithTrip();
    // As an older version stored it: the cards written by hand, without a key.
    h.sqlite.run("UPDATE segments SET auto_key = NULL WHERE type = 'gap'");
    h.sqlite.run("DELETE FROM checklist_items WHERE auto_key LIKE 'todo:%'");
    const cards = (await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "gap") ?? [];
    expect(cards.map((c) => c.isAuto)).toEqual([false, false, false]);
    const wayHome = cards.find((c) => c.title.includes("返程待补"));
    expect(await h.call("deleteSegment", { segmentId: wayHome?.id as number })).toEqual({ ok: true });
    const trip = (await h.call("getDashboard", {})).trips.find((t) => t.id === tripId);
    expect(trip?.segments.filter((s) => s.type === "gap").map((s) => s.title)).toEqual(["魁北克城 → 蒙特利尔 · 交通待补", "蒙特利尔 → 多伦多 · 交通待补"]);
    expect(trip?.checklist.some((c) => c.label.includes("返程"))).toBe(false);
  });

  test("a reminder removed from a booking does not come back when the booking moves to another trip", async () => {
    const { h } = await harnessWithTrip();
    let dash = await h.call("getDashboard", {});
    const seat = dash.trips[0]?.checklist.find((c) => c.label.includes("选座"));
    await h.call("deleteChecklistItem", { itemId: seat?.id as number });
    const flights = dash.trips[0]?.segments.filter((s) => s.type === "flight") ?? [];
    const moved = await h.call("moveSegment", { segmentId: flights[0]?.id as number, targetTripId: null, newTripTitle: "单独的航班" });
    await h.call("moveSegment", { segmentId: flights[1]?.id as number, targetTripId: moved.tripId });
    dash = await h.call("getDashboard", {});
    const labels = dash.trips.flatMap((t) => t.checklist.map((c) => c.label));
    expect(labels.some((l) => l.includes("选座"))).toBe(false);
    expect(labels.some((l) => l.includes("在线值机"))).toBe(true);
  });
});

describe("weather and packing", () => {
  test("cities come from the trip itself; advice follows the forecast, warm or cold", async () => {
    const { h, tripId } = await harnessWithTrip();
    freezeTime(new Date("2027-03-07T15:00:00Z"));
    const forecast = (low: number, high: number, summary: string) => ({
      location: "x",
      conditions: { description: summary, temperature: high, unit: "C", high, low },
      forecast_days: ["2027-03-10", "2027-03-11", "2027-03-13", "2027-03-15"].map((date) => ({ date, summary, high, low, precipitation_chance: 10 })),
    });
    h.weather.set("Québec City", forecast(-14, -6, "Snow likely"));
    h.weather.set("Montréal", forecast(-8, -1, "Cloudy"));
    h.weather.set("Toronto", forecast(-3, 4, "Sunny"));
    h.weather.set("Chicago", forecast(15, 26, "Sunny"));
    const res = await h.call("refreshWeather", { tripId });
    expect(res).toMatchObject({ ok: true, fetched: 4, failed: 0, inRange: true });
    // Asked by city and region, not by street; the city it leaves from by its English name.
    expect(h.weatherQueries).toEqual(["Québec City, QC, G1R2B5 Canada", "Montréal, QC, H2X 1Y4 Canada", "Toronto, ON, M5T1A1 Canada", "Chicago"]);
    const weather = (await h.call("getDashboard", {})).weathers.find((w) => w.tripId === tripId);
    expect(weather?.destinations.map((d) => [d.label, d.stayLabel])).toEqual([
      ["魁北克城", "3月10日 – 3月13日 · 住 3 晚"],
      ["蒙特利尔", "3月13日 – 3月15日 · 住 2 晚"],
      ["多伦多", "3月15日 – 3月16日 · 住 1 晚"],
      ["芝加哥 · 出发日", "3月10日 出发"],
    ]);
    const labels = weather?.packing.map((p) => p.label) ?? [];
    expect(labels).toContain("厚羽绒服");
    expect(labels).toContain("防雪防滑靴");
    expect(labels).toContain("各地气温不同");
  });

  test("the weather is asked for the city, whatever shape the address has", async () => {
    const h = createHarness();
    const hotel = (title: string, address: string | null, city: string, from: string, to: string, id: string) =>
      scanItem({ type: "hotel", title, startAt: `${from}T15:00`, endAt: `${to}T11:00`, address, city, bookingRef: id, sourceMessageId: id });
    await scanAndStage(h, [
      scanItem({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640", startAt: "2027-05-01T09:00", endAt: "2027-05-01T14:00", bookingRef: "W1", sourceMessageId: "w1" }),
      hotel("Hôtel sans rue", "Montréal, QC, Canada", "蒙特利尔", "2027-05-01", "2027-05-03", "w2"),
      hotel("和平饭店", "上海市, 黄浦区, 南京东路20号", "上海", "2027-05-03", "2027-05-05", "w3"),
      hotel("Cabin", null, "班夫", "2027-05-05", "2027-05-07", "w4"),
      hotel("Street only", "12 Main St, Springfield", "Springfield", "2027-05-07", "2027-05-08", "w5"),
    ]);
    await h.call("confirmScanPreview", {});
    const tripId = (await h.call("getDashboard", {})).trips[0]?.id as number;
    await h.call("refreshWeather", { tripId });
    expect(h.weatherQueries).toEqual(["Montréal, QC, Canada", "Shanghai", "Banff", "Springfield", "Chicago"]);
  });

  test("a flights-only trip to a warm place gets its weather from where the flight lands, and summer advice", async () => {
    const h = createHarness();
    await scanAndStage(h, [
      scanItem({ type: "flight", title: "芝加哥 ORD → 坎昆 CUN", subtitle: "UA 1010", startAt: "2027-07-01T09:00", endAt: "2027-07-01T11:30", bookingRef: "SUN1", fromCity: "芝加哥", toCity: "坎昆", sourceMessageId: "s1" }),
      scanItem({ type: "flight", title: "坎昆 CUN → 芝加哥 ORD", subtitle: "UA 1011", startAt: "2027-07-05T13:00", endAt: "2027-07-05T15:30", bookingRef: "SUN1", fromCity: "坎昆", toCity: "芝加哥", sourceMessageId: "s1" }),
    ]);
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip).toMatchObject({ title: "坎昆之行", startDate: "2027-07-01", endDate: "2027-07-05" });
    // Flights there and back with no hotel: nothing is "missing".
    expect(trip?.segments.some((s) => s.type === "gap")).toBe(false);
    freezeTime(new Date("2027-06-28T15:00:00Z"));
    h.weather.set("Cancun", {
      location: "Cancún",
      conditions: { description: "Sunny", temperature: 88, unit: "F", high: 92, low: 79 },
      forecast_days: ["2027-07-01", "2027-07-02", "2027-07-03"].map((date) => ({ date, summary: "Sunny", high: 92, low: 79, precipitation_chance: 5 })),
    });
    h.weather.set("Chicago", { location: "Chicago", conditions: { description: "Hot", temperature: 95, unit: "F", high: 97, low: 77 }, forecast_days: [{ date: "2027-07-01", summary: "Sunny", high: 97, low: 77, precipitation_chance: 0 }] });
    await h.call("refreshWeather", { tripId: trip?.id ?? null });
    const weather = (await h.call("getDashboard", {})).weathers.find((w) => w.tripId === trip?.id);
    expect(weather?.destinations.map((d) => d.label)).toEqual(["坎昆", "芝加哥 · 出发日"]);
    const text = (weather?.packing ?? []).map((p) => `${p.label} ${p.detail}`).join(" | ");
    expect(text).toContain("短袖");
    expect(text).toContain("防晒");
    for (const cold of ["羽绒", "手套", "围巾", "结冰", "厚袜"]) expect(text).not.toContain(cold);
  });
});

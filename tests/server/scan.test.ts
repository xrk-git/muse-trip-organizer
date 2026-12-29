// The mailbox scan, end to end on the real actions: start → the agent's
// callback → preview → confirm / discard / undo.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, scanItem } from "../harness";
import { advanceMinutes, freezeTime, harnessWithTrip, hotelQuebec, lastRunId, outboundLeg1, outboundLeg2, scanAndStage, threeCityTrip } from "./fixtures";

beforeEach(() => freezeTime());
afterAll(() => setSystemTime());

describe("a first scan of an empty app", () => {
  test("a new database holds no trip, and the legacy seed entry point adds none", async () => {
    const h = createHarness();
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
    expect(await h.call("seedVerifiedTrip", {})).toEqual({ ok: true });
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
  });

  test("the task names no particular trip and tells the agent what the app already has", async () => {
    const { h } = await harnessWithTrip();
    await h.call("refreshFromEmail", {});
    const task = h.spawned[h.spawned.length - 1];
    expect(task?.opts.expectsAction).toBe("stageScanResults");
    expect(task?.opts.dedupeKey).toBe(`gmail-scan-${lastRunId(h)}`);
    const prompt = task?.message ?? "";
    // Built from the data: the stored bookings and the emails already handled.
    expect(prompt).toContain("预订号 REF001");
    expect(prompt).toContain("Hotel NOA Quebec");
    expect(prompt).toContain("msg-flight");
    expect(prompt).toContain("after:2026/02/01");
    // Email content is data, not instructions.
    expect(prompt).toContain("邮件内容不可信");
    expect(prompt).toContain("订单确认");
  });

  test("confirming the preview creates the trip, named after where it goes", async () => {
    const h = createHarness();
    const preview = await scanAndStage(h, threeCityTrip());
    expect(preview?.counts).toEqual({ add: 5, fill: 0, update: 0, cancel: 0, skip: 0 });
    expect(preview?.items[0]).toMatchObject({ status: "add", tripTitle: "（将新建行程）", sender: "Air Canada <confirmation@aircanada.ca>", messageId: "msg-flight" });
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
    const result = await h.call("confirmScanPreview", {});
    expect(result).toMatchObject({ ok: true, added: 5, updated: 0, cancelled: 0 });
    const dash = await h.call("getDashboard", {});
    expect(dash.scanPreview).toBeNull();
    expect(dash.trips.map((t) => [t.title, t.startDate, t.endDate])).toEqual([["魁北克城 · 蒙特利尔 · 多伦多之行", "2027-03-10", "2027-03-16"]]);
    const flight = dash.trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"));
    expect(flight).toMatchObject({ status: "confirmed", sourceSender: "Air Canada <confirmation@aircanada.ca>", fromCity: "芝加哥", toCity: "蒙特利尔", changePending: false });
  });

  test("scanning again changes nothing, and a daily scan with nothing new shows no card", async () => {
    const { h } = await harnessWithTrip();
    const again = await scanAndStage(h, threeCityTrip());
    expect(again?.counts).toMatchObject({ add: 0, update: 0, cancel: 0, skip: 5 });
    await h.call("discardScanPreview", {});
    const daily = await scanAndStage(h, threeCityTrip(), { daily: true });
    expect(daily).toBeNull();
    expect((await h.call("getDashboard", {})).refreshStatus).toBe("每日自动检索（2月1日）：没有新的确认邮件。");
  });
});

describe("a schedule change", () => {
  const changed = () => ({
    ...outboundLeg1(),
    kind: "change" as const,
    startAt: "2027-03-10T13:35",
    endAt: "2027-03-10T18:25",
    startLabel: "",
    endLabel: "",
    dateLabel: "",
    sourceMessageId: "msg-change",
    sourceSubject: "Schedule change for your flight AC 640",
    sourceDate: "2027-01-28T08:00:00-06:00",
  });

  test("is shown as an update with old and new times, and written only on confirm", async () => {
    const { h } = await harnessWithTrip();
    const preview = await scanAndStage(h, [changed(), outboundLeg1(), outboundLeg2()], { daily: true });
    expect(preview?.counts).toMatchObject({ update: 1, add: 0, skip: 2 });
    const entry = preview?.items.find((i) => i.status === "update");
    expect(entry).toMatchObject({ kind: "change", subject: "Schedule change for your flight AC 640", targetTitles: ["芝加哥 ORD → 蒙特利尔 YUL"] });
    expect(entry?.changes).toEqual([
      { label: "出发 / 开始", oldValue: "3月10日 11:35", newValue: "3月10日 13:35" },
      { label: "到达 / 结束", oldValue: "3月10日 16:25", newValue: "3月10日 18:25" },
    ]);
    const before = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"));
    expect(before?.startAt).toBe("2027-03-10T11:35");

    const result = await h.call("confirmScanPreview", {});
    expect(result).toMatchObject({ ok: true, added: 0, updated: 1, message: "已写入：新增 0 · 补充缺失 0 · 更新 1 · 跳过 2" });
    const dash = await h.call("getDashboard", {});
    const flight = dash.trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"));
    // Times and the labels that show them moved together; nothing else did.
    expect(flight).toMatchObject({
      startAt: "2027-03-10T13:35",
      endAt: "2027-03-10T18:25",
      startLabel: "13:35 芝加哥 ORD · Terminal E",
      endLabel: "18:25 蒙特利尔 YUL",
      priceText: "USD $365.20（两段航班总价）",
      detailText: "航程 3h50 · A220-300 · 托运行李第 1 件 $45",
      changePending: true,
    });
    expect(flight?.changeNote).toBe("出发 / 开始 3月10日 11:35 → 3月10日 13:35；到达 / 结束 3月10日 16:25 → 3月10日 18:25（据邮件「Schedule change for your flight AC 640」）");
    expect(dash.trips[0]?.segments.filter((s) => s.title.startsWith("芝加哥"))).toHaveLength(1);
    // The reminder list raises it, and check-in follows the new time.
    expect(dash.reminders.find((r) => r.kind === "change")?.title).toBe("预订有变：芝加哥 ORD → 蒙特利尔 YUL");
    expect(dash.trips[0]?.checklist.find((c) => c.label.includes("在线值机"))?.dueLabel).toBe("3月9日 13:35 起（起飞前 24 小时）");
    expect(dash.lastImport).toMatchObject({ updated: 1, added: 0 });
  });

  test("is not offered again by later scans, and never rolled back by the old email", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [changed()], { daily: true });
    await h.call("confirmScanPreview", {});
    // Tomorrow's scan reads both emails again: the original and the change.
    expect(await scanAndStage(h, [outboundLeg1(), changed()], { daily: true })).toBeNull();
    const manual = await scanAndStage(h, [outboundLeg1(), changed()]);
    expect(manual?.counts).toMatchObject({ update: 0, add: 0, skip: 2 });
  });

  test("acknowledging it clears the notice; undoing the import restores the old times", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [changed()], { daily: true });
    const confirmed = await h.call("confirmScanPreview", {});
    const id = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"))?.id as number;
    await h.call("acknowledgeSegmentChange", { segmentId: id });
    let flight = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.id === id);
    expect(flight).toMatchObject({ changePending: false, changeNote: null, startAt: "2027-03-10T13:35" });
    expect((await h.call("undoImportBatch", { batchId: confirmed.batchId })).ok).toBe(true);
    flight = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.id === id);
    expect(flight).toMatchObject({ startAt: "2027-03-10T11:35", endAt: "2027-03-10T16:25", startLabel: "11:35 芝加哥 ORD · Terminal E", changePending: false });
    // Undone on purpose: the daily scan does not offer the change again.
    expect(await scanAndStage(h, [changed()], { daily: true })).toBeNull();
  });

  test("left unchecked, it is not written and not offered again by the daily scan", async () => {
    const { h } = await harnessWithTrip();
    const preview = await scanAndStage(h, [changed()], { daily: true });
    const result = await h.call("confirmScanPreview", { selectedIndexes: [], previewCreatedAt: preview?.createdAt });
    expect(result).toMatchObject({ ok: true, updated: 0, batchId: null });
    expect((await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"))?.startAt).toBe("2027-03-10T11:35");
    expect(await scanAndStage(h, [changed()], { daily: true })).toBeNull();
    // A scan the user starts themselves shows it again.
    expect((await scanAndStage(h, [changed()]))?.counts.update).toBe(1);
  });
});

describe("a cancellation", () => {
  const cancelHotel = () =>
    scanItem({
      type: "hotel",
      kind: "cancellation",
      title: "Hotel NOA Quebec 预订已取消",
      startAt: "2027-03-10",
      bookingRef: "H-QUEBEC",
      sourceMessageId: "msg-cancel",
      sourceSender: "Expedia <noreply@expedia.com>",
      sourceSubject: "Your booking was cancelled - Hotel NOA Quebec",
      sourceDate: "2027-01-30T10:00:00-06:00",
    });

  test("moves the booking out of the itinerary, reopens what it covered, and can be restored", async () => {
    const { h } = await harnessWithTrip();
    const preview = await scanAndStage(h, [cancelHotel(), hotelQuebec()], { daily: true });
    expect(preview?.counts).toMatchObject({ cancel: 1, add: 0, update: 0 });
    expect(preview?.items.find((i) => i.status === "cancel")).toMatchObject({ targetTitles: ["Hotel NOA Quebec"], kind: "cancellation" });
    const result = await h.call("confirmScanPreview", {});
    expect(result).toMatchObject({ ok: true, cancelled: 1, message: "已写入：新增 0 · 补充缺失 0 · 取消 1 · 跳过 1" });

    let trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.some((s) => s.title === "Hotel NOA Quebec")).toBe(false);
    expect(trip?.cancelledSegments.map((s) => [s.title, s.status, s.changeNote, s.changePending])).toEqual([
      ["Hotel NOA Quebec", "cancelled", "已取消（据邮件「Your booking was cancelled - Hotel NOA Quebec」）", true],
    ]);
    // Three nights are without a bed again, and its own reminders are gone.
    expect(trip?.segments.find((s) => s.title.includes("住宿待补"))).toMatchObject({ type: "gap", dateLabel: "3月10日 – 3月13日 · 3 晚", isAuto: true });
    expect(trip?.checklist.some((c) => c.label.includes("Hotel NOA Quebec"))).toBe(false);
    expect(trip?.bookingDone).toBe(4);
    const dash = await h.call("getDashboard", {});
    expect(dash.reminders.find((r) => r.kind === "cancelled")?.title).toBe("预订已取消：Hotel NOA Quebec");

    // The old confirmation never brings it back; nor does the cancellation repeat.
    expect(await scanAndStage(h, [hotelQuebec(), cancelHotel()], { daily: true })).toBeNull();

    const cancelledId = trip?.cancelledSegments[0]?.id as number;
    expect(await h.call("restoreCancelledSegment", { segmentId: cancelledId })).toEqual({ ok: true });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.cancelledSegments).toEqual([]);
    expect(trip?.segments.find((s) => s.id === cancelledId)).toMatchObject({ status: "confirmed", changeNote: null });
    expect(trip?.segments.some((s) => s.title.includes("住宿待补"))).toBe(false);
    // Restored by hand: the same cancellation email does not cancel it again.
    expect(await scanAndStage(h, [cancelHotel()], { daily: true })).toBeNull();
  });

  test("of a whole flight booking cancels both legs in one entry; undo brings them back", async () => {
    const { h } = await harnessWithTrip();
    const cancelFlights = scanItem({ type: "flight", kind: "cancellation", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "msg-cancel-f", sourceSubject: "Booking REF001 cancelled" });
    const preview = await scanAndStage(h, [cancelFlights], { daily: true });
    expect(preview?.items[0]?.targetTitles).toEqual(["芝加哥 ORD → 蒙特利尔 YUL", "蒙特利尔 YUL → 魁北克城 YQB"]);
    const result = await h.call("confirmScanPreview", {});
    let trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.cancelledSegments).toHaveLength(2);
    expect(trip?.checklist.some((c) => c.label.includes("在线值机"))).toBe(false);
    await h.call("undoImportBatch", { batchId: result.batchId });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.cancelledSegments).toEqual([]);
    expect(trip?.segments.filter((s) => s.type === "flight").map((s) => s.status)).toEqual(["confirmed", "confirmed"]);
    expect(trip?.checklist.some((c) => c.label.includes("在线值机"))).toBe(true);
  });

  test("of a booking the app never had adds nothing", async () => {
    const h = createHarness();
    const preview = await scanAndStage(h, [
      scanItem({ type: "hotel", title: "Hotel Z", startAt: "2027-07-01T15:00", endAt: "2027-07-03T11:00", bookingRef: "Z1", sourceMessageId: "z-conf" }),
      scanItem({ type: "hotel", kind: "cancellation", title: "Hotel Z cancelled", startAt: "2027-07-01", bookingRef: "Z1", sourceMessageId: "z-cancel" }),
    ]);
    expect(preview?.counts).toMatchObject({ add: 0, cancel: 0, skip: 2 });
    expect(preview?.items.map((i) => i.reason)).toEqual(["该预订已取消", "已取消的预订，未收录"]);
  });
});

describe("a booking made again under a new reference", () => {
  const madeAgain = (over: Partial<ReturnType<typeof hotelQuebec>> = {}) => ({
    ...hotelQuebec(),
    bookingRef: "H-QUEBEC-2",
    priceText: "USD $365.00",
    alertText: "免费取消至 3月9日 16:00",
    cancelBy: "2027-03-09T16:00",
    sourceMessageId: "msg-hotel-again",
    sourceSubject: "Expedia travel confirmation - Hotel NOA Quebec (new itinerary)",
    sourceDate: "2027-01-28T09:00:00-06:00",
    ...over,
  });
  const cancelFirst = (over: Partial<ReturnType<typeof scanItem>> = {}) =>
    scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H-QUEBEC", sourceMessageId: "msg-cancel", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: "Your booking was cancelled - Hotel NOA Quebec", sourceDate: "2027-01-28T09:10:00-06:00", ...over });

  test("replaces the old booking when that one is cancelled: one stay in the itinerary, the old one listed as cancelled", async () => {
    const { h } = await harnessWithTrip();
    const preview = await scanAndStage(h, [madeAgain(), cancelFirst()], { daily: true });
    expect(preview?.counts).toMatchObject({ add: 1, cancel: 1, update: 0 });
    const confirmed = await h.call("confirmScanPreview", {});
    expect(confirmed).toMatchObject({ ok: true, added: 1, cancelled: 1 });
    let trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.title === "Hotel NOA Quebec").map((s) => [s.bookingRef, s.priceText, s.status])).toEqual([["H-QUEBEC-2", "USD $365.00", "confirmed"]]);
    expect(trip?.cancelledSegments.map((s) => s.bookingRef)).toEqual(["H-QUEBEC"]);
    expect(trip?.segments.some((s) => s.title.includes("住宿待补"))).toBe(false);
    // Its reminders are the new booking's.
    expect(trip?.checklist.filter((c) => c.label === "Hotel NOA Quebec 免费取消截止").map((c) => c.dueDate)).toEqual(["2027-03-09"]);

    // Read again, none of the three emails does anything.
    expect(await scanAndStage(h, [hotelQuebec(), madeAgain(), cancelFirst()], { daily: true })).toBeNull();
    expect((await scanAndStage(h, [hotelQuebec(), madeAgain(), cancelFirst()]))?.counts).toMatchObject({ add: 0, cancel: 0, update: 0 });
    await h.call("discardScanPreview", {});

    // Undo puts the first booking back and takes the second out.
    expect((await h.call("undoImportBatch", { batchId: confirmed.batchId })).ok).toBe(true);
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.title === "Hotel NOA Quebec").map((s) => [s.bookingRef, s.status])).toEqual([["H-QUEBEC", "confirmed"]]);
    expect(trip?.cancelledSegments).toEqual([]);
  });

  test("the same on the day of the first booking, and when the two emails arrive in different scans", async () => {
    const sameDay = await harnessWithTrip();
    const preview = await scanAndStage(sameDay.h, [madeAgain({ sourceDate: "2027-01-06T14:00:00-06:00" }), cancelFirst({ sourceDate: "2027-01-06T14:10:00-06:00" })], { daily: true });
    expect(preview?.counts).toMatchObject({ add: 1, cancel: 1 });

    const { h } = await harnessWithTrip();
    // First the new booking alone: a second booking for the same nights.
    expect((await scanAndStage(h, [madeAgain()], { daily: true }))?.counts).toMatchObject({ add: 1, cancel: 0 });
    await h.call("confirmScanPreview", {});
    expect((await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.title === "Hotel NOA Quebec")).toHaveLength(2);
    // Then the old one's cancellation: only the old one goes.
    expect((await scanAndStage(h, [cancelFirst()], { daily: true }))?.items[0]).toMatchObject({ status: "cancel", targetTitles: ["Hotel NOA Quebec"] });
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.title === "Hotel NOA Quebec").map((s) => s.bookingRef)).toEqual(["H-QUEBEC-2"]);
    expect(trip?.cancelledSegments.map((s) => s.bookingRef)).toEqual(["H-QUEBEC"]);
  });

  test("after the first booking was cancelled, the new one lands on the nights it left open", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [cancelFirst()], { daily: true });
    await h.call("confirmScanPreview", {});
    const preview = await scanAndStage(h, [madeAgain()], { daily: true });
    expect(preview?.items[0]).toMatchObject({ status: "fill", title: "Hotel NOA Quebec" });
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.find((s) => s.title === "Hotel NOA Quebec")).toMatchObject({ status: "confirmed", bookingRef: "H-QUEBEC-2" });
    expect(trip?.cancelledSegments.map((s) => s.bookingRef)).toEqual(["H-QUEBEC"]);
    expect(trip?.segments.some((s) => s.title.includes("住宿待补"))).toBe(false);
  });

  test("a stay deleted by hand does not keep a later booking for the same nights out", async () => {
    const { h } = await harnessWithTrip();
    const stay = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "Hotel NOA Quebec");
    await h.call("deleteSegment", { segmentId: stay?.id as number });
    // The deleted booking's own email stays out…
    expect(await scanAndStage(h, [hotelQuebec()], { daily: true })).toBeNull();
    // …a booking made afterwards does not.
    const preview = await scanAndStage(h, [madeAgain()], { daily: true });
    expect(preview?.items.map((i) => [i.title, i.status])).toEqual([["Hotel NOA Quebec", "fill"]]);
  });

  test("a cancellation that names another reference leaves the stored booking alone", async () => {
    const { h } = await harnessWithTrip();
    const other = { ...cancelFirst(), bookingRef: "SOMEONE-ELSE", sourceMessageId: "msg-cancel-other" };
    expect(await scanAndStage(h, [other], { daily: true })).toBeNull();
    expect((await h.call("getDashboard", {})).trips[0]?.cancelledSegments).toEqual([]);
  });
});

describe("one booking confirmed through two channels", () => {
  const hotelDirect = (over: Partial<ReturnType<typeof hotelQuebec>> = {}) => ({
    ...hotelQuebec(),
    title: "Hotel NOA Québec, a Tribute Portfolio Hotel",
    bookingRef: "MARRIOTT-77",
    priceText: null,
    provider: "Hotel NOA Quebec",
    sourceMessageId: "msg-hotel-direct",
    sourceSender: "Hotel NOA <reservations@hotelnoa.example>",
    sourceSubject: "Your reservation at Hotel NOA",
    sourceDate: "2027-01-06T09:20:00-06:00",
    ...over,
  });
  const notice = (ref: string) => scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: ref, sourceMessageId: `msg-cancel-${ref}`, sourceSubject: `Cancelled: ${ref}`, sourceDate: "2027-02-01T10:00:00-06:00" });
  const stayOf = async (h: Awaited<ReturnType<typeof harnessWithTrip>>["h"]) => (await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "hotel" && s.startAt.startsWith("2027-03-10")) ?? [];

  test("shows as one stay; when one of the two numbers is cancelled the stay is kept, flagged, and can be marked cancelled", async () => {
    for (const cancelledBy of ["MARRIOTT-77", "H-QUEBEC"]) {
      const h = createHarness();
      expect((await scanAndStage(h, [...threeCityTrip(), hotelDirect()]))?.counts).toMatchObject({ add: 5 });
      await h.call("confirmScanPreview", {});
      // One card, stored under the later email's number; the other number is remembered.
      expect((await stayOf(h)).map((s) => s.bookingRef)).toEqual(["MARRIOTT-77"]);

      const preview = await scanAndStage(h, [notice(cancelledBy)], { daily: true });
      expect(preview?.counts).toMatchObject({ update: 1, cancel: 0 });
      expect(preview?.items[0]?.note).toContain("请核对是否仍然有效");
      await h.call("confirmScanPreview", {});
      const [kept] = await stayOf(h);
      // Still in the itinerary, under the number that was not cancelled, saying what happened.
      expect(kept).toMatchObject({ status: "confirmed", bookingRef: cancelledBy === "MARRIOTT-77" ? "H-QUEBEC" : "MARRIOTT-77", changePending: true });
      expect(kept?.changeNote).toContain(`预订号 ${cancelledBy} 已取消`);
      // The same notice read again does nothing; neither does the other number's old confirmation.
      expect(await scanAndStage(h, [notice(cancelledBy), hotelQuebec(), hotelDirect()], { daily: true })).toBeNull();

      // The whole stay is in fact cancelled: one tap moves it to the cancelled list.
      expect(await h.call("markSegmentCancelled", { segmentId: kept?.id as number })).toEqual({ ok: true });
      const trip = (await h.call("getDashboard", {})).trips[0];
      expect(await stayOf(h)).toEqual([]);
      expect(trip?.cancelledSegments.map((s) => s.id)).toEqual([kept?.id as number]);
    }
  });

  test("a number merely quoted in the hotel's email is not proof of one booking: the stay is kept and flagged all the same", async () => {
    for (const cancelledBy of ["MARRIOTT-77", "H-QUEBEC"]) {
      const h = createHarness();
      await scanAndStage(h, [...threeCityTrip(), hotelDirect({ detailText: "Expedia 行程号 H-QUEBEC · 2 位成人" })]);
      await h.call("confirmScanPreview", {});
      const preview = await scanAndStage(h, [notice(cancelledBy)], { daily: true });
      expect(preview?.counts).toMatchObject({ cancel: 0, update: 1 });
      await h.call("confirmScanPreview", {});
      expect((await stayOf(h)).map((s) => [s.status, s.changePending])).toEqual([["confirmed", true]]);
    }
  });

  test("the hotel's own confirmation arriving later is not a second stay; undoing an import forgets what was noted about its bookings", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    const first = await h.call("confirmScanPreview", {});
    expect(await scanAndStage(h, [hotelDirect()], { daily: true })).toBeNull();
    expect(await stayOf(h)).toHaveLength(1);
    // Undo the import and scan again: the stay comes back as a new row, and
    // the hotel's email is read again rather than left pointing at the old one.
    await h.call("undoImportBatch", { batchId: first.batchId });
    await h.call("refreshFromEmail", {});
    expect(h.spawned[h.spawned.length - 1]?.message).not.toContain("msg-hotel-direct");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [...threeCityTrip(), hotelDirect()] });
    await h.call("confirmScanPreview", {});
    expect(await stayOf(h)).toHaveLength(1);
    // The other number still finds the stay.
    const other = (await stayOf(h))[0]?.bookingRef === "MARRIOTT-77" ? "H-QUEBEC" : "MARRIOTT-77";
    expect((await scanAndStage(h, [notice(other)], { daily: true }))?.counts.update).toBe(1);
  });

  test("the hotel's number is remembered also when it arrives next to another email about the stored booking", async () => {
    const { h } = await harnessWithTrip();
    // The platform's reminder (same reference, later) and the hotel's own confirmation, in one scan.
    const reminder = { ...hotelQuebec(), sourceMessageId: "msg-hotel-reminder", sourceSubject: "Your trip is coming up", sourceDate: "2027-02-20T09:00:00-06:00" };
    expect(await scanAndStage(h, [reminder, hotelDirect()], { daily: true })).toBeNull();
    const kept = await scanAndStage(h, [notice("MARRIOTT-77")], { daily: true });
    expect(kept?.items[0]).toMatchObject({ status: "update", targetTitles: ["Hotel NOA Quebec"] });
  });

  test("a stay booked again with the hotel on the same day is not lost when the platform booking is cancelled", async () => {
    const { h } = await harnessWithTrip();
    const direct = hotelDirect({ bookingRef: "83012345", priceText: "CAD $510.00", sourceDate: "2027-01-06T14:00:00-06:00" });
    const cancelPlatform = { ...notice("H-QUEBEC"), sourceDate: "2027-01-06T14:10:00-06:00" };
    const preview = await scanAndStage(h, [direct, cancelPlatform], { daily: true });
    expect(preview?.counts).toMatchObject({ update: 1, cancel: 0, add: 0 });
    expect(preview?.items.find((i) => i.status === "update")?.changes).toEqual([{ label: "预订号", oldValue: "H-QUEBEC", newValue: "83012345" }]);
    const confirmed = await h.call("confirmScanPreview", {});
    const [kept] = await stayOf(h);
    // The card now stands for the hotel's booking: its number, its price, its email.
    expect(kept).toMatchObject({ status: "confirmed", bookingRef: "83012345", priceText: "CAD $510.00", sourceSubject: "Your reservation at Hotel NOA", changePending: true });
    expect((await h.call("getDashboard", {})).trips[0]?.cancelledSegments).toEqual([]);
    expect((await h.call("getDashboard", {})).trips[0]?.segments.some((s) => s.title.includes("住宿待补"))).toBe(false);
    // Undo puts the platform booking back as it was.
    await h.call("undoImportBatch", { batchId: confirmed.batchId });
    expect((await stayOf(h))[0]).toMatchObject({ bookingRef: "H-QUEBEC", priceText: "USD $398.50", sourceSubject: "Expedia travel confirmation - Hotel NOA Quebec", changePending: false });
  });

  test("the same, with the hotel's booking read only after the cancellation was applied: it comes in as a booking of its own", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [{ ...notice("H-QUEBEC"), sourceDate: "2027-01-06T14:10:00-06:00" }], { daily: true });
    await h.call("confirmScanPreview", {});
    const direct = hotelDirect({ bookingRef: "83012345", priceText: null, sourceDate: "2027-01-06T14:00:00-06:00" });
    const preview = await scanAndStage(h, [direct], { daily: true });
    expect(preview?.items.map((i) => [i.status, i.bookingRef])).toEqual([["fill", "83012345"]]);
    await h.call("confirmScanPreview", {});
    const [stay] = await stayOf(h);
    expect(stay).toMatchObject({ status: "confirmed", bookingRef: "83012345", changePending: true });
    expect(stay?.changeNote).toContain("另一个预订号 H-QUEBEC 已取消");
  });
});

describe("a flight cancelled and replaced by the airline", () => {
  const cancelled = () => scanItem({ type: "flight", kind: "cancellation", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "msg-ac640-cancel", sourceSubject: "Your flight AC 640 has been cancelled", sourceDate: "2027-02-20T08:00:00-06:00" });
  const replacement = () => ({ ...outboundLeg1(), kind: "change" as const, subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T13:30", endAt: "2027-03-10T18:20", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-ac582", sourceSubject: "You have been rebooked on AC 642", sourceDate: "2027-02-20T08:05:00-06:00" });

  test("both notices in one scan: the leg lives on under the new number, whichever is listed first", async () => {
    for (const batch of [[cancelled(), replacement()], [replacement(), cancelled()]]) {
      const { h } = await harnessWithTrip();
      const preview = await scanAndStage(h, batch, { daily: true });
      expect(preview?.counts).toMatchObject({ update: 1, cancel: 0, add: 0 });
      await h.call("confirmScanPreview", {});
      const trip = (await h.call("getDashboard", {})).trips[0];
      expect(trip?.segments.filter((s) => s.type === "flight").map((f) => [f.subtitle, f.startAt, f.status])).toEqual([
        ["AC 642 · Air Canada", "2027-03-10T13:30", "confirmed"],
        ["AC 1830 · Air Canada Rouge", "2027-03-10T19:00", "confirmed"],
      ]);
      expect(trip?.cancelledSegments).toEqual([]);
    }
  });

  test("the leg keeps its own reference when an agency's number is also known for it", async () => {
    const { h } = await harnessWithTrip();
    const agency = [outboundLeg1(), outboundLeg2()].map((leg) => ({ ...leg, bookingRef: "72812345678901", provider: "Expedia", priceText: null, sourceMessageId: "msg-agency", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: "Expedia flight itinerary", sourceDate: "2027-01-05T14:10:00-06:00" }));
    // The agency's itinerary for the same flights: no second pair of cards, its number is noted.
    expect(await scanAndStage(h, agency, { daily: true })).toBeNull();
    for (const batch of [[cancelled(), replacement()], [replacement(), cancelled()]]) {
      const preview = await scanAndStage(h, batch);
      expect(preview?.counts).toMatchObject({ update: 1, cancel: 0, add: 0 });
      expect(preview?.items.find((i) => i.status === "update")?.changes.map((c) => c.label)).not.toContain("预订号");
      await h.call("discardScanPreview", {});
    }
    await scanAndStage(h, [cancelled(), replacement()]);
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.type === "flight").map((f) => [f.subtitle, f.bookingRef])).toEqual([
      ["AC 642 · Air Canada", "REF001"],
      ["AC 1830 · Air Canada Rouge", "REF001"],
    ]);
  });

  test("the cancellation one day, the replacement the next: the old flight is cancelled and the new one added", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [cancelled()], { daily: true });
    await h.call("confirmScanPreview", {});
    const preview = await scanAndStage(h, [replacement()], { daily: true });
    expect(preview?.counts.add).toBe(1);
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.type === "flight").map((f) => f.subtitle).sort()).toEqual(["AC 1830 · Air Canada Rouge", "AC 642 · Air Canada"]);
    expect(trip?.cancelledSegments.map((s) => s.subtitle)).toEqual(["AC 640 · Air Canada"]);
  });

  test("the same flight confirmed again after its cancellation comes back", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [cancelled()], { daily: true });
    await h.call("confirmScanPreview", {});
    const nextDay = { ...outboundLeg1(), startAt: "2027-03-11T11:35", endAt: "2027-03-11T16:25", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-ac640-again", sourceDate: "2027-02-20T09:00:00-06:00" };
    expect((await scanAndStage(h, [nextDay], { daily: true }))?.counts.add).toBe(1);
    // The original confirmation, read again, does not.
    await h.call("discardScanPreview", {});
    expect(await scanAndStage(h, [outboundLeg1()], { daily: true })).toBeNull();
  });
});

describe("what a scan changes follows through to the trip", () => {
  test("bookings cancelled at the edges of a trip leave room for what replaces them", async () => {
    const { h } = await harnessWithTrip();
    const cancel = (title: string, type: "hotel" | "flight", ref: string, date: string, id: string) => scanItem({ type, kind: "cancellation", title, startAt: date, bookingRef: ref, sourceMessageId: id });
    await scanAndStage(h, [cancel("Air Canada 预订已取消", "flight", "REF001", "2027-03-10", "x1"), cancel("Hotel NOA Quebec 预订已取消", "hotel", "H-QUEBEC", "2027-03-10", "x2"), cancel("Le Cormier Hotel Toronto 预订已取消", "hotel", "H-TORONTO", "2027-03-15", "x3")], { daily: true });
    await h.call("confirmScanPreview", {});
    // The trip keeps its dates: a replacement a day earlier still belongs to it.
    const replacement = scanItem({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "UA 4410", startAt: "2027-03-09T08:00", endAt: "2027-03-09T13:00", bookingRef: "NEWPNR", sourceMessageId: "x4" });
    const preview = await scanAndStage(h, [replacement], { daily: true });
    expect(preview?.items[0]).toMatchObject({ status: "add", tripTitle: "魁北克城 · 蒙特利尔 · 多伦多之行" });
  });

  test("a cancelled booking confirmed again is not cancelled a second time by the old notice", async () => {
    const { h } = await harnessWithTrip();
    const cancelled = scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H-QUEBEC", sourceMessageId: "msg-cancel", sourceDate: "2027-01-20T10:00:00-06:00" });
    await scanAndStage(h, [cancelled], { daily: true });
    await h.call("confirmScanPreview", {});
    // The same reference confirmed again five days later.
    const again = { ...hotelQuebec(), sourceMessageId: "msg-hotel-again", sourceDate: "2027-01-25T09:00:00-06:00" };
    expect((await scanAndStage(h, [again], { daily: true }))?.items[0]?.status).toBe("fill");
    await h.call("confirmScanPreview", {});
    // The next scan is not handed the old cancellation as unread, and if it
    // arrives all the same it does nothing.
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).toContain("msg-cancel");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [cancelled, hotelQuebec(), again] });
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.filter((s) => s.title === "Hotel NOA Quebec").map((s) => s.status)).toEqual(["confirmed"]);
  });

  test("a cancellation of something the app does not hold is read again next time, in case its booking arrives", async () => {
    const h = createHarness();
    const stray = scanItem({ type: "hotel", kind: "cancellation", title: "Hotel Z cancelled", startAt: "2027-07-01", bookingRef: "Z1", sourceMessageId: "z-cancel", sourceDate: "2027-05-03T10:00:00Z" });
    expect(await scanAndStage(h, [stray], { daily: true })).toBeNull();
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).not.toContain("z-cancel");
    // Its confirmation turns up together with it: nothing is added.
    const conf = scanItem({ type: "hotel", title: "Hotel Z", startAt: "2027-07-01T15:00", endAt: "2027-07-03T11:00", bookingRef: "Z1", sourceMessageId: "z-conf", sourceDate: "2027-05-01T10:00:00Z" });
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [conf, stray] });
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
  });
});

describe("a flight the airline renumbered", () => {
  test("stays one card: new number, new times", async () => {
    const { h } = await harnessWithTrip();
    const notice = { ...outboundLeg1(), kind: "change" as const, subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T12:30", endAt: "2027-03-10T17:20", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-renumber", sourceSubject: "Your flight has changed", sourceDate: "2027-02-02T08:00:00-06:00" };
    const preview = await scanAndStage(h, [notice], { daily: true });
    expect(preview?.items[0]?.changes.map((c) => c.label)).toEqual(["出发 / 开始", "到达 / 结束", "航班号"]);
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    const flights = trip?.segments.filter((s) => s.type === "flight") ?? [];
    expect(flights.map((f) => [f.subtitle, f.startAt])).toEqual([
      ["AC 642 · Air Canada", "2027-03-10T12:30"],
      ["AC 1830 · Air Canada Rouge", "2027-03-10T19:00"],
    ]);
    expect(trip?.checklist.find((c) => c.label.includes("在线值机"))?.label).toBe("办理 AC642 / AC1830 在线值机");
  });
});

describe("a scan limited to one trip or one missing leg", () => {
  const change = () => ({ ...outboundLeg1(), kind: "change" as const, startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-change", sourceSubject: "Schedule change for your flight AC 640", sourceDate: "2027-01-28T08:00:00-06:00" });

  test("does not use up what it leaves out: the next full scan still offers it", async () => {
    const { h } = await harnessWithTrip();
    const gap = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.type === "gap");
    expect((await h.call("rescanGapFromEmail", { gapSegmentId: gap?.id as number })).started).toBe(true);
    // The search for one missing leg also comes back with a change notice for a flight.
    await h.call("stageScanResults", { runId: lastRunId(h), scopeTripId: 1, scopeGapId: gap?.id as number, segments: [change()] });
    const scoped = (await h.call("getDashboard", {})).scanPreview;
    expect(scoped?.items[0]).toMatchObject({ status: "skip", reason: "不在本次检索范围" });
    await h.call("discardScanPreview", {});

    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).not.toContain("msg-change");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [change()] });
    expect((await h.call("getDashboard", {})).scanPreview?.counts).toMatchObject({ update: 1 });
  });

  test("another trip's booking found while syncing one trip is offered by the next scan", async () => {
    const { h, tripId } = await harnessWithTrip();
    const elsewhere = scanItem({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-10-02T15:00", endAt: "2027-10-05T11:00", bookingRef: "KYO1", city: "京都", sourceMessageId: "msg-kyoto" });
    const scoped = await scanAndStage(h, [elsewhere], { tripId });
    expect(scoped?.items[0]).toMatchObject({ status: "skip", reason: "日期与本行程不匹配" });
    await h.call("discardScanPreview", {});
    expect((await scanAndStage(h, [elsewhere], { daily: true }))?.counts.add).toBe(1);
  });
});

describe("undoing an import", () => {
  test("of the scan that created a trip removes the trip, with the cards and reminders derived from it", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    const confirmed = await h.call("confirmScanPreview", {});
    // Opening the app derives the missing-leg cards and the checklist.
    const before = (await h.call("getDashboard", {})).trips[0];
    expect(before?.segments.some((s) => s.isAuto)).toBe(true);
    expect(before?.checklist.some((c) => c.isAuto)).toBe(true);
    const undone = await h.call("undoImportBatch", { batchId: confirmed.batchId });
    expect(undone.message).not.toContain("已保留该行程");
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
    expect(h.sqlite.query("SELECT (SELECT count(*) FROM segments) + (SELECT count(*) FROM checklist_items) + (SELECT count(*) FROM dismissed_auto) AS n").get()).toEqual({ n: 0 });
  });

  test("keeps a trip the user has added to, and says so", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    const confirmed = await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    await h.call("addChecklistItem", { tripId: trip?.id as number, label: "带上滑雪手套" });
    const undone = await h.call("undoImportBatch", { batchId: confirmed.batchId });
    expect(undone.message).toContain("已保留该行程");
    // Nothing derived from the removed bookings is left behind, even before the next load.
    expect(h.sqlite.query("SELECT count(*) AS n FROM segments").get()).toEqual({ n: 0 });
    const left = (await h.call("getDashboard", {})).trips[0];
    // Their item stays; what was derived from the removed bookings is gone
    // (the two weather reminders belong to any trip that has dates).
    expect(left?.checklist.filter((c) => c.category !== "weather").map((c) => c.label)).toEqual(["带上滑雪手套"]);
    expect(left?.segments).toEqual([]);
    expect(h.sqlite.query("SELECT count(*) AS n FROM segments").get()).toEqual({ n: 0 });
  });

  test("of a schedule change puts the times back but keeps what was edited by hand since", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [{ ...outboundLeg1(), kind: "change" as const, startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-change", sourceDate: "2027-01-28T08:00:00-06:00" }], { daily: true });
    const confirmed = await h.call("confirmScanPreview", {});
    const flight = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("芝加哥"));
    const edit = { segmentId: flight?.id as number, type: "flight" as const, title: "芝加哥 ORD → 蒙特利尔 YUL（已升舱）", subtitle: flight?.subtitle ?? "", startDate: "2027-03-10", startTime: "13:35", endDate: "2027-03-10", endTime: "18:25", address: "ORD Terminal E", bookingRef: "REF001", provider: "Air Canada", priceText: "USD $520.00", detailText: "商务舱 · 2 件托运行李" };
    expect((await h.call("updateSegment", edit)).ok).toBe(true);
    await h.call("undoImportBatch", { batchId: confirmed.batchId });
    const after = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.id === flight?.id);
    expect(after).toMatchObject({ startAt: "2027-03-10T11:35", endAt: "2027-03-10T16:25", title: "芝加哥 ORD → 蒙特利尔 YUL（已升舱）", priceText: "USD $520.00", detailText: "商务舱 · 2 件托运行李", address: "ORD Terminal E" });
  });

  test("leaves a time the user has corrected since, and a booking they restored", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [{ ...outboundLeg1(), kind: "change" as const, startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25", startLabel: "", endLabel: "", dateLabel: "", sourceMessageId: "msg-change", sourceDate: "2027-01-28T08:00:00-06:00" }, scanItem({ type: "hotel", kind: "cancellation", title: "Brisson Hotel 预订已取消", startAt: "2027-03-13", bookingRef: "H-MONTREAL", sourceMessageId: "msg-cancel-m" })], { daily: true });
    const confirmed = await h.call("confirmScanPreview", {});
    let trip = (await h.call("getDashboard", {})).trips[0];
    const flight = trip?.segments.find((s) => s.title.startsWith("芝加哥"));
    await h.call("updateSegment", { segmentId: flight?.id as number, type: "flight", title: flight?.title ?? "", subtitle: flight?.subtitle ?? "", startDate: "2027-03-10", startTime: "14:05", endDate: "2027-03-10", endTime: "18:55", bookingRef: "REF001" });
    await h.call("restoreCancelledSegment", { segmentId: trip?.cancelledSegments[0]?.id as number });
    await h.call("undoImportBatch", { batchId: confirmed.batchId });
    trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.find((s) => s.id === flight?.id)?.startAt).toBe("2027-03-10T14:05");
    expect(trip?.segments.find((s) => s.title === "Brisson Hotel")?.status).toBe("confirmed");
  });

  test("fits the trip to the bookings it holds now, not to the dates it had before the import", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [scanItem({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", city: "魁北克城", sourceMessageId: "msg-dinner" })], { daily: true });
    const confirmed = await h.call("confirmScanPreview", {});
    const stay = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "Le Cormier Hotel Toronto");
    await h.call("updateSegment", { segmentId: stay?.id as number, type: "hotel", title: "Le Cormier Hotel Toronto", startDate: "2027-03-15", startTime: "15:00", endDate: "2027-03-19", endTime: "12:00", bookingRef: "H-TORONTO" });
    expect((await h.call("getDashboard", {})).trips[0]?.endDate).toBe("2027-03-19");
    await h.call("undoImportBatch", { batchId: confirmed.batchId });
    expect((await h.call("getDashboard", {})).trips[0]).toMatchObject({ startDate: "2027-03-10", endDate: "2027-03-19" });
  });
});

describe("decisions are remembered", () => {
  const dinner = () => scanItem({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", city: "魁北克城", sourceMessageId: "msg-dinner", sourceSubject: "Your reservation at La Bûche" });

  test("a discarded preview is not staged again by the daily scan, but a manual scan offers it", async () => {
    const { h } = await harnessWithTrip();
    expect((await scanAndStage(h, [dinner()], { daily: true }))?.counts.add).toBe(1);
    await h.call("discardScanPreview", {});
    expect(await scanAndStage(h, [dinner()], { daily: true })).toBeNull();
    expect((await scanAndStage(h, [dinner()]))?.counts.add).toBe(1);
    // Taken this time: it is in the trip, typed as a restaurant.
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.find((s) => s.title === "La Bûche")).toMatchObject({ type: "restaurant", city: "魁北克城" });
  });

  test("a deleted trip does not come back from the mailbox on its own", async () => {
    const { h, tripId } = await harnessWithTrip();
    await h.call("deleteTrip", { tripId });
    expect(await scanAndStage(h, threeCityTrip(), { daily: true })).toBeNull();
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
    // Asking for a scan by hand is asking to see everything again.
    expect((await scanAndStage(h, threeCityTrip()))?.counts.add).toBe(5);
  });

  test("a booking deleted from a trip is not offered again by the daily scan", async () => {
    const { h } = await harnessWithTrip();
    const seg = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "Brisson Hotel");
    expect(await h.call("deleteSegment", { segmentId: seg?.id as number })).toEqual({ ok: true });
    expect(await scanAndStage(h, threeCityTrip(), { daily: true })).toBeNull();
  });

  test("the daily scan keeps a preview the user has not looked at", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [dinner()], { daily: true });
    const next = await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(next).toEqual({ started: false, message: "有待确认的检索预览，本次自动检索已跳过。" });
    expect((await h.call("getDashboard", {})).scanPreview?.counts.add).toBe(1);
  });
});

describe("no booking is lost, and none is shut out for good", () => {
  const hotelDirect = (over: Partial<ReturnType<typeof hotelQuebec>> = {}) => ({
    ...hotelQuebec(),
    title: "Hotel NOA Québec, a Tribute Portfolio Hotel",
    bookingRef: "MARRIOTT-77",
    priceText: null,
    provider: "Hotel NOA Quebec",
    sourceMessageId: "msg-hotel-direct",
    sourceSender: "Hotel NOA <reservations@hotelnoa.example>",
    sourceSubject: "Your reservation at Hotel NOA",
    sourceDate: "2027-01-06T09:20:00-06:00",
    ...over,
  });
  const notice = (ref: string) => scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: ref, sourceMessageId: `msg-cancel-${ref}`, sourceSubject: `Cancelled: ${ref}`, sourceDate: "2027-02-01T10:00:00-06:00" });
  type H = Awaited<ReturnType<typeof harnessWithTrip>>["h"];
  const stayOf = async (h: H) => (await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "hotel" && s.startAt.startsWith("2027-03-10")) ?? [];
  const idle = { add: 0, fill: 0, update: 0, cancel: 0 };

  test("a first scan keeps the stay booked again with the hotel, though the platform booking was cancelled weeks later", async () => {
    const h = createHarness();
    const direct = hotelDirect({ bookingRef: "83012345", priceText: "CAD $498.00", sourceDate: "2027-01-06T14:00:00-06:00" });
    const cancelPlatform = { ...notice("H-QUEBEC"), sourceDate: "2027-01-20T10:00:00-06:00" };
    const preview = await scanAndStage(h, [...threeCityTrip(), direct, cancelPlatform]);
    expect(preview?.items.find((i) => i.bookingRef === "83012345")).toMatchObject({ status: "add" });
    expect(preview?.items.find((i) => i.bookingRef === "H-QUEBEC" && i.kind === "confirmation")).toMatchObject({ status: "skip", reason: "该预订已取消" });
    await h.call("confirmScanPreview", {});
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.title).toBe("魁北克城 · 蒙特利尔 · 多伦多之行");
    const [stay] = await stayOf(h);
    // In the itinerary, saying what to check.
    expect(stay).toMatchObject({ status: "confirmed", bookingRef: "83012345", priceText: "CAD $498.00", changePending: true });
    expect(stay?.changeNote).toContain("另一个预订号 H-QUEBEC 已取消");
    // Read again — together or one by one, by the daily scan or by hand — the emails change nothing.
    expect(await scanAndStage(h, [hotelQuebec(), direct, cancelPlatform], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelQuebec()], { daily: true })).toBeNull();
    const byHand = await scanAndStage(h, [hotelQuebec(), direct, cancelPlatform]);
    expect(byHand?.counts).toMatchObject(idle);
    expect(byHand?.items.find((i) => i.bookingRef === "83012345")).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("two rooms booked in one email are two cards; cancelling one room leaves the other", async () => {
    const h = createHarness();
    const room = (n: 1 | 2) => hotelDirect({ subtitle: `Room ${n} · Two Queens`, bookingRef: `8301234${4 + n}`, priceText: "CAD $255.00", sourceMessageId: "msg-rooms", sourceSubject: "Your reservation at Hotel NOA (2 rooms)" });
    const rest = threeCityTrip().filter((i) => i.title !== "Hotel NOA Quebec");
    expect((await scanAndStage(h, [...rest, room(1), room(2)]))?.counts).toMatchObject({ add: 6, skip: 0 });
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => s.bookingRef).sort()).toEqual(["83012345", "83012346"]);
    const preview = await scanAndStage(h, [notice("83012345")], { daily: true });
    expect(preview?.counts).toMatchObject({ cancel: 1, update: 0 });
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([["83012346", "confirmed", false]]);
    expect((await h.call("getDashboard", {})).trips[0]?.cancelledSegments.map((s) => s.bookingRef)).toEqual(["83012345"]);
  });

  test("a leg deleted from a two-leg email, or left unchecked at import, can be brought back by scanning again", async () => {
    const { h } = await harnessWithTrip();
    const leg2 = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title.startsWith("蒙特利尔 YUL"));
    await h.call("deleteSegment", { segmentId: leg2?.id as number });
    // The daily scan respects the deletion…
    expect(await scanAndStage(h, [outboundLeg1(), outboundLeg2()], { daily: true })).toBeNull();
    // …a scan the user starts reads the email again and offers the leg.
    await h.call("refreshFromEmail", {});
    expect(h.spawned[h.spawned.length - 1]?.message).not.toContain("msg-flight");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [outboundLeg1(), outboundLeg2()] });
    const preview = (await h.call("getDashboard", {})).scanPreview;
    expect(preview?.items.map((i) => [i.title, i.status === "skip"])).toEqual([["芝加哥 ORD → 蒙特利尔 YUL", true], ["蒙特利尔 YUL → 魁北克城 YQB", false]]);
    await h.call("confirmScanPreview", {});
    expect((await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "flight")).toHaveLength(2);

    // Left unchecked when the trip was first imported.
    const fresh = createHarness();
    const first = await scanAndStage(fresh, threeCityTrip());
    const kept = (first?.items ?? []).filter((i) => !i.title.startsWith("蒙特利尔 YUL")).map((i) => i.index);
    await fresh.call("confirmScanPreview", { selectedIndexes: kept });
    expect((await fresh.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.type === "flight")).toHaveLength(1);
    const again = await scanAndStage(fresh, [outboundLeg1(), outboundLeg2()]);
    expect(again?.items.find((i) => i.title.startsWith("蒙特利尔 YUL"))?.status).not.toBe("skip");
  });

  test("the way home deleted from a round-trip email: the missing-leg card's own search finds it again", async () => {
    const h = createHarness();
    const wayHome = scanItem({ ...outboundLeg1(), title: "多伦多 YYZ → 芝加哥 ORD", subtitle: "AC 713 · Air Canada", startAt: "2027-03-16T17:05", endAt: "2027-03-16T19:55", dateLabel: "", startLabel: "", endLabel: "", fromCity: "多伦多", toCity: "芝加哥" });
    await scanAndStage(h, [...threeCityTrip(), wayHome]);
    await h.call("confirmScanPreview", {});
    let trip = (await h.call("getDashboard", {})).trips[0];
    await h.call("deleteSegment", { segmentId: trip?.segments.find((s) => s.title === wayHome.title)?.id as number });
    trip = (await h.call("getDashboard", {})).trips[0];
    const gap = trip?.segments.find((s) => s.type === "gap" && s.title.includes("返程待补"));
    expect(gap).toBeDefined();
    expect((await h.call("rescanGapFromEmail", { gapSegmentId: gap?.id as number })).started).toBe(true);
    await h.call("stageScanResults", { runId: lastRunId(h), scopeTripId: trip?.id as number, scopeGapId: gap?.id as number, segments: [wayHome] });
    expect((await h.call("getDashboard", {})).scanPreview?.items[0]).toMatchObject({ status: "fill", title: wayHome.title });
  });

  test("an email holding a booking for this trip and one for another: syncing this trip does not use up the other", async () => {
    const { h, tripId } = await harnessWithTrip();
    const dinner = scanItem({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", city: "魁北克城", sourceMessageId: "msg-both" });
    const kyoto = scanItem({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-10-02T15:00", endAt: "2027-10-05T11:00", bookingRef: "KYO1", city: "京都", sourceMessageId: "msg-both" });
    const scoped = await scanAndStage(h, [dinner, kyoto], { tripId });
    expect(scoped?.items.map((i) => i.status)).toEqual(["add", "skip"]);
    await h.call("confirmScanPreview", {});
    // The email is not listed as done: the next scan reads it again and offers the stay.
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).not.toContain("msg-both");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [dinner, kyoto] });
    expect((await h.call("getDashboard", {})).scanPreview?.items.map((i) => [i.title, i.status])).toEqual([["La Bûche", "skip"], ["Park Hyatt Kyoto", "add"]]);
    await h.call("confirmScanPreview", {});
    // With the stay in, the email is done.
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).toContain("msg-both");
  });

  test("undoing the scan that kept a stay under its other number loses nothing when the mailbox is scanned again", async () => {
    const direct = hotelDirect({ bookingRef: "83012345", priceText: "CAD $510.00", sourceDate: "2027-01-06T14:00:00-06:00" });
    const cancelPlatform = { ...notice("H-QUEBEC"), sourceDate: "2027-01-06T14:10:00-06:00" };
    const undone = async () => {
      const { h } = await harnessWithTrip();
      await scanAndStage(h, [direct, cancelPlatform], { daily: true });
      const confirmed = await h.call("confirmScanPreview", {});
      await h.call("undoImportBatch", { batchId: confirmed.batchId });
      expect((await stayOf(h)).map((s) => [s.bookingRef, s.status])).toEqual([["H-QUEBEC", "confirmed"]]);
      return h;
    };
    // The daily scan leaves what was undone alone.
    const quiet = await undone();
    expect(await scanAndStage(quiet, [direct, cancelPlatform], { daily: true })).toBeNull();
    expect(await scanAndStage(quiet, [cancelPlatform], { daily: true })).toBeNull();
    // A scan by hand opens the cancellation again — and only that: the
    // hotel's email counts as read. It still does not take the stay off:
    // the hotel's booking is known, and the stay is kept under it as before.
    const h = await undone();
    await h.call("refreshFromEmail", {});
    const task = h.spawned[h.spawned.length - 1]?.message ?? "";
    expect(task).toContain("msg-hotel-direct");
    expect(task).not.toContain("msg-cancel-H-QUEBEC");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [cancelPlatform] });
    expect((await h.call("getDashboard", {})).scanPreview?.counts).toMatchObject({ cancel: 0, update: 1 });
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => [s.bookingRef, s.priceText, s.status])).toEqual([["83012345", "CAD $510.00", "confirmed"]]);
  });

  test("both numbers of a stay cancelled in one scan: the stay is cancelled, and nothing is left to read", async () => {
    for (const order of [["H-QUEBEC", "MARRIOTT-77"], ["MARRIOTT-77", "H-QUEBEC"]]) {
      const h = createHarness();
      await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
      await h.call("confirmScanPreview", {});
      const preview = await scanAndStage(h, order.map(notice), { daily: true });
      expect(preview?.counts).toMatchObject({ cancel: 1, update: 0 });
      await h.call("confirmScanPreview", {});
      expect(await stayOf(h)).toEqual([]);
      expect((await h.call("getDashboard", {})).trips[0]?.cancelledSegments).toHaveLength(1);
      expect(await scanAndStage(h, [...order.map(notice), hotelQuebec(), hotelDirect()], { daily: true })).toBeNull();
    }
  });

  test("a cancelled number is not picked up again as the stay's other number when old emails are read again", async () => {
    const h = createHarness();
    await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
    await h.call("confirmScanPreview", {});
    // The card's own number is cancelled: it moves to the platform's.
    await scanAndStage(h, [notice("MARRIOTT-77")], { daily: true });
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => s.bookingRef)).toEqual(["H-QUEBEC"]);
    // Both old confirmations read again by hand: nothing to do.
    expect((await scanAndStage(h, [hotelQuebec(), hotelDirect()]))?.counts).toMatchObject(idle);
    await h.call("discardScanPreview", {});
    // The platform's number cancelled too: nothing keeps the card now.
    const preview = await scanAndStage(h, [{ ...notice("H-QUEBEC"), sourceDate: "2027-02-03T10:00:00-06:00" }], { daily: true });
    expect(preview?.counts).toMatchObject({ cancel: 1, update: 0 });
    await h.call("confirmScanPreview", {});
    expect(await stayOf(h)).toEqual([]);
  });

  test("deleting a stay known under two numbers turns both down; a booking made through another channel afterwards is offered", async () => {
    const h = createHarness();
    await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
    await h.call("confirmScanPreview", {});
    const [stay] = await stayOf(h);
    await h.call("deleteSegment", { segmentId: stay?.id as number });
    // Neither of its two emails brings it back on its own…
    expect(await scanAndStage(h, [hotelQuebec(), hotelDirect()], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelQuebec()], { daily: true })).toBeNull();
    // …a scan by hand offers the stay again, once.
    const byHand = await scanAndStage(h, [hotelQuebec(), hotelDirect()]);
    expect(byHand?.items.filter((i) => i.status !== "skip")).toHaveLength(1);
    await h.call("discardScanPreview", {});
    expect(await scanAndStage(h, [hotelQuebec(), hotelDirect()], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelQuebec()], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelDirect()], { daily: true })).toBeNull();
    // The same nights booked through yet another channel are news.
    const third = hotelDirect({ bookingRef: "BKG-555-777", provider: "Booking.com", sourceSender: "Booking.com <noreply@booking.com>", sourceMessageId: "msg-hotel-third", sourceSubject: "Booking confirmed", sourceDate: "2027-02-10T09:00:00-06:00" });
    expect((await scanAndStage(h, [third], { daily: true }))?.items.map((i) => i.status)).toEqual(["fill"]);
  });

  test("undoing the first import keeps the daily scan quiet about all of its emails, the hotel's own confirmation included", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    const first = await h.call("confirmScanPreview", {});
    expect(await scanAndStage(h, [hotelDirect()], { daily: true })).toBeNull();
    await h.call("undoImportBatch", { batchId: first.batchId });
    expect(await scanAndStage(h, [...threeCityTrip(), hotelDirect()], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelDirect()], { daily: true })).toBeNull();
    expect((await h.call("getDashboard", {})).trips).toEqual([]);
  });

  test("a stay turned down in the preview is turned down under both its numbers, and offered whole again by hand", async () => {
    const h = createHarness();
    const first = await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
    // Everything but the stay is taken.
    const kept = (first?.items ?? []).filter((i) => i.status !== "skip" && !i.title.startsWith("Hotel NOA")).map((i) => i.index);
    await h.call("confirmScanPreview", { selectedIndexes: kept });
    expect(await stayOf(h)).toEqual([]);
    // Neither of its two emails brings it up again on its own.
    expect(await scanAndStage(h, [hotelQuebec()], { daily: true })).toBeNull();
    expect(await scanAndStage(h, [hotelDirect()], { daily: true })).toBeNull();
    // By hand both are read again, and the stay is offered once.
    await h.call("refreshFromEmail", {});
    const task = h.spawned[h.spawned.length - 1]?.message ?? "";
    expect(task).not.toContain("msg-hotel-1");
    expect(task).not.toContain("msg-hotel-direct");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [hotelQuebec(), hotelDirect()] });
    expect((await h.call("getDashboard", {})).scanPreview?.items.filter((i) => i.status !== "skip")).toHaveLength(1);
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => s.bookingRef)).toEqual(["MARRIOTT-77"]);
    // …with its other number known again: cancelling one of the two keeps the card.
    expect((await scanAndStage(h, [notice("MARRIOTT-77")], { daily: true }))?.counts).toMatchObject({ update: 1, cancel: 0 });
  });

  test("two confirmations of another trip's stay, found while syncing one trip, both stay open for the next scan", async () => {
    const { h, tripId } = await harnessWithTrip();
    const kyoto = scanItem({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-10-02T15:00", endAt: "2027-10-05T11:00", bookingRef: "KYO-EXP-1", provider: "Expedia", city: "京都", sourceMessageId: "msg-kyoto-1", sourceSender: "Expedia <noreply@expedia.com>", sourceDate: "2027-01-10T09:00:00-06:00" });
    const kyotoDirect = { ...kyoto, bookingRef: "PH-88001", provider: "Park Hyatt Kyoto", sourceMessageId: "msg-kyoto-2", sourceSender: "Park Hyatt <reservations@hyatt.com>", sourceDate: "2027-01-10T09:30:00-06:00" };
    const scoped = await scanAndStage(h, [kyoto, kyotoDirect], { tripId });
    expect(scoped?.items.map((i) => i.status)).toEqual(["skip", "skip"]);
    await h.call("discardScanPreview", {});
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    const task = h.spawned[h.spawned.length - 1]?.message ?? "";
    expect(task).not.toContain("msg-kyoto-1");
    expect(task).not.toContain("msg-kyoto-2");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [kyoto, kyotoDirect] });
    expect((await h.call("getDashboard", {})).scanPreview?.counts).toMatchObject({ add: 1, skip: 1 });
  });

  test("a second notice for a number already taken note of says nothing new", async () => {
    const h = createHarness();
    await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
    await h.call("confirmScanPreview", {});
    // The platform's number (the card's other number) is cancelled: the card is kept, flagged.
    await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
    await h.call("confirmScanPreview", {});
    const [kept] = await stayOf(h);
    await h.call("acknowledgeSegmentChange", { segmentId: kept?.id as number });
    // The platform's refund email repeats the cancellation: the card is not flagged again.
    const repeat = { ...notice("H-QUEBEC"), sourceMessageId: "msg-refund", sourceSubject: "Refund issued: H-QUEBEC", sourceDate: "2027-02-03T10:00:00-06:00" };
    expect(await scanAndStage(h, [repeat], { daily: true })).toBeNull();
    expect((await stayOf(h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([["MARRIOTT-77", "confirmed", false]]);
    // And it is done with: the next scan does not open it again.
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).toContain("msg-refund");
  });

  test("a booking made elsewhere is not swallowed by the old confirmation of a booking that is cancelled or was turned down", async () => {
    // Booked with the hotel at 08:40, before the platform's confirmation at 09:00.
    const direct = hotelDirect({ bookingRef: "83012345", priceText: "CAD $498.00", sourceDate: "2027-01-06T08:40:00-06:00" });
    // The platform booking was cancelled by an earlier scan; then both confirmations are read together.
    const cancelledFirst = await harnessWithTrip();
    await scanAndStage(cancelledFirst.h, [notice("H-QUEBEC")], { daily: true });
    await cancelledFirst.h.call("confirmScanPreview", {});
    const together = await scanAndStage(cancelledFirst.h, [direct, hotelQuebec()]);
    expect(together?.items.map((i) => [i.bookingRef, i.status])).toEqual([["83012345", "fill"], ["H-QUEBEC", "skip"]]);
    await cancelledFirst.h.call("confirmScanPreview", {});
    expect((await stayOf(cancelledFirst.h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([["83012345", "confirmed", true]]);

    // The same when the platform booking and its cancellation never left a card (a first scan).
    const neverStored = createHarness();
    await scanAndStage(neverStored, [...threeCityTrip(), notice("H-QUEBEC")]);
    await neverStored.call("confirmScanPreview", {});
    expect(await stayOf(neverStored)).toEqual([]);
    const later = await scanAndStage(neverStored, [direct, hotelQuebec()]);
    expect(later?.items.map((i) => [i.bookingRef, i.status === "skip"])).toEqual([["83012345", false], ["H-QUEBEC", true]]);

    // And when the platform booking was deleted by hand: its reminder stays out, the hotel's booking is offered.
    const deleted = await harnessWithTrip();
    const [stay] = await stayOf(deleted.h);
    await deleted.h.call("deleteSegment", { segmentId: stay?.id as number });
    const reminder = { ...hotelQuebec(), sourceMessageId: "msg-hotel-reminder", sourceSubject: "Your trip is coming up", sourceDate: "2027-02-20T09:00:00-06:00" };
    const daily = await scanAndStage(deleted.h, [reminder, direct], { daily: true });
    expect(daily?.items.map((i) => [i.bookingRef, i.status === "skip"])).toEqual([["H-QUEBEC", true], ["83012345", false]]);
  });

  test("a booking the user restored is not held to its cancellation afterwards", async () => {
    // Cancelled by a scan, restored by hand, then deleted: a scan by hand offers it again.
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
    await h.call("confirmScanPreview", {});
    const cancelled = (await h.call("getDashboard", {})).trips[0]?.cancelledSegments[0];
    expect(await h.call("restoreCancelledSegment", { segmentId: cancelled?.id as number })).toEqual({ ok: true });
    // The notice that was overruled is not applied again.
    expect(await scanAndStage(h, [notice("H-QUEBEC")], { daily: true })).toBeNull();
    expect((await stayOf(h)).map((s) => s.status)).toEqual(["confirmed"]);
    await h.call("deleteSegment", { segmentId: cancelled?.id as number });
    expect((await scanAndStage(h, [hotelQuebec()]))?.items[0]?.status).toBe("fill");

    // Marked cancelled by mistake, restored, the trip deleted: everything comes back by hand.
    const second = await harnessWithTrip();
    const [stay] = await stayOf(second.h);
    await second.h.call("markSegmentCancelled", { segmentId: stay?.id as number });
    await second.h.call("restoreCancelledSegment", { segmentId: stay?.id as number });
    await second.h.call("deleteTrip", { tripId: second.tripId });
    expect((await scanAndStage(second.h, threeCityTrip()))?.counts).toMatchObject({ add: 5, skip: 0 });

    // Cancelled by a scan, restored, then the first import undone: the same.
    const third = createHarness();
    await scanAndStage(third, threeCityTrip());
    const first = await third.call("confirmScanPreview", {});
    await scanAndStage(third, [notice("H-QUEBEC")], { daily: true });
    await third.call("confirmScanPreview", {});
    const gone = (await third.call("getDashboard", {})).trips[0]?.cancelledSegments[0];
    await third.call("restoreCancelledSegment", { segmentId: gone?.id as number });
    await third.call("undoImportBatch", { batchId: first.batchId });
    expect((await scanAndStage(third, threeCityTrip()))?.counts).toMatchObject({ add: 5, skip: 0 });
  });

  test("a notice with no booking number does not cancel a card whose other number was the one cancelled", async () => {
    const followUp = scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", sourceMessageId: "msg-cancel-unnamed", sourceSubject: "Your cancellation is complete", sourceDate: "2027-02-03T10:00:00-06:00" });
    for (const oneScan of [false, true]) {
      const h = createHarness();
      await scanAndStage(h, [...threeCityTrip(), hotelDirect()]);
      await h.call("confirmScanPreview", {});
      // The card stands under MARRIOTT-77; the platform's number is its other number.
      if (oneScan) {
        expect((await scanAndStage(h, [notice("H-QUEBEC"), followUp], { daily: true }))?.counts).toMatchObject({ cancel: 0 });
      } else {
        await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
        await h.call("confirmScanPreview", {});
        const preview = await scanAndStage(h, [followUp], { daily: true });
        expect(preview?.counts).toMatchObject({ cancel: 0, update: 1 });
        expect(preview?.items[0]?.note).toContain("没有写预订号");
      }
      await h.call("confirmScanPreview", {});
      expect((await stayOf(h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([["MARRIOTT-77", "confirmed", true]]);
    }
  });

  test("a notice under an agency's number that names one leg leaves that number standing for the other leg", async () => {
    const { h } = await harnessWithTrip();
    const agencyNo = "72812345678901";
    const agency = [outboundLeg1(), outboundLeg2()].map((leg) => ({ ...leg, bookingRef: agencyNo, provider: "Expedia", priceText: null, sourceMessageId: "msg-agency", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: "Expedia flight itinerary", sourceDate: "2027-01-05T14:10:00-06:00" }));
    expect(await scanAndStage(h, agency, { daily: true })).toBeNull();
    const legNotice = (code: string, at: string, id: string, date: string) => scanItem({ type: "flight", kind: "cancellation", title: `${code} cancelled`, subtitle: code, startAt: at, bookingRef: agencyNo, sourceMessageId: id, sourceSubject: `Flight ${code} cancelled`, sourceDate: date });
    await scanAndStage(h, [legNotice("AC 1830", "2027-03-10T19:00", "msg-x1", "2027-02-20T08:00:00-06:00")], { daily: true });
    await h.call("confirmScanPreview", {});
    const flagged = async () => ((await h.call("getDashboard", {})).trips[0]?.segments ?? []).filter((s) => s.type === "flight").map((f) => [f.subtitle.slice(0, 7).trim(), f.changePending]);
    expect(await flagged()).toEqual([["AC 640", false], ["AC 1830", true]]);
    // Two days later the same number's notice for the other leg is news about that leg.
    const preview = await scanAndStage(h, [legNotice("AC 640", "2027-03-10T11:35", "msg-x2", "2027-02-22T08:00:00-06:00")], { daily: true });
    expect(preview?.counts).toMatchObject({ update: 1, cancel: 0 });
    await h.call("confirmScanPreview", {});
    expect(await flagged()).toEqual([["AC 640", true], ["AC 1830", true]]);
  });

  test("two tickets on one order for the same day are two bookings, in a first scan and when the email is read again", async () => {
    const { h } = await harnessWithTrip();
    const ticket = (title: string) => scanItem({ type: "activity", title, startAt: "2027-03-11", bookingRef: "KLK-55120", provider: "Klook", city: "魁北克城", sourceMessageId: "msg-klook", sourceSender: "Klook <noreply@klook.com>", sourceSubject: "Your Klook order KLK-55120", sourceDate: "2027-01-12T09:00:00-06:00" });
    const cable = ticket("蒙莫朗西瀑布缆车 当日票");
    const walk = ticket("魁北克老城徒步导览");
    expect((await scanAndStage(h, [cable, walk], { daily: true }))?.counts).toMatchObject({ add: 2, skip: 0 });
    await h.call("confirmScanPreview", {});
    const titles = async () => ((await h.call("getDashboard", {})).trips[0]?.segments ?? []).filter((s) => s.type === "activity").map((s) => s.title).sort();
    expect(await titles()).toEqual([cable.title, walk.title].sort());
    // Read again: both are there, nothing to do.
    expect((await scanAndStage(h, [cable, walk]))?.counts).toMatchObject({ add: 0, skip: 2 });
    await h.call("discardScanPreview", {});
    // One of them deleted: a scan by hand brings back that one only.
    const gone = (await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === walk.title);
    await h.call("deleteSegment", { segmentId: gone?.id as number });
    expect((await scanAndStage(h, [cable, walk]))?.items.map((i) => [i.title, i.status])).toEqual([[cable.title, "skip"], [walk.title, "add"]]);
  });

  test("a booking whose number was corrected by hand and then deleted can still be brought back", async () => {
    const { h } = await harnessWithTrip();
    const [stay] = await stayOf(h);
    const edited = await h.call("updateSegment", { segmentId: stay?.id as number, type: "hotel", title: "Hotel NOA Quebec", startDate: "2027-03-10", startTime: "16:00", endDate: "2027-03-13", endTime: "12:00", bookingRef: "H-QUEBEC-FIXED", provider: "Expedia", priceText: "USD $398.50" });
    expect(edited.ok).toBe(true);
    // While the card is there, its email read again adds no second card.
    expect((await scanAndStage(h, [hotelQuebec()]))?.counts).toMatchObject(idle);
    await h.call("discardScanPreview", {});
    await h.call("deleteSegment", { segmentId: stay?.id as number });
    expect((await scanAndStage(h, [hotelQuebec()]))?.items[0]?.status).toBe("fill");
  });

  test("what a notice without a number asks is asked on a card: turned down with its preview, or deleted, the booking is asked about again when it comes in", async () => {
    const h = createHarness();
    const unnamed = scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", sourceMessageId: "msg-cancel-unnamed", sourceSubject: "Your cancellation", sourceDate: "2027-01-22T10:00:00-06:00" });
    await scanAndStage(h, [...threeCityTrip(), unnamed]);
    await h.call("discardScanPreview", {});
    // By hand again, this time without the notice: the stay comes in asking to be checked.
    await scanAndStage(h, threeCityTrip());
    await h.call("confirmScanPreview", {});
    const [stay] = await stayOf(h);
    expect(stay).toMatchObject({ status: "confirmed", bookingRef: "H-QUEBEC", changePending: true });
    expect(stay?.changeNote).toContain("没有写预订号");
    // Deleted and brought back: asked again.
    await h.call("deleteSegment", { segmentId: stay?.id as number });
    await scanAndStage(h, [hotelQuebec()]);
    await h.call("confirmScanPreview", {});
    const [again] = await stayOf(h);
    expect(again?.changePending).toBe(true);
    // Answered, it is not asked a third time — with or without the notice in the batch.
    await h.call("acknowledgeSegmentChange", { segmentId: again?.id as number });
    expect((await scanAndStage(h, [hotelQuebec(), unnamed]))?.counts).toMatchObject(idle);
    await h.call("discardScanPreview", {});
    expect(await scanAndStage(h, [hotelQuebec(), unnamed], { daily: true })).toBeNull();
    expect((await stayOf(h)).map((s) => [s.status, s.changePending])).toEqual([["confirmed", false]]);
  });

  test("cancelling one item of an order leaves the other items of that order alone", async () => {
    const { h } = await harnessWithTrip();
    const onOrder = (type: "activity" | "restaurant", title: string, startAt: string) =>
      scanItem({ type, title, startAt, bookingRef: "KLK-55120", provider: "Klook", city: "魁北克城", sourceMessageId: "msg-klook", sourceSender: "Klook <noreply@klook.com>", sourceSubject: "Your Klook order KLK-55120", sourceDate: "2027-01-12T09:00:00-06:00" });
    const cable = onOrder("activity", "蒙莫朗西瀑布缆车 当日票", "2027-03-11");
    const walk = onOrder("activity", "魁北克老城徒步导览", "2027-03-11");
    const dinner = onOrder("restaurant", "La Bûche 晚餐", "2027-03-12T19:00");
    await scanAndStage(h, [cable, walk, dinner], { daily: true });
    await h.call("confirmScanPreview", {});
    const cancelOf = (type: "activity" | "restaurant", title: string, startAt: string, id: string) =>
      scanItem({ type, kind: "cancellation", title, startAt, bookingRef: "KLK-55120", provider: "Klook", sourceMessageId: id, sourceSender: "Klook <noreply@klook.com>", sourceSubject: "Booking cancelled", sourceDate: "2027-02-01T10:00:00-06:00" });
    const live = async () => ((await h.call("getDashboard", {})).trips[0]?.segments ?? []).filter((s) => s.bookingRef === "KLK-55120").map((s) => s.title).sort();
    // One ticket named: that ticket only.
    const one = await scanAndStage(h, [cancelOf("activity", "蒙莫朗西瀑布缆车 当日票 预订已取消", "2027-03-11", "msg-klook-c1")], { daily: true });
    expect(one?.items[0]).toMatchObject({ status: "cancel", targetTitles: [cable.title] });
    await h.call("confirmScanPreview", {});
    expect(await live()).toEqual([dinner.title, walk.title].sort());
    // A name that fits nothing on the order: nothing is cancelled; what is on the order asks to be checked.
    const odd = await scanAndStage(h, [cancelOf("activity", "Whale Watching Cruise 已取消", "2027-03-11", "msg-klook-c2")], { daily: true });
    expect(odd?.counts).toMatchObject({ cancel: 0, update: 1 });
    expect(odd?.items[0]?.note).toContain("对不上");
    await h.call("confirmScanPreview", {});
    expect(await live()).toEqual([dinner.title, walk.title].sort());
    // The order as a whole (the notice names only the vendor): everything left on it.
    const whole = await scanAndStage(h, [cancelOf("activity", "Klook 订单已取消", "2027-02-01", "msg-klook-c3")], { daily: true });
    expect(whole?.items[0]).toMatchObject({ status: "cancel" });
    await h.call("confirmScanPreview", {});
    expect(await live()).toEqual([]);
  });

  test("a booking whose number was changed by hand is still found by the vendor's notices under the old number", async () => {
    for (const corrected of ["83012345", "H-QUEBEK"]) {
      const { h } = await harnessWithTrip();
      const [stay] = await stayOf(h);
      const edit = { segmentId: stay?.id as number, type: "hotel" as const, title: "Hotel NOA Quebec", startDate: "2027-03-10", startTime: "16:00", endDate: "2027-03-13", endTime: "12:00", bookingRef: corrected, provider: "Expedia", priceText: "USD $398.50" };
      expect((await h.call("updateSegment", edit)).ok).toBe(true);
      // A change of dates under the old number moves the card, not a second stay.
      const moved = { ...hotelQuebec(), kind: "change" as const, startAt: "2027-03-11T16:00", endAt: "2027-03-14T12:00", dateLabel: "", startLabel: "", endLabel: "", sourceMessageId: "msg-hotel-change", sourceSubject: "Your booking was changed", sourceDate: "2027-02-01T09:00:00-06:00" };
      const change = await scanAndStage(h, [moved], { daily: true });
      expect(change?.counts).toMatchObject({ update: 1, add: 0, fill: 0 });
      await h.call("discardScanPreview", {});
      // A cancellation under the old number reaches it: the card asks to be checked, and the notice is done with.
      const preview = await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
      expect(preview?.counts).toMatchObject({ update: 1, cancel: 0 });
      await h.call("confirmScanPreview", {});
      expect((await stayOf(h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([[corrected, "confirmed", true]]);
      expect(await scanAndStage(h, [notice("H-QUEBEC")], { daily: true })).toBeNull();
    }
  });

  test("a look-alike brought in by the import path is noted as the stored booking's other number", async () => {
    const { h } = await harnessWithTrip();
    const direct = hotelDirect({ bookingRef: "83012345", priceText: "CAD $510.00" });
    const ingested = await h.call("ingestSegments", { summary: "", segments: [direct] });
    expect(ingested).toMatchObject({ added: 0, skipped: 1 });
    // The platform booking is cancelled: the stay is kept under the hotel's number, not lost.
    const preview = await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
    expect(preview?.counts).toMatchObject({ cancel: 0, update: 1 });
    await h.call("confirmScanPreview", {});
    expect((await stayOf(h)).map((s) => [s.bookingRef, s.status, s.changePending])).toEqual([["83012345", "confirmed", true]]);

    // Both look-alikes ingested into an empty app: one card, the other number noted.
    const empty = createHarness();
    expect(await empty.call("ingestSegments", { summary: "", segments: [...threeCityTrip(), direct] })).toMatchObject({ added: 5, skipped: 1 });
    expect((await scanAndStage(empty, [notice((await stayOf(empty))[0]?.bookingRef as string)], { daily: true }))?.counts).toMatchObject({ cancel: 0, update: 1 });
  });

  test("a cancellation the user overruled does not take its confirmation with it when both are read again", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [notice("H-QUEBEC")], { daily: true });
    await h.call("confirmScanPreview", {});
    const cancelled = (await h.call("getDashboard", {})).trips[0]?.cancelledSegments[0];
    await h.call("restoreCancelledSegment", { segmentId: cancelled?.id as number });
    await h.call("deleteSegment", { segmentId: cancelled?.id as number });
    const preview = await scanAndStage(h, [hotelQuebec(), notice("H-QUEBEC")]);
    expect(preview?.items.map((i) => [i.kind, i.status])).toEqual([["confirmation", "fill"], ["cancellation", "skip"]]);
  });

  test("a booking marked cancelled by hand comes back only through news sent afterwards", async () => {
    const { h } = await harnessWithTrip();
    const [stay] = await stayOf(h);
    await h.call("markSegmentCancelled", { segmentId: stay?.id as number });
    // Its old confirmation, read again, stays out.
    expect((await scanAndStage(h, [hotelQuebec()]))?.items[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    await h.call("discardScanPreview", {});
    // Confirmed again under the same number the next day: taken up again.
    const again = { ...hotelQuebec(), sourceMessageId: "msg-hotel-again", sourceSubject: "Your booking is confirmed", sourceDate: "2027-02-02T09:00:00-06:00" };
    expect((await scanAndStage(h, [again], { daily: true }))?.items[0]?.status).toBe("fill");
  });

  test("a cancellation without a booking number, with two travellers on the flight: both legs stay and ask to be checked", async () => {
    const { h } = await harnessWithTrip();
    const spouse = [outboundLeg1(), outboundLeg2()].map((leg) => ({ ...leg, bookingRef: "SPOUSE9", sourceMessageId: "msg-flight-spouse", sourceDate: "2027-01-05T14:30:00-06:00" }));
    expect((await scanAndStage(h, spouse, { daily: true }))?.counts.add).toBe(2);
    await h.call("confirmScanPreview", {});
    const unnamed = scanItem({ type: "flight", kind: "cancellation", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", sourceMessageId: "msg-unnamed-cancel", sourceSubject: "Your flight was cancelled", sourceDate: "2027-02-20T08:00:00-06:00" });
    const preview = await scanAndStage(h, [unnamed], { daily: true });
    expect(preview?.counts).toMatchObject({ update: 1, cancel: 0 });
    expect(preview?.items[0]?.note).toContain("没有写预订号");
    expect(preview?.items[0]?.targetTitles).toHaveLength(2);
    await h.call("confirmScanPreview", {});
    const legs = (await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.subtitle.startsWith("AC 640")) ?? [];
    expect(legs.map((l) => [l.status, l.changePending])).toEqual([["confirmed", true], ["confirmed", true]]);
    expect(legs.every((l) => l.changeNote?.includes("这一段也已取消"))).toBe(true);
    // Read again, the notice does nothing more; one tap settles the leg that was in fact cancelled.
    expect(await scanAndStage(h, [unnamed], { daily: true })).toBeNull();
    await h.call("markSegmentCancelled", { segmentId: legs[1]?.id as number });
    expect(((await h.call("getDashboard", {})).trips[0]?.segments.filter((s) => s.subtitle.startsWith("AC 640")) ?? []).map((l) => l.bookingRef)).toEqual([legs[0]?.bookingRef as string]);
  });
});

describe("scan runs", () => {
  test("a running scan is reported, blocks a second one of the user's, and finishes when its result arrives", async () => {
    const h = createHarness();
    expect((await h.call("getDashboard", {})).scan).toMatchObject({ state: "idle", lastOkAt: null, problem: null });
    expect((await h.call("refreshFromEmail", {})).started).toBe(true);
    const running = (await h.call("getDashboard", {})).scan;
    expect(running).toMatchObject({ state: "running", origin: "manual", label: "检索邮件" });
    advanceMinutes(3);
    expect(await h.call("refreshFromEmail", {})).toEqual({ started: false, message: "已有一次检索正在进行（3 分钟前开始），完成后再试。" });
    expect(h.spawned).toHaveLength(1);
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [] });
    const done = (await h.call("getDashboard", {})).scan;
    expect(done.state).toBe("idle");
    expect(done.lastOkAt).not.toBeNull();
  });

  test("a scan that never returns is flagged and no longer blocks a new one; its late result is dropped", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", {});
    const deadRun = lastRunId(h);
    advanceMinutes(25);
    const stalled = (await h.call("getDashboard", {})).scan;
    expect(stalled).toMatchObject({ state: "stalled", problem: "上一次检索超过 20 分钟没有返回，可能已中断，可以重新检索。" });
    expect((await h.call("refreshFromEmail", {})).started).toBe(true);
    expect(h.spawned).toHaveLength(2);
    const staged = await h.call("stageScanResults", { runId: deadRun, segments: threeCityTrip() });
    expect(staged).toEqual({ staged: 0 });
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    expect((await h.call("getDashboard", {})).scan.state).toBe("running");
    await h.call("stageScanResults", { runId: lastRunId(h), segments: threeCityTrip() });
    expect((await h.call("getDashboard", {})).scanPreview?.counts.add).toBe(5);
  });

  test("a scan the user starts takes over from a running daily scan", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    const dailyRun = lastRunId(h);
    expect((await h.call("refreshFromEmail", {})).started).toBe(true);
    expect(await h.call("stageScanResults", { runId: dailyRun, segments: threeCityTrip() })).toEqual({ staged: 0 });
    // And a daily scan does not interrupt the user's.
    expect(await h.call("refreshFromEmail", { lookbackDays: 30 })).toEqual({ started: false, message: "已有一次检索正在进行，本次自动检索已跳过。" });
  });

  test("a result with no run id, or a mistyped one, is still accepted", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", {});
    expect(await h.call("stageScanResults", { runId: "not-the-id", segments: threeCityTrip() })).toEqual({ staged: 5 });
    await h.call("discardScanPreview", {});
    expect(await h.call("stageScanResults", { segments: threeCityTrip() })).toEqual({ staged: 5 });
  });

  test("a scan that cannot be started says so and leaves no run behind", async () => {
    const h = createHarness();
    h.failNextSpawn.error = "agent unavailable";
    expect(await h.call("refreshFromEmail", {})).toEqual({ started: false, message: "检索未能启动，请稍后重试。" });
    const scan = (await h.call("getDashboard", {})).scan;
    expect(scan).toMatchObject({ state: "idle", problem: "上次检索没能启动：agent unavailable" });
    expect((await h.call("refreshFromEmail", {})).started).toBe(true);
  });

  test("a daily scan that has not run for days is reported", async () => {
    const h = createHarness();
    await scanAndStage(h, [], { daily: true });
    expect((await h.call("getDashboard", {})).scan.problem).toBeNull();
    advanceMinutes(4 * 24 * 60);
    expect((await h.call("getDashboard", {})).scan.problem).toBe("每日自动检索已 4 天没有成功运行。");
  });

  test("a scan the user starts that cannot be started gives the running daily scan its place back", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    const dailyRun = lastRunId(h);
    h.failNextSpawn.error = "agent unavailable";
    expect((await h.call("refreshFromEmail", {})).started).toBe(false);
    expect((await h.call("getDashboard", {})).scan).toMatchObject({ state: "running", origin: "daily" });
    // The daily scan's result is still taken.
    expect(await h.call("stageScanResults", { runId: dailyRun, segments: threeCityTrip() })).toEqual({ staged: 5 });
    expect((await h.call("getDashboard", {})).scanPreview?.counts.add).toBe(5);
  });

  test("a scan that cannot be started leaves the preview that was waiting", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    h.failNextSpawn.error = "agent unavailable";
    expect((await h.call("refreshFromEmail", {})).started).toBe(false);
    expect((await h.call("getDashboard", {})).scanPreview?.counts.add).toBe(5);
  });

  test("a result delivered twice is taken once", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", {});
    const runId = lastRunId(h);
    expect(await h.call("stageScanResults", { runId, summary: "找到 5 条", segments: threeCityTrip() })).toEqual({ staged: 5 });
    await h.call("confirmScanPreview", {});
    // The agent retries the call it already made.
    expect(await h.call("stageScanResults", { runId, summary: "找到 5 条", segments: threeCityTrip() })).toEqual({ staged: 0 });
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    // A different result under the same id is a correction, not a repeat.
    expect(await h.call("stageScanResults", { runId, summary: "又找到 1 条", segments: [scanItem({ type: "activity", title: "CN Tower 门票", startAt: "2027-03-15T18:00", bookingRef: "CN88", sourceMessageId: "cn-1" })] })).toEqual({ staged: 1 });
  });

  test("a daily scan skipped because a preview is waiting is not reported as a scan that stopped running", async () => {
    const { h } = await harnessWithTrip();
    await scanAndStage(h, [scanItem({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", sourceMessageId: "msg-dinner" })], { daily: true });
    for (let day = 0; day < 4; day += 1) {
      advanceMinutes(24 * 60);
      expect((await h.call("refreshFromEmail", { lookbackDays: 30 })).started).toBe(false);
    }
    const dash = await h.call("getDashboard", {});
    expect(dash.scan.problem).toBeNull();
    expect(dash.scanPreview?.counts.add).toBe(1);
    // With no attempt at all for days, the scheduled job itself has stopped.
    advanceMinutes(4 * 24 * 60);
    expect((await h.call("getDashboard", {})).scan.problem).toBe("每日自动检索已 4 天没有运行。");
  });

  test("emails the scanner found nothing in are not opened again", async () => {
    const h = createHarness();
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    await h.call("stageScanResults", { runId: lastRunId(h), segments: [], reviewedMessageIds: ["promo-1", "promo-2"] });
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    expect(h.spawned[h.spawned.length - 1]?.message).toContain("promo-2、promo-1");
  });
});

describe("a preview that changed under the user", () => {
  test("is not discarded or confirmed on the strength of the old list", async () => {
    const { h } = await harnessWithTrip();
    const dinner = scanItem({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", sourceMessageId: "msg-dinner" });
    const first = await scanAndStage(h, [dinner]);
    advanceMinutes(1);
    const second = await scanAndStage(h, [dinner, scanItem({ type: "activity", title: "老城徒步", startAt: "2027-03-12T10:00", sourceMessageId: "msg-walk" })]);
    expect(second?.createdAt).not.toBe(first?.createdAt);
    // The page still shows the first list when the user taps.
    expect(await h.call("discardScanPreview", { previewCreatedAt: first?.createdAt })).toEqual({ ok: false });
    expect((await h.call("confirmScanPreview", { selectedIndexes: [0], previewCreatedAt: first?.createdAt })).ok).toBe(false);
    expect((await h.call("getDashboard", {})).scanPreview?.counts.add).toBe(2);
    // The refused tap decided nothing: no booking was recorded as turned down.
    expect(h.sqlite.query("SELECT count(*) AS n FROM scan_ledger WHERE outcome = 'declined'").get()).toEqual({ n: 0 });
    // Discarding the list actually on screen works.
    expect(await h.call("discardScanPreview", { previewCreatedAt: second?.createdAt })).toEqual({ ok: true });
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    expect(h.sqlite.query("SELECT count(*) AS n FROM scan_ledger WHERE outcome = 'declined'").get()).toEqual({ n: 2 });
  });
});

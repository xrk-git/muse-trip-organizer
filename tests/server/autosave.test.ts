// The autoSave setting: what a scan finds goes into the trips without the
// user confirming it — through the same path, with the same caution, and
// never bringing back what they had said no to.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, TEST_SETTINGS, type Harness, type HarnessSettings, type ScanItemInput } from "../harness";
import { advanceMinutes, freezeTime, hotelMontreal, hotelQuebec, lastRunId, outboundLeg1, outboundLeg2, scanAndStage, threeCityTrip } from "./fixtures";

const automatic = (over: HarnessSettings = {}): Harness => createHarness({ settings: { ...TEST_SETTINGS, autoSave: true, ...over } });
const dash = (h: Harness) => h.call("getDashboard", {});
const booked = async (h: Harness): Promise<string[]> => (await dash(h)).trips.flatMap((t) => t.segments.filter((s) => s.type !== "gap").map((s) => s.title));
const batches = (h: Harness): number => (h.sqlite.query("SELECT count(*) AS n FROM import_batches").get() as { n: number }).n;
const later = (item: ScanItemInput, over: Partial<ScanItemInput>): ScanItemInput => ({ ...item, sourceMessageId: `${item.sourceMessageId}-later`, sourceDate: "2027-01-25T09:00:00-06:00", ...over });

beforeEach(() => freezeTime());
afterAll(() => setSystemTime());

describe("with autoSave on", () => {
  test("a first scan the user starts fills the trips; there is nothing to confirm, and one tap undoes it", async () => {
    const h = automatic();
    expect((await h.call("refreshFromEmail", {})).message).toBe("已开始检索 · 新预订将自动保存");
    await h.call("stageScanResults", { runId: lastRunId(h), summary: "测试检索", segments: threeCityTrip() });
    const d = await dash(h);
    expect(d.scanPreview).toBeNull();
    expect(d.trips).toHaveLength(1);
    expect((await booked(h)).length).toBe(5);
    expect(d.lastImport).toMatchObject({ auto: true, added: 5, undone: false });
    expect(d.lastImport?.titles).toHaveLength(5);
    expect(d.refreshStatus).toStartWith("已写入：新增 5");
    const undone = await h.call("undoImportBatch", { batchId: d.lastImport?.id ?? null });
    expect(undone.ok).toBe(true);
    expect((await dash(h)).trips).toEqual([]);
  });

  test("it ends up exactly where confirming the preview does", async () => {
    const asked = createHarness();
    await scanAndStage(asked, threeCityTrip());
    await asked.call("confirmScanPreview", {});
    const auto = automatic();
    await scanAndStage(auto, threeCityTrip());
    await Promise.all([dash(asked), dash(auto)]); // the cards and checklist derived from the bookings
    const rows = (h: Harness, table: string, omit: string[]): unknown[] =>
      (h.sqlite.query(`SELECT * FROM ${table} ORDER BY id`).all() as Array<Record<string, unknown>>).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !omit.includes(k))));
    for (const table of ["trips", "segments", "checklist_items", "scan_ledger"]) expect(rows(auto, table, ["created_at"])).toEqual(rows(asked, table, ["created_at"]));
  });

  test("a daily scan saves a change and a cancellation, and both are still brought to the user's attention", async () => {
    const h = automatic();
    await scanAndStage(h, threeCityTrip());
    advanceMinutes(5);
    const preview = await scanAndStage(
      h,
      [later(outboundLeg1(), { kind: "change", startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25" }), later(hotelMontreal(), { kind: "cancellation", title: `${hotelMontreal().title} 预订已取消` })],
      { daily: true },
    );
    expect(preview).toBeNull();
    const d = await dash(h);
    expect(d.trips[0]?.segments.find((s) => s.title === outboundLeg1().title)).toMatchObject({ startAt: "2027-03-10T13:35", changePending: true });
    expect(d.trips[0]?.cancelledSegments.map((s) => s.title)).toEqual([hotelMontreal().title]);
    expect(d.reminders.filter((r) => r.kind === "change" || r.kind === "cancelled")).toHaveLength(2);
    expect(d.lastImport).toMatchObject({ auto: true, updated: 1, cancelled: 1 });
  });

  test("a cancellation that does not say which booking it means still cancels nothing and asks", async () => {
    const h = automatic();
    await scanAndStage(h, threeCityTrip());
    advanceMinutes(5);
    await scanAndStage(h, [later(hotelQuebec(), { kind: "cancellation", bookingRef: null, title: `${hotelQuebec().title} 预订已取消` })], { daily: true });
    const card = (await dash(h)).trips[0]?.segments.find((s) => s.title === hotelQuebec().title);
    expect(card).toMatchObject({ status: "confirmed", changePending: true });
    expect(card?.changeNote).toContain("这一段也已取消");
  });

  test("what the user deleted does not come back on its own — a scan they start asks about it, a daily one does not", async () => {
    const h = automatic();
    await scanAndStage(h, threeCityTrip());
    const hotel = (await dash(h)).trips[0]!.segments.find((s) => s.title === hotelQuebec().title)!;
    await h.call("deleteSegment", { segmentId: hotel.id });
    advanceMinutes(5);
    const before = batches(h);
    expect(await scanAndStage(h, threeCityTrip(), { daily: true })).toBeNull();
    expect(batches(h)).toBe(before);
    advanceMinutes(5);
    const preview = await scanAndStage(h, threeCityTrip());
    expect(preview?.items.filter((i) => i.status !== "skip").map((i) => i.title)).toEqual([hotelQuebec().title]);
    expect(batches(h)).toBe(before);
    expect(await booked(h)).not.toContain(hotelQuebec().title);
    // They want it after all.
    await h.call("confirmScanPreview", {});
    expect(await booked(h)).toContain(hotelQuebec().title);
  });

  test("new bookings are saved even when the same scan also finds something turned down before", async () => {
    const h = automatic();
    await scanAndStage(h, [outboundLeg1(), outboundLeg2(), hotelQuebec()]);
    const hotel = (await dash(h)).trips[0]!.segments.find((s) => s.title === hotelQuebec().title)!;
    await h.call("deleteSegment", { segmentId: hotel.id });
    advanceMinutes(5);
    const preview = await scanAndStage(h, [hotelQuebec(), hotelMontreal()]);
    expect(await booked(h)).toContain(hotelMontreal().title);
    expect(await booked(h)).not.toContain(hotelQuebec().title);
    expect(preview?.items.filter((i) => i.status !== "skip").map((i) => i.title)).toEqual([hotelQuebec().title]);
  });

  test("an undone import is not saved again by the next daily scan", async () => {
    const h = automatic();
    await scanAndStage(h, threeCityTrip());
    await h.call("undoImportBatch", { batchId: null });
    advanceMinutes(5);
    expect(await scanAndStage(h, threeCityTrip(), { daily: true })).toBeNull();
    expect((await dash(h)).trips).toEqual([]);
  });

  test("a scan that finds nothing says so to the user who started it", async () => {
    const h = automatic();
    expect((await scanAndStage(h, []))?.items).toEqual([]);
    expect(batches(h)).toBe(0);
  });

  test("the agent is told that nobody checks its results first", async () => {
    const h = automatic();
    await h.call("refreshFromEmail", {});
    expect(h.spawned[0]?.message).toContain("不再经过人工核对");
    expect(h.spawned[0]?.message).not.toContain("待确认预览");
    const en = automatic({ lang: "en" });
    await en.call("refreshFromEmail", {});
    expect(en.spawned[0]?.message).toContain("without anyone checking it first");
  });

  test("a save that fails leaves the preview on the page instead of losing it, and the next daily scan tries again first", async () => {
    const h = automatic();
    h.sqlite.run("CREATE TRIGGER broken BEFORE INSERT ON segments BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const preview = await scanAndStage(h, threeCityTrip());
    expect(preview?.counts.add).toBe(5);
    expect((await dash(h)).refreshStatus).toContain("预览已保留");
    advanceMinutes(5);
    expect((await h.call("refreshFromEmail", { lookbackDays: 30 })).started).toBe(false);
    h.sqlite.run("DROP TRIGGER broken");
    expect((await h.call("refreshFromEmail", { lookbackDays: 30 })).started).toBe(true);
    expect((await booked(h)).length).toBe(5);
  });
});

describe("the daily message", () => {
  test("names what was saved since the day before, and only then", async () => {
    const h = automatic();
    await scanAndStage(h, [outboundLeg1(), hotelQuebec()]);
    advanceMinutes(120);
    const first = await h.call("dailyReminderDigest", {});
    expect(first.hasContent).toBe(true);
    expect(first.message).toContain("【已从邮件自动保存】");
    expect(first.message).toContain(`· ${hotelQuebec().title} — 3月10日（`);
    advanceMinutes(24 * 60);
    expect((await h.call("dailyReminderDigest", {})).message).not.toContain("自动保存");
  });

  test("a long list is cut short", async () => {
    const h = automatic({ lang: "en" });
    const many = Array.from({ length: 11 }, (_, i) => ({ ...hotelQuebec(), title: `Test Lodge ${String.fromCharCode(65 + i)}${i}`, bookingRef: `LODGE${i}`, sourceMessageId: `lodge-${i}`, startAt: `2027-0${4 + Math.floor(i / 4)}-${String(3 + (i % 4) * 6).padStart(2, "0")}T15:00`, endAt: `2027-0${4 + Math.floor(i / 4)}-${String(5 + (i % 4) * 6).padStart(2, "0")}T11:00` }));
    await scanAndStage(h, many);
    const { message } = await h.call("dailyReminderDigest", {});
    expect(message.split("\n").filter((l) => l.startsWith("· Test Lodge"))).toHaveLength(8);
    expect(message).toContain("· and 3 more");
  });
});

describe("the switch", () => {
  test("is off for an app that was in use before it existed, and changes nothing until it is flipped", async () => {
    const h = createHarness({ settings: null });
    h.sqlite.query("INSERT INTO trips (title, start_date, end_date, created_at) VALUES ('Lisbon', '2027-05-10', '2027-05-14', 0)").run();
    expect((await dash(h)).settings.autoSave).toBe(false);
    expect((await scanAndStage(h, threeCityTrip()))?.counts.add).toBe(5);
    expect(batches(h)).toBe(0);
  });

  test("flipped on while a preview is waiting: the preview stays for the user, and the next daily scan sees to it if they do not", async () => {
    const h = createHarness();
    await scanAndStage(h, threeCityTrip());
    expect((await h.call("refreshFromEmail", { lookbackDays: 30 })).started).toBe(false);
    await h.call("saveSettings", { autoSave: true });
    expect((await dash(h)).scanPreview?.counts.add).toBe(5);
    expect(await booked(h)).toEqual([]);
    expect((await h.call("refreshFromEmail", { lookbackDays: 30 })).started).toBe(true);
    expect((await booked(h)).length).toBe(5);
    expect((await dash(h)).lastImport?.auto).toBe(true);
  });

  test("flipped off again: the next scan asks", async () => {
    const h = automatic();
    await h.call("saveSettings", { autoSave: false });
    expect((await scanAndStage(h, threeCityTrip()))?.counts.add).toBe(5);
    expect(await booked(h)).toEqual([]);
  });
});

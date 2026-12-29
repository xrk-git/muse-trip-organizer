// The app must open whatever is in its database. Rows written by earlier
// versions, half-filled bookings and damaged internal state may make a
// feature show less — they must never make the dashboard, the daily digest
// or a scan fail.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, scanItem, type Harness, type ScanItemInput } from "../harness";
import { freezeTime, lastRunId } from "./fixtures";

const NOW = new Date("2026-08-30T16:00:00Z");
beforeEach(() => freezeTime(NOW));
afterAll(() => setSystemTime());

function withMeta(key: string, value: string): Harness {
  const h = createHarness();
  h.sqlite.run("INSERT INTO meta (key, value) VALUES (?, ?)", [key, value]);
  return h;
}

describe("damaged internal state", () => {
  const DAMAGED_RUNS = ["not json", "{}", "null", "[]", "5", '{"runId":"r1","startedAt":1}', '{"id":7,"startedAt":1}', '{"id":"r1","startedAt":"yesterday"}', '{"id":"r1"}'];

  test.each(DAMAGED_RUNS)("a scan run stored as %s reads as no scan running", async (value) => {
    const h = withMeta("scan_run", value);
    expect((await h.call("getDashboard", {})).scan).toMatchObject({ state: "idle", startedAt: null, label: null });
    // …and does not stand in the way of starting one.
    expect((await h.call("refreshFromEmail", {})).started).toBe(true);
    expect((await h.call("getDashboard", {})).scan.state).toBe("running");
  });

  test("a scan run that lost its label or origin is still shown as running", async () => {
    const h = withMeta("scan_run", JSON.stringify({ id: "r1", startedAt: NOW.getTime() - 60_000 }));
    expect((await h.call("getDashboard", {})).scan).toMatchObject({ state: "running", origin: "manual", label: "" });
  });

  test.each(["not json", "{}", "5", "null", '[1, null, "kept"]'])("a list of replaced runs stored as %s does not stop a result from arriving", async (value) => {
    const h = withMeta("scan_superseded", value);
    await h.call("refreshFromEmail", {});
    const staged = await h.call("stageScanResults", { runId: lastRunId(h), segments: [scanItem({ type: "activity", title: "CN Tower 门票", startAt: "2026-09-05T18:00" })] });
    expect(staged.staged).toBe(1);
    // A run id that is on the list is still recognized.
    if (value.includes("kept")) {
      await h.call("discardScanPreview", {});
      expect(await h.call("stageScanResults", { runId: "kept", segments: [scanItem({ type: "activity", title: "别的门票", startAt: "2026-09-06T18:00" })] })).toEqual({ staged: 0 });
    }
  });

  test("timestamps and an error record that are not what they should be are ignored", async () => {
    const h = createHarness();
    for (const [key, value] of [
      ["scan_last_ok_at", "garbage"],
      ["scan_last_daily_ok_at", "also garbage"],
      ["scan_last_error", "{}"],
      ["scan_health_since", "not a date"],
    ]) {
      h.sqlite.run("INSERT INTO meta (key, value) VALUES (?, ?)", [key as string, value as string]);
    }
    const scan = (await h.call("getDashboard", {})).scan;
    expect(scan).toMatchObject({ state: "idle", lastOkAt: null, lastDailyOkAt: null, problem: null });
    // The unusable "since" marker was replaced, so the overdue check works again.
    expect(Number.isNaN(Date.parse(h.meta("scan_health_since") ?? ""))).toBe(false);
    expect((await h.call("dailyReminderDigest", {})).ok).toBe(true);
  });

  test.each(["not json", "{}", "null", "[]", '{"createdAt":"2026-08-29T14:00:00.000Z","segments":"nope"}'])("a staged preview stored as %s reads as no preview", async (value) => {
    const h = withMeta("scan_preview", value);
    expect((await h.call("getDashboard", {})).scanPreview).toBeNull();
    expect((await h.call("confirmScanPreview", {})).ok).toBe(false);
  });

  test("a staged preview keeps its sound entries and leaves the damaged ones out", async () => {
    const sound = { type: "activity", title: "CN Tower 门票", subtitle: "", startAt: "2026-09-05T18:00", endAt: null, dateLabel: "9月5日", startLabel: "18:00 入场", endLabel: "", address: null, bookingRef: "CN88", provider: "CN Tower", priceText: "CAD $45", detailText: "", alertText: null, sourceMessageId: "cn-1", vouchers: [] };
    const damaged = [{}, null, 7, { type: "weird", title: "x", startAt: "2026-09-05" }, { type: "hotel", title: 7, startAt: "2026-09-05" }, { type: "hotel", title: "没有日期" }, { ...sound, title: "结束时间不是文字", endAt: 5 }, { ...sound, title: "凭证不是列表", vouchers: "x" }];
    const h = withMeta("scan_preview", JSON.stringify({ createdAt: 5, scopeTripId: "1", scopeGapId: {}, scopeGapTitle: 3, summary: null, origin: "weird", reviewedMessageIds: "x", segments: [...damaged, sound] }));
    const preview = (await h.call("getDashboard", {})).scanPreview;
    expect(preview).toMatchObject({ createdAt: "", scopeTripId: null, scopeGapId: null, scopeGapTitle: null, summary: "" });
    expect(preview?.items.map((i) => [i.title, i.status])).toEqual([["CN Tower 门票", "add"]]);
    expect(await h.call("confirmScanPreview", {})).toMatchObject({ ok: true, added: 1 });
    expect((await h.call("getDashboard", {})).trips[0]?.segments.map((s) => s.title)).toEqual(["CN Tower 门票"]);
  });
});

describe("a date far from any real trip", () => {
  // A year misread by the scanner or mistyped by hand. Looking for nights
  // without a bed used to walk every night up to it: seconds per page load.
  test.each([
    ["a stay that ends in the year 9999", "2026-08-30T15:00", "9999-12-31T11:00", null],
    ["a second stay two centuries later", "2026-08-30T15:00", "2026-08-31T11:00", "2226-11-29T15:00"],
  ])("%s does not slow the app down", async (_name, checkIn, checkOut, laterStay) => {
    const h = createHarness();
    h.sqlite.run("INSERT INTO trips (id, title, start_date, end_date, created_at) VALUES (1, '多伦多', '2026-08-30', '2026-08-31', 1)");
    h.sqlite.run("INSERT INTO segments (trip_id, type, title, start_at, end_at, from_city, to_city, created_at) VALUES (1, 'flight', '芝加哥 ORD → 多伦多 YYZ', '2026-08-30T08:00', '2026-08-30T12:00', '芝加哥', '多伦多', 1)");
    h.sqlite.run("INSERT INTO segments (trip_id, type, title, start_at, end_at, city, created_at) VALUES (1, 'hotel', 'Le Cormier Hotel Toronto', ?, ?, '多伦多', 1)", [checkIn, checkOut]);
    if (laterStay) h.sqlite.run("INSERT INTO segments (trip_id, type, title, start_at, end_at, city, created_at) VALUES (1, 'hotel', 'Hotel Y', ?, ?, '蒙特利尔', 1)", [laterStay, laterStay.replace("-29T15", "-30T11")]);
    const before = performance.now();
    const dash = await h.call("getDashboard", {});
    await h.call("dailyReminderDigest", {});
    expect(performance.now() - before).toBeLessThan(1500);
    // The bookings are all there; no card is invented for the years in between.
    expect(dash.trips[0]?.segments.filter((s) => s.type !== "gap")).toHaveLength(laterStay ? 3 : 2);
    expect(dash.trips[0]?.segments.some((s) => s.title.includes("住宿待补"))).toBe(false);
  });
});

// ---------- randomized ----------
//
// Each round fills a fresh database with rows no version of the app would
// write on purpose — unparseable dates, empty titles, bookings pointing at
// a trip that is gone, derived rows with stray keys, damaged state — and
// then uses the app: loads, the digest, a scan round-trip, hand edits.
// Nothing may throw, and every answer must fit its declared shape (the
// harness checks responses the way the platform does).
//
// Rounds are seeded, so a failure names the seed that reproduces it.
// FUZZ_ROUNDS / FUZZ_SEED widen the run: `FUZZ_ROUNDS=500 bun run test`.

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = ["flight", "hotel", "train", "bus", "ferry", "car", "restaurant", "activity", "manual", "gap"] as const;
const BOOKING_TYPES = TYPES.filter((t) => t !== "gap");
const TITLES = ["", "A → B", "芝加哥 ORD → 蒙特利尔 YUL", "蒙特利尔 YUL → 魁北克城 YQB", "多伦多 YYZ → 芝加哥 ORD", "Hotel NOA Quebec", "Brisson Hotel · 蒙特利尔", "Le Cormier Hotel Toronto", "→", " → ", "多伦多 → 芝加哥 · 返程待补", "住宿待补", "魁北克城 → 蒙特利尔 · 交通待补", "x".repeat(300), "CN Tower 门票", "Montréal → Toronto", "a→b→c", "上海虹桥 → 北京南"];
const DATES = ["2026-08-21", "2026-08-25", "2026-08-28", "2026-08-29", "2026-08-30", "2026-08-31", "2026-09-01", "2026-09-02", "2026-09-05", "2026-09-20", "2027-01-03", "2027-03-10"];
const TIMES = ["", "T00:00", "T08:06", "T11:35", "T14:10", "T16:00", "T23:59"];
const BAD_DATETIMES = ["", "garbage", "2026-09-31T10:00", "2026-13-01", "2026-1-5", "2026-08-30T24:61", "2026-08-30 14:00", "T10:00", "2026-08-30T", "0000-00-00", "9999-12-31T23:59", "2026-08-30T14:10:00-06:00"];
const CITIES = ["", "蒙特利尔", "Montreal", "Montréal", "多伦多", "Toronto", "芝加哥", "Chicago", "魁北克城", "weird city", "上海", " ", "→"];
const ALERTS = [null, "", "免费取消至 8月23日 16:00 · 逾期收首晚+税", "座位未选 · 建议提前选座", "free cancellation until 2026-09-01", "免费取消至 9月1日", "免费取消至 2月30日 25:00", "返程未确认", "Free cancellation before Dec 3, 2026 6:00 PM"];
const REFS = [null, "", "ABC123", "LEG001", "H-QUEBEC", " "];
const SUBTITLES = ["", "AC 640 · Air Canada", "AC 1830 · Air Canada Rouge", "VIA Rail Train #62", "G1234", "Room, 1 King Bed"];
const AUTO_KEYS = [null, null, "gap:move:2026-08-31:蒙特利尔>多伦多", "gap:return:多伦多>芝加哥", "gap:stay:2026-08-30:2026-08-31", "garbage", "gap:move::>", "checkin:1", "todo:gap:return:多伦多>芝加哥", "seat:2", "cancel:3", "deposit:3", "checkin:999"];
const CATEGORIES = ["deadline", "prepare", "gap", "travel", "weather"] as const;
const STATE: Array<[string, string[]]> = [
  ["scan_run", ["not json", "{}", '{"runId":1}', `{"id":"r1","startedAt":${NOW.getTime() - 60_000},"origin":"manual","label":"x"}`, `{"id":"r1","startedAt":${NOW.getTime() - 3_600_000},"origin":"daily"}`, "null"]],
  ["scan_superseded", ["not json", "{}", '["a","b"]', "5"]],
  ["scan_last_ok_at", ["garbage", "", "2026-08-29T10:00:00Z"]],
  ["scan_last_daily_ok_at", ["garbage", "2026-08-21T10:00:00Z", "2026-08-30T10:00:00Z"]],
  ["scan_last_error", ["", "boom", "{}", '{"at":"2026-08-30T10:00:00Z","message":"x"}']],
  ["scan_health_since", ["", "garbage", "2026-08-02T00:00:00Z"]],
  ["scan_origin", ["daily", "manual", "weird"]],
  ["refresh_status", ["", "x".repeat(500)]],
  ["scan_preview", ["not json", "{}", '{"createdAt":5,"segments":[{"type":"weird","title":7}]}', '{"createdAt":"x","scopeTripId":99,"scopeGapId":99,"summary":null,"segments":[{}]}', '{"createdAt":"2026-08-29T14:00:00.000Z","summary":"s","segments":[{"type":"activity","title":"CN Tower 门票","startAt":"2026-08-30T18:00","bookingRef":"CN88"}]}']],
];

type Round = { h: Harness; r: () => number; pick: <T>(xs: readonly T[]) => T; chance: (p: number) => boolean; item: () => ScanItemInput; trips: number; segments: number; checks: number };

function oddDatabase(seed: number): Round {
  const r = seeded(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const chance = (p: number): boolean => r() < p;
  const when = (): string => (chance(0.15) ? pick(BAD_DATETIMES) : `${pick(DATES)}${pick(TIMES)}`);
  const h = createHarness();
  const trips = Math.floor(r() * 4);
  const anyTrip = (): number => (chance(0.08) ? 99 : Math.max(1, Math.ceil(r() * Math.max(1, trips))));
  for (let id = 1; id <= trips; id++) {
    h.sqlite.run("INSERT INTO trips (id, title, start_date, end_date, status, origin, destinations_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      id,
      pick(TITLES) || "行程",
      chance(0.1) ? pick(BAD_DATETIMES) : pick(DATES),
      chance(0.1) ? pick(BAD_DATETIMES) : pick(DATES),
      pick(["auto", "booked", "weird"]),
      pick(CITIES),
      pick(["[]", '["蒙特利尔","多伦多"]', "not json", "[1,2]", '{"a":1}', "null"]),
      NOW.getTime(),
    ]);
  }
  const segments = Math.floor(r() * 14);
  for (let id = 1; id <= segments; id++) {
    const type = pick(TYPES);
    h.sqlite.run(
      "INSERT INTO segments (id, trip_id, type, title, subtitle, start_at, end_at, date_label, address, booking_ref, provider, price_text, detail_text, alert_text, source, source_message_id, user_note, is_plan, sort_order, status, change_note, changed_at, source_subject, source_date, city, from_city, to_city, cancel_by, auto_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        anyTrip(),
        type,
        pick(TITLES),
        pick(SUBTITLES),
        when(),
        chance(0.4) ? null : when(),
        pick(["", "8月30日 周日", "garbage"]),
        pick([null, "", "40 Linden St, Toronto, ON, M5T1A1 Canada"]),
        pick(REFS),
        pick(["", "Air Canada", "Expedia"]),
        pick([null, "", "USD $241.30", "free"]),
        pick(["", "2 位成人 · 押金 CAD 200"]),
        pick(ALERTS),
        pick(["email", "manual", "system"]),
        pick([null, "", "18c0ffee0001", "old-flight"]),
        pick([null, "", "记得要高楼层"]),
        type !== "gap" && chance(0.15) ? 1 : 0,
        Math.floor(r() * 500),
        chance(0.15) ? "cancelled" : "confirmed",
        chance(0.2) ? pick(["时间有变", "", "已取消（据邮件「x」）"]) : null,
        chance(0.2) ? NOW.getTime() - Math.floor(r() * 1e9) : null,
        pick([null, "", "Your booking"]),
        pick([null, "", "garbage", "2026-08-02T10:00:00-06:00", "2026-08-29T10:00:00Z"]),
        pick(CITIES),
        pick(CITIES),
        pick(CITIES),
        chance(0.7) ? null : when(),
        type === "gap" ? pick(AUTO_KEYS) : chance(0.05) ? pick(AUTO_KEYS) : null,
        NOW.getTime(),
      ],
    );
  }
  const checks = Math.floor(r() * 8);
  for (let id = 1; id <= checks; id++) {
    h.sqlite.run("INSERT INTO checklist_items (id, trip_id, label, due_date, category, is_done, sort_order, auto_key, segment_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      id,
      anyTrip(),
      pick(TITLES) || "事项",
      chance(0.4) ? null : chance(0.2) ? pick(BAD_DATETIMES) : pick(DATES),
      pick(CATEGORIES),
      chance(0.3) ? 1 : 0,
      id * 10,
      pick(AUTO_KEYS),
      chance(0.5) ? null : Math.ceil(r() * 16),
      NOW.getTime(),
    ]);
  }
  for (let i = Math.floor(r() * 3); i > 0; i--) h.sqlite.run("INSERT INTO dismissed_auto (trip_id, key, created_at) VALUES (?, ?, ?)", [Math.ceil(r() * 3), pick(AUTO_KEYS) ?? "k", NOW.getTime()]);
  for (const [key, values] of STATE) if (chance(0.3)) h.sqlite.run("INSERT INTO meta (key, value) VALUES (?, ?)", [key, pick(values)]);
  // What a scanning agent might hand back, within what the action accepts.
  const item = (): ScanItemInput =>
    scanItem({
      type: pick(BOOKING_TYPES),
      title: pick(TITLES) || "x",
      startAt: chance(0.1) ? pick(BAD_DATETIMES.filter((b) => b.length >= 10)) : `${pick(DATES)}${pick(TIMES)}`,
      endAt: chance(0.5) ? null : when(),
      subtitle: pick(SUBTITLES),
      bookingRef: pick(REFS),
      alertText: pick(ALERTS),
      sourceMessageId: pick([null, "18c0ffee0001", "old-flight", "new-1", "new-2"]),
      ...(chance(0.5) ? { kind: pick(["confirmation", "change", "cancellation"] as const) } : {}),
      ...(chance(0.5) ? { city: pick(CITIES), fromCity: pick(CITIES), toCity: pick(CITIES) } : {}),
      ...(chance(0.3) ? { sourceDate: pick(["garbage", "2026-08-30T10:00:00Z", "2026-07-02T10:00:00-06:00", ""]) } : {}),
      ...(chance(0.3) ? { cancelBy: when() } : {}),
    });
  return { h, r, pick, chance, item, trips, segments, checks };
}

async function useTheApp({ h, r, pick, chance, item, trips, segments, checks }: Round, at: (step: string) => void): Promise<void> {
  const rowsOf = (d: Awaited<ReturnType<typeof load>>): string => JSON.stringify(d.trips.map((t) => [t.id, t.segments.map((s) => [s.id, s.type, s.title]), t.checklist.map((c) => [c.id, c.label])]));
  const load = () => h.call("getDashboard", {});
  at("first load");
  const first = await load();
  at("second load");
  // Loading derives rows; loading again must find nothing left to do.
  expect(rowsOf(await load())).toBe(rowsOf(first));
  at("digest");
  await h.call("dailyReminderDigest", {});

  at("start a scan");
  const started = await h.call("refreshFromEmail", chance(0.5) ? { lookbackDays: 30 } : {});
  at("scan result");
  await h.call("stageScanResults", { runId: started.started ? lastRunId(h) : null, summary: "随机", segments: Array.from({ length: Math.floor(r() * 6) }, item) });
  at("load with preview");
  const preview = (await load()).scanPreview;
  if (preview && chance(0.7)) {
    at("confirm");
    const confirmed = await h.call("confirmScanPreview", chance(0.5) ? {} : { selectedIndexes: preview.items.filter(() => chance(0.6)).map((i) => i.index), previewCreatedAt: preview.createdAt });
    at("load after confirm");
    await load();
    if (confirmed.ok && chance(0.6)) {
      at("undo");
      await h.call("undoImportBatch", { batchId: confirmed.batchId });
      at("load after undo");
      await load();
    }
  } else if (preview) {
    at("discard");
    await h.call("discardScanPreview", { previewCreatedAt: preview.createdAt });
  }

  for (let i = 0; i < 4; i++) {
    const segmentId = Math.ceil(r() * (segments + 3));
    const tripId = Math.ceil(r() * (trips + 1));
    const itemId = Math.ceil(r() * (checks + 2));
    const edit = pick(["update", "move", "split", "delete", "acknowledge", "restore", "rename", "delete item", "tick"] as const);
    at(`edit: ${edit}`);
    if (edit === "update") await h.call("updateSegment", { segmentId, type: pick(BOOKING_TYPES), title: pick(TITLES).slice(0, 100) || "t", startDate: pick(DATES), startTime: pick(["", "08:00"]), endDate: pick(["", ...DATES]), endTime: pick(["", "12:00"]) });
    else if (edit === "move") await h.call("moveSegment", { segmentId, targetTripId: tripId });
    else if (edit === "split") await h.call("moveSegment", { segmentId, targetTripId: null, newTripTitle: pick(["", "拆出来的行程"]) });
    else if (edit === "delete") await h.call("deleteSegment", { segmentId });
    else if (edit === "acknowledge") await h.call("acknowledgeSegmentChange", { segmentId });
    else if (edit === "restore") await h.call("restoreCancelledSegment", { segmentId });
    else if (edit === "rename") await h.call("renameTrip", { tripId, title: "改名" });
    else if (edit === "delete item") await h.call("deleteChecklistItem", { itemId });
    else await h.call("toggleChecklist", { itemId, isDone: chance(0.5) });
    at(`load after edit: ${edit}`);
    await load();
  }
  at("digest at the end");
  await h.call("dailyReminderDigest", {});
}

test(
  "random odd data: loading, the digest, a scan and hand edits never fail",
  async () => {
    const rounds = Number(process.env.FUZZ_ROUNDS ?? 16);
    const base = Number(process.env.FUZZ_SEED ?? 1);
    const failures: string[] = [];
    for (let seed = base; seed < base + rounds; seed++) {
      let step = "filling the database";
      try {
        await useTheApp(oddDatabase(seed), (s) => {
          step = s;
        });
      } catch (e) {
        failures.push(`seed ${seed}, ${step}: ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300)}`);
      }
    }
    expect(failures).toEqual([]);
  },
  600_000,
);

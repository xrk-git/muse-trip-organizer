// Upgrading a database written by the previous version of the app: the
// stored trip, its hand-made checklist, a staged preview and an old import
// batch must all keep working after migration 0012.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { MIGRATIONS_DIR, createHarness, migrationsUpTo, scanItem, schema, type Harness } from "../harness";
import { freezeTime, lastRunId } from "./fixtures";

beforeEach(() => freezeTime(new Date("2026-08-30T16:00:00Z"))); // mid-trip, the day before flying home
afterAll(() => setSystemTime());

const CREATED = Date.parse("2026-07-24T20:00:00Z");

type LegacySegment = { type: string; title: string; subtitle?: string; startAt: string; endAt?: string | null; address?: string | null; ref?: string | null; provider?: string; price?: string | null; detail?: string; alert?: string | null; source?: string; msg?: string | null; note?: string | null };

// A trip as the previous version stored it: a multi-city itinerary whose
// trains were recorded under the catch-all "manual" type.
const LEGACY_SEGMENTS: LegacySegment[] = [
  { type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada · 经济舱 (T)", startAt: "2026-08-25T11:35", endAt: "2026-08-25T16:25", ref: "LEG001", provider: "Air Canada", price: "USD $365.20（两段航班总价）", alert: "座位未选 · 建议提前选座", msg: "old-flight" },
  { type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "AC 1830 · Air Canada Rouge", startAt: "2026-08-25T19:00", endAt: "2026-08-25T20:05", ref: "LEG001", provider: "Air Canada", msg: "old-flight" },
  { type: "hotel", title: "Hotel NOA Quebec", startAt: "2026-08-25T16:00", endAt: "2026-08-28T12:00", address: "100 rue du Marché, Québec City, QC, G1R2B5 Canada", ref: "LEGH1", provider: "Expedia", price: "USD $398.50", detail: "2 位成人 · 押金 CAD 200", alert: "免费取消至 8月23日 16:00 · 逾期收首晚+税", msg: "old-h1", note: "记得要高楼层" },
  { type: "manual", title: "魁北克城 QBEC → 蒙特利尔 MTRL", subtitle: "VIA Rail Train #62", startAt: "2026-08-28T08:06", endAt: "2026-08-28T11:26", provider: "VIA Rail", source: "manual" },
  { type: "hotel", title: "Brisson Hotel · 蒙特利尔", startAt: "2026-08-28T15:00", endAt: "2026-08-30T11:00", address: "12 Rue des Érables, Montréal, QC, H2X 1Y4 Canada", ref: "LEGH2", provider: "Expedia", price: "USD $406.10 · 已付清", alert: "免费取消至 8月25日 15:00", msg: "old-h2" },
  { type: "manual", title: "蒙特利尔 MTRL → 多伦多 TRTO", subtitle: "VIA Rail Train #57", startAt: "2026-08-30T08:46", endAt: "2026-08-30T14:18", ref: "LEGV57", provider: "VIA Rail", source: "manual" },
  { type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2026-08-30T15:00", endAt: "2026-08-31T12:00", address: "40 Linden St, Toronto, ON, M5T1A1 Canada", ref: "LEGH3", provider: "Expedia", price: "USD $241.30 · 已付清", msg: "old-h3" },
  { type: "flight", title: "多伦多 YYZ → 芝加哥 ORD", subtitle: "AC 715 · Air Canada", startAt: "2026-08-31T14:10", endAt: "2026-08-31T17:05", ref: "LEG715", provider: "Air Canada", price: "USD $263.40", msg: "old-return" },
];

const LEGACY_CHECKS: Array<{ category: string; label: string; dueDate: string | null; done: boolean }> = [
  { category: "prepare", label: "为 AC 640 / AC 1830 选座", dueDate: null, done: true },
  { category: "deadline", label: "Hotel NOA 免费取消截止", dueDate: "2026-08-23", done: false },
  { category: "gap", label: "预订魁北克城 → 蒙特利尔交通（8月28日）", dueDate: "2026-08-28", done: true },
  { category: "prepare", label: "办理 Air Canada 在线值机", dueDate: "2026-08-24", done: true },
  { category: "weather", label: "出发前 3 天：天气与穿衣主提醒", dueDate: "2026-08-22", done: true },
];

function legacyDatabase(): Database {
  const sqlite = new Database(":memory:");
  migrate(drizzle(sqlite), { migrationsFolder: migrationsUpTo("0011_add_trip_expenses") });
  sqlite.run("INSERT INTO trips (id, title, start_date, end_date, summary, created_at) VALUES (1, '夏末加拿大三城行', '2026-08-25', '2026-08-31', '芝加哥 → 魁北克城 → 蒙特利尔 → 多伦多 · 2 位成人', ?)", [CREATED]);
  const insertSeg = sqlite.prepare(
    "INSERT INTO segments (trip_id, type, title, subtitle, start_at, end_at, address, booking_ref, provider, price_text, detail_text, alert_text, source, source_message_id, user_note, sort_order, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  LEGACY_SEGMENTS.forEach((s, i) => {
    insertSeg.run(s.type, s.title, s.subtitle ?? "", s.startAt, s.endAt ?? null, s.address ?? null, s.ref ?? null, s.provider ?? "", s.price ?? null, s.detail ?? "", s.alert ?? null, s.source ?? "email", s.msg ?? null, s.note ?? null, (i + 1) * 10, CREATED);
  });
  const insertCheck = sqlite.prepare("INSERT INTO checklist_items (trip_id, label, due_date, category, is_done, sort_order, created_at) VALUES (1, ?, ?, ?, ?, ?, ?)");
  LEGACY_CHECKS.forEach((c, i) => insertCheck.run(c.label, c.dueDate, c.category, c.done ? 1 : 0, (i + 1) * 10, CREATED));
  sqlite.run("INSERT INTO trip_expenses (trip_id, date, label, amount, currency, category, created_at) VALUES (1, '2026-08-26', '晚餐', 86.5, 'CAD', 'food', ?)", [CREATED]);
  sqlite.run("INSERT INTO meta (key, value) VALUES ('seed_done', '1'), ('last_synced_at', '2026-07-24T15:57:00-05:00'), ('legacy_text_fixes_v1', '2026-08-02T00:00:00Z'), ('scan_origin', 'daily'), ('refresh_status', '每日自动检索（8月29日）：没有新的确认邮件。')");
  return sqlite;
}

function upgraded(sqlite: Database = legacyDatabase()): Harness {
  // createHarness applies every migration: only 0012 is new to this database.
  return createHarness({ sqlite, migrationsFolder: MIGRATIONS_DIR });
}

describe("a database from the previous version", () => {
  test("migrates in place: only the new migration runs and every stored row survives", () => {
    const sqlite = legacyDatabase();
    const before = (sqlite.query("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }).n;
    const h = upgraded(sqlite);
    const after = (h.sqlite.query("SELECT count(*) AS n FROM __drizzle_migrations").get() as { n: number }).n;
    expect(after - before).toBe(1);
    expect((h.sqlite.query("SELECT count(*) AS n FROM segments").get() as { n: number }).n).toBe(LEGACY_SEGMENTS.length);
    expect(h.sqlite.query("SELECT status, city, auto_key FROM segments WHERE id = 1").get()).toEqual({ status: "confirmed", city: "", auto_key: null });
    expect(h.sqlite.query("SELECT user_note FROM segments WHERE title = 'Hotel NOA Quebec'").get()).toEqual({ user_note: "记得要高楼层" });
  });

  test("loads as before, with nothing invented for the legs and nights that are already covered", async () => {
    const h = upgraded();
    const dash = await h.call("getDashboard", {});
    const trip = dash.trips[0];
    expect(trip).toMatchObject({ title: "夏末加拿大三城行", startDate: "2026-08-25", endDate: "2026-08-31", bookingDone: 8, bookingTotal: 8, status: "booked" });
    expect(trip?.segments.map((s) => s.type)).toEqual(["flight", "flight", "hotel", "manual", "hotel", "manual", "hotel", "flight"]);
    expect(trip?.segments.some((s) => s.type === "gap")).toBe(false);
    expect(trip?.cancelledSegments).toEqual([]);
    expect(trip?.expenses).toHaveLength(1);
    // The hand-made checklist is untouched; the one thing still ahead is
    // added — check-in for tomorrow's flight home.
    const legacy = trip?.checklist.filter((c) => !c.isAuto) ?? [];
    expect(legacy.map((c) => [c.label, c.isDone])).toEqual(LEGACY_CHECKS.map((c) => [c.label, c.done]));
    expect(trip?.checklist.filter((c) => c.isAuto).map((c) => [c.label, c.dueLabel])).toEqual([["办理 AC715 在线值机", "8月30日 14:10 起（起飞前 24 小时）"]]);
    expect(dash.reminders.map((r) => [r.urgency, r.title])).toEqual([["today", "办理 AC715 在线值机"]]);
    expect(dash.scan).toMatchObject({ state: "idle", problem: null });
  });

  test("a scan re-reading the old emails proposes nothing, even with trains now typed as trains", async () => {
    const h = upgraded();
    await h.call("refreshFromEmail", { lookbackDays: 30 });
    const prompt = h.spawned[0]?.message ?? "";
    expect(prompt).toContain("预订号 LEG715");
    await h.call("stageScanResults", {
      runId: lastRunId(h),
      segments: [
        scanItem({ type: "flight", title: "Toronto YYZ → Chicago ORD", subtitle: "AC 715", startAt: "2026-08-31T14:10", endAt: "2026-08-31T17:05", bookingRef: "LEG715", sourceMessageId: "old-return" }),
        scanItem({ type: "train", title: "Montréal → Toronto", subtitle: "VIA Rail 57", startAt: "2026-08-30T08:46", bookingRef: "LEGV57", sourceMessageId: "via-63", fromCity: "蒙特利尔", toCity: "多伦多" }),
        scanItem({ type: "hotel", title: "Brisson Hotel · 酒店直发入住确认", startAt: "2026-08-28T16:00", endAt: "2026-08-30T11:00", bookingRef: "10000001", sourceMessageId: "hotel-direct" }),
      ],
    });
    const dash = await h.call("getDashboard", {});
    expect(dash.scanPreview).toBeNull();
    expect(dash.trips[0]?.segments).toHaveLength(8);
  });

  test("a preview staged before the upgrade still opens and can be confirmed", async () => {
    const sqlite = legacyDatabase();
    const oldPreview = {
      createdAt: "2026-08-29T14:00:00.000Z",
      scopeTripId: null,
      scopeGapId: null,
      scopeGapTitle: null,
      summary: "找到 1 条新的确认",
      segments: [{ type: "activity", title: "CN Tower 门票", subtitle: "", startAt: "2026-08-30T18:00", endAt: null, dateLabel: "8月30日", startLabel: "18:00 入场", endLabel: "", address: null, bookingRef: "CN88", provider: "CN Tower", priceText: "CAD $45", detailText: "", alertText: null, sourceMessageId: "cn-1", vouchers: [] }],
    };
    sqlite.run("INSERT INTO meta (key, value) VALUES ('scan_preview', ?)", [JSON.stringify(oldPreview)]);
    const h = upgraded(sqlite);
    const preview = (await h.call("getDashboard", {})).scanPreview;
    expect(preview?.items[0]).toMatchObject({ status: "add", kind: "confirmation", title: "CN Tower 门票", sender: null, changes: [] });
    expect(await h.call("confirmScanPreview", { previewCreatedAt: preview?.createdAt })).toMatchObject({ ok: true, added: 1 });
    expect((await h.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "CN Tower 门票")?.type).toBe("activity");
  });

  test("an import recorded before the upgrade can still be undone", async () => {
    const sqlite = legacyDatabase();
    const payload = { addedSegmentIds: [8], createdTripIds: [], gapSnapshots: [], tripRangesBefore: [], autoDoneChecklistIds: [], addedVoucherIds: [], updatedSnapshots: [], addedNoteIds: [], noteBlobKeys: [], touchedTripIds: [1], counts: { added: 1, filled: 0, skipped: 0, updated: 0, notes: 0 } };
    sqlite.run("INSERT INTO import_batches (id, kind, summary, payload, undone, created_at) VALUES (1, 'scan', '已写入：新增 1 · 补充缺失 0 · 跳过 0', ?, 0, ?)", [JSON.stringify(payload), CREATED]);
    const h = upgraded(sqlite);
    expect((await h.call("getDashboard", {})).lastImport).toMatchObject({ id: 1, added: 1, cancelled: 0, undone: false });
    expect((await h.call("undoImportBatch", { batchId: 1 })).ok).toBe(true);
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.segments.some((s) => s.title.startsWith("多伦多 YYZ"))).toBe(false);
    // With the flight home gone, the app now says the way home is missing.
    expect(trip?.segments.find((s) => s.type === "gap")?.title).toBe("多伦多 → 芝加哥 · 返程待补");
  });

  test("forecasts fetched by the previous version stay on screen, and survive a refresh that fails", async () => {
    const sqlite = legacyDatabase();
    const insert = sqlite.prepare("INSERT INTO weather_snapshots (trip_id, city_key, city_label, stay_label, query, location, summary, current_desc, current_temp, temp_unit, forecast_json, trip_days_json, fetched_at) VALUES (1, ?, ?, '', ?, ?, '', 'Snow', -5, '°C', ?, ?, ?)");
    const days = JSON.stringify([{ date: "2026-08-30", summary: "Snow", high: -2, low: -9, precipitationChance: 60 }]);
    for (const [key, label, query] of [["quebec", "魁北克城", "Quebec City, Quebec, Canada"], ["montreal", "蒙特利尔", "Montreal, Quebec, Canada"], ["toronto", "多伦多", "Toronto, Ontario, Canada"], ["chicago", "芝加哥 · 出发日", "Chicago, Texas, USA"]]) {
      insert.run(key as string, label as string, query as string, label as string, days, days, Date.parse("2026-08-29T15:00:00Z"));
    }
    const h = upgraded(sqlite);
    const shown = (await h.call("getDashboard", {})).weathers[0];
    // Every city of the trip has its forecast, paired by the key the page uses.
    expect(shown?.destinations.map((d) => d.label)).toEqual(["魁北克城", "蒙特利尔", "多伦多", "芝加哥 · 出发日"]);
    expect(shown?.snapshots.map((s) => s.cityKey)).toEqual(shown?.destinations.map((d) => d.key));

    // The weather service is down: nothing scripted, every lookup fails.
    const failed = await h.call("refreshWeather", { tripId: 1 });
    expect(failed).toMatchObject({ fetched: 0, failed: 4 });
    expect(h.weatherQueries).toEqual(["Québec City, QC, G1R2B5 Canada", "Montréal, QC, H2X 1Y4 Canada", "Toronto, ON, M5T1A1 Canada", "Chicago"]);
    expect((h.sqlite.query("SELECT count(*) AS n FROM weather_snapshots").get() as { n: number }).n).toBe(4);
    expect((await h.call("getDashboard", {})).weathers[0]?.snapshots).toHaveLength(4);

    // One city answers: its forecast is replaced, the others keep their last good one.
    h.weather.set("Toronto", { location: "Toronto", conditions: { description: "Cloudy", temperature: 1, unit: "C", high: 3, low: -2 }, forecast_days: [{ date: "2026-08-30", summary: "Cloudy", high: 3, low: -2, precipitation_chance: 20 }] });
    expect(await h.call("refreshWeather", { tripId: 1 })).toMatchObject({ fetched: 1, failed: 3 });
    const after = (await h.call("getDashboard", {})).weathers[0];
    expect(after?.snapshots.map((s) => [s.cityLabel, s.currentDesc])).toEqual([["魁北克城", "Snow"], ["蒙特利尔", "Snow"], ["多伦多", "Cloudy"], ["芝加哥 · 出发日", "Snow"]]);
  });

  test("the drizzle schema and the migrations describe the same tables", () => {
    const h = createHarness();
    const columns = (table: string): string[] => (h.sqlite.query(`SELECT name FROM pragma_table_info('${table}') ORDER BY name`).all() as Array<{ name: string }>).map((c) => c.name);
    const expected: Record<string, string[]> = {};
    for (const value of Object.values(schema)) {
      const t = value as unknown as Record<symbol, unknown>;
      const name = t[Symbol.for("drizzle:Name")];
      const cols = t[Symbol.for("drizzle:Columns")] as Record<string, { name: string }> | undefined;
      if (typeof name === "string" && cols) expected[name] = Object.values(cols).map((c) => c.name).sort();
    }
    expect(Object.keys(expected).length).toBeGreaterThan(10);
    for (const [table, cols] of Object.entries(expected)) expect([table, columns(table)]).toEqual([table, cols]);
  });
});

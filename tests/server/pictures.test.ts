// A cover picture for every trip: a real photo of where it goes, found in the
// background; an illustration that says so when there is none.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, TEST_SETTINGS, type Harness, type HarnessSettings } from "../harness";
import { imageFacts } from "../../server/src/covers";
import { advanceMinutes, freezeTime, hotelToronto, scanAndStage, threeCityTrip } from "./fixtures";

const withPictures = (over: HarnessSettings = {}): Harness => createHarness({ settings: { ...TEST_SETTINGS, autoSave: true, autoPictures: true, ...over } });
const trip = async (h: Harness) => (await h.call("getDashboard", {})).trips[0];
const searches = (h: Harness) => h.spawned.filter((s) => s.opts.expectsAction === "saveTripCover");
const runOf = (h: Harness): string => {
  const m = searches(h).at(-1)?.message.match(/runId="([^"]+)"/);
  if (!m?.[1]) throw new Error("no picture search was started");
  return m[1];
};
/** A JPEG as far as its header goes. */
function jpeg(width: number, height: number): string {
  const b = new Uint8Array(3000);
  b.set([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 255, width >> 8, width & 255, 3]);
  return Buffer.from(b).toString("base64");
}
const photo = (h: Harness, tripId: number, over: { name?: string; imageBase64?: string | null } = {}) => h.call("saveTripCover", { runId: runOf(h), tripId, name: "Château Frontenac", nameZh: "芳堤娜城堡", imageBase64: jpeg(1400, 900), ...over });

beforeEach(() => freezeTime());
afterAll(() => setSystemTime());

describe("a new trip", () => {
  test("gets its photo looked for as soon as a scan saves it, and shows it when it is there", async () => {
    const h = withPictures();
    await scanAndStage(h, threeCityTrip());
    expect(searches(h)).toHaveLength(1);
    const task = searches(h)[0]?.message ?? "";
    expect(task).toContain('"Québec City, QC, Canada"、"Montréal, QC, Canada"、"Toronto, ON, Canada"');
    // Where it leaves from is not where it goes.
    expect(task).not.toMatch(/Chicago|芝加哥/);
    let t = await trip(h);
    expect(t).toMatchObject({ cover: null, coverSearching: true });
    expect((await photo(h, t?.id ?? 0)).ok).toBe(true);
    t = await trip(h);
    expect(t).toMatchObject({ cover: { name: "芳堤娜城堡", illustration: false }, coverSearching: false });
    expect(h.blobs.get(decodeURIComponent((t?.cover?.url ?? "").replace("/blobs/", "")))?.contentType).toBe("image/jpeg");
  });

  test("a search that cannot start never gets in the way of saving, and the daily look makes up for it", async () => {
    const h = withPictures();
    await h.call("refreshFromEmail", {});
    const runId = h.spawned.at(-1)?.message.match(/runId(?:：填|:) "([^"]+)"/)?.[1] ?? "";
    h.failNextSpawn.error = "busy";
    await h.call("stageScanResults", { runId, summary: "", segments: threeCityTrip() });
    expect(await trip(h)).toMatchObject({ cover: null, coverSearching: false });
    expect((await trip(h))?.segments.length).toBeGreaterThan(4);
    expect(await h.call("refreshTripPictures", {})).toMatchObject({ ok: true, searching: 1 });
  });

  test("with the setting off nothing is looked for, daily or not", async () => {
    const h = withPictures({ autoPictures: false });
    await scanAndStage(h, threeCityTrip());
    expect((await h.call("refreshTripPictures", {})).searching).toBe(0);
    expect(searches(h)).toHaveLength(0);
  });
});

describe("what counts as a cover", () => {
  test.each([
    ["too small", jpeg(500, 300), "500 像素"],
    ["not landscape", jpeg(1000, 1400), "不是横图"],
    ["not a picture", Buffer.from("<html>not found</html>".repeat(100)).toString("base64"), "不是能识别的"],
  ])("a picture that is %s is sent back with the reason, and a better one is still taken", async (_what, imageBase64, reason) => {
    const h = withPictures();
    await scanAndStage(h, threeCityTrip());
    const id = (await trip(h))?.id ?? 0;
    const refused = await photo(h, id, { imageBase64 });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain(reason);
    expect((await trip(h))?.cover).toBeNull();
    expect((await photo(h, id)).ok).toBe(true);
  });

  test("without any photo an illustration is drawn and says that it is one", async () => {
    const h = withPictures();
    await scanAndStage(h, threeCityTrip());
    h.drawings.works = true;
    await photo(h, (await trip(h))?.id ?? 0, { imageBase64: null });
    expect(h.drawings.prompts[0]).toContain("illustration of Quebec City");
    expect((await trip(h))?.cover).toMatchObject({ name: "魁北克城", illustration: true });
  });

  test("the size is read from JPEG, PNG and WebP headers", () => {
    const png = new Uint8Array(40);
    png.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 5, 120, 0, 0, 3, 132]);
    const webp = new Uint8Array(40);
    webp.set([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBPVP8X"), 10, 0, 0, 0, 0, 0, 0, 0, 0x77, 0x05, 0, 0x83, 0x03, 0]);
    expect(imageFacts(png)).toEqual({ mime: "image/png", width: 1400, height: 900 });
    expect(imageFacts(webp)).toEqual({ mime: "image/webp", width: 1400, height: 900 });
    expect(imageFacts(new Uint8Array(Buffer.from(jpeg(1400, 900), "base64")))).toEqual({ mime: "image/jpeg", width: 1400, height: 900 });
    for (let n = 0; n < 40; n += 1) expect(() => imageFacts(png.subarray(0, n))).not.toThrow();
    expect(imageFacts(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 1, 1, 1, 1, 1, 1]))).toBeNull();
  });
});

describe("changing it", () => {
  async function withCover() {
    const h = withPictures();
    await scanAndStage(h, threeCityTrip());
    const id = (await trip(h))?.id ?? 0;
    await photo(h, id);
    return { h, id };
  }

  test("asks for another place's photo; the old one stays until then and is thrown away after", async () => {
    const { h, id } = await withCover();
    expect((await h.call("changeTripCover", { tripId: id })).ok).toBe(true);
    expect(searches(h).at(-1)?.message).toContain('"芳堤娜城堡"');
    expect(await trip(h)).toMatchObject({ cover: { name: "芳堤娜城堡" }, coverSearching: true });
    expect((await h.call("changeTripCover", { tripId: id })).ok).toBe(false); // one search at a time
    await photo(h, id, { name: "Old Port", imageBase64: jpeg(1600, 900) });
    expect(await trip(h)).toMatchObject({ coverSearching: false });
    expect([...h.blobs.keys()].filter((k) => k.startsWith("cover/"))).toHaveLength(1);
  });

  test("finding nothing else keeps the picture there is, and draws none", async () => {
    const { h, id } = await withCover();
    h.drawings.works = true;
    await h.call("changeTripCover", { tripId: id });
    await photo(h, id, { imageBase64: null });
    expect(await trip(h)).toMatchObject({ cover: { name: "芳堤娜城堡", illustration: false }, coverSearching: false });
    expect(h.drawings.prompts).toEqual([]);
  });

  test("an answer from an older search is not taken", async () => {
    const { h, id } = await withCover();
    const old = searches(h)[0]?.message.match(/runId="([^"]+)"/)?.[1] ?? "";
    expect((await h.call("saveTripCover", { runId: old, tripId: id, name: "Late", imageBase64: jpeg(1400, 900) })).ok).toBe(false);
    await h.call("changeTripCover", { tripId: id });
    expect((await h.call("saveTripCover", { runId: old, tripId: id, name: "Late", imageBase64: jpeg(1400, 900) })).ok).toBe(false);
  });
});

describe("the daily look", () => {
  test("a trip nobody finds a picture for is tried three times, a day apart, and then left alone", async () => {
    const h = withPictures({ autoPictures: false });
    await scanAndStage(h, threeCityTrip());
    await h.call("saveSettings", { autoPictures: true });
    let started = 0;
    for (let day = 0; day < 6; day += 1) {
      started += (await h.call("refreshTripPictures", {})).searching;
      expect((await h.call("refreshTripPictures", {})).searching).toBe(0);
      advanceMinutes(24 * 60);
    }
    expect(started).toBe(3);
  });

  test("past trips and trips that have a picture are left alone", async () => {
    const h = withPictures();
    await scanAndStage(h, threeCityTrip());
    await photo(h, (await trip(h))?.id ?? 0);
    expect((await h.call("refreshTripPictures", {})).searching).toBe(0);
    freezeTime(new Date("2027-04-10T15:00:00Z"));
    h.sqlite.query("DELETE FROM meta WHERE key LIKE 'trip_cover%'").run();
    expect((await h.call("refreshTripPictures", {})).searching).toBe(0);
  });
});

test("deleting the trip, or undoing the import that made it, takes its picture along", async () => {
  for (const how of ["delete", "undo"] as const) {
    const h = withPictures();
    await scanAndStage(h, [hotelToronto()]);
    const id = (await trip(h))?.id ?? 0;
    await photo(h, id);
    await h.call("changeTripCover", { tripId: id });
    if (how === "delete") await h.call("deleteTrip", { tripId: id });
    else await h.call("undoImportBatch", { batchId: (await h.call("getDashboard", {})).lastImport?.id ?? null });
    expect(h.meta("trip_cover_search")).toBeNull(); // and the next search may start
    await photo(h, id); // this one answers after all
    expect([...h.blobs.keys()]).toEqual([]);
    expect(h.sqlite.query("SELECT key FROM meta WHERE key LIKE 'trip_cover%' AND key <> 'trip_cover_search'").all()).toEqual([]);
  }
});

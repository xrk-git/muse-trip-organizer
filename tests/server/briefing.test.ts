// What Muse tells the traveller before a trip, taken from what the app holds:
// the daily scheduled task posts it, so nobody has to open the app for it.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, scanItem, TEST_SETTINGS, type Harness } from "../harness";
import { stageDue } from "../../server/src/briefing";
import { freezeTime, harnessWithTrip, scanAndStage } from "./fixtures";

const at = (day: string, time = "15:00"): void => freezeTime(new Date(`${day}T${time}:00Z`));
const digest = (h: Harness) => h.call("dailyReminderDigest", {});
const line = (message: string, start: string): string | undefined => message.split("\n").find((l) => l.startsWith(start));

beforeEach(() => freezeTime());
afterAll(() => setSystemTime());

function forecast(h: Harness, city: string, high: number, low: number, wetDay: string | null): void {
  h.weather.set(city, {
    location: city,
    conditions: { description: "Clear", temperature: high - 2, unit: "C", high, low },
    forecast_days: Array.from({ length: 8 }, (_, i) => {
      const date = new Date(Date.UTC(2027, 2, 9 + i)).toISOString().slice(0, 10);
      return { date, summary: date === wetDay ? "Light rain" : "Clear", high, low, precipitation_chance: date === wetDay ? 80 : 5 };
    }),
  });
}

describe("before a trip", () => {
  test("three days ahead and the day before, one piece says when, which documents, what weather, what to wear and what is missing", async () => {
    const { h } = await harnessWithTrip();
    at("2027-03-06");
    expect((await digest(h)).message).not.toContain("天后出发");
    at("2027-03-07");
    forecast(h, "Québec City", 4, -6, "2027-03-12");
    forecast(h, "Montréal", 6, -2, null);
    forecast(h, "Toronto", 9, 1, null);
    forecast(h, "Chicago", 20, 10, null);
    await h.call("scheduledWeatherRefresh", {});
    const { message } = await digest(h);
    expect(message).toContain("【3 天后出发 · 魁北克城 · 蒙特利尔 · 多伦多之行】");
    expect(line(message, "· 证件")).toBe("· 证件：护照或身份证（需要签证的话一并带上）；交押金用的信用卡（Hotel NOA Quebec）");
    expect(line(message, "· 天气")).toBe("· 天气：魁北克城 -6 ~ 4°C，3月12日可能下雨；蒙特利尔 -2 ~ 6°C；多伦多 1 ~ 9°C");
    expect(line(message, "· 要带")).toContain("羽绒服 / 厚外套");
    expect(line(message, "· 要带")).toContain("雨具");
    expect(line(message, "· 还没订")).toContain("魁北克城 → 蒙特利尔（3月13日）");
    // Told once; the plain weather reminder is not repeated next to it.
    expect(message).not.toContain("天气与穿衣主提醒");
    at("2027-03-08");
    expect((await digest(h)).message).not.toContain("证件");
    at("2027-03-09");
    expect((await digest(h)).message).toContain("【明天出发 · ");
    at("2027-03-10");
    const morning = (await digest(h)).message;
    expect(morning).not.toContain("证件");
    expect(morning).toContain("今天出发：");
  });

  test("asked twice on the same day it says it twice: the first may not have arrived", async () => {
    const { h } = await harnessWithTrip();
    at("2027-03-07");
    const first = await digest(h);
    expect(await digest(h)).toEqual(first);
  });

  test("a missed eve is made up for on the morning of departure", async () => {
    const { h } = await harnessWithTrip();
    at("2027-03-10", "13:00");
    expect((await digest(h)).message).toContain("【今天出发 · ");
  });

  test("a rental car asks for a driver's license; a stay without a deposit for no card", async () => {
    const h = createHarness({ settings: { ...TEST_SETTINGS, lang: "en" } });
    await scanAndStage(h, [
      scanItem({ type: "car", title: "Rental car in Denver", startAt: "2027-03-10T10:00", endAt: "2027-03-12T10:00", city: "Denver", sourceMessageId: "c1" }),
      scanItem({ type: "hotel", title: "Mesa Lodge", startAt: "2027-03-10T15:00", endAt: "2027-03-12T11:00", city: "Denver", detailText: "No deposit required", sourceMessageId: "c2" }),
    ]);
    await h.call("confirmScanPreview", {});
    at("2027-03-07");
    const { message } = await digest(h);
    expect(line(message, "· Documents")).toBe("· Documents: passport or ID (and a visa if this trip needs one); driver's license and the card you booked the car with");
    // Without a forecast nothing is said about the weather.
    expect(message).not.toContain("Weather:");
  });

  test("the app's own checklist stays what the bookings ask for: documents are Muse's to mention", async () => {
    const { h } = await harnessWithTrip();
    at("2027-03-07");
    await digest(h);
    const trip = (await h.call("getDashboard", {})).trips[0];
    expect(trip?.checklist.some((c) => /证件|护照/.test(`${c.label}${c.detail}`))).toBe(false);
  });

  test("each telling is due once in its window", () => {
    const start = "2027-03-10";
    expect(["2027-03-06", "2027-03-07", "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11"].map((d) => stageDue(start, d, {}))).toEqual([null, "ahead", "ahead", "eve", "eve", null]);
    expect(stageDue(start, "2027-03-08", { ahead: "2027-03-07" })).toBeNull();
    expect(stageDue(start, "2027-03-10", { eve: "2027-03-09" })).toBeNull();
    expect(stageDue("not a date", "2027-03-08", {})).toBeNull();
  });

  test("a deleted trip leaves nothing behind", async () => {
    const { h, tripId } = await harnessWithTrip();
    at("2027-03-07");
    await digest(h);
    expect(h.meta(`trip_briefing_${tripId}`)).not.toBeNull();
    await h.call("deleteTrip", { tripId });
    expect(h.meta(`trip_briefing_${tripId}`)).toBeNull();
  });
});

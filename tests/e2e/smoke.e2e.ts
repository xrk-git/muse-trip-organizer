// Smoke check: the bundled client against the real actions, end to end.
//
// It does not rely on what a fresh database holds. With no trips the app
// shows its empty state; with a trip under way it opens that trip by itself
// on load. Both first screens are accepted, and everything asserted here is
// about a trip this file creates itself.
import assert from "node:assert/strict";
import { ymd } from "../harness";
import { check, expectNoErrors, expectNoHorizontalOverflow, finish, launchBrowser, openPage, screenshot, type Page } from "./lib";
import { startServer } from "./serve";

const server = await startServer();
const { harness } = server;
const browser = await launchBrowser();

// A flight and a hotel three weeks from today: far enough from any trip that
// is under way to become a trip of their own. Times are local wall-clock.
const today = new Date().toISOString().slice(0, 10);
const arrival = ymd(today, 21);
const checkout = ymd(today, 24);
const flight = {
  type: "flight" as const,
  title: "芝加哥 ORD → 西雅图 SEA",
  subtitle: "AS 331 · Alaska Airlines · 经济舱",
  startAt: `${arrival}T09:30`,
  endAt: `${arrival}T12:15`,
  startLabel: "09:30 芝加哥 ORD",
  endLabel: "12:15 西雅图 SEA",
  bookingRef: "SMOKE1",
  provider: "Alaska Airlines",
  priceText: "USD $412.60",
};
const hotel = {
  type: "hotel" as const,
  title: "Hotel Sorrento",
  subtitle: "King Room",
  startAt: `${arrival}T16:00`,
  endAt: `${checkout}T11:00`,
  address: "900 Madison St, Seattle, WA 98104",
  bookingRef: "SMOKE2",
  provider: "Expedia",
  priceText: "USD $598.20",
};

const homeHeading = (page: Page) => page.getByRole("heading", { level: 1, name: "我的旅行" });
const emptyHeading = (page: Page) => page.getByRole("heading", { level: 1, name: "暂无行程" });
const backButton = (page: Page) => page.getByRole("button", { name: "返回首页" });

/** The trip list (or the empty state). Waits for the first render and leaves a trip page if one is open. */
async function showHome(page: Page): Promise<void> {
  await homeHeading(page).or(emptyHeading(page)).or(backButton(page)).first().waitFor();
  if (await backButton(page).isVisible()) await backButton(page).click();
  await homeHeading(page).or(emptyHeading(page)).first().waitFor();
}

/** The detail page of the trip called `title`, opened from the trip list. */
async function showTrip(page: Page, title: string): Promise<void> {
  await showHome(page);
  await page.getByRole("button", { name: `查看详情：${title}` }).click();
  await page.getByRole("heading", { level: 1, name: title }).waitFor();
}

try {
  const { page, errors } = await openPage(browser, server.url);
  let tripTitle = "";

  await check("the app renders its first screen without console or page errors", async () => {
    await showHome(page);
    assert.equal(await page.title(), "行囊");
    expectNoErrors(errors);
  });

  await check("a trip written by the background agent appears on the home list without a reload", async () => {
    await showHome(page);
    // A marker on the window object: a reload would lose it.
    await page.evaluate(() => {
      (window as unknown as { smokeMarker?: boolean }).smokeMarker = true;
    });
    // The agent calls the action directly; the page only hears of it through
    // ctx.invalidateQueries(), which the SDK stand-in picks up by polling.
    const ingested = await harness.call("ingestSegments", { segments: [flight, hotel] });
    assert.equal(ingested.tripsCreated, 1, "the two segments should form one new trip");
    assert.equal(ingested.added, 2);
    const dashboard = await harness.call("getDashboard", {});
    const trip = dashboard.trips.find((t) => t.id === ingested.tripIds[0]);
    assert.ok(trip, "the new trip is in the dashboard");
    tripTitle = trip.title;

    await homeHeading(page).waitFor();
    await page.getByRole("region", { name: "旅行列表" }).getByRole("heading", { level: 3, name: tripTitle }).waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { smokeMarker?: boolean }).smokeMarker === true), true, "the page was not reloaded");
    await screenshot(page, "smoke-home-light");
  });

  await check("opening the trip shows its segments", async () => {
    assert.ok(tripTitle, "needs the trip created by the previous check");
    await showTrip(page, tripTitle);
    // Inside the itinerary section: the hotel's name is also a heading in the weather section.
    const itinerary = page.getByRole("region", { name: "行程时间线" });
    await itinerary.getByRole("heading", { level: 3, name: flight.title }).waitFor();
    await itinerary.getByRole("heading", { level: 3, name: hotel.title }).waitFor();
  });

  await check("no horizontal overflow at 390 and 320 px, on the trip and on the home list", async () => {
    assert.ok(tripTitle, "needs the trip created by an earlier check");
    try {
      for (const view of ["trip", "home"] as const) {
        await page.setViewportSize({ width: 390, height: 844 });
        if (view === "trip") await showTrip(page, tripTitle);
        else await showHome(page);
        for (const width of [390, 320]) {
          await page.setViewportSize({ width, height: 844 });
          try {
            await expectNoHorizontalOverflow(page);
          } catch (e) {
            throw new Error(`${view} at ${width}px: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }
    } finally {
      await page.setViewportSize({ width: 390, height: 844 });
    }
  });

  await check("a fresh page in dark mode shows the same trip", async () => {
    assert.ok(tripTitle, "needs the trip created by an earlier check");
    const dark = await openPage(browser, server.url, { colorScheme: "dark" });
    try {
      await showTrip(dark.page, tripTitle);
      assert.equal(await dark.page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches), true);
      await screenshot(dark.page, "smoke-trip-dark");
      expectNoErrors(dark.errors);
    } finally {
      await dark.close();
    }
  });

  await check("no console or page errors during the whole run", () => {
    expectNoErrors(errors);
  });
} finally {
  await browser.close();
  await server.stop();
  finish();
}

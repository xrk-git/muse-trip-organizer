// The app in English, from a fresh install: first use on a US phone, a scan,
// a trip opened up section by section and form by form, the guide, and the
// switch to Chinese and back. After every step the whole page is searched
// for Chinese that has no English wording.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scanItem, ymd, type ScanItemInput } from "../harness";
import { check, expectNoClippedContent, expectNoErrors, expectNoHorizontalOverflow, finish, launchBrowser, openPage, screenshot, type Page } from "./lib";
import { startServer } from "./serve";

const server = await startServer({ settings: null });
const { harness } = server;
const browser = await launchBrowser();

const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const d = (n: number): string => ymd(today, 2 + n);
const mail = (id: string, subject: string) => ({ sourceMessageId: id, sourceSender: "Bookings <noreply@example.com>", sourceSubject: subject, sourceDate: `${ymd(today, -10)}T10:00:00-05:00` });
const flight: ScanItemInput = scanItem({
  type: "flight",
  title: "New York JFK → Lisbon LIS",
  subtitle: "TP 210 · TAP",
  startAt: `${d(0)}T18:10`,
  endAt: `${d(1)}T06:20`,
  startLabel: "18:10 New York JFK · Terminal 5",
  endLabel: "06:20 Lisbon LIS",
  bookingRef: "ENG001",
  provider: "TAP",
  priceText: "USD $512.00 (paid)",
  detailText: "Economy · 1 checked bag",
  alertText: "No seat selected",
  fromCity: "New York",
  toCity: "Lisbon",
  ...mail("e1", "Your booking to Lisbon"),
});
const hotel = (title: string, city: string, address: string, from: number, to: number, ref: string, id: string): ScanItemInput =>
  scanItem({
    type: "hotel",
    title,
    startAt: `${d(from)}T15:00`,
    endAt: `${d(to)}T11:00`,
    address,
    bookingRef: ref,
    provider: "Expedia",
    priceText: "USD $300.00",
    detailText: "2 adults · EUR 100 deposit",
    alertText: `Free cancellation until ${today}`,
    cancelBy: `${today}T20:00`,
    city,
    ...mail(id, `${title} confirmation`),
  });
const lisbon = hotel("Harbor View Hotel", "Lisbon", "12 Rua Nova, 1100-001 Lisbon, Portugal", 1, 4, "ENGLIS", "e2");
const madrid = hotel("Plaza Suites Madrid", "Madrid", "5 Calle Mayor, 28013 Madrid, Spain", 4, 6, "ENGMAD", "e3");

// Everything a reader (or a screen reader) gets from the page: texts, form
// values, and the attributes that carry wording.
async function chineseOnPage(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const han = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uff5b\uff5d-\uffef]/;
    const found = new Set<string>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (!parent || parent.closest("script, style")) continue;
      const text = (n.textContent ?? "").trim();
      // The languages' own names in the language picker.
      if (text === "中文" || text === "Language · 语言") continue;
      if (han.test(text)) found.add(text.slice(0, 120));
    }
    for (const el of Array.from(document.querySelectorAll("*"))) {
      for (const name of ["aria-label", "placeholder", "title", "alt", "value"]) {
        const v = el.getAttribute(name);
        if (v && han.test(v)) found.add(`[${name}] ${v.slice(0, 120)}`);
      }
    }
    return [...found];
  });
}
async function expectEnglish(page: Page, where: string): Promise<void> {
  const left = await chineseOnPage(page);
  assert.deepEqual(left, [], `${where}: Chinese left on the page`);
}

async function stage(items: ScanItemInput[]): Promise<void> {
  const started = await harness.call("refreshFromEmail", {});
  assert.equal(started.started, true, started.message);
  const runId = harness.spawned[harness.spawned.length - 1]?.message.match(/runId: "([^"]+)"/)?.[1] ?? "";
  await harness.call("stageScanResults", { runId, summary: "Found bookings for one trip", segments: items });
}

const photo = readFileSync(join(import.meta.dir, "fixtures", "placeholder.jpg")).toString("base64");

try {
  const { page, errors } = await openPage(browser, server.url, { locale: "en-US", timezoneId: "America/New_York", reducedMotion: "reduce" });
  const title = "Trip to Lisbon · Madrid";
  const back = page.getByRole("button", { name: "Home", exact: true });

  await check("first use: English, with the time zone and °F taken from the phone", async () => {
    await page.getByRole("heading", { level: 1, name: "No trips yet" }).waitFor();
    assert.equal(await page.title(), "Trip Organizer");
    await page.waitForFunction(() => document.documentElement.lang === "en");
    const settings = page.getByRole("region", { name: "Settings" });
    await settings.getByRole("combobox", { name: "Home time zone" }).waitFor();
    for (let i = 0; i < 50 && !(harness.meta("settings") ?? "").includes("New_York"); i += 1) await page.waitForTimeout(50);
    assert.deepEqual(JSON.parse(harness.meta("settings") ?? "{}"), { lang: "en", homeZone: "America/New_York", homeCity: "", tempUnit: "F", autoSave: true, autoPictures: true });
    await page.getByRole("button", { name: "New trip" }).click();
    await expectEnglish(page, "empty home with the new-trip forms");
    await screenshot(page, "en-first-use", { fullPage: true });
  });

  await check("a scan saves what it finds, says so on top of the home page, and can be undone there", async () => {
    await page.reload();
    await stage([flight, lisbon, madrid]);
    const saved = page.getByRole("region", { name: "Scan preview and imports" });
    await saved.getByText("Saved automatically from your email").waitFor();
    await page.getByRole("button", { name: `View details: ${title}` }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Scan preview · please confirm" }).count(), 0, "nothing to confirm");
    assert.equal(await saved.count(), 1, "said once, not again under Tools");
    assert.ok(((await saved.textContent()) ?? "").includes("Harbor View Hotel"), "names what was saved");
    await expectEnglish(page, "home after an automatic save");
    await screenshot(page, "en-auto-saved");
    await saved.getByRole("button", { name: "Undo this import" }).click();
    await saved.getByRole("button", { name: "Confirm undo" }).click();
    await page.getByRole("heading", { level: 1, name: "No trips yet" }).waitFor();
    expectNoErrors(errors);
  });

  await check("the switch turns it off: from then on a scan asks", async () => {
    const auto = page.getByRole("switch", { name: "Save new bookings automatically" });
    assert.equal(await auto.getAttribute("aria-checked"), "true");
    await auto.click();
    await page.getByText("Settings saved.").waitFor();
    assert.equal(await auto.getAttribute("aria-checked"), "false");
    assert.equal(JSON.parse(harness.meta("settings") ?? "{}").autoSave, false);
    await expectEnglish(page, "settings with the switch off");
  });

  await check("a scan's preview is in English and saves the trip", async () => {
    await page.reload();
    await stage([flight, lisbon, madrid]);
    await page.getByRole("heading", { name: "Scan preview · please confirm" }).waitFor();
    await expectEnglish(page, "scan preview");
    await screenshot(page, "en-scan-preview", { fullPage: true });
    await page.getByRole("button", { name: "Save the scan preview" }).click();
    await page.getByRole("button", { name: `View details: ${title}` }).waitFor();
    await expectEnglish(page, "home with a trip");
  });

  await check("the home page with settings open", async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("region", { name: "Settings" }).waitFor();
    await expectEnglish(page, "home with settings");
    await screenshot(page, "en-home", { fullPage: true });
    expectNoErrors(errors);
  });

  await check("the trip page, every day unfolded and every form open", async () => {
    const weather = (city: string) => ({
      location: city,
      conditions: { description: "Cloudy", temperature: 50, unit: "F", high: 59, low: 41 },
      forecast_days: Array.from({ length: 9 }, (_, i) => ({ date: ymd(today, i), summary: "Light rain", high: 59, low: 41, precipitation_chance: 60 })),
    });
    for (const city of ["Lisbon", "Madrid", "New York"]) harness.weather.set(city, weather(city));
    const tripId = (await harness.call("getDashboard", {})).trips[0]!.id;
    await harness.call("refreshWeather", { tripId });
    await page.reload();
    await page.getByRole("button", { name: `View details: ${title}` }).click();
    await page.getByRole("heading", { level: 1, name: title }).waitFor();
    const all = page.getByRole("button", { name: "Expand all days of the trip" });
    if (await all.isVisible()) await all.click();
    await expectEnglish(page, "trip page");
    assert.ok((await page.locator("body").innerText()).includes("41–59°F"), "temperatures in °F");
    await expectNoHorizontalOverflow(page);
    await expectNoClippedContent(page);
    await screenshot(page, "en-trip", { fullPage: true });
    // Each form is opened, read and closed again.
    const timeline = page.getByRole("region", { name: "Trip timeline" });
    for (const [open, close] of [
      ["Edit the details of Harbor View Hotel", "Cancel editing"],
      ["Move Harbor View Hotel to another trip", "Cancel moving"],
      ["Add a note to Harbor View Hotel", "Cancel editing the note"],
      ["Enter the transport for Lisbon → Madrid · transport missing", "Cancel this entry"],
      ["Fill in this item: Lisbon → Madrid · transport missing", "Cancel filling in this item"],
    ] as const) {
      await timeline.getByRole("button", { name: open }).click();
      await expectEnglish(page, open);
      await timeline.getByRole("button", { name: close, exact: true }).first().click();
    }
    await timeline.getByRole("button", { name: "Delete Harbor View Hotel" }).click();
    await expectEnglish(page, "delete confirmation");
    await timeline.getByRole("button", { name: "Keep it" }).first().click();
  });

  await check("costs, checklist and trip notes: what the user adds and is asked", async () => {
    await page.getByRole("button", { name: "Add a trip expense" }).first().click();
    await expectEnglish(page, "expense form");
    await page.getByRole("button", { name: `Delete trip: ${title}` }).click();
    await page.getByText("This also deletes:").waitFor();
    await expectEnglish(page, "delete-trip dialog");
    await page.getByRole("button", { name: "Keep the trip" }).click();
    expectNoErrors(errors);
  });

  await check("a changed and a canceled booking", async () => {
    await stage([
      { ...flight, kind: "change", startAt: `${d(0)}T20:40`, endAt: `${d(1)}T08:50`, sourceMessageId: "e4", sourceSubject: "Schedule change", sourceDate: `${ymd(today, -2)}T10:00:00-05:00` },
      { ...madrid, kind: "cancellation", title: "Plaza Suites Madrid booking canceled", sourceMessageId: "e5", sourceSubject: "Reservation canceled", sourceDate: `${ymd(today, -2)}T11:00:00-05:00` },
    ]);
    await page.getByRole("heading", { name: "Bookings changed (1)" }).waitFor();
    await expectEnglish(page, "preview of changes");
    await page.getByRole("button", { name: "Save the scan preview" }).click();
    await page.getByText("Canceled bookings").first().waitFor();
    await page.getByText("Booking changed").first().waitFor();
    await expectEnglish(page, "trip with a changed and a canceled booking");
    await screenshot(page, "en-trip-changed", { fullPage: true });
  });

  await check("the travel guide: questions, days, adjustments, and its photo as the trip's cover", async () => {
    const tripId = (await harness.call("getDashboard", {})).trips[0]!.id;
    await page.getByRole("button", { name: "Edit answers" }).or(page.getByRole("button", { name: "Save answers" })).first().waitFor();
    if (await page.getByRole("button", { name: "Edit answers" }).isVisible()) await page.getByRole("button", { name: "Edit answers" }).click();
    await expectEnglish(page, "guide questionnaire");
    const started = await harness.call("generateGuide", { tripId });
    assert.equal(started.started, true, started.message);
    const runId = harness.spawned[harness.spawned.length - 1]?.message.match(/runId="([^"]+)"/)?.[1] ?? "";
    const stop = (name: string, slot: "morning" | "lunch" | "afternoon" | "dinner", kind: "sight" | "restaurant" | "event", extra: object = {}) => ({ name, slot, kind, highlight: `${name} is worth a visit. It is close to the river.`, stayLabel: "about 1.5 hours", travelFromPrev: "Walk 650 m · about 8 min", rating: 4.6, ratingCount: 1200, address: "1 Main St", locality: "Lisbon", lat: 38.71 + name.length / 1000, lng: -9.14, needsReservation: kind === "restaurant", signature: kind === "restaurant" ? "Grilled sardines" : "", imageBase64: photo, imageSource: "real" as const, ...extra });
    const day = (n: number, city: string) => ({
      date: d(n),
      dateLabel: new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${d(n)}T00:00:00Z`)),
      cityLabel: city,
      theme: `A day in ${city}`,
      weatherNote: "Rain today · indoor places first",
      stops: [stop(`${city} Castle`, "morning", "sight"), stop(`${city} Grill`, "lunch", "restaurant"), stop(`${city} Bistro`, "lunch", "restaurant", { isAlt: true }), stop(`${city} Market`, "afternoon", "event", { isFeatured: true, eventStartDate: d(n), eventEndDate: d(n + 1), eventSourceUrl: "https://example.com/market" })],
    });
    assert.equal((await harness.call("saveGuide", { tripId, runId, days: [day(1, "Lisbon"), day(2, "Lisbon")] })).ok, true);
    const allDays = page.getByRole("button", { name: "Expand all days of the guide" });
    await allDays.waitFor();
    await allDays.click();
    await page.getByRole("button", { name: /adjust the guide/ }).click();
    await expectEnglish(page, "travel guide");
    // The platform's map runtime is not in the repository: a link instead.
    const route = page.getByRole("link", { name: "See the day's route in Google Maps" }).first();
    assert.match((await route.getAttribute("href")) ?? "", /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&origin=/);
    await screenshot(page, "en-guide", { fullPage: true });
    await back.click();
    await page.getByRole("heading", { level: 2, name: "Highlights" }).waitFor();
    await page.getByRole("img", { name: "Lisbon Market" }).first().waitFor();
    await expectEnglish(page, "home with cover and highlights");
    await screenshot(page, "en-home-cover", { fullPage: true });
    expectNoErrors(errors);
  });

  await check("another picture for the trip, the switch for it, and a new version in Settings", async () => {
    const tripId = (await harness.call("getDashboard", {})).trips[0]!.id;
    await page.getByRole("button", { name: /^View details/ }).first().click();
    // The search the scan started when it saved the trip is still out: it
    // comes back without a photo, and the picture there is stays.
    const latest = () => harness.spawned.filter((t) => t.opts.expectsAction === "saveTripCover").at(-1);
    const runOf = (message = "") => message.match(/runId="([^"]+)"/)?.[1] ?? "";
    await page.getByText("Looking for another picture…").waitFor();
    assert.equal((await harness.call("saveTripCover", { runId: runOf(latest()?.message), tripId, imageBase64: null })).ok, true);
    await page.getByRole("button", { name: "Change picture" }).click();
    await page.getByText("Looking for another picture…").waitFor();
    const task = latest();
    assert.equal(task?.opts.expectsAction, "saveTripCover");
    assert.match(task?.message ?? "", /do not use a photo of "Lisbon Market"/);
    const runId = runOf(task?.message);
    const saved = await harness.call("saveTripCover", { runId, tripId, name: "Castle Hill", imageBase64: readFileSync(new URL("./fixtures/cover.jpg", import.meta.url)).toString("base64") });
    assert.equal(saved.ok, true, saved.message);
    await page.getByRole("img", { name: "Castle Hill" }).first().waitFor();
    await page.getByRole("button", { name: "Change picture" }).waitFor();
    await expectEnglish(page, "trip with its new picture");
    await screenshot(page, "en-trip-picture");
    await back.click();
    await page.getByRole("img", { name: "Castle Hill" }).first().waitFor();

    await harness.call("reportLatestVersion", { version: "99.0.0", notes: { en: ["Better maps."], zh: ["地图更好用。"] } });
    if (!(await page.getByRole("region", { name: "Settings" }).isVisible())) await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText("Version 99.0.0 is available").waitFor();
    await page.getByText("Better maps.").waitFor();
    const pictures = page.getByRole("switch", { name: "Find a picture for every trip" });
    assert.equal(await pictures.getAttribute("aria-checked"), "true");
    await pictures.click();
    await page.getByRole("switch", { name: "Find a picture for every trip", checked: false }).waitFor();
    assert.equal((await harness.call("getDashboard", {})).settings.autoPictures, false);
    await expectEnglish(page, "settings with a new version");
    await page.getByRole("region", { name: "Settings" }).scrollIntoViewIfNeeded();
    await screenshot(page, "en-settings-version", { fullPage: true });
    expectNoErrors(errors);
  });

  await check("switching to Chinese and back changes the whole app at once", async () => {
    if (!(await page.getByRole("region", { name: "Settings" }).isVisible())) await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("combobox", { name: "Language" }).selectOption("zh");
    await page.getByRole("heading", { level: 1, name: "我的旅行" }).waitFor();
    assert.equal(await page.title(), "行囊");
    if (!(await page.getByRole("region", { name: "设置" }).isVisible())) await page.getByRole("button", { name: "设置", exact: true }).click();
    await screenshot(page, "zh-home-after-switch", { fullPage: true });
    // A second visit starts in the chosen language.
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "我的旅行" }).waitFor();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("combobox", { name: "Language" }).selectOption("en");
    await page.getByRole("heading", { level: 1, name: "My trips" }).waitFor();
    await expectEnglish(page, "home after switching back");
    await page.getByRole("button", { name: `View details: ${title}` }).click();
    await page.getByRole("heading", { level: 1, name: title }).waitFor();
    await expectEnglish(page, "trip after switching back");
    expectNoErrors(errors);
  });

  await check("English text fits a 320 px screen, in light and dark", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = await openPage(browser, server.url, { width: 320, colorScheme, locale: "en-US", timezoneId: "America/New_York", reducedMotion: "reduce" });
      await narrow.page.getByRole("button", { name: `View details: ${title}` }).waitFor();
      await expectNoHorizontalOverflow(narrow.page);
      await expectNoClippedContent(narrow.page);
      await narrow.page.getByRole("button", { name: `View details: ${title}` }).click();
      await narrow.page.getByRole("heading", { level: 1, name: title }).waitFor();
      await expectNoHorizontalOverflow(narrow.page);
      await expectNoClippedContent(narrow.page);
      await screenshot(narrow.page, `en-trip-320-${colorScheme}`);
      expectNoErrors(narrow.errors);
      await narrow.close();
    }
  });
} finally {
  await browser.close();
  await server.stop();
  finish();
}

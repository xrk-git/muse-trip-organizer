// A trip page as the user works on it: reminders that lead somewhere, the
// cards and checklist the app derived, and editing by hand — rename the
// trip, correct a booking, move one out, remove what is not needed.
import assert from "node:assert/strict";
import { cnDate, expandItinerary, homeHeading, importTrip, segmentCard, showHome, showTrip, threeCityTrip } from "./helpers";
import { check, expectNoClippedContent, expectNoErrors, expectNoHorizontalOverflow, finish, launchBrowser, openPage, screenshot } from "./lib";
import { startServer } from "./serve";

const server = await startServer();
const { harness } = server;
const browser = await launchBrowser();
// Leaving in two days: check-in opens tomorrow and a cancellation deadline
// falls today, so the reminder list has something to say.
const trip = threeCityTrip(2);
await importTrip(harness, trip.items);

try {
  const { page, errors } = await openPage(browser, server.url);
  const itinerary = page.getByRole("region", { name: "行程时间线" });
  const checklist = page.getByRole("region", { name: "准备与提醒清单" });

  await check("the home page lists what is due, most urgent first, and a reminder opens what it is about", async () => {
    await showHome(page);
    const reminders = page.getByRole("region", { name: "近期提醒" });
    await reminders.getByText("件今天要处理").waitFor();
    const top = await reminders.getByRole("listitem").allTextContents();
    assert.equal(top.length, 5, "the five most urgent are shown");
    assert.ok(top[0]?.includes("Hotel NOA Quebec 免费取消截止"), `first row is today's deadline, got: ${top[0]}`);
    assert.ok(top.some((r) => r.includes("办理 AC640 / AC1830 在线值机")), "check-in opening tomorrow is listed");
    await screenshot(page, "home-reminders");
    // What is further out is one tap away.
    await reminders.getByRole("button", { name: /显示其余 \d+ 条提醒/ }).click();
    const all = await reminders.getByRole("listitem").allTextContents();
    assert.ok(all.some((r) => r.includes("还没订：魁北克城 → 蒙特利尔")), "an unbooked leg is listed");
    await reminders.getByRole("button", { name: /还没订：魁北克城 → 蒙特利尔/ }).click();
    await page.getByRole("heading", { level: 1, name: trip.title }).waitFor();
    // Lands on the missing-leg card, in a day that was folded.
    const card = segmentCard(page, "魁北克城 → 蒙特利尔 · 交通待补");
    await card.waitFor();
    assert.equal(await card.isVisible(), true);
  });

  await check("opening the trip again later does not jump back to where the reminder led", async () => {
    await showTrip(page, trip.title);
    await page.getByRole("region", { name: "行程时间线" }).waitFor();
    // Give a stale jump the time it would need to scroll to its target.
    await page.waitForTimeout(800);
    const scrolled = await page.evaluate(() => window.scrollY);
    assert.ok(scrolled < 40, `the page opens at its top as on any ordinary visit (scrolled ${scrolled}px)`);
  });

  await check("the trip has the missing-leg cards and the checklist its bookings call for", async () => {
    await showTrip(page, trip.title);
    await expandItinerary(page);
    for (const title of ["魁北克城 → 蒙特利尔 · 交通待补", "蒙特利尔 → 多伦多 · 交通待补", "多伦多 → 芝加哥 · 返程待补"]) await segmentCard(page, title).waitFor();
    const text = (await checklist.textContent()) ?? "";
    for (const label of ["办理 AC640 / AC1830 在线值机", "为 AC640 / AC1830 选座", "Hotel NOA Quebec 免费取消截止", "Hotel NOA Quebec 到店押金", "预订 魁北克城 → 蒙特利尔 的交通"]) {
      assert.ok(text.includes(label), `checklist has: ${label}`);
    }
    await screenshot(page, "trip-derived", { fullPage: true });
  });

  await check("the trip can be renamed", async () => {
    await page.getByRole("button", { name: `修改行程名称：${trip.title}` }).click();
    const input = page.getByRole("textbox", { name: "行程名称" });
    await input.fill("");
    await page.getByRole("button", { name: "保存行程名称" }).click();
    await page.getByText("请填写行程名称。").waitFor();
    await input.fill("春假加拿大");
    await page.getByRole("button", { name: "保存行程名称" }).click();
    await page.getByRole("heading", { level: 1, name: "春假加拿大" }).waitFor();
    assert.equal((await harness.call("getDashboard", {})).trips[0]?.title, "春假加拿大");
  });

  await check("a booking's time can be corrected by hand; the card follows", async () => {
    await expandItinerary(page);
    const title = "Le Cormier Hotel Toronto";
    const card = segmentCard(page, title);
    await card.getByRole("button", { name: `修改 ${title} 的信息` }).click();
    const form = card.getByRole("form", { name: `修改 ${title}` });
    await form.getByLabel("退房日期").fill(trip.day(5));
    await form.getByRole("button", { name: `保存对 ${title} 的修改` }).click();
    await form.getByText("结束时间早于开始时间，请检查。").waitFor();
    await form.getByLabel("退房日期").fill(trip.day(8));
    await form.getByLabel("价格（可选）").fill("USD $470.00");
    await screenshot(page, "trip-edit-form");
    await form.getByRole("button", { name: `保存对 ${title} 的修改` }).click();
    await form.waitFor({ state: "detached" });
    await card.getByText(`退房 ${cnDate(trip.day(8))} 12:00`).waitFor();
    await card.getByText("USD $470.00").waitFor();
    const stored = (await harness.call("getDashboard", {})).trips[0];
    assert.equal(stored?.endDate, trip.day(8), "the trip now ends with the longer stay");
    assert.equal(stored?.segments.find((s) => s.title === title)?.dateLabel, `${cnDate(trip.day(5))} – ${cnDate(trip.day(8))} · 3 晚`);
  });

  await check("a card that is not needed, and a reminder, stay removed after a reload", async () => {
    // The way home now leaves on the new checkout day — a day that was not
    // on the page before.
    await expandItinerary(page);
    const gapTitle = "多伦多 → 芝加哥 · 返程待补";
    const gap = segmentCard(page, gapTitle);
    await gap.getByRole("button", { name: `不需要这一段：${gapTitle}` }).click();
    await gap.getByRole("button", { name: `确认移除 ${gapTitle}` }).click();
    await gap.waitFor({ state: "detached" });
    const seat = "为 AC640 / AC1830 选座";
    await checklist.getByRole("button", { name: `删除提醒：${seat}` }).click();
    await checklist.getByText("删除这条提醒？之后不会再自动生成。").waitFor();
    await checklist.getByRole("button", { name: `确认删除提醒：${seat}` }).click();
    await checklist.getByText(seat).waitFor({ state: "detached" });
    await page.reload();
    await showTrip(page, "春假加拿大");
    await expandItinerary(page);
    await segmentCard(page, "魁北克城 → 蒙特利尔 · 交通待补").waitFor();
    assert.equal(await segmentCard(page, gapTitle).count(), 0);
    assert.equal(await checklist.getByText(seat).count(), 0);
  });

  await check("a missing leg can be filled by hand with the kind of transport", async () => {
    const gapTitle = "魁北克城 → 蒙特利尔 · 交通待补";
    const gap = segmentCard(page, gapTitle);
    await gap.getByRole("button", { name: `补充录入 ${gapTitle} 的交通` }).click();
    await gap.getByLabel("交通方式").selectOption("bus");
    await gap.getByLabel("交通行程段名称").fill("魁北克城 → 蒙特利尔");
    await gap.getByRole("button", { name: "保存补充录入" }).click();
    const bus = segmentCard(page, "魁北克城 → 蒙特利尔");
    await bus.getByText("巴士", { exact: true }).waitFor();
    assert.equal(await segmentCard(page, gapTitle).count(), 0);
    assert.equal((await harness.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === "魁北克城 → 蒙特利尔")?.type, "bus");
  });

  await check("a booking can be moved out into a trip of its own", async () => {
    const title = "Le Cormier Hotel Toronto";
    const card = segmentCard(page, title);
    await card.getByRole("button", { name: `把 ${title} 移到其他行程` }).click();
    const form = card.getByRole("form", { name: `移动 ${title}` });
    await form.getByLabel("新行程名称（可选，留空自动命名）").fill("多伦多周末");
    await form.getByRole("button", { name: `确认移动 ${title}` }).click();
    // Lands on the new trip.
    await page.getByRole("heading", { level: 1, name: "多伦多周末" }).waitFor();
    await itinerary.getByRole("heading", { level: 3, name: title }).waitFor();
    const dash = await harness.call("getDashboard", {});
    assert.deepEqual(dash.trips.map((t) => t.title).sort(), ["多伦多周末", "春假加拿大"].sort());
    assert.equal(dash.trips.find((t) => t.title === "春假加拿大")?.endDate, trip.day(5), "the first trip shrank back to its own bookings");
  });

  await check("a booking read from email can be deleted, and the daily scan leaves it out", async () => {
    await showTrip(page, "春假加拿大");
    await expandItinerary(page);
    const title = "Brisson Hotel";
    const card = segmentCard(page, title);
    await card.getByRole("button", { name: `删除 ${title}` }).click();
    await card.getByText("删除这个行程段及其凭证？每日自动检索不会再把它加回来。").waitFor();
    await card.getByRole("button", { name: `确认删除 ${title}` }).click();
    await card.waitFor({ state: "detached" });
    const started = await harness.call("refreshFromEmail", { lookbackDays: 30 });
    assert.equal(started.started, true);
    const task = harness.spawned[harness.spawned.length - 1]?.message ?? "";
    const runId = task.match(/runId：填 "([^"]+)"/)?.[1] ?? null;
    await harness.call("stageScanResults", { runId, segments: [trip.montreal] });
    assert.equal((await harness.call("getDashboard", {})).scanPreview, null);
  });

  await check("the trip page fits a 320 px screen with a form open, in light and dark", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = await openPage(browser, server.url, { width: 320, colorScheme });
      try {
        await showTrip(narrow.page, "春假加拿大");
        await expandItinerary(narrow.page);
        const title = "Hotel NOA Quebec";
        await segmentCard(narrow.page, title).getByRole("button", { name: `修改 ${title} 的信息` }).click();
        await segmentCard(narrow.page, title).getByRole("form", { name: `修改 ${title}` }).waitFor();
        await expectNoHorizontalOverflow(narrow.page);
        await expectNoClippedContent(narrow.page);
        await screenshot(narrow.page, `trip-320-${colorScheme}`, { fullPage: true });
        expectNoErrors(narrow.errors);
      } finally {
        await narrow.close();
      }
    }
  });

  await check("no console or page errors during the whole run", async () => {
    await showHome(page);
    await homeHeading(page).waitFor();
    expectNoErrors(errors);
  });
} finally {
  await browser.close();
  await server.stop();
  finish();
}

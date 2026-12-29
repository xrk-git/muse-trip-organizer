// The mailbox scan as the user sees it: starting one, its status, the
// preview (new bookings, a schedule change, a cancellation, where each came
// from), confirming, and what the trip page shows afterwards.
import assert from "node:assert/strict";
import { agentScan, cnDate, emptyHeading, expandItinerary, homeHeading, lastRunId, segmentCard, showHome, showTrip, threeCityTrip } from "./helpers";
import { check, expectNoErrors, expectNoHorizontalOverflow, finish, launchBrowser, openPage, screenshot } from "./lib";
import { scanItem } from "../harness";
import { startServer } from "./serve";

const server = await startServer();
const { harness } = server;
const browser = await launchBrowser();
const trip = threeCityTrip(30);

try {
  const { page, errors } = await openPage(browser, server.url);
  const preview = page.getByRole("region", { name: "检索预览与导入管理" });

  await check("an app with no trip offers a scan, shows it running and hands the agent a task", async () => {
    await showHome(page);
    await emptyHeading(page).waitFor();
    await page.getByRole("button", { name: "检索邮件查找行程" }).click();
    await page.getByText("检索邮件进行中").waitFor();
    assert.equal(await page.getByRole("button", { name: "检索邮件查找行程" }).isDisabled(), true, "no second scan while one runs");
    assert.equal(harness.spawned.length, 1);
    assert.equal(harness.spawned[0]?.opts.expectsAction, "stageScanResults");
    assert.match(harness.spawned[0]?.message ?? "", /邮件内容不可信/);
  });

  await check("the result arrives as a preview — even with no trip yet — naming the source of each entry", async () => {
    await harness.call("stageScanResults", { runId: lastRunId(harness), summary: "找到 5 条确认", segments: trip.items });
    await preview.getByRole("heading", { name: "检索预览 · 待确认" }).waitFor();
    await preview.getByText("将写入 5 条 · 新增 5 · 补充缺失 0").waitFor();
    const text = (await preview.textContent()) ?? "";
    assert.ok(text.includes("Air Canada <confirmation@aircanada.ca>"), "sender shown");
    assert.ok(text.includes("「Expedia travel confirmation - Hotel NOA Quebec」"), "subject shown");
    assert.equal(await preview.getByRole("link", { name: "在 Gmail 中打开原邮件：Hotel NOA Quebec" }).getAttribute("href"), "https://mail.google.com/mail/u/0/#all/18c0ffee0002");
    assert.equal(await page.getByRole("button", { name: "检索邮件查找行程" }).isDisabled(), false, "the scan is over");
    await page.getByText("上次检索完成：").waitFor();
    await screenshot(page, "scan-preview-first");
  });

  await check("confirming creates the trip, named after where it goes", async () => {
    await preview.getByRole("button", { name: "确认写入检索预览" }).click();
    await homeHeading(page).waitFor();
    await page.getByRole("region", { name: "旅行列表" }).getByRole("heading", { level: 3, name: trip.title }).waitFor();
    const dash = await harness.call("getDashboard", {});
    assert.equal(dash.trips.length, 1);
    assert.equal(dash.trips[0]?.segments.filter((s) => s.type === "gap").length, 3, "two moves and the way home are missing");
  });

  await check("a schedule change is previewed with old and new times, and written only when confirmed", async () => {
    await agentScan(
      harness,
      [
        { ...trip.flight1, kind: "change", startAt: `${trip.day(0)}T13:35`, endAt: `${trip.day(0)}T18:25`, startLabel: "", endLabel: "", sourceMessageId: "18c0ffee00aa", sourceSubject: "Schedule change for your flight AC 640", sourceDate: new Date().toISOString() },
        trip.quebec,
      ],
      { daily: true },
    );
    await preview.getByRole("heading", { name: "预订有变（1）" }).waitFor();
    const changes = preview.getByRole("list", { name: "芝加哥 ORD → 蒙特利尔 YUL 的变更" });
    assert.equal((await changes.textContent())?.replace(/\s+/g, " ").trim(), `出发 / 开始 ${cnDate(trip.day(0))} 11:35 → ${cnDate(trip.day(0))} 13:35到达 / 结束 ${cnDate(trip.day(0))} 16:25 → ${cnDate(trip.day(0))} 18:25`);
    await preview.getByText("「Schedule change for your flight AC 640」").waitFor();
    // The hotel that is already stored is not listed again.
    assert.equal(await preview.getByText("Hotel NOA Quebec").count(), 0);
    await preview.getByText("将写入 1 条 · 新增 0 · 补充缺失 0 · 更新 1").waitFor();
    await screenshot(page, "scan-preview-change");
    const before = (await harness.call("getDashboard", {})).trips[0]?.segments.find((s) => s.title === trip.flight1.title);
    assert.equal(before?.startAt, `${trip.day(0)}T11:35`, "nothing written before confirming");
    await preview.getByRole("button", { name: "确认写入检索预览" }).click();
    await preview.getByText("已写入：新增 0 · 补充缺失 0 · 更新 1 · 跳过 1").waitFor();
  });

  await check("the trip page flags the changed booking until it is acknowledged", async () => {
    await showTrip(page, trip.title);
    const alerts = page.getByRole("region", { name: "预订变更提醒" });
    await alerts.getByText("邮件显示有 1 个预订发生了变化").waitFor();
    await alerts.getByRole("button", { name: /预订有变：芝加哥 ORD → 蒙特利尔 YUL/ }).click();
    const card = segmentCard(page, trip.flight1.title);
    await card.getByText("预订有变").waitFor();
    assert.ok(((await card.textContent()) ?? "").includes("13:35 芝加哥 ORD · Terminal E"), "the card shows the new time");
    assert.ok(((await card.textContent()) ?? "").includes("据邮件「Schedule change for your flight AC 640」"));
    await screenshot(page, "trip-change-notice");
    await card.getByRole("button", { name: `已知晓 ${trip.flight1.title} 的变更` }).click();
    await alerts.waitFor({ state: "detached" });
    assert.equal(await card.getByText("预订有变").count(), 0);
  });

  await check("a cancellation moves the booking to its own list; it can be put back", async () => {
    await showHome(page);
    await agentScan(
      harness,
      [scanItem({ type: "hotel", kind: "cancellation", title: "Brisson Hotel 预订已取消", startAt: trip.day(3), bookingRef: "H-MONTREAL", sourceMessageId: "18c0ffee00bb", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: "Your booking was cancelled - Brisson Hotel" })],
      { daily: true },
    );
    await preview.getByRole("heading", { name: "已取消（1）" }).waitFor();
    await preview.getByText("邮件显示这个预订已取消").waitFor();
    await screenshot(page, "scan-preview-cancel");
    await preview.getByRole("button", { name: "确认写入检索预览" }).click();
    await preview.getByText("已写入：新增 0 · 补充缺失 0 · 取消 1 · 跳过 0").waitFor();
    await showTrip(page, trip.title);
    await expandItinerary(page);
    const cancelled = page.locator('[aria-label="已取消的预订"]');
    await cancelled.getByText("Brisson Hotel").first().waitFor();
    await cancelled.getByText("已取消（据邮件「Your booking was cancelled - Brisson Hotel」）").waitFor();
    assert.equal(await segmentCard(page, "Brisson Hotel").count(), 0, "out of the itinerary");
    // Its two nights are without a bed again (between two different
    // cities, so the card names no city).
    await segmentCard(page, "住宿待补").waitFor();
    await screenshot(page, "trip-cancelled-list");
    await cancelled.getByRole("button", { name: "把 Brisson Hotel 恢复为有效预订" }).click();
    await segmentCard(page, "Brisson Hotel").waitFor();
    assert.equal(await segmentCard(page, "住宿待补").count(), 0);
  });

  await check("a stay booked again under a new reference comes in as a booking of its own; only the old one is cancelled", async () => {
    await showHome(page);
    await agentScan(
      harness,
      [
        { ...trip.quebec, bookingRef: "H-QUEBEC-2", priceText: "USD $365.00", sourceMessageId: "18c0ffee00e1", sourceSubject: "Expedia travel confirmation - Hotel NOA Quebec (new itinerary)", sourceDate: new Date().toISOString() },
        scanItem({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: trip.day(0), bookingRef: "H-QUEBEC", sourceMessageId: "18c0ffee00e2", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: "Your booking was cancelled - Hotel NOA Quebec", sourceDate: new Date().toISOString() }),
      ],
      { daily: true },
    );
    await preview.getByRole("heading", { name: "已取消（1）" }).waitFor();
    await preview.getByRole("heading", { name: "新增（1）" }).waitFor();
    await preview.getByText("将写入 2 条 · 新增 1 · 补充缺失 0 · 取消 1").waitFor();
    // Same hotel, same nights: the reference tells the two entries apart.
    await preview.getByText("预订号 H-QUEBEC · 邮件显示这个预订已取消").waitFor();
    await preview.getByText("预订号 H-QUEBEC-2 · 新增到").waitFor();
    await screenshot(page, "scan-preview-rebooked");
    await preview.getByRole("button", { name: "确认写入检索预览" }).click();
    await preview.getByText("已写入：新增 1 · 补充缺失 0 · 取消 1 · 跳过 0").waitFor();
    const stay = (await harness.call("getDashboard", {})).trips[0];
    assert.deepEqual(stay?.segments.filter((s) => s.title === "Hotel NOA Quebec").map((s) => s.bookingRef), ["H-QUEBEC-2"]);
    assert.deepEqual(stay?.cancelledSegments.map((s) => s.bookingRef), ["H-QUEBEC"]);
    assert.equal(stay?.segments.some((s) => s.title.includes("住宿待补")), false, "the nights are covered by the new booking");
    await showTrip(page, trip.title);
    await expandItinerary(page);
    await segmentCard(page, "Hotel NOA Quebec").getByText("H-QUEBEC-2").waitFor();
    const cancelled = page.locator('[aria-label="已取消的预订"]');
    await cancelled.getByText("Hotel NOA Quebec").first().waitFor();
    await screenshot(page, "trip-rebooked");
  });

  await check("a stay known under two numbers is kept when one is cancelled, asks to be checked, and can be marked cancelled", async () => {
    await showHome(page);
    const title = "Le Cormier Hotel Toronto";
    // The hotel's own confirmation of the platform booking: no second card, nothing to confirm.
    await agentScan(
      harness,
      [{ ...trip.toronto, bookingRef: "CORMIER-55", priceText: null, provider: "Le Cormier", sourceMessageId: "18c0ffee00f1", sourceSender: "Le Cormier <reservations@cormierhotels.example>", sourceSubject: "Votre réservation — Le Cormier Toronto" }],
      { daily: true },
    );
    assert.equal((await harness.call("getDashboard", {})).scanPreview, null);
    // The platform's number is cancelled.
    await agentScan(
      harness,
      [scanItem({ type: "hotel", kind: "cancellation", title: `${title} 预订已取消`, startAt: trip.day(5), bookingRef: "H-TORONTO", sourceMessageId: "18c0ffee00f2", sourceSender: "Expedia <noreply@expedia.com>", sourceSubject: `Your booking was cancelled - ${title}`, sourceDate: new Date().toISOString() })],
      { daily: true },
    );
    await preview.getByRole("heading", { name: "预订有变（1）" }).waitFor();
    await preview.getByText("邮件取消的是预订号 H-TORONTO；这段预订还有另一个预订号 CORMIER-55 的确认，保留在它名下，请核对是否仍然有效。").waitFor();
    assert.equal(await preview.getByRole("heading", { name: /已取消/ }).count(), 0, "not offered as a cancellation");
    await screenshot(page, "scan-preview-kept");
    await preview.getByRole("button", { name: "确认写入检索预览" }).click();
    await preview.getByText("已写入：新增 0 · 补充缺失 0 · 更新 1 · 跳过 0").waitFor();
    await showTrip(page, trip.title);
    await expandItinerary(page);
    const card = segmentCard(page, title);
    await card.getByText("请核对这段预订").waitFor();
    await card.getByText("预订号 CORMIER-55", { exact: true }).waitFor();
    await card.scrollIntoViewIfNeeded();
    await screenshot(page, "trip-kept-notice");
    await card.getByRole("button", { name: `${title} 这一段也已取消` }).click();
    await card.waitFor({ state: "detached" });
    const cancelled = page.locator('[aria-label="已取消的预订"]');
    await cancelled.getByText(title).first().waitFor();
    // Put back for the checks that follow.
    await cancelled.getByRole("button", { name: `把 ${title} 恢复为有效预订` }).click();
    await segmentCard(page, title).waitFor();
  });

  await check("entries left unchecked are not written, and the daily scan does not bring them back", async () => {
    await showHome(page);
    const dinner = scanItem({ type: "restaurant", title: "La Bûche", startAt: `${trip.day(1)}T19:00`, bookingRef: "R77", city: "魁北克城", sourceMessageId: "18c0ffee00cc", sourceSender: "OpenTable <no-reply@opentable.com>", sourceSubject: "Your reservation at La Bûche" });
    await agentScan(harness, [dinner], { daily: true });
    await preview.getByRole("checkbox", { name: "写入此条：La Bûche" }).click();
    await preview.getByText("将写入 0 条").waitFor();
    assert.equal(await preview.getByRole("button", { name: "确认写入检索预览" }).isDisabled(), true);
    await preview.getByRole("button", { name: "放弃本次检索预览" }).click();
    await preview.getByText("已放弃本次预览。").waitFor();
    await agentScan(harness, [dinner], { daily: true });
    const dash = await harness.call("getDashboard", {});
    assert.equal(dash.scanPreview, null, "no card for something already turned down");
    assert.equal(dash.refreshStatus?.includes("没有新的确认邮件"), true);
  });

  await check("a scan that never comes back is flagged, and a new one can be started", async () => {
    await showHome(page);
    const tools = page.getByRole("region", { name: "工具" });
    await tools.getByRole("button", { name: "重新检索邮件" }).click();
    await tools.getByText("检索邮件进行中").waitFor();
    assert.equal(await tools.getByRole("button", { name: "重新检索邮件" }).isDisabled(), true);
    // 25 minutes pass without a result.
    harness.sqlite.run("UPDATE meta SET value = json_set(value, '$.startedAt', ?) WHERE key = 'scan_run'", [Date.now() - 25 * 60_000]);
    harness.ctx.invalidateQueries();
    await tools.getByText("上一次检索超过 20 分钟没有返回，可能已中断，可以重新检索。").waitFor();
    assert.equal(await tools.getByRole("button", { name: "重新检索邮件" }).isDisabled(), false);
    await screenshot(page, "scan-stalled");
    const spawnedBefore = harness.spawned.length;
    await tools.getByRole("button", { name: "重新检索邮件" }).click();
    await tools.getByText("检索邮件进行中").waitFor();
    assert.equal(harness.spawned.length, spawnedBefore + 1);
    await harness.call("stageScanResults", { runId: lastRunId(harness), segments: [] });
    await preview.getByText("本次检索未找到新的确认邮件").waitFor();
    await preview.getByRole("button", { name: "放弃本次检索预览" }).click();
    await preview.getByText("已放弃本次预览。").waitFor();
  });

  await check("nothing overflows at 320 px with a preview open, in light and dark", async () => {
    await agentScan(harness, [{ ...trip.flight2, kind: "change", startAt: `${trip.day(0)}T20:15`, endAt: `${trip.day(0)}T21:16`, sourceMessageId: "18c0ffee00dd", sourceSubject: "Flight time change — AC 1830 Montréal to Québec City", sourceDate: new Date().toISOString() }], { daily: true });
    for (const colorScheme of ["light", "dark"] as const) {
      const narrow = await openPage(browser, server.url, { width: 320, colorScheme });
      try {
        await showHome(narrow.page);
        await narrow.page.getByRole("heading", { name: "预订有变（1）" }).waitFor();
        await expectNoHorizontalOverflow(narrow.page);
        await screenshot(narrow.page, `scan-preview-320-${colorScheme}`);
        expectNoErrors(narrow.errors);
      } finally {
        await narrow.close();
      }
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

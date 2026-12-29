// Shared pieces of the browser checks: getting to a page, and bookings
// dated relative to the real today (the server in these checks runs on the
// real clock, so fixed dates would drift into the past).
import { scanItem, ymd, type Harness, type ScanItemInput } from "../harness";
import type { Page } from "./lib";

/** Today in the app's home zone — what the server calls "today". */
export function todayHome(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/** "3月9日" — the date text the app shows. */
export function cnDate(date: string): string {
  const [, m = "1", d = "1"] = date.split("-");
  return `${Number(m)}月${Number(d)}日`;
}

export const homeHeading = (page: Page) => page.getByRole("heading", { level: 1, name: "我的旅行" });
export const emptyHeading = (page: Page) => page.getByRole("heading", { level: 1, name: "暂无行程" });
export const backButton = (page: Page) => page.getByRole("button", { name: "返回首页" });

/** The trip list (or the empty state). Waits for the first render and leaves a trip page if one is open. */
export async function showHome(page: Page): Promise<void> {
  await homeHeading(page).or(emptyHeading(page)).or(backButton(page)).first().waitFor();
  if (await backButton(page).isVisible()) await backButton(page).click();
  await homeHeading(page).or(emptyHeading(page)).first().waitFor();
}

/** The detail page of the trip called `title`, opened from the trip list. */
export async function showTrip(page: Page, title: string): Promise<void> {
  await showHome(page);
  await page.getByRole("button", { name: `查看详情：${title}` }).click();
  await page.getByRole("heading", { level: 1, name: title }).waitFor();
}

/** Every day of 逐日行程 unfolded, so any segment card can be reached. */
export async function expandItinerary(page: Page): Promise<void> {
  const all = page.getByRole("button", { name: "展开全部行程日期" });
  if (await all.isVisible()) await all.click();
}

/** The card of one segment in the itinerary. */
export function segmentCard(page: Page, title: string) {
  return page.getByRole("region", { name: "行程时间线" }).getByRole("article", { name: title });
}

// A three-city trip leaving `startInDays` days from today: a two-leg flight
// out and three hotels, nothing booked between the cities or for the way
// home — as the scanning agent would submit it.
export function threeCityTrip(startInDays: number) {
  const d = (n: number): string => ymd(todayHome(), startInDays + n);
  const flightSource = { sourceMessageId: "18c0ffee0001", sourceSender: "Air Canada <confirmation@aircanada.ca>", sourceSubject: "Air Canada - Chicago to Quebec City (Booking reference: REF001)", sourceDate: `${ymd(todayHome(), -20)}T14:05:00-06:00` };
  const flight1: ScanItemInput = scanItem({
    type: "flight",
    title: "芝加哥 ORD → 蒙特利尔 YUL",
    subtitle: "AC 640 · Air Canada",
    startAt: `${d(0)}T11:35`,
    endAt: `${d(0)}T16:25`,
    startLabel: "11:35 芝加哥 ORD · Terminal E",
    endLabel: "16:25 蒙特利尔 YUL",
    bookingRef: "REF001",
    provider: "Air Canada",
    priceText: "USD $365.20（两段航班总价）",
    detailText: "航程 3h50 · A220-300",
    alertText: "座位未选 · 建议提前选座",
    fromCity: "芝加哥",
    toCity: "蒙特利尔",
    ...flightSource,
  });
  const flight2: ScanItemInput = scanItem({
    type: "flight",
    title: "蒙特利尔 YUL → 魁北克城 YQB",
    subtitle: "AC 1830 · Air Canada Rouge",
    startAt: `${d(0)}T19:00`,
    endAt: `${d(0)}T20:05`,
    startLabel: "19:00 蒙特利尔 YUL",
    endLabel: "20:05 魁北克城 YQB",
    bookingRef: "REF001",
    provider: "Air Canada",
    fromCity: "蒙特利尔",
    toCity: "魁北克城",
    ...flightSource,
  });
  const hotel = (title: string, city: string, address: string, from: number, to: number, ref: string, id: string, extra: Partial<ScanItemInput> = {}): ScanItemInput =>
    scanItem({
      type: "hotel",
      title,
      startAt: `${d(from)}T16:00`,
      endAt: `${d(to)}T12:00`,
      startLabel: `入住 ${cnDate(d(from))} 16:00 起`,
      endLabel: `退房 ${cnDate(d(to))} 12:00`,
      address,
      bookingRef: ref,
      provider: "Expedia",
      priceText: "USD $398.50",
      city,
      sourceMessageId: id,
      sourceSender: "Expedia <noreply@expedia.com>",
      sourceSubject: `Expedia travel confirmation - ${title}`,
      sourceDate: `${ymd(todayHome(), -19)}T09:00:00-06:00`,
      ...extra,
    });
  const quebec = hotel("Hotel NOA Quebec", "魁北克城", "100 rue du Marché, Québec City, QC, G1R2B5 Canada", 0, 3, "H-QUEBEC", "18c0ffee0002", {
    detailText: "2 位成人 · 押金 CAD 200",
    alertText: `免费取消至 ${cnDate(todayHome())} 23:00`,
    cancelBy: `${todayHome()}T23:00`,
  });
  const montreal = hotel("Brisson Hotel", "蒙特利尔", "12 Rue des Érables, Montréal, QC, H2X 1Y4 Canada", 3, 5, "H-MONTREAL", "18c0ffee0003");
  const toronto = hotel("Le Cormier Hotel Toronto", "多伦多", "40 Linden St, Toronto, ON, M5T1A1 Canada", 5, 6, "H-TORONTO", "18c0ffee0004");
  return { items: [flight1, flight2, quebec, montreal, toronto], flight1, flight2, quebec, montreal, toronto, day: d, title: "魁北克城 · 蒙特利尔 · 多伦多之行" };
}

/** The runId the app handed to the most recently spawned scan. */
export function lastRunId(harness: Harness): string {
  const task = harness.spawned[harness.spawned.length - 1];
  const m = task?.message.match(/runId(?:：填|:) "([^"]+)"/);
  if (!m?.[1]) throw new Error("no scan task with a runId was spawned");
  return m[1];
}

/** Play the scanning agent: start a scan server-side and deliver `items` as its result. */
export async function agentScan(harness: Harness, items: ScanItemInput[], opts: { daily?: boolean } = {}): Promise<void> {
  const started = await harness.call("refreshFromEmail", opts.daily ? { lookbackDays: 30 } : {});
  if (!started.started) throw new Error(`scan did not start: ${started.message}`);
  await harness.call("stageScanResults", { runId: lastRunId(harness), summary: "检索完成", segments: items });
}

/** Import `items` the way a confirmed scan does, without going through the page. */
export async function importTrip(harness: Harness, items: ScanItemInput[]): Promise<void> {
  await agentScan(harness, items);
  const confirmed = await harness.call("confirmScanPreview", {});
  if (!confirmed.ok) throw new Error(confirmed.message);
}

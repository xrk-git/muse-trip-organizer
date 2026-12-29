// Shared test data: bookings as the scanning agent would submit them.
import { setSystemTime } from "bun:test";
import { createHarness, scanItem, type Harness, type ScanItemInput } from "../harness";

/** "Now" for tests that need a fixed day: 2027-02-01, 09:00 in the home zone. */
export const NOW = new Date("2027-02-01T15:00:00Z");
export const TODAY = "2027-02-01";

export function freezeTime(at: Date = NOW): void {
  setSystemTime(at);
}

export function advanceMinutes(minutes: number): void {
  setSystemTime(new Date(Date.now() + minutes * 60_000));
}

// The shape of a typical trip, as five confirmation
// emails: a two-leg flight out and three hotels in three cities. Nothing is
// booked between the cities or for the way home.
export const outboundLeg1 = (): ScanItemInput =>
  scanItem({
    type: "flight",
    title: "芝加哥 ORD → 蒙特利尔 YUL",
    subtitle: "AC 640 · Air Canada",
    startAt: "2027-03-10T11:35",
    endAt: "2027-03-10T16:25",
    dateLabel: "3月10日 周三",
    startLabel: "11:35 芝加哥 ORD · Terminal E",
    endLabel: "16:25 蒙特利尔 YUL",
    bookingRef: "REF001",
    provider: "Air Canada",
    priceText: "USD $365.20（两段航班总价）",
    detailText: "航程 3h50 · A220-300 · 托运行李第 1 件 $45",
    alertText: "座位未选 · 建议提前选座",
    sourceMessageId: "msg-flight",
    sourceSender: "Air Canada <confirmation@aircanada.ca>",
    sourceSubject: "Air Canada - 10 Mar: Chicago - Quebec City (Booking reference: REF001)",
    sourceDate: "2027-01-05T14:05:00-06:00",
    fromCity: "芝加哥",
    toCity: "蒙特利尔",
  });

export const outboundLeg2 = (): ScanItemInput =>
  scanItem({
    type: "flight",
    title: "蒙特利尔 YUL → 魁北克城 YQB",
    subtitle: "AC 1830 · Air Canada Rouge",
    startAt: "2027-03-10T19:00",
    endAt: "2027-03-10T20:05",
    dateLabel: "3月10日 周三",
    startLabel: "19:00 蒙特利尔 YUL",
    endLabel: "20:05 魁北克城 YQB",
    bookingRef: "REF001",
    provider: "Air Canada",
    alertText: "座位未选",
    sourceMessageId: "msg-flight",
    sourceSender: "Air Canada <confirmation@aircanada.ca>",
    sourceSubject: "Air Canada - 10 Mar: Chicago - Quebec City (Booking reference: REF001)",
    sourceDate: "2027-01-05T14:05:00-06:00",
    fromCity: "蒙特利尔",
    toCity: "魁北克城",
  });

export const hotelQuebec = (): ScanItemInput =>
  scanItem({
    type: "hotel",
    title: "Hotel NOA Quebec",
    subtitle: "Room, 1 King Bed",
    startAt: "2027-03-10T16:00",
    endAt: "2027-03-13T12:00",
    dateLabel: "3月10日 – 13日 · 3 晚",
    startLabel: "入住 3月10日 16:00 起",
    endLabel: "退房 3月13日 12:00",
    address: "100 rue du Marché, Québec City, QC, G1R2B5 Canada",
    bookingRef: "H-QUEBEC",
    provider: "Expedia",
    priceText: "USD $398.50",
    detailText: "2 位成人 · 押金 CAD 200",
    alertText: "免费取消至 3月8日 16:00 · 逾期收首晚+税",
    sourceMessageId: "msg-hotel-1",
    sourceSender: "Expedia <noreply@expedia.com>",
    sourceSubject: "Expedia travel confirmation - Hotel NOA Quebec",
    sourceDate: "2027-01-06T09:00:00-06:00",
    city: "魁北克城",
    cancelBy: "2027-03-08T16:00",
  });

export const hotelMontreal = (): ScanItemInput =>
  scanItem({
    type: "hotel",
    title: "Brisson Hotel",
    startAt: "2027-03-13T15:00",
    endAt: "2027-03-15T11:00",
    dateLabel: "3月13日 – 15日 · 2 晚",
    startLabel: "入住 3月13日 15:00 起",
    endLabel: "退房 3月15日 11:00",
    address: "12 Rue des Érables, Montréal, QC, H2X 1Y4 Canada",
    bookingRef: "H-MONTREAL",
    provider: "Expedia",
    priceText: "USD $406.10",
    sourceMessageId: "msg-hotel-2",
    sourceSender: "Expedia <noreply@expedia.com>",
    sourceSubject: "Expedia travel confirmation - Brisson Hotel",
    sourceDate: "2027-01-06T09:10:00-06:00",
    city: "蒙特利尔",
  });

export const hotelToronto = (): ScanItemInput =>
  scanItem({
    type: "hotel",
    title: "Le Cormier Hotel Toronto",
    startAt: "2027-03-15T15:00",
    endAt: "2027-03-16T12:00",
    dateLabel: "3月15日 – 16日 · 1 晚",
    startLabel: "入住 3月15日 15:00 起",
    endLabel: "退房 3月16日 12:00",
    address: "40 Linden St, Toronto, ON, M5T1A1 Canada",
    bookingRef: "H-TORONTO",
    provider: "Expedia",
    priceText: "USD $241.30",
    sourceMessageId: "msg-hotel-3",
    sourceSender: "Expedia <noreply@expedia.com>",
    sourceSubject: "Expedia travel confirmation - Le Cormier Hotel Toronto",
    sourceDate: "2027-01-06T09:20:00-06:00",
    city: "多伦多",
  });

export const threeCityTrip = (): ScanItemInput[] => [outboundLeg1(), outboundLeg2(), hotelQuebec(), hotelMontreal(), hotelToronto()];

/** The runId the app handed to the most recently spawned scan. */
export function lastRunId(h: Harness): string {
  const task = h.spawned[h.spawned.length - 1];
  const m = task?.message.match(/runId(?:：填|:) "([^"]+)"/);
  if (!m?.[1]) throw new Error("no scan task with a runId was spawned");
  return m[1];
}

/** Start a manual scan, deliver `items` as its result and return the preview. */
export async function scanAndStage(h: Harness, items: ScanItemInput[], opts: { daily?: boolean; tripId?: number } = {}) {
  const started = await h.call("refreshFromEmail", opts.daily ? { lookbackDays: 30 } : { tripId: opts.tripId ?? null });
  if (!started.started) throw new Error(`scan did not start: ${started.message}`);
  await h.call("stageScanResults", { runId: lastRunId(h), summary: "测试检索", scopeTripId: opts.tripId ?? null, segments: items });
  return (await h.call("getDashboard", {})).scanPreview;
}

/** A database holding the three-city trip, imported through a real scan. */
export async function harnessWithTrip(): Promise<{ h: Harness; tripId: number }> {
  const h = createHarness();
  await scanAndStage(h, threeCityTrip());
  const confirmed = await h.call("confirmScanPreview", {});
  if (!confirmed.ok) throw new Error(confirmed.message);
  const dash = await h.call("getDashboard", {});
  const trip = dash.trips[0];
  if (!trip) throw new Error("trip was not created");
  return { h, tripId: trip.id };
}

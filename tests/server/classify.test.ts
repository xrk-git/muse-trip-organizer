import { describe, expect, test } from "bun:test";
import { buildNewTripTitle, classifyScanItems, type LedgerView, type ScanItem, type StoredSegment, type TripLike } from "../../server/src/classify";

const item = (over: Partial<ScanItem> & Pick<ScanItem, "type" | "title" | "startAt">): ScanItem => ({
  kind: "confirmation",
  subtitle: "",
  endAt: null,
  dateLabel: "",
  startLabel: "",
  endLabel: "",
  address: null,
  bookingRef: null,
  provider: "",
  priceText: null,
  detailText: "",
  alertText: null,
  sourceMessageId: null,
  sourceSender: null,
  sourceSubject: null,
  sourceDate: null,
  city: "",
  fromCity: "",
  toCity: "",
  cancelBy: null,
  vouchers: [],
  ...over,
});

let nextId = 100;
const stored = (over: Partial<StoredSegment> & Pick<StoredSegment, "type" | "title" | "startAt">): StoredSegment => ({
  id: nextId++,
  tripId: 1,
  subtitle: "",
  endAt: null,
  bookingRef: null,
  sourceMessageId: null,
  sourceDate: null,
  isPlan: false,
  status: "confirmed",
  autoKey: null,
  city: "",
  fromCity: "",
  toCity: "",
  ...over,
});

const trip: TripLike = { id: 1, title: "魁北克城之行", startDate: "2027-03-10", endDate: "2027-03-16" };
const otherTrip: TripLike = { id: 2, title: "东京之行", startDate: "2027-06-01", endDate: "2027-06-08" };

const outbound = (): StoredSegment => stored({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada", startAt: "2027-03-10T11:35", endAt: "2027-03-10T16:25", bookingRef: "REF001", sourceMessageId: "m1" });
const connection = (): StoredSegment => stored({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "AC 1830", startAt: "2027-03-10T19:00", endAt: "2027-03-10T20:05", bookingRef: "REF001", sourceMessageId: "m1" });
const hotel = (): StoredSegment => stored({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", sourceMessageId: "h1" });

/** Emails an earlier scan dealt with as a whole. */
const emails = (...ids: string[]): LedgerView["handled"] => ids.map((messageId) => ({ messageId, outcome: "seen", kind: "confirmation", identity: null }));

const scan = (items: ScanItem[], segs: StoredSegment[], ledger?: LedgerView, scopeTripId: number | null = null) =>
  classifyScanItems(items, [trip, otherTrip], segs, scopeTripId, { detectChanges: true, ledger });

describe("a mailbox scan against stored bookings", () => {
  test("a schedule-change email updates the stored flight instead of being skipped or added again", () => {
    const flight = outbound();
    for (const title of ["芝加哥 ORD → 蒙特利尔 YUL", "Air Canada AC640 Chicago to Montreal (schedule change)"]) {
      const [entry] = scan([item({ type: "flight", kind: "change", title, subtitle: "AC 640", startAt: "2027-03-10T13:35", endAt: "2027-03-10T18:25", bookingRef: "REF001", sourceMessageId: "m2" })], [flight, connection()]);
      expect(entry).toMatchObject({ status: "update", targetIds: [flight.id], tripId: 1 });
      expect(entry?.changes.map((c) => `${c.label} ${c.oldValue} → ${c.newValue}`)).toEqual(["出发 / 开始 3月10日 11:35 → 3月10日 13:35", "到达 / 结束 3月10日 16:25 → 3月10日 18:25"]);
    }
  });

  test("the original email re-read with different numbers is not news", () => {
    const [entry] = scan([item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T12:00", bookingRef: "REF001", sourceMessageId: "m1" })], [outbound()]);
    expect(entry).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("an email already handled by an earlier scan is not news either", () => {
    const ledger: LedgerView = { handled: emails("m2"), declined: [] };
    const [entry] = scan([item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: "REF001", sourceMessageId: "m2" })], [outbound()], ledger);
    expect(entry?.status).toBe("skip");
  });

  test("an older email never rolls a newer schedule back", () => {
    const flight = stored({ ...outbound(), startAt: "2027-03-10T13:35", sourceDate: "2027-02-20T09:00:00Z" });
    const [entry] = scan([item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "m0", sourceDate: "2027-01-05T09:00:00Z" })], [flight]);
    expect(entry).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("a hotel whose dates moved is an update; a restated check-in time is not", () => {
    const stay = hotel();
    const [moved] = scan([item({ type: "hotel", kind: "change", title: "Hotel NOA Quebec", startAt: "2027-03-11T16:00", endAt: "2027-03-14T12:00", bookingRef: "H1", sourceMessageId: "h2" })], [stay]);
    expect(moved).toMatchObject({ status: "update", targetIds: [stay.id] });
    const [restated] = scan([item({ type: "hotel", title: "Hotel NOA Québec, a Tribute Portfolio Hotel", startAt: "2027-03-10T15:00", endAt: "2027-03-13T11:00", bookingRef: "DIRECT-9", sourceMessageId: "h3" })], [stay]);
    expect(restated).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("a cancellation naming only the reference cancels every stored leg under it", () => {
    const a = outbound();
    const b = connection();
    const [entry] = scan([item({ type: "flight", kind: "cancellation", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "m9" })], [a, b, hotel()]);
    expect(entry).toMatchObject({ status: "cancel", targetIds: [a.id, b.id], tripId: 1 });
    expect(entry?.reason).toContain("预订已取消");
  });

  test("a cancellation naming one flight cancels only that leg", () => {
    const a = outbound();
    const b = connection();
    const [entry] = scan([item({ type: "flight", kind: "cancellation", title: "AC 1830 cancelled", subtitle: "AC 1830", startAt: "2027-03-10T19:00", bookingRef: "REF001", sourceMessageId: "m9" })], [a, b]);
    expect(entry).toMatchObject({ status: "cancel", targetIds: [b.id] });
  });

  test("once cancelled, neither the cancellation nor the old confirmation does anything", () => {
    const cancelled = stored({ ...outbound(), status: "cancelled" });
    const result = scan(
      [
        item({ type: "flight", kind: "cancellation", title: "已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "m9" }),
        item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "m1" }),
      ],
      [cancelled],
    );
    // In one batch the cancellation overrides the confirmation; against the
    // stored row it has nothing left to cancel.
    expect(result.map((e) => e.status)).toEqual(["skip", "skip"]);
    expect(result[0]?.reason).toBe("已标记为取消");
    const alone = scan([item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "m1" })], [cancelled]);
    expect(alone[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
  });

  test("a booking confirmed and cancelled within one scan is never added", () => {
    const result = scan(
      [
        item({ type: "flight", title: "芝加哥 → 丹佛", subtitle: "UA 100", startAt: "2027-03-20T08:00", bookingRef: "GONE1", sourceMessageId: "a" }),
        item({ type: "flight", title: "丹佛 → 芝加哥", subtitle: "UA 200", startAt: "2027-03-23T18:00", bookingRef: "GONE1", sourceMessageId: "a" }),
        item({ type: "flight", kind: "cancellation", title: "Your trip was cancelled", startAt: "2027-03-20", bookingRef: "GONE1", sourceMessageId: "b" }),
      ],
      [],
    );
    expect(result.map((e) => e.status)).toEqual(["skip", "skip", "skip"]);
    expect(result.map((e) => e.reason)).toEqual(["该预订已取消", "该预订已取消", "已取消的预订，未收录"]);
  });

  test("a booking cancelled and then booked again is added from the newer email", () => {
    const result = scan(
      [
        item({ type: "hotel", kind: "cancellation", title: "Hotel Z cancelled", startAt: "2027-07-01", bookingRef: "Z1", sourceMessageId: "c", sourceDate: "2027-05-01T10:00:00Z" }),
        item({ type: "hotel", title: "Hotel Z", startAt: "2027-07-01T15:00", endAt: "2027-07-03T11:00", bookingRef: "Z1", sourceMessageId: "d", sourceDate: "2027-05-02T10:00:00Z" }),
      ],
      [],
    );
    expect(result.map((e) => e.status)).toEqual(["skip", "add"]);
  });

  test("a confirmation and its later change in the same scan produce one booking with the new times", () => {
    const result = scan(
      [
        item({ type: "flight", title: "芝加哥 → 丹佛", subtitle: "UA 100", startAt: "2027-09-01T08:00", bookingRef: "NEW1", sourceMessageId: "a", sourceDate: "2027-07-01T10:00:00Z" }),
        item({ type: "flight", kind: "change", title: "芝加哥 → 丹佛", subtitle: "UA 100", startAt: "2027-09-01T10:30", bookingRef: "NEW1", sourceMessageId: "b", sourceDate: "2027-07-20T10:00:00Z" }),
      ],
      [],
    );
    expect(result.map((e) => e.status)).toEqual(["skip", "add"]);
    expect(result[0]?.reason).toBe("同一预订有更新的邮件");
    expect(result[1]?.item.startAt).toBe("2027-09-01T10:30");
  });

  test("an automatic scan leaves out what the user turned down; a manual one offers it again", () => {
    const dinner = item({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", sourceMessageId: "r1" });
    const daily: LedgerView = { handled: emails("r1"), declined: [{ identity: { type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: "R77", sourceMessageId: "r1" }, messageId: "r1" }] };
    expect(scan([dinner], [hotel()], daily)[0]).toMatchObject({ status: "skip", reason: "之前选择不加入" });
    expect(scan([dinner], [hotel()], { handled: [], declined: [] })[0]?.status).toBe("add");
  });

  test("a train stored under the old catch-all type is recognized when re-scanned as a train", () => {
    const legacy = stored({ type: "manual", title: "魁北克城 QBEC → 蒙特利尔 MTRL", startAt: "2027-03-13T08:06", bookingRef: "VIA1", sourceMessageId: "v1" });
    const [entry] = scan([item({ type: "train", title: "Québec City → Montréal", subtitle: "VIA Rail 35", startAt: "2027-03-13T08:06", bookingRef: "VIA1", sourceMessageId: "v2" })], [legacy]);
    expect(entry).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("a trip-scoped scan never touches another trip's bookings", () => {
    const [entry] = scan([item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: "REF001", sourceMessageId: "m2" })], [outbound()], undefined, 2);
    expect(entry).toMatchObject({ status: "skip", reason: "不在本次检索范围" });
  });
});

describe("booking references", () => {
  const booked = "2027-01-06T15:00:00Z";
  const expedia = "Expedia <noreply@expedia.com>";
  const hotelDesk = "Hotel NOA <reservations@hotelnoa.example>";
  const stay = (over: Partial<StoredSegment> = {}): StoredSegment => stored({ ...hotel(), provider: "Expedia", sourceSender: expedia, sourceDate: booked, ...over });
  // The same hotel and nights booked again through the same platform.
  const again = (over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H2", priceText: "USD $365.00", provider: "Expedia", sourceSender: expedia, sourceMessageId: "h2", sourceDate: "2027-02-10T09:00:00Z", ...over });
  // The hotel's own confirmation of a booking made on the platform.
  const direct = (over: Partial<ScanItem> = {}): ScanItem =>
    again({ bookingRef: "DIRECT-9", priceText: null, provider: "Hotel NOA Quebec", sourceSender: hotelDesk, sourceMessageId: "h4", sourceDate: "2027-01-06T15:20:00Z", ...over });
  const cancelOld = (over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H1", sourceSender: expedia, sourceMessageId: "h3", sourceDate: "2027-02-10T09:05:00Z", ...over });
  const byKind = (result: ReturnType<typeof scan>, kind: ScanItem["kind"]) => result.find((e) => e.item.kind === kind);

  test("a stay booked again is a booking of its own; cancelling the old one cancels only the old one", () => {
    const row = stay();
    for (const batch of [[again(), cancelOld()], [cancelOld(), again()]]) {
      const result = scan(batch, [row]);
      expect(byKind(result, "confirmation")).toMatchObject({ status: "add", tripId: 1 });
      expect(byKind(result, "cancellation")).toMatchObject({ status: "cancel", targetIds: [row.id] });
    }
    // The same on the day the first booking was made — a better rate found an hour later.
    const sameDay = scan([again({ sourceDate: "2027-01-06T20:00:00Z" }), cancelOld({ sourceDate: "2027-01-06T20:10:00Z" })], [row]);
    expect(sameDay.map((e) => e.status)).toEqual(["add", "cancel"]);
    // And with nothing stored yet: the first booking never comes in, the second does.
    const first = again({ bookingRef: "H1", sourceMessageId: "h1", sourceDate: booked });
    expect(scan([first, again(), cancelOld()], []).map((e) => e.status)).toEqual(["skip", "add", "skip"]);
    expect(scan([first, again({ sourceDate: "2027-01-06T20:00:00Z" }), cancelOld({ sourceDate: "2027-01-06T20:10:00Z" })], []).map((e) => e.status)).toEqual(["skip", "add", "skip"]);
  });

  test("with both bookings stored, each is cancelled by its own reference only", () => {
    const first = stay();
    const second = stay({ bookingRef: "H2", sourceMessageId: "h2", sourceDate: "2027-02-10T09:00:00Z" });
    expect(scan([cancelOld()], [first, second])[0]).toMatchObject({ status: "cancel", targetIds: [first.id] });
    expect(scan([cancelOld({ bookingRef: "H2" })], [first, second])[0]).toMatchObject({ status: "cancel", targetIds: [second.id] });
  });

  test("a cancellation never touches a booking stored under another reference", () => {
    const live = stay({ bookingRef: "NEW222" });
    expect(scan([cancelOld({ bookingRef: "OLD111" })], [live])[0]).toMatchObject({ status: "skip", reason: "已取消的预订，未收录" });
    const mine = stored({ ...outbound(), bookingRef: "MINE01" });
    const theirs = item({ type: "flight", kind: "cancellation", title: "Air Canada 预订已取消", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "SPOUSE9", sourceMessageId: "s1" });
    expect(scan([theirs], [mine])[0]).toMatchObject({ status: "skip", reason: "已取消的预订，未收录" });
  });

  test("a cancellation without a reference finds the same thing on the same day, and asks rather than cancels", () => {
    const row = stay();
    const [entry] = scan([cancelOld({ bookingRef: null })], [row]);
    // It may be about a booking of the same stay the app has not read yet.
    expect(entry).toMatchObject({ status: "update", targetIds: [], changes: [] });
    expect(entry?.moves.map((m) => [m.id, m.fromRef, m.toRef])).toEqual([[row.id, "", null]]);
    expect(entry?.note).toContain("没有写预订号");
    expect(scan([cancelOld({ bookingRef: null, startAt: "2027-04-02" })], [row])[0]?.status).toBe("skip");
  });

  test("the hotel's own confirmation of the platform's booking shows as the same stay, and its number is remembered", () => {
    const row = stay();
    expect(scan([direct()], [row])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: row.id, twinCertain: false });
    // Whenever it was sent and whether or not it states a price: one card.
    expect(scan([direct({ sourceDate: "2027-03-01T10:00:00Z" })], [row])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: row.id });
    expect(scan([direct({ sourceDate: "2027-03-01T10:00:00Z", priceText: "CAD $510.00" })], [row])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: row.id });
    expect(scan([direct({ sourceDate: null, sourceSender: null, provider: "" })], [stay({ sourceSender: null, provider: "" })])[0]).toMatchObject({ status: "skip", reason: "已存在" });
    // What a confirmation says in words about another number proves nothing —
    // "行程号 …" as little as "同行人预订号 …" or "替代原预订 …": one card, the
    // number noted as presumed.
    for (const detailText of ["Expedia 行程号 H1-EXPEDIA · 2 位成人", "Booked via Expedia · itinerary: H1-EXPEDIA", "Companion booking reference: H1-EXPEDIA", "改订自预订号 H1-EXPEDIA", "记得取消 Expedia 的原预订 H1-EXPEDIA"]) {
      expect(scan([direct({ detailText })], [stay({ bookingRef: "H1-EXPEDIA" })])[0]).toMatchObject({ status: "skip", reason: "已存在", twinCertain: false });
    }
    // One vendor's second number of the same kind is a second booking.
    expect(scan([again({ bookingRef: "H1-EXPEDIA-2", detailText: "确认号 H1-EXPEDIA-2" })], [stay({ bookingRef: "H1-EXPEDIA" })])[0]).toMatchObject({ status: "add" });
  });

  test("a card seen through two numbers is not taken off when only one of them is cancelled", () => {
    // The stay was booked on the platform, then directly with the hotel a few
    // hours later; the platform booking is cancelled ten minutes after that.
    const row = stay();
    const rebookedDirect = direct({ bookingRef: "83012345", priceText: "CAD $510.00", sourceDate: "2027-01-06T20:00:00Z" });
    const cancelled = cancelOld({ sourceDate: "2027-01-06T20:10:00Z" });
    for (const batch of [[rebookedDirect, cancelled], [cancelled, rebookedDirect]]) {
      const result = scan(batch, [row]);
      const kept = byKind(result, "cancellation");
      expect(kept).toMatchObject({ status: "update", targetIds: [] });
      expect(kept?.moves).toMatchObject([{ id: row.id, fromRef: "H1", toRef: "83012345" }]);
      expect(kept?.changes.map((c) => `${c.label} ${c.oldValue} → ${c.newValue}`)).toEqual(["预订号 H1 → 83012345"]);
      expect(kept?.note).toContain("请核对是否仍然有效");
      expect(byKind(result, "confirmation")?.status).toBe("skip");
    }
    // The same when the hotel's number was noted by an earlier scan.
    const ledger: LedgerView = { handled: emails("h4"), declined: [], aliases: [{ ref: "83012345", segmentId: row.id, certain: false, details: null }] };
    expect(scan([cancelled], [row], ledger)[0]).toMatchObject({ status: "update", moves: [{ id: row.id, toRef: "83012345" }] });
    // Known to be one booking under two numbers: cancelled.
    const certain: LedgerView = { handled: emails("h4"), declined: [], aliases: [{ ref: "83012345", segmentId: row.id, certain: true, details: null }] };
    expect(scan([cancelled], [row], certain)[0]).toMatchObject({ status: "cancel", targetIds: [row.id], moves: [] });
  });

  test("in a first scan the hotel's own number outlives the platform booking's cancellation, flagged; of two confirmations the later is kept and the other recorded as its twin", () => {
    const platform = again({ bookingRef: "H1", sourceMessageId: "h1", sourceDate: booked });
    // Whether the hotel's number is the same booking or the stay booked again
    // cannot be told from when the emails were sent: it is kept, and says
    // what to check — the cancellation an hour later or a month later.
    for (const cancelledOn of ["2027-01-06T16:00:00Z", "2027-02-10T09:05:00Z"]) {
      const result = scan([platform, direct(), cancelOld({ sourceDate: cancelledOn })], []);
      expect(result.map((e) => e.status)).toEqual(["skip", "add", "skip"]);
      expect(result[0]?.reason).toBe("该预订已取消");
      expect(result[1]?.caution).toContain("另一个预订号 H1 已取消");
      // The notice did its work on this batch: it is dealt with.
      expect(result[2]).toMatchObject({ reason: "已取消的预订，未收录", unsettled: false });
    }
    // Quoting the platform's number changes nothing: words are not proof.
    const quoted = scan([{ ...platform, bookingRef: "H1-EXPEDIA" }, direct({ detailText: "Expedia 行程号 H1-EXPEDIA · 2 位成人" }), cancelOld({ bookingRef: "H1-EXPEDIA" })], []);
    expect(quoted.map((e) => e.status)).toEqual(["skip", "add", "skip"]);
    // Both numbers cancelled: nothing comes in.
    expect(scan([platform, direct(), cancelOld(), cancelOld({ bookingRef: "DIRECT-9", sourceMessageId: "h5" })], []).map((e) => e.status)).toEqual(["skip", "skip", "skip", "skip"]);
    const both = scan([platform, direct()], []);
    expect(both.map((e) => e.status)).toEqual(["skip", "add"]);
    expect(both[0]).toMatchObject({ reason: "同一预订有更新的邮件", twinOfIndex: 1 });
  });

  test("a notice that names a booking by its other number still finds it", () => {
    const row = stay({ bookingRef: "DIRECT-9" });
    const presumed: LedgerView = { handled: [], declined: [], aliases: [{ ref: "H1", segmentId: row.id, certain: false, details: null }] };
    const certain: LedgerView = { handled: [], declined: [], aliases: [{ ref: "H1", segmentId: row.id, certain: true, details: null }] };
    // Known to be the same booking: cancelled. Presumed: kept, and flagged.
    expect(scan([cancelOld()], [row], certain)[0]).toMatchObject({ status: "cancel", targetIds: [row.id] });
    const kept = scan([cancelOld()], [row], presumed)[0];
    expect(kept).toMatchObject({ status: "update", targetIds: [], changes: [] });
    expect(kept?.moves).toMatchObject([{ id: row.id, fromRef: "H1", toRef: null }]);
    // A change of dates under the other number moves the stay either way.
    const moved = again({ kind: "change", bookingRef: "H1", startAt: "2027-03-11T16:00", endAt: "2027-03-14T12:00", sourceMessageId: "h7" });
    expect(scan([moved], [row], presumed)[0]).toMatchObject({ status: "update", targetIds: [row.id] });
    // Without the remembered number neither would.
    expect(scan([cancelOld()], [row])[0]?.status).toBe("skip");
  });

  test("a notice under the other number is narrowed to the leg it names, and not blocked by an unrelated booking with that number", () => {
    const first = outbound();
    const second = connection();
    const trip = "72812345678901";
    const ledger: LedgerView = { handled: [], declined: [], aliases: [first, second].map((leg) => ({ ref: trip, segmentId: leg.id, certain: true, details: null })) };
    const oneLeg = item({ type: "flight", kind: "cancellation", title: "AC 1830 cancelled", subtitle: "AC 1830", startAt: "2027-03-10T19:00", bookingRef: trip, sourceMessageId: "x1" });
    expect(scan([oneLeg], [first, second], ledger)[0]).toMatchObject({ status: "cancel", targetIds: [second.id] });
    // A schedule change under the agency's number reaches the leg it is about.
    const change = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: trip, sourceMessageId: "x2" });
    expect(scan([change], [first, second], ledger)[0]).toMatchObject({ status: "update", targetIds: [first.id] });
    // …also the first time that number is seen.
    expect(scan([change], [first, second])[0]).toMatchObject({ status: "update", targetIds: [first.id], twinOfId: first.id });
    // A flight stored under the trip number does not hide the hotel known under it.
    const flightUnderTrip = stored({ ...outbound(), bookingRef: trip });
    const hotelRow = stay({ bookingRef: "MARRIOTT-77" });
    const hotelLedger: LedgerView = { handled: [], declined: [], aliases: [{ ref: trip, segmentId: hotelRow.id, certain: true, details: null }] };
    expect(scan([cancelOld({ bookingRef: trip })], [flightUnderTrip, hotelRow], hotelLedger)[0]).toMatchObject({ status: "cancel", targetIds: [hotelRow.id] });
  });

  test("once a booking is cancelled, a new one for the same stay comes in; its own confirmations stay out", () => {
    const cancelled = stay({ status: "cancelled" });
    expect(scan([again()], [cancelled])[0]).toMatchObject({ status: "add", tripId: 1 });
    expect(scan([again({ bookingRef: "H1", sourceMessageId: "h1" })], [cancelled])[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    // A booking made through another vendor afterwards comes in too — priced or not — and says what to check.
    const elsewhere = scan([direct({ sourceDate: "2027-02-20T10:00:00Z" })], [cancelled])[0];
    expect(elsewhere).toMatchObject({ status: "add" });
    expect(elsewhere?.caution).toContain("另一个预订号 H1 已取消");
    // The cancelled booking's own email, read again with another kind of number picked from it, is that booking.
    expect(scan([again({ bookingRef: "72812345678901", sourceMessageId: "h1" })], [cancelled])[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    // A second number of the same kind in that email is a second booking (another room): it is not cancelled with the first.
    expect(scan([again({ bookingRef: "H9", sourceMessageId: "h1" })], [cancelled])[0]).toMatchObject({ status: "add" });
    // An email an earlier scan already dealt with never comes back as a new booking.
    const ledger: LedgerView = { handled: emails("h4"), declined: [] };
    expect(scan([direct()], [cancelled], ledger)[0]).toMatchObject({ status: "skip", reason: "这封邮件已处理过" });
  });

  test("the stored booking's own email, read again with another number picked from it, is not a second booking", () => {
    const flight = stored({ ...outbound(), provider: "Air Canada", sourceSender: "Air Canada <confirmation@aircanada.ca>", sourceDate: booked });
    // The ticket number instead of the booking code: another kind of number for the same booking.
    const reread = item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "0142345678901", provider: "Air Canada", sourceSender: "Air Canada <confirmation@aircanada.ca>", sourceMessageId: "m1" });
    expect(scan([reread], [flight])[0]).toMatchObject({ status: "skip", reason: "已存在", twinCertain: true });
    // A second booking code in the same email is a second booking (another traveller): its own card.
    expect(scan([{ ...reread, bookingRef: "TRIP77" }], [flight])[0]).toMatchObject({ status: "add", twinOfId: null });
  });

  test("another traveller's booking on the same flights is a booking of its own", () => {
    const airline = "Air Canada <confirmation@aircanada.ca>";
    const mine = [outbound(), connection()].map((leg) => stored({ ...leg, provider: "Air Canada", sourceSender: airline, sourceDate: booked }));
    const theirs = mine.map((leg, i) => item({ type: "flight", title: leg.title, subtitle: leg.subtitle, startAt: leg.startAt, endAt: leg.endAt, bookingRef: "SPOUSE9", provider: "Air Canada", priceText: "USD $401.00", sourceSender: airline, sourceMessageId: "sp1", sourceDate: i === 0 ? "2027-01-10T15:00:00Z" : "2027-01-10T15:00:00Z" }));
    expect(scan(theirs, mine).map((e) => e.status)).toEqual(["add", "add"]);
    // Both travellers' confirmations in a first scan: four legs, none dropped.
    const mineAsItems = mine.map((leg) => item({ type: "flight", title: leg.title, subtitle: leg.subtitle, startAt: leg.startAt, endAt: leg.endAt, bookingRef: "REF001", provider: "Air Canada", sourceSender: airline, sourceMessageId: "m1", sourceDate: booked }));
    expect(scan([...mineAsItems, ...theirs], []).map((e) => e.status)).toEqual(["add", "add", "add", "add"]);
    // With both stored, a cancellation and a change each touch their own booking.
    const theirRows = mine.map((leg) => stored({ ...leg, id: leg.id + 1000, bookingRef: "SPOUSE9", sourceMessageId: "sp1" }));
    const cancelTheirs = item({ type: "flight", kind: "cancellation", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "SPOUSE9", sourceMessageId: "sp2" });
    expect(scan([cancelTheirs], [...mine, ...theirRows])[0]).toMatchObject({ status: "cancel", targetIds: theirRows.map((r) => r.id) });
    const changeMine = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: "REF001", sourceMessageId: "m7" });
    expect(scan([changeMine], [...mine, ...theirRows])[0]).toMatchObject({ status: "update", targetIds: [mine[0]?.id] });
  });

  test("another traveller's booking made through another channel shows on the same cards, and its cancellation leaves them", () => {
    const airline = "Air Canada <confirmation@aircanada.ca>";
    const mine = [outbound(), connection()].map((leg) => stored({ ...leg, provider: "Air Canada", sourceSender: airline, sourceDate: booked }));
    const tripNo = "72812345678901";
    // Booked on a platform three days later; only the first leg's record states the price.
    const theirs = mine.map((leg, i) => item({ type: "flight", title: leg.title, subtitle: leg.subtitle, startAt: leg.startAt, endAt: leg.endAt, bookingRef: tripNo, provider: "Expedia", priceText: i === 0 ? "USD $401.00" : null, sourceSender: expedia, sourceMessageId: "sp1", sourceDate: "2027-01-09T15:00:00Z" }));
    const merged = scan(theirs, mine);
    // Both legs are treated alike.
    expect(merged.map((e) => [e.status, e.twinOfId, e.twinCertain])).toEqual(mine.map((leg) => ["skip", leg.id, false]));
    const ledger: LedgerView = { handled: emails("sp1"), declined: [], aliases: mine.map((leg) => ({ ref: tripNo, segmentId: leg.id, certain: false, details: null })) };
    const cancelTheirs = item({ type: "flight", kind: "cancellation", title: "Expedia 行程已取消", startAt: "2027-03-10", bookingRef: tripNo, sourceSender: expedia, sourceMessageId: "sp2" });
    const [entry] = scan([cancelTheirs], mine, ledger);
    expect(entry).toMatchObject({ status: "update", targetIds: [] });
    expect(entry?.moves.map((m) => [m.id, m.toRef])).toEqual(mine.map((leg) => [leg.id, null]));
  });

  test("an agency's trip number next to the airline's code is one booking, not two", () => {
    const agency = "Expedia <itinerary@eg.expedia.com>";
    const flight = stored({ ...outbound(), bookingRef: "ABC123", provider: "Expedia", sourceSender: agency, sourceDate: booked });
    const byTripNumber = item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "72890000000012", provider: "Expedia", priceText: "USD $365.20", sourceSender: expedia, sourceMessageId: "e2", sourceDate: "2027-01-20T10:00:00Z" });
    expect(scan([byTripNumber], [flight])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: flight.id });
    // One that quotes the other number is one booking whoever sent it.
    const quoting = item({ ...byTripNumber, provider: "Chase Travel", sourceSender: "Chase Travel <travel@chase.com>", detailText: "航司确认号 ABC123 · 经济舱", sourceMessageId: "e3" });
    expect(scan([quoting], [flight])[0]).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("another number for a stay that has already begun is a receipt, not a booking", () => {
    const row = stay();
    const folio = again({ bookingRef: "H9", sourceMessageId: "h9", sourceDate: "2027-03-11T08:00:00Z" });
    const during = classifyScanItems([folio], [trip, otherTrip], [row], null, { detectChanges: true, today: "2027-03-11" });
    expect(during[0]).toMatchObject({ status: "skip", reason: "已存在" });
    const ahead = classifyScanItems([folio], [trip, otherTrip], [row], null, { detectChanges: true, today: "2027-03-01" });
    expect(ahead[0]?.status).toBe("add");
  });

  test("a booking turned down does not hide another one for the same stay — only itself, under whichever of its numbers", () => {
    const turnedDown = { type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", sourceMessageId: "h1" };
    const ledger: LedgerView = {
      handled: emails("h1"),
      declined: [{ identity: turnedDown, messageId: "h1", evidence: { ref: "H1", messageId: "h1", sender: expedia, provider: "Expedia", sentAt: Date.parse(booked) } }],
    };
    expect(scan([again()], [], ledger)[0]?.status).toBe("add");
    expect(scan([again({ bookingRef: "H1", sourceMessageId: "h1b" })], [], ledger)[0]).toMatchObject({ status: "skip", reason: "之前选择不加入" });
    // Another kind of number from the very email that was turned down is the same booking.
    expect(scan([again({ bookingRef: "72812345678901", sourceMessageId: "h1" })], [], { ...ledger, handled: [] })[0]).toMatchObject({ status: "skip", reason: "之前选择不加入" });
    // A look-alike through another channel may be the stay booked again — even
    // within the hour: it is offered, not presumed to be what was turned down.
    expect(scan([direct()], [], ledger)[0]).toMatchObject({ status: "add" });
  });

  test("one reference covering several bookings does not merge them", () => {
    const cormier = item({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" });
    const pur = item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" });
    expect(scan([pur, cormier], []).map((e) => e.status)).toEqual(["add", "add"]);
    // A second hotel arriving later under the stored one's reference is not a change of dates.
    expect(scan([cormier], [stored({ ...hotel(), bookingRef: "ITIN7" })])[0]).toMatchObject({ status: "add" });
    // A rental car under the trip number of a stored flight is not a new time for the flight.
    const car = item({ type: "car", title: "Hertz 租车 · YUL", startAt: "2027-03-10T15:30", endAt: "2027-03-15T10:00", bookingRef: "REF001", sourceMessageId: "c1" });
    expect(scan([car], [outbound()])[0]).toMatchObject({ status: "add" });
    // Two tickets on one order — on different days, and on the same day.
    const first = stored({ type: "activity", title: "卢浮宫门票", startAt: "2027-03-11T10:00", bookingRef: "IAH1", sourceMessageId: "o1" });
    const nextDay = item({ type: "activity", title: "凡尔赛宫门票", startAt: "2027-03-12T14:00", bookingRef: "IAH1", sourceMessageId: "o2" });
    const sameDay = item({ type: "activity", title: "塞纳河游船", startAt: "2027-03-11T19:00", bookingRef: "IAH1", sourceMessageId: "o3" });
    expect(scan([nextDay], [first])[0]).toMatchObject({ status: "add" });
    expect(scan([sameDay], [first])[0]).toMatchObject({ status: "add" });
    expect(scan([item({ ...sameDay, title: "卢浮宫门票", startAt: "2027-03-11T10:00" }), sameDay], []).map((e) => e.status)).toEqual(["add", "add"]);
  });

  test("the same ticket restated under its reference is still recognized, and a moved one is an update", () => {
    const ticket = stored({ type: "activity", title: "CN Tower 门票", startAt: "2027-03-15T18:00", bookingRef: "CN88", sourceMessageId: "t0" });
    expect(scan([item({ type: "activity", title: "CN Tower General Admission", startAt: "2027-03-15T18:00", bookingRef: "CN88", sourceMessageId: "t1" })], [ticket])[0]).toMatchObject({ status: "skip", reason: "已存在" });
    // The same email read again, worded and timed a little differently.
    expect(scan([item({ type: "activity", title: "CN Tower General Admission", startAt: "2027-03-15T18:30", bookingRef: "CN88", sourceMessageId: "t0" })], [ticket])[0]).toMatchObject({ status: "skip", reason: "已存在" });
    const [moved] = scan([item({ type: "activity", kind: "change", title: "CN Tower 门票改期", startAt: "2027-03-16T11:00", bookingRef: "CN88", sourceMessageId: "t2" })], [ticket]);
    expect(moved).toMatchObject({ status: "update", targetIds: [ticket.id] });
  });

  test("a cancellation of one train leg leaves the other leg of the booking alone", () => {
    const first = stored({ type: "train", title: "魁北克城 → 蒙特利尔", subtitle: "VIA Rail 35", startAt: "2027-03-13T08:06", bookingRef: "VIA1" });
    const second = stored({ type: "train", title: "蒙特利尔 → 多伦多", subtitle: "VIA Rail 57", startAt: "2027-03-15T08:46", bookingRef: "VIA1" });
    const oneLeg = item({ type: "train", kind: "cancellation", title: "蒙特利尔 → 多伦多 预订已取消", subtitle: "VIA Rail 57", startAt: "2027-03-15", bookingRef: "VIA1", sourceMessageId: "v9" });
    expect(scan([oneLeg], [first, second])[0]).toMatchObject({ status: "cancel", targetIds: [second.id] });
    const whole = item({ type: "train", kind: "cancellation", title: "VIA Rail 预订已取消", startAt: "2027-03-13", bookingRef: "VIA1", sourceMessageId: "v8" });
    expect(scan([whole], [first, second])[0]).toMatchObject({ status: "cancel", targetIds: [first.id, second.id] });
  });

  test("a cancellation that names a leg or a hotel the app does not hold cancels nothing else under the reference", () => {
    const first = stored({ type: "train", title: "魁北克城 → 蒙特利尔", subtitle: "VIA Rail 35", startAt: "2027-03-13T08:06", bookingRef: "VIA1" });
    const second = stored({ type: "train", title: "蒙特利尔 → 多伦多", subtitle: "VIA Rail 57", startAt: "2027-03-15T08:46", bookingRef: "VIA1" });
    const thirdLeg = item({ type: "train", kind: "cancellation", title: "多伦多 → 渥太华 预订已取消", startAt: "2027-03-16", bookingRef: "VIA1", sourceMessageId: "v7" });
    expect(scan([thirdLeg], [first, second])[0]).toMatchObject({ status: "skip", reason: "已取消的预订，未收录" });
    const cormier = stored({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", bookingRef: "ITIN7" });
    expect(scan([cancelOld({ bookingRef: "ITIN7" })], [cormier])[0]).toMatchObject({ status: "skip", reason: "已取消的预订，未收录" });
    // A notice that names nothing, or names the stay only by its date, still cancels it.
    expect(scan([cancelOld({ bookingRef: "ITIN7", title: "Your Expedia booking was cancelled", startAt: "2027-03-20" })], [cormier])[0]).toMatchObject({ status: "cancel", targetIds: [cormier.id] });
    expect(scan([cancelOld({ bookingRef: "ITIN7", title: "多伦多日耳曼酒店 预订已取消", startAt: "2027-03-15" })], [cormier])[0]).toMatchObject({ status: "cancel", targetIds: [cormier.id] });
  });

  test("the only stay under a reference is cancelled however the notice words it, when the notice gives no date of stay", () => {
    const kyoto = stored({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-06-02T15:00", endAt: "2027-06-05T11:00", bookingRef: "PH1", tripId: 2 });
    // The scanner fills in the day the email was sent when it states no stay date.
    for (const title of ["京都柏悦酒店 预订已取消", "We've cancelled your reservation", "您的酒店预订已取消", "Cancellation of your reservation", "Reservation cancelled – confirmation #PH1"]) {
      const notice = item({ type: "hotel", kind: "cancellation", title, startAt: "2027-05-01", bookingRef: "PH1", sourceMessageId: "k9", sourceDate: "2027-05-01T10:00:00Z" });
      expect(scan([notice], [kyoto])[0]).toMatchObject({ status: "cancel", targetIds: [kyoto.id] });
    }
  });

  test("a cancellation older than the booking it would cancel is about an earlier booking", () => {
    // Cancelled on Jan 20, booked again under the same reference on Jan 25.
    const rebooked = stay({ sourceDate: "2027-01-25T10:00:00Z", sourceMessageId: "h8" });
    const old = cancelOld({ sourceDate: "2027-01-20T10:00:00Z" });
    expect(scan([old], [rebooked])[0]).toMatchObject({ status: "skip", reason: "这封取消邮件早于现有预订" });
    expect(scan([cancelOld({ sourceDate: "2027-01-26T10:00:00Z" })], [rebooked])[0]).toMatchObject({ status: "cancel", targetIds: [rebooked.id] });
  });
});

describe("nothing is cancelled, or kept out, on a presumption", () => {
  const booked = "2027-01-06T15:00:00Z";
  const expedia = "Expedia <noreply@expedia.com>";
  const hotelDesk = "Hotel NOA <reservations@hotelnoa.example>";
  const stay = (over: Partial<StoredSegment> = {}): StoredSegment => stored({ ...hotel(), provider: "Expedia", sourceSender: expedia, sourceDate: booked, ...over });
  const conf = (over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", provider: "Expedia", sourceSender: expedia, sourceMessageId: "h1", sourceDate: booked, ...over });
  const fromHotel = (over: Partial<ScanItem> = {}): ScanItem => conf({ provider: "Hotel NOA Quebec", sourceSender: hotelDesk, ...over });
  const cancel = (ref: string | null, over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: ref, sourceMessageId: `cancel-${ref}`, sourceDate: "2027-01-20T10:00:00Z", ...over });

  test("a first scan: the stay booked again elsewhere on the day of the first booking survives that booking's cancellation weeks later", () => {
    const direct = fromHotel({ bookingRef: "83012345", priceText: "CAD $498.00", sourceMessageId: "d1", sourceDate: "2027-01-06T20:00:00Z" });
    const result = scan([conf(), direct, cancel("H1")], []);
    expect(result.map((e) => e.status)).toEqual(["skip", "add", "skip"]);
    expect(result[1]?.caution).toContain("另一个预订号 H1 已取消");
  });

  test("two rooms confirmed in one email are two bookings: cancelling one leaves the other", () => {
    const room = (n: 1 | 2): ScanItem => fromHotel({ subtitle: `Room ${n}`, bookingRef: `8301234${4 + n}`, sourceMessageId: "rooms" });
    expect(scan([room(1), room(2)], []).map((e) => [e.status, e.twinOfIndex])).toEqual([["add", null], ["add", null]]);
    const first = stay({ subtitle: "Room 1", bookingRef: "83012345", provider: "Hotel NOA Quebec", sourceSender: hotelDesk, sourceMessageId: "rooms" });
    // The second room, read from that email in a later scan, is still a booking of its own…
    expect(scan([room(2)], [first])[0]).toMatchObject({ status: "add", twinOfId: null });
    // …and with both stored, each is cancelled by its own number only.
    const second = stay({ subtitle: "Room 2", bookingRef: "83012346", provider: "Hotel NOA Quebec", sourceSender: hotelDesk, sourceMessageId: "rooms" });
    expect(scan([cancel("83012345")], [first, second])[0]).toMatchObject({ status: "cancel", targetIds: [first.id] });
  });

  test("a booking that replaces another, and says so, is not that booking", () => {
    const old = stay({ bookingRef: "83012345", provider: "Hotel NOA Quebec", sourceSender: hotelDesk });
    const replacement = fromHotel({ bookingRef: "83019999", sourceMessageId: "d2", sourceDate: "2027-02-01T10:00:00Z", detailText: "新确认号 83019999（替代原预订 83012345）" });
    const cancelOld = cancel("83012345", { sourceSender: hotelDesk, sourceDate: "2027-02-01T10:05:00Z" });
    const both = scan([replacement, cancelOld], [old]);
    expect(both.map((e) => e.status)).toEqual(["add", "cancel"]);
    expect(both[1]?.targetIds).toEqual([old.id]);
    // The same in a first scan: the old one never comes in, the new one does.
    expect(scan([fromHotel({ bookingRef: "83012345" }), replacement, cancelOld], []).map((e) => e.status)).toEqual(["skip", "add", "skip"]);
    // Through another vendor, a number quoted as the one replaced does not make the two one booking: the card is kept, and flagged.
    const row = stay({ bookingRef: "H1-EXPEDIA" });
    const viaHotel = fromHotel({ bookingRef: "DIRECT-9", sourceMessageId: "d3", sourceDate: "2027-02-01T10:00:00Z", detailText: "This reservation replaces your Expedia booking H1-EXPEDIA." });
    const kept = scan([viaHotel, cancel("H1-EXPEDIA", { sourceDate: "2027-02-01T10:05:00Z" })], [row]);
    expect(kept[0]).toMatchObject({ status: "skip", twinOfId: row.id, twinCertain: false });
    expect(kept[1]).toMatchObject({ status: "update", targetIds: [] });
    expect(kept[1]?.moves).toMatchObject([{ id: row.id, toRef: "DIRECT-9" }]);
  });

  test("a trip number shared by two hotels: a notice under it cancels the hotel it names", () => {
    const pur = stay({ bookingRef: "MAR-1" });
    const cormier = stored({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", bookingRef: "GER-2", sourceMessageId: "g1" });
    const ledger: LedgerView = { handled: [], declined: [], aliases: [pur, cormier].map((r) => ({ ref: "ITIN-77881", segmentId: r.id, certain: true, details: null })) };
    const notice = item({ type: "hotel", kind: "cancellation", title: "Le Cormier Hotel Toronto 预订已取消", startAt: "2027-03-15", bookingRef: "ITIN-77881", sourceMessageId: "x9" });
    expect(scan([notice], [pur, cormier], ledger)[0]).toMatchObject({ status: "cancel", targetIds: [cormier.id] });
    // Naming neither, it covers the whole trip number.
    expect(scan([{ ...notice, title: "Your itinerary was cancelled" }], [pur, cormier], ledger)[0]).toMatchObject({ status: "cancel", targetIds: [pur.id, cormier.id] });
  });

  test("a cancellation that names no reference does not choose between two bookings of the same flight", () => {
    const airline = "Air Canada <confirmation@aircanada.ca>";
    const mine = stored({ ...outbound(), provider: "Air Canada", sourceSender: airline });
    const theirs = stored({ ...outbound(), bookingRef: "SPOUSE9", sourceMessageId: "sp1", provider: "Air Canada", sourceSender: airline });
    const unnamed = item({ type: "flight", kind: "cancellation", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", sourceMessageId: "u1", sourceSubject: "Your flight was cancelled" });
    const [entry] = scan([unnamed], [mine, theirs]);
    expect(entry).toMatchObject({ status: "update", targetIds: [], changes: [] });
    expect(entry?.moves.map((m) => [m.id, m.toRef])).toEqual([[mine.id, null], [theirs.id, null]]);
    expect(entry?.note).toContain("没有写预订号");
    // With one booking on that flight it still only asks: the notice may be about one not read yet.
    expect(scan([unnamed], [mine])[0]).toMatchObject({ status: "update", targetIds: [], moves: [{ id: mine.id, fromRef: "", toRef: null }] });
    // A booking made after the notice was sent is not what it was about.
    const dated = { ...unnamed, sourceDate: "2027-01-03T10:00:00Z" };
    expect(scan([dated], [stored({ ...mine, sourceDate: "2027-01-05T10:00:00Z" })])[0]).toMatchObject({ status: "skip", reason: "这封取消邮件早于现有预订", unsettled: true });
    // In a first scan both come in, each saying what to check.
    const asItem = (ref: string, id: string): ScanItem => item({ type: "flight", title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada", startAt: "2027-03-10T11:35", bookingRef: ref, provider: "Air Canada", sourceSender: airline, sourceMessageId: id });
    const first = scan([asItem("REF001", "m1"), asItem("SPOUSE9", "sp1"), unnamed], []);
    expect(first.map((e) => e.status)).toEqual(["add", "add", "skip"]);
    expect(first.slice(0, 2).every((e) => e.caution?.includes("没有写预订号"))).toBe(true);
    expect(first[2]?.unsettled).toBe(false);
    // One of the two stored, the other arriving with the notice: still nothing to choose by.
    const mixed = scan([asItem("REF001", "m1"), unnamed], [theirs]);
    expect(mixed[0]).toMatchObject({ status: "add" });
    expect(mixed[0]?.caution).toContain("没有写预订号");
    expect(mixed[1]).toMatchObject({ status: "update", targetIds: [] });
    expect(mixed[1]?.moves.map((m) => [m.id, m.fromRef, m.toRef])).toEqual([[theirs.id, "", null]]);
    // A card known under two numbers is one more case of the same: it stays, as it is.
    const twoNumbers: LedgerView = { handled: [], declined: [], aliases: [{ ref: "72812345678901", segmentId: mine.id, certain: false, details: null }] };
    const kept = scan([unnamed], [mine], twoNumbers)[0];
    expect(kept).toMatchObject({ status: "update", targetIds: [], changes: [] });
    expect(kept?.moves.map((m) => [m.id, m.fromRef, m.toRef])).toEqual([[mine.id, "", null]]);
    expect(kept?.note).toContain("没有写预订号");
  });

  test("both numbers of a card cancelled in one scan: the card is cancelled, whichever notice is listed first", () => {
    const row = stay({ bookingRef: "MARRIOTT-77" });
    const ledger: LedgerView = { handled: [], declined: [], aliases: [{ ref: "H1", segmentId: row.id, certain: false, details: null }] };
    for (const batch of [[cancel("H1"), cancel("MARRIOTT-77")], [cancel("MARRIOTT-77"), cancel("H1")]]) {
      const result = scan(batch, [row], ledger);
      expect(result.find((e) => e.item.bookingRef === "MARRIOTT-77")).toMatchObject({ status: "cancel", targetIds: [row.id], moves: [] });
      expect(result.find((e) => e.item.bookingRef === "H1")).toMatchObject({ status: "skip", reason: "已标记为取消", unsettled: false });
    }
  });

  test("a cancelled number does not come back as a card's other number, and no longer keeps the card", () => {
    // The card moved to the hotel's number when the platform's was cancelled.
    const row = stay({ bookingRef: "MARRIOTT-77", provider: "Hotel NOA Quebec", sourceSender: hotelDesk, sourceDate: "2027-01-06T15:20:00Z" });
    const ledger: LedgerView = { handled: [], declined: [], cancellations: [{ ref: "H1", sentAt: Date.parse("2027-01-20T10:00:00Z") }] };
    // The platform's old confirmation, read again, is old news about a cancelled number.
    expect(scan([conf()], [row], ledger)[0]).toMatchObject({ status: "skip", reason: "该预订已取消", twinOfId: null });
    // A number noted earlier and cancelled since does not keep the card when its own number goes.
    const stale: LedgerView = { ...ledger, aliases: [{ ref: "H1", segmentId: row.id, certain: false, details: null }] };
    expect(scan([cancel("MARRIOTT-77", { sourceDate: "2027-02-01T10:00:00Z" })], [row], stale)[0]).toMatchObject({ status: "cancel", targetIds: [row.id], moves: [] });
    // Booked again under that number after its cancellation: a look-alike of the card once more.
    expect(scan([conf({ sourceMessageId: "h1-again", sourceDate: "2027-02-05T10:00:00Z" })], [row], ledger)[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: row.id });
  });

  test("a flight cancelled and replaced keeps its own reference when the leg is also known under an agency's number", () => {
    const flight = outbound();
    const ledger: LedgerView = { handled: [], declined: [], aliases: [{ ref: "72812345678901", segmentId: flight.id, certain: false, details: null }] };
    const cancelled = item({ type: "flight", kind: "cancellation", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "c1", sourceDate: "2027-02-20T08:00:00Z" });
    const rebooked = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T13:30", endAt: "2027-03-10T18:20", bookingRef: "REF001", sourceMessageId: "c2", sourceDate: "2027-02-20T08:05:00Z" });
    for (const batch of [[cancelled, rebooked], [rebooked, cancelled]]) {
      const result = scan(batch, [flight, connection()], ledger);
      const update = result.find((e) => e.item.kind === "change");
      expect(update).toMatchObject({ status: "update", targetIds: [flight.id], moves: [] });
      expect(update?.changes.some((c) => c.field === "bookingRef")).toBe(false);
      expect(result.find((e) => e.item.kind === "cancellation")).toMatchObject({ status: "skip", moves: [] });
    }
  });

  test("what an earlier scan did with one booking of an email says nothing about the others in it", () => {
    const leg1 = outbound();
    const second = connection();
    const leg1Identity = { type: "flight", title: leg1.title, subtitle: leg1.subtitle, startAt: leg1.startAt, bookingRef: "REF001", sourceMessageId: "m1" };
    const ledger: LedgerView = { handled: [{ messageId: "m1", outcome: "imported", kind: "confirmation", identity: leg1Identity }], declined: [] };
    // The second leg of that email — deleted, or turned down before — can be brought back.
    const leg2 = item({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "AC 1830", startAt: "2027-03-10T19:00", bookingRef: "REF001", sourceMessageId: "m1" });
    expect(scan([leg2], [leg1], ledger)[0]).toMatchObject({ status: "add" });
    // A change notice that covered both legs, applied to the first only so far, is still news for the second.
    const notice: LedgerView = { handled: [{ messageId: "m2", outcome: "imported", kind: "change", identity: { ...leg1Identity, sourceMessageId: "m2" } }], declined: [] };
    expect(scan([{ ...leg2, kind: "change", startAt: "2027-03-10T20:15", sourceMessageId: "m2" }], [leg1, second], notice)[0]).toMatchObject({ status: "update", targetIds: [second.id] });
    // …while the same notice about the first leg is not news twice.
    expect(scan([item({ type: "flight", kind: "change", title: leg1.title, subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: "REF001", sourceMessageId: "m2" })], [leg1, second], notice)[0]).toMatchObject({ status: "skip", reason: "已存在" });
    // A cancellation in an email whose other booking was imported has not been dealt with.
    const stayRow = hotel();
    const cancelStay = item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H1", sourceMessageId: "m1" });
    expect(scan([cancelStay], [stayRow], ledger)[0]).toMatchObject({ status: "cancel", targetIds: [stayRow.id] });
    // The very booking that was imported, edited by hand since so that it no longer matches, does not come back as a second card.
    const edited = stored({ type: "restaurant", title: "La Bûche（改到周五）", startAt: "2027-03-12T19:00" });
    const dinner = item({ type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", sourceMessageId: "r1" });
    const known: LedgerView = { handled: [{ messageId: "r1", outcome: "imported", kind: "confirmation", identity: { type: "restaurant", title: "La Bûche", startAt: "2027-03-11T19:00", bookingRef: null, sourceMessageId: "r1" } }], declined: [] };
    expect(scan([dinner], [edited], known)[0]).toMatchObject({ status: "skip", reason: "这封邮件已处理过" });
    // Merely seen before (its booking was stored then, and deleted since): a scan the user starts can bring it back.
    const seen: LedgerView = { handled: [{ ...(known.handled[0] as LedgerView["handled"][number]), outcome: "seen" }], declined: [] };
    expect(scan([dinner], [], seen)[0]).toMatchObject({ status: "add" });
  });

  test("a booking confirmed and cancelled in an earlier scan stays out when its confirmation is read again; one made after the cancellation comes in", () => {
    const record: LedgerView = {
      handled: [],
      declined: [],
      cancellations: [{ ref: "H1", sentAt: Date.parse("2027-01-20T10:00:00Z"), identity: { type: "hotel", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H1", sourceMessageId: "cancel-H1" }, noticeDay: "2027-01-20" }],
    };
    expect(scan([conf()], [], record)[0]).toMatchObject({ status: "skip", reason: "该预订已取消", unsettled: false });
    expect(scan([conf({ sourceMessageId: "h1-new", sourceDate: "2027-01-25T10:00:00Z" })], [], record)[0]).toMatchObject({ status: "add" });
    // Another hotel under the same reference was not what the notice named.
    const cormier = item({ type: "hotel", title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", bookingRef: "H1", sourceMessageId: "g1", sourceDate: booked });
    expect(scan([cormier], [], record)[0]).toMatchObject({ status: "add" });
  });
});

describe("a cancellation is held against what it was about, and nothing else", () => {
  const expedia = "Expedia <noreply@expedia.com>";
  const tripNo = "72812345678901";
  const flightNotice = (code: string, at: string, over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "flight", kind: "cancellation", title: `${code} cancelled`, subtitle: code, startAt: at, bookingRef: tripNo, sourceSender: expedia, sourceMessageId: `x-${code}`, sourceDate: "2027-02-22T08:00:00Z", ...over });
  const identityOfRow = (row: StoredSegment, ref: string | null = row.bookingRef) => ({ type: row.type, title: row.title, subtitle: row.subtitle, startAt: row.startAt, endAt: row.endAt, bookingRef: ref, sourceMessageId: row.sourceMessageId });

  test("a notice under the other number that named one leg does not stand for the other leg", () => {
    const first = outbound();
    const second = connection();
    const earlier = flightNotice("AC 1830", "2027-03-10T19:00", { sourceDate: "2027-02-20T08:00:00Z" });
    const ledger: LedgerView = {
      handled: [],
      declined: [],
      aliases: [first, second].map((leg) => ({ ref: tripNo, segmentId: leg.id, certain: false, details: null })),
      // Taken note of two days ago: it was about the second leg.
      cancellations: [{ ref: tripNo, sentAt: Date.parse("2027-02-20T08:00:00Z"), identity: { type: "flight", title: earlier.title, subtitle: earlier.subtitle, startAt: earlier.startAt, bookingRef: tripNo, sourceMessageId: "x-AC 1830" }, covered: [identityOfRow(second, tripNo)] }],
    };
    const [entry] = scan([flightNotice("AC 640", "2027-03-10T11:35")], [first, second], ledger);
    expect(entry).toMatchObject({ status: "update", targetIds: [] });
    expect(entry?.moves.map((m) => [m.id, m.toRef])).toEqual([[first.id, null]]);
    // A second notice about the leg already noted says nothing new.
    expect(scan([flightNotice("AC 1830", "2027-03-10T19:00", { sourceMessageId: "x-again" })], [first, second], ledger)[0]).toMatchObject({ status: "skip", reason: "已标记为取消", unsettled: false });
  });

  test("an older confirmation of what was cancelled stays out; another booking under the same reference comes in", () => {
    const pur = { type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" };
    // The notice named the hotel in another language and gave no date of stay; it was found to be about Hotel NOA, the reference's only stay then.
    const ledger: LedgerView = {
      handled: [],
      declined: [],
      cancellations: [{ ref: "ITIN7", sentAt: Date.parse("2027-02-01T10:00:00Z"), noticeDay: "2027-02-01", identity: { type: "hotel", title: "魁北克城酒店 预订已取消", startAt: "2027-02-01", bookingRef: "ITIN7", sourceMessageId: "c7" }, covered: [pur] }],
    };
    const conf = (over: Partial<ScanItem>): ScanItem => item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1", sourceDate: "2027-01-06T15:00:00Z", ...over });
    expect(scan([conf({})], [], ledger)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    // The other hotel on that trip number was not what the notice was about.
    expect(scan([conf({ title: "Le Cormier Hotel Toronto", startAt: "2027-03-15T15:00", endAt: "2027-03-16T12:00", sourceMessageId: "i2" })], [], ledger)[0]).toMatchObject({ status: "add" });

    // A notice that named a flight number: a leg whose record shows no number is not that flight.
    const flights: LedgerView = {
      handled: [],
      declined: [],
      cancellations: [{ ref: "REF001", sentAt: Date.parse("2027-02-20T08:00:00Z"), identity: { type: "flight", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "c1" }, covered: [identityOfRow(outbound())] }],
    };
    const leg = (over: Partial<ScanItem>): ScanItem => item({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "Air Canada · 经济舱", startAt: "2027-03-10T19:00", bookingRef: "REF001", sourceMessageId: "m1", sourceDate: "2027-01-05T20:00:00Z", ...over });
    expect(scan([leg({})], [], flights)[0]).toMatchObject({ status: "add" });
    expect(scan([leg({ title: "芝加哥 ORD → 蒙特利尔 YUL", subtitle: "AC 640 · Air Canada", startAt: "2027-03-10T11:35" })], [], flights)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    // A notice that named nothing but the reference covered everything under it.
    const whole: LedgerView = { handled: [], declined: [], cancellations: [{ ref: "REF001", sentAt: Date.parse("2027-02-20T08:00:00Z"), identity: { type: "flight", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "c1" }, covered: [identityOfRow(outbound())] }] };
    expect(scan([leg({})], [], whole)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
  });

  test("a notice naming a flight number takes the leg that carries it; failing that, the day's only leg without a number", () => {
    const numbered = outbound();
    const unnumbered = stored({ type: "flight", title: "蒙特利尔 YUL → 魁北克城 YQB", subtitle: "Air Canada · 经济舱", startAt: "2027-03-10T19:00", bookingRef: "REF001", sourceMessageId: "m1" });
    const notice = (code: string, at: string): ScanItem => item({ type: "flight", kind: "cancellation", title: `${code} cancelled`, subtitle: code, startAt: at, bookingRef: "REF001", sourceMessageId: `n-${code}` });
    expect(scan([notice("AC 640", "2027-03-10T11:35")], [numbered, unnumbered])[0]).toMatchObject({ status: "cancel", targetIds: [numbered.id] });
    expect(scan([notice("AC 1830", "2027-03-10T19:00")], [numbered, unnumbered])[0]).toMatchObject({ status: "cancel", targetIds: [unnumbered.id] });
    // Two legs without a number that day: it cannot be told which.
    const another = stored({ ...unnumbered, title: "魁北克城 YQB → 多伦多 YYZ", startAt: "2027-03-10T22:00" });
    expect(scan([notice("AC 1830", "2027-03-10T19:00")], [numbered, unnumbered, another])[0]).toMatchObject({ status: "skip", unsettled: true });
  });

  test("a notice with no number does not speak for a card that stands for two numbers, whatever became of the other one", () => {
    const row = stored({ ...hotel(), provider: "Expedia", sourceSender: expedia });
    const unnamed = item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", sourceMessageId: "u1", sourceDate: "2027-02-03T10:00:00Z" });
    const alias = { ref: "MARRIOTT-77", segmentId: row.id, certain: false, details: null };
    // The other number already cancelled, per an earlier scan.
    const noted: LedgerView = { handled: [], declined: [], aliases: [alias], cancellations: [{ ref: "MARRIOTT-77", sentAt: Date.parse("2027-02-01T10:00:00Z") }] };
    for (const ledger of [noted, { ...noted, cancellations: [] }]) {
      const [entry] = scan([unnamed], [row], ledger);
      expect(entry).toMatchObject({ status: "update", targetIds: [], changes: [] });
      expect(entry?.moves.map((m) => [m.id, m.fromRef, m.toRef])).toEqual([[row.id, "", null]]);
    }
    // The other number's notice and the unnamed one in the same scan: still kept.
    const both = scan([item({ ...unnamed, bookingRef: "MARRIOTT-77", sourceMessageId: "c-m77" }), unnamed], [row], { handled: [], declined: [], aliases: [alias] });
    expect(both.every((e) => e.status !== "cancel")).toBe(true);
    expect(both.some((e) => e.status === "update")).toBe(true);
    // With one number only it asks all the same.
    expect(scan([unnamed], [row])[0]).toMatchObject({ status: "update", targetIds: [] });
  });
});

describe("several bookings in one email", () => {
  const ticket = (title: string, over: Partial<ScanItem> = {}): ScanItem => item({ type: "activity", title, startAt: "2027-03-11", bookingRef: "KLK-55120", sourceMessageId: "klook", ...over });
  const cable = ticket("蒙莫朗西瀑布缆车 当日票");
  const walk = ticket("魁北克老城徒步导览");

  test("two tickets on one order for the same day are two bookings", () => {
    expect(scan([cable, walk], []).map((e) => e.status)).toEqual(["add", "add"]);
    const storedCable = stored({ type: "activity", title: cable.title, startAt: "2027-03-11", bookingRef: "KLK-55120", sourceMessageId: "klook" });
    // The other one read later — with the first, or alone, or as a change notice — is not the first.
    expect(scan([cable, walk], [storedCable]).map((e) => e.status)).toEqual(["skip", "add"]);
    expect(scan([walk], [storedCable])[0]).toMatchObject({ status: "add" });
    expect(scan([{ ...walk, kind: "change", startAt: "2027-03-12" }], [storedCable])[0]).toMatchObject({ status: "add" });
    // The same ticket worded differently is still the same ticket.
    expect(scan([ticket("Montmorency Falls Cable Car – 蒙莫朗西瀑布缆车", { sourceMessageId: "klook-2" })], [storedCable])[0]).toMatchObject({ status: "skip", reason: "已存在" });
  });

  test("two sessions of the same thing on one order are two bookings", () => {
    const morning = ticket("卢浮宫门票", { startAt: "2027-03-11T10:00" });
    const afternoon = ticket("卢浮宫门票", { startAt: "2027-03-11T14:00" });
    expect(scan([morning, afternoon], []).map((e) => e.status)).toEqual(["add", "add"]);
  });

  test("two hotels for the same night on one trip number are two stays", () => {
    const pur = item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" });
    const cormier = item({ type: "hotel", title: "Le Cormier Hotel Québec", startAt: "2027-03-10T15:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" });
    expect(scan([pur, cormier], []).map((e) => e.status)).toEqual(["add", "add"]);
    const storedPur = stored({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "ITIN7", sourceMessageId: "i1" });
    expect(scan([pur, cormier], [storedPur]).map((e) => e.status)).toEqual(["skip", "add"]);
    // From another email the same stay may be named another way: still one stay.
    expect(scan([{ ...pur, title: "魁北克普尔酒店", sourceMessageId: "i9" }], [storedPur])[0]).toMatchObject({ status: "skip", reason: "已存在" });
  });
});

describe("look-alikes are merged only among what comes in", () => {
  const expedia = "Expedia <noreply@expedia.com>";
  const hotelDesk = "Hotel NOA <reservations@hotelnoa.example>";
  const platform = (over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", provider: "Expedia", sourceSender: expedia, sourceMessageId: "h1", sourceDate: "2027-01-06T15:00:00Z", ...over });
  const direct = (over: Partial<ScanItem> = {}): ScanItem => platform({ bookingRef: "83012345", provider: "Hotel NOA Quebec", sourceSender: hotelDesk, sourceMessageId: "d1", sourceDate: "2027-01-06T14:40:00Z", ...over });

  test("the look-alike of a cancelled booking's old confirmation comes in, whichever of the two is the later email", () => {
    const cancelled = stored({ ...hotel(), status: "cancelled", provider: "Expedia", sourceSender: expedia });
    for (const batch of [[direct(), platform()], [platform(), direct()], [direct({ sourceDate: null }), platform()]]) {
      const result = scan(batch, [cancelled]);
      const mine = result.find((e) => e.item.bookingRef === "83012345");
      expect(mine).toMatchObject({ status: "add", twinOfIndex: null });
      expect(mine?.caution).toContain("另一个预订号 H1 已取消");
      expect(result.find((e) => e.item.bookingRef === "H1")).toMatchObject({ status: "skip", reason: "该预订已取消", matchedId: null });
    }
    // The same with only a note of the cancellation and no card.
    const noted: LedgerView = { handled: [], declined: [], cancellations: [{ ref: "H1", sentAt: Date.parse("2027-01-20T10:00:00Z") }] };
    expect(scan([direct(), platform()], [], noted).map((e) => e.status)).toEqual(["add", "skip"]);
  });

  test("the look-alike of a booking turned down comes in; two new look-alikes are still one card", () => {
    const declined: LedgerView = { handled: [], declined: [{ identity: { type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", sourceMessageId: "h1" }, messageId: "h1", evidence: { ref: "H1", messageId: "h1", sender: expedia, provider: "Expedia", sentAt: Date.parse("2027-01-06T15:00:00Z") } }] };
    const reminder = platform({ sourceMessageId: "h1-reminder", sourceDate: "2027-02-20T15:00:00Z" });
    const result = scan([reminder, direct()], [], declined);
    expect(result.map((e) => [e.item.bookingRef, e.status])).toEqual([["H1", "skip"], ["83012345", "add"]]);
    const both = scan([platform(), direct()], []);
    expect(both.map((e) => e.status)).toEqual(["add", "skip"]);
    expect(both[1]).toMatchObject({ reason: "同一预订有更新的邮件", twinOfIndex: 0, twinCertain: false });
  });
});

describe("what the model of real bookings found", () => {
  const expedia = "Expedia <noreply@expedia.com>";
  const bookingCom = "Booking.com <noreply@booking.com>";
  const hotelDesk = "Hotel NOA <reservations@hotelnoa.example>";
  const conf = (ref: string, sender: string, provider: string, over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: ref, provider, sourceSender: sender, sourceMessageId: `conf-${ref}`, sourceDate: "2027-01-06T15:00:00Z", ...over });
  const card = (ref: string, sender: string, provider: string, over: Partial<StoredSegment> = {}): StoredSegment =>
    stored({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: ref, provider, sourceSender: sender, sourceMessageId: `conf-${ref}`, sourceDate: "2027-01-06T15:00:00Z", ...over });
  const cancel = (ref: string | null, over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: ref, sourceMessageId: `cancel-${ref}`, sourceSubject: `Cancelled: ${ref}`, sourceDate: "2027-01-20T10:00:00Z", ...over });
  const identityOfCard = (row: StoredSegment, ref: string | null = row.bookingRef) => ({ type: row.type, title: row.title, startAt: row.startAt, endAt: row.endAt, bookingRef: ref, sourceMessageId: row.sourceMessageId });

  test("the hotel's number and its cancellation arriving together still flag the card they are a look-alike of", () => {
    const row = card("EXP-1002", expedia, "Expedia");
    const result = scan([conf("83010003", hotelDesk, "Hotel NOA Quebec", { sourceDate: "2027-01-13T10:00:00Z" }), cancel("83010003")], [row]);
    expect(result[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    expect(result[1]).toMatchObject({ status: "update", targetIds: [] });
    expect(result[1]?.moves).toMatchObject([{ id: row.id, fromRef: "83010003", toRef: null }]);
  });

  test("a notice without a number that is older than every booking it fits waits for the one it was about", () => {
    const newer = card("EXP-1006", expedia, "Expedia", { sourceDate: "2027-01-17T10:00:00Z" });
    const unnamed = cancel(null, { sourceMessageId: "u1", sourceDate: "2027-01-14T10:00:00Z" });
    expect(scan([unnamed], [newer])[0]).toMatchObject({ status: "skip", reason: "这封取消邮件早于现有预订", unsettled: true });
    // In one batch with that newer booking's confirmation: neither is touched, and it stays open.
    const first = scan([conf("EXP-1006", expedia, "Expedia", { sourceDate: "2027-01-17T10:00:00Z" }), unnamed], []);
    expect(first[0]).toMatchObject({ status: "add", caution: null });
    expect(first[1]).toMatchObject({ status: "skip", unsettled: true });
    // Once the booking made before it is there, that is the one asked about.
    const older = card("EXP-1003", expedia, "Expedia", { sourceDate: "2027-01-12T10:00:00Z" });
    const [entry] = scan([unnamed], [newer, older]);
    expect(entry).toMatchObject({ status: "update", targetIds: [] });
    expect(entry?.moves.map((m) => m.id)).toEqual([older.id]);
  });

  test("a look-alike of something cancelled comes in asking to be checked — also when the cancelled booking never had a card", () => {
    const noted: LedgerView = {
      handled: [],
      declined: [],
      cancellations: [{ ref: "83010003", sentAt: Date.parse("2027-01-20T10:00:00Z"), covered: [{ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "83010003", sourceMessageId: "conf-83010003", sender: hotelDesk, provider: "Hotel NOA Quebec" }] }],
    };
    const lookAlike = scan([conf("EXP-1002", expedia, "Expedia")], [], noted)[0];
    expect(lookAlike).toMatchObject({ status: "add" });
    expect(lookAlike?.caution).toContain("另一个预订号 83010003 已取消");
    // The same vendor's other number of the same kind is another booking for sure: nothing to check.
    expect(scan([conf("83010004", hotelDesk, "Hotel NOA Quebec")], [], noted)[0]).toMatchObject({ status: "add", caution: null });
    expect(scan([conf("83010004", hotelDesk, "Hotel NOA Quebec")], [card("83010003", hotelDesk, "Hotel NOA Quebec", { status: "cancelled" })])[0]).toMatchObject({ status: "add", caution: null });
  });

  test("a number that looks like the other number of two cards is remembered for both, and its cancellation asks about both", () => {
    const first = card("BDC40003", bookingCom, "Booking.com");
    const second = card("BDC40004", bookingCom, "Booking.com");
    const fromHotel = conf("83010005", hotelDesk, "Hotel NOA Quebec", { sourceDate: "2027-01-12T10:00:00Z" });
    const noted = scan([fromHotel], [first, second])[0];
    expect(noted).toMatchObject({ status: "skip", reason: "已存在", twinCertain: false });
    expect([noted?.twinOfId, ...(noted?.alsoTwinOf ?? [])].sort()).toEqual([first.id, second.id].sort());
    const ledger: LedgerView = { handled: [], declined: [], aliases: [first, second].map((r) => ({ ref: "83010005", segmentId: r.id, certain: false, details: null })) };
    const [entry] = scan([cancel("83010005")], [first, second], ledger);
    expect(entry).toMatchObject({ status: "update", targetIds: [] });
    expect(entry?.moves.map((m) => m.id).sort()).toEqual([first.id, second.id].sort());
    // All three in a first scan: two cards, the hotel's number noted for each.
    const fresh = scan([conf("BDC40003", bookingCom, "Booking.com"), conf("BDC40004", bookingCom, "Booking.com"), fromHotel], []);
    expect(fresh.map((e) => e.status)).toEqual(["add", "add", "skip"]);
    expect([fresh[2]?.twinOfIndex, ...(fresh[2]?.alsoTwinOfIndexes ?? [])].sort()).toEqual([0, 1]);
    // Whatever order they are read in: a platform's number merged into the hotel's later number is noted for the hotel's other number too.
    const platformFirst = scan([conf("EXP-1001", expedia, "Expedia"), conf("83010005", hotelDesk, "Hotel NOA Quebec", { sourceDate: "2027-01-12T10:00:00Z" }), conf("83010002", hotelDesk, "Hotel NOA Quebec", { sourceDate: "2027-01-08T10:00:00Z" })], []);
    expect(platformFirst.map((e) => e.status)).toEqual(["skip", "add", "add"]);
    expect([platformFirst[0]?.twinOfIndex, ...(platformFirst[0]?.alsoTwinOfIndexes ?? [])].sort()).toEqual([1, 2]);
  });

  test("one number that is one card's own and another card's other number: its cancellation cancels the first and asks about the second", () => {
    const moved = card("72812345678901", expedia, "Expedia");
    const other = card("PN102X", "Air Canada <confirmation@aircanada.ca>", "Air Canada");
    const ledger: LedgerView = { handled: [], declined: [], aliases: [{ ref: "72812345678901", segmentId: other.id, certain: false, details: null }] };
    const [entry] = scan([cancel("72812345678901")], [moved, other], ledger);
    expect(entry).toMatchObject({ status: "cancel", targetIds: [moved.id] });
    expect(entry?.moves).toMatchObject([{ id: other.id, fromRef: "72812345678901", toRef: null }]);
    // With the first already marked cancelled by hand, the notice still reaches the second.
    const byHand: LedgerView = { ...ledger, cancellations: [{ ref: "72812345678901", sentAt: null, recordedAt: Date.parse("2027-01-18T10:00:00Z"), identity: identityOfCard(moved), covered: [{ ...identityOfCard(moved), segmentId: moved.id }] }] };
    const again = scan([cancel("72812345678901")], [stored({ ...moved, status: "cancelled" }), other], byHand)[0];
    expect(again).toMatchObject({ status: "update", targetIds: [] });
    expect(again?.moves.map((m) => m.id)).toEqual([other.id]);
  });

  test("a new card takes over the numbers noted for its look-alikes, unless one is being cancelled", () => {
    const first = card("83010003", hotelDesk, "Hotel NOA Quebec");
    const platform = { type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "BDC40001", sourceMessageId: "conf-BDC40001" };
    const details = { priceText: null, alertText: null, cancelBy: null, provider: "Booking.com", detailText: "", sourceMessageId: "conf-BDC40001", sourceSender: bookingCom, sourceSubject: null, sourceDate: "2027-01-06T10:00:00Z" };
    const ledger: LedgerView = { handled: [], declined: [], aliases: [{ ref: "BDC40001", segmentId: first.id, certain: false, details, identity: platform }] };
    // The hotel's second number for those nights is a second card; the platform's number may be its other number just as well.
    const second = conf("83010004", hotelDesk, "Hotel NOA Quebec");
    expect(scan([second], [first], ledger)[0]).toMatchObject({ status: "add", caution: null, adopts: [{ ref: "BDC40001" }] });
    // With that number cancelled in the same scan, the new card asks to be checked instead.
    const both = scan([cancel("BDC40001"), second], [first], ledger);
    expect(both[0]).toMatchObject({ status: "update", moves: [{ id: first.id, toRef: null }] });
    expect(both[1]).toMatchObject({ status: "add", adopts: [] });
    expect(both[1]?.caution).toContain("另一个预订号 BDC40001 已取消");
  });

  test("a notice without a number asks about a booking it fits that is read only later", () => {
    const asked = { type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "EXP-1002", sourceMessageId: "conf-EXP-1002" };
    const ledger: LedgerView = {
      handled: [],
      declined: [],
      unnamed: [{ identity: { type: "hotel", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: null, sourceMessageId: "u1" }, sentAt: Date.parse("2027-01-20T10:00:00Z"), noticeDay: "2027-01-20", subject: "Your cancellation", covered: [asked] }],
    };
    const later = scan([conf("EXP-1001", expedia, "Expedia")], [card("EXP-1002", expedia, "Expedia")], ledger)[0];
    expect(later).toMatchObject({ status: "add" });
    expect(later?.caution).toContain("没有写预订号");
    // One made after the notice was sent is not what it was about; the one already asked about is not asked again.
    expect(scan([conf("EXP-1009", expedia, "Expedia", { sourceDate: "2027-01-25T10:00:00Z" })], [], ledger)[0]).toMatchObject({ status: "add", caution: null });
    expect(scan([conf("EXP-1002", expedia, "Expedia")], [], ledger)[0]).toMatchObject({ status: "add", caution: null });
    // Asked on a card that has been deleted since: the booking coming back is asked about again.
    const gone: LedgerView = { ...ledger, unnamed: (ledger.unnamed ?? []).map((n) => ({ ...n, covered: [{ ...asked, segmentId: 987654 }] })) };
    expect(scan([conf("EXP-1002", expedia, "Expedia")], [], gone)[0]?.caution).toContain("没有写预订号");
  });
});

describe("schedule changes that are easy to miss or to get backwards", () => {
  test("a flight the airline renumbered is still the same leg", () => {
    const flight = outbound();
    const [entry] = scan([item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T12:30", endAt: "2027-03-10T17:20", bookingRef: "REF001", sourceMessageId: "m5" })], [flight, connection()]);
    expect(entry).toMatchObject({ status: "update", targetIds: [flight.id] });
    expect(entry?.changes.map((c) => `${c.label} ${c.oldValue} → ${c.newValue}`)).toEqual(["出发 / 开始 3月10日 11:35 → 3月10日 12:30", "到达 / 结束 3月10日 16:25 → 3月10日 17:20", "航班号 AC640 → AC642"]);
  });

  test("a flight cancelled and its passengers put on another: the leg lives on under the new number", () => {
    const flight = outbound();
    const cancelled = item({ type: "flight", kind: "cancellation", title: "AC 640 cancelled", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "c1", sourceDate: "2027-02-20T08:00:00Z" });
    const rebooked = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T13:30", endAt: "2027-03-10T18:20", bookingRef: "REF001", sourceMessageId: "c2", sourceDate: "2027-02-20T08:05:00Z" });
    for (const batch of [[cancelled, rebooked], [rebooked, cancelled]]) {
      const result = scan(batch, [flight, connection()]);
      expect(result.find((e) => e.item.kind === "change")).toMatchObject({ status: "update", targetIds: [flight.id] });
      expect(result.find((e) => e.item.kind === "cancellation")?.status).toBe("skip");
    }
    // Whichever of the two the airline sent first: a notice about AC 640 says nothing against AC 642.
    const later = { ...cancelled, sourceDate: "2027-02-21T08:00:00Z" };
    expect(scan([rebooked, later], [flight, connection()]).map((e) => e.status)).toEqual(["update", "skip"]);
    // Put on AC 642 and then AC 642 itself cancelled: the leg is cancelled.
    const newOneCancelled = item({ type: "flight", kind: "cancellation", title: "AC 642 cancelled", subtitle: "AC 642", startAt: "2027-03-10T13:30", bookingRef: "REF001", sourceMessageId: "c4", sourceDate: "2027-02-22T08:00:00Z" });
    const both = scan([rebooked, newOneCancelled], [flight, connection()]);
    expect(both[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    expect(both[1]).toMatchObject({ status: "cancel", targetIds: [flight.id] });
    // A notice cancelling the whole booking, followed by the rebooking: the
    // later statement stands, and nothing under the reference is cancelled.
    const whole = item({ type: "flight", kind: "cancellation", title: "Air Canada 预订已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "c3", sourceDate: "2027-02-20T08:00:00Z" });
    const mixed = scan([whole, rebooked], [flight, connection()]);
    expect(mixed[0]).toMatchObject({ status: "skip", reason: "同一预订有更新的邮件" });
    expect(mixed[1]).toMatchObject({ status: "update", targetIds: [flight.id] });
  });

  test("with the old flight already cancelled, the flight that replaces it is a new leg — not the cancelled one again", () => {
    const cancelled = stored({ ...outbound(), status: "cancelled" });
    const replacement = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 642 · Air Canada", startAt: "2027-03-10T13:30", bookingRef: "REF001", sourceMessageId: "c2" });
    expect(scan([replacement], [cancelled, connection()])[0]).toMatchObject({ status: "add", tripId: 1 });
    expect(scan([{ ...replacement, kind: "confirmation" }], [cancelled, connection()])[0]).toMatchObject({ status: "add" });
  });

  test("the same flight confirmed again after its cancellation is taken up again; an older email is not", () => {
    const cancelled = stored({ ...outbound(), status: "cancelled" });
    const ledger: LedgerView = { handled: emails("m1", "c1"), declined: [], cancellations: [{ ref: "REF001", sentAt: Date.parse("2027-02-20T08:00:00Z") }] };
    const tomorrow = item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-11T11:35", bookingRef: "REF001", sourceMessageId: "c5", sourceDate: "2027-02-20T09:00:00Z" });
    expect(scan([tomorrow], [cancelled], ledger)[0]).toMatchObject({ status: "add" });
    expect(scan([{ ...tomorrow, sourceDate: "2027-02-01T09:00:00Z" }], [cancelled], ledger)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    expect(scan([{ ...tomorrow, sourceDate: null }], [cancelled], ledger)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
    // A cancellation whose notice carried no date was sent, at the latest, when it was applied.
    const undated: LedgerView = { handled: emails("m1", "c1"), declined: [], cancellations: [{ ref: "REF001", sentAt: null, recordedAt: Date.parse("2027-02-20T12:00:00Z") }] };
    expect(scan([{ ...tomorrow, sourceDate: "2027-02-21T09:00:00Z" }], [cancelled], undated)[0]).toMatchObject({ status: "add" });
    expect(scan([{ ...tomorrow, sourceDate: "2027-02-20T09:00:00Z" }], [cancelled], undated)[0]).toMatchObject({ status: "skip", reason: "该预订已取消" });
  });

  test("a hotel's date change is recognized however the notice names the hotel", () => {
    const kyoto = stored({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-06-02T15:00", endAt: "2027-06-05T11:00", bookingRef: "PH1", tripId: 2 });
    for (const title of ["京都柏悦酒店", "酒店预订变更", "Your reservation has been modified"]) {
      const [entry] = scan([item({ type: "hotel", kind: "change", title, startAt: "2027-06-03T15:00", endAt: "2027-06-06T11:00", bookingRef: "PH1", sourceMessageId: "k2" })], [kyoto]);
      expect(entry).toMatchObject({ status: "update", targetIds: [kyoto.id] });
    }
  });

  test("a cancellation naming a flight whose carrier code has a digit takes only that leg", () => {
    const out = stored({ type: "flight", title: "上海 PVG → 成都 TFU", subtitle: "9C8515 · 春秋航空", startAt: "2027-04-01T08:00", bookingRef: "SPRING1" });
    const back = stored({ type: "flight", title: "成都 TFU → 上海 PVG", subtitle: "9C8516 · 春秋航空", startAt: "2027-04-05T18:00", bookingRef: "SPRING1" });
    const notice = item({ type: "flight", kind: "cancellation", title: "航班取消通知", subtitle: "9C8516", startAt: "2027-04-05", bookingRef: "SPRING1", sourceMessageId: "s9" });
    expect(scan([notice], [out, back])[0]).toMatchObject({ status: "cancel", targetIds: [back.id] });
  });

  test("words around a time are not read as a flight number", () => {
    const flight = outbound();
    const [entry] = scan([item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "Departs at 09:15 · 11:35 AM 20 May", startAt: "2027-03-10T09:15", bookingRef: "REF001", sourceMessageId: "m6" })], [flight]);
    expect(entry).toMatchObject({ status: "update", targetIds: [flight.id] });
  });

  test("an undated older confirmation never rolls back a schedule a dated email set", () => {
    const flight = stored({ ...outbound(), startAt: "2027-03-10T13:35", sourceDate: "2027-02-20T09:00:00Z" });
    const older = item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "agency-1" });
    expect(scan([older], [flight])[0]).toMatchObject({ status: "skip", reason: "已存在" });
    // A change notice is news even without a date.
    expect(scan([{ ...older, kind: "change", startAt: "2027-03-10T15:00" }], [flight])[0]?.status).toBe("update");
  });

  test("a leg entered by hand is recognized when its confirmation email turns up", () => {
    const typed = stored({ type: "manual", title: "魁北克城 QBEC → 蒙特利尔 MTRL", subtitle: "VIA Rail Train #62", startAt: "2027-03-13T08:06", endAt: "2027-03-13T11:26" });
    const email = item({ type: "train", title: "Québec City → Montréal", subtitle: "VIA Rail 35", startAt: "2027-03-13T08:06", endAt: "2027-03-13T11:26", bookingRef: "VIA777", sourceMessageId: "v1", fromCity: "魁北克城", toCity: "蒙特利尔" });
    expect(scan([email], [typed])[0]).toMatchObject({ status: "skip", reason: "已存在" });
  });
});

describe("what a skip means for later scans", () => {
  test("left out because of the scan's scope is not the same as dealt with", () => {
    const change = item({ type: "flight", kind: "change", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T13:35", bookingRef: "REF001", sourceMessageId: "m2" });
    expect(scan([change], [outbound()], undefined, 2)[0]).toMatchObject({ status: "skip", reason: "不在本次检索范围", unsettled: true });
    const elsewhere = item({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-10-02T15:00", endAt: "2027-10-05T11:00", sourceMessageId: "k1" });
    expect(scan([elsewhere], [outbound()], undefined, 1)[0]).toMatchObject({ status: "skip", reason: "日期与本行程不匹配", unsettled: true });
    expect(scan([item({ type: "flight", title: "芝加哥 → 蒙特利尔", subtitle: "AC 640", startAt: "2027-03-10T11:35", bookingRef: "REF001", sourceMessageId: "m1" })], [outbound()])[0]).toMatchObject({ status: "skip", reason: "已存在", unsettled: false });
  });

  test("a cancellation of a booking the app does not hold stays open: its booking may yet arrive", () => {
    const stray = item({ type: "hotel", kind: "cancellation", title: "Hotel Z cancelled", startAt: "2027-07-01", bookingRef: "Z1", sourceMessageId: "z-cancel" });
    expect(scan([stray], [outbound()])[0]).toMatchObject({ status: "skip", reason: "已取消的预订，未收录", unsettled: true });
    // One that found its booking already cancelled is dealt with.
    expect(scan([item({ type: "flight", kind: "cancellation", title: "已取消", startAt: "2027-03-10", bookingRef: "REF001", sourceMessageId: "m9" })], [stored({ ...outbound(), status: "cancelled" })])[0]).toMatchObject({ reason: "已标记为取消", unsettled: false });
  });
});

describe("missing-booking cards", () => {
  const legGap = (): StoredSegment => stored({ type: "gap", title: "魁北克城 → 蒙特利尔 · 交通待补", startAt: "2027-03-13T12:00", autoKey: "gap:move:2027-03-13:魁北克城>蒙特利尔", fromCity: "魁北克城", toCity: "蒙特利尔" });
  const stayGap = (): StoredSegment => stored({ type: "gap", title: "东京 · 住宿待补", startAt: "2027-03-13T15:00", autoKey: "gap:stay:2027-03-13:2027-03-14" });

  test("a train on the day fills the missing leg; a rental car or a dinner does not", () => {
    const gap = legGap();
    const result = scan(
      [
        item({ type: "car", title: "Hertz 租车", startAt: "2027-03-13T09:00" }),
        item({ type: "restaurant", title: "La Bûche", startAt: "2027-03-13T19:00" }),
        item({ type: "train", title: "魁北克城 → 蒙特利尔", startAt: "2027-03-13T08:06" }),
      ],
      [hotel(), gap],
    );
    expect(result.map((e) => e.status)).toEqual(["add", "add", "fill"]);
    expect(result[2]?.gapId).toBe(gap.id);
  });

  test("a leg a day off fills the gap only when both ends of the route agree", () => {
    const gap = legGap();
    const right = scan([item({ type: "bus", title: "Orléans Express", startAt: "2027-03-12T18:00", fromCity: "Québec City", toCity: "Montréal" })], [gap]);
    expect(right[0]).toMatchObject({ status: "fill", gapId: gap.id });
    const wrong = scan([item({ type: "bus", title: "Day trip", startAt: "2027-03-12T08:00", fromCity: "Québec City", toCity: "Baie-Saint-Paul" })], [gap]);
    expect(wrong[0]?.status).toBe("add");
  });

  test("a hotel covering the night fills a missing-night card; a flight does not", () => {
    const gap = stayGap();
    const result = scan(
      [
        item({ type: "flight", title: "东京 → 大阪", subtitle: "NH 15", startAt: "2027-03-13T09:00" }),
        item({ type: "hotel", title: "Hotel C", startAt: "2027-03-13T15:00", endAt: "2027-03-14T11:00" }),
      ],
      [gap],
    );
    expect(result.map((e) => e.status)).toEqual(["add", "fill"]);
  });
});

describe("what the last check found outside the model", () => {
  const klook = "Klook <noreply@klook.com>";
  const ticket = (title: string, startAt = "2027-03-11"): StoredSegment => stored({ type: "activity", title, startAt, bookingRef: "KLK-55120", provider: "Klook", sourceSender: klook, sourceMessageId: "klook" });
  const cancelOf = (title: string, over: Partial<ScanItem> = {}): ScanItem =>
    item({ type: "activity", kind: "cancellation", title, startAt: "2027-03-11", bookingRef: "KLK-55120", provider: "Klook", sourceSender: klook, sourceMessageId: "klook-cancel", sourceSubject: "Booking cancelled", ...over });

  test("a cancellation naming one item of an order cancels that item, not the order", () => {
    const cable = ticket("蒙莫朗西瀑布缆车 当日票");
    const walk = ticket("魁北克老城徒步导览");
    const dinner = stored({ type: "restaurant", title: "La Bûche 晚餐", startAt: "2027-03-12T19:00", bookingRef: "KLK-55120", provider: "Klook", sourceSender: klook, sourceMessageId: "klook" });
    const order = [cable, walk, dinner];
    expect(scan([cancelOf("蒙莫朗西瀑布缆车 当日票 预订已取消")], order)[0]).toMatchObject({ status: "cancel", targetIds: [cable.id] });
    expect(scan([cancelOf("Montmorency 蒙莫朗西瀑布缆车 cancelled")], order)[0]).toMatchObject({ status: "cancel", targetIds: [cable.id] });
    expect(scan([cancelOf("La Bûche 预订已取消", { type: "restaurant", startAt: "2027-03-12" })], order)[0]).toMatchObject({ status: "cancel", targetIds: [dinner.id] });
    // The vendor's name alone, or no name at all: the whole order.
    for (const title of ["Klook 订单已取消", "您的订单已取消", "您的订位已取消", "Your booking was cancelled"]) {
      expect(scan([cancelOf(title)], order)[0]).toMatchObject({ status: "cancel", targetIds: order.map((o) => o.id) });
    }
    // A name that fits nothing on the order: nothing is cancelled, each item asks.
    const [odd] = scan([cancelOf("Whale Watching Cruise 已取消")], order);
    expect(odd).toMatchObject({ status: "update", targetIds: [] });
    expect(odd?.moves.map((m) => [m.id, m.unsure])).toEqual(order.map((o) => [o.id, true]));
    expect(odd?.note).toContain("对不上");
  });

  test("a notice dealt with before does nothing to the confirmations read with it", () => {
    const conf = item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1", sourceMessageId: "h1", sourceDate: "2027-01-06T15:00:00Z" });
    const notice = item({ type: "hotel", kind: "cancellation", title: "Hotel NOA Quebec 预订已取消", startAt: "2027-03-10", bookingRef: "H1", sourceMessageId: "c1", sourceDate: "2027-01-20T10:00:00Z" });
    // Applied once, then overruled by the user: on record as handled, held against nothing.
    const overruled: LedgerView = { handled: [{ messageId: "c1", outcome: "imported", kind: "cancellation", overruled: true, identity: { type: "hotel", title: notice.title, startAt: notice.startAt, bookingRef: "H1", sourceMessageId: "c1" } }], declined: [], cancellations: [] };
    expect(scan([conf, notice], [], overruled).map((e) => [e.status, e.reason])).toEqual([["add", "新增到「魁北克城之行」"], ["skip", "这封取消邮件已处理过"]]);
    // Not dealt with yet: it takes the confirmation with it.
    expect(scan([conf, notice], []).map((e) => e.status)).toEqual(["skip", "skip"]);
  });

  test("the import path: a look-alike under another number is one card with the number noted; two bookings for sure are two cards", () => {
    const expedia = "Expedia <noreply@expedia.com>";
    const row = stored({ ...hotel(), bookingRef: "H-QUEBEC", provider: "Expedia", sourceSender: expedia });
    const direct = item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "83012345", provider: "Hotel NOA Quebec", sourceSender: "Hotel NOA <reservations@hotelnoa.example>", sourceMessageId: "d1" });
    const importing = (items: ScanItem[], segs: StoredSegment[]) => classifyScanItems(items, [trip, otherTrip], segs, null);
    expect(importing([direct], [row])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: row.id, twinCertain: false });
    expect(importing([{ ...direct, bookingRef: "H-QUEBEC-2", provider: "Expedia", sourceSender: expedia }], [row])[0]).toMatchObject({ status: "add", twinOfId: null });
    expect(importing([{ ...direct, bookingRef: "H-QUEBEC" }], [row])[0]).toMatchObject({ status: "skip", reason: "已存在", twinOfId: null });
    // Both in one import, nothing stored.
    const both = importing([item({ ...direct, bookingRef: "H-QUEBEC", provider: "Expedia", sourceSender: expedia, sourceMessageId: "h1" }), direct], []);
    expect(both.map((e) => [e.status, e.twinOfIndex])).toEqual([["add", null], ["skip", 0]]);
  });
});

describe("the import path (no change detection)", () => {
  test("a duplicate is skipped, a new booking joins the trip its dates fall in, a far-off one starts a new trip", () => {
    const result = classifyScanItems(
      [
        item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", endAt: "2027-03-13T12:00", bookingRef: "H1" }),
        item({ type: "activity", title: "老城徒步", startAt: "2027-03-11T10:00" }),
        item({ type: "hotel", title: "Park Hyatt Kyoto", startAt: "2027-10-02T15:00", endAt: "2027-10-05T11:00", city: "京都" }),
      ],
      [trip, otherTrip],
      [hotel()],
      null,
    );
    expect(result.map((e) => e.status)).toEqual(["skip", "add", "add"]);
    expect(result[1]).toMatchObject({ tripId: 1, createsTrip: false });
    expect(result[2]).toMatchObject({ tripId: null, createsTrip: true, reason: "将新建行程" });
  });
});

describe("naming a new trip", () => {
  test("after the cities stayed in, else where the first leg lands, else the first booking", () => {
    expect(
      buildNewTripTitle(
        [
          item({ type: "hotel", title: "Hotel NOA Quebec", startAt: "2027-03-10T16:00", address: "100 rue du Marché, Québec City, QC, Canada" }),
          item({ type: "hotel", title: "Brisson Hotel", startAt: "2027-03-13T15:00", city: "蒙特利尔" }),
        ],
        "新旅行",
      ),
    ).toBe("魁北克城 · 蒙特利尔之行");
    expect(buildNewTripTitle([item({ type: "flight", title: "芝加哥 ORD → 丹佛 DEN", startAt: "2027-03-20T08:00" })], "新旅行")).toBe("丹佛之行");
    expect(buildNewTripTitle([item({ type: "hotel", title: "Cozy Cabin · Lakeside", startAt: "2027-03-20T15:00" })], "新旅行")).toBe("Cozy Cabin 之行");
    expect(buildNewTripTitle([item({ type: "activity", title: "音乐节门票", startAt: "2027-03-20T18:00" })], "新旅行")).toBe("3月20日出发 · 音乐节门票");
  });
});

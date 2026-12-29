// Deciding what each incoming booking record means for the stored trips —
// without writing anything. Used by the mailbox scan (preview, then
// confirm), the paste / screenshot import and the incremental append.
//
// Every record ends up as one of:
//   add     a booking not stored yet (joins a trip, or starts a new one);
//   fill    a booking that lands on a "missing" card or a plan card;
//   update  a stored booking whose schedule a newer email changes;
//   cancel  a stored booking a newer email cancels;
//   skip    nothing to do (already stored, older news, out of scope, …).
//
// Pure: actions.ts loads the rows, calls classifyScanItems, shows the result
// as a preview and applies it only after the user confirms.
import { addDays, datePartOf, daysBetweenYmd, fmtDate, hasValidDatePart, isValidYmd } from "./dates";
import { legCities, stayCity } from "./derive";
import {
  bookingRelation,
  cancelTargets,
  cityInText,
  comparableReferences,
  describeChanges,
  differentThings,
  isTransportType,
  kindCompatible,
  matchBooking,
  routeOf,
  sameCity,
  sameReference,
  scheduleChanges,
  serviceChange,
  type BookingType,
  type ScheduleChange,
  type SegmentIdentity,
} from "./identity";
import { tr } from "./i18n";

export type ScanItemKind = "confirmation" | "change" | "cancellation";

export type ScanVoucher = { dataBase64: string; mimeType: string; label: string };

/** One booking as a scan or an import states it. */
export type ScanItem = {
  type: BookingType;
  kind: ScanItemKind;
  title: string;
  subtitle: string;
  startAt: string;
  endAt: string | null;
  dateLabel: string;
  startLabel: string;
  endLabel: string;
  address: string | null;
  bookingRef: string | null;
  provider: string;
  priceText: string | null;
  detailText: string;
  alertText: string | null;
  sourceMessageId: string | null;
  sourceSender: string | null;
  sourceSubject: string | null;
  sourceDate: string | null;
  city: string;
  fromCity: string;
  toCity: string;
  cancelBy: string | null;
  vouchers: ScanVoucher[];
};

export type TripLike = { id: number; title: string; startDate: string; endDate: string };

/** The stored-segment fields classification reads (a segments row has them all). */
export type StoredSegment = {
  id: number;
  tripId: number;
  type: string;
  title: string;
  subtitle: string;
  startAt: string;
  endAt: string | null;
  bookingRef: string | null;
  sourceMessageId: string | null;
  sourceDate: string | null;
  isPlan: boolean;
  status: string;
  autoKey: string | null;
  city: string;
  fromCity: string;
  toCity: string;
  provider?: string;
  sourceSender?: string | null;
};

export type ClassifiedItem = {
  item: ScanItem;
  status: "add" | "fill" | "update" | "cancel" | "skip";
  reason: string;
  tripId: number | null;
  createsTrip: boolean;
  gapId: number | null;
  planId: number | null;
  clusterKey: string;
  /** update: the stored segment changed; cancel: every stored leg cancelled. */
  targetIds: number[];
  /** update only: the facts that change (times, flight number). */
  changes: ScheduleChange[];
  // Skipped only because of what this scan was limited to, or because the
  // record could not be used as submitted — not because it was dealt with.
  // Its email must stay open to a later scan.
  unsettled: boolean;
  /** The stored booking this record turned out to be about, if any. */
  matchedId: number | null;
  // This record is a second confirmation, under another reference, of a
  // stored booking (twinOfId) or of another record of this batch
  // (twinOfIndex). Its reference is remembered as the booking's other
  // number. `twinCertain`: the two are known to be one booking (the same
  // email, or one quotes the other's number) rather than presumed to be.
  twinOfId: number | null;
  twinOfIndex: number | null;
  twinCertain: boolean;
  // A number can look like the other number of more than one booking (two
  // rooms booked on a platform, and the hotel's own number for one of them):
  // which one it belongs to cannot be told, so it is remembered for each.
  alsoTwinOf: number[];
  alsoTwinOfIndexes: number[];
  // A new booking takes over the numbers already noted for its look-alikes:
  // a platform's number noted as one card's other number may as well be this
  // one's.
  adopts: Array<{ ref: string; identity: SegmentIdentity; details: AliasDetails | null }>;
  // A cancellation that leaves stored bookings alive: they are known under
  // another number that may be a booking of its own. Each is kept — moved
  // to that number (`toRef`, with what its confirmation said), or, when the
  // number cancelled was the other one, merely noted (`toRef` null).
  // `unsure`: the notice names the booking's own number, but what it names
  // fits nothing stored under it (an order's item worded another way, or an
  // item that is not here) — kept, and asked about.
  moves: Array<{ id: number; fromRef: string; toRef: string | null; details: AliasDetails | null; unsure?: boolean }>;
  // A cancellation that names no reference: it cannot be pinned on one
  // booking — the one it fits may not be the one it is about — and cancels
  // none. What it fits is kept, and asks to be checked. `asked`: the
  // records of this batch that come in with that question on their card.
  undecided: boolean;
  asked: number[];
  // Cancellation only: the bookings the notice turned out to be about —
  // stored ones (under the number it named) and records of this batch. Kept
  // with the notice, so that an older confirmation of one of them read
  // later stays out, and nothing else does.
  covered: Tombstone[];
  /** One line for the preview explaining an entry that needs it. */
  note: string;
  /** A new booking that comes in with a warning on its card. */
  caution: string | null;
  /** Set once written: the row a new booking became. */
  writtenId?: number;
};

// What tells one booking seen twice from two bookings of the same thing.
export type BookingEvidence = {
  ref: string | null;
  messageId: string | null;
  sender: string | null;
  provider: string;
  sentAt: number | null;
};

/** What a second confirmation said about the booking, kept so the booking can move to its number. */
export type AliasDetails = {
  priceText: string | null;
  alertText: string | null;
  cancelBy: string | null;
  provider: string;
  detailText: string;
  sourceMessageId: string | null;
  sourceSender: string | null;
  sourceSubject: string | null;
  sourceDate: string | null;
};

/** What is kept of a booking a cancellation was about: enough to recognize it, and who issued it. */
export type Tombstone = SegmentIdentity & { sender?: string | null; provider?: string | null; segmentId?: number | null };

/** What an earlier scan did with one booking of one email. */
export type HandledRecord = {
  messageId: string;
  // imported: written; alias: noted as a stored booking's other number;
  // seen: there was nothing to do at the time; declined: turned down (only
  // an automatic scan is given these).
  outcome: "imported" | "alias" | "seen" | "declined";
  /** What the email said: a confirmation, a change, a cancellation. */
  kind: string;
  /** The booking the record is about. Null: the record stands for the whole email. */
  identity: SegmentIdentity | null;
  /** imported: the stored booking it was written to, where that is known. */
  segmentId?: number | null;
  /** A cancellation the user has overruled since, by restoring the booking. */
  overruled?: boolean;
};

/** A cancellation an earlier scan applied or took note of. */
export type CancellationNote = {
  ref: string | null;
  /** When the notice was sent. */
  sentAt: number | null;
  /** What the notice named, so it can be narrowed to the leg or hotel it was about. */
  identity?: SegmentIdentity | null;
  /** The bookings it turned out to be about when it was read. */
  covered?: Tombstone[];
  /** The day the notice was sent, as its date reads (see cancelTargets). */
  noticeDay?: string | null;
  /** When it was recorded: the notice was sent at some point before. */
  recordedAt?: number | null;
};

/** What earlier scans already did with emails and bookings. */
export type LedgerView = {
  // What earlier scans settled, booking by booking: one email can hold
  // several, and what was done with one says nothing about the others.
  handled: HandledRecord[];
  /** Bookings the user turned down; an automatic scan leaves them out. */
  declined: Array<{ identity: SegmentIdentity | null; messageId: string | null; evidence?: BookingEvidence | null }>;
  /** Other references stored bookings are known under (a second channel's number). */
  aliases?: Array<{ ref: string; segmentId: number; certain?: boolean; details?: AliasDetails | null; identity?: SegmentIdentity | null }>;
  /** Cancellations already applied or taken note of. */
  cancellations?: CancellationNote[];
  // Cancellation notices that named no number: they cancelled nothing, but
  // every booking they fit — also one read later — is asked about once.
  unnamed?: Array<{ identity: SegmentIdentity; sentAt: number | null; noticeDay?: string | null; subject?: string | null; covered: Tombstone[] }>;
};

export type ClassifyOpts = {
  forcedTripId?: number | null;
  createNew?: boolean;
  gapSegmentId?: number | null;
  // Per-gap re-search lock: only this gap may be filled; every other fresh
  // item is classified “skipped” so a gap-scoped search can never write elsewhere.
  lockGapId?: number | null;
  // Mailbox scans: a record about a stored booking is compared with it and
  // may update or cancel it. Off for the import / append paths, which show
  // the user their own field-by-field diff.
  detectChanges?: boolean;
  ledger?: LedgerView;
  /** Today (YYYY-MM-DD): another number for a booking that has begun is a receipt, not a booking. */
  today?: string;
};

// ---------- multi-trip grouping ----------
// Rule: a batch of new segments is first clustered by date continuity
// (a gap of more than 10 days between one cluster's last day and the next
// segment's first day starts a new cluster). A cluster joins an existing
// trip only when its date range overlaps that trip's range or directly
// adjoins it (within 3 days on either side); otherwise it becomes a new
// trip. Existing trips are never merged into each other.
type ClusterItemT = { startAt: string; endAt?: string | null; title: string; type: string };

export function clusterRange<T extends ClusterItemT>(cluster: T[]): { start: string; end: string } {
  // Only real dates take part (an invalid value such as "T12:00" would sort
  // after every real date and become the range end).
  const valid = cluster.filter((item) => isValidYmd(item.startAt.slice(0, 10)));
  let start = valid[0]?.startAt.slice(0, 10) ?? "9999-12-31";
  let end = start;
  for (const item of valid) {
    const s = item.startAt.slice(0, 10);
    const eRaw = (item.endAt ?? item.startAt).slice(0, 10);
    const e = isValidYmd(eRaw) ? eRaw : s;
    if (s < start) start = s;
    if (e > end) end = e;
  }
  return { start, end };
}

export function clusterByContinuity<T extends ClusterItemT>(items: T[]): T[][] {
  const sorted = [...items].sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0));
  const clusters: T[][] = [];
  for (const item of sorted) {
    const current = clusters[clusters.length - 1];
    if (!current) {
      clusters.push([item]);
      continue;
    }
    const range = clusterRange(current);
    const gapDays = daysBetweenYmd(range.end, item.startAt.slice(0, 10));
    if (gapDays > 10) clusters.push([item]);
    else current.push(item);
  }
  return clusters;
}

export function tripMatchesCluster(trip: TripLike, start: string, end: string): boolean {
  // Overlap, or directly adjoining within 3 days on either side.
  return start <= addDays(trip.endDate, 3) && end >= addDays(trip.startDate, -3);
}

type TitleItem = ClusterItemT & { city?: string; fromCity?: string; toCity?: string; address?: string | null };

// A new trip is named after where it goes: the cities of its stays (up to
// three), else where its first leg lands, else its first booking.
export function buildNewTripTitle<T extends TitleItem>(cluster: T[], sourceLabel: string): string {
  const sorted = [...cluster].sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0));
  const cities: string[] = [];
  for (const c of sorted.filter((x) => x.type === "hotel")) {
    const city = stayCity({ city: c.city ?? "", title: c.title, address: c.address ?? null });
    if (city && !cities.some((x) => sameCity(x, city))) cities.push(city);
  }
  if (cities.length > 0) return tr(`Trip to ${cities.slice(0, 3).join(" · ")}`, `${cities.slice(0, 3).join(" · ")}之行`);
  const firstLeg = sorted.find((c) => isTransportType(c.type));
  if (firstLeg) {
    const dest = legCities({ fromCity: firstLeg.fromCity ?? "", toCity: firstLeg.toCity ?? "", title: firstLeg.title }).to;
    if (dest) return tr(`Trip to ${dest}`, `${dest}之行`);
  }
  const hotel = sorted.find((c) => c.type === "hotel");
  if (hotel) {
    const name = hotel.title.replace(/\s*·.*$/, "").trim();
    if (name) return tr(`${name} trip`, `${name} 之行`);
  }
  const first = sorted[0];
  if (first) {
    const label = fmtDate(first.startAt.slice(0, 10));
    const short = first.title.length > 22 ? `${first.title.slice(0, 22)}…` : first.title;
    return tr(`${short} · from ${label}`, `${label}出发 · ${short}`);
  }
  return sourceLabel;
}

// ---------- classification ----------

function identityOf(item: ScanItem): SegmentIdentity {
  return {
    type: item.type,
    title: item.title,
    subtitle: item.subtitle,
    startAt: item.startAt,
    endAt: item.endAt,
    bookingRef: item.bookingRef,
    sourceMessageId: item.sourceMessageId,
    fromCity: item.fromCity,
    toCity: item.toCity,
    provider: item.provider,
  };
}

function sentAt(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const KIND_RANK: Record<ScanItemKind, number> = { confirmation: 1, change: 2, cancellation: 3 };

/** Of two records about one booking in the same batch, is `b` the newer statement? */
function isLater(a: ScanItem, aIdx: number, b: ScanItem, bIdx: number): boolean {
  const ta = sentAt(a.sourceDate);
  const tb = sentAt(b.sourceDate);
  if (ta != null && tb != null && ta !== tb) return tb > ta;
  if (KIND_RANK[a.kind] !== KIND_RANK[b.kind]) return KIND_RANK[b.kind] > KIND_RANK[a.kind];
  return bIdx > aIdx;
}

// ---------- one booking seen twice, or two bookings? ----------
//
// A booking reference identifies a booking. Two confirmations of the same
// stay or flight under different references may be one booking seen through
// two numbers (the platform's itinerary number next to the hotel's own) or
// two bookings (made again at a better rate, a second room, another
// traveller on the same flight) — and nothing in the emails tells the two
// apart reliably: not when they were sent, not whether they state a price.
//
// So the app does not bet a booking on a guess:
//   - not twins: one vendor issued two numbers of the same kind — in two
//     emails or in one. Two bookings, two cards (two rooms, two travellers,
//     a booking made again). Checked first: nothing below overrides it.
//   - certain: one email gives both numbers, and they are of different
//     kinds (an agency's trip number next to the airline's code). One
//     booking; a cancellation under either number cancels it.
//   - presumed: anything else. Shown as one card, so a stay confirmed
//     through two channels does not appear twice — but the card is taken
//     off only when every number it is known under has been cancelled, or
//     the user says so. Until then it stays, under a number not cancelled,
//     with a notice asking to be checked.
// When the emails were sent is not evidence either way, and neither is what
// a confirmation says in words about another number ("行程号 …", "替代原
// 预订 …", "同行人预订号 …"): prose cannot be read reliably enough to take a
// booking off the itinerary on the strength of it.

export type Twin = "certain" | "presumed";

const MAIL_SERVICES = new Set(["gmail", "googlemail", "outlook", "hotmail", "live", "yahoo", "icloud", "proton", "protonmail", "foxmail", "sina", "sohu"]);

/** Names a vendor goes by in a record: its mail domain and its provider label. */
function vendorKeys(e: BookingEvidence): string[] {
  const keys: string[] = [];
  const domain = (e.sender ?? "").match(/@([a-z0-9.-]+)/i)?.[1]?.toLowerCase() ?? "";
  const labels = domain.split(".").filter(Boolean);
  // "noreply@eg.expedia.com" → "expedia": drop the public suffix, keep the name before it.
  while (labels.length > 1 && (labels[labels.length - 1] ?? "").length <= 3) labels.pop();
  const name = labels[labels.length - 1] ?? "";
  if (name.length >= 4 && !MAIL_SERVICES.has(name)) keys.push(name);
  const provider = e.provider.toLowerCase().replace(/[^a-z0-9一-鿿]+/g, "");
  if (provider.length >= 3) keys.push(provider);
  return keys;
}

function sameVendor(a: BookingEvidence, b: BookingEvidence): boolean {
  const kb = vendorKeys(b);
  return vendorKeys(a).some((x) => kb.some((y) => x === y || (x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)))));
}

/** Two records of the same thing at the same time under different references: twins, and how surely? */
export function twinKind(a: BookingEvidence, b: BookingEvidence): Twin | null {
  const sameEmail = a.messageId != null && a.messageId !== "" && a.messageId === b.messageId;
  // One vendor does not number one booking twice in the same way.
  if ((sameEmail || sameVendor(a, b)) && comparableReferences(a.ref, b.ref)) return null;
  return sameEmail ? "certain" : "presumed";
}

export function evidenceOfItem(item: ScanItem): BookingEvidence {
  return {
    ref: item.bookingRef,
    messageId: item.sourceMessageId,
    sender: item.sourceSender,
    provider: item.provider,
    sentAt: sentAt(item.sourceDate),
  };
}

function evidenceOfStored(s: StoredSegment): BookingEvidence {
  const dated = sentAt(s.sourceDate);
  return {
    ref: s.bookingRef,
    messageId: s.sourceMessageId,
    sender: s.sourceSender ?? null,
    provider: s.provider ?? "",
    sentAt: dated,
  };
}

export function aliasDetailsOf(item: ScanItem): AliasDetails {
  return {
    priceText: item.priceText,
    alertText: item.alertText,
    cancelBy: item.cancelBy,
    provider: item.provider,
    detailText: item.detailText,
    sourceMessageId: item.sourceMessageId,
    sourceSender: item.sourceSender,
    sourceSubject: item.sourceSubject,
    sourceDate: item.sourceDate,
  };
}

// Did an earlier scan already deal with this very statement — this email,
// about this booking?
function handledBefore(item: ScanItem, ledger: LedgerView | undefined): boolean {
  const id = item.sourceMessageId?.trim() ?? "";
  if (id === "" || !ledger) return false;
  const identity = identityOf(item);
  const cancels = item.kind === "cancellation";
  return ledger.handled.some((h) => {
    if (h.messageId !== id) return false;
    if (h.identity == null) return true;
    if ((h.kind === "cancellation") !== cancels) return false;
    // A notice read again may date or word what it cancels differently: the
    // reference is what it is about.
    if (cancels) return sameReference(h.identity.bookingRef, item.bookingRef) || !h.identity.bookingRef?.trim() || !item.bookingRef?.trim();
    const relation = bookingRelation(h.identity, identity);
    return relation === "ref" || relation === "plain";
  });
}

/** A cancellation notice the user has overruled since. */
function overruledBefore(item: ScanItem, ledger: LedgerView | undefined): boolean {
  const id = item.sourceMessageId?.trim() ?? "";
  return id !== "" && (ledger?.handled ?? []).some((h) => h.messageId === id && h.kind === "cancellation" && h.overruled === true && handledBefore(item, { ...ledger, handled: [h], declined: [] } as LedgerView));
}

/** The email the stored booking came from, or one an earlier scan dealt with for this booking. */
function alreadyHandled(item: ScanItem, target: StoredSegment, ledger: LedgerView | undefined): boolean {
  const id = item.sourceMessageId?.trim() ?? "";
  return id !== "" && (id === (target.sourceMessageId ?? "") || handledBefore(item, ledger));
}

// An email already handled, or older than what the stored booking rests on.
// A plain confirmation that carries no date cannot be told to be newer than
// a dated statement, so it never overrides one.
function isOldNews(item: ScanItem, target: StoredSegment, ledger: LedgerView | undefined): boolean {
  if (alreadyHandled(item, target, ledger)) return true;
  const ti = sentAt(item.sourceDate);
  const ts = sentAt(target.sourceDate);
  if (ti != null && ts != null) return ti < ts;
  return ti == null && ts != null && item.kind === "confirmation";
}

/** What is kept of a booking a notice was about: enough to recognize it again. */
function tombstone(b: SegmentIdentity, sender: string | null, provider: string | null, segmentId: number | null): Tombstone {
  return {
    sender,
    provider,
    segmentId,
    type: b.type,
    title: b.title,
    subtitle: b.subtitle ?? "",
    startAt: b.startAt,
    endAt: b.endAt ?? null,
    bookingRef: b.bookingRef,
    sourceMessageId: b.sourceMessageId,
    fromCity: b.fromCity ?? "",
    toCity: b.toCity ?? "",
  };
}

// Does a cancellation taken note of earlier cover this booking? It does when
// the booking is one of those the notice was found to be about when it was
// read, or when the notice plainly names it (the reference alone names
// everything under it; a flight number, a hotel or a route names just that).
// For a stored booking (`segmentId`) what the notice was found to be about
// among the stored bookings is exact: two cards can share a number, and a
// notice that reached one of them says nothing about the other.
export function noteCovers(c: CancellationNote, identity: SegmentIdentity, segmentId?: number | null): boolean {
  const covered = c.covered ?? [];
  const exact = segmentId != null && covered.some((t) => t.segmentId != null);
  for (const t of covered) {
    if (exact && t.segmentId != null) {
      if (t.segmentId === segmentId && sameReference(t.bookingRef, identity.bookingRef)) return true;
      continue;
    }
    const relation = bookingRelation(t, identity);
    if (relation === "ref" || relation === "plain") return true;
  }
  if (exact) return false;
  if (!c.identity) return sameReference(c.ref, identity.bookingRef);
  return cancelTargets([identity], c.identity, { noticeDay: c.noticeDay ?? null, exact: true }).length > 0;
}

// Two records from one email that give different times or plainly different
// things: two bookings of that email (two legs, two rooms in two hotels, two
// tickets), whatever reference they share.
function apartInOneEmail(a: SegmentIdentity, b: SegmentIdentity): boolean {
  const sameEmail = a.sourceMessageId != null && a.sourceMessageId !== "" && a.sourceMessageId === b.sourceMessageId;
  return sameEmail && (a.startAt !== b.startAt || differentThings(a, b));
}

function gapKind(gap: StoredSegment): "stay" | "leg" {
  return (gap.autoKey ?? "").startsWith("gap:stay:") ? "stay" : "leg";
}

// Classify staged/fresh items against the current rows without writing
// anything. Trip resolution for new bookings mirrors the writers: forced
// trip > create-new > scoped trip (must match by date) > date-matching
// existing trip > new trip.
export function classifyScanItems(
  items: ScanItem[],
  trips: TripLike[],
  existingSegs: StoredSegment[],
  scopeTripId: number | null,
  opts: ClassifyOpts = {},
): ClassifiedItem[] {
  const entries: ClassifiedItem[] = items.map((item) => ({
    item,
    status: "add",
    reason: "",
    tripId: null,
    createsTrip: false,
    gapId: null,
    planId: null,
    clusterKey: "",
    targetIds: [],
    changes: [],
    unsettled: false,
    matchedId: null,
    twinOfId: null,
    twinOfIndex: null,
    twinCertain: false,
    alsoTwinOf: [],
    alsoTwinOfIndexes: [],
    adopts: [],
    moves: [],
    undecided: false,
    asked: [],
    covered: [],
    note: "",
    caution: null,
  }));
  const skip = (entry: ClassifiedItem, reason: string, unsettled = false): void => {
    entry.status = "skip";
    entry.reason = reason;
    entry.gapId = null;
    entry.planId = null;
    entry.targetIds = [];
    entry.changes = [];
    entry.moves = [];
    entry.undecided = false;
    entry.unsettled = unsettled;
  };
  /** Left out because of what this scan covers: a later, wider scan may still use it. */
  const outOfScope = (entry: ClassifiedItem, reason = tr("Outside this scan's range", "不在本次检索范围")): void => skip(entry, reason, true);
  // Stored bookings, live ones first so a live row is preferred over a
  // cancelled copy of the same booking.
  const formal = existingSegs
    .filter((s) => s.type !== "gap" && !s.isPlan)
    .sort((a, b) => Number(a.status === "cancelled") - Number(b.status === "cancelled"));
  const lockGap = opts.lockGapId != null ? existingSegs.find((s) => s.id === opts.lockGapId && s.type === "gap") : undefined;
  // A per-gap lock whose gap no longer exists (filled meanwhile) writes
  // nothing — it must never silently widen into an ordinary import.
  const lockGapMissing = opts.lockGapId != null && !lockGap;
  const detect = opts.detectChanges === true;
  const evidence = items.map(evidenceOfItem);
  const evidenceAt = (idx: number): BookingEvidence => evidence[idx] as BookingEvidence;
  /** The day a notice was sent, to tell a date of travel from a filled-in sending date. */
  const noticeDay = (item: ScanItem): string | null => {
    const sent = sentAt(item.sourceDate);
    return sent != null && item.sourceDate ? item.sourceDate.slice(0, 10) : null;
  };
  const settled = new Set<number>();
  const settle = (idx: number, reason: string): void => {
    skip(entries[idx] as ClassifiedItem, reason);
    settled.add(idx);
  };
  /** Batch records each cancellation took with it, by the cancellation's index. */
  const tookWith = new Map<number, number[]>();

  // 1) Several emails about one booking can arrive in the same batch (the
  //    confirmation, then a schedule change, then perhaps a cancellation).
  //    Only the newest statement counts.
  if (detect) {
    type Indexed = SegmentIdentity & { idx: number; item: ScanItem };
    const valid: Indexed[] = items.map((item, idx) => ({ ...identityOf(item), idx, item })).filter((x) => hasValidDatePart(x.item.startAt));
    /** The same thing under two references in this batch: twins, and how surely? */
    const twinsInBatch = (x: Indexed, y: Indexed): Twin | null => (bookingRelation(x, y) === "alias" ? twinKind(evidenceAt(x.idx), evidenceAt(y.idx)) : null);
    // A cancellation overrides every record of the booking it covers —
    // unless one of them was sent after it (booked again): then the
    // cancellation is the old news.
    for (const c of valid.filter((x) => x.item.kind === "cancellation")) {
      // A notice the user has overruled (the booking it cancelled was put
      // back) does nothing more: not to the confirmations read with it either.
      if (overruledBefore(c.item, opts.ledger)) continue;
      const open = valid.filter((x) => x.item.kind !== "cancellation" && !settled.has(x.idx));
      let covered = cancelTargets(open, c, { noticeDay: noticeDay(c.item) });
      const cancelSent = sentAt(c.item.sourceDate);
      /** Made before the notice was sent, as far as the dates say. */
      const precedes = (made: number | null): boolean => !(cancelSent != null && made != null && made > cancelSent);
      const from = c.item.sourceSubject ? tr(` “${c.item.sourceSubject}”`, `「${c.item.sourceSubject}」`) : "";
      const whatOf = (x: Indexed): string => (x.item.type === "hotel" ? tr("stay", "住宿") : tr("item", "行程"));
      // A notice that names no reference fits every booking of that thing
      // made before it was sent — and may be about one not read yet. It
      // takes none: each says so on its card, and the user decides.
      if (!c.item.bookingRef?.trim()) {
        covered = covered.filter((x) => precedes(sentAt(x.item.sourceDate)));
        for (const x of covered) {
          (entries[x.idx] as ClassifiedItem).caution = tr(`A cancellation email${from} arrived without a booking number, so it is not certain that it is about this one; it has been kept. If it is canceled, choose “This one is canceled too”.`, `收到一封取消邮件${from}，但邮件没有写预订号，无法确认取消的就是这一段；这一段仍保留。如果这一段已取消，请点「这一段也已取消」。`);
        }
        // With nothing stored that it fits, it has done all it can.
        const storedAlike = cancelTargets(formal.filter((s) => s.status !== "cancelled"), c, { noticeDay: noticeDay(c.item) }).filter((s) => precedes(sentAt(s.sourceDate)));
        if (covered.length > 0 && storedAlike.length === 0) {
          settle(c.idx, tr("The cancellation email has no booking number, so it is not certain which booking it is about", "取消邮件没有写预订号，无法确认取消的是哪一段预订"));
          (entries[c.idx] as ClassifiedItem).undecided = true;
        }
        (entries[c.idx] as ClassifiedItem).asked = covered.map((x) => x.idx);
        continue;
      }
      // A second confirmation known to be the same booking goes with it.
      for (let grew = true; grew; ) {
        grew = false;
        for (const x of open) {
          if (covered.includes(x) || !covered.some((y) => twinsInBatch(y, x) === "certain")) continue;
          covered.push(x);
          grew = true;
        }
      }
      if (covered.some((x) => isLater(c.item, c.idx, x.item, x.idx) && sentAt(x.item.sourceDate) != null && cancelSent != null)) {
        settle(c.idx, tr("A newer email covers the same booking", "同一预订有更新的邮件"));
        continue;
      }
      // One only presumed to be the same booking may as well be the booking
      // made again — whenever it was sent. It stays, and says what to check.
      for (const x of open) {
        if (covered.includes(x) || !covered.some((y) => twinsInBatch(y, x) === "presumed")) continue;
        (entries[x.idx] as ClassifiedItem).caution =
          tr(`Another booking number for the same ${whatOf(x)}, ${(c.item.bookingRef ?? "").trim()}, was canceled (email${from}); this one is kept under booking number ${(x.item.bookingRef ?? "").trim()}. If the whole booking is canceled, choose “This one is canceled too”.`, `同一${whatOf(x)}的另一个预订号 ${(c.item.bookingRef ?? "").trim()} 已取消（据邮件${from}）；这一段按预订号 ${(x.item.bookingRef ?? "").trim()} 保留。如果整段预订都已取消，请点「这一段也已取消」。`);
      }
      for (const x of covered) settle(x.idx, tr("This booking is canceled", "该预订已取消"));
      tookWith.set(c.idx, covered.map((x) => x.idx));
    }
    // Among the remaining records, the newest statement of each booking wins:
    // records under one reference, or — one of them carrying none — of the
    // same thing at the same time, or known to be one booking under two
    // numbers. Two records one email gives for different times or different
    // things are two bookings of it, never one stated twice. (Look-alikes
    // merely presumed to be one booking are not merged here: whether each
    // comes in at all is settled first, further down.)
    const leaders: Indexed[] = [];
    for (const x of valid) {
      if (settled.has(x.idx) || x.item.kind === "cancellation") continue;
      let certain = false;
      const pos = leaders.findIndex((l) => {
        if (apartInOneEmail(l, x)) return false;
        const relation = bookingRelation(l, x);
        if (relation === "ref" || relation === "plain") return true;
        certain = relation === "alias" && twinKind(evidenceAt(l.idx), evidenceAt(x.idx)) === "certain";
        return certain;
      });
      if (pos < 0) {
        leaders.push(x);
        continue;
      }
      const rival = leaders[pos] as Indexed;
      const [winner, loser] = isLater(rival.item, rival.idx, x.item, x.idx) ? [x, rival] : [rival, x];
      settle(loser.idx, tr("A newer email covers the same booking", "同一预订有更新的邮件"));
      leaders[pos] = winner;
      // Whatever was a second confirmation of the loser is now one of the winner.
      for (const e of entries) if (e.twinOfIndex === loser.idx) e.twinOfIndex = winner.idx;
      if (certain) {
        const lost = entries[loser.idx] as ClassifiedItem;
        lost.twinOfIndex = winner.idx;
        lost.twinCertain = true;
        const won = entries[winner.idx] as ClassifiedItem;
        if (lost.caution && !won.caution) won.caution = lost.caution;
      }
    }
  }

  const aliases = opts.ledger?.aliases ?? [];
  const notes = opts.ledger?.cancellations ?? [];
  /** Stored bookings known under `ref` as their other number (none when a booking of that kind carries it as its own). */
  const knownAs = (ref: string | null, type: string): StoredSegment[] => {
    if (!ref || formal.some((s) => kindCompatible(s.type, type) && sameReference(s.bookingRef, ref))) return [];
    const ids = new Set(aliases.filter((a) => sameReference(a.ref, ref)).map((a) => a.segmentId));
    return formal.filter((s) => ids.has(s.id) && kindCompatible(s.type, type));
  };
  /** The one reference those bookings are stored under, when they share one. */
  const sharedReference = (rows: StoredSegment[]): string | null => {
    const first = rows[0]?.bookingRef ?? null;
    return first != null && first.trim() !== "" && rows.every((r) => sameReference(r.bookingRef, first)) ? first : null;
  };
  /** When a noted cancellation was sent — or, undated, recorded: it was sent at some point before. */
  const notedAt = (c: CancellationNote): number | null => c.sentAt ?? c.recordedAt ?? null;
  /** The stored booking as it reads under another of its numbers. */
  const under = (row: StoredSegment, ref: string | null): SegmentIdentity => ({ ...row, bookingRef: ref });
  /** When the cancellation of a stored booking was sent, if a scan recorded it. */
  const cancelledAt = (target: StoredSegment): number | null => {
    const numbers = aliases.filter((a) => a.segmentId === target.id).map((a) => a.ref);
    const times = notes.filter((c) => noteCovers(c, target, target.id) || numbers.some((n) => sameReference(n, c.ref) && noteCovers(c, under(target, n), target.id))).map(notedAt);
    return times.reduce<number | null>((latest, t) => (t != null && (latest == null || t > latest) ? t : latest), null);
  };
  // A cancellation an earlier scan took note of covers this record, and the
  // record is no newer than it: old news about something cancelled. (News
  // sent after the cancellation is the booking made again.)
  const cancelledBefore = (item: ScanItem, identity: SegmentIdentity): boolean => {
    const sent = sentAt(item.sourceDate);
    return notes.some((c) => {
      const at = notedAt(c);
      if (sent != null && at != null && sent > at) return false;
      return noteCovers(c, identity);
    });
  };
  /** Was this booking cancelled under its number `ref`, with nothing confirmed under it since `since`? */
  const numberCancelled = (row: StoredSegment, ref: string, since: number | null): boolean =>
    notes.some((c) => {
      const at = notedAt(c);
      return sameReference(c.ref, ref) && noteCovers(c, under(row, ref), row.id) && !(since != null && at != null && since > at);
    });
  /** An earlier scan wrote this booking from this email, and the row it wrote is still there. */
  const writtenBefore = (item: ScanItem, identity: SegmentIdentity): boolean => {
    const id = item.sourceMessageId?.trim() ?? "";
    if (id === "") return false;
    return (opts.ledger?.handled ?? []).some((h) => {
      if (h.messageId !== id) return false;
      if (h.identity == null) return true;
      if (h.outcome !== "imported" || h.kind === "cancellation") return false;
      if (h.segmentId != null && !existingSegs.some((s) => s.id === h.segmentId)) return false;
      const relation = bookingRelation(h.identity, identity);
      return relation === "ref" || relation === "plain";
    });
  };
  const began = (row: StoredSegment): boolean => opts.today != null && row.startAt.slice(0, 10) <= opts.today;
  // Is the same thing under another reference this stored booking?
  const twinOfStored = (row: StoredSegment, idx: number): Twin | null => {
    const kind = twinKind(evidenceOfStored(row), evidenceAt(idx));
    // A cancelled booking takes with it only what is known to be the same
    // booking. A look-alike merely presumed to be is as likely the booking
    // made again — on the same day, through another channel — and comes in
    // as a booking of its own.
    if (row.status === "cancelled") return kind === "certain" ? kind : null;
    // A booking that has begun takes any other number as its own: a folio,
    // a receipt and a welcome note all carry one.
    return kind ?? (began(row) ? "presumed" : null);
  };

  const planned: SegmentIdentity[] = [];
  const freshIdxs: number[] = [];
  /** Per cancellation: the stored bookings it reached through their other number, not their own. */
  const byOtherNumber = new Map<ClassifiedItem, Set<number>>();
  /** Cancellations that name a booking's number but nothing stored under it. */
  const unsureNotices = new Set<ClassifiedItem>();
  /** The numbers this batch's notices cancel, with what each notice names. */
  const cancelledNow: Array<{ ref: string; identity: SegmentIdentity; day: string | null; subject: string | null }> = [];
  items.forEach((item, idx) => {
    const entry = entries[idx];
    if (!entry || settled.has(idx)) return;
    if (!hasValidDatePart(item.startAt)) return skip(entry, tr("No valid date, not saved", "缺少有效日期，未写入"), true);
    if (lockGapMissing) return outOfScope(entry, tr("The missing item no longer exists (it may have been filled already)", "目标缺口已不存在（可能已经补充过）"));
    const identity = identityOf(item);

    if (detect) {
      if (item.kind === "cancellation") {
        const day = noticeDay(item);
        const named = (item.bookingRef ?? "").trim();
        // Bookings stored under the number it names…
        let covered = cancelTargets(formal, identity, { noticeDay: day });
        // …and bookings that number is noted for as their other number —
        // narrowed to what the notice names, exactly as under a booking's
        // own reference. (One number can be one card's own and another
        // card's other number.)
        const viaOther = new Set<number>();
        if (named !== "") {
          const ids = new Set(aliases.filter((a) => sameReference(a.ref, named)).map((a) => a.segmentId));
          const rows = formal.filter((s) => ids.has(s.id) && kindCompatible(s.type, item.type) && !sameReference(s.bookingRef, named) && !covered.includes(s));
          const reached = cancelTargets(rows.map((r) => ({ ...r, bookingRef: named })), identity, { noticeDay: day });
          for (const r of rows) {
            if (!reached.some((n) => n.id === r.id)) continue;
            covered.push(r);
            viaOther.add(r.id);
          }
        }
        for (const j of tookWith.get(idx) ?? []) {
          const other = items[j] as ScanItem;
          // It cancelled a record of this batch that is itself about a
          // stored booking (renumbered, then cancelled)…
          const hit = matchBooking(formal, identityOf(other), { change: other.kind === "change", acceptAlias: () => false });
          if (hit && hit.via === "ref" && !covered.includes(hit.row)) covered.push(hit.row);
          // …or one that is, under this number, a second confirmation of a
          // stored booking: that booking is reached through its other
          // number, as if the number had been noted before.
          for (const row of formal) {
            if (row.status === "cancelled" || covered.includes(row)) continue;
            if (bookingRelation(row, identityOf(other)) !== "alias" || twinOfStored(row, j) == null) continue;
            covered.push(row);
            viaOther.add(row.id);
            // That record's number is the stored booking's other number, as
            // it would be had it been read on its own.
            const record = entries[j] as ClassifiedItem;
            if (record.twinOfId == null) record.twinOfId = row.id;
            else if (record.twinOfId !== row.id && !record.alsoTwinOf.includes(row.id)) record.alsoTwinOf.push(row.id);
          }
        }
        if (handledBefore(item, opts.ledger)) return skip(entry, tr("This cancellation email was already handled", "这封取消邮件已处理过"));
        // A ticket, a table, a rental named in a way that fits nothing on
        // the order: which item it means cannot be told (another wording, or
        // an item that is not here). What is on the order is kept, and asked
        // about.
        let unsure = false;
        if (covered.length === 0 && named !== "" && item.type !== "hotel" && !isTransportType(item.type)) {
          const order = cancelTargets(formal, { ...identity, title: "" }, { noticeDay: day }).filter((s) => s.status !== "cancelled");
          if (order.length > 0) {
            covered = order;
            unsure = true;
          }
        }
        // What the notice turned out to be about: kept with it for later.
        entry.covered = [
          ...covered.map((r) => {
            if (!viaOther.has(r.id)) return tombstone(r, r.sourceSender ?? null, r.provider ?? null, r.id);
            const alias = aliases.find((a) => a.segmentId === r.id && sameReference(a.ref, named));
            return tombstone(under(r, named), alias?.details?.sourceSender ?? null, alias?.details?.provider ?? null, r.id);
          }),
          ...(tookWith.get(idx) ?? []).map((j) => tombstone(identityOf(items[j] as ScanItem), (items[j] as ScanItem).sourceSender, (items[j] as ScanItem).provider, null)),
        ];
        // Another notice for the same booking under the same number was
        // taken note of before (the card it reached was kept, or moved to
        // its other number): this one says nothing new.
        let noted = named !== "" && notes.some((c) => sameReference(c.ref, named) && cancelTargets(c.covered ?? [], identity, { noticeDay: day, exact: true }).length > 0);
        const reachedBefore = covered.length;
        covered = covered.filter((r) => {
          if (!viaOther.has(r.id)) return true;
          const alias = aliases.find((a) => a.segmentId === r.id && sameReference(a.ref, named));
          return alias == null || !numberCancelled(r, alias.ref, sentAt(alias.details?.sourceDate));
        });
        noted = noted || covered.length < reachedBefore;
        const live = covered.filter((s) => s.status !== "cancelled");
        // A cancellation of something not stored stays open: its booking may
        // yet arrive (a wider scan, an entry turned down for now), and must
        // then meet its cancellation. One that cancelled a record of this
        // very batch has done its work.
        if (named !== "" && !unsure && (covered.length > 0 || noted || (tookWith.get(idx) ?? []).length > 0)) cancelledNow.push({ ref: named, identity, day, subject: item.sourceSubject });
        if (live.length === 0) {
          const took = (tookWith.get(idx) ?? []).length > 0;
          const known = covered.length > 0 || noted;
          return skip(entry, known ? tr("Already marked as canceled", "已标记为取消") : tr("Canceled booking, not recorded", "已取消的预订，未收录"), !known && !took);
        }
        // A notice older than the booking it would cancel is about an
        // earlier booking under that reference, cancelled before this one
        // was made.
        const sent = sentAt(item.sourceDate);
        const targets = live.filter((s) => {
          const made = sentAt(s.sourceDate);
          return !(sent != null && made != null && sent < made);
        });
        // (One that names no number may yet meet the booking it was about:
        // it stays open.)
        if (targets.length === 0) return skip(entry, tr("This cancellation is older than the current booking", "这封取消邮件早于现有预订"), named === "");
        if (lockGap || opts.forcedTripId != null || opts.createNew) return outOfScope(entry);
        if (scopeTripId != null && targets.some((s) => s.tripId !== scopeTripId)) return outOfScope(entry);
        // What it does to each booking it reached is settled below, once
        // every notice of this batch is known.
        entry.status = "cancel";
        entry.targetIds = targets.map((s) => s.id);
        entry.tripId = targets[0]?.tripId ?? null;
        entry.reason = tr(`Booking canceled: ${targets.map((s) => s.title).join(", ")}`, `预订已取消：${targets.map((s) => s.title).join("、")}`);
        entry.undecided = named === "" || unsure;
        if (unsure) unsureNotices.add(entry);
        byOtherNumber.set(entry, viaOther);
        return;
      }
      // A record under a booking's other number is about that booking.
      const own = sharedReference(knownAs(item.bookingRef, item.type).filter((s) => s.status !== "cancelled"));
      const lookup = own != null ? { ...identity, bookingRef: own } : identity;
      const twinKinds = new Map<number, Twin>();
      const match = matchBooking(formal, lookup, {
        change: item.kind === "change",
        acceptAlias: (row) => {
          const kind = twinOfStored(row, idx);
          if (kind) twinKinds.set(row.id, kind);
          return kind != null;
        },
      });
      // Not a stored booking's own record — and about something whose
      // cancellation was already taken note of: old news. It is not added,
      // and its number is not noted as a live booking's other number.
      if ((match == null || match.via === "alias" || own != null) && cancelledBefore(item, identity)) return skip(entry, tr("This booking is canceled", "该预订已取消"));
      // A cancelled booking taken up again: news sent after its cancellation
      // is a new booking, handled below like any other.
      const revived =
        match != null &&
        match.via !== "alias" &&
        match.row.status === "cancelled" &&
        !alreadyHandled(item, match.row, opts.ledger) &&
        (() => {
          const cancelled = cancelledAt(match.row);
          const sent = sentAt(item.sourceDate);
          return cancelled != null && sent != null && sent > cancelled;
        })();
      if (!match && !entry.caution) {
        // The same stay or flight as a cancelled booking, under another
        // number — unless the two are two bookings for sure: it comes in,
        // and says on its card what to check.
        const row = formal.find((s) => s.status === "cancelled" && bookingRelation(s, identity) === "alias" && twinKind(evidenceOfStored(s), evidenceAt(idx)) != null);
        const noted = row
          ? null
          : notes
              .flatMap((c) => c.covered ?? [])
              .find((t) => bookingRelation(t, identity) === "alias" && twinKind({ ref: t.bookingRef, messageId: t.sourceMessageId, sender: t.sender ?? null, provider: t.provider ?? "", sentAt: null }, evidenceAt(idx)) != null);
        const other = (row?.bookingRef ?? noted?.bookingRef ?? "").trim();
        if (other !== "") {
          entry.caution = tr(`Another booking number for the same ${item.type === "hotel" ? "stay" : "item"}, ${other}, was canceled; this one is added under booking number ${(item.bookingRef ?? "").trim()}. If the whole booking is canceled, choose “This one is canceled too”.`, `同一${item.type === "hotel" ? "住宿" : "行程"}的另一个预订号 ${other} 已取消；这一段按预订号 ${(item.bookingRef ?? "").trim()} 加入。如果整段预订都已取消，请点「这一段也已取消」。`);
        }
      }
      if (!match && !entry.caution) {
        // A cancellation that named no number, read earlier, fits this
        // booking too — made before the notice, and not asked about yet.
        const sent = sentAt(item.sourceDate);
        const notice = (opts.ledger?.unnamed ?? []).find(
          (n) =>
            !(sent != null && n.sentAt != null && sent > n.sentAt) &&
            cancelTargets([identity], n.identity, { noticeDay: n.noticeDay ?? null }).length > 0 &&
            // (Asked on a card that is gone since is not asked.)
            !n.covered.some((t) => {
              if (t.segmentId != null && !existingSegs.some((s) => s.id === t.segmentId)) return false;
              const relation = bookingRelation(t, identity);
              return relation === "ref" || relation === "plain";
            }),
        );
        if (notice) {
          entry.caution = tr(`A cancellation email${notice.subject ? ` “${notice.subject}”` : ""} arrived without a booking number, so it is not certain whether it is about this one; it is added under booking number ${(item.bookingRef ?? "").trim()}. If it is canceled, choose “This one is canceled too”.`, `收到过一封取消邮件${notice.subject ? `「${notice.subject}」` : ""}，邮件没有写预订号，无法确认取消的是不是这一段；这一段按预订号 ${(item.bookingRef ?? "").trim()} 加入。如果这一段已取消，请点「这一段也已取消」。`);
        }
      }
      if (match && !revived) {
        const target = match.row;
        // Nothing is noted against a cancelled booking: not this record as
        // its other number, not another record of this batch as its twin.
        if (target.status === "cancelled") return skip(entry, tr("This booking is canceled", "该预订已取消"));
        entry.matchedId = target.id;
        if (match.via === "alias" || own != null) {
          entry.twinOfId = target.id;
          entry.twinCertain = own != null ? (aliases.find((a) => a.segmentId === target.id && sameReference(a.ref, item.bookingRef))?.certain ?? false) : twinKinds.get(target.id) === "certain";
          entry.alsoTwinOf = formal.filter((s) => s.id !== target.id && s.status !== "cancelled" && bookingRelation(s, identity) === "alias" && twinOfStored(s, idx) != null).map((s) => s.id);
        }
        const changes = [...scheduleChanges(target, item), ...serviceChange(target, identity)];
        if (changes.length === 0 || isOldNews(item, target, opts.ledger)) return skip(entry, tr("Already recorded", "已存在"));
        if (lockGap || (scopeTripId != null && target.tripId !== scopeTripId)) return outOfScope(entry);
        entry.status = "update";
        entry.targetIds = [target.id];
        entry.tripId = target.tripId;
        entry.changes = changes;
        entry.reason = tr(`Changes to the same booking: ${describeChanges(changes)}`, `同一预订有变更：${describeChanges(changes)}`);
        return;
      }
    } else {
      // The import paths: the same booking is skipped. A look-alike under
      // another reference is one card too — unless the two are two bookings
      // for sure — and its number is noted as that card's other number (the
      // caller records it), so that cancelling one of the two numbers later
      // does not take the card off.
      const live = formal.filter((s) => s.status !== "cancelled");
      const same = live.find((s) => {
        const relation = bookingRelation(s, identity);
        return relation === "ref" || relation === "plain";
      });
      if (same) return skip(entry, tr("Already recorded", "已存在"));
      const alike = live.filter((s) => bookingRelation(s, identity) === "alias" && twinKind(evidenceOfStored(s), evidenceAt(idx)) != null);
      const first = alike[0];
      if (first) {
        entry.matchedId = first.id;
        entry.twinOfId = first.id;
        entry.twinCertain = twinKind(evidenceOfStored(first), evidenceAt(idx)) === "certain";
        entry.alsoTwinOf = alike.slice(1).map((s) => s.id);
        return skip(entry, tr("Already recorded", "已存在"));
      }
    }

    // A second copy of the same booking later in this batch is written once.
    // (With change detection on, the pass above has already merged what is
    // one booking; two look-alikes left standing are two bookings.)
    const again = planned.some((p) => {
      if (apartInOneEmail(p, identity)) return false;
      const relation = bookingRelation(p, identity);
      return relation === "ref" || relation === "plain";
    });
    if (again) return skip(entry, tr("Already recorded", "已存在"));
    if (!detect) {
      // Two look-alikes in one import: one card, the other's number noted.
      const pos = planned.findIndex((p, k) => bookingRelation(p, identity) === "alias" && twinKind(evidenceAt(freshIdxs[k] as number), evidenceAt(idx)) != null);
      if (pos >= 0) {
        entry.twinOfIndex = freshIdxs[pos] as number;
        return skip(entry, tr("Already recorded", "已存在"));
      }
    }

    // Turned down before: matched by the booking itself (it may come back
    // through another email); by the email only when no booking was recorded.
    // The same thing under another reference is what was turned down only
    // when the two are known to be one booking: a look-alike may be the
    // booking made again, and is offered.
    const declined = opts.ledger?.declined.some((d) => {
      if (d.identity == null) return d.messageId != null && d.messageId !== "" && d.messageId === item.sourceMessageId;
      const relation = bookingRelation(d.identity, identity);
      if (relation === "ref" || relation === "plain") return true;
      return relation === "alias" && d.evidence != null && twinKind(d.evidence, evidenceAt(idx)) === "certain";
    });
    if (declined) return skip(entry, tr("You chose not to add this before", "之前选择不加入"));
    // This very booking was written from this very email before, and what
    // it was written to is still stored — edited by hand since, so that it
    // no longer matches. It is not written a second time. What else that
    // email holds is not affected (another leg of it, turned down or deleted
    // before, can still be brought back), and neither is a booking whose
    // card is gone.
    if (detect && writtenBefore(item, identity)) return skip(entry, tr("This email was already handled", "这封邮件已处理过"));
    freshIdxs.push(idx);
    planned.push(identity);
  });

  // 2b) Look-alikes among the bookings that do come in: the same stay or
  //     flight under two numbers, presumed to be one booking. One card, the
  //     later email's; the other number is remembered as that card's. This
  //     is settled only now, among records that are new — a look-alike of
  //     something cancelled or turned down must not be swallowed with it.
  if (detect) {
    const looksLike = (i: number, j: number): boolean => {
      const a = identityOf(items[i] as ScanItem);
      const b = identityOf(items[j] as ScanItem);
      return !apartInOneEmail(a, b) && bookingRelation(a, b) === "alias" && twinKind(evidenceAt(i), evidenceAt(j)) === "presumed";
    };
    const kept: number[] = [];
    for (const idx of freshIdxs) {
      const alike = kept.filter((k) => looksLike(k, idx));
      if (alike.length === 0) {
        kept.push(idx);
        continue;
      }
      const lost = (loser: number, winner: number, more: number[]): void => {
        const entry = entries[loser] as ClassifiedItem;
        const won = entries[winner] as ClassifiedItem;
        skip(entry, tr("A newer email covers the same booking", "同一预订有更新的邮件"));
        for (const e of entries) {
          if (e.twinOfIndex === loser) e.twinOfIndex = winner;
          e.alsoTwinOfIndexes = e.alsoTwinOfIndexes.map((x) => (x === loser ? winner : x));
        }
        entry.twinOfIndex = winner;
        entry.twinCertain = false;
        entry.alsoTwinOfIndexes = more;
        if (entry.caution && !won.caution) won.caution = entry.caution;
      };
      if (alike.length > 1) {
        // It looks like two bookings that are not each other's look-alike
        // (two rooms on one platform): it cannot join them into one card,
        // and which one it belongs to cannot be told. A number of each.
        lost(idx, alike[0] as number, alike.slice(1));
        continue;
      }
      const rival = alike[0] as number;
      const [winner, loser] = isLater(items[rival] as ScanItem, rival, items[idx] as ScanItem, idx) ? [idx, rival] : [rival, idx];
      // The winner takes the loser's place only if that joins no two cards.
      if (winner === idx && kept.some((k) => k !== rival && looksLike(k, idx))) lost(idx, rival, kept.filter((k) => k !== rival && looksLike(k, idx)));
      else {
        lost(loser, winner, []);
        kept[kept.indexOf(rival)] = winner;
      }
    }
    const stays = new Set(kept);
    for (let i = freshIdxs.length - 1; i >= 0; i--) if (!stays.has(freshIdxs[i] as number)) freshIdxs.splice(i, 1);
    // Whichever card a number was merged into — one of this batch's, or a
    // stored one — it may look like other new cards as well: the order the
    // records were read in must not decide which of them it is noted for.
    entries.forEach((e, idx) => {
      if (e.item.kind === "cancellation" || stays.has(idx)) return;
      const merged = e.twinOfIndex != null || (e.twinOfId != null && !e.twinCertain);
      if (merged) e.alsoTwinOfIndexes = kept.filter((k) => k !== idx && k !== e.twinOfIndex && looksLike(k, idx));
    });
  }

  // 2c) A new booking and the numbers already noted for its look-alikes (a
  //     platform's number noted as one card's other number may as well be
  //     this one's): it takes them over — unless the number is cancelled,
  //     by a notice of this batch or an earlier one. Then it has something
  //     to check instead.
  if (detect) {
    for (const idx of freshIdxs) {
      const entry = entries[idx] as ClassifiedItem;
      const item = items[idx] as ScanItem;
      const identity = identityOf(item);
      for (const a of aliases) {
        if (!a.identity || sameReference(a.ref, item.bookingRef) || entry.adopts.some((x) => sameReference(x.ref, a.ref))) continue;
        if (bookingRelation(a.identity, identity) !== "alias") continue;
        const sent = sentAt(a.details?.sourceDate);
        if (twinKind({ ref: a.ref, messageId: a.details?.sourceMessageId ?? null, sender: a.details?.sourceSender ?? null, provider: a.details?.provider ?? "", sentAt: sent }, evidenceAt(idx)) !== "presumed") continue;
        const now = cancelledNow.find((c) => sameReference(c.ref, a.ref) && cancelTargets([{ ...identity, bookingRef: a.ref }], c.identity, { noticeDay: c.day }).length > 0);
        if (now) {
          if (!entry.caution) {
            entry.caution = tr(`Another booking number for the same ${item.type === "hotel" ? "stay" : "item"}, ${a.ref}, was canceled (email${now.subject ? ` “${now.subject}”` : ""}); this one is added under booking number ${(item.bookingRef ?? "").trim()}. If the whole booking is canceled, choose “This one is canceled too”.`, `同一${item.type === "hotel" ? "住宿" : "行程"}的另一个预订号 ${a.ref} 已取消（据邮件${now.subject ? `「${now.subject}」` : ""}）；这一段按预订号 ${(item.bookingRef ?? "").trim()} 加入。如果整段预订都已取消，请点「这一段也已取消」。`);
          }
          continue;
        }
        if (notes.some((c) => sameReference(c.ref, a.ref) && !(sent != null && notedAt(c) != null && sent > (notedAt(c) as number)))) continue;
        entry.adopts.push({ ref: a.ref, identity: a.identity, details: a.details ?? null });
      }
    }
  }

  // 3) A flight cancelled and its passengers put on another under the same
  //    reference: the notice cancelling the old number and the one giving
  //    the new number both point at the same stored leg. The cancellation is
  //    of the old flight; the leg lives on under the new number, whichever
  //    of the two emails was sent first.
  for (const update of entries) {
    if (update.status !== "update" || !update.changes.some((c) => c.field === "code")) continue;
    const id = update.targetIds[0];
    if (id == null) continue;
    for (const cancel of entries) {
      if (cancel.status !== "cancel" || !cancel.targetIds.includes(id)) continue;
      cancel.targetIds = cancel.targetIds.filter((x) => x !== id);
      if (cancel.targetIds.length === 0) skip(cancel, tr("Moved to a new flight, so the old flight's cancellation needs nothing more", "已改到新的航班，原航班的取消不再单独处理"));
    }
  }

  // 4) What each cancellation does to the bookings it reached — settled per
  //    booking, with every notice of the batch in view.
  //    A booking is cancelled by a notice for its own number, for a number
  //    known to be the same booking, or — when the notice names no number —
  //    for the thing itself. A number it is merely presumed to have may be a
  //    booking made again, or another traveller's: as long as one such number
  //    stands uncancelled the card stays, under that number, and says so. A
  //    stay still booked is never taken off on a presumption.
  const cancels = entries.filter((e) => e.status === "cancel");
  const numberOf = (e: ClassifiedItem): string => (e.item.bookingRef ?? "").trim();
  const cancelIdsOf = new Map<ClassifiedItem, number[]>(cancels.map((e) => [e, []]));
  const movesOf = new Map<ClassifiedItem, ClassifiedItem["moves"]>(cancels.map((e) => [e, []]));
  const settledRows = new Set<number>();
  for (const first of cancels) {
    for (const id of first.targetIds) {
      if (settledRows.has(id)) continue;
      settledRows.add(id);
      const row = formal.find((s) => s.id === id);
      if (!row) continue;
      const hits = cancels.filter((e) => e.targetIds.includes(id));
      const numbers = aliases.filter((a) => a.segmentId === id);
      // The numbers the card is presumed to have as well — noted by an
      // earlier scan, or arriving in this batch — each with its confirmation.
      const presumed: Array<{ ref: string; details: AliasDetails | null; sent: number | null }> = [];
      for (const a of numbers) {
        if (a.certain !== true && !sameReference(a.ref, row.bookingRef)) presumed.push({ ref: a.ref, details: a.details ?? null, sent: sentAt(a.details?.sourceDate) });
      }
      for (const e of entries) {
        const ref = numberOf(e);
        if ((e.twinOfId === id || e.alsoTwinOf.includes(id)) && !(e.twinOfId === id && e.twinCertain) && e.item.kind !== "cancellation" && ref !== "" && !sameReference(ref, row.bookingRef)) {
          presumed.push({ ref, details: aliasDetailsOf(e.item), sent: sentAt(e.item.sourceDate) });
        }
      }
      // A notice cancels the booking itself when it names the booking's own
      // number or one known to be the same booking. One that names no
      // number never does.
      const direct = hits.find((e) => !e.undecided && (!(byOtherNumber.get(e)?.has(id) ?? false) || numbers.some((a) => a.certain === true && sameReference(a.ref, numberOf(e)))));
      if (!direct) {
        // Only numbers it is presumed to have were cancelled, or a notice
        // that could not be pinned on it: it stays, and says so.
        for (const e of hits) movesOf.get(e)?.push({ id, fromRef: numberOf(e), toRef: null, details: null, ...(unsureNotices.has(e) ? { unsure: true } : {}) });
        continue;
      }
      // A presumed number keeps the card unless a notice of this batch
      // cancels it too, or an earlier one did.
      const gone = (ref: string): boolean => hits.some((e) => sameReference(numberOf(e), ref));
      const stands = presumed.filter((p) => !gone(p.ref) && !numberCancelled(row, p.ref, p.sent)).sort((a, b) => (b.sent ?? 0) - (a.sent ?? 0))[0];
      if (stands) movesOf.get(direct)?.push({ id, fromRef: numberOf(direct), toRef: stands.ref, details: stands.details });
      else cancelIdsOf.get(direct)?.push(id);
    }
  }
  for (const entry of cancels) {
    const cancelIds = cancelIdsOf.get(entry) ?? [];
    const moves = movesOf.get(entry) ?? [];
    // Another notice of this batch dealt with everything this one reached.
    if (cancelIds.length === 0 && moves.length === 0) {
      skip(entry, tr("Already marked as canceled", "已标记为取消"));
      continue;
    }
    const rowOf = (id: number): StoredSegment | undefined => formal.find((s) => s.id === id);
    const titles = (ids: number[]): string => ids.map((id) => rowOf(id)?.title ?? "").filter(Boolean).join(tr(", ", "、"));
    const cancelled = numberOf(entry);
    const source = entry.item.sourceSubject ? tr(`From the email “${entry.item.sourceSubject}”`, `据邮件「${entry.item.sourceSubject}」`) : tr("From the latest email", "据最新邮件");
    entry.targetIds = cancelIds;
    entry.moves = moves;
    entry.tripId = rowOf(cancelIds[0] ?? moves[0]?.id ?? -1)?.tripId ?? null;
    const first = moves[0];
    const unnamed = first != null && first.fromRef === "";
    // Nothing was cancelled and nothing could be pinned down: not a
    // cancellation to hold against whatever arrives later.
    entry.undecided = cancelIds.length === 0 && moves.length > 0 && moves.every((m) => m.fromRef === "");
    if (first) {
      const what = rowOf(first.id)?.type === "hotel" ? tr("stay", "住宿") : tr("item", "行程");
      entry.note = unnamed
        ? tr(`This cancellation email has no booking number, so it is not certain which ${what} it cancels; ${moves.length > 1 ? "all matching ones are " : ""}kept, please check${moves.length > 1 ? " each one" : ""}.`, `这封取消邮件没有写预订号，无法确认取消的是哪一段${what}；${moves.length > 1 ? "相符的都" : ""}保留，请${moves.length > 1 ? "逐一" : ""}核对。`)
        : first.unsure
          ? tr(`This cancellation email names booking number ${cancelled}, but what it lists does not match the items recorded under that number, so it is not certain which one is canceled; ${moves.length > 1 ? "all are " : ""}kept, please check${moves.length > 1 ? " each one" : ""}.`, `这封取消邮件写的是预订号 ${cancelled}，但它点名的内容和这个预订号下已收录的行程段对不上，无法确认取消的是哪一段；${moves.length > 1 ? "都" : ""}保留，请${moves.length > 1 ? "逐一" : ""}核对。`)
          : first.toRef != null
          ? tr(`The email cancels booking number ${cancelled}; this booking also has a confirmation under another number, ${first.toRef}, and is kept under that one. Please check that it is still valid.`, `邮件取消的是预订号 ${cancelled}；这段预订还有另一个预订号 ${first.toRef} 的确认，保留在它名下，请核对是否仍然有效。`)
          : tr(`The email cancels a different booking number, ${cancelled}; this booking's own number has not been canceled, so it is kept. Please check that it is still valid.`, `邮件取消的是另一个预订号 ${cancelled}；这段预订自己的预订号未见取消，保留，请核对是否仍然有效。`);
    }
    if (cancelIds.length > 0) {
      entry.reason = tr(`Booking canceled: ${titles(cancelIds)}`, `预订已取消：${titles(cancelIds)}`);
      continue;
    }
    entry.status = "update";
    const kept = titles(moves.map((m) => m.id));
    entry.changes = first?.toRef != null ? [{ field: "bookingRef", label: tr("Booking number", "预订号"), oldValue: (rowOf(first.id)?.bookingRef ?? "").trim() || cancelled, newValue: first.toRef }] : [];
    entry.reason = unnamed ? tr(`${source}: no booking number given, “${kept}” kept`, `${source}：未写预订号，「${kept}」保留`) : first?.unsure ? tr(`${source}: what it lists does not match, “${kept}” kept`, `${source}：点名的内容对不上，「${kept}」保留`) : tr(`${source}: booking number ${cancelled} canceled, “${kept}” kept`, `${source}：预订号 ${cancelled} 已取消，「${kept}」保留`);
  }

  // Like for like only: a hotel fills a hotel plan, an activity an activity
  // plan, a flight / train / bus a transport plan. A dinner booking or a
  // ticket on the same day never consumes the to-book transport card.
  const planMatchesItem = (plan: StoredSegment, item: ScanItem): boolean => {
    const planLeg = isTransportType(plan.type);
    const itemLeg = isTransportType(item.type);
    if (planLeg !== itemLeg) return false;
    if (!planLeg && plan.type !== item.type) return false;
    const dateEqual = plan.startAt.slice(0, 10) === item.startAt.slice(0, 10);
    if (!planLeg) return dateEqual;
    const pr = routeOf(plan.title);
    const ir = item.fromCity && item.toCity ? { from: item.fromCity, to: item.toCity } : routeOf(item.title);
    if (pr && ir) {
      // Compare destination with destination and origin with origin: a
      // return flight "芝加哥 → 休斯顿" never fills the outbound "休斯顿 → 芝加哥".
      const destOk = cityInText(ir.to, pr.to) || sameCity(ir.to, pr.to);
      const fromOk = cityInText(ir.from, pr.from) || sameCity(ir.from, pr.from);
      if (dateEqual) return destOk || fromOk;
      const diff = Math.abs(daysBetweenYmd(plan.startAt.slice(0, 10), item.startAt.slice(0, 10)));
      return diff <= 2 && destOk && (fromOk || !pr.from);
    }
    return dateEqual;
  };
  // A booking fills a "missing" card of its own kind: a leg fills a missing
  // leg on its date (or within a day when both ends of the route agree); a
  // stay fills a missing night it covers.
  const gapMatchesItem = (gap: StoredSegment, item: ScanItem): boolean => {
    const gapDate = gap.startAt.slice(0, 10);
    const itemDate = item.startAt.slice(0, 10);
    if (gapKind(gap) === "stay") {
      if (item.type !== "hotel") return false;
      const out = datePartOf(item.endAt) || itemDate;
      return itemDate <= gapDate && gapDate < (out > itemDate ? out : addDays(itemDate, 1));
    }
    if (!isTransportType(item.type)) return false;
    if (gapDate === itemDate) return true;
    const leg = legCities(item);
    return (
      Math.abs(daysBetweenYmd(gapDate, itemDate)) <= 1 &&
      gap.fromCity !== "" &&
      gap.toCity !== "" &&
      sameCity(leg.from, gap.fromCity) &&
      sameCity(leg.to, gap.toCity)
    );
  };

  const remainingPlans = existingSegs.filter((s) => s.isPlan);
  type IndexedItem = ScanItem & { _idx: number };
  const freshItems: IndexedItem[] = freshIdxs.map((i) => ({ ...(items[i] as ScanItem), _idx: i }));
  // “New trip” creates exactly one trip, however far apart its items are.
  const clusters = opts.createNew ? (freshItems.length > 0 ? [freshItems] : []) : clusterByContinuity<IndexedItem>(freshItems);
  // In lock mode only the targeted gap is fillable; other gaps stay untouched.
  const remainingGaps = existingSegs.filter((s) => s.type === "gap" && (lockGap == null || s.id === lockGap.id));
  // The trip an item's own dates fall in (containment first, then the
  // ±3-day adjacency rule) — used so a cluster spanning two existing trips
  // puts each item into its own trip instead of all into the first.
  const ownTripOf = (item: ScanItem): TripLike | undefined => {
    const s = item.startAt.slice(0, 10);
    const e = (item.endAt ?? item.startAt).slice(0, 10);
    return trips.find((t) => s >= t.startDate && s <= t.endDate) ?? trips.find((t) => tripMatchesCluster(t, s, e));
  };
  clusters.forEach((cluster, clusterIdx) => {
    const range = clusterRange(cluster);
    let clusterTrip: TripLike | undefined;
    let createsTrip = false;
    const perItemTrip = opts.forcedTripId == null && !opts.createNew && scopeTripId == null;
    if (opts.forcedTripId != null) {
      clusterTrip = trips.find((t) => t.id === opts.forcedTripId);
    } else if (opts.createNew) {
      createsTrip = true;
    } else if (scopeTripId != null) {
      const scoped = trips.find((t) => t.id === scopeTripId);
      if (scoped && tripMatchesCluster(scoped, range.start, range.end)) clusterTrip = scoped;
    } else {
      clusterTrip = trips.find((t) => tripMatchesCluster(t, range.start, range.end));
      if (!clusterTrip) createsTrip = true;
    }
    for (const ci of cluster) {
      const entry = entries[ci._idx];
      if (!entry) continue;
      const item = entry.item;
      const trip = perItemTrip && clusterTrip ? (ownTripOf(item) ?? clusterTrip) : clusterTrip;
      if (!trip && !createsTrip) {
        outOfScope(entry, scopeTripId != null ? tr("The dates do not match this trip", "日期与本行程不匹配") : tr("Not part of any trip", "未归入任何行程"));
        continue;
      }
      entry.tripId = trip ? trip.id : null;
      entry.createsTrip = !trip && createsTrip;
      entry.clusterKey = trip ? `trip-${trip.id}` : `new-${clusterIdx}`;
      if (trip) {
        const gap = remainingGaps.find((g) => g.tripId === trip.id && gapMatchesItem(g, item));
        if (gap) {
          entry.status = "fill";
          entry.reason = tr(`Fills a missing item: ${gap.title}`, `补充缺失行程段：${gap.title}`);
          entry.gapId = gap.id;
          remainingGaps.splice(remainingGaps.indexOf(gap), 1);
        } else {
          const plan = remainingPlans.find((pl) => pl.tripId === trip.id && planMatchesItem(pl, item));
          if (plan) {
            entry.status = "fill";
            entry.reason = tr(`Matches a planned item: ${plan.title}`, `对应规划行程段：${plan.title}`);
            entry.planId = plan.id;
            remainingPlans.splice(remainingPlans.indexOf(plan), 1);
          } else {
            entry.reason = tr(`Adds to “${trip.title}”`, `新增到「${trip.title}」`);
          }
        }
      } else {
        entry.reason = tr("Starts a new trip", "将新建行程");
      }
    }
  });

  // Explicit gap targeting: if the user opened one specific gap
  // and no item matched it by date, the first fresh item for that trip fills
  // exactly that gap — and no other gap is touched.
  if (opts.gapSegmentId != null) {
    const gap = existingSegs.find((s) => s.id === opts.gapSegmentId && s.type === "gap");
    if (gap && !entries.some((e) => e.gapId === gap.id)) {
      const candidate = entries.find((e) => e.status === "add" && e.tripId === gap.tripId);
      if (candidate) {
        candidate.status = "fill";
        candidate.gapId = gap.id;
        candidate.reason = tr(`Fills a missing item: ${gap.title}`, `补充缺失行程段：${gap.title}`);
      }
    }
  }

  // Per-gap re-search lock: exactly one item may fill the
  // targeted gap; every other fresh item — even one that would normally be a
  // new segment on the same trip — is marked “skipped” and never written.
  if (lockGap) {
    let kept = entries.find((e) => e.status === "fill" && e.gapId === lockGap.id);
    if (!kept) {
      const candidate = entries.find((e) => e.status === "add" && e.tripId === lockGap.tripId);
      if (candidate) {
        candidate.status = "fill";
        candidate.gapId = lockGap.id;
        candidate.reason = tr(`Fills a missing item: ${lockGap.title}`, `补充缺失行程段：${lockGap.title}`);
        kept = candidate;
      }
    }
    for (const e of entries) {
      if (e !== kept && (e.status === "add" || e.status === "fill")) outOfScope(e);
    }
  }
  return entries;
}

/** Entries a confirm would actually write. */
export function isWritable(entry: ClassifiedItem): boolean {
  return entry.status !== "skip";
}

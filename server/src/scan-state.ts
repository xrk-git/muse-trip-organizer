// Mailbox-scan bookkeeping: which scan is running, whether scans are
// healthy, and what earlier scans already did with each email.
//
// A scan is a task handed to an agent that calls back when it is done. It
// may never call back, so a run is only "running" for a bounded time; and
// several can be asked for at once, so each run has an id the result
// carries back.
import type { Ctx } from "@hatch/space-sdk";
import { eq, inArray, lt } from "drizzle-orm";
import { noteCovers, type AliasDetails, type BookingEvidence, type CancellationNote, type LedgerView, type Tombstone } from "./classify";
import { bookingRelation, sameReference, type SegmentIdentity } from "./identity";
import { deleteMeta, getMeta, parseJson, setMetaValue } from "./meta";
import * as schema from "./schema";
import { tr } from "./i18n";

export type ScanOrigin = "daily" | "manual";

export type ScanRun = {
  id: string;
  origin: ScanOrigin;
  scopeTripId: number | null;
  scopeGapId: number | null;
  /** What the run is looking for, for the status line. */
  label: string;
  startedAt: number;
  /** The run this one took over from, kept so a failed start can hand its place back. */
  replaced?: ScanRun | null;
};

const RUN_KEY = "scan_run";
const SUPERSEDED_KEY = "scan_superseded";
const LAST_OK_KEY = "scan_last_ok_at";
const LAST_DAILY_OK_KEY = "scan_last_daily_ok_at";
const LAST_ERROR_KEY = "scan_last_error";
const HEALTH_SINCE_KEY = "scan_health_since";
const LAST_DAILY_ATTEMPT_KEY = "scan_last_daily_attempt_at";
const DELIVERED_KEY = "scan_delivered";

/** After this long without a result a run is taken to be dead. */
export const SCAN_RUN_STALE_MS = 20 * 60_000;
/** The daily scan is overdue when none has finished for this long. */
const DAILY_OVERDUE_MS = 60 * 3_600_000;

// State kept in the meta table is read back on every page load. It is
// checked rather than trusted: a value that does not hold up counts as
// absent, so damaged state can never keep the app from opening.
function runFrom(value: unknown, withReplaced: boolean): ScanRun | null {
  const v = value as Partial<Record<keyof ScanRun, unknown>> | null;
  if (!v || typeof v !== "object" || typeof v.id !== "string" || v.id === "" || typeof v.startedAt !== "number" || !Number.isFinite(v.startedAt)) return null;
  return {
    id: v.id,
    origin: v.origin === "daily" ? "daily" : "manual",
    scopeTripId: typeof v.scopeTripId === "number" ? v.scopeTripId : null,
    scopeGapId: typeof v.scopeGapId === "number" ? v.scopeGapId : null,
    label: typeof v.label === "string" ? v.label : "",
    startedAt: v.startedAt,
    replaced: withReplaced ? runFrom(v.replaced, false) : null,
  };
}

function parseScanRun(raw: string | null | undefined): ScanRun | null {
  return runFrom(parseJson<unknown>(raw), true);
}

function parseSuperseded(raw: string | null | undefined): string[] {
  const v = parseJson<unknown>(raw);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** A stored timestamp, or null when it is missing or not a date. */
function validIso(raw: string | null | undefined): string | null {
  return raw && !Number.isNaN(Date.parse(raw)) ? raw : null;
}

export async function readScanRun(ctx: Ctx): Promise<ScanRun | null> {
  return parseScanRun(await getMeta(ctx, RUN_KEY));
}

export function scanRunIsStale(run: ScanRun, now: number = Date.now()): boolean {
  return now - run.startedAt > SCAN_RUN_STALE_MS;
}

function newRunId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// Start a run, or say why not. One run at a time, because results land in a
// single preview:
//   - a daily scan never interrupts a run that is still live;
//   - a scan the user starts takes over from a live daily run (whose late
//     result is then dropped), but not from another one of their own;
//   - a run with no result after SCAN_RUN_STALE_MS no longer blocks anything.
export async function beginScanRun(
  ctx: Ctx,
  req: { origin: ScanOrigin; scopeTripId: number | null; scopeGapId: number | null; label: string },
): Promise<{ ok: true; run: ScanRun } | { ok: false; message: string }> {
  const now = Date.now();
  const current = await readScanRun(ctx);
  if (current && !scanRunIsStale(current, now)) {
    const minutes = Math.max(1, Math.round((now - current.startedAt) / 60_000));
    if (req.origin === "daily") {
      await noteDailyAttempt(ctx);
      return { ok: false, message: tr("A scan is already running, so this automatic scan was skipped.", "已有一次检索正在进行，本次自动检索已跳过。") };
    }
    if (current.origin === "manual") return { ok: false, message: tr(`A scan is already running (started ${minutes} min ago). Try again once it finishes.`, `已有一次检索正在进行（${minutes} 分钟前开始），完成后再试。`) };
  }
  if (current) {
    const superseded = parseSuperseded(await getMeta(ctx, SUPERSEDED_KEY));
    await setMetaValue(ctx, SUPERSEDED_KEY, JSON.stringify([...superseded, current.id].slice(-8)));
  }
  const run: ScanRun = {
    id: newRunId(),
    origin: req.origin,
    scopeTripId: req.scopeTripId,
    scopeGapId: req.scopeGapId,
    label: req.label,
    startedAt: now,
    replaced: current ? { ...current, replaced: null } : null,
  };
  await setMetaValue(ctx, RUN_KEY, JSON.stringify(run));
  return { ok: true, run };
}

// The agent could not be started: the run never existed. A run it had taken
// over gets its place back — it is still out there, and its result is still
// wanted.
export async function failScanRun(ctx: Ctx, runId: string, message: string): Promise<void> {
  const current = await readScanRun(ctx);
  if (current?.id === runId) {
    const previous = current.replaced ?? null;
    if (previous) {
      await setMetaValue(ctx, RUN_KEY, JSON.stringify(previous));
      const superseded = parseSuperseded(await getMeta(ctx, SUPERSEDED_KEY)).filter((id) => id !== previous.id);
      await setMetaValue(ctx, SUPERSEDED_KEY, JSON.stringify(superseded));
    } else {
      await deleteMeta(ctx, RUN_KEY);
    }
  }
  await setMetaValue(ctx, LAST_ERROR_KEY, JSON.stringify({ at: new Date().toISOString(), message: message.slice(0, 200) }));
}

// The scheduled scan came by and stood aside on purpose (a preview is
// waiting for the user, or another scan is running): the schedule is alive.
export async function noteDailyAttempt(ctx: Ctx): Promise<void> {
  await setMetaValue(ctx, LAST_DAILY_ATTEMPT_KEY, new Date().toISOString());
}

// An agent may make the call that delivers its result twice (a retry after
// a slow answer). The same result for the same run is taken once; a
// different one under the same id is a correction and is taken again.
type Delivered = { id: string; digest: string };

function parseDelivered(raw: string | null | undefined): Delivered[] {
  const v = parseJson<unknown>(raw);
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is Delivered => x != null && typeof x === "object" && typeof (x as Delivered).id === "string" && typeof (x as Delivered).digest === "string");
}

export function digestOf(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(16)}`;
}

export async function wasDelivered(ctx: Ctx, runId: string | null | undefined, digest: string): Promise<boolean> {
  const id = runId?.trim() ?? "";
  if (id === "") return false;
  return parseDelivered(await getMeta(ctx, DELIVERED_KEY)).some((d) => d.id === id && d.digest === digest);
}

export async function noteDelivered(ctx: Ctx, runId: string | null | undefined, digest: string): Promise<void> {
  const id = runId?.trim() ?? "";
  if (id === "") return;
  const kept = parseDelivered(await getMeta(ctx, DELIVERED_KEY)).filter((d) => !(d.id === id && d.digest === digest));
  await setMetaValue(ctx, DELIVERED_KEY, JSON.stringify([...kept, { id, digest }].slice(-8)));
}

// A result arrived. It is dropped only when it names a run that another run
// has since replaced; a result without a run id, or with one that is not
// recognized, is taken as the current run's (the id is copied by the agent
// and may be missing or mistyped — a result is never lost over that).
export async function finishScanRun(ctx: Ctx, runId: string | null): Promise<{ accepted: boolean; origin: ScanOrigin }> {
  const id = runId?.trim() ?? "";
  const superseded = parseSuperseded(await getMeta(ctx, SUPERSEDED_KEY));
  if (id !== "" && superseded.includes(id)) return { accepted: false, origin: "manual" };
  const current = await readScanRun(ctx);
  const origin: ScanOrigin = current?.origin ?? "manual";
  const nowIso = new Date().toISOString();
  if (current) await deleteMeta(ctx, RUN_KEY);
  await setMetaValue(ctx, LAST_OK_KEY, nowIso);
  if (origin === "daily") await setMetaValue(ctx, LAST_DAILY_OK_KEY, nowIso);
  return { accepted: true, origin };
}

export type ScanHealth = {
  state: "idle" | "running" | "stalled";
  startedAt: string | null;
  origin: ScanOrigin | null;
  label: string | null;
  /** When any scan last delivered a result. */
  lastOkAt: string | null;
  lastDailyOkAt: string | null;
  /** Something the user should know about, or null. */
  problem: string | null;
};

export async function readScanHealth(ctx: Ctx, metaMap: Map<string, string>, now: number = Date.now()): Promise<ScanHealth> {
  const live = parseScanRun(metaMap.get(RUN_KEY));
  const lastOkAt = validIso(metaMap.get(LAST_OK_KEY));
  const lastDailyOkAt = validIso(metaMap.get(LAST_DAILY_OK_KEY));
  const storedError = parseJson<{ at?: unknown; message?: unknown }>(metaMap.get(LAST_ERROR_KEY));
  const lastError = storedError && typeof storedError === "object" && typeof storedError.at === "string" && typeof storedError.message === "string" ? { at: storedError.at, message: storedError.message } : null;
  let since = validIso(metaMap.get(HEALTH_SINCE_KEY));
  if (!since) {
    since = new Date(now).toISOString();
    await setMetaValue(ctx, HEALTH_SINCE_KEY, since);
  }
  const stalled = live != null && scanRunIsStale(live, now);
  let problem: string | null = null;
  if (stalled) {
    problem = tr("The last scan has not come back for over 20 minutes and may have stopped. You can scan again.", "上一次检索超过 20 分钟没有返回，可能已中断，可以重新检索。");
  } else if (lastError && (!lastOkAt || Date.parse(lastError.at) > Date.parse(lastOkAt))) {
    problem = tr(`The last scan could not start: ${lastError.message}`, `上次检索没能启动：${lastError.message}`);
  } else if (!live) {
    // The schedule is alive when the daily scan last finished recently — or
    // last came by and stood aside for a waiting preview or a running scan.
    const lastAttempt = validIso(metaMap.get(LAST_DAILY_ATTEMPT_KEY));
    const finished = lastDailyOkAt ? Date.parse(lastDailyOkAt) : null;
    const attempted = lastAttempt ? Date.parse(lastAttempt) : null;
    const heartbeat = Math.max(finished ?? Number.NEGATIVE_INFINITY, attempted ?? Number.NEGATIVE_INFINITY, finished == null && attempted == null ? Date.parse(since) : Number.NEGATIVE_INFINITY);
    if (Number.isFinite(heartbeat) && now - heartbeat > DAILY_OVERDUE_MS) {
      const days = Math.floor((now - heartbeat) / 86_400_000);
      problem =
        attempted != null && (finished == null || attempted > finished)
          ? tr(`The daily scan has not run for ${days} days.`, `每日自动检索已 ${days} 天没有运行。`)
          : lastDailyOkAt
            ? tr(`The daily scan has not succeeded for ${days} days.`, `每日自动检索已 ${days} 天没有成功运行。`)
            : tr(`The daily scan has not run in ${days} days.`, `每日自动检索已 ${days} 天没有运行过。`);
    }
  }
  return {
    state: !live ? "idle" : stalled ? "stalled" : "running",
    startedAt: live ? new Date(live.startedAt).toISOString() : null,
    origin: live ? live.origin : null,
    label: live ? live.label : null,
    lastOkAt,
    lastDailyOkAt,
    problem,
  };
}

// ---------- ledger ----------

// One row per booking per email (an email can hold several bookings):
//   imported / declined  what became of a booking a scan put forward;
//   seen                 there was nothing to do with it (already stored, cancelled, old news);
//   alias                a second confirmation of a stored booking under another reference —
//                        that reference is remembered as the booking's other number;
//   open                 left out for now (outside the scan's scope, unusable as submitted,
//                        or about something not here yet): its email is read again;
//   reviewed             an email the scanner found nothing in.
export type LedgerOutcome = "imported" | "declined" | "seen" | "reviewed" | "alias" | "open";

export type LedgerEntry = {
  messageId: string | null;
  outcome: LedgerOutcome;
  identity?: SegmentIdentity | null;
  subject?: string | null;
  sender?: string | null;
  batchId?: number | null;
  /** What tells this booking from a look-alike: kept with the booking's identity. */
  evidence?: BookingEvidence | null;
  /** What the email said — a confirmation, a change, a cancellation. */
  kind?: string;
  /** When the email was sent, as its date reads. */
  sourceDate?: string | null;
  /** A cancellation that could not be pinned on one booking, and cancelled none. */
  undecided?: boolean;
  /** A cancellation: the bookings it turned out to be about. */
  covered?: Tombstone[];
  /** imported: the stored booking it was written to. */
  segmentId?: number | null;
  /** alias: the stored booking this is another number of. */
  aliasFor?: number | null;
  /** alias: the two are known to be one booking (the same email, a quoted number), not presumed to be. */
  aliasCertain?: boolean;
  /** alias: what this confirmation said, so the booking can move to its number. */
  aliasDetails?: AliasDetails | null;
};

type LedgerRow = typeof schema.scanLedger.$inferSelect;

type StoredIdentity = Partial<SegmentIdentity> & {
  evidence?: unknown;
  kind?: unknown;
  sourceDate?: unknown;
  undecided?: unknown;
  overruled?: unknown;
  covered?: unknown;
  segmentId?: unknown;
  aliasFor?: unknown;
  aliasCertain?: unknown;
  aliasDetails?: unknown;
};

function identityOfRow(row: LedgerRow): SegmentIdentity | null {
  const v = parseJson<StoredIdentity>(row.identityJson);
  if (!v || typeof v.type !== "string" || typeof v.title !== "string" || typeof v.startAt !== "string") return null;
  return {
    type: v.type,
    title: v.title,
    subtitle: v.subtitle ?? "",
    startAt: v.startAt,
    endAt: v.endAt ?? null,
    bookingRef: v.bookingRef ?? null,
    sourceMessageId: v.sourceMessageId ?? null,
    fromCity: v.fromCity ?? "",
    toCity: v.toCity ?? "",
  };
}

function evidenceOfRow(row: LedgerRow): BookingEvidence | null {
  const e = parseJson<StoredIdentity>(row.identityJson)?.evidence as Partial<BookingEvidence> | null | undefined;
  if (!e || typeof e !== "object") return null;
  return {
    ref: typeof e.ref === "string" ? e.ref : null,
    messageId: typeof e.messageId === "string" ? e.messageId : null,
    sender: typeof e.sender === "string" ? e.sender : null,
    provider: typeof e.provider === "string" ? e.provider : "",
    sentAt: typeof e.sentAt === "number" && Number.isFinite(e.sentAt) ? e.sentAt : null,
  };
}

function aliasDetailsOfRow(row: LedgerRow): AliasDetails | null {
  const d = parseJson<StoredIdentity>(row.identityJson)?.aliasDetails as Partial<AliasDetails> | null | undefined;
  if (!d || typeof d !== "object") return null;
  const text = (x: unknown): string | null => (typeof x === "string" ? x : null);
  return {
    priceText: text(d.priceText),
    alertText: text(d.alertText),
    cancelBy: text(d.cancelBy),
    provider: text(d.provider) ?? "",
    detailText: text(d.detailText) ?? "",
    sourceMessageId: text(d.sourceMessageId),
    sourceSender: text(d.sourceSender),
    sourceSubject: text(d.sourceSubject),
    sourceDate: text(d.sourceDate),
  };
}

function tombstoneFrom(v: unknown): Tombstone | null {
  const x = v as Partial<Tombstone> | null;
  if (!x || typeof x !== "object" || typeof x.type !== "string" || typeof x.title !== "string" || typeof x.startAt !== "string") return null;
  return {
    sender: typeof x.sender === "string" ? x.sender : null,
    provider: typeof x.provider === "string" ? x.provider : null,
    segmentId: typeof x.segmentId === "number" ? x.segmentId : null,
    type: x.type,
    title: x.title,
    subtitle: typeof x.subtitle === "string" ? x.subtitle : "",
    startAt: x.startAt,
    endAt: typeof x.endAt === "string" ? x.endAt : null,
    bookingRef: typeof x.bookingRef === "string" ? x.bookingRef : null,
    sourceMessageId: typeof x.sourceMessageId === "string" ? x.sourceMessageId : null,
    fromCity: typeof x.fromCity === "string" ? x.fromCity : "",
    toCity: typeof x.toCity === "string" ? x.toCity : "",
  };
}

// A cancellation that was applied, or found its booking already gone, and
// has not been overruled since (the user restored the booking): what it was
// about stays cancelled for anything no newer than it.
function noteOfRow(row: LedgerRow): CancellationNote | null {
  const extra = parseJson<StoredIdentity>(row.identityJson);
  const identity = identityOfRow(row);
  if (!identity || kindOfRow(row) !== "cancellation" || (row.outcome !== "imported" && row.outcome !== "seen")) return null;
  if (extra?.undecided === true || extra?.overruled === true) return null;
  const sourceDate = typeof extra?.sourceDate === "string" ? extra.sourceDate : "";
  const sent = sourceDate ? Date.parse(sourceDate) : Number.NaN;
  return {
    ref: identity.bookingRef?.trim() || null,
    identity,
    covered: (Array.isArray(extra?.covered) ? extra.covered : []).map(tombstoneFrom).filter((x): x is Tombstone => x != null),
    sentAt: Number.isNaN(sent) ? (evidenceOfRow(row)?.sentAt ?? null) : sent,
    noticeDay: Number.isNaN(sent) ? null : sourceDate.slice(0, 10),
    recordedAt: row.createdAt.getTime(),
  };
}

function kindOfRow(row: LedgerRow): string {
  const kind = parseJson<StoredIdentity>(row.identityJson)?.kind;
  return typeof kind === "string" ? kind : "confirmation";
}

/** The same booking by its reference, or — with no reference to compare — the same thing at the same time. */
function sameBooking(a: SegmentIdentity, b: SegmentIdentity): boolean {
  const relation = bookingRelation(a, b);
  return relation === "ref" || relation === "plain";
}

/** Two readings of one cancellation notice: the reference is what it is about. */
function sameNotice(a: SegmentIdentity, b: SegmentIdentity): boolean {
  const ra = a.bookingRef?.trim() ?? "";
  const rb = b.bookingRef?.trim() ?? "";
  return ra === "" || rb === "" || sameReference(ra, rb);
}

// Record what became of the bookings a scan put forward.
//
// A record is about one booking of one email. It replaces what was recorded
// before about that booking of that email; "imported" and "declined" also
// replace the opposite verdict on the same booking, whichever email that
// came from (a booking deleted after being imported is declined, not both).
// Records of other emails about the booking stay: those emails were dealt
// with too. A booking's confirmation and its cancellation are two statements
// with two records — one never replaces the other, or a cancellation already
// applied would be forgotten, and applied again, the day the booking is made
// anew. "seen" and "open" never displace a verdict.
export async function recordLedger(ctx: Ctx, entries: LedgerEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.scanLedger);
  const drop = async (gone: LedgerRow[]): Promise<void> => {
    if (gone.length === 0) return;
    await db.delete(schema.scanLedger).where(inArray(schema.scanLedger.id, gone.map((r) => r.id)));
    for (const r of gone) rows.splice(rows.indexOf(r), 1);
  };
  for (const e of entries) {
    const messageId = e.messageId?.trim() ? e.messageId.trim() : null;
    const identity = e.identity ?? null;
    const cancels = (e.kind ?? "confirmation") === "cancellation";
    // Within one email a notice read again may date or word what it cancels
    // differently, so its reference decides; across emails a notice without a
    // reference is the same only when it names the same thing at the same time.
    const aboutSameBooking = (r: LedgerRow, sameEmail: boolean): boolean => {
      const rowIdentity = identityOfRow(r);
      if (!identity || !rowIdentity || (kindOfRow(r) === "cancellation") !== cancels) return false;
      if (!cancels) return sameBooking(rowIdentity, identity);
      return sameEmail ? sameNotice(rowIdentity, identity) : sameReference(rowIdentity.bookingRef, identity.bookingRef) || sameBooking(rowIdentity, identity);
    };
    /** A record of this email about this booking, or about the email as a whole. */
    const sameStatement = (r: LedgerRow): boolean => messageId != null && r.messageId === messageId && r.outcome !== "alias" && (!identity || !identityOfRow(r) || aboutSameBooking(r, true));
    if (e.outcome === "reviewed") {
      if (!messageId || rows.some((r) => r.messageId === messageId)) continue;
    } else if (e.outcome === "seen" || e.outcome === "open") {
      if (!messageId) continue;
      const earlier = rows.filter(sameStatement);
      if (earlier.some((r) => r.outcome !== "open") || (e.outcome === "open" && earlier.length > 0)) continue;
      await drop(earlier);
    } else if (e.outcome === "alias") {
      const ref = identity?.bookingRef?.trim() ?? "";
      if (ref === "" || e.aliasFor == null) continue;
      if (rows.some((r) => r.outcome === "alias" && sameReference(identityOfRow(r)?.bookingRef, ref) && parseJson<StoredIdentity>(r.identityJson)?.aliasFor === e.aliasFor)) continue;
      await drop(rows.filter((r) => sameStatement(r) && (r.outcome === "open" || r.outcome === "seen")));
    } else {
      if (!messageId && !identity) continue;
      const opposite: LedgerOutcome = e.outcome === "imported" ? "declined" : "imported";
      await drop(rows.filter((r) => sameStatement(r) || (r.outcome === opposite && aboutSameBooking(r, false))));
    }
    const stored = identity
      ? {
          ...identity,
          ...(e.evidence ? { evidence: e.evidence } : {}),
          ...(e.kind ? { kind: e.kind } : {}),
          ...(e.sourceDate ? { sourceDate: e.sourceDate } : {}),
          ...(e.undecided ? { undecided: true } : {}),
          ...(e.covered && e.covered.length > 0 ? { covered: e.covered.slice(0, 40) } : {}),
          ...(e.segmentId != null ? { segmentId: e.segmentId } : {}),
          ...(e.aliasFor != null ? { aliasFor: e.aliasFor } : {}),
          ...(e.outcome === "alias" ? { aliasCertain: e.aliasCertain === true, aliasDetails: e.aliasDetails ?? null } : {}),
        }
      : null;
    const inserted = await db
      .insert(schema.scanLedger)
      .values({
        messageId,
        outcome: e.outcome,
        identityJson: stored ? JSON.stringify(stored) : "{}",
        subject: (e.subject ?? "").slice(0, 240),
        sender: (e.sender ?? "").slice(0, 160),
        batchId: e.batchId ?? null,
      })
      .returning();
    if (inserted[0]) rows.push(inserted[0]);
  }
}

// What a scan of this kind should treat as already dealt with. An automatic
// scan respects every earlier decision, including "no". A scan the user
// starts themselves offers declined bookings again: they asked to look.
export async function loadLedgerView(ctx: Ctx, origin: ScanOrigin): Promise<LedgerView> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.scanLedger);
  const handled: LedgerView["handled"] = [];
  const declined: LedgerView["declined"] = [];
  const aliases: NonNullable<LedgerView["aliases"]> = [];
  const cancellations: NonNullable<LedgerView["cancellations"]> = [];
  const unnamed: NonNullable<LedgerView["unnamed"]> = [];
  for (const r of rows) {
    const extra = parseJson<StoredIdentity>(r.identityJson);
    const identity = identityOfRow(r);
    const kind = kindOfRow(r);
    if (r.outcome === "alias") {
      const ref = identity?.bookingRef?.trim() ?? "";
      if (ref !== "" && typeof extra?.aliasFor === "number") aliases.push({ ref, segmentId: extra.aliasFor, certain: extra.aliasCertain === true, details: aliasDetailsOfRow(r), identity });
    }
    const note = noteOfRow(r);
    if (note) cancellations.push(note);
    // A notice that named no number cancelled nothing; what it asked about is remembered.
    if (identity && kind === "cancellation" && extra?.undecided === true && extra?.overruled !== true && (r.outcome === "imported" || r.outcome === "seen")) {
      const sourceDate = typeof extra.sourceDate === "string" ? extra.sourceDate : "";
      const sent = sourceDate ? Date.parse(sourceDate) : Number.NaN;
      unnamed.push({
        identity,
        sentAt: Number.isNaN(sent) ? null : sent,
        noticeDay: Number.isNaN(sent) ? null : sourceDate.slice(0, 10),
        subject: r.subject || null,
        covered: (Array.isArray(extra.covered) ? extra.covered : []).map(tombstoneFrom).filter((x): x is Tombstone => x != null),
      });
    }
    if (r.outcome === "open" || r.outcome === "reviewed") continue;
    if (r.outcome === "declined") {
      if (origin !== "daily") continue;
      if (kind !== "cancellation") declined.push({ identity, messageId: r.messageId, evidence: evidenceOfRow(r) });
    }
    const segmentId = r.outcome === "alias" ? extra?.aliasFor : extra?.segmentId;
    if (r.messageId) handled.push({ messageId: r.messageId, outcome: r.outcome, kind, identity, segmentId: typeof segmentId === "number" ? segmentId : null, overruled: extra?.overruled === true });
  }
  return { handled, declined, aliases, cancellations, unnamed };
}

// The bookings are gone on the user's say (deleted, or their import undone).
// What was noted as their other number goes the same way: turned down with
// them, so an automatic scan does not bring the stay back through its second
// confirmation, and a scan the user starts reads that email again.
export async function declineAliasesOf(ctx: Ctx, segmentIds: number[]): Promise<void> {
  if (segmentIds.length === 0) return;
  const db = ctx.db<typeof schema>();
  const rows = (await db.select().from(schema.scanLedger)).filter((r) => r.outcome === "alias");
  const aliasFor = (r: LedgerRow): unknown => parseJson<StoredIdentity>(r.identityJson)?.aliasFor;
  for (const r of rows) {
    const target = aliasFor(r);
    if (typeof target !== "number" || !segmentIds.includes(target)) continue;
    const identity = identityOfRow(r);
    const details = aliasDetailsOfRow(r);
    // A number noted for another booking as well is still that booking's:
    // only its tie to the one that is gone goes.
    const elsewhere = identity ? rows.find((o) => o.id !== r.id && typeof aliasFor(o) === "number" && !segmentIds.includes(aliasFor(o) as number) && sameReference(identityOfRow(o)?.bookingRef, identity.bookingRef)) : undefined;
    if (!identity || elsewhere) {
      if (elsewhere && elsewhere.messageId == null && r.messageId != null) {
        await db.update(schema.scanLedger).set({ messageId: r.messageId }).where(eq(schema.scanLedger.id, elsewhere.id));
        elsewhere.messageId = r.messageId;
      }
      await db.delete(schema.scanLedger).where(eq(schema.scanLedger.id, r.id));
      continue;
    }
    const sent = details?.sourceDate ? Date.parse(details.sourceDate) : Number.NaN;
    const evidence: BookingEvidence = {
      ref: identity.bookingRef,
      messageId: r.messageId ?? details?.sourceMessageId ?? null,
      sender: details?.sourceSender ?? null,
      provider: details?.provider ?? "",
      sentAt: Number.isNaN(sent) ? null : sent,
    };
    await db
      .update(schema.scanLedger)
      .set({ outcome: "declined", identityJson: JSON.stringify({ ...identity, evidence, kind: "confirmation" }) })
      .where(eq(schema.scanLedger.id, r.id));
  }
}

/** The other numbers a stored booking is known under. */
export async function aliasRefsOf(ctx: Ctx, segmentId: number): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const refs: string[] = [];
  for (const r of await db.select().from(schema.scanLedger)) {
    if (r.outcome !== "alias" || parseJson<StoredIdentity>(r.identityJson)?.aliasFor !== segmentId) continue;
    const ref = identityOfRow(r)?.bookingRef?.trim() ?? "";
    if (ref !== "" && !refs.some((x) => sameReference(x, ref))) refs.push(ref);
  }
  return refs;
}

// The user put a cancelled booking back: every cancellation noted about it
// is overruled. The notices stay on record as handled — they are not applied
// again — but nothing is held against the booking, or a later confirmation
// of it, on their strength any more. A note the user made by hand is simply
// dropped.
export async function overruleCancellations(ctx: Ctx, segmentId: number, bookings: SegmentIdentity[]): Promise<void> {
  if (bookings.length === 0) return;
  const db = ctx.db<typeof schema>();
  for (const r of await db.select().from(schema.scanLedger)) {
    const note = noteOfRow(r);
    if (!note || !bookings.some((b) => noteCovers(note, b, segmentId))) continue;
    if (r.messageId == null) {
      await db.delete(schema.scanLedger).where(eq(schema.scanLedger.id, r.id));
      continue;
    }
    const stored = parseJson<Record<string, unknown>>(r.identityJson) ?? {};
    await db.update(schema.scanLedger).set({ identityJson: JSON.stringify({ ...stored, overruled: true }) }).where(eq(schema.scanLedger.id, r.id));
  }
}

/** Email ids the scanner need not open again, newest first. */
export async function processedMessageIds(ctx: Ctx, origin: ScanOrigin): Promise<string[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.scanLedger);
  // An email something was left open in is read again — also when another
  // booking of it was imported. So is, for a scan the user starts, an email
  // a booking was turned down from.
  const reopen = new Set(rows.filter((r) => r.messageId && (r.outcome === "open" || (origin !== "daily" && r.outcome === "declined"))).map((r) => r.messageId as string));
  const ids: string[] = [];
  for (const r of rows.sort((a, b) => b.id - a.id)) {
    if (!r.messageId || ids.includes(r.messageId) || reopen.has(r.messageId)) continue;
    ids.push(r.messageId);
  }
  return ids;
}

/** Undoing an import means the user does not want it: automatic scans stop offering it. */
export async function declineBatch(ctx: Ctx, batchId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.update(schema.scanLedger).set({ outcome: "declined" }).where(eq(schema.scanLedger.batchId, batchId));
}

/** Old rows are of no use once their emails fall out of every scan window. */
export async function pruneLedger(ctx: Ctx, now: number = Date.now()): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.scanLedger).where(lt(schema.scanLedger.createdAt, new Date(now - 400 * 86_400_000)));
}

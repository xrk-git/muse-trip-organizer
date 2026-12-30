// Actions for Trip Organizer — Gmail-confirmed trips, timeline, checklist, refresh.
import { defineAction, InferenceSchemaError, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, inArray, isNull, notInArray } from "drizzle-orm";
import { briefingLines, stageDue, type BriefingStage } from "./briefing";
import { aliasDetailsOf, buildNewTripTitle, classifyScanItems, clusterRange, evidenceOfItem, isWritable, type BookingEvidence, type ClassifiedItem, type ScanItem } from "./classify";
import {
  buildCoverPrompt,
  COVER_META_RE,
  coverIllustrationPrompt,
  coverProblem,
  dropCover,
  imageFacts,
  mayTry,
  noteTry,
  readCover,
  readSearch,
  TRIPS_PER_SEARCH,
  turnDown,
  turnedDown,
  writeCover,
  writeSearch,
  type CoverRequest,
} from "./covers";
import { addDays, datePartOf, daysBetweenYmd, fmtDate, hasValidDatePart, isValidYmd, normalizeDateTime, todayHome } from "./dates";
import { legCities, stayCity } from "./derive";
import {
  BOOKING_TYPES,
  TYPE_LABEL,
  cityFromRouteEnd,
  cityInText,
  cityNameInEnglish,
  describeChanges,
  flightCodeOf,
  renumberService,
  isTransportType,
  normalizeCity,
  normalizeSegmentTitle,
  routeOf,
  sameCity,
  sameReference,
  sameSegmentIdentity,
  type SegmentIdentity,
} from "./identity";
import { buildPackingAdvice, prePackingAdvice, type PackItem } from "./packing";
import { carryDismissals, dismissAuto, dismissDerivedTwins, syncDerived } from "./derived-sync";
import { dateLabelFor, mergeAt, retimeLabel, shiftEnd } from "./labels";
import { deleteMeta, getMeta, parseJson, setMetaValue } from "./meta";
import { isTimeZone, loadSettings, saveSettings } from "./settings";
import { buildReminders, formatDigest, type AutoSaved } from "./reminders";
import { buildGapRescanPrompt, buildScanPrompt, type KnownBooking } from "./scan-prompt";
import {
  aliasRefsOf,
  beginScanRun,
  declineAliasesOf,
  declineBatch,
  digestOf,
  failScanRun,
  finishScanRun,
  loadLedgerView,
  noteDailyAttempt,
  noteDelivered,
  overruleCancellations,
  processedMessageIds,
  wasDelivered,
  pruneLedger,
  readScanHealth,
  recordLedger,
  type LedgerEntry,
  type ScanOrigin,
} from "./scan-state";
import * as schema from "./schema";
import { LANGS, TEMP_UNITS, inEveryLang, locale, plural, temp, tr } from "./i18n";
import { APP_VERSION, cleanNotes, isNewer, updateMessage, type Release } from "./version";

// ---------- shared shapes ----------

const bookingTypeEnum = z.enum(BOOKING_TYPES);

// A return leg's price given as "see the outbound leg": not a price.
const PRICE_ELSEWHERE_RE = /见去程|see (?:the )?outbound/i;

const voucherShape = z.object({
  id: z.number(),
  segmentId: z.number(),
  blobKey: z.string().nullable(),
  assetKey: z.string().nullable(),
  url: z.string().nullable(),
  contentType: z.string(),
  label: z.string(),
  source: z.string(),
});

const noteAttachmentShape = z.object({
  url: z.string().nullable(),
  contentType: z.string(),
  label: z.string(),
});

const appendedNoteShape = z.object({
  id: z.number(),
  text: z.string(),
  date: z.string().nullable(),
  attachments: z.array(noteAttachmentShape),
  createdAt: z.string(),
});

const tripNoteShape = appendedNoteShape.extend({
  segmentId: z.number().nullable(),
  segmentTitle: z.string().nullable(),
});

const segmentShape = z.object({
  id: z.number(),
  tripId: z.number(),
  type: z.string(),
  title: z.string(),
  subtitle: z.string(),
  startAt: z.string(),
  endAt: z.string().nullable(),
  dateLabel: z.string(),
  startLabel: z.string(),
  endLabel: z.string(),
  address: z.string().nullable(),
  bookingRef: z.string().nullable(),
  provider: z.string(),
  priceText: z.string().nullable(),
  detailText: z.string(),
  alertText: z.string().nullable(),
  source: z.string(),
  sourceMessageId: z.string().nullable(),
  userNote: z.string().nullable(),
  isPlan: z.boolean(),
  sortOrder: z.number(),
  // "cancelled" bookings are returned apart from the itinerary (see
  // tripShape.cancelledSegments).
  status: z.string(),
  // What a later email changed or cancelled; `changePending` is true until
  // the user has acknowledged it.
  changeNote: z.string().nullable(),
  changePending: z.boolean(),
  sourceSender: z.string().nullable(),
  sourceSubject: z.string().nullable(),
  sourceDate: z.string().nullable(),
  city: z.string(),
  fromCity: z.string(),
  toCity: z.string(),
  cancelBy: z.string().nullable(),
  // True for a "missing booking" card the app derived from the bookings.
  isAuto: z.boolean(),
  // On a "missing" card: what is missing — a leg ("leg") or nights ("stay").
  gapKind: z.string().nullable(),
  vouchers: z.array(voucherShape),
  appendedNotes: z.array(appendedNoteShape),
});

const checklistShape = z.object({
  id: z.number(),
  tripId: z.number(),
  label: z.string(),
  detail: z.string(),
  dueLabel: z.string(),
  dueDate: z.string().nullable(),
  category: z.string(),
  isDone: z.boolean(),
  sortOrder: z.number(),
  // True for an item derived from the bookings (check-in, a deadline…);
  // segmentId is the booking it is about.
  isAuto: z.boolean(),
  segmentId: z.number().nullable(),
});

// On-trip spending jotted down while travelling .
const expenseShape = z.object({
  id: z.number(),
  tripId: z.number(),
  date: z.string(),
  label: z.string(),
  amount: z.number(),
  currency: z.string(),
  category: z.string(),
  createdAt: z.string(),
});

const tripShape = z.object({
  id: z.number(),
  title: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  summary: z.string(),
  // A photo of its destination or of a place in its own guide; an
  // illustration only when no photo could be found.
  cover: z.object({ url: z.string(), name: z.string(), illustration: z.boolean() }).nullable(),
  coverSearching: z.boolean(),
  status: z.string(),
  origin: z.string(),
  destinations: z.array(z.string()),
  partySize: z.number(),
  budgetText: z.string().nullable(),
  transportPref: z.string(),
  bookingDone: z.number(),
  bookingTotal: z.number(),
  segments: z.array(segmentShape),
  // Bookings a later email cancelled: kept (so the old confirmation is not
  // imported again) and listed apart from the itinerary.
  cancelledSegments: z.array(segmentShape),
  checklist: z.array(checklistShape),
  notes: z.array(tripNoteShape),
  expenses: z.array(expenseShape),
});

type SegmentRow = typeof schema.segments.$inferSelect;
type ChecklistRow = typeof schema.checklistItems.$inferSelect;

type VoucherView = {
  id: number;
  segmentId: number;
  blobKey: string | null;
  assetKey: string | null;
  url: string | null;
  contentType: string;
  label: string;
  source: string;
};

type AppendedNoteView = z.infer<typeof appendedNoteShape>;

function toSegment(r: SegmentRow, vouchers: VoucherView[] = [], appendedNotes: AppendedNoteView[] = []) {
  return {
    id: r.id,
    tripId: r.tripId,
    type: r.type,
    title: r.title,
    subtitle: r.subtitle,
    startAt: r.startAt,
    endAt: r.endAt,
    dateLabel: r.dateLabel,
    startLabel: r.startLabel,
    endLabel: r.endLabel,
    address: r.address,
    bookingRef: r.bookingRef,
    provider: r.provider,
    priceText: r.priceText,
    detailText: r.detailText,
    alertText: r.alertText,
    source: r.source,
    sourceMessageId: r.sourceMessageId,
    userNote: r.userNote,
    isPlan: r.isPlan ?? false,
    sortOrder: r.sortOrder,
    status: r.status ?? "confirmed",
    changeNote: r.changeNote ?? null,
    changePending: r.changedAt != null,
    sourceSender: r.sourceSender ?? null,
    sourceSubject: r.sourceSubject ?? null,
    sourceDate: r.sourceDate ?? null,
    city: r.city ?? "",
    fromCity: r.fromCity ?? "",
    toCity: r.toCity ?? "",
    cancelBy: r.cancelBy ?? null,
    isAuto: r.autoKey != null,
    gapKind: r.type === "gap" ? ((r.autoKey ?? "").startsWith("gap:stay:") ? "stay" : "leg") : null,
    vouchers,
    appendedNotes,
  };
}

type NoteAttachmentStored = { blobKey: string; contentType: string; label: string };

function parseNoteAttachments(raw: string): NoteAttachmentStored[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter(
      (a): a is NoteAttachmentStored =>
        a != null && typeof a === "object" && typeof (a as NoteAttachmentStored).blobKey === "string",
    );
  } catch {
    return [];
  }
}

async function loadNoteViews(ctx: Ctx): Promise<Map<number, z.infer<typeof tripNoteShape>[]>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.tripNotes).orderBy(asc(schema.tripNotes.id));
  const segRows = await db.select().from(schema.segments);
  const segTitle = new Map(segRows.map((s) => [s.id, s.title]));
  const map = new Map<number, z.infer<typeof tripNoteShape>[]>();
  for (const r of rows) {
    const attachments: z.infer<typeof noteAttachmentShape>[] = [];
    for (const a of parseNoteAttachments(r.attachmentsJson)) {
      let url: string | null = null;
      try {
        url = await ctx.blobs.getUrl(a.blobKey);
      } catch {
        url = null;
      }
      attachments.push({ url, contentType: a.contentType, label: a.label });
    }
    const view: z.infer<typeof tripNoteShape> = {
      id: r.id,
      text: r.text,
      date: r.date,
      attachments,
      createdAt: r.createdAt.toISOString(),
      segmentId: r.segmentId,
      segmentTitle: r.segmentId != null ? (segTitle.get(r.segmentId) ?? null) : null,
    };
    const list = map.get(r.tripId) ?? [];
    list.push(view);
    map.set(r.tripId, list);
  }
  return map;
}

// ---------- vouchers  ----------
// A segment can carry the original credential image/PDF (boarding pass,
// train e-ticket, event ticket) next to the extracted text, so the user can
// open it full-size at the gate and have it scanned. Runtime uploads and
// email attachments live in ctx.blobs; one user-supplied original shipped
// with the artifact is referenced by assetKey and resolved by the client.

// Accepts a data URL or bare base64, standard or base64url (Gmail delivers
// attachments as base64url), with or without padding and line breaks.
// Throws only on genuinely malformed input.
function decodeBase64(data: string): Uint8Array {
  let clean = (data.includes(",") ? (data.split(",").pop() ?? "") : data).replace(/\s+/g, "");
  clean = clean.replace(/-/g, "+").replace(/_/g, "/");
  const rem = clean.length % 4;
  if (rem === 2) clean += "==";
  else if (rem === 3) clean += "=";
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// ---------- inference image normalization ----------
// ctx.inference.complete only accepts JPEG/PNG vision inputs, and a raw
// phone screenshot can defeat it before the model ever sees the picture:
// iPhone screenshots arrive as full-resolution PNGs (commonly 1320x2868,
// several MB), HEIC originals keep a non-JPEG/PNG format, and the client
// mime label can disagree with the actual bytes. Every image bound for
// inference therefore goes through the privileged normalizeInferenceImage
// function first (data-URL prefix stripped, base64 validated, real format
// sniffed from the file header, decoded, resized to a bounded edge and
// re-encoded as a bounded JPEG). Failures carry the specific reason (which
// image, claimed vs actual format, decoder code) instead of a bare
// "inference failed".
type NormalizedInferenceImage = {
  dataBase64: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  bytes: number;
  sourceFormat: string;
  sourceBytes: number;
};

class InferenceImageError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "InferenceImageError";
  }
}

async function normalizeInferenceImages(
  ctx: Ctx,
  images: Array<{ dataBase64: string; mimeType: string }>,
): Promise<NormalizedInferenceImage[]> {
  const out: NormalizedInferenceImage[] = [];
  for (const [i, img] of images.entries()) {
    const res = await ctx.executePrivileged(privileged.normalizeInferenceImage, {
      dataBase64: img.dataBase64,
      mimeType: img.mimeType || "image/jpeg",
      index: i,
      lang: locale().lang,
    });
    if (!res.ok) {
      throw new InferenceImageError(res.error || tr(`Image ${i + 1} could not be processed. Please upload it again.`, `第 ${i + 1} 张图片处理失败，请重新上传。`));
    }
    out.push({
      dataBase64: res.dataBase64,
      mimeType: "image/jpeg",
      width: res.width,
      height: res.height,
      bytes: res.bytes,
      sourceFormat: res.sourceFormat,
      sourceBytes: res.sourceBytes,
    });
  }
  return out;
}

function describeNormalizedImages(images: NormalizedInferenceImage[]): string {
  if (images.length === 0) return tr("no images", "无图片");
  return images
    .map((im) => tr(`${im.sourceFormat} ${im.width}×${im.height} JPEG, ${Math.max(1, Math.round(im.bytes / 1024))} KB`, `${im.sourceFormat} ${im.width}×${im.height} JPEG、${Math.max(1, Math.round(im.bytes / 1024))} KB`))
    .join(tr("; ", "；"));
}

function inferenceErrorMessage(e: unknown, images: NormalizedInferenceImage[]): string {
  if (e instanceof InferenceImageError) return tr(`Image could not be processed — ${e.message}`, `图片处理失败 — ${e.message}`);
  if (InferenceSchemaError.is(e)) {
    const issues = e.issues
      .slice(0, 3)
      .map((issue) => tr(`${issue.path.length > 0 ? issue.path.join(".") : "result"}: ${issue.message}`, `${issue.path.length > 0 ? issue.path.join(".") : "结果"}：${issue.message}`))
      .join(tr("; ", "；"));
    return tr(`The result did not have the expected format (${issues || "unexpected structure"}). Please try again or use a clearer screenshot.`, `识别结果格式校验失败（${issues || "结构不符合要求"}），请重试一次或更换一张更清晰的截图。`);
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/web artifact inference failed/i.test(msg)) {
    return tr(`The AI service did not accept this request (images sent: ${describeNormalizedImages(images)}; it gave no further reason). Please try again in a moment; if it still fails, try another screenshot.`, `推理服务未接受本次请求（已提交图片：${describeNormalizedImages(images)}；服务未返回更具体的原因）。请稍后重试一次；若仍失败，请换一张截图再试。`);
  }
  return msg || tr("Could not read it", "识别失败");
}

function voucherExt(contentType: string): string {
  if (contentType === "image/png") return "png";
  if (contentType === "application/pdf") return "pdf";
  if (contentType === "image/webp") return "webp";
  return "jpg";
}

const voucherInputShape = z.object({
  dataBase64: z.string().min(1),
  mimeType: z.string().default("image/jpeg"),
  label: z.string().default(""),
});
type VoucherInput = z.infer<typeof voucherInputShape>;

// Never throws: a voucher that cannot be decoded or stored is skipped
// (returns false) so it can never abort an import halfway through its
// writes. Returns true when stored or already present.
async function storeVoucher(
  ctx: Ctx,
  segmentId: number,
  input: VoucherInput,
  source: "email" | "upload" | "manual",
): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  const contentType = input.mimeType || "image/jpeg";
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(input.dataBase64);
  } catch {
    return false;
  }
  if (bytes.length < 16) return false;
  // Dedupe: same segment + same size + same type already stored → skip.
  const existing = await db.select().from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, segmentId));
  if (existing.some((v) => v.sizeBytes === bytes.length && v.contentType === contentType && v.blobKey != null)) return true;
  const key = `vouchers/segment-${segmentId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${voucherExt(contentType)}`;
  try {
    await ctx.blobs.put(key, bytes, { contentType });
  } catch {
    return false;
  }
  const maxSort = existing.reduce((m, v) => Math.max(m, v.sortOrder), 0);
  await db.insert(schema.segmentVouchers).values({
    segmentId,
    blobKey: key,
    assetKey: null,
    contentType,
    label: input.label.trim() || tr("Original voucher (QR code / barcode)", "凭证原图（二维码/条码）"),
    source,
    sizeBytes: bytes.length,
    sortOrder: maxSort + 10,
  });
  return true;
}

async function loadVoucherViews(ctx: Ctx): Promise<Map<number, VoucherView[]>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.segmentVouchers).orderBy(asc(schema.segmentVouchers.sortOrder));
  const map = new Map<number, VoucherView[]>();
  for (const r of rows) {
    let url: string | null = null;
    if (r.blobKey) {
      try {
        url = await ctx.blobs.getUrl(r.blobKey);
      } catch {
        url = null;
      }
    }
    const view: VoucherView = {
      id: r.id,
      segmentId: r.segmentId,
      blobKey: r.blobKey,
      assetKey: r.assetKey,
      url,
      contentType: r.contentType,
      label: r.label,
      source: r.source,
    };
    const list = map.get(r.segmentId) ?? [];
    list.push(view);
    map.set(r.segmentId, list);
  }
  return map;
}

function toChecklist(r: ChecklistRow) {
  return {
    id: r.id,
    tripId: r.tripId,
    label: r.label,
    detail: r.detail,
    dueLabel: r.dueLabel,
    dueDate: r.dueDate,
    category: r.category,
    isDone: r.isDone,
    sortOrder: r.sortOrder,
    isAuto: r.autoKey != null,
    segmentId: r.segmentId ?? null,
  };
}

// ---------- weather & packing ----------

type Destination = {
  key: string;
  label: string;
  stayLabel: string;
  stayStart: string;
  stayEnd: string;
  query: string;
};

type WeatherTrip = { id: number; title: string; startDate: string; endDate: string; destinationsJson?: string | null };

// Where a trip stays, for weather: one entry per city slept in (stays in
// the same city merged), plus the city it leaves from on the day of
// departure. A trip with no stay recorded yet uses where its legs land, and
// failing that the destinations typed when it was created.
// What to ask the weather service for a stay. A street address is more than
// it needs and more than some lookups resolve: an address that opens with a
// street line is asked from its city on ("Québec City, QC, G1R2B5 Canada");
// one that is already city and region is asked as it is; anything else —
// a Chinese address, a bare street — by the city's English name.
function weatherQueryForStay(address: string | null, city: string): string {
  const text = (address ?? "").trim();
  const parts = text.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
  const first = parts[0] ?? "";
  if (text !== "" && !/[一-鿿]/.test(text)) {
    if (parts.length >= 3 && /\d/.test(first)) return parts.slice(1).join(", ");
    if (parts.length >= 2 && !/\d/.test(first)) return parts.join(", ");
  }
  return cityNameInEnglish(city) || text;
}

function destinationsForTrip(t: WeatherTrip, segs: SegmentRow[]): Destination[] {
  const mine = segs
    .filter((s) => s.tripId === t.id && s.status !== "cancelled" && s.type !== "gap" && hasValidDatePart(s.startAt))
    .sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : a.id - b.id));
  const out: Destination[] = [];
  const add = (city: string, query: string, start: string, end: string): void => {
    const key = `city-${normalizeCity(city) || city}`;
    const existing = out.find((d) => d.key === key);
    if (existing) {
      if (start < existing.stayStart) existing.stayStart = start;
      if (end > existing.stayEnd) existing.stayEnd = end;
    } else {
      out.push({ key, label: city, stayLabel: "", stayStart: start, stayEnd: end, query });
    }
  };
  for (const h of mine.filter((s) => s.type === "hotel")) {
    // A plan card for a stay is titled "<city> stay" / "<城市> 住宿".
    const city = stayCity(h) || (h.isPlan ? h.title.replace(/\s*(?:住宿| stay)$/, "").trim() : "") || h.title;
    const start = datePartOf(h.startAt);
    add(city, weatherQueryForStay(h.address, city), start, datePartOf(h.endAt) || start);
  }
  const legs = mine.filter((s) => isTransportType(s.type));
  const firstLeg = legs[0];
  const home = firstLeg ? legCities(firstLeg).from : "";
  if (out.length === 0) {
    const tripEnd = isValidYmd(t.endDate) ? t.endDate : "";
    legs.forEach((leg, i) => {
      const to = legCities(leg).to;
      if (!to || sameCity(to, home)) return;
      const arrive = datePartOf(leg.endAt) || datePartOf(leg.startAt);
      const next = legs[i + 1];
      const leave = next ? datePartOf(next.startAt) : tripEnd && tripEnd >= arrive ? tripEnd : arrive;
      add(to, cityNameInEnglish(to), arrive, leave >= arrive ? leave : arrive);
    });
  }
  if (out.length === 0 && isValidYmd(t.startDate) && isValidYmd(t.endDate)) {
    for (const name of parseJsonArray<unknown>(t.destinationsJson ?? "[]")) {
      if (typeof name === "string" && name.trim()) add(name.trim(), cityNameInEnglish(name), t.startDate, t.endDate);
    }
  }
  for (const d of out) {
    const nights = daysBetweenYmd(d.stayStart, d.stayEnd);
    d.stayLabel = nights > 0 ? tr(`${fmtDate(d.stayStart)} – ${fmtDate(d.stayEnd)} · ${nights} night${plural(nights)}`, `${fmtDate(d.stayStart)} – ${fmtDate(d.stayEnd)} · 住 ${nights} 晚`) : fmtDate(d.stayStart);
  }
  const stays = out.slice(0, 5);
  if (firstLeg && home && !stays.some((d) => sameCity(d.label, home))) {
    const day = datePartOf(firstLeg.startAt);
    stays.push({ key: `depart-${normalizeCity(home) || home}`, label: tr(`${home} · departure day`, `${home} · 出发日`), stayLabel: tr(`Departs ${fmtDate(day)}`, `${fmtDate(day)} 出发`), stayStart: day, stayEnd: day, query: cityNameInEnglish(home) });
  }
  return stays;
}

type ForecastDay = {
  date: string | null;
  summary: string | null;
  high: number | null;
  low: number | null;
  precipitationChance: number | null;
};

type SnapshotRow = typeof schema.weatherSnapshots.$inferSelect;

function parseJsonArray<T>(raw: string): T[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function toSnapshot(r: SnapshotRow) {
  return {
    id: r.id,
    tripId: r.tripId,
    cityKey: r.cityKey,
    cityLabel: r.cityLabel,
    stayLabel: r.stayLabel,
    location: r.location,
    summary: r.summary,
    currentDesc: r.currentDesc,
    currentTemp: r.currentTemp,
    tempUnit: r.tempUnit,
    currentHigh: r.currentHigh,
    currentLow: r.currentLow,
    alerts: parseJsonArray<string>(r.alertsJson),
    forecast: parseJsonArray<ForecastDay>(r.forecastJson),
    tripDays: parseJsonArray<ForecastDay>(r.tripDaysJson),
    sources: parseJsonArray<{ title: string; url: string }>(r.sourcesJson),
    fetchedAt: r.fetchedAt.toISOString(),
  };
}

const packingItemShape = z.object({ label: z.string(), detail: z.string(), level: z.string() });

// Clothing advice from the forecast days that overlap the trip; before any
// forecast reaches it, a plain "decide later" list (never a guessed season).
function packingFor(snapshots: Array<ReturnType<typeof toSnapshot>>): PackItem[] {
  const days = snapshots.flatMap((s) =>
    s.tripDays.map((d) => ({ city: s.cityLabel, high: d.high, low: d.low, summary: d.summary, precipitationChance: d.precipitationChance })),
  );
  return days.length > 0 ? buildPackingAdvice(days) : prePackingAdvice();
}

async function ensureWeatherSetup(ctx: Ctx, trip: { id: number; title: string; startDate: string }): Promise<void> {
  if (!isValidYmd(trip.startDate)) return;
  const db = ctx.db<typeof schema>();
  const mainDate = addDays(trip.startDate, -3);
  const recheckDate = addDays(trip.startDate, -1);
  const existing = await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, trip.id));
  // A trip that has already begun gets no new "before departure" reminders.
  const today = todayHome();
  const started = trip.startDate < today;
  type Spec = { label: string; detail: string; dueLabel: string; dueDate: string; sortOrder: number };
  const specsNow = (): Spec[] => [
    {
      label: tr("3 days before departure: weather and what to wear", "出发前 3 天：天气与穿衣主提醒"),
      detail: tr(`${fmtDate(mainDate)} 09:00 get the forecast and settle the packing list`, `${fmtDate(mainDate)} 09:00 获取预报并确定行装清单`),
      dueLabel: tr(`${fmtDate(mainDate)} 09:00 main reminder`, `${fmtDate(mainDate)} 09:00 主提醒`),
      dueDate: mainDate,
      sortOrder: 45,
    },
    {
      label: tr("1 day before departure: check the forecast again", "出发前 1 天：天气预报复查"),
      detail: tr(`${fmtDate(recheckDate)} 09:00 check again · reminds you only if something changed`, `${fmtDate(recheckDate)} 09:00 复查 · 仅实质变化时提醒`),
      dueLabel: tr(`${fmtDate(recheckDate)} 09:00 check again`, `${fmtDate(recheckDate)} 09:00 复查`),
      dueDate: recheckDate,
      sortOrder: 55,
    },
  ];
  const specs = specsNow();
  // The reminder may have been written while the app was in another language.
  const labelsOf = specs.map((_, i) => inEveryLang(() => specsNow()[i]?.label ?? ""));
  const rows: Array<typeof schema.checklistItems.$inferInsert> = [];
  for (const [i, spec] of specs.entries()) {
    const item = existing.find((c) => labelsOf[i]?.includes(c.label));
    if (item) {
      // The departure date moved (an import expanded the trip, a plan was
      // edited): an open reminder follows it instead of keeping the old date.
      if (!item.isDone && item.category === "weather" && (item.dueDate !== spec.dueDate || item.label !== spec.label)) {
        await db
          .update(schema.checklistItems)
          .set({ label: spec.label, dueDate: spec.dueDate, dueLabel: spec.dueLabel, detail: spec.detail })
          .where(eq(schema.checklistItems.id, item.id));
      }
    } else if (!started && spec.dueDate >= today) {
      // A trip found a day or two before it leaves gets no reminder dated
      // in the past.
      rows.push({ tripId: trip.id, category: "weather", ...spec });
    }
  }
  if (rows.length > 0) await db.insert(schema.checklistItems).values(rows);
}

function toCelsius(v: number | null | undefined, unit: string): number | null {
  if (v == null) return null;
  if (/f/i.test(unit) && !/c/i.test(unit)) return Math.round(((v - 32) * 5) / 9);
  return v;
}

// A snapshot stored under another key for the same city (cities used to be
// keyed per hotel, or by fixed names) stands for that city.
function snapshotForDestination(dest: Destination, snapshots: SnapshotRow[]): SnapshotRow | undefined {
  const newestFirst = [...snapshots].sort((a, b) => b.fetchedAt.getTime() - a.fetchedAt.getTime());
  return newestFirst.find((s) => s.cityKey === dest.key) ?? newestFirst.find((s) => s.cityLabel === dest.label || sameCity(s.cityLabel, dest.label));
}

async function fetchAndStoreWeather(ctx: Ctx, trip: WeatherTrip, segs: SegmentRow[]) {
  const db = ctx.db<typeof schema>();
  const dests = destinationsForTrip(trip, segs);
  // Forecasts stored under an older key move to the city's current one, so
  // a lookup that fails below leaves the last good forecast in place.
  const stored = await db.select().from(schema.weatherSnapshots).where(eq(schema.weatherSnapshots.tripId, trip.id));
  for (const dest of dests) {
    const standIn = snapshotForDestination(dest, stored);
    if (standIn && standIn.cityKey !== dest.key) {
      await db.update(schema.weatherSnapshots).set({ cityKey: dest.key }).where(eq(schema.weatherSnapshots.id, standIn.id));
      standIn.cityKey = dest.key;
    }
  }
  let fetched = 0;
  let failed = 0;
  let inRange = false;
  const errors: string[] = [];
  const results = await Promise.allSettled(dests.map((dest) => ctx.tool.weather(dest.query)));
  for (const [idx, settled] of results.entries()) {
    const dest = dests[idx];
    if (!dest) continue;
    try {
      if (settled.status === "rejected") throw settled.reason instanceof Error ? settled.reason : new Error(tr("lookup failed", "查询失败"));
      const c = settled.value.content;
      const unit = c.conditions?.unit ?? "";
      // Upstream prose summaries quote temperatures in °F ("Highs in the mid
      // 50s", "high near 28"): strip those phrases so the text never
      // contradicts the °C numbers, keep the first sentence for display, and
      // carry precipitation mentioned in LATER sentences ("…. Snow likely.")
      // so the packing advice still sees it.
      const conditionOnly = (s: string | null | undefined): string | null => {
        if (!s) return null;
        const noTemps = s
          .replace(/,?\s*(?:with\s+)?(?:a\s+)?(?:highs?|lows?)\s+(?:near|around|of|in\s+the\s+(?:lower|low|mid|middle|upper|high)?)\s*-?\d+s?(?:\s*(?:°|degrees?)\s*F?)?/gi, "")
          .replace(/\s{2,}/g, " ");
        const first = noTemps.split(".")[0]?.trim().replace(/[,;]\s*$/, "");
        if (!first) return null;
        const extras: string[] = [];
        if (/snow|blizzard|flurr/i.test(s) && !/snow|blizzard|flurr/i.test(first)) extras.push(tr("snow", "有雪"));
        if (/rain|shower/i.test(s) && !/rain|shower/i.test(first)) extras.push(tr("rain", "有雨"));
        return tr(`${first}${extras.length ? ` (forecast: ${extras.join(", ")})` : ""}`, `${first}${extras.length ? `（预报${extras.join("、")}）` : ""}`);
      };
      const forecast: ForecastDay[] = (c.forecast_days ?? []).map((d) => ({
        date: d.date ? d.date.slice(0, 10) : null,
        summary: conditionOnly(d.summary),
        high: toCelsius(d.high, unit),
        low: toCelsius(d.low, unit),
        precipitationChance: d.precipitation_chance ?? null,
      }));
      const tripDays = forecast.filter((d) => d.date != null && d.date >= dest.stayStart && d.date <= dest.stayEnd);
      if (tripDays.length > 0) inRange = true;
      const nowC = toCelsius(c.conditions?.temperature, unit);
      const nowText = nowC != null ? temp(nowC) : "—";
      await db.delete(schema.weatherSnapshots).where(and(eq(schema.weatherSnapshots.cityKey, dest.key), eq(schema.weatherSnapshots.tripId, trip.id)));
      await db.insert(schema.weatherSnapshots).values({
        tripId: trip.id,
        cityKey: dest.key,
        cityLabel: dest.label,
        stayLabel: dest.stayLabel,
        query: dest.query,
        location: c.location ?? dest.label,
        summary: tr(
          `${c.location ?? dest.label} now ${c.conditions?.description ?? ""} ${nowText} · ${forecast.length}-day forecast loaded`,
          `${c.location ?? dest.label} 当前 ${c.conditions?.description ?? ""} ${nowText} · 已获取 ${forecast.length} 天预报`,
        ),
        currentDesc: c.conditions?.description ?? "",
        currentTemp: toCelsius(c.conditions?.temperature, unit),
        tempUnit: "°C",
        currentHigh: toCelsius(c.conditions?.high, unit),
        currentLow: toCelsius(c.conditions?.low, unit),
        alertsJson: JSON.stringify(c.alerts ?? []),
        forecastJson: JSON.stringify(forecast),
        sourcesJson: JSON.stringify(c.sources ?? []),
        tripDaysJson: JSON.stringify(tripDays),
      });
      fetched += 1;
    } catch (e) {
      failed += 1;
      errors.push(tr(`${dest.label}: ${e instanceof Error ? e.message : "lookup failed"}`, `${dest.label}：${e instanceof Error ? e.message : "查询失败"}`));
    }
  }
  // Snapshots of cities this trip no longer stays in (a plan hotel replaced
  // by the booked one, a deleted hotel) are dropped, not shown forever.
  const currentKeys = dests.map((d) => d.key);
  if (currentKeys.length > 0) {
    await db
      .delete(schema.weatherSnapshots)
      .where(and(eq(schema.weatherSnapshots.tripId, trip.id), notInArray(schema.weatherSnapshots.cityKey, currentKeys)));
  }
  const nowIso = new Date().toISOString();
  const status =
    dests.length === 0
      ? tr("No city to look up yet (the trip has no stay or transport)", "暂无可查询的城市（行程里还没有住宿或交通）")
      : fetched > 0
        ? tr(`${fetched} cit${plural(fetched, "y", "ies")} updated${failed ? `, ${failed} failed` : ""}${inRange ? " · covers the trip dates" : " · trip dates are beyond the forecast range"}`, `已更新 ${fetched} 个城市${failed ? `，${failed} 个失败` : ""}${inRange ? " · 已覆盖行程日期" : " · 行程日期尚不在预报范围内"}`)
        : tr(`Weather lookup failed: ${errors.join("; ") || "unknown reason"}`, `天气查询失败：${errors.join("；") || "未知原因"}`);
  // Per-trip status: refreshing one trip never rewrites another trip's line.
  await setMetaValue(ctx, `weather_last_fetch_at_${trip.id}`, nowIso);
  await setMetaValue(ctx, `weather_status_${trip.id}`, status);
  return { fetched, failed, inRange, status };
}

function buildWeatherBlock(
  trip: WeatherTrip,
  allSnapshots: SnapshotRow[],
  metaMap: Map<string, string>,
  segs: SegmentRow[] = [],
) {
  const today = todayHome();
  const windowStart = addDays(trip.startDate, -3);
  const windowEnd = addDays(trip.startDate, -1);
  const daysUntilTrip = daysBetweenYmd(today, trip.startDate);
  const daysUntilWindow = daysBetweenYmd(today, windowStart);
  const phase = daysUntilTrip < 0 ? "after_start" : today >= windowStart && today <= addDays(trip.startDate, 0) ? "in_window" : "before_window";
  const mine = allSnapshots.filter((s) => s.tripId === trip.id);
  const dests = destinationsForTrip(trip, segs);
  // Only snapshots of cities the trip currently stays in (stale ones from a
  // replaced / deleted hotel never linger in the card or the packing list).
  // A snapshot fetched before cities were keyed by name is matched by its
  // label and shown under the city's current key — the page pairs a city
  // with its forecast by key — so it does not vanish until the next refresh.
  const finalSnapshots = dests.flatMap((d) => {
    const snapshot = snapshotForDestination(d, mine);
    return snapshot ? [{ ...toSnapshot(snapshot), cityKey: d.key }] : [];
  });
  const packing = packingFor(finalSnapshots);
  const hasTripForecast = finalSnapshots.some((s) => s.tripDays.length > 0);
  return {
    tripId: trip.id,
    phase,
    daysUntilTrip,
    daysUntilWindow,
    windowStart,
    windowEnd,
    mainReminderLabel: tr(`${fmtDate(windowStart)} 09:00 main reminder`, `${fmtDate(windowStart)} 09:00 主提醒`),
    recheckLabel: tr(`${fmtDate(windowEnd)} 09:00 check again`, `${fmtDate(windowEnd)} 09:00 复查`),
    hasTripForecast,
    seasonalHeadline: tr("Pack according to the forecast before you leave", "出发前根据预报准备行装"),
    seasonalDetail: tr("Forecasts reach the trip about 10 days before departure", "预报约出发前 10 天覆盖行程日期"),
    packing,
    snapshots: finalSnapshots,
    destinations: dests.map((d) => ({ key: d.key, label: d.label, stayLabel: d.stayLabel })),
    // Fetch status is stored per trip.
    lastFetchedAt: metaMap.get(`weather_last_fetch_at_${trip.id}`) ?? null,
    status: metaMap.get(`weather_status_${trip.id}`) ?? null,
  };
}

const forecastDayShape = z.object({
  date: z.string().nullable(),
  summary: z.string().nullable(),
  high: z.number().nullable(),
  low: z.number().nullable(),
  precipitationChance: z.number().nullable(),
});
const snapshotShape = z.object({
  id: z.number(),
  tripId: z.number(),
  cityKey: z.string(),
  cityLabel: z.string(),
  stayLabel: z.string(),
  location: z.string(),
  summary: z.string(),
  currentDesc: z.string(),
  currentTemp: z.number().nullable(),
  tempUnit: z.string(),
  currentHigh: z.number().nullable(),
  currentLow: z.number().nullable(),
  alerts: z.array(z.string()),
  forecast: z.array(forecastDayShape),
  tripDays: z.array(forecastDayShape),
  sources: z.array(z.object({ title: z.string(), url: z.string() })),
  fetchedAt: z.string(),
});
const weatherShape = z.object({
  tripId: z.number(),
  phase: z.string(),
  daysUntilTrip: z.number(),
  daysUntilWindow: z.number(),
  windowStart: z.string(),
  windowEnd: z.string(),
  mainReminderLabel: z.string(),
  recheckLabel: z.string(),
  hasTripForecast: z.boolean(),
  seasonalHeadline: z.string(),
  seasonalDetail: z.string(),
  packing: z.array(packingItemShape),
  snapshots: z.array(snapshotShape),
  destinations: z.array(z.object({ key: z.string(), label: z.string(), stayLabel: z.string() })),
  lastFetchedAt: z.string().nullable(),
  status: z.string().nullable(),
});

const scanPreviewItemShape = z.object({
  index: z.number(),
  title: z.string(),
  type: z.string(),
  // confirmation / change / cancellation, as the email states it.
  kind: z.string(),
  startAt: z.string(),
  dateLabel: z.string(),
  // add / fill / update / cancel / skip
  status: z.string(),
  reason: z.string(),
  // A planned item this booking turns into a booked one.
  matchesPlan: z.boolean(),
  tripTitle: z.string().nullable(),
  // update: what changes on the stored booking; update / cancel: its title(s).
  changes: z.array(z.object({ label: z.string(), oldValue: z.string(), newValue: z.string() })),
  targetTitles: z.array(z.string()),
  // One line explaining an entry that needs it (a cancellation that leaves
  // the booking in place under its other number).
  note: z.string(),
  // The booking reference the email names: tells two entries about the same
  // hotel or flight apart (a booking made again, the old one cancelled).
  bookingRef: z.string().nullable(),
  // Where it came from, so the user can judge the source before confirming.
  sender: z.string().nullable(),
  subject: z.string().nullable(),
  sentAt: z.string().nullable(),
  messageId: z.string().nullable(),
});

const scanPreviewShape = z.object({
  createdAt: z.string(),
  scopeTripId: z.number().nullable(),
  scopeTitle: z.string().nullable(),
  scopeGapId: z.number().nullable(),
  scopeGapTitle: z.string().nullable(),
  summary: z.string(),
  counts: z.object({ add: z.number(), fill: z.number(), update: z.number(), cancel: z.number(), skip: z.number() }),
  items: z.array(scanPreviewItemShape),
});

const lastImportShape = z.object({
  id: z.number(),
  kind: z.string(),
  summary: z.string(),
  added: z.number(),
  filled: z.number(),
  skipped: z.number(),
  updated: z.number(),
  cancelled: z.number(),
  notes: z.number(),
  undone: z.boolean(),
  // Saved by a scan without asking, and what it brought in (still there).
  auto: z.boolean(),
  titles: z.array(z.string()),
  createdAt: z.string(),
});

const reminderShape = z.object({
  key: z.string(),
  tripId: z.number(),
  tripTitle: z.string(),
  // change / cancelled / deadline / prepare / weather / gap / plan / departure
  kind: z.string(),
  // overdue / today / soon / later
  urgency: z.string(),
  title: z.string(),
  detail: z.string(),
  date: z.string().nullable(),
  segmentId: z.number().nullable(),
  checklistId: z.number().nullable(),
});

const scanHealthShape = z.object({
  // idle / running / stalled
  state: z.string(),
  startedAt: z.string().nullable(),
  origin: z.string().nullable(),
  label: z.string().nullable(),
  lastOkAt: z.string().nullable(),
  lastDailyOkAt: z.string().nullable(),
  problem: z.string().nullable(),
});

const settingsShape = z.object({
  lang: z.enum(LANGS),
  homeZone: z.string().nullable(),
  homeCity: z.string(),
  tempUnit: z.enum(TEMP_UNITS).nullable(),
  autoSave: z.boolean(),
  autoPictures: z.boolean(),
});

// This app's version, and the newer one the last weekly look found.
const appShape = z.object({ version: z.string(), latest: z.object({ version: z.string(), notes: z.array(z.string()) }).nullable() });

const dashboardResponse = z.object({
  settings: settingsShape,
  app: appShape,
  trips: z.array(tripShape),
  weather: weatherShape.nullable(),
  weathers: z.array(weatherShape),
  lastSyncedAt: z.string().nullable(),
  syncSummary: z.string().nullable(),
  refreshStatus: z.string().nullable(),
  scanPreview: scanPreviewShape.nullable(),
  lastImport: lastImportShape.nullable(),
  // What needs attention now or in the next few days, across all trips.
  reminders: z.array(reminderShape),
  // Whether a mailbox scan is running and whether scans are healthy.
  scan: scanHealthShape,
});

// Write-time text hygiene: a scan sometimes narrates where a fact came from
// ("Source: …", "来源：…") at the end of a detail. That is noise on the card;
// drop it.
function stripProvenance(detail: string): string {
  let out = detail;
  const srcIdx = out.search(/来源：|(?<=^|[.;·]\s*)Source: /);
  if (srcIdx >= 0) out = out.slice(0, srcIdx);
  out = out.replace(/电子登车牌带二维码：本段已挂凭证原图，乘车时点开大图出示扫码。?/g, "");
  return out.replace(/[·。；\s]+$/u, "").trim();
}

// Import-batch accounting must describe the segments that still exist.
// Batches record the ids they created, but later cleanups (duplicate repair,
// trip deletion, single-segment deletion, undo of another batch) can remove
// some of those segments without touching the batch row, leaving the stored
// counts — and the "新增 N" written into the batch summary and the home
// status line — permanently overstated. Reconcile idempotently: drop dead
// ids from the payload and take the shortfall out of the counts (added
// first, then filled). Undo keeps working off the same payload: restoring
// a segment that no longer exists is already a no-op there, and snapshots
// (updated / gap rows) are untouched.
async function reconcileImportBatchCounts(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const segRows = await db.select({ id: schema.segments.id }).from(schema.segments);
  const existing = new Set(segRows.map((r) => r.id));
  const batchRows = await db.select().from(schema.importBatches);
  const touchedCounts = new Map<number, { added: number; filled: number; skipped: number }>();
  let latestOverallId = -1;
  for (const b of batchRows) {
    if (b.undone) continue;
    if (b.id > latestOverallId) latestOverallId = b.id;
    let p: BatchPayload;
    try {
      p = { ...emptyBatchPayload(), ...(JSON.parse(b.payload) as BatchPayload) };
    } catch {
      continue;
    }
    const keptIds = p.addedSegmentIds.filter((id) => existing.has(id));
    const missing = p.addedSegmentIds.length - keptIds.length;
    if (missing === 0) continue;
    const missingIds = p.addedSegmentIds.filter((id) => !existing.has(id));
    p.addedSegmentIds = keptIds;
    if (p.filledSegmentIds) {
      // Newer batches record which inserted segments were fills, so the
      // count that matches each vanished segment is the one decremented.
      const filledSet = new Set(p.filledSegmentIds);
      const missingFilled = missingIds.filter((id) => filledSet.has(id)).length;
      p.counts.added = Math.max(0, p.counts.added - (missing - missingFilled));
      p.counts.filled = Math.max(0, p.counts.filled - missingFilled);
      p.filledSegmentIds = p.filledSegmentIds.filter((id) => existing.has(id));
    } else {
      let rest = missing;
      const fromAdded = Math.min(p.counts.added, rest);
      p.counts.added -= fromAdded;
      rest -= fromAdded;
      if (rest > 0) p.counts.filled = Math.max(0, p.counts.filled - rest);
    }
    let summary = b.summary;
    // Written in whichever language the app was set to at the time.
    summary = summary
      .replace(/新增 \d+/, `新增 ${p.counts.added}`)
      .replace(/补充缺失 \d+/, `补充缺失 ${p.counts.filled}`)
      .replace(/\d+( new item| item)s?\b/, `${p.counts.added}$1${plural(p.counts.added)}`)
      .replace(/\d+ new\b(?! item)/, `${p.counts.added} new`)
      .replace(/\d+ filled in\b/, `${p.counts.filled} filled in`);
    await db
      .update(schema.importBatches)
      .set({ payload: JSON.stringify(p), summary })
      .where(eq(schema.importBatches.id, b.id));
    touchedCounts.set(b.id, { added: p.counts.added, filled: p.counts.filled, skipped: p.counts.skipped });
  }
  // The home status line was written from the same counts at confirm time;
  // rewrite it from the reconciled counts when the latest batch is one of
  // the touched ones and the line is one of those "Saved: …" lines.
  const latestTouched = touchedCounts.get(latestOverallId) ?? null;
  if (latestTouched) {
    const metaRows = await db.select().from(schema.meta).where(eq(schema.meta.key, "refresh_status"));
    const current = metaRows[0]?.value ?? "";
    if (current.startsWith("已写入：") || current.startsWith("Saved: ")) {
      const next = tr(`Saved: ${latestTouched.added} new · ${latestTouched.filled} filled in · ${latestTouched.skipped} skipped`, `已写入：新增 ${latestTouched.added} · 补充缺失 ${latestTouched.filled} · 跳过 ${latestTouched.skipped}`);
      if (current !== next) await setMetaValue(ctx, "refresh_status", next);
    }
  }
}

// Orphan sweep: earlier deletion paths (pre-fix undo / partial deletes)
// left rows whose trip no longer exists — guide rows, a whole guide (days +
// stops), checklist rows.
// Those leftovers are invisible in the UI, but they are live seed residue:
// trip ids can be reused by later inserts on some database states, and a
// fresh trip inheriting a deleted trip's id would silently resurrect its
// guide/checklist. Deleting a trip must be final, so every dashboard load
// removes any child row that points at a trip that does not exist. Rows
// belonging to existing trips are never touched.
async function deleteBlobsQuietly(ctx: Ctx, keys: Array<string | null | undefined>): Promise<void> {
  for (const key of new Set(keys.filter((k): k is string => typeof k === "string" && k.length > 0))) {
    try {
      await ctx.blobs.delete(key);
    } catch {
      // Blob already gone — nothing left to free.
    }
  }
}

async function purgeOrphanedTripData(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Every statement compares against the trips / segments that exist at the
  // moment it runs (a subquery, not a list read up front), so a trip created
  // concurrently while this sweep runs never has its fresh children deleted.
  const liveTrips = db.select({ id: schema.trips.id }).from(schema.trips);
  const liveSegs = db.select({ id: schema.segments.id }).from(schema.segments).where(inArray(schema.segments.tripId, liveTrips));
  // Swept rows take their blobs with them (voucher originals, note
  // attachments, guide photos) instead of leaking them forever.
  const deadVouchers = await db
    .select({ blobKey: schema.segmentVouchers.blobKey })
    .from(schema.segmentVouchers)
    .where(notInArray(schema.segmentVouchers.segmentId, liveSegs));
  const deadNotes = await db
    .select({ attachmentsJson: schema.tripNotes.attachmentsJson })
    .from(schema.tripNotes)
    .where(notInArray(schema.tripNotes.tripId, liveTrips));
  const deadStops = await db
    .select({ imageBlobKey: schema.guideStops.imageBlobKey })
    .from(schema.guideStops)
    .where(notInArray(schema.guideStops.tripId, liveTrips));
  await db.delete(schema.segmentVouchers).where(notInArray(schema.segmentVouchers.segmentId, liveSegs));
  await db.delete(schema.tripNotes).where(notInArray(schema.tripNotes.tripId, liveTrips));
  await db.delete(schema.guideStops).where(notInArray(schema.guideStops.tripId, liveTrips));
  await db.delete(schema.guideDays).where(notInArray(schema.guideDays.tripId, liveTrips));
  await db.delete(schema.guideAdjustments).where(notInArray(schema.guideAdjustments.tripId, liveTrips));
  await db.delete(schema.guides).where(notInArray(schema.guides.tripId, liveTrips));
  await db.delete(schema.guidePrefs).where(notInArray(schema.guidePrefs.tripId, liveTrips));
  await db.delete(schema.weatherSnapshots).where(notInArray(schema.weatherSnapshots.tripId, liveTrips));
  await db.delete(schema.checklistItems).where(notInArray(schema.checklistItems.tripId, liveTrips));
  await db.delete(schema.tripExpenses).where(notInArray(schema.tripExpenses.tripId, liveTrips));
  await db.delete(schema.dismissedAuto).where(notInArray(schema.dismissedAuto.tripId, liveTrips));
  await db.delete(schema.segments).where(notInArray(schema.segments.tripId, liveTrips));
  await deleteBlobsQuietly(ctx, [
    ...deadVouchers.map((v) => v.blobKey),
    ...deadNotes.flatMap((n) => parseNoteAttachments(n.attachmentsJson).map((a) => a.blobKey)),
    ...deadStops.map((s) => s.imageBlobKey),
  ]);
  const liveSet = new Set((await liveTrips).map((t) => t.id));
  const metaRows = await db.select().from(schema.meta);
  for (const m of metaRows) {
    const match = m.key.match(/^(guide_adjust_preview_|guide_swap_|guide_gen_started_|guide_img_failed_|weather_status_|weather_last_fetch_at_|trip_briefing_)(\d+)$/);
    if (match && !liveSet.has(Number(match[2]))) {
      await db.delete(schema.meta).where(eq(schema.meta.key, m.key));
    }
    const picture = m.key.match(COVER_META_RE);
    if (picture && !liveSet.has(Number(picture[1]))) await dropCover(ctx, Number(picture[1]));
  }
}

// Trips whose stored dates are not real dates (e.g. "T12:00", written by an
// import whose item had no date) used to make every dashboard load throw.
// Heal them from their segments' valid dates (or the creation day).
async function healInvalidTripDates(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const tripRows = await db.select().from(schema.trips);
  const segRows = await db.select().from(schema.segments);
  const bad = tripRows.filter((t) => !isValidYmd(t.startDate) || !isValidYmd(t.endDate));
  for (const t of bad) {
    const dates = segRows
      .filter((s) => s.tripId === t.id)
      .flatMap((s) => [s.startAt.slice(0, 10), (s.endAt ?? "").slice(0, 10)])
      .filter((d) => isValidYmd(d))
      .sort();
    const fallback = isValidYmd(t.startDate) ? t.startDate : isValidYmd(t.endDate) ? t.endDate : t.createdAt.toISOString().slice(0, 10);
    const start = isValidYmd(t.startDate) ? t.startDate : (dates[0] ?? fallback);
    let end = isValidYmd(t.endDate) ? t.endDate : (dates[dates.length - 1] ?? start);
    if (end < start) end = start;
    await db.update(schema.trips).set({ startDate: start, endDate: end }).where(eq(schema.trips.id, t.id));
    t.startDate = start;
    t.endDate = end;
  }
  // A segment stored without a real date is pinned to its trip's first day
  // and flagged, so it shows up (and can be corrected) instead of breaking
  // day grouping.
  for (const s of segRows) {
    if (hasValidDatePart(s.startAt)) continue;
    const trip = tripRows.find((t) => t.id === s.tripId);
    if (!trip || !isValidYmd(trip.startDate)) continue;
    await db
      .update(schema.segments)
      .set({ startAt: `${trip.startDate}T12:00`, alertText: s.alertText ?? tr("The original date is missing. Please check and correct it.", "原始日期缺失，请核对后修改") })
      .where(eq(schema.segments.id, s.id));
  }
}

function toReminderSegment(s: SegmentRow) {
  return { id: s.id, type: s.type, title: s.title, startAt: s.startAt, dateLabel: s.dateLabel, isPlan: s.isPlan ?? false, status: s.status, changeNote: s.changeNote, changedAt: s.changedAt };
}

// Reminders for every trip that is not over, from the stored rows.
function remindersFor(tripRows: TripRowT[], segRows: SegmentRow[], checkRows: ChecklistRow[], today: string) {
  return buildReminders(
    tripRows.map((t) => {
      const mine = segRows.filter((s) => s.tripId === t.id);
      return {
        id: t.id,
        title: t.title,
        startDate: t.startDate,
        endDate: t.endDate,
        segments: mine.filter((s) => s.status !== "cancelled").map(toReminderSegment),
        cancelledSegments: mine.filter((s) => s.status === "cancelled").map(toReminderSegment),
        checklist: checkRows
          .filter((c) => c.tripId === t.id)
          .map((c) => ({ id: c.id, label: c.label, detail: c.detail, dueLabel: c.dueLabel, dueDate: c.dueDate, category: c.category, isDone: c.isDone, segmentId: c.segmentId ?? null })),
      };
    }),
    today,
  );
}

type TripCover = { url: string; name: string; illustration: boolean };

// A picture for each trip, the first of these that there is: the photo found
// for it (covers.ts), a real photo of a place in its own guide — a featured
// one if there is any, else the first of the trip — or an illustration.
async function loadTripCovers(ctx: Ctx): Promise<Map<number, TripCover>> {
  const db = ctx.db<typeof schema>();
  const stops = await db
    .select({ tripId: schema.guideStops.tripId, name: schema.guideStops.name, nameZh: schema.guideStops.nameZh, key: schema.guideStops.imageBlobKey, featured: schema.guideStops.isFeatured, kind: schema.guideStops.kind })
    .from(schema.guideStops)
    .where(and(eq(schema.guideStops.imageSource, "real"), eq(schema.guideStops.isAlt, false)))
    .orderBy(asc(schema.guideStops.id));
  const best = new Map<number, (typeof stops)[number]>();
  for (const s of stops) {
    if (!s.key || (s.kind !== "sight" && s.kind !== "event")) continue;
    const chosen = best.get(s.tripId);
    if (!chosen || (s.featured && !chosen.featured)) best.set(s.tripId, s);
  }
  const covers = new Map<number, TripCover>();
  for (const { id } of await db.select({ id: schema.trips.id }).from(schema.trips)) {
    const own = await readCover(ctx, id);
    const ownPicture = own ? { key: own.key, name: own.name, nameZh: own.nameZh, illustration: own.source === "ai" } : null;
    const stop = best.get(id);
    const guidePicture = stop ? { key: stop.key as string, name: stop.name, nameZh: stop.nameZh, illustration: false } : null;
    for (const c of ownPicture?.illustration ? [guidePicture, ownPicture] : [ownPicture, guidePicture]) {
      if (!c) continue;
      try {
        covers.set(id, { url: await ctx.blobs.getUrl(c.key), name: tr(c.name, c.nameZh || c.name), illustration: c.illustration });
        break;
      } catch {
        // That picture is gone: try the next, or do without.
      }
    }
  }
  return covers;
}

/** The cities a trip goes to, for finding its picture: as shown in each
 *  language, and how to ask for the first of them. */
function coverCities(trip: TripRowT, segs: SegmentRow[]): { queries: string[]; name: string; nameZh: string } | null {
  const places = inEveryLang(() => destinationsForTrip(trip, segs).filter((d) => !d.key.startsWith("depart-")));
  const [en, zh] = places;
  if (!en?.[0]) return null;
  // "28013 Madrid, Spain" → "Madrid, Spain"
  const place = (d: Destination): string => (d.query.replace(/\b[A-Z]?\d[\w-]*\s*/g, "").replace(/(?:,\s*)+/g, ", ").replace(/^[,\s]+|[,\s]+$/g, "") || d.label);
  return { queries: [...new Set(en.map(place))].slice(0, 3), name: en[0].label, nameZh: zh?.[0]?.label ?? "" };
}

// Ask the agent for the pictures of some trips. Returns how many it was
// asked for; 0 when there was nothing to ask or it could not start.
async function startCoverSearch(ctx: Ctx, trips: TripRowT[], change: boolean): Promise<number> {
  if (trips.length === 0 || (await readSearch(ctx))) return 0;
  const segs = await ctx.db<typeof schema>().select().from(schema.segments);
  const requests: CoverRequest[] = [];
  for (const t of trips) {
    const cities = coverCities(t, segs);
    if (cities) requests.push({ tripId: t.id, cities: cities.queries, avoid: await turnedDown(ctx, t.id) });
    if (requests.length === TRIPS_PER_SEARCH) break;
  }
  if (requests.length === 0) return 0;
  const runId = `cover-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeSearch(ctx, { runId, startedAt: Date.now(), tripIds: requests.map((q) => q.tripId), change });
  try {
    const result = await ctx.agent.spawnTask(buildCoverPrompt(runId, requests), { expectsAction: "saveTripCover", dedupeKey: runId, allowParallel: true });
    if (!result.ok) throw new Error(result.error);
  } catch {
    await writeSearch(ctx, null);
    return 0;
  }
  if (!change) for (const q of requests) await noteTry(ctx, q.tripId);
  ctx.invalidateQueries();
  return requests.length;
}

// Trips still ahead that have no picture, soonest first. One whose guide is
// being written waits for the photos that brings.
async function findMissingCovers(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const covers = await loadTripCovers(ctx);
  const today = todayHome();
  const wanted: TripRowT[] = [];
  for (const t of await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate))) {
    const cover = covers.get(t.id);
    if (t.endDate < today || cover || !(await mayTry(ctx, t.id))) continue;
    const guide = (await db.select().from(schema.guides).where(eq(schema.guides.tripId, t.id)))[0];
    if (guide?.status === "generating" && !guideRunIsStale(guide, await readGuideRunStartedAt(ctx, t.id))) continue;
    wanted.push(t);
  }
  return startCoverSearch(ctx, wanted, false);
}

// After trips were added. A picture is a nicety: nothing about it may get in
// the way of saving bookings.
async function findCoversForNewTrips(ctx: Ctx, createdTripIds: number[]): Promise<void> {
  if (createdTripIds.length === 0) return;
  try {
    if ((await loadSettings(ctx)).autoPictures) await findMissingCovers(ctx);
  } catch {
    // The daily look finds them.
  }
}

// What Muse has to say before a trip starts (briefing.ts), for the trips it
// is due for. Told is remembered per trip.
async function dueBriefings(ctx: Ctx, tripRows: TripRowT[], segRows: SegmentRow[], today: string): Promise<Array<{ tripId: number; lines: string[] }>> {
  const db = ctx.db<typeof schema>();
  const out: Array<{ tripId: number; lines: string[] }> = [];
  for (const t of tripRows) {
    const key = `trip_briefing_${t.id}`;
    const told = parseJson<Partial<Record<BriefingStage, string>>>(await getMeta(ctx, key)) ?? {};
    const stage = stageDue(t.startDate, today, told);
    if (!stage) continue;
    const mine = segRows.filter((s) => s.tripId === t.id);
    if (!mine.some((s) => s.status !== "cancelled")) continue;
    const snapshots = (await db.select().from(schema.weatherSnapshots).where(eq(schema.weatherSnapshots.tripId, t.id))).map(toSnapshot);
    // The departure city's weather matters for one morning, not for packing.
    const places = snapshots.filter((s) => !s.cityKey.startsWith("depart-"));
    out.push({
      tripId: t.id,
      lines: briefingLines({ title: t.title, startDate: t.startDate, segments: mine, weather: places.map((s) => ({ city: s.cityLabel, days: s.tripDays })), packing: packingFor(places) }, today),
    });
    await setMetaValue(ctx, key, JSON.stringify({ ...told, [stage]: today }));
  }
  return out;
}

async function loadDashboard(ctx: Ctx) {
  await purgeOrphanedTripData(ctx);
  await reconcileImportBatchCounts(ctx);
  await healInvalidTripDates(ctx);
  const db = ctx.db<typeof schema>();
  const today = todayHome();
  const tripRows0 = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
  for (const t of tripRows0) {
    try {
      await ensureWeatherSetup(ctx, t);
    } catch {
      // One trip's reminders must never take the whole dashboard down.
    }
  }
  try {
    // Missing-booking cards and booking-derived checklist items, kept in
    // step with the bookings whatever path last changed them.
    await syncDerived(ctx, today);
  } catch {
    // Derived rows are a convenience; the stored bookings still load.
  }
  const tripRows = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
  const segRows = await db.select().from(schema.segments).orderBy(asc(schema.segments.sortOrder));
  const checkRows = await db.select().from(schema.checklistItems).orderBy(asc(schema.checklistItems.sortOrder));
  const snapRows = await db.select().from(schema.weatherSnapshots);
  const metaRows = await db.select().from(schema.meta);
  const voucherMap = await loadVoucherViews(ctx);
  const notesByTrip = await loadNoteViews(ctx);
  const covers = await loadTripCovers(ctx);
  const search = await readSearch(ctx);
  const expenseRows = await db.select().from(schema.tripExpenses).orderBy(asc(schema.tripExpenses.date), asc(schema.tripExpenses.id));
  const metaMap = new Map(metaRows.map((m) => [m.key, m.value]));
  const trips = tripRows.map((t) => {
    const allOfTrip = segRows.filter((s) => s.tripId === t.id);
    // A cancelled booking takes no part in the itinerary, counts or totals.
    const tsegs = allOfTrip.filter((s) => s.status !== "cancelled");
    const cancelled = allOfTrip.filter((s) => s.status === "cancelled");
    const planCount = tsegs.filter((s) => s.isPlan).length;
    const bookedCount = tsegs.filter((s) => !s.isPlan && s.type !== "gap").length;
    const bookingTotal = planCount + bookedCount;
    const bookingDone = bookedCount;
    let effectiveStatus = "booked";
    if (t.status === "booked") effectiveStatus = "booked";
    else if (bookingTotal === 0) effectiveStatus = "booked";
    else if (planCount > 0 && bookedCount === 0) effectiveStatus = "planning";
    else if (planCount > 0 && bookedCount > 0) effectiveStatus = "partial";
    else effectiveStatus = "booked";
    const dests = parseJsonArray<unknown>(t.destinationsJson ?? "[]").filter((x): x is string => typeof x === "string");
    const tripNotes = notesByTrip.get(t.id) ?? [];
    const view = (s: SegmentRow) =>
      toSegment(
        s,
        voucherMap.get(s.id) ?? [],
        tripNotes.filter((n) => n.segmentId === s.id).map((n) => ({ id: n.id, text: n.text, date: n.date, attachments: n.attachments, createdAt: n.createdAt })),
      );
    return {
      id: t.id,
      title: t.title,
      startDate: t.startDate,
      endDate: t.endDate,
      summary: t.summary,
      cover: covers.get(t.id) ?? null,
      coverSearching: search?.tripIds.includes(t.id) === true,
      status: effectiveStatus,
      origin: t.origin ?? "",
      destinations: dests,
      partySize: t.partySize ?? 2,
      budgetText: t.budgetText ?? null,
      transportPref: t.transportPref ?? "",
      bookingDone,
      bookingTotal,
      segments: tsegs.map(view),
      cancelledSegments: cancelled.map(view),
      checklist: checkRows.filter((c) => c.tripId === t.id).map(toChecklist),
      notes: tripNotes,
      expenses: expenseRows
        .filter((e) => e.tripId === t.id)
        .map((e) => ({
          id: e.id,
          tripId: e.tripId,
          date: e.date,
          label: e.label,
          amount: e.amount,
          currency: e.currency,
          category: e.category,
          createdAt: e.createdAt.toISOString(),
        })),
    };
  });
  const weathers = tripRows.map((t) => buildWeatherBlock(t, snapRows, metaMap, segRows));
  const nextTrip = tripRows.find((t) => t.endDate >= today) ?? tripRows[0];
  const weather = nextTrip ? (weathers.find((w) => w.tripId === nextTrip.id) ?? null) : null;

  // Pending scan preview (safe mode): staged by the scanning agent, never yet
  // written. Classification is computed live against current data.
  const preview = await readPreview(ctx);
  let scanPreview: z.infer<typeof scanPreviewShape> | null = null;
  if (preview) {
    const classified = await classifyPreview(ctx, preview, tripRows, segRows);
    const scopeTrip = preview.scopeTripId != null ? tripRows.find((t) => t.id === preview.scopeTripId) : undefined;
    const scopeGap = preview.scopeGapId != null ? segRows.find((s) => s.id === preview.scopeGapId) : undefined;
    const count = (status: ClassifiedItem["status"]): number => classified.filter((c) => c.status === status).length;
    scanPreview = {
      createdAt: preview.createdAt,
      scopeTripId: preview.scopeTripId,
      scopeTitle: scopeTrip ? scopeTrip.title : null,
      scopeGapId: preview.scopeGapId,
      scopeGapTitle: preview.scopeGapTitle ?? (scopeGap ? scopeGap.title : null),
      summary: preview.summary,
      counts: { add: count("add"), fill: count("fill"), update: count("update"), cancel: count("cancel"), skip: count("skip") },
      items: classified.map((c, index) => ({
        index,
        title: c.item.title,
        type: c.item.type,
        kind: c.item.kind,
        startAt: c.item.startAt,
        dateLabel: c.item.dateLabel,
        status: c.status,
        reason: c.reason,
        matchesPlan: c.planId != null,
        tripTitle: c.tripId != null ? (tripRows.find((t) => t.id === c.tripId)?.title ?? null) : c.createsTrip ? tr("(starts a new trip)", "（将新建行程）") : null,
        changes: c.changes.map((ch) => ({ label: ch.label, oldValue: ch.oldValue, newValue: ch.newValue })),
        targetTitles: [...c.targetIds, ...c.moves.map((m) => m.id)].map((id) => segRows.find((s) => s.id === id)?.title ?? "").filter(Boolean),
        note: c.note,
        bookingRef: c.item.bookingRef,
        sender: c.item.sourceSender,
        subject: c.item.sourceSubject,
        sentAt: c.item.sourceDate,
        messageId: c.item.sourceMessageId,
      })),
    };
  }

  const batchRows = await db.select().from(schema.importBatches).orderBy(desc(schema.importBatches.id));
  const latestBatch = batchRows[0];
  let lastImport: z.infer<typeof lastImportShape> | null = null;
  if (latestBatch) {
    let counts: BatchPayload["counts"] = { added: 0, filled: 0, skipped: 0, updated: 0, notes: 0, cancelled: 0 };
    let auto = false;
    let titles: string[] = [];
    try {
      const p = JSON.parse(latestBatch.payload) as BatchPayload;
      if (p.counts) counts = { ...counts, ...p.counts };
      auto = p.auto === true;
      if (auto) titles = segRows.filter((sg) => p.addedSegmentIds.includes(sg.id)).map((sg) => sg.title);
    } catch {
      // Corrupt payload: counts stay zero; undo will report the problem.
    }
    lastImport = {
      id: latestBatch.id,
      kind: latestBatch.kind,
      summary: latestBatch.summary,
      added: counts.added,
      filled: counts.filled,
      skipped: counts.skipped,
      updated: counts.updated ?? 0,
      cancelled: counts.cancelled ?? 0,
      notes: counts.notes ?? 0,
      undone: latestBatch.undone,
      auto,
      titles,
      createdAt: latestBatch.createdAt.toISOString(),
    };
  }

  return {
    trips,
    weather,
    weathers,
    lastSyncedAt: metaMap.get("last_synced_at") ?? null,
    syncSummary: metaMap.get("sync_summary") ?? null,
    refreshStatus: metaMap.get("refresh_status") ?? null,
    scanPreview,
    lastImport,
    reminders: remindersFor(tripRows, segRows, checkRows, today),
    scan: await readScanHealth(ctx, metaMap),
  };
}

// ---------- travel guide (questionnaire → generated per-day guide) ----------
// Flow: the user answers a per-trip questionnaire (saveGuidePrefs), taps
// “Create guide” (generateGuide) which spawns a research agent; the agent resolves
// every attraction / restaurant through the Places graph (local-search +
// places details), downloads one real photo per stop, and submits the whole
// guide through saveGuide. Facts are stored verbatim from the place records;
// photos live in ctx.blobs. “Swap” spawns a one-stop replacement via
// requestGuideSwap → saveGuideSwap, which rewrites exactly one stop row.

const guidePrefsInput = z.object({
  partySize: z.number().int().min(1).max(30),
  hasKids: z.boolean(),
  hasElders: z.boolean(),
  transport: z.enum(["car", "transit", "taxi"]),
  pace: z.enum(["relaxed", "moderate", "packed"]),
  interests: z.array(z.string()),
  localFood: z.boolean(),
  dietNotes: z.string(),
  budgetTier: z.enum(["low", "mid", "high"]),
  mustVisit: z.string(),
  avoidText: z.string(),
  specialRequests: z.string().default(""),
});
type GuidePrefsInput = z.infer<typeof guidePrefsInput>;

const guidePrefsShape = guidePrefsInput.extend({ updatedAt: z.string() });

const guideStopInput = z.object({
  slot: z.enum(["morning", "lunch", "afternoon", "dinner", "evening", "stay"]),
  kind: z.enum(["sight", "restaurant", "event", "hotel"]),
  isAlt: z.boolean().default(false),
  name: z.string().min(1),
  nameZh: z.string().default(""),
  highlight: z.string().default(""),
  stayLabel: z.string().default(""),
  travelFromPrev: z.string().default(""),
  rating: z.number().nullable().default(null),
  ratingCount: z.number().nullable().default(null),
  priceText: z.string().nullable().default(null),
  signature: z.string().default(""),
  needsReservation: z.boolean().nullable().default(null),
  address: z.string().nullable().default(null),
  locality: z.string().default(""),
  lat: z.number().nullable().default(null),
  lng: z.number().nullable().default(null),
  placeId: z.string().nullable().default(null),
  imageBase64: z.string().nullable().default(null),
  imageMime: z.string().default("image/jpeg"),
  // 'real' when imageBase64 is a genuine photo of this place; the server
  // generates a labeled AI illustration when no real photo arrives at all.
  imageSource: z.enum(["real", "ai", "none"]).default("none"),
  isFeatured: z.boolean().default(false),
  eventStartDate: z.string().nullable().default(null),
  eventEndDate: z.string().nullable().default(null),
  eventSourceUrl: z.string().nullable().default(null),
});
type GuideStopInput = z.infer<typeof guideStopInput>;

const guideDayInput = z.object({
  date: z.string(),
  dateLabel: z.string().default(""),
  cityLabel: z.string().default(""),
  theme: z.string().default(""),
  weatherNote: z.string().nullable().default(null),
  stops: z.array(guideStopInput),
});

const guideStopShape = z.object({
  id: z.number(),
  dayId: z.number(),
  slot: z.string(),
  kind: z.string(),
  isAlt: z.boolean(),
  name: z.string(),
  nameZh: z.string(),
  highlight: z.string(),
  stayLabel: z.string(),
  travelFromPrev: z.string(),
  rating: z.number().nullable(),
  ratingCount: z.number().nullable(),
  priceText: z.string().nullable(),
  signature: z.string(),
  needsReservation: z.boolean().nullable(),
  address: z.string().nullable(),
  locality: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  placeId: z.string().nullable(),
  imageUrl: z.string().nullable(),
  imageSource: z.string(),
  isLocked: z.boolean(),
  isFeatured: z.boolean(),
  eventStartDate: z.string().nullable(),
  eventEndDate: z.string().nullable(),
  eventSourceUrl: z.string().nullable(),
  sortOrder: z.number(),
});

const guideDayShape = z.object({
  id: z.number(),
  date: z.string(),
  dateLabel: z.string(),
  cityLabel: z.string(),
  theme: z.string(),
  weatherNote: z.string().nullable(),
  stops: z.array(guideStopShape),
});

// ---------- guide incremental adjustment ----------
// A staged, not-yet-applied set of surgical edits to ONE trip's guide. The
// preview lives in meta (guide_adjust_preview_<tripId>) like the scan
// preview; ops that need a NEW place (add / replace) stay in status
// "resolving" until the research agent submits verified place data through
// resolveGuideAdjustment. Nothing here ever touches segments, checklist,
// costs or guide prefs, and applying an adjustment never rewrites stops
// outside the ops — see applyGuideAdjustment.
const guideAdjustProposedShape = z.object({
  name: z.string(),
  nameZh: z.string(),
  kind: z.string(),
  slot: z.string(),
  highlight: z.string(),
  rating: z.number().nullable(),
  ratingCount: z.number().nullable(),
  priceText: z.string().nullable(),
  address: z.string().nullable(),
  locality: z.string(),
  imageSource: z.string(),
});

const guideAdjustOpShape = z.object({
  key: z.string(),
  type: z.enum(["add", "delete", "replace", "move", "lock", "unlock"]),
  status: z.enum(["ready", "resolving", "uncertain"]),
  dayDate: z.string().nullable(),
  dayLabel: z.string(),
  toDayDate: z.string().nullable(),
  toDayLabel: z.string(),
  slot: z.string(),
  toSlot: z.string().nullable(),
  targetStopId: z.number().nullable(),
  targetName: z.string(),
  proposedName: z.string(),
  proposedStop: guideAdjustProposedShape.nullable(),
  message: z.string(),
  uncertainKind: z.string(),
  uncertainReason: z.string(),
  candidates: z.array(z.object({ id: z.number(), label: z.string() })),
  lockedConflict: z.boolean(),
});

const guideAdjustPreviewShape = z.object({
  previewId: z.string(),
  status: z.enum(["resolving", "ready", "failed"]),
  summary: z.string(),
  createdAt: z.string(),
  ops: z.array(guideAdjustOpShape),
});

const guideViewShape = z.object({
  prefs: guidePrefsShape.nullable(),
  status: z.enum(["none", "generating", "ready", "failed"]),
  statusNote: z.string(),
  generatedAt: z.string().nullable(),
  swapStopId: z.number().nullable(),
  days: z.array(guideDayShape),
  adjustmentPreview: guideAdjustPreviewShape.nullable(),
  lastAdjustment: z
    .object({ id: z.number(), summary: z.string(), createdAt: z.string() })
    .nullable(),
});

type GuidePrefsRow = typeof schema.guidePrefs.$inferSelect;

function toGuidePrefs(r: GuidePrefsRow): z.infer<typeof guidePrefsShape> {
  return {
    partySize: r.partySize,
    hasKids: r.hasKids,
    hasElders: r.hasElders,
    transport: r.transport,
    pace: r.pace,
    interests: parseJsonArray<string>(r.interestsJson),
    localFood: r.localFood,
    dietNotes: r.dietNotes,
    budgetTier: r.budgetTier,
    mustVisit: r.mustVisit,
    avoidText: r.avoidText,
    specialRequests: r.specialRequests ?? "",
    updatedAt: r.updatedAt.toISOString(),
  };
}

const GUIDE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);

async function storeGuideImage(ctx: Ctx, tripId: number, input: GuideStopInput): Promise<{ key: string; contentType: string } | null> {
  if (!input.imageBase64) return null;
  const mime = GUIDE_IMAGE_MIMES.has(input.imageMime) ? input.imageMime : "image/jpeg";
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(input.imageBase64);
  } catch {
    return null;
  }
  // A guide photo is decoration for one stop; refuse absurd payloads.
  if (bytes.length < 1024 || bytes.length > 4_000_000) return null;
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const key = `guide/trip-${tripId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  await ctx.blobs.put(key, bytes, { contentType: mime });
  return { key, contentType: mime };
}

type ResolvedGuideImage = { key: string; contentType: string; source: "real" | "ai" } | null;

function guideIllustrationPrompt(name: string, kind: string, locality: string): string {
  const subject =
    kind === "event"
      ? `the local festival event “${name}” in ${locality || "its city"}`
      : kind === "restaurant"
        ? `the restaurant “${name}” in ${locality || "its city"}, its storefront and signature dishes`
        : kind === "hotel"
          ? `the hotel “${name}” in ${locality || "its city"}, its exterior and lobby`
          : `the place “${name}” in ${locality || "its city"}`;
  return `Painterly travel-poster style illustration of ${subject}. Rich color, evocative atmosphere, clearly an illustration and not a photograph. No text, no letters, no watermark, no logo.`;
}

// One AI illustration for one stop, or null when generation fails. Callers
// surface the failure count instead of swallowing it silently.
async function generateGuideIllustration(ctx: Ctx, name: string, kind: string, locality: string): Promise<{ key: string; contentType: string } | null> {
  try {
    const gen = await ctx.tool.generate_media(guideIllustrationPrompt(name, kind, locality), { orientation: "landscape" });
    if (gen && gen.blobKey) return { key: gen.blobKey, contentType: gen.contentType || "image/jpeg" };
  } catch {
    // Reported by the caller as a failed fill — never faked.
  }
  return null;
}

// Every guide stop must carry an image: a real photo of the place when the
// research agent fetched one, otherwise an AI illustration generated here
// and stored as source 'ai' so the UI can badge it “Illustration”. Generation
// failure leaves source 'none' (the UI shows an honest no-image line).
async function resolveGuideImage(ctx: Ctx, tripId: number, input: GuideStopInput): Promise<ResolvedGuideImage> {
  const real = await storeGuideImage(ctx, tripId, input);
  if (real) return { ...real, source: "real" };
  const ai = await generateGuideIllustration(ctx, input.name, input.kind, input.locality);
  return ai ? { ...ai, source: "ai" } : null;
}

// Batch resolver for saveGuide: real photos are cheap blob puts and resolve
// first; AI illustrations are generated SEQUENTIALLY (firing ~29 media
// generations in parallel is what previously produced zero images — every
// call failed and the catch hid it) and capped per save, so one slow or
// failed generation never sinks the whole guide. One generation takes
// ~30–40s and an action call times out at 120s, so the cap stays at 2;
// stops past the cap stay 'none' and are filled afterwards by
// repairGuideImages.
const SAVE_GUIDE_AI_CAP = 2;
async function resolveGuideImagesForSave(ctx: Ctx, tripId: number, stops: GuideStopInput[]): Promise<Map<GuideStopInput, ResolvedGuideImage>> {
  const map = new Map<GuideStopInput, ResolvedGuideImage>();
  let aiLeft = SAVE_GUIDE_AI_CAP;
  for (const s of stops) {
    const real = await storeGuideImage(ctx, tripId, s);
    if (real) {
      map.set(s, { ...real, source: "real" });
      continue;
    }
    if (aiLeft > 0) {
      aiLeft -= 1;
      const ai = await generateGuideIllustration(ctx, s.name, s.kind, s.locality);
      map.set(s, ai ? { ...ai, source: "ai" } : null);
    } else {
      map.set(s, null);
    }
  }
  return map;
}

async function insertGuideStop(ctx: Ctx, dayId: number, tripId: number, input: GuideStopInput, sortOrder: number, img?: ResolvedGuideImage): Promise<void> {
  const db = ctx.db<typeof schema>();
  const resolved = img !== undefined ? img : await resolveGuideImage(ctx, tripId, input);
  await db.insert(schema.guideStops).values({
    dayId,
    tripId,
    slot: input.slot,
    kind: input.kind,
    isAlt: input.isAlt,
    name: input.name.trim(),
    nameZh: input.nameZh.trim(),
    highlight: input.highlight.trim(),
    stayLabel: input.stayLabel.trim(),
    travelFromPrev: input.travelFromPrev.trim(),
    rating: input.rating,
    ratingCount: input.ratingCount,
    priceText: input.priceText,
    signature: input.signature.trim(),
    needsReservation: input.needsReservation,
    address: input.address,
    locality: input.locality.trim(),
    lat: input.lat,
    lng: input.lng,
    placeId: input.placeId,
    imageBlobKey: resolved?.key ?? null,
    imageContentType: resolved?.contentType ?? null,
    imageSource: resolved?.source ?? "none",
    isFeatured: input.isFeatured,
    eventStartDate: input.eventStartDate,
    eventEndDate: input.eventEndDate,
    eventSourceUrl: input.eventSourceUrl,
    sortOrder,
  });
}

// Remove a guide's days/stops and their photo blobs (regeneration path).
async function wipeGuideContent(ctx: Ctx, guideId: number, tripId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const dayRows = await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guideId));
  const dayIds = new Set(dayRows.map((d) => d.id));
  const stopRows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  for (const s of stopRows) {
    if (!dayIds.has(s.dayId)) continue;
    if (s.imageBlobKey) {
      try {
        await ctx.blobs.delete(s.imageBlobKey);
      } catch {
        // Blob already gone — deleting the row is what matters.
      }
    }
    await db.delete(schema.guideStops).where(eq(schema.guideStops.id, s.id));
  }
  for (const d of dayRows) {
    await db.delete(schema.guideDays).where(eq(schema.guideDays.id, d.id));
  }
}

// ---------- guide adjustment internals ----------
type GuideAdjustOpType = "add" | "delete" | "replace" | "move" | "lock" | "unlock";

type GuideAdjustStoredOp = {
  key: string;
  type: GuideAdjustOpType;
  status: "ready" | "resolving" | "uncertain";
  dayId: number | null;
  dayDate: string | null;
  dayLabel: string;
  toDayId: number | null;
  toDayDate: string | null;
  toDayLabel: string;
  slot: string;
  toSlot: string | null;
  targetStopId: number | null;
  targetName: string;
  resolutionPending: boolean;
  requirement: string;
  proposedName: string;
  proposedStop: GuideStopInput | null;
  message: string;
  uncertainKind: string;
  uncertainReason: string;
  candidates: Array<{ id: number; label: string }>;
  lockedConflict: boolean;
};

type GuideAdjustStoredPreview = {
  previewId: string;
  tripId: number;
  status: "resolving" | "ready" | "failed";
  summary: string;
  createdAt: string;
  userText: string;
  ops: GuideAdjustStoredOp[];
};

function guideAdjustMetaKey(tripId: number): string {
  return `guide_adjust_preview_${tripId}`;
}

async function readGuideAdjustPreview(ctx: Ctx, tripId: number): Promise<GuideAdjustStoredPreview | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta).where(eq(schema.meta.key, guideAdjustMetaKey(tripId)));
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as GuideAdjustStoredPreview;
    if (!v || !Array.isArray(v.ops) || typeof v.previewId !== "string") return null;
    return v;
  } catch {
    return null;
  }
}

async function writeGuideAdjustPreview(ctx: Ctx, preview: GuideAdjustStoredPreview): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.meta)
    .values({ key: guideAdjustMetaKey(preview.tripId), value: JSON.stringify(preview) })
    .onConflictDoUpdate({ target: schema.meta.key, set: { value: JSON.stringify(preview) } });
}

async function clearGuideAdjustPreview(ctx: Ctx, tripId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.meta).where(eq(schema.meta.key, guideAdjustMetaKey(tripId)));
}

function toGuideAdjustPreviewView(p: GuideAdjustStoredPreview): z.infer<typeof guideAdjustPreviewShape> {
  // A resolution agent that died leaves the preview in "resolving" forever;
  // surface it as failed after 25 minutes so the user can start over.
  let status = p.status;
  if (status === "resolving" && Date.now() - new Date(p.createdAt).getTime() > 25 * 60_000) status = "failed";
  return {
    previewId: p.previewId,
    status,
    summary: p.summary,
    createdAt: p.createdAt,
    ops: p.ops.map((op) => ({
      key: op.key,
      type: op.type,
      status: op.resolutionPending && !op.proposedStop ? ("resolving" as const) : op.status,
      dayDate: op.dayDate,
      dayLabel: op.dayLabel,
      toDayDate: op.toDayDate,
      toDayLabel: op.toDayLabel,
      slot: op.slot,
      toSlot: op.toSlot,
      targetStopId: op.targetStopId,
      targetName: op.targetName,
      proposedName: op.proposedName,
      proposedStop: op.proposedStop
        ? {
            name: op.proposedStop.name,
            nameZh: op.proposedStop.nameZh,
            kind: op.proposedStop.kind,
            slot: op.proposedStop.slot,
            highlight: op.proposedStop.highlight,
            rating: op.proposedStop.rating,
            ratingCount: op.proposedStop.ratingCount,
            priceText: op.proposedStop.priceText,
            address: op.proposedStop.address,
            locality: op.proposedStop.locality,
            imageSource: op.proposedStop.imageBase64 ? "real" : op.proposedStop.imageSource,
          }
        : null,
      message: op.message,
      uncertainKind: op.uncertainKind,
      uncertainReason: op.uncertainReason,
      candidates: op.candidates,
      lockedConflict: op.lockedConflict,
    })),
  };
}

const GUIDE_SLOT_RANK: Record<string, number> = { stay: 0, morning: 1, lunch: 2, afternoon: 3, dinner: 4, evening: 5 };
const GUIDE_SLOT_LABEL: Record<string, string> = { get morning() { return tr("Morning", "上午"); }, get lunch() { return tr("Lunch", "午餐"); }, get afternoon() { return tr("Afternoon", "下午"); }, get dinner() { return tr("Dinner", "晚餐"); }, get evening() { return tr("Evening", "晚上"); }, get stay() { return tr("Stay", "住宿"); } };
const GUIDE_KIND_LABEL: Record<string, string> = { get sight() { return tr("Sight", "景点"); }, get restaurant() { return tr("Restaurant", "餐厅"); }, get event() { return tr("Local event", "当地活动"); }, get hotel() { return tr("Hotel", "酒店"); } };

function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLng = ((bLng - aLng) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// Rough leg text between two coordinated stops, transport-mode aware — the
// same estimation rules the generation/swap agents use (walk 5km/h, transit
// 15km/h + waiting, car/taxi 25km/h + 5 min). Used for moved stops and as a
// fallback when a resolved stop arrives without its own leg text.
function computeTravelText(
  prev: { lat: number | null; lng: number | null } | null,
  stop: { lat: number | null; lng: number | null },
  transport: string,
): string {
  if (!prev || prev.lat == null || prev.lng == null || stop.lat == null || stop.lng == null) return "";
  const km = haversineKm(prev.lat, prev.lng, stop.lat, stop.lng);
  if (km < 0.05) return "";
  const distText = km < 1 ? `${Math.max(50, Math.round((km * 1000) / 50) * 50)}m` : `${km.toFixed(1)}km`;
  if (km < 1.2) {
    const mins = Math.max(2, Math.round((km / 5) * 60));
    return tr(`Walk ${distText} · about ${mins} min`, `步行 ${distText} · 约 ${mins} 分钟`);
  }
  if (transport === "transit") {
    const mins = Math.round((km / 15) * 60) + 6;
    return tr(`Public transport ${distText} · about ${mins} min`, `公共交通 ${distText} · 约 ${mins} 分钟`);
  }
  const mins = Math.round((km / 25) * 60) + 5;
  return tr(`Drive ${distText} · about ${mins} min`, `驾车 ${distText} · 约 ${mins} 分钟`);
}

type GuideStopRow = typeof schema.guideStops.$inferSelect;

// Renumber one day's stops to 10/20/30… in the given id order.
async function renumberGuideDay(ctx: Ctx, dayId: number, orderedIds: number[]): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const [i, id] of orderedIds.entries()) {
    await db.update(schema.guideStops).set({ sortOrder: (i + 1) * 10 }).where(eq(schema.guideStops.id, id));
  }
  void dayId;
}

// Order a day's stops for display/renumbering: slot rank first (stay →
// morning → lunch → afternoon → dinner → evening), existing order as the
// tiebreak so nothing already placed ever jumps around.
// After a stop is removed, moved, replaced or swapped, the NEXT main-line
// stop's “from the previous stop” text still describes a leg from a place that is no
// longer before it. Recompute exactly that one leg from its real
// predecessor (the hotel anchor counts as the start of the day).
async function guideMainChain(ctx: Ctx, dayId: number): Promise<GuideStopRow[]> {
  const db = ctx.db<typeof schema>();
  return orderGuideStops(await db.select().from(schema.guideStops).where(eq(schema.guideStops.dayId, dayId))).filter((s) => !s.isAlt);
}
// The main-line stop right after this one (taken BEFORE a change, so its
// leg can be fixed afterwards).
async function nextMainStopId(ctx: Ctx, dayId: number, stopId: number): Promise<number | null> {
  const chain = await guideMainChain(ctx, dayId);
  const i = chain.findIndex((s) => s.id === stopId);
  if (i < 0) return null;
  return chain.slice(i + 1).find((s) => s.kind !== "hotel")?.id ?? null;
}
// Recompute one stop's “from the previous stop” from its current predecessor.
async function refreshLegOf(ctx: Ctx, dayId: number, stopId: number | null, transport: string): Promise<void> {
  if (stopId == null) return;
  const db = ctx.db<typeof schema>();
  const chain = await guideMainChain(ctx, dayId);
  const i = chain.findIndex((s) => s.id === stopId);
  const stop = chain[i];
  if (i < 0 || !stop || stop.kind === "hotel") return;
  const prev = i > 0 ? chain[i - 1] : undefined;
  const leg = computeTravelText(prev ?? null, stop, transport);
  const text = leg && prev?.kind === "hotel" ? tr(`From the hotel: ${leg}`, `从酒店${leg}`) : leg;
  if (text !== stop.travelFromPrev) {
    await db.update(schema.guideStops).set({ travelFromPrev: text }).where(eq(schema.guideStops.id, stop.id));
  }
}

// Image blobs still referenced by a live (not undone) adjustment snapshot
// must survive: undo restores those stops with exactly these keys.
async function blobKeysHeldBySnapshots(ctx: Ctx, tripId: number): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.guideAdjustments).where(eq(schema.guideAdjustments.tripId, tripId));
  const keys = new Set<string>();
  for (const r of rows) {
    if (r.undone) continue;
    try {
      const snap = JSON.parse(r.snapshotJson) as Partial<GuideSnapshot>;
      for (const s of snap.stops ?? []) {
        const k = (s as { imageBlobKey?: unknown }).imageBlobKey;
        if (typeof k === "string" && k) keys.add(k);
      }
    } catch {
      // A corrupt snapshot cannot be undone anyway.
    }
  }
  return keys;
}

function orderGuideStops(stops: GuideStopRow[]): GuideStopRow[] {
  return [...stops].sort((a, b) => {
    const ra = GUIDE_SLOT_RANK[a.slot] ?? 9;
    const rb = GUIDE_SLOT_RANK[b.slot] ?? 9;
    if (ra !== rb) return ra - rb;
    return a.sortOrder - b.sortOrder;
  });
}

// Insert position for a stop of the given slot rank inside an ordered day:
// after the last stop whose rank is <= the new rank.
function insertionIndex(ordered: GuideStopRow[], rank: number): number {
  let idx = 0;
  for (const [i, s] of ordered.entries()) {
    if ((GUIDE_SLOT_RANK[s.slot] ?? 9) <= rank) idx = i + 1;
  }
  return idx;
}

type GuideSnapshot = {
  guideStatus: string;
  guideStatusNote: string;
  generatedAt: string | null;
  days: Array<Record<string, unknown>>;
  stops: Array<Record<string, unknown>>;
};

async function snapshotGuide(ctx: Ctx, guideId: number, tripId: number): Promise<GuideSnapshot> {
  const db = ctx.db<typeof schema>();
  const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.id, guideId));
  const guide = guideRows[0];
  const dayRows = await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guideId));
  const stopRows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  return {
    guideStatus: guide?.status ?? "ready",
    guideStatusNote: guide?.statusNote ?? "",
    generatedAt: guide?.generatedAt ? guide.generatedAt.toISOString() : null,
    days: dayRows.map((d) => ({ ...d })),
    stops: stopRows.map((s) => ({ ...s })),
  };
}

async function restoreGuideSnapshot(ctx: Ctx, guideId: number, tripId: number, snap: GuideSnapshot): Promise<void> {
  const db = ctx.db<typeof schema>();
  // Blobs referenced by the snapshot must survive; blobs created only by
  // the adjustment (new stops, replacement photos) are removed.
  const keepBlobs = new Set(
    snap.stops.map((s) => s.imageBlobKey).filter((k): k is string => typeof k === "string" && k.length > 0),
  );
  const currentStops = await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  for (const s of currentStops) {
    if (s.imageBlobKey && !keepBlobs.has(s.imageBlobKey)) {
      try {
        await ctx.blobs.delete(s.imageBlobKey);
      } catch {
        // Blob already gone — restoring the rows is what matters.
      }
    }
    await db.delete(schema.guideStops).where(eq(schema.guideStops.id, s.id));
  }
  const currentDays = await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guideId));
  for (const d of currentDays) {
    await db.delete(schema.guideDays).where(eq(schema.guideDays.id, d.id));
  }
  for (const d of snap.days) {
    await db.insert(schema.guideDays).values(d as typeof schema.guideDays.$inferInsert);
  }
  for (const s of snap.stops) {
    await db.insert(schema.guideStops).values(s as typeof schema.guideStops.$inferInsert);
  }
  await db
    .update(schema.guides)
    .set({
      status: (snap.guideStatus as "ready" | "generating" | "failed") ?? "ready",
      statusNote: snap.guideStatusNote,
      generatedAt: snap.generatedAt ? new Date(snap.generatedAt) : null,
    })
    .where(eq(schema.guides.id, guideId));
}

// The model-facing parse of a free-text / screenshot adjustment request.
const guideAdjustParseResultShape = z.object({
  summary: z.string().default(""),
  operations: z.array(
    z.object({
      type: z.enum(["add", "delete", "replace", "move", "lock", "unlock"]),
      targetStopName: z.string().default(""),
      targetDayDate: z.string().nullable().default(null),
      targetSlot: z.enum(["morning", "lunch", "afternoon", "dinner", "evening", "stay"]).nullable().default(null),
      toDayDate: z.string().nullable().default(null),
      toSlot: z.enum(["morning", "lunch", "afternoon", "dinner", "evening", "stay"]).nullable().default(null),
      newPlaceName: z.string().default(""),
      newKind: z.enum(["sight", "restaurant", "event", "hotel"]).nullable().default(null),
      requirement: z.string().default(""),
      confidence: z.enum(["high", "low"]).default("high"),
      uncertainReason: z.string().default(""),
    }),
  ),
});

async function buildGuideView(ctx: Ctx, tripId: number): Promise<z.infer<typeof guideViewShape>> {
  const db = ctx.db<typeof schema>();
  const prefRows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, tripId));
  const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, tripId));
  const guide = guideRows[0];
  const metaRows = await db.select().from(schema.meta).where(eq(schema.meta.key, `guide_swap_${tripId}`));
  const swapMarker = parseSwapMarker(metaRows[0]?.value);
  const genStartedAt = await readGuideRunStartedAt(ctx, tripId);
  let days: z.infer<typeof guideDayShape>[] = [];
  if (guide) {
    const dayRows = (await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guide.id))).sort((a, b) => a.sortOrder - b.sortOrder);
    const stopRows = (await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId))).sort((a, b) => a.sortOrder - b.sortOrder);
    days = await Promise.all(
      dayRows.map(async (d) => ({
        id: d.id,
        date: d.date,
        dateLabel: d.dateLabel,
        cityLabel: d.cityLabel,
        theme: d.theme,
        weatherNote: d.weatherNote,
        stops: await Promise.all(
          stopRows
            .filter((s) => s.dayId === d.id)
            .map(async (s) => {
              let imageUrl: string | null = null;
              if (s.imageBlobKey) {
                try {
                  imageUrl = await ctx.blobs.getUrl(s.imageBlobKey);
                } catch {
                  imageUrl = null;
                }
              }
              return {
                id: s.id,
                dayId: s.dayId,
                slot: s.slot,
                kind: s.kind,
                isAlt: s.isAlt,
                name: s.name,
                nameZh: s.nameZh,
                highlight: s.highlight,
                stayLabel: s.stayLabel,
                travelFromPrev: s.travelFromPrev,
                rating: s.rating,
                ratingCount: s.ratingCount,
                priceText: s.priceText,
                signature: s.signature,
                needsReservation: s.needsReservation,
                address: s.address,
                locality: s.locality,
                lat: s.lat,
                lng: s.lng,
                placeId: s.placeId,
                imageUrl,
                imageSource: s.imageSource ?? "none",
                isLocked: s.isLocked ?? false,
                isFeatured: s.isFeatured ?? false,
                eventStartDate: s.eventStartDate ?? null,
                eventEndDate: s.eventEndDate ?? null,
                eventSourceUrl: s.eventSourceUrl ?? null,
                sortOrder: s.sortOrder,
              };
            }),
        ),
      })),
    );
  }
  // Stale-generation healing: a generation whose agent died leaves the row
  // stuck at 'generating' forever, which also blocks the client's image
  // repair (it only runs on a finished guide). Staleness is measured from
  // the CURRENT run's start (guide_gen_started_<tripId>, stamped by
  // generateGuide on every click) — never from generatedAt, which is the
  // PREVIOUS guide's completion time: keying off it made every fresh
  // regeneration instantly present as the old 'ready' guide, so the tap
  // looked like a no-op. Rows stuck from before run-stamping fall back to
  // generatedAt, then to the row's creation time. A stale run presents the
  // stored guide as ready when one exists (a late saveGuide flips it
  // again), otherwise as failed so the user can retry.
  let effectiveStatus: "none" | "generating" | "ready" | "failed" = guide ? guide.status : "none";
  let effectiveNote = guide?.statusNote ?? "";
  if (guide && guide.status === "generating" && guideRunIsStale(guide, genStartedAt)) {
    if (days.length > 0) {
      effectiveStatus = "ready";
    } else {
      effectiveStatus = "failed";
      if (!effectiveNote) effectiveNote = tr("Timed out before finishing", "生成超时未完成");
    }
  }
  // A swap is "in progress" only while its stop still exists and the run is
  // recent: a callback for a deleted stop, or an agent that never called
  // back, must not leave every “Swap” button disabled forever.
  let swapStopId: number | null = null;
  if (swapMarker) {
    const stopExists = days.some((d) => d.stops.some((s) => s.id === swapMarker.stopId));
    const fresh = swapMarker.startedAt == null || Date.now() - swapMarker.startedAt <= GUIDE_SWAP_STALE_MS;
    if (stopExists && fresh) swapStopId = swapMarker.stopId;
  }
  const adjustPreview = await readGuideAdjustPreview(ctx, tripId);
  const adjRows = await db
    .select()
    .from(schema.guideAdjustments)
    .where(eq(schema.guideAdjustments.tripId, tripId))
    .orderBy(desc(schema.guideAdjustments.id));
  const lastAdj = adjRows.find((r) => !r.undone);
  return {
    prefs: prefRows[0] ? toGuidePrefs(prefRows[0]) : null,
    status: effectiveStatus,
    statusNote: effectiveNote,
    generatedAt: guide?.generatedAt ? guide.generatedAt.toISOString() : null,
    swapStopId,
    days,
    adjustmentPreview: adjustPreview ? toGuideAdjustPreviewView(adjustPreview) : null,
    lastAdjustment: lastAdj
      ? { id: lastAdj.id, summary: lastAdj.summary, createdAt: lastAdj.createdAt.toISOString() }
      : null,
  };
}

// Compact day-by-day skeleton of the booked trip, handed to the guide
// research agent: it plans only into the free time around these anchors.
function buildTripSkeleton(trip: { title: string; startDate: string; endDate: string }, segs: SegmentRow[]): string {
  const byDate = new Map<string, SegmentRow[]>();
  for (const s of segs) {
    if (s.status === "cancelled") continue;
    const d = s.startAt.slice(0, 10);
    const list = byDate.get(d) ?? [];
    list.push(s);
    byDate.set(d, list);
  }
  const lines: string[] = [tr(`Trip "${trip.title}", ${trip.startDate} to ${trip.endDate}. Skeleton of the bookings (local times):`, `旅行「${trip.title}」 ${trip.startDate} 至 ${trip.endDate}，已订行程骨架（当地时间）：`)];
  for (const date of [...byDate.keys()].sort()) {
    const items = (byDate.get(date) ?? []).slice().sort((a, b) => a.sortOrder - b.sortOrder);
    const parts = items.map((s) => {
      const kind = s.type === "gap" ? tr("Missing booking", "待补缺口") : (TYPE_LABEL[s.type] ?? tr("Item", "行程"));
      const addr = s.address ? tr(`, address ${s.address}`, `，地址 ${s.address}`) : "";
      return `[${kind}] ${s.dateLabel} ${s.title}${s.startLabel ? tr(` (${s.startLabel}`, `（${s.startLabel}`) : ""}${s.endLabel ? tr(` → ${s.endLabel})`, ` → ${s.endLabel}）`) : s.startLabel ? tr(")", "）") : ""}${addr}`;
    });
    lines.push(tr(`${date}: ${parts.join("; ")}`, `${date}：${parts.join("；")}`));
  }
  return lines.join("\n");
}

// Real forecast lines for the trip's dates, when snapshots already cover
// them. Empty string when no forecast reaches the trip — the agent must
// then leave every weatherNote null (no invented weather).
async function buildGuideWeatherLines(ctx: Ctx, tripId: number): Promise<string> {
  const db = ctx.db<typeof schema>();
  const snaps = await db.select().from(schema.weatherSnapshots).where(eq(schema.weatherSnapshots.tripId, tripId));
  const lines: string[] = [];
  for (const s of snaps) {
    for (const d of parseJsonArray<ForecastDay>(s.tripDaysJson)) {
      if (!d.date) continue;
      const bits = [d.summary ?? "", d.high != null ? tr(`high ${Math.round(d.high)}°C`, `高 ${Math.round(d.high)}°`) : "", d.low != null ? tr(`low ${Math.round(d.low)}°C`, `低 ${Math.round(d.low)}°`) : ""].filter(Boolean).join(" · ");
      if (bits) lines.push(tr(`${d.date} ${s.cityLabel}: ${bits}`, `${d.date} ${s.cityLabel}：${bits}`));
    }
  }
  return lines.join("\n");
}

const TRANSPORT_LABEL: Record<string, string> = { get car() { return tr("driving a rental car", "租车自驾"); }, get transit() { return tr("public transport + walking", "公共交通+步行"); }, get taxi() { return tr("mostly taxis", "打车为主"); } };
const PACE_LABEL: Record<string, string> = { get relaxed() { return tr("relaxed", "悠闲"); }, get moderate() { return tr("moderate", "适中"); }, get packed() { return tr("packed", "紧凑"); } };
// Currency-neutral tiers: the guide may be for any country, so the bands
// are described relative to local prices, never in one fixed currency.
const BUDGET_LABEL: Record<string, string> = {
  get low() { return tr("budget (by local prices, low cost per person; mostly inexpensive eateries and simple meals)", "经济（按当地物价，人均餐费偏低，以平价小馆、简餐为主）"); },
  get mid() { return tr("mid-range (by local prices, moderate cost per person)", "中档（按当地物价，人均餐费适中）"); },
  get high() { return tr("high-end (by local prices, higher cost per person; fine dining is fine)", "高档（按当地物价，人均餐费较高，可含精致餐厅）"); },
};
const INTEREST_LABEL: Record<string, string> = {
  get history() { return tr("old town and history", "老城历史"); },
  get museum() { return tr("museums", "博物馆"); },
  get food() { return tr("food", "美食"); },
  get nature() { return tr("nature", "自然风光"); },
  get shopping() { return tr("shopping", "购物"); },
  get nightlife() { return tr("nightlife", "夜生活"); },
};

function guidePrefsPromptLines(p: GuidePrefsInput): string[] {
  const party: string[] = [tr(`${p.partySize} traveler${plural(p.partySize)}`, `${p.partySize} 人`)];
  if (p.hasKids) party.push(tr("with children", "有儿童同行"));
  if (p.hasElders) party.push(tr("with seniors", "有长辈同行"));
  if (!p.hasKids && !p.hasElders) party.push(tr("adults only", "全是成人"));
  return [
    tr(`Party: ${party.join(", ")}`, `出行人数与构成：${party.join("，")}`),
    tr(`Getting around (important: routes and connections follow this): ${TRANSPORT_LABEL[p.transport] ?? p.transport}`, `交通方式（关键，按这个排动线与衔接）：${TRANSPORT_LABEL[p.transport] ?? p.transport}`),
    tr(`Pace: ${PACE_LABEL[p.pace] ?? p.pace}`, `游玩节奏：${PACE_LABEL[p.pace] ?? p.pace}`),
    tr(`Interests: ${p.interests.length > 0 ? p.interests.map((i) => INTEREST_LABEL[i] ?? i).join(", ") : "no particular preference, use each city's classic spots"}`, `兴趣偏好：${p.interests.length > 0 ? p.interests.map((i) => INTEREST_LABEL[i] ?? i).join("、") : "无特别偏好，按城市经典点安排"}`),
    tr(`Food: ${p.localFood ? "wants local specialties" : "local specialties not required"}; restaurant budget ${BUDGET_LABEL[p.budgetTier] ?? p.budgetTier}${p.dietNotes.trim() ? `; dietary restrictions / allergies: ${p.dietNotes.trim()}` : ""}`, `餐饮：${p.localFood ? "想吃当地特色" : "不强求当地特色"}；餐厅预算档位 ${BUDGET_LABEL[p.budgetTier] ?? p.budgetTier}${p.dietNotes.trim() ? `；忌口/过敏：${p.dietNotes.trim()}` : ""}`),
    p.mustVisit.trim() ? tr(`Must see (named by the user; must be included, verify these first against place data): ${p.mustVisit.trim()}`, `必去点（用户点名，必须排进去并优先用地点资料核实）：${p.mustVisit.trim()}`) : tr("Must see: none", "必去点：无"),
    p.avoidText.trim() ? tr(`Does not want (do not include): ${p.avoidText.trim()}`, `明确不想去（不要排）：${p.avoidText.trim()}`) : tr("Does not want: none", "不想去：无"),
    p.specialRequests.trim()
      ? tr(`Special requests (the user's own words; they must really shape the choice of places and the schedule, e.g. include hot springs if asked for, or avoid places with long lines and go off-peak): ${p.specialRequests.trim()}`, `特殊需求（用户选填原话，必须实际落实到选点与排程，例如想找温泉就排温泉、不想排队就避开排队名店并错峰）：${p.specialRequests.trim()}`)
      : tr("Special requests: none", "特殊需求：无"),
  ];
}

const okResponse = z.object({ ok: z.boolean() });
/** With a sentence for the user, or for the agent that called. */
const saidResponse = z.object({ ok: z.boolean(), message: z.string() });

const dedupeReportResponse = z.object({
  ok: z.literal(true),
  removedIds: z.array(z.number()),
  keptIds: z.array(z.number()),
  message: z.string(),
});

// ---------- guide generation, shared by generateGuide & createIdeaTrip ----------

// The creation form's transport preference (flight / car / train) describes
// how the traveler reaches the destination; the guide routes legs by how
// they move *within* a city, so only car maps to car — flight/train
// arrivals still get around on public transit.
function guideTransportFromPref(pref: string): "car" | "transit" | "taxi" {
  return pref === "car" ? "car" : "transit";
}

// Return the trip's guide prefs, seeding them on first use from what the
// trip itself already states (party size, transport preference, and the
// creation-time requirements saved as a trip-level note). Seeding — rather
// than refusing to generate without a questionnaire — is what lets a newly
// created plan arrive WITH its recommendation guide; the user can still
// refine the answers afterwards via “Edit answers” and regenerate.
async function ensureGuidePrefs(ctx: Ctx, trip: TripRowT, specialRequestsSeed = ""): Promise<GuidePrefsInput> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, trip.id));
  const existing = rows[0];
  if (existing) return toGuidePrefs(existing);
  // Only an explicit seed (the requirements typed when an idea trip was
  // created) becomes “Special requests”. Arbitrary trip notes — appended check-in
  // instructions, screenshots' text — are never promoted into a binding
  // "must be honored" request for the guide.
  const special = specialRequestsSeed.trim();
  const prefs: GuidePrefsInput = {
    partySize: Math.min(30, Math.max(1, trip.partySize ?? 2)),
    hasKids: false,
    hasElders: false,
    transport: guideTransportFromPref(trip.transportPref ?? ""),
    pace: "moderate",
    interests: [],
    localFood: true,
    dietNotes: "",
    budgetTier: "mid",
    mustVisit: "",
    avoidText: "",
    specialRequests: special,
  };
  await db
    .insert(schema.guidePrefs)
    .values({
      tripId: trip.id,
      partySize: prefs.partySize,
      hasKids: false,
      hasElders: false,
      transport: prefs.transport,
      pace: prefs.pace,
      interestsJson: "[]",
      localFood: true,
      dietNotes: "",
      budgetTier: "mid",
      mustVisit: "",
      avoidText: "",
      specialRequests: prefs.specialRequests,
      updatedAt: new Date(),
    })
    .onConflictDoNothing();
  return prefs;
}

// Mark the guide as generating and spawn the research agent that fills it
// via saveGuide. Used by the “Create guide” button and, automatically, by
// createIdeaTrip so a new plan never lands without its recommendation plan.
// ---- guide run / swap liveness (one rule shared by every reader) ----
const GUIDE_RUN_STALE_MS = 20 * 60_000;
const GUIDE_SWAP_STALE_MS = 15 * 60_000;
type GuideRowT = typeof schema.guides.$inferSelect;

async function readGuideRunStartedAt(ctx: Ctx, tripId: number): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta).where(eq(schema.meta.key, `guide_gen_started_${tripId}`));
  return rows[0]?.value ? Number(rows[0].value) : NaN;
}
// A 'generating' row whose run started more than 20 minutes ago belongs to a
// dead run (its agent never called back). Measured from the current run's
// stamp; rows from before run-stamping fall back to generatedAt / createdAt.
function guideRunIsStale(guide: GuideRowT, runStartedAt: number): boolean {
  const startMs =
    Number.isFinite(runStartedAt) && runStartedAt > 0
      ? runStartedAt
      : guide.generatedAt != null
        ? guide.generatedAt.getTime()
        : guide.createdAt.getTime();
  return Date.now() - startMs > GUIDE_RUN_STALE_MS;
}
// Swap marker value: "<stopId>|<startedMs>" (older rows: just "<stopId>").
function parseSwapMarker(value: string | null | undefined): { stopId: number; startedAt: number | null } | null {
  if (!value) return null;
  const [idPart, tsPart] = value.split("|");
  const stopId = Number(idPart);
  if (!Number.isFinite(stopId) || stopId <= 0) return null;
  const ts = tsPart != null ? Number(tsPart) : NaN;
  return { stopId, startedAt: Number.isFinite(ts) && ts > 0 ? ts : null };
}
// Clears every trip's swap marker that points at this stop (callbacks for a
// stop that has since been deleted cannot look its trip up any more).
async function clearSwapMarkersFor(ctx: Ctx, stopId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta);
  for (const m of rows) {
    if (!m.key.startsWith("guide_swap_")) continue;
    if (parseSwapMarker(m.value)?.stopId === stopId) await setMetaValue(ctx, m.key, "");
  }
}

// Same as startGuideGeneration, but a thrown spawn (rather than ok:false)
// can never leave the guide stuck at 'generating' with no run behind it.
async function startGuideGenerationSafe(ctx: Ctx, trip: TripRowT, prefs: GuidePrefsInput): Promise<{ started: boolean; message: string }> {
  try {
    return await startGuideGeneration(ctx, trip, prefs);
  } catch (e) {
    const db = ctx.db<typeof schema>();
    const reason = e instanceof Error ? e.message : String(e);
    await db
      .update(schema.guides)
      .set({ status: "failed", statusNote: tr(`Could not start: ${reason}`, `生成启动失败：${reason}`).slice(0, 200) })
      .where(eq(schema.guides.tripId, trip.id));
    ctx.invalidateQueries();
    return { started: false, message: tr("The guide could not be started. Please try again in a moment.", "攻略生成未能启动，请稍后重试。") };
  }
}

async function startGuideGeneration(ctx: Ctx, trip: TripRowT, prefs: GuidePrefsInput): Promise<{ started: boolean; message: string }> {
  const db = ctx.db<typeof schema>();
  // A live run is never started twice (double tap, two devices): the second
  // research agent would later wipe and replace the first one's guide.
  const currentRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, trip.id));
  const current = currentRows[0];
  if (current && current.status === "generating" && !guideRunIsStale(current, await readGuideRunStartedAt(ctx, trip.id))) {
    return { started: false, message: tr("The guide is being written and will appear when it is ready.", "攻略正在生成中，完成后将自动显示。") };
  }
  const segs = (await db.select().from(schema.segments).where(eq(schema.segments.tripId, trip.id))).sort((a, b) => a.sortOrder - b.sortOrder);
  const skeleton = buildTripSkeleton(trip, segs);
  const weatherLines = await buildGuideWeatherLines(ctx, trip.id);
  await db
    .insert(schema.guides)
    .values({ tripId: trip.id, status: "generating", statusNote: "", generatedAt: null })
    .onConflictDoUpdate({ target: schema.guides.tripId, set: { status: "generating", statusNote: "" } });
  await setMetaValue(ctx, `guide_swap_${trip.id}`, "");
  // Stamp this run's start: buildGuideView's stale-run healing keys off
  // it, so a fresh regeneration is never mistaken for the previous
  // completed guide (whose generatedAt stays untouched until saveGuide).
  const runStartedAt = Date.now();
  await setMetaValue(ctx, `guide_gen_started_${trip.id}`, String(runStartedAt));
  const result = await ctx.agent.spawnTask(
    [
      tr(`Task: write a day-by-day travel guide for a trip (a recommended plan: sights + restaurants + special local events + hotel anchors + routes), then submit it in one call to this artifact's saveGuide action (tripId=${trip.id}). Only write the guide; do not change any existing trip, checklist or voucher. The trip's items may be confirmed bookings or still drafts marked "Planned · not booked": drafts are just as much the real frame of the trip (dates, cities, moves between cities and nights follow the skeleton), so fill every day as usual and do not leave days empty or cover only one or two days because something is not booked.`, `任务：为一趟旅行生成逐日游玩攻略（旅行推荐计划：景点 + 餐厅 + 当地特殊活动 + 酒店锚点 + 动线），完成后通过本 artifact 的 saveGuide action 一次性提交（tripId=${trip.id}）。只生成攻略，不要改动任何已有行程、清单或凭证。行程段可能是已预订的确认段，也可能仍是「规划 · 未预订」的草案段：草案段同样是真实行程框架（日期、城市、城际移动、住宿窗口以骨架为准），攻略照常逐日排满，不要因为未预订就留空或只排一两天。`),
      tr("[TRIP SKELETON — the guide may only use the free time; arrival / departure times, hotel locations and moves between cities follow the skeleton]", "【行程骨架 — 攻略只能往空档里排，抵达/离开时刻、酒店位置、城际移动都以骨架为准】"),
      skeleton,
      tr("[TRAVEL QUESTIONNAIRE — the choice of places must follow these answers]", "【出行问卷 — 排点必须服从这些答案】"),
      ...guidePrefsPromptLines(prefs),
      tr("[REAL WEATHER FORECAST FOR THE TRIP DATES]", "【行程日期的真实天气预报】"),
      weatherLines || tr("(No forecast covers the trip dates yet: pass null for weatherNote on every day, write nothing about weather, and do not substitute seasonal climate for a forecast.)", "（暂无覆盖行程日期的预报数据：所有天的 weatherNote 一律传 null，不要写任何天气内容，也不要用季节气候推测代替预报。）"),
      tr("[PLACES MUST BE REAL — HARD RULES]", "【地点真实性 — 硬性规则】"),
      tr("1) Every sight and restaurant must first be verified against place data: search with /opt/hatch/bin/local-search (sights by interest group, e.g. top attractions / historic sites / museums / parks; restaurants with best local restaurants, etc.; --location takes the city's full name, e.g. \"Lisbon, Portugal\"; verify must-see places named by the user by name with --search-type known_place), then get details in bulk with /opt/hatch/bin/places details <one or more place_id> --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0. Name, street address, latitude / longitude (details.location or entrance_pins), rating (details.rating) and price level (details.price_level) may only be copied from the details record. Do not use a place that local-search does not resolve or that has no details; do not use one that is permanently closed (is_permanently_closed). Never add a place, rating or price from memory or from web articles.", "1) 每个景点和餐厅都必须先经地点资料核实：用 /opt/hatch/bin/local-search 检索（景点按兴趣分组查，如 top attractions / historic sites / museums / parks；餐厅查 best local restaurants 等；--location 写城市全称，如 \"Lisbon, Portugal\"；用户点名的必去点用 --search-type known_place 按名称核实），再用 /opt/hatch/bin/places details <place_id 可多个> --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0 批量取详情。名称、街道地址、经纬度（details.location 或 entrance_pins）、评分（details.rating）、价位（details.price_level）只能照抄详情记录。local-search 没解析到、或 details 取不到的地点不要用；永久关闭（is_permanently_closed）的不要用。绝不凭记忆或网络文章补地点、补评分、补价格。"),
      tr("2) Leave fields the record does not have empty: pass null for a missing rating / ratingCount; when the price per person is only known as price_level write a band such as \"$$ · mid-range\" and do not make up an amount; signature (signature dishes) lists only what fields such as rich_offerings / known-for state explicitly, otherwise an empty string; needsReservation is true / false only when the data clearly supports it, otherwise null.", "2) 记录里没有的字段如实留空：rating / ratingCount 没有就传 null；人均价位只有 price_level 时写成 \"$$ · 中档\" 这类档位写法，不要编造具体金额；招牌菜 signature 只写详情里 rich_offerings / known-for 等字段明确列出的，没有就留空字符串；needsReservation 只在资料明确支持时填 true/false，否则 null。"),
      tr("3) Photos (every place needs a picture): prefer real photos — choose a real photo of the place with media_type IMAGE from the details' gallery / special_photos, download it with curl, confirm with file or gm identify that it is JPEG/PNG/WebP, then put it as base64 in imageBase64 with imageSource 'real' (if larger than about 900KB, shrink it first with gm convert -resize 1200x). For an event use a real photo of its venue (the venue verified against place data too). If no real photo can be obtained pass imageBase64 null and imageSource 'none' — the server then generates an AI illustration for that place (the app labels it as an illustration), so do not drop a good place for lack of a photo; but never pass off a picture of another place as this one.", "3) 照片（每个点必须有图）：优先真实照片 — 从详情 gallery / special_photos 中挑一张 media_type 为 IMAGE 的该地点真实照片，curl 下载到本地，用 file 或 gm identify 确认是 JPEG/PNG/WebP 后转 base64 放在 imageBase64、imageSource 传 'real'（大于约 900KB 先用 gm convert -resize 1200x 缩小）。活动（event）的照片用其举办场地的真实照片（场地同样经地点资料核实）。实在拿不到真实照片时 imageBase64 传 null、imageSource 传 'none' — 服务端会自动为该点生成一张 AI 示意图补齐（界面会标「示意图」），所以不要因为没照片就删掉好点；但绝不拿别的地点的图片冒充实拍。"),
      tr("[PLANNING THE DAYS]", "【排天规则】"),
      tr("4) One timeline per day, always in the order morning → lunch → afternoon → dinner → evening. On an arrival day landing in the afternoon / evening: only dinner and something light near the hotel; on the departure day only something light in the morning; days that move between cities (train / flight) are automatically light (at most 1 light place before and 1 after the move + that day's meals). Number of sights by pace: relaxed about 2 a day, moderate about 3, packed about 4; plan an evening only when the pace is moderate / packed or the interests include nightlife.", "4) 每天一条时间轴，顺序固定 morning → lunch → afternoon → dinner → evening。抵达日下午/晚上才落地：只排晚餐与酒店附近的轻量点；离开日只排上午轻量点；城际移动日（火车/航班跨城）自动轻量化（移动前后各至多 1 个轻量点 + 当天餐饮）。景点数量按节奏：悠闲 每天约 2 个、适中 约 3 个、紧凑 约 4 个；evening 只在节奏适中/紧凑或兴趣含夜生活时排。"),
      tr("5) Restaurants: for lunch and for dinner one main pick (isAlt=false) + one alternative (isAlt=true, submitted right after the main pick), placed along that day's route (close to the sights before and after). With children / seniors avoid places that run late or have long lines (mention it in highlight only when the data supports it). Dietary restrictions / allergies: always avoid conflicting cuisines and ingredients.", "5) 餐厅：午餐（lunch）与晚餐（dinner）各主推 1 家（isAlt=false）+ 备选 1 家（isAlt=true，紧跟主推提交），位置要顺当天动线（离前后景点近）。有儿童/长辈时避免深夜与排队过久的店（资料支持时才写进 highlight）。忌口/过敏必须避开冲突的菜系与食材。"),
      tr("6) Connections, travelFromPrev: in submission order (including main restaurant picks, not alternatives), every place but the first of the day states how to get there from the one before. Compute the straight-line distance from the two coordinates (haversine in python3) and estimate the time by the questionnaire's way of getting around: walking about 5 km/h; public transport about 15 km/h plus waiting; car / taxi about 25 km/h in town plus 5 minutes. Write it like \"Walk 650 m · about 8 min\" or \"Drive 2.3 km · about 10 min\". Parking hints for drivers: only be specific when the details give parking information, otherwise always write \"Parking: check a nearby parking lot on the map before you go\"; directions for public transport may only be geographic (e.g. \"about 15 min west\"), never make up line numbers. For the first place of the day travelFromPrev is the way from the hotel (e.g. \"From the hotel: walk 400 m · about 5 min\", estimated from the hotel's address and the place's coordinates); leave an empty string when it cannot be estimated.", "6) 衔接 travelFromPrev：按提交顺序（含餐厅主推、不含备选），除每天第一个点外都要写与上一点的衔接。用两点经纬度算直线距离（python3 算 haversine），按问卷交通方式估时：步行约 5km/h；公交约 15km/h 并计等车；自驾/打车市区约 25km/h 并加 5 分钟。写法如「步行 650m · 约 8 分钟」「驾车 2.3km · 约 10 分钟」。自驾的停车提示：只有详情资料明确给出停车信息时才写具体的，否则统一写「停车：临行前在地图确认附近停车场」；公交的方向提示只能写地理方位（如「向西约 15 分钟」），不要编造线路号。每天第一个点的 travelFromPrev 写从酒店出发的衔接（如「从酒店步行 400m · 约 5 分钟」，距离按酒店地址所在位置与该点经纬度估算），估算不出就留空字符串。"),
      tr("7) highlight: one English sentence per place on what makes it worth it, based only on the details' description / categories / offerings; do not make up founding years, legends or other details the data does not have. name is the official name from the details; always leave nameZh as an empty string. stayLabel is the suggested time there, e.g. \"about 1.5 hours\".", "7) highlight 每个点 1 句中文亮点，只能基于详情的 description / categories / offerings 写，不要编造历史年份、典故等资料里没有的细节。name 用详情里的正式名称；nameZh 只在该地点有广为人知的中文名时才填，否则留空。stayLabel 写建议停留时长，如「约 1.5 小时」。"),
      tr("8) weatherNote: write one sentence only when a forecast for that day is given above (e.g. \"Snow today · indoor places first\"), and when snow / severe cold really is forecast, put indoor places (museums, covered markets, etc.) on that day; pass null for days without a forecast.", "8) weatherNote：只有上面给了该日预报时才写一句（如「当天有雪 · 优先室内点」），且真有下雪/严寒预报时把室内点（博物馆、室内市场等）优先排进那天；没有预报的日子传 null。"),
      tr("9) Submitting: saveGuide's days cover every day of the trip: date is YYYY-MM-DD, dateLabel is an English label such as \"Wed, Nov 25\", cityLabel is the English name of that day's city, theme is one sentence with the day's theme. Do not pass sortOrder for stops; they are saved in array order.", "9) 提交：saveGuide 的 days 覆盖行程每一天：date 为 YYYY-MM-DD，dateLabel 用骨架里的中文日期标签（如「11月25日 周三」），cityLabel 为当天所在城市中文名，theme 为一句当天主题。stops 的 sortOrder 不用传，按数组顺序入库。"),
      tr("10) If the place search fails completely for a city: submit an empty stops array for that day with the theme \"Place data unavailable\"; if no real place data can be obtained at all, do not make anything up — call markGuideFailed (tripId and a one-sentence reason) and stop.", "10) 若某个城市的地点检索彻底失败：那天 stops 提交空数组、theme 写「地点资料暂缺」；若整体都拿不到真实地点资料，不要编造 — 调用 markGuideFailed（tripId 与一句原因）后结束。"),
      tr(`[RUN NUMBER] The runId of this run is "${runStartedAt}": pass runId="${runStartedAt}" exactly as it is whenever you call saveGuide or markGuideFailed (it identifies this run; submissions from outdated runs are ignored).`, `【运行编号】本次生成的 runId 是 "${runStartedAt}"：调用 saveGuide 或 markGuideFailed 时都必须原样带上参数 runId="${runStartedAt}"（用于识别本次运行，过期运行的提交会被忽略）。`),
      tr("[SPECIAL LOCAL EVENTS — search for these specifically and feature them]", "【当地特殊活动 — 必须专门检索，重点推荐】"),
      tr("11) For every city on the trip, search the web for local events by \"city × dates of the stay there\" (festivals, markets, light displays, exhibitions, shows, sports): verify the date range and the actual opening days, preferably on the event's own site or the city's official tourism site. An event whose dates overlap the stay goes into that day's plan as a featured pick with kind='event' and isFeatured=true: eventStartDate / eventEndDate are the verified dates (YYYY-MM-DD), eventSourceUrl is the full URL of the page you verified it on (copied, not assembled), and highlight's first sentence starts with \"Featured:\" and gives the event dates. Put an event on a day and at a time when it is really open (a market open Thursday to Sunday cannot be on a Tuesday); an event takes the place of one sight (replacing it, not adding to it, so the day is not overloaded). Leave out events whose dates cannot be verified, and never make up an event or a date.", "11) 对行程经过的每个城市，按「城市 × 该城停留日期窗」用网络检索当地活动（节庆、市集、点灯、展览、演出、赛事）：优先活动官网与城市官方旅游局页面核实活动日期范围与具体开放日。日期与停留重叠的活动，作为 kind='event'、isFeatured=true 的重点推荐排进当天计划：eventStartDate / eventEndDate 填核实过的活动起止日期（YYYY-MM-DD），eventSourceUrl 填核实页面的完整 URL（照抄，不要拼凑），highlight 第一句写明「重点推荐」与活动日期。活动要排在它实际开放的那一天与时段（例如只在周四至周日开放的市集，不能排在周二）；活动占一个景点名额（替换而不是叠加，避免当天过载）。核实不了日期的活动不要排，绝不编造活动或日期。"),
      tr("12) Find and verify all events yourself for each city following rule 11; do not reuse event information from other trips or earlier years.", "12) 活动线索全部由你按规则 11 对每个城市自行检索核实，不要套用其他行程或往年的活动信息。"),
      tr("[A HOTEL ANCHOR FOR EVERY DAY]", "【每天的酒店锚点】"),
      tr("13) The first of each day's stops is a hotel anchor with kind='hotel' and slot='stay': the hotel of that night in the skeleton (on the departure day, the one being checked out of). Verify it by name with local-search known_place, then get address, coordinates and a real photo with places details, under the same rules as sights; highlight is \"Tonight's stay\" or \"Check-out today\"; leave stayLabel / travelFromPrev empty. Do not submit an anchor for a hotel that cannot be verified (do not make up coordinates). Hotel anchors are not part of the travelFromPrev chain, which still runs along sights / restaurants / events. When a draft item only suggests an area to stay and names no hotel, do not make up an anchor; skip it.", "13) 每天 stops 的第一个提交一个 kind='hotel'、slot='stay' 的酒店锚点：就是骨架里当晚入住的酒店（离开日是退房的那家）。用 local-search known_place 按酒店名核实，再用 places details 取地址、经纬度与真实照片，规则与景点相同；highlight 写「今晚住宿」或「今日退房」，stayLabel / travelFromPrev 留空。核实不到的酒店不要提交锚点（不要编造坐标）。酒店锚点不参与 travelFromPrev 衔接链，衔接仍按景点/餐厅/活动主线计算。草案段只有住宿区域建议、没有具体酒店时，不要编造酒店锚点，跳过即可。"),
    ].join("\n"),
    // A deliberate user click must always start real work: with a fixed
    // dedupeKey (and a byte-identical message) the daemon single-flights
    // the call into the previous run while that run is active or
    // recently terminal — including a zombie run that will never call
    // saveGuide — and returns ok, so the tap looked successful but
    // nothing executed. A per-run key + allowParallel opts this explicit
    // regeneration out of both single-flight layers; the UI hides the
    // button while a run is live, so parallel duplicates can't start
    // from ordinary use.
    { expectsAction: "saveGuide", dedupeKey: `guide-gen-${trip.id}-${runStartedAt}`, allowParallel: true },
  );
  if (!result.ok) {
    await db.update(schema.guides).set({ status: "failed", statusNote: tr(`Could not start: ${result.error}`, `生成启动失败：${result.error}`).slice(0, 200) }).where(eq(schema.guides.tripId, trip.id));
    ctx.invalidateQueries();
    return { started: false, message: tr("The guide could not be started. Please try again in a moment.", "攻略生成未能启动，请稍后重试。") };
  }
  ctx.invalidateQueries();
  return { started: true, message: tr("The guide is being written and will appear when it is ready.", "正在生成攻略，完成后将自动显示。") };
}

// ---------- paste / image import ----------

const importParsedSegmentShape = z.object({
  type: bookingTypeEnum,
  title: z.string(),
  subtitle: z.string(),
  startAt: z.string(),
  endAt: z.string().nullable(),
  dateLabel: z.string(),
  startLabel: z.string(),
  endLabel: z.string(),
  address: z.string().nullable(),
  bookingRef: z.string().nullable(),
  provider: z.string(),
  priceText: z.string().nullable(),
  detailText: z.string(),
  alertText: z.string().nullable(),
  // True when the source material is a scannable credential (boarding pass /
  // e-ticket / ticket with a QR code or barcode printed on it).
  hasQrCode: z.boolean().default(false),
  // Place names as the material states them (empty when it does not): the
  // city of a stay / meal / activity, and both ends of a transport leg.
  city: z.string().default(""),
  fromCity: z.string().default(""),
  toCity: z.string().default(""),
  // Free-cancellation deadline when the material states one.
  cancelBy: z.string().nullable().default(null),
});

const importParseResultShape = z.object({
  summary: z.string(),
  segments: z.array(importParsedSegmentShape),
});

const importParseResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  summary: z.string(),
  segments: z.array(importParsedSegmentShape),
});

function normalizeParsedSegment(s: z.infer<typeof importParsedSegmentShape>): z.infer<typeof importParsedSegmentShape> {
  let startAt = s.startAt.trim();
  // Accept "YYYY-MM-DD HH:MM" or date-only; normalize to YYYY-MM-DDTHH:MM
  if (/^\d{4}-\d{2}-\d{2}$/.test(startAt)) startAt = `${startAt}T12:00`;
  else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(startAt)) startAt = startAt.replace(" ", "T").slice(0, 16);
  else startAt = startAt.slice(0, 16);
  let endAt = s.endAt;
  if (endAt) {
    const e = endAt.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(e)) endAt = `${e}T12:00`;
    else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(e)) endAt = e.replace(" ", "T").slice(0, 16);
    else endAt = e.slice(0, 16);
    if (!/^\d{4}-\d{2}-\d{2}T/.test(endAt) || !hasValidDatePart(endAt)) endAt = null;
  }
  // No real date → startAt stays "" (never a dateless "T12:00"); every
  // writer rejects it via hasValidDatePart and the client shows it as unset.
  const datePart = isValidYmd(startAt.slice(0, 10)) ? startAt.slice(0, 10) : "";
  const dateLabel = s.dateLabel.trim() || datePart;
  return {
    type: s.type,
    title: s.title.trim() || tr("Untitled item", "未命名行程段"),
    subtitle: s.subtitle.trim(),
    startAt: !datePart ? "" : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(startAt) ? startAt : `${datePart}T12:00`,
    endAt,
    dateLabel,
    startLabel: s.startLabel.trim() || dateLabel,
    endLabel: s.endLabel.trim(),
    address: s.address?.trim() ? s.address.trim() : null,
    bookingRef: s.bookingRef?.trim() ? s.bookingRef.trim() : null,
    provider: s.provider.trim(),
    // A leg deferring its price to the outbound leg carries no price, so a
    // round-trip total is never counted twice.
    priceText: s.priceText?.trim() && !PRICE_ELSEWHERE_RE.test(s.priceText) ? s.priceText.trim() : null,
    detailText: s.detailText.trim(),
    alertText: s.alertText?.trim() ? s.alertText.trim() : null,
    hasQrCode: s.hasQrCode ?? false,
    city: (s.city ?? "").trim(),
    fromCity: (s.fromCity ?? "").trim(),
    toCity: (s.toCity ?? "").trim(),
    cancelBy: cancelByOf(s.cancelBy),
  };
}

function cancelByOf(value: string | null | undefined): string | null {
  const v = value ? normalizeDateTime(value) : "";
  return v && hasValidDatePart(v) ? v : null;
}

// The segment an append "update" would write: fields the material states
// win; everything the material leaves out (empty title / labels, a
// date-only start, no end) is taken from the matched stored segment instead
// of from generic placeholders — so a seat-change notice without a time
// never moves the departure to 12:00 or renames the segment.
function overlayParsedOnMatch(match: SegmentRow, raw: z.infer<typeof importParsedSegmentShape>): z.infer<typeof importParsedSegmentShape> {
  const n = normalizeParsedSegment(raw);
  const rawStart = raw.startAt.trim();
  let startAt = match.startAt;
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawStart) && isValidYmd(rawStart)) {
    // Date only: keep the stored time of day.
    startAt = rawStart === match.startAt.slice(0, 10) ? match.startAt : `${rawStart}${match.startAt.slice(10)}`;
  } else if (hasValidDatePart(n.startAt)) {
    startAt = n.startAt;
  }
  let endAt = match.endAt;
  const rawEnd = (raw.endAt ?? "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawEnd) && isValidYmd(rawEnd)) {
    endAt = match.endAt && rawEnd === match.endAt.slice(0, 10) ? match.endAt : `${rawEnd}${match.endAt?.slice(10) ?? ""}`;
  } else if (n.endAt) {
    endAt = n.endAt;
  }
  return {
    ...n,
    title: raw.title.trim() || match.title,
    startAt,
    endAt,
    dateLabel: raw.dateLabel.trim() || match.dateLabel,
    startLabel: raw.startLabel.trim() || match.startLabel,
    endLabel: raw.endLabel.trim() || match.endLabel,
    subtitle: raw.subtitle.trim() || match.subtitle,
    provider: raw.provider.trim() || match.provider,
    detailText: raw.detailText.trim() || match.detailText,
  };
}

// ---------- multi-trip grouping ----------
// Rule: a batch of new segments is first clustered by date continuity
// (a gap of more than 10 days between one cluster's last day and the next
// segment's first day starts a new cluster). A cluster joins an existing
// trip only when its date range overlaps that trip's range or directly
// adjoins it (within 3 days on either side); otherwise it becomes a new
// trip. Existing trips are never merged into each other, and a far-away
// trip can never be folded into an unrelated one. (The rule itself lives in
// classify.ts.)
type TripRowT = typeof schema.trips.$inferSelect;
async function expandTripRange(ctx: Ctx, trip: TripRowT, start: string, end: string): Promise<void> {
  // Never let a malformed value become a trip date ("T12:00" sorts after
  // every real date and used to become the trip's endDate).
  if (!isValidYmd(start) || !isValidYmd(end)) return;
  const newStart = start < trip.startDate ? start : trip.startDate;
  const newEnd = end > trip.endDate ? end : trip.endDate;
  if (newStart === trip.startDate && newEnd === trip.endDate) return;
  trip.startDate = newStart;
  trip.endDate = newEnd;
  const db = ctx.db<typeof schema>();
  await db.update(schema.trips).set({ startDate: newStart, endDate: newEnd }).where(eq(schema.trips.id, trip.id));
}

// A trip covers exactly its bookings and plans: after a segment is edited,
// moved, deleted or restored, the trip's dates are refitted to what is
// left. Cancelled bookings do not count, and neither do "missing" cards —
// they follow the bookings, not the other way round — unless nothing else
// is left. A trip with no segment keeps its dates.
async function refitTripRange(ctx: Ctx, tripId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const live = (await db.select().from(schema.segments).where(eq(schema.segments.tripId, tripId))).filter((s) => s.status !== "cancelled" && hasValidDatePart(s.startAt));
  const bookings = live.filter((s) => s.type !== "gap");
  const segs = bookings.length > 0 ? bookings : live;
  if (segs.length === 0) return;
  const range = clusterRange(segs);
  if (!isValidYmd(range.start) || !isValidYmd(range.end)) return;
  await db.update(schema.trips).set({ startDate: range.start, endDate: range.end }).where(eq(schema.trips.id, tripId));
}

// A booking that fills a "missing" card is, by that act, the leg or the
// stay the card stood for. When it does not say for itself where it runs
// (no place fields, no "A → B" title) or where it is, it takes the card's
// places — otherwise the same card would be derived all over again.
function placesFromGap(
  gap: SegmentRow,
  booking: { type: string; title: string; address: string | null; city: string; fromCity: string; toCity: string },
): { city: string; fromCity: string; toCity: string } {
  const own = { city: booking.city, fromCity: booking.fromCity, toCity: booking.toCity };
  if (isTransportType(booking.type)) {
    const route = routeOf(booking.title);
    if (own.fromCity || own.toCity || (route != null && route.from !== "" && route.to !== "")) return own;
    return { ...own, fromCity: gap.fromCity, toCity: gap.toCity };
  }
  if (booking.type === "hotel" && !own.city && !booking.address?.trim()) return { ...own, city: gap.city };
  return own;
}

async function createTripForCluster(
  ctx: Ctx,
  cluster: ScanItem[],
  sourceLabel: string,
  summary: string,
): Promise<TripRowT | null> {
  const db = ctx.db<typeof schema>();
  const range = clusterRange(cluster);
  if (!isValidYmd(range.start) || !isValidYmd(range.end)) return null;
  const created = await db
    .insert(schema.trips)
    .values({ title: buildNewTripTitle(cluster, sourceLabel), startDate: range.start, endDate: range.end, summary })
    .returning();
  return created[0] ?? null;
}

// ---------- safe scan preview + import batches ----------
// The global email scan never writes directly any more. The scanning agent
// stages what it found (stageScanResults → meta.scan_preview); the dashboard
// classifies every staged item as new / fills a gap / skipped (already recorded); only when the
// user taps “Save” does applyClassifiedItems write — and it only ever
// inserts new segments, fills gap rows, and creates/expands trips. Existing
// formal segments, manual segments, user notes, checklist state and vouchers
// are never modified by a scan. Every confirmed write records an
// import_batches row whose payload can roll that one batch back.

const scanItemShape = z.object({
  type: bookingTypeEnum,
  // What the email says about the booking: a confirmation (default), a
  // change to one already made, or its cancellation.
  kind: z.enum(["confirmation", "change", "cancellation"]).default("confirmation"),
  title: z.string().min(1),
  subtitle: z.string().default(""),
  startAt: z.string().min(10),
  endAt: z.string().nullable().optional(),
  dateLabel: z.string().default(""),
  startLabel: z.string().default(""),
  endLabel: z.string().default(""),
  address: z.string().nullable().optional(),
  bookingRef: z.string().nullable().optional(),
  provider: z.string().default(""),
  priceText: z.string().nullable().optional(),
  detailText: z.string().default(""),
  alertText: z.string().nullable().optional(),
  sourceMessageId: z.string().nullable().optional(),
  // Where the facts came from: shown in the preview so the user can judge
  // the source, and used to tell which of two emails is the newer one.
  sourceSender: z.string().nullable().optional(),
  sourceSubject: z.string().nullable().optional(),
  sourceDate: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  fromCity: z.string().nullable().optional(),
  toCity: z.string().nullable().optional(),
  cancelBy: z.string().nullable().optional(),
  vouchers: z.array(voucherInputShape).max(3).optional(),
});

function cleanText(v: string | null | undefined, max: number): string | null {
  const t = (v ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

function normalizeScanItem(item: z.infer<typeof scanItemShape>): ScanItem {
  const endAt = item.endAt ? normalizeDateTime(item.endAt) : null;
  const cancelBy = item.cancelBy ? normalizeDateTime(item.cancelBy) : null;
  // Write-time text hygiene: provenance narration is dropped from details,
  // and a leg that defers its price to the outbound leg carries no price,
  // so a round-trip total is never counted twice.
  const priceText = item.priceText?.trim() ? item.priceText.trim() : null;
  return {
    type: item.type,
    kind: item.kind ?? "confirmation",
    title: item.title,
    subtitle: item.subtitle ?? "",
    startAt: normalizeDateTime(item.startAt),
    endAt: endAt && hasValidDatePart(endAt) ? endAt : null,
    dateLabel: item.dateLabel ?? "",
    startLabel: item.startLabel ?? "",
    endLabel: item.endLabel ?? "",
    address: item.address ?? null,
    bookingRef: item.bookingRef?.trim() ? item.bookingRef.trim() : null,
    provider: item.provider ?? "",
    priceText: priceText && PRICE_ELSEWHERE_RE.test(priceText) ? null : priceText,
    detailText: stripProvenance(item.detailText ?? ""),
    alertText: item.alertText ?? null,
    sourceMessageId: item.sourceMessageId?.trim() ? item.sourceMessageId.trim() : null,
    sourceSender: cleanText(item.sourceSender, 160),
    sourceSubject: cleanText(item.sourceSubject, 240),
    sourceDate: cleanText(item.sourceDate, 40),
    city: (item.city ?? "").trim(),
    fromCity: (item.fromCity ?? "").trim(),
    toCity: (item.toCity ?? "").trim(),
    cancelBy: cancelBy && hasValidDatePart(cancelBy) ? cancelBy : null,
    vouchers: (item.vouchers ?? []).map((v) => ({ dataBase64: v.dataBase64, mimeType: v.mimeType || "image/jpeg", label: v.label ?? "" })),
  };
}

// A staged preview is read back from storage on every page load, and may
// have been written by an earlier version of the app. Each entry is checked
// against the same shape a scan result has to meet and the newer fields are
// filled in; an entry that does not hold up is left out rather than
// failing the page.
function reviveScanItem(raw: unknown): ScanItem | null {
  const parsed = scanItemShape.safeParse(raw);
  if (!parsed.success) return null;
  const v = parsed.data;
  return {
    type: v.type,
    kind: v.kind,
    title: v.title,
    subtitle: v.subtitle,
    startAt: v.startAt,
    endAt: v.endAt ?? null,
    dateLabel: v.dateLabel,
    startLabel: v.startLabel,
    endLabel: v.endLabel,
    address: v.address ?? null,
    bookingRef: v.bookingRef ?? null,
    provider: v.provider,
    priceText: v.priceText ?? null,
    detailText: v.detailText,
    alertText: v.alertText ?? null,
    sourceMessageId: v.sourceMessageId ?? null,
    sourceSender: v.sourceSender ?? null,
    sourceSubject: v.sourceSubject ?? null,
    sourceDate: v.sourceDate ?? null,
    city: v.city ?? "",
    fromCity: v.fromCity ?? "",
    toCity: v.toCity ?? "",
    cancelBy: v.cancelBy ?? null,
    vouchers: (v.vouchers ?? []).map((x) => ({ dataBase64: x.dataBase64, mimeType: x.mimeType, label: x.label })),
  };
}

// ---------- incremental append ----------
// The trip-detail “Add trip information” panel is an append, never a regeneration:
// recognized material is classified per item — a new booking becomes a new
// segment, a changed booking (same booking identity) updates only its
// changed fields in place, and non-booking information becomes a trip note.
// Anything that cannot be matched or classified with confidence is marked
// "uncertain" and the user picks its fate in the preview; nothing uncertain
// is ever written silently. Guide rows, segment order, user notes and
// checklist state are never touched by an append.
type ParsedSegT = z.infer<typeof importParsedSegmentShape>;

const appendChangeShape = z.object({
  field: z.string(),
  label: z.string(),
  oldValue: z.string(),
  newValue: z.string(),
});
type AppendChange = z.infer<typeof appendChangeShape>;

const appendItemShape = z.object({
  key: z.string(),
  action: z.enum(["add", "update", "note", "uncertain", "duplicate"]),
  reason: z.string(),
  segment: importParsedSegmentShape.nullable(),
  matchedSegmentId: z.number().nullable(),
  matchedTitle: z.string().nullable(),
  changes: z.array(appendChangeShape),
  noteText: z.string(),
  noteDate: z.string().nullable(),
  noteSegmentId: z.number().nullable(),
  noteSegmentTitle: z.string().nullable(),
});
type AppendItem = z.infer<typeof appendItemShape>;

const appendParseResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  summary: z.string(),
  items: z.array(appendItemShape),
});

const appendParseResultShape = z.object({
  summary: z.string(),
  bookings: z.array(
    importParsedSegmentShape.extend({
      // "booking" = a clear confirmation or change notice; "unclear" =
      // fragmentary material that might be a booking but cannot be trusted
      // as one (no usable date/time/reference).
      certainty: z.enum(["booking", "unclear"]).default("booking"),
    }),
  ),
  notes: z.array(
    z.object({
      text: z.string(),
      date: z.string().nullable().default(null),
      segmentTitleHint: z.string().default(""),
    }),
  ),
});

const APPEND_FIELDS: Array<{
  field: string;
  label: string;
  old: (s: SegmentRow) => string | null;
  next: (s: ParsedSegT) => string | null;
}> = [
  { field: "title", get label() { return tr("Name", "名称"); }, old: (s) => s.title, next: (s) => s.title },
  { field: "startAt", get label() { return tr("Start time", "开始时间"); }, old: (s) => s.startAt, next: (s) => s.startAt },
  { field: "endAt", get label() { return tr("End time", "结束时间"); }, old: (s) => s.endAt, next: (s) => s.endAt },
  { field: "subtitle", get label() { return tr("Flight number / description", "航班号 / 说明"); }, old: (s) => s.subtitle, next: (s) => s.subtitle },
  { field: "startLabel", get label() { return tr("Departure", "出发信息"); }, old: (s) => s.startLabel, next: (s) => s.startLabel },
  { field: "endLabel", get label() { return tr("Arrival", "到达信息"); }, old: (s) => s.endLabel, next: (s) => s.endLabel },
  { field: "dateLabel", get label() { return tr("Date", "日期"); }, old: (s) => s.dateLabel, next: (s) => s.dateLabel },
  { field: "address", get label() { return tr("Address", "地址"); }, old: (s) => s.address, next: (s) => s.address },
  { field: "bookingRef", get label() { return tr("Booking number", "预订号"); }, old: (s) => s.bookingRef, next: (s) => s.bookingRef },
  { field: "provider", get label() { return tr("Carrier / merchant", "承运方 / 商家"); }, old: (s) => s.provider, next: (s) => s.provider },
  { field: "priceText", get label() { return tr("Price", "价格"); }, old: (s) => s.priceText, next: (s) => s.priceText },
  { field: "detailText", get label() { return tr("Details", "细节"); }, old: (s) => s.detailText, next: (s) => s.detailText },
  { field: "alertText", get label() { return tr("Note", "提醒"); }, old: (s) => s.alertText, next: (s) => s.alertText },
];

// Field-level diff between a stored segment and an incoming version of the
// same booking. A field the material does not mention (empty / null) is
// never treated as a change, so a partial notice cannot erase stored facts.
function appendChanges(oldSeg: SegmentRow, next: ParsedSegT): AppendChange[] {
  const out: AppendChange[] = [];
  for (const f of APPEND_FIELDS) {
    const nv = f.next(next);
    if (nv == null || nv.trim() === "") continue;
    const ov = f.old(oldSeg);
    if ((ov ?? "") !== nv) out.push({ field: f.field, label: f.label, oldValue: ov ?? tr("(none)", "（无）"), newValue: nv });
  }
  return out;
}

// Booking-identity match for the append update path: same booking reference,
// or same route/title on the same date, or same flight/train code on the
// same date. Plan and gap rows are excluded — a booking that lands on a
// plan/gap goes through the normal "fill" (add) path instead.
function findAppendUpdateMatch(segs: SegmentRow[], item: ParsedSegT): SegmentRow | null {
  const formal = segs.filter((s) => s.type !== "gap" && !s.isPlan && s.status !== "cancelled");
  const date = item.startAt.slice(0, 10);
  const itemCode = flightCodeOf(`${item.subtitle} ${item.title}`);
  if (item.bookingRef) {
    // One booking reference often covers several legs (a connection on
    // one ticket; outbound + return). The reference narrows the
    // candidates; the flight/train code — or failing that the date — picks
    // the leg. A leg whose own code differs is never matched by the ref.
    const refMatches = formal.filter((s) => s.bookingRef === item.bookingRef && s.type === item.type);
    const codeOf = (s: SegmentRow) => flightCodeOf(`${s.subtitle} ${s.title}`);
    if (itemCode) {
      const byCode = refMatches.find((s) => codeOf(s) === itemCode);
      if (byCode) return byCode;
    }
    const compatible = refMatches.filter((s) => !itemCode || !codeOf(s));
    const sameDay = compatible.filter((s) => s.startAt.slice(0, 10) === date);
    if (sameDay.length === 1) return sameDay[0] ?? null;
    // A single booking on this ref (a hotel stay, a one-leg ticket) is the
    // one being changed even when the new date differs.
    if (compatible.length === 1 && refMatches.length === 1) return compatible[0] ?? null;
  }
  const nTitle = normalizeSegmentTitle(item.title);
  if (nTitle) {
    const byTitle = formal.find(
      (s) => s.type === item.type && s.startAt.slice(0, 10) === date && normalizeSegmentTitle(s.title) === nTitle,
    );
    if (byTitle) return byTitle;
  }
  const code = flightCodeOf(`${item.subtitle} ${item.title}`);
  if (code) {
    const byCode = formal.find(
      (s) => s.type === item.type && s.startAt.slice(0, 10) === date && flightCodeOf(`${s.subtitle} ${s.title}`) === code,
    );
    if (byCode) return byCode;
  }
  return null;
}

function parsedToScanItem(s: z.infer<typeof importParsedSegmentShape>): ScanItem {
  return {
    type: s.type,
    kind: "confirmation",
    title: s.title,
    subtitle: s.subtitle,
    startAt: s.startAt,
    endAt: s.endAt,
    dateLabel: s.dateLabel,
    startLabel: s.startLabel,
    endLabel: s.endLabel,
    address: s.address,
    bookingRef: s.bookingRef,
    provider: s.provider,
    priceText: s.priceText,
    detailText: s.detailText,
    alertText: s.alertText,
    sourceMessageId: null,
    sourceSender: null,
    sourceSubject: null,
    sourceDate: null,
    city: s.city ?? "",
    fromCity: s.fromCity ?? "",
    toCity: s.toCity ?? "",
    cancelBy: cancelByOf(s.cancelBy),
    vouchers: [],
  };
}

type GapSnapshot = {
  id: number;
  tripId: number;
  type: string;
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
  source: string;
  sourceMessageId: string | null;
  userNote: string | null;
  isPlan: boolean;
  sortOrder: number;
  // Derived-card identity and place names (absent on older snapshots).
  autoKey?: string | null;
  city?: string;
  fromCity?: string;
  toCity?: string;
  // Vouchers / pinned notes the user had put on the gap or plan card; the
  // fill moves them onto the new segment and undo moves them back.
  movedVoucherIds?: number[];
  movedNoteIds?: number[];
};

type UpdatedSnapshot = {
  id: number;
  subtitle: string;
  endAt: string | null;
  dateLabel: string;
  startLabel: string;
  endLabel: string;
  address: string | null;
  priceText: string | null;
  detailText: string;
  alertText: string | null;
  provider: string;
  // Full-identity fields, snapshotted by the incremental-append update path
  // (older import batches leave them undefined and undo skips them).
  title?: string;
  startAt?: string;
  bookingRef?: string | null;
  // Snapshotted when a mailbox scan changes or cancels a booking.
  status?: string;
  changeNote?: string | null;
  changedAt?: number | null;
  sourceDate?: string | null;
  cancelBy?: string | null;
  sourceMessageId?: string | null;
  sourceSender?: string | null;
  sourceSubject?: string | null;
  // Mailbox scans only: what the batch wrote, column by column. Undo puts a
  // column back only while it still holds this value, so anything the user
  // changed on the booking afterwards survives the undo. Absent on the
  // import / append paths, whose snapshots are restored whole.
  applied?: Partial<Record<ScanWrittenColumn, string | number | null>>;
};

// The columns a mailbox scan may write on a stored booking.
const SCAN_WRITTEN_COLUMNS = [
  "title",
  "subtitle",
  "startAt",
  "endAt",
  "dateLabel",
  "startLabel",
  "endLabel",
  "bookingRef",
  "priceText",
  "detailText",
  "alertText",
  "provider",
  "status",
  "changeNote",
  "changedAt",
  "sourceDate",
  "cancelBy",
  "sourceMessageId",
  "sourceSender",
  "sourceSubject",
] as const;
type ScanWrittenColumn = (typeof SCAN_WRITTEN_COLUMNS)[number];

type BatchPayload = {
  addedSegmentIds: number[];
  createdTripIds: number[];
  gapSnapshots: GapSnapshot[];
  tripRangesBefore: Array<{ id: number; startDate: string; endDate: string }>;
  autoDoneChecklistIds: number[];
  addedVoucherIds: number[];
  updatedSnapshots: UpdatedSnapshot[];
  // Notes appended by an incremental-append batch (+ their attachment blobs),
  // removed again on undo.
  addedNoteIds: number[];
  noteBlobKeys: string[];
  touchedTripIds: number[];
  // Subset of addedSegmentIds that filled a gap / plan (absent on old batches).
  filledSegmentIds?: number[];
  counts: { added: number; filled: number; skipped: number; updated: number; notes: number; cancelled?: number };
  /** Written by a scan without asking (the autoSave setting). */
  auto?: boolean;
};

function emptyBatchPayload(): BatchPayload {
  return {
    addedSegmentIds: [],
    createdTripIds: [],
    gapSnapshots: [],
    tripRangesBefore: [],
    autoDoneChecklistIds: [],
    addedVoucherIds: [],
    updatedSnapshots: [],
    addedNoteIds: [],
    noteBlobKeys: [],
    touchedTripIds: [],
    counts: { added: 0, filled: 0, skipped: 0, updated: 0, notes: 0 },
  };
}

function mergeBatchPayload(into: BatchPayload, from: BatchPayload): void {
  into.addedSegmentIds.push(...from.addedSegmentIds);
  into.createdTripIds.push(...from.createdTripIds);
  into.gapSnapshots.push(...from.gapSnapshots);
  for (const r of from.tripRangesBefore) {
    if (!into.tripRangesBefore.some((x) => x.id === r.id)) into.tripRangesBefore.push(r);
  }
  into.autoDoneChecklistIds.push(...from.autoDoneChecklistIds);
  into.addedVoucherIds.push(...from.addedVoucherIds);
  into.updatedSnapshots.push(...from.updatedSnapshots);
  into.addedNoteIds.push(...(from.addedNoteIds ?? []));
  into.noteBlobKeys.push(...(from.noteBlobKeys ?? []));
  if (from.filledSegmentIds?.length) into.filledSegmentIds = [...(into.filledSegmentIds ?? []), ...from.filledSegmentIds];
  for (const id of from.touchedTripIds) {
    if (!into.touchedTripIds.includes(id)) into.touchedTripIds.push(id);
  }
  into.counts.added += from.counts.added;
  into.counts.filled += from.counts.filled;
  into.counts.skipped += from.counts.skipped;
  into.counts.updated += from.counts.updated ?? 0;
  into.counts.notes += from.counts.notes ?? 0;
  into.counts.cancelled = (into.counts.cancelled ?? 0) + (from.counts.cancelled ?? 0);
}

function snapshotGap(s: SegmentRow): GapSnapshot {
  return {
    id: s.id,
    tripId: s.tripId,
    type: s.type,
    title: s.title,
    subtitle: s.subtitle,
    startAt: s.startAt,
    endAt: s.endAt,
    dateLabel: s.dateLabel,
    startLabel: s.startLabel,
    endLabel: s.endLabel,
    address: s.address,
    bookingRef: s.bookingRef,
    provider: s.provider,
    priceText: s.priceText,
    detailText: s.detailText,
    alertText: s.alertText,
    source: s.source,
    sourceMessageId: s.sourceMessageId,
    userNote: s.userNote,
    isPlan: s.isPlan ?? false,
    sortOrder: s.sortOrder,
    autoKey: s.autoKey ?? null,
    city: s.city ?? "",
    fromCity: s.fromCity ?? "",
    toCity: s.toCity ?? "",
  };
}

function gapSnapshotRow(g: GapSnapshot, userNote?: string | null): typeof schema.segments.$inferInsert {
  return {
    id: g.id,
    tripId: g.tripId,
    type: g.type as SegmentRow["type"],
    title: g.title,
    subtitle: g.subtitle,
    startAt: g.startAt,
    endAt: g.endAt,
    dateLabel: g.dateLabel,
    startLabel: g.startLabel,
    endLabel: g.endLabel,
    address: g.address,
    bookingRef: g.bookingRef,
    provider: g.provider,
    priceText: g.priceText,
    detailText: g.detailText,
    alertText: g.alertText,
    source: g.source as SegmentRow["source"],
    sourceMessageId: g.sourceMessageId,
    userNote: userNote !== undefined ? userNote : g.userNote,
    isPlan: g.isPlan ?? false,
    sortOrder: g.sortOrder,
    autoKey: g.autoKey ?? null,
    city: g.city ?? "",
    fromCity: g.fromCity ?? "",
    toCity: g.toCity ?? "",
  };
}

// Deleting one segment takes its voucher originals (rows + blobs) with it,
// keeps notes pinned to it on the trip (unpinned rather than lost), and —
// when the segment had filled a gap card via “Enter this transport” — brings that
// gap card back with its own vouchers / notes and re-opens its to-do.
async function removeSegmentWithAttachments(ctx: Ctx, seg: SegmentRow): Promise<void> {
  const db = ctx.db<typeof schema>();
  // What was noted as this booking's other number goes with it.
  await declineAliasesOf(ctx, [seg.id]);
  const metaKey = `filled_gap_${seg.id}`;
  let filled: { gap: GapSnapshot; checklistId: number | null } | null = null;
  const metaRows = await db.select().from(schema.meta).where(eq(schema.meta.key, metaKey));
  if (metaRows[0]) {
    try {
      const v = JSON.parse(metaRows[0].value) as { gap: GapSnapshot; checklistId: number | null };
      if (v && v.gap && typeof v.gap.id === "number") filled = v;
    } catch {
      filled = null;
    }
  }
  const movedVoucherIds = new Set(filled?.gap.movedVoucherIds ?? []);
  const movedNoteIds = new Set(filled?.gap.movedNoteIds ?? []);
  const vouchers = await db.select().from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, seg.id));
  for (const v of vouchers) {
    if (filled && movedVoucherIds.has(v.id)) {
      await db.update(schema.segmentVouchers).set({ segmentId: filled.gap.id }).where(eq(schema.segmentVouchers.id, v.id));
      continue;
    }
    await deleteBlobsQuietly(ctx, [v.blobKey]);
    await db.delete(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, v.id));
  }
  const notes = await db.select({ id: schema.tripNotes.id }).from(schema.tripNotes).where(eq(schema.tripNotes.segmentId, seg.id));
  for (const n of notes) {
    await db
      .update(schema.tripNotes)
      .set({ segmentId: filled && movedNoteIds.has(n.id) ? filled.gap.id : null })
      .where(eq(schema.tripNotes.id, n.id));
  }
  await db.delete(schema.segments).where(eq(schema.segments.id, seg.id));
  if (filled) {
    const exists = await db.select({ id: schema.segments.id }).from(schema.segments).where(eq(schema.segments.id, filled.gap.id));
    if (!exists[0]) await db.insert(schema.segments).values(gapSnapshotRow(filled.gap, seg.userNote));
    if (filled.checklistId != null) {
      await db.update(schema.checklistItems).set({ isDone: false }).where(eq(schema.checklistItems.id, filled.checklistId));
    }
    await db.delete(schema.meta).where(eq(schema.meta.key, metaKey));
  }
}

function batchPayloadHasWrites(p: BatchPayload): boolean {
  return (
    p.addedSegmentIds.length > 0 ||
    p.createdTripIds.length > 0 ||
    p.gapSnapshots.length > 0 ||
    p.updatedSnapshots.length > 0 ||
    p.addedNoteIds.length > 0 ||
    p.addedVoucherIds.length > 0 ||
    p.autoDoneChecklistIds.length > 0
  );
}

function snapshotForUpdate(s: SegmentRow): UpdatedSnapshot {
  return {
    id: s.id,
    subtitle: s.subtitle,
    endAt: s.endAt,
    dateLabel: s.dateLabel,
    startLabel: s.startLabel,
    endLabel: s.endLabel,
    address: s.address,
    priceText: s.priceText,
    detailText: s.detailText,
    alertText: s.alertText,
    provider: s.provider,
    title: s.title,
    startAt: s.startAt,
    bookingRef: s.bookingRef,
    status: s.status,
    changeNote: s.changeNote,
    changedAt: s.changedAt ? s.changedAt.getTime() : null,
    sourceDate: s.sourceDate,
    cancelBy: s.cancelBy,
    sourceMessageId: s.sourceMessageId,
    sourceSender: s.sourceSender,
    sourceSubject: s.sourceSubject,
  };
}

/** A column value as a snapshot stores it (timestamps as milliseconds). */
function plainColumnValue(value: unknown): string | number | null {
  if (value instanceof Date) return value.getTime();
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function parsePayload(raw: string): BatchPayload | null {
  try {
    return { ...emptyBatchPayload(), ...(JSON.parse(raw) as BatchPayload) };
  } catch {
    return null;
  }
}

async function recordBatch(ctx: Ctx, kind: string, summary: string, payload: BatchPayload): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .insert(schema.importBatches)
    .values({ kind, summary, payload: JSON.stringify(payload) })
    .returning({ id: schema.importBatches.id });
  return rows[0]?.id ?? 0;
}

const SCAN_PREVIEW_KEY = "scan_preview";

type StoredPreview = {
  createdAt: string;
  scopeTripId: number | null;
  // Per-gap re-search: when set, the preview is locked to
  // exactly this one gap card — classification fills only this gap and marks
  // everything else “skipped”.
  scopeGapId: number | null;
  scopeGapTitle: string | null;
  summary: string;
  segments: ScanItem[];
  // Which scan staged it: an automatic daily one, or one the user started
  // (absent on previews staged by an earlier version: treated as manual).
  origin?: ScanOrigin;
  // Emails the scanner opened and found no booking in.
  reviewedMessageIds?: string[];
};


async function readPreview(ctx: Ctx): Promise<StoredPreview | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.meta).where(eq(schema.meta.key, SCAN_PREVIEW_KEY));
  const raw = rows[0]?.value;
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Record<keyof StoredPreview, unknown>> | null;
    if (!v || typeof v !== "object" || !Array.isArray(v.segments)) return null;
    const text = (x: unknown): string | null => (typeof x === "string" ? x : null);
    const id = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
    return {
      createdAt: text(v.createdAt) ?? "",
      scopeTripId: id(v.scopeTripId),
      scopeGapId: id(v.scopeGapId),
      scopeGapTitle: text(v.scopeGapTitle),
      summary: text(v.summary) ?? "",
      segments: v.segments.map(reviveScanItem).filter((x): x is ScanItem => x != null),
      origin: v.origin === "daily" ? "daily" : v.origin === "manual" ? "manual" : undefined,
      reviewedMessageIds: Array.isArray(v.reviewedMessageIds) ? v.reviewedMessageIds.filter((x): x is string => typeof x === "string") : undefined,
    };
  } catch {
    return null;
  }
}

// How a staged preview reads against the current data — one place, so the
// preview the user sees, the count that decides whether a card is shown,
// and what a confirm writes can never disagree. A mailbox scan compares
// each record with the stored booking it is about (so a newer email can
// update or cancel it) and takes earlier decisions into account.
async function classifyPreview(ctx: Ctx, preview: StoredPreview, tripRows?: TripRowT[], segRows?: SegmentRow[]): Promise<ClassifiedItem[]> {
  const db = ctx.db<typeof schema>();
  const trips = tripRows ?? (await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate)));
  const segs = segRows ?? (await db.select().from(schema.segments).orderBy(asc(schema.segments.sortOrder)));
  const ledger = await loadLedgerView(ctx, preview.origin ?? "manual");
  return classifyScanItems(preview.segments, trips, segs, preview.scopeTripId, {
    gapSegmentId: preview.scopeGapId,
    lockGapId: preview.scopeGapId,
    detectChanges: true,
    ledger,
    today: todayHome(),
  });
}

// How many entries of a staged preview would actually be written against
// the current data; confirmations already recorded count as nothing.
async function previewWritableCount(ctx: Ctx, preview: StoredPreview): Promise<number> {
  return (await classifyPreview(ctx, preview)).filter(isWritable).length;
}

function identityOfItem(item: ScanItem): SegmentIdentity {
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
  };
}

/** What tells a stored booking from a look-alike, kept with it in the ledger when it is turned down. */
function evidenceOfSegment(s: SegmentRow): BookingEvidence {
  const sent = s.sourceDate ? Date.parse(s.sourceDate) : Number.NaN;
  return {
    ref: s.bookingRef,
    messageId: s.sourceMessageId,
    sender: s.sourceSender,
    provider: s.provider,
    sentAt: Number.isNaN(sent) ? null : sent,
  };
}

function identityOfSegment(s: SegmentRow): SegmentIdentity {
  return {
    type: s.type,
    title: s.title,
    subtitle: s.subtitle,
    startAt: s.startAt,
    endAt: s.endAt,
    bookingRef: s.bookingRef,
    sourceMessageId: s.sourceMessageId,
    fromCity: s.fromCity,
    toCity: s.toCity,
  };
}

// A stored booking stands for a record that carries another booking
// reference (a look-alike that was not given a card of its own; the number
// the card had before the user changed it): that reference is noted as the
// booking's other number. The card is then taken off only when every number
// it is known under is cancelled, and notices under either number find it.
function otherNumberOf(seg: SegmentRow, ref: string, from?: ScanItem): LedgerEntry {
  const identity = from ? identityOfItem(from) : identityOfSegment(seg);
  const details = from
    ? aliasDetailsOf(from)
    : {
        priceText: seg.priceText,
        alertText: seg.alertText,
        cancelBy: seg.cancelBy,
        provider: seg.provider,
        detailText: seg.detailText,
        sourceMessageId: seg.sourceMessageId,
        sourceSender: seg.sourceSender,
        sourceSubject: seg.sourceSubject,
        sourceDate: seg.sourceDate,
      };
  return { messageId: null, outcome: "alias", identity: { ...identity, bookingRef: ref }, aliasFor: seg.id, aliasCertain: false, aliasDetails: details };
}

/** The import paths: what was skipped as a look-alike of a stored or just-written booking has its number noted for it. */
async function noteLookAlikes(ctx: Ctx, classified: ClassifiedItem[]): Promise<void> {
  const entries: LedgerEntry[] = [];
  for (const entry of classified) {
    const ref = entry.item.bookingRef?.trim() ?? "";
    if (ref === "" || entry.item.kind === "cancellation") continue;
    const partner = entry.twinOfIndex != null ? classified[entry.twinOfIndex] : undefined;
    const ids = [entry.twinOfId, partner?.writtenId ?? partner?.matchedId ?? null, ...entry.alsoTwinOf].filter((id): id is number => id != null);
    for (const id of new Set(ids)) {
      entries.push({ messageId: null, outcome: "alias", identity: identityOfItem(entry.item), aliasFor: id, aliasCertain: entry.twinCertain && id === entry.twinOfId, aliasDetails: aliasDetailsOf(entry.item) });
    }
  }
  await recordLedger(ctx, entries);
}

// Remember what was decided about every entry of a preview, so the next
// scan does not open the same emails or offer the same bookings again:
// written → imported; offered but not taken → declined; nothing to do →
// seen; left out for now → open (its email is read again). `wasWritable[i]`
// is whether entry i could have been written before the user's selection
// was applied.
async function recordPreviewOutcome(
  ctx: Ctx,
  preview: StoredPreview,
  classified: ClassifiedItem[],
  wasWritable: boolean[],
  batchId: number | null,
): Promise<void> {
  const entries: LedgerEntry[] = [];
  classified.forEach((entry, i) => {
    const base = { messageId: entry.item.sourceMessageId, subject: entry.item.sourceSubject, sender: entry.item.sourceSender };
    const identity = identityOfItem(entry.item);
    // A notice that named no number is remembered with what was actually
    // asked on its strength: the stored cards it flagged, if it was written,
    // and the bookings of this batch that came in carrying its question —
    // not one that was turned down, which will be asked about when it comes.
    const askedAbout = [
      ...(isWritable(entry) ? entry.covered : []),
      ...entry.asked.flatMap((j) => {
        const other = classified[j];
        return other?.writtenId != null ? [{ ...identityOfItem(other.item), sender: other.item.sourceSender, provider: other.item.provider, segmentId: other.writtenId }] : [];
      }),
    ];
    const about = { identity, evidence: evidenceOfItem(entry.item), kind: entry.item.kind, sourceDate: entry.item.sourceDate, undecided: entry.undecided, covered: entry.undecided ? askedAbout : entry.covered };
    /** The stored booking a written entry went to. */
    const segmentId = entry.writtenId ?? entry.targetIds[0] ?? entry.moves[0]?.id ?? null;
    // A second confirmation of a stored booking under another reference:
    // that reference is remembered as the booking's other number, so a
    // later notice naming it still finds the booking. The winner of two
    // such confirmations in one batch may itself have been written, or have
    // matched a stored booking. A number that looks like the other number
    // of several bookings is remembered for each.
    const partner = entry.twinOfIndex != null ? classified[entry.twinOfIndex] : undefined;
    const rowOf = (e: ClassifiedItem | undefined): number | null => e?.writtenId ?? e?.matchedId ?? null;
    const twinOf = entry.twinOfId ?? rowOf(partner);
    const ref = entry.item.bookingRef?.trim() ?? "";
    const aliasFor = (segmentId: number, certain: boolean) => ({ ...base, outcome: "alias" as const, identity, aliasFor: segmentId, aliasCertain: certain, aliasDetails: aliasDetailsOf(entry.item) });
    const notable = ref !== "" && entry.item.kind !== "cancellation";
    const alias = twinOf != null && notable ? aliasFor(twinOf, entry.twinCertain) : null;
    const others = notable ? [...entry.alsoTwinOf, ...entry.alsoTwinOfIndexes.map((j) => rowOf(classified[j]))].filter((id): id is number => id != null && id !== twinOf) : [];
    for (const id of new Set(others)) entries.push({ ...aliasFor(id, false), messageId: alias ? null : base.messageId });
    // A booking just written takes over the numbers noted for its look-alikes.
    if (entry.writtenId != null) {
      for (const a of entry.adopts) entries.push({ messageId: null, outcome: "alias", identity: a.identity, aliasFor: entry.writtenId, aliasCertain: false, aliasDetails: a.details });
    }
    if (!wasWritable[i]) {
      // Left out only because of what this scan was limited to (one trip,
      // one missing leg), because the record was unusable, or because what
      // it is about is not here yet: the email has not been dealt with, and
      // a later scan must be free to use it.
      if (entry.unsettled) {
        entries.push({ ...base, ...about, outcome: "open" });
        return;
      }
      // The other confirmation of a booking that did not come in shares its
      // fate: left open with it, or turned down with it — so the two are
      // read, and offered, together again.
      if (!alias && partner && entry.twinOfIndex != null) {
        if (partner.unsettled) {
          entries.push({ ...base, ...about, outcome: "open" });
          return;
        }
        if (wasWritable[entry.twinOfIndex] && !isWritable(partner)) {
          entries.push({ ...base, ...about, outcome: "declined" });
          return;
        }
      }
      entries.push(alias ?? { ...base, ...about, outcome: "seen" });
      return;
    }
    entries.push(isWritable(entry) ? { ...base, ...about, outcome: "imported", batchId, segmentId } : { ...base, ...about, outcome: "declined" });
    if (alias && isWritable(entry)) entries.push({ ...alias, messageId: null });
  });
  for (const id of preview.reviewedMessageIds ?? []) entries.push({ messageId: id, outcome: "reviewed" });
  await recordLedger(ctx, entries);
}

async function writePreview(ctx: Ctx, preview: StoredPreview | null): Promise<void> {
  const db = ctx.db<typeof schema>();
  if (preview == null) {
    await db.delete(schema.meta).where(eq(schema.meta.key, SCAN_PREVIEW_KEY));
  } else {
    await setMetaValue(ctx, SCAN_PREVIEW_KEY, JSON.stringify(preview));
  }
}

// What a schedule change writes onto the stored booking: the new times, and
// the labels that show them. A statement that leaves the arrival out moves
// it with the departure; one that gives only a date keeps the time of day.
function schedulePatch(target: SegmentRow, item: ScanItem, changes: ClassifiedItem["changes"]): Partial<typeof schema.segments.$inferInsert> {
  const startChanged = changes.some((c) => c.field === "startAt");
  const endChanged = changes.some((c) => c.field === "endAt");
  const startAt = startChanged ? mergeAt(target.startAt, item.startAt) : target.startAt;
  let endAt = target.endAt;
  if (endChanged && item.endAt) endAt = mergeAt(target.endAt, item.endAt);
  else if (startChanged && target.endAt && !item.endAt) endAt = shiftEnd(target.startAt, startAt, target.endAt);
  return {
    startAt,
    endAt,
    dateLabel: item.dateLabel.trim() || dateLabelFor(target.type, startAt, endAt),
    startLabel: item.startLabel.trim() || retimeLabel(target.startLabel, target.startAt, startAt),
    endLabel: item.endLabel.trim() || retimeLabel(target.endLabel, target.endAt, endAt),
  };
}

// Write classified items. New bookings are inserted (a gap or plan card
// they land on is snapshotted and removed); a stored booking is touched in
// exactly two cases, both confirmed by the user in the preview: a newer
// email moved its schedule ("update"), or cancelled it ("cancel"). Either
// way the row is snapshotted first, so the batch can be rolled back.
//
// The caller may pass the payload to fill: every write is recorded into it
// as it happens, so when something throws midway the caller still holds an
// exact record of what was written and can store it as an undoable batch.
async function applyClassifiedItems(
  ctx: Ctx,
  classified: ClassifiedItem[],
  opts: { source: "email" | "manual"; providerFallback: string; checkoffGaps: boolean; newTripSummary: string },
  payload: BatchPayload = emptyBatchPayload(),
): Promise<BatchPayload> {
  const db = ctx.db<typeof schema>();
  const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
  const allSegs = await db.select().from(schema.segments);
  let maxSort = allSegs.reduce((m, s) => Math.max(m, s.sortOrder), 0);
  const consumedGapIds = new Set<number>();
  const noteTrip = (trip: TripRowT): void => {
    if (!payload.touchedTripIds.includes(trip.id)) payload.touchedTripIds.push(trip.id);
    if (!payload.createdTripIds.includes(trip.id) && !payload.tripRangesBefore.some((r) => r.id === trip.id)) {
      payload.tripRangesBefore.push({ id: trip.id, startDate: trip.startDate, endDate: trip.endDate });
    }
  };

  const groups = new Map<string, ClassifiedItem[]>();
  const changes: ClassifiedItem[] = [];
  for (const entry of classified) {
    if (entry.status === "skip") {
      payload.counts.skipped += 1;
      continue;
    }
    if (entry.status === "update" || entry.status === "cancel") {
      changes.push(entry);
      continue;
    }
    const key = entry.clusterKey || `single-${entry.item.title}-${entry.item.startAt}`;
    const g = groups.get(key) ?? [];
    g.push(entry);
    groups.set(key, g);
  }

  for (const entry of changes) {
    const item = entry.item;
    const targets = allSegs.filter((s) => entry.targetIds.includes(s.id) && s.status !== "cancelled");
    const kept = entry.moves.filter((m) => allSegs.some((s) => s.id === m.id && s.status !== "cancelled"));
    if (targets.length === 0 && kept.length === 0) {
      payload.counts.skipped += 1;
      continue;
    }
    const source = item.sourceSubject ? tr(`from the email “${item.sourceSubject}”`, `据邮件「${item.sourceSubject}」`) : tr("from the latest email", "据最新邮件");
    const now = new Date();
    // Every write to a stored booking goes through here: it is snapshotted
    // first, and what was written is recorded column by column for undo.
    const write = async (target: SegmentRow, written: Partial<typeof schema.segments.$inferInsert>): Promise<void> => {
      let snap = payload.updatedSnapshots.find((u) => u.id === target.id);
      if (!snap) {
        snap = snapshotForUpdate(target);
        payload.updatedSnapshots.push(snap);
      }
      const trip = trips.find((t) => t.id === target.tripId);
      if (trip) noteTrip(trip);
      await db.update(schema.segments).set(written).where(eq(schema.segments.id, target.id));
      const applied = snap.applied ?? {};
      for (const col of SCAN_WRITTEN_COLUMNS) {
        if (col in written) applied[col] = plainColumnValue(written[col]);
      }
      snap.applied = applied;
      Object.assign(target, written);
    };
    for (const target of targets) {
      if (entry.status === "cancel") {
        await write(target, { status: "cancelled", changeNote: tr(`Canceled (${source})`, `已取消（${source}）`), changedAt: now });
        continue;
      }
      const renumber = entry.changes.find((c) => c.field === "code");
      const written: Partial<typeof schema.segments.$inferInsert> = {
        ...schedulePatch(target, item, entry.changes),
        changeNote: tr(`${describeChanges(entry.changes)} (${source})`, `${describeChanges(entry.changes)}（${source}）`),
        changedAt: now,
        sourceDate: item.sourceDate ?? target.sourceDate,
        ...(item.cancelBy ? { cancelBy: item.cancelBy } : {}),
      };
      if (renumber) {
        // The airline put the booking on another flight: the number is
        // rewritten where the card shows it.
        const subtitle = renumberService(target.subtitle, renumber.oldValue, renumber.newValue);
        const title = renumberService(target.title, renumber.oldValue, renumber.newValue);
        if (subtitle !== target.subtitle) written.subtitle = subtitle;
        if (title !== target.title) written.title = title;
        if (written.subtitle == null && written.title == null && item.subtitle.trim()) written.subtitle = item.subtitle;
      }
      await write(target, written);
      const trip = trips.find((t) => t.id === target.tripId);
      const newStart = datePartOf(written.startAt);
      if (trip && newStart) await expandTripRange(ctx, trip, newStart, datePartOf(written.endAt) || newStart);
    }
    // Bookings a cancellation leaves alive: one of the two numbers they are
    // known under was cancelled, the other was not. The card stays, says
    // what happened, and — when its own number is the one cancelled — moves
    // to the other number with what that confirmation said.
    for (const move of kept) {
      const target = allSegs.find((s) => s.id === move.id);
      if (!target) continue;
      if (move.toRef == null) {
        const what = target.type === "hotel" ? tr("stay", "住宿") : tr("item", "行程");
        await write(target, {
          changeNote:
            move.fromRef === ""
              ? tr(`A cancellation email arrived (${source}) without a booking number, so it is not certain that it is about this ${what}; the booking has been kept. If it is canceled, choose “This one is canceled too”.`, `收到一封取消邮件（${source}），但邮件没有写预订号，无法确认取消的就是这段${what}；这段预订仍保留。如果这一段已取消，请点「这一段也已取消」。`)
              : move.unsure
                ? tr(`A cancellation email for booking number ${move.fromRef} arrived (${source}), but what it lists does not match this item, so it is not certain that this one is canceled; the booking has been kept. If it is canceled, choose “This one is canceled too”.`, `收到预订号 ${move.fromRef} 的取消邮件（${source}），但它点名的内容和这一段对不上，无法确认取消的就是这一段；这段预订仍保留。如果这一段已取消，请点「这一段也已取消」。`)
                : tr(`Another booking number, ${move.fromRef}, was canceled (${source}); this booking's own number${target.bookingRef ? ` ${target.bookingRef}` : ""} has not been canceled, so it is kept. If the whole booking is canceled, choose “This one is canceled too”.`, `另一个预订号 ${move.fromRef} 已取消（${source}）；这段预订自己的预订号${target.bookingRef ? ` ${target.bookingRef}` : ""}未见取消，仍保留。如果整段预订都已取消，请点「这一段也已取消」。`),
          changedAt: now,
        });
        continue;
      }
      const d = move.details;
      await write(target, {
        bookingRef: move.toRef,
        changeNote: tr(`Booking number ${move.fromRef} was canceled (${source}); this booking also has a confirmation under another number, ${move.toRef}, and is kept under that one. If the whole booking is canceled, choose “This one is canceled too”.`, `预订号 ${move.fromRef} 已取消（${source}）；这段预订还有另一个预订号 ${move.toRef} 的确认，保留在它名下。如果整段预订都已取消，请点「这一段也已取消」。`),
        changedAt: now,
        ...(d
          ? {
              ...(d.priceText ? { priceText: d.priceText } : {}),
              alertText: d.alertText,
              cancelBy: d.cancelBy,
              ...(d.provider.trim() ? { provider: d.provider } : {}),
              ...(d.detailText.trim() ? { detailText: d.detailText } : {}),
              sourceMessageId: d.sourceMessageId ?? target.sourceMessageId,
              sourceSender: d.sourceSender ?? target.sourceSender,
              sourceSubject: d.sourceSubject ?? target.sourceSubject,
              sourceDate: d.sourceDate ?? target.sourceDate,
            }
          : {}),
      });
    }
    if (entry.status === "cancel") payload.counts.cancelled = (payload.counts.cancelled ?? 0) + 1;
    else payload.counts.updated += 1;
    // A change notice can carry a reissued ticket: keep it with the booking.
    const first = targets[0];
    if (first && entry.status === "update" && item.vouchers.length > 0) {
      const before = new Set((await db.select({ id: schema.segmentVouchers.id }).from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, first.id))).map((v) => v.id));
      for (const v of item.vouchers) await storeVoucher(ctx, first.id, v, "email");
      const after = await db.select({ id: schema.segmentVouchers.id }).from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, first.id));
      for (const v of after) if (!before.has(v.id) && !payload.addedVoucherIds.includes(v.id)) payload.addedVoucherIds.push(v.id);
    }
  }

  for (const [, group] of groups) {
    const first = group[0];
    if (!first) continue;
    let trip: TripRowT | null = null;
    if (first.tripId != null) {
      trip = trips.find((t) => t.id === first.tripId) ?? null;
    } else if (first.createsTrip) {
      const created = await createTripForCluster(ctx, group.map((g) => g.item), tr("New trip", "新旅行"), opts.newTripSummary);
      if (created) {
        trip = created;
        trips.push(created);
        payload.createdTripIds.push(created.id);
      }
    }
    if (!trip) {
      payload.counts.skipped += group.length;
      continue;
    }
    noteTrip(trip);
    const range = clusterRange(group.map((g) => g.item));
    await expandTripRange(ctx, trip, range.start, range.end);

    for (const entry of group) {
      const item = entry.item;
      let sortOrder: number;
      let preservedNote: string | null = null;
      let consumed: { gapId: number; snap: GapSnapshot } | null = null;
      let places = { city: item.city, fromCity: item.fromCity, toCity: item.toCity };
      const fillTargetId = entry.gapId ?? entry.planId ?? null;
      if (fillTargetId != null && !consumedGapIds.has(fillTargetId)) {
        const gap = allSegs.find((s) => s.id === fillTargetId && (s.type === "gap" || s.isPlan));
        if (gap) {
          consumedGapIds.add(gap.id);
          const snap = snapshotGap(gap);
          payload.gapSnapshots.push(snap);
          consumed = { gapId: gap.id, snap };
          sortOrder = gap.sortOrder;
          preservedNote = gap.userNote ?? null;
          if (gap.type === "gap") places = placesFromGap(gap, { type: item.type, title: item.title, address: item.address, ...places });
          await db.delete(schema.segments).where(eq(schema.segments.id, gap.id));
          if (opts.checkoffGaps) {
            const checks = await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, trip.id));
            const match = checks.find((c) => !c.isDone && c.category === "gap" && c.dueDate === gap.startAt.slice(0, 10));
            if (match) {
              await db.update(schema.checklistItems).set({ isDone: true }).where(eq(schema.checklistItems.id, match.id));
              payload.autoDoneChecklistIds.push(match.id);
            }
          }
        } else {
          maxSort += 10;
          sortOrder = maxSort;
        }
      } else {
        maxSort += 10;
        sortOrder = maxSort;
      }
      const inserted = await db
        .insert(schema.segments)
        .values({
          tripId: trip.id,
          type: item.type,
          title: item.title,
          subtitle: item.subtitle,
          startAt: item.startAt,
          endAt: item.endAt,
          dateLabel: item.dateLabel || dateLabelFor(item.type, item.startAt, item.endAt),
          startLabel: item.startLabel,
          endLabel: item.endLabel,
          address: item.address,
          bookingRef: item.bookingRef,
          provider: item.provider || opts.providerFallback,
          priceText: item.priceText,
          detailText: item.detailText,
          alertText: item.alertText,
          source: opts.source,
          sourceMessageId: item.sourceMessageId,
          sourceSender: item.sourceSender,
          sourceSubject: item.sourceSubject,
          sourceDate: item.sourceDate,
          city: places.city,
          fromCity: places.fromCity,
          toCity: places.toCity,
          cancelBy: item.cancelBy,
          userNote: preservedNote,
          isPlan: false,
          sortOrder,
          // A booking that comes in with something to check (its other
          // number was cancelled in the same batch) says so on its card.
          ...(entry.caution ? { changeNote: entry.caution, changedAt: new Date() } : {}),
        })
        .returning({ id: schema.segments.id });
      const row = inserted[0];
      if (!row) continue;
      entry.writtenId = row.id;
      payload.addedSegmentIds.push(row.id);
      if (entry.status === "fill") {
        payload.counts.filled += 1;
        payload.filledSegmentIds = [...(payload.filledSegmentIds ?? []), row.id];
      } else payload.counts.added += 1;
      if (consumed) {
        // Vouchers and pinned notes on the filled gap / plan card follow the
        // booking that replaces it (they would otherwise be orphaned and
        // swept); the snapshot records them so undo can move them back.
        const gapVouchers = await db.select({ id: schema.segmentVouchers.id }).from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, consumed.gapId));
        if (gapVouchers.length > 0) {
          await db.update(schema.segmentVouchers).set({ segmentId: row.id }).where(eq(schema.segmentVouchers.segmentId, consumed.gapId));
          consumed.snap.movedVoucherIds = gapVouchers.map((v) => v.id);
        }
        const gapNotes = await db.select({ id: schema.tripNotes.id }).from(schema.tripNotes).where(eq(schema.tripNotes.segmentId, consumed.gapId));
        if (gapNotes.length > 0) {
          await db.update(schema.tripNotes).set({ segmentId: row.id }).where(eq(schema.tripNotes.segmentId, consumed.gapId));
          consumed.snap.movedNoteIds = gapNotes.map((n) => n.id);
        }
      }
      for (const v of item.vouchers) {
        await storeVoucher(ctx, row.id, v, opts.source === "email" ? "email" : "upload");
      }
      if (item.vouchers.length > 0) {
        const vs = await db.select().from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, row.id));
        for (const v of vs) {
          if (!payload.addedVoucherIds.includes(v.id)) payload.addedVoucherIds.push(v.id);
        }
      }
    }
  }
  return payload;
}


// ---------- planning-first flow ----------
function draftTransportOptions(pref: string): string {
  const base = tr("Flight about 1–3 h · $80–250｜Train about 3–6 h · $40–120｜Car about 3–5 h · fuel $30–70", "飞机 约1–3h · $80–250｜火车 约3–6h · $40–120｜自驾 约3–5h · 油费 $30–70");
  if (pref === "car") return tr(`Car preferred｜Options: ${base}`, `首选自驾｜可选：${base}`);
  if (pref === "flight") return tr(`Flight preferred｜Options: ${base}`, `首选飞机｜可选：${base}`);
  if (pref === "train") return tr(`Train preferred｜Options: ${base}`, `首选火车｜可选：${base}`);
  return tr(`Options: ${base}`, `可选方式：${base}`);
}
function draftTransportPrice(pref: string): string {
  if (pref === "car") return tr("Est. $30–70", "估算 $30–70");
  if (pref === "train") return tr("Est. $40–120", "估算 $40–120");
  return tr("Est. $80–250", "估算 $80–250");
}

// ---------- permanent trip deletion ----------
// Deleting a trip removes the trip row and EVERY row that belongs to it:
// segments (+ their voucher originals), checklist, trip notes (+ attachment
// blobs), weather snapshots, the whole guide stack (prefs, guide, days,
// stops + photo blobs, adjustment records and the staged adjustment
// preview), and per-trip meta keys. Import batches are sanitized so a
// later undo can never resurrect rows of the deleted trip: every id list
// is filtered of the deleted trip's ids, and a batch left with nothing
// undoable is marked undone. A scan preview scoped to the deleted trip is
// discarded. Other trips are never touched.

const tripDeletePreviewResponse = z.object({
  ok: z.boolean(),
  tripId: z.number(),
  title: z.string(),
  segmentCount: z.number(),
  checklistCount: z.number(),
  voucherCount: z.number(),
  noteCount: z.number(),
  hasGuide: z.boolean(),
  guideStopCount: z.number(),
  guideDayCount: z.number(),
  expenseCount: z.number(),
});

const tripDeleteResponse = z.object({
  ok: z.boolean(),
  deletedTripId: z.number().nullable(),
  title: z.string(),
  message: z.string(),
});

async function loadTripDeleteCounts(ctx: Ctx, tripId: number) {
  const db = ctx.db<typeof schema>();
  const segs = await db.select().from(schema.segments).where(eq(schema.segments.tripId, tripId));
  const segIds = new Set(segs.map((s) => s.id));
  const vouchers = (await db.select().from(schema.segmentVouchers)).filter((v) => segIds.has(v.segmentId));
  const checks = await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, tripId));
  const notes = await db.select().from(schema.tripNotes).where(eq(schema.tripNotes.tripId, tripId));
  const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, tripId));
  const stops = await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  const days = await db.select().from(schema.guideDays).where(eq(schema.guideDays.tripId, tripId));
  const expenses = await db.select().from(schema.tripExpenses).where(eq(schema.tripExpenses.tripId, tripId));
  return {
    segmentCount: segs.length,
    checklistCount: checks.length,
    voucherCount: vouchers.length,
    noteCount: notes.length,
    hasGuide: guideRows.length > 0,
    guideStopCount: stops.length,
    guideDayCount: days.length,
    expenseCount: expenses.length,
  };
}

async function deleteTripCompletely(ctx: Ctx, tripId: number): Promise<{ title: string } | null> {
  const db = ctx.db<typeof schema>();
  const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId));
  const trip = tripRows[0];
  if (!trip) return null;

  // 1) Collect every dependent row + blob key belonging to this trip.
  const segs = await db.select().from(schema.segments).where(eq(schema.segments.tripId, tripId));
  const segIds = new Set(segs.map((s) => s.id));
  await declineAliasesOf(ctx, [...segIds]);
  const voucherRows = (await db.select().from(schema.segmentVouchers)).filter((v) => segIds.has(v.segmentId));
  const voucherIds = new Set(voucherRows.map((v) => v.id));
  const checkRows = await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, tripId));
  const checkIds = new Set(checkRows.map((c) => c.id));
  const noteRows = await db.select().from(schema.tripNotes).where(eq(schema.tripNotes.tripId, tripId));
  const noteIds = new Set(noteRows.map((n) => n.id));
  const noteBlobKeys = new Set<string>();
  for (const n of noteRows) for (const a of parseNoteAttachments(n.attachmentsJson)) noteBlobKeys.add(a.blobKey);
  const guideStopRows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  const guideBlobKeys = new Set<string>();
  for (const s of guideStopRows) if (s.imageBlobKey) guideBlobKeys.add(s.imageBlobKey);
  // Blobs referenced only by this trip's adjustment snapshots (photos of
  // stops deleted/replaced by an adjustment) belong to this trip too.
  const adjRows = await db.select().from(schema.guideAdjustments).where(eq(schema.guideAdjustments.tripId, tripId));
  for (const adj of adjRows) {
    try {
      const snap = JSON.parse(adj.snapshotJson) as { stops?: Array<{ imageBlobKey?: unknown }> };
      for (const s of snap.stops ?? []) {
        if (typeof s.imageBlobKey === "string" && s.imageBlobKey) guideBlobKeys.add(s.imageBlobKey);
      }
    } catch {
      // Corrupt snapshot: its rows are deleted below regardless.
    }
  }

  // 2) A blob is only deleted when nothing outside this trip references it
  // (another trip's stop photo / voucher / note, or another trip's
  // adjustment snapshot that must stay restorable).
  const otherStops = (await db.select().from(schema.guideStops)).filter((s) => s.tripId !== tripId);
  const otherAdj = (await db.select().from(schema.guideAdjustments)).filter((a) => a.tripId !== tripId);
  const otherVouchers = (await db.select().from(schema.segmentVouchers)).filter((v) => !segIds.has(v.segmentId));
  const otherNotes = (await db.select().from(schema.tripNotes)).filter((n) => n.tripId !== tripId);
  const externalRefs = [
    ...otherStops.map((s) => s.imageBlobKey ?? ""),
    ...otherAdj.map((a) => a.snapshotJson),
    ...otherVouchers.map((v) => v.blobKey ?? ""),
    ...otherNotes.map((n) => n.attachmentsJson),
  ].join("\n");
  const blobKeysToDelete = new Set<string>();
  for (const v of voucherRows) if (v.blobKey && !externalRefs.includes(v.blobKey)) blobKeysToDelete.add(v.blobKey);
  for (const k of noteBlobKeys) if (!externalRefs.includes(k)) blobKeysToDelete.add(k);
  for (const k of guideBlobKeys) if (!externalRefs.includes(k)) blobKeysToDelete.add(k);
  for (const key of blobKeysToDelete) {
    try {
      await ctx.blobs.delete(key);
    } catch {
      // Blob already gone — removing the rows is what matters.
    }
  }

  // 3) Sanitize import batches so undo can never resurrect this trip.
  const batchRows = await db.select().from(schema.importBatches);
  for (const b of batchRows) {
    let p: BatchPayload;
    try {
      p = { ...emptyBatchPayload(), ...(JSON.parse(b.payload) as BatchPayload) };
    } catch {
      continue;
    }
    const referencesTrip =
      p.createdTripIds.includes(tripId) ||
      p.touchedTripIds.includes(tripId) ||
      p.tripRangesBefore.some((r) => r.id === tripId) ||
      p.gapSnapshots.some((g) => g.tripId === tripId || segIds.has(g.id)) ||
      p.addedSegmentIds.some((id) => segIds.has(id)) ||
      p.updatedSnapshots.some((u) => segIds.has(u.id)) ||
      p.addedVoucherIds.some((id) => voucherIds.has(id)) ||
      p.autoDoneChecklistIds.some((id) => checkIds.has(id)) ||
      p.addedNoteIds.some((id) => noteIds.has(id)) ||
      p.noteBlobKeys.some((k) => noteBlobKeys.has(k));
    if (!referencesTrip) continue;
    p.createdTripIds = p.createdTripIds.filter((id) => id !== tripId);
    p.touchedTripIds = p.touchedTripIds.filter((id) => id !== tripId);
    p.tripRangesBefore = p.tripRangesBefore.filter((r) => r.id !== tripId);
    p.gapSnapshots = p.gapSnapshots.filter((g) => g.tripId !== tripId && !segIds.has(g.id));
    p.addedSegmentIds = p.addedSegmentIds.filter((id) => !segIds.has(id));
    p.updatedSnapshots = p.updatedSnapshots.filter((u) => !segIds.has(u.id));
    p.addedVoucherIds = p.addedVoucherIds.filter((id) => !voucherIds.has(id));
    p.autoDoneChecklistIds = p.autoDoneChecklistIds.filter((id) => !checkIds.has(id));
    p.addedNoteIds = (p.addedNoteIds ?? []).filter((id) => !noteIds.has(id));
    p.noteBlobKeys = (p.noteBlobKeys ?? []).filter((k) => !noteBlobKeys.has(k));
    const nothingLeft =
      p.addedSegmentIds.length === 0 &&
      p.createdTripIds.length === 0 &&
      p.gapSnapshots.length === 0 &&
      p.updatedSnapshots.length === 0 &&
      p.addedNoteIds.length === 0;
    await db
      .update(schema.importBatches)
      .set({ payload: JSON.stringify(p), ...(nothingLeft && !b.undone ? { undone: true } : {}) })
      .where(eq(schema.importBatches.id, b.id));
  }

  // 3b) The trip's emails are still in the mailbox: without a record of
  // this deletion the next automatic scan would offer the same bookings —
  // and the trip — all over again.
  await recordLedger(
    ctx,
    segs
      .filter((s) => s.type !== "gap" && !s.isPlan && (s.source === "email" || s.sourceMessageId))
      .map((s) => ({ messageId: s.sourceMessageId, outcome: "declined" as const, identity: identityOfSegment(s), evidence: evidenceOfSegment(s), subject: s.sourceSubject, sender: s.sourceSender })),
  );

  // 4) Discard a staged scan preview scoped to this trip / one of its gaps.
  const preview = await readPreview(ctx);
  if (preview && (preview.scopeTripId === tripId || (preview.scopeGapId != null && segIds.has(preview.scopeGapId)))) {
    await writePreview(ctx, null);
  }

  // 5) Delete the rows, children first, trip last.
  for (const v of voucherRows) {
    await db.delete(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, v.id));
  }
  await db.delete(schema.tripNotes).where(eq(schema.tripNotes.tripId, tripId));
  await db.delete(schema.guideStops).where(eq(schema.guideStops.tripId, tripId));
  await db.delete(schema.guideDays).where(eq(schema.guideDays.tripId, tripId));
  await db.delete(schema.guideAdjustments).where(eq(schema.guideAdjustments.tripId, tripId));
  await db.delete(schema.guides).where(eq(schema.guides.tripId, tripId));
  await db.delete(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, tripId));
  await db.delete(schema.weatherSnapshots).where(eq(schema.weatherSnapshots.tripId, tripId));
  await db.delete(schema.checklistItems).where(eq(schema.checklistItems.tripId, tripId));
  await db.delete(schema.tripExpenses).where(eq(schema.tripExpenses.tripId, tripId));
  await db.delete(schema.dismissedAuto).where(eq(schema.dismissedAuto.tripId, tripId));
  await db.delete(schema.segments).where(eq(schema.segments.tripId, tripId));
  await db.delete(schema.meta).where(eq(schema.meta.key, guideAdjustMetaKey(tripId)));
  await db.delete(schema.meta).where(eq(schema.meta.key, `guide_swap_${tripId}`));
  await db.delete(schema.meta).where(eq(schema.meta.key, `guide_gen_started_${tripId}`));
  await deleteMeta(ctx, `trip_briefing_${tripId}`);
  await dropCover(ctx, tripId);
  await db.delete(schema.trips).where(eq(schema.trips.id, tripId));
  return { title: trip.title };
}

// Shared creation path for idea-first trips (used by createIdeaTrip):
// inserts the trip, its draft plan segments, the creation-requirements
// note and the weather checklist items. Guide prefs seeding + generation
// start stay with the caller. There is deliberately NO restore/recreate
// path for deleted trips: a trip the user deletes stays deleted.
type IdeaTripArgs = {
  origin: string;
  destinations: string[];
  startDate: string;
  endDate: string;
  partySize: number;
  budgetText: string | null;
  transportPref: string;
  notes: string;
};

async function createIdeaTripRows(ctx: Ctx, args: IdeaTripArgs): Promise<number> {
  const db = ctx.db<typeof schema>();
  const origin = args.origin.trim();
  const dests = args.destinations.map((d) => d.trim()).filter(Boolean);
  if (!origin || dests.length === 0) return 0;
  let start = args.startDate;
  let end = args.endDate;
  if (end < start) { const tmp = start; start = end; end = tmp; }
  const title = dests.length === 1 ? tr(`Trip to ${dests[0]}`, `${dests[0]}之行`) : tr(`Trip to ${dests.join(" · ")}`, `${dests.join(" · ")}之行`);
  const summaryParts = [`${origin} → ${dests.join(" → ")}`, tr(`${args.partySize} traveler${plural(args.partySize)}`, `${args.partySize}人`)];
  if (args.budgetText?.trim()) summaryParts.push(tr(`Budget ${args.budgetText.trim()}`, `预算 ${args.budgetText.trim()}`));
  // Every destination needs at least one day; with more cities than days
  // the later cities used to start after the trip had ended. Extend the
  // plan's end so each city gets its day, and say so in the summary.
  if (daysBetweenYmd(start, end) + 1 < dests.length) {
    end = addDays(start, dests.length - 1);
    summaryParts.push(tr(`Many destinations, so the end date was moved to ${fmtDate(end)}`, `目的地较多，结束日期顺延至 ${fmtDate(end)}`));
  }
  const created = await db.insert(schema.trips).values({
    title, startDate: start, endDate: end, summary: summaryParts.join(" · "),
    status: "auto", origin, destinationsJson: JSON.stringify(dests), partySize: args.partySize,
    budgetText: args.budgetText?.trim() ? args.budgetText.trim() : null, transportPref: args.transportPref,
  } as any).returning({ id: schema.trips.id });
  const tripId = created[0]?.id;
  if (!tripId) return 0;
  const totalDays = Math.max(1, daysBetweenYmd(start, end) + 1);
  const n = dests.length;
  const alloc: number[] = dests.map((_, i) => Math.floor(totalDays / n) + (i < totalDays % n ? 1 : 0));
  for (let i = 0; i < n; i++) if ((alloc[i] ?? 0) < 1) alloc[i] = 1;
  const optsText = draftTransportOptions(args.transportPref);
  const segs: Array<typeof schema.segments.$inferInsert> = [];
  let sort = 10;
  let cursor = start;
  const cityRanges: Array<{ city: string; from: string; to: string; days: number }> = [];
  for (let i = 0; i < n; i++) {
    const daysAlloc = alloc[i] ?? 1;
    const to = i === n - 1 ? end : addDays(cursor, daysAlloc - 1);
    cityRanges.push({ city: dests[i]!, from: cursor, to, days: daysAlloc });
    if (i < n - 1) cursor = addDays(to, 1);
  }
  const firstCity = dests[0]!;
  segs.push({
    tripId, type: args.transportPref === "car" ? "manual" : "flight",
    title: `${origin} → ${firstCity}`, subtitle: tr("Planned · between cities", "规划 · 城际交通"),
    startAt: `${start}T09:00`, endAt: null, dateLabel: fmtDate(start),
    startLabel: tr(`${fmtDate(start)} leave ${origin}`, `${fmtDate(start)} ${origin} 出发`), endLabel: tr(`Arrive in ${firstCity}`, `抵达 ${firstCity}`),
    address: null, bookingRef: null, provider: tr("Plan", "计划"),
    priceText: draftTransportPrice(args.transportPref),
    detailText: tr(`Planned · not booked｜${optsText} (estimates, check when booking)`, `规划 · 未预订｜${optsText}（估算，预订时核实）`),
    alertText: tr("To book", "待预订"), source: "system", isPlan: true, sortOrder: sort,
  } as any); sort += 10;
  for (let i = 0; i < n; i++) {
    const r = cityRanges[i]!;
    const hotelNights = i === n - 1 ? Math.max(0, daysBetweenYmd(r.from, end)) : Math.max(1, daysBetweenYmd(r.from, addDays(r.to, 1)));
    segs.push({
      tripId, type: "hotel",
      title: tr(`${r.city} stay`, `${r.city} 住宿`), subtitle: tr("Suggested area: city center · close to the sights", "建议区域：市中心 · 景点集中区"),
      startAt: `${r.from}T15:00`, endAt: `${i === n - 1 ? end : addDays(r.to, 1)}T11:00`,
      dateLabel: tr(`${fmtDate(r.from)} – ${fmtDate(i === n - 1 ? end : addDays(r.to, 1))} · ${hotelNights} night${plural(hotelNights)}`, `${fmtDate(r.from)} – ${fmtDate(i === n - 1 ? end : addDays(r.to, 1))} · ${hotelNights}晚`),
      startLabel: tr(`Check-in ${fmtDate(r.from)}`, `入住 ${fmtDate(r.from)}`), endLabel: tr(`Check-out ${fmtDate(i === n - 1 ? end : addDays(r.to, 1))}`, `退房 ${fmtDate(i === n - 1 ? end : addDays(r.to, 1))}`),
      address: null, bookingRef: null, provider: tr("Plan", "计划"),
      priceText: args.budgetText?.trim() ? tr(`Est. · total budget ${args.budgetText.trim()}`, `估算 · 总预算 ${args.budgetText.trim()}`) : tr("Est. $90–160 / night", "估算 $90–160/晚"),
      detailText: tr(`Planned · not booked｜Best area: city center / close to the sights, easy to get around｜Price range ${args.budgetText?.trim() ? "from the total budget" : "$90–160 / night"} (estimate)｜${args.partySize} traveler${plural(args.partySize)} · ${r.days} day${plural(r.days)}`, `规划 · 未预订｜建议住市中心 / 景点集中区，交通方便｜价位带 ${args.budgetText?.trim() ? "按总预算分配" : "$90–160/晚"}（估算）｜${args.partySize}人 · ${r.days}天`),
      alertText: tr("To book", "待预订"), source: "system", isPlan: true, sortOrder: sort,
    } as any); sort += 10;
    if (i < n - 1) {
      const nextCity = dests[i + 1]!;
      const moveDate = addDays(r.to, 1);
      segs.push({
        tripId, type: args.transportPref === "car" ? "manual" : "flight",
        title: `${r.city} → ${nextCity}`, subtitle: tr("Planned · between cities", "规划 · 城际交通"),
        startAt: `${moveDate}T10:00`, endAt: null, dateLabel: fmtDate(moveDate),
        startLabel: tr(`${fmtDate(moveDate)} leave ${r.city}`, `${fmtDate(moveDate)} ${r.city} 出发`), endLabel: tr(`Arrive in ${nextCity}`, `抵达 ${nextCity}`),
        address: null, bookingRef: null, provider: tr("Plan", "计划"),
        priceText: draftTransportPrice(args.transportPref),
        detailText: tr(`Planned · not booked｜${optsText} (estimates, check when booking)`, `规划 · 未预订｜${optsText}（估算，预订时核实）`),
        alertText: tr("To book", "待预订"), source: "system", isPlan: true, sortOrder: sort,
      } as any); sort += 10;
    }
  }
  segs.push({
    tripId, type: args.transportPref === "car" ? "manual" : "flight",
    title: `${dests[n - 1]} → ${origin}`, subtitle: tr("Planned · way home", "规划 · 返程交通"),
    startAt: `${end}T16:00`, endAt: null, dateLabel: fmtDate(end),
    startLabel: tr(`${fmtDate(end)} leave ${dests[n - 1]}`, `${fmtDate(end)} ${dests[n - 1]} 出发`), endLabel: tr(`Back to ${origin}`, `返回 ${origin}`),
    address: null, bookingRef: null, provider: tr("Plan", "计划"),
    priceText: draftTransportPrice(args.transportPref),
    detailText: tr(`Planned · not booked｜${optsText} (estimates, check when booking)`, `规划 · 未预订｜${optsText}（估算，预订时核实）`),
    alertText: tr("To book", "待预订"), source: "system", isPlan: true, sortOrder: sort,
  } as any);
  await db.insert(schema.segments).values(segs as any);
  const creationNotes = args.notes.trim();
  if (creationNotes) {
    await db.insert(schema.tripNotes).values({
      tripId, segmentId: null, date: null, text: creationNotes, attachmentsJson: "[]",
    });
  }
  await ensureWeatherSetup(ctx, { id: tripId, title, startDate: start });
  return tripId;
}

const guideCopySyncShape = z.object({
  days: z.array(
    z.object({
      dayId: z.number(),
      theme: z.string(),
      highlights: z.array(z.object({ stopId: z.number(), highlight: z.string() })).default([]),
    }),
  ),
});

// After an adjustment changes a day's stop composition (add / delete /
// replace / move), re-sync that day's prose with its actual stops: rewrite
// the day theme so it names only stops still on the day, and fix any stop
// highlight whose time-of-day wording contradicts the stop's current slot
// (e.g. a stop moved to the morning still saying “stroll in the evening”). Only the
// listed days are touched; highlights the model does not return stay
// byte-identical. Best-effort: any failure leaves the copy as-is rather
// than failing the adjustment that already succeeded.
async function syncGuideDayCopy(ctx: Ctx, guideId: number, dayIds: number[]): Promise<void> {
  try {
    const db = ctx.db<typeof schema>();
    const dayRows = (await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guideId))).filter((d) =>
      dayIds.includes(d.id),
    );
    if (dayRows.length === 0) return;
    const blocks: string[] = [];
    const stopsByDay = new Map<number, GuideStopRow[]>();
    for (const d of dayRows) {
      const stops = (await db.select().from(schema.guideStops).where(eq(schema.guideStops.dayId, d.id))).sort(
        (a, b) => a.sortOrder - b.sortOrder,
      );
      stopsByDay.set(d.id, stops);
      blocks.push(
        [
          tr(`[dayId=${d.id}] ${d.dateLabel} (${d.date}) ${d.cityLabel}`, `【dayId=${d.id}】${d.dateLabel}（${d.date}）${d.cityLabel}`),
          tr(`Current theme: ${d.theme || "(empty)"}`, `现有主题：${d.theme || "（空）"}`),
          tr("Places after the change (in the day's order):", "调整后的点位（按当天顺序）："),
          ...stops.map(
            (s) =>
              tr(`- stopId=${s.id} · ${GUIDE_SLOT_LABEL[s.slot] ?? s.slot} · ${s.name}${s.isAlt ? " (alternative)" : ""} · current highlight: ${s.highlight || "(empty)"}`, `- stopId=${s.id} · ${GUIDE_SLOT_LABEL[s.slot] ?? s.slot} · ${s.name}${s.isAlt ? "（备选）" : ""} · 现有亮点：${s.highlight || "（空）"}`),
          ),
        ].join("\n"),
      );
    }
    const prompt = [
      tr("A change to the guide has just altered which places are in the days below (places were added, removed, replaced or moved to another time / day). Bring the wording of these days in line with the places now in them:", "一次攻略调整刚刚改变了下面几天的点位组成（有点位被新增、删除、替换或移动了时段/日期）。请同步这几天的文字，使其与调整后的实际点位一致："),
      tr("1) theme: rewrite each day's theme as one English sentence summing up what is really planned (main places and pace); do not mention any place, event or time slot that is no longer in that day; same style as the current themes, short, one sentence at most.", "1) theme：为每一天重写一句中文日主题，概括当天实际安排（主要点位与节奏），不得提及当天已经不存在的地点、活动或时段安排；风格与现有主题一致，简洁，一句以内。"),
      tr("2) highlights: return only places whose highlight contradicts their current time slot (e.g. the place is in the morning but the highlight says \"stroll in the evening\" or \"night view\"; or it is in the evening but says \"morning\"), with the contradicting time wording changed to fit the slot and everything else, facts included, unchanged; do not return places without a contradiction. Do not return hotel anchors' highlights (\"Tonight's stay\", \"Check-out today\").", "2) highlights：只返回亮点文字与该点当前时段矛盾的点位（如点位在上午、亮点却写「晚上慢慢逛」「夜色」；或点位在晚上、亮点却写「上午」），把矛盾的时间表述改成与时段相符的说法，其余内容与事实保持不变；没有矛盾的点位不要返回。住宿锚点的亮点（「今晚住宿」「今日退房」）不要返回。"),
      tr("Only handle the days given; copy dayId and stopId exactly, do not add or remove places, and do not change ratings, addresses or any other fact.", "只处理给出的天；dayId、stopId 照抄，不要新增或删除点位，不要改动评分、地址等任何事实。"),
      "",
      blocks.join("\n\n"),
    ].join("\n");
    const result = await ctx.inference.complete(prompt, { schema: guideCopySyncShape });
    for (const dayOut of result.days) {
      if (!dayIds.includes(dayOut.dayId)) continue;
      const day = dayRows.find((d) => d.id === dayOut.dayId);
      if (!day) continue;
      const theme = dayOut.theme.trim();
      if (theme && theme !== day.theme && theme.length <= 60) {
        await db.update(schema.guideDays).set({ theme }).where(eq(schema.guideDays.id, day.id));
      }
      const dayStops = stopsByDay.get(day.id) ?? [];
      for (const h of dayOut.highlights) {
        const stop = dayStops.find((s) => s.id === h.stopId);
        const highlight = h.highlight.trim();
        if (!stop || !highlight || highlight === stop.highlight || highlight.length > 160) continue;
        await db.update(schema.guideStops).set({ highlight }).where(eq(schema.guideStops.id, stop.id));
      }
    }
  } catch {
    // Copy sync is best-effort — the adjustment itself already succeeded.
  }
}

/** How far back a scan the user starts looks: bookings are often made months ahead. */
const FULL_SCAN_DAYS = 365;

// The bookings the scanner is told are already recorded: every booking of
// the scoped trip, or of every trip that is not long over.
async function knownBookings(ctx: Ctx, scopeTrip: TripRowT | null, today: string): Promise<KnownBooking[]> {
  const db = ctx.db<typeof schema>();
  const trips = scopeTrip ? [scopeTrip] : (await db.select().from(schema.trips)).filter((t) => t.endDate >= addDays(today, -30));
  if (trips.length === 0) return [];
  const segs = await db.select().from(schema.segments).where(inArray(schema.segments.tripId, trips.map((t) => t.id)));
  return segs
    .filter((s) => s.type !== "gap" && !s.isPlan)
    .sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : a.id - b.id))
    .map((s) => ({ type: s.type, title: s.title, subtitle: s.subtitle, startAt: s.startAt, bookingRef: s.bookingRef, status: s.status }));
}

type SaveResult = { ok: boolean; added: number; filled: number; updated: number; cancelled: number; skipped: number; batchId: number | null; message: string };

// Write a preview into the trips — the one path from a scan to stored
// bookings, whether the user confirmed it or has it done automatically.
// `keep`: indexes of the entries to write; null writes everything writable.
async function savePreview(ctx: Ctx, preview: StoredPreview, keep: ReadonlySet<number> | null, opts: { auto?: boolean } = {}): Promise<SaveResult> {
  // Claim the preview before writing anything: a second confirm (double
  // tap, another device) now finds nothing to apply, and a scan staged
  // while this one is being written is not erased afterwards.
  await writePreview(ctx, null);
  const classified = await classifyPreview(ctx, preview);
  const wasWritable = classified.map(isWritable);
  // Per-item selection: entries the user unchecked in the preview are
  // demoted to skip so applyClassifiedItems never writes them; their
  // gap / plan / booking targets stay untouched.
  if (keep) {
    classified.forEach((entry, index) => {
      if (isWritable(entry) && !keep.has(index)) {
        entry.status = "skip";
        entry.gapId = null;
        entry.planId = null;
        entry.targetIds = [];
        entry.changes = [];
        entry.reason = tr("Not ticked, not saved this time", "未勾选，本次未写入");
      }
    });
  }
  const payload = emptyBatchPayload();
  if (opts.auto) payload.auto = true;
  const tally = () => ({
    added: payload.counts.added,
    filled: payload.counts.filled,
    updated: payload.counts.updated,
    cancelled: payload.counts.cancelled ?? 0,
    skipped: payload.counts.skipped,
  });
  const countsText = (): string => {
    const c = tally();
    return tr(`${c.added} new · ${c.filled} filled in${c.updated ? ` · ${c.updated} updated` : ""}${c.cancelled ? ` · ${c.cancelled} canceled` : ""}`, `新增 ${c.added} · 补充缺失 ${c.filled}${c.updated ? ` · 更新 ${c.updated}` : ""}${c.cancelled ? ` · 取消 ${c.cancelled}` : ""}`);
  };
  try {
    await applyClassifiedItems(
      ctx,
      classified,
      {
        source: "email",
        providerFallback: "",
        checkoffGaps: preview.scopeGapId != null,
        newTripSummary: tr("Put together from confirmation emails", "由邮件确认信息整理"),
      },
      payload,
    );
  } catch (e) {
    // Partial write: record whatever was written so it stays undoable,
    // and put the preview back (unless a newer scan was staged
    // meanwhile) — a retry skips the already-written items as “already recorded”.
    let partialBatchId: number | null = null;
    if (batchPayloadHasWrites(payload)) {
      partialBatchId = await recordBatch(ctx, "scan", tr(`Partly saved (an error occurred): ${countsText()}`, `部分写入（中途出错）：${countsText()}`), payload);
    }
    if (!(await readPreview(ctx))) await writePreview(ctx, preview);
    ctx.invalidateQueries();
    const reason = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      ...tally(),
      batchId: partialBatchId,
      message: tr(`An error occurred while saving (${reason}). ${partialBatchId != null ? "What was saved can be undone under “Last import”. " : ""}The preview has been kept, so you can try again later.`, `写入中途出错（${reason}）。${partialBatchId != null ? "已写入的部分可在「最近一次导入结果」中撤销，" : ""}预览已保留，可稍后重试。`),
    };
  }
  const summaryText = tr(`Saved: ${countsText()} · ${payload.counts.skipped} skipped`, `已写入：${countsText()} · 跳过 ${payload.counts.skipped}`);
  let batchId: number | null = null;
  if (batchPayloadHasWrites(payload)) {
    batchId = await recordBatch(ctx, "scan", preview.summary ? tr(`${summaryText} Scan result: ${preview.summary}`, `${summaryText} 检索结论：${preview.summary}`) : summaryText, payload);
  }
  await recordPreviewOutcome(ctx, preview, classified, wasWritable, batchId);
  const nowIso = new Date().toISOString();
  await setMetaValue(ctx, "last_synced_at", nowIso);
  if (preview.summary) await setMetaValue(ctx, "sync_summary", preview.summary);
  await setMetaValue(ctx, "refresh_status", summaryText);
  await findCoversForNewTrips(ctx, payload.createdTripIds);
  ctx.invalidateQueries();
  return { ok: true, ...tally(), batchId, message: summaryText };
}

// The autoSave setting: do for the user what tapping Save would do — with
// one difference. A scan they started also offers what they once turned
// down or deleted; that never comes back without asking, so it is left in
// the preview. Returns whether everything that could be saved was.
async function autoSavePreview(ctx: Ctx, preview: StoredPreview): Promise<{ ok: boolean; saved: boolean }> {
  const offered = await classifyPreview(ctx, preview);
  const unasked = preview.origin === "daily" ? offered : await classifyPreview(ctx, { ...preview, origin: "daily" });
  const keep = new Set(offered.flatMap((entry, i) => (isWritable(entry) && unasked[i] && isWritable(unasked[i] as ClassifiedItem) ? [i] : [])));
  if (keep.size === 0) return { ok: true, saved: false };
  const result = await savePreview(ctx, preview, keep, { auto: true });
  if (!result.ok) {
    // The preview is back on the page for the user to see to.
    await setMetaValue(ctx, "refresh_status", result.message);
    return { ok: false, saved: false };
  }
  if (keep.size < offered.filter(isWritable).length) await writePreview(ctx, preview);
  return { ok: true, saved: true };
}

// Hand a scan to the agent. Each run has its own key and may run alongside
// an older one: with a fixed key the platform folds a new request into a
// previous run that is still active — including one that will never call
// back — and reports success while nothing runs. One run at a time is
// enforced by beginScanRun instead, which also lets a dead run be replaced.
async function spawnScan(ctx: Ctx, prompt: string, runId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const result = await ctx.agent.spawnTask(prompt, { expectsAction: "stageScanResults", dedupeKey: `gmail-scan-${runId}`, allowParallel: true });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function fillGuideImages(ctx: Ctx, args: { tripId: number; limit: number }): Promise<{ filled: number; remaining: number; failed: number; message: string }> {
  const db = ctx.db<typeof schema>();
  const stopRows = (await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, args.tripId))).sort((a, b) => a.sortOrder - b.sortOrder);
  const missing = stopRows.filter((s) => !s.imageBlobKey);
  // Stops whose illustration failed in the last 30 minutes go to the back
  // of the queue, so a couple of always-failing stops never block the rest.
  const failKey = `guide_img_failed_${args.tripId}`;
  const failRows = await db.select().from(schema.meta).where(eq(schema.meta.key, failKey));
  let recentFails: Record<string, number> = {};
  try {
    recentFails = failRows[0]?.value ? (JSON.parse(failRows[0].value) as Record<string, number>) : {};
  } catch {
    recentFails = {};
  }
  const now = Date.now();
  const failedRecently = (id: number) => (recentFails[String(id)] ?? 0) > now - 30 * 60_000;
  const queue = [...missing.filter((s) => !failedRecently(s.id)), ...missing.filter((s) => failedRecently(s.id))];
  let filled = 0;
  let failed = 0;
  for (const stop of queue.slice(0, args.limit)) {
    const ai = await generateGuideIllustration(ctx, stop.name, stop.kind, stop.locality);
    if (ai) {
      // Only fill a stop that is STILL imageless (a swap / replace / undo
      // during the 30–40 s generation may have given it a real photo or
      // removed it); otherwise the new blob is not needed.
      const updated = await db
        .update(schema.guideStops)
        .set({ imageBlobKey: ai.key, imageContentType: ai.contentType, imageSource: "ai" })
        .where(and(eq(schema.guideStops.id, stop.id), isNull(schema.guideStops.imageBlobKey)))
        .returning({ id: schema.guideStops.id });
      if (updated.length > 0) {
        filled += 1;
        delete recentFails[String(stop.id)];
      } else {
        await deleteBlobsQuietly(ctx, [ai.key]);
      }
    } else {
      failed += 1;
      recentFails[String(stop.id)] = now;
    }
  }
  await setMetaValue(ctx, failKey, JSON.stringify(recentFails));
  const remaining = missing.length - filled;
  // Un-stick a DEAD regeneration only (no callback for 20+ minutes while
  // old content exists). A live regeneration keeps 'generating' until its
  // own saveGuide — flipping it early re-enabled “Write again” mid-run.
  const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, args.tripId));
  const guide = guideRows[0];
  if (guide && guide.status === "generating" && guideRunIsStale(guide, await readGuideRunStartedAt(ctx, args.tripId))) {
    const dayRows = await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guide.id));
    if (dayRows.length > 0) {
      await db
        .update(schema.guides)
        .set({ status: "ready", generatedAt: guide.generatedAt ?? new Date() })
        .where(eq(schema.guides.id, guide.id));
    }
  }
  ctx.invalidateQueries();
  return {
    filled,
    remaining,
    failed,
    message:
      missing.length === 0
        ? tr("All pictures are there.", "图片已完整。")
        : filled > 0
          ? tr(`${filled} picture${plural(filled)} added, ${remaining} to go.`, `已补充 ${filled} 张，剩余 ${remaining} 张。`)
          : tr("The pictures could not be generated. Please try again in a moment.", "本批图片生成失败，请稍后重试。"),
  };
}

// The newer version last heard of; null once the app has caught up with it.
async function readRelease(ctx: Ctx): Promise<Release | null> {
  const r = parseJson<Release>(await getMeta(ctx, "latest_release"));
  return r && typeof r.version === "string" && r.notes && isNewer(r.version, APP_VERSION) ? r : null;
}

export const Actions = {
  getDashboard: defineAction({
    description: "Returns everything the home page shows: all trips with their items, checklists, weather and import status.",
    request: z.object({}),
    response: dashboardResponse,
    async handler(ctx): Promise<z.infer<typeof dashboardResponse>> {
      const settings = await loadSettings(ctx);
      const release = await readRelease(ctx);
      return { settings, app: { version: APP_VERSION, latest: release ? { version: release.version, notes: cleanNotes(release.notes[settings.lang]) } : null }, ...(await loadDashboard(ctx)) };
    },
  }),

  saveSettings: defineAction({
    description: "Saves the owner's settings: app language (en / zh), home time zone (IANA name), home city, temperature unit (F / C), autoSave: whether bookings found in the mailbox are saved without asking (true) or wait in a preview to be confirmed (false), and autoPictures: whether trips without a picture get one looked for. Only the fields given change.",
    request: z.object({
      lang: z.enum(LANGS).optional(),
      homeZone: z.string().min(1).max(60).optional(),
      homeCity: z.string().max(60).optional(),
      tempUnit: z.enum(TEMP_UNITS).optional(),
      autoSave: z.boolean().optional(),
      autoPictures: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean(), message: z.string(), settings: settingsShape }),
    async handler(ctx, args) {
      const before = await loadSettings(ctx);
      if (args.homeZone !== undefined && !isTimeZone(args.homeZone)) {
        return { ok: false, message: tr("Unknown time zone. Please choose another.", "无法识别这个时区，请重新选择。"), settings: before };
      }
      const settings = await saveSettings(ctx, args);
      ctx.invalidateQueries();
      return { ok: true, message: tr("Settings saved.", "已保存设置。"), settings };
    },
  }),

  // Kept so that an older deployment hook calling it still succeeds. The
  // app no longer ships with any trip: an empty database stays empty until
  // a mailbox scan or the user adds one.
  seedVerifiedTrip: defineAction({
    description: "Legacy initialisation hook, now does nothing: the app ships without any trip.",
    request: z.object({}),
    response: okResponse,
    async handler(): Promise<z.infer<typeof okResponse>> {
      return { ok: true };
    },
  }),

  refreshWeather: defineAction({
    description: "Fetches the weather again for the cities of one trip (or the next one) and stores a snapshot.",
    request: z.object({ tripId: z.number().nullable().default(null) }),
    response: z.object({ ok: z.boolean(), fetched: z.number(), failed: z.number(), inRange: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      const today = todayHome();
      const trip = (args.tripId != null ? trips.find((t) => t.id === args.tripId) : undefined) ?? trips.find((t) => t.endDate >= today) ?? trips[0];
      if (!trip) return { ok: false, fetched: 0, failed: 0, inRange: false, message: tr("There is no trip yet, so there is no weather to look up.", "暂无行程，无法查询天气。") };
      await ensureWeatherSetup(ctx, trip);
      const segs = await db.select().from(schema.segments);
      const r = await fetchAndStoreWeather(ctx, trip, segs);
      ctx.invalidateQueries();
      return {
        ok: r.fetched > 0,
        fetched: r.fetched,
        failed: r.failed,
        inRange: r.inRange,
        message: r.inRange
          ? tr(`${r.fetched} cit${plural(r.fetched, "y", "ies")} updated · covers the trip dates`, `已更新 ${r.fetched} 个城市 · 已覆盖行程日期`)
          : r.fetched > 0
            ? tr(`${r.fetched} cit${plural(r.fetched, "y", "ies")} updated · trip dates are beyond the forecast range`, `已更新 ${r.fetched} 个城市 · 行程日期未到预报范围`)
            : r.status,
      };
    },
  }),

  scheduledWeatherRefresh: defineAction({
    description: "For a scheduled task: from 10 days before departure until the trip ends, refreshes every trip's weather once a day; does nothing outside that window.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), skipped: z.boolean(), message: z.string() }),
    async handler(ctx) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      if (trips.length === 0) return { ok: true, skipped: true, message: "no trip" };
      const today = todayHome();
      // Fetch once the forecast horizon can reach a trip (T-10) and keep doing
      // so every day until it ends: mid-trip the Today panel shows today's
      // forecast from these snapshots, which must not freeze at departure.
      const inWindow = trips.filter((t) => today >= addDays(t.startDate, -10) && today <= t.endDate);
      if (inWindow.length === 0) {
        return { ok: true, skipped: true, message: `outside weather window (today ${today})` };
      }
      const segs = await db.select().from(schema.segments);
      const messages: string[] = [];
      let anyFetched = false;
      for (const trip of inWindow) {
        await ensureWeatherSetup(ctx, trip);
        const r = await fetchAndStoreWeather(ctx, trip, segs);
        if (r.fetched > 0) anyFetched = true;
        messages.push(`${trip.title}: ${r.status}`);
      }
      ctx.invalidateQueries();
      return { ok: anyFetched, skipped: false, message: messages.join(tr("; ", "；")) };
    },
  }),

  refreshFromEmail: defineAction({
    description: "Starts a Gmail scan for new travel confirmations, changes and cancellations. Results wait in a preview until confirmed, or are saved right away when the autoSave setting is on.",
    // lookbackDays is set ONLY by the daily scheduled scan (a rolling window
    // of recent mail). Scans the user starts (home“Scan email again”/ per-trip
    // “Sync this trip”) omit it and search the last FULL_SCAN_DAYS days; the
    // per-gap re-search (rescanGapFromEmail) is a separate action.
    request: z.object({
      tripId: z.number().nullable().optional(),
      lookbackDays: z.number().int().min(1).max(366).nullable().optional(),
    }),
    response: z.object({ started: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const settings = await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const lookbackDays = args.lookbackDays ?? null;
      const scopeTripId = args.tripId ?? null;
      let scopeTrip: TripRowT | undefined;
      if (scopeTripId != null) {
        scopeTrip = (await db.select().from(schema.trips).where(eq(schema.trips.id, scopeTripId)))[0];
        if (!scopeTrip) return { started: false, message: tr("This trip was not found. Please refresh the page and try again.", "未找到这个行程，请刷新页面后重试。") };
      }
      const origin: ScanOrigin = lookbackDays != null && scopeTripId == null ? "daily" : "manual";
      // The daily scan never discards a preview the user has not reviewed
      // yet: it skips this run and the next one resumes. A preview with
      // nothing left to write holds nothing to lose and must not block it.
      // With autoSave nobody is asked to review: what is waiting (from before
      // it was switched on) is saved first, and what the user had turned down
      // stays turned down.
      if (origin === "daily") {
        const pending = await readPreview(ctx);
        const blocked = pending != null && pending.segments.length > 0 && (settings.autoSave ? !(await autoSavePreview(ctx, pending)).ok : (await previewWritableCount(ctx, pending)) > 0);
        if (blocked) {
          await noteDailyAttempt(ctx);
          return { started: false, message: tr("A scan preview is waiting for you to confirm, so this automatic scan was skipped.", "有待确认的检索预览，本次自动检索已跳过。") };
        }
      }
      const begun = await beginScanRun(ctx, { origin, scopeTripId, scopeGapId: null, label: scopeTrip ? tr(`Sync “${scopeTrip.title}”`, `同步「${scopeTrip.title}」`) : tr("Scan email", "检索邮件") });
      if (!begun.ok) return { started: false, message: begun.message };
      // The new scan's result will replace whatever preview is waiting; it
      // is put back if the scan cannot be started after all.
      const waiting = await readPreview(ctx);
      await writePreview(ctx, null);
      await pruneLedger(ctx);
      await setMetaValue(ctx, "refresh_status", scopeTrip ? tr(`Syncing “${scopeTrip.title}”…`, `正在同步「${scopeTrip.title}」…`) : tr("Scanning email…", "正在检索邮件…"));
      const today = todayHome();
      const prompt = buildScanPrompt({
        runId: begun.run.id,
        rangeStart: addDays(today, lookbackDays != null ? -(lookbackDays - 1) : -FULL_SCAN_DAYS),
        lookbackDays,
        scopeTrip: scopeTrip ? { id: scopeTrip.id, title: scopeTrip.title, startDate: scopeTrip.startDate, endDate: scopeTrip.endDate } : null,
        known: await knownBookings(ctx, scopeTrip ?? null, today),
        processedMessageIds: await processedMessageIds(ctx, origin),
        autoSave: settings.autoSave,
      });
      const result = await spawnScan(ctx, prompt, begun.run.id);
      if (!result.ok) {
        await failScanRun(ctx, begun.run.id, result.error);
        if (waiting) await writePreview(ctx, waiting);
        await setMetaValue(ctx, "refresh_status", tr(`The scan could not start: ${result.error}`, `检索启动失败：${result.error}`));
        ctx.invalidateQueries();
        return { started: false, message: tr("The scan could not start. Please try again in a moment.", "检索未能启动，请稍后重试。") };
      }
      ctx.invalidateQueries();
      return {
        started: true,
        message: settings.autoSave
          ? scopeTrip
            ? tr(`Syncing “${scopeTrip.title}” · new bookings are saved automatically`, `已开始同步「${scopeTrip.title}」· 新预订将自动保存`)
            : tr("Scan started · new bookings are saved automatically", "已开始检索 · 新预订将自动保存")
          : scopeTrip ? tr(`Syncing “${scopeTrip.title}” · you will see a preview first`, `已开始同步「${scopeTrip.title}」· 结果将先预览`) : tr("Scan started · you will see a preview first and nothing is saved until you confirm", "已开始检索 · 结果将先预览，确认后写入"),
      };
    },
  }),

  // Per-gap email re-search: the user points at ONE
  // "missing" card and asks the mailbox again — just for that booking. The
  // spawned agent searches with several keyword groups built from the card
  // itself, and results stage as a preview locked to it (scopeGapId):
  // confirming fills exactly this card and every other item is classified
  // “skipped”. If nothing is found the agent still stages an empty preview whose
  // summary says so — the UI shows “still not found in your email” instead of
  // failing silently.
  rescanGapFromEmail: defineAction({
    description: "Searches the mailbox again for one missing item only; the result is staged as a preview locked to that item.",
    request: z.object({ gapSegmentId: z.number() }),
    response: z.object({ started: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      const settings = await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const gap = (await db.select().from(schema.segments).where(eq(schema.segments.id, args.gapSegmentId)))[0];
      if (!gap || gap.type !== "gap") {
        return { started: false, message: tr("This item is no longer missing; it may have been filled already. Please refresh the page.", "此行程段已非待补充状态，可能已补充完成，请刷新页面查看。") };
      }
      const trip = (await db.select().from(schema.trips).where(eq(schema.trips.id, gap.tripId)))[0];
      if (!trip) return { started: false, message: tr("The trip this item belongs to was not found. Please refresh the page and try again.", "未找到此行程段所属的行程，请刷新页面后重试。") };
      const begun = await beginScanRun(ctx, { origin: "manual", scopeTripId: trip.id, scopeGapId: gap.id, label: tr(`Search for “${gap.title}”`, `检索「${gap.title}」`) });
      if (!begun.ok) return { started: false, message: begun.message };
      const gapDate = gap.startAt.slice(0, 10);
      const waiting = await readPreview(ctx);
      await writePreview(ctx, null);
      await setMetaValue(ctx, "refresh_status", tr(`Searching email again for this item: ${gap.title}…`, `正在重新检索此行程段的邮件：${gap.title}…`));
      const prompt = buildGapRescanPrompt({
        runId: begun.run.id,
        rangeStart: addDays(todayHome(), -FULL_SCAN_DAYS),
        trip: { id: trip.id, title: trip.title, startDate: trip.startDate, endDate: trip.endDate },
        gap: {
          id: gap.id,
          title: gap.title,
          date: gapDate,
          startLabel: gap.startLabel,
          endLabel: gap.endLabel,
          fromCity: gap.fromCity,
          toCity: gap.toCity,
          isStay: (gap.autoKey ?? "").startsWith("gap:stay:"),
          detailText: gap.detailText,
        },
        autoSave: settings.autoSave,
      });
      const result = await spawnScan(ctx, prompt, begun.run.id);
      if (!result.ok) {
        await failScanRun(ctx, begun.run.id, result.error);
        if (waiting) await writePreview(ctx, waiting);
        await setMetaValue(ctx, "refresh_status", tr(`The search for this item could not start: ${result.error}`, `按行程段重新检索启动失败：${result.error}`));
        ctx.invalidateQueries();
        return { started: false, message: tr("The scan could not start. Please try again in a moment.", "检索未能启动，请稍后重试。") };
      }
      ctx.invalidateQueries();
      return { started: true, message: settings.autoSave ? tr(`Searching for this item (${gapDate}) · it is saved automatically if found`, `已开始检索此行程段（${gapDate}）· 找到后将自动保存`) : tr(`Searching for this item (${gapDate}) · you will see a preview first, or a note if nothing is found`, `已开始检索此行程段（${gapDate}）· 结果将先预览，未找到时将提示`) };
    },
  }),

  stageScanResults: defineAction({
    description: "Takes the structured items found by a mailbox scan (internal callback of the scan task): stages them as a preview awaiting confirmation, or saves them when the autoSave setting is on.",
    request: z.object({
      // The id of the scan this result belongs to, as given in the task.
      runId: z.string().nullable().optional(),
      summary: z.string().default(""),
      scopeTripId: z.number().nullable().optional(),
      scopeGapId: z.number().nullable().optional(),
      segments: z.array(scanItemShape),
      // Emails the scanner opened and found no booking in.
      reviewedMessageIds: z.array(z.string()).max(500).optional(),
    }),
    response: z.object({ staged: z.number() }),
    async handler(ctx, args) {
      const settings = await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      // The same result delivered a second time (the agent retried the
      // call) is taken once.
      const digest = digestOf({ summary: args.summary, scopeTripId: args.scopeTripId ?? null, scopeGapId: args.scopeGapId ?? null, segments: args.segments });
      if (await wasDelivered(ctx, args.runId, digest)) return { staged: 0 };
      // A result from a scan that a newer one has replaced is dropped: the
      // newer scan delivers its own.
      const run = await finishScanRun(ctx, args.runId ?? null);
      if (!run.accepted) {
        ctx.invalidateQueries();
        return { staged: 0 };
      }
      let scopeGapTitle: string | null = null;
      if (args.scopeGapId != null) {
        const gaps = await db.select().from(schema.segments).where(eq(schema.segments.id, args.scopeGapId));
        scopeGapTitle = gaps[0]?.title ?? null;
      }
      const preview: StoredPreview = {
        createdAt: new Date().toISOString(),
        scopeTripId: args.scopeTripId ?? null,
        scopeGapId: args.scopeGapId ?? null,
        scopeGapTitle,
        summary: args.summary,
        segments: args.segments.map(normalizeScanItem),
        origin: run.origin,
        reviewedMessageIds: [...new Set((args.reviewedMessageIds ?? []).map((id) => id.trim()).filter(Boolean))],
      };
      // The daily automatic scan shows a preview card only when it found
      // something to write. Nothing new (no results, or only confirmations
      // already recorded) → no card taking up the page, just the status
      // line; the emails are noted as handled so tomorrow's scan skips them.
      // Scans the user started keep their explicit result card.
      if (run.origin === "daily" && preview.scopeTripId == null && preview.scopeGapId == null) {
        const classified = await classifyPreview(ctx, preview);
        if (!classified.some(isWritable)) {
          await recordPreviewOutcome(ctx, preview, classified, classified.map(() => false), null);
          await setMetaValue(ctx, "refresh_status", tr(`Daily scan (${fmtDate(todayHome())}): no new confirmations.`, `每日自动检索（${fmtDate(todayHome())}）：没有新的确认邮件。`));
          await noteDelivered(ctx, args.runId, digest);
          ctx.invalidateQueries();
          return { staged: 0 };
        }
      }
      if (settings.autoSave) {
        const auto = await autoSavePreview(ctx, preview);
        if (auto.saved || !auto.ok) {
          await noteDelivered(ctx, args.runId, digest);
          ctx.invalidateQueries();
          return { staged: preview.segments.length };
        }
      }
      await writePreview(ctx, preview);
      await setMetaValue(
        ctx,
        "refresh_status",
        preview.scopeGapId != null
          ? preview.segments.length > 0
            ? tr(`Search for the item finished: ${preview.segments.length} candidate${plural(preview.segments.length)} to confirm`, `按行程段检索完成：${preview.segments.length} 个候选待确认`)
            : tr("Search for the item finished: nothing found", "按行程段检索完成：未找到")
          : tr(`Scan finished: ${preview.segments.length} candidate${plural(preview.segments.length)} to confirm`, `检索完成：${preview.segments.length} 个候选待确认`),
      );
      await noteDelivered(ctx, args.runId, digest);
      ctx.invalidateQueries();
      return { staged: preview.segments.length };
    },
  }),

  confirmScanPreview: defineAction({
    description: "Writes the staged scan preview as classified: adds items, fills missing ones, updates them or marks them canceled, and records an import batch that can be undone.",
    // selectedIndexes: indexes (into the preview's classified item list, as
    // exposed on each dashboard preview item) of the entries the user kept
    // checked. Omitted = write everything (legacy callers); an explicit list
    // writes only those entries — unchecked ones stay unwritten.
    // previewCreatedAt: the createdAt of the preview the user reviewed. When
    // given and a newer preview has been staged since, nothing is written —
    // the user's selection indexes belong to the old list.
    request: z.object({
      selectedIndexes: z.array(z.number().int().nonnegative()).optional(),
      previewCreatedAt: z.string().nullable().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      filled: z.number(),
      updated: z.number(),
      cancelled: z.number(),
      skipped: z.number(),
      batchId: z.number().nullable(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const none = { added: 0, filled: 0, updated: 0, cancelled: 0, skipped: 0, batchId: null };
      const preview = await readPreview(ctx);
      if (!preview) return { ok: false, ...none, message: tr("No scan preview is waiting; it may have been handled or discarded.", "暂无待确认的检索预览，可能已处理或已放弃。") };
      if (args.previewCreatedAt && args.previewCreatedAt !== preview.createdAt) {
        return { ok: false, ...none, message: tr("The scan preview has changed. Please check it again before saving.", "检索预览已更新，请重新核对后再确认写入。") };
      }
      return savePreview(ctx, preview, args.selectedIndexes ? new Set(args.selectedIndexes) : null);
    },
  }),

  discardScanPreview: defineAction({
    description: "Discards the staged scan preview without writing anything; the daily scan will not propose its items again.",
    // previewCreatedAt: the createdAt of the preview the user is looking at.
    // When given and a newer preview has been staged since, nothing is
    // discarded — turning down a list one has not seen would also tell the
    // daily scan never to offer those bookings again.
    request: z.object({ previewCreatedAt: z.string().nullable().optional() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const preview = await readPreview(ctx);
      if (preview && args.previewCreatedAt && args.previewCreatedAt !== preview.createdAt) {
        ctx.invalidateQueries();
        return { ok: false };
      }
      if (preview) {
        // Turning the preview down is a decision about each entry in it.
        const classified = await classifyPreview(ctx, preview);
        const wasWritable = classified.map(isWritable);
        for (const entry of classified) if (isWritable(entry)) entry.status = "skip";
        await recordPreviewOutcome(ctx, preview, classified, wasWritable, null);
      }
      await writePreview(ctx, null);
      await setMetaValue(ctx, "refresh_status", tr("Scan preview discarded.", "已放弃检索预览。"));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  undoImportBatch: defineAction({
    description: "Undoes one import or append batch, rolling back only what that batch wrote or changed.",
    request: z.object({ batchId: z.number().nullable().default(null) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      let batch: typeof schema.importBatches.$inferSelect | undefined;
      if (args.batchId != null) {
        const rows = await db.select().from(schema.importBatches).where(eq(schema.importBatches.id, args.batchId));
        batch = rows[0];
      } else {
        const rows = await db.select().from(schema.importBatches).orderBy(desc(schema.importBatches.id));
        batch = rows.find((r) => !r.undone);
      }
      if (!batch || batch.undone) {
        return { ok: false, message: tr("There is no import to undo (it may have been undone already).", "没有可撤销的导入批次（可能已经撤销过了）。") };
      }
      let payload: BatchPayload;
      try {
        payload = { ...emptyBatchPayload(), ...(JSON.parse(batch.payload) as BatchPayload) };
      } catch {
        return { ok: false, message: tr("The undo record of this import is damaged, so it cannot be undone automatically.", "本批次导入的回滚记录损坏，无法自动撤销。") };
      }
      // 1) Remove vouchers this batch added (rows + blobs).
      if (payload.addedVoucherIds.length > 0) {
        const vs = await db.select().from(schema.segmentVouchers);
        for (const v of vs) {
          if (!payload.addedVoucherIds.includes(v.id)) continue;
          if (v.blobKey) {
            try {
              await ctx.blobs.delete(v.blobKey);
            } catch {
              // Blob already gone — removing the row is what matters.
            }
          }
          await db.delete(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, v.id));
        }
      }
      // 1b) Vouchers / notes the fill moved off a gap or plan card go back to
      // that card (its row is re-inserted with the same id in step 4);
      // notes the user pinned to an added segment afterwards stay on the
      // trip, unpinned, instead of pointing at a deleted segment.
      for (const g of payload.gapSnapshots) {
        for (const vid of g.movedVoucherIds ?? []) {
          await db.update(schema.segmentVouchers).set({ segmentId: g.id }).where(eq(schema.segmentVouchers.id, vid));
        }
        for (const nid of g.movedNoteIds ?? []) {
          await db.update(schema.tripNotes).set({ segmentId: g.id }).where(eq(schema.tripNotes.id, nid));
        }
      }
      if (payload.addedSegmentIds.length > 0) {
        await db.update(schema.tripNotes).set({ segmentId: null }).where(inArray(schema.tripNotes.segmentId, payload.addedSegmentIds));
      }
      // 2) Delete segments this batch added (plus any vouchers left on them).
      await declineAliasesOf(ctx, payload.addedSegmentIds);
      for (const segId of payload.addedSegmentIds) {
        const vs = await db.select().from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, segId));
        for (const v of vs) {
          if (v.blobKey) {
            try {
              await ctx.blobs.delete(v.blobKey);
            } catch {
              // ignore
            }
          }
          await db.delete(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, v.id));
        }
        await db.delete(schema.segments).where(eq(schema.segments.id, segId));
      }
      // 3) Restore segments this batch updated in place. What a mailbox scan
      // changed is put back column by column, and only where the booking
      // still holds what the scan wrote: an edit made afterwards (a corrected
      // time, a note in the details, a booking the user restored) stays.
      // The paste / image import and append paths restore their snapshot whole.
      for (const u of payload.updatedSnapshots) {
        if (u.applied) {
          const row = (await db.select().from(schema.segments).where(eq(schema.segments.id, u.id)))[0];
          if (!row) continue;
          const restore: Record<string, unknown> = {};
          for (const col of SCAN_WRITTEN_COLUMNS) {
            if (!(col in u.applied)) continue;
            if (plainColumnValue(row[col]) !== (u.applied[col] ?? null)) continue;
            const before = u[col];
            if (before === undefined) continue;
            restore[col] = col === "changedAt" ? (typeof before === "number" ? new Date(before) : null) : before;
          }
          if (Object.keys(restore).length > 0) await db.update(schema.segments).set(restore).where(eq(schema.segments.id, u.id));
          continue;
        }
        await db
          .update(schema.segments)
          .set({
            subtitle: u.subtitle,
            endAt: u.endAt,
            dateLabel: u.dateLabel,
            startLabel: u.startLabel,
            endLabel: u.endLabel,
            address: u.address,
            priceText: u.priceText,
            detailText: u.detailText,
            alertText: u.alertText,
            provider: u.provider,
            // Incremental-append updates also snapshot identity fields.
            ...(u.title != null ? { title: u.title } : {}),
            ...(u.startAt != null ? { startAt: u.startAt } : {}),
            ...(u.bookingRef !== undefined ? { bookingRef: u.bookingRef } : {}),
            // A scan's schedule change / cancellation is rolled back whole.
            ...(u.status != null ? { status: u.status as SegmentRow["status"] } : {}),
            ...(u.changeNote !== undefined ? { changeNote: u.changeNote } : {}),
            ...(u.changedAt !== undefined ? { changedAt: u.changedAt != null ? new Date(u.changedAt) : null } : {}),
            ...(u.sourceDate !== undefined ? { sourceDate: u.sourceDate } : {}),
            ...(u.cancelBy !== undefined ? { cancelBy: u.cancelBy } : {}),
          })
          .where(eq(schema.segments.id, u.id));
      }
      // 3b) Remove notes this batch appended (+ their attachment blobs).
      for (const noteId of payload.addedNoteIds ?? []) {
        await db.delete(schema.tripNotes).where(eq(schema.tripNotes.id, noteId));
      }
      for (const key of payload.noteBlobKeys ?? []) {
        try {
          await ctx.blobs.delete(key);
        } catch {
          // Blob already gone — removing the note row is what matters.
        }
      }
      // 4) Restore gap rows the batch filled (original ids, so nothing else shifts).
      for (const g of payload.gapSnapshots) {
        const existing = await db.select().from(schema.segments).where(eq(schema.segments.id, g.id));
        if (!existing[0]) {
          await db.insert(schema.segments).values(gapSnapshotRow(g));
        }
      }
      // 5) Un-complete checklist items the batch auto-completed.
      for (const cid of payload.autoDoneChecklistIds) {
        await db.update(schema.checklistItems).set({ isDone: false }).where(eq(schema.checklistItems.id, cid));
      }
      // 6) Restore trip date ranges the batch expanded — then fit each trip
      // to the bookings it holds now, which may have been edited since.
      for (const r of payload.tripRangesBefore) {
        await db.update(schema.trips).set({ startDate: r.startDate, endDate: r.endDate }).where(eq(schema.trips.id, r.id));
        await refitTripRange(ctx, r.id);
      }
      // 7) Delete trips the batch created (their segments are already gone).
      // Clean up EVERY dependent table — the earlier version skipped the
      // guide tables and trip notes, so undoing left orphaned guide_prefs /
      // guides rows pointing at a trip that no longer existed (the residue
      // found when the user's idea trip vanished: prefs survived, trip did
      // not). deleteTripCompletely removes all of these; mirror it here.
      // A created trip the user has since built on (own segments, a guide,
      // notes, own checklist items, trip expenses expenses) is kept: undo only
      // removes what this batch wrote, never content added after it.
      const keptTrips: string[] = [];
      for (const tid of payload.createdTripIds) {
        const [segsLeft, daysLeft, notesLeft, checksLeft, expensesLeft, tripRow] = await Promise.all([
          db.select({ id: schema.segments.id, type: schema.segments.type, autoKey: schema.segments.autoKey, userNote: schema.segments.userNote }).from(schema.segments).where(eq(schema.segments.tripId, tid)),
          db.select({ id: schema.guideDays.id }).from(schema.guideDays).where(eq(schema.guideDays.tripId, tid)),
          db.select({ id: schema.tripNotes.id }).from(schema.tripNotes).where(eq(schema.tripNotes.tripId, tid)),
          db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, tid)),
          db.select({ id: schema.tripExpenses.id }).from(schema.tripExpenses).where(eq(schema.tripExpenses.tripId, tid)),
          db.select().from(schema.trips).where(eq(schema.trips.id, tid)),
        ]);
        // Cards and checklist items the app derived from the bookings are
        // not content the user added: they go with the bookings. A derived
        // card the user wrote a note on is theirs.
        const withVoucher = new Set(
          segsLeft.length > 0
            ? (await db.select({ segmentId: schema.segmentVouchers.segmentId }).from(schema.segmentVouchers).where(inArray(schema.segmentVouchers.segmentId, segsLeft.map((seg) => seg.id)))).map((v) => v.segmentId)
            : [],
        );
        const ownSegs = segsLeft.filter((seg) => !(seg.type === "gap" && seg.autoKey != null && (seg.userNote ?? "").trim() === "" && !withVoucher.has(seg.id)));
        const ownChecks = checksLeft.filter((c) => c.autoKey == null && c.category !== "weather" && c.category !== "gap");
        if (ownSegs.length > 0 || daysLeft.length > 0 || notesLeft.length > 0 || ownChecks.length > 0 || expensesLeft.length > 0) {
          keptTrips.push(tripRow[0]?.title ?? `#${tid}`);
          continue;
        }
        for (const seg of segsLeft) {
          const row = (await db.select().from(schema.segments).where(eq(schema.segments.id, seg.id)))[0];
          if (row) await removeSegmentWithAttachments(ctx, row);
        }
        await db.delete(schema.dismissedAuto).where(eq(schema.dismissedAuto.tripId, tid));
        await db.delete(schema.guideStops).where(eq(schema.guideStops.tripId, tid));
        await db.delete(schema.guideDays).where(eq(schema.guideDays.tripId, tid));
        await db.delete(schema.guideAdjustments).where(eq(schema.guideAdjustments.tripId, tid));
        await db.delete(schema.guides).where(eq(schema.guides.tripId, tid));
        await db.delete(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, tid));
        await db.delete(schema.tripNotes).where(eq(schema.tripNotes.tripId, tid));
        await db.delete(schema.meta).where(eq(schema.meta.key, guideAdjustMetaKey(tid)));
        await db.delete(schema.meta).where(eq(schema.meta.key, `guide_swap_${tid}`));
        await db.delete(schema.meta).where(eq(schema.meta.key, `guide_gen_started_${tid}`));
        await deleteMeta(ctx, `trip_briefing_${tid}`);
        await dropCover(ctx, tid);
        await db.delete(schema.checklistItems).where(eq(schema.checklistItems.tripId, tid));
        await db.delete(schema.weatherSnapshots).where(eq(schema.weatherSnapshots.tripId, tid));
        await db.delete(schema.trips).where(eq(schema.trips.id, tid));
      }
      await db.update(schema.importBatches).set({ undone: true }).where(eq(schema.importBatches.id, batch.id));
      // Undone on purpose: the daily scan must not offer the same emails again.
      await declineBatch(ctx, batch.id);
      try {
        // Cards and checklist items derived from what was just removed go
        // with it now, not at the next page load.
        await syncDerived(ctx, todayHome());
      } catch {
        // The next dashboard load brings derived rows back in step.
      }
      await setMetaValue(ctx, "refresh_status", tr(`Import #${batch.id} undone.`, `已撤销导入批次 #${batch.id}。`));
      ctx.invalidateQueries();
      return {
        ok: true,
        message: tr(`Import undone (#${batch.id}): added items removed, missing items restored${payload.updatedSnapshots.length > 0 ? ", changed items reverted" : ""}. ${keptTrips.length > 0 ? `The trip “${keptTrips.join(", ")}” still has things you added later, so it was kept.` : ""}`, `已撤销本次导入（批次 #${batch.id}）：新增行程段已移除、缺失行程段已恢复${payload.updatedSnapshots.length > 0 ? "、改动的行程段已还原" : ""}。${keptTrips.length > 0 ? `行程「${keptTrips.join("、")}」里还有你之后添加的内容，已保留该行程。` : ""}`),
      };
    },
  }),

  ingestSegments: defineAction({
    description: "Writes externally submitted items through the same classification (add, fill a missing item, or turn a planned item into a booked one) and records an import batch.",
    request: z.object({
      summary: z.string().default(""),
      segments: z.array(scanItemShape),
    }),
    response: z.object({
      added: z.number(),
      updated: z.number(),
      filled: z.number(),
      skipped: z.number(),
      tripsCreated: z.number(),
      tripIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      // Non-destructive ingest (also used by any older scheduled caller):
      // duplicates are skipped, never used to overwrite an existing segment;
      // only new segments are inserted and same-date gaps filled. The write
      // is recorded as an import batch so it can be rolled back.
      const db = ctx.db<typeof schema>();
      const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      const existingSegs = await db.select().from(schema.segments);
      const items = args.segments.map(normalizeScanItem);
      const classified = classifyScanItems(items, trips, existingSegs, null);
      const payload = emptyBatchPayload();
      try {
        await applyClassifiedItems(
          ctx,
          classified,
          {
            source: "email",
            providerFallback: "",
            checkoffGaps: false,
            newTripSummary: tr("Put together from confirmation emails", "由邮件确认信息整理"),
          },
          payload,
        );
      } catch (e) {
        // Keep whatever was written undoable before reporting the failure.
        if (batchPayloadHasWrites(payload)) {
          await recordBatch(ctx, "ingest", tr(`Partly saved (an error occurred): ${payload.counts.added} new · ${payload.counts.filled} filled in`, `部分写入（中途出错）：新增 ${payload.counts.added} · 补充缺失 ${payload.counts.filled}`), payload);
          ctx.invalidateQueries();
        }
        throw e;
      }
      await noteLookAlikes(ctx, classified);
      const addedTotal = payload.counts.added + payload.counts.filled;
      const updatedCount = 0;
      if (batchPayloadHasWrites(payload)) {
        await recordBatch(
          ctx,
          "ingest",
          args.summary || tr(`Email import: ${payload.counts.added} item${plural(payload.counts.added)} added, ${payload.counts.filled} filled in, ${payload.counts.skipped} skipped`, `邮件导入：新增 ${payload.counts.added} 个行程段、补充缺失 ${payload.counts.filled} 个、跳过 ${payload.counts.skipped} 个`),
          payload,
        );
      }
      const nowIso = new Date().toISOString();
      await setMetaValue(ctx, "last_synced_at", nowIso);
      const summaryText =
        args.summary ||
        tr(`${payload.counts.added} new · ${payload.counts.filled} filled in · ${payload.counts.skipped} skipped${payload.createdTripIds.length ? ` · ${payload.createdTripIds.length} trip${plural(payload.createdTripIds.length)} created` : ""}`, `新增 ${payload.counts.added} · 补充缺失 ${payload.counts.filled} · 跳过 ${payload.counts.skipped}${payload.createdTripIds.length ? ` · 新建 ${payload.createdTripIds.length} 个行程` : ""}`);
      await setMetaValue(ctx, "sync_summary", summaryText);
      await setMetaValue(
        ctx,
        "refresh_status",
        tr(`Last import: ${payload.counts.added} item${plural(payload.counts.added)} added · ${payload.counts.filled} filled in · ${payload.counts.skipped} skipped${payload.createdTripIds.length ? ` · ${payload.createdTripIds.length} trip${plural(payload.createdTripIds.length)} created` : ""}`, `上次导入：新增 ${payload.counts.added} 个行程段 · 补充缺失 ${payload.counts.filled} 个 · 跳过 ${payload.counts.skipped} 个${payload.createdTripIds.length ? ` · 新建 ${payload.createdTripIds.length} 个行程` : ""}`),
      );
      await findCoversForNewTrips(ctx, payload.createdTripIds);
      ctx.invalidateQueries();
      return {
        added: addedTotal,
        updated: updatedCount,
        filled: payload.counts.filled,
        skipped: payload.counts.skipped,
        tripsCreated: payload.createdTripIds.length,
        tripIds: payload.touchedTripIds,
      };
    },
  }),

  toggleChecklist: defineAction({
    description: "Ticks or unticks a checklist item of a trip.",
    request: z.object({ itemId: z.number(), isDone: z.boolean() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.checklistItems)
        .set({ isDone: args.isDone })
        .where(eq(schema.checklistItems.id, args.itemId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addChecklistItem: defineAction({
    description: "Adds a checklist item to a trip.",
    request: z.object({
      tripId: z.number(),
      label: z.string().min(1),
      detail: z.string().default(""),
      dueLabel: z.string().default(""),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.checklistItems);
      const maxSort = rows.reduce((m, r) => Math.max(m, r.sortOrder), 0);
      const inserted = await db
        .insert(schema.checklistItems)
        .values({
          tripId: args.tripId,
          label: args.label,
          detail: args.detail,
          dueLabel: args.dueLabel,
          category: "prepare",
          sortOrder: maxSort + 10,
        })
        .returning({ id: schema.checklistItems.id });
      const row = inserted[0];
      if (!row) throw new Error("addChecklistItem failed");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  addManualSegment: defineAction({
    description: "Adds an item to a trip by hand.",
    request: z.object({
      tripId: z.number(),
      gapSegmentId: z.number().nullable().default(null),
      type: bookingTypeEnum.default("manual"),
      title: z.string().min(1),
      detailText: z.string().default(""),
      startAt: z.string().min(10),
      // A stay's checkout, or an arrival time; optional.
      endAt: z.string().nullable().default(null),
      dateLabel: z.string().default(""),
      address: z.string().nullable().default(null),
      bookingRef: z.string().nullable().default(null),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      if (!hasValidDatePart(args.startAt)) throw new Error(tr("Please enter a valid date before saving.", "请填写有效的日期后再保存。"));
      const endAt = args.endAt && hasValidDatePart(args.endAt) && args.endAt >= args.startAt ? args.endAt : null;
      const tripRows0 = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      if (!tripRows0[0]) throw new Error(tr("This trip was not found. Please refresh and try again.", "未找到这个行程，请刷新后重试。"));
      let sortOrder = 900;
      // The gap card being filled: only a real gap of THIS trip. Its note,
      // vouchers and pinned notes carry over, its checklist to-do is checked
      // off, and a snapshot is kept so deleting this segment brings the gap
      // card back.
      let gap: SegmentRow | undefined;
      if (args.gapSegmentId != null) {
        const gaps = await db.select().from(schema.segments).where(eq(schema.segments.id, args.gapSegmentId));
        gap = gaps[0] && gaps[0].type === "gap" && gaps[0].tripId === args.tripId ? gaps[0] : undefined;
        if (!gap) throw new Error(tr("This missing item no longer exists (it may have been filled already). Please refresh and try again.", "这个待补充的行程段已不存在（可能已经补充过），请刷新后再试。"));
        sortOrder = gap.sortOrder;
      } else {
        const all = await db.select().from(schema.segments);
        sortOrder = all.reduce((m, s) => Math.max(m, s.sortOrder), 0) + 10;
      }
      const inserted = await db
        .insert(schema.segments)
        .values({
          tripId: args.tripId,
          type: args.type,
          title: args.title,
          subtitle: tr(`${TYPE_LABEL[args.type] ?? "Item"} · added by hand`, `${TYPE_LABEL[args.type] ?? "行程"} · 手动补录`),
          startAt: args.startAt,
          endAt,
          dateLabel: args.dateLabel || dateLabelFor(args.type, args.startAt, endAt),
          startLabel: args.dateLabel,
          endLabel: "",
          address: args.address,
          bookingRef: args.bookingRef,
          provider: tr("Added by hand", "手动补录"),
          priceText: null,
          detailText: args.detailText,
          alertText: null,
          source: "manual",
          userNote: gap?.userNote ?? null,
          sortOrder,
          ...(gap ? placesFromGap(gap, { type: args.type, title: args.title, address: args.address, city: "", fromCity: "", toCity: "" }) : {}),
        })
        .returning({ id: schema.segments.id });
      const row = inserted[0];
      if (!row) throw new Error("addManualSegment failed");
      if (gap) {
        const snap = snapshotGap(gap);
        const gv = await db.select({ id: schema.segmentVouchers.id }).from(schema.segmentVouchers).where(eq(schema.segmentVouchers.segmentId, gap.id));
        if (gv.length > 0) {
          await db.update(schema.segmentVouchers).set({ segmentId: row.id }).where(eq(schema.segmentVouchers.segmentId, gap.id));
          snap.movedVoucherIds = gv.map((v) => v.id);
        }
        const gn = await db.select({ id: schema.tripNotes.id }).from(schema.tripNotes).where(eq(schema.tripNotes.segmentId, gap.id));
        if (gn.length > 0) {
          await db.update(schema.tripNotes).set({ segmentId: row.id }).where(eq(schema.tripNotes.segmentId, gap.id));
          snap.movedNoteIds = gn.map((n) => n.id);
        }
        const checks = await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.tripId, gap.tripId));
        const todo = checks.find((c) => !c.isDone && c.category === "gap" && c.dueDate === gap.startAt.slice(0, 10));
        if (todo) await db.update(schema.checklistItems).set({ isDone: true }).where(eq(schema.checklistItems.id, todo.id));
        await db.delete(schema.segments).where(eq(schema.segments.id, gap.id));
        await setMetaValue(ctx, `filled_gap_${row.id}`, JSON.stringify({ gap: snap, checklistId: todo?.id ?? null }));
      }
      // If the user adds a detail outside the trip's current range while
      // working inside this trip, grow the trip to cover it.
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const ownerTrip = tripRows[0];
      if (ownerTrip) await expandTripRange(ctx, ownerTrip, args.startAt.slice(0, 10), (endAt ?? args.startAt).slice(0, 10));
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  updateSegmentNote: defineAction({
    description: "Updates the user's note on an item.",
    request: z.object({ segmentId: z.number(), note: z.string() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.segments)
        .set({ userNote: args.note.trim() === "" ? null : args.note })
        .where(eq(schema.segments.id, args.segmentId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteSegment: defineAction({
    description: "Deletes an item (booked, added by hand, or a missing-booking card); the daily scan will not bring back one that came from email.",
    request: z.object({ segmentId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId));
      const seg = rows[0];
      if (!seg) return { ok: false };
      if (seg.type === "gap") {
        // A derived card the user removes must stay removed, with its to-do.
        if (seg.autoKey) {
          await dismissAuto(ctx, seg.tripId, seg.autoKey);
          await dismissAuto(ctx, seg.tripId, `todo:${seg.autoKey}`);
          await db
            .delete(schema.checklistItems)
            .where(and(eq(schema.checklistItems.tripId, seg.tripId), eq(schema.checklistItems.autoKey, `todo:${seg.autoKey}`), eq(schema.checklistItems.isDone, false)));
        } else {
          await dismissDerivedTwins(ctx, seg, todayHome());
        }
      } else if (!seg.isPlan && (seg.source === "email" || seg.sourceMessageId)) {
        // Its email is still in the mailbox: remember the "no" so the next
        // automatic scan does not offer the same booking again.
        await recordLedger(ctx, [
          { messageId: seg.sourceMessageId, outcome: "declined", identity: identityOfSegment(seg), evidence: evidenceOfSegment(seg), subject: seg.sourceSubject, sender: seg.sourceSender },
        ]);
      }
      await removeSegmentWithAttachments(ctx, seg);
      await refitTripRange(ctx, seg.tripId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  updateSegment: defineAction({
    description: "Edits a booked item by hand: type, name, times, address, booking number and so on.",
    request: z.object({
      segmentId: z.number(),
      type: bookingTypeEnum,
      // The form sends every field back, changed or not, so the limits must
      // hold whatever a scan stored: a price line with its breakdown, a long
      // list of details. They only keep a runaway paste out.
      title: z.string().min(1).max(500),
      subtitle: z.string().max(500).default(""),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      startTime: z.string().regex(/^(\d{2}:\d{2})?$/).default(""),
      endDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/).default(""),
      endTime: z.string().regex(/^(\d{2}:\d{2})?$/).default(""),
      address: z.string().max(1000).default(""),
      bookingRef: z.string().max(200).default(""),
      provider: z.string().max(300).default(""),
      priceText: z.string().max(1000).default(""),
      detailText: z.string().max(20000).default(""),
    }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const seg = (await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId)))[0];
      if (!seg || seg.type === "gap" || seg.isPlan) return { ok: false, message: tr("This item cannot be edited here. Please refresh and try again.", "这个行程段不能在这里修改，请刷新后重试。") };
      if (!isValidYmd(args.startDate)) return { ok: false, message: tr("The start date is not valid. Please choose another.", "开始日期无效，请重新选择。") };
      if (args.endDate && !isValidYmd(args.endDate)) return { ok: false, message: tr("The end date is not valid. Please choose another.", "结束日期无效，请重新选择。") };
      if (args.endTime && !args.endDate) return { ok: false, message: tr("You entered an end time, so please choose an end date too.", "填写了结束时间，请同时选择结束日期。") };
      const startAt = args.startTime ? `${args.startDate}T${args.startTime}` : args.startDate;
      const endAt = args.endDate ? (args.endTime ? `${args.endDate}T${args.endTime}` : args.endDate) : null;
      if (endAt && (args.endDate < args.startDate || (args.endDate === args.startDate && args.startTime && args.endTime && args.endTime < args.startTime))) {
        return { ok: false, message: tr("The end is before the start. Please check the times before saving.", "结束时间早于开始时间，请检查后再保存。") };
      }
      const timesChanged = startAt !== seg.startAt || (endAt ?? null) !== (seg.endAt ?? null) || args.type !== seg.type;
      // The places a booking was read with follow what the user corrects:
      // a leg's ends follow a new "A → B" title, a stay's city a new address.
      // (They decide which missing-leg cards the booking answers.)
      const title = args.title.trim();
      const address = args.address.trim() || null;
      const places: { city?: string; fromCity?: string; toCity?: string } = {};
      if (isTransportType(args.type)) {
        const route = routeOf(title);
        if (title !== seg.title && route && route.from !== "" && route.to !== "") {
          places.fromCity = cityFromRouteEnd(route.from);
          places.toCity = cityFromRouteEnd(route.to);
        }
      } else {
        if (seg.fromCity || seg.toCity) Object.assign(places, { fromCity: "", toCity: "" });
        if (address !== (seg.address ?? null)) {
          const city = address ? stayCity({ city: "", title: "", address }) : "";
          if (city) places.city = city;
          // An address that no longer mentions the city it had is somewhere else.
          else if (seg.city && address && !cityInText(address, seg.city)) places.city = "";
        }
      }
      await db
        .update(schema.segments)
        .set({
          ...places,
          type: args.type,
          title: args.title.trim(),
          subtitle: args.subtitle.trim(),
          startAt,
          endAt,
          address: args.address.trim() || null,
          bookingRef: args.bookingRef.trim() || null,
          provider: args.provider.trim(),
          priceText: args.priceText.trim() || null,
          detailText: args.detailText.trim(),
          // The labels on the card show the times: they follow an edit.
          ...(timesChanged
            ? {
                dateLabel: dateLabelFor(args.type, startAt, endAt),
                startLabel: retimeLabel(seg.startLabel, seg.startAt, startAt),
                endLabel: retimeLabel(seg.endLabel, seg.endAt, endAt),
              }
            : {}),
        })
        .where(eq(schema.segments.id, seg.id));
      // The vendor's emails keep using the number the card had: it stays
      // noted as the card's other number.
      const before = seg.bookingRef?.trim() ?? "";
      if (before !== "" && !sameReference(before, args.bookingRef)) await recordLedger(ctx, [otherNumberOf(seg, before)]);
      await refitTripRange(ctx, seg.tripId);
      ctx.invalidateQueries();
      return { ok: true, message: tr("Changes saved.", "已保存修改。") };
    },
  }),

  moveSegment: defineAction({
    description: "Moves an item to another trip, or splits it off into a new one.",
    request: z.object({
      segmentId: z.number(),
      // null = start a new trip from this segment.
      targetTripId: z.number().nullable().default(null),
      newTripTitle: z.string().max(60).default(""),
    }),
    response: z.object({ ok: z.boolean(), tripId: z.number().nullable(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const seg = (await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId)))[0];
      if (!seg || seg.type === "gap") return { ok: false, tripId: null, message: tr("This item cannot be moved. Please refresh and try again.", "这个行程段不能移动，请刷新后重试。") };
      if (!hasValidDatePart(seg.startAt)) return { ok: false, tripId: null, message: tr("This item has no valid date. Please correct the date before moving it.", "这个行程段缺少有效日期，请先修改日期再移动。") };
      const from = (await db.select().from(schema.trips).where(eq(schema.trips.id, seg.tripId)))[0];
      let target: TripRowT | undefined;
      if (args.targetTripId != null) {
        target = (await db.select().from(schema.trips).where(eq(schema.trips.id, args.targetTripId)))[0];
        if (!target) return { ok: false, tripId: null, message: tr("The target trip was not found. Please refresh and try again.", "未找到目标行程，请刷新后重试。") };
        if (target.id === seg.tripId) return { ok: false, tripId: target.id, message: tr("This item is already in that trip.", "这个行程段已经在该行程里。") };
      } else {
        const start = datePartOf(seg.startAt);
        const end = datePartOf(seg.endAt) || start;
        const title =
          args.newTripTitle.trim() ||
          buildNewTripTitle([{ type: seg.type, title: seg.title, startAt: seg.startAt, endAt: seg.endAt, city: seg.city, fromCity: seg.fromCity, toCity: seg.toCity, address: seg.address }], tr("New trip", "新旅行"));
        target = (await db.insert(schema.trips).values({ title, startDate: start, endDate: end >= start ? end : start, summary: tr("Split off from another trip", "从其他行程拆分") }).returning())[0];
        if (!target) return { ok: false, tripId: null, message: tr("The new trip could not be created. Please try again in a moment.", "新行程创建失败，请稍后重试。") };
      }
      await db.update(schema.segments).set({ tripId: target.id }).where(eq(schema.segments.id, seg.id));
      // What belongs to the segment goes with it: pinned notes and the
      // checklist items derived from it. A "filled a missing card" marker
      // refers to a card of the old trip and no longer applies.
      await db.update(schema.tripNotes).set({ tripId: target.id }).where(eq(schema.tripNotes.segmentId, seg.id));
      await db.update(schema.checklistItems).set({ tripId: target.id }).where(eq(schema.checklistItems.segmentId, seg.id));
      await carryDismissals(ctx, seg.id, seg.tripId, target.id);
      await db.delete(schema.meta).where(eq(schema.meta.key, `filled_gap_${seg.id}`));
      await refitTripRange(ctx, seg.tripId);
      await refitTripRange(ctx, target.id);
      const left = await db.select({ id: schema.segments.id }).from(schema.segments).where(eq(schema.segments.tripId, seg.tripId));
      ctx.invalidateQueries();
      return {
        ok: true,
        tripId: target.id,
        message: tr(`Moved to “${target.title}”. ${left.length === 0 && from ? `“${from.title}” has no items left; you can delete it on the home page.` : ""}`, `已移到「${target.title}」。${left.length === 0 && from ? `「${from.title}」里已没有行程段，可在首页删除。` : ""}`),
      };
    },
  }),

  renameTrip: defineAction({
    description: "Renames a trip.",
    request: z.object({ tripId: z.number(), title: z.string().min(1).max(60) }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const title = args.title.trim();
      if (!title) return { ok: false, message: tr("The trip name cannot be empty.", "行程名称不能为空。") };
      const rows = await db.update(schema.trips).set({ title }).where(eq(schema.trips.id, args.tripId)).returning({ id: schema.trips.id });
      if (rows.length === 0) return { ok: false, message: tr("This trip was not found. Please refresh and try again.", "未找到这个行程，请刷新后重试。") };
      ctx.invalidateQueries();
      return { ok: true, message: tr("Renamed.", "已改名。") };
    },
  }),

  acknowledgeSegmentChange: defineAction({
    description: "Acknowledges the notice that an email changed or canceled an item, so it is no longer raised.",
    request: z.object({ segmentId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const seg = (await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId)))[0];
      if (!seg) return { ok: false };
      // A cancelled booking keeps its note as the reason it is listed apart.
      await db
        .update(schema.segments)
        .set(seg.status === "cancelled" ? { changedAt: null } : { changedAt: null, changeNote: null })
        .where(eq(schema.segments.id, seg.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // The counterpart of “restore”: the user says a booking the app kept is in fact
  // cancelled (a card left in place because only one of its two numbers was
  // cancelled). It joins the cancelled list and can be restored from there.
  markSegmentCancelled: defineAction({
    description: "Marks an item as canceled by hand (it leaves the itinerary and is listed under canceled bookings, where it can be restored).",
    request: z.object({ segmentId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const seg = (await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId)))[0];
      if (!seg || seg.type === "gap" || seg.isPlan || seg.status === "cancelled") return { ok: false };
      await db.update(schema.segments).set({ status: "cancelled", changeNote: tr("Marked as canceled by hand", "已手动标记为取消"), changedAt: null }).where(eq(schema.segments.id, seg.id));
      // Noted like a cancellation read from the mailbox — under each number
      // the card is known by — so that only news sent after this moment
      // counts as the booking being made again.
      const own = identityOfSegment(seg);
      const numbers = [seg.bookingRef, ...(await aliasRefsOf(ctx, seg.id))];
      await recordLedger(
        ctx,
        numbers.map((ref) => ({ messageId: null, outcome: "imported" as const, kind: "cancellation", identity: { ...own, bookingRef: ref }, covered: [{ ...own, bookingRef: ref, segmentId: seg.id }] })),
      );
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  restoreCancelledSegment: defineAction({
    description: "Restores an item that was marked as canceled.",
    request: z.object({ segmentId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .update(schema.segments)
        .set({ status: "confirmed", changeNote: null, changedAt: null })
        .where(and(eq(schema.segments.id, args.segmentId), eq(schema.segments.status, "cancelled")))
        .returning();
      const restored = rows[0];
      if (restored) {
        // The user says it is not cancelled: whatever was noted to the
        // contrary no longer counts against it, under any of its numbers.
        const own = identityOfSegment(restored);
        await overruleCancellations(ctx, restored.id, [own, ...(await aliasRefsOf(ctx, restored.id)).map((ref) => ({ ...own, bookingRef: ref }))]);
        await refitTripRange(ctx, restored.tripId);
      }
      ctx.invalidateQueries();
      return { ok: rows.length > 0 };
    },
  }),

  deleteChecklistItem: defineAction({
    description: "Deletes a checklist item; one that was generated from a booking will not come back.",
    request: z.object({ itemId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const item = (await db.select().from(schema.checklistItems).where(eq(schema.checklistItems.id, args.itemId)))[0];
      if (!item) return { ok: false };
      if (item.autoKey) await dismissAuto(ctx, item.tripId, item.autoKey);
      await db.delete(schema.checklistItems).where(eq(schema.checklistItems.id, item.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // The same reminders the app shows, as one plain-text message: what is
  // due today or within a few days across all trips, a preview waiting to
  // be confirmed, and a mailbox scan that has stopped working. Meant for a
  // daily scheduled job that posts `message` to chat when `hasContent`.
  dailyReminderDigest: defineAction({
    description: "For a daily scheduled task that posts the returned message to the user: what is due today or soon, changed bookings, bookings saved automatically and, with 3 days and 1 day to go, everything to know before a trip: first departure, documents to bring, weather, what to wear, what is not booked yet.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), hasContent: z.boolean(), count: z.number(), message: z.string() }),
    async handler(ctx) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const today = todayHome();
      try {
        await syncDerived(ctx, today);
      } catch {
        // The digest still reports what is stored.
      }
      const tripRows = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      const segRows = await db.select().from(schema.segments);
      const checkRows = await db.select().from(schema.checklistItems);
      const metaRows = await db.select().from(schema.meta);
      const preview = await readPreview(ctx);
      const pendingScanItems = preview ? await previewWritableCount(ctx, preview) : 0;
      const health = await readScanHealth(ctx, new Map(metaRows.map((m) => [m.key, m.value])));
      // What scans saved by themselves since about yesterday's digest.
      const autoSaved: AutoSaved[] = [];
      for (const b of await db.select().from(schema.importBatches).orderBy(asc(schema.importBatches.id))) {
        if (b.undone || Date.now() - b.createdAt.getTime() > 86_400_000) continue;
        const p = parsePayload(b.payload);
        if (p?.auto !== true) continue;
        for (const sg of segRows) {
          if (!p.addedSegmentIds.includes(sg.id) || sg.status === "cancelled") continue;
          autoSaved.push({ title: sg.title, date: sg.startAt.slice(0, 10), tripTitle: tripRows.find((t) => t.id === sg.tripId)?.title ?? "" });
        }
      }
      const digest = formatDigest(remindersFor(tripRows, segRows, checkRows, today), today, {
        pendingScanItems,
        scanProblem: health.problem,
        autoSaved,
        briefings: await dueBriefings(ctx, tripRows, segRows, today),
      });
      return { ok: true, hasContent: digest.hasContent, count: digest.count, message: digest.message };
    },
  }),

  // Idempotent cleanup for duplicate segments written before the classifier
  // recognized a restyled title as the same booking: within each trip,
  // formal segments sharing one booking identity (sameSegmentIdentity) keep
  // the earliest row; each later copy is removed after its vouchers — and
  // its user note, when the keeper has none — are moved onto the keeper, so
  // no user content is lost. Safe to run repeatedly.
  repairDuplicateSegments: defineAction({
    description: "Removes duplicate items from the database, keeping one of each.",
    request: z.object({}),
    response: dedupeReportResponse,
    async handler(ctx): Promise<z.infer<typeof dedupeReportResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segments).orderBy(asc(schema.segments.id));
      const byTrip = new Map<number, SegmentRow[]>();
      for (const s of rows) {
        if (s.type === "gap" || s.isPlan || s.status === "cancelled") continue;
        const list = byTrip.get(s.tripId) ?? [];
        list.push(s);
        byTrip.set(s.tripId, list);
      }
      const removedIds: number[] = [];
      const keptIds: number[] = [];
      for (const list of byTrip.values()) {
        const keepers: SegmentRow[] = [];
        for (const seg of list) {
          const keeper = keepers.find((k) => sameSegmentIdentity(k, seg));
          if (!keeper) {
            keepers.push(seg);
            continue;
          }
          await db
            .update(schema.segmentVouchers)
            .set({ segmentId: keeper.id })
            .where(eq(schema.segmentVouchers.segmentId, seg.id));
          // Notes pinned to the copy follow the keeper.
          await db.update(schema.tripNotes).set({ segmentId: keeper.id }).where(eq(schema.tripNotes.segmentId, seg.id));
          // Both copies annotated: keep both texts, never drop one.
          const dupNote = seg.userNote?.trim() ?? "";
          if (dupNote) {
            const keepNote = keeper.userNote?.trim() ?? "";
            const merged = !keepNote ? seg.userNote : keepNote.includes(dupNote) ? keeper.userNote : `${keeper.userNote}\n${seg.userNote}`;
            if (merged !== keeper.userNote) {
              await db.update(schema.segments).set({ userNote: merged }).where(eq(schema.segments.id, keeper.id));
              keeper.userNote = merged;
            }
          }
          await db.delete(schema.segments).where(eq(schema.segments.id, seg.id));
          removedIds.push(seg.id);
          keptIds.push(keeper.id);
        }
      }
      if (removedIds.length > 0) {
        // Removing segments invalidates the counts stored on the import
        // batches that created them — reconcile in the same pass so the
        // home page never shows an overstated "新增 N" afterwards.
        await reconcileImportBatchCounts(ctx);
        ctx.invalidateQueries();
      }
      return {
        ok: true,
        removedIds,
        keptIds,
        message: removedIds.length > 0 ? tr(`${removedIds.length} duplicate item${plural(removedIds.length)} removed`, `已清理 ${removedIds.length} 个重复行程段`) : tr("No duplicate items found", "未发现重复行程段"),
      };
    },
  }),

  parseImportMaterial: defineAction({
    description: "Reads pasted text or uploaded images and extracts candidate items for confirmation; nothing is written.",
    privileged: [privileged.normalizeInferenceImage],
    request: z.object({
      tripId: z.number().nullable().default(null),
      gapSegmentId: z.number().nullable().default(null),
      text: z.string().max(30000).default(""),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1),
            mimeType: z.string().default("image/jpeg"),
          }),
        )
        .max(6)
        .default([]),
    }),
    response: importParseResponse,
    async handler(ctx, args): Promise<z.infer<typeof importParseResponse>> {
      await loadSettings(ctx);
      const text = args.text.trim();
      if (!text && args.images.length === 0) {
        return { ok: false, message: tr("Please paste some text or upload at least one image first.", "请先粘贴文本，或上传至少一张图片。"), summary: "", segments: [] };
      }
      const db = ctx.db<typeof schema>();
      const allTrips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      const focusTrip = args.tripId != null ? allTrips.find((t) => t.id === args.tripId) : undefined;
      const allSegs = await db.select().from(schema.segments);
      const tripListText = allTrips
        .map((t) => {
          const ts = allSegs.filter((s) => s.tripId === t.id);
          const known = ts.filter((s) => s.type !== "gap" && s.status !== "cancelled").map((s) => s.title).slice(0, 8).join(tr(", ", "、"));
          const gaps = ts.filter((s) => s.type === "gap").map((s) => `${s.startAt.slice(0, 10)} ${s.title}`).join(tr("; ", "；"));
          return tr(`"${t.title}" ${t.startDate} to ${t.endDate}${known ? ` (has: ${known})` : ""}${gaps ? ` (missing: ${gaps})` : ""}`, `「${t.title}」${t.startDate} 至 ${t.endDate}${known ? `（已有：${known}）` : ""}${gaps ? `（待补：${gaps}）` : ""}`);
        })
        .join("\n");
      const known = focusTrip
        ? allSegs.filter((s) => s.tripId === focusTrip.id && s.type !== "gap" && s.status !== "cancelled").map((s) => `${s.startAt.slice(0, 10)} ${s.title}${s.bookingRef ? tr(` (ref ${s.bookingRef})`, `（预订号 ${s.bookingRef}）`) : ""}`).join(tr("; ", "；"))
        : "";
      const gapText = focusTrip
        ? allSegs.filter((s) => s.tripId === focusTrip.id && s.type === "gap").map((g) => `${g.startAt.slice(0, 10)} ${g.title}`).join(tr("; ", "；")) || tr("none", "无")
        : allSegs.filter((s) => s.type === "gap").map((g) => `${g.startAt.slice(0, 10)} ${g.title}`).join(tr("; ", "；")) || tr("none", "无");
      const focusGap = args.gapSegmentId != null ? allSegs.find((s) => s.id === args.gapSegmentId && s.type === "gap") : undefined;
      // Material that leaves the year out belongs to the trip being filled
      // in, else to this year.
      const yearHint = (focusTrip?.startDate ?? todayHome()).slice(0, 4);

      const prompt = [
        focusTrip
          ? tr(`You are helping the user complete their travel plans. The trip they have open is "${focusTrip.title}", ${focusTrip.startDate} to ${focusTrip.endDate}, with these bookings recorded: ${known || "none"}.`, `你正在帮用户补全旅行计划。用户当前打开的旅行是「${focusTrip.title}」，日期 ${focusTrip.startDate} 至 ${focusTrip.endDate}，已收录：${known || "无"}。`)
          : tr("You are helping the user complete their travel plans. They have not said which trip this is for: the new material may belong to any of the trips below or to a completely new one. The app sorts it by the dates in the material when it is saved, so just extract the dates as they are written and do not alter them to fit an existing trip.", "你正在帮用户补全旅行计划。用户还没有指定要补进哪一趟，新材料可能属于下面任意一趟，也可能是一趟全新的旅行——归类由系统在保存时按材料日期自动完成，你只需要如实提取材料里的日期，不要为了贴合某趟已有旅行而改动日期。"),
        tr(`All of the user's trips:\\n${tripListText || "(none yet)"}`, `用户现有的全部旅行：
${tripListText || "（暂无）"}`),
        tr(`Items currently marked as missing: ${gapText}. The new material may well be meant to fill one of them, or it may be a flight, hotel, train, car rental, activity ticket or restaurant booking for a new trip.`, `目前标记为待补的缺口段：${gapText}。用户这次提供的新材料很可能正是用来补某个缺口，也可能是一趟新旅行的航班、酒店、火车、租车、活动门票或餐厅预订。`),
        focusGap
          ? tr(`[THIS ITEM ONLY] The user opened the missing item "${focusGap.title}" to fill it in: its date is ${focusGap.startAt.slice(0, 10)} and the plan is "${focusGap.startLabel} → ${focusGap.endLabel}". The material should be the confirmation of exactly this item — extract only the one booking that corresponds to it (dates and endpoints as in the material), not any unrelated booking in the material; if the material does not contain this item's confirmation, return an empty segments array and say so in the summary.`, `【本次只补这一段】用户点开了缺口段「${focusGap.title}」单独补录：缺口日期 ${focusGap.startAt.slice(0, 10)}，安排是「${focusGap.startLabel} → ${focusGap.endLabel}」。用户这次提供的材料应当正是这一段的确认——请只提取与这一段对应的那一次预订（日期、起终点以材料为准），不要提取材料里其他无关的预订；如果材料里根本没有这一段的确认，segments 返回空数组并在 summary 里说明。`)
          : "",
        "",
        tr("Task: from the text the user pasted and / or the attached images below (screenshots of orders or confirmation emails, photos of itineraries, etc.), extract only booking information that is really there and arrange it as segments. Follow these rules strictly:", "任务：只从下面用户粘贴的文字和/或附带的图片（订单截图、确认邮件截图、行程单照片等）中提取真实出现的预订信息，整理成行程段。严格遵守："),
        tr("- Extract only facts stated in the material: names, dates, times, places / addresses, booking numbers, carriers / merchants, prices, details such as room type / train number / seat, cancellation terms or things to note. Never infer or make up anything that is not there.", "- 只提取材料里明确写出的事实：名称、日期、时间、地点/地址、预订号、承运方/商家、价格、房型/车次/座位等细节、取消政策或注意事项。材料里没有的，绝不推测或补编。"),
        tr("- One piece of material may contain several segments (a round trip, or hotel + transport): split them. The outbound and return of one booking are two segments.", "- 一份材料可能包含多段（例如往返、或酒店+交通），逐段拆开；同一次预订的去程/返程算两段。"),
        tr("- type is one of: flight; hotel (hotels and home stays); train; bus; ferry (ferries and cruises); car (car rental); restaurant (table reservation); activity (activities, admission tickets, shows, tours); manual (other transport: transfers, private cars, etc.).", "- type 取值：flight 航班；hotel 酒店或民宿；train 火车；bus 巴士；ferry 轮渡或邮轮；car 租车；restaurant 餐厅订位；activity 活动、门票、演出、导览；manual 其他交通（接送、包车等）。"),
        tr(`- startAt / endAt are local times, YYYY-MM-DDTHH:MM (e.g. ${yearHint}-03-13T13:30). When the material gives a date but no time, use T12:00 that day for startAt; the usual T15:00 for hotel check-in and T11:00 for check-out in endAt may be used only when the material states the check-in / check-out dates. When the year is missing assume ${yearHint}; when month / day do not match the trip, follow the material.`, `- startAt / endAt 用当地时间，格式 YYYY-MM-DDTHH:MM（例如 ${yearHint}-03-13T13:30）。材料只写了日期没写时间时，startAt 用当天 T12:00，酒店入住用 T15:00、退房在 endAt 用 T11:00 的常见标注仅当材料写了入住/退房日期时使用；年份缺失时按 ${yearHint} 年理解，月份/日期与行程对不上时以材料为准。`),
        tr("- dateLabel is a short English label such as \"Sat, Mar 13\"; if the weekday is unknown just \"Mar 13\". startLabel is a short phrase with time and place such as \"13:30 from Kyoto Station\"; endLabel gives the arrival details, an empty string if none.", "- dateLabel 用中文简洁写法，如「3月13日 周六」；不知道星期时只写「3月13日」。startLabel 写「13:30 京都站 出发」这类含时间与地点的短句，endLabel 写到达信息，没有则空字符串。"),
        tr("- subtitle is the train / flight number / room type or similar, an empty string if none. provider is the merchant or carrier (airline, railway, booking platform), an empty string if none.", "- subtitle 写车次/航班号/房型等次级标题，没有则空字符串。provider 写商家或承运方名称（如航空公司、铁路公司、订房平台），没有则空字符串。"),
        tr("- detailText gathers the other key details in the material (train number, seat, passenger, payment, duration, meeting point, etc.) in short English clauses. alertText holds only things the user has to watch, such as a cancellation deadline, no seat selected or early check-in needed; null if none.", "- detailText 汇总材料里的其他关键细节（车次、座位、乘客、付款、时长、集合点等），用中文分句写清。alertText 只写取消截止、未选座、需提前值机这类需要用户注意的事项，没有则为 null。"),
        tr("- address only when the material shows a full address or full place name, otherwise null. bookingRef only the booking / order / itinerary number in the material, otherwise null. priceText only the price as written (e.g. USD $85.00), otherwise null. cancelBy only when the material states a free-cancellation deadline (local time, YYYY-MM-DDTHH:MM or YYYY-MM-DD), otherwise null.", "- address 只填材料里出现的完整地址或地点全称，没有则 null。bookingRef 只填材料里的预订号/订单号/行程号，没有则 null。priceText 只填材料里的价格原文（如 USD $85.00），没有则 null。cancelBy 只在材料写明免费取消截止时间时填（当地时间 YYYY-MM-DDTHH:MM 或 YYYY-MM-DD），否则 null。"),
        tr("- city / fromCity / toCity: city for hotels, restaurants, activities and car pick-up points; fromCity and toCity for the departure and arrival cities of transport. Use the common English city name; if unsure copy what the material says; if the material does not say, leave an empty string and do not guess.", "- city / fromCity / toCity：酒店、餐厅、活动、租车取车点所在城市填 city；交通的出发与到达城市填 fromCity、toCity。优先用中文城市名，拿不准就照抄材料里的写法；材料没写就留空字符串，不要猜。"),
        tr("- If the material is a voucher with a QR code / barcode (boarding pass, train e-ticket, activity ticket), set hasQrCode to true and extract all the text printed around the code into the matching segment: passenger name, departure / arrival station names and codes, date, departure and arrival times, train / flight number, car, seat number and window / aisle, class. Do not guess the content of the code itself or make up a decoded value; the app attaches the original voucher to the item so it can be opened and scanned when boarding / entering.", "- 如果材料是带二维码/条码的凭证（登机牌、火车电子票、活动门票），把 hasQrCode 设为 true，并把二维码周围印着的全部文字都提取进对应段：乘客姓名、出发/到达站名与代码、日期、出发与到达时间、车次/航班号、车厢（Car）、座位号与靠窗/过道、舱位/等级（Class）。二维码本身的内容不用猜、不要编造解码结果；系统会把凭证原图作为附件挂到该段，乘车/入场时直接调原图扫码。"),
        tr("- If the material has nothing to do with travel, or no booking information can be read from it, return an empty segments array and give the reason in the summary.", "- 如果材料与出行无关、或读不出任何预订信息，segments 返回空数组，并在 summary 里说明原因。"),
        tr("- summary is one English sentence on what was recognized (e.g. \"Found 1 train, which fills the missing transport on Mar 13\").", "- summary 用一句中文说明这次识别到了什么（例如：识别到 1 段火车，正好补上 3月13日的交通缺口）。"),
        "",
        text ? tr(`[TEXT PASTED BY THE USER]\\n${text}`, `【用户粘贴的文字】
${text}`) : tr("[TEXT PASTED BY THE USER] (none; the user only uploaded images, please read them)", "【用户粘贴的文字】（无，用户只上传了图片，请读图）"),
        args.images.length ? tr(`[IMAGES] ${args.images.length} attached. Read the booking information in each; several images may be consecutive screenshots of one booking, so be careful not to split it into duplicates.`, `【图片】共 ${args.images.length} 张，见附件，请逐张读取其中的预订信息，多张图可能是同一预订的连续截图，注意不要重复拆段。`) : "",
      ].filter(Boolean).join("\n");

      let normalizedImages: NormalizedInferenceImage[] = [];
      try {
        normalizedImages = await normalizeInferenceImages(ctx, args.images);
        const result = await ctx.inference.complete(prompt, {
          schema: importParseResultShape,
          images: normalizedImages.map((img) => ({
            dataBase64: img.dataBase64,
            mimeType: img.mimeType,
          })),
        });
        const segments = result.segments.map(normalizeParsedSegment).filter((s) => s.title.length > 0);
        if (segments.length === 0) {
          return {
            ok: false,
            message: result.summary?.trim() ? tr(`No bookings recognized: ${result.summary.trim()}`, `未识别到行程：${result.summary.trim()}`) : tr("No booking information recognized. Please try with fuller text or a clearer screenshot.", "未识别到预订信息，请提供更完整的文本或更清晰的截图后重试。"),
            summary: result.summary ?? "",
            segments: [],
          };
        }
        return { ok: true, message: tr(`${segments.length} item${plural(segments.length)} recognized. Please check before saving.`, `识别到 ${segments.length} 个行程段，请核对后确认写入。`), summary: result.summary ?? "", segments };
      } catch (e) {
        return { ok: false, message: tr(`Could not read it: ${inferenceErrorMessage(e, normalizedImages)}`, `识别失败：${inferenceErrorMessage(e, normalizedImages)}`), summary: "", segments: [] };
      }
    },
  }),

  confirmImportedSegments: defineAction({
    description: "Writes the import candidates the user confirmed into trips; may fill missing items or turn planned items into booked ones.",
    request: z.object({
      // Legacy / context trip; targeting is decided by targetTripId + createNew below.
      tripId: z.number().nullable().default(null),
      targetTripId: z.number().nullable().default(null),
      createNew: z.boolean().default(false),
      // “Fill in this item”: when set, the import is forced into that gap's trip and
      // fills exactly that gap card; no other gap or trip is touched.
      gapSegmentId: z.number().nullable().default(null),
      summary: z.string().default(""),
      segments: z.array(importParsedSegmentShape).min(1).max(12),
      // Originals of the material the user uploaded for this import (e.g. a
      // boarding-pass screenshot). They are stored as voucher attachments on
      // every segment this import creates or updates, so the QR/barcode can
      // be opened full-size from the segment itself.
      voucherImages: z.array(voucherInputShape).max(6).default([]),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      added: z.number(),
      updated: z.number(),
      filled: z.number(),
      batchId: z.number().nullable(),
      tripIds: z.array(z.number()),
      createdTripIds: z.array(z.number()),
    }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
      const allSegs = await db.select().from(schema.segments);
      const payload = emptyBatchPayload();
      let updated = 0;
      const touchedSegmentIds: number[] = [];
      const refuse = (message: string) => ({
        ok: false,
        message,
        added: 0,
        updated: 0,
        filled: 0,
        batchId: null,
        tripIds: [] as number[],
        createdTripIds: [] as number[],
      });

      // Resolve “Fill in this item” targeting: the gap pins the trip. A gap that no
      // longer exists (filled meanwhile) must not silently turn the import
      // into an ordinary one.
      let forcedTripId = args.targetTripId;
      const gapSegmentId = args.gapSegmentId;
      if (gapSegmentId != null) {
        const gap = allSegs.find((s) => s.id === gapSegmentId && s.type === "gap");
        if (!gap) return refuse(tr("This missing item no longer exists (it may have been filled already). Nothing was saved.", "这个待补充的行程段已不存在（可能已经补充过），未写入任何内容。"));
        forcedTripId = gap.tripId;
      }

      const items = args.segments.map(normalizeParsedSegment);
      // A segment without a real date would become a trip date like
      // "T12:00" and break every later load — refuse before writing.
      const badIdx = items.findIndex((s) => !hasValidDatePart(s.startAt));
      if (badIdx >= 0) {
        return refuse(tr(`Item ${badIdx + 1}, “${items[badIdx]?.title ?? ""}”, has no valid start date. Please complete it before saving.`, `第 ${badIdx + 1} 个行程段「${items[badIdx]?.title ?? ""}」缺少有效的开始日期，请补全后再确认写入。`));
      }
      // Dupes of an already-stored segment update in place, in their own trip
      // (the user reviewed and confirmed these in the import UI). The prior
      // field values are snapshotted into the batch so undo restores them.
      const fresh: ScanItem[] = [];
      for (const [i, item] of items.entries()) {
        const raw = args.segments[i];
        const dupe = allSegs.find(
          (s) =>
            s.type !== "gap" && !s.isPlan && s.status !== "cancelled" &&
            ((item.bookingRef != null && s.bookingRef === item.bookingRef && s.title === item.title) ||
              (s.title === item.title && s.startAt === item.startAt)),
        );
        if (dupe) {
          // Only fields the material actually states overwrite stored facts:
          // a boarding-pass screenshot carries no price / address / alert,
          // and its empty values must not erase the stored ones. Labels are
          // taken from the raw parse (normalization fills placeholders).
          const patch: Partial<typeof schema.segments.$inferInsert> = {};
          const setText = (field: "subtitle" | "endLabel" | "detailText" | "provider" | "dateLabel" | "startLabel", value: string | undefined) => {
            const v = (value ?? "").trim();
            if (v && v !== dupe[field]) patch[field] = v;
          };
          const setNullable = (field: "endAt" | "address" | "priceText" | "alertText", value: string | null) => {
            if (value != null && value.trim() !== "" && value !== dupe[field]) patch[field] = value;
          };
          setText("subtitle", item.subtitle);
          setText("endLabel", item.endLabel);
          setText("detailText", item.detailText);
          setText("provider", item.provider);
          setText("dateLabel", raw?.dateLabel);
          setText("startLabel", raw?.startLabel);
          setNullable("endAt", item.endAt);
          setNullable("address", item.address);
          setNullable("priceText", item.priceText);
          setNullable("alertText", item.alertText);
          if (Object.keys(patch).length > 0) {
            if (!payload.updatedSnapshots.some((u) => u.id === dupe.id)) {
              payload.updatedSnapshots.push({
                id: dupe.id,
                subtitle: dupe.subtitle,
                endAt: dupe.endAt,
                dateLabel: dupe.dateLabel,
                startLabel: dupe.startLabel,
                endLabel: dupe.endLabel,
                address: dupe.address,
                priceText: dupe.priceText,
                detailText: dupe.detailText,
                alertText: dupe.alertText,
                provider: dupe.provider,
              });
            }
            await db.update(schema.segments).set(patch).where(eq(schema.segments.id, dupe.id));
            updated += 1;
          }
          // Pasted under another booking number than the card's: that number
          // is noted for the card.
          const pasted = item.bookingRef?.trim() ?? "";
          if (pasted !== "" && (dupe.bookingRef?.trim() ?? "") !== "" && !sameReference(pasted, dupe.bookingRef)) await recordLedger(ctx, [otherNumberOf(dupe, pasted, parsedToScanItem(item))]);
          if (!payload.touchedTripIds.includes(dupe.tripId)) payload.touchedTripIds.push(dupe.tripId);
          touchedSegmentIds.push(dupe.id);
          continue;
        }
        fresh.push(parsedToScanItem(item));
      }

      const classified = classifyScanItems(fresh, trips, allSegs, null, {
        forcedTripId,
        createNew: args.createNew,
        gapSegmentId,
        // “Fill in this item” fills exactly that gap; nothing else is written.
        lockGapId: gapSegmentId,
      });
      try {
        const applied = await applyClassifiedItems(
          ctx,
          classified,
          {
            source: "manual",
            providerFallback: tr("Imported by hand", "手动导入"),
            checkoffGaps: true,
            newTripSummary: args.summary || tr("Added from pasted text / uploaded images", "通过贴文字 / 上传图片补录"),
          },
          payload,
        );
        touchedSegmentIds.push(...applied.addedSegmentIds);
        await noteLookAlikes(ctx, classified);
      } catch (e) {
        payload.counts.updated = updated;
        let partialBatchId: number | null = null;
        if (batchPayloadHasWrites(payload)) {
          partialBatchId = await recordBatch(ctx, "import", tr(`Partly saved (an error occurred): ${payload.counts.added} new · ${payload.counts.filled} filled in · ${updated} updated`, `部分写入（中途出错）：新增 ${payload.counts.added} · 补充缺失 ${payload.counts.filled} · 更新 ${updated}`), payload);
        }
        ctx.invalidateQueries();
        const reason = e instanceof Error ? e.message : String(e);
        return {
          ...refuse(tr(`An error occurred while saving (${reason}). ${partialBatchId != null ? "What was saved can be undone on the home page under “Last import”." : "Nothing was saved."}`, `写入中途出错（${reason}）。${partialBatchId != null ? "已写入的部分可在首页「最近一次导入结果」中撤销。" : "未写入任何内容。"}`)),
          added: payload.counts.added + payload.counts.filled,
          updated,
          filled: payload.counts.filled,
          batchId: partialBatchId,
          tripIds: payload.touchedTripIds,
          createdTripIds: payload.createdTripIds,
        };
      }
      payload.counts.updated = updated;

      // Attach the uploaded originals as vouchers on the segments they
      // produced, so a boarding pass / ticket stays scannable from the trip.
      if (args.voucherImages.length > 0 && touchedSegmentIds.length > 0) {
        const beforeIds = new Set((await db.select().from(schema.segmentVouchers)).map((v) => v.id));
        for (const segId of touchedSegmentIds) {
          for (const v of args.voucherImages) await storeVoucher(ctx, segId, v, "upload");
        }
        const after = await db.select().from(schema.segmentVouchers);
        for (const v of after) {
          if (!beforeIds.has(v.id) && !payload.addedVoucherIds.includes(v.id)) payload.addedVoucherIds.push(v.id);
        }
      }

      let batchId: number | null = null;
      if (batchPayloadHasWrites(payload)) {
        batchId = await recordBatch(
          ctx,
          "import",
          args.summary ||
            tr(`Added: ${payload.counts.added} new item${plural(payload.counts.added)}, ${payload.counts.filled} filled in, ${updated} updated`, `补充录入：新增 ${payload.counts.added} 个行程段、补充缺失 ${payload.counts.filled} 个、更新 ${updated} 个`),
          payload,
        );
      }
      await findCoversForNewTrips(ctx, payload.createdTripIds);
      ctx.invalidateQueries();
      const skippedCount = payload.counts.skipped;
      return {
        ok: true,
        message: tr(`Saved: ${payload.counts.added} new · ${payload.counts.filled} filled in · ${updated} updated${skippedCount ? ` · ${skippedCount} skipped` : ""}`, `已写入：新增 ${payload.counts.added} · 补充缺失 ${payload.counts.filled} · 更新 ${updated}${skippedCount ? ` · 跳过 ${skippedCount}` : ""}`),
        added: payload.counts.added + payload.counts.filled,
        updated,
        filled: payload.counts.filled,
        batchId,
        tripIds: payload.touchedTripIds,
        createdTripIds: payload.createdTripIds,
      };
    },
  }),

  // Incremental append, step 1 — recognize + classify, write nothing.
  // Scoped to ONE trip: bookings are matched against that trip's segments
  // by booking identity; non-booking material becomes note items; anything
  // ambiguous is returned as "uncertain" for the user to resolve.
  parseAppendMaterial: defineAction({
    description: "Reads added text or images and sorts them into new, updated, duplicate or note candidates for confirmation; nothing is written.",
    privileged: [privileged.normalizeInferenceImage],
    request: z.object({
      tripId: z.number(),
      text: z.string().max(30000).default(""),
      images: z
        .array(
          z.object({
            dataBase64: z.string().min(1),
            mimeType: z.string().default("image/jpeg"),
          }),
        )
        .max(6)
        .default([]),
    }),
    response: appendParseResponse,
    async handler(ctx, args): Promise<z.infer<typeof appendParseResponse>> {
      await loadSettings(ctx);
      const text = args.text.trim();
      if (!text && args.images.length === 0) {
        return { ok: false, message: tr("Please paste some text or upload at least one image first.", "请先粘贴文本，或上传至少一张图片。"), summary: "", items: [] };
      }
      const db = ctx.db<typeof schema>();
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = tripRows[0];
      if (!trip) return { ok: false, message: tr("This trip was not found. Please refresh the page and try again.", "未找到本行程，请刷新页面后重试。"), summary: "", items: [] };
      const tripSegs = (await db.select().from(schema.segments).where(eq(schema.segments.tripId, trip.id)))
        .filter((s) => s.status !== "cancelled")
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const segListText = tripSegs
        .map((s) => `- [${s.type}${s.isPlan ? tr("·planned", "·规划") : ""}] ${s.startAt.slice(0, 16)} ${s.title}${s.bookingRef ? tr(` (ref ${s.bookingRef})`, `（预订号 ${s.bookingRef}）`) : ""}${s.subtitle ? ` · ${s.subtitle}` : ""}`)
        .join("\n");

      const prompt = [
        tr(`You are helping the user add to an existing trip: they add a piece of text or a few images, only what is affected is changed, and everything else stays as it is. The trip is "${trip.title}", ${trip.startDate} to ${trip.endDate}.`, `你正在帮用户为一趟已有的旅行做「增量追加」：用户追加一段文字或几张图片，只调整受影响的部分，其他内容一律不动。旅行是「${trip.title}」，日期 ${trip.startDate} 至 ${trip.endDate}。`),
        tr(`Items already in this trip (use them to tell whether the new material is a new booking, a change to an existing one, or a note):\\n${segListText || "(none yet)"}`, `本行程已有行程段（用于判断新材料是新预订、已有预订的变更、还是备注）：
${segListText || "（暂无）"}`),
        "",
        tr("Task: read the text and / or images the user added (confirmations, screenshots of change notices, boarding passes, screenshots of sights / menus / maps, or quick notes are all possible) and sort the material into two groups, strictly from facts stated in it, never inferring or making anything up:", "任务：读取用户追加的文字和/或图片（确认单、变更通知截图、登机牌、景点/菜单/地图截图、随手记的说明都可能），把材料分成两类，严格只依据材料里明确写出的事实，绝不推测或补编："),
        tr("[bookings] real bookings or changes to bookings:", "【bookings】真实的预订或预订变更："),
        tr("- A new confirmation (flight / hotel / train / restaurant / activity) → one booking, with the fields extracted as they are: name, dates, start / end times (local, YYYY-MM-DDTHH:MM), place / address, booking number, carrier / merchant, price as written, details such as seat / train number / room type, cancellation terms or things to note.", "- 新的预订确认（机票/酒店/火车/餐厅/活动）→ 一条 booking，字段照实提取：名称、日期、开始/结束时间（当地时间 YYYY-MM-DDTHH:MM）、地点/地址、预订号、承运方/商家、价格原文、座位/车次/房型等细节、取消政策或注意事项。"),
        tr("- A change notice for an existing booking (new time, new seat, new flight number, an airline's schedule change, etc.) → also one booking, with the new values after the change and as much as possible of what identifies the original: the booking number first, then the same route title / flight number; keep the original item's title wording as far as possible.", "- 已有预订的变更通知（改时间、改座位、改航班号、航司变更通知等）→ 也是一条 booking，提取变更后的新值，并尽量带上能认出原预订的标识：预订号最优先，其次是与原段相同的路线标题/航班号；标题请尽量沿用原段的标题写法。"),
        tr("- type: flight; hotel (hotels and home stays); train; bus; ferry (ferries and cruises); car (car rental); restaurant (table reservation); activity (activities, tickets, shows, tours); manual (other transport). dateLabel is a short English label such as \"Sat, Mar 13\"; startLabel / endLabel are short phrases with time and place. city / fromCity / toCity are the English city names (departure and arrival cities for transport); leave an empty string when the material does not say.", "- type：flight 航班；hotel 酒店或民宿；train 火车；bus 巴士；ferry 轮渡或邮轮；car 租车；restaurant 餐厅订位；activity 活动、门票、演出、导览；manual 其他交通。dateLabel 用中文简洁写法；startLabel/endLabel 写含时间与地点的短句。city / fromCity / toCity 填地点所在城市（交通填出发与到达城市），材料没写就留空字符串。"),
        tr("- certainty: booking when the information is complete and clearly one booking or one change; unclear when the material is incomplete (only a name or a photo of a place, no date / time / booking number, so it cannot be told whether it is a booking).", "- certainty：信息完整、能明确是一笔预订或一次变更时填 booking；材料残缺（只有名称或一张地点照片、看不出日期/时间/预订号，无法判断是不是预订）时填 unclear。"),
        tr("- When the material is a voucher with a QR code / barcode (boarding pass, e-ticket, admission ticket) set hasQrCode to true and extract the text printed around it (passenger, station codes, date, times, train / flight number, car and seat, class) into the matching booking; do not guess the content of the code.", "- 材料是带二维码/条码的凭证（登机牌、电子票、门票）时 hasQrCode 设为 true，并把二维码周围印着的文字（乘客、站名代码、日期、时间、车次/航班号、车厢座位、舱位）都提取进对应 booking；二维码内容本身不要猜。"),
        tr("[notes] information or remarks that are not bookings:", "【notes】不是预订的信息或备注："),
        tr("- An explanation, a screenshot of a sight / menu / map / luggage rule, a meeting arrangement, things to note, etc. → one note; text is the content itself (copy the user's words as they are; for an image, retell its key information in English without making up anything that is not in it).", "- 一段说明文字、一张景点/菜单/地图/行李截图、集合方式、注意事项等 → 一条 note，text 写材料的内容本身（用户原文照录；图片则转述图中关键信息，不要编造图中没有的内容）。"),
        tr("- date: when the material clearly refers to one day, that day as YYYY-MM-DD, otherwise null. segmentTitleHint: when the material is clearly about one existing item, copy that item's title; otherwise an empty string.", "- date：材料明确指向某一天时填那天的 YYYY-MM-DD，否则 null。segmentTitleHint：材料明确与某一个已有行程段相关时，照抄那个段的标题；否则空字符串。"),
        tr("- summary is one English sentence on what was recognized this time.", "- summary 用一句中文概括这次追加识别到了什么。"),
        "",
        text ? tr(`[TEXT ADDED BY THE USER]\\n${text}`, `【用户追加的文字】
${text}`) : tr("[TEXT ADDED BY THE USER] (none; the user only uploaded images, please read them)", "【用户追加的文字】（无，用户只上传了图片，请读图）"),
        args.images.length ? tr(`[IMAGES] ${args.images.length} attached. Read each one; several images may be consecutive screenshots of the same material, so do not split it into duplicates.`, `【图片】共 ${args.images.length} 张，见附件，请逐张读取；多张图可能是同一份材料的连续截图，不要重复拆分。`) : "",
      ].filter(Boolean).join("\n");

      let normalizedImages: NormalizedInferenceImage[] = [];
      try {
        normalizedImages = await normalizeInferenceImages(ctx, args.images);
        const result = await ctx.inference.complete(prompt, {
          schema: appendParseResultShape,
          images: normalizedImages.map((img) => ({
            dataBase64: img.dataBase64,
            mimeType: img.mimeType,
          })),
        });
        const items: AppendItem[] = [];
        let idx = 0;
        const nextKey = () => `a${(idx += 1)}`;
        for (const raw of result.bookings) {
          const parsed = normalizeParsedSegment(raw);
          const match = findAppendUpdateMatch(tripSegs, parsed);
          // Matched: diff only what the material states (unstated fields come
          // from the matched segment, not from placeholders).
          const seg = match ? overlayParsedOnMatch(match, raw) : parsed;
          if (match) {
            const changes = appendChanges(match, seg);
            if (changes.length === 0) {
              items.push({
                key: nextKey(),
                action: "duplicate",
                reason: tr(`Same as the existing item “${match.title}”, nothing changed`, `与已有行程段「${match.title}」信息一致，无变化`),
                segment: seg,
                matchedSegmentId: match.id,
                matchedTitle: match.title,
                changes: [],
                noteText: "",
                noteDate: null,
                noteSegmentId: null,
                noteSegmentTitle: null,
              });
            } else {
              items.push({
                key: nextKey(),
                action: "update",
                reason: tr(`Same booking, details changed: only the changed fields of “${match.title}” will be updated`, `同一预订，信息有变更：将只更新「${match.title}」的变化字段`),
                segment: seg,
                matchedSegmentId: match.id,
                matchedTitle: match.title,
                changes,
                noteText: "",
                noteDate: null,
                noteSegmentId: null,
                noteSegmentTitle: null,
              });
            }
          } else if (raw.certainty === "unclear") {
            items.push({
              key: nextKey(),
              action: "uncertain",
              reason: tr("The information is incomplete and matches no existing item. Please choose what to do with it.", "识别信息不完整，且未匹配到已有行程段，请确认如何处理"),
              segment: seg,
              matchedSegmentId: null,
              matchedTitle: null,
              changes: [],
              noteText: "",
              noteDate: null,
              noteSegmentId: null,
              noteSegmentTitle: null,
            });
          } else {
            items.push({
              key: nextKey(),
              action: "add",
              reason: tr("A new confirmation, will be added as a new item", "新的预订确认，将新增为行程段"),
              segment: seg,
              matchedSegmentId: null,
              matchedTitle: null,
              changes: [],
              noteText: "",
              noteDate: null,
              noteSegmentId: null,
              noteSegmentTitle: null,
            });
          }
        }
        for (const n of result.notes) {
          const noteText = n.text.trim();
          if (!noteText) continue;
          const hint = (n.segmentTitleHint ?? "").trim();
          const hintNorm = hint ? normalizeSegmentTitle(hint) : "";
          const segByHint = hint
            ? tripSegs.find((s) => {
                const sn = normalizeSegmentTitle(s.title);
                return sn !== "" && hintNorm !== "" && (sn === hintNorm || sn.includes(hintNorm) || hintNorm.includes(sn));
              })
            : undefined;
          const date = n.date && /^\d{4}-\d{2}-\d{2}$/.test(n.date) ? n.date : null;
          items.push({
            key: nextKey(),
            action: "note",
            reason: segByHint
              ? tr(`A note, will be added to “${segByHint.title}”`, `备注信息，将追加到行程段「${segByHint.title}」`)
              : date
                ? tr(`A note, will be added to the trip notes for ${date}`, `备注信息，将追加到 ${date} 的行程备注`)
                : tr("A note, will be added to this trip's notes", "备注信息，将追加到本行程备注"),
            segment: null,
            matchedSegmentId: null,
            matchedTitle: null,
            changes: [],
            noteText,
            noteDate: date,
            noteSegmentId: segByHint ? segByHint.id : null,
            noteSegmentTitle: segByHint ? segByHint.title : null,
          });
        }
        // Deterministic fallback: pasted text the model returned nothing
        // for is the user's own note — never lose it, never guess it into
        // a booking. The user still confirms before anything is written.
        if (items.length === 0 && text) {
          items.push({
            key: nextKey(),
            action: "note",
            reason: tr("No booking recognized, will be added to this trip as a note", "未识别到预订信息，将作为备注追加到本行程"),
            segment: null,
            matchedSegmentId: null,
            matchedTitle: null,
            changes: [],
            noteText: text,
            noteDate: null,
            noteSegmentId: null,
            noteSegmentTitle: null,
          });
        }
        if (items.length === 0) {
          return {
            ok: false,
            message: result.summary?.trim() ? tr(`Nothing to add was recognized: ${result.summary.trim()}`, `未识别到可追加的内容：${result.summary.trim()}`) : tr("Nothing to add was recognized. Please try with fuller text or a clearer image.", "未识别到可追加的内容，请提供更完整的文本或更清晰的图片后重试。"),
            summary: result.summary ?? "",
            items: [],
          };
        }
        const counts = {
          add: items.filter((i) => i.action === "add").length,
          update: items.filter((i) => i.action === "update").length,
          note: items.filter((i) => i.action === "note").length,
          uncertain: items.filter((i) => i.action === "uncertain" || i.action === "duplicate").length,
        };
        return {
          ok: true,
          message: tr(`Done: ${counts.add} new · ${counts.update} updated · ${counts.note} note${plural(counts.note)}${counts.uncertain ? ` · ${counts.uncertain} to decide` : ""}. Please check before saving.`, `识别完成：新增 ${counts.add} · 更新 ${counts.update} · 备注 ${counts.note}${counts.uncertain ? ` · 待确认 ${counts.uncertain}` : ""}，请核对后确认追加。`),
          summary: result.summary ?? "",
          items,
        };
      } catch (e) {
        return { ok: false, message: tr(`Could not read it: ${inferenceErrorMessage(e, normalizedImages)}`, `识别失败：${inferenceErrorMessage(e, normalizedImages)}`), summary: "", items: [] };
      }
    },
  }),

  // Incremental append, step 2 — write exactly what the preview showed.
  // Adds go through the existing classify/apply pipeline (gap/plan fills
  // included); updates patch only changed fields on the matched segment
  // (full prior snapshot recorded for undo; userNote, sortOrder, checklist
  // and guide rows are never touched); notes land in trip_notes with the
  // uploaded originals stored as viewable attachments.
  confirmAppend: defineAction({
    description: "Applies the added content as confirmed by the user: adds or updates items and appends notes.",
    request: z.object({
      tripId: z.number(),
      summary: z.string().default(""),
      items: z
        .array(
          z.object({
            resolution: z.enum(["add", "update", "note", "ignore"]),
            segment: importParsedSegmentShape.nullable().default(null),
            matchedSegmentId: z.number().nullable().default(null),
            noteText: z.string().default(""),
            noteDate: z.string().nullable().default(null),
            noteSegmentId: z.number().nullable().default(null),
          }),
        )
        .min(1)
        .max(20),
      voucherImages: z.array(voucherInputShape).max(6).default([]),
    }),
    response: z.object({
      ok: z.boolean(),
      added: z.number(),
      filled: z.number(),
      updated: z.number(),
      notes: z.number(),
      skipped: z.number(),
      batchId: z.number().nullable(),
      message: z.string(),
      priceNotes: z.array(z.string()),
    }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = tripRows[0];
      if (!trip) {
        return { ok: false, added: 0, filled: 0, updated: 0, notes: 0, skipped: args.items.length, batchId: null, message: tr("This trip was not found. Nothing was saved.", "未找到本行程，未写入任何内容。"), priceNotes: [] };
      }
      // Validate before writing anything: an add without a real date would
      // push the trip's endDate to something like "T12:00".
      for (const [i, item] of args.items.entries()) {
        if ((item.resolution === "add" || item.resolution === "update") && item.segment) {
          const s = normalizeParsedSegment(item.segment);
          if (!hasValidDatePart(s.startAt)) {
            return {
              ok: false,
              added: 0,
              filled: 0,
              updated: 0,
              notes: 0,
              skipped: args.items.length,
              batchId: null,
              message: tr(`Entry ${i + 1}, “${s.title}”, has no valid start date. Please complete it before saving. Nothing was saved.`, `第 ${i + 1} 条「${s.title}」缺少有效的开始日期，请补全后再确认追加。未写入任何内容。`),
              priceNotes: [],
            };
          }
        }
      }
      const payload = emptyBatchPayload();
      if (!payload.touchedTripIds.includes(trip.id)) payload.touchedTripIds.push(trip.id);
      const priceNotes: string[] = [];
      const touchedSegmentIds: number[] = [];
      let updated = 0;
      let notesCount = 0;
      let skipped = 0;

      // Store the uploaded originals once per note that needs them.
      const storeNoteAttachments = async (): Promise<NoteAttachmentStored[]> => {
        const out: NoteAttachmentStored[] = [];
        for (const img of args.voucherImages) {
          const contentType = img.mimeType || "image/jpeg";
          let bytes: Uint8Array;
          try {
            bytes = decodeBase64(img.dataBase64);
          } catch {
            continue;
          }
          if (bytes.length < 16) continue;
          const key = `notes/trip-${trip.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${voucherExt(contentType)}`;
          try {
            await ctx.blobs.put(key, bytes, { contentType });
          } catch {
            continue;
          }
          out.push({ blobKey: key, contentType, label: img.label || tr("Added image", "追加图片") });
          payload.noteBlobKeys.push(key);
        }
        return out;
      };
      let noteAttachments: NoteAttachmentStored[] | null = null;

      const addItems: ScanItem[] = [];
      const currentSegs = await db.select().from(schema.segments).where(eq(schema.segments.tripId, trip.id));

      for (const item of args.items) {
        if (item.resolution === "ignore") {
          skipped += 1;
          continue;
        }
        if (item.resolution === "note") {
          const seg = item.segment ? normalizeParsedSegment(item.segment) : null;
          const text = item.noteText.trim() || (seg ? `${seg.title}${seg.detailText ? ` · ${seg.detailText}` : ""}` : "");
          if (!text) {
            skipped += 1;
            continue;
          }
          if (noteAttachments == null) noteAttachments = await storeNoteAttachments();
          const segId = item.noteSegmentId != null && currentSegs.some((s) => s.id === item.noteSegmentId) ? item.noteSegmentId : null;
          const inserted = await db
            .insert(schema.tripNotes)
            .values({
              tripId: trip.id,
              segmentId: segId,
              date: item.noteDate && /^\d{4}-\d{2}-\d{2}$/.test(item.noteDate) ? item.noteDate : null,
              text,
              attachmentsJson: JSON.stringify(noteAttachments),
            })
            .returning({ id: schema.tripNotes.id });
          const row = inserted[0];
          if (row) {
            payload.addedNoteIds.push(row.id);
            notesCount += 1;
          }
          continue;
        }
        if (!item.segment) {
          skipped += 1;
          continue;
        }
        const seg = normalizeParsedSegment(item.segment);
        if (item.resolution === "update") {
          const target = item.matchedSegmentId != null
            ? currentSegs.find((s) => s.id === item.matchedSegmentId && s.type !== "gap" && !s.isPlan)
            : findAppendUpdateMatch(currentSegs, seg);
          if (!target) {
            addItems.push(parsedToScanItem(seg));
            continue;
          }
          const changes = appendChanges(target, overlayParsedOnMatch(target, item.segment));
          if (changes.length === 0) {
            skipped += 1;
            continue;
          }
          if (!payload.updatedSnapshots.some((u) => u.id === target.id)) {
            payload.updatedSnapshots.push({
              id: target.id,
              subtitle: target.subtitle,
              endAt: target.endAt,
              dateLabel: target.dateLabel,
              startLabel: target.startLabel,
              endLabel: target.endLabel,
              address: target.address,
              priceText: target.priceText,
              detailText: target.detailText,
              alertText: target.alertText,
              provider: target.provider,
              title: target.title,
              startAt: target.startAt,
              bookingRef: target.bookingRef,
            });
          }
          const patch: Record<string, string | null> = {};
          for (const ch of changes) patch[ch.field] = ch.newValue;
          await db.update(schema.segments).set(patch as Partial<typeof schema.segments.$inferInsert>).where(eq(schema.segments.id, target.id));
          // The number the card had before stays noted as its other number.
          const before = target.bookingRef?.trim() ?? "";
          if (before !== "" && typeof patch.bookingRef === "string" && !sameReference(before, patch.bookingRef)) await recordLedger(ctx, [otherNumberOf(target, before)]);
          const priceChange = changes.find((c) => c.field === "priceText");
          if (priceChange) priceNotes.push(tr(`“${target.title}” price updated: ${priceChange.oldValue} → ${priceChange.newValue}, included in the total`, `「${target.title}」价格更新：${priceChange.oldValue} → ${priceChange.newValue}，已计入合计`));
          updated += 1;
          touchedSegmentIds.push(target.id);
          continue;
        }
        // resolution === "add": re-check the update identity server-side so
        // a booking the preview mis-slotted can never duplicate a segment.
        const dupeMatch = findAppendUpdateMatch(currentSegs, seg);
        if (dupeMatch && appendChanges(dupeMatch, seg).length === 0) {
          skipped += 1;
          continue;
        }
        addItems.push(parsedToScanItem(seg));
      }

      if (addItems.length > 0) {
        const trips = await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate));
        const allSegs = await db.select().from(schema.segments);
        const classified = classifyScanItems(addItems, trips, allSegs, null, { forcedTripId: trip.id, createNew: false });
        const applied = emptyBatchPayload();
        try {
          await applyClassifiedItems(
            ctx,
            classified,
            {
              source: "manual",
              providerFallback: tr("Imported by hand", "手动导入"),
              checkoffGaps: true,
              newTripSummary: args.summary || tr("Added with extra trip information", "通过补充行程信息追加"),
            },
            applied,
          );
          await noteLookAlikes(ctx, classified);
        } catch (e) {
          // Updates / notes above plus the adds written so far stay undoable.
          mergeBatchPayload(payload, applied);
          payload.counts.updated = updated;
          payload.counts.notes = notesCount;
          let partialBatchId: number | null = null;
          if (batchPayloadHasWrites(payload)) {
            partialBatchId = await recordBatch(ctx, "append", tr(`Partly added (an error occurred): ${payload.counts.added + payload.counts.filled} new · ${updated} updated · ${notesCount} note${plural(notesCount)}`, `部分追加（中途出错）：新增 ${payload.counts.added + payload.counts.filled} · 更新 ${updated} · 备注 ${notesCount}`), payload);
          }
          ctx.invalidateQueries();
          const reason = e instanceof Error ? e.message : String(e);
          return {
            ok: false,
            added: payload.counts.added + payload.counts.filled,
            filled: payload.counts.filled,
            updated,
            notes: notesCount,
            skipped,
            batchId: partialBatchId,
            message: tr(`An error occurred while adding (${reason}). ${partialBatchId != null ? "What was saved can be undone on the home page under “Last import”." : "Nothing was saved."}`, `追加中途出错（${reason}）。${partialBatchId != null ? "已写入的部分可在首页「最近一次导入结果」中撤销。" : "未写入任何内容。"}`),
            priceNotes,
          };
        }
        mergeBatchPayload(payload, applied);
        touchedSegmentIds.push(...applied.addedSegmentIds);
        skipped += applied.counts.skipped;
        // mergeBatchPayload already folded applied.counts.skipped into
        // payload.counts — keep only the local share for the batch record.
        payload.counts.skipped -= applied.counts.skipped;
        // Price accounting note: new segments count into the confirmed total
        // by exactly the same rule as every other segment (priceText rows).
        const addedSegs = await db.select().from(schema.segments);
        for (const id of applied.addedSegmentIds) {
          const s = addedSegs.find((x) => x.id === id);
          if (s?.priceText) priceNotes.push(tr(`New “${s.title}”, price ${s.priceText}, included in the total`, `新增「${s.title}」价格 ${s.priceText}，已计入合计`));
        }
      }
      payload.counts.updated = updated;
      payload.counts.notes = notesCount;
      payload.counts.skipped += skipped;

      // Uploaded originals ride along as vouchers on the segments they
      // produced (boarding passes stay scannable). Note attachments were
      // already stored separately above and are never double-counted here.
      if (args.voucherImages.length > 0 && touchedSegmentIds.length > 0) {
        const beforeIds = new Set((await db.select().from(schema.segmentVouchers)).map((v) => v.id));
        for (const segId of [...new Set(touchedSegmentIds)]) {
          for (const v of args.voucherImages) await storeVoucher(ctx, segId, v, "upload");
        }
        const after = await db.select().from(schema.segmentVouchers);
        for (const v of after) {
          if (!beforeIds.has(v.id) && !payload.addedVoucherIds.includes(v.id)) payload.addedVoucherIds.push(v.id);
        }
      }

      const addedTotal = payload.counts.added + payload.counts.filled;
      let batchId: number | null = null;
      if (payload.addedSegmentIds.length > 0 || payload.updatedSnapshots.length > 0 || payload.addedNoteIds.length > 0 || payload.gapSnapshots.length > 0) {
        const summaryText = tr(`Added: ${addedTotal} new item${plural(addedTotal)} · ${updated} updated · ${notesCount} note${plural(notesCount)}`, `追加完成：新增 ${addedTotal} 段 · 更新 ${updated} 段 · 追加备注 ${notesCount} 条`);
        batchId = await recordBatch(ctx, "append", args.summary ? tr(`${summaryText} (${args.summary})`, `${summaryText}（${args.summary}）`) : summaryText, payload);
      }
      const message = tr(`Added: ${addedTotal} new item${plural(addedTotal)} · ${updated} updated · ${notesCount} note${plural(notesCount)}${skipped ? ` · ${skipped} ignored` : ""} · guide, checklist and other items unchanged`, `追加完成：新增 ${addedTotal} 段 · 更新 ${updated} 段 · 追加备注 ${notesCount} 条${skipped ? ` · 忽略 ${skipped} 条` : ""} · 攻略、清单与其余行程段未变更`);
      ctx.invalidateQueries();
      return {
        ok: true,
        added: addedTotal,
        filled: payload.counts.filled,
        updated,
        notes: notesCount,
        skipped,
        batchId,
        message,
        priceNotes,
      };
    },
  }),

  addSegmentVoucher: defineAction({
    description: "Adds a voucher image or PDF to an item.",
    request: z.object({
      segmentId: z.number(),
      dataBase64: z.string().min(1),
      mimeType: z.string().default("image/jpeg"),
      label: z.string().default(""),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId));
      if (!rows[0]) return { ok: false };
      const stored = await storeVoucher(ctx, args.segmentId, { dataBase64: args.dataBase64, mimeType: args.mimeType, label: args.label }, "upload");
      ctx.invalidateQueries();
      return { ok: stored };
    },
  }),

  deleteSegmentVoucher: defineAction({
    description: "Deletes a voucher of an item.",
    request: z.object({ voucherId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, args.voucherId));
      const v = rows[0];
      if (v) {
        if (v.blobKey) {
          try {
            await ctx.blobs.delete(v.blobKey);
          } catch {
            // Blob already gone — removing the row is what matters.
          }
        }
        await db.delete(schema.segmentVouchers).where(eq(schema.segmentVouchers.id, v.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---------- travel guide ----------
  getGuide: defineAction({
    description: "Returns a trip's travel guide, questionnaire answers and generation status.",
    request: z.object({ tripId: z.number() }),
    response: guideViewShape,
    async handler(ctx, args): Promise<z.infer<typeof guideViewShape>> {
      await loadSettings(ctx);
      await purgeOrphanedTripData(ctx);
      return buildGuideView(ctx, args.tripId);
    },
  }),

  saveGuidePrefs: defineAction({
    description: "Saves a trip's guide questionnaire (party, transport, pace, interests, food and special requests).",
    request: z.object({ tripId: z.number(), prefs: guidePrefsInput }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const p = args.prefs;
      const values = {
        tripId: args.tripId,
        partySize: p.partySize,
        hasKids: p.hasKids,
        hasElders: p.hasElders,
        transport: p.transport,
        pace: p.pace,
        interestsJson: JSON.stringify(p.interests),
        localFood: p.localFood,
        dietNotes: p.dietNotes.trim(),
        budgetTier: p.budgetTier,
        mustVisit: p.mustVisit.trim(),
        avoidText: p.avoidText.trim(),
        specialRequests: p.specialRequests.trim(),
        updatedAt: new Date(),
      };
      await db
        .insert(schema.guidePrefs)
        .values(values)
        .onConflictDoUpdate({
          target: schema.guidePrefs.tripId,
          set: {
            partySize: values.partySize,
            hasKids: values.hasKids,
            hasElders: values.hasElders,
            transport: values.transport,
            pace: values.pace,
            interestsJson: values.interestsJson,
            localFood: values.localFood,
            dietNotes: values.dietNotes,
            budgetTier: values.budgetTier,
            mustVisit: values.mustVisit,
            avoidText: values.avoidText,
            specialRequests: values.specialRequests,
            updatedAt: values.updatedAt,
          },
        });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  generateGuide: defineAction({
    description: "Starts writing the guide from the questionnaire and the booked skeleton; day-by-day recommendations arrive asynchronously.",
    request: z.object({ tripId: z.number() }),
    response: z.object({ started: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = tripRows[0];
      if (!trip) return { started: false, message: tr("This trip was not found.", "未找到该行程。") };
      // Trips created before prefs seeding existed (or imported from mail)
      // get their prefs derived from the trip record instead of a refusal:
      // “Create guide” must always start real work.
      const prefs = await ensureGuidePrefs(ctx, trip);
      return startGuideGenerationSafe(ctx, trip, prefs);
    },
  }),
  // Agent-facing: store a fully researched guide, replacing any previous one.
  saveGuide: defineAction({
    description: "Saves the complete guide submitted by the generation task (internal callback of that task).",
    // runId: the generation run this submission belongs to (from the agent
    // prompt). A late callback from an older run is ignored instead of
    // replacing the newer run's guide.
    request: z.object({ tripId: z.number(), days: z.array(guideDayInput), runId: z.string().nullable().optional() }),
    response: z.object({ ok: z.boolean(), days: z.number(), stops: z.number() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = tripRows[0];
      if (!trip) return { ok: false, days: 0, stops: 0 };
      const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, trip.id));
      let guide = guideRows[0];
      const currentRun = await readGuideRunStartedAt(ctx, trip.id);
      if (args.runId != null && args.runId !== "" && Number.isFinite(currentRun) && args.runId !== String(currentRun)) {
        return { ok: false, days: 0, stops: 0 };
      }
      // Without a run id (agents started before run ids existed) a guide that
      // is not generating any more is never overwritten by a late submission.
      if ((args.runId == null || args.runId === "") && guide && guide.status !== "generating") {
        return { ok: false, days: 0, stops: 0 };
      }
      if (!guide) {
        const inserted = await db
          .insert(schema.guides)
          .values({ tripId: trip.id, status: "generating", statusNote: "" })
          .returning({ id: schema.guides.id });
        const gid = inserted[0]?.id;
        if (gid == null) return { ok: false, days: 0, stops: 0 };
        guide = { id: gid, tripId: trip.id, status: "generating", statusNote: "", generatedAt: null, createdAt: new Date() };
      }
      // Resolve every stop's image up front: real photo when the agent
      // fetched one; AI illustrations sequentially with a per-save cap —
      // any stop still imageless after this is filled by repairGuideImages
      // (the client runs it automatically), never by a parallel burst.
      // This slow, failure-prone part runs BEFORE the old guide is wiped,
      // so a timeout here leaves the previous guide intact.
      const allStops = args.days.flatMap((d) => d.stops);
      const imageByStop = await resolveGuideImagesForSave(ctx, trip.id, allStops);
      // A regenerated guide retires everything that referred to the old one:
      // earlier adjustments can no longer be undone (their snapshots would
      // restore the old guide over the new one, with photos this wipe
      // deletes), a staged adjustment preview targets deleted days / stops,
      // and a pending swap points at a stop that is about to disappear.
      await db.update(schema.guideAdjustments).set({ undone: true }).where(eq(schema.guideAdjustments.tripId, trip.id));
      await clearGuideAdjustPreview(ctx, trip.id);
      await setMetaValue(ctx, `guide_swap_${trip.id}`, "");
      await wipeGuideContent(ctx, guide.id, trip.id);
      let stopCount = 0;
      let dayOrder = 0;
      for (const day of args.days) {
        dayOrder += 10;
        const insertedDay = await db
          .insert(schema.guideDays)
          .values({
            guideId: guide.id,
            tripId: trip.id,
            date: day.date,
            dateLabel: day.dateLabel,
            cityLabel: day.cityLabel,
            theme: day.theme,
            weatherNote: day.weatherNote,
            sortOrder: dayOrder,
          })
          .returning({ id: schema.guideDays.id });
        const dayId = insertedDay[0]?.id;
        if (dayId == null) continue;
        let stopOrder = 0;
        for (const stop of day.stops) {
          stopOrder += 10;
          await insertGuideStop(ctx, dayId, trip.id, stop, stopOrder, imageByStop.get(stop) ?? null);
          stopCount += 1;
        }
      }
      await db
        .update(schema.guides)
        .set({ status: "ready", statusNote: "", generatedAt: new Date() })
        .where(eq(schema.guides.id, guide.id));
      ctx.invalidateQueries();
      return { ok: true, days: args.days.length, stops: stopCount };
    },
  }),

  markGuideFailed: defineAction({
    description: "Marks a trip's guide as failed (internal callback of the generation task).",
    request: z.object({ tripId: z.number(), message: z.string().default(""), runId: z.string().nullable().optional() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      // Only the run that is actually generating may mark the guide failed:
      // a late failure from an older run never fails a newer, finished guide.
      const rows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, args.tripId));
      const guide = rows[0];
      const currentRun = await readGuideRunStartedAt(ctx, args.tripId);
      if (args.runId != null && args.runId !== "" && Number.isFinite(currentRun) && args.runId !== String(currentRun)) {
        return { ok: false };
      }
      if (guide && guide.status !== "generating") return { ok: false };
      await db
        .insert(schema.guides)
        .values({ tripId: args.tripId, status: "failed", statusNote: args.message.slice(0, 200) })
        .onConflictDoUpdate({ target: schema.guides.tripId, set: { status: "failed", statusNote: args.message.slice(0, 200) } });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  requestGuideSwap: defineAction({
    description: "Starts a task that looks for a similar place to replace one recommendation of the guide.",
    request: z.object({ stopId: z.number() }),
    response: z.object({ started: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const stopRows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.id, args.stopId));
      const stop = stopRows[0];
      if (!stop) return { started: false, message: tr("This recommendation is no longer in the guide. Please refresh the page.", "该推荐已不在攻略中，请刷新页面。") };
      if (stop.isLocked) {
        return { started: false, message: tr("This recommendation is locked as a must-see and cannot be swapped. Unlock it first under “Adjust the guide”.", "该推荐已锁定为必去，无法更换。如需调整，请先在「追加信息调整攻略」中解除锁定。") };
      }
      const dayRows = await db.select().from(schema.guideDays).where(eq(schema.guideDays.id, stop.dayId));
      const day = dayRows[0];
      if (!day) return { started: false, message: tr("The day was not found. Please refresh the page.", "未找到对应日期，请刷新页面。") };
      const dayStops = (await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, stop.tripId)))
        .filter((s) => s.dayId === day.id)
        .sort((a, b) => a.sortOrder - b.sortOrder);
      const excludeNames = dayStops.map((s) => s.name).join(tr(", ", "、"));
      const mainLine = dayStops.filter((s) => !s.isAlt);
      const myIdx = mainLine.findIndex((s) => s.id === stop.id);
      const prevStop = stop.isAlt
        ? mainLine.filter((s) => s.sortOrder < stop.sortOrder).pop()
        : myIdx > 0
          ? mainLine[myIdx - 1]
          : undefined;
      const prefRows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, stop.tripId));
      const prefs = prefRows[0] ? toGuidePrefs(prefRows[0]) : null;
      // One swap per trip at a time: the marker tracks a single stop, so a
      // second concurrent swap would make the first one's completion clear
      // the marker while the second is still running.
      const markerRows = await db.select().from(schema.meta).where(eq(schema.meta.key, `guide_swap_${stop.tripId}`));
      const running = parseSwapMarker(markerRows[0]?.value);
      if (running && running.stopId !== stop.id) {
        const otherExists = (await db.select({ id: schema.guideStops.id }).from(schema.guideStops).where(eq(schema.guideStops.id, running.stopId))).length > 0;
        const fresh = running.startedAt == null || Date.now() - running.startedAt <= GUIDE_SWAP_STALE_MS;
        if (otherExists && fresh) return { started: false, message: tr("Another recommendation is being swapped. Please wait until it is done.", "正在更换另一处推荐，请等它完成后再试。") };
      }
      const swapStartedAt = Date.now();
      await setMetaValue(ctx, `guide_swap_${stop.tripId}`, `${stop.id}|${swapStartedAt}`);
      const slotLabel = { morning: tr("Morning", "上午"), lunch: tr("Lunch", "午餐"), afternoon: tr("Afternoon", "下午"), dinner: tr("Dinner", "晚餐"), evening: tr("Evening", "晚上"), stay: tr("Stay", "住宿") }[stop.slot];
      const spawn = ctx.agent.spawnTask(
        [
          tr(`Task: replace one place in an existing travel guide. Replace this one only and leave everything else as it is. When done submit it through this artifact's saveGuideSwap action (stopId=${stop.id}).`, `任务：给一份已生成的旅行攻略换掉其中一个点，只换这一个，其他任何内容都不要动。完成后通过本 artifact 的 saveGuideSwap action 提交（stopId=${stop.id}）。`),
          tr(`Place to replace: ${day.dateLabel} (${day.date}) ${day.cityLabel} · ${slotLabel} · ${stop.kind === "restaurant" ? "Restaurant" : stop.kind === "event" ? "Local event" : "Sight"}${stop.isAlt ? " (alternative)" : ""} · currently "${stop.name}". ${stop.kind === "event" ? "The replacement must also be a local event whose dates overlap that day and have been verified on an official site / the official tourism site (keep kind 'event' and isFeatured=true, and fill eventStartDate / eventEndDate / eventSourceUrl); if there is no suitable event call markGuideSwapFailed, do not pass off an ordinary sight as an event." : ""}`, `被换掉的点：${day.dateLabel}（${day.date}）${day.cityLabel} · ${slotLabel} · ${stop.kind === "restaurant" ? "餐厅" : stop.kind === "event" ? "当地活动" : "景点"}${stop.isAlt ? "（备选）" : ""} · 现为「${stop.name}」。${stop.kind === "event" ? "替换也必须是日期与当天重叠、且经官网/官方旅游局核实日期的当地活动（kind 保持 'event'、isFeatured=true，并填 eventStartDate / eventEndDate / eventSourceUrl）；找不到合格活动就调用 markGuideSwapFailed，不要拿普通景点冒充活动。" : ""}`),
          tr(`Places already in that day (the new one must not repeat any of them): ${excludeNames}.`, `这一天已有的点（新点不能与其中任何一个重复）：${excludeNames}。`),
          prevStop
            ? tr(`The place before the new one on the route is "${prevStop.name}"${prevStop.lat != null && prevStop.lng != null ? ` (coordinates ${prevStop.lat}, ${prevStop.lng})` : ""}; the new one should fit that route.`, `新点在动线上的上一点是「${prevStop.name}」${prevStop.lat != null && prevStop.lng != null ? `（坐标 ${prevStop.lat}, ${prevStop.lng}）` : ""}，位置要顺这条动线。`)
            : tr("The new place is the first of the day; somewhere near that day's hotel / the city center is fine.", "新点是这一天的第一个点，位置靠近当天酒店/市中心一带即可。"),
          prefs ? tr(`Travel questionnaire: ${guidePrefsPromptLines({ ...prefs }).join("; ")}`, `出行问卷：${guidePrefsPromptLines({ ...prefs }).join("；")}`) : tr("Travel questionnaire: no answers recorded, use a classic choice of the same kind.", "出行问卷：无记录，按同类经典选择替换。"),
          tr("[PLACES MUST BE REAL — THE SAME HARD RULES AS WHEN WRITING THE GUIDE] Search for places of the same kind in that day's city with /opt/hatch/bin/local-search (a restaurant for a restaurant, a sight for a sight, close in style / price band to the one replaced), then get details with /opt/hatch/bin/places details --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0: name, address, coordinates, rating and price level may only be copied from the details record, missing fields stay empty / null; nothing permanently closed; signature dishes only when the data states them. Choose a real IMAGE from the details' gallery / special_photos, download it with curl, confirm its format, convert it to base64 in imageBase64 with imageSource 'real' (if larger than about 900KB first gm convert -resize 1200x); if none can be obtained pass null / 'none' and the server will generate an AI illustration; never pass off another picture as this place.", "【地点真实性 — 与生成攻略时同一套硬性规则】用 /opt/hatch/bin/local-search 在当天城市检索同类地点（餐厅换餐厅、景点换景点，风格/价位档位与被换的点接近），再用 /opt/hatch/bin/places details --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0 取详情：名称、地址、经纬度、评分、价位只能照抄详情记录，缺的字段留空/null；永久关闭的不要；招牌菜只写资料明确列出的。照片从详情 gallery / special_photos 挑一张真实 IMAGE，curl 下载、确认格式后转 base64 放 imageBase64、imageSource 传 'real'（大于约 900KB 先 gm convert -resize 1200x），拿不到就传 null/'none'，服务端会自动生成 AI 示意图补齐，绝不用别的图冒充实拍。"),
          tr("travelFromPrev: compute the straight-line distance between the new place and the one before and estimate the time by the questionnaire's way of getting around (walking 5 km/h; public transport 15 km/h plus waiting; car / taxi 25 km/h plus 5 minutes); for the first place of the day or an alternative restaurant, relate it to the main pick before it; leave an empty string if it cannot be estimated. Write it like \"Walk 650 m · about 8 min\". Parking hints only when the data states them, otherwise \"Parking: check a nearby parking lot on the map before you go\"; never make up public transport line numbers.", "travelFromPrev：用新点与上一点的经纬度算直线距离并按问卷交通方式估时（步行 5km/h；公交 15km/h 计等车；自驾/打车 25km/h 加 5 分钟）；是当天第一个点或备选餐厅时，相对上一个主推点写即可，估算不出留空字符串。自驾停车提示只有资料明确给出时才写具体的，否则写「停车：临行前在地图确认附近停车场」；不要编造公交线路号。"),
          tr("highlight is one English sentence based only on the details. Always leave nameZh as an empty string.", "highlight 写 1 句中文亮点，只基于详情资料。nameZh 只在有广为人知的中文名时填。"),
          tr(`The fields are exactly those of one stop in saveGuide (keep slot ${stop.slot}, kind ${stop.kind} and isAlt ${stop.isAlt}; do not change these three).`, `提交字段与 saveGuide 的单个 stop 完全一致（slot 保持 ${stop.slot}、kind 保持 ${stop.kind}、isAlt 保持 ${stop.isAlt}，这三项不要改）。`),
          tr(`If no suitable replacement can be found: do not make one up, call markGuideSwapFailed (stopId=${stop.id}) and stop.`, `若实在找不到合格的替换：不要编造，调用 markGuideSwapFailed（stopId=${stop.id}）后结束。`),
        ].join("\n"),
        // Per-request key: re-swapping the same stop after a finished or
        // failed swap must start a new run, not be folded into the old one
        // (which would never call back and leave the swap marker set).
        { expectsAction: "saveGuideSwap", dedupeKey: `guide-swap-${stop.id}-${swapStartedAt}` },
      );
      let result: Awaited<typeof spawn>;
      try {
        result = await spawn;
      } catch (e) {
        await setMetaValue(ctx, `guide_swap_${stop.tripId}`, "");
        ctx.invalidateQueries();
        return { started: false, message: tr(`The swap could not start (${e instanceof Error ? e.message : String(e)}). Please try again in a moment.`, `更换推荐未能启动（${e instanceof Error ? e.message : String(e)}），请稍后重试。`) };
      }
      if (!result.ok) {
        await setMetaValue(ctx, `guide_swap_${stop.tripId}`, "");
        await setMetaValue(ctx, "refresh_status", tr(`The swap could not start: ${result.error}`, `更换推荐启动失败：${result.error}`));
        ctx.invalidateQueries();
        return { started: false, message: tr("The swap could not start. Please try again in a moment.", "更换推荐未能启动，请稍后重试。") };
      }
      ctx.invalidateQueries();
      return { started: true, message: tr("Looking for a replacement; it will appear when it is ready.", "正在更换推荐，完成后自动更新。") };
    },
  }),

  // Agent-facing: replace exactly one stop in place (slot/kind/isAlt/order
  // are preserved from the existing row — a swap never reshapes the day).
  saveGuideSwap: defineAction({
    description: "Writes the replacement found by the swap task into the recommendation (internal callback of the swap task).",
    request: z.object({ stopId: z.number(), stop: guideStopInput }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.id, args.stopId));
      const existing = rows[0];
      if (!existing) {
        // The stop was deleted meanwhile (adjustment, undo, regeneration):
        // nothing to replace, but the swap marker must still be cleared.
        await clearSwapMarkersFor(ctx, args.stopId);
        ctx.invalidateQueries();
        return { ok: false };
      }
      if (existing.isLocked) {
        // Locked as must-see after the swap was requested — a lock always wins.
        await clearSwapMarkersFor(ctx, args.stopId);
        ctx.invalidateQueries();
        return { ok: false };
      }
      const input = args.stop;
      const img = await resolveGuideImage(ctx, existing.tripId, input);
      if (existing.imageBlobKey && existing.imageBlobKey !== img?.key) {
        // Keep a photo an adjustment snapshot still references (undo restores
        // the old stop with exactly that key); otherwise free it.
        const held = await blobKeysHeldBySnapshots(ctx, existing.tripId);
        if (!held.has(existing.imageBlobKey)) await deleteBlobsQuietly(ctx, [existing.imageBlobKey]);
      }
      await db
        .update(schema.guideStops)
        .set({
          name: input.name.trim(),
          nameZh: input.nameZh.trim(),
          highlight: input.highlight.trim(),
          stayLabel: input.stayLabel.trim(),
          travelFromPrev: input.travelFromPrev.trim(),
          rating: input.rating,
          ratingCount: input.ratingCount,
          priceText: input.priceText,
          signature: input.signature.trim(),
          needsReservation: input.needsReservation,
          address: input.address,
          locality: input.locality.trim(),
          lat: input.lat,
          lng: input.lng,
          placeId: input.placeId,
          // The old photo depicts the old place — never keep it on a swap.
          imageBlobKey: img?.key ?? null,
          imageContentType: img?.contentType ?? null,
          imageSource: img?.source ?? "none",
          isFeatured: input.isFeatured,
          eventStartDate: input.eventStartDate,
          eventEndDate: input.eventEndDate,
          eventSourceUrl: input.eventSourceUrl,
        })
        .where(eq(schema.guideStops.id, existing.id));
      await clearSwapMarkersFor(ctx, existing.id);
      // The place moved: the next stop's leg now starts from the new place.
      if (!existing.isAlt) {
        const swapPrefRows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, existing.tripId));
        await refreshLegOf(ctx, existing.dayId, await nextMainStopId(ctx, existing.dayId, existing.id), swapPrefRows[0]?.transport ?? "transit");
      }
      // A swap changes the day's composition too — re-sync the day theme
      // and any now-contradictory highlights (same rule as adjustments).
      const swapGuideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, existing.tripId));
      if (swapGuideRows[0]) await syncGuideDayCopy(ctx, swapGuideRows[0].id, [existing.dayId]);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  markGuideSwapFailed: defineAction({
    description: "Marks the swap of a recommendation as failed (internal callback of the swap task).",
    request: z.object({ stopId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      // Cleared by stop id, so it works even when the stop no longer exists.
      await clearSwapMarkersFor(ctx, args.stopId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---------- “Adjust the guide” (incremental guide adjustment) ----------
  // Step 1 — understand the appended text / screenshots as concrete edit
  // operations against the CURRENT guide and stage a preview. Deterministic
  // ops (delete / move / lock / unlock) are preview-ready immediately; ops
  // needing a new place (add / replace) spawn the research agent, which
  // verifies the place through the Places pipeline and submits it via
  // resolveGuideAdjustment — the same honesty rules as generation and swap.
  // Ambiguous references become "uncertain" ops with candidates; nothing is
  // ever written by this step.
  parseGuideAdjustment: defineAction({
    description: "Interprets a one-sentence change to the guide or a screenshot of a place and builds a day-by-day preview; nothing is written.",
    privileged: [privileged.normalizeInferenceImage],
    request: z.object({
      tripId: z.number(),
      text: z.string().max(5000).default(""),
      images: z
        .array(z.object({ dataBase64: z.string().min(1), mimeType: z.string().default("image/jpeg") }))
        .max(3)
        .default([]),
    }),
    response: z.object({ ok: z.boolean(), message: z.string(), status: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const text = args.text.trim();
      if (!text && args.images.length === 0) {
        return { ok: false, message: tr("Please describe the change or upload a screenshot of a place first.", "请先输入调整说明，或上传一张地点截图。"), status: "none" };
      }
      const db = ctx.db<typeof schema>();
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = tripRows[0];
      if (!trip) return { ok: false, message: tr("This trip was not found. Please refresh the page and try again.", "未找到本行程，请刷新页面后重试。"), status: "none" };
      const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, trip.id));
      const guide = guideRows[0];
      if (!guide) return { ok: false, message: tr("This trip has no guide yet. Please create one before adjusting it.", "本行程尚无攻略，请先生成攻略后再追加调整。"), status: "none" };
      const dayRows = (await db.select().from(schema.guideDays).where(eq(schema.guideDays.guideId, guide.id))).sort(
        (a, b) => a.sortOrder - b.sortOrder,
      );
      if (guide.status === "generating") {
        // Same staleness rule as the guide view: a dead run (no callback for
        // 20+ minutes) over stored days is shown as ready, so it is ready here
        // too — heal the row instead of refusing forever.
        if (dayRows.length > 0 && guideRunIsStale(guide, await readGuideRunStartedAt(ctx, trip.id))) {
          await db.update(schema.guides).set({ status: "ready", generatedAt: guide.generatedAt ?? new Date() }).where(eq(schema.guides.id, guide.id));
        } else {
          return { ok: false, message: tr("The guide is being written. Please wait until it is ready before adjusting it.", "攻略正在生成中，请等待生成完成后再追加调整。"), status: "generating" };
        }
      }
      if (dayRows.length === 0) return { ok: false, message: tr("This trip's guide is still empty. Please create it first.", "本行程尚无攻略内容，请先生成攻略。"), status: "none" };
      const stopRows = (await db.select().from(schema.guideStops).where(eq(schema.guideStops.tripId, trip.id))).sort(
        (a, b) => a.sortOrder - b.sortOrder,
      );
      const dayById = new Map(dayRows.map((d) => [d.id, d]));
      const dayByDate = new Map(dayRows.map((d) => [d.date, d]));
      const listing = dayRows
        .map((d, di) => {
          const stops = stopRows
            .filter((s) => s.dayId === d.id)
            .map(
              (s) =>
                `  - [${GUIDE_SLOT_LABEL[s.slot] ?? s.slot}·${GUIDE_KIND_LABEL[s.kind] ?? s.kind}${s.isAlt ? tr("·alternative", "·备选") : ""}${s.isLocked ? tr("·locked must-see", "·已锁定必去") : ""}] ${s.name}${s.rating != null ? tr(` (rating ${s.rating})`, `（评分 ${s.rating}）`) : ""}`,
            )
            .join("\n");
          return tr(`Day ${di + 1} ${d.date} (${d.dateLabel}) · ${d.cityLabel}:\\n${stops || "  (no recommendations that day)"}`, `第${di + 1}天 ${d.date}（${d.dateLabel}）· ${d.cityLabel}：
${stops || "  （当天暂无推荐）"}`);
        })
        .join("\n");

      const prompt = [
        tr(`The user wants to adjust the existing travel guide of a trip. Trip "${trip.title}", ${trip.startDate} to ${trip.endDate}.`, `用户要对一趟旅行的已生成游玩攻略做增量调整。旅行「${trip.title}」，日期 ${trip.startDate} 至 ${trip.endDate}。`),
        tr("The guide as it is now (by day; names must be copied exactly):", "现有攻略（按天列出，名称必须照抄）："),
        listing,
        "",
        tr("Task: turn the text and / or images the user added into concrete edits (operations) on the existing guide, strictly following what the user clearly means, without adding ideas of your own:", "任务：把用户追加的文字和/或图片理解为对现有攻略的具体编辑操作（operations），只依据用户明确表达的意思，绝不自行发挥："),
        tr("- add: add a place. If the user names a place put the name in newPlaceName; if they only give a type / requirement (e.g. \"add a museum for the afternoon\", \"find a well-rated local restaurant\") put it in requirement and leave newPlaceName empty. targetDayDate is the date of the target day (\"the second day\" = the date of day 2 in the list; \"11/25\" = the matching date in the list), targetSlot the time of day (afternoon, dinner, lunch, morning, evening), newKind the kind (sight, restaurant, event).", "- add：新增一个点。用户点名了地点就把名称填 newPlaceName；只说了类型/要求（如「加一个适合下午的博物馆」「找一家评分高的本地餐厅」）就把要求填 requirement、newPlaceName 留空。targetDayDate 填目标那天的日期（「第二天」= 清单第 2 天的日期；「11/25」按清单里对应日期），targetSlot 填时段（下午=afternoon、晚餐=dinner、午餐=lunch、上午=morning、晚上=evening），newKind 填类型（景点 sight、餐厅 restaurant、活动 event）。"),
        tr("- delete: remove a place; copy targetStopName from the list; when the day / time of day is known also fill targetDayDate / targetSlot.", "- delete：删除某个点，targetStopName 照抄清单名称；能定位到那天/时段时同时填 targetDayDate / targetSlot。"),
        tr("- replace: swap a place for another. targetStopName is the place being replaced (copied); if the new place is named fill newPlaceName, if only a requirement is given (e.g. \"swap it for a well-rated local restaurant\") fill requirement. If the user says \"make it X on that day at that time\" and X is not in the guide, this replaces the place now in that slot (use add when there is none).", "- replace：把某个点换成别的。targetStopName 是被换的点（照抄）；新地点点名了填 newPlaceName，只说了要求（如「换成评分高的本地餐厅」）填 requirement。若用户说「某天某时段就定这家 X」且 X 不在攻略里，这是对那天那个时段现有点的 replace（没有现有点时改用 add）。"),
        tr("- move: move a place to another day or time of day. Copy targetStopName; toDayDate / toSlot are the target (leave toDayDate empty when only the time of day changes).", "- move：把某个点挪到另一天或另一个时段。targetStopName 照抄，toDayDate / toSlot 填目标（只挪时段不挪天时 toDayDate 留空）。"),
        tr("- lock: lock a place as a must-see (later changes leave it alone). unlock: remove the lock.", "- lock：把某个点锁定为必去（后续调整不动它）。unlock：解除某个点的锁定。"),
        tr("- Images: when a screenshot shows a place / restaurant / event treat it as add, with the place's name in newPlaceName and the key information in the image (rating, type, address) in requirement; when image and text conflict follow the text.", "- 图片：截图里是一个地点/餐厅/活动时，按 add 处理，newPlaceName 填图中地点名称，requirement 填图中关键信息（如评分、类型、地址要点）；图片与文字冲突时以文字为准。"),
        tr("- When it is unclear what is meant (e.g. only \"find a better one\" without saying which, on what day or at what time) output the closest operation type as it is, leave targetStopName empty, set confidence to low and say in uncertainReason what is missing.", "- 指代不清时（如只说「换一家好点的」却没说换哪一个、也没给哪天哪个时段），照实输出最接近的操作类型，targetStopName 留空，confidence 填 low，uncertainReason 写清缺什么信息。"),
        tr("- When the user is only commenting and does not want a change return an empty operations array and say in the summary that no clear change was recognized.", "- 用户只是随口评论、没有编辑意图时 operations 返回空数组，summary 说明未识别到明确调整。"),
        tr("- summary is one English sentence on the change the user wants. Write uncertainReason in English too.", "- summary 用一句中文概括用户想做的调整。"),
        "",
        text ? tr(`[TEXT ADDED BY THE USER]\\n${text}`, `【用户追加的文字】
${text}`) : tr("[TEXT ADDED BY THE USER] (none; the user only uploaded images, please read them)", "【用户追加的文字】（无，用户只上传了图片，请读图）"),
        args.images.length ? tr(`[IMAGES] ${args.images.length} attached. Read the place / event information in each.`, `【图片】共 ${args.images.length} 张，见附件，请逐张读取其中的地点/活动信息。`) : "",
      ]
        .filter(Boolean)
        .join("\n");

      let parsed: z.infer<typeof guideAdjustParseResultShape>;
      let normalizedImages: NormalizedInferenceImage[] = [];
      try {
        normalizedImages = await normalizeInferenceImages(ctx, args.images);
        parsed = await ctx.inference.complete(prompt, {
          schema: guideAdjustParseResultShape,
          images: normalizedImages.map((img) => ({
            dataBase64: img.dataBase64,
            mimeType: img.mimeType,
          })),
        });
      } catch (e) {
        return { ok: false, message: tr(`Could not read it: ${inferenceErrorMessage(e, normalizedImages)}`, `识别失败：${inferenceErrorMessage(e, normalizedImages)}`), status: "failed" };
      }
      if (parsed.operations.length === 0) {
        return {
          ok: false,
          message: parsed.summary?.trim()
            ? tr(`No clear change to the guide recognized: ${parsed.summary.trim()}`, `未识别到明确的攻略调整：${parsed.summary.trim()}`)
            : tr("No clear change to the guide recognized. Please say which place to add, remove, replace, move or lock.", "未识别到明确的攻略调整，请说明要新增、删除、替换、移动或锁定哪个点。"),
          status: "none",
        };
      }

      const normName = (s: string) => normalizeSegmentTitle(s);
      const findStopByName = (name: string): GuideStopRow[] => {
        const n = normName(name);
        if (!n) return [];
        return stopRows.filter((s) => {
          const sn = normName(s.name);
          const sz = normName(s.nameZh);
          return sn === n || sz === n || (n.length >= 3 && (sn.includes(n) || n.includes(sn)));
        });
      };
      const stopLabel = (s: GuideStopRow): string => {
        const d = dayById.get(s.dayId);
        return `${d?.dateLabel ?? ""} ${GUIDE_SLOT_LABEL[s.slot] ?? s.slot} · ${s.name}`;
      };

      const ops: GuideAdjustStoredOp[] = [];
      let opIdx = 0;
      for (const raw of parsed.operations.slice(0, 6)) {
        opIdx += 1;
        const key = `op${opIdx}`;
        const type = raw.type;
        const targetDay = raw.targetDayDate ? dayByDate.get(raw.targetDayDate) : undefined;
        const toDay = raw.toDayDate ? dayByDate.get(raw.toDayDate) : undefined;
        const op: GuideAdjustStoredOp = {
          key,
          type,
          status: "ready",
          dayId: targetDay?.id ?? null,
          dayDate: targetDay?.date ?? raw.targetDayDate ?? null,
          dayLabel: targetDay?.dateLabel ?? "",
          toDayId: toDay?.id ?? null,
          toDayDate: toDay?.date ?? raw.toDayDate ?? null,
          toDayLabel: toDay?.dateLabel ?? "",
          slot: raw.targetSlot ?? "",
          toSlot: raw.toSlot ?? null,
          targetStopId: null,
          targetName: raw.targetStopName ?? "",
          resolutionPending: false,
          requirement: (raw.requirement ?? "").trim(),
          proposedName: (raw.newPlaceName ?? "").trim(),
          proposedStop: null,
          message: "",
          uncertainKind: "",
          uncertainReason: "",
          candidates: [],
          lockedConflict: false,
        };

        if (type === "add") {
          op.slot = raw.targetSlot ?? "afternoon";
          if (!op.proposedName && !op.requirement) {
            op.requirement = tr("A similar place along that day's route", "按当天动线推荐同类地点");
          }
          op.resolutionPending = true;
          if (!targetDay) {
            op.status = "uncertain";
            op.uncertainKind = "day";
            op.uncertainReason = tr("No day was given. Please choose one.", "未说明要加到哪一天，请选择目标日期");
            op.candidates = dayRows.map((d) => ({ id: d.id, label: `${d.dateLabel} · ${d.cityLabel}` }));
            op.message = tr(`Add a place: ${op.proposedName || op.requirement} (day to be chosen)`, `新增推荐点：${op.proposedName || op.requirement}（待选择日期）`);
          } else {
            op.message = tr(`Add: ${targetDay.dateLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} · ${op.proposedName || op.requirement}`, `新增：${targetDay.dateLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} · ${op.proposedName || op.requirement}`);
          }
          ops.push(op);
          continue;
        }

        // Ops targeting an existing stop: resolve by exact name, then by
        // day+slot (unique main stop), else mark uncertain with candidates.
        let target: GuideStopRow | undefined;
        const byName = raw.targetStopName ? findStopByName(raw.targetStopName) : [];
        if (byName.length === 1) {
          target = byName[0];
        } else if (byName.length > 1) {
          op.status = "uncertain";
          op.uncertainKind = "target";
          op.uncertainReason = tr(`“${raw.targetStopName}” appears ${byName.length} times in the guide. Please choose which one you mean.`, `「${raw.targetStopName}」在攻略中出现 ${byName.length} 次，请确认指的是哪一个`);
          op.candidates = byName.map((s) => ({ id: s.id, label: stopLabel(s) }));
        } else if (targetDay && raw.targetSlot) {
          const inSlot = stopRows.filter(
            (s) => s.dayId === targetDay.id && s.slot === raw.targetSlot && !s.isAlt && s.kind !== "hotel",
          );
          if (inSlot.length === 1) target = inSlot[0];
          else if (inSlot.length > 1) {
            op.status = "uncertain";
            op.uncertainKind = "target";
            op.uncertainReason = tr(`${targetDay.dateLabel} ${GUIDE_SLOT_LABEL[raw.targetSlot] ?? raw.targetSlot} has ${inSlot.length} places. Please choose which one you mean.`, `${targetDay.dateLabel} ${GUIDE_SLOT_LABEL[raw.targetSlot] ?? raw.targetSlot}有 ${inSlot.length} 个点，请确认指的是哪一个`);
            op.candidates = inSlot.map((s) => ({ id: s.id, label: stopLabel(s) }));
          }
        }
        if (!target && op.status !== "uncertain") {
          op.status = "uncertain";
          op.uncertainKind = "target";
          op.uncertainReason =
            raw.uncertainReason?.trim() ||
            (raw.targetStopName
              ? tr(`“${raw.targetStopName}” was not found in the guide. Please choose which one you mean.`, `未能在攻略中定位「${raw.targetStopName}」，请确认指的是哪一个`)
              : tr("It is not clear which place you mean. Please choose one.", "未说明指的是哪一个点，请选择"));
          const pool = targetDay
            ? stopRows.filter((s) => s.dayId === targetDay.id && s.kind !== "hotel")
            : stopRows.filter((s) => s.kind !== "hotel");
          op.candidates = pool.slice(0, 12).map((s) => ({ id: s.id, label: stopLabel(s) }));
        }
        if (target) {
          const srcDay = dayById.get(target.dayId);
          op.targetStopId = target.id;
          op.targetName = target.name;
          op.dayId = target.dayId;
          op.dayDate = srcDay?.date ?? null;
          op.dayLabel = srcDay?.dateLabel ?? "";
          op.slot = target.slot;
          if (type === "move") {
            op.toDayId = op.toDayId ?? target.dayId;
            const destDay = op.toDayId != null ? dayById.get(op.toDayId) : undefined;
            op.toDayDate = destDay?.date ?? op.toDayDate;
            op.toDayLabel = destDay?.dateLabel ?? "";
            op.toSlot = raw.toSlot ?? null;
            if (raw.toDayDate && !toDay) {
              op.status = "uncertain";
              op.uncertainKind = "day";
              op.uncertainReason = tr("The target day is not part of this guide. Please choose a day to move it to.", "目标日期不在本攻略范围内，请选择移动到哪一天");
              op.candidates = dayRows.map((d) => ({ id: d.id, label: `${d.dateLabel} · ${d.cityLabel}` }));
            } else if (!raw.toDayDate && !raw.toSlot) {
              // The stop is known; what is missing is WHERE it goes — the
              // candidates are days, so this is a day choice (a "target"
              // choice would make apply read the chosen day id as a stop id).
              op.status = "uncertain";
              op.uncertainKind = "day";
              op.uncertainReason = tr("No target day or time was given. Please choose a day to move it to.", "未说明要移动到哪一天或哪个时段，请选择移动到哪一天");
              op.candidates = dayRows.map((d) => ({ id: d.id, label: `${d.dateLabel} · ${d.cityLabel}` }));
            }
          }
          // A locked stop is never silently edited: the op surfaces as a
          // conflict the user must explicitly confirm (or skip).
          if ((type === "delete" || type === "replace" || type === "move") && target.isLocked && op.status === "ready") {
            op.status = "uncertain";
            op.uncertainKind = "locked";
            op.lockedConflict = true;
            op.uncertainReason = tr(`“${target.name}” is locked as a must-see. If you confirm, it will be unlocked and changed.`, `「${target.name}」已锁定为必去，确认后将解除锁定并执行调整`);
          }
        }
        if (op.status === "ready" || (op.status === "uncertain" && op.uncertainKind === "locked")) {
          if (type === "delete") op.message = tr(`Remove: ${op.dayLabel} · ${op.targetName}`, `删除：${op.dayLabel} · ${op.targetName}`);
          else if (type === "lock") op.message = tr(`Lock as a must-see: ${op.dayLabel} · ${op.targetName}`, `锁定为必去：${op.dayLabel} · ${op.targetName}`);
          else if (type === "unlock") op.message = tr(`Unlock: ${op.dayLabel} · ${op.targetName}`, `解除锁定：${op.dayLabel} · ${op.targetName}`);
          else if (type === "move")
            op.message = tr(`Move: “${op.targetName}” ${op.dayLabel} → ${op.toDayLabel || op.dayLabel}${op.toSlot ? ` ${GUIDE_SLOT_LABEL[op.toSlot] ?? op.toSlot}` : ""}`, `移动：「${op.targetName}」${op.dayLabel} → ${op.toDayLabel || op.dayLabel}${op.toSlot ? ` ${GUIDE_SLOT_LABEL[op.toSlot] ?? op.toSlot}` : ""}`);
          else if (type === "replace") {
            op.message = tr(`Replace: ${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} “${op.targetName}” → ${op.proposedName || op.requirement || "a similar place"}`, `替换：${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot}「${op.targetName}」→ ${op.proposedName || op.requirement || "同类推荐"}`);
            op.resolutionPending = true;
          }
        } else if (!op.message) {
          const labelByType: Record<GuideAdjustOpType, string> = {
            add: tr("Add", "新增"),
            delete: tr("Remove", "删除"),
            replace: tr("Replace", "替换"),
            move: tr("Move", "移动"),
            lock: tr("Lock as a must-see", "锁定为必去"),
            unlock: tr("Unlock", "解除锁定"),
          };
          op.message = tr(`${labelByType[type]}: ${op.targetName || op.proposedName || op.requirement || "to be confirmed"}`, `${labelByType[type]}：${op.targetName || op.proposedName || op.requirement || "待确认"}`);
        }
        // A replace whose target is ambiguous still gets its NEW place
        // verified now (the requirement / named place does not depend on
        // which stop it will land on); the user picks the target in the
        // preview before anything is applied.
        if (type === "replace" && op.status === "uncertain" && op.uncertainKind === "target") {
          op.resolutionPending = true;
        }
        if (raw.confidence === "low" && op.status === "ready" && type !== "replace") {
          op.status = "uncertain";
          op.uncertainKind = op.uncertainKind || "target";
          if (!op.uncertainReason) op.uncertainReason = raw.uncertainReason?.trim() || tr("Not sure this was understood correctly. Please check before confirming.", "识别置信度不足，请核对后确认");
          // The target IS known — offer it as the single candidate so the
          // user can confirm it (an empty list could only ever be skipped).
          if (target && op.candidates.length === 0) op.candidates = [{ id: target.id, label: stopLabel(target) }];
        }
        ops.push(op);
      }

      const needsResolution = ops.some((o) => o.resolutionPending);
      const previewId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const preview: GuideAdjustStoredPreview = {
        previewId,
        tripId: trip.id,
        status: needsResolution ? "resolving" : "ready",
        summary: parsed.summary?.trim() ?? "",
        createdAt: new Date().toISOString(),
        userText: text,
        ops,
      };
      await writeGuideAdjustPreview(ctx, preview);

      if (needsResolution) {
        const prefRows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, trip.id));
        const prefs = prefRows[0] ? toGuidePrefs(prefRows[0]) : null;
        const resolvingOps = ops.filter((o) => o.resolutionPending);
        const opLines = resolvingOps.map((o) => {
          const day = o.dayId != null ? dayById.get(o.dayId) : undefined;
          const dayStops = stopRows.filter((s) => s.dayId === o.dayId);
          const exclude = dayStops.map((s) => s.name).join(tr(", ", "、"));
          let prevLine = tr("Route context: the new place is the first of the day, or can simply be close to the hotel / city center.", "动线上下文：新点是当天第一个点或紧邻酒店/市中心即可。");
          if (o.type === "replace" && o.targetStopId != null) {
            const mainLine = dayStops.filter((s) => !s.isAlt && s.kind !== "hotel");
            const myIdx = mainLine.findIndex((s) => s.id === o.targetStopId);
            const prev = myIdx > 0 ? mainLine[myIdx - 1] : undefined;
            if (prev) prevLine = tr(`Route context: the place before the new one is "${prev.name}"${prev.lat != null && prev.lng != null ? ` (coordinates ${prev.lat}, ${prev.lng})` : ""}; the new one should fit that route.`, `动线上下文：新点的上一点是「${prev.name}」${prev.lat != null && prev.lng != null ? `（坐标 ${prev.lat}, ${prev.lng}）` : ""}，位置要顺这条动线。`);
          } else if (o.type === "add") {
            const rank = GUIDE_SLOT_RANK[o.slot] ?? 3;
            const before = dayStops.filter((s) => !s.isAlt && (GUIDE_SLOT_RANK[s.slot] ?? 9) <= rank);
            const prev = before[before.length - 1];
            if (prev) prevLine = tr(`Route context: the new place comes after "${prev.name}"${prev.lat != null && prev.lng != null ? ` (coordinates ${prev.lat}, ${prev.lng})` : ""} and should fit that route.`, `动线上下文：新点排在「${prev.name}」之后${prev.lat != null && prev.lng != null ? `（坐标 ${prev.lat}, ${prev.lng}）` : ""}，位置要顺这条动线。`);
          }
          const targetKind = dayStops.find((s) => s.id === o.targetStopId)?.kind ?? "";
          const want =
            o.type === "replace"
              ? tr(`Replace "${o.targetName}" in the ${GUIDE_SLOT_LABEL[o.slot] ?? o.slot} slot; the new place should be: ${o.proposedName ? `named by the user: "${o.proposedName}"` : o.requirement || "the same kind and price band"}; keep the kind ${targetKind || "the same as the place being replaced"} and the slot ${o.slot}.`, `把${GUIDE_SLOT_LABEL[o.slot] ?? o.slot}的「${o.targetName}」换掉，新点要求：${o.proposedName ? `用户点名「${o.proposedName}」` : o.requirement || "同类同档"}；类型保持 ${targetKind || "与被换点相同"}，时段保持 ${o.slot}。`)
              : tr(`Add a place: ${o.proposedName ? `named by the user: "${o.proposedName}"` : `requirement: ${o.requirement}`}; slot ${o.slot} (${GUIDE_SLOT_LABEL[o.slot] ?? o.slot}); choose the kind from the requirement (museum / sight = sight, restaurant = restaurant, event = event).`, `新增一个点：${o.proposedName ? `用户点名「${o.proposedName}」` : `要求：${o.requirement}`};时段 ${o.slot}（${GUIDE_SLOT_LABEL[o.slot] ?? o.slot}），类型按要求判断（博物馆/景点=sight、餐厅=restaurant、活动=event）。`);
          return [
            tr(`Operation ${o.key} (${o.type}): ${day ? `${day.dateLabel} (${day.date}) · ${day.cityLabel}` : ""}. ${want}`, `操作 ${o.key}（${o.type}）：${day ? `${day.dateLabel}（${day.date}）· ${day.cityLabel}` : ""}。${want}`),
            tr(`Places already in that day (the new one must not repeat any of them): ${exclude || "none"}.`, `当天已有的点（新点不能与任何一个重复）：${exclude || "无"}。`),
            prevLine,
          ].join("\n");
        });
        const result = await ctx.agent.spawnTask(
          [
            tr(`Task: verify the real place data of ${resolvingOps.length} new / replacement places for an existing travel guide, then submit them in one call to this artifact's resolveGuideAdjustment action (tripId=${trip.id}, previewId="${previewId}"). Verify these places only; do not change anything else in the guide and do not call saveGuide / saveGuideSwap.`, `任务：为一份已生成的旅行攻略核实 ${resolvingOps.length} 个新增/替换点位的真实地点资料，完成后通过本 artifact 的 resolveGuideAdjustment action 一次性提交（tripId=${trip.id}，previewId="${previewId}"）。只核实这些点，不要改动攻略里的任何其他内容，不要调用 saveGuide / saveGuideSwap。`),
            ...opLines,
            prefs ? tr(`Travel questionnaire: ${guidePrefsPromptLines(prefs).join("; ")}`, `出行问卷：${guidePrefsPromptLines(prefs).join("；")}`) : tr("Travel questionnaire: no answers recorded, choose places by its defaults (moderate pace, mid-range budget).", "出行问卷：无记录，按问卷缺省（适中节奏、中档预算）选点。"),
            tr("[PLACES MUST BE REAL — THE SAME HARD RULES AS WHEN WRITING THE GUIDE] Every place must first be verified against place data: search with /opt/hatch/bin/local-search (verify places named by the user by name with --search-type known_place; when only a requirement is given search by type + requirement, e.g. a well-rated local restaurant, a museum for the afternoon), then get details with /opt/hatch/bin/places details <place_id> --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0. Name, street address, coordinates, rating and price level may only be copied from the details record; fields the record does not have stay empty / null; nothing permanently closed; signature dishes only when the data states them. For an event verify that its dates overlap that day and fill eventStartDate / eventEndDate / eventSourceUrl; if that cannot be verified do not submit it as an event.", "【地点真实性 — 与生成攻略同一套硬性规则】每个点必须先经地点资料核实：用 /opt/hatch/bin/local-search 检索（用户点名的用 --search-type known_place 按名称核实；只有要求的按类型+要求检索，如评分高的本地餐厅、适合下午的博物馆），再用 /opt/hatch/bin/places details <place_id> --product-source IG --product-source FB --num-gallery-media 3 --num-quotes 0 取详情。名称、街道地址、经纬度、评分、价位只能照抄详情记录；记录没有的字段留空/null；永久关闭的不要；招牌菜只写资料明确列出的。活动（event）必须核实日期与当天重叠并填 eventStartDate / eventEndDate / eventSourceUrl，核实不了就不要按活动提交。"),
            tr("Photos: prefer real photos — choose a real photo of the place with media_type IMAGE from the details' gallery / special_photos, download it with curl and confirm its format (>900KB: first gm convert -resize 1200x), convert it to base64 in imageBase64 with imageSource 'real'; if none can be obtained pass null / 'none' and the server will generate an AI illustration; never pass off a picture of another place as this one.", "照片：优先真实照片 — 从详情 gallery / special_photos 挑一张 media_type 为 IMAGE 的该地点真实照片，curl 下载并确认格式（>900KB 先 gm convert -resize 1200x），转 base64 放 imageBase64、imageSource 传 'real'；拿不到就传 null/'none'，服务端会自动生成 AI 示意图补齐，绝不用别的地点的图冒充实拍。"),
            tr("travelFromPrev: compute the straight-line distance between the new place and the one before and estimate the time by the questionnaire's way of getting around (walking 5 km/h; public transport 15 km/h plus waiting; car / taxi 25 km/h plus 5 minutes), written like \"Walk 650 m · about 8 min\"; leave an empty string if it cannot be estimated. highlight is one English sentence based only on the details; always leave nameZh as an empty string; stayLabel is the suggested time there, e.g. \"about 1.5 hours\".", "travelFromPrev：用新点与上一点经纬度算直线距离并按问卷交通方式估时（步行 5km/h；公交 15km/h 计等车；自驾/打车 25km/h 加 5 分钟）；估算不出留空字符串。highlight 写 1 句中文亮点，只基于详情资料；nameZh 只在有广为人知的中文名时填；stayLabel 写建议停留时长。"),
            tr("Submitting: resolveGuideAdjustment's resolutions cover every operation key: when verified fill stop (exactly the fields of one stop in saveGuide: slot / kind as the operation asks, isAlt=false); when no suitable place can be found pass stop null for that entry and give the reason in note, in English (the operation is then shown as not found in the preview, and the user decides whether to skip it).", "提交：resolveGuideAdjustment 的 resolutions 覆盖每个操作 key：核实成功填 stop（字段与 saveGuide 的单个 stop 完全一致：slot/kind 按操作要求，isAlt=false）；确实找不到合格地点时该项 stop 传 null 并在 note 写明原因（该操作会在预览里标为未找到，由用户决定跳过）。"),
          ].join("\n"),
          { expectsAction: "resolveGuideAdjustment", dedupeKey: `guide-adjust-${trip.id}-${previewId}`, allowParallel: true },
        );
        if (!result.ok) {
          preview.status = "failed";
          preview.summary = tr(`Checking the new places could not start: ${result.error}`, `新地点核实未能启动：${result.error}`).slice(0, 200);
          await writeGuideAdjustPreview(ctx, preview);
          ctx.invalidateQueries();
          return { ok: true, message: tr("The preview is ready, but checking the new places could not start. You can discard it and try again.", "调整预览已生成，但新地点核实未能启动，可放弃后重试。"), status: "failed" };
        }
        ctx.invalidateQueries();
        return { ok: true, message: tr("The preview is ready. The new places and pictures are being checked; you can confirm once that is done.", "已生成调整预览，正在核实新地点资料与图片，完成后即可确认。"), status: "resolving" };
      }
      ctx.invalidateQueries();
      return { ok: true, message: tr("The preview is ready. Please check it before applying.", "已生成调整预览，请核对后确认应用。"), status: "ready" };
    },
  }),

  // Agent-facing: submit verified place data for the resolving ops of a
  // staged guide-adjustment preview. Never writes guide rows itself.
  resolveGuideAdjustment: defineAction({
    description: "Fills the new places found by the adjustment task into the preview (internal callback of the adjustment task).",
    request: z.object({
      tripId: z.number(),
      previewId: z.string(),
      resolutions: z.array(
        z.object({ opKey: z.string(), stop: guideStopInput.nullable().default(null), note: z.string().default("") }),
      ),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const preview = await readGuideAdjustPreview(ctx, args.tripId);
      if (!preview || preview.previewId !== args.previewId) return { ok: false };
      for (const r of args.resolutions) {
        const op = preview.ops.find((o) => o.key === r.opKey);
        // Only ops actually waiting for a verified place can be resolved.
        if (!op || !op.resolutionPending) continue;
        op.resolutionPending = false;
        if (r.stop && r.stop.name.trim()) {
          const name = r.stop.name.trim();
          // The slot is the one the user asked for (add) or the replaced
          // stop's (replace) — never whatever slot the agent happened to use.
          const slot = (op.slot || r.stop.slot) as GuideStopInput["slot"];
          op.proposedStop = { ...r.stop, slot, isAlt: false };
          op.proposedName = name;
          // Finding the new place answers none of the user's open choices:
          // which day (add without a date), which stop (ambiguous replace
          // target), or confirming that a must-see stop gets unlocked. Those ops
          // stay uncertain with their candidates; only plain ops become ready.
          if (op.status !== "uncertain") op.status = "ready";
          if (op.type === "replace") {
            op.message =
              op.status === "uncertain" && op.uncertainKind === "target"
                ? tr(`Replace with “${name}” (choose the place to replace)`, `替换为「${name}」（请选择要替换的点）`)
                : tr(`Replace: ${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} “${op.targetName}” → “${name}”`, `替换：${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot}「${op.targetName}」→「${name}」`);
          } else {
            op.message =
              op.status === "uncertain" && op.uncertainKind === "day"
                ? tr(`Add a place: ${name} (day to be chosen)`, `新增推荐点：${name}（待选择日期）`)
                : tr(`Add: ${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} · ${name}`, `新增：${op.dayLabel} ${GUIDE_SLOT_LABEL[op.slot] ?? op.slot} · ${name}`);
          }
        } else {
          op.proposedStop = null;
          op.status = "uncertain";
          op.uncertainKind = "unresolved";
          op.uncertainReason = r.note.trim() || tr("No suitable place found. You can skip this one or describe it differently.", "未找到符合条件的地点，可跳过此项或重新说明需求");
        }
      }
      preview.status = preview.ops.some((o) => o.resolutionPending) ? "resolving" : "ready";
      await writeGuideAdjustPreview(ctx, preview);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  discardGuideAdjustment: defineAction({
    description: "Discards the current adjustment preview without changing the guide.",
    request: z.object({ tripId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      await clearGuideAdjustPreview(ctx, args.tripId);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // Step 2 — apply exactly the previewed ops, surgically. A full snapshot
  // of the guide is stored first (guide_adjustments) so the whole batch
  // can be rolled back; stops outside the ops keep their rows, ids, copy,
  // images and order — only the affected days are renumbered, keeping
  // their relative order.
  applyGuideAdjustment: defineAction({
    description: "Applies the confirmed adjustments; only the named recommendations change, and the batch can be undone.",
    request: z.object({
      tripId: z.number(),
      previewId: z.string(),
      decisions: z
        .array(
          z.object({
            key: z.string(),
            action: z.enum(["apply", "skip"]),
            chosenId: z.number().nullable().default(null),
          }),
        )
        .max(12)
        .default([]),
    }),
    response: z.object({
      ok: z.boolean(),
      message: z.string(),
      summary: z.string(),
      adjustmentId: z.number().nullable(),
    }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const preview = await readGuideAdjustPreview(ctx, args.tripId);
      if (!preview || preview.previewId !== args.previewId) {
        return { ok: false, message: tr("This preview is no longer valid. Please describe the change again.", "调整预览已失效，请重新解析。"), summary: "", adjustmentId: null };
      }
      if (preview.status !== "ready") {
        return { ok: false, message: tr("The new places are still being checked. Please wait until the preview is ready.", "新地点仍在核实中，请等待预览就绪后再确认。"), summary: "", adjustmentId: null };
      }
      const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, args.tripId));
      const guide = guideRows[0];
      if (!guide) return { ok: false, message: tr("This trip has no guide. Nothing was changed.", "未找到本行程的攻略，未做任何变更。"), summary: "", adjustmentId: null };
      const prefRows = await db.select().from(schema.guidePrefs).where(eq(schema.guidePrefs.tripId, args.tripId));
      const transport = prefRows[0]?.transport ?? "transit";
      const decisionOf = (key: string) => args.decisions.find((d) => d.key === key);

      const snapshot = await snapshotGuide(ctx, guide.id, args.tripId);
      // Claim the preview and record the adjustment (with its pre-change
      // snapshot) BEFORE changing anything: a second confirm (double tap,
      // a retry after a timeout) finds no preview to apply twice, and a run
      // that fails midway is still fully undoable.
      await clearGuideAdjustPreview(ctx, args.tripId);
      const insertedAdj = await db
        .insert(schema.guideAdjustments)
        .values({
          tripId: args.tripId,
          guideId: guide.id,
          summary: tr("Adjusting the guide…", "攻略调整中…"),
          opsJson: JSON.stringify(preview.ops.map((o) => ({ key: o.key, type: o.type, message: o.message }))),
          snapshotJson: JSON.stringify(snapshot),
        })
        .returning({ id: schema.guideAdjustments.id });
      const adjustmentId = insertedAdj[0]?.id ?? null;
      const guideDayIds = new Set(
        (await db.select({ id: schema.guideDays.id }).from(schema.guideDays).where(eq(schema.guideDays.guideId, guide.id))).map((d) => d.id),
      );
      const lockedSkipped: string[] = [];
      const counts = { added: 0, deleted: 0, replaced: 0, moved: 0, locked: 0, unlocked: 0, skipped: 0 };
      // Days whose stop composition changes: their theme and any
      // time-of-day wording in stop highlights are re-synced afterwards
      // (see syncGuideDayCopy) — an adjustment must never leave prose
      // describing stops or slots that no longer exist on that day.
      const affectedDayIds = new Set<number>();
      const appliedLines: string[] = [];
      const aiBudget = { left: 2 };
      const resolveImage = async (input: GuideStopInput): Promise<ResolvedGuideImage> => {
        const real = await storeGuideImage(ctx, args.tripId, input);
        if (real) return { ...real, source: "real" };
        if (aiBudget.left > 0) {
          aiBudget.left -= 1;
          const ai = await generateGuideIllustration(ctx, input.name, input.kind, input.locality);
          return ai ? { ...ai, source: "ai" } : null;
        }
        return null;
      };
      // Only stops / days of THIS trip's current guide are ever touched — an
      // id from a stale preview or a mis-typed choice never reaches another
      // trip's guide or a deleted day.
      const loadStop = async (id: number): Promise<GuideStopRow | undefined> => {
        const rows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.id, id));
        const s = rows[0];
        return s && s.tripId === args.tripId && guideDayIds.has(s.dayId) ? s : undefined;
      };
      const loadDayStops = async (dayId: number): Promise<GuideStopRow[]> => {
        const rows = await db.select().from(schema.guideStops).where(eq(schema.guideStops.dayId, dayId));
        return rows.sort((a, b) => a.sortOrder - b.sortOrder);
      };

      try {
      for (const op of preview.ops) {
        const decision = decisionOf(op.key);
        const wantApply = decision ? decision.action === "apply" : op.status === "ready";
        if (!wantApply) {
          counts.skipped += 1;
          continue;
        }
        if (op.status === "uncertain" && op.uncertainKind === "unresolved") {
          counts.skipped += 1;
          continue;
        }
        // Resolve user choices for ambiguous ops — only a choice that is one
        // of the op's own candidates counts.
        let targetStopId = op.targetStopId;
        let destDayId = op.type === "add" ? op.dayId : op.toDayId ?? op.dayId;
        const chosen = decision?.chosenId != null && op.candidates.some((c) => c.id === decision.chosenId) ? decision.chosenId : null;
        if (op.status === "uncertain" && chosen != null) {
          if (op.uncertainKind === "target") targetStopId = chosen;
          if (op.uncertainKind === "day") destDayId = chosen;
        }
        if (destDayId != null && !guideDayIds.has(destDayId)) {
          counts.skipped += 1;
          continue;
        }
        if (op.type === "add") {
          if (destDayId == null || !op.proposedStop) {
            counts.skipped += 1;
            continue;
          }
          const input = op.proposedStop;
          const img = await resolveImage(input);
          const inserted = await db
            .insert(schema.guideStops)
            .values({
              dayId: destDayId,
              tripId: args.tripId,
              slot: input.slot,
              kind: input.kind,
              isAlt: false,
              name: input.name.trim(),
              nameZh: input.nameZh.trim(),
              highlight: input.highlight.trim(),
              stayLabel: input.stayLabel.trim(),
              travelFromPrev: input.travelFromPrev.trim(),
              rating: input.rating,
              ratingCount: input.ratingCount,
              priceText: input.priceText,
              signature: input.signature.trim(),
              needsReservation: input.needsReservation,
              address: input.address,
              locality: input.locality.trim(),
              lat: input.lat,
              lng: input.lng,
              placeId: input.placeId,
              imageBlobKey: img?.key ?? null,
              imageContentType: img?.contentType ?? null,
              imageSource: img?.source ?? "none",
              isFeatured: input.isFeatured,
              isLocked: false,
              eventStartDate: input.eventStartDate,
              eventEndDate: input.eventEndDate,
              eventSourceUrl: input.eventSourceUrl,
              sortOrder: 9999,
            })
            .returning({ id: schema.guideStops.id });
          const newId = inserted[0]?.id;
          if (newId == null) {
            counts.skipped += 1;
            continue;
          }
          const dayStops = await loadDayStops(destDayId);
          const rank = GUIDE_SLOT_RANK[input.slot] ?? 3;
          const existingOrdered = orderGuideStops(dayStops.filter((s) => s.id !== newId));
          const insertAt = insertionIndex(existingOrdered, rank);
          const finalIds = existingOrdered.map((s) => s.id);
          finalIds.splice(insertAt, 0, newId);
          await renumberGuideDay(ctx, destDayId, finalIds);
          // Fill the leg text from the previous main stop when the agent
          // did not provide one.
          if (!input.travelFromPrev.trim()) await refreshLegOf(ctx, destDayId, newId, transport);
          // The stop that now follows the new one starts its leg here.
          await refreshLegOf(ctx, destDayId, await nextMainStopId(ctx, destDayId, newId), transport);
          counts.added += 1;
          affectedDayIds.add(destDayId);
          appliedLines.push(tr(`Added “${input.name.trim()}”`, `新增「${input.name.trim()}」`));
          continue;
        }

        if (targetStopId == null) {
          counts.skipped += 1;
          continue;
        }
        const target = await loadStop(targetStopId);
        if (!target) {
          counts.skipped += 1;
          continue;
        }
        // A must-see (locked) stop is only ever deleted / replaced / moved through
        // an explicitly confirmed lock conflict — never because it was picked
        // from a candidate list or matched loosely.
        if ((op.type === "delete" || op.type === "replace" || op.type === "move") && target.isLocked && !op.lockedConflict) {
          counts.skipped += 1;
          lockedSkipped.push(target.name);
          continue;
        }
        // Taken before the change: whose leg must be recomputed afterwards.
        const nextBefore = target.isAlt ? null : await nextMainStopId(ctx, target.dayId, target.id);
        if (op.type === "delete") {
          // The row goes; its image blob stays — the snapshot references
          // it and undo must be able to restore the stop exactly.
          await db.delete(schema.guideStops).where(eq(schema.guideStops.id, target.id));
          await refreshLegOf(ctx, target.dayId, nextBefore, transport);
          counts.deleted += 1;
          affectedDayIds.add(target.dayId);
          appliedLines.push(tr(`Removed “${target.name}”`, `删除「${target.name}」`));
        } else if (op.type === "lock") {
          await db.update(schema.guideStops).set({ isLocked: true }).where(eq(schema.guideStops.id, target.id));
          counts.locked += 1;
          appliedLines.push(tr(`Locked “${target.name}” as a must-see`, `锁定「${target.name}」为必去`));
        } else if (op.type === "unlock") {
          await db.update(schema.guideStops).set({ isLocked: false }).where(eq(schema.guideStops.id, target.id));
          counts.unlocked += 1;
          appliedLines.push(tr(`Unlocked “${target.name}”`, `解除「${target.name}」的锁定`));
        } else if (op.type === "replace") {
          if (!op.proposedStop) {
            counts.skipped += 1;
            continue;
          }
          const input = op.proposedStop;
          const img = await resolveImage(input);
          await db
            .update(schema.guideStops)
            .set({
              name: input.name.trim(),
              nameZh: input.nameZh.trim(),
              highlight: input.highlight.trim(),
              stayLabel: input.stayLabel.trim(),
              travelFromPrev: input.travelFromPrev.trim(),
              rating: input.rating,
              ratingCount: input.ratingCount,
              priceText: input.priceText,
              signature: input.signature.trim(),
              needsReservation: input.needsReservation,
              address: input.address,
              locality: input.locality.trim(),
              lat: input.lat,
              lng: input.lng,
              placeId: input.placeId,
              imageBlobKey: img?.key ?? null,
              imageContentType: img?.contentType ?? null,
              imageSource: img?.source ?? "none",
              isFeatured: input.isFeatured,
              // A confirmed replace of a locked stop clears the lock; an
              // ordinary replace keeps the row's identity and lock state.
              isLocked: op.lockedConflict ? false : target.isLocked,
              eventStartDate: input.eventStartDate,
              eventEndDate: input.eventEndDate,
              eventSourceUrl: input.eventSourceUrl,
            })
            .where(eq(schema.guideStops.id, target.id));
          if (!target.isAlt) {
            if (!input.travelFromPrev.trim()) await refreshLegOf(ctx, target.dayId, target.id, transport);
            await refreshLegOf(ctx, target.dayId, nextBefore, transport);
          }
          counts.replaced += 1;
          affectedDayIds.add(target.dayId);
          appliedLines.push(tr(`Replaced “${target.name}” → “${input.name.trim()}”`, `替换「${target.name}」→「${input.name.trim()}」`));
        } else if (op.type === "move") {
          const destDay = destDayId ?? target.dayId;
          const newSlot = (op.toSlot ?? target.slot) as GuideStopRow["slot"];
          const sameDay = destDay === target.dayId;
          await db
            .update(schema.guideStops)
            .set({ dayId: destDay, slot: newSlot, isLocked: op.lockedConflict ? false : target.isLocked })
            .where(eq(schema.guideStops.id, target.id));
          const destStops = orderGuideStops(await loadDayStops(destDay));
          const destWithout = destStops.filter((s) => s.id !== target.id);
          const rank = GUIDE_SLOT_RANK[newSlot] ?? 3;
          const insertAt = insertionIndex(destWithout, rank);
          const destIds = destWithout.map((s) => s.id);
          destIds.splice(insertAt, 0, target.id);
          await renumberGuideDay(ctx, destDay, destIds);
          if (!sameDay) {
            const srcStops = orderGuideStops(await loadDayStops(target.dayId));
            await renumberGuideDay(ctx, target.dayId, srcStops.map((s) => s.id));
          }
          // Recompute the moved stop's leg from its new predecessor.
          const pos = destIds.indexOf(target.id);
          const prevId = pos > 0 ? destIds[pos - 1] : undefined;
          const prev = prevId != null ? await loadStop(prevId) : undefined;
          const moved = await loadStop(target.id);
          const leg = moved ? computeTravelText(prev ?? null, moved, transport) : "";
          await db.update(schema.guideStops).set({ travelFromPrev: leg }).where(eq(schema.guideStops.id, target.id));
          // Both neighbours change: the stop that followed it at the old
          // position, and the stop that now follows it at the new one.
          await refreshLegOf(ctx, target.dayId, nextBefore, transport);
          if (!target.isAlt) await refreshLegOf(ctx, destDay, await nextMainStopId(ctx, destDay, target.id), transport);
          counts.moved += 1;
          affectedDayIds.add(target.dayId);
          affectedDayIds.add(destDay);
          appliedLines.push(tr(`Moved “${target.name}”`, `移动「${target.name}」`));
        }
      }
      } catch (e) {
        // Partial apply: the adjustment row (written first, with the full
        // pre-change snapshot) makes it undoable; say so plainly.
        const reason = e instanceof Error ? e.message : String(e);
        const partial = tr(`Some changes were applied (an error occurred: ${reason})${appliedLines.length ? `: ${appliedLines.join("; ")}` : ""}. You can undo this adjustment to restore the guide.`, `部分调整已应用（中途出错：${reason}）${appliedLines.length ? `：${appliedLines.join("；")}` : ""}，可撤销本次调整恢复原样`);
        if (adjustmentId != null) {
          await db.update(schema.guideAdjustments).set({ summary: partial }).where(eq(schema.guideAdjustments.id, adjustmentId));
        }
        ctx.invalidateQueries();
        return { ok: false, message: partial, summary: partial, adjustmentId };
      }

      const appliedTotal = counts.added + counts.deleted + counts.replaced + counts.moved + counts.locked + counts.unlocked;
      if (appliedTotal > 0 && affectedDayIds.size > 0) {
        await syncGuideDayCopy(ctx, guide.id, [...affectedDayIds]);
      }
      if (appliedTotal === 0) {
        // Nothing changed — the pre-recorded adjustment row has nothing to undo.
        if (adjustmentId != null) await db.delete(schema.guideAdjustments).where(eq(schema.guideAdjustments.id, adjustmentId));
        ctx.invalidateQueries();
        const lockNote = lockedSkipped.length ? tr(`“${lockedSkipped.join(", ")}” is locked as a must-see and was left alone. `, `「${lockedSkipped.join("、")}」已锁定为必去，未改动；`) : "";
        return { ok: true, message: tr(`${lockNote}No changes were applied; the guide is as it was.`, `${lockNote}未应用任何调整，攻略保持原样。`), summary: "", adjustmentId: null };
      }
      const parts: string[] = [];
      if (counts.added) parts.push(tr(`${counts.added} added`, `新增 ${counts.added}`));
      if (counts.deleted) parts.push(tr(`${counts.deleted} removed`, `删除 ${counts.deleted}`));
      if (counts.replaced) parts.push(tr(`${counts.replaced} replaced`, `替换 ${counts.replaced}`));
      if (counts.moved) parts.push(tr(`${counts.moved} moved`, `移动 ${counts.moved}`));
      if (counts.locked) parts.push(tr(`${counts.locked} locked`, `锁定 ${counts.locked}`));
      if (counts.unlocked) parts.push(tr(`${counts.unlocked} unlocked`, `解除锁定 ${counts.unlocked}`));
      if (counts.skipped) parts.push(tr(`${counts.skipped} skipped`, `跳过 ${counts.skipped}`));
      const lockNote = lockedSkipped.length ? tr(` · “${lockedSkipped.join(", ")}” is locked as a must-see and was left alone`, ` · 「${lockedSkipped.join("、")}」已锁定为必去，未改动`) : "";
      const summary = tr(`Guide adjusted: ${parts.join(" · ")} (${appliedLines.join("; ")}) · all other recommendations unchanged${lockNote}`, `攻略已调整：${parts.join(" · ")}（${appliedLines.join("；")}）· 其余推荐未变更${lockNote}`);
      if (adjustmentId != null) {
        await db.update(schema.guideAdjustments).set({ summary }).where(eq(schema.guideAdjustments.id, adjustmentId));
      }
      ctx.invalidateQueries();
      return { ok: true, message: summary, summary, adjustmentId };
    },
  }),

  // Roll back the most recent applied guide adjustment for a trip: the
  // stored snapshot restores every day/stop row with its original id,
  // copy, image and order.
  undoGuideAdjustment: defineAction({
    description: "Undoes the latest guide adjustment and restores the guide as it was before.",
    request: z.object({ tripId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.guideAdjustments)
        .where(eq(schema.guideAdjustments.tripId, args.tripId))
        .orderBy(desc(schema.guideAdjustments.id));
      const adj = rows.find((r) => !r.undone);
      if (!adj) return { ok: false, message: tr("There is no guide adjustment to undo.", "没有可撤销的攻略调整。") };
      // A snapshot only fits the guide it was taken from: once the guide has
      // been regenerated after this adjustment, restoring it would delete the
      // new guide and bring back stops whose photos no longer exist.
      const guideRows = await db.select().from(schema.guides).where(eq(schema.guides.tripId, args.tripId));
      const guide = guideRows[0];
      if (guide && guide.status === "generating" && !guideRunIsStale(guide, await readGuideRunStartedAt(ctx, args.tripId))) {
        return { ok: false, message: tr("The guide is being written again, so the adjustment cannot be undone right now.", "攻略正在重新生成，暂时不能撤销调整。") };
      }
      if (!guide || guide.id !== adj.guideId || (guide.generatedAt != null && adj.createdAt.getTime() < guide.generatedAt.getTime())) {
        await db.update(schema.guideAdjustments).set({ undone: true }).where(eq(schema.guideAdjustments.tripId, args.tripId));
        ctx.invalidateQueries();
        return { ok: false, message: tr("The guide was written again after this adjustment, so it can no longer be undone.", "攻略已在这次调整之后重新生成，之前的调整无法再撤销。") };
      }
      let snap: GuideSnapshot;
      try {
        snap = JSON.parse(adj.snapshotJson) as GuideSnapshot;
        if (!snap || !Array.isArray(snap.days) || !Array.isArray(snap.stops)) throw new Error("bad snapshot");
      } catch {
        return { ok: false, message: tr("The snapshot of this adjustment is damaged, so it cannot be undone automatically.", "本次调整的回滚快照损坏，无法自动撤销。") };
      }
      await restoreGuideSnapshot(ctx, adj.guideId, args.tripId, snap);
      await db.update(schema.guideAdjustments).set({ undone: true }).where(eq(schema.guideAdjustments.id, adj.id));
      ctx.invalidateQueries();
      return { ok: true, message: tr("Adjustment undone. The guide is as it was before.", "已撤销本次调整，攻略已恢复到调整前。") };
    },
  }),


  // Fill images for guide stops that were stored imageless (the generation
  // agent's real-photo fetch returned nothing for a whole guide, and the old
  // parallel AI fallback failed silently). Processes a small batch per call,
  // sequentially; the client loops until `remaining` is 0. Each filled image
  // is an AI illustration stored as source 'ai' (UI badges it “Illustration”).
  // Also un-sticks a guide row left at 'generating' by a dead regeneration
  // when the guide already has days stored.
  repairGuideImages: defineAction({
    description: "Generates pictures, batch by batch, for guide recommendations that have none.",
    request: z.object({ tripId: z.number(), limit: z.number().int().min(1).max(4).default(2) }),
    response: z.object({ filled: z.number(), remaining: z.number(), failed: z.number(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      return fillGuideImages(ctx, args);
    },
  }),

  // ---------- trip pictures ----------
  refreshTripPictures: defineAction({
    description: "For a daily scheduled task: starts looking for a cover photo for upcoming trips that have none, and adds a few missing pictures to an upcoming trip's guide. Does nothing when every trip has its pictures or the autoPictures setting is off.",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), searching: z.number(), guidePictures: z.number(), message: z.string() }),
    async handler(ctx) {
      const settings = await loadSettings(ctx);
      if (!settings.autoPictures) return { ok: true, searching: 0, guidePictures: 0, message: tr("Finding pictures is switched off in Settings.", "设置里已关闭自动配图。") };
      const searching = await findMissingCovers(ctx);
      const db = ctx.db<typeof schema>();
      const today = todayHome();
      let guidePictures = 0;
      for (const t of await db.select().from(schema.trips).orderBy(asc(schema.trips.startDate))) {
        if (t.endDate < today) continue;
        const guide = (await db.select().from(schema.guides).where(eq(schema.guides.tripId, t.id)))[0];
        const bare = await db.select({ id: schema.guideStops.id }).from(schema.guideStops).where(and(eq(schema.guideStops.tripId, t.id), isNull(schema.guideStops.imageBlobKey)));
        if (guide?.status !== "ready" || bare.length === 0) continue;
        // One picture takes half a minute and a call may last two.
        guidePictures = (await fillGuideImages(ctx, { tripId: t.id, limit: 2 })).filled;
        break;
      }
      return {
        ok: true,
        searching,
        guidePictures,
        message: searching + guidePictures === 0 ? tr("Every trip has its pictures.", "每趟行程都有图片了。") : tr(`Looking for ${searching} cover photo${plural(searching)}; ${guidePictures} guide picture${plural(guidePictures)} added.`, `正在为 ${searching} 趟行程找封面；攻略补了 ${guidePictures} 张图。`),
      };
    },
  }),

  changeTripCover: defineAction({
    description: "Looks for a different cover photo for one trip. The current picture stays until a new one is found.",
    request: z.object({ tripId: z.number() }),
    response: saidResponse,
    async handler(ctx, args): Promise<z.infer<typeof saidResponse>> {
      await loadSettings(ctx);
      const trip = (await ctx.db<typeof schema>().select().from(schema.trips).where(eq(schema.trips.id, args.tripId)))[0];
      if (!trip) return { ok: false, message: tr("This trip was not found. Please refresh the page and try again.", "未找到这个行程，请刷新页面后重试。") };
      if (await readSearch(ctx)) return { ok: false, message: tr("Pictures are being looked for already. Please try again in a few minutes.", "正在找图片，请过几分钟再试。") };
      if (!coverCities(trip, await ctx.db<typeof schema>().select().from(schema.segments))) return { ok: false, message: tr("This trip has no destination yet, so there is nothing to look for.", "这趟行程还没有目的地，暂时没法找图片。") };
      const shown = (await loadTripCovers(ctx)).get(trip.id);
      if (shown && !shown.illustration) await turnDown(ctx, trip.id, shown.name);
      const started = await startCoverSearch(ctx, [trip], true);
      return started > 0 ? { ok: true, message: tr("Looking for another picture. It will appear in a few minutes.", "正在找新的图片，几分钟后会自动换上。") } : { ok: false, message: tr("The search could not start. Please try again in a moment.", "检索未能启动，请稍后重试。") };
    },
  }),

  saveTripCover: defineAction({
    description: "Stores the cover photo found for a trip (internal callback of the picture search). With imageBase64 null the app draws an illustration instead.",
    request: z.object({
      runId: z.string(),
      tripId: z.number(),
      name: z.string().max(200).default(""),
      nameZh: z.string().max(200).default(""),
      imageBase64: z.string().nullable().default(null),
    }),
    response: saidResponse,
    async handler(ctx, args): Promise<z.infer<typeof saidResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const search = await readSearch(ctx);
      if (!search || search.runId !== args.runId || !search.tripIds.includes(args.tripId)) return { ok: false, message: tr("This search is over; nothing was saved. Stop here.", "这次检索已结束，未保存。请停止。") };
      const done = async (): Promise<void> => {
        const now = await readSearch(ctx);
        if (now?.runId === args.runId) await writeSearch(ctx, { ...now, tripIds: now.tripIds.filter((id) => id !== args.tripId) });
        ctx.invalidateQueries();
      };
      const trip = (await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId)))[0];
      if (!trip) {
        await done();
        return { ok: true, message: tr("The trip was deleted; nothing to save.", "行程已删除，无需保存。") };
      }
      if (args.imageBase64) {
        let bytes = new Uint8Array();
        try {
          bytes = new Uint8Array(decodeBase64(args.imageBase64));
        } catch {
          // Reported below as unreadable.
        }
        const facts = imageFacts(bytes);
        const problem = coverProblem(bytes, facts);
        if (problem || !facts) return { ok: false, message: problem ?? "" };
        const name = args.name.trim();
        if (!name) return { ok: false, message: tr("Say which place the photo shows, in name.", "请在 name 里写明照片拍的是哪个地点。") };
        const key = `cover/trip-${trip.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${facts.mime.slice(6).replace("jpeg", "jpg")}`;
        await ctx.blobs.put(key, bytes, { contentType: facts.mime });
        await writeCover(ctx, trip.id, { key, contentType: facts.mime, name, nameZh: args.nameZh.trim(), source: "real" });
        await done();
        return { ok: true, message: tr("Saved.", "已保存。") };
      }
      // No photo. Whoever asked for another picture keeps the one they have.
      const cities = coverCities(trip, await db.select().from(schema.segments));
      if (cities && !(await loadTripCovers(ctx)).has(trip.id)) {
        const drawn = await ctx.tool.generate_media(coverIllustrationPrompt(cities.name), { orientation: "landscape" }).catch(() => null);
        if (drawn?.blobKey) {
          await writeCover(ctx, trip.id, { key: drawn.blobKey, contentType: drawn.contentType || "image/jpeg", name: cities.name, nameZh: cities.nameZh, source: "ai" });
          await done();
          return { ok: true, message: tr("An illustration was drawn instead.", "已改用插画。") };
        }
      }
      await done();
      return { ok: true, message: tr("Noted; the trip stays as it is.", "已记录，行程保持原样。") };
    },
  }),

  // ---------- new versions ----------
  reportLatestVersion: defineAction({
    description: "For a weekly scheduled task: takes the contents of version.json from the app's public repository and says whether to tell the user about a new version. Post the returned message when hasContent is true. Never updates anything.",
    request: z.object({
      version: z.string().max(20),
      notes: z.object({ en: z.array(z.string().max(600)).max(20).default([]), zh: z.array(z.string().max(600)).max(20).default([]) }).default({ en: [], zh: [] }),
    }),
    response: z.object({ hasContent: z.boolean(), current: z.string(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      if (!isNewer(args.version, APP_VERSION)) return { hasContent: false, current: APP_VERSION, message: "" };
      const release: Release = { version: args.version, notes: args.notes };
      const before = parseJson<Release & { toldOn?: string }>(await getMeta(ctx, "latest_release"));
      const today = todayHome();
      // Once per version — or again the same day, when the first may not
      // have reached the user. Settings keeps showing it.
      const told = before?.version === args.version && before.toldOn != null && before.toldOn !== today;
      await setMetaValue(ctx, "latest_release", JSON.stringify({ ...release, toldOn: told ? before?.toldOn : today }));
      ctx.invalidateQueries();
      return told ? { hasContent: false, current: APP_VERSION, message: "" } : { hasContent: true, current: APP_VERSION, message: updateMessage(release) };
    },
  }),

  createIdeaTrip: defineAction({
    description: "Creates a planned trip with draft items from a travel idea (origin, destinations, dates, party size).",
    request: z.object({
      origin: z.string().min(1),
      destinations: z.array(z.string().min(1)).min(1).max(6),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      partySize: z.number().int().min(1).max(30).default(2),
      budgetText: z.string().nullable().default(null),
      transportPref: z.string().default(""),
      // Free-text requirements typed at creation time. Stored verbatim as a
      // trip-level note so they stay with the trip, and prefilled into the
      // guide questionnaire's “Special requests” so guide generation honors them.
      notes: z.string().max(2000).default(""),
    }),
    response: z.object({ ok: z.boolean(), tripId: z.number() }),
    async handler(ctx, args) {
      const settings = await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const tripId = await createIdeaTripRows(ctx, {
        origin: args.origin,
        destinations: args.destinations,
        startDate: args.startDate,
        endDate: args.endDate,
        partySize: args.partySize,
        budgetText: args.budgetText,
        transportPref: args.transportPref,
        notes: args.notes,
      });
      if (!tripId) return { ok: false, tripId: 0 };
      // A new plan must arrive WITH its travel recommendation plan: seed the
      // guide prefs from the creation form and start guide generation right
      // away, instead of leaving an empty guide section that only fills after
      // a separate questionnaire + manual generate. A failed start never
      // fails trip creation — the guide row records the failure and the
      // detail page offers a retry.
      const newTripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, tripId));
      const newTrip = newTripRows[0];
      if (newTrip) {
        const seedPrefs = await ensureGuidePrefs(ctx, newTrip, args.notes.trim());
        // Failures are recorded on the guide row (failed + reason) so the
        // detail page offers a retry; trip creation itself still succeeds.
        await startGuideGenerationSafe(ctx, newTrip, seedPrefs);
      }
      ctx.invalidateQueries();
      // Where the first trip starts from is taken as home until told otherwise.
      if (!settings.homeCity) await saveSettings(ctx, { homeCity: args.origin.trim() });
      return { ok: true, tripId };
    },
  }),

  updatePlanSegment: defineAction({
    description: "Edits a planned item's name, date or wording.",
    request: z.object({ segmentId: z.number(), title: z.string().min(1), detailText: z.string().default(""), subtitle: z.string().default(""), startAt: z.string().min(10), type: bookingTypeEnum.default("manual") }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId));
      const seg = rows[0];
      if (!seg || !seg.isPlan) return { ok: false };
      if (!hasValidDatePart(args.startAt)) return { ok: false };
      // Moving a plan moves everything dated with it: the end (a hotel's
      // checkout) shifts by the same number of days, and the date text in
      // the start / end labels and the hotel's range label follows.
      const oldDate = seg.startAt.slice(0, 10);
      const newDate = args.startAt.slice(0, 10);
      const delta = isValidYmd(oldDate) ? daysBetweenYmd(oldDate, newDate) : 0;
      const oldEndDate = seg.endAt ? seg.endAt.slice(0, 10) : null;
      const endAt =
        seg.endAt && oldEndDate && isValidYmd(oldEndDate) && delta !== 0 ? `${addDays(oldEndDate, delta)}${seg.endAt.slice(10)}` : seg.endAt;
      const newEndDate = endAt ? endAt.slice(0, 10) : null;
      const swapDate = (label: string, from: string | null, to: string | null): string =>
        from && to && from !== to && isValidYmd(from) ? label.split(fmtDate(from)).join(fmtDate(to)) : label;
      const dateLabel =
        args.type === "hotel" && newEndDate && newEndDate > newDate
          ? tr(`${fmtDate(newDate)} – ${fmtDate(newEndDate)} · ${daysBetweenYmd(newDate, newEndDate)} night${plural(daysBetweenYmd(newDate, newEndDate))}`, `${fmtDate(newDate)} – ${fmtDate(newEndDate)} · ${daysBetweenYmd(newDate, newEndDate)}晚`)
          : fmtDate(newDate);
      await db
        .update(schema.segments)
        .set({
          title: args.title.trim(),
          detailText: args.detailText,
          subtitle: args.subtitle,
          startAt: args.startAt,
          endAt,
          type: args.type,
          dateLabel,
          startLabel: swapDate(seg.startLabel, oldDate, newDate),
          endLabel: swapDate(seg.endLabel, oldEndDate, newEndDate),
        })
        .where(eq(schema.segments.id, args.segmentId));
      const tripRows = await db.select().from(schema.trips).where(eq(schema.trips.id, seg.tripId));
      if (tripRows[0]) await expandTripRange(ctx, tripRows[0], newDate, newEndDate ?? newDate);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deletePlanSegment: defineAction({
    description: "Deletes a planned item.",
    request: z.object({ segmentId: z.number() }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.segments).where(eq(schema.segments.id, args.segmentId));
      const seg = rows[0];
      if (!seg || !(seg.isPlan || seg.source === "manual")) return { ok: false };
      // Vouchers (rows + blobs) go with the segment; pinned notes stay on the trip.
      await removeSegmentWithAttachments(ctx, seg);
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  addPlanSegment: defineAction({
    description: "Adds an item still to be booked to a planned trip.",
    request: z.object({ tripId: z.number(), title: z.string().min(1), type: bookingTypeEnum.default("manual"), startAt: z.string().min(10), detailText: z.string().default("") }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const all = await db.select().from(schema.segments);
      const maxSort = all.reduce((m, s) => Math.max(m, s.sortOrder), 0);
      const inserted = await db.insert(schema.segments).values({
        tripId: args.tripId, type: args.type, title: args.title.trim(), subtitle: tr("Planned · added by hand", "规划 · 手动添加"),
        startAt: args.startAt, endAt: null, dateLabel: fmtDate(args.startAt.slice(0,10)),
        startLabel: fmtDate(args.startAt.slice(0,10)), endLabel: "", address: null, bookingRef: null,
        provider: tr("Planned", "规划"), priceText: tr("Price to check", "估算待查"), detailText: args.detailText || tr("Planned · not booked", "规划 · 未预订"),
        alertText: tr("To book", "待预订"), source: "system", isPlan: true, sortOrder: maxSort + 10,
      } as any).returning({ id: schema.segments.id });
      ctx.invalidateQueries();
      return { id: inserted[0]?.id ?? 0 };
    },
  }),

  setTripStatus: defineAction({
    description: "Sets a trip's booking status by hand (e.g. marks it as booked).",
    request: z.object({ tripId: z.number(), status: z.enum(["auto","booked"]) }),
    response: okResponse,
    async handler(ctx, args): Promise<z.infer<typeof okResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      await db.update(schema.trips).set({ status: args.status } as any).where(eq(schema.trips.id, args.tripId));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // Counts shown in the delete confirmation dialog: exactly what will be
  // removed together with the trip.
  // On-trip spending (meals, taxis, tickets bought on the spot).
  // Never mixed into confirmed costs (bookings only); totals stay per currency.
  addTripExpense: defineAction({
    description: "Records an expense during a trip (amount, currency, category, date, note).",
    request: z.object({
      tripId: z.number(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      label: z.string().max(40).default(""),
      amount: z.number().positive().max(1_000_000),
      currency: z.string().regex(/^[A-Z]{3}$/),
      category: z.enum(["food", "transport", "ticket", "shopping", "lodging", "other"]).default("other"),
    }),
    response: z.object({ ok: z.boolean(), id: z.number().nullable(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const trip = (await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId)))[0];
      if (!trip) return { ok: false, id: null, message: tr("This trip was not found. Please refresh and try again.", "未找到这个行程，请刷新后重试。") };
      if (!isValidYmd(args.date)) return { ok: false, id: null, message: tr("The date is not valid. Please choose another.", "日期无效，请重新选择。") };
      const amount = Math.round(args.amount * 100) / 100;
      if (!(amount > 0)) return { ok: false, id: null, message: tr("The amount must be greater than 0.", "金额需大于 0。") };
      const rows = await db
        .insert(schema.tripExpenses)
        .values({ tripId: trip.id, date: args.date, label: args.label.trim(), amount, currency: args.currency, category: args.category })
        .returning({ id: schema.tripExpenses.id });
      ctx.invalidateQueries();
      return { ok: true, id: rows[0]?.id ?? null, message: tr("Expense saved.", "已记下这笔花费。") };
    },
  }),

  deleteTripExpense: defineAction({
    description: "Deletes a recorded expense.",
    request: z.object({ expenseId: z.number() }),
    response: z.object({ ok: z.boolean(), message: z.string() }),
    async handler(ctx, args) {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.delete(schema.tripExpenses).where(eq(schema.tripExpenses.id, args.expenseId)).returning({ id: schema.tripExpenses.id });
      if (rows.length === 0) return { ok: false, message: tr("This expense no longer exists. Please refresh.", "这笔花费已不存在，请刷新查看。") };
      ctx.invalidateQueries();
      return { ok: true, message: tr("Expense deleted.", "已删除这笔花费。") };
    },
  }),

  getTripDeletePreview: defineAction({
    description: "Returns what deleting a trip would remove (number of items, checklist entries, vouchers and guide content).",
    request: z.object({ tripId: z.number() }),
    response: tripDeletePreviewResponse,
    async handler(ctx, args): Promise<z.infer<typeof tripDeletePreviewResponse>> {
      await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.trips).where(eq(schema.trips.id, args.tripId));
      const trip = rows[0];
      if (!trip) {
        return {
          ok: false, tripId: args.tripId, title: "", segmentCount: 0, checklistCount: 0,
          voucherCount: 0, noteCount: 0, hasGuide: false, guideStopCount: 0, guideDayCount: 0, expenseCount: 0,
        };
      }
      const counts = await loadTripDeleteCounts(ctx, trip.id);
      return { ok: true, tripId: trip.id, title: trip.title, ...counts };
    },
  }),

  // Permanent deletion — distinct from undoImportBatch (which only rolls
  // back one import). Removes the trip and all of its associated data.
  deleteTrip: defineAction({
    description: "Permanently deletes a trip and everything that belongs to it; it cannot be restored.",
    request: z.object({ tripId: z.number() }),
    response: tripDeleteResponse,
    async handler(ctx, args): Promise<z.infer<typeof tripDeleteResponse>> {
      await loadSettings(ctx);
      const removed = await deleteTripCompletely(ctx, args.tripId);
      if (!removed) {
        return { ok: false, deletedTripId: null, title: "", message: tr("This trip was not found; it may have been deleted already. Please refresh the page.", "未找到该行程，可能已被删除，请刷新页面查看。") };
      }
      ctx.invalidateQueries();
      return { ok: true, deletedTripId: args.tripId, title: removed.title, message: tr(`“${removed.title}” deleted`, `已删除『${removed.title}』`) };
    },
  }),

} satisfies ActionsModule;

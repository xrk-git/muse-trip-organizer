// Stores what derive.ts works out: the "missing booking" cards and the
// checklist items a trip's bookings call for.
//
// Idempotent and self-healing — it compares what should exist with what
// does, so it can run on every dashboard load and after any change:
//   - a derived row is created once, keyed by what it is about;
//   - a row the user removed is remembered (dismissed_auto) and never
//     derived again;
//   - a derived row whose reason is gone (the leg got booked, the booking
//     was cancelled) is removed, unless the user put something on it;
//   - rows the user wrote themselves, and the hand-made rows of older
//     trips, carry no key and are never touched.
import type { Ctx } from "@hatch/space-sdk";
import { and, eq, inArray } from "drizzle-orm";
import { deriveChecklist, deriveGaps, type DerivSegment, type DerivedGap } from "./derive";
import * as schema from "./schema";
import { tr } from "./i18n";

type SegmentRow = typeof schema.segments.$inferSelect;
type ChecklistRow = typeof schema.checklistItems.$inferSelect;

/** Never derive this key for this trip again. */
export async function dismissAuto(ctx: Ctx, tripId: number, key: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const existing = await db.select({ id: schema.dismissedAuto.id }).from(schema.dismissedAuto).where(and(eq(schema.dismissedAuto.tripId, tripId), eq(schema.dismissedAuto.key, key)));
  if (existing.length === 0) await db.insert(schema.dismissedAuto).values({ tripId, key });
}

// Removing a hand-made "missing" card (the kind older trips carry) says the
// booking is not needed. The app would derive the very same card the moment
// the hand-made one is gone, so whatever it would derive for that day is
// dismissed along with it.
export async function dismissDerivedTwins(ctx: Ctx, gap: SegmentRow, today: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const trip = (await db.select().from(schema.trips).where(eq(schema.trips.id, gap.tripId)))[0];
  if (!trip) return;
  const segs = (await db.select().from(schema.segments).where(eq(schema.segments.tripId, gap.tripId))).filter((s) => s.id !== gap.id);
  const date = gap.startAt.slice(0, 10);
  for (const g of deriveGaps(trip, segs as DerivSegment[], today)) {
    const first = g.startAt.slice(0, 10);
    const last = g.endAt ? g.endAt.slice(0, 10) : first;
    if (date < first || date > last) continue;
    await dismissAuto(ctx, gap.tripId, g.autoKey);
    await dismissAuto(ctx, gap.tripId, `todo:${g.autoKey}`);
  }
}

// What the app derived from one booking and the user removed stays removed
// when the booking moves to another trip.
export async function carryDismissals(ctx: Ctx, segmentId: number, fromTripId: number, toTripId: number): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.dismissedAuto).where(eq(schema.dismissedAuto.tripId, fromTripId));
  for (const row of rows) {
    if (!new RegExp(`^[a-z]+:${segmentId}$`).test(row.key)) continue;
    await dismissAuto(ctx, toTripId, row.key);
  }
}

const gapAlert = (g: DerivedGap): string => (g.kind === "return" ? tr("Way home not confirmed", "返程未确认") : tr("Not booked yet", "尚未预订"));

function gapRowValues(tripId: number, g: DerivedGap, sortOrder: number): typeof schema.segments.$inferInsert {
  return {
    tripId,
    type: "gap",
    title: g.title,
    subtitle: "",
    startAt: g.startAt,
    endAt: g.endAt,
    dateLabel: g.dateLabel,
    startLabel: g.startLabel,
    endLabel: g.endLabel,
    address: null,
    bookingRef: null,
    provider: "",
    priceText: null,
    detailText: "",
    alertText: gapAlert(g),
    source: "system",
    sourceMessageId: null,
    isPlan: false,
    sortOrder,
    city: g.city,
    fromCity: g.fromCity,
    toCity: g.toCity,
    autoKey: g.autoKey,
  };
}

export async function syncDerived(ctx: Ctx, today: string): Promise<{ changed: boolean }> {
  const db = ctx.db<typeof schema>();
  const trips = await db.select().from(schema.trips);
  const live = trips.filter((t) => t.endDate >= today);
  if (live.length === 0) return { changed: false };
  const allSegs = await db.select().from(schema.segments);
  const allChecks = await db.select().from(schema.checklistItems);
  const dismissedRows = await db.select().from(schema.dismissedAuto);
  let maxSegSort = allSegs.reduce((m, s) => Math.max(m, s.sortOrder), 0);
  let maxCheckSort = allChecks.reduce((m, c) => Math.max(m, c.sortOrder), 0);
  let changed = false;

  for (const trip of live) {
    const segs = allSegs.filter((s) => s.tripId === trip.id);
    const dismissed = new Set(dismissedRows.filter((d) => d.tripId === trip.id).map((d) => d.key));
    const desiredGaps = deriveGaps(trip, segs as DerivSegment[], today);

    // ---- "missing booking" cards
    const autoGaps = segs.filter((s) => s.type === "gap" && s.autoKey != null);
    const handMadeGaps = segs.filter((s) => s.type === "gap" && s.autoKey == null);
    // Two loads racing can each insert the same card: keep the first.
    const byKey = new Map<string, SegmentRow>();
    const surplus: SegmentRow[] = [];
    for (const g of [...autoGaps].sort((a, b) => a.id - b.id)) {
      if (byKey.has(g.autoKey as string)) surplus.push(g);
      else byKey.set(g.autoKey as string, g);
    }
    const desiredKeys = new Set(desiredGaps.map((g) => g.autoKey));
    const stale = [...byKey.values()].filter((g) => !desiredKeys.has(g.autoKey as string));
    const removable = [...surplus, ...stale];
    if (removable.length > 0) {
      const ids = removable.map((g) => g.id);
      const withVouchers = new Set((await db.select({ segmentId: schema.segmentVouchers.segmentId }).from(schema.segmentVouchers).where(inArray(schema.segmentVouchers.segmentId, ids))).map((v) => v.segmentId));
      const withNotes = new Set((await db.select({ segmentId: schema.tripNotes.segmentId }).from(schema.tripNotes).where(inArray(schema.tripNotes.segmentId, ids))).map((n) => n.segmentId));
      for (const g of removable) {
        // Something the user attached keeps the card alive.
        if ((g.userNote ?? "").trim() !== "" || withVouchers.has(g.id) || withNotes.has(g.id)) continue;
        await db.delete(schema.segments).where(eq(schema.segments.id, g.id));
        if (byKey.get(g.autoKey as string) === g) byKey.delete(g.autoKey as string);
        changed = true;
      }
    }
    const presentGaps: DerivedGap[] = [];
    for (const g of desiredGaps) {
      const existing = byKey.get(g.autoKey);
      if (existing) {
        presentGaps.push(g);
        // The same missing booking, restated (a checkout time moved, a city
        // name was filled in): keep the card current.
        if (existing.title !== g.title || existing.startAt !== g.startAt || (existing.endAt ?? null) !== g.endAt || existing.dateLabel !== g.dateLabel || existing.startLabel !== g.startLabel || existing.endLabel !== g.endLabel) {
          await db
            .update(schema.segments)
            .set({ title: g.title, alertText: gapAlert(g), startAt: g.startAt, endAt: g.endAt, dateLabel: g.dateLabel, startLabel: g.startLabel, endLabel: g.endLabel, city: g.city, fromCity: g.fromCity, toCity: g.toCity })
            .where(eq(schema.segments.id, existing.id));
          changed = true;
        }
        continue;
      }
      if (dismissed.has(g.autoKey)) continue;
      // An older, hand-made card for the same day already says it.
      const date = g.startAt.slice(0, 10);
      if (handMadeGaps.some((h) => h.startAt.slice(0, 10) === date)) continue;
      maxSegSort += 10;
      await db.insert(schema.segments).values(gapRowValues(trip.id, g, maxSegSort));
      presentGaps.push(g);
      changed = true;
    }

    // ---- checklist
    const checks = allChecks.filter((c) => c.tripId === trip.id);
    const autoChecks = checks.filter((c) => c.autoKey != null);
    const desiredChecks = deriveChecklist(segs as DerivSegment[], presentGaps, today);
    const desiredCheckKeys = new Set(desiredChecks.map((c) => c.autoKey));
    const firstByKey = new Map<string, ChecklistRow>();
    for (const c of [...autoChecks].sort((a, b) => a.id - b.id)) {
      const key = c.autoKey as string;
      if (!firstByKey.has(key)) {
        firstByKey.set(key, c);
        continue;
      }
      await db.delete(schema.checklistItems).where(eq(schema.checklistItems.id, c.id));
      changed = true;
    }
    for (const [key, c] of firstByKey) {
      // Its reason is gone. A ticked item stays as a record of what was done.
      if (desiredCheckKeys.has(key) || c.isDone) continue;
      await db.delete(schema.checklistItems).where(eq(schema.checklistItems.id, c.id));
      firstByKey.delete(key);
      changed = true;
    }
    for (const d of desiredChecks) {
      const existing = firstByKey.get(d.autoKey);
      if (existing) {
        if (!existing.isDone && (existing.label !== d.label || existing.detail !== d.detail || existing.dueLabel !== d.dueLabel || existing.dueDate !== d.dueDate || existing.segmentId !== d.segmentId)) {
          await db
            .update(schema.checklistItems)
            .set({ label: d.label, detail: d.detail, dueLabel: d.dueLabel, dueDate: d.dueDate, segmentId: d.segmentId })
            .where(eq(schema.checklistItems.id, existing.id));
          changed = true;
        }
        continue;
      }
      if (!d.creatable || dismissed.has(d.autoKey)) continue;
      maxCheckSort += 10;
      await db.insert(schema.checklistItems).values({
        tripId: trip.id,
        label: d.label,
        detail: d.detail,
        dueLabel: d.dueLabel,
        dueDate: d.dueDate,
        category: d.category,
        sortOrder: maxCheckSort,
        autoKey: d.autoKey,
        segmentId: d.segmentId,
      });
      changed = true;
    }
  }
  return { changed };
}

// The mailbox scan checked against a model of the world.
//
// Each round invents a small history — bookings made through different
// channels, the hotel's or airline's own confirmation of a platform booking,
// bookings made again, cancellations sent under one number or the other (or
// under none) — and feeds its emails to the app in random batches and random
// order, the way daily and manual scans would. A simulated user confirms
// every preview and answers every "请核对这段预订" card truthfully. In half
// the rounds the user is restless along the way: turns a preview down,
// undoes an import, deletes a card, marks one cancelled and puts it back.
//
// Whatever the order, once every email has been read by hand and confirmed:
//   - every booking that is really alive has a live card standing for it;
//   - no live card stands only for bookings that are really cancelled;
//   - reading everything again changes nothing.
//
// Seeded: MODEL_SEED picks the sequence, MODEL_ROUNDS the number of rounds.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHarness, scanItem, type Harness, type ScanItemInput, TEST_SETTINGS } from "../harness";
import { advanceMinutes, freezeTime, lastRunId } from "./fixtures";

// The mail is in the app's language (see TEST_LANG in ../harness.ts).
const inLang = (en: string, zh: string): string => (process.env.TEST_LANG === "en" ? en : zh);

const SEED = Number(process.env.MODEL_SEED ?? 20270310);
const ROUNDS = Number(process.env.MODEL_ROUNDS ?? 60);

beforeEach(() => freezeTime(new Date("2027-02-25T15:00:00Z")));
afterAll(() => setSystemTime());

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Vendor = { key: string; sender: string; provider: string; ref: (n: number) => string };
type Thing = {
  key: string;
  type: "hotel" | "flight";
  item: Pick<ScanItemInput, "type" | "title" | "startAt"> & Partial<ScanItemInput>;
  cancelTitle: string;
  cancelSubtitle: string;
  cancelStartAt: string;
  /** Channels it can be booked through; the last one is the supplier itself. */
  channels: Vendor[];
};
type Booking = { id: number; thing: Thing; numbers: Array<{ ref: string; vendor: Vendor }>; live: boolean };
type Email = { id: string; sentAt: number; item: ScanItemInput; about: string };

const expedia: Vendor = { key: "expedia", sender: "Expedia <noreply@expedia.com>", provider: "Expedia", ref: (n) => `EXP-${1000 + n}` };
const bookingCom: Vendor = { key: "booking", sender: "Booking.com <noreply@booking.com>", provider: "Booking.com", ref: (n) => `BDC${40000 + n}` };
const agency: Vendor = { key: "agency", sender: "Expedia <itinerary@eg.expedia.com>", provider: "Expedia", ref: (n) => `7281234567${1000 + n}` };
const airline: Vendor = { key: "airline", sender: "Air Canada <confirmation@aircanada.ca>", provider: "Air Canada", ref: (n) => `PN${100 + n}X` };
const desk = (name: string, domain: string): Vendor => ({ key: `desk-${domain}`, sender: `${name} <reservations@${domain}>`, provider: name, ref: (n) => `${83010000 + n}` });

const hotel = (key: string, name: string, startAt: string, endAt: string, city: string, domain: string): Thing => ({
  key,
  type: "hotel",
  item: { type: "hotel", title: name, startAt, endAt, city },
  cancelTitle: inLang(`${name} booking canceled`, `${name} 预订已取消`),
  cancelSubtitle: "",
  cancelStartAt: startAt.slice(0, 10),
  channels: [expedia, bookingCom, desk(name, domain)],
});
const flight = (key: string, title: string, code: string, startAt: string, endAt: string, fromCity: string, toCity: string): Thing => ({
  key,
  type: "flight",
  item: { type: "flight", title, subtitle: `${code} · Air Canada`, startAt, endAt, fromCity, toCity },
  cancelTitle: `${code} cancelled`,
  cancelSubtitle: code,
  cancelStartAt: startAt,
  channels: [agency, airline],
});

const THINGS: Thing[] = [
  hotel("noa", "Hotel NOA Quebec", "2027-03-10T16:00", "2027-03-13T12:00", inLang("Quebec City", "魁北克城"), "hotelnoa.example"),
  hotel("brisson", "Brisson Hotel", "2027-03-13T15:00", "2027-03-15T11:00", inLang("Montreal", "蒙特利尔"), "brisson.com"),
  flight("out", inLang("Chicago ORD → Montreal YUL", "芝加哥 ORD → 蒙特利尔 YUL"), "AC 640", "2027-03-10T11:35", "2027-03-10T16:25", inLang("Chicago", "芝加哥"), inLang("Montreal", "蒙特利尔")),
  flight("back", inLang("Montreal YUL → Chicago ORD", "蒙特利尔 YUL → 芝加哥 ORD"), "AC 713", "2027-03-15T17:05", "2027-03-15T20:10", inLang("Montreal", "蒙特利尔"), inLang("Chicago", "芝加哥")),
];

/** A history: who booked what through whom, what was confirmed twice, what was cancelled and how. */
function inventWorld(rand: () => number): { bookings: Booking[]; emails: Email[]; log: string[] } {
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const bookings: Booking[] = [];
  const emails: Email[] = [];
  const log: string[] = [];
  let clock = Date.parse("2027-01-05T15:00:00Z");
  let serial = 0;
  const tick = (): string => {
    clock += Math.floor((10 + rand() * 4000) * 60_000);
    return new Date(clock).toISOString();
  };
  const send = (about: string, item: ScanItemInput): void => {
    emails.push({ id: item.sourceMessageId as string, sentAt: clock, item, about });
    log.push(`${item.sourceDate} ${about}`);
  };
  const confirm = (b: Booking, n: number): void => {
    const number = b.numbers[n] as Booking["numbers"][number];
    const sourceDate = tick();
    send(
      `confirm #${b.id} ${b.thing.key} ${number.ref} (${number.vendor.key})`,
      scanItem({ ...b.thing.item, bookingRef: number.ref, provider: number.vendor.provider, sourceMessageId: `m-conf-${number.ref}`, sourceSender: number.vendor.sender, sourceSubject: `Confirmation ${number.ref}`, sourceDate }),
    );
  };
  const steps = 5 + Math.floor(rand() * 9);
  for (let i = 0; i < steps; i++) {
    const roll = rand();
    const alive = bookings.filter((b) => b.live);
    if (roll < 0.45 || bookings.length === 0) {
      const thing = pick(THINGS);
      if (bookings.filter((b) => b.thing === thing).length >= 3) continue;
      const vendor = pick(thing.channels);
      const b: Booking = { id: bookings.length + 1, thing, numbers: [{ ref: vendor.ref(++serial), vendor }], live: true };
      bookings.push(b);
      confirm(b, 0);
    } else if (roll < 0.65) {
      // The supplier's own confirmation of a booking made through a platform: a second number.
      const supplier = (b: Booking): Vendor => b.thing.channels[b.thing.channels.length - 1] as Vendor;
      const candidates = alive.filter((b) => b.numbers.length === 1 && b.numbers[0]?.vendor !== supplier(b));
      if (candidates.length === 0) continue;
      const b = pick(candidates);
      b.numbers.push({ ref: supplier(b).ref(++serial), vendor: supplier(b) });
      confirm(b, 1);
    } else {
      if (alive.length === 0) continue;
      const b = pick(alive);
      b.live = false;
      const base = { type: b.thing.type, kind: "cancellation" as const, title: b.thing.cancelTitle, subtitle: b.thing.cancelSubtitle, startAt: b.thing.cancelStartAt };
      if (rand() < 0.12) {
        const sourceDate = tick();
        send(`cancel #${b.id} ${b.thing.key} (no number)`, scanItem({ ...base, sourceMessageId: `m-cancel-unnamed-${++serial}`, sourceSubject: "Your cancellation", sourceDate }));
        continue;
      }
      // Under one of its numbers, or under each.
      const named = b.numbers.filter(() => rand() < 0.6);
      for (const number of named.length > 0 ? named : [pick(b.numbers)]) {
        const sourceDate = tick();
        send(
          `cancel #${b.id} ${b.thing.key} ${number.ref}`,
          scanItem({ ...base, bookingRef: number.ref, sourceMessageId: `m-cancel-${number.ref}`, sourceSender: number.vendor.sender, sourceSubject: `Cancelled: ${number.ref}`, sourceDate }),
        );
      }
    }
  }
  return { bookings, emails, log };
}

type Card = { id: number; ref: string | null; status: string; flagged: boolean; note: string; numbers: string[] };

const key = (ref: string | null): string => (ref ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "");

/** Every booking card the app holds, with the numbers it is known under. */
async function cards(h: Harness): Promise<Card[]> {
  const dash = await h.call("getDashboard", {});
  const aliases = (h.sqlite.query("SELECT identity_json FROM scan_ledger WHERE outcome = 'alias'").all() as Array<{ identity_json: string }>).map((r) => JSON.parse(r.identity_json) as { aliasFor?: number; bookingRef?: string });
  const out: Card[] = [];
  for (const trip of dash.trips) {
    for (const s of [...trip.segments, ...trip.cancelledSegments]) {
      if (s.type === "gap" || s.isPlan) continue;
      const others = aliases.filter((a) => a.aliasFor === s.id).map((a) => a.bookingRef ?? "");
      out.push({ id: s.id, ref: s.bookingRef, status: s.status, flagged: s.changePending, note: s.changeNote ?? "", numbers: [s.bookingRef ?? "", ...others].filter(Boolean) });
    }
  }
  return out;
}

const standsFor = (card: Card, b: Booking): boolean => b.numbers.some((n) => card.numbers.some((x) => key(x) === key(n.ref)));

/** The user answers every card that asks to be checked, truthfully. */
async function answerFlags(h: Harness, bookings: Booking[]): Promise<void> {
  for (const card of await cards(h)) {
    if (card.status === "cancelled" || !card.flagged) continue;
    const alive = bookings.some((b) => b.live && standsFor(card, b));
    if (/这一段也已取消|This one is canceled too/.test(card.note) && !alive) await h.call("markSegmentCancelled", { segmentId: card.id });
    else await h.call("acknowledgeSegmentChange", { segmentId: card.id });
  }
}

const imports = (h: Harness): number => (h.sqlite.query("SELECT count(*) AS n FROM import_batches").get() as { n: number }).n;

// One scan and what the user does with it. With autoSave on (h.auto) most of
// it is saved by the time they look: they turn it down by undoing it, and
// confirm what is still left in the preview — bookings they had once turned
// down, which only a scan they started may offer.
async function deliver(h: Harness, items: ScanItemInput[], daily: boolean, turnDown = false): Promise<boolean> {
  advanceMinutes(3);
  const before = imports(h);
  const started = await h.call("refreshFromEmail", daily ? { lookbackDays: 30 } : {});
  if (!started.started) throw new Error(`scan did not start: ${started.message}`);
  await h.call("stageScanResults", { runId: lastRunId(h), summary: "", segments: items });
  const dash = await h.call("getDashboard", {});
  const preview = dash.scanPreview;
  const saved = imports(h) > before;
  if (saved && !dash.settings.autoSave) throw new Error("a scan saved something without being asked");
  if (saved && turnDown) await h.call("undoImportBatch", { batchId: null });
  if (dash.settings.autoSave && daily && preview) throw new Error("with autoSave on, a daily scan left a preview behind");
  if (!preview) return saved && !turnDown;
  const writes = preview.counts.add + preview.counts.fill + preview.counts.update + preview.counts.cancel > 0;
  if (turnDown) {
    await h.call("discardScanPreview", {});
    return false;
  }
  const done = await h.call("confirmScanPreview", {});
  if (!done.ok) throw new Error(`confirm failed: ${done.message}`);
  return writes || saved;
}

/** Something a user might do between two scans, for no reason the app knows. */
async function fidget(h: Harness, rand: () => number, trace: string[], bookings: Booking[]): Promise<void> {
  const roll = rand();
  const live = (await cards(h)).filter((c) => c.status !== "cancelled");
  const one = live[Math.floor(rand() * live.length)];
  /** Restoring says "this is not cancelled": the user says it only of what is really alive. */
  const alive = one != null && bookings.some((b) => b.live && standsFor(one, b));
  if (roll < 0.25) {
    const undone = await h.call("undoImportBatch", { batchId: null });
    trace.push(`user: undo the last import (${undone.ok ? "done" : "nothing to undo"})`);
  } else if (roll < 0.5 && one) {
    await h.call("deleteSegment", { segmentId: one.id });
    trace.push(`user: delete card #${one.id} (${one.numbers.join(" / ")})`);
  } else if (roll < 0.7 && one && alive) {
    await h.call("markSegmentCancelled", { segmentId: one.id });
    await h.call("restoreCancelledSegment", { segmentId: one.id });
    trace.push(`user: mark card #${one.id} cancelled, then restore it`);
  }
}

async function playRound(seed: number, autoSave: boolean): Promise<string | null> {
  const rand = mulberry32(seed);
  const world = inventWorld(rand);
  const h = createHarness({ settings: { ...TEST_SETTINGS, autoSave } });
  const trace: string[] = [];
  const shuffle = <T>(xs: T[]): T[] => {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  };
  // Random scans: any subset of the emails, in any order, some read more than once.
  const restless = rand() < 0.5;
  const scans = 1 + Math.floor(rand() * 5);
  for (let i = 0; i < scans; i++) {
    const batch = shuffle(world.emails).filter(() => rand() < 0.5);
    const daily = rand() < 0.5;
    const turnDown = restless && rand() < 0.15;
    trace.push(`${daily ? "daily" : "manual"} scan${turnDown ? " (preview turned down)" : ""}: ${batch.map((e) => e.id).join(", ") || "(nothing)"}`);
    await deliver(h, batch.map((e) => e.item), daily, turnDown);
    if (rand() < 0.6) await answerFlags(h, world.bookings);
    if (restless && rand() < 0.5) await fidget(h, rand, trace, world.bookings);
  }
  // Then everything, by hand; the user answers what is asked.
  trace.push("manual scan: everything");
  await deliver(h, shuffle(world.emails).map((e) => e.item), false);
  await answerFlags(h, world.bookings);
  // Twice more: answers given can lead to one more question, never to more writes after that.
  await deliver(h, shuffle(world.emails).map((e) => e.item), false);
  await answerFlags(h, world.bookings);

  const problems: string[] = [];
  const all = await cards(h);
  const live = all.filter((c) => c.status !== "cancelled");
  for (const b of world.bookings) {
    if (b.live && !live.some((c) => standsFor(c, b))) problems.push(`booking #${b.id} (${b.thing.key} ${b.numbers.map((n) => n.ref).join(" / ")}) is alive but has no live card`);
  }
  for (const c of live) {
    const stood = world.bookings.filter((b) => standsFor(c, b));
    if (stood.length > 0 && stood.every((b) => !b.live)) problems.push(`card #${c.id} (${c.numbers.join(" / ")}) is live but everything it stands for is cancelled${c.flagged ? " (flagged)" : ""}`);
    if (stood.length === 0) problems.push(`card #${c.id} (${c.numbers.join(" / ")}) stands for no booking`);
  }
  if (await deliver(h, shuffle(world.emails).map((e) => e.item), false)) problems.push("reading every email again by hand still writes something");
  // (deliver confirmed it; what it wrote shows in the cards below.)
  advanceMinutes(3);
  const before = imports(h);
  const again = await h.call("refreshFromEmail", { lookbackDays: 30 });
  if (!again.started) problems.push(`the daily scan did not start: ${again.message}`);
  else {
    await h.call("stageScanResults", { runId: lastRunId(h), summary: "", segments: shuffle(world.emails).map((e) => e.item) });
    const staged = (await h.call("getDashboard", {})).scanPreview;
    if (imports(h) !== before) problems.push("the daily scan still saves something after everything was read");
    if (staged != null) {
      const writes = staged.items.filter((i) => i.status !== "skip").map((i) => `${i.status} ${i.kind} ${i.bookingRef ?? "(no number)"} — ${i.reason}`);
      problems.push(`the daily scan still stages a preview after everything was read: ${writes.join("; ")}`);
    }
  }
  if (problems.length === 0) return null;
  const ledger = (h.sqlite.query("SELECT message_id, outcome, identity_json FROM scan_ledger ORDER BY id").all() as Array<{ message_id: string | null; outcome: string; identity_json: string }>).map((r) => {
    const j = JSON.parse(r.identity_json) as { kind?: string; bookingRef?: string; aliasFor?: number; undecided?: boolean; overruled?: boolean; segmentId?: number };
    const marks = [j.kind, j.bookingRef, j.aliasFor != null ? `→#${j.aliasFor}` : "", j.segmentId != null ? `#${j.segmentId}` : "", j.undecided ? "undecided" : "", j.overruled ? "overruled" : ""].filter(Boolean).join(" ");
    return `    ${r.message_id ?? "(no email)"}: ${r.outcome} ${marks}`;
  });
  return [
    `seed ${seed}`,
    ...problems.map((p) => `  ✗ ${p}`),
    "  history:",
    ...world.log.map((l) => `    ${l}`),
    "  scans:",
    ...trace.map((t) => `    ${t}`),
    "  cards:",
    ...all.map((c) => `    #${c.id} ${c.status}${c.flagged ? " flagged" : ""} ${c.numbers.join(" / ")}`),
    "  ledger:",
    ...ledger,
  ].join("\n");
}

describe("the scan against a model of what was really booked", () => {
  test.each([
    ["the user confirms", false],
    ["saved automatically", true],
  ])(`${ROUNDS} invented histories, read in random batches, %s: live bookings keep a card, cancelled ones lose it, and nothing is written twice`, async (_how, autoSave) => {
    const failures: string[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const failure = await playRound(SEED + i, autoSave);
      if (failure) failures.push(failure);
      if (failures.length >= 5) break;
    }
    expect(failures.join("\n\n")).toBe("");
  }, 600_000);
});

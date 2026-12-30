// The owner's settings: language, home time zone and city, temperature unit,
// and whether what a scan finds is saved without asking.
// One JSON row in `meta`; anything missing falls back to a default, and the
// client fills in the time zone and unit from the device on first use.
import type { Ctx } from "@hatch/space-sdk";
import { eq } from "drizzle-orm";
import { translateDates } from "./dates";
import { DEFAULT_LOCALE, LANGS, setLocale, TEMP_UNITS, type Lang, type TempUnit } from "./i18n";
import { getMeta, parseJson, setMetaValue } from "./meta";
import * as schema from "./schema";

const KEY = "settings";

export type Settings = {
  lang: Lang;
  /** IANA zone, or null until the device has reported one. */
  homeZone: string | null;
  /** Where trips usually start; "" when the owner has not said. */
  homeCity: string;
  /** null until the device has reported a preference. */
  tempUnit: TempUnit | null;
  /** What a mailbox scan finds goes straight into the trips. Off: it waits in
   *  a preview until the owner confirms it. */
  autoSave: boolean;
  /** Trips without a picture get one looked for. */
  autoPictures: boolean;
};

export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function clean(raw: Partial<Record<keyof Settings, unknown>> | null): Settings {
  return {
    lang: LANGS.find((l) => l === raw?.lang) ?? DEFAULT_LOCALE.lang,
    homeZone: isTimeZone(raw?.homeZone) ? raw.homeZone : null,
    homeCity: typeof raw?.homeCity === "string" ? raw.homeCity.trim().slice(0, 60) : "",
    tempUnit: TEMP_UNITS.find((u) => u === raw?.tempUnit) ?? null,
    autoSave: raw?.autoSave === true,
    // On unless switched off: apps from before there was a switch get it too.
    autoPictures: raw?.autoPictures !== false,
  };
}

function apply(s: Settings): void {
  setLocale({ lang: s.lang, homeZone: s.homeZone ?? DEFAULT_LOCALE.homeZone, tempUnit: s.tempUnit ?? DEFAULT_LOCALE.tempUnit });
}

// What an app without settings starts with. A new one saves what it finds by
// itself. One that already holds trips is from before there were settings: it
// goes on asking first, and stays Chinese if its trips are written in Chinese.
async function firstSettings(ctx: Ctx): Promise<Settings> {
  const rows = await ctx.db<typeof schema>().select({ title: schema.trips.title, summary: schema.trips.summary }).from(schema.trips);
  return clean({ lang: rows.some((r) => /[一-鿿]/.test(`${r.title}${r.summary}`)) ? "zh" : DEFAULT_LOCALE.lang, autoSave: rows.length === 0 });
}

/** Read the settings and put them into effect. Every action starts with this. */
export async function loadSettings(ctx: Ctx): Promise<Settings> {
  const stored = await getMeta(ctx, KEY);
  let settings: Settings;
  if (stored == null) {
    settings = await firstSettings(ctx);
    // Settled once: importing a trip in another language must not flip it.
    await setMetaValue(ctx, KEY, JSON.stringify(settings));
  } else {
    settings = clean(parseJson(stored));
  }
  apply(settings);
  return settings;
}

export async function saveSettings(ctx: Ctx, patch: Partial<Settings>): Promise<Settings> {
  const before = await loadSettings(ctx);
  const next = clean({ ...before, ...patch });
  await setMetaValue(ctx, KEY, JSON.stringify(next));
  apply(next);
  if (next.lang !== before.lang) await relabelDates(ctx, next.lang);
  return next;
}

// Bookings keep their wording when the language changes — it comes from the
// emails — but the date labels the app shows next to them follow it.
async function relabelDates(ctx: Ctx, lang: Lang): Promise<void> {
  const db = ctx.db<typeof schema>();
  for (const s of await db.select().from(schema.segments)) {
    const dateLabel = translateDates(s.dateLabel, lang);
    const startLabel = translateDates(s.startLabel, lang);
    const endLabel = translateDates(s.endLabel, lang);
    if (dateLabel === s.dateLabel && startLabel === s.startLabel && endLabel === s.endLabel) continue;
    await db.update(schema.segments).set({ dateLabel, startLabel, endLabel }).where(eq(schema.segments.id, s.id));
  }
  for (const d of await db.select().from(schema.guideDays)) {
    const dateLabel = translateDates(d.dateLabel, lang);
    if (dateLabel !== d.dateLabel) await db.update(schema.guideDays).set({ dateLabel }).where(eq(schema.guideDays.id, d.id));
  }
}

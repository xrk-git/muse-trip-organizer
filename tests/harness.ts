// Test harness: the real server actions on an in-memory SQLite database,
// migrated with the real drizzle migrations, behind a fake platform context.
//
// What is real: `server/src/actions.ts`, `server/src/schema.ts`, every SQL
// migration in `drizzle/`, zod request / response validation.
// What is faked: the platform services on `ctx` — blobs (in memory), the
// agent (spawned tasks are recorded, never executed), inference (scripted),
// weather (scripted) — and the privileged image transcoder (pass-through).
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ActionDef, Ctx, PrivilegedContract, SpawnTaskOptions, WeatherContent } from "@hatch/space-sdk";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import type { z } from "zod";
import { Actions } from "../server/src/actions";
import * as schema from "../server/src/schema";

export { Actions, schema };

export const REPO_ROOT = resolve(import.meta.dir, "..");
export const MIGRATIONS_DIR = join(REPO_ROOT, "drizzle");

type ActionName = keyof typeof Actions;
type RequestOf<K extends ActionName> = (typeof Actions)[K] extends ActionDef<infer Req, z.ZodType> ? z.input<Req> : never;
type ResponseOf<K extends ActionName> = (typeof Actions)[K] extends ActionDef<z.ZodType, infer Res> ? z.infer<Res> : never;

export type SpawnedTask = { message: string; opts: SpawnTaskOptions };

export type Harness = {
  ctx: Ctx;
  sqlite: Database;
  db: BunSQLiteDatabase<typeof schema>;
  /** Run one action the way the platform does: validate the request (zod
   *  defaults applied), run the handler, validate the response. */
  call<K extends ActionName>(name: K, args: RequestOf<K>): Promise<ResponseOf<K>>;
  spawned: SpawnedTask[];
  blobs: Map<string, { bytes: Uint8Array; contentType: string }>;
  invalidations: { count: number };
  /** Next results for ctx.inference.complete, consumed in order. */
  inferenceQueue: unknown[];
  inferencePrompts: string[];
  /** Weather answers by query substring; unmatched queries reject. */
  weather: Map<string, WeatherContent>;
  weatherQueries: string[];
  /** Make the next spawnTask fail with this error. */
  failNextSpawn: { error: string | null };
  /** Illustrations asked for; none can be drawn until `works` is set. */
  drawings: { works: boolean; prompts: string[] };
  meta(key: string): string | null;
};

/** Copy of the migrations folder whose journal stops after `lastTag`. */
export function migrationsUpTo(lastTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "trip-organizer-migrations-"));
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Array<{ tag: string }> };
  const idx = journal.entries.findIndex((e) => e.tag === lastTag);
  if (idx < 0) throw new Error(`migration ${lastTag} not found in the journal`);
  journal.entries = journal.entries.slice(0, idx + 1);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

export type HarnessSettings = { lang?: "en" | "zh"; homeZone?: string | null; homeCity?: string; tempUnit?: "C" | "F" | null; autoSave?: boolean; autoPictures?: boolean };

/** What most tests run with: their bookings and expectations are written in
 *  Chinese, for a traveller at home in US Central time. With TEST_LANG=en the
 *  app runs in English instead: for the tests that check no wording (the
 *  model and robustness tests), whose results must not depend on it. Looking
 *  for pictures is off, so that saving a trip starts no extra task: the tests
 *  about it switch it on, and TEST_PICTURES=on runs the others with it. */
export const TEST_SETTINGS: HarnessSettings = { lang: process.env.TEST_LANG === "en" ? "en" : "zh", homeZone: "America/Chicago", tempUnit: "C", autoPictures: process.env.TEST_PICTURES === "on" };

/** `settings: null` leaves the app as freshly installed; a database handed in
 *  through `sqlite` is never touched. */
export function createHarness(opts: { sqlite?: Database; migrationsFolder?: string | null; settings?: HarnessSettings | null } = {}): Harness {
  const sqlite = opts.sqlite ?? new Database(":memory:");
  const db = drizzle(sqlite, { schema });
  if (opts.migrationsFolder !== null) migrate(db, { migrationsFolder: opts.migrationsFolder ?? MIGRATIONS_DIR });

  const settings = opts.settings === undefined && !opts.sqlite ? TEST_SETTINGS : opts.settings;
  if (settings) sqlite.query("INSERT INTO meta (key, value) VALUES ('settings', ?)").run(JSON.stringify(settings));

  const spawned: SpawnedTask[] = [];
  const blobs = new Map<string, { bytes: Uint8Array; contentType: string }>();
  const invalidations = { count: 0 };
  const inferenceQueue: unknown[] = [];
  const inferencePrompts: string[] = [];
  const weather = new Map<string, WeatherContent>();
  const weatherQueries: string[] = [];
  const failNextSpawn: { error: string | null } = { error: null };
  const drawings = { works: false, prompts: [] as string[] };

  const ctx: Ctx = {
    db: <T extends Record<string, unknown>>() => db as unknown as BunSQLiteDatabase<T>,
    invalidateQueries: () => {
      invalidations.count += 1;
    },
    blobs: {
      async put(key, bytes, o) {
        blobs.set(key, { bytes, contentType: o?.contentType ?? "application/octet-stream" });
      },
      async delete(key) {
        blobs.delete(key);
      },
      async getUrl(key) {
        if (!blobs.has(key)) throw new Error(`blob not found: ${key}`);
        return `/blobs/${encodeURIComponent(key)}`;
      },
    },
    inference: {
      async complete(prompt, o) {
        inferencePrompts.push(prompt);
        if (inferenceQueue.length === 0) throw new Error("test harness: no scripted inference result queued");
        const next = inferenceQueue.shift();
        if (next instanceof Error) throw next;
        return o.schema.parse(next);
      },
    },
    agent: {
      async spawnTask(message, o) {
        if (failNextSpawn.error != null) {
          const error = failNextSpawn.error;
          failNextSpawn.error = null;
          return { ok: false, error };
        }
        spawned.push({ message, opts: o ?? {} });
        return { ok: true };
      },
    },
    tool: {
      async weather(query) {
        weatherQueries.push(query);
        for (const [needle, content] of weather) {
          if (query.toLowerCase().includes(needle.toLowerCase())) return { content };
        }
        throw new Error(`no weather scripted for "${query}"`);
      },
      async generate_media(prompt) {
        drawings.prompts.push(prompt);
        if (!drawings.works) return null;
        const blobKey = `drawn/${drawings.prompts.length}.jpg`;
        blobs.set(blobKey, { bytes: new Uint8Array([0xff, 0xd8]), contentType: "image/jpeg" });
        return { blobKey, contentType: "image/jpeg" };
      },
    },
    async executePrivileged<C extends PrivilegedContract>(contract: C, args: z.input<C["request"]>): Promise<z.infer<C["response"]>> {
      // Pass-through transcoder: tests feed already-small images.
      if (contract.name === "normalizeInferenceImage") {
        const a = args as { dataBase64: string };
        return contract.response.parse({
          ok: true,
          dataBase64: a.dataBase64,
          width: 100,
          height: 100,
          bytes: a.dataBase64.length,
          sourceFormat: "jpeg",
          sourceBytes: a.dataBase64.length,
          error: "",
        }) as z.infer<C["response"]>;
      }
      throw new Error(`test harness: privileged contract ${contract.name} not implemented`);
    },
  };

  async function call<K extends ActionName>(name: K, args: RequestOf<K>): Promise<ResponseOf<K>> {
    const action = Actions[name] as unknown as ActionDef;
    const parsed = action.request.parse(args);
    const result = await action.handler(ctx, parsed);
    return action.response.parse(result) as ResponseOf<K>;
  }

  function meta(key: string): string | null {
    const row = sqlite.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
    return row ? row.value : null;
  }

  return { ctx, sqlite, db, call, spawned, blobs, invalidations, inferenceQueue, inferencePrompts, weather, weatherQueries, failNextSpawn, drawings, meta };
}

/** A scan item as the scanning agent submits it to stageScanResults. */
export function scanItem(over: Partial<ScanItemInput> & Pick<ScanItemInput, "type" | "title" | "startAt">): ScanItemInput {
  return {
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
    ...over,
  };
}

export type ScanItemInput = RequestOf<"stageScanResults">["segments"][number];

/** YYYY-MM-DD `n` days from the mocked "today" (America/Chicago). */
export function ymd(base: string, n: number): string {
  const d = new Date(`${base}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Converting per-currency totals into US dollars.
//
// Totals stay per currency everywhere (money.ts); this only adds an
// "≈ US$…" line next to them. A rate is "units of the currency per 1 USD".
// Sources, best first, and the note under every converted figure says which
// one was used:
//   manual  — the user's own rate for that currency (“Edit rates”)
//   live    — today's market rate: open.er-api.com, else the ECB via
//             Frankfurter; cached on this device for 12 hours
//   cached  — the last live rate fetched, when a refresh is not possible
//   builtin — a reference table shipped with the app (2026-11-27 rates)
import { useEffect, useSyncExternalStore } from "react";
import { tr } from "./i18n";

export type FxSource = "manual" | "live" | "cached" | "builtin";
export type FxRate = { rate: number; source: FxSource; date: string };

export const BUILTIN_FX_DATE = "2026-11-27";
const BUILTIN: Record<string, number> = {
  USD: 1, CAD: 1.42407, MXN: 19.6963, EUR: 0.911313, GBP: 0.763031, CHF: 0.834296, DKK: 6.81143, SEK: 10.2094,
  NOK: 9.76266, CZK: 22.2802, HUF: 338.807, PLN: 4.08299, TRY: 50.7374, ISK: 124.856, JPY: 159.277, CNY: 6.67496,
  HKD: 7.8373, MOP: 8.07239, TWD: 32.9484, KRW: 1343.84, SGD: 1.29019, THB: 34.0442, MYR: 4.11739, VND: 25812.6,
  IDR: 18350.1, PHP: 63.7778, INR: 92.5204, AED: 3.6725, AUD: 1.50753, NZD: 1.82727,
};

type Live = { fetchedAt: number; date: string; rates: Record<string, number> };
const LIVE_KEY = "xingnang-fx-live-v1";
const OVERRIDE_KEY = "xingnang-fx-override-v1";
const LIVE_TTL = 12 * 3600 * 1000;

function cleanRates(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (/^[A-Z]{3}$/.test(k) && typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
  }
  return out;
}

function load<T>(key: string, check: (v: unknown) => v is T): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const v: unknown = JSON.parse(raw);
    return check(v) ? v : null;
  } catch {
    return null;
  }
}
function save(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not persisted; still used for this session.
  }
}
const isLive = (v: unknown): v is Live =>
  !!v && typeof v === "object" && typeof (v as Live).fetchedAt === "number" && typeof (v as Live).date === "string" && Object.keys(cleanRates((v as Live).rates)).length > 0;
const isOverrides = (v: unknown): v is Record<string, number> => !!v && typeof v === "object" && !Array.isArray(v);

let live: Live | null = null;
let overrides: Record<string, number> | null = null;
let loaded = false;
let version = 0;
let fetching: Promise<void> | null = null;
let lastAttempt = 0;
const listeners = new Set<() => void>();
const notify = () => {
  version += 1;
  for (const l of listeners) l();
};

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  live = load(LIVE_KEY, isLive);
  if (live) live = { ...live, rates: cleanRates(live.rates) };
  overrides = cleanRates(load(OVERRIDE_KEY, isOverrides));
}

async function fetchJson(url: string, ms: number): Promise<unknown> {
  const ctl = new AbortController();
  const timer = window.setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal, credentials: "omit" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    window.clearTimeout(timer);
  }
}

async function fetchLive(): Promise<Live | null> {
  try {
    const d = (await fetchJson("https://open.er-api.com/v6/latest/USD", 6000)) as { result?: string; base_code?: string; time_last_update_unix?: number; rates?: unknown };
    const rates = cleanRates(d.rates);
    if (d.result === "success" && d.base_code === "USD" && rates.USD === 1 && Object.keys(rates).length > 10) {
      const date = typeof d.time_last_update_unix === "number" ? new Date(d.time_last_update_unix * 1000).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
      return { fetchedAt: Date.now(), date, rates };
    }
  } catch {
    // Try the next source.
  }
  try {
    const d = (await fetchJson("https://api.frankfurter.dev/v1/latest?base=USD", 6000)) as { base?: string; date?: string; rates?: unknown };
    const rates = cleanRates(d.rates);
    if (d.base === "USD" && Object.keys(rates).length > 10) {
      return { fetchedAt: Date.now(), date: typeof d.date === "string" ? d.date : new Date().toISOString().slice(0, 10), rates: { ...rates, USD: 1 } };
    }
  } catch {
    // Offline or blocked: the cached / built-in rates stay in use.
  }
  return null;
}

// Refreshes the live rates when they are missing or older than 12 hours.
// At most one request at a time and one attempt per 10 minutes, so a page
// that cannot reach the rate services never keeps retrying.
export function ensureFreshRates(): void {
  ensureLoaded();
  if (live && Date.now() - live.fetchedAt < LIVE_TTL) return;
  if (fetching || Date.now() - lastAttempt < 10 * 60 * 1000) return;
  lastAttempt = Date.now();
  fetching = fetchLive()
    .then((next) => {
      if (next) {
        live = next;
        save(LIVE_KEY, next);
        notify();
      }
    })
    .finally(() => {
      fetching = null;
    });
}

export function rateFor(currency: string): FxRate | null {
  ensureLoaded();
  if (currency === "USD") return { rate: 1, source: "live", date: "" };
  const own = overrides?.[currency];
  if (own) return { rate: own, source: "manual", date: "" };
  const l = live?.rates[currency];
  if (l && live) return { rate: l, source: Date.now() - live.fetchedAt < LIVE_TTL ? "live" : "cached", date: live.date };
  const b = BUILTIN[currency];
  return b ? { rate: b, source: "builtin", date: BUILTIN_FX_DATE } : null;
}

// Sets (or with null clears) the user's own rate: units of `currency` per 1 USD.
export function setRateOverride(currency: string, rate: number | null): void {
  ensureLoaded();
  const next = { ...(overrides ?? {}) };
  if (rate != null && Number.isFinite(rate) && rate > 0) next[currency] = rate;
  else delete next[currency];
  overrides = next;
  save(OVERRIDE_KEY, next);
  notify();
}

// Re-renders the caller when rates change, and starts a refresh when the
// figures it shows need a rate.
export function useFxRates(needed: boolean): number {
  const v = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => version,
    () => 0,
  );
  useEffect(() => {
    if (needed) ensureFreshRates();
  }, [needed]);
  return v;
}

export type UsdConversion = {
  usd: number;
  // Currencies that could not be converted (no rate, or the ambiguous "¥").
  missing: string[];
  rates: Array<{ currency: string } & FxRate>;
};

export function convertToUsd(totals: ReadonlyMap<string, number>): UsdConversion {
  let usd = 0;
  const missing: string[] = [];
  const rates: UsdConversion["rates"] = [];
  for (const [currency, amount] of totals) {
    if (!(amount > 0)) continue;
    const r = rateFor(currency);
    if (!r) {
      missing.push(currency);
      continue;
    }
    usd += amount / r.rate;
    if (currency !== "USD") rates.push({ currency, ...r });
  }
  return { usd: Math.round(usd * 100) / 100, missing, rates };
}

const SOURCE_LABEL: Record<FxSource, string> = { get manual() { return tr("Your rate", "自设汇率"); }, get live() { return tr("Live rate", "实时汇率"); }, get cached() { return tr("Last live rate", "上次的实时汇率"); }, get builtin() { return tr("Reference rate", "参考汇率"); } };
// "1 USD = 1.424 CAD（实时汇率 11-26）"
export function describeRate(currency: string, r: FxRate): string {
  const digits = r.rate >= 100 ? 1 : r.rate >= 10 ? 2 : 4;
  return tr(`1 USD = ${Number(r.rate.toFixed(digits))} ${currency} (${SOURCE_LABEL[r.source]}${r.date ? ` ${r.date.slice(5)}` : ""})`, `1 USD = ${Number(r.rate.toFixed(digits))} ${currency}（${SOURCE_LABEL[r.source]}${r.date ? ` ${r.date.slice(5)}` : ""}）`);
}

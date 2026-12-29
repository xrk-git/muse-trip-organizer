// Weak-network / offline support.
//
// 1) The last loaded dashboard, and the guides of trips under way or about
//    to start, are kept on this device (localStorage). The app opens with
//    them instantly and refreshes in the background; if the refresh fails
//    the saved copy stays on screen with a note saying how old it is.
// 2) Voucher originals （登机牌 / 车票 / 门票） of those trips are copied into
//    IndexedDB once, so “Show voucher” still works with no connection at the gate.
//
// Every storage call is best-effort: private mode, a full disk or a
// blocked iframe storage just means nothing is saved, never an error.
import { useEffect, useState } from "react";

// Bump the version whenever the dashboard's shape changes: a copy saved by
// an older version of the app is then ignored instead of rendered.
const DASHBOARD_KEY = "xingnang-offline-dashboard-v3";
const GUIDE_PREFIX = "xingnang-offline-guide-v1-";

export type Saved<T> = { savedAt: number; data: T };

function readSaved<T>(key: string, isValid: (d: unknown) => d is T): Saved<T> | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const v = JSON.parse(raw) as { savedAt?: unknown; data?: unknown };
    if (typeof v.savedAt !== "number" || !isValid(v.data)) return null;
    return { savedAt: v.savedAt, data: v.data };
  } catch {
    return null;
  }
}

function writeSaved(key: string, data: unknown): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), data }));
    return true;
  } catch {
    return false;
  }
}

export function readSavedDashboard<T>(isValid: (d: unknown) => d is T): Saved<T> | null {
  return readSaved(DASHBOARD_KEY, isValid);
}

export function saveDashboard(data: unknown): void {
  if (writeSaved(DASHBOARD_KEY, data)) return;
  // Out of room: saved guides are the expendable part.
  pruneSavedGuides(new Set());
  writeSaved(DASHBOARD_KEY, data);
}

export function readSavedGuide<T>(tripId: number, isValid: (d: unknown) => d is T): Saved<T> | null {
  return readSaved(`${GUIDE_PREFIX}${tripId}`, isValid);
}

export function saveGuide(tripId: number, data: unknown): void {
  writeSaved(`${GUIDE_PREFIX}${tripId}`, data);
}

export function savedGuideTripIds(): number[] {
  const ids: number[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.startsWith(GUIDE_PREFIX)) {
        const id = Number(k.slice(GUIDE_PREFIX.length));
        if (Number.isInteger(id)) ids.push(id);
      }
    }
  } catch {
    // Storage unavailable.
  }
  return ids;
}

export function pruneSavedGuides(keepTripIds: Set<number>): void {
  for (const id of savedGuideTripIds()) {
    if (keepTripIds.has(id)) continue;
    try {
      window.localStorage.removeItem(`${GUIDE_PREFIX}${id}`);
    } catch {
      // Ignore.
    }
  }
}

// ---------- voucher originals in IndexedDB ----------
const DB_NAME = "xingnang-offline";
const STORE = "vouchers";
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === "undefined") return resolve(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(
    (db) =>
      new Promise<T | null>((resolve) => {
        if (!db) return resolve(null);
        try {
          const req = fn(db.transaction(STORE, mode).objectStore(STORE));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      }),
  );
}

type StoredVoucher = { blob: Blob; savedAt: number };

export async function getVoucherBlob(id: number): Promise<Blob | null> {
  const v = (await run<StoredVoucher | undefined>("readonly", (s) => s.get(id))) ?? null;
  return v && v.blob instanceof Blob ? v.blob : null;
}

async function cachedVoucherIds(): Promise<number[]> {
  const keys = (await run<IDBValidKey[]>("readonly", (s) => s.getAllKeys())) ?? [];
  return keys.filter((k): k is number => typeof k === "number");
}

let prefetching = false;

// Copies the given vouchers into the device cache (each once — a voucher's
// content never changes; a replaced one has a new id) and drops cached ones
// no longer wanted. One download at a time, in the background.
export async function syncVoucherCache(wanted: Array<{ id: number; url: string }>): Promise<void> {
  if (prefetching) return;
  prefetching = true;
  try {
    const db = await openDb();
    if (!db) return;
    const have = new Set(await cachedVoucherIds());
    const keep = new Set(wanted.map((w) => w.id));
    for (const id of have) if (!keep.has(id)) await run("readwrite", (s) => s.delete(id));
    for (const w of wanted) {
      if (have.has(w.id)) continue;
      try {
        const res = await fetch(w.url, { credentials: "same-origin" });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (blob.size === 0 || blob.size > 15_000_000) continue;
        await run("readwrite", (s) => s.put({ blob, savedAt: Date.now() } satisfies StoredVoucher, w.id));
      } catch {
        // Offline or not fetchable: tried again on the next load.
      }
    }
  } finally {
    prefetching = false;
  }
}

// The source to show a voucher from: the device copy when there is one
// (opens instantly, works offline), else the network URL. If the network
// copy fails to load, the device copy is still tried before giving up.
export function useVoucherSrc(id: number, networkUrl: string | null): { src: string | null; onError: () => void } {
  const [cachedUrl, setCachedUrl] = useState<string | null>(null);
  const [networkFailed, setNetworkFailed] = useState(false);
  // A new network URL (e.g. the fresh one after a refetch replaced the
  // restored copy's) deserves a new try.
  useEffect(() => {
    setNetworkFailed(false);
  }, [networkUrl]);
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    setCachedUrl(null);
    void getVoucherBlob(id).then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setCachedUrl(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);
  return { src: cachedUrl ?? (networkFailed ? null : networkUrl), onError: () => setNetworkFailed(true) };
}

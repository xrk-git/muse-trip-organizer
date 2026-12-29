// Which map app “Directions” opens: Google Maps (default), Apple Maps or Amap.
// Google Maps is unusable in mainland China; Apple Maps works there (its
// China data comes from Amap) and is the iPhone default; Amap is the local
// choice in China. The choice is remembered on this device.
import { useSyncExternalStore } from "react";
import { googleDirectionsUrl } from "./maps";
import { tr } from "./i18n";

export type NavApp = "google" | "apple" | "amap";
export const NAV_APPS: Array<{ id: NavApp; label: string }> = [
  { id: "google", get label() { return tr("Google Maps", "Google 地图"); } },
  { id: "apple", get label() { return tr("Apple Maps", "Apple 地图"); } },
  { id: "amap", get label() { return tr("Amap", "高德地图"); } },
];

const KEY = "xingnang-nav-app-v1";
const listeners = new Set<() => void>();

function read(): NavApp {
  try {
    const v = window.localStorage.getItem(KEY);
    if (v === "google" || v === "apple" || v === "amap") return v;
  } catch {
    // Storage unavailable: default below.
  }
  return "google";
}
let current: NavApp | null = null;

export function getNavApp(): NavApp {
  if (current == null) current = read();
  return current;
}

export function setNavApp(app: NavApp): void {
  current = app;
  try {
    window.localStorage.setItem(KEY, app);
  } catch {
    // Not persisted (private mode etc.); still applies for this session.
  }
  for (const l of listeners) l();
}

export function useNavApp(): NavApp {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getNavApp,
    () => "google",
  );
}

export type NavTarget = {
  name?: string | null;
  address?: string | null;
  locality?: string | null;
  lat?: number | null;
  lng?: number | null;
};

function hasCoords(t: NavTarget): t is NavTarget & { lat: number; lng: number } {
  return typeof t.lat === "number" && typeof t.lng === "number" && Number.isFinite(t.lat) && Number.isFinite(t.lng);
}

// Directions to the target in the chosen app. Callers pass what they
// have: segments their booked address only (it lands on the right
// entrance), guide stops name + address + coordinates (Google then
// searches the venue by name, as the guide always did).
export function directionsUrl(app: NavApp, t: NavTarget): string | null {
  const name = (t.name ?? "").trim();
  const address = (t.address ?? "").trim();
  const locality = (t.locality ?? "").trim();
  const query = address || [name, locality].filter(Boolean).join(" ");
  if (!query && !hasCoords(t)) return null;
  if (app === "apple") {
    const daddr = address || (hasCoords(t) ? `${t.lat},${t.lng}` : query);
    return `https://maps.apple.com/?daddr=${encodeURIComponent(daddr)}`;
  }
  if (app === "amap") {
    if (hasCoords(t)) {
      // Stored coordinates are GPS (WGS-84). coordinate=wgs84 lets Amap apply
      // its own mainland-China offset exactly where it applies — a rough
      // in-app "is it China" box would shift Seoul, Osaka or Taipei too.
      return `https://uri.amap.com/navigation?to=${t.lng.toFixed(6)},${t.lat.toFixed(6)},${encodeURIComponent(name || address || tr("Destination", "目的地"))}&mode=car&coordinate=wgs84&callnative=1`;
    }
    return `https://uri.amap.com/search?keyword=${encodeURIComponent(query)}&callnative=1`;
  }
  return (
    googleDirectionsUrl({ label: name, address: address || undefined, locality: locality || undefined, lat: t.lat ?? undefined, lng: t.lng ?? undefined }) ??
    `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(query)}`
  );
}

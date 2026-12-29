// Maps: links into Google Maps, the picture of a day in the PDF, and the
// interactive day map.
//
// The interactive map is drawn by Muse's own map runtime, which belongs to
// the platform and is not part of this repository: assets/hatch-maps.js and
// .css are empty stand-ins, to be replaced by the platform's files when the
// app is installed (AGENTS.md). Without them mountDayMap() returns null and
// the page links to Google Maps instead — nothing else depends on them.

export type MapPlace = {
  label: string;
  address?: string;
  locality?: string;
  lat?: number;
  lng?: number;
};

type Point = { lat: number; lng: number };

// ---------- links ----------

/** What to look a place up by: name, address and town, each said only once. */
function searchText(place: MapPlace): string {
  const parts: string[] = [];
  for (const raw of [place.label, place.address, place.locality]) {
    const part = (raw ?? "").trim();
    if (part && !parts.some((p) => p.toLowerCase().includes(part.toLowerCase()))) parts.push(part);
  }
  return parts.join(", ");
}

const at = (p: Point): string => `${p.lat},${p.lng}`;

export function googleDirectionsUrl(place: MapPlace): string | null {
  const target = searchText(place) || (place.lat != null && place.lng != null ? at({ lat: place.lat, lng: place.lng }) : "");
  return target ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(target)}` : null;
}

/** The most stops Google Maps takes between the first and the last. */
const MAX_WAYPOINTS = 9;

/** A day's stops as one route, in order. */
export function googleRouteUrl(stops: Point[]): string | null {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (!first || !last) return null;
  if (stops.length === 1) return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(at(first))}`;
  const between = stops.slice(1, -1).slice(0, MAX_WAYPOINTS).map(at).join("|");
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(at(first))}&destination=${encodeURIComponent(at(last))}${between ? `&waypoints=${encodeURIComponent(between)}` : ""}`;
}

// ---------- the picture in the PDF ----------

/** A map picture from the service Muse offers its apps. */
export function staticMapUrl(opts: { center: Point; zoom: number; width: number; height: number; language: string; markers: Point[] }): string {
  const query = new URLSearchParams({
    v: "2067",
    ccb: "4-4",
    center: at(opts.center),
    zoom: String(opts.zoom),
    size: `${opts.width}x${opts.height}`,
    theme: "light",
    language: opts.language,
    show_attribution: "1",
    _nc_client_caller: "Muse_Artifact",
    _nc_client_id: "artifact_static",
    markers: opts.markers.map(at).join("|"),
  });
  return `https://external.xx.fbcdn.net/static_map.php?${query.toString()}`;
}

// ---------- the interactive map ----------

type RuntimeMap = { selectPlace(index: number | null): void; destroy?: () => void };
type MapRuntime = {
  isMetaMapSupported(): { supported: boolean };
  mountMap(container: HTMLElement, options: Record<string, unknown>): RuntimeMap | null | undefined;
};

function mapRuntime(): MapRuntime | null {
  const runtime = (globalThis as { HatchMaps?: Partial<MapRuntime> }).HatchMaps;
  return typeof runtime?.mountMap === "function" && typeof runtime.isMetaMapSupported === "function" ? (runtime as MapRuntime) : null;
}

// A map of `places` with numbered pins, tied to the page's own cards: a tap
// on a pin marks its card, a tap on a card its pin. Returns how to take it
// down again, or null when there is no map to show; `onUnavailable` is also
// called when a map that was there gives up later.
export function mountDayMap(
  container: HTMLElement,
  opts: { places: MapPlace[]; cards: HTMLElement[]; selectedClass: string; baseStyle: "light" | "dark"; overlays: unknown[] },
  onUnavailable: () => void,
): (() => void) | null {
  const runtime = mapRuntime();
  const giveUp = (): null => {
    onUnavailable();
    return null;
  };
  const listening = new AbortController();
  const mark = (selected: number | null): void => {
    if (!listening.signal.aborted) opts.cards.forEach((card, i) => card.classList.toggle(opts.selectedClass, i === selected));
  };
  let map: RuntimeMap | null | undefined;
  try {
    if (!runtime?.isMetaMapSupported().supported) return giveUp();
    map = runtime.mountMap(container, {
      places: opts.places,
      baseStyle: opts.baseStyle,
      overlays: opts.overlays,
      clientId: "artifact_web",
      marker: (_place: unknown, index: number, selected: boolean) => `<div class="pin${selected ? " pin--on" : ""}">${index + 1}</div>`,
      onSelectPlace: (index: number | null) => {
        mark(index);
        if (index != null) opts.cards[index]?.scrollIntoView({ block: "nearest" });
      },
      onFatalError: onUnavailable,
    });
  } catch {
    // A runtime that does not work must not take the page down with it.
    return giveUp();
  }
  if (!map) return giveUp();
  const mounted = map;
  opts.cards.forEach((card, i) =>
    card.addEventListener(
      "click",
      () => {
        mounted.selectPlace(i);
        mark(i);
      },
      { signal: listening.signal },
    ),
  );
  return () => {
    mark(null);
    listening.abort();
    mounted.destroy?.();
  };
}

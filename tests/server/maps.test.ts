// The map code with and without the platform's map runtime, which is not part
// of the repository (client/src/assets/hatch-maps.js is a stand-in).
import { afterEach, describe, expect, test } from "bun:test";
import { googleDirectionsUrl, googleRouteUrl, mountDayMap } from "../../client/src/maps";

type RuntimeOptions = { marker: (p: unknown, i: number, on: boolean) => string; onSelectPlace: (i: number | null) => void; onFatalError: () => void; places: unknown[] };
const globals = globalThis as { HatchMaps?: unknown };
afterEach(() => {
  delete globals.HatchMaps;
});

class Card extends EventTarget {
  marks = new Set<string>();
  scrolled = 0;
  classList = { toggle: (name: string, on: boolean) => void (on ? this.marks.add(name) : this.marks.delete(name)) };
  scrollIntoView(): void {
    this.scrolled += 1;
  }
}

function setup(runtime?: unknown) {
  if (runtime !== undefined) globals.HatchMaps = runtime;
  const cards = [new Card(), new Card()];
  let unavailable = 0;
  const unmount = mountDayMap(
    {} as HTMLElement,
    { places: [{ label: "A" }, { label: "B" }], cards: cards as unknown as HTMLElement[], selectedClass: "on", baseStyle: "light", overlays: [] },
    () => {
      unavailable += 1;
    },
  );
  return { cards, unmount, unavailable: () => unavailable, marked: () => cards.map((c) => c.marks.has("on")) };
}

describe("the day map", () => {
  test.each([
    ["is not there", undefined],
    ["is something else", {}],
    ["does not support this device", { isMetaMapSupported: () => ({ supported: false }), mountMap: () => ({}) }],
    ["returns nothing", { isMetaMapSupported: () => ({ supported: true }), mountMap: () => null }],
    ["throws", { isMetaMapSupported: () => ({ supported: true }), mountMap: () => { throw new Error("no WebGL"); } }],
  ])("when the platform's runtime %s, the page is told once and carries on", (_what, runtime) => {
    const m = setup(runtime);
    expect(m.unmount).toBeNull();
    expect(m.unavailable()).toBe(1);
  });

  test("pins and cards mark each other until it is taken down", () => {
    let options: RuntimeOptions | undefined;
    const selected: Array<number | null> = [];
    let destroyed = 0;
    const m = setup({
      isMetaMapSupported: () => ({ supported: true }),
      mountMap: (_el: unknown, o: RuntimeOptions) => {
        options = o;
        return { selectPlace: (i: number | null) => selected.push(i), destroy: () => (destroyed += 1) };
      },
    });
    expect(m.unavailable()).toBe(0);
    expect(options?.places).toHaveLength(2);
    expect(options?.marker(null, 1, true)).toBe('<div class="pin pin--on">2</div>');
    options?.onSelectPlace(1);
    expect(m.marked()).toEqual([false, true]);
    expect(m.cards[1]?.scrolled).toBe(1);
    m.cards[0]?.dispatchEvent(new Event("click"));
    expect(m.marked()).toEqual([true, false]);
    expect(selected).toEqual([0]);
    m.unmount?.();
    expect(m.marked()).toEqual([false, false]);
    expect(destroyed).toBe(1);
    m.cards[1]?.dispatchEvent(new Event("click"));
    options?.onSelectPlace(1);
    expect(m.marked()).toEqual([false, false]);
    expect(selected).toEqual([0]);
  });
});

describe("Google Maps links", () => {
  test("directions name the place once, and fall back to its coordinates", () => {
    const target = (url: string | null): string | null => (url ? new URL(url).searchParams.get("destination") : null);
    expect(target(googleDirectionsUrl({ label: "Harbor Grill", address: "1 Main St, Lisbon", locality: "Lisbon" }))).toBe("Harbor Grill, 1 Main St, Lisbon");
    expect(target(googleDirectionsUrl({ label: "", lat: 38.7, lng: -9.1 }))).toBe("38.7,-9.1");
    expect(googleDirectionsUrl({ label: " " })).toBeNull();
  });

  test("a day's route runs through its stops in order", () => {
    const stop = (n: number) => ({ lat: n, lng: -n });
    const q = (url: string | null) => Object.fromEntries(new URL(url as string).searchParams);
    expect(googleRouteUrl([])).toBeNull();
    expect(q(googleRouteUrl([stop(1)]))).toEqual({ api: "1", query: "1,-1" });
    expect(q(googleRouteUrl([stop(1), stop(2)]))).toEqual({ api: "1", origin: "1,-1", destination: "2,-2" });
    expect(q(googleRouteUrl([stop(1), stop(2), stop(3), stop(4)]))).toEqual({ api: "1", origin: "1,-1", destination: "4,-4", waypoints: "2,-2|3,-3" });
    expect(q(googleRouteUrl(Array.from({ length: 14 }, (_, i) => stop(i)))).waypoints?.split("|")).toHaveLength(9);
  });
});

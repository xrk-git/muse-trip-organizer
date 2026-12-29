import { describe, expect, test } from "bun:test";
import { createHarness, migrationsUpTo } from "../harness";

describe("test harness", () => {
  test("every migration applies to an empty database and the dashboard loads", async () => {
    const h = createHarness();
    const dash = await h.call("getDashboard", {});
    expect(Array.isArray(dash.trips)).toBe(true);
    const tables = h.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toContain("trips");
  });

  test("a journal can be cut short to build an older database", () => {
    const h = createHarness({ migrationsFolder: migrationsUpTo("0010_add_guide_adjustments") });
    const tables = (h.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toContain("guide_adjustments");
    expect(tables).not.toContain("trip_expenses");
  });
});

import { describe, expect, test } from "bun:test";
import { buildPackingAdvice, prePackingAdvice, type PackDay } from "../../server/src/packing";

const day = (city: string, low: number, high: number, summary = "Sunny", precipitationChance = 0): PackDay => ({ city, low, high, summary, precipitationChance });
const labels = (days: PackDay[]): string[] => buildPackingAdvice(days).map((i) => i.label);

describe("packing advice", () => {
  test("a hot sunny trip gets summer clothing and sun protection, nothing for the cold", () => {
    const items = buildPackingAdvice([day("坎昆", 26, 33), day("坎昆", 27, 34)]);
    const text = items.map((i) => `${i.label} ${i.detail}`).join(" | ");
    expect(items[0]?.label).toBe("短袖 · 透气衣物");
    expect(items.map((i) => i.label)).toContain("防晒");
    for (const cold of ["羽绒", "手套", "围巾", "保暖", "薄冰", "结冰", "厚袜"]) expect(text).not.toContain(cold);
  });

  test("a deep-winter trip with snow gets down, gloves and snow boots", () => {
    const got = labels([day("魁北克城", -14, -6, "Snow likely"), day("魁北克城", -9, -2, "Cloudy")]);
    expect(got).toEqual(["保暖内层 + 毛衣", "厚羽绒服", "手套 · 帽子 · 围巾", "防雪防滑靴", "保湿霜 · 唇膏"]);
  });

  test("a mild spring trip gets a light jacket; rain adds rain gear", () => {
    expect(labels([day("东京", 11, 19)])).toEqual(["长袖 · 薄针织", "轻外套"]);
    expect(labels([day("伦敦", 9, 15, "Light rain", 70)])).toEqual(["长袖 + 毛衣 / 卫衣", "轻外套", "不怕湿的鞋", "雨具"]);
  });

  test("a warm trip with cool evenings suggests a spare thin layer only", () => {
    const items = buildPackingAdvice([day("洛杉矶", 17, 27)]);
    expect(items.map((i) => `${i.label}:${i.level}`)).toEqual(["短袖为主:essential", "薄外套（备用）:conditional"]);
  });

  test("cities far apart in temperature are listed side by side", () => {
    const items = buildPackingAdvice([day("魁北克城", -8, -1), day("芝加哥", 14, 24)]);
    const got = items.map((i) => i.label);
    expect(got).toContain("分层穿");
    expect(items.find((i) => i.label === "各地气温不同")?.detail).toBe("魁北克城 -8 ~ -1°C；芝加哥 14 ~ 24°C");
  });

  test("with no forecast it says to decide later instead of guessing a season", () => {
    expect(buildPackingAdvice([])).toEqual(prePackingAdvice());
    expect(buildPackingAdvice([{ city: "X", low: null, high: null, summary: "Sunny", precipitationChance: null }])).toEqual(prePackingAdvice());
  });
});

// What to wear and pack, from the forecast for the days and cities of a
// trip. Temperatures come in °C (as weather snapshots are stored) and are
// written in the unit the owner reads. Pure.

import { temp, tempValue, tr } from "./i18n";

export type PackDay = {
  city: string;
  high: number | null;
  low: number | null;
  summary: string | null;
  precipitationChance: number | null;
};

export type PackItem = { label: string; detail: string; level: "essential" | "conditional" | "tip" };

const SNOW_RE = /snow|blizzard|flurr|sleet|雪/i;
const RAIN_RE = /rain|shower|drizzle|thunder|storm|雨/i;

// Before a forecast reaches the trip there is nothing to base clothing on:
// say so rather than guess a season.
export function prePackingAdvice(): PackItem[] {
  return [
    { label: tr("How warm to dress", "衣物厚度"), detail: tr("Decide 3 days before departure, from the forecast highs and lows", "出发前 3 天按预报的最高 / 最低气温确定"), level: "essential" },
    { label: tr("Rain gear", "雨具"), detail: tr("Bring a folding umbrella or a rain jacket if rain is forecast", "预报有降水时带折叠伞或防水外套"), level: "tip" },
  ];
}

export function buildPackingAdvice(days: PackDay[]): PackItem[] {
  const lows = days.map((d) => d.low ?? d.high).filter((v): v is number => v != null);
  const highs = days.map((d) => d.high ?? d.low).filter((v): v is number => v != null);
  if (lows.length === 0 || highs.length === 0) return prePackingAdvice();
  const minLow = Math.round(Math.min(...lows));
  const maxHigh = Math.round(Math.max(...highs));
  const snow = days.some((d) => SNOW_RE.test(d.summary ?? ""));
  const rain = days.some((d) => RAIN_RE.test(d.summary ?? "") || (d.precipitationChance ?? 0) >= 50);
  const items: PackItem[] = [];

  // What goes next to the skin follows the warmest part of the day.
  if (maxHigh >= 30) {
    items.push({ label: tr("T-shirts · breathable clothes", "短袖 · 透气衣物"), detail: tr(`High around ${temp(maxHigh)} · short sleeves, shorts or light trousers in quick-drying fabric`, `最高约 ${temp(maxHigh)} · 短袖、短裤或薄长裤，选透气速干的面料`), level: "essential" });
  } else if (maxHigh >= 24) {
    items.push({ label: tr("Mostly T-shirts", "短袖为主"), detail: tr(`High around ${temp(maxHigh)} · short sleeves + light trousers`, `最高约 ${temp(maxHigh)} · 短袖 + 薄长裤`), level: "essential" });
  } else if (maxHigh >= 16) {
    items.push({ label: tr("Long sleeves · light knitwear", "长袖 · 薄针织"), detail: tr(`High around ${temp(maxHigh)} · long-sleeved T-shirt or a thin sweater`, `最高约 ${temp(maxHigh)} · 长袖 T 恤或薄针织衫`), level: "essential" });
  } else if (maxHigh >= 8) {
    items.push({ label: tr("Long sleeves + sweater", "长袖 + 毛衣 / 卫衣"), detail: tr(`High around ${temp(maxHigh)} · add a warm middle layer`, `最高约 ${temp(maxHigh)} · 中间加一层保暖`), level: "essential" });
  } else {
    items.push({ label: tr("Thermal layer + sweater", "保暖内层 + 毛衣"), detail: tr(`High around ${temp(maxHigh)} · thermal underwear + fleece or sweater, easy to take off indoors`, `最高约 ${temp(maxHigh)} · 保暖内衣 + 抓绒或毛衣，进室内方便脱`), level: "essential" });
  }

  // The outer layer follows the coldest part.
  if (minLow <= -10) {
    items.push({ label: tr("Heavy down coat", "厚羽绒服"), detail: tr(`Low around ${temp(minLow)} · long down or heavily padded coat; a light one is not enough`, `最低约 ${temp(minLow)} · 长款羽绒或厚棉服，轻薄款不够`), level: "essential" });
  } else if (minLow <= 0) {
    items.push({ label: tr("Down jacket / heavy coat", "羽绒服 / 厚外套"), detail: tr(`Low around ${temp(minLow)} · down jacket or heavy coat`, `最低约 ${temp(minLow)} · 羽绒或厚大衣`), level: "essential" });
  } else if (minLow <= 8) {
    items.push({ label: tr("Warm jacket", "保暖外套"), detail: tr(`Low around ${temp(minLow)} · coat, thick jacket or light down`, `最低约 ${temp(minLow)} · 大衣、厚夹克或薄羽绒`), level: "essential" });
  } else if (minLow <= 15) {
    items.push({ label: tr("Light jacket", "轻外套"), detail: tr(`Low around ${temp(minLow)} · windbreaker, jacket or cardigan for mornings and evenings`, `最低约 ${temp(minLow)} · 风衣、夹克或针织开衫，早晚加上`), level: "essential" });
  } else if (minLow <= 20) {
    items.push({ label: tr("Thin layer (spare)", "薄外套（备用）"), detail: tr(`Mornings and evenings around ${temp(minLow)} · a light cardigan, also handy with air conditioning`, `早晚约 ${temp(minLow)} · 一件薄开衫或防晒衫，空调房也用得上`), level: "conditional" });
  }

  if (minLow <= 2) {
    items.push({ label: tr("Gloves · hat · scarf", "手套 · 帽子 · 围巾"), detail: tr("Useful whenever you are outside for long", "户外时间长时都用得上"), level: "essential" });
  } else if (minLow <= 8) {
    items.push({ label: tr("Scarf / thin gloves", "围巾 / 薄手套"), detail: tr("For windy mornings and evenings", "早晚风大时备用"), level: "conditional" });
  }

  if (snow) {
    items.push({ label: tr("Waterproof snow boots", "防雪防滑靴"), detail: tr("Snow in the forecast · waterproof with good grip, plus spare thick socks", "预报有雪 · 防水防滑，多备一双厚袜"), level: "essential" });
  } else if (minLow <= 0) {
    items.push({ label: tr("Warm shoes with good grip", "防滑保暖的鞋"), detail: tr("There may be ice on the ground", "路面可能结冰"), level: "essential" });
  } else if (rain) {
    items.push({ label: tr("Shoes that can get wet", "不怕湿的鞋"), detail: tr("Rain in the forecast · waterproof shoes or a spare pair", "预报有雨 · 防水鞋或多带一双替换"), level: "conditional" });
  }
  if (rain) items.push({ label: tr("Rain gear", "雨具"), detail: tr("Rain in the forecast · folding umbrella or waterproof layer", "预报有雨 · 折叠伞或防水外层"), level: "conditional" });

  if (maxHigh >= 28) {
    items.push({ label: tr("Sun protection", "防晒"), detail: tr("Hat, sunglasses, sunscreen; carry water", "帽子、墨镜、防晒霜；随身带水"), level: maxHigh >= 30 ? "essential" : "conditional" });
  }
  if (maxHigh - minLow >= 15) {
    items.push({ label: tr("Dress in layers", "分层穿"), detail: tr(`From ${tempValue(minLow)} to ${temp(maxHigh)} during the trip, a wide range · bring thin layers you can add and remove`, `行程内气温约 ${tempValue(minLow)} ~ ${temp(maxHigh)}，温差大 · 多带可增减的薄层`), level: "tip" });
  }
  if (minLow <= 0) items.push({ label: tr("Moisturizer · lip balm", "保湿霜 · 唇膏"), detail: tr("The air is cold and dry", "空气干冷"), level: "tip" });

  // Cities far apart in temperature: say which is which.
  const byCity = new Map<string, { low: number; high: number }>();
  for (const d of days) {
    const low = d.low ?? d.high;
    const high = d.high ?? d.low;
    if (low == null || high == null || !d.city) continue;
    const cur = byCity.get(d.city);
    byCity.set(d.city, cur ? { low: Math.min(cur.low, low), high: Math.max(cur.high, high) } : { low, high });
  }
  if (byCity.size >= 2) {
    const cityHighs = [...byCity.values()].map((v) => v.high);
    if (Math.max(...cityHighs) - Math.min(...cityHighs) >= 10) {
      const line = [...byCity.entries()].map(([city, v]) => tr(`${city} ${tempValue(v.low)} to ${temp(v.high)}`, `${city} ${tempValue(v.low)} ~ ${temp(v.high)}`)).join(tr("; ", "；"));
      items.push({ label: tr("Different weather in each city", "各地气温不同"), detail: line, level: "tip" });
    }
  }
  return items;
}

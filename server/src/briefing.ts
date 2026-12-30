// What Muse tells the traveller before a trip starts: when the first leg
// leaves, which documents and cards to bring, the weather and what to wear,
// and what is still not booked. The plan in the app is for the user to look
// at; this is the part that comes to them, in the daily message. Pure.
import { datePartOf, daysBetweenYmd, fmtDate, isValidYmd, timePartOf } from "./dates";
import { isTransportType } from "./identity";
import { temp, tempValue, tr } from "./i18n";
import type { PackItem } from "./packing";
import { missingWhat } from "./reminders";

export type BriefingSegment = { type: string; title: string; startAt: string; detailText: string; alertText: string | null; isPlan: boolean; status: string };
export type BriefingWeather = { city: string; days: Array<{ date: string | null; high: number | null; low: number | null; summary: string | null; precipitationChance: number | null }> };
export type BriefingTrip = { title: string; startDate: string; segments: BriefingSegment[]; weather: BriefingWeather[]; packing: PackItem[] };

/** Told twice: with a few days to go, and the day before. */
export type BriefingStage = "ahead" | "eve";

const AHEAD_DAYS = 3;
const MAX_UNBOOKED = 5;
const RAIN_RE = /rain|shower|drizzle|thunder|storm|雨/i;
const SNOW_RE = /snow|sleet|blizzard|flurr|雪/i;
const DEPOSIT_RE = /押金|deposit/i;
const NO_DEPOSIT_RE = /无需押金|无须押金|不需要?押金|免押金|不收押金|无押金|no\s+(?:security\s+)?deposit|without\s+(?:a\s+)?deposit/i;

/** Which telling is due, given what has been told and when. One asked for
 *  again on the day it was told is told again: the first may not have
 *  reached the user. On the morning itself, only if the eve was missed. */
export function stageDue(startDate: string, today: string, told: Partial<Record<BriefingStage, string>>): BriefingStage | null {
  if (!isValidYmd(startDate)) return null;
  const days = daysBetweenYmd(today, startDate);
  const open = (stage: BriefingStage): boolean => told[stage] == null || told[stage] === today;
  if (days >= 2 && days <= AHEAD_DAYS) return open("ahead") ? "ahead" : null;
  if (days === 0 || days === 1) return open("eve") ? "eve" : null;
  return null;
}

function documents(booked: BriefingSegment[]): string {
  const bring = [tr("passport or ID (and a visa if this trip needs one)", "护照或身份证（需要签证的话一并带上）")];
  if (booked.some((s) => s.type === "car")) bring.push(tr("driver's license and the card you booked the car with", "驾照和租车时用的信用卡"));
  const deposit = booked.find((s) => s.type === "hotel" && `${s.alertText ?? ""}·${s.detailText}`.split(/[·•;；。\n]/).some((c) => DEPOSIT_RE.test(c) && !NO_DEPOSIT_RE.test(c)));
  if (deposit) bring.push(tr(`a credit card for the deposit at ${deposit.title}`, `交押金用的信用卡（${deposit.title}）`));
  return bring.join(tr("; ", "；"));
}

function weatherLine(places: BriefingWeather[]): string {
  const parts: string[] = [];
  for (const p of places) {
    const lows = p.days.map((d) => d.low ?? d.high).filter((v): v is number => v != null);
    const highs = p.days.map((d) => d.high ?? d.low).filter((v): v is number => v != null);
    if (lows.length === 0 || highs.length === 0) continue;
    const dated = p.days.filter((d) => d.date && isValidYmd(d.date));
    const snowy = dated.filter((d) => SNOW_RE.test(d.summary ?? ""));
    const rainy = dated.filter((d) => !snowy.includes(d) && (RAIN_RE.test(d.summary ?? "") || (d.precipitationChance ?? 0) >= 50));
    const on = (days: typeof dated): string => days.map((d) => fmtDate(d.date as string)).join(tr(", ", "、"));
    const range = tr(`${p.city} ${tempValue(Math.round(Math.min(...lows)))} to ${temp(Math.round(Math.max(...highs)))}`, `${p.city} ${tempValue(Math.round(Math.min(...lows)))} ~ ${temp(Math.round(Math.max(...highs)))}`);
    parts.push(
      range +
        (snowy.length > 0 ? tr(`, snow likely on ${on(snowy)}`, `，${on(snowy)}可能下雪`) : "") +
        (rainy.length > 0 ? tr(`, rain likely on ${on(rainy)}`, `，${on(rainy)}可能下雨`) : ""),
    );
  }
  return parts.join(tr("; ", "；"));
}

export function briefingLines(trip: BriefingTrip, today: string): string[] {
  const days = daysBetweenYmd(today, trip.startDate);
  const live = trip.segments.filter((s) => s.status !== "cancelled");
  const booked = live.filter((s) => s.type !== "gap" && !s.isPlan).sort((a, b) => (a.startAt < b.startAt ? -1 : 1));
  const firstDay = booked.filter((s) => datePartOf(s.startAt) === trip.startDate);
  const first = firstDay.find((s) => isTransportType(s.type)) ?? firstDay[0];
  const when = days === 0 ? tr("Leaving today", "今天出发") : days === 1 ? tr("Leaving tomorrow", "明天出发") : tr(`Leaving in ${days} days`, `${days} 天后出发`);
  const lines = [tr(`[${when}: ${trip.title}]`, `【${when} · ${trip.title}】`)];
  if (first) {
    const time = timePartOf(first.startAt);
    lines.push(tr(`· First: ${fmtDate(trip.startDate)}${time ? ` ${time}` : ""} ${first.title}`, `· 第一站：${fmtDate(trip.startDate)}${time ? ` ${time}` : ""} ${first.title}`));
  }
  lines.push(tr(`· Documents: ${documents(booked)}`, `· 证件：${documents(booked)}`));
  const weather = weatherLine(trip.weather);
  if (weather) {
    lines.push(tr(`· Weather: ${weather}`, `· 天气：${weather}`));
    const wear = trip.packing.filter((p) => p.level !== "tip").map((p) => p.label);
    if (wear.length > 0) lines.push(tr(`· Bring: ${wear.join(", ")}`, `· 要带：${wear.join("、")}`));
  }
  const unbooked = live.filter((s) => (s.type === "gap" || s.isPlan) && datePartOf(s.startAt) >= today).sort((a, b) => (a.startAt < b.startAt ? -1 : 1));
  if (unbooked.length > 0) {
    const names = unbooked.slice(0, MAX_UNBOOKED).map((s) => tr(`${missingWhat(s.title)} (${fmtDate(datePartOf(s.startAt))})`, `${missingWhat(s.title)}（${fmtDate(datePartOf(s.startAt))}）`));
    if (unbooked.length > MAX_UNBOOKED) names.push(tr(`and ${unbooked.length - MAX_UNBOOKED} more`, `另有 ${unbooked.length - MAX_UNBOOKED} 项`));
    lines.push(tr(`· Not booked yet: ${names.join("; ")}`, `· 还没订：${names.join("；")}`));
  }
  return lines;
}

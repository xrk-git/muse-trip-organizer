// Price parsing + confirmed-cost totals, shared by the app and the PDF.
//
// Rules (same everywhere a total is shown):
// - Only booked segments count. Plan segments (isPlan) carry estimates such
//   as "估算 $80–250" or "估算 · 总预算 $3000" and are never part of confirmed.
// - The amount is the number next to the FIRST currency marker, so
//   "USD $263.40(paid with 26,340 points · cash $0)" is 263.40 USD and
//   "2 晚 · USD $300" is 300 USD — not the first number in the text.
// - Thousands separators and decimal commas are both understood:
//   "1,234.56", "1.234,56", "425,50 $", "1 234,56 $", "¥3,000".
// - Totals are kept per currency and never added across currencies.
// - A round-trip / multi-leg total ("total") carried by several legs of the
//   same booking is counted once.

import { tr } from "./i18n";

export type Price = { amount: number; currency: string };
export type MoneyTotals = Map<string, number>;

// Longest tokens first so "CA$" / "US$" win over a bare "$".
const MARKER_RE = /US\$|USD|CA\$|CAD|C\$|EUR|€|GBP|£|JPY|CNY|RMB|¥|元|\$/;
const NUMBER = String.raw`(\d{1,3}(?:[   ]\d{3})+(?:[.,]\d{1,2})?|\d[\d,.]*\d|\d)`;
const NUMBER_AFTER_RE = new RegExp(String.raw`^[  ]*\$?[  ]*` + NUMBER);
const NUMBER_BEFORE_RE = new RegExp(NUMBER + String.raw`[  ]*$`);
const FIRST_NUMBER_RE = new RegExp(NUMBER);

function currencyOf(marker: string): string {
  switch (marker) {
    case "US$":
    case "USD":
    case "$":
      // Bare "$" is read as US dollars; other dollars are written with their code.
      return "USD";
    case "CA$":
    case "CAD":
    case "C$":
      return "CAD";
    case "EUR":
    case "€":
      return "EUR";
    case "GBP":
    case "£":
      return "GBP";
    case "JPY":
      return "JPY";
    case "CNY":
    case "RMB":
    case tr("yuan", "元"):
      return "CNY";
    default:
      // "¥" alone is ambiguous (yen / yuan): kept as its own bucket.
      return "¥";
  }
}

function parseNumberToken(token: string): number | null {
  let t = token.replace(/[   ]/g, "");
  const lastComma = t.lastIndexOf(",");
  const lastDot = t.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    // Whichever separator comes last is the decimal point.
    t = lastComma > lastDot ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  } else if (lastComma >= 0) {
    const decimals = t.length - lastComma - 1;
    const commas = (t.match(/,/g) ?? []).length;
    // "425,50" is a decimal comma; "3,000" / "26,340" are thousands.
    t = commas === 1 && (decimals === 1 || decimals === 2) ? t.replace(",", ".") : t.replace(/,/g, "");
  } else if (lastDot >= 0 && (t.match(/\./g) ?? []).length > 1) {
    // "1.234.567" — dots as thousands separators.
    t = t.replace(/\./g, "");
  }
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function parsePrice(priceText: string | null | undefined): Price | null {
  if (!priceText) return null;
  const text = priceText.trim();
  if (!text) return null;
  const m = MARKER_RE.exec(text);
  if (m) {
    const marker = m[0];
    const currency = currencyOf(marker);
    const after = text.slice(m.index + marker.length);
    const before = text.slice(0, m.index);
    // "元" is written after the number ("300元"); everything else before it.
    const tryAfter = () => {
      const a = NUMBER_AFTER_RE.exec(after);
      return a?.[1] != null ? parseNumberToken(a[1]) : null;
    };
    const tryBefore = () => {
      const b = NUMBER_BEFORE_RE.exec(before);
      return b?.[1] != null ? parseNumberToken(b[1]) : null;
    };
    const amount = marker === "元" ? (tryBefore() ?? tryAfter()) : (tryAfter() ?? tryBefore());
    return amount != null ? { amount, currency } : null;
  }
  // No currency marker at all: a points / miles figure ("26,340 积分") is not
  // money; otherwise the first number, read as US dollars.
  if (/积分|里程|points?\b|miles?\b|avios/i.test(text)) return null;
  const f = FIRST_NUMBER_RE.exec(text);
  if (!f?.[1]) return null;
  const amount = parseNumberToken(f[1]);
  return amount != null ? { amount, currency: "USD" } : null;
}

export type PricedSegmentLike = { priceText: string | null; bookingRef: string | null; title: string; isPlan?: boolean | null };

export function confirmedTotals(segments: ReadonlyArray<PricedSegmentLike>): MoneyTotals {
  const counted = new Set<string>();
  const totals: MoneyTotals = new Map();
  for (const s of segments) {
    if (s.isPlan) continue;
    const p = parsePrice(s.priceText);
    if (!p) continue;
    if (s.priceText && /总价|\btotal\b/i.test(s.priceText)) {
      const key = `${s.bookingRef ?? s.title}|${p.currency}|${p.amount}`;
      if (counted.has(key)) continue;
      counted.add(key);
    }
    totals.set(p.currency, (totals.get(p.currency) ?? 0) + p.amount);
  }
  return totals;
}

export function hasTotal(totals: MoneyTotals): boolean {
  for (const v of totals.values()) if (v > 0) return true;
  return false;
}

const PREFIX: Record<string, string> = { USD: "US$", CAD: "CA$", EUR: "€", GBP: "£", JPY: "JP¥", CNY: "CN¥", "¥": "¥" };

function fmtAmount(amount: number, currency: string, alone: boolean): string {
  const digits = currency === "JPY" ? 0 : 2;
  const num = amount.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  // A lone USD total keeps the familiar "$1,234.56".
  if (currency === "USD" && alone) return `$${num}`;
  return `${PREFIX[currency] ?? `${currency} `}${num}`;
}

// "$1,674.50" for one currency; "US$1,674.50 + CA$85.00" for several.
// USD first, then the other currencies alphabetically. "—" when empty.
export function formatTotals(totals: MoneyTotals): string {
  const entries = [...totals.entries()].filter(([, v]) => v > 0);
  if (entries.length === 0) return "—";
  entries.sort((a, b) => (a[0] === "USD" ? -1 : b[0] === "USD" ? 1 : a[0].localeCompare(b[0])));
  const alone = entries.length === 1;
  return entries.map(([cur, v]) => fmtAmount(v, cur, alone)).join(" + ");
}

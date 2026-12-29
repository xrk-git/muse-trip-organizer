// PDF export for Trip Organizer — renders one trip into a designed A4 document and
// returns it as a real .pdf blob; the caller shows it in-page and saves it
// from a user tap (the shell webview swallows synthetic download clicks).
//
// Why canvas pages: the document is heavy on Chinese text, and a PDF with
// no embedded CJK font cannot render it. Each A4 page is therefore drawn
// with the device's own fonts onto a canvas, rasterised to JPEG, and the
// pages are assembled into a minimal, valid PDF by hand. Photos and the
// per-day static maps are embedded as images the same way. Everything is
// derived from the trip's stored rows — nothing is trip-specific.
import { staticMapUrl } from "./maps";
import { confirmedTotals, formatTotals, hasTotal } from "./money";
import { locale, monthDay, plural, tr, weekdayName } from "./i18n";

// ---------- data shapes (structural mirrors of the API responses) ----------
export interface PdfVoucher {
  label: string;
}
export interface PdfSegment {
  id: number;
  type: string;
  title: string;
  subtitle: string;
  startAt: string;
  dateLabel: string;
  startLabel: string;
  endLabel: string;
  address: string | null;
  bookingRef: string | null;
  provider: string;
  priceText: string | null;
  detailText: string;
  alertText: string | null;
  userNote: string | null;
  isPlan: boolean;
  vouchers: PdfVoucher[];
}
export interface PdfChecklistItem {
  id: number;
  label: string;
  detail: string;
  dueLabel: string;
  category: string;
  isDone: boolean;
}
export interface PdfTrip {
  id: number;
  title: string;
  startDate: string;
  endDate: string;
  summary: string;
  status: string;
  origin: string;
  destinations: string[];
  partySize: number;
  segments: PdfSegment[];
  checklist: PdfChecklistItem[];
}
export interface PdfGuideStop {
  id: number;
  slot: string;
  kind: string;
  isAlt: boolean;
  name: string;
  nameZh: string;
  highlight: string;
  stayLabel: string;
  travelFromPrev: string;
  rating: number | null;
  ratingCount: number | null;
  priceText: string | null;
  signature: string;
  needsReservation: boolean | null;
  address: string | null;
  locality: string;
  lat: number | null;
  lng: number | null;
  imageUrl: string | null;
  imageSource: string;
  isFeatured: boolean;
  eventStartDate: string | null;
  eventEndDate: string | null;
}
export interface PdfGuideDay {
  id: number;
  date: string;
  dateLabel: string;
  cityLabel: string;
  theme: string;
  weatherNote: string | null;
  stops: PdfGuideStop[];
}
export interface PdfGuide {
  status: string;
  prefs: { partySize: number } | null;
  days: PdfGuideDay[];
}

// ---------- palette (print-friendly, restrained editorial scheme) ----------
// Warm ivory paper, deep warm near-black ink, one deep accent (forest
// green), and a whisper of matte bronze for hairlines and dots only. No
// large tinted fills: separation comes from whitespace and thin rules, so
// the document stays calm in colour and in black-and-white print.
const INK = "#211c15";
const DIM = "#71665a";
const FAINT = "#a79b88";
const ACCENT = "#14362a";
const PAPER = "#fdfbf6";
const BORDER = "#ddd3bf";
const HAIRLINE = "#eae2d0";
const WARM_GRAY = "#f3efe6";
const GOLD = "#a07e4b";
const GOLD_DARK = "#84663a";

const SERIF = `"Iowan Old Style", Palatino, "Palatino Linotype", Georgia, "Songti SC", "STSong", serif`;
const SANS = `-apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif`;

// ---------- page geometry (A4 points) ----------
const PW = 595.28;
const PH = 841.89;
const MARGIN = 46;
const CW = PW - MARGIN * 2;
const SCALE = 2;
const FOOTER_Y = PH - 30;
const CONTENT_BOTTOM = PH - 52;

// ---------- small helpers ----------
function fmtYmd(ymd: string): string {
  const [y = "", m = "", d = ""] = ymd.split("-");
  return tr(`${monthDay(Number(m), Number(d))}, ${y}`, `${y}年${Number(m)}月${Number(d)}日`);
}
function daysInclusive(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00`).getTime();
  const b = new Date(`${to}T00:00:00`).getTime();
  return Math.max(1, Math.round((b - a) / 86400000) + 1);
}
function splitPriceText(priceText: string): { main: string; note: string | null } {
  const text = priceText.trim();
  const parenIdx = text.indexOf("（");
  if (parenIdx > 0) {
    const main = text.slice(0, parenIdx).trim();
    let note = text.slice(parenIdx + 1).trim();
    if (note.endsWith("）")) note = note.slice(0, -1).trim();
    return { main, note: note || null };
  }
  const halfParenIdx = text.indexOf("(");
  if (halfParenIdx > 0 && text.endsWith(")")) {
    return { main: text.slice(0, halfParenIdx).trim(), note: text.slice(halfParenIdx + 1, -1).trim() || null };
  }
  const dotIdx = text.indexOf(" · ");
  if (dotIdx > 0) {
    return { main: text.slice(0, dotIdx).trim(), note: text.slice(dotIdx + 3).trim() || null };
  }
  return { main: text, note: null };
}
// Same rule as the app (money.ts): booked segments only — plan estimates
// never count as confirmed — per currency, a round-trip total counted once.
function tripTotalText(trip: PdfTrip): string | null {
  const totals = confirmedTotals(trip.segments);
  return hasTotal(totals) ? formatTotals(totals) : null;
}
// Local calendar date (the PDF is generated on the user's device; a UTC
// date would read as tomorrow every evening in the Americas).
function localYmd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function planStatusLabel(status: string): string {
  return status === "planning" ? tr("Planning", "规划中") : status === "partial" ? tr("Partly booked", "预订中") : tr("Confirmed", "已确认");
}
function buildRoute(trip: PdfTrip): string {
  const fromSummary = trip.summary.split("·")[0]?.trim() ?? "";
  if (fromSummary.includes("→")) return fromSummary;
  const parts: string[] = [];
  const push = (v: string) => {
    const t = v.trim();
    if (t && !parts.includes(t)) parts.push(t);
  };
  if (trip.origin) push(trip.origin);
  for (const d of trip.destinations) push(d);
  if (parts.length > 1) return parts.join(" → ");
  for (const s of trip.segments) {
    if (s.type === "hotel") push(s.title.replace(/^Hotel\s+/i, "").replace(/\s+·.*$/, ""));
    else if (s.type === "flight" && s.title.includes("→")) push((s.title.split("→")[1] ?? "").trim());
  }
  if (parts.length > 0) return parts.join(" → ");
  return fromSummary || trip.title;
}
function sanitizeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim() || tr("Trip", "旅行");
}

// ---------- image loading (bytes must be readable: fetch → blob URL) ----------
// Blob URLs created for loaded images are collected in `created` and
// released by the caller once the PDF is assembled.
async function loadImage(url: string, created: Set<string>): Promise<HTMLImageElement | null> {
  const fromSrc = (src: string, cors: boolean): Promise<HTMLImageElement | null> =>
    new Promise((resolve) => {
      const img = new Image();
      if (cors) img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = src;
    });
  try {
    const res = await fetch(url);
    if (res.ok) {
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const img = await fromSrc(objUrl, false);
      if (img) {
        created.add(objUrl);
        return img;
      }
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    // fall through to direct loads
  }
  const corsImg = await fromSrc(url, true);
  if (corsImg) return corsImg;
  const plain = await fromSrc(url, false);
  if (!plain) return null;
  // A plain cross-origin load taints the page canvas; only keep it when a
  // probe canvas stays readable.
  try {
    const probe = document.createElement("canvas");
    probe.width = 8;
    probe.height = 8;
    const pctx = probe.getContext("2d");
    if (!pctx) return null;
    pctx.drawImage(plain, 0, 0, 8, 8);
    void probe.toDataURL();
    return plain;
  } catch {
    return null;
  }
}

function staticMapUrlForDay(day: PdfGuideDay): string | null {
  const stops = day.stops.filter((s) => s.lat != null && s.lng != null);
  if (stops.length === 0) return null;
  const lat = stops.reduce((sum, s) => sum + (s.lat ?? 0), 0) / stops.length;
  const lng = stops.reduce((sum, s) => sum + (s.lng ?? 0), 0) / stops.length;
  const latSpan = Math.max(...stops.map((s) => s.lat ?? 0)) - Math.min(...stops.map((s) => s.lat ?? 0));
  const lngSpan = Math.max(...stops.map((s) => s.lng ?? 0)) - Math.min(...stops.map((s) => s.lng ?? 0));
  const span = Math.max(latSpan, lngSpan);
  const zoom = span > 5 ? 6 : span > 2 ? 8 : span > 1 ? 9 : span > 0.5 ? 10 : span > 0.2 ? 11 : span > 0.08 ? 12 : span > 0.03 ? 13 : 14;
  return staticMapUrl({
    center: { lat, lng },
    zoom,
    width: 1006,
    height: 452,
    language: locale().lang,
    markers: stops.map((s) => ({ lat: s.lat ?? 0, lng: s.lng ?? 0 })),
  });
}

// ---------- text wrapping (CJK-aware) ----------
function isBreakable(ch: string): boolean {
  return ch === " " || /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) || "·：、，。；—→/）)】」".includes(ch);
}
function wrapLines(g: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    if (!para) {
      lines.push("");
      continue;
    }
    let line = "";
    let lastBreak = -1;
    const chars = [...para];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i] ?? "";
      line += ch;
      if (isBreakable(ch)) lastBreak = line.length;
      if (g.measureText(line).width > maxW && line.length > 1) {
        let cut = lastBreak > 0 && lastBreak < line.length ? lastBreak : line.length - 1;
        if (cut <= 0) cut = line.length - 1;
        lines.push(line.slice(0, cut).replace(/\s+$/u, ""));
        line = line.slice(cut).replace(/^\s+/u, "");
        lastBreak = -1;
        for (let j = 0; j < line.length; j += 1) {
          const c = line[j] ?? "";
          if (isBreakable(c)) lastBreak = j + 1;
        }
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

// ---------- page painter ----------
class Painter {
  pages: HTMLCanvasElement[] = [];
  private g: CanvasRenderingContext2D | null = null;
  y = MARGIN;
  private tripTitle: string;

  constructor(tripTitle: string) {
    this.tripTitle = tripTitle;
  }

  get ctx(): CanvasRenderingContext2D {
    if (!this.g) throw new Error("page not started");
    return this.g;
  }
  get pageCount(): number {
    return this.pages.length;
  }

  newPage(withHeader = true): void {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(PW * SCALE);
    canvas.height = Math.round(PH * SCALE);
    const g = canvas.getContext("2d");
    if (!g) throw new Error("canvas unavailable");
    g.scale(SCALE, SCALE);
    g.fillStyle = PAPER;
    g.fillRect(0, 0, PW, PH);
    this.g = g;
    this.pages.push(canvas);
    this.y = MARGIN;
    if (withHeader && this.pages.length > 1) {
      g.fillStyle = FAINT;
      g.font = `8.5px ${SANS}`;
      g.textBaseline = "alphabetic";
      g.fillText(this.tripTitle, MARGIN, 30);
      const right = tr("T R A V E L   I T I N E R A R Y", "旅 行 行 程 单");
      g.fillText(right, PW - MARGIN - g.measureText(right).width, 30);
      g.strokeStyle = HAIRLINE;
      g.lineWidth = 0.75;
      g.beginPath();
      g.moveTo(MARGIN, 38);
      g.lineTo(PW - MARGIN, 38);
      g.stroke();
      g.fillStyle = GOLD;
      g.fillRect(MARGIN, 37.6, 26, 1.1);
      this.y = 58;
    }
  }

  drawFooters(): void {
    const total = this.pages.length;
    this.pages.forEach((canvas, i) => {
      if (i === 0) return;
      const g = canvas.getContext("2d");
      if (!g) return;
      // The page context already carries the SCALE transform from newPage();
      // scaling again here would push the footer off the page entirely.
      g.save();
      g.strokeStyle = HAIRLINE;
      g.lineWidth = 0.75;
      g.beginPath();
      g.moveTo(MARGIN, FOOTER_Y - 13);
      g.lineTo(PW - MARGIN, FOOTER_Y - 13);
      g.stroke();
      g.fillStyle = FAINT;
      g.font = `8px ${SANS}`;
      g.fillText(tr("Trip Organizer · Travel itinerary", "行囊 · 旅行行程单"), MARGIN, FOOTER_Y);
      const label = `${i + 1} / ${total}`;
      g.fillText(label, PW - MARGIN - g.measureText(label).width, FOOTER_Y);
      g.restore();
    });
  }

  ensure(h: number): void {
    if (this.y + h > CONTENT_BOTTOM) this.newPage();
  }
  gap(h: number): void {
    this.y += h;
  }

  setFont(size: number, weight: number, family: string = SANS): void {
    this.ctx.font = `${weight} ${size}px ${family}`;
  }
  measure(text: string, size: number, weight: number, family: string = SANS): number {
    this.setFont(size, weight, family);
    return this.ctx.measureText(text).width;
  }
  lines(text: string, size: number, weight: number, maxW: number, family: string = SANS): string[] {
    this.setFont(size, weight, family);
    return wrapLines(this.ctx, text, maxW);
  }

  /** Wrapped text block; advances y. Returns the height used. */
  text(
    text: string,
    opts: { size?: number; weight?: number; color?: string; family?: string; lh?: number; x?: number; w?: number } = {},
  ): number {
    const size = opts.size ?? 11;
    const weight = opts.weight ?? 400;
    const color = opts.color ?? INK;
    const family = opts.family ?? SANS;
    const lh = opts.lh ?? 1.62;
    const x = opts.x ?? MARGIN;
    const w = opts.w ?? CW;
    const lineH = size * lh;
    const lines = this.lines(text, size, weight, w, family);
    let used = 0;
    for (const line of lines) {
      this.ensure(lineH);
      // ensure() may have switched to a fresh page — always draw through
      // the current context with the font re-applied.
      const g = this.ctx;
      this.setFont(size, weight, family);
      g.fillStyle = color;
      g.textBaseline = "alphabetic";
      g.fillText(line, x, this.y + size);
      this.y += lineH;
      used += lineH;
    }
    return used;
  }

  rrect(x: number, y: number, w: number, h: number, r: number, fill?: string, stroke?: string): void {
    const g = this.ctx;
    g.beginPath();
    g.moveTo(x + r, y);
    g.lineTo(x + w - r, y);
    g.arcTo(x + w, y, x + w, y + r, r);
    g.lineTo(x + w, y + h - r);
    g.arcTo(x + w, y + h, x + w - r, y + h, r);
    g.lineTo(x + r, y + h);
    g.arcTo(x, y + h, x, y + h - r, r);
    g.lineTo(x, y + r);
    g.arcTo(x, y, x + r, y, r);
    g.closePath();
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    if (stroke) {
      g.strokeStyle = stroke;
      g.lineWidth = 0.75;
      g.stroke();
    }
  }

  hline(x: number, y: number, w: number, color: string = BORDER): void {
    const g = this.ctx;
    g.strokeStyle = color;
    g.lineWidth = 0.75;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + w, y);
    g.stroke();
  }

  sectionTitle(title: string, note?: string): void {
    this.ensure(46);
    const g = this.ctx;
    g.fillStyle = INK;
    this.setFont(18, 700, SERIF);
    g.fillText(title, MARGIN, this.y + 18);
    if (note) {
      const tw = this.measure(title, 18, 700, SERIF);
      g.fillStyle = FAINT;
      this.setFont(9.5, 400, SANS);
      g.fillText(note, MARGIN + tw + 12, this.y + 18);
    }
    this.y += 26;
    g.fillStyle = GOLD;
    g.fillRect(MARGIN, this.y, 26, 1.2);
    this.y += 12;
  }

  /** Small flat label drawn at (x, yTop); returns its width. */
  chip(x: number, yTop: number, label: string, bg: string, fg: string, size = 8.5): number {
    const g = this.ctx;
    this.setFont(size, 600, SANS);
    const w = g.measureText(label).width + 16;
    const h = size + 8;
    this.rrect(x, yTop, w, h, 3, bg, BORDER);
    g.fillStyle = fg;
    g.fillText(label, x + 8, yTop + size + 2);
    return w;
  }

  /** Cover-fit image inside a rounded rect. */
  imageCover(img: HTMLImageElement, x: number, y: number, w: number, h: number, r: number): void {
    const g = this.ctx;
    g.save();
    this.rrect(x, y, w, h, r);
    g.clip();
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    g.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    g.restore();
    this.rrect(x, y, w, h, r, undefined, BORDER);
  }
}

// ---------- cover ----------
function drawCover(p: Painter, trip: PdfTrip, guide: PdfGuide | null): void {
  p.newPage(false);
  const g = p.ctx;
  const route = buildRoute(trip);
  const party = guide?.prefs?.partySize ?? trip.partySize;
  const totalText = tripTotalText(trip);
  const dayCount = daysInclusive(trip.startDate, trip.endDate);
  const segCount = trip.segments.filter((s) => s.type !== "gap").length;
  const centerX = PW / 2;
  const centered = (text: string, yBaseline: number): void => {
    g.textAlign = "center";
    g.fillText(text, centerX, yBaseline);
    g.textAlign = "left";
  };

  // Editorial cover: no colour block — a spaced small label, a bronze rule,
  // the serif title centred in open space, then the route as a hairline
  // strung with dots.
  let y = 92;
  g.fillStyle = GOLD_DARK;
  p.setFont(10, 600, SANS);
  centered(tr("T R I P   O R G A N I Z E R", "行 囊 · 旅 行 行 程 单"), y);
  y += 12;
  g.fillStyle = FAINT;
  p.setFont(8, 400, SANS);
  centered("T R A V E L   I T I N E R A R Y", y + 8);
  y += 26;
  g.fillStyle = GOLD;
  g.fillRect(centerX - 18, y, 36, 1.2);
  y += 44;

  g.fillStyle = INK;
  const titleLines = p.lines(trip.title, 34, 700, CW - 24, SERIF).slice(0, 3);
  p.setFont(34, 700, SERIF);
  for (const line of titleLines) {
    centered(line, y + 32);
    y += 46;
  }
  y += 14;
  g.fillStyle = DIM;
  p.setFont(12.5, 400, SERIF);
  centered(tr(`${fmtYmd(trip.startDate)} — ${fmtYmd(trip.endDate)} · ${dayCount} day${plural(dayCount)}`, `${fmtYmd(trip.startDate)} — ${fmtYmd(trip.endDate)} · ${dayCount} 天`), y + 10);
  y += 42;

  // Route: hairline + dots when the city names fit, centred text otherwise.
  const parts = route.split("→").map((s) => s.trim()).filter(Boolean);
  p.setFont(10.5, 600, SANS);
  const maxLabelW = parts.length > 0 ? Math.max(...parts.map((s) => g.measureText(s).width)) : 0;
  const dotSpacing = parts.length > 1 ? (CW - 72) / (parts.length - 1) : 0;
  if (parts.length >= 2 && parts.length <= 5 && maxLabelW + 10 <= dotSpacing) {
    const x0 = MARGIN + 36;
    const x1 = PW - MARGIN - 36;
    g.strokeStyle = BORDER;
    g.lineWidth = 0.75;
    g.beginPath();
    g.moveTo(x0, y + 6);
    g.lineTo(x1, y + 6);
    g.stroke();
    parts.forEach((name, i) => {
      const cx = x0 + (x1 - x0) * (i / (parts.length - 1));
      g.fillStyle = PAPER;
      g.beginPath();
      g.arc(cx, y + 6, 4.4, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = i === 0 || i === parts.length - 1 ? GOLD : ACCENT;
      g.lineWidth = 1.4;
      g.beginPath();
      g.arc(cx, y + 6, 4.4, 0, Math.PI * 2);
      g.stroke();
      g.fillStyle = INK;
      p.setFont(10.5, 600, SANS);
      g.textAlign = "center";
      g.fillText(name, cx, y + 28);
      g.textAlign = "left";
    });
    y += 44;
  } else if (route) {
    g.fillStyle = INK;
    p.setFont(13, 500, SANS);
    centered(route, y + 12);
    y += 30;
  }

  // Stats: one quiet row divided by hairlines — values in serif, labels
  // small and grey beneath.
  const stats: Array<{ label: string; value: string }> = [
    { label: tr("TRAVELERS", "出 行 人 数"), value: tr(`${party}`, `${party} 人`) },
    { label: tr("STATUS", "旅 行 状 态"), value: planStatusLabel(trip.status) },
    { label: tr("ITEMS", "行 程 段"), value: tr(`${segCount}`, `${segCount} 段`) },
    { label: tr("CONFIRMED COSTS", "已 确 认 费 用"), value: totalText ?? "—" },
  ];
  const statsTop = Math.max(y + 40, 356);
  p.hline(MARGIN, statsTop, CW, BORDER);
  const colW = CW / stats.length;
  stats.forEach((s, i) => {
    const cx = MARGIN + colW * i + colW / 2;
    if (i > 0) {
      g.strokeStyle = HAIRLINE;
      g.lineWidth = 0.75;
      g.beginPath();
      g.moveTo(MARGIN + colW * i, statsTop + 16);
      g.lineTo(MARGIN + colW * i, statsTop + 58);
      g.stroke();
    }
    g.fillStyle = INK;
    // A multi-currency total ("US$… + CA$…") can be wider than its column:
    // step the size down until it fits.
    let valueSize = 16.5;
    while (valueSize > 8 && p.measure(s.value, valueSize, 700, SERIF) > colW - 8) valueSize -= 0.5;
    p.setFont(valueSize, 700, SERIF);
    g.textAlign = "center";
    g.fillText(s.value, cx, statsTop + 36);
    g.fillStyle = FAINT;
    p.setFont(8, 400, SANS);
    g.fillText(s.label, cx, statsTop + 56);
    g.textAlign = "left";
  });
  p.hline(MARGIN, statsTop + 72, CW, BORDER);

  // Day-at-a-glance: two quiet columns over hairline rows.
  let ly = statsTop + 110;
  g.fillStyle = INK;
  p.setFont(14.5, 700, SERIF);
  g.fillText(tr("At a glance", "行程速览"), MARGIN, ly);
  g.fillStyle = GOLD;
  g.fillRect(MARGIN, ly + 9, 26, 1.2);
  ly += 30;
  const byDay = new Map<string, PdfSegment[]>();
  for (const s of trip.segments) {
    const d = s.startAt.slice(0, 10);
    const list = byDay.get(d) ?? [];
    list.push(s);
    byDay.set(d, list);
  }
  const dayDates = [...byDay.keys()].sort();
  const dateColW = 108;
  for (const d of dayDates) {
    const segs = byDay.get(d) ?? [];
    // The day itself: a stay's own label is its whole range and would run
    // into the next column.
    const date = new Date(`${d}T00:00:00`);
    const md = monthDay(date.getMonth() + 1, date.getDate());
    const label = Number.isNaN(date.getTime()) ? d : tr(`${weekdayName(date.getDay())}, ${md}`, `${md} ${weekdayName(date.getDay())}`);
    const titles = segs.map((s) => s.title).join(" · ");
    const wrapped = p.lines(titles, 10, 400, CW - dateColW, SANS).slice(0, 2);
    if (ly + wrapped.length * 15 > PH - 84) break;
    g.fillStyle = INK;
    p.setFont(10.5, 700, SERIF);
    g.fillText(label, MARGIN, ly + 10);
    g.fillStyle = DIM;
    p.setFont(10, 400, SANS);
    wrapped.forEach((wl, i) => {
      g.fillText(wl, MARGIN + dateColW, ly + 10 + i * 15);
    });
    ly += Math.max(1, wrapped.length) * 15 + 7;
    p.hline(MARGIN, ly - 3, CW, HAIRLINE);
    ly += 3;
  }

  g.fillStyle = FAINT;
  p.setFont(8.5, 400, SANS);
  const todayStr = localYmd(new Date());
  centered(tr(`Generated by Trip Organizer from the saved trip · ${fmtYmd(todayStr)}`, `本文件由「行囊」按已保存的行程生成 · ${fmtYmd(todayStr)}`), PH - 38);
}

// ---------- segment block ----------
const SEG_TYPE_LABELS: Record<string, string> = {
  get flight() { return tr("Flight", "航班"); },
  get hotel() { return tr("Hotel", "酒店"); },
  get train() { return tr("Train", "火车"); },
  get bus() { return tr("Bus", "巴士"); },
  get ferry() { return tr("Ferry", "轮渡"); },
  get car() { return tr("Car rental", "租车"); },
  get restaurant() { return tr("Restaurant", "餐厅"); },
  get activity() { return tr("Activity", "活动"); },
  get manual() { return tr("Transport", "交通"); },
  get gap() { return tr("Missing", "待补充"); },
};

function drawSegment(p: Painter, seg: PdfSegment): void {
  const isGap = seg.type === "gap";
  const status = seg.isPlan ? tr("Planned", "规划") : isGap ? tr("Missing", "待补充") : tr("Booked", "已预订");
  const chipBg = WARM_GRAY;
  const chipFg = isGap ? INK : seg.isPlan ? DIM : ACCENT;
  const padX = 16;
  const innerW = CW - padX - 8;
  const titleSize = 13;
  const titleW = innerW - 52;
  const titleLines = p.lines(seg.title, titleSize, 700, titleW, SERIF);
  const meta: Array<{ text: string; color: string; size: number; weight: number }> = [];
  if (seg.startLabel) meta.push({ text: seg.startLabel, color: INK, size: 10.5, weight: 600 });
  if (seg.endLabel) meta.push({ text: seg.endLabel, color: DIM, size: 10.5, weight: 400 });
  const refLine = [seg.provider, seg.bookingRef ? tr(`Ref ${seg.bookingRef}`, `预订号 ${seg.bookingRef}`) : "", seg.subtitle].filter(Boolean).join(" · ");
  if (refLine) meta.push({ text: refLine, color: DIM, size: 10, weight: 400 });
  if (seg.detailText) meta.push({ text: seg.detailText, color: DIM, size: 10, weight: 400 });
  if (seg.address) meta.push({ text: tr(`Address: ${seg.address}`, `地址：${seg.address}`), color: DIM, size: 10, weight: 400 });
  if (seg.alertText) meta.push({ text: tr(`Note: ${seg.alertText}`, `提醒：${seg.alertText}`), color: INK, size: 10, weight: 700 });
  if (seg.userNote) meta.push({ text: tr(`My note: ${seg.userNote}`, `备注：${seg.userNote}`), color: INK, size: 10, weight: 400 });
  if (seg.priceText) {
    const price = splitPriceText(seg.priceText);
    meta.push({ text: price.note ? `${price.main} · ${price.note}` : price.main, color: INK, size: 10.5, weight: 600 });
  }
  const metaHeights = meta.map((m) => p.lines(m.text, m.size, m.weight, innerW).length * m.size * 1.62);
  const titleH = titleLines.length * titleSize * 1.4 + 4;
  const totalH = 10 + titleH + metaHeights.reduce((a, b) => a + b, 0) + 12;
  const pageUsable = CONTENT_BOTTOM - 58;
  const fitsOnePage = totalH <= pageUsable;
  // Keep the whole entry together when it fits on one page; a taller entry
  // flows as plain text rather than splitting across the break.
  if (fitsOnePage) p.ensure(totalH);
  else p.ensure(46);
  const top = p.y;
  const startPage = p.pageCount;
  const g = p.ctx;
  if (fitsOnePage) {
    // Timeline: a hairline with a small dot at the title, and a hairline
    // rule closing the entry — no box, no fill, no side bar.
    const lineX = MARGIN + 3;
    g.strokeStyle = HAIRLINE;
    g.lineWidth = 0.75;
    g.beginPath();
    g.moveTo(lineX, top + 8);
    g.lineTo(lineX, top + totalH - 6);
    g.stroke();
    g.fillStyle = isGap ? PAPER : ACCENT;
    g.beginPath();
    g.arc(lineX, top + 10 + titleSize - 4, 3.4, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = isGap ? GOLD : ACCENT;
    g.lineWidth = 1.2;
    g.beginPath();
    g.arc(lineX, top + 10 + titleSize - 4, 3.4, 0, Math.PI * 2);
    g.stroke();
    p.hline(MARGIN + padX, top + totalH - 2, CW - padX, HAIRLINE);
  }
  // Title row + status label, drawn at absolute offsets from the entry top.
  g.fillStyle = INK;
  p.setFont(titleSize, 700, SERIF);
  titleLines.forEach((line, idx) => {
    g.fillText(line, MARGIN + padX, top + 10 + titleSize + idx * titleSize * 1.4);
  });
  const typeLabel = SEG_TYPE_LABELS[seg.type] ?? tr("Item", "行程");
  const chipText = `${typeLabel} · ${status}`;
  const chipW = p.measure(chipText, 8.5, 600) + 16;
  p.chip(MARGIN + CW - chipW, top + 8, chipText, chipBg, chipFg);
  // Meta lines flow BELOW the title: move the cursor past the title block
  // first — drawing them from the entry top is what stacked the first lines
  // on top of the title.
  p.y = top + 10 + titleH;
  for (const m of meta) {
    p.text(m.text, { size: m.size, weight: m.weight, color: m.color, x: MARGIN + padX, w: innerW, lh: 1.62 });
  }
  if (fitsOnePage && p.pageCount === startPage) p.y = Math.max(p.y, top + totalH);
  p.gap(10);
}

// ---------- guide stop block ----------
const STOP_KIND_LABELS: Record<string, string> = {
  get sight() { return tr("Sight", "景点"); },
  get restaurant() { return tr("Restaurant", "餐厅"); },
  get event() { return tr("Activity", "活动"); },
  get hotel() { return tr("Stay", "住宿"); },
};
const SLOT_LABELS: Record<string, string> = {
  get morning() { return tr("Morning", "上午"); },
  get lunch() { return tr("Lunch", "午餐"); },
  get afternoon() { return tr("Afternoon", "下午"); },
  get dinner() { return tr("Dinner", "晚餐"); },
  get evening() { return tr("Evening", "晚上"); },
  get stay() { return tr("Stay", "住宿"); },
};

function drawGuideStop(p: Painter, stop: PdfGuideStop, num: number, img: HTMLImageElement | null): void {
  const thumbW = img ? 104 : 0;
  // Text starts at tx (number bubble + margin), so its wrap width is what
  // remains from there — not the full content width.
  const tx = MARGIN + 26;
  const textW = CW - 26 - (thumbW ? thumbW + 12 : 0);
  const nameZh = tr("", stop.nameZh); // the Chinese name leads in the Chinese app only
  const titleText = nameZh || stop.name;
  const titleLines = p.lines(titleText, 12.5, 700, textW, SERIF);
  const metaBits: string[] = [];
  if (stop.rating != null) metaBits.push(`★ ${stop.rating.toFixed(1)}${stop.ratingCount != null ? tr(` (${stop.ratingCount})`, `（${stop.ratingCount}）`) : ""}`);
  if (stop.priceText) metaBits.push(stop.priceText);
  if (stop.stayLabel) metaBits.push(tr(`Allow ${stop.stayLabel}`, `建议停留 ${stop.stayLabel}`));
  if (stop.signature) metaBits.push(tr(`Known for: ${stop.signature}`, `招牌：${stop.signature}`));
  if (stop.needsReservation) metaBits.push(tr("Reservation needed", "需提前订位"));
  const eventText =
    stop.isFeatured && (stop.eventStartDate || stop.eventEndDate)
      ? tr(`Event dates: ${stop.eventStartDate ? fmtYmd(stop.eventStartDate) : ""}${stop.eventEndDate ? ` – ${fmtYmd(stop.eventEndDate)}` : ""}`, `活动日期：${stop.eventStartDate ? fmtYmd(stop.eventStartDate) : ""}${stop.eventEndDate ? ` – ${fmtYmd(stop.eventEndDate)}` : ""}`)
      : null;
  const addressText = stop.address ? `${stop.address}${stop.locality ? ` · ${stop.locality}` : ""}` : null;
  // Flow lines drawn below the manually positioned header, in draw order.
  const flow: Array<{ text: string; size: number; weight: number; color: string; lh: number }> = [];
  if (stop.highlight) flow.push({ text: stop.highlight, size: 10.5, weight: 400, color: INK, lh: 1.5 });
  if (eventText) flow.push({ text: eventText, size: 10, weight: 600, color: GOLD_DARK, lh: 1.55 });
  if (metaBits.length > 0) flow.push({ text: metaBits.join(" · "), size: 9.5, weight: 400, color: DIM, lh: 1.55 });
  if (stop.travelFromPrev) flow.push({ text: stop.travelFromPrev, size: 9.5, weight: 400, color: FAINT, lh: 1.55 });
  if (addressText) flow.push({ text: addressText, size: 9.5, weight: 400, color: DIM, lh: 1.55 });
  if (stop.imageSource === "ai") flow.push({ text: tr("Illustration, not a photo", "图片为示意图"), size: 8.5, weight: 400, color: FAINT, lh: 1.55 });
  // Header block: title lines + badge line + original-name line.
  const headerH = 14 + titleLines.length * 17 + 13 + (nameZh && stop.name ? 13 : 0);
  const flowH = flow.reduce((sum, f) => sum + p.lines(f.text, f.size, f.weight, textW).length * f.size * f.lh, 0);
  const totalH = Math.max(headerH + flowH, img ? 84 : 0);
  const pageUsable = CONTENT_BOTTOM - 58;
  const fitsOnePage = totalH <= pageUsable;
  // Reserve the stop's FULL height (every flow line included) so the header
  // and body stay on one page together; under-reserving is what let body
  // text spill onto the next page and stack onto its heading.
  if (fitsOnePage) p.ensure(totalH + 6);
  else p.ensure(headerH + 20);
  const top = p.y;
  const startPage = p.pageCount;
  const g = p.ctx;
  // Thumbnail first (top-right) so a flowing fallback never paints it onto
  // a later page at stale coordinates.
  if (img) p.imageCover(img, MARGIN + CW - thumbW, top, thumbW, 78, 8);
  // Number bubble: a thin ring on the paper, number in the accent colour.
  g.fillStyle = PAPER;
  g.beginPath();
  g.arc(MARGIN + 9, top + 10, 9, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = stop.isFeatured ? GOLD : ACCENT;
  g.lineWidth = 1.1;
  g.beginPath();
  g.arc(MARGIN + 9, top + 10, 9, 0, Math.PI * 2);
  g.stroke();
  g.fillStyle = stop.isFeatured ? GOLD_DARK : ACCENT;
  p.setFont(10, 700, SANS);
  const numText = String(num);
  g.fillText(numText, MARGIN + 9 - g.measureText(numText).width / 2, top + 13.5);
  // Title.
  g.fillStyle = INK;
  p.setFont(12.5, 700, SERIF);
  titleLines.forEach((line, i) => {
    g.fillText(line, tx, top + 14 + i * 17);
  });
  let cy = top + 14 + titleLines.length * 17;
  const badges: string[] = [];
  if (stop.isFeatured) badges.push(tr("Featured · local event", "重点推荐 · 当地活动"));
  badges.push(STOP_KIND_LABELS[stop.kind] ?? tr("Pick", "推荐"));
  if (SLOT_LABELS[stop.slot]) badges.push(SLOT_LABELS[stop.slot] ?? stop.slot);
  if (stop.isAlt) badges.push(tr("Alternative", "备选"));
  g.fillStyle = stop.isFeatured ? GOLD_DARK : FAINT;
  p.setFont(8.5, 600, SANS);
  g.fillText(badges.join("   ·   "), tx, cy + 2);
  cy += 13;
  if (nameZh && stop.name) {
    g.fillStyle = FAINT;
    p.setFont(9.5, 400, SANS);
    g.fillText(stop.name, tx, cy + 2);
    cy += 13;
  }
  // Body lines flow below the header.
  p.y = cy;
  for (const f of flow) {
    p.text(f.text, { size: f.size, weight: f.weight, color: f.color, x: tx, w: textW, lh: f.lh });
  }
  const textBottom = p.y;
  // Only reuse the start page's coordinates when no page break intervened.
  p.y = p.pageCount === startPage ? Math.max(textBottom, top + (img ? 84 : 0)) : textBottom;
  p.gap(8);
  if (p.y <= CONTENT_BOTTOM + 6) p.hline(MARGIN, p.y - 4, CW, HAIRLINE);
}

// ---------- per-day sections ----------
interface DayAssets {
  stopImages: Map<number, HTMLImageElement>;
  mapImage: HTMLImageElement | null;
}

function drawDaySection(
  p: Painter,
  date: string,
  dateLabel: string,
  segs: PdfSegment[],
  gday: PdfGuideDay | undefined,
  assets: DayAssets,
): void {
  p.ensure(60);
  const g = p.ctx;
  const top = p.y;
  // Editorial day opener: an oversized serif day number, a thin bronze
  // divider, then the month/weekday and the day's city + theme in quiet
  // type, closed by a hairline.
  const dayNum = Number(date.slice(8, 10)) || 0;
  const monthNum = Number(date.slice(5, 7)) || 0;
  const weekday = dateLabel.includes(" ") ? weekdayName(new Date(`${date}T00:00:00`).getDay()) : "";
  const headLabel = weekday ? tr(`${monthDay(monthNum, dayNum).split(" ")[0]} · ${weekday}`, `${monthNum}月 · ${weekday}`) : dateLabel || fmtYmd(date);
  g.fillStyle = INK;
  p.setFont(33, 700, SERIF);
  const dayText = dayNum > 0 ? String(dayNum) : "·";
  g.fillText(dayText, MARGIN, top + 33);
  const numW = g.measureText(dayText).width;
  const labelX = MARGIN + numW + 16;
  g.strokeStyle = GOLD;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(MARGIN + numW + 8, top + 5);
  g.lineTo(MARGIN + numW + 8, top + 35);
  g.stroke();
  g.fillStyle = INK;
  p.setFont(13.5, 700, SERIF);
  g.fillText(headLabel, labelX, top + 19);
  g.fillStyle = DIM;
  p.setFont(9.5, 400, SANS);
  const bits = [date, gday?.cityLabel ?? "", gday?.theme ?? ""].filter(Boolean).join(" · ");
  p.setFont(9.5, 400, SANS);
  g.fillText(bits, labelX, top + 35);
  p.hline(MARGIN, top + 46, CW, BORDER);
  g.fillStyle = GOLD;
  g.fillRect(MARGIN, top + 45.6, 44, 1.2);
  p.y = top + 58;

  if (gday?.weatherNote) {
    p.text(tr(`Weather: ${gday.weatherNote}`, `天气：${gday.weatherNote}`), { size: 10, color: DIM });
    p.gap(4);
  }
  for (const seg of segs) drawSegment(p, seg);

  const stops = gday ? [...gday.stops.filter((s) => s.kind === "hotel"), ...gday.stops.filter((s) => s.kind !== "hotel")] : [];
  if (gday && stops.length > 0) {
    p.ensure(30);
    p.text(tr("Guide for the day", "当天攻略"), { size: 12.5, weight: 700, color: ACCENT, family: SERIF });
    p.gap(4);
    stops.forEach((stop, i) => {
      drawGuideStop(p, stop, i + 1, assets.stopImages.get(stop.id) ?? null);
    });
  }
  if (assets.mapImage) {
    const mapH = 226;
    p.ensure(mapH + 30);
    const top2 = p.y;
    p.imageCover(assets.mapImage, MARGIN, top2, CW, mapH, 10);
    p.y = top2 + mapH + 6;
    p.text(tr("Map of the day · dots are the day's recommendations, numbered in the order of the cards above", "当天点位地图 · 圆点为当天推荐地点，编号与上方卡片顺序一致"), { size: 9, color: FAINT });
    p.gap(6);
  }
  p.gap(10);
}

// ---------- costs ----------
function drawCosts(p: Painter, trip: PdfTrip): void {
  // Booked rows make up confirmed costs and its total; plan estimates are listed
  // after the total, marked, and never summed in.
  const priced = trip.segments.filter((s) => s.priceText && !s.isPlan);
  const planned = trip.segments.filter((s) => s.priceText && s.isPlan);
  if (priced.length === 0 && planned.length === 0) return;
  p.newPage();
  p.sectionTitle(tr("Confirmed costs", "已确认费用"), tr("From confirmation emails and the saved trip", "按确认邮件与已保存行程计"));
  const drawRow = (s: PdfSegment, isPlan: boolean): void => {
    const price = splitPriceText(s.priceText ?? "");
    const nameW = CW - 150;
    const nameLines = p.lines(s.title, 11.5, 500, nameW, SANS);
    const noteLines = price.note ? p.lines(price.note, 9.5, 400, nameW, SANS) : [];
    const rowH = nameLines.length * 17 + noteLines.length * 14 + (isPlan ? 12 : 0) + 12;
    p.ensure(rowH);
    // Always draw through the CURRENT page: ensure() may just have started
    // a new one, and a context captured earlier would paint onto the
    // previous page.
    const g = p.ctx;
    const top = p.y;
    g.fillStyle = isPlan ? DIM : INK;
    p.setFont(11.5, 500, SANS);
    nameLines.forEach((line, i) => {
      g.fillText(line, MARGIN, top + 14 + i * 17);
    });
    if (isPlan) {
      g.fillStyle = GOLD_DARK;
      p.setFont(9, 600, SANS);
      g.fillText(tr("Planned estimates · not in the total", "规划估算 · 未计入合计"), MARGIN, top + 14 + nameLines.length * 17);
    }
    g.fillStyle = DIM;
    p.setFont(9.5, 400, SANS);
    noteLines.forEach((line, i) => {
      g.fillText(line, MARGIN, top + 14 + nameLines.length * 17 + (isPlan ? 12 : 0) + i * 14);
    });
    g.fillStyle = isPlan ? DIM : INK;
    p.setFont(11.5, isPlan ? 500 : 700, SANS);
    const priceW = g.measureText(price.main).width;
    g.fillText(price.main, MARGIN + CW - priceW, top + 14);
    p.y = top + rowH;
    p.hline(MARGIN, p.y - 2, CW, HAIRLINE);
    p.gap(2);
  };
  for (const s of priced) drawRow(s, false);
  if (priced.length === 0) {
    p.text(tr("No booked costs yet.", "尚无已预订的费用。"), { size: 10.5, color: DIM });
  }
  p.ensure(44);
  const g = p.ctx;
  const top = p.y;
  p.hline(MARGIN, top, CW, BORDER);
  g.fillStyle = GOLD;
  g.fillRect(MARGIN, top - 0.4, 44, 1.2);
  g.fillStyle = INK;
  p.setFont(13, 700, SERIF);
  g.fillText(tr("Total", "合计"), MARGIN + 2, top + 26);
  g.fillStyle = ACCENT;
  const totalText = tripTotalText(trip) ?? "—";
  // Several currencies make a longer line: shrink it to fit beside total.
  let totalSize = 15;
  while (totalSize > 9 && p.measure(totalText, totalSize, 700, SERIF) > CW - 60) totalSize -= 0.5;
  p.setFont(totalSize, 700, SERIF);
  g.fillText(totalText, MARGIN + CW - 2 - g.measureText(totalText).width, top + 26);
  p.hline(MARGIN, top + 38, CW, BORDER);
  p.y = top + 50;
  if (planned.length > 0) {
    p.gap(4);
    for (const s of planned) drawRow(s, true);
    p.gap(4);
  }
  const notes: string[] = [];
  if (priced.some((s) => (s.priceText ?? "").search(/积分|\bpoints?\b/i) >= 0)) {
    notes.push(tr("Includes bookings paid with points; their amounts count as shown in the confirmation email, see each line's note for the cash part.", "含以积分支付的预订，金额按确认邮件标示计入合计，现金部分以行内备注为准。"));
  }
  if (planned.length > 0) {
    notes.push(tr("Amounts marked as planned estimates are pre-booking estimates and are not in the total; the booking confirmation is what counts.", "标「规划估算」的金额为预订前的估算，未计入合计，实际以预订确认为准。"));
  }
  for (const n of notes) {
    p.text(n, { size: 9.5, color: DIM });
  }
}

// ---------- checklist ----------
function drawChecklist(p: Painter, trip: PdfTrip): void {
  p.newPage();
  p.sectionTitle(tr("Checklist", "准备清单"));
  // Key hard-info reminders: undone deadlines + segment alerts.
  const reminders: string[] = [];
  for (const c of trip.checklist) {
    if (c.category === "deadline" && !c.isDone) reminders.push(tr(`${c.label}: ${c.detail || c.dueLabel}`, `${c.label}：${c.detail || c.dueLabel}`));
  }
  for (const s of trip.segments) {
    if (s.alertText) reminders.push(tr(`${s.title}: ${s.alertText}`, `${s.title}：${s.alertText}`));
  }
  const uniqueReminders = [...new Set(reminders)];
  if (uniqueReminders.length > 0) {
    p.text(tr("Important notes", "关键提醒"), { size: 12.5, weight: 700, color: INK, family: SERIF });
    p.gap(2);
    // Measure first so the tinted panel hugs its content when it fits on
    // one page; a panel taller than a page renders as plain flowing lines.
    // The panel is a pale warm grey with dark text — emphasis without loud
    // colour.
    const linesPer = uniqueReminders.map((r) => p.lines(`· ${r}`, 10.5, 400, CW - 28, SANS).length);
    const boxH = linesPer.reduce((a, b) => a + b * 17.5, 0) + 16;
    const boxed = boxH <= CONTENT_BOTTOM - 58;
    if (boxed) p.ensure(boxH);
    const boxTop = p.y;
    if (boxed) p.rrect(MARGIN, boxTop, CW, boxH, 6, WARM_GRAY, HAIRLINE);
    p.y = boxTop + (boxed ? 6 : 0);
    for (const r of uniqueReminders) {
      p.text(`· ${r}`, { size: 10.5, color: INK, x: MARGIN + 14, w: CW - 28 });
    }
    if (boxed) p.y = Math.max(p.y, boxTop + boxH + 4);
    p.gap(8);
  }

  const drawItem = (item: PdfChecklistItem): void => {
    const labelLines = p.lines(item.label, 11.5, 500, CW - 26, SANS);
    const detailLines = item.detail ? p.lines(item.detail, 10, 400, CW - 26, SANS) : [];
    const h = labelLines.length * 19 + detailLines.length * 17 + (item.dueLabel ? 16 : 0) + 8;
    if (h <= CONTENT_BOTTOM - 58) p.ensure(h);
    const top = p.y;
    const startPage = p.pageCount;
    // Checkbox. The check stroke must use the CURRENT page context: the
    // `g` captured by drawChecklist goes stale when an item starts on a
    // fresh page, which painted orphan white checks onto the prior page.
    if (item.isDone) {
      p.rrect(MARGIN, top + 2, 13, 13, 3.5, ACCENT);
      const cg = p.ctx;
      cg.strokeStyle = "#ffffff";
      cg.lineWidth = 1.6;
      cg.beginPath();
      cg.moveTo(MARGIN + 3.4, top + 8.6);
      cg.lineTo(MARGIN + 5.8, top + 11.2);
      cg.lineTo(MARGIN + 9.8, top + 5.2);
      cg.stroke();
    } else {
      p.rrect(MARGIN, top + 2, 13, 13, 3.5, undefined, FAINT);
    }
    p.y = top;
    p.text(item.label, { size: 11.5, weight: 500, color: item.isDone ? DIM : INK, x: MARGIN + 24, w: CW - 26 });
    if (item.detail) p.text(item.detail, { size: 10, color: DIM, x: MARGIN + 24, w: CW - 26 });
    if (item.dueLabel) p.text(item.dueLabel, { size: 9.5, color: item.category === "deadline" && !item.isDone ? GOLD_DARK : FAINT, x: MARGIN + 24, w: CW - 26 });
    if (p.pageCount === startPage) p.y = Math.max(p.y, top + h);
    p.gap(2);
  };

  const pending = trip.checklist.filter((c) => !c.isDone);
  const done = trip.checklist.filter((c) => c.isDone);
  if (trip.checklist.length === 0) {
    p.text(tr("Nothing on the checklist yet.", "暂无清单项。"), { size: 10.5, color: DIM });
  }
  if (pending.length > 0) {
    p.text(tr(`To do · ${pending.length}`, `待办 · ${pending.length}`), { size: 12.5, weight: 700, color: ACCENT, family: SERIF });
    p.gap(4);
    for (const item of pending) drawItem(item);
    p.gap(8);
  }
  if (done.length > 0) {
    p.text(tr(`Done · ${done.length}`, `已完成 · ${done.length}`), { size: 12.5, weight: 700, color: ACCENT, family: SERIF });
    p.gap(4);
    for (const item of done) drawItem(item);
  }
}

// ---------- voucher note ----------
function drawVoucherNote(p: Painter, trip: PdfTrip): void {
  p.ensure(120);
  p.gap(6);
  p.sectionTitle(tr("About vouchers", "凭证提示"));
  p.text(
    tr("Original vouchers such as boarding passes, train tickets and admission tickets are kept with their items in Trip Organizer; tap one to enlarge it for scanning and show it on the day. They are not embedded in this PDF, because a printed or scaled QR code can become unreadable.", "登机牌、火车票、门票等凭证原图保存在「行囊」应用对应行程段中，点击可放大至可扫码尺寸，出行当天直接出示。本 PDF 未内嵌凭证原图，避免打印或缩放后二维码模糊失效。"),
    { size: 10.5, color: INK },
  );
  p.gap(4);
  const withVouchers = trip.segments.filter((s) => s.vouchers.length > 0);
  if (withVouchers.length > 0) {
    p.text(tr("Items with saved vouchers in this trip:", "本行程已保存凭证的行程段："), { size: 10.5, weight: 600 });
    for (const s of withVouchers) {
      p.text(tr(`· ${s.title}: ${s.vouchers.map((v) => v.label).filter(Boolean).join("; ") || "Original voucher"}`, `· ${s.title}：${s.vouchers.map((v) => v.label).filter(Boolean).join("；") || "凭证原图"}`), { size: 10.5, color: DIM });
    }
  } else {
    p.text(tr("This trip has no vouchers yet; open any item in the app to add one.", "本行程暂未保存凭证原图；在应用内打开任意行程段即可添加。"), { size: 10.5, color: DIM });
  }
}

// ---------- PDF assembly ----------
function canvasToJpeg(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("page render failed"));
          return;
        }
        blob
          .arrayBuffer()
          .then((buf) => resolve(new Uint8Array(buf)))
          .catch(reject);
      },
      "image/jpeg",
      0.86,
    );
  });
}

function assemblePdf(images: Array<{ data: Uint8Array; w: number; h: number }>): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let offset = 0;
  const push = (u: Uint8Array): void => {
    chunks.push(u);
    offset += u.length;
  };
  const pushStr = (s: string): void => push(enc.encode(s));
  pushStr("%PDF-1.4\n");
  const n = images.length;
  const maxId = 2 + 3 * n;
  const mark = (id: number): void => {
    offsets[id] = offset;
  };
  mark(1);
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  mark(2);
  pushStr(`2 0 obj\n<< /Type /Pages /Kids [${images.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] /Count ${n} >>\nendobj\n`);
  images.forEach((img, i) => {
    const pageId = 3 + i * 3;
    const contentId = 4 + i * 3;
    const imageId = 5 + i * 3;
    mark(pageId);
    pushStr(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW.toFixed(2)} ${PH.toFixed(2)}] /Resources << /XObject << /Im${i} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
    );
    const stream = `q\n${PW.toFixed(2)} 0 0 ${PH.toFixed(2)} 0 0 cm\n/Im${i} Do\nQ\n`;
    mark(contentId);
    pushStr(`${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`);
    mark(imageId);
    pushStr(
      `${imageId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${img.w} /Height ${img.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.data.length} >>\nstream\n`,
    );
    push(img.data);
    pushStr("\nendstream\nendobj\n");
  });
  const xrefPos = offset;
  const size = maxId + 1;
  pushStr(`xref\n0 ${size}\n0000000000 65535 f \n`);
  for (let id = 1; id <= maxId; id += 1) {
    pushStr(`${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  return new Blob(chunks as unknown as BlobPart[], { type: "application/pdf" });
}

// ---------- main entry ----------
export interface ExportResult {
  filename: string;
  pageCount: number;
  blob: Blob;
}

export async function exportTripToPdf(trip: PdfTrip, guide: PdfGuide | null): Promise<ExportResult> {
  const objectUrls = new Set<string>();
  try {
    return await renderTripPdf(trip, guide, objectUrls);
  } finally {
    // The page images are rasterised into the PDF by now; release the
    // decoded photo / map blobs.
    for (const u of objectUrls) URL.revokeObjectURL(u);
  }
}

async function renderTripPdf(trip: PdfTrip, guide: PdfGuide | null, objectUrls: Set<string>): Promise<ExportResult> {
  // Preload guide photos + per-day static maps in parallel.
  const stopImages = new Map<number, HTMLImageElement>();
  const mapImages = new Map<number, HTMLImageElement>();
  const jobs: Array<Promise<void>> = [];
  if (guide) {
    for (const day of guide.days) {
      for (const stop of day.stops) {
        if (stop.imageUrl) {
          const url = stop.imageUrl;
          jobs.push(
            loadImage(url, objectUrls).then((img) => {
              if (img) stopImages.set(stop.id, img);
            }),
          );
        }
      }
      const mapUrl = staticMapUrlForDay(day);
      if (mapUrl) {
        jobs.push(
          loadImage(mapUrl, objectUrls).then((img) => {
            if (img) mapImages.set(day.id, img);
          }),
        );
      }
    }
  }
  await Promise.allSettled(jobs);

  const p = new Painter(trip.title);
  drawCover(p, trip, guide);

  // Per-day itinerary: union of segment days and guide days.
  p.newPage();
  p.sectionTitle(tr("Day by day", "逐日行程"));
  const segByDay = new Map<string, PdfSegment[]>();
  for (const s of [...trip.segments].sort((a, b) => (a.startAt < b.startAt ? -1 : 1))) {
    const d = s.startAt.slice(0, 10);
    const list = segByDay.get(d) ?? [];
    list.push(s);
    segByDay.set(d, list);
  }
  const guideByDay = new Map<string, PdfGuideDay>();
  if (guide) for (const d of guide.days) guideByDay.set(d.date, d);
  const allDates = [...new Set([...segByDay.keys(), ...guideByDay.keys()])].sort();
  if (allDates.length === 0) {
    p.text(tr("This trip has no items yet.", "本行程暂无行程段。"), { size: 10.5, color: DIM });
  }
  for (const date of allDates) {
    const segs = segByDay.get(date) ?? [];
    const gday = guideByDay.get(date);
    const dateLabel = segs[0]?.dateLabel || gday?.dateLabel || fmtYmd(date);
    const assets: DayAssets = {
      stopImages,
      mapImage: gday ? (mapImages.get(gday.id) ?? null) : null,
    };
    drawDaySection(p, date, dateLabel, segs, gday, assets);
  }

  drawCosts(p, trip);
  drawChecklist(p, trip);
  drawVoucherNote(p, trip);
  p.drawFooters();

  const images: Array<{ data: Uint8Array; w: number; h: number }> = [];
  for (const canvas of p.pages) {
    const data = await canvasToJpeg(canvas);
    images.push({ data, w: canvas.width, h: canvas.height });
  }
  const blob = assemblePdf(images);
  const filename = `${sanitizeFilename(trip.title)}-${trip.startDate}-${trip.endDate}.pdf`;
  // Hand the blob back instead of synthesising an <a download> click here:
  // inside the app shell's sandboxed webview that click is swallowed — the
  // PDF "downloads" but never lands anywhere the user can find. The caller
  // presents the file in-page and saves it from a real tap (system share
  // sheet, with an anchor download as fallback).
  return { filename, pageCount: images.length, blob };
}

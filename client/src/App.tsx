import { Fragment, useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, fileToBase64 } from "@hatch/space-sdk/client";
import { PdfViewer } from "@hatch/space-sdk/pdf";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();
import { exportTripToPdf, type PdfGuide } from "./pdf-export";
import { confirmedTotals, formatTotals, hasTotal, type MoneyTotals } from "./money";
import "./assets/hatch-maps.css";
import "./assets/hatch-maps.js";
import { googleRouteUrl, mountDayMap, type MapPlace } from "./maps";
import { homeZoneOf, clockIn, currencyForZone, deviceZone, segmentZones, wallClockInstant, zoneFromText, zoneLabel } from "./tz";
import { NAV_APPS, directionsUrl, setNavApp, useNavApp, type NavApp } from "./nav";
import { convertToUsd, describeRate, rateFor, setRateOverride, useFxRates } from "./fx";
import { copyText, phoneNumbers, shareOrDownloadFile, useWakeLock, type PhoneNumber } from "./device";
import { pruneSavedGuides, readSavedDashboard, readSavedGuide, saveDashboard, saveGuide, savedGuideTripIds, syncVoucherCache, useVoucherSrc } from "./offline";
import { buildTripCalendar } from "./calendar";
import { Icon, PATHS } from "./icons";
import { CAT_COLORS, LEG_TYPE_OPTIONS, isBookingType, segCat, segIconD, segTypeLabel, type BookingType, type Cat } from "./segment-kind";
import { CancelledBookings, ChangeNotice, ReminderPanel, ScanStatus, SegmentEditForm, SegmentMoveForm, SourceLine, TripAlerts, TripTitle, missingWhat, type Reminder } from "./trip-tools";
import { locale, monthDay, monthDayTime, plural, setLocale, tr, weekdayName } from "./i18n";
import { SettingsPanel, useReportDevice } from "./settings";


type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Trip = Dashboard["trips"][number];
type Segment = Trip["segments"][number];
type Voucher = Segment["vouchers"][number];
type ChecklistItem = Trip["checklist"][number];
type ScanPreview = NonNullable<Dashboard["scanPreview"]>;
type LastImport = NonNullable<Dashboard["lastImport"]>;

// The original of a voucher; null when there is none to show (one an older
// version of the app shipped as a built-in file).
function voucherUrl(v: Voucher): string | null {
  return v.url ?? null;
}

// ---------- helpers ----------
function todayLocal(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
// Server timestamps are UTC ISO strings: slicing them gives the UTC date,
// which in the Americas is "tomorrow" every evening. Show the local date.
function localYmdOf(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00`);
  const b = new Date(`${to}T00:00:00`);
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}
// "2027-05-20" → "Thu, May 20" / "5月20日 周四" (same style as stored labels).
function fmtDayLabel(ymd: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime()) || d.getDate() !== Number(m[3])) return null;
  const date = monthDay(Number(m[2]), Number(m[3]));
  const weekday = weekdayName(d.getDay());
  return tr(`${weekday}, ${date}`, `${date} ${weekday}`);
}
// A real "YYYY-MM-DD" or "YYYY-MM-DDTHH:MM" value (what the server accepts
// as a segment start). Anything else must never be submitted.
function isValidStartValue(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(v.trim());
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime()) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return false;
  if (m[4] != null && (Number(m[4]) > 23 || Number(m[5]) > 59)) return false;
  return true;
}
// Edited start time → labels that match it: the leading "HH:MM" of the
// start label and the date of the day label follow the new value, so a
// corrected time never leaves the old one on the card.
function relabelForStart(next: string, prev: { startAt: string; dateLabel: string; startLabel: string }): { dateLabel: string; startLabel: string } {
  const date = next.slice(0, 10);
  const time = next.length >= 16 ? next.slice(11, 16) : "";
  const oldTime = prev.startAt.length >= 16 ? prev.startAt.slice(11, 16) : "";
  const dayLabel = fmtDayLabel(date);
  const oldMd = fmtDayLabel(prev.startAt.slice(0, 10)) ? fmtMonthDay(prev.startAt.slice(0, 10)) : "";
  const newMd = dayLabel ? fmtMonthDay(date) : "";
  const dateChanged = Boolean(dayLabel) && date !== prev.startAt.slice(0, 10);
  let dateLabel = prev.dateLabel;
  if (dateChanged && dayLabel) {
    // Range labels ("May 20 – May 23 · 3 nights") keep their shape around the
    // new start date; anything else becomes the new day label.
    if (oldMd && prev.dateLabel.startsWith(oldMd) && /[–-]/.test(prev.dateLabel)) dateLabel = prev.dateLabel.replace(oldMd, newMd);
    else dateLabel = dayLabel;
  } else if (!prev.dateLabel && dayLabel) {
    dateLabel = dayLabel;
  }
  let startLabel = prev.startLabel;
  if (dateChanged && oldMd && startLabel.includes(oldMd)) startLabel = startLabel.replace(oldMd, newMd);
  if (time) {
    if (oldTime && startLabel.includes(oldTime)) startLabel = startLabel.replace(oldTime, time);
    else if (/^\d{1,2}:\d{2}/.test(startLabel)) startLabel = startLabel.replace(/^\d{1,2}:\d{2}/, time);
    else if (!startLabel || startLabel === prev.dateLabel) startLabel = time;
  }
  return { dateLabel, startLabel };
}
function groupByDay(segments: Segment[]): Array<{ date: string; label: string; items: Segment[] }> {
  const map = new Map<string, { date: string; label: string; items: Segment[] }>();
  for (const s of segments) {
    const date = s.startAt.slice(0, 10);
    const existing = map.get(date);
    if (existing) existing.items.push(s);
    // The day header comes from the date itself — never from whichever
    // segment was imported first (a hotel's range label "12月20日 – 23日"
    // must not title the day).
    else map.set(date, { date, label: fmtDayLabel(date) ?? s.dateLabel, items: [s] });
  }
  // Within a day the timeline runs by departure time, not by the global
  // import order (sortOrder spans the whole trip): an 07:20 flight must
  // never sit below a 16:00 sailing just because it was imported later.
  // Date-only startAt values (all-day items) sort to the start of the day;
  // sortOrder breaks remaining ties so the order stays stable.
  for (const day of map.values()) {
    day.items.sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : a.sortOrder - b.sortOrder));
  }
  return [...map.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// ---------- voucher lightbox (scan-ready, zoomable) ----------
// Full-screen, white-background presentation of a credential original so a
// gate scanner can read the QR/barcode straight off the phone. Images get
// real zoom: pinch, +/− buttons, wheel, and double-tap toggle, with drag to
// pan while zoomed — a QR sitting mid-screenshot needs genuine magnification
// before a scanner will take it.
const VOUCHER_MIN_SCALE = 1;
const VOUCHER_MAX_SCALE = 8;

function VoucherLightbox({ voucher, segTitle, onClose }: { voucher: Voucher; segTitle: string; onClose: () => void }) {
  // The device copy (offline.ts) when there is one: opens with no signal.
  const { src: url, onError: onImageError } = useVoucherSrc(voucher.id, voucherUrl(voucher));
  const isPdf = voucher.contentType === "application/pdf";
  // The screen must not dim or lock while the code is held to a scanner.
  useWakeLock(true);
  const [shareMsg, setShareMsg] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  // 分享给同行人: hands the original itself to the share sheet (each
  // traveller can then hold up their own pass).
  const onShare = async () => {
    if (!url || sharing) return;
    setSharing(true);
    setShareMsg(null);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const type = blob.type || (isPdf ? "application/pdf" : "image/jpeg");
      const ext = isPdf ? "pdf" : type.includes("png") ? "png" : "jpg";
      const base = (voucher.label || segTitle).replace(/[\\/:*?"<>|]/g, "").trim().slice(0, 60) || tr("Voucher", "凭证");
      const r = await shareOrDownloadFile(new File([blob], `${base}.${ext}`, { type }), voucher.label || segTitle);
      setShareMsg(r === "shared" ? tr("Shared.", "已分享。") : r === "downloaded" ? tr("Saved to Downloads.", "已保存到下载。") : r === "cancelled" ? null : tr("Could not share it. You can send a screenshot instead.", "没能分享，可以截屏发送。"));
    } catch {
      setShareMsg(tr("Could not share it. You can send a screenshot instead.", "没能分享，可以截屏发送。"));
    } finally {
      setSharing(false);
    }
  };
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  // Synchronous mirrors of scale/offset: the two fingers of a pinch fire
  // separate pointermove events that can both run before React re-renders,
  // so each step must build on the previous one, not on a render closure.
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchDistRef = useRef<number | null>(null);
  const dragMovedRef = useRef(false);
  const lastTapRef = useRef(0);

  const commitView = (s: number, o: { x: number; y: number }) => {
    scaleRef.current = s;
    offsetRef.current = o;
    setScale(s);
    setOffset(o);
  };
  const clampOffset = (o: { x: number; y: number }, s: number) => {
    const el = viewportRef.current;
    if (!el) return o;
    const maxX = Math.max(0, (s - 1) * el.clientWidth * 0.6);
    const maxY = Math.max(0, (s - 1) * el.clientHeight * 0.6);
    return {
      x: Math.min(maxX, Math.max(-maxX, o.x)),
      y: Math.min(maxY, Math.max(-maxY, o.y)),
    };
  };
  const applyZoom = (next: number) => {
    const s = Math.min(VOUCHER_MAX_SCALE, Math.max(VOUCHER_MIN_SCALE, next));
    if (s === VOUCHER_MIN_SCALE) {
      commitView(1, { x: 0, y: 0 });
      return;
    }
    const ratio = s / scaleRef.current;
    const prevOffset = offsetRef.current;
    commitView(s, clampOffset({ x: prevOffset.x * ratio, y: prevOffset.y * ratio }, s));
  };
  const zoomStep = (factor: number) => applyZoom(scaleRef.current * factor);
  const resetZoom = () => commitView(1, { x: 0, y: 0 });

  // Mouse-wheel zoom (native listener so the page behind doesn't scroll).
  // applyZoom re-clamps the pan offset at every step, so zooming out never
  // leaves the image parked off-screen.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || isPdf || !url) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      applyZoom(scaleRef.current * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // applyZoom only reads refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPdf, url]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    viewportRef.current?.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragMovedRef.current = false;
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) pinchDistRef.current = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      if (!a || !b) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDistRef.current && pinchDistRef.current > 0) {
        applyZoom(scaleRef.current * (dist / pinchDistRef.current));
      }
      pinchDistRef.current = dist;
      dragMovedRef.current = true;
    } else if (pointers.size === 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) dragMovedRef.current = true;
      const s = scaleRef.current;
      if (s > 1) {
        const o = offsetRef.current;
        commitView(s, clampOffset({ x: o.x + dx, y: o.y + dy }, s));
      }
    }
  };
  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wasTap = e.type === "pointerup" && !dragMovedRef.current && pointersRef.current.size === 1;
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchDistRef.current = null;
    if (wasTap) {
      const now = Date.now();
      if (now - lastTapRef.current < 320) {
        if (scaleRef.current > 1) resetZoom();
        else applyZoom(2.5);
        lastTapRef.current = 0;
      } else {
        lastTapRef.current = now;
      }
    }
  };

  const zoomBtnClass = "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-base font-semibold disabled:opacity-35";
  const zoomBtnStyle = { borderColor: "#d8cbb2", color: "#1a1714", background: "#fffdf9" };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tr(`Voucher, full size: ${voucher.label || segTitle}`, `凭证大图：${voucher.label || segTitle}`)}
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: "#ffffff", color: "#1a1714" }}
    >
      <div className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: "1px solid #e6dccb" }}>
        <span style={{ color: "#1e4d3f" }}><Icon d={PATHS.qr} size={20} /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{voucher.label || tr("Original voucher", "凭证原图")}</p>
          <p className="truncate text-xs" style={{ color: "#857768" }}>{segTitle}</p>
        </div>
        {url && (
          <button
            type="button"
            aria-label={tr(`Share voucher: ${voucher.label || segTitle}`, `分享凭证：${voucher.label || segTitle}`)}
            onClick={() => void onShare()}
            disabled={sharing}
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-[13px] font-medium disabled:opacity-60"
            style={{ borderColor: "#e6dccb", color: "#1a1714", background: "#fffdf9" }}
          >
            <Icon d={PATHS.share} size={15} /> {sharing ? tr("Preparing…", "准备中…") : tr("Share", "分享")}
          </button>
        )}
        <button
          type="button"
          aria-label={tr("Close the voucher", "关闭凭证大图")}
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
          style={{ borderColor: "#e6dccb", color: "#1a1714", background: "#fffdf9" }}
        >
          <Icon d={PATHS.x} size={18} />
        </button>
      </div>
      <p className="px-4 py-2 text-center text-xs" style={{ color: "#857768" }} aria-live="polite">
        {shareMsg ?? tr("Turn up the brightness and hold it to the scanner · pinch / double-tap to zoom · the screen stays on", "调高亮度对准扫码器 · 双指 / 双击缩放 · 屏幕保持常亮")}
      </p>
      {!url && <p className="py-16 text-center text-sm" style={{ color: "#c2410c" }}>{tr("The voucher cannot be opened right now. Please try again in a moment.", "凭证原图暂时打不开，请稍后重试。")}</p>}
      {url && isPdf && (
        <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto px-3 pb-6">
          <PdfViewer
            src={url}
            ariaLabel={voucher.label || tr("Voucher PDF", "凭证 PDF")}
            labels={{
              loading: tr("Opening the voucher PDF…", "正在打开凭证 PDF…"),
              loadError: tr("The voucher PDF could not be opened. Please try again in a moment.", "凭证 PDF 打开失败，请稍后重试。"),
              pageError: tr("This page could not be displayed.", "这一页渲染失败。"),
              previousPage: tr("Previous", "上一页"),
              nextPage: tr("Next", "下一页"),
              pageIndicator: (p, t) => tr(`Page ${p} of ${t}`, `第 ${p} 页 / 共 ${t} 页`),
              navigationAriaLabel: tr("Voucher PDF pages", "凭证 PDF 翻页"),
              pageAriaLabel: (p, t) => tr(`Voucher PDF, page ${p} of ${t}`, `凭证 PDF 第 ${p} 页，共 ${t} 页`),
            }}
          />
        </div>
      )}
      {url && !isPdf && (
        <>
          <div
            ref={viewportRef}
            className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-3"
            style={{ touchAction: "none", cursor: scale > 1 ? "grab" : "default" }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endPointer}
            onPointerCancel={endPointer}
          >
            <img
              src={url}
              onError={onImageError}
              alt={voucher.label || tr(`Original voucher of ${segTitle} (with QR code)`, `${segTitle} 凭证原图（含二维码）`)}
              draggable={false}
              className="max-w-full select-none rounded-lg"
              style={{
                maxHeight: "72vh",
                objectFit: "contain",
                background: "#ffffff",
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
                transformOrigin: "center center",
              }}
            />
          </div>
          <div className="flex items-center justify-center gap-3 px-4 pb-5 pt-2" role="group" aria-label={tr("Voucher zoom", "凭证缩放控制")}>
            <button
              type="button"
              aria-label={tr("Zoom out", "缩小凭证")}
              disabled={scale <= VOUCHER_MIN_SCALE}
              onClick={() => zoomStep(1 / 1.4)}
              className={zoomBtnClass}
              style={zoomBtnStyle}
            >
              −
            </button>
            <button
              type="button"
              aria-label={tr("Fit to screen", "恢复适应屏幕大小")}
              onClick={resetZoom}
              className="flex h-8 min-w-16 shrink-0 items-center justify-center rounded-lg border px-2.5 text-[13px] font-semibold"
              style={zoomBtnStyle}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              aria-label={tr("Zoom in", "放大凭证")}
              disabled={scale >= VOUCHER_MAX_SCALE}
              onClick={() => zoomStep(1.4)}
              className={zoomBtnClass}
              style={zoomBtnStyle}
            >
              +
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ---------- category colors ----------
// One hue per kind of thing (theme.css --c-*): a flight, a hotel, a train,
// a booked show, a meal or a sight is told apart at a glance in the Today
// panel, the itinerary and the guide alike. Red stays for problems only.
// Guide stops: a local event shares the booked-activity hue.
function stopCat(stop: { kind: string }): Cat {
  if (stop.kind === "hotel") return "hotel";
  if (stop.kind === "restaurant") return "food";
  if (stop.kind === "event") return "activity";
  return "sight";
}
function stopIconD(stop: { kind: string }): string {
  return stop.kind === "hotel" ? PATHS.bed : stop.kind === "restaurant" ? PATHS.food : stop.kind === "event" ? PATHS.star : PATHS.pin;
}
// A card's category stripe (theme.css .cat-stripe) reads its hue from
// --cat, so inline border colors never fight a border-left shorthand.
function catVar(color: string): React.CSSProperties {
  return { "--cat": color } as React.CSSProperties;
}

// ---------- on-site helpers (copy · call · show the driver) ----------
// A booking number that copies itself: at a front desk or in an airline app the
// number is typed far more often than it is read.
function CopyChip({ text, label = tr("Booking number", "预订号") }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = window.setTimeout(() => setState("idle"), 1800);
    return () => window.clearTimeout(t);
  }, [state]);
  const copied = state === "copied";
  return (
    <button
      type="button"
      aria-label={tr(`Copy ${label}: ${text}`, `复制${label}：${text}`)}
      onClick={async () => setState((await copyText(text)) ? "copied" : "failed")}
      className="font-mono-num inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-normal"
      style={{ borderColor: copied ? "var(--accent)" : "var(--border)", background: copied ? "var(--accent-soft)" : "var(--surface-alt)", color: copied ? "var(--accent)" : "var(--dim)", letterSpacing: "normal" }}
    >
      {copied ? <Icon d={PATHS.check} size={11} /> : <Icon d={PATHS.copy} size={11} />}
      <span>{label} {text}</span>
      <span role="status" className="sr-only">{copied ? tr(`${label} copied`, `已复制${label}`) : state === "failed" ? tr("Could not copy. Please press and hold to select it.", "没能复制，请长按选择") : ""}</span>
      {copied && <span aria-hidden="true">{tr("Copied", "已复制")}</span>}
      {state === "failed" && <span aria-hidden="true">{tr("· Not copied", "· 未能复制")}</span>}
    </button>
  );
}

// “Copy address”, beside every “Directions”: for a ride-hailing app, a message to a
// friend or a front desk, where a map link is no use. `compact` is the
// borderless form used in one-line lists; `strong` matches the semibold
// buttons of the guide cards.
function CopyAddressButton({ address, place, compact = false, strong = false }: { address: string; place: string; compact?: boolean; strong?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const t = window.setTimeout(() => setState("idle"), 1800);
    return () => window.clearTimeout(t);
  }, [state]);
  const copied = state === "copied";
  return (
    <button
      type="button"
      aria-label={tr(`Copy address: ${place}`, `复制地址：${place}`)}
      onClick={async () => setState((await copyText(address)) ? "copied" : "failed")}
      className={compact ? "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[12.5px] font-medium" : `inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] ${strong ? "font-semibold" : "font-medium"}`}
      style={
        compact
          ? { color: copied ? "var(--accent)" : "var(--dim)" }
          : { borderColor: copied ? "var(--accent)" : "var(--border)", background: copied ? "var(--accent-soft)" : "var(--surface)", color: copied ? "var(--accent)" : "var(--text)" }
      }
    >
      <Icon d={copied ? PATHS.check : PATHS.copy} size={compact ? 14 : 15} />
      {/* On the narrowest phones the one-line list keeps only the icon, so
          the place names beside it are not squeezed letter by letter. */}
      <span aria-hidden="true" className={compact ? "max-[359px]:hidden" : undefined}>{copied ? tr("Copied", "已复制") : state === "failed" ? tr("Not copied", "未能复制") : compact ? tr("Copy", "复制") : tr("Copy address", "复制地址")}</span>
      <span role="status" className="sr-only">{copied ? tr(`Address copied: ${address}`, `已复制地址：${address}`) : state === "failed" ? tr("Could not copy the address", "没能复制地址") : ""}</span>
    </button>
  );
}

// A guide stop's address as one line, with its town when the address
// leaves it out — what the driver card shows and “Copy address” copies.
function stopAddress(stop: { address: string | null; locality: string }): string | null {
  if (!stop.address) return null;
  return stop.locality && !stop.address.includes(stop.locality) ? `${stop.address}, ${stop.locality}` : stop.address;
}

// Call buttons for phone numbers written in a booking's details.
function PhoneLinks({ phones, compact = false }: { phones: PhoneNumber[]; compact?: boolean }) {
  if (phones.length === 0) return null;
  return (
    <>
      {phones.slice(0, 2).map((p) => (
        <a
          key={p.tel}
          href={`tel:${p.tel}`}
          aria-label={tr(`Call ${p.display}`, `拨打电话 ${p.display}`)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium"
          style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
        >
          <Icon d={PATHS.phone} size={14} /> {compact || phones.length === 1 ? tr("Call", "致电") : p.display}
        </a>
      ))}
    </>
  );
}

// A title as a local driver can read it: the booking's own words without
// a Chinese label appended to it ("Harbor Hotel · 蒙特利尔").
function driverName(title: string): string {
  return title.replace(/\s*·\s*[㐀-鿿].*$/u, "").trim() || title;
}

// “Show the driver”: the destination full screen and large, in the booking's own
// (local-language) wording, for a taxi driver or a passer-by. The screen
// stays on while it is shown.
function DriverCard({ name, address, phone, onClose }: { name: string; address: string; phone: PhoneNumber | null; onClose: () => void }) {
  useWakeLock(true);
  const nav = useNavApp();
  const [copyMsg, setCopyMsg] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Focus lands on “Close” once, when the card opens; Escape always closes.
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const dir = directionsUrl(nav, { address });
  return (
    <div role="dialog" aria-modal="true" aria-label={tr(`Show the driver: ${name}`, `给司机看：${name}`)} className="fixed inset-0 z-50 flex flex-col overflow-y-auto" style={{ background: "#ffffff", color: "#111111" }}>
      <div className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: "1px solid #e6e6e6" }}>
        <span style={{ color: "#1e4d3f" }}><Icon d={PATHS.car} size={20} /></span>
        <p className="min-w-0 flex-1 text-sm font-semibold">{tr("For the driver · turn sideways for larger text", "给司机看 · 横过来字更大")}</p>
        <button ref={closeRef} type="button" aria-label={tr("Close", "关闭给司机看")} onClick={onClose} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border" style={{ borderColor: "#e6e6e6", background: "#fafafa", color: "#111111" }}>
          <Icon d={PATHS.x} size={18} />
        </button>
      </div>
      <div className="flex flex-1 flex-col justify-center px-6 py-6">
        <p className="text-base" style={{ color: "#555555" }}>{tr("Please take me to", "Please take me to · 请送我到")}</p>
        <p className="mt-3 break-words text-[30px] font-bold leading-tight">{driverName(name)}</p>
        <p className="mt-4 break-words text-[26px] font-semibold leading-snug">{address}</p>
        {phone && (
          <a href={`tel:${phone.tel}`} aria-label={tr(`Call ${phone.display}`, `拨打电话 ${phone.display}`)} className="mt-5 inline-flex items-center gap-2 text-xl font-semibold" style={{ color: "#1e4d3f" }}>
            <Icon d={PATHS.phone} size={20} /> {phone.display}
          </a>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2 px-4 pb-6">
        <button
          type="button"
          aria-label={tr("Copy address", "复制地址")}
          onClick={async () => setCopyMsg((await copyText(address)) ? tr("Address copied", "地址已复制") : tr("Could not copy. Please press and hold the address to select it.", "没能复制，请长按地址选择"))}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg border px-3.5 text-[14px] font-medium"
          style={{ borderColor: "#dddddd", background: "#fafafa", color: "#111111" }}
        >
          <Icon d={PATHS.copy} size={15} />{tr(" Copy address", " 复制地址")}
        </button>
        {dir && (
          <a href={dir} target="_blank" rel="noopener" aria-label={tr(`Directions to ${name}`, `导航到 ${name}`)} className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-[14px] font-semibold" style={{ background: "#1e4d3f", color: "#ffffff" }}>
            <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
          </a>
        )}
        <p className="w-full text-center text-xs" style={{ color: "#666666" }} role="status">{copyMsg ?? ""}</p>
      </div>
    </div>
  );
}

// Voucher thumbnail that shows the device copy when offline.
function VoucherThumb({ voucher, alt }: { voucher: Voucher; alt: string }) {
  const { src, onError } = useVoucherSrc(voucher.id, voucherUrl(voucher));
  const isPdf = voucher.contentType === "application/pdf";
  if (src && !isPdf) return <img src={src} onError={onError} alt={alt} className="h-32 w-24 object-cover object-top" />;
  return (
    <span className="flex h-32 w-24 flex-col items-center justify-center gap-1 px-2 text-center text-xs font-medium" style={{ color: "var(--accent)" }}>
      <Icon d={PATHS.ticket} size={20} />
      {isPdf ? tr("Voucher PDF", "凭证 PDF") : tr("Original voucher", "凭证原图")}
    </span>
  );
}

// Which app “Directions” opens; remembered on this device.
function NavAppPicker({ compact = false }: { compact?: boolean }) {
  const app = useNavApp();
  const id = useId();
  return (
    <span className="inline-flex items-center gap-1.5 text-xs" style={{ color: "var(--dim)" }}>
      <label htmlFor={id}>{compact ? tr("Maps app", "导航用") : tr("Maps app for directions", "导航地图")}</label>
      <select
        id={id}
        value={app}
        onChange={(e) => setNavApp(e.target.value as NavApp)}
        className="h-8 rounded-lg border px-2 text-[13px]"
        style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
      >
        {NAV_APPS.map((a) => (
          <option key={a.id} value={a.id}>{a.label}</option>
        ))}
      </select>
    </span>
  );
}

// “Add to calendar”: the trip's booked segments as an .ics file with reminders,
// handed to the share sheet (or downloaded where there is none).
function CalendarExportButton({ trip }: { trip: Trip }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const onExport = async () => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const { ics, eventCount } = buildTripCalendar(trip);
      if (eventCount === 0) {
        setMsg(tr("There are no booked items to add to a calendar yet.", "还没有已预订的行程段可以加入日历。"));
        return;
      }
      const name = `${trip.title.replace(/[\\/:*?"<>|]/g, "").trim() || tr("Trip", "行程")}.ics`;
      const r = await shareOrDownloadFile(new File([ics], name, { type: "text/calendar" }), trip.title, `trip-${trip.startDate}.ics`);
      if (r === "failed") setMsg(tr("The calendar file could not be created. Please try again in a moment.", "日历文件生成失败，请稍后重试。"));
      else if (r !== "cancelled") setMsg(tr(`${eventCount} event${plural(eventCount)} ready, with departure / check-out reminders. Open this calendar file to add them to your phone's calendar; on an iPhone choose “Save to Files” in the share sheet, then open it.`, `已生成 ${eventCount} 个日程（含出发前 / 退房提醒）。打开这个日历文件即可加入手机日历；iPhone 可在分享面板选「存储到“文件”」再点开。`));
    } catch {
      setMsg(tr("The calendar file could not be created. Please try again in a moment.", "日历文件生成失败，请稍后重试。"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className="inline-flex max-w-full flex-col items-start">
      <button
        type="button"
        aria-label={tr(`Add “${trip.title}” to the phone's calendar`, `把「${trip.title}」加入手机日历`)}
        onClick={() => void onExport()}
        disabled={busy}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
        style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
      >
        <Icon d={PATHS.calendar} size={15} /> {busy ? tr("Creating…", "生成中…") : tr("Add to calendar", "加入手机日历")}
      </button>
      {msg && <span className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }} role="status">{msg}</span>}
    </span>
  );
}

// ---------- guide image lightbox (click-to-zoom) ----------
// Full-screen viewer for a guide stop's photo / AI illustration. Same zoom
// mechanics as the voucher lightbox (pinch, +/− buttons, wheel, double-tap,
// drag to pan) but presented on a dark backdrop suited to photos.
const GUIDE_IMG_MIN_SCALE = 1;
const GUIDE_IMG_MAX_SCALE = 6;

function GuideImageLightbox({ url, title, isAi, onClose }: { url: string; title: string; isAi: boolean; onClose: () => void }) {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  // Synchronous mirrors (see VoucherLightbox): pinch steps compose.
  const scaleRef = useRef(1);
  const offsetRef = useRef({ x: 0, y: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchDistRef = useRef<number | null>(null);
  const dragMovedRef = useRef(false);
  const lastTapRef = useRef(0);

  const commitView = (s: number, o: { x: number; y: number }) => {
    scaleRef.current = s;
    offsetRef.current = o;
    setScale(s);
    setOffset(o);
  };
  const clampOffset = (o: { x: number; y: number }, s: number) => {
    const el = viewportRef.current;
    if (!el) return o;
    const maxX = Math.max(0, (s - 1) * el.clientWidth * 0.6);
    const maxY = Math.max(0, (s - 1) * el.clientHeight * 0.6);
    return {
      x: Math.min(maxX, Math.max(-maxX, o.x)),
      y: Math.min(maxY, Math.max(-maxY, o.y)),
    };
  };
  const applyZoom = (next: number) => {
    const s = Math.min(GUIDE_IMG_MAX_SCALE, Math.max(GUIDE_IMG_MIN_SCALE, next));
    if (s === GUIDE_IMG_MIN_SCALE) {
      commitView(1, { x: 0, y: 0 });
      return;
    }
    const ratio = s / scaleRef.current;
    const prevOffset = offsetRef.current;
    commitView(s, clampOffset({ x: prevOffset.x * ratio, y: prevOffset.y * ratio }, s));
  };
  const zoomStep = (factor: number) => applyZoom(scaleRef.current * factor);
  const resetZoom = () => commitView(1, { x: 0, y: 0 });

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Re-clamps the pan offset at every step (zooming out never strands
      // the image off-screen).
      applyZoom(scaleRef.current * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // applyZoom only reads refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    viewportRef.current?.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragMovedRef.current = false;
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) pinchDistRef.current = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pointers = pointersRef.current;
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      if (!a || !b) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDistRef.current && pinchDistRef.current > 0) {
        applyZoom(scaleRef.current * (dist / pinchDistRef.current));
      }
      pinchDistRef.current = dist;
      dragMovedRef.current = true;
    } else if (pointers.size === 1) {
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) dragMovedRef.current = true;
      const s = scaleRef.current;
      if (s > 1) {
        const o = offsetRef.current;
        commitView(s, clampOffset({ x: o.x + dx, y: o.y + dy }, s));
      }
    }
  };
  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const wasTap = e.type === "pointerup" && !dragMovedRef.current && pointersRef.current.size === 1;
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchDistRef.current = null;
    if (wasTap) {
      const now = Date.now();
      if (now - lastTapRef.current < 320) {
        if (scaleRef.current > 1) resetZoom();
        else applyZoom(2.5);
        lastTapRef.current = 0;
      } else {
        lastTapRef.current = now;
      }
    }
  };

  const zoomBtnClass = "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-base font-semibold disabled:opacity-35";
  const chromeStyle = { borderColor: "rgb(255 255 255 / 0.28)", color: "#ffffff", background: "rgb(255 255 255 / 0.08)" };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tr(`Full-size picture: ${title}`, `图片大图：${title}`)}
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: "rgb(10 9 8 / 0.96)", color: "#ffffff" }}
    >
      <div className="flex items-center gap-2 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{title}</p>
          {isAi && <p className="text-xs" style={{ color: "rgb(255 255 255 / 0.65)" }}>{tr("Illustration", "示意图")}</p>}
        </div>
        <button
          type="button"
          aria-label={tr("Close the picture", "关闭图片大图")}
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
          style={chromeStyle}
        >
          <Icon d={PATHS.x} size={18} />
        </button>
      </div>
      <div
        ref={viewportRef}
        className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-3"
        style={{ touchAction: "none", cursor: scale > 1 ? "grab" : "default" }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPointer}
        onPointerCancel={endPointer}
      >
        <img
          src={url}
          alt={title}
          draggable={false}
          className="max-w-full select-none rounded-lg"
          style={{
            maxHeight: "74vh",
            objectFit: "contain",
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
            transformOrigin: "center center",
          }}
        />
      </div>
      <p className="px-4 pt-1 text-center text-xs" style={{ color: "rgb(255 255 255 / 0.6)" }}>{tr("Pinch / double-tap to zoom · drag to move", "双指 / 双击缩放 · 放大后拖动平移")}</p>
      <div className="flex items-center justify-center gap-3 px-4 pb-6 pt-2" role="group" aria-label={tr("Picture zoom", "图片缩放控制")}>
        <button
          type="button"
          aria-label={tr("Zoom out", "缩小图片")}
          disabled={scale <= GUIDE_IMG_MIN_SCALE}
          onClick={() => zoomStep(1 / 1.4)}
          className={zoomBtnClass}
          style={chromeStyle}
        >
          −
        </button>
        <button
          type="button"
          aria-label={tr("Fit to screen", "恢复适应屏幕大小")}
          onClick={resetZoom}
          className="flex h-8 min-w-16 shrink-0 items-center justify-center rounded-lg border px-2.5 text-[13px] font-semibold"
          style={chromeStyle}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          aria-label={tr("Zoom in", "放大图片")}
          disabled={scale >= GUIDE_IMG_MAX_SCALE}
          onClick={() => zoomStep(1.4)}
          className={zoomBtnClass}
          style={chromeStyle}
        >
          +
        </button>
      </div>
    </div>
  );
}

// ---------- scan preview + import undo (safe mode) ----------
// The scan never writes directly: this panel shows the staged preview with
// every item classified, the write rules spelled out,
// and — after a confirmed write — the batch summary with a one-tap undo that
// rolls back only that batch.
function ImportSafetyPanel({ preview, lastImport }: { preview: ScanPreview | null; lastImport: LastImport | null }) {
  const queryClient = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  // Per-item selection: writable entries (new / fills a missing item) start checked;
  // `off` holds the indexes the user unchecked. Reset for every new preview.
  const [off, setOff] = useState<ReadonlySet<number>>(new Set());
  // Undo is destructive: the first tap only asks, the second one undoes.
  const [confirmUndo, setConfirmUndo] = useState(false);
  // A new preview starts clean: selection reset and any message about the
  // previous preview cleared (a vanished preview keeps the result message).
  useEffect(() => {
    setOff(new Set());
    if (preview?.createdAt) setMsg(null);
  }, [preview?.createdAt]);
  useEffect(() => { setConfirmUndo(false); }, [lastImport?.id]);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  const confirmMut = useMutation({
    // previewCreatedAt binds the selection to the list the user reviewed;
    // the server refuses if a newer preview was staged in between.
    mutationFn: (v: { selectedIndexes: number[]; previewCreatedAt: string | null }) => api.confirmScanPreview(v),
    onSuccess: (r) => { setMsg(r.message); return invalidate(); },
    onError: () => setMsg(tr("Could not save. Please try again in a moment; the preview has been kept.", "确认写入失败，请稍后重试，预览清单已保留。")),
  });
  const discardMut = useMutation({
    // Bound to the list on screen, like confirming: a result that landed
    // meanwhile is not turned down unseen.
    mutationFn: () => api.discardScanPreview({ previewCreatedAt: preview?.createdAt ?? null }),
    onSuccess: (r) => { setMsg(r.ok ? tr("Preview discarded.", "已放弃本次预览。") : tr("The preview has changed. Please check it again.", "检索预览已更新，请重新核对。")); return invalidate(); },
    onError: () => setMsg(tr("Could not discard it. Please try again in a moment.", "放弃失败，请稍后重试。")),
  });
  const undoMut = useMutation({
    mutationFn: () => api.undoImportBatch({ batchId: lastImport ? lastImport.id : null }),
    onSuccess: (r) => { setMsg(r.message); setConfirmUndo(false); return invalidate(); },
    onError: () => setMsg(tr("Could not undo it. Please try again in a moment.", "撤销失败，请稍后重试。")),
  });
  const autoSaves = queryClient.getQueryData<Dashboard>(["dashboard"])?.settings?.autoSave === true;
  // Confirm and discard exclude each other while either is running.
  const previewBusy = confirmMut.isPending || discardMut.isPending;

  if (!preview && (!lastImport || lastImport.undone) && !msg) return null;

  // Skipped duplicates are never listed — the preview only shows
  // what will actually be written. Changes to bookings already stored come
  // first: they are the ones the user most needs to look at.
  const groups: Array<{ status: string; heading: string; hint: string }> = [
    { status: "cancel", heading: tr("Canceled", "已取消"), hint: tr("Leaves the itinerary once you confirm; can be restored", "确认后移出行程，可恢复") },
    { status: "update", heading: tr("Bookings changed", "预订有变"), hint: tr("Updates the existing item once you confirm", "确认后更新已有行程段") },
    { status: "add", heading: tr("New", "新增"), hint: "" },
    { status: "fill", heading: tr("Fills a missing item / becomes booked", "补充缺失行程段 / 转为已预订"), hint: "" },
  ];
  const writableItems = preview ? preview.items.filter((i) => i.status !== "skip") : [];
  const selectedItems = writableItems.filter((i) => !off.has(i.index));
  const selCount = (status: string): number => selectedItems.filter((i) => i.status === status).length;
  const selAdd = selCount("add");
  const selFill = selCount("fill");
  const selUpdate = selCount("update");
  const selCancel = selCount("cancel");
  const selText = [tr(`${selAdd} new`, `新增 ${selAdd}`), tr(`${selFill} filled in`, `补充缺失 ${selFill}`), ...(selUpdate > 0 ? [tr(`${selUpdate} updated`, `更新 ${selUpdate}`)] : []), ...(selCancel > 0 ? [tr(`${selCancel} canceled`, `取消 ${selCancel}`)] : [])].join(" · ");
  const writableTotal = writableItems.length;
  const toggleItem = (index: number) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });

  return (
    <section aria-label={tr("Scan preview and imports", "检索预览与导入管理")} className="mt-3">
      <div className="rounded-[var(--radius)] border p-4" style={{ borderColor: "var(--accent)", background: "var(--surface)" }}>
        {preview && (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-display text-lg font-bold" style={{ color: "var(--text)" }}>
                {tr("Scan preview · please confirm", "检索预览 · 待确认")}
              </h2>
              <span className="tnum text-xs" style={{ color: "var(--dim)" }}>
                {preview.scopeGapTitle ? tr(`Searched for this item only: ${preview.scopeGapTitle}`, `仅检索此行程段：${preview.scopeGapTitle}`) : preview.scopeTitle ? tr(`Synced this trip only: ${preview.scopeTitle}`, `仅同步本行程：${preview.scopeTitle}`) : tr("All trips", "全部行程")} · {localYmdOf(preview.createdAt)}
              </span>
            </div>
            {preview.summary && <p className="mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{preview.summary}</p>}
            {preview.items.length === 0 && (
              <div className="mt-3 rounded-lg px-3 py-3 text-sm leading-relaxed" style={{ background: "var(--danger-soft)", color: "var(--text)" }} role="status">
                <p className="flex items-start gap-1.5 font-semibold" style={{ color: "var(--danger)" }}>
                  <span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={15} /></span>
                  <span>{preview.scopeGapTitle ? tr("This item was still not found in your email", "此行程段在邮件中仍未找到") : tr("This scan found no new confirmations", "本次检索未找到新的确认邮件")}</span>
                </p>
                <p className="mt-1">
                  {preview.scopeGapTitle ? tr("You can fill it in yourself with “Fill in this item” on its card.", "可通过行程段卡片上的「仅补充此行程段」手动补充。") : tr("Existing trips are unchanged.", "已有行程保持原样。")}
                </p>
              </div>
            )}
            {preview.items.length > 0 && writableTotal === 0 && (
              <p className="mt-3 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
                {tr("Nothing new to save.", "无可写入的新内容。")}
              </p>
            )}
            <p className="tnum mt-2 text-sm font-semibold" style={{ color: "var(--text)" }}>
              {tr(`Will save ${selectedItems.length} · ${selText}`, `将写入 ${selectedItems.length} 条 · ${selText}`)}
            </p>
            <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{autoSaves && writableTotal > 0
              ? tr("New bookings are saved automatically. These you had turned down or deleted before, so they are only saved if you want them back.", "新预订会自动保存。这几条是你之前没选或删掉的，想要回来再保存。")
              : tr("Tick what you want · only ticked entries are saved · the daily scan will not bring up the others again", "逐条勾选 · 仅写入选中的条目 · 没选中的，每日自动检索不会再提")}</p>
            {groups.map((g) => {
              const items = preview.items.filter((i) => i.status === g.status);
              if (items.length === 0) return null;
              return (
                <div key={g.status} className="mt-3">
                  <h3 className="text-sm font-semibold" style={{ color: "var(--text)" }}>
                    {tr(`${g.heading} (${items.length})`, `${g.heading}（${items.length}）`)}<span className="ml-2 text-xs font-normal" style={{ color: "var(--dim)" }}>{g.hint}</span>
                  </h3>
                  <ul className="mt-1.5 space-y-1.5">
                    {items.map((item) => {
                      const checked = !off.has(item.index);
                      return (
                        <li key={item.index} className="flex rounded-lg border px-3 py-2" style={{ borderColor: "var(--border)", background: "var(--bg)", opacity: checked ? 1 : 0.55 }}>
                          <button
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            aria-label={tr(`Save this one: ${item.title}`, `写入此条：${item.title}`)}
                            onClick={() => toggleItem(item.index)}
                            className="-ml-2 mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center"
                          >
                            <span className="flex h-6 w-6 items-center justify-center rounded-md border" style={{ borderColor: checked ? "var(--accent)" : "var(--border)", background: checked ? "var(--accent)" : "transparent", color: "var(--accent-fg)" }}>
                              {checked && <Icon d={PATHS.check} size={14} />}
                            </span>
                          </button>
                          <div className="min-w-0 flex-1">
                            <p className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>
                              <span className="mr-1 inline-block align-[-2px]" style={{ color: CAT_COLORS[segCat(item)].fg }}><Icon d={segIconD(item)} size={14} /></span>
                              {item.status === "update" || item.status === "cancel" ? (item.targetTitles.join(tr(", ", "、")) || item.title) : item.title}
                              {item.tripTitle && <span className="ml-2 text-xs font-normal" style={{ color: "var(--accent)" }}>{item.tripTitle}</span>}
                            </p>
                            {item.status === "update" ? (
                              // What changes, old value → new value, one line per fact.
                              <ul className="tnum mt-1 space-y-0.5 text-[13px]" aria-label={tr(`Changes to ${item.title}`, `${item.title} 的变更`)}>
                                {item.changes.map((c) => (
                                  <li key={c.label} className="break-words" style={{ color: "var(--text)" }}>
                                    <span style={{ color: "var(--dim)" }}>{tr(`${c.label}  `, `${c.label}　`)}</span>
                                    <span className="line-through" style={{ color: "var(--dim)" }}>{c.oldValue}</span>
                                    {" → "}
                                    <span className="font-semibold" style={{ color: "var(--danger)" }}>{c.newValue}</span>
                                  </li>
                                ))}
                              </ul>
                            ) : item.status === "cancel" ? (
                              <p className="tnum mt-0.5 break-words text-xs" style={{ color: "var(--danger)" }}>{tr(`${item.dateLabel || item.startAt.slice(0, 10)}${item.bookingRef ? ` · ref ${item.bookingRef}` : ""} · canceled according to the email`, `${item.dateLabel || item.startAt.slice(0, 10)}${item.bookingRef ? ` · 预订号 ${item.bookingRef}` : ""} · 邮件显示这个预订已取消`)}</p>
                            ) : (
                              <p className="tnum mt-0.5 text-xs" style={{ color: item.matchesPlan ? "var(--accent)" : "var(--dim)", fontWeight: item.matchesPlan ? 600 : 400 }}>
                                {item.dateLabel || item.startAt.slice(0, 10)}{item.bookingRef ? tr(` · ref ${item.bookingRef}`, ` · 预订号 ${item.bookingRef}`) : ""} · {item.reason}{item.matchesPlan ? tr(" · becomes booked once you confirm", " · 确认后转为已预订") : ""}
                              </p>
                            )}
                            {item.note && (
                              <p className="mt-1 break-words text-xs leading-relaxed" style={{ color: "var(--text)" }}>{item.note}</p>
                            )}
                            <SourceLine sender={item.sender} subject={item.subject} sentAt={item.sentAt} messageId={item.messageId} what={item.title} />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
            <div className="mt-4 flex flex-wrap gap-2">
              {writableTotal > 0 && (
                <button
                  type="button"
                  aria-label={tr("Save the scan preview", "确认写入检索预览")}
                  onClick={() => confirmMut.mutate({ selectedIndexes: selectedItems.map((i) => i.index), previewCreatedAt: preview.createdAt })}
                  disabled={previewBusy || selectedItems.length === 0}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
                  style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
                >
                  <Icon d={PATHS.check} size={16} /> {confirmMut.isPending ? tr("Saving…", "正在写入…") : selectedItems.length === 0 ? tr("Nothing selected", "未选择任何条目") : tr(`Save ${selectedItems.length}`, `确认写入 ${selectedItems.length} 条`)}
                </button>
              )}
              <button
                type="button"
                aria-label={tr("Discard this scan preview", "放弃本次检索预览")}
                onClick={() => discardMut.mutate()}
                disabled={previewBusy}
                className="inline-flex h-8 items-center rounded-lg border px-3.5 text-[13px] disabled:opacity-60"
                style={{ borderColor: "var(--border)", color: "var(--text)" }}
              >
                {writableTotal > 0 ? tr("Discard", "放弃本次预览") : tr("Close preview", "关闭预览")}
              </button>
            </div>
          </>
        )}

        {lastImport && !lastImport.undone && (
          <div className={preview ? "mt-4 border-t pt-3" : ""} style={preview ? { borderColor: "var(--border)" } : undefined}>
            <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{lastImport.auto ? tr("Saved automatically from your email", "已从邮件自动保存") : lastImport.kind === "append" ? tr("Last addition", "最近一次追加结果") : tr("Last import", "最近一次导入结果")}</p>
            {(lastImport.titles ?? []).length > 0 && (
              <p className="mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>
                {(lastImport.titles ?? []).slice(0, 5).join(" · ")}
                {(lastImport.titles ?? []).length > 5 ? tr(` · and ${(lastImport.titles ?? []).length - 5} more`, ` · 另有 ${(lastImport.titles ?? []).length - 5} 条`) : ""}
              </p>
            )}
            <p className="tnum mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              {tr(`${lastImport.added} new · ${lastImport.filled} filled in${lastImport.updated > 0 ? ` · ${lastImport.updated} updated` : ""}${lastImport.cancelled > 0 ? ` · ${lastImport.cancelled} canceled` : ""}${lastImport.notes > 0 ? ` · ${lastImport.notes} note${plural(lastImport.notes)} added` : ""} · nothing else changed`, `新增 ${lastImport.added} · 补充缺失 ${lastImport.filled}${lastImport.updated > 0 ? ` · 更新 ${lastImport.updated}` : ""}${lastImport.cancelled > 0 ? ` · 取消 ${lastImport.cancelled}` : ""}${lastImport.notes > 0 ? ` · 追加备注 ${lastImport.notes}` : ""} · 其余内容未变更`)}
            </p>
            {!confirmUndo ? (
              <button
                type="button"
                aria-label={lastImport.kind === "append" ? tr("Undo this addition", "撤销本次追加") : tr("Undo this import", "撤销本次导入")}
                onClick={() => setConfirmUndo(true)}
                disabled={undoMut.isPending}
                className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
                style={{ borderColor: "var(--border)", color: "var(--danger)", background: "var(--surface)" }}
              >
                <Icon d={PATHS.refresh} size={15} /> {lastImport.kind === "append" ? tr("Undo this addition", "撤销本次追加") : tr("Undo this import", "撤销本次导入")}
              </button>
            ) : (
              <div className="mt-2 rounded-lg px-3 py-2.5" style={{ background: "var(--danger-soft)" }} role="alertdialog" aria-label={tr("Confirm undo", "确认撤销")}>
                <p className="text-sm leading-relaxed" style={{ color: "var(--text)" }}>
                  {tr(`Undoing this ${lastImport.kind === "append" ? "addition" : "import"} removes the items, vouchers and notes it saved, brings back the missing items it filled in, and reverts the bookings it updated or canceled. Anything you added by hand later is kept. Undo it?`, `撤销会移除这次${lastImport.kind === "append" ? "追加" : "导入"}写入的行程段、凭证与备注，恢复被它补上的缺失行程段，并还原被它更新或取消的预订；之后手动添加的内容会保留。确定撤销吗？`)}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-label={tr("Confirm undo", "确认撤销")}
                    onClick={() => undoMut.mutate()}
                    disabled={undoMut.isPending}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                    style={{ background: "var(--danger)", color: "#ffffff" }}
                  >
                    <Icon d={PATHS.refresh} size={15} /> {undoMut.isPending ? tr("Undoing…", "正在撤销…") : tr("Confirm undo", "确认撤销")}
                  </button>
                  <button
                    type="button"
                    aria-label={tr("Keep it", "取消撤销")}
                    onClick={() => setConfirmUndo(false)}
                    disabled={undoMut.isPending}
                    className="inline-flex h-8 items-center rounded-lg border px-3 text-[13px] disabled:opacity-60"
                    style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                  >
                    {tr("Cancel", "取消")}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        {lastImport && lastImport.undone && (
          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>{tr("The last import was undone.", "上次导入已撤销。")}</p>
        )}
        {msg && <p className="mt-3 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">{msg}</p>}
      </div>
    </section>
  );
}

// ---------- segment card ----------
type TripRef = { id: number; title: string; startDate: string; endDate: string };

function SegmentCard({ seg, tripId, trips, onMoved }: { seg: Segment; tripId: number; trips: TripRef[]; onMoved: (tripId: number) => void }) {
  const queryClient = useQueryClient();
  // Editing by hand: one form open at a time.
  const [tool, setTool] = useState<"edit" | "move" | null>(null);
  const [showFill, setShowFill] = useState(false);
  const [showNote, setShowNote] = useState(false);
  const [noteText, setNoteText] = useState(seg.userNote ?? "");
  const [fillTitle, setFillTitle] = useState("");
  const [fillDetail, setFillDetail] = useState("");
  const [fillTime, setFillTime] = useState(seg.startAt.slice(11, 16) || "12:00");
  const [fillRef, setFillRef] = useState("");
  const [fillType, setFillType] = useState<BookingType>("train");
  const [fillError, setFillError] = useState<string | null>(null);
  const [showPlanEdit, setShowPlanEdit] = useState(false);
  const [planTitle, setPlanTitle] = useState(seg.title);
  const [planDetail, setPlanDetail] = useState(seg.detailText);
  const [planDate, setPlanDate] = useState(seg.startAt.slice(0,10));
  const [planTime, setPlanTime] = useState(seg.startAt.slice(11,16) || "09:00");
  const [planType, setPlanType] = useState(seg.type);
  const [planMsg, setPlanMsg] = useState<string | null>(null);
  // Every opening starts from the stored values: edits abandoned with “Cancel”
  // must never ride along with a later, unrelated save.
  const openPlanEdit = () => {
    setPlanTitle(seg.title);
    setPlanDetail(seg.detailText);
    setPlanDate(seg.startAt.slice(0, 10));
    setPlanTime(seg.startAt.slice(11, 16) || "09:00");
    setPlanType(seg.type);
    setPlanMsg(null);
    setShowPlanEdit(true);
  };
  const planStartValue = `${planDate}T${planTime || "09:00"}`;
  const planStartValid = isValidStartValue(planStartValue);
  const planUpdateMut = useMutation({
    mutationFn: () => api.updatePlanSegment({ segmentId: seg.id, title: planTitle.trim(), detailText: planDetail, subtitle: seg.subtitle, startAt: planStartValue, type: (planType==="flight"||planType==="hotel"||planType==="activity" ? planType : "manual") as "flight"|"hotel"|"manual"|"activity" }),
    onSuccess: (r) => {
      if (!r.ok) { setPlanMsg(tr("Could not save: this planned item may have been booked or deleted already.", "保存失败：这个规划行程段可能已被转为已预订或删除。")); return; }
      setShowPlanEdit(false);
      return queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: () => setPlanMsg(tr("Could not save. Please check the date and try again.", "保存失败，请检查日期后重试。")),
  });
  const planDeleteMut = useMutation({
    mutationFn: () => api.deletePlanSegment({ segmentId: seg.id }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["dashboard"] });
  const noteMut = useMutation({
    mutationFn: () => api.updateSegmentNote({ segmentId: seg.id, note: noteText }),
    onSuccess: () => { invalidate(); setShowNote(false); },
  });
  const fillMut = useMutation({
    mutationFn: () =>
      api.addManualSegment({
        tripId,
        gapSegmentId: seg.id,
        // A missing night is filled by a stay (with the card's checkout day);
        // a missing leg by the kind of transport chosen.
        type: seg.gapKind === "stay" ? "hotel" : fillType,
        title: fillTitle.trim(),
        detailText: fillDetail.trim(),
        startAt: `${seg.startAt.slice(0, 10)}T${fillTime || "12:00"}`,
        endAt: seg.gapKind === "stay" ? seg.endAt : null,
        dateLabel: seg.dateLabel,
        address: null,
        bookingRef: fillRef.trim() === "" ? null : fillRef.trim(),
      }),
    onSuccess: () => { invalidate(); setShowFill(false); },
  });
  // “Fill in this item”: a gap-scoped paste/upload import. The recognition range is
  // prefilled from this gap (date + from/to), and confirming writes only
  // into this gap card — nothing else in the trip is touched.
  const [showGapImport, setShowGapImport] = useState(false);
  const [gapText, setGapText] = useState("");
  const [gapImages, setGapImages] = useState<ImportImage[]>([]);
  const [gapCandidates, setGapCandidates] = useState<Candidate[]>([]);
  const [gapMsg, setGapMsg] = useState<string | null>(null);
  const [gapAdding, setGapAdding] = useState(false);
  const gapFileRef = useRef<HTMLInputElement>(null);
  // Preview object URLs are released when the images are dropped (success,
  // removal) and when the card unmounts.
  const gapImagesRef = useRef<ImportImage[]>([]);
  gapImagesRef.current = gapImages;
  useEffect(() => () => { for (const im of gapImagesRef.current) URL.revokeObjectURL(im.previewUrl); }, []);
  const addGapFiles = async (files: FileList | File[]) => {
    const list = Array.from(files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
    if (list.length === 0) return;
    setGapAdding(true);
    setGapMsg(null);
    try {
      const room = Math.max(0, 6 - gapImagesRef.current.length);
      const encoded: ImportImage[] = [];
      for (const f of list.slice(0, room)) {
        encoded.push(await encodeImportImage(f));
      }
      setGapImages((prev) => {
        const keep = encoded.slice(0, Math.max(0, 6 - prev.length));
        for (const im of encoded.slice(keep.length)) URL.revokeObjectURL(im.previewUrl);
        return [...prev, ...keep];
      });
      setGapCandidates([]);
    } catch {
      setGapMsg(tr("One image could not be read. Please try another.", "有一张图片读取失败，请更换后重试。"));
    } finally {
      setGapAdding(false);
    }
  };
  const gapParseMut = useMutation({
    mutationFn: () =>
      api.parseImportMaterial({
        tripId,
        gapSegmentId: seg.id,
        text: gapText.trim(),
        images: gapImages.map((im) => ({ dataBase64: im.dataBase64, mimeType: im.mimeType })),
      }),
    onSuccess: (r) => {
      if (r.ok && r.segments.length > 0) {
        setGapCandidates(r.segments.map((s) => ({ ...s, _checked: true, _key: newCandidateKey() })));
        setGapMsg(r.message);
      } else {
        setGapCandidates([]);
        setGapMsg(r.message);
      }
    },
    onError: () => setGapMsg(tr("The request failed. Please try again in a moment.", "识别请求失败，请稍后重试。")),
  });
  const gapConfirmMut = useMutation({
    mutationFn: () => {
      const selected = gapCandidates.filter((c) => c._checked);
      const segs: ParsedSegment[] = selected.map(({ _checked, _key, ...rest }) => rest);
      return api.confirmImportedSegments({
        tripId,
        targetTripId: tripId,
        gapSegmentId: seg.id,
        createNew: false,
        summary: tr(`Fill in this item: ${seg.title}`, `仅补充此行程段：${seg.title}`),
        segments: segs,
        // Vouchers keep the full-quality encoding, not the downscaled copy
        // that was sent for recognition.
        voucherImages: gapImages.map((im) => ({
          dataBase64: im.voucherBase64,
          mimeType: im.voucherMimeType,
          label: segs.some((s) => s.hasQrCode) ? tr("Original voucher (QR code / barcode)", "凭证原图（二维码/条码）") : im.name || tr("Uploaded image", "上传的原图"),
        })),
      });
    },
    onSuccess: (r) => {
      if (!r.ok) {
        // Refused by the server (e.g. a date it can't accept, or the gap was
        // already filled): keep the candidates so the user can fix them.
        setGapMsg(r.message);
        return;
      }
      for (const im of gapImagesRef.current) URL.revokeObjectURL(im.previewUrl);
      setGapImages([]);
      setGapCandidates([]);
      setShowGapImport(false);
      return invalidate();
    },
    onError: () => setGapMsg(tr("Could not save. Please try again in a moment; the results have been kept.", "保存失败，请稍后重试，识别结果已保留。")),
  });
  const gapSelected = gapCandidates.filter((c) => c._checked);
  const gapSelectedCount = gapSelected.length;
  const gapInvalidIdx = gapSelected.findIndex((c) => !isValidStartValue(c.startAt));
  // “Search email again”: a gap-scoped mailbox re-search. The server spawns a
  // targeted search (this gap's date, from/to city names + airport codes,
  // carriers and travel-agent senders incl. American Express Travel) and
  // stages a preview locked to this card; nothing is written until the
  // user confirms in the preview panel above.
  const [gapSearchMsg, setGapSearchMsg] = useState<string | null>(null);
  const gapRescanMut = useMutation({
    mutationFn: () => api.rescanGapFromEmail({ gapSegmentId: seg.id }),
    onSuccess: (r) => { setGapSearchMsg(r.message); invalidate(); },
    onError: () => setGapSearchMsg(tr("The search could not start. Please try again in a moment.", "检索启动失败，请稍后重试。")),
  });
  const deleteMut = useMutation({
    mutationFn: () => api.deleteSegment({ segmentId: seg.id }),
    onSuccess: invalidate,
  });
  // Permanent deletes ask first (a stray tap at the gate must not lose a
  // boarding pass): the id being confirmed, or "segment" for the card.
  const [confirmDelete, setConfirmDelete] = useState<number | "segment" | null>(null);
  const [lightboxVoucher, setLightboxVoucher] = useState<Voucher | null>(null);
  const voucherInputRef = useRef<HTMLInputElement>(null);
  const [voucherMsg, setVoucherMsg] = useState<string | null>(null);
  const addVoucherMut = useMutation({
    mutationFn: (input: { dataBase64: string; mimeType: string; label: string }) =>
      api.addSegmentVoucher({ segmentId: seg.id, dataBase64: input.dataBase64, mimeType: input.mimeType, label: input.label }),
    onSuccess: () => { invalidate(); setVoucherMsg(tr("Voucher saved.", "凭证已保存。")); },
    onError: () => setVoucherMsg(tr("The voucher could not be saved. Please try another image.", "凭证保存失败，请更换图片后重试。")),
  });
  const deleteVoucherMut = useMutation({
    mutationFn: (voucherId: number) => api.deleteSegmentVoucher({ voucherId }),
    onSuccess: () => { setConfirmDelete(null); return invalidate(); },
    onError: () => setVoucherMsg(tr("The voucher could not be deleted. Please try again in a moment.", "删除凭证失败，请稍后重试。")),
  });
  const onVoucherFile = async (file: File) => {
    setVoucherMsg(null);
    try {
      if (file.type === "application/pdf") {
        const enc = await fileToBase64(file);
        addVoucherMut.mutate({ dataBase64: enc.dataBase64, mimeType: "application/pdf", label: file.name || tr("Voucher PDF", "凭证 PDF") });
      } else if (file.type.startsWith("image/")) {
        const enc = await encodeImageFile(file);
        addVoucherMut.mutate({ dataBase64: enc.dataBase64, mimeType: enc.mimeType, label: file.name || tr("Original voucher (QR code / barcode)", "凭证原图（二维码/条码）") });
      } else {
        setVoucherMsg(tr("Vouchers must be an image or a PDF.", "仅支持图片或 PDF 凭证。"));
      }
    } catch {
      setVoucherMsg(tr("The voucher could not be read. Please try another image.", "凭证读取失败，请更换图片后重试。"));
    }
  };

  const isGap = seg.type === "gap";
  const isPlan = !!(seg as any).isPlan;
  const nav = useNavApp();
  const navHref = seg.address ? directionsUrl(nav, { address: seg.address }) : null;
  const phones = phoneNumbers(seg.detailText, seg.subtitle, seg.userNote);
  const [showDriver, setShowDriver] = useState(false);
  const iconD = segIconD(seg);
  const typeLabel = isPlan
    ? tr(`${segTypeLabel(seg.type)} · planned`, `${segTypeLabel(seg.type)} · 规划`)
    : isGap
      ? (seg.gapKind === "stay" ? tr("Stay missing", "住宿待补充") : tr("Missing", "待补充"))
      : seg.type === "manual" && seg.source === "manual"
        ? tr("Transport · filled in", "交通 · 已补充")
        : segTypeLabel(seg.type);
  // Booked: a solid stripe and a filled badge in the category hue. A plan
  // (not booked yet) keeps the dashed outline, in the same hue.
  const cat = CAT_COLORS[segCat(seg)];

  return (
    <article
      className={`rounded-[var(--radius)] border p-5 ${isGap || isPlan ? "border-dashed" : "cat-stripe"}`}
      style={{
        ...catVar(cat.fg),
        background: isGap ? "var(--danger-soft)" : isPlan ? "var(--surface-alt)" : "var(--surface)",
        borderColor: isGap ? "var(--danger)" : isPlan ? cat.fg : "var(--border)",
        opacity: isPlan ? 0.92 : 1,
      }}
      aria-label={seg.title}
    >
      <div className="flex items-start gap-3">
        <span
          className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border"
          style={{
            background: isGap || isPlan ? "transparent" : cat.fg,
            borderColor: cat.fg,
            color: isGap || isPlan ? cat.fg : "var(--surface)",
          }}
        >
          <Icon d={iconD} size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-bold" style={{ color: cat.fg, letterSpacing: "0.14em" }}>{isPlan ? tr("Planned", "规划") : typeLabel}</span>
            {isPlan && <span className="rounded-full px-2 py-0.5 text-[11px] font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Planned", "规划")}</span>}
            {!isPlan && !isGap && <span className="rounded-full px-2 py-0.5 text-[11px] font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{tr("Booked", "已预订")}</span>}
            {seg.provider && <span className="text-xs" style={{ color: "var(--dim)" }}>{seg.provider}</span>}
            {seg.bookingRef && <CopyChip text={seg.bookingRef} />}
          </div>
          <h3 className="font-display mt-1 break-words text-xl font-bold leading-snug" style={{ color: "var(--text)" }}>{seg.title}</h3>
          {seg.subtitle && <p className="mt-0.5 break-words text-sm" style={{ color: "var(--dim)" }}>{seg.subtitle}</p>}

          <div className="font-mono-num mt-2 space-y-0.5 break-words text-sm" style={{ color: "var(--text)" }}>
            <p>{seg.startLabel}</p>
            {seg.endLabel && <p>{seg.endLabel}</p>}
          </div>

          {seg.priceText && (() => {
            const price = splitPriceText(seg.priceText);
            return (
              <p className="mt-2 text-sm" style={{ color: "var(--text)" }}>
                <span className="font-mono-num font-semibold">{price.main}</span>
                {price.note && <span className="ml-2 break-words text-xs font-normal" style={{ color: "var(--dim)" }}>{price.note}</span>}
              </p>
            );
          })()}
          {seg.detailText && <p className="mt-2 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{seg.detailText}</p>}

          {seg.alertText && (
            <p className="mt-2 flex items-start gap-1.5 text-sm font-medium" style={{ color: "var(--danger)" }}>
              <span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={15} /></span>
              <span className="min-w-0 break-words">{seg.alertText}</span>
            </p>
          )}

          <ChangeNotice seg={seg} />

          {seg.address && (
            <p className="mt-2 flex items-start gap-1.5 text-sm" style={{ color: "var(--dim)" }}>
              <span className="mt-0.5 shrink-0"><Icon d={PATHS.pin} size={15} /></span>
              <span className="min-w-0 break-words">{seg.address}</span>
            </p>
          )}
          {/* Once a later email changed the booking, sourceDate is that email's: it does not belong next to the first one's subject. */}
          {!isGap && !isPlan && <SourceLine sender={seg.sourceSender} subject={seg.sourceSubject} sentAt={seg.changeNote ? null : seg.sourceDate} messageId={seg.sourceMessageId} what={seg.title} />}

          {seg.vouchers.length > 0 && (
            <div className="mt-3 rounded-lg border p-3" style={{ borderColor: "var(--border)", background: "var(--surface-alt)" }} aria-label={tr(`Original vouchers of ${seg.title}`, `${seg.title} 的凭证原图`)}>
              <p className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: "var(--text)" }}>
                <span style={{ color: "var(--accent)" }}><Icon d={PATHS.qr} size={16} /></span>
                {tr("Original voucher", "凭证原图")}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                {seg.vouchers.map((v) => {
                  return (
                    <span key={v.id} className="inline-flex flex-col items-stretch">
                      <button
                        type="button"
                        aria-label={tr(`Enlarge voucher: ${v.label || seg.title}`, `放大查看凭证：${v.label || seg.title}`)}
                        onClick={() => setLightboxVoucher(v)}
                        className="block overflow-hidden rounded-lg border text-left"
                        style={{ borderColor: "var(--border)", background: "#ffffff" }}
                      >
                        <VoucherThumb voucher={v} alt={v.label || tr(`Voucher thumbnail of ${seg.title}`, `${seg.title} 凭证原图缩略图`)} />
                        <span className="flex items-center gap-1 px-2 py-1.5 text-[11px] font-medium" style={{ color: "#1e4d3f", background: "#e3efe9" }}>
                          <Icon d={PATHS.expand} size={11} />{tr(" Enlarge to scan", " 放大扫码")}
                        </span>
                      </button>
                      {/* Delete sits below the thumbnail — never over the “Enlarge to scan” tap target. */}
                      <button
                        type="button"
                        aria-label={tr(`Delete voucher: ${v.label || seg.title}`, `删除凭证：${v.label || seg.title}`)}
                        onClick={() => setConfirmDelete(v.id)}
                        disabled={deleteVoucherMut.isPending}
                        className="mt-1 inline-flex h-7 items-center justify-center gap-1 rounded-md text-[12px] font-medium disabled:opacity-60"
                        style={{ color: "var(--danger)", background: "transparent" }}
                      >
                        <Icon d={PATHS.x} size={12} />{tr(" Delete", " 删除")}
                      </button>
                    </span>
                  );
                })}
              </div>
              {typeof confirmDelete === "number" && seg.vouchers.some((v) => v.id === confirmDelete) && (
                <div className="mt-2 rounded-lg px-3 py-2" style={{ background: "var(--danger-soft)" }} role="alertdialog" aria-label={tr("Confirm deleting the voucher", "确认删除凭证")}>
                  <p className="text-sm" style={{ color: "var(--text)" }}>
                    {tr(`This cannot be undone: “${seg.vouchers.find((v) => v.id === confirmDelete)?.label || "Original voucher"}”. Delete it?`, `删除后无法恢复：「${seg.vouchers.find((v) => v.id === confirmDelete)?.label || "凭证原图"}」。确定删除吗？`)}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <button
                      type="button"
                      aria-label={tr("Confirm deleting the voucher", "确认删除凭证")}
                      onClick={() => deleteVoucherMut.mutate(confirmDelete)}
                      disabled={deleteVoucherMut.isPending}
                      className="h-8 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                      style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                    >
                      {deleteVoucherMut.isPending ? tr("Deleting…", "正在删除…") : tr("Delete", "确认删除")}
                    </button>
                    <button
                      type="button"
                      aria-label={tr("Keep the voucher", "取消删除凭证")}
                      onClick={() => setConfirmDelete(null)}
                      className="h-8 rounded-lg border px-3 text-[13px]"
                      style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                    >
                      {tr("Cancel", "取消")}
                    </button>
                  </div>
                </div>
              )}
              <p className="mt-1.5 break-words text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
                {seg.vouchers.map((v) => v.label).filter(Boolean).join(tr("; ", "；"))}
              </p>
            </div>
          )}
          {lightboxVoucher && <VoucherLightbox voucher={lightboxVoucher} segTitle={seg.title} onClose={() => setLightboxVoucher(null)} />}
          {showDriver && seg.address && <DriverCard name={seg.title} address={seg.address} phone={phones[0] ?? null} onClose={() => setShowDriver(false)} />}
          {voucherMsg && <p className="mt-2 text-sm" style={{ color: "var(--dim)" }} role="status">{voucherMsg}</p>}

          {seg.userNote && !showNote && (
            <p className="mt-2 break-words rounded-lg px-3 py-2 text-sm" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
              {tr(`Note: ${seg.userNote}`, `备注：${seg.userNote}`)}
            </p>
          )}

          {seg.appendedNotes.length > 0 && (
            <div className="mt-2 space-y-2" aria-label={tr(`Notes added to ${seg.title}`, `${seg.title} 的追加备注`)}>
              {seg.appendedNotes.map((n) => (
                <div key={n.id} className="rounded-lg px-3 py-2" style={{ background: "var(--accent-soft)", color: "var(--text)" }}>
                  <p className="text-xs font-semibold" style={{ color: "var(--accent)" }}>{tr("Added notes", "追加备注")}</p>
                  <p className="mt-0.5 break-words text-sm leading-relaxed">{n.text}</p>
                  {n.attachments.length > 0 && (
                    <span className="mt-2 flex flex-wrap gap-2">
                      {n.attachments.map((a, ai) => (
                        a.url ? (
                          <a key={ai} href={a.url} target="_blank" rel="noopener" aria-label={tr(`Open the image of this note: ${a.label || seg.title}`, `打开追加备注原图：${a.label || seg.title}`)} className="block overflow-hidden rounded-lg border" style={{ borderColor: "var(--border)" }}>
                            {a.contentType === "application/pdf" ? (
                              <span className="flex h-16 w-16 items-center justify-center text-xs font-medium" style={{ color: "var(--accent)", background: "var(--surface)" }}>{tr("Attached PDF", "附件 PDF")}</span>
                            ) : (
                              <img src={a.url} alt={a.label || tr(`Image attached to a note on ${seg.title}`, `${seg.title} 追加备注原图`)} className="h-16 w-16 object-cover" />
                            )}
                          </a>
                        ) : null
                      ))}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {seg.address && navHref && (
              <a
                href={navHref}
                target="_blank"
                rel="noopener"
                aria-label={tr(`Directions to ${seg.title}`, `导航到 ${seg.title}`)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium"
                style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
              >
                <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
              </a>
            )}
            {seg.address && <CopyAddressButton address={seg.address} place={seg.title} />}
            {seg.address && !isGap && (
              <button
                type="button"
                aria-label={tr(`Show the driver: ${seg.title}`, `给司机看：${seg.title}`)}
                onClick={() => setShowDriver(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium"
                style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
              >
                <Icon d={PATHS.car} size={15} />{tr(" Show the driver", " 给司机看")}
              </button>
            )}
            <PhoneLinks phones={phones} />
            {isGap && !showFill && (
              <button
                type="button"
                aria-label={seg.gapKind === "stay" ? tr(`Enter the stay for ${seg.title}`, `补充录入 ${seg.title} 的住宿`) : tr(`Enter the transport for ${seg.title}`, `补充录入 ${seg.title} 的交通`)}
                onClick={() => setShowFill(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold"
                style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
              >
                <Icon d={PATHS.plus} size={15} /> {seg.gapKind === "stay" ? tr("Enter this stay", "补充此住宿") : tr("Enter this transport", "补充此交通行程段")}
              </button>
            )}
            {isGap && !showGapImport && (
              <button
                type="button"
                aria-label={tr(`Fill in this item: ${seg.title}`, `仅补充此行程段：${seg.title}`)}
                onClick={() => setShowGapImport(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold"
                style={{ borderColor: "var(--danger)", color: "var(--danger)", background: "var(--surface)" }}
              >
                <Icon d={PATHS.spark} size={15} />{tr(" Fill in this item", " 仅补充此行程段")}
              </button>
            )}
            {isGap && (
              <button
                type="button"
                aria-label={tr(`Search email again: ${seg.title}`, `重新检索邮件：${seg.title}`)}
                onClick={() => gapRescanMut.mutate()}
                disabled={gapRescanMut.isPending}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold disabled:opacity-60"
                style={{ borderColor: "var(--danger)", color: "var(--danger)", background: "var(--surface)" }}
              >
                <Icon d={PATHS.mail} size={15} /> {gapRescanMut.isPending ? tr("Starting…", "正在启动检索…") : tr("Search email again", "重新检索邮件")}
              </button>
            )}
            {isPlan && !showPlanEdit && (
              <>
                <button type="button" aria-label={tr(`Edit planned item: ${seg.title}`, `编辑规划行程段：${seg.title}`)} onClick={openPlanEdit} className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
                  <Icon d={PATHS.note} size={15} />{tr(" Edit plan", " 编辑计划")}
                </button>
                <button type="button" aria-label={tr(`Delete planned item: ${seg.title}`, `删除规划行程段：${seg.title}`)} onClick={() => planDeleteMut.mutate()} className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium" style={{ color: "var(--danger)", background: "transparent" }}>
                  <Icon d={PATHS.x} size={13} />{tr(" Delete", " 删除")}
                </button>
              </>
            )}
            {!showNote && (
              <button
                type="button"
                aria-label={tr(`Add a note to ${seg.title}`, `为 ${seg.title} 添加备注`)}
                onClick={() => { setNoteText(seg.userNote ?? ""); setShowNote(true); }}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium"
                style={{ color: "var(--text)", background: "transparent" }}
              >
                <Icon d={PATHS.note} size={15} /> {seg.userNote ? tr("Edit note", "编辑备注") : tr("Add note", "添加备注")}
              </button>
            )}
            {!isGap && (
              <>
                <button
                  type="button"
                  aria-label={tr(`Add a voucher to ${seg.title}`, `给 ${seg.title} 添加凭证原图`)}
                  onClick={() => voucherInputRef.current?.click()}
                  disabled={addVoucherMut.isPending}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium disabled:opacity-60"
                  style={{ color: "var(--text)", background: "transparent" }}
                >
                  <Icon d={PATHS.qr} size={13} /> {addVoucherMut.isPending ? tr("Saving voucher…", "正在保存凭证…") : seg.vouchers.length > 0 ? tr("Add another voucher", "继续添加凭证") : tr("Add voucher", "添加凭证原图")}
                </button>
                <input
                  ref={voucherInputRef}
                  type="file"
                  accept="image/*,application/pdf"
                  aria-label={tr(`Choose a voucher file (image or PDF) for ${seg.title}`, `选择 ${seg.title} 的凭证文件（图片或 PDF）`)}
                  className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; if (f) void onVoucherFile(f); e.target.value = ""; }}
                />
              </>
            )}
            {!isGap && !isPlan && (
              <>
                <button
                  type="button"
                  aria-label={tr(`Edit the details of ${seg.title}`, `修改 ${seg.title} 的信息`)}
                  aria-expanded={tool === "edit"}
                  onClick={() => setTool((t) => (t === "edit" ? null : "edit"))}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium"
                  style={{ color: "var(--text)", background: "transparent" }}
                >
                  <Icon d={PATHS.note} size={13} />{tr(" Edit", " 修改")}
                </button>
                <button
                  type="button"
                  aria-label={tr(`Move ${seg.title} to another trip`, `把 ${seg.title} 移到其他行程`)}
                  aria-expanded={tool === "move"}
                  onClick={() => setTool((t) => (t === "move" ? null : "move"))}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium"
                  style={{ color: "var(--text)", background: "transparent" }}
                >
                  <Icon d={PATHS.move} size={13} />{tr(" Move to another trip", " 移到其他行程")}
                </button>
              </>
            )}
            {!isPlan && confirmDelete !== "segment" && (
              <button
                type="button"
                aria-label={isGap ? tr(`Not needed: ${seg.title}`, `不需要这一段：${seg.title}`) : tr(`Delete ${seg.title}`, `删除 ${seg.title}`)}
                onClick={() => setConfirmDelete("segment")}
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium"
                style={{ color: "var(--danger)", background: "transparent" }}
              >
                <Icon d={PATHS.x} size={15} /> {isGap ? tr("Not needed", "不需要这一段") : tr("Delete", "删除")}
              </button>
            )}
            {!isPlan && confirmDelete === "segment" && (
              <span className="inline-flex flex-wrap items-center gap-2" role="alertdialog" aria-label={isGap ? tr("Confirm removing the missing-item card", "确认移除待补充卡片") : tr("Confirm deleting the item", "确认删除行程段")}>
                <span className="text-[12.5px]" style={{ color: "var(--danger)" }}>
                  {isGap ? tr("Remove this card? It will not come up again.", "移除这张卡片？之后不会再提示这一段。") : seg.source === "email" ? tr("Delete this item and its vouchers? The daily scan will not bring it back.", "删除这个行程段及其凭证？每日自动检索不会再把它加回来。") : tr("Delete this item and its vouchers?", "删除这个行程段及其凭证？")}
                </span>
                <button
                  type="button"
                  aria-label={isGap ? tr(`Confirm removing ${seg.title}`, `确认移除 ${seg.title}`) : tr(`Confirm deleting ${seg.title}`, `确认删除 ${seg.title}`)}
                  onClick={() => deleteMut.mutate()}
                  disabled={deleteMut.isPending}
                  className="h-7 rounded-md px-2.5 text-[12.5px] font-semibold disabled:opacity-60"
                  style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                >
                  {deleteMut.isPending ? tr("Deleting…", "正在删除…") : isGap ? tr("Remove", "确认移除") : tr("Delete", "确认删除")}
                </button>
                <button
                  type="button"
                  aria-label={tr("Keep it", "取消删除")}
                  onClick={() => setConfirmDelete(null)}
                  className="h-7 rounded-md border px-2.5 text-[12.5px]"
                  style={{ borderColor: "var(--border)", color: "var(--text)" }}
                >
                  {tr("Cancel", "取消")}
                </button>
              </span>
            )}
          </div>

          {tool === "edit" && !isGap && !isPlan && <SegmentEditForm seg={seg} onClose={() => setTool(null)} />}
          {tool === "move" && !isGap && !isPlan && <SegmentMoveForm seg={seg} trips={trips} onClose={() => setTool(null)} onMoved={onMoved} />}

          {isGap && gapSearchMsg && (
            <p className="mt-2 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--surface)", color: "var(--text)" }} role="status">{gapSearchMsg}</p>
          )}

          {showNote && (
            <div className="mt-3">
              <label htmlFor={`note-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Note", "备注")}</label>
              <textarea
                id={`note-${seg.id}`}
                value={noteText}
                onChange={(e) => setNoteText(e.target.value)}
                rows={2}
                className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                placeholder={tr("e.g. pick up the rental car right after landing…", "例如：落地后先去取租的车…")}
              />
              <div className="mt-2 flex gap-2">
                <button type="button" aria-label={tr("Save note", "保存备注")} onClick={() => noteMut.mutate()} disabled={noteMut.isPending} className="h-8 rounded-lg px-3 text-[13px] font-medium" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
                  {tr("Save note", "保存备注")}
                </button>
                <button type="button" aria-label={tr("Cancel editing the note", "取消备注编辑")} onClick={() => setShowNote(false)} className="h-8 rounded-lg border px-3 text-[13px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
                  {tr("Cancel", "取消")}
                </button>
              </div>
            </div>
          )}

          {showPlanEdit && isPlan && (
            <form className="mt-3 space-y-3 rounded-lg p-3" style={{ background: "var(--surface)" }} onSubmit={(e)=>{e.preventDefault(); if(!planTitle.trim()){ setPlanMsg(tr("Please enter a name for the planned item.", "请填写规划行程段名称。")); return; } if(planStartValid) planUpdateMut.mutate();}}>
              <div>
                <label htmlFor={`plan-title-${seg.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Name of the planned item", "规划行程段名称")}</label>
                <input {...FIELDS.updatePlanSegment.title} id={`plan-title-${seg.id}`} value={planTitle} onChange={(e)=>setPlanTitle(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`plan-date-${seg.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Date", "日期")}</label>
                  <input {...FIELDS.updatePlanSegment.startAt} id={`plan-date-${seg.id}`} type="date" value={planDate} onChange={(e)=>setPlanDate(e.target.value)} className="tnum mt-1 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
                </div>
                <div>
                  <label htmlFor={`plan-time-${seg.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Time", "时间")}</label>
                  <input id={`plan-time-${seg.id}`} type="time" value={planTime} onChange={(e)=>setPlanTime(e.target.value)} className="tnum mt-1 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
                </div>
                <div>
                  <label htmlFor={`plan-type-${seg.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Type", "方式 / 类型")}</label>
                  <select id={`plan-type-${seg.id}`} value={planType} onChange={(e)=>setPlanType(e.target.value)} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} aria-label={tr("Type of the planned item", "规划行程段方式")}>
                    <option value="flight">{tr("Flight", "飞机")}</option>
                    <option value="manual">{tr("Train / car / overland", "火车 / 自驾 / 陆路")}</option>
                    <option value="hotel">{tr("Hotel", "酒店")}</option>
                    <option value="activity">{tr("Activity", "活动")}</option>
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor={`plan-detail-${seg.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Options · duration · price", "可选方式 · 耗时 · 价位")}</label>
                <textarea id={`plan-detail-${seg.id}`} value={planDetail} onChange={(e)=>setPlanDetail(e.target.value)} rows={3} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
              </div>
              {!planStartValid && <p className="text-xs" style={{ color: "var(--danger)" }} role="status">{tr("Please enter a valid date and time.", "请填写有效的日期和时间。")}</p>}
              {planMsg && <p className="text-xs" style={{ color: "var(--danger)" }} role="status">{planMsg}</p>}
              <div className="flex gap-2">
                <button type="submit" aria-label={tr("Save planned item", "保存规划行程段")} disabled={planUpdateMut.isPending || !planStartValid || !planTitle.trim()} className="h-8 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Save", "保存")}</button>
                <button type="button" aria-label={tr("Cancel editing the plan", "取消编辑规划")} onClick={()=>setShowPlanEdit(false)} className="h-8 rounded-lg border px-3 text-[13px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Cancel", "取消")}</button>
              </div>
            </form>
          )}
          {showFill && (
            <form
              className="mt-3 space-y-3 rounded-lg p-3"
              style={{ background: "var(--surface)" }}
              onSubmit={(e) => { e.preventDefault(); if (!fillTitle.trim()) { setFillError(tr("Please enter a name.", "请填写行程段名称。")); return; } setFillError(null); fillMut.mutate(); }}
            >
              <div>
                <label htmlFor={`fill-title-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{seg.gapKind === "stay" ? tr("Name of the stay", "住宿名称") : tr("Name of the transport", "交通行程段名称")}</label>
                <input
                  {...FIELDS.addManualSegment.title}
                  id={`fill-title-${seg.id}`}
                  value={fillTitle}
                  onChange={(e) => { setFillTitle(e.target.value); setFillError(null); }}
                  className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                  style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                  placeholder={seg.gapKind === "stay" ? tr("e.g. Harbor View Hotel", "例如：某某酒店") : tr("e.g. Origin → Destination", "例如：出发地 → 到达地")}
                />
                {fillError && <p className="mt-1 text-xs" style={{ color: "var(--danger)" }} role="status">{fillError}</p>}
              </div>
              {seg.gapKind !== "stay" && (
                <div>
                  <label htmlFor={`fill-type-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Means of transport", "交通方式")}</label>
                  <select
                    id={`fill-type-${seg.id}`}
                    value={fillType}
                    onChange={(e) => { if (isBookingType(e.target.value)) setFillType(e.target.value); }}
                    className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                    style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                  >
                    {LEG_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor={`fill-time-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{seg.gapKind === "stay" ? tr("Check-in time", "入住时间") : tr("Departure time", "出发时间")}</label>
                  <input
                    id={`fill-time-${seg.id}`}
                    type="time"
                    value={fillTime}
                    onChange={(e) => setFillTime(e.target.value)}
                    className="tnum mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                    style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                  />
                </div>
                <div>
                  <label htmlFor={`fill-ref-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Booking number (optional)", "预订号（可选）")}</label>
                  <input
                    id={`fill-ref-${seg.id}`}
                    value={fillRef}
                    onChange={(e) => setFillRef(e.target.value)}
                    className="tnum mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                    style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                  />
                </div>
              </div>
              <div>
                <label htmlFor={`fill-detail-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Details (optional)", "细节（可选）")}</label>
                <textarea
                  id={`fill-detail-${seg.id}`}
                  value={fillDetail}
                  onChange={(e) => setFillDetail(e.target.value)}
                  rows={2}
                  className="mt-1 w-full rounded-lg border px-3 py-2 text-sm"
                  style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                  placeholder={seg.gapKind === "stay" ? tr("Room type, address, price, cancellation terms…", "房型、地址、价格、取消政策…") : tr("Train number, seat, arrival time, price…", "车次、座位、到达时间、价格…")}
                />
              </div>
              <div className="flex gap-2">
                <button type="submit" aria-label={tr("Save this entry", "保存补充录入")} disabled={fillMut.isPending || !fillTitle.trim()} className="h-8 rounded-lg px-3 text-[13px] font-semibold" style={{ background: "var(--danger)", color: "var(--danger-fg)" }}>
                  {tr("Save", "保存并补充")}
                </button>
                <button type="button" aria-label={tr("Cancel this entry", "取消补充录入")} onClick={() => setShowFill(false)} className="h-8 rounded-lg border px-3 text-[13px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
                  {tr("Cancel", "取消")}
                </button>
              </div>
            </form>
          )}

          {showGapImport && (
            <div className="mt-3 rounded-lg p-3" style={{ background: "var(--surface)" }}>
              <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{tr("Fill in this item", "仅补充此行程段")}</p>
              <p className="tnum mt-1 text-xs" style={{ color: "var(--dim)" }}>
                {seg.dateLabel} · {seg.startLabel} → {seg.endLabel}
              </p>
              <div className="mt-3">
                <label htmlFor={`gap-text-${seg.id}`} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Paste the confirmation text for this item", "粘贴此行程段的确认文本")}</label>
                <textarea
                  {...FIELDS.parseImportMaterial.text}
                  id={`gap-text-${seg.id}`}
                  value={gapText}
                  onChange={(e) => { setGapText(e.target.value); setGapCandidates([]); }}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData.files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
                    if (files.length > 0) { e.preventDefault(); void addGapFiles(files); }
                  }}
                  rows={4}
                  className="mt-1 w-full rounded-lg border px-3 py-2 text-sm leading-relaxed"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  placeholder={tr("Paste the confirmation text for this item", "粘贴此行程段的确认文本")}
                />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label={tr(`Upload images for ${seg.title}`, `为 ${seg.title} 上传图片`)}
                  onClick={() => gapFileRef.current?.click()}
                  disabled={gapAdding || gapImages.length >= 6}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] disabled:opacity-60"
                  style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                >
                  <Icon d={PATHS.image} size={15} /> {gapAdding ? tr("Reading images…", "正在读取图片…") : gapImages.length > 0 ? tr(`Add more images (${gapImages.length}/6)`, `继续添加图片（${gapImages.length}/6）`) : tr("Upload screenshot / boarding pass", "上传截图 / 登机牌")}
                </button>
                <input
                  ref={gapFileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  aria-label={tr(`Choose confirmation images for ${seg.title}`, `选择 ${seg.title} 的确认图片`)}
                  className="hidden"
                  onChange={(e) => { if (e.target.files) void addGapFiles(e.target.files); e.target.value = ""; }}
                />
              </div>
              {gapImages.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2" aria-label={tr("Images chosen for this item", "此行程段已选图片")}>
                  {gapImages.map((im) => (
                    <span key={im.id} className="relative inline-block">
                      <img src={im.previewUrl} alt={im.name} className="h-16 w-16 rounded-lg border object-cover" style={{ borderColor: "var(--border)" }} />
                      <button
                        type="button"
                        aria-label={tr(`Remove image ${im.name}`, `移除图片 ${im.name}`)}
                        onClick={() => { URL.revokeObjectURL(im.previewUrl); setGapImages((prev) => prev.filter((x) => x.id !== im.id)); setGapCandidates([]); }}
                        className="absolute -right-2 -top-2 flex h-8 w-8 items-center justify-center rounded-full"
                        style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                      >
                        <Icon d={PATHS.x} size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  aria-label={tr(`Read this item: ${seg.title}`, `识别此行程段：${seg.title}`)}
                  onClick={() => gapParseMut.mutate()}
                  disabled={gapParseMut.isPending || gapAdding || (gapText.trim().length === 0 && gapImages.length === 0)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                  style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                >
                  <Icon d={PATHS.spark} size={15} /> {gapParseMut.isPending ? tr("Reading…", "正在识别…") : tr("Read this item", "识别此行程段")}
                </button>
                <button
                  type="button"
                  aria-label={tr("Cancel filling in this item", "取消补充此行程段")}
                  onClick={() => setShowGapImport(false)}
                  className="inline-flex h-8 items-center rounded-lg border px-3 text-[13px]"
                  style={{ borderColor: "var(--border)", color: "var(--text)" }}
                >
                  {tr("Cancel", "取消")}
                </button>
              </div>
              {gapMsg && <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }} role="status">{gapMsg}</p>}
              {gapCandidates.length > 0 && (
                <div className="mt-3">
                  <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{tr("Result — check it, then fill in this item", "识别结果 — 核对后仅补充此行程段")}</p>
                  <div className="mt-2 space-y-2">
                    {gapCandidates.map((c, idx) => (
                      <div key={c._key} className="flex items-start gap-2.5 rounded-lg border p-3" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={c._checked}
                          aria-label={tr(`${c._checked ? "Leave out" : "Include"}: ${c.title}`, `${c._checked ? "不计入" : "计入"}：${c.title}`)}
                          onClick={() => setGapCandidates((prev) => prev.map((x, i) => (i === idx ? { ...x, _checked: !x._checked } : x)))}
                          className="-ml-1 mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center"
                        >
                          <span className="flex h-6 w-6 items-center justify-center rounded-md border" style={{ borderColor: c._checked ? "var(--accent)" : "var(--border)", background: c._checked ? "var(--accent)" : "transparent", color: "var(--accent-fg)" }}>
                            {c._checked && <Icon d={PATHS.check} size={14} />}
                          </span>
                        </button>
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>
                            {c.title}
                            {c.hasQrCode && <span className="ml-2 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}>{tr("With QR code", "含二维码凭证")}</span>}
                          </p>
                          <p className="tnum mt-0.5 text-sm" style={{ color: "var(--dim)" }}>{c.startLabel}{c.endLabel ? ` → ${c.endLabel}` : ""}</p>
                          {(c.provider || c.bookingRef || c.priceText) && (
                            <p className="tnum mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                              {[c.provider, c.bookingRef ? tr(`Ref ${c.bookingRef}`, `预订号 ${c.bookingRef}`) : "", c.priceText ?? ""].filter(Boolean).join(" · ")}
                            </p>
                          )}
                          {c.detailText && <p className="mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{c.detailText}</p>}
                          {c._checked && !isValidStartValue(c.startAt) && (
                            <p className="mt-1 text-xs font-medium" style={{ color: "var(--danger)" }} role="status">{tr("No valid date was recognized, so it cannot be saved. Please use “Enter this transport” instead.", "未识别出有效日期，无法写入；请改用「补充此交通行程段」手动填写。")}</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      aria-label={tr("Confirm filling in this item", "确认补充此行程段")}
                      onClick={() => gapConfirmMut.mutate()}
                      disabled={gapConfirmMut.isPending || gapSelectedCount === 0 || gapInvalidIdx >= 0}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                      style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                    >
                      <Icon d={PATHS.check} size={15} /> {gapConfirmMut.isPending ? tr("Saving…", "正在写入…") : tr(`Fill in this item (${gapSelectedCount})`, `确认补充此行程段（${gapSelectedCount} 个）`)}
                    </button>
                    <button
                      type="button"
                      aria-label={tr("Discard the results for this item", "放弃此行程段的识别结果")}
                      onClick={() => { setGapCandidates([]); setGapMsg(null); }}
                      className="inline-flex h-8 items-center rounded-lg border px-3 text-[13px]"
                      style={{ borderColor: "var(--border)", color: "var(--text)" }}
                    >
                      {tr("Discard", "放弃结果")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}


// ---------- idea-first creation ----------
function IdeaForm({ onCreated }: { onCreated: (tripId: number) => void }) {
  const queryClient = useQueryClient();
  const homeCity = queryClient.getQueryData<Dashboard>(["dashboard"])?.settings?.homeCity ?? "";
  const [origin, setOrigin] = useState(homeCity);
  const [destText, setDestText] = useState("");
  const [startDate, setStartDate] = useState(todayLocal());
  // Text-backed while editing: a numeric controlled input coerces every
  // keystroke ("" -> 1), so typing "21" over the default became "121".
  // Keep the raw digits in state and clamp only the derived number.
  const [daysText, setDaysText] = useState("2");
  const [partyText, setPartyText] = useState("2");
  const days = Math.min(60, Math.max(1, Number.parseInt(daysText, 10) || 1));
  const partySize = Math.min(30, Math.max(1, Number.parseInt(partyText, 10) || 1));
  const [budgetText, setBudgetText] = useState("");
  const [transportPref, setTransportPref] = useState("");
  const [notesText, setNotesText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const endDate = (() => { const d = new Date(`${startDate}T00:00:00`); d.setDate(d.getDate() + Math.max(0, days)); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; })();
  const mut = useMutation({
    mutationFn: () => api.createIdeaTrip({
      origin: origin.trim(),
      destinations: destText.split(/[、,，/·]/).map((s) => s.trim()).filter(Boolean),
      startDate, endDate, partySize, budgetText: budgetText.trim() ? budgetText.trim() : null, transportPref,
      notes: notesText.trim(),
    }),
    // Navigate only once the new trip is in the dashboard data: until then
    // the mutation stays pending, so the button can't create a second trip.
    onSuccess: async (r) => {
      if (!r.ok || !r.tripId) { setMsg(tr("Could not create it. Please check the origin and destinations and try again.", "创建失败，请检查出发地和目的地后重试。")); return; }
      await queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      onCreated(r.tripId);
    },
    onError: () => setMsg(tr("Could not create it. Please try again.", "创建失败，请重试。")),
  });
  const canSubmit = origin.trim().length > 0 && destText.trim().length > 0 && startDate && !mut.isPending;
  const inputCls = "mt-1 w-full rounded-lg border px-3 py-2.5 text-sm";
  const inputStyle: React.CSSProperties = { borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" };
  return (
    <section aria-label={tr("Plan a new trip", "新建行程规划")} className="mt-5">
      <div className="rounded-[var(--radius)] border p-4" style={{ borderColor: "var(--accent)", background: "var(--surface)" }}>
        <h2 className="font-display text-lg" style={{ color: "var(--text)" }}>{tr("Plan a new trip", "新建行程规划")}</h2>
        <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{tr("Creates a draft itinerary, a list of what to book and a day-by-day guide; the status updates as you book.", "生成行程草案、待预订事项与逐日游玩攻略，预订完成后更新状态。")}</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="idea-origin" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("From", "出发地")}</label>
            <input {...FIELDS.createIdeaTrip.origin} id="idea-origin" value={origin} onChange={(e)=>setOrigin(e.target.value)} className={inputCls} style={inputStyle} placeholder={tr("Seattle", "上海")} />
          </div>
          <div>
            <label htmlFor="idea-dest" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Destinations (separate several with commas)", "目的地（可多城，用、隔开）")}</label>
            <input id="idea-dest" value={destText} onChange={(e)=>setDestText(e.target.value)} className={inputCls} style={inputStyle} placeholder={tr("Austin", "达拉斯")} />
          </div>
          <div>
            <label htmlFor="idea-start" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Departure date", "出发日期")}</label>
            <input id="idea-start" type="date" value={startDate} onChange={(e)=>setStartDate(e.target.value)} className={`tnum ${inputCls}`} style={inputStyle} />
          </div>
          <div>
            <label htmlFor="idea-days" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Number of days", "行程天数")}</label>
            <input id="idea-days" type="text" inputMode="numeric" autoComplete="off" value={daysText} onChange={(e)=>setDaysText(e.target.value.replace(/[^0-9]/g, "").slice(0, 3))} onBlur={()=>setDaysText(String(days))} onFocus={(e)=>e.target.select()} className={`tnum ${inputCls}`} style={inputStyle} />
            <p className="tnum mt-1 text-xs" style={{ color: "var(--dim)" }}>{tr(`Back on ${endDate} · ${days+1} day${plural(days+1)} in total`, `返程 ${endDate} · 共 ${days+1} 天行程窗口`)}</p>
          </div>
          <div>
            <label htmlFor="idea-party" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Travelers", "人数")}</label>
            <input {...FIELDS.createIdeaTrip.partySize} id="idea-party" type="text" inputMode="numeric" autoComplete="off" value={partyText} onChange={(e)=>setPartyText(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))} onBlur={()=>setPartyText(String(partySize))} onFocus={(e)=>e.target.select()} className={`tnum ${inputCls}`} style={inputStyle} />
          </div>
          <div>
            <label htmlFor="idea-budget" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Total budget (optional)", "总预算（可选）")}</label>
            <input id="idea-budget" value={budgetText} onChange={(e)=>setBudgetText(e.target.value)} className={inputCls} style={inputStyle} placeholder="$800" />
          </div>
          <div>
            <label htmlFor="idea-transport" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Preferred transport (optional)", "交通偏好（可选）")}</label>
            <select id="idea-transport" value={transportPref} onChange={(e)=>setTransportPref(e.target.value)} className={inputCls} style={inputStyle} aria-label={tr("Preferred transport", "交通偏好")}>
              <option value="">{tr("Any", "不限")}</option>
              <option value="flight">{tr("Flight", "飞机优先")}</option>
              <option value="car">{tr("Car", "自驾优先")}</option>
              <option value="train">{tr("Train", "火车优先")}</option>
            </select>
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="idea-notes" className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("My wishes (optional)", "我的要求（可选）")}</label>
            <textarea {...FIELDS.createIdeaTrip.notes} id="idea-notes" rows={3} value={notesText} onChange={(e)=>setNotesText(e.target.value)} placeholder={tr("e.g. a hot spring, no early starts, one place I must see…", "如：想泡一次温泉、不想太早出门、某家店必去…")} className={`${inputCls} resize-y leading-relaxed`} style={inputStyle} />
            <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{tr("Saved as a trip note and used as “Special requests” when the guide is written.", "保存为本趟行程备注；生成游玩攻略时自动带入问卷的「特殊需求」。")}</p>
          </div>
        </div>
        {msg && <p className="mt-2 text-sm" style={{ color: "var(--danger)" }}>{msg}</p>}
        <button type="button" aria-label={tr("Create trip plan", "生成行程规划")} disabled={!canSubmit} onClick={()=>mut.mutate()} className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}>
          <Icon d={PATHS.spark} size={16} /> {mut.isPending ? tr("Creating…", "正在生成…") : tr("Create trip plan", "生成行程规划")}
        </button>
      </div>
    </section>
  );
}

// ---------- booking todo (derived from plan/booked segments) ----------
function BookingTodoSection({ trip }: { trip: Trip }) {
  const queryClient = useQueryClient();
  const [newTitle, setNewTitle] = useState("");
  const [newDate, setNewDate] = useState(trip.startDate);
  const [addError, setAddError] = useState<string | null>(null);
  const plans = trip.segments.filter((s:any)=>s.isPlan);
  const bookeds = trip.segments.filter((s:any)=>!s.isPlan && s.type!=="gap");
  const total = (trip as any).bookingTotal ?? (plans.length+bookeds.length);
  const done = (trip as any).bookingDone ?? bookeds.length;
  const markMut = useMutation({ mutationFn: () => api.setTripStatus({ tripId: trip.id, status: "booked" }), onSuccess: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }) });
  const addMut = useMutation({ mutationFn: () => api.addPlanSegment({ tripId: trip.id, title: newTitle.trim(), type: "manual", startAt: `${newDate}T10:00`, detailText: tr("Planned · not booked", "计划 · 未订") }), onSuccess: () => { setNewTitle(""); queryClient.invalidateQueries({ queryKey: ["dashboard"] }); } });
  if (total===0 && (trip as any).status==="booked") return null;
  return (
    <div className="mt-3 rounded-[var(--radius)] border p-4" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="tnum text-sm font-semibold" style={{ color: "var(--text)" }}>{tr(`Booked ${done}/${total}`, `已预订 ${done}/${total}`)}</p>
        <span className="rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{(trip as any).status==="planning" ? tr("Planning", "规划中") : (trip as any).status==="partial" ? tr("Partly booked", "预订中") : tr("Confirmed", "已确认")}</span>
      </div>
      <div className="mt-2 h-2 overflow-hidden rounded-full" style={{ background: "var(--surface-alt)" }} aria-hidden="true">
        <div className="h-full rounded-full" style={{ width: `${total?Math.round(done/total*100):0}%`, background: "var(--accent)" }} />
      </div>
      <ul className="mt-3 space-y-2">
        {bookeds.map((s:any)=>(<li key={s.id} className="flex items-start gap-2 text-sm" style={{ color: "var(--text)" }}><span style={{ color: "var(--accent)" }}><Icon d={PATHS.check} size={15}/></span><span className="min-w-0 flex-1 break-words">{s.title} <span className="text-xs" style={{ color: "var(--dim)" }}>{tr("Booked", "已预订")}</span></span></li>))}
        {plans.map((s:any)=>(<li key={s.id} className="flex items-start gap-2 text-sm" style={{ color: "var(--text)" }}><span className="mt-0.5 h-4 w-4 shrink-0 rounded-full border" style={{ borderColor: "var(--border)" }} /><span className="min-w-0 flex-1 break-words">{s.title} <span className="text-xs" style={{ color: "var(--dim)" }}>{tr(`To book · ${s.dateLabel}`, `待预订 · ${s.dateLabel}`)}</span></span></li>))}
      </ul>
      {plans.length===0 && total>0 && <p className="mt-2 text-sm font-semibold" style={{ color: "var(--accent)" }}>{tr("Everything is booked · confirmed", "全部已预订 · 已确认")}</p>}
      {(trip as any).status!=="booked" && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" aria-label={tr("Mark as confirmed by hand", "手动标记为已确认")} onClick={()=>markMut.mutate()} disabled={markMut.isPending} className="h-8 rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Mark as confirmed", "标记为已确认")}</button>
        </div>
      )}
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(e)=>{e.preventDefault(); if(!newTitle.trim()){ setAddError(tr("Please enter a name for the planned item.", "请填写规划行程段名称。")); return; } setAddError(null); addMut.mutate();}}>
        <label htmlFor={`add-plan-${trip.id}`} className="sr-only">{tr("Add a planned item by hand", "手动添加规划行程段")}</label>
        <input {...FIELDS.addPlanSegment.title} id={`add-plan-${trip.id}`} value={newTitle} onChange={(e)=>{setNewTitle(e.target.value); setAddError(null);}} placeholder={tr("Add a planned item, e.g. Dallas → Austin", "添加规划行程段，如：达拉斯 → 奥斯汀")} className="h-9 min-w-0 flex-1 rounded-lg border px-3 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
        <label htmlFor={`add-plan-date-${trip.id}`} className="sr-only">{tr("Date of the planned item", "规划行程段日期")}</label>
        <input {...FIELDS.addPlanSegment.startAt} id={`add-plan-date-${trip.id}`} type="date" value={newDate} onChange={(e)=>setNewDate(e.target.value)} className="tnum h-9 rounded-lg border px-3 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
        <button type="submit" aria-label={tr("Add planned item", "添加规划行程段")} disabled={!newTitle.trim()||addMut.isPending} className="h-9 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Add", "添加")}</button>
        {addError && <p className="w-full text-xs" style={{ color: "var(--danger)" }} role="status">{addError}</p>}
      </form>
    </div>
  );
}

// ---------- paste / upload import ----------
type ParsedSegment = ApiResponse<typeof api, "parseImportMaterial">["segments"][number];
// dataBase64/mimeType: the bounded copy sent for recognition.
// voucherBase64/voucherMimeType: the full-quality copy stored as the
// voucher original (a dense boarding-pass barcode must stay scannable).
type ImportImage = { id: string; name: string; previewUrl: string; dataBase64: string; mimeType: string; voucherBase64: string; voucherMimeType: string };
// _key: stable identity for React lists (titles are editable, so they can't be keys).
type Candidate = ParsedSegment & { _checked: boolean; _key: string };
let candidateKeySeq = 0;
function newCandidateKey(): string {
  candidateKeySeq += 1;
  return `cand-${Date.now().toString(36)}-${candidateKeySeq}`;
}
type AppendItemT = ApiResponse<typeof api, "parseAppendMaterial">["items"][number];
type AppendResolution = "add" | "update" | "note" | "ignore";
type AppendCandidate = AppendItemT & { _resolution: AppendResolution };
function defaultAppendResolution(action: AppendItemT["action"]): AppendResolution {
  return action === "add" ? "add" : action === "update" ? "update" : action === "note" ? "note" : "ignore";
}

async function encodeImageFile(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  if (file.type === "image/jpeg" || file.type === "image/png") {
    return fileToBase64(file);
  }
  // Convert webp/heic-ish/other formats to JPEG via canvas (inference accepts JPEG/PNG only)
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(tr("The image could not be read", "图片读取失败")));
      el.src = url;
    });
    const maxEdge = 2048;
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return fileToBase64(file);
    // JPEG has no alpha: without a white base, transparent areas (a QR code
    // on a transparent WebP/GIF) would be composited onto black.
    ctx2d.fillStyle = "#ffffff";
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) return fileToBase64(file);
    return fileToBase64(blob);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Voucher originals from an import: the untouched file when it is a
// JPEG/PNG of reasonable size, otherwise a high-quality re-encode (white
// base, long edge ≤ 2560px) — never the 1600px recognition copy.
const VOUCHER_PASSTHROUGH_BYTES = 2_500_000;
async function encodeVoucherImage(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  if ((file.type === "image/jpeg" || file.type === "image/png") && file.size <= VOUCHER_PASSTHROUGH_BYTES) {
    return fileToBase64(file);
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(tr("The image could not be read", "图片读取失败")));
      el.src = url;
    });
    const scale = Math.min(1, 2560 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return fileToBase64(file);
    ctx2d.fillStyle = "#ffffff";
    ctx2d.fillRect(0, 0, canvas.width, canvas.height);
    ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) return fileToBase64(file);
    return fileToBase64(blob);
  } catch {
    // Undecodable here (e.g. HEIC on a desktop browser): keep the bytes.
    return fileToBase64(file);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// One picked/pasted image → its recognition copy + its voucher original.
async function encodeImportImage(file: File): Promise<ImportImage> {
  const enc = await encodeImageForInference(file);
  const voucher = await encodeVoucherImage(file);
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name || tr("Pasted image", "粘贴的图片"),
    previewUrl: URL.createObjectURL(file),
    dataBase64: enc.dataBase64,
    mimeType: enc.mimeType,
    voucherBase64: voucher.dataBase64,
    voucherMimeType: voucher.mimeType,
  };
}

// Inference-bound uploads are ALWAYS normalized here first: any format the
// browser can decode (PNG screenshots, HEIC photos, WebP…) is drawn to a
// canvas, scaled to a bounded edge and re-encoded as JPEG with a bounded
// byte size. Passing a raw full-resolution PNG screenshot straight through
// (the old JPEG/PNG fast path) is what made vision inference reject the
// request outright. If the browser cannot decode the file, the original
// bytes go up unchanged and the server-side normalizer takes over.
async function encodeImageForInference(file: File): Promise<{ dataBase64: string; mimeType: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(tr("The image could not be read", "图片读取失败")));
      el.src = url;
    });
    const attempts: Array<{ edge: number; quality: number }> = [
      { edge: 1600, quality: 0.86 },
      { edge: 1440, quality: 0.78 },
      { edge: 1280, quality: 0.72 },
      { edge: 1120, quality: 0.68 },
    ];
    for (const [idx, attempt] of attempts.entries()) {
      const scale = Math.min(1, attempt.edge / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) return fileToBase64(file);
      // JPEG has no alpha: flatten transparent screenshots onto white.
      ctx2d.fillStyle = "#ffffff";
      ctx2d.fillRect(0, 0, canvas.width, canvas.height);
      ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", attempt.quality));
      if (!blob) continue;
      if (blob.size <= 1_100_000 || idx === attempts.length - 1) return fileToBase64(blob);
    }
    return fileToBase64(file);
  } catch {
    return fileToBase64(file);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function ImportSection({ trips, mode, trip, onImported, forceExpanded }: { trips: Trip[]; mode: "new" | "trip"; trip?: Trip | null; onImported?: (tripId: number, created: boolean) => void; forceExpanded?: boolean }) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [images, setImages] = useState<ImportImage[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [appendItems, setAppendItems] = useState<AppendCandidate[]>([]);
  const [parseSummary, setParseSummary] = useState("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [addingFiles, setAddingFiles] = useState(false);
  // Scope is locked by the caller: mode "trip" always writes into `trip`
  // (no destination selector); mode "new" always creates a new trip. From a
  // trip panel the user can explicitly switch a mismatched result to a new
  // trip via the one-line hint below — that is the only escape hatch.
  const lockedTrip = mode === "trip" ? (trip ?? null) : null;
  const [forceNew, setForceNew] = useState(false);
  const effectiveCreateNew = mode === "new" || forceNew;
  const effectiveTargetTripId = effectiveCreateNew ? null : (lockedTrip ? lockedTrip.id : null);
  const gaps = lockedTrip && !forceNew ? lockedTrip.segments.filter((s) => s.type === "gap") : [];
  const hasMaterial = text.trim().length > 0 || images.length > 0;
  const storageKey = mode === "trip" && lockedTrip ? `import-trip-${lockedTrip.id}-open` : "import-new-open";
  const panelTitle = mode === "trip" ? tr("Add trip information", "补充行程信息") : tr("New trip", "新建行程");
  // The whole import panel lives in a small collapsible card: collapsed by
  // default, expanded only when the user taps the header. The choice is
  // remembered on this device; form state lives in this component, so
  // folding the card never loses pasted text, images, or parse results.
  const regionId = useId();
  const [expanded, setExpanded] = useState<boolean>(() => {
    if (forceExpanded) return true;
    try {
      return window.localStorage.getItem(storageKey) === "1";
    } catch {
      return false;
    }
  });
  const toggleExpanded = () => {
    setExpanded((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(storageKey, next ? "1" : "0");
      } catch {
        // Storage unavailable — folding still works for this view.
      }
      return next;
    });
  };

  // Latest images for unmount cleanup and for capacity checks made while an
  // earlier batch is still encoding.
  const imagesRef = useRef<ImportImage[]>([]);
  imagesRef.current = images;
  useEffect(() => () => { for (const im of imagesRef.current) URL.revokeObjectURL(im.previewUrl); }, []);
  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
    if (list.length === 0) return;
    setAddingFiles(true);
    setStatusMsg(null);
    try {
      const room = Math.max(0, 6 - imagesRef.current.length);
      const accepted = list.slice(0, room);
      if (list.length > room) setStatusMsg(tr(`Up to 6 images at a time; the first ${room} were taken.`, `一次最多上传 6 张图片，已取前 ${room} 张。`));
      const encoded: ImportImage[] = [];
      for (const f of accepted) encoded.push(await encodeImportImage(f));
      // Re-check the cap against the state at commit time (two batches can
      // overlap): anything over 6 is dropped and its preview released.
      setImages((prev) => {
        const keep = encoded.slice(0, Math.max(0, 6 - prev.length));
        for (const im of encoded.slice(keep.length)) URL.revokeObjectURL(im.previewUrl);
        return [...prev, ...keep];
      });
      setCandidates([]);
      setAppendItems([]);
    } catch {
      setStatusMsg(tr("One image could not be read. Please try another.", "有一张图片读取失败，请更换后重试。"));
    } finally {
      setAddingFiles(false);
    }
  };

  const parseMut = useMutation({
    mutationFn: () =>
      api.parseImportMaterial({
        tripId: lockedTrip ? lockedTrip.id : null,
        gapSegmentId: null,
        text: text.trim(),
        images: images.map((im) => ({ dataBase64: im.dataBase64, mimeType: im.mimeType })),
      }),
    onSuccess: (r) => {
      if (r.ok && r.segments.length > 0) {
        setCandidates(r.segments.map((s) => ({ ...s, _checked: true, _key: newCandidateKey() })));
        setParseSummary(r.summary);
        setStatusMsg(r.message);
      } else {
        setCandidates([]);
        setParseSummary("");
        setStatusMsg(r.message);
      }
    },
    onError: () => setStatusMsg(tr("Could not read it. Please try again in a moment.", "识别失败，请稍后重试。")),
  });

  const confirmMut = useMutation({
    mutationFn: () => {
      const selected = candidates.filter((c) => c._checked);
      const segs: ParsedSegment[] = selected.map(({ _checked, _key, ...rest }) => rest);
      return api.confirmImportedSegments({
        tripId: effectiveTargetTripId,
        targetTripId: effectiveTargetTripId,
        gapSegmentId: null,
        createNew: effectiveCreateNew,
        summary: parseSummary,
        segments: segs,
        // Full-quality originals as vouchers (not the recognition copies).
        voucherImages: images.map((im) => ({
          dataBase64: im.voucherBase64,
          mimeType: im.voucherMimeType,
          label: segs.some((s) => s.hasQrCode) ? tr("Original voucher (QR code / barcode)", "凭证原图（二维码/条码）") : im.name || tr("Uploaded image", "上传的原图"),
        })),
      });
    },
    onSuccess: (r) => {
      if (!r.ok) {
        // Refused (nothing or only an undoable part written): keep the
        // candidates and the selection so the user can fix and retry.
        setStatusMsg(r.message);
        if (r.batchId != null) void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
        return;
      }
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      setCandidates([]);
      setParseSummary("");
      setText("");
      setForceNew(false);
      for (const im of images) URL.revokeObjectURL(im.previewUrl);
      setImages([]);
      const destTitles = r.tripIds.map((id) => trips.find((t) => t.id === id)?.title).filter(Boolean);
      const destText = r.createdTripIds.length > 0
        ? tr("New trip created", "已新建行程并写入")
        : lockedTrip && !effectiveCreateNew
          ? tr(`Saved to “${lockedTrip.title}”`, `已写入「${lockedTrip.title}」`)
          : destTitles.length > 0
            ? tr(`Saved to “${destTitles.join("”, “")}”`, `已写入「${destTitles.join("」、「")}」`)
            : tr("Saved to ", "已写入");
      setStatusMsg(tr(`${destText} · ${r.added} item${plural(r.added)} added${r.updated ? ` · ${r.updated} item${plural(r.updated)} updated` : ""}`, `${destText} · 新增 ${r.added} 个行程段${r.updated ? ` · 更新 ${r.updated} 个行程段` : ""}`));
      const firstTripId = r.tripIds[0];
      if (firstTripId != null && onImported) onImported(firstTripId, r.createdTripIds.includes(firstTripId));
    },
    onError: () => setStatusMsg(tr("Could not save. Please try again in a moment; the results have been kept.", "保存失败，请稍后重试，识别结果已保留。")),
  });

  // Incremental append (trip mode only): parse classifies each item as
  // new / update / note / to decide and confirmAppend writes only what the
  // preview showed — the guide, other segments and the checklist are
  // never regenerated or reordered by an append.
  const isAppendMode = mode === "trip" && lockedTrip != null && !forceNew;
  const appendParseMut = useMutation({
    mutationFn: () =>
      api.parseAppendMaterial({
        tripId: lockedTrip!.id,
        text: text.trim(),
        images: images.map((im) => ({ dataBase64: im.dataBase64, mimeType: im.mimeType })),
      }),
    onSuccess: (r) => {
      if (r.ok && r.items.length > 0) {
        setAppendItems(r.items.map((it) => ({ ...it, _resolution: defaultAppendResolution(it.action) })));
        setParseSummary(r.summary);
        setStatusMsg(r.message);
      } else {
        setAppendItems([]);
        setParseSummary("");
        setStatusMsg(r.message);
      }
    },
    onError: () => setStatusMsg(tr("Could not read it. Please try again in a moment.", "识别失败，请稍后重试。")),
  });
  // Ignored items are never sent (the server takes at most 20 items).
  const appendActiveItems = appendItems.filter((it) => it._resolution !== "ignore");
  const appendConfirmMut = useMutation({
    mutationFn: () =>
      api.confirmAppend({
        tripId: lockedTrip!.id,
        summary: parseSummary,
        items: appendActiveItems.map((it) => ({
          resolution: it._resolution,
          segment: it.segment,
          matchedSegmentId: it.matchedSegmentId,
          noteText: it.noteText,
          noteDate: it.noteDate,
          noteSegmentId: it.noteSegmentId,
        })),
        voucherImages: images.map((im) => ({
          dataBase64: im.voucherBase64,
          mimeType: im.voucherMimeType,
          label: appendActiveItems.some((it) => it.segment?.hasQrCode) ? tr("Original voucher (QR code / barcode)", "凭证原图（二维码/条码）") : im.name || tr("Uploaded image", "上传的原图"),
        })),
      }),
    onSuccess: (r) => {
      if (!r.ok) {
        setStatusMsg(r.message);
        return;
      }
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      setAppendItems([]);
      setParseSummary("");
      setText("");
      for (const im of images) URL.revokeObjectURL(im.previewUrl);
      setImages([]);
      const priceText = r.priceNotes.length > 0 ? tr(` ${r.priceNotes.join("; ")}.`, ` ${r.priceNotes.join("；")}。`) : "";
      // Only promise an undo when this append actually recorded a batch.
      setStatusMsg(tr(`${r.message}.${priceText}${r.batchId != null ? " You can undo this on the home page under “Last import”." : ""}`, `${r.message}。${priceText}${r.batchId != null ? " 可在首页「最近一次导入结果」中撤销本次追加。" : ""}`));
    },
    onError: () => setStatusMsg(tr("Could not save. Please try again in a moment; the results have been kept.", "保存失败，请稍后重试，识别结果已保留。")),
  });
  const updateAppendItem = (idx: number, patch: Partial<AppendCandidate>) => {
    setAppendItems((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };
  const updateAppendSegment = (idx: number, patch: Partial<ParsedSegment>) => {
    setAppendItems((prev) => prev.map((c, i) => (i === idx && c.segment ? { ...c, segment: { ...c.segment, ...patch } } : c)));
  };
  // Switching an item to “Add as a note” seeds its note text once; afterwards
  // the textarea is fully user-controlled (it can be cleared).
  const setAppendResolution = (idx: number, resolution: AppendResolution) => {
    setAppendItems((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        if (resolution === "note" && !c.noteText && c.segment) {
          return { ...c, _resolution: resolution, noteText: `${c.segment.title}${c.segment.detailText ? ` · ${c.segment.detailText}` : ""}` };
        }
        return { ...c, _resolution: resolution };
      }),
    );
  };
  const appendActiveCount = appendActiveItems.length;
  // Adds / updates must carry a real start date (an empty datetime field
  // would otherwise reach the server as "").
  const appendInvalidIdx = appendItems.findIndex(
    (it) => (it._resolution === "add" || it._resolution === "update") && it.segment != null && !isValidStartValue(it.segment.startAt),
  );
  const appendOverLimit = appendActiveCount > 20;

  const selectedCount = candidates.filter((c) => c._checked).length;
  const candidateInvalidIdx = candidates.findIndex((c) => c._checked && !isValidStartValue(c.startAt));
  const candidatesOverLimit = selectedCount > 12;
  // Date-mismatch hint (trip mode = append preview): every dated add/update
  // sits more than 3 days outside this trip's range, so the material almost
  // certainly belongs to another journey. Show one line + a small switch to
  // create a new trip instead — never bounce the user back to a home flow.
  const mismatchInfo = useMemo(() => {
    if (!lockedTrip || forceNew) return null;
    const dated = appendItems
      .filter((it) => (it._resolution === "add" || it._resolution === "update") && it.segment && isValidStartValue(it.segment.startAt))
      .map((it) => (it.segment ? it.segment.startAt.slice(0, 10) : ""));
    if (dated.length === 0) return null;
    const allFar = dated.every((d) => {
      if (d < lockedTrip.startDate) return daysBetween(d, lockedTrip.startDate) > 3;
      if (d > lockedTrip.endDate) return daysBetween(lockedTrip.endDate, d) > 3;
      return false;
    });
    if (!allFar) return null;
    return { dates: [...new Set(dated)].join(tr(", ", "、")), range: `${lockedTrip.startDate} – ${lockedTrip.endDate}` };
  }, [appendItems, lockedTrip, forceNew]);
  // “Create a new trip instead”: the parsed bookings move over as new-trip candidates (no
  // second recognition round); notes stay out of a new trip.
  const switchToNewTrip = () => {
    const segs = appendItems
      .filter((it) => it.segment && it._resolution !== "note" && it._resolution !== "ignore")
      .map((it) => it.segment as ParsedSegment);
    setCandidates(segs.map((s) => ({ ...s, _checked: true, _key: newCandidateKey() })));
    setAppendItems([]);
    setForceNew(true);
  };
  const typeLabelFor = segTypeLabel;

  const updateCandidate = (idx: number, patch: Partial<Candidate>) => {
    setCandidates((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };
  // Start-time edits keep the labels in step and never store "".
  const updateCandidateStart = (idx: number, value: string) => {
    setCandidates((prev) =>
      prev.map((c, i) => {
        if (i !== idx) return c;
        if (!value) return { ...c, startAt: "" };
        return { ...c, startAt: value, ...relabelForStart(value, c) };
      }),
    );
  };
  const updateAppendStart = (idx: number, value: string) => {
    setAppendItems((prev) =>
      prev.map((c, i) => {
        if (i !== idx || !c.segment) return c;
        if (!value) return { ...c, segment: { ...c.segment, startAt: "" } };
        return { ...c, segment: { ...c.segment, startAt: value, ...relabelForStart(value, c.segment) } };
      }),
    );
  };

  const textAreaId = mode === "trip" && lockedTrip ? `import-text-trip-${lockedTrip.id}` : "import-text-new";
  return (
    <section aria-label={mode === "trip" ? tr(`Add trip information by pasting text or uploading images: ${lockedTrip?.title ?? ""}`, `粘贴文本或上传图片补充行程信息：${lockedTrip?.title ?? ""}`) : tr("Create a trip from pasted text or uploaded images", "粘贴文本或上传图片新建行程")} className="mt-4">
      <div className="rounded-[var(--radius)] border" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        <h2 style={{ color: "var(--text)" }}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={regionId}
            aria-label={tr(`${expanded ? "Collapse" : "Expand"}: ${panelTitle}`, `${expanded ? "折叠" : "展开"}：${panelTitle}`)}
            onClick={toggleExpanded}
            className="flex min-h-[44px] w-full items-center gap-2 px-4 py-2.5 text-left"
          >
            <span className="shrink-0" style={{ color: "var(--accent)" }}><Icon d={PATHS.clipboard} size={20} /></span>
            <span className="min-w-0 flex-1">
              <span className="font-display block text-lg leading-snug">{panelTitle}</span>
              <span className="mt-0.5 block text-xs" style={{ color: "var(--dim)" }}>
                {mode === "trip" && lockedTrip ? (gaps.length > 0 ? tr(`${gaps.length} item${plural(gaps.length)} missing · saved to this trip only`, `${gaps.length} 个行程段待补充 · 仅写入本行程`) : tr("Paste text · upload screenshots · saved to this trip only", "粘贴文本 · 上传截图 · 仅写入本行程")) : tr("Paste text · upload screenshots · creates a new trip", "粘贴文本 · 上传截图 · 识别后新建行程")}
              </span>
            </span>
            <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center transition-transform duration-200" style={{ color: "var(--dim)", transform: expanded ? "rotate(0deg)" : "rotate(-90deg)" }}>
              <Icon d={PATHS.chevron} size={18} />
            </span>
          </button>
        </h2>
        {expanded && (
        <div id={regionId} className="px-4 pb-4">
        {mode === "trip" && lockedTrip && (
          <p className="tnum text-xs" style={{ color: "var(--dim)" }}>{tr(`For: ${lockedTrip.title} · ${lockedTrip.startDate} – ${lockedTrip.endDate}`, `作用域：${lockedTrip.title} · ${lockedTrip.startDate} – ${lockedTrip.endDate}`)}</p>
        )}
        {gaps.length > 0 && (
          <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--text)" }}>
            {tr(`Missing: ${gaps.map((g) => g.title).join("; ")}`, `待补充：${gaps.map((g) => g.title).join("；")}`)}
          </p>
        )}
        {forceNew && lockedTrip && (
          <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
            <span>{tr(`This will create a new trip and will not be saved to “${lockedTrip.title}”.`, `已改为新建行程，确认后不会写入「${lockedTrip.title}」。`)}</span>
            <button type="button" aria-label={tr("Save to this trip instead", "改为写入本行程")} onClick={() => { setForceNew(false); setCandidates([]); setStatusMsg(tr("Back to saving to this trip. Please read the material again.", "已改回写入本行程，请重新识别。")); }} className="underline" style={{ color: "var(--accent)" }}>{tr("Save to this trip instead", "改为写入本行程")}</button>
          </p>
        )}

        <div
          className="mt-3"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files); }}
        >
          <label htmlFor={textAreaId} className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{isAppendMode ? tr("Added text", "追加文字") : tr("Paste text", "粘贴文本")}</label>
          <textarea
            {...FIELDS.parseImportMaterial.text}
            {...FIELDS.parseAppendMaterial.text}
            id={textAreaId}
            value={text}
            onChange={(e) => { setText(e.target.value); setCandidates([]); setAppendItems([]); }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
              if (files.length > 0) { e.preventDefault(); void addFiles(files); }
            }}
            rows={5}
            className="mt-1 w-full rounded-lg border px-3 py-2 text-sm leading-relaxed"
            style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
            placeholder={tr("Paste a confirmation email or order details, or paste a screenshot", "粘贴确认邮件 / 订单信息，或直接粘贴截图")}
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-label={tr("Upload images", "上传图片（可多选）")}
            onClick={() => fileInputRef.current?.click()}
            disabled={addingFiles || images.length >= 6}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            <Icon d={PATHS.image} size={16} /> {addingFiles ? tr("Reading images…", "正在读取图片…") : images.length > 0 ? tr(`Add more images (${images.length}/6)`, `继续添加图片（${images.length}/6）`) : tr("Upload images", "上传图片（可多张）")}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            aria-label={tr("Choose images to read", "选择要识别的图片文件")}
            className="hidden"
            onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }}
          />
          {(text.trim() || images.length > 0) && (
            <button
              type="button"
              aria-label={tr("Clear the pasted text and images", "清空粘贴的文字和图片")}
              onClick={() => { setText(""); for (const im of images) URL.revokeObjectURL(im.previewUrl); setImages([]); setCandidates([]); setAppendItems([]); setStatusMsg(null); }}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px]"
              style={{ borderColor: "var(--border)", color: "var(--dim)", background: "var(--surface)" }}
            >
              <Icon d={PATHS.x} size={14} />{tr(" Clear", " 清空")}
            </button>
          )}
          <span className="text-xs" style={{ color: "var(--dim)" }}>{tr("Up to 6 · drag in or paste", "最多 6 张 · 可拖入 / 粘贴")}</span>
        </div>

        {images.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2" aria-label={tr("Chosen images", "已选图片")}>
            {images.map((im) => (
              <span key={im.id} className="relative inline-block">
                <img src={im.previewUrl} alt={im.name} className="h-20 w-20 rounded-lg border object-cover" style={{ borderColor: "var(--border)" }} />
                <button
                  type="button"
                  aria-label={tr(`Remove image ${im.name}`, `移除图片 ${im.name}`)}
                  onClick={() => { URL.revokeObjectURL(im.previewUrl); setImages((prev) => prev.filter((x) => x.id !== im.id)); setCandidates([]); setAppendItems([]); }}
                  className="absolute -right-2 -top-2 flex h-8 w-8 items-center justify-center rounded-full"
                  style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                >
                  <Icon d={PATHS.x} size={12} />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-label={isAppendMode ? tr("Read the added content and preview it", "识别追加内容并预览") : tr("Read and add to the trip", "识别并补充行程")}
            onClick={() => (isAppendMode ? appendParseMut.mutate() : parseMut.mutate())}
            disabled={!hasMaterial || parseMut.isPending || appendParseMut.isPending || addingFiles}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
            style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
          >
            <Icon d={PATHS.spark} size={16} /> {parseMut.isPending || appendParseMut.isPending ? tr("Reading, please wait…", "正在识别，请稍候…") : isAppendMode ? tr("Read and preview", "识别并预览") : tr("Read and add", "识别并补充")}
          </button>
        </div>

        {statusMsg && (
          <p className="mt-3 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">{statusMsg}</p>
        )}

        {isAppendMode && appendItems.length > 0 && (
          <div className="mt-4">
            <h3 className="font-display text-base" style={{ color: "var(--text)" }}>{tr("Preview — check before adding", "追加预览 — 核对后确认追加")}</h3>
            {parseSummary && <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>{parseSummary}</p>}
            {mismatchInfo && (
              <p className="mt-2 flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--danger-soft)", color: "var(--text)" }} role="alert">
                <span>{tr(`The dates (${mismatchInfo.dates}) do not match this trip (${mismatchInfo.range}), so it may not belong here.`, `日期（${mismatchInfo.dates}）与本行程（${mismatchInfo.range}）不匹配，可能不属于本行程。`)}</span>
                <button type="button" aria-label={tr("Create a new trip instead", "改为新建行程")} onClick={switchToNewTrip} className="font-medium underline" style={{ color: "var(--accent)" }}>{tr("Create a new trip instead", "改为新建行程")}</button>
              </p>
            )}
            <p className="tnum mt-1 text-xs" style={{ color: "var(--dim)" }}>{tr("Only the entries below change · guide, checklist and other items stay as they are", "仅调整下列内容 · 攻略、清单与其余行程段不变更")}</p>
            <div className="mt-2 space-y-3">
              {appendItems.map((it, idx) => {
                const seg = it.segment;
                const active = it._resolution !== "ignore";
                const badge = it.action === "add"
                  ? { text: tr("New item", "新增行程段"), bg: "var(--accent)", fg: "var(--accent-fg)" }
                  : it.action === "update"
                    ? { text: tr("Update to an existing item", "更新已有行程段"), bg: "var(--accent-soft)", fg: "var(--accent)" }
                    : it.action === "note"
                      ? { text: tr("Added notes", "追加备注"), bg: "var(--surface-alt)", fg: "var(--text)" }
                      : it.action === "duplicate"
                        ? { text: tr("Same as existing", "与已有内容一致"), bg: "var(--surface-alt)", fg: "var(--dim)" }
                        : { text: tr("To decide", "待确认"), bg: "var(--danger-soft)", fg: "var(--danger)" };
                return (
                  <div key={it.key} className="rounded-lg border p-3" style={{ borderColor: "var(--border)", background: "var(--bg)", opacity: active ? 1 : 0.65 }}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: badge.bg, color: badge.fg }}>{badge.text}</span>
                      {seg && <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{typeLabelFor(seg.type)}</span>}
                      {seg?.hasQrCode && <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}><Icon d={PATHS.qr} size={12} />{tr(" With QR code", " 含二维码")}</span>}
                      {seg?.bookingRef && <span className="tnum text-xs" style={{ color: "var(--dim)" }}>{tr(`Ref ${seg.bookingRef}`, `预订号 ${seg.bookingRef}`)}</span>}
                      {seg?.priceText && <span className="tnum text-xs font-medium" style={{ color: "var(--text)" }}>{seg.priceText}</span>}
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{it.reason}</p>

                    {it.action === "update" && seg && (
                      <div className="mt-2">
                        <p className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{it.matchedTitle ?? seg.title}</p>
                        <ul className="mt-1.5 space-y-1">
                          {it.changes.map((ch) => (
                            <li key={ch.field} className="tnum break-words rounded-lg px-2.5 py-1.5 text-sm leading-relaxed" style={{ background: "var(--surface)", color: "var(--text)" }}>
                              <span className="font-medium" style={{ color: "var(--dim)" }}>{tr(`${ch.label}: `, `${ch.label}：`)}</span>
                              <span style={{ color: "var(--dim)" }}>{ch.oldValue}</span>
                              <span className="mx-1" style={{ color: "var(--accent)" }}>→</span>
                              <span className="font-semibold">{ch.newValue}</span>
                            </li>
                          ))}
                        </ul>
                        <p className="mt-1.5 text-xs" style={{ color: "var(--dim)" }}>{tr("Only these fields are updated; everything else is kept.", "仅更新以上字段，其余内容保留。")}</p>
                      </div>
                    )}

                    {it.action === "add" && seg && (
                      <div className="mt-2 space-y-2">
                        <div>
                          <label htmlFor={`append-title-${idx}`} className="sr-only">{tr("Name", "行程名称")}</label>
                          <input
                            id={`append-title-${idx}`}
                            value={seg.title}
                            onChange={(e) => updateAppendSegment(idx, { title: e.target.value })}
                            className="w-full rounded-lg border px-3 py-2 text-sm font-medium"
                            style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                          />
                        </div>
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <div>
                            <label htmlFor={`append-start-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Start", "开始时间")}</label>
                            <input
                              id={`append-start-${idx}`}
                              type="datetime-local"
                              value={seg.startAt.slice(0, 16)}
                              onChange={(e) => updateAppendStart(idx, e.target.value)}
                              className="tnum mt-0.5 w-full rounded-lg border px-3 py-2 text-sm"
                              style={{ borderColor: isValidStartValue(seg.startAt) ? "var(--border)" : "var(--danger)", background: "var(--surface)", color: "var(--text)" }}
                            />
                            {!isValidStartValue(seg.startAt) && <p className="mt-0.5 text-xs" style={{ color: "var(--danger)" }} role="status">{tr("Please enter a start date and time", "请填写开始日期和时间")}</p>}
                          </div>
                          <div>
                            <label htmlFor={`append-addr-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Address / place (optional)", "地址 / 地点（可选）")}</label>
                            <input
                              id={`append-addr-${idx}`}
                              value={seg.address ?? ""}
                              onChange={(e) => updateAppendSegment(idx, { address: e.target.value.trim() === "" ? null : e.target.value })}
                              className="mt-0.5 w-full rounded-lg border px-3 py-2 text-sm"
                              style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                              placeholder={tr("Leave empty if there is none", "没有可留空")}
                            />
                          </div>
                        </div>
                        {(seg.startLabel || seg.endLabel) && <p className="tnum text-sm" style={{ color: "var(--text)" }}>{seg.startLabel}{seg.endLabel ? ` → ${seg.endLabel}` : ""}</p>}
                        {seg.detailText && <p className="break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{seg.detailText}</p>}
                        {seg.alertText && <p className="flex items-start gap-1.5 text-sm font-medium" style={{ color: "var(--danger)" }}><span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={14} /></span><span>{seg.alertText}</span></p>}
                      </div>
                    )}

                    {(it.action === "note" || (it._resolution === "note" && seg)) && (
                      <div className="mt-2">
                        <label htmlFor={`append-note-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>
                          {tr(`Note${it.noteSegmentTitle ? ` · for item: ${it.noteSegmentTitle}` : it.noteDate ? ` · date: ${it.noteDate}` : " · for: this trip"}`, `备注内容${it.noteSegmentTitle ? ` · 挂载行程段：${it.noteSegmentTitle}` : it.noteDate ? ` · 日期：${it.noteDate}` : " · 挂载：本行程"}`)}
                        </label>
                        <textarea
                          id={`append-note-${idx}`}
                          value={it.noteText}
                          onChange={(e) => updateAppendItem(idx, { noteText: e.target.value })}
                          rows={3}
                          className="mt-0.5 w-full rounded-lg border px-3 py-2 text-sm leading-relaxed"
                          style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                        />
                        {images.length > 0 && <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{tr("The image is saved with the note as an attachment you can open.", "原图将作为附件随备注保存，可点开查看。")}</p>}
                      </div>
                    )}

                    {(it.action === "uncertain" || it.action === "duplicate") && seg && (
                      <div className="mt-2">
                        <p className="break-words text-sm font-medium" style={{ color: "var(--text)" }}>{seg.title}</p>
                        <p className="tnum mt-0.5 text-sm" style={{ color: "var(--dim)" }}>{seg.startLabel}{seg.endLabel ? ` → ${seg.endLabel}` : ""}</p>
                        {seg.detailText && <p className="mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{seg.detailText}</p>}
                        <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label={tr(`What to do with: ${seg.title}`, `处理方式：${seg.title}`)}>
                          {it.action === "uncertain" && (
                            <button
                              type="button"
                              role="radio"
                              aria-checked={it._resolution === "add"}
                              aria-label={tr(`Add as a new item: ${seg.title}`, `作为新段新增：${seg.title}`)}
                              onClick={() => setAppendResolution(idx, "add")}
                              className="h-7 rounded-full border px-3 text-[12.5px] font-medium"
                              style={chipStyle(it._resolution === "add")}
                            >
                              {tr("Add as a new item", "作为新段新增")}
                            </button>
                          )}
                          <button
                            type="button"
                            role="radio"
                            aria-checked={it._resolution === "note"}
                            aria-label={tr(`Add as a note: ${seg.title}`, `作为备注追加：${seg.title}`)}
                            onClick={() => setAppendResolution(idx, "note")}
                            className="h-7 rounded-full border px-3 text-[12.5px] font-medium"
                            style={chipStyle(it._resolution === "note")}
                          >
                            {tr("Add as a note", "作为备注追加")}
                          </button>
                          <button
                            type="button"
                            role="radio"
                            aria-checked={it._resolution === "ignore"}
                            aria-label={tr(`Ignore: ${seg.title}`, `忽略：${seg.title}`)}
                            onClick={() => setAppendResolution(idx, "ignore")}
                            className="h-7 rounded-full border px-3 text-[12.5px] font-medium"
                            style={chipStyle(it._resolution === "ignore")}
                          >
                            {tr("Ignore", "忽略")}
                          </button>
                        </div>
                      </div>
                    )}

                    {(it.action === "add" || it.action === "update" || it.action === "note") && (
                      <div className="mt-2">
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={active}
                          aria-label={tr(`${active ? "Leave out" : "Include"}: ${it.action === "note" ? it.noteText.slice(0, 24) || "Note" : (seg?.title ?? it.matchedTitle ?? "entry")}`, `${active ? "不计入" : "计入"}：${it.action === "note" ? it.noteText.slice(0, 24) || "备注" : (seg?.title ?? it.matchedTitle ?? "追加项")}`)}
                          onClick={() => setAppendResolution(idx, active ? "ignore" : defaultAppendResolution(it.action))}
                          className="inline-flex min-h-[28px] items-center gap-2 text-[13px] font-medium"
                          style={{ color: "var(--text)" }}
                        >
                          <span className="flex h-6 w-6 items-center justify-center rounded-md border" style={{ borderColor: active ? "var(--accent)" : "var(--border)", background: active ? "var(--accent)" : "transparent", color: "var(--accent-fg)" }}>
                            {active && <Icon d={PATHS.check} size={14} />}
                          </span>
                          {tr("Include", "计入本次追加")}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {appendInvalidIdx >= 0 && (
              <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="status">{tr(`Entry ${appendInvalidIdx + 1} has no valid start time. Complete it before adding.`, `第 ${appendInvalidIdx + 1} 项缺少有效的开始时间，补全后才能确认追加。`)}</p>
            )}
            {appendOverLimit && (
              <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="status">{tr(`Up to 20 entries at a time (now ${appendActiveCount}). Please ignore some or add them in two goes.`, `一次最多追加 20 项（当前 ${appendActiveCount} 项），请先忽略部分条目或分两次追加。`)}</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                aria-label={tr("Confirm adding", "确认追加")}
                onClick={() => appendConfirmMut.mutate()}
                disabled={appendConfirmMut.isPending || appendActiveCount === 0 || appendInvalidIdx >= 0 || appendOverLimit}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
                style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
              >
                <Icon d={PATHS.check} size={16} /> {appendConfirmMut.isPending ? tr("Adding…", "正在追加…") : tr(`Add ${appendActiveCount} entr${plural(appendActiveCount, "y", "ies")}`, `确认追加（${appendActiveCount} 项）`)}
              </button>
              <button
                type="button"
                aria-label={tr("Discard this preview", "放弃本次追加预览")}
                onClick={() => { setAppendItems([]); setParseSummary(""); setStatusMsg(null); }}
                className="inline-flex h-8 items-center rounded-lg border px-3.5 text-[13px]"
                style={{ borderColor: "var(--border)", color: "var(--text)" }}
              >
                {tr("Discard", "放弃本次结果")}
              </button>
            </div>
          </div>
        )}

        {!isAppendMode && candidates.length > 0 && (
          <div className="mt-4">
            <h3 className="font-display text-base" style={{ color: "var(--text)" }}>{tr("Result — check before saving", "识别结果 — 核对后确认写入")}</h3>
            {parseSummary && <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>{parseSummary}</p>}
            {effectiveCreateNew && (
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{tr("Creates a new trip once you confirm", "确认后新建行程")}</p>
            )}
            <div className="mt-2 space-y-3">
              {candidates.map((c, idx) => (
                <div key={c._key} className="rounded-lg border p-3" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
                  <div className="flex items-start gap-2.5">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={c._checked}
                      aria-label={tr(`${c._checked ? "Leave out" : "Include"}: ${c.title}`, `${c._checked ? "不计入" : "计入"}：${c.title}`)}
                      onClick={() => updateCandidate(idx, { _checked: !c._checked })}
                      className="-ml-1.5 mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center"
                    >
                      <span className="flex h-6 w-6 items-center justify-center rounded-md border" style={{ borderColor: c._checked ? "var(--accent)" : "var(--border)", background: c._checked ? "var(--accent)" : "transparent", color: "var(--accent-fg)" }}>
                        {c._checked && <Icon d={PATHS.check} size={14} />}
                      </span>
                    </button>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{typeLabelFor(c.type)}</span>
                        {c.hasQrCode && <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: "var(--surface-alt)", color: "var(--accent)" }}><Icon d={PATHS.qr} size={12} />{tr(" With QR code", " 含二维码")}</span>}
                        {c.provider && <span className="text-xs" style={{ color: "var(--dim)" }}>{c.provider}</span>}
                        {lockedTrip && (() => {
                          const isHotel = c.type === "hotel";
                          const match = lockedTrip.segments.find((s:any) => s.isPlan && s.startAt.slice(0,10) === c.startAt.slice(0,10) && ((s.type==="hotel") === isHotel));
                          return match ? <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr(`Matches the planned item: ${match.title} · becomes booked once you confirm`, `对应规划行程段：${match.title} · 确认后转为已预订`)}</span> : null;
                        })()}
                        {c.bookingRef && <span className="tnum text-xs" style={{ color: "var(--dim)" }}>{tr(`Ref ${c.bookingRef}`, `预订号 ${c.bookingRef}`)}</span>}
                        {c.priceText && <span className="tnum text-xs font-medium" style={{ color: "var(--text)" }}>{c.priceText}</span>}
                      </div>
                      <div>
                        <label htmlFor={`cand-title-${idx}`} className="sr-only">{tr("Name", "行程名称")}</label>
                        <input
                          id={`cand-title-${idx}`}
                          value={c.title}
                          onChange={(e) => updateCandidate(idx, { title: e.target.value })}
                          className="w-full rounded-lg border px-3 py-2 text-sm font-medium"
                          style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                        />
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <div>
                          <label htmlFor={`cand-start-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Start", "开始时间")}</label>
                          <input
                            id={`cand-start-${idx}`}
                            type="datetime-local"
                            value={c.startAt.slice(0, 16)}
                            onChange={(e) => updateCandidateStart(idx, e.target.value)}
                            className="tnum mt-0.5 w-full rounded-lg border px-3 py-2 text-sm"
                            style={{ borderColor: isValidStartValue(c.startAt) ? "var(--border)" : "var(--danger)", background: "var(--surface)", color: "var(--text)" }}
                          />
                          {!isValidStartValue(c.startAt) && <p className="mt-0.5 text-xs" style={{ color: "var(--danger)" }} role="status">{tr("Please enter a start date and time", "请填写开始日期和时间")}</p>}
                        </div>
                        <div>
                          <label htmlFor={`cand-addr-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Address / place (optional)", "地址 / 地点（可选）")}</label>
                          <input
                            id={`cand-addr-${idx}`}
                            value={c.address ?? ""}
                            onChange={(e) => updateCandidate(idx, { address: e.target.value.trim() === "" ? null : e.target.value })}
                            className="mt-0.5 w-full rounded-lg border px-3 py-2 text-sm"
                            style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                            placeholder={tr("Leave empty if there is none", "没有可留空")}
                          />
                        </div>
                      </div>
                      {(c.startLabel || c.endLabel) && <p className="tnum text-sm" style={{ color: "var(--text)" }}>{c.startLabel}{c.endLabel ? ` → ${c.endLabel}` : ""}</p>}
                      <div>
                        <label htmlFor={`cand-detail-${idx}`} className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Details", "细节")}</label>
                        <textarea
                          id={`cand-detail-${idx}`}
                          value={c.detailText}
                          onChange={(e) => updateCandidate(idx, { detailText: e.target.value })}
                          rows={2}
                          className="mt-0.5 w-full rounded-lg border px-3 py-2 text-sm leading-relaxed"
                          style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                        />
                      </div>
                      {c.alertText && <p className="flex items-start gap-1.5 text-sm font-medium" style={{ color: "var(--danger)" }}><span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={14} /></span><span>{c.alertText}</span></p>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
            {candidateInvalidIdx >= 0 && (
              <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="status">{tr(`Item ${candidateInvalidIdx + 1} has no valid start time. Complete it before saving.`, `第 ${candidateInvalidIdx + 1} 个行程段缺少有效的开始时间，补全后才能确认写入。`)}</p>
            )}
            {candidatesOverLimit && (
              <p className="mt-3 text-sm" style={{ color: "var(--danger)" }} role="status">{tr(`Up to 12 items at a time (${selectedCount} selected). Please untick some and save in batches.`, `一次最多写入 12 个行程段（当前选中 ${selectedCount} 个），请取消勾选部分条目后分批写入。`)}</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                aria-label={tr("Save the selected items", "确认写入选中的行程")}
                onClick={() => confirmMut.mutate()}
                disabled={confirmMut.isPending || selectedCount === 0 || candidateInvalidIdx >= 0 || candidatesOverLimit}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
                style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
              >
                <Icon d={PATHS.check} size={16} /> {confirmMut.isPending ? tr("Saving…", "正在写入…") : tr(`Save ${selectedCount} item${plural(selectedCount)}`, `确认写入 ${selectedCount} 个行程段`)}
              </button>
              <button
                type="button"
                aria-label={tr("Discard these results", "放弃本次识别结果")}
                onClick={() => { setCandidates([]); setParseSummary(""); setStatusMsg(null); }}
                className="inline-flex h-8 items-center rounded-lg border px-3.5 text-[13px]"
                style={{ borderColor: "var(--border)", color: "var(--text)" }}
              >
                {tr("Discard", "放弃本次结果")}
              </button>
            </div>
          </div>
        )}
        </div>
        )}
      </div>
    </section>
  );
}


function NewTripChooser({ trips, onImported }: { trips: Trip[]; onImported: (tripId: number, created: boolean) => void }) {
  const [mode, setMode] = useState<"idea" | "import" | null>(null);
  return (
    <div className="mt-3">
      <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label={tr("Ways to create a trip", "新建旅行方式")}>
        <button type="button" aria-label={tr("Plan a new trip", "新建行程规划")} aria-pressed={mode==="idea"} onClick={()=>setMode("idea")} className="min-h-[56px] rounded-[var(--radius)] border p-3.5 text-left" style={{ borderColor: mode==="idea" ? "var(--accent)" : "var(--border)", background: mode==="idea" ? "var(--accent-soft)" : "var(--surface)", color: "var(--text)" }}>
          <span className="block text-sm font-bold">{tr("Plan a new trip", "新建行程规划")}</span>
          <span className="mt-0.5 block text-xs" style={{ color: "var(--dim)" }}>{tr("Enter the basics for a draft itinerary and a travel guide", "填写基本信息，生成行程草案与游玩攻略")}</span>
        </button>
        <button type="button" aria-label={tr("Import existing bookings", "导入已有预订")} aria-pressed={mode==="import"} onClick={()=>setMode("import")} className="min-h-[56px] rounded-[var(--radius)] border p-3.5 text-left" style={{ borderColor: mode==="import" ? "var(--accent)" : "var(--border)", background: mode==="import" ? "var(--accent-soft)" : "var(--surface)", color: "var(--text)" }}>
          <span className="block text-sm font-bold">{tr("Import existing bookings", "导入已有预订")}</span>
          <span className="mt-0.5 block text-xs" style={{ color: "var(--dim)" }}>{tr("Paste text or upload screenshots of bookings you already have", "粘贴文本或上传截图，识别已有预订")}</span>
        </button>
      </div>
      {mode==="idea" && <IdeaForm onCreated={(tripId)=>onImported(tripId, true)} />}
      {mode==="import" && <ImportSection trips={trips} mode="new" onImported={onImported} forceExpanded />}
    </div>
  );
}

// ---------- weather & packing ----------
type Weather = NonNullable<Dashboard["weather"]>;
type Snapshot = Weather["snapshots"][number];

// Forecasts are stored in °C and shown in the unit the owner reads.
function fmtTemp(v: number | null, unit: string): string {
  if (v == null) return "—";
  if (unit === "°C" && locale().tempUnit === "F") return `${Math.round((v * 9) / 5 + 32)}°F`;
  return `${Math.round(v)}${unit || "°"}`;
}
/** "41–59°F" / "5°C – 15°C" */
function fmtTempRange(low: number | null, high: number | null, unit: string): string {
  const [a, b] = [fmtTemp(low, unit), fmtTemp(high, unit)];
  return tr(low != null && high != null ? `${a.replace(/°.*$/, "")}–${b}` : `${a} – ${b}`, `${a} – ${b}`);
}
function fmtFetched(iso: string): string {
  const d = new Date(iso);
  return monthDayTime(d);
}

function CityWeatherCard({ dest, snap }: { dest: Weather["destinations"][number]; snap: Snapshot | undefined }) {
  const days = snap ? (snap.tripDays.length > 0 ? snap.tripDays : snap.forecast.slice(0, 4)) : [];
  return (
    <div className="rounded-[var(--radius)] border p-4" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-display text-base" style={{ color: "var(--text)" }}>{dest.label}</h3>
        <span className="shrink-0 text-xs" style={{ color: "var(--dim)" }}>{dest.stayLabel}</span>
      </div>
      {!snap && (
        <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>{tr("No forecast yet. Please refresh.", "暂无预报，请刷新查看。")}</p>
      )}
      {snap && (
        <>
          <p className="tnum mt-2 text-sm" style={{ color: "var(--text)" }}>
            {tr(`Now ${fmtTemp(snap.currentTemp, snap.tempUnit)}${snap.currentDesc ? ` · ${snap.currentDesc}` : ""}`, `现在 ${fmtTemp(snap.currentTemp, snap.tempUnit)}${snap.currentDesc ? ` · ${snap.currentDesc}` : ""}`)}
            {snap.currentHigh != null && snap.currentLow != null && <span style={{ color: "var(--dim)" }}>{tr(` · today ${fmtTempRange(snap.currentLow, snap.currentHigh, snap.tempUnit)}`, ` · 今日 ${fmtTempRange(snap.currentLow, snap.currentHigh, snap.tempUnit)}`)}</span>}
          </p>
          {snap.alerts.map((a) => (
            <p key={a} className="mt-2 flex items-start gap-1.5 text-sm font-medium" style={{ color: "var(--danger)" }}>
              <span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={15} /></span><span>{a}</span>
            </p>
          ))}
          {days.length > 0 && (
            <div className="mt-3 space-y-1.5">
              <p className="text-xs font-semibold" style={{ color: "var(--accent)" }}>{snap.tripDays.length > 0 ? tr("Forecast for the trip dates", "行程日期逐日预报") : tr("Current forecast (does not reach the trip dates yet)", "近期预报（尚未覆盖行程日期）")}</p>
              {days.map((d, i) => (
                <div key={`${d.date ?? "d"}-${i}`} className="tnum flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-sm">
                  <span style={{ color: "var(--dim)" }}>{d.date ?? ""}</span>
                  <span className="min-w-0 flex-1 break-words text-right" style={{ color: "var(--text)" }}>{d.summary ?? ""}</span>
                  <span className="shrink-0 font-medium" style={{ color: "var(--text)" }}>{fmtTempRange(d.low, d.high, snap.tempUnit)}{d.precipitationChance != null ? tr(` · rain ${Math.round(d.precipitationChance)}%`, ` · 降水 ${Math.round(d.precipitationChance)}%`) : ""}</span>
                </div>
              ))}
            </div>
          )}
          <p className="mt-3 text-xs" style={{ color: "var(--dim)" }}>
            {tr(`${snap.location} · updated ${fmtFetched(snap.fetchedAt)}`, `${snap.location} · 更新于 ${fmtFetched(snap.fetchedAt)}`)}
            {snap.sources[0] && <>{tr(" · Source: ", " · 来源：")}<a href={snap.sources[0].url} target="_blank" rel="noopener" className="break-words underline">{snap.sources[0].title}</a></>}
          </p>
        </>
      )}
    </div>
  );
}

function WeatherSection({ weather }: { weather: Weather }) {
  const queryClient = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: () => api.refreshWeather({ tripId: weather.tripId }),
    onSuccess: (r) => { setMsg(r.message); queryClient.invalidateQueries({ queryKey: ["dashboard"] }); },
    onError: () => setMsg(tr("Weather lookup failed. Please try again in a moment.", "天气查询失败，请稍后重试。")),
  });
  const phaseText =
    weather.phase === "in_window"
      ? tr("Time to pack · go by the forecast", "已进入提醒窗口 · 请根据实况预报准备行装")
      : weather.phase === "after_start"
        ? tr("The trip has started", "行程已开始")
        : tr(`Packing reminder from ${weather.windowStart} · until then go by the season`, `${weather.windowStart} 起进入提醒窗口 · 请先按季节准备行装`);
  const levelLabel: Record<string, string> = { essential: tr("Must have", "必备"), conditional: tr("Depends on the forecast", "按预报增备"), tip: tr("Tip", "提示") };

  return (
    <>
      <div className="mt-3 rounded-[var(--radius)] px-4 py-3" style={{ background: "var(--accent-soft)", color: "var(--text)" }}>
        <p className="flex items-start gap-2 text-sm font-medium">
          <span className="mt-0.5 shrink-0" style={{ color: "var(--accent)" }}><Icon d={PATHS.bell} size={16} /></span>
          <span>{phaseText}</span>
        </p>
        <p className="tnum mt-1 pl-6 text-xs" style={{ color: "var(--dim)" }}>{weather.mainReminderLabel} · {weather.recheckLabel}</p>
      </div>

      {!weather.hasTripForecast && (
        <div className="mt-3 rounded-[var(--radius)] border px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
          <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{weather.seasonalHeadline}</p>
          <p className="mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{weather.seasonalDetail}</p>
        </div>
      )}

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {weather.destinations.map((dest) => (
          <CityWeatherCard key={dest.key} dest={dest} snap={weather.snapshots.find((s) => s.cityKey === dest.key)} />
        ))}
      </div>

      <div className="mt-3 rounded-[var(--radius)] border" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        <h3 className="font-display flex items-center gap-2 px-4 pt-3 text-base" style={{ color: "var(--text)" }}>
          <span style={{ color: "var(--accent)" }}><Icon d={PATHS.shirt} size={17} /></span>
          {tr("What to wear", "着装建议")}
        </h3>
        <div className="px-4 pb-2">
          {weather.packing.map((item, i) => (
            <div key={item.label} className="py-2.5" style={{ borderTop: i === 0 ? "none" : "1px solid var(--border)" }}>
              <p className="flex flex-wrap items-center gap-2 text-sm font-medium" style={{ color: "var(--text)" }}>
                {item.label}
                <span className="rounded-full px-2 py-0.5 text-xs" style={{ background: item.level === "essential" ? "var(--accent-soft)" : "var(--surface-alt)", color: item.level === "essential" ? "var(--accent)" : "var(--dim)" }}>{levelLabel[item.level] ?? item.level}</span>
              </p>
              <p className="mt-0.5 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{item.detail}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-label={tr("Refresh the forecast", "刷新天气预报")}
          onClick={() => mut.mutate()}
          disabled={mut.isPending}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-70"
          style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
        >
          <Icon d={PATHS.refresh} size={15} /> {mut.isPending ? tr("Looking up the weather…", "正在查询目的地天气…") : tr("Refresh the forecast", "刷新天气预报")}
        </button>
        <p className="min-w-0 flex-1 basis-56 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          {msg ?? weather.status ?? ""}
          {weather.lastFetchedAt && !msg ? tr(` · last updated ${fmtFetched(weather.lastFetchedAt)}`, ` 上次更新 ${fmtFetched(weather.lastFetchedAt)}。`) : ""}
        </p>
      </div>
    </>
  );
}

// ---------- checklist ----------
function ChecklistSection({ trip, today }: { trip: Trip; today: string }) {
  const queryClient = useQueryClient();
  const [newLabel, setNewLabel] = useState("");
  const [labelError, setLabelError] = useState<string | null>(null);
  const toggleMut = useMutation({
    mutationFn: (item: ChecklistItem) => api.toggleChecklist({ itemId: item.id, isDone: !item.isDone }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  });
  const addMut = useMutation({
    mutationFn: () => api.addChecklistItem({ tripId: trip.id, label: newLabel.trim(), detail: "", dueLabel: "" }),
    onSuccess: () => { setNewLabel(""); queryClient.invalidateQueries({ queryKey: ["dashboard"] }); },
  });
  // Removing asks first: an item derived from a booking does not come back.
  const [confirmRemoveId, setConfirmRemoveId] = useState<number | null>(null);
  const removeMut = useMutation({
    mutationFn: (itemId: number) => api.deleteChecklistItem({ itemId }),
    onSuccess: () => { setConfirmRemoveId(null); return queryClient.invalidateQueries({ queryKey: ["dashboard"] }); },
  });
  const catLabel: Record<string, string> = { deadline: tr("Deadlines", "截止日期"), gap: tr("To book", "待预订"), prepare: tr("Before you leave", "出发准备"), travel: tr("On the trip", "旅途事项"), weather: tr("Weather", "天气提醒") };

  return (
    <>
      <div className="mt-3 overflow-hidden rounded-[var(--radius)] border" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        {trip.checklist.map((item, i) => (
          <div key={item.id} className="flex items-start gap-3 px-4 py-3" style={{ borderTop: i === 0 ? "none" : "1px solid var(--border)" }}>
            <button
              type="button"
              role="checkbox"
              aria-checked={item.isDone}
              aria-label={tr(`${item.isDone ? "Mark as not done" : "Mark as done"}: ${item.label}`, `${item.isDone ? "取消完成" : "标记完成"}：${item.label}`)}
              onClick={() => toggleMut.mutate(item)}
              className="-ml-1 mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center"
            >
              <span
                className="flex h-6 w-6 items-center justify-center rounded-md border"
                style={{
                  borderColor: item.isDone ? "var(--accent)" : "var(--border)",
                  background: item.isDone ? "var(--accent)" : "transparent",
                  color: "var(--accent-fg)",
                }}
              >
                {item.isDone && <Icon d={PATHS.check} size={14} />}
              </span>
            </button>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium" style={{ color: "var(--text)", textDecoration: item.isDone ? "line-through" : "none", opacity: item.isDone ? 0.55 : 1 }}>
                {item.label}
              </p>
              {item.detail && <p className="mt-0.5 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{item.detail}</p>}
              {(() => {
                // Red only while it can still be acted on: an open deadline
                // still ahead, an unbooked leg. A deadline already past is
                // moot (free cancellation gone) and goes neutral.
                const lapsed = item.category === "deadline" && !!item.dueDate && item.dueDate < today;
                const urgent = !item.isDone && !lapsed && (item.category === "deadline" || item.category === "gap");
                return (
                  <p className="mt-1 flex flex-wrap gap-2 text-xs">
                    <span
                      className="rounded-full px-2 py-0.5 font-medium"
                      style={urgent ? { background: "var(--danger-soft)", color: "var(--danger)" } : { background: "var(--surface-alt)", color: "var(--dim)" }}
                    >
                      {catLabel[item.category] ?? item.category}
                    </span>
                    {item.dueLabel && (
                      <span className="tnum" style={{ color: urgent && item.category === "deadline" ? "var(--danger)" : "var(--dim)" }}>
                        {item.dueLabel}{lapsed && !item.isDone ? tr(" · past", " · 已过") : ""}
                      </span>
                    )}
                  </p>
                );
              })()}
              {confirmRemoveId === item.id && (
                <p className="mt-2 flex flex-wrap items-center gap-2" role="alertdialog" aria-label={tr("Confirm deleting the reminder", "确认删除提醒")}>
                  <span className="text-[12.5px]" style={{ color: "var(--danger)" }}>{item.isAuto ? tr("Delete this reminder? It will not be created again.", "删除这条提醒？之后不会再自动生成。") : tr("Delete this reminder?", "删除这条提醒？")}</span>
                  <button type="button" aria-label={tr(`Confirm deleting the reminder: ${item.label}`, `确认删除提醒：${item.label}`)} onClick={() => removeMut.mutate(item.id)} disabled={removeMut.isPending} className="h-7 rounded-md px-2.5 text-[12.5px] font-semibold disabled:opacity-60" style={{ background: "var(--danger)", color: "var(--danger-fg)" }}>
                    {removeMut.isPending ? tr("Deleting…", "正在删除…") : tr("Delete", "确认删除")}
                  </button>
                  <button type="button" aria-label={tr("Keep the reminder", "取消删除提醒")} onClick={() => setConfirmRemoveId(null)} className="h-7 rounded-md border px-2.5 text-[12.5px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Cancel", "取消")}</button>
                </p>
              )}
            </div>
            {confirmRemoveId !== item.id && (
              <button
                type="button"
                aria-label={tr(`Delete reminder: ${item.label}`, `删除提醒：${item.label}`)}
                onClick={() => setConfirmRemoveId(item.id)}
                className="-mr-2 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                style={{ color: "var(--dim)" }}
              >
                <Icon d={PATHS.x} size={14} />
              </button>
            )}
          </div>
        ))}
      </div>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => { e.preventDefault(); if (!newLabel.trim()) { setLabelError(tr("Please enter the reminder.", "请填写提醒内容。")); return; } setLabelError(null); addMut.mutate(); }}
      >
        <label htmlFor="new-checklist-item" className="sr-only">{tr("New reminder", "新增提醒事项")}</label>
        <input
          {...FIELDS.addChecklistItem.label}
          id="new-checklist-item"
          value={newLabel}
          onChange={(e) => { setNewLabel(e.target.value); setLabelError(null); }}
          className="h-9 min-w-0 flex-1 rounded-lg border px-3 text-sm"
          style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
          placeholder={tr("Add a reminder, e.g. get some local cash", "添加提醒，例如：兑换加币现金")}
        />
        <button type="submit" aria-label={tr("Add reminder", "添加提醒")} disabled={!newLabel.trim() || addMut.isPending} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg px-3 text-[13px] font-medium" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
          <Icon d={PATHS.plus} size={15} />{tr(" Add", " 添加")}
        </button>
      </form>
      {labelError && <p className="mt-2 text-xs" style={{ color: "var(--danger)" }} role="status">{labelError}</p>}
    </>
  );
}

// ---------- PDF export ----------
// Renders a trip into a designed A4 PDF (see pdf-export.ts). Delivery is
// the fragile part, not generation: inside the app shell's iOS webview a
// programmatic <a download> click is swallowed, and opening the file in
// the browser is blocked there too, so the preview's only hand-off is the
// system share sheet (navigator.share with the file — save to Files,
// send to WeChat, …) from a real tap. Status copy stays honest: it only
// says “Saved” after a hand-off actually happened, otherwise it says the
// file is generated and waiting to be saved. The last export per trip is
// kept in memory so the detail page can reopen / re-share it without
// regenerating.
interface GeneratedPdf {
  url: string;
  file: File;
  filename: string;
  pageCount: number;
  handedOff: boolean;
}
const lastPdfByTrip = new Map<number, GeneratedPdf>();

type ShareCapableNavigator = Navigator & {
  canShare?: (data: ShareData) => boolean;
  share?: (data: ShareData) => Promise<void>;
};

function canShareFile(file: File): boolean {
  const nav = navigator as ShareCapableNavigator;
  try {
    return typeof nav.share === "function" && typeof nav.canShare === "function" && nav.canShare({ files: [file] } as ShareData);
  } catch {
    return false;
  }
}
// Fallback for browsers without file sharing (desktop Firefox, …): a real
// download from the user's tap. The app shell's iOS webview (where a
// synthetic download is swallowed) always has the share sheet instead.
function downloadPdf(pdf: GeneratedPdf): void {
  const a = document.createElement("a");
  a.href = pdf.url;
  a.download = pdf.filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function PdfPreviewOverlay({ pdf, onClose, onHandedOff }: { pdf: GeneratedPdf; onClose: () => void; onHandedOff: () => void }) {
  const [note, setNote] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const shareable = useMemo(() => canShareFile(pdf.file), [pdf.file]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const onShare = async () => {
    if (sharing) return;
    const nav = navigator as ShareCapableNavigator;
    if (shareable && nav.share) {
      setSharing(true);
      try {
        await nav.share({ files: [pdf.file], title: pdf.filename } as ShareData);
        onHandedOff();
        setNote(tr("Sent through the share sheet; look for it in the app you chose.", "已通过分享发送，请在目标应用中查看保存。"));
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
          setNote(tr("Sharing canceled. The file is still here, so you can save it any time.", "分享已取消，文件已保留，可随时再次保存。"));
        } else {
          setNote(tr("Sharing did not work. The file is still here; tap Save / Share to try again.", "分享未成功，文件已保留，可稍后再次点击保存 / 分享。"));
        }
      } finally {
        setSharing(false);
      }
      return;
    }
    // No share sheet (desktop browsers): download from this tap instead.
    downloadPdf(pdf);
    onHandedOff();
    setNote(tr("Download started. Look for the PDF in your browser's downloads.", "已开始下载，可在浏览器的下载列表中找到这份 PDF。"));
  };

  const btnBase = "flex h-8 w-full items-center justify-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60";
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tr(`Itinerary PDF preview: ${pdf.filename}`, `行程单 PDF 预览：${pdf.filename}`)}
      className="fixed inset-0 z-50 flex flex-col"
      style={{ background: "var(--bg)", color: "var(--text)" }}
    >
      <div className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: "1px solid var(--border)" }}>
        <span style={{ color: "var(--accent)" }}><Icon d={PATHS.download} size={20} /></span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold">{pdf.filename}</p>
          <p className="truncate text-xs" style={{ color: "var(--dim)" }}>
            {tr(`${pdf.pageCount} page${plural(pdf.pageCount)} · ${pdf.handedOff ? "saved" : "ready, not saved to your phone yet"}`, `${pdf.pageCount} 页 · ${pdf.handedOff ? "已保存" : "已生成，尚未保存至手机"}`)}
          </p>
        </div>
        <button
          type="button"
          aria-label={tr("Close the PDF preview", "关闭 PDF 预览")}
          onClick={onClose}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
          style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
        >
          <Icon d={PATHS.x} size={18} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto px-3 py-4">
        <PdfViewer
          src={pdf.url}
          ariaLabel={tr("Itinerary PDF", "行程单 PDF")}
          labels={{
            loading: tr("Opening the itinerary PDF…", "正在打开行程单 PDF…"),
            loadError: tr("The preview could not be opened. Save the file with the button below to view it.", "PDF 预览打开失败，可以用下方按钮保存后查看。"),
            pageError: tr("This page could not be displayed.", "这一页渲染失败。"),
            previousPage: tr("Previous", "上一页"),
            nextPage: tr("Next", "下一页"),
            pageIndicator: (p, t) => tr(`Page ${p} of ${t}`, `第 ${p} 页 / 共 ${t} 页`),
            navigationAriaLabel: tr("Itinerary PDF pages", "行程单 PDF 翻页"),
            pageAriaLabel: (p, t) => tr(`Itinerary PDF, page ${p} of ${t}`, `行程单 PDF 第 ${p} 页，共 ${t} 页`),
          }}
        />
      </div>
      <div className="px-4 pb-5 pt-2" style={{ borderTop: "1px solid var(--border)" }}>
        {note && (
          <p className="mb-2 text-center text-xs leading-relaxed" style={{ color: "var(--dim)" }} role="status">{note}</p>
        )}
        <div className="mx-auto w-full max-w-md">
          <button
            type="button"
            aria-label={tr("Save or share the PDF", "保存或分享 PDF")}
            onClick={onShare}
            disabled={sharing}
            className={btnBase}
            style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
          >
            <Icon d={shareable ? PATHS.upload : PATHS.download} size={17} /> {sharing ? tr("Opening…", "正在打开分享…") : shareable ? tr("Save / Share", "保存 / 分享") : tr("Download PDF", "下载 PDF")}
          </button>
        </div>
      </div>
    </div>
  );
}

function ExportPdfButton({ trip }: { trip: Trip }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState<GeneratedPdf | null>(null);
  const [, setHandoffTick] = useState(0);

  const markHandedOff = (pdf: GeneratedPdf) => {
    pdf.handedOff = true;
    setHandoffTick((t) => t + 1);
    setMsg(tr(`Saved · ${pdf.pageCount} page${plural(pdf.pageCount)}`, `已保存 · ${pdf.pageCount} 页`));
  };

  const onExport = async () => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      let guide: PdfGuide | null = null;
      try {
        guide = await queryClient.fetchQuery({
          queryKey: ["guide", trip.id],
          queryFn: () => api.getGuide({ tripId: trip.id }),
        });
      } catch {
        guide = null;
      }
      const r = await exportTripToPdf(trip, guide && guide.days.length > 0 ? guide : null);
      const prev = lastPdfByTrip.get(trip.id);
      if (prev) URL.revokeObjectURL(prev.url);
      const entry: GeneratedPdf = {
        url: URL.createObjectURL(r.blob),
        file: new File([r.blob], r.filename, { type: "application/pdf" }),
        filename: r.filename,
        pageCount: r.pageCount,
        handedOff: false,
      };
      lastPdfByTrip.set(trip.id, entry);
      setPreview(entry);
      setMsg(tr(`Ready · ${r.pageCount} page${plural(r.pageCount)} · not saved yet`, `已生成 · ${r.pageCount} 页 · 待保存`));
    } catch {
      setMsg(tr("Export failed. Please try again.", "导出失败，请重试"));
    } finally {
      setBusy(false);
    }
  };

  const overlay = preview ? (
    <PdfPreviewOverlay pdf={preview} onClose={() => setPreview(null)} onHandedOff={() => markHandedOff(preview)} />
  ) : null;

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button
        type="button"
        aria-label={tr(`Export PDF: ${trip.title}`, `导出 PDF：${trip.title}`)}
        onClick={onExport}
        disabled={busy}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
        style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
      >
        <Icon d={PATHS.download} size={15} /> {busy ? tr("Creating…", "生成中…") : tr("Export PDF", "导出 PDF")}
      </button>
      {msg && <span className="text-xs" style={{ color: "var(--dim)" }} role="status">{msg}</span>}
      {overlay}
    </span>
  );
}

// ---------- page contents (section jump chips under the detail toolbar) ----------
// The detail page runs to a dozen screens; one row of chips in the sticky
// band jumps straight to Today / Trip / Guide / Costs / Checklist …, and the chip of
// the section being read is filled while scrolling. Tapping unfolds a
// folded section first (TripDetail's onJump).
type SectionNavItem = { key: string; label: string; targetId: string };

// The page scrolls inside the SDK root, not the window (see scrollToPageTop).
function pageScroller(): HTMLElement {
  return document.querySelector<HTMLElement>("[data-generated-space-root]") ?? (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function SectionNav({ items, onJump }: { items: SectionNavItem[]; onJump: (key: string) => void }) {
  const [active, setActive] = useState<string | null>(items[0]?.key ?? null);
  const navRef = useRef<HTMLElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // After a tap the page glides past other sections; hold the tapped chip
  // until the glide is over instead of flickering through them.
  const holdUntil = useRef(0);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const itemsKey = items.map((i) => `${i.key}:${i.targetId}`).join("|");
  useEffect(() => {
    let raf = 0;
    let holdTimer = 0;
    const measure = () => {
      raf = 0;
      const wait = holdUntil.current - Date.now();
      if (wait > 0) {
        // Re-measure once the glide is over, even if no scroll follows.
        if (!holdTimer) holdTimer = window.setTimeout(() => { holdTimer = 0; onScroll(); }, wait + 40);
        return;
      }
      const nav = navRef.current;
      const list = itemsRef.current;
      if (!nav || list.length === 0) return;
      // A section is "being read" once its top passes just under the band.
      const line = nav.getBoundingClientRect().bottom + 24;
      let current = list[0]!.key;
      for (const it of list) {
        const el = document.getElementById(it.targetId);
        if (el && el.getBoundingClientRect().top <= line) current = it.key;
      }
      // At the very bottom the last short sections can never reach the
      // line: take the last one whose heading is on screen.
      const sc = pageScroller();
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4) {
        for (const it of list) {
          const el = document.getElementById(it.targetId);
          if (el && el.getBoundingClientRect().top < window.innerHeight - 80) current = it.key;
        }
      }
      setActive(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    measure();
    // Scroll events do not bubble, but a capturing listener on the
    // document hears the SDK root scroller (or any other) scrolling.
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(raf);
      window.clearTimeout(holdTimer);
    };
  }, [itemsKey]);
  // Keep the filled chip in view within the sideways-scrolling row.
  useEffect(() => {
    const row = rowRef.current;
    const chip = active ? row?.querySelector<HTMLElement>(`[data-nav-key="${active}"]`) : null;
    if (!row || !chip) return;
    const left = chip.offsetLeft - 12;
    const right = chip.offsetLeft + chip.offsetWidth + 12;
    if (left < row.scrollLeft) row.scrollTo({ left, behavior: "smooth" });
    else if (right > row.scrollLeft + row.clientWidth) row.scrollTo({ left: right - row.clientWidth, behavior: "smooth" });
  }, [active]);
  if (items.length < 2) return null;
  return (
    <nav ref={navRef} aria-label={tr("On this page", "页面目录")} className="-mx-4 mt-1.5">
      <div ref={rowRef} className="section-nav-row flex gap-1.5 overflow-x-auto px-4 pb-0.5">
        {items.map((it) => {
          const on = active === it.key;
          return (
            <button
              key={it.key}
              type="button"
              data-nav-key={it.key}
              aria-current={on ? "location" : undefined}
              onClick={() => {
                holdUntil.current = Date.now() + 900;
                setActive(it.key);
                onJump(it.key);
              }}
              className="h-8 shrink-0 rounded-full border px-3.5 text-[13px] font-semibold"
              style={on ? { background: "var(--btn-bg)", color: "var(--btn-fg)", borderColor: "var(--btn-bg)" } : { background: "var(--surface)", color: "var(--text)", borderColor: "var(--border)" }}
            >
              {it.label}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

// ---------- detail-page top toolbar ----------
// The detail page's top actions in the masthead style the user picked
//: no container, no fill — a double rule on top
// echoing the one above the trip title, a hairline underneath, and
// Home / Sync this trip / Export PDF as three equal serif cells split
// by hairline verticals, the export cell in gold. Generating a PDF
// grows a fourth cell (Save / Share) in place at the end of the same
// row — same height, same position, no second row; tapping it hands
// the cached export (shared with the home-card export through
// lastPdfByTrip) straight to the system share sheet, and it turns
// accent green once saved. No status line is rendered while there is
// nothing to report, so the bar sits tight against what follows.
function DetailActionBar({
  trip,
  onBack,
  onSync,
  syncPending,
  syncMsg,
  nav,
}: {
  trip: Trip;
  onBack: () => void;
  onSync: () => void;
  syncPending: boolean;
  syncMsg: string | null;
  nav?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState<GeneratedPdf | null>(null);
  const [cached, setCached] = useState<GeneratedPdf | null>(() => lastPdfByTrip.get(trip.id) ?? null);
  const [, setHandoffTick] = useState(0);

  useEffect(() => {
    setCached(lastPdfByTrip.get(trip.id) ?? null);
    setMsg(null);
    setPreview(null);
  }, [trip.id]);

  const markHandedOff = (pdf: GeneratedPdf) => {
    pdf.handedOff = true;
    setHandoffTick((t) => t + 1);
    setMsg(tr(`Saved · ${pdf.pageCount} page${plural(pdf.pageCount)}`, `已保存 · ${pdf.pageCount} 页`));
  };

  // The template's fourth cell IS Save / Share (not a separate viewer):
  // tapping it hands the cached PDF straight to the system share sheet
  // — the same hand-off the preview overlay's button performs. Viewing
  // is already covered: generating a PDF opens the preview at once.
  const onShareCached = async () => {
    if (!cached || sharing || busy) return;
    const nav = navigator as ShareCapableNavigator;
    if (canShareFile(cached.file) && nav.share) {
      setSharing(true);
      try {
        await nav.share({ files: [cached.file], title: cached.filename } as ShareData);
        markHandedOff(cached);
      } catch (e) {
        if (e instanceof DOMException && e.name === "AbortError") {
          setMsg(tr("Sharing canceled. The file is still here, so you can save it any time.", "分享已取消，文件已保留，可随时再次保存。"));
        } else {
          setMsg(tr("Sharing did not work. The file is still here; tap Save / Share to try again.", "分享未成功，文件已保留，可稍后再次点击保存 / 分享。"));
        }
      } finally {
        setSharing(false);
      }
      return;
    }
    // No share sheet (desktop browsers): download from this tap instead.
    downloadPdf(cached);
    markHandedOff(cached);
  };

  const onExport = async () => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      let guide: PdfGuide | null = null;
      try {
        guide = await queryClient.fetchQuery({
          queryKey: ["guide", trip.id],
          queryFn: () => api.getGuide({ tripId: trip.id }),
        });
      } catch {
        guide = null;
      }
      const r = await exportTripToPdf(trip, guide && guide.days.length > 0 ? guide : null);
      const prev = lastPdfByTrip.get(trip.id);
      if (prev) URL.revokeObjectURL(prev.url);
      const entry: GeneratedPdf = {
        url: URL.createObjectURL(r.blob),
        file: new File([r.blob], r.filename, { type: "application/pdf" }),
        filename: r.filename,
        pageCount: r.pageCount,
        handedOff: false,
      };
      lastPdfByTrip.set(trip.id, entry);
      setCached(entry);
      setPreview(entry);
      setMsg(tr(`Ready · ${r.pageCount} page${plural(r.pageCount)} · not saved yet`, `已生成 · ${r.pageCount} 页 · 待保存`));
    } catch {
      setMsg(tr("Export failed. Please try again.", "导出失败，请重试"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="detail-toolbar-sticky pt-3">
      <div className={`detail-toolbar${cached ? " detail-toolbar-four" : ""}`} role="group" aria-label={tr("Trip actions", "行程操作")}>
        <button type="button" aria-label={tr("Home", "返回首页")} onClick={onBack} className="detail-toolbar-cell">
          <Icon d={PATHS.arrowLeft} size={16} />
          <span>{tr("Home", "返回首页")}</span>
        </button>
        <button
          type="button"
          aria-label={tr(`Synced this trip only: ${trip.title}`, `仅同步本行程：${trip.title}`)}
          onClick={onSync}
          disabled={syncPending || busy}
          className="detail-toolbar-cell"
        >
          <span className={syncPending ? "toolbar-spin inline-flex" : "inline-flex"}>
            <Icon d={PATHS.refresh} size={16} />
          </span>
          <span>{syncPending ? tr("Syncing", "同步中") : tr("Sync this trip", "同步本行程")}</span>
        </button>
        <button
          type="button"
          aria-label={tr(`Export the itinerary as a PDF: ${trip.title}`, `导出 PDF 行程单：${trip.title}`)}
          onClick={onExport}
          disabled={busy || syncPending}
          className="detail-toolbar-cell detail-toolbar-cell-accent"
        >
          {busy ? (
            <span className="toolbar-spin inline-flex">
              <Icon d={PATHS.refresh} size={16} />
            </span>
          ) : (
            <Icon d={PATHS.download} size={16} />
          )}
          <span>{busy ? tr("Creating", "生成中") : tr("Export PDF", "导出 PDF")}</span>
        </button>
        {cached && (
          <button
            type="button"
            aria-label={tr(`Save or share the latest PDF: ${trip.title}, ${cached.pageCount} page${plural(cached.pageCount)}${cached.handedOff ? ", saved" : ""}`, `保存或分享最近导出的 PDF：${trip.title}，共 ${cached.pageCount} 页${cached.handedOff ? "，已保存" : ""}`)}
            onClick={onShareCached}
            disabled={busy || sharing}
            className={`detail-toolbar-cell toolbar-cell-in ${cached.handedOff ? "detail-toolbar-cell-sent" : "detail-toolbar-cell-primary"}`}
          >
            {sharing ? (
              <span className="toolbar-spin inline-flex">
                <Icon d={PATHS.refresh} size={16} />
              </span>
            ) : (
              <Icon d={cached.handedOff ? PATHS.check : PATHS.upload} size={16} />
            )}
            <span>{sharing ? tr("Opening", "打开分享中") : cached.handedOff ? tr("saved", "已保存") : tr("Save / Share", "保存 / 分享")}</span>
          </button>
        )}
      </div>
      {nav}
      {(syncMsg || msg) && (
        <div className="mt-1.5" aria-live="polite">
          {syncMsg && <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{syncMsg}</p>}
          {msg && <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }} role="status">{msg}</p>}
        </div>
      )}
      {preview && (
        <PdfPreviewOverlay pdf={preview} onClose={() => setPreview(null)} onHandedOff={() => markHandedOff(preview)} />
      )}
    </div>
  );
}

// ---------- trip list helpers ----------
// A price string is "USD $263.40(paid with 26,340 points · cash $0)" or
// "USD $406.10 · paid": the amount itself is short, but the parenthetical /
// trailing note can be very long. Rows render the amount as one nowrap unit
// and the note as a small second line, so a long note can never squeeze the
// row's name column down to a single character.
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
// confirmed totals: booked segments only (plan estimates never count), per
// currency, round-trip total counted once — see money.ts.
function tripTotals(trip: Trip): MoneyTotals {
  return confirmedTotals(trip.segments);
}
function tripDestinations(trip: Trip): string {
  const places: string[] = [];
  const push = (raw: string) => {
    const v = raw.trim();
    if (v && !places.includes(v)) places.push(v);
  };
  for (const s of trip.segments) {
    if (s.type === "hotel") push(s.title.replace(/^Hotel\s+/i, "").replace(/\s+·.*$/, ""));
    else if (s.type === "flight" && s.title.includes("→")) push((s.title.split("→")[1] ?? "").trim());
  }
  if (places.length > 0) return places.slice(0, 4).join(" · ");
  return trip.summary;
}
function tripStatus(trip: Trip, today: string): { kind: "upcoming" | "ongoing" | "past"; label: string } {
  if (today < trip.startDate) return { kind: "upcoming", label: tr(`${daysBetween(today, trip.startDate)} day${plural(daysBetween(today, trip.startDate))} to go`, `还有 ${daysBetween(today, trip.startDate)} 天出发`) };
  if (today <= trip.endDate) return { kind: "ongoing", label: tr("On the trip now", "正在旅行中") };
  return { kind: "past", label: tr("Ended", "已结束") };
}

// ---------- deleting a trip (permanent, confirmed) ----------
// Irreversible: the dialog names the trip, lists exactly what will be
// removed with it (counts from the server), states it cannot be undone,
// and focuses “Cancel” by default so a stray tap never deletes.
function DeleteTripDialog({ trip, onClose, onDeleted }: { trip: Trip; onClose: () => void; onDeleted: (title: string) => void }) {
  const queryClient = useQueryClient();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const preview = useQuery({
    queryKey: ["trip-delete-preview", trip.id],
    queryFn: () => api.getTripDeletePreview({ tripId: trip.id }),
  });
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  // While the delete runs the dialog can't be dismissed (“Cancel” is disabled
  // too), so its success or failure is always shown to the user.
  const pendingRef = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !pendingRef.current) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const deleteMut = useMutation({
    mutationFn: () => api.deleteTrip({ tripId: trip.id }),
    onSuccess: (r) => {
      if (r.ok) {
        queryClient.invalidateQueries({ queryKey: ["dashboard"] });
        queryClient.removeQueries({ queryKey: ["guide", trip.id] });
        onDeleted(r.title || trip.title);
      } else {
        setErrorMsg(r.message);
      }
    },
    onError: () => setErrorMsg(tr("Could not delete it. Please try again in a moment. The trip was not deleted.", "删除失败，请稍后重试。行程未被删除。")),
  });
  pendingRef.current = deleteMut.isPending;

  // Fallback counts from the already-loaded dashboard data, used only if
  // the server preview cannot be fetched (guide line then stays generic).
  const fallbackVoucherCount = trip.segments.reduce((n, s) => n + s.vouchers.length, 0);
  const p = preview.data;
  const counts = p && p.ok
    ? {
        segments: p.segmentCount,
        checklist: p.checklistCount,
        vouchers: p.voucherCount,
        notes: p.noteCount,
        guide: p.hasGuide ? tr(`Travel guide (${p.guideStopCount} recommendation${plural(p.guideStopCount)})`, `游玩攻略（${p.guideStopCount} 个推荐点）`) : tr("Travel guide (none)", "游玩攻略（无）"),
        expenses: p.expenseCount,
      }
    : {
        segments: trip.segments.length,
        checklist: trip.checklist.length,
        vouchers: fallbackVoucherCount,
        notes: trip.notes.length,
        guide: tr("Travel guide (if any)", "游玩攻略（如有）"),
        expenses: (trip.expenses ?? []).length,
      };
  const countsLoading = preview.isPending;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={tr(`Confirm deleting the trip: ${trip.title}`, `删除行程确认：${trip.title}`)}
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      style={{ background: "rgba(0,0,0,0.5)" }}
      onClick={(e) => { if (e.target === e.currentTarget && !deleteMut.isPending) onClose(); }}
    >
      <div className="w-full max-w-md rounded-t-2xl p-5 sm:rounded-2xl" style={{ background: "var(--surface)", color: "var(--text)" }}>
        <h2 className="font-display text-xl">{tr("Delete trip", "删除行程")}</h2>
        <p className="mt-2 break-words text-sm leading-relaxed">
          {tr("Delete “", "确定要删除「")}<span className="font-semibold">{trip.title}</span>{tr("”?", "」吗？")}
        </p>
        <div className="tnum mt-3 rounded-lg px-3 py-2.5 text-sm leading-relaxed" style={{ background: "var(--surface-alt)", color: "var(--text)" }} aria-live="polite">
          {countsLoading ? (
            <p>{tr("Counting what will be deleted…", "正在统计将一并删除的内容…")}</p>
          ) : (
            <>
              <p>{tr("This also deletes:", "将一并删除：")}</p>
              <ul className="mt-1 list-inside list-disc">
                <li>{tr(`${counts.segments} item${plural(counts.segments)}`, `行程段 ${counts.segments} 个`)}</li>
                <li>{tr(`${counts.checklist} checklist entr${plural(counts.checklist, "y", "ies")}`, `清单 ${counts.checklist} 条`)}</li>
                <li>{counts.guide}</li>
                <li>{tr(`${counts.vouchers} voucher${plural(counts.vouchers)}`, `凭证 ${counts.vouchers} 张`)}</li>
                {counts.notes > 0 && <li>{tr(`${counts.notes} added note${plural(counts.notes)}`, `追加备注 ${counts.notes} 条`)}</li>}
                {counts.expenses > 0 && <li>{tr(`${counts.expenses} expense${plural(counts.expenses)}`, `随手记账 ${counts.expenses} 笔`)}</li>}
              </ul>
            </>
          )}
        </div>
        <p className="mt-3 text-sm font-medium" style={{ color: "var(--danger)" }}>{tr("This cannot be undone.", "删除后无法恢复。")}</p>
        {errorMsg && <p className="mt-2 rounded-lg px-3 py-2 text-sm" style={{ background: "var(--danger-soft)", color: "var(--text)" }} role="alert">{errorMsg}</p>}
        <div className="mt-4 flex gap-2">
          <button
            ref={cancelRef}
            type="button"
            aria-label={tr("Keep the trip", "取消删除行程")}
            onClick={onClose}
            disabled={deleteMut.isPending}
            className="h-8 flex-1 rounded-lg border px-3 text-[13px] font-semibold disabled:opacity-60"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            {tr("Cancel", "取消")}
          </button>
          <button
            type="button"
            aria-label={tr(`Confirm deleting the trip: ${trip.title}`, `确认删除行程：${trip.title}`)}
            onClick={() => deleteMut.mutate()}
            disabled={deleteMut.isPending || countsLoading}
            className="h-8 flex-1 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
            style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
          >
            {deleteMut.isPending ? tr("Deleting…", "正在删除…") : tr("Delete", "确认删除")}
          </button>
        </div>
      </div>
    </div>
  );
}

// Cover picture of a trip: a photo of its destination or of a place in its
// guide, found by the server; an illustration says that it is one. A trip
// without either keeps the typographic cover rather than showing a picture
// of somewhere it is not going.
type Cover = NonNullable<Trip["cover"]>;
// Copies saved offline by an earlier version have no cover field.
const tripCover = (trip: Trip): Cover | null => trip.cover ?? null;
const coverCaption = (cover: Cover): string => (cover.illustration ? tr(`${cover.name} · illustration`, `${cover.name} · 插画`) : cover.name);

function TripPicture({ trip, cover }: { trip: Trip; cover: Cover | null }) {
  const change = useMutation({ mutationFn: () => api.changeTripCover({ tripId: trip.id }) });
  const searching = trip.coverSearching === true;
  if (!cover && !searching) return null;
  const said = searching ? (cover ? tr("Looking for another picture…", "正在找新的图片…") : tr("Looking for a picture of your destination…", "正在为目的地找图片…")) : change.isError ? tr("That did not work. Please try again in a moment.", "操作失败，请稍后重试。") : change.data && !change.data.ok ? change.data.message : "";
  return (
    <figure className="mt-4">
      {cover && <img src={cover.url} alt={cover.name} className="h-52 w-full rounded-[var(--radius)] object-cover sm:h-64" />}
      <figcaption className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 text-[11px]" style={{ color: "var(--dim)" }}>
        <span className="min-w-0">{cover ? coverCaption(cover) : ""}</span>
        {said ? (
          <span role="status">{said}</span>
        ) : (
          <button type="button" className="inline-flex min-h-[28px] items-center font-semibold" style={{ color: "var(--accent)" }} disabled={change.isPending} onClick={() => change.mutate()}>
            {tr("Change picture", "换一张")}
          </button>
        )}
      </figcaption>
    </figure>
  );
}

/** A recommendation's name: the official one, with the Chinese name first in the Chinese app. */
function stopName(stop: { name: string; nameZh: string }): string {
  return tr(stop.name, stop.nameZh || stop.name);
}

function TripCard({ trip, today, onOpen, onRequestDelete, index = 0, featured = false }: { trip: Trip; today: string; onOpen: () => void; onRequestDelete: () => void; index?: number; featured?: boolean }) {
  const status = tripStatus(trip, today);
  const totals = tripTotals(trip);
  const bookingTotal = (trip as any).bookingTotal ?? 0;
  const bookingDone = (trip as any).bookingDone ?? 0;
  const indexLabel = String(index + 1).padStart(2, "0");
  const cover = featured ? tripCover(trip) : null;
  const thumb = !featured ? tripCover(trip) : null;
  // Home cards carry only the essentials (cover, title, dates, countdown)
  // plus ONE key figure: the confirmed total when there is one, otherwise
  // the booking progress. Segment lists, fact grids and progress stats
  // live on the detail page, not repeated here.
  const keyFigure = hasTotal(totals) ? tr(`Confirmed ${formatTotals(totals)}`, `已确认 ${formatTotals(totals)}`) : bookingTotal > 0 ? tr(`Booked ${bookingDone}/${bookingTotal}`, `已预订 ${bookingDone}/${bookingTotal}`) : null;
  const statusChip = (
    <span
      className="tnum shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold"
      style={{
        background: status.kind === "past" ? "var(--surface-alt)" : "var(--accent-soft)",
        color: status.kind === "past" ? "var(--dim)" : "var(--accent)",
      }}
    >
      {status.label}
    </span>
  );
  return (
    <div
      className="mag-card relative rounded-[var(--radius)] border"
      style={{
        borderColor: "var(--border)",
        background: "var(--surface)",
        borderTop: featured ? "3px solid var(--text)" : undefined,
        padding: featured ? "22px 20px 18px" : "18px",
      }}
    >
      <button
        type="button"
        aria-label={tr(`Open trip: ${trip.title}`, `打开行程：${trip.title}`)}
        onClick={onOpen}
        className="absolute inset-0 rounded-[var(--radius)]"
      />
      <div className="pointer-events-none relative">
      {cover ? (
        <figure className="relative" style={{ margin: "-22px -20px 16px" }}>
          <img src={cover.url} alt={cover.name} className="h-60 w-full object-cover sm:h-72" style={{ borderTopLeftRadius: "var(--radius)", borderTopRightRadius: "var(--radius)" }} />
          <div aria-hidden="true" className="absolute inset-0" style={{ background: "linear-gradient(to top, rgb(12 9 5 / 0.82) 0%, rgb(12 9 5 / 0.38) 46%, rgb(12 9 5 / 0) 72%)", borderTopLeftRadius: "var(--radius)", borderTopRightRadius: "var(--radius)" }} />
          <figcaption className="absolute inset-x-0 bottom-0 px-5 pb-4" style={{ color: "#f8f2e3" }}>
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span className="mag-kicker" style={{ color: "#e6c887" }}>{tr("Next trip", "封面故事 · Cover Story")}</span>
              <span className="tnum rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: "rgb(248 242 227 / 0.92)", color: "#14362a" }}>{status.label}</span>
            </span>
            <h3 className="font-display mt-2 text-[27px] font-bold leading-tight">{trip.title}</h3>
            <span className="tnum mt-1.5 flex flex-wrap items-baseline gap-x-3 text-sm" style={{ color: "rgb(248 242 227 / 0.88)" }}>
              <span>{trip.startDate} – {trip.endDate}</span>
              {keyFigure && <span className="font-semibold" style={{ color: "#f8f2e3" }}>{keyFigure}</span>}
            </span>
            <span className="mt-1 block text-[11px]" style={{ color: "rgb(248 242 227 / 0.66)" }}>{coverCaption(cover)}</span>
          </figcaption>
        </figure>
      ) : featured ? (
        <p className="mag-kicker mb-2" style={{ color: "var(--gold-dark)" }}>{tr("Next trip", "封面故事 · Cover Story")}</p>
      ) : null}
      {!cover && (
      <div className="flex items-start gap-3.5">
        <span className="mag-index shrink-0" style={{ fontSize: featured ? 40 : 30, color: "var(--gold)", fontWeight: 700 }} aria-hidden="true">{indexLabel}</span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h3 className="font-display min-w-0 flex-1 break-words font-bold leading-tight" style={{ color: "var(--text)", fontSize: featured ? 27 : 20 }}>{trip.title}</h3>
            {statusChip}
          </div>
          <p className="tnum mt-1.5 text-sm font-medium tracking-wide" style={{ color: "var(--dim)" }}>{trip.startDate} – {trip.endDate}</p>
          {featured && keyFigure ? (
            <p className="tnum mt-1 text-sm font-semibold" style={{ color: "var(--text)" }}>{keyFigure}</p>
          ) : (
            <>
              <p className="mt-1 break-words leading-relaxed" style={{ color: "var(--text)", fontSize: 14 }}>{tripDestinations(trip)}</p>
              {keyFigure && <p className="tnum mt-0.5 text-xs font-semibold" style={{ color: "var(--dim)" }}>{keyFigure}</p>}
            </>
          )}
        </div>
        {thumb && (
          <figure className="hidden shrink-0 self-center overflow-hidden rounded sm:block">
            <img src={thumb.url} alt={thumb.name} className="h-[104px] w-[168px] object-cover" loading="lazy" />
          </figure>
        )}
      </div>
      )}
      </div>
      {/* This row sits above the full-card overlay button, so it must not
          swallow clicks itself: the row is pointer-events-none and only its
          real controls opt back in. "查看详情" is a genuine button wired to
          onOpen — as a plain span it dead-ended exactly where users tap. */}
      <div className="pointer-events-none relative mt-3 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-label={tr(`View details: ${trip.title}`, `查看详情：${trip.title}`)}
          onClick={onOpen}
          className="pointer-events-auto inline-flex min-h-[28px] items-center text-[13px] font-semibold"
          style={{ color: "var(--accent)" }}
        >
          {tr("View details →", "查看详情 →")}
        </button>
        <span className="pointer-events-auto flex flex-wrap items-center gap-2">
          <ExportPdfButton trip={trip} />
          <button
            type="button"
            aria-label={tr(`Delete trip: ${trip.title}`, `删除行程：${trip.title}`)}
            onClick={onRequestDelete}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px]"
            style={{ borderColor: "var(--border)", color: "var(--dim)", background: "var(--surface)" }}
          >
            <Icon d={PATHS.trash} size={15} />{tr(" Delete trip", " 删除行程")}
          </button>
        </span>
      </div>
    </div>
  );
}

// ---------- Highlights (home, from the featured trip's stored guide) ----------
// Demo § 02: three numbered picks pulled from the featured trip's own
// guide, one from each shelf — Nº 1 a featured local event, Nº 2 a
// user-locked must-see stop, Nº 3 a regular highlight stop — with any
// remaining slots filled in guide order. Renders nothing until that
// guide is ready, so a trip without a guide simply has no picks section.
function EditorPicks({ trip, onOpen }: { trip: Trip; onOpen: () => void }) {
  const guideQ = useQuery({
    queryKey: ["guide", trip.id],
    queryFn: () => api.getGuide({ tripId: trip.id }),
  });
  const g = guideQ.data;
  if (!g || g.status !== "ready" || g.days.length === 0) return null;
  const all = g.days.flatMap((day) => day.stops.filter((s) => !s.isAlt).map((stop) => ({ stop, day })));
  const seen = new Set<number>();
  const picks: typeof all = [];
  const take = (list: typeof all, limit: number) => {
    let taken = 0;
    for (const p of list) {
      if (picks.length >= 3 || taken >= limit) return;
      if (seen.has(p.stop.id)) continue;
      seen.add(p.stop.id);
      picks.push(p);
      taken += 1;
    }
  };
  const events = all.filter((p) => p.stop.isFeatured || p.stop.kind === "event");
  const locked = all.filter((p) => p.stop.isLocked);
  take(events, 1);
  take(locked, 1);
  take(all.filter((p) => p.stop.kind !== "hotel" && p.stop.slot !== "stay"), 1);
  take(all, 1);
  take(events, 3);
  take(locked, 3);
  take(all, 3);
  if (picks.length === 0) return null;
  const totalStops = g.days.reduce((n, d) => n + d.stops.length, 0);
  // The last pick with a real photo: the first often is the cover already.
  const portrait = [...picks].reverse().find((p) => p.stop.imageUrl && p.stop.imageSource === "real")?.stop ?? null;
  // Demo pick copy is one clean sentence: drop the stored highlight's
  // "Featured:" prefix, its repetition of the stop name, and a leading
  // ISO date range (the when-line already carries the dates).
  const pickText = (p: (typeof all)[number]) => {
    let text = (p.stop.highlight || "").trim().replace(/^(?:重点推荐[:：]|Featured:)\s*/, "");
    for (const nm of [p.stop.nameZh, p.stop.name]) {
      if (nm && text.startsWith(nm)) {
        const rest = text.slice(nm.length).trim();
        // "The Castle is …": the name is the sentence's subject, not a label.
        if (!/^[a-z(]/.test(rest)) text = rest;
        break;
      }
    }
    text = text.replace(/^\d{4}-\d{2}-\d{2}\s*(?:至|到|to|—|–|-)\s*\d{4}-\d{2}-\d{2}\s*[，,、]?\s*/, "");
    const idx = text.search(/。|\.(?=\s+[A-Z])/);
    const sentence = idx > 0 ? text.slice(0, idx + 1) : text;
    return sentence || p.stop.signature || "";
  };
  return (
    <section aria-label={tr("Highlights", "编辑精选")}>
      <div className="mag-sec-head">
        <span className="mag-sec-no" aria-hidden="true">§ 02</span>
        <h2 className="font-display mag-sec-title">{tr("Highlights", "编辑精选")}</h2>
        <span className="mag-latin mag-sec-latin">{tr(`From the Guide — ${g.days.length} day${plural(g.days.length)} · ${totalStops} recommendation${plural(totalStops)}`, `From the Guide — ${g.days.length} 天 · ${totalStops} 个推荐点`)}</span>
        <div className="mag-sec-rule" aria-hidden="true" />
      </div>
      <div className={`mag-picks${portrait ? "" : " no-fig"}`}>
        <div className="min-w-0">
          {picks.map((p, i) => {
            // Demo when-line: an event shows its run dates (mono) plus
            // the place; any other stop shows weekday + daypart + place.
            const eventRange = p.stop.kind === "event" && p.stop.eventStartDate
              ? `${p.stop.eventStartDate.slice(5).replace("-", ".")}${p.stop.eventEndDate ? ` – ${p.stop.eventEndDate.slice(5).replace("-", ".")}` : ""}`
              : null;
            const weekday = fmtDayLabel(p.day.date) ? weekdayName(new Date(`${p.day.date}T00:00:00`).getDay()) : "";
            const place = p.stop.locality || p.day.cityLabel;
            const text = pickText(p);
            return (
            <div key={p.stop.id} className="mag-pick">
              <span className="mag-latin mag-pick-no" aria-hidden="true">Nº {i + 1}</span>
              <div className="min-w-0">
                <h3 className="font-display mag-pick-title">
                  {stopName(p.stop)}
                  {p.stop.isLocked && (
                    <span className="mag-tag-lock">
                      <Icon d={PATHS.lock} size={11} />
                      {tr("Must-see", "必去")}
                    </span>
                  )}
                </h3>
                {text && <p className="mag-pick-text">{text}</p>}
                <p className="mag-pick-when">
                  {eventRange ? (
                    <>
                      <span className="font-mono-num">{eventRange}</span>
                      {place ? ` · ${place}` : ""}
                    </>
                  ) : (
                    <>{weekday}{tr(" ", "")}{SLOT_LABELS[p.stop.slot] ?? ""}{place ? ` · ${place}` : ""}</>
                  )}
                </p>
              </div>
            </div>
            );
          })}
          <button type="button" aria-label={tr(`See the full guide of ${trip.title}`, `查看${trip.title}完整攻略`)} onClick={onOpen} className="mt-[18px] inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold" style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}>
            {tr("See the full guide in the trip →", "在行程里看完整攻略 →")}
          </button>
        </div>
        {portrait && (
          <figure className="mag-picks-fig">
            <img src={portrait.imageUrl ?? ""} alt={stopName(portrait)} loading="lazy" />
            <figcaption>{stopName(portrait)}</figcaption>
          </figure>
        )}
      </div>
    </section>
  );
}

// ---------- collapsible sections (trip detail) ----------
// Which sections of a trip detail are folded is remembered per trip on this
// device, so a section the user folded away (e.g. weather after arriving in
// the destination city) stays folded the next time the trip is opened.
function useSectionState(tripId: number) {
  const storageKey = `trip-detail-sections-${tripId}`;
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const persist = (next: Record<string, boolean>) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage unavailable (private mode etc.) — folding still works for this view.
    }
  };
  const toggle = (name: string) => {
    setCollapsed((prev) => {
      const next = { ...prev, [name]: !prev[name] };
      persist(next);
      return next;
    });
  };
  // Unfolds a section the Today panel jumps into; an open one is left as is.
  const expand = (name: string) => {
    setCollapsed((prev) => {
      if (!prev[name]) return prev;
      const next = { ...prev, [name]: false };
      persist(next);
      return next;
    });
  };
  return { collapsed, toggle, expand };
}

// Per-day folding for the travel guide: each guide day is its own
// collapsible block so a multi-day guide can be scanned by date instead
// of one long scroll. Fold state is remembered per trip on this device.
// A day with no stored value follows the default: today's day starts open
// while the trip is under way (same rule as the itinerary), otherwise only
// the first day of the guide starts open, the rest start folded.
function useGuideDayState(tripId: number, today: string) {
  const storageKey = `trip-guide-days-${tripId}`;
  const [openById, setOpenById] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const persist = (next: Record<string, boolean>) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage unavailable (private mode etc.) — folding still works for this view.
    }
  };
  const defaultOpen = (date: string, index: number, allDates: string[]): boolean =>
    allDates.includes(today) ? date === today : index === 0;
  const isOpen = (dayId: number, date: string, index: number, allDates: string[]): boolean =>
    openById[String(dayId)] ?? defaultOpen(date, index, allDates);
  const toggleDay = (dayId: number, date: string, index: number, allDates: string[]) => {
    setOpenById((prev) => {
      const current = prev[String(dayId)] ?? defaultOpen(date, index, allDates);
      const next = { ...prev, [String(dayId)]: !current };
      persist(next);
      return next;
    });
  };
  const setAllDays = (dayIds: number[], open: boolean) => {
    setOpenById((prev) => {
      const next = { ...prev };
      for (const id of dayIds) next[String(id)] = open;
      persist(next);
      return next;
    });
  };
  return { isOpen, toggleDay, setAllDays };
}

// Per-day folding for the day-by-day itinerary (“Day by day”): mirrors the
// guide's per-day folding so booked segments can be scanned by date
// instead of one long scroll. Days are keyed by their ISO date (the
// itinerary has no stable day id — days are derived by groupByDay).
// Fold state is remembered per trip on this device. A day with no
// stored value follows the default: today's day starts open when the
// trip covers today, otherwise only the first day starts open.
function useItineraryDayState(tripId: number, today: string) {
  const storageKey = `trip-itinerary-days-${tripId}`;
  const [openByDate, setOpenByDate] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const persist = (next: Record<string, boolean>) => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Storage unavailable (private mode etc.) — folding still works for this view.
    }
  };
  const defaultOpen = (date: string, index: number, allDates: string[]): boolean =>
    allDates.includes(today) ? date === today : index === 0;
  const isOpen = (date: string, index: number, allDates: string[]): boolean =>
    openByDate[date] ?? defaultOpen(date, index, allDates);
  const toggleDay = (date: string, index: number, allDates: string[]) => {
    setOpenByDate((prev) => {
      const current = prev[date] ?? defaultOpen(date, index, allDates);
      const next = { ...prev, [date]: !current };
      persist(next);
      return next;
    });
  };
  const setAllDays = (dates: string[], open: boolean) => {
    setOpenByDate((prev) => {
      const next = { ...prev };
      for (const d of dates) next[d] = open;
      persist(next);
      return next;
    });
  };
  return { isOpen, toggleDay, setAllDays };
}

// Same fold-memory idea as the trip detail sections, but for the home trip
// list. Values record whether a group is expanded; a group with no stored
// value uses its own default (the past-trips group starts collapsed).
function useTripListSections() {
  const storageKey = "trip-list-sections";
  const [expanded, setExpandedState] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });
  const setExpanded = (name: string, value: boolean) => {
    setExpandedState((prev) => {
      const next = { ...prev, [name]: value };
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(next));
      } catch {
        // Storage unavailable (private mode etc.) — folding still works for this view.
      }
      return next;
    });
  };
  return { expanded, setExpanded };
}

function CollapsibleSection({
  title,
  iconD,
  extra,
  open,
  onToggle,
  ariaLabel,
  hairline = false,
  compact = false,
  anchorId,
  children,
}: {
  title: string;
  iconD?: string;
  extra?: ReactNode;
  open: boolean;
  onToggle: () => void;
  ariaLabel: string;
  hairline?: boolean;
  compact?: boolean;
  anchorId?: string;
  children: ReactNode;
}) {
  const regionId = useId();
  if (compact) {
    return (
      <section aria-label={ariaLabel} className="mt-5 border-t pt-1" style={{ borderColor: "color-mix(in srgb, var(--text) 13%, transparent)" }}>
        <h2 className="text-[15px] font-semibold" style={{ color: "var(--text)" }}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={regionId}
            aria-label={tr(`${open ? "Collapse" : "Expand"}: ${title}`, `${open ? "折叠" : "展开"}：${title}`)}
            onClick={onToggle}
            className="flex min-h-[32px] w-full items-center gap-2 text-left"
          >
            {iconD && <span className="shrink-0" style={{ color: "var(--accent)" }}><Icon d={iconD} size={16} /></span>}
            <span className="min-w-0 flex-1 break-words">{title}</span>
            {extra && <span className="shrink-0 font-sans">{extra}</span>}
            <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center transition-transform duration-200" style={{ color: "var(--dim)", transform: open ? "rotate(0deg)" : "rotate(-90deg)" }}>
              <Icon d={PATHS.chevron} size={15} />
            </span>
          </button>
        </h2>
        {open && <div id={regionId}>{children}</div>}
      </section>
    );
  }
  return (
    <section
      id={anchorId}
      aria-label={ariaLabel}
      className={`${hairline ? "mt-7 border-t pt-1" : "mt-8 border-t-2 pt-1"}${anchorId ? " jump-target" : ""}`}
      style={{ borderColor: hairline ? "color-mix(in srgb, var(--text) 13%, transparent)" : "var(--text)" }}
    >
      <h2 className="font-display text-[22px] font-bold" style={{ color: "var(--text)" }}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          aria-label={tr(`${open ? "Collapse" : "Expand"}: ${title}`, `${open ? "折叠" : "展开"}：${title}`)}
          onClick={onToggle}
          className="flex min-h-[40px] w-full items-center gap-2 text-left"
        >
          {iconD && <span className="shrink-0" style={{ color: "var(--accent)" }}><Icon d={iconD} size={20} /></span>}
          <span className="min-w-0 flex-1 break-words">{title}</span>
          {extra && <span className="shrink-0 font-sans">{extra}</span>}
          <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center transition-transform duration-200" style={{ color: "var(--dim)", transform: open ? "rotate(0deg)" : "rotate(-90deg)" }}>
            <Icon d={PATHS.chevron} size={18} />
          </span>
        </button>
      </h2>
      {open && <div id={regionId}>{children}</div>}
    </section>
  );
}

// ---------- Today (the ongoing trip at a glance) ----------
// Mid-trip the app is opened for one thing: today's details — the boarding
// pass at the gate, the hotel address for the taxi, what comes next. The
// ongoing trip therefore opens by itself on launch (App), and its detail
// page leads with this panel, so none of it needs a hunt through sections.

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The trip that covers today, if any. Overlaps are rare: a trip with real
// bookings beats a pure idea / plan trip, then the most recently started
// one (a short city trip nested in a longer journey is the more specific
// "where am I today").
function pickOngoingTrip(trips: Trip[], today: string): Trip | undefined {
  const hasBooking = (t: Trip) => t.segments.some((s) => s.type !== "gap" && !s.isPlan);
  return trips
    .filter((t) => t.startDate <= today && today <= t.endDate)
    .sort((a, b) => Number(hasBooking(b)) - Number(hasBooking(a)) || cmpStr(b.startDate, a.startDate) || cmpStr(a.endDate, b.endDate) || a.id - b.id)[0];
}

// "HH:MM" of a stored local wall-clock value ("2027-05-21T09:30"); "" for a
// date-only value.
function clockOf(v: string | null | undefined): string {
  return v && v.length >= 16 && v[10] === "T" ? v.slice(11, 16) : "";
}

function addDaysYmd(ymd: string, n: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return ymd;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

type DayAgendaItem = {
  key: string;
  seg: Segment;
  // start: the segment begins this day (a hotel: check-in). checkout: a stay
  // that began earlier ends this day — groupByDay files a stay under its
  // check-in date only, so the check-out deadline would otherwise be missing
  // from the day it happens. night: the hotel slept in tonight, mid-stay.
  kind: "start" | "checkout" | "night";
  time: string; // "HH:MM", "" when the item has no clock time
  endTime: string; // same-day end "HH:MM" of transport / activities, else ""
};

function dayAgenda(trip: Trip, date: string): DayAgendaItem[] {
  const items: DayAgendaItem[] = [];
  for (const s of trip.segments) {
    const startDate = s.startAt.slice(0, 10);
    if (startDate === date) {
      const sameDayEnd = s.type !== "hotel" && s.endAt != null && s.endAt.slice(0, 10) === date ? clockOf(s.endAt) : "";
      items.push({ key: `start-${s.id}`, seg: s, kind: "start", time: clockOf(s.startAt), endTime: sameDayEnd });
    } else if (s.type === "hotel" && s.endAt != null && s.endAt.slice(0, 10) === date && startDate < date) {
      items.push({ key: `checkout-${s.id}`, seg: s, kind: "checkout", time: clockOf(s.endAt), endTime: "" });
    }
  }
  // Same order as the itinerary: date-only items first, then by clock time;
  // import order breaks ties.
  return items.sort((a, b) => cmpStr(a.time, b.time) || a.seg.sortOrder - b.seg.sortOrder);
}

// The hotel booked for the night of `date`: checked in on or before it,
// checking out after it. A booked stay wins over a plan placeholder.
function stayForNight(trip: Trip, date: string): Segment | undefined {
  const stays = trip.segments.filter((s) => s.type === "hotel" && s.startAt.slice(0, 10) <= date && s.endAt != null && s.endAt.slice(0, 10) > date);
  return stays.find((s) => !s.isPlan) ?? stays[0];
}

// The forecast for `date` in the city the trip stays in that day. Only
// tripDays count (forecast days inside that city's own stay window), so a
// later city's week-ahead forecast never stands in for where the user is;
// on a moving day both cities cover the date and tonight's city wins.
function weatherForDay(weather: Weather | null, date: string): { city: string; day: Snapshot["tripDays"][number]; unit: string; fetchedAt: string } | null {
  if (!weather) return null;
  const hits = weather.snapshots.flatMap((s) => {
    const day = s.tripDays.find((d) => d.date === date);
    return day ? [{ s, day }] : [];
  });
  const pick = hits.find((h) => h.s.tripDays.some((d) => d.date != null && d.date > date)) ?? hits[hits.length - 1];
  return pick ? { city: pick.s.cityLabel, day: pick.day, unit: pick.s.tempUnit, fetchedAt: pick.s.fetchedAt } : null;
}

// Local date, "HH:MM" and the instant, re-read every 30 s and whenever the
// page comes back to the foreground, so the Now / Next markers and the
// local-time line keep up with the clock.
function useClock(): { date: string; hm: string; ms: number } {
  const read = () => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return { date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, hm: `${pad(d.getHours())}:${pad(d.getMinutes())}`, ms: d.getTime() };
  };
  const [now, setNow] = useState(read);
  useEffect(() => {
    const sync = () => {
      const next = read();
      setNow((prev) => (prev.date === next.date && prev.hm === next.hm ? prev : next));
    };
    const id = window.setInterval(sync, 30000);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return now;
}

// The local calendar date, kept current: a phone keeps the app open
// overnight, and the next morning it must show the new day (and its Today
// panel) as soon as it is looked at, not yesterday's.
function useToday(): string {
  const [today, setToday] = useState(todayLocal);
  useEffect(() => {
    const sync = () => setToday(todayLocal());
    const id = window.setInterval(sync, 60000);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return today;
}

function agendaTypeLabel(item: DayAgendaItem): string {
  const s = item.seg;
  if (s.type === "gap") return tr("Missing", "待补充");
  const base =
    item.kind === "checkout" ? tr("Check-out", "退房") : item.kind === "night" ? tr("Staying tonight", "今晚住宿") : s.type === "hotel" ? tr("Check-in", "入住") : segTypeLabel(s.type);
  return s.isPlan ? tr(`${base} · planned`, `${base} · 规划`) : base;
}

function agendaDetailLine(item: DayAgendaItem): string {
  const s = item.seg;
  if (item.kind === "checkout" || item.kind === "night") return s.endLabel;
  if (s.type === "hotel") return s.startLabel;
  return [s.startLabel, s.endLabel].filter(Boolean).join(" → ");
}

// An agenda item's start / end as instants, read in the venue's own time
// zone (tz.ts) — a flight leaves on one city's time and lands on another's.
// Unknown zone → the phone's zone; no clock time → null.
function agendaWindow(item: DayAgendaItem): { start: number | null; end: number | null } {
  if (item.kind === "night") return { start: null, end: null };
  const zones = segmentZones(item.seg);
  if (item.kind === "checkout") return { start: item.seg.endAt ? wallClockInstant(item.seg.endAt, zones.end) : null, end: null };
  return {
    start: item.time ? wallClockInstant(item.seg.startAt, zones.start) : null,
    end: item.endTime && item.seg.endAt ? wallClockInstant(item.seg.endAt, zones.end) : null,
  };
}

function TodayAgendaRow({
  item,
  status,
  onShowVoucher,
  onShowDriver,
  onOpenDetail,
}: {
  item: DayAgendaItem;
  status: "current" | "next" | "done" | null;
  onShowVoucher: (v: Voucher) => void;
  onShowDriver: () => void;
  onOpenDetail: () => void;
}) {
  const s = item.seg;
  const nav = useNavApp();
  const isGap = s.type === "gap";
  const iconD = segIconD(s);
  const cat = CAT_COLORS[segCat(s)];
  // Now / Next stand out; what is already over today recedes.
  const live = status === "current" || status === "next";
  const done = status === "done";
  const detail = agendaDetailLine(item);
  // A hotel's alert line is its cancellation terms — moot once the stay is
  // under way. Transport alerts (seat not chosen, not yet booked) stay.
  const alert = s.type === "hotel" ? null : s.alertText;
  // Directions to / a driver card for the place being left make no sense at
  // check-out; neither do the hotel's phone or vouchers then.
  const leaving = item.kind === "checkout";
  const navHref = s.address && !leaving ? directionsUrl(nav, { address: s.address }) : null;
  const phones = leaving ? [] : phoneNumbers(s.detailText, s.subtitle, s.userNote);
  const canShowDriver = !!s.address && !leaving && !isGap;
  return (
    <li
      className="flex gap-3 border-t px-4 py-3"
      style={{ borderColor: "var(--border)", background: live ? "color-mix(in srgb, var(--accent) 10%, var(--surface))" : undefined }}
    >
      <div className="w-12 shrink-0 pt-0.5 text-right" style={{ opacity: done ? 0.5 : 1 }}>
        <p className="font-mono-num whitespace-nowrap text-[15px] font-bold leading-tight" style={{ color: "var(--text)" }}>
          {item.time || (item.kind === "night" ? tr("Tonight", "今晚") : item.kind === "checkout" ? tr("Today", "今天") : tr("All day", "全天"))}
        </p>
        {live && (
          <p className="mt-1 inline-block whitespace-nowrap rounded-full px-1.5 py-px text-[11px] font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
            {status === "current" ? tr("Now", "进行中") : tr("Next", "接下来")}
          </p>
        )}
        {done && <p className="mt-1 whitespace-nowrap text-[11px] font-semibold" style={{ color: "var(--dim)" }}>{tr("Past", "已过")}</p>}
      </div>
      {/* The day as a timeline: one bar per item in its category hue. */}
      <span aria-hidden="true" className="w-[3px] shrink-0 self-stretch rounded-full" style={{ background: cat.fg, opacity: done ? 0.35 : 1 }} />
      <div className="min-w-0 flex-1" style={{ opacity: done ? 0.6 : 1 }}>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-bold" style={{ color: cat.fg, letterSpacing: "0.12em" }}>
          <span className="inline-flex items-center gap-1">
            <Icon d={iconD} size={13} />
            {agendaTypeLabel(item)}
          </span>
          {s.bookingRef && <CopyChip text={s.bookingRef} />}
        </p>
        <h3 className="font-display mt-1 break-words text-[17px] font-bold leading-snug" style={{ color: "var(--text)" }}>{s.title}</h3>
        {detail && <p className="font-mono-num mt-0.5 break-words text-[13px] leading-relaxed" style={{ color: "var(--text)" }}>{detail}</p>}
        {s.subtitle && item.kind === "start" && <p className="mt-0.5 break-words text-xs" style={{ color: "var(--dim)" }}>{s.subtitle}</p>}
        {item.kind === "night" && s.address && <p className="mt-0.5 break-words text-xs" style={{ color: "var(--dim)" }}>{s.address}</p>}
        {alert && (
          <p className="mt-1 flex items-start gap-1.5 text-[13px] font-medium" style={{ color: "var(--danger)" }}>
            <span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={13} /></span>
            <span className="min-w-0 break-words">{alert}</span>
          </p>
        )}
        {s.userNote && (
          <p className="mt-1.5 break-words rounded-lg px-2.5 py-1.5 text-[13px]" style={{ background: "var(--surface-alt)", color: "var(--text)" }}>
            {tr(`Note: ${s.userNote}`, `备注：${s.userNote}`)}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!leaving &&
            s.vouchers.map((v, i) => (
              <button
                key={v.id}
                type="button"
                aria-label={tr(`Show voucher: ${v.label || s.title}`, `出示凭证：${v.label || s.title}`)}
                onClick={() => onShowVoucher(v)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold"
                style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
              >
                <Icon d={PATHS.qr} size={15} /> {s.vouchers.length > 1 ? tr(`Voucher ${i + 1}`, `凭证 ${i + 1}`) : tr("Show voucher", "出示凭证")}
              </button>
            ))}
          {navHref && (
            <a
              href={navHref}
              target="_blank"
              rel="noopener"
              aria-label={tr(`Directions to ${s.title}`, `导航到 ${s.title}`)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium"
              style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
            >
              <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
            </a>
          )}
          {s.address && !leaving && <CopyAddressButton address={s.address} place={s.title} />}
          {canShowDriver && (
            <button
              type="button"
              aria-label={tr(`Show the driver: ${s.title}`, `给司机看：${s.title}`)}
              onClick={onShowDriver}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium"
              style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
            >
              <Icon d={PATHS.car} size={15} />{tr(" Show the driver", " 给司机看")}
            </button>
          )}
          <PhoneLinks phones={phones} compact />
          <button
            type="button"
            aria-label={tr(`View in the day-by-day list: ${s.title}`, `在逐日行程中查看：${s.title}`)}
            onClick={onOpenDetail}
            className="inline-flex h-8 items-center rounded-lg px-2 text-[13px] font-medium"
            style={{ color: "var(--dim)" }}
          >
            {tr("Details ↓", "详情 ↓")}
          </button>
        </div>
      </div>
    </li>
  );
}

// ---------- on-trip spending ----------
const EXPENSE_CATEGORIES: Array<{ id: "food" | "transport" | "ticket" | "shopping" | "lodging" | "other"; label: string }> = [
  { id: "food", get label() { return tr("Food", "餐饮"); } },
  { id: "transport", get label() { return tr("Transport", "交通"); } },
  { id: "ticket", get label() { return tr("Tickets", "门票"); } },
  { id: "shopping", get label() { return tr("Shopping", "购物"); } },
  { id: "lodging", get label() { return tr("Stay", "住宿"); } },
  { id: "other", get label() { return tr("Other", "其他"); } },
];
const EXPENSE_CURRENCIES = ["USD", "CAD", "EUR", "GBP", "JPY", "CNY", "HKD", "TWD", "KRW", "MXN", "SGD", "THB", "AUD", "CHF"];
type Expense = Trip["expenses"][number];

// "US$1,676.47" — an estimate shown beside per-currency figures names its currency.
function fmtUsd(usd: number): string {
  return `US$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function expenseTotals(list: ReadonlyArray<Expense>): MoneyTotals {
  const totals: MoneyTotals = new Map();
  for (const e of list) totals.set(e.currency, (totals.get(e.currency) ?? 0) + e.amount);
  return totals;
}
function addTotals(a: MoneyTotals, b: MoneyTotals): MoneyTotals {
  const out: MoneyTotals = new Map(a);
  for (const [k, v] of b) out.set(k, (out.get(k) ?? 0) + v);
  return out;
}

// "12.5", "12,50" (decimal comma), "1,234.56", "1.234,56" → a number with
// at most 2 decimals; null for anything else.
function parseAmount(raw: string): number | null {
  let t = raw.replace(/[\s  ]/g, "");
  if (!/^\d[\d.,]*$/.test(t)) return null;
  const lastComma = t.lastIndexOf(",");
  const lastDot = t.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) t = lastComma > lastDot ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  else if (lastComma >= 0) t = t.length - lastComma - 1 <= 2 && (t.match(/,/g) ?? []).length === 1 ? t.replace(",", ".") : t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

// The currency a trip's spending is most likely in: the one last used for
// this trip on this device, else the local currency where it is today.
function useExpenseCurrency(tripId: number, fallback: string): [string, (c: string) => void] {
  const key = `xingnang-expense-currency-${tripId}`;
  const [cur, setCur] = useState(() => {
    try {
      const v = window.localStorage.getItem(key);
      if (v && /^[A-Z]{3}$/.test(v)) return v;
    } catch {
      // Storage unavailable.
    }
    return fallback;
  });
  const remember = (c: string) => {
    setCur(c);
    try {
      window.localStorage.setItem(key, c);
    } catch {
      // Not remembered; still used now.
    }
  };
  return [cur, remember];
}

function ExpenseForm({ trip, date, defaultCurrency, allowDate = false, onClose }: { trip: Trip; date: string; defaultCurrency: string; allowDate?: boolean; onClose: () => void }) {
  const queryClient = useQueryClient();
  const amountId = useId();
  const labelId = useId();
  const dateId = useId();
  const currencyId = useId();
  const [currency, setCurrency] = useExpenseCurrency(trip.id, defaultCurrency);
  const [amountText, setAmountText] = useState("");
  const [label, setLabel] = useState("");
  const [category, setCategory] = useState<(typeof EXPENSE_CATEGORIES)[number]["id"]>("food");
  const [day, setDay] = useState(date);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const currencies = [...new Set([currency, defaultCurrency, ...EXPENSE_CURRENCIES])];
  const mut = useMutation({
    mutationFn: (amount: number) => api.addTripExpense({ tripId: trip.id, date: day, label: label.trim(), amount, currency, category }),
    onSuccess: (r) => {
      if (!r.ok) {
        setError(r.message);
        return;
      }
      setCurrency(currency);
      setAmountText("");
      setLabel("");
      setError(null);
      setSaved(r.message);
      return queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: () => setError(tr("Could not save. Please try again in a moment; what you entered has been kept.", "没能保存，请稍后重试，填写的内容已保留。")),
  });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setSaved(null);
    if (!amountText.trim()) {
      setError(tr("Please enter an amount.", "请填写金额。"));
      return;
    }
    const amount = parseAmount(amountText);
    if (amount == null || amount <= 0) {
      setError(tr("Please enter an amount greater than 0.", "金额格式不对，请填写大于 0 的数字。"));
      return;
    }
    if (amount > 1_000_000) {
      setError(tr("That amount is very large. Please check it.", "金额太大了，请检查一下。"));
      return;
    }
    if (label.trim().length > 40) {
      setError(tr("Notes can be up to 40 characters.", "备注最多 40 个字。"));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      setError(tr("Please choose a date.", "请选择日期。"));
      return;
    }
    setError(null);
    mut.mutate(amount);
  };
  const inputStyle = { borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" };
  return (
    <form noValidate onSubmit={submit} className="mt-2 space-y-2.5 rounded-lg p-3" style={{ background: "var(--surface-alt)" }} aria-label={tr("Add an expense", "记一笔花费")}>
      <div className="flex gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={amountId} className="text-xs font-medium" style={{ color: "var(--text)" }}>{tr("Amount", "金额")}</label>
          <input
            {...FIELDS.addTripExpense.amount}
            id={amountId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={amountText}
            onChange={(e) => { setAmountText(e.target.value); setError(null); }}
            placeholder="0.00"
            className="tnum mt-1 h-9 w-full rounded-lg border px-3 text-sm"
            style={inputStyle}
          />
        </div>
        <div className="w-24 shrink-0">
          <label htmlFor={currencyId} className="text-xs font-medium" style={{ color: "var(--text)" }}>{tr("Currency", "币种")}</label>
          <select id={currencyId} value={currency} onChange={(e) => setCurrency(e.target.value)} className="mt-1 h-9 w-full rounded-lg border px-2 text-sm" style={inputStyle}>
            {currencies.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor={labelId} className="text-xs font-medium" style={{ color: "var(--text)" }}>{tr("Note (optional)", "备注（可选）")}</label>
        <input
          {...FIELDS.addTripExpense.label}
          id={labelId}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={tr("e.g. lunch at the market", "如：午餐 the market")}
          className="mt-1 h-9 w-full rounded-lg border px-3 text-sm"
          style={inputStyle}
        />
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={tr("Expense category", "花费类别")}>
        {EXPENSE_CATEGORIES.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={category === c.id}
            onClick={() => setCategory(c.id)}
            className="h-8 rounded-full border px-3 text-[13px]"
            style={{ borderColor: category === c.id ? "var(--accent)" : "var(--border)", background: category === c.id ? "var(--accent)" : "var(--surface)", color: category === c.id ? "var(--accent-fg)" : "var(--text)" }}
          >
            {c.label}
          </button>
        ))}
      </div>
      {allowDate && (
        <div>
          <label htmlFor={dateId} className="text-xs font-medium" style={{ color: "var(--text)" }}>{tr("Date", "日期")}</label>
          <input {...FIELDS.addTripExpense.date} id={dateId} type="date" value={day} onChange={(e) => setDay(e.target.value)} className="tnum mt-1 h-9 w-full rounded-lg border px-3 text-sm" style={inputStyle} />
        </div>
      )}
      {error && <p className="text-xs" style={{ color: "var(--danger)" }} role="status">{error}</p>}
      {saved && <p className="text-xs" style={{ color: "var(--accent)" }} role="status">{saved}</p>}
      <div className="flex gap-2">
        <button type="submit" aria-label={tr("Save this expense", "保存这笔花费")} disabled={mut.isPending} className="h-8 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
          {mut.isPending ? tr("Saving…", "正在保存…") : tr("Save", "记下")}
        </button>
        <button type="button" aria-label={tr("Close", "收起记账")} onClick={onClose} className="h-8 rounded-lg border px-3 text-[13px]" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
          {tr("Close", "收起")}
        </button>
      </div>
    </form>
  );
}

// Where the trip is on `date`, as a time zone: tonight's hotel, else where
// the day's last leg arrives, else the trip's first destination.
function tripZoneOn(trip: Trip, date: string, homeZone: string): string | null {
  const stay = stayForNight(trip, date);
  const fromStay = stay ? segmentZones(stay).start : null;
  if (fromStay) return fromStay;
  const items = dayAgenda(trip, date);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const z = segmentZones(items[i]!.seg).end;
    if (z) return z;
  }
  for (const s of trip.segments) {
    const z = segmentZones(s).end;
    if (z && z !== homeZone) return z;
  }
  return null;
}

// Where the traveller is right now, as a time zone, read from the legs:
// where the latest leg that has started arrives (or leaves from, while it
// is still under way); before the first leg, where that leg leaves from.
// Hotels are not used — a check-in time says when the room is ready, not
// when the traveller arrives — nor are gaps and plans: an unbooked leg is a
// placeholder (e.g. "返程待补" at check-out time), not a departure that has
// happened. No timed legs → tripZoneOn for the day.
function tripZoneAt(trip: Trip, nowMs: number, date: string, homeZone: string): string | null {
  let latest: { at: number; zone: string } | null = null;
  let first: { at: number; zone: string } | null = null;
  for (const s of trip.segments) {
    if (s.type === "hotel" || s.type === "gap" || s.isPlan) continue;
    const z = segmentZones(s);
    const start = wallClockInstant(s.startAt, z.start);
    if (start == null) continue;
    if (z.start && (!first || start < first.at)) first = { at: start, zone: z.start };
    if (start > nowMs) continue;
    const end = s.endAt ? wallClockInstant(s.endAt, z.end) : null;
    const zone = end == null || end <= nowMs ? (z.end ?? z.start) : (z.start ?? z.end);
    if (zone && (!latest || start > latest.at)) latest = { at: start, zone };
  }
  return latest?.zone ?? first?.zone ?? tripZoneOn(trip, date, homeZone);
}

function TodayPanel({
  trip,
  today,
  weather,
  guide,
  onOpenItinerary,
  onOpenGuideDay,
}: {
  trip: Trip;
  today: string;
  weather: Weather | null;
  guide: Guide | undefined;
  onOpenItinerary: (date: string, segmentId?: number) => void;
  onOpenGuideDay: (dayId: number) => void;
}) {
  const queryClient = useQueryClient();
  const now = useClock();
  const nav = useNavApp();
  const [lightbox, setLightbox] = useState<{ voucher: Voucher; title: string } | null>(null);
  const [driverSeg, setDriverSeg] = useState<Segment | null>(null);
  const [showExpense, setShowExpense] = useState(false);
  const [wxMsg, setWxMsg] = useState<string | null>(null);
  const wxMut = useMutation({
    mutationFn: () => api.refreshWeather({ tripId: trip.id }),
    onSuccess: (r) => {
      setWxMsg(r.ok ? tr("Updated", "已更新") : r.message);
      return queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: () => setWxMsg(tr("The weather could not be updated. Please try again later.", "天气没能更新，请稍后再试。")),
  });
  const agenda = useMemo(() => {
    const items = dayAgenda(trip, today);
    // Mid-stay the night's hotel has no row of its own today; it closes the
    // list so its address and booking number are still one glance away.
    const stay = stayForNight(trip, today);
    if (stay && stay.startAt.slice(0, 10) < today) items.push({ key: `night-${stay.id}`, seg: stay, kind: "night", time: "", endTime: "" });
    return items;
  }, [trip, today]);
  const homeZone = zoneFromText(trip.origin) ?? homeZoneOf();
  const localZone = tripZoneAt(trip, now.ms, today, homeZone);
  const dayNo = daysBetween(trip.startDate, today) + 1;
  const dayTotal = daysBetween(trip.startDate, trip.endDate) + 1;
  const guideDay = guide?.days.find((d) => d.date === today);
  const guideStops = guideDay ? guideDay.stops.filter((s) => !s.isAlt && s.kind !== "hotel") : [];
  const wx = weatherForDay(weather, today);
  const wxText = wx
    ? [
        wx.city,
        (wx.day.summary ?? "").replace(/[。.]\s*$/, ""),
        wx.day.low != null || wx.day.high != null ? fmtTempRange(wx.day.low, wx.day.high, wx.unit) : "",
        wx.day.precipitationChance != null ? tr(`rain ${Math.round(wx.day.precipitationChance)}%`, `降水 ${Math.round(wx.day.precipitationChance)}%`) : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : (guideDay?.weatherNote ?? null);
  // Say how old a forecast is when it was not fetched today.
  const wxAsOf = wx && localYmdOf(wx.fetchedAt) !== today ? tr(`forecast of ${fmtMonthDay(localYmdOf(wx.fetchedAt))}`, `${fmtMonthDay(localYmdOf(wx.fetchedAt))}的预报`) : null;
  const cityLabel = guideDay?.cityLabel || wx?.city || "";
  // Local time where the trip is, and home time beside it; when
  // the phone is not on local time, say so — boarding times are local.
  const phoneZone = deviceZone();
  let clockLine: string | null = null;
  if (localZone) {
    // Compared as clock readings, so equivalent zone names (America/Montreal
    // vs America/Toronto) never raise a false warning.
    const local = clockIn(localZone, now.ms);
    const phone = phoneZone ? clockIn(phoneZone, now.ms) : local;
    const home = clockIn(homeZone, now.ms);
    if (phone !== local) clockLine = tr(`Local time ${local} (${zoneLabel(localZone)}) · your phone shows ${phone}; all trip times are local`, `当地时间 ${local}（${zoneLabel(localZone)}）· 手机显示 ${phone}，行程时间均为当地时间`);
    else if (home !== local) clockLine = tr(`${local} there · ${zoneLabel(homeZone)} ${home}`, `当地 ${local} · ${zoneLabel(homeZone)} ${home}`);
  }
  const segIdsToday = new Set(agenda.map((a) => a.seg.id));
  const notes = trip.notes.filter((n) => n.date === today || (n.segmentId != null && segIdsToday.has(n.segmentId)));
  const tomorrow = addDaysYmd(today, 1);
  const tomorrowAgenda = tomorrow <= trip.endDate ? dayAgenda(trip, tomorrow) : [];
  const tomorrowGuide = tomorrow <= trip.endDate ? guide?.days.find((d) => d.date === tomorrow) : undefined;
  const tomorrowText =
    tomorrowAgenda.length > 0
      ? tomorrowAgenda.map((a) => `${a.time ? `${a.time} ` : ""}${a.kind === "checkout" ? tr("Check-out · ", "退房 · ") : a.seg.type === "hotel" ? tr("Check-in · ", "入住 · ") : ""}${a.seg.title}`).join(tr("; ", "；"))
      : [tomorrowGuide?.cityLabel, tomorrowGuide?.theme].filter(Boolean).join(" · ");
  // Only days with a segment starting on them have an itinerary block.
  const tomorrowHasDay = tomorrowAgenda.some((a) => a.kind === "start");
  // Transport still unbooked in the next three days (today's own gaps are
  // already rows above): the thing most worth not forgetting mid-trip.
  const horizon = addDaysYmd(today, 3);
  const soonUnbooked = trip.segments
    .filter((s) => (s.type === "gap" || s.isPlan) && s.startAt.slice(0, 10) > today && s.startAt.slice(0, 10) <= horizon)
    .sort((a, b) => cmpStr(a.startAt, b.startAt));
  const todaysExpenses = (trip.expenses ?? []).filter((e) => e.date === today);

  // Now: an item whose window contains now. Next: the first item still
  // to start. Each time is read in its venue's zone (agendaWindow).
  const live = now.date === today;
  const windows = new Map(agenda.map((a) => [a.key, agendaWindow(a)] as const));
  const currentKey = live ? (agenda.find((a) => { const w = windows.get(a.key)!; return w.start != null && w.end != null && w.start <= now.ms && now.ms < w.end; })?.key ?? null) : null;
  const nextKey = live ? (agenda.find((a) => { const w = windows.get(a.key)!; return w.start != null && w.start > now.ms; })?.key ?? null) : null;
  // Past: a leg or show that has ended (no end time: 90 minutes after it
  // began), a check-out whose time has passed. Tonight's hotel — its
  // check-in row or a mid-stay night — and unbooked gaps never recede.
  const isDone = (a: DayAgendaItem): boolean => {
    if (!live || a.kind === "night" || a.seg.type === "gap" || (a.kind === "start" && a.seg.type === "hotel")) return false;
    const w = windows.get(a.key)!;
    if (a.kind === "checkout") return w.start != null && now.ms >= w.start;
    if (w.end != null) return now.ms >= w.end;
    return w.start != null && now.ms >= w.start + 90 * 60000;
  };

  let lastSlot = "";
  const sectionHead = (iconD: string, text: string, color = "var(--accent)") => (
    <p className="flex items-center gap-1 text-xs font-bold" style={{ color, letterSpacing: "0.12em" }}>
      <Icon d={iconD} size={13} /> {text}
    </p>
  );
  return (
    <section
      aria-label={tr(`Today's plan: ${fmtDayLabel(today) ?? today}`, `今天的行程：${fmtDayLabel(today) ?? today}`)}
      className="mt-3 overflow-hidden rounded-[var(--radius)] border"
      style={{ background: "var(--surface)", borderColor: "var(--border)", borderTop: "3px solid var(--accent)" }}
    >
      <div className="px-4 pb-3 pt-3.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="mag-kicker" style={{ color: "var(--gold-dark)" }}>{tr("Today", "今日 · Today")}</p>
          {dayNo >= 1 && dayNo <= dayTotal && (
            <p className="tnum text-xs font-semibold" style={{ color: "var(--dim)" }}>{tr(`Day ${dayNo} of ${dayTotal}`, `第 ${dayNo} 天 / 共 ${dayTotal} 天`)}</p>
          )}
        </div>
        <h2 className="font-display mt-1 text-[26px] font-bold leading-tight" style={{ color: "var(--text)" }}>
          {fmtDayLabel(today) ?? today}
          {cityLabel && <span className="ml-2 align-baseline text-[15px] font-semibold" style={{ color: "var(--accent)" }}>{cityLabel}</span>}
        </h2>
        {(wxText || weather) && (
          <p className="tnum mt-1 flex items-start gap-1.5 text-[13px] leading-relaxed" style={{ color: "var(--dim)" }}>
            <span className="mt-0.5 shrink-0"><Icon d={PATHS.cloud} size={14} /></span>
            <span className="min-w-0 flex-1">
              {wxText ? <>{wxText}{wxAsOf ? tr(` (${wxAsOf})`, `（${wxAsOf}）`) : ""}</> : tr("No forecast for today yet", "暂无今天的天气预报")}
              {weather && (
                <button
                  type="button"
                  aria-label={tr("Refresh today's weather", "刷新今天的天气")}
                  onClick={() => { setWxMsg(null); wxMut.mutate(); }}
                  disabled={wxMut.isPending}
                  className="ml-1.5 inline-flex items-center gap-0.5 underline disabled:opacity-60"
                  style={{ color: "var(--accent)" }}
                >
                  {wxMut.isPending ? tr("Updating…", "更新中…") : tr("Refresh", "刷新")}
                </button>
              )}
              {wxMsg && <span className="ml-1.5" role="status">{wxMsg}</span>}
            </span>
          </p>
        )}
        {clockLine && (
          <p className="tnum mt-0.5 flex items-start gap-1.5 text-[13px] leading-relaxed" style={{ color: "var(--dim)" }}>
            <span className="mt-0.5 shrink-0"><Icon d={PATHS.clock} size={14} /></span>
            <span className="min-w-0">{clockLine}</span>
          </p>
        )}
      </div>

      {agenda.length > 0 ? (
        <ol aria-label={tr("Today's items", "今天的行程段")}>
          {agenda.map((item) => (
            <TodayAgendaRow
              key={item.key}
              item={item}
              status={item.key === currentKey ? "current" : item.key === nextKey ? "next" : isDone(item) ? "done" : null}
              onShowVoucher={(v) => setLightbox({ voucher: v, title: item.seg.title })}
              onShowDriver={() => setDriverSeg(item.seg)}
              onOpenDetail={() => onOpenItinerary(item.seg.startAt.slice(0, 10), item.seg.id)}
            />
          ))}
        </ol>
      ) : (
        <p className="border-t px-4 py-3 text-sm" style={{ borderColor: "var(--border)", color: "var(--dim)" }}>{tr("Nothing planned today.", "今天没有安排行程段。")}</p>
      )}

      {soonUnbooked.length > 0 && (
        <div className="border-t px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--danger-soft)" }}>
          {sectionHead(PATHS.alert, tr("Not booked yet · next 3 days", "近期还没订 · 3 天内"), "var(--danger)")}
          <ul className="mt-1.5 space-y-1">
            {soonUnbooked.map((s) => (
              <li key={s.id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 break-words text-[13px] leading-relaxed" style={{ color: "var(--text)" }}>
                  <span className="tnum font-semibold">{fmtDayLabel(s.startAt.slice(0, 10)) ?? s.startAt.slice(0, 10)}</span>
                  {" · "}
                  {missingWhat(s.title)}
                  {" · "}
                  <span style={{ color: "var(--danger)" }}>{s.type === "gap" ? (s.gapKind === "stay" ? tr("Stay not booked", "住宿未订") : tr("Transport not booked", "交通未订")) : tr("Plan not booked", "规划未订")}</span>
                </span>
                <button
                  type="button"
                  aria-label={tr(`Fill in: ${s.title}`, `去补充：${s.title}`)}
                  onClick={() => onOpenItinerary(s.startAt.slice(0, 10), s.id)}
                  className="inline-flex h-8 shrink-0 items-center rounded-lg px-2 text-[13px] font-semibold"
                  style={{ color: "var(--danger)" }}
                >
                  {tr("Fill in ↓", "去补充 ↓")}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {notes.length > 0 && (
        <div className="border-t px-4 py-3" style={{ borderColor: "var(--border)" }}>
          {sectionHead(PATHS.note, tr("Today's notes", "今日备注"))}
          <ul className="mt-1.5 space-y-2">
            {notes.map((n) => (
              <li key={n.id} className="break-words text-[13px] leading-relaxed" style={{ color: "var(--text)" }}>
                {n.segmentTitle && <span style={{ color: "var(--dim)" }}>{tr(`${n.segmentTitle}: `, `${n.segmentTitle}：`)}</span>}
                {n.text}
                {n.attachments.some((a) => a.url) && (
                  <span className="mt-1.5 flex flex-wrap gap-2">
                    {n.attachments.map((a, ai) =>
                      a.url ? (
                        <a key={ai} href={a.url} target="_blank" rel="noopener" aria-label={tr(`Open the image of this note: ${a.label || n.text.slice(0, 20)}`, `打开备注原图：${a.label || n.text.slice(0, 20)}`)} className="block overflow-hidden rounded-lg border" style={{ borderColor: "var(--border)" }}>
                          {a.contentType === "application/pdf" ? (
                            <span className="flex h-14 w-14 items-center justify-center text-xs font-medium" style={{ color: "var(--accent)", background: "var(--surface-alt)" }}>PDF</span>
                          ) : (
                            <img src={a.url} alt={a.label || tr("Image of the note", "备注原图")} className="h-14 w-14 object-cover" />
                          )}
                        </a>
                      ) : null,
                    )}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {guideDay && guideStops.length > 0 && (
        <div className="border-t px-4 py-3" style={{ borderColor: "var(--border)" }}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            {sectionHead(PATHS.map, tr("Today's guide", "今日攻略"))}
            <span className="tnum text-xs" style={{ color: "var(--dim)" }}>{tr(`${guideStops.length} recommendation${plural(guideStops.length)}`, `${guideStops.length} 个推荐点`)}</span>
          </div>
          {guideDay.theme && <p className="mt-1 break-words text-[13px] leading-relaxed" style={{ color: "var(--dim)" }}>{guideDay.theme}</p>}
          <ul className="mt-1.5">
            {guideStops.map((st) => {
              const showSlot = st.slot !== lastSlot;
              lastSlot = st.slot;
              const url = stopDirectionsUrl(st, nav);
              const addr = stopAddress(st);
              return (
                <li key={st.id} className="flex min-h-[32px] items-center gap-2.5">
                  <span className="w-8 shrink-0 text-xs font-semibold" style={{ color: "var(--gold-dark)" }}>{showSlot ? (SLOT_LABELS[st.slot] ?? "") : ""}</span>
                  <span aria-hidden="true" className="-mr-1 shrink-0" style={{ color: CAT_COLORS[stopCat(st)].fg }}><Icon d={stopIconD(st)} size={14} /></span>
                  <span className="min-w-0 flex-1 break-words text-sm" style={{ color: "var(--text)" }}>
                    {stopName(st)}
                    {st.kind === "event" && (
                      <span className="ml-1.5 whitespace-nowrap rounded-full px-1.5 py-0.5 align-middle text-[11px] font-semibold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{tr("Local event", "当地活动")}</span>
                    )}
                    {st.isLocked && (
                      <span className="ml-1.5 whitespace-nowrap rounded-full px-1.5 py-0.5 align-middle text-[11px] font-semibold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Must-see", "必去")}</span>
                    )}
                  </span>
                  {url && (
                    <a href={url} target="_blank" rel="noopener" aria-label={tr(`Directions to ${st.name}`, `导航到 ${st.name}`)} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-[12.5px] font-medium" style={{ color: "var(--accent)" }}>
                      <Icon d={PATHS.pin} size={14} />{tr(" Directions", " 导航")}
                    </a>
                  )}
                  {addr && <CopyAddressButton compact address={addr} place={st.name} />}
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            aria-label={tr("See today in the travel guide", "在游玩攻略中查看今天")}
            onClick={() => onOpenGuideDay(guideDay.id)}
            className="mt-2 inline-flex h-8 items-center rounded-lg border px-3 text-[13px] font-medium"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            {tr("Today's guide in full (map · alternatives) ↓", "今日攻略详情（地图 · 备选）↓")}
          </button>
        </div>
      )}

      <div className="border-t px-4 py-3" style={{ borderColor: "var(--border)" }}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {sectionHead(PATHS.wallet, tr("Today's expenses", "今日花费"))}
          <span className="tnum text-sm font-semibold" style={{ color: todaysExpenses.length > 0 ? "var(--text)" : "var(--dim)" }}>
            {todaysExpenses.length > 0 ? tr(`${formatTotals(expenseTotals(todaysExpenses))} · ${todaysExpenses.length}`, `${formatTotals(expenseTotals(todaysExpenses))} · ${todaysExpenses.length} 笔`) : tr("None yet", "还没记")}
          </span>
        </div>
        {showExpense ? (
          <ExpenseForm trip={trip} date={today} defaultCurrency={currencyForZone(localZone)} onClose={() => setShowExpense(false)} />
        ) : (
          <button
            type="button"
            aria-label={tr("Add an expense for today", "记一笔今天的花费")}
            onClick={() => setShowExpense(true)}
            className="mt-2 inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[13px] font-medium"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            <Icon d={PATHS.plus} size={14} />{tr(" Add expense", " 记一笔")}
          </button>
        )}
      </div>

      {tomorrowText && (
        <div className="flex items-start gap-3 border-t px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--surface-alt)" }}>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold" style={{ color: "var(--dim)", letterSpacing: "0.12em" }}>{tr(`Tomorrow · ${fmtDayLabel(tomorrow) ?? tomorrow}`, `明天 · ${fmtDayLabel(tomorrow) ?? tomorrow}`)}</p>
            <p className="mt-0.5 break-words text-[13px] leading-relaxed" style={{ color: "var(--text)" }}>{tomorrowText}</p>
          </div>
          {(tomorrowHasDay || tomorrowGuide) && (
            <button
              type="button"
              aria-label={tomorrowHasDay ? tr("See tomorrow in the day-by-day list", "在逐日行程中查看明天") : tr("See tomorrow in the travel guide", "在游玩攻略中查看明天")}
              onClick={() => (tomorrowHasDay ? onOpenItinerary(tomorrow) : tomorrowGuide && onOpenGuideDay(tomorrowGuide.id))}
              className="inline-flex h-8 shrink-0 items-center rounded-lg px-2 text-[13px] font-medium"
              style={{ color: "var(--dim)" }}
            >
              {tr("View ↓", "查看 ↓")}
            </button>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-2 border-t px-4 py-3" style={{ borderColor: "var(--border)" }}>
        <CalendarExportButton trip={trip} />
        <NavAppPicker compact />
      </div>

      {lightbox && <VoucherLightbox voucher={lightbox.voucher} segTitle={lightbox.title} onClose={() => setLightbox(null)} />}
      {driverSeg?.address && (
        <DriverCard name={driverSeg.title} address={driverSeg.address} phone={phoneNumbers(driverSeg.detailText, driverSeg.subtitle, driverSeg.userNote)[0] ?? null} onClose={() => setDriverSeg(null)} />
      )}
    </section>
  );
}

// ---------- trip detail: phase-ordered sections, next leg, costs ----------
type DetailSectionKey = "booking" | "import" | "weather" | "itinerary" | "guide" | "checklist" | "notes" | "costs";
// Before departure: preparation first. Mid-trip: what the day needs first
// (the Today panel sits above all of these), preparation tools last.
// Afterwards: what it cost, then the record; weather is moot by then.
const SECTION_NAV_LABELS: Record<DetailSectionKey, string> = {
  get booking() { return tr("To book", "待订"); },
  get import() { return tr("import", "导入"); },
  get weather() { return tr("Weather", "天气"); },
  get itinerary() { return tr("Trip", "行程"); },
  get guide() { return tr("Guide", "攻略"); },
  get checklist() { return tr("Checklist", "清单"); },
  get notes() { return tr("Note", "备注"); },
  get costs() { return tr("Costs", "费用"); },
};
const DETAIL_SECTION_ORDER: Record<"upcoming" | "ongoing" | "past", DetailSectionKey[]> = {
  upcoming: ["booking", "import", "weather", "itinerary", "guide", "checklist", "notes", "costs"],
  ongoing: ["itinerary", "guide", "costs", "checklist", "notes", "booking", "weather", "import"],
  past: ["costs", "itinerary", "guide", "notes", "checklist", "booking", "import"],
};

// The next leg still to come — a flight, train, activity or an unbooked
// gap (hotels are stays, not legs) — by its start in its own time zone.
function nextLegOf(trip: Trip, nowMs: number = Date.now()): Segment | undefined {
  let best: { seg: Segment; at: number } | undefined;
  for (const s of trip.segments) {
    if (s.type === "hotel") continue;
    const at = wallClockInstant(s.startAt, segmentZones(s).start) ?? (/^\d{4}-\d{2}-\d{2}$/.test(s.startAt) ? new Date(`${s.startAt}T23:59`).getTime() : null);
    if (at == null || Number.isNaN(at) || at <= nowMs) continue;
    if (!best || at < best.at) best = { seg: s, at };
  }
  return best?.seg;
}

// One row of “Edit rates”: the user's own "1 USD = x CUR" (fx.ts).
function RateRow({ currency }: { currency: string }) {
  const id = useId();
  const current = rateFor(currency);
  const [text, setText] = useState(current ? String(Number(current.rate.toFixed(4))) : "");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!text.trim()) {
          setMsg({ ok: false, text: tr("Please enter a rate.", "请填写汇率。") });
          return;
        }
        const v = Number(text.trim().replace(",", "."));
        if (!Number.isFinite(v) || v <= 0 || v > 1_000_000) {
          setMsg({ ok: false, text: tr("The rate must be a number greater than 0.", "汇率需为大于 0 的数字。") });
          return;
        }
        setRateOverride(currency, v);
        setMsg({ ok: true, text: tr("Saved.", "已保存。") });
      }}
      className="flex flex-wrap items-center gap-2"
    >
      <label htmlFor={id} className="text-xs" style={{ color: "var(--text)" }}>1 USD =</label>
      <input id={id} type="text" inputMode="decimal" value={text} onChange={(e) => { setText(e.target.value); setMsg(null); }} className="tnum h-8 w-24 rounded-lg border px-2 text-sm" style={{ borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }} />
      <span className="text-xs" style={{ color: "var(--text)" }}>{currency}</span>
      <button type="submit" aria-label={tr(`Save the ${currency} rate`, `保存 ${currency} 汇率`)} className="h-8 rounded-lg px-3 text-[13px] font-semibold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Save", "保存")}</button>
      {current?.source === "manual" && (
        <button
          type="button"
          aria-label={tr(`Back to the live rate for ${currency}`, `${currency} 改回实时汇率`)}
          onClick={() => {
            setRateOverride(currency, null);
            const r = rateFor(currency);
            setText(r ? String(Number(r.rate.toFixed(4))) : "");
            setMsg({ ok: true, text: tr("Back to the live / reference rate.", "已改回实时 / 参考汇率。") });
          }}
          className="h-8 rounded-lg border px-3 text-[13px]"
          style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
        >
          {tr("Use the live rate", "改回实时汇率")}
        </button>
      )}
      {msg && <span className="w-full text-xs" style={{ color: msg.ok ? "var(--accent)" : "var(--danger)" }} role="status">{msg.text}</span>}
    </form>
  );
}

const expenseCategoryLabel = (id: string): string | undefined => EXPENSE_CATEGORIES.find((c) => c.id === id)?.label;

// Costs: booked costs (confirmed, bookings only, as before) + spending noted
// during the trip (trip expenses), each kept per currency, then the grand total
// and its US-dollar estimate with the rate used and a way to change it.
function CostsSection({ trip, priced, plannedPriced, today }: { trip: Trip; priced: Segment[]; plannedPriced: Segment[]; today: string }) {
  const queryClient = useQueryClient();
  const bookings = tripTotals(trip);
  const expenses = trip.expenses ?? [];
  const spent = expenseTotals(expenses);
  const grand = addTotals(bookings, spent);
  const needsFx = [...grand.keys()].some((c) => c !== "USD");
  useFxRates(needsFx);
  const conv = needsFx ? convertToUsd(grand) : null;
  const [showForm, setShowForm] = useState(false);
  const [editRates, setEditRates] = useState(false);
  const [confirmDel, setConfirmDel] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const delMut = useMutation({
    mutationFn: (id: number) => api.deleteTripExpense({ expenseId: id }),
    onSuccess: (r) => {
      setConfirmDel(null);
      setMsg(r.ok ? null : r.message);
      return queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: () => setMsg(tr("Could not delete it. Please try again in a moment.", "删除失败，请稍后重试。")),
  });
  const byDate = new Map<string, Expense[]>();
  for (const e of expenses) byDate.set(e.date, [...(byDate.get(e.date) ?? []), e]);
  const dates = [...byDate.keys()].sort();
  // New entries default to today during the trip, else its nearest day.
  const defaultDate = today < trip.startDate ? trip.startDate : today > trip.endDate ? trip.endDate : today;
  const homeZone = zoneFromText(trip.origin) ?? homeZoneOf();
  const underway = today >= trip.startDate && today <= trip.endDate;
  const defaultCurrency = currencyForZone(underway ? tripZoneAt(trip, Date.now(), today, homeZone) : tripZoneOn(trip, defaultDate, homeZone));
  const card = { borderColor: "var(--border)", background: "var(--surface)" };
  const sub = { color: "var(--dim)", letterSpacing: "0.12em" };
  return (
    <div className="mt-3 space-y-3">
      <div className="rounded-[var(--radius)] border px-4 py-1" style={card}>
        <p className="pt-3 text-xs font-semibold" style={sub}>{tr("Confirmed bookings", "已确认的预订")}</p>
        {priced.length === 0 && <p className="py-3 text-sm" style={{ color: "var(--dim)" }}>{tr("No booked costs yet.", "尚无已预订的费用。")}</p>}
        {priced.map((s) => {
          const price = splitPriceText(s.priceText ?? "");
          return (
            <div key={s.id} className="py-3" style={{ borderBottom: "1px solid var(--border)" }}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 flex-1 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>{s.title}</span>
                <span className="tnum shrink-0 whitespace-nowrap text-sm font-semibold" style={{ color: "var(--text)" }}>{price.main}</span>
              </div>
              {price.note && <p className="mt-0.5 break-words text-right text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{price.note}</p>}
            </div>
          );
        })}
        {priced.length > 0 && (
          <div className="flex items-baseline justify-between gap-3 py-3">
            <span className="shrink-0 text-sm font-semibold" style={{ color: "var(--text)" }}>{tr("Bookings subtotal", "预订小计")}</span>
            <span className="tnum min-w-0 break-words text-right text-sm font-semibold" style={{ color: "var(--text)" }}>{formatTotals(bookings)}</span>
          </div>
        )}
        {plannedPriced.length > 0 && (
          <div className="pb-3" style={{ borderTop: "1px solid var(--border)" }}>
            <p className="pt-3 text-xs font-semibold" style={sub}>{tr("Planned estimates · not in the total", "规划估算 · 未计入合计")}</p>
            {plannedPriced.map((s) => (
              <div key={s.id} className="flex items-baseline justify-between gap-3 pt-2">
                <span className="min-w-0 flex-1 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{s.title}</span>
                <span className="tnum shrink-0 whitespace-nowrap text-sm" style={{ color: "var(--dim)" }}>{splitPriceText(s.priceText ?? "").main}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="rounded-[var(--radius)] border px-4 py-3" style={card} aria-label={tr("Trip expenses", "旅途花费")}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-xs font-semibold" style={sub}>{tr("Trip expenses", "旅途花费 · 随手记")}</p>
          {expenses.length > 0 && <span className="tnum text-sm font-semibold" style={{ color: "var(--text)" }}>{formatTotals(spent)}</span>}
        </div>
        {expenses.length === 0 && <p className="mt-1.5 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{tr("Add meals, taxis, tickets and the like here or on the “Today” card while you travel.", "旅途中的餐饮、打车、门票等，可以在这里或「今天」卡片里随手记一笔。")}</p>}
        {dates.map((d) => (
          <div key={d} className="mt-2">
            <p className="tnum text-xs font-semibold" style={{ color: "var(--dim)" }}>{fmtDayLabel(d) ?? d}</p>
            {byDate.get(d)!.map((e) => {
              const name = e.label || expenseCategoryLabel(e.category) || tr("Expense", "花费");
              return (
                <div key={e.id} className="flex flex-wrap items-center gap-2 py-1.5" style={{ borderBottom: "1px solid var(--border)" }}>
                  <span className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{expenseCategoryLabel(e.category) ?? tr("Other", "其他")}</span>
                  <span className="min-w-0 flex-1 break-words text-sm" style={{ color: "var(--text)" }}>{name}</span>
                  <span className="tnum shrink-0 text-sm font-semibold" style={{ color: "var(--text)" }}>{formatTotals(new Map([[e.currency, e.amount]]))}</span>
                  {confirmDel === e.id ? (
                    <span className="flex w-full items-center justify-end gap-2" role="alertdialog" aria-label={tr("Confirm deleting the expense", "确认删除这笔花费")}>
                      <span className="text-xs" style={{ color: "var(--danger)" }}>{tr("Delete this expense?", "删除这笔花费？")}</span>
                      <button type="button" aria-label={tr(`Confirm deleting: ${name}`, `确认删除：${name}`)} onClick={() => delMut.mutate(e.id)} disabled={delMut.isPending} className="h-7 rounded-md px-2.5 text-[12.5px] font-semibold disabled:opacity-60" style={{ background: "var(--danger)", color: "var(--danger-fg)" }}>
                        {delMut.isPending ? tr("Deleting…", "正在删除…") : tr("Delete", "删除")}
                      </button>
                      <button type="button" aria-label={tr("Keep the expense", "取消删除花费")} onClick={() => setConfirmDel(null)} className="h-7 rounded-md border px-2.5 text-[12.5px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Cancel", "取消")}</button>
                    </span>
                  ) : (
                    <button type="button" aria-label={tr(`Delete this expense: ${name}`, `删除这笔花费：${name}`)} onClick={() => setConfirmDel(e.id)} className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md" style={{ color: "var(--dim)" }}>
                      <Icon d={PATHS.x} size={13} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        {showForm ? (
          <ExpenseForm trip={trip} date={defaultDate} defaultCurrency={defaultCurrency} allowDate onClose={() => setShowForm(false)} />
        ) : (
          <button type="button" aria-label={tr("Add a trip expense", "记一笔旅途花费")} onClick={() => setShowForm(true)} className="mt-2 inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[13px] font-medium" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
            <Icon d={PATHS.plus} size={14} />{tr(" Add expense", " 记一笔")}
          </button>
        )}
        {msg && <p className="mt-2 text-xs" style={{ color: "var(--danger)" }} role="status">{msg}</p>}
      </div>

      <div className="rounded-[var(--radius)] px-4 py-3" style={{ background: "var(--accent-soft)" }}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-sm font-semibold" style={{ color: "var(--text)" }}>{tr(`Total${spent.size > 0 ? " (bookings + expenses)" : ""}`, `合计${spent.size > 0 ? "（预订 + 随手记）" : ""}`)}</span>
          <span className="tnum min-w-0 break-words text-right text-sm font-semibold" style={{ color: "var(--text)" }}>{formatTotals(grand)}</span>
        </div>
        {conv && conv.usd > 0 && (
          <p className="tnum mt-1 text-right text-sm font-semibold" style={{ color: "var(--accent)" }}>
            {tr(`About ${fmtUsd(conv.usd)}${conv.missing.length > 0 ? ` (${conv.missing.join(", ")} not converted)` : ""}`, `约合 ${fmtUsd(conv.usd)}${conv.missing.length > 0 ? `（另有 ${conv.missing.join("、")} 未换算）` : ""}`)}
          </p>
        )}
        {conv && conv.rates.length > 0 && (
          <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {conv.rates.map((r) => describeRate(r.currency, r)).join(tr("; ", "；"))}
            {" · "}
            <button type="button" aria-expanded={editRates} onClick={() => setEditRates((v) => !v)} className="underline" style={{ color: "var(--accent)" }}>
              {editRates ? tr("Close", "收起") : tr("Edit rates", "修改汇率")}
            </button>
          </p>
        )}
        {editRates && conv && (
          <div className="mt-2 space-y-2">
            {conv.rates.map((r) => <RateRow key={r.currency} currency={r.currency} />)}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- trip detail (view only; adding info happens on the home page) ----------
// Where a reminder points inside a trip: a booking, the cancelled list, or
// the checklist. `seq` changes on every request so the same target can be
// opened twice.
type TripFocus = { seq: number; reminder: Reminder };

function TripDetail({
  trip,
  allTrips,
  weather,
  today,
  onBack,
  onImported,
  onRequestDelete,
  onOpenTrip,
  preview,
  reminders,
  focus,
  onFocusHandled,
  autoSaved,
}: {
  trip: Trip;
  allTrips: Trip[];
  weather: Weather | null;
  today: string;
  onBack: () => void;
  onImported: (tripId: number, created: boolean) => void;
  onRequestDelete: () => void;
  onOpenTrip: (tripId: number) => void;
  preview: ScanPreview | null;
  reminders: Reminder[];
  focus: TripFocus | null;
  onFocusHandled: () => void;
  /** The latest import, when a scan saved it without asking. */
  autoSaved: { id: number; text: string } | null;
}) {
  const queryClient = useQueryClient();
  const [tripScanMsg, setTripScanMsg] = useState<string | null>(null);
  const tripRefreshMut = useMutation({
    mutationFn: () => api.refreshFromEmail({ tripId: trip.id }),
    onSuccess: (r) => { setTripScanMsg(r.message); queryClient.invalidateQueries({ queryKey: ["dashboard"] }); },
    onError: () => setTripScanMsg(tr("The sync could not start. Please try again in a moment.", "同步启动失败，请稍后重试。")),
  });
  // “Syncing…” must not outlive the scan: once its preview is on the
  // page the message has said its piece.
  useEffect(() => {
    if (preview?.createdAt) setTripScanMsg(null);
  }, [preview?.createdAt]);
  const seenAutoSave = useRef(autoSaved?.id ?? null);
  useEffect(() => {
    if (autoSaved == null || autoSaved.id === seenAutoSave.current) return;
    seenAutoSave.current = autoSaved.id;
    setTripScanMsg(autoSaved.text);
  }, [autoSaved]);
  const status = tripStatus(trip, today);
  const countdown = daysBetween(today, trip.startDate);
  const firstFlight = trip.segments.find((s) => s.type === "flight");
  const gaps = trip.segments.filter((s) => s.type === "gap");
  const deadlines = trip.checklist
    .filter((c) => c.category === "deadline" && !c.isDone && c.dueDate && c.dueDate >= today)
    .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : 1));
  const nextDeadline = deadlines[0];
  const days = useMemo(() => groupByDay(trip.segments), [trip]);
  // confirmed costs lists booked segments only; plan estimates are listed apart
  // (规划估算) and never summed into the confirmed total.
  const priced = trip.segments.filter((s) => s.priceText && !(s as any).isPlan);
  const plannedPriced = trip.segments.filter((s) => s.priceText && (s as any).isPlan);
  const totals = tripTotals(trip);
  // Seat reminders only for flights still ahead (mid-trip, past legs are moot).
  const seatAlerts = trip.segments.filter((s) => s.alertText && /座位|\bseats?\b/i.test(s.alertText) && s.startAt.slice(0, 10) >= today);
  // Spending noted during the trip (trip expenses) is part of what it cost.
  const spentTotals = expenseTotals(trip.expenses ?? []);
  const grandTotals = addTotals(totals, spentTotals);
  const needsFx = [...grandTotals.keys()].some((c) => c !== "USD");
  useFxRates(needsFx);
  const grandUsd = needsFx ? convertToUsd(grandTotals) : null;
  const cover = tripCover(trip);
  const dayNo = daysBetween(trip.startDate, today) + 1;
  const tripDayCount = daysBetween(trip.startDate, trip.endDate) + 1;
  // Hero leg: before departure the first flight; mid-trip the next leg
  // still to come (read in its venue's time zone); afterwards none.
  const heroLeg = status.kind === "upcoming" ? firstFlight : status.kind === "ongoing" ? nextLegOf(trip) : undefined;
  const heroLines: string[] = [];
  if (seatAlerts.length > 0) heroLines.push(seatAlerts.length > 1 ? tr(`${seatAlerts.length} flight${plural(seatAlerts.length)} without a seat selected${trip.segments.find((s) => s.bookingRef)?.bookingRef ? ` (ref ${trip.segments.find((s) => s.bookingRef)?.bookingRef})` : ""}`, `有 ${seatAlerts.length} 个航班行程段的座位尚未选择${trip.segments.find((s) => s.bookingRef)?.bookingRef ? `（预订号 ${trip.segments.find((s) => s.bookingRef)?.bookingRef}）` : ""}`) : seatAlerts[0]!.alertText!);
  const { collapsed, toggle, expand } = useSectionState(trip.id);
  const itineraryDays = useItineraryDayState(trip.id, today);
  const guideDays = useGuideDayState(trip.id, today);
  // Today panel → full content: unfold the section and the day, then scroll
  // to the first target that exists once that render is on screen (a card,
  // its day, else the section itself) and ring it briefly.
  // Page contents jumps (flash: false) land on a whole section, where a ring
  // around a screen-tall block would only distract.
  const [jump, setJump] = useState<{ ids: string[]; seq: number; flash: boolean } | null>(null);
  useEffect(() => {
    if (!jump) return;
    let raf = 0;
    let tries = 0;
    let flashTimer = 0;
    const attempt = () => {
      const el = jump.ids.map((id) => document.getElementById(id)).find((e): e is HTMLElement => e != null);
      if (!el) {
        if (++tries < 20) raf = requestAnimationFrame(attempt);
        return;
      }
      const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      if (!jump.flash) return;
      el.classList.remove("jump-flash");
      void el.offsetWidth; // restart the ring when the same target is hit again
      el.classList.add("jump-flash");
      flashTimer = window.setTimeout(() => el.classList.remove("jump-flash"), 1800);
    };
    attempt();
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(flashTimer);
    };
  }, [jump]);
  const jumpTo = (ids: string[], flash = true) => setJump((prev) => ({ ids, seq: (prev?.seq ?? 0) + 1, flash }));
  const openItinerary = (date: string, segmentId?: number) => {
    expand("itinerary");
    itineraryDays.setAllDays([date], true);
    jumpTo([...(segmentId != null ? [`seg-${segmentId}`] : []), `itin-${trip.id}-${date}`, `itinerary-${trip.id}`]);
  };
  const openGuideDay = (dayId: number) => {
    expand("guide");
    guideDays.setAllDays([dayId], true);
    jumpTo([`guide-day-${dayId}`, `guide-${trip.id}`]);
  };
  // A reminder leads to what it is about: the booking (or the missing /
  // plan card), the cancelled list, or the checklist.
  const openReminder = (r: Reminder) => {
    if (r.kind === "cancelled") {
      expand("itinerary");
      jumpTo([...(r.segmentId != null ? [`seg-${r.segmentId}`] : []), `cancelled-${trip.id}`, `itinerary-${trip.id}`]);
    } else if (r.checklistId != null || r.kind === "deadline" || r.kind === "prepare" || r.kind === "weather") {
      expand("checklist");
      jumpTo([`checklist-${trip.id}`]);
    } else if (r.date) {
      openItinerary(r.date, r.segmentId ?? undefined);
    } else {
      expand("itinerary");
      jumpTo([`itinerary-${trip.id}`]);
    }
  };
  const focusSeq = focus?.seq ?? 0;
  useEffect(() => {
    if (!focus) return;
    openReminder(focus.reminder);
    // Used up: opening this trip again later must not jump to the same place.
    onFocusHandled();
    // Runs once per request (seq), not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusSeq]);
  const tripRefs = useMemo(() => allTrips.map((t) => ({ id: t.id, title: t.title, startDate: t.startDate, endDate: t.endDate })), [allTrips]);
  const heroOpen = !collapsed["hero"];
  const checklistDone = trip.checklist.filter((c) => c.isDone).length;
  // The guide header carries the same kind of at-a-glance summary as the
  // other sections (segments count, checklist progress, costs). GuideSection
  // below runs the identical query, so React Query dedupes it — this observer
  // only keeps the header summary present (and live while generating) even
  // when the section is folded.
  const guideHeaderQ = useQuery({
    queryKey: ["guide", trip.id],
    queryFn: () => api.getGuide({ tripId: trip.id }),
    refetchInterval: (q) => {
      const d = q.state.data;
      return d && (d.status === "generating" || d.swapStopId != null || d.adjustmentPreview?.status === "resolving") ? 4000 : false;
    },
  });
  const guideHeaderSummary = (() => {
    const g = guideHeaderQ.data;
    if (!g) return null;
    const stopCount = g.days.reduce((n, day) => n + day.stops.length, 0);
    if (g.days.length > 0) return tr(`${g.days.length} day${plural(g.days.length)} · ${stopCount} recommendation${plural(stopCount)}`, `${g.days.length} 天 · ${stopCount} 个推荐点`);
    if (g.status === "generating") return tr("Writing", "正在生成");
    if (g.status === "failed") return tr("Not finished", "生成未完成");
    return tr("Not created yet", "尚未生成");
  })();

  // Section order follows the trip's phase (DETAIL_SECTION_ORDER): before
  // departure preparation comes first; mid-trip the itinerary, guide and
  // costs (trip expenses) lead and the preparation tools move down; afterwards
  // what it cost, then the record.
  const sections: Record<DetailSectionKey, ReactNode> = {
    booking: (
      <CollapsibleSection hairline title={tr("To book", "待预订事项")} ariaLabel={tr("What to book and progress of the plan", "待预订事项与草案进度")} anchorId={`booking-${trip.id}`} open={!collapsed["booking"]} onToggle={() => toggle("booking")} extra={<span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{tr(`Booked ${(trip as any).bookingDone ?? 0}/${(trip as any).bookingTotal ?? 0}`, `已预订 ${(trip as any).bookingDone ?? 0}/${(trip as any).bookingTotal ?? 0}`)}</span>}>
              <BookingTodoSection trip={trip} />
              {(trip as any).status !== "booked" && <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{tr("The draft is in the day-by-day list below · dashed is planned, solid is booked · you can create the guide from the draft now; it lines up with the real times as you book.", "草案位于下方逐日行程 · 虚线为规划，实线为已预订 · 可先按草案生成攻略，预订完成后自动对齐实际时间。")}</p>}
            </CollapsibleSection>
    ),
    import: <ImportSection trips={allTrips} mode="trip" trip={trip} onImported={onImported} />,
    weather: weather && (
          <CollapsibleSection
            hairline
            title={tr("Weather and what to wear", "出发前天气与着装")}
            iconD={PATHS.cloud}
            ariaLabel={tr("Weather and packing reminders", "出发前天气与着装提醒")}
            anchorId={`weather-${trip.id}`}
            open={!collapsed["weather"]}
            onToggle={() => toggle("weather")}
            extra={<span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{weather.hasTripForecast ? tr("Covers the trip dates", "已覆盖行程日期") : tr("Forecast does not reach the trip dates yet", "预报尚未覆盖行程日期")}</span>}
          >
            <WeatherSection weather={weather} />
          </CollapsibleSection>
        ),
    itinerary: (
      <CollapsibleSection
              hairline
              title={tr("Day by day", "逐日行程")}
              iconD={PATHS.calendar}
              ariaLabel={tr("Trip timeline", "行程时间线")}
              anchorId={`itinerary-${trip.id}`}
              open={!collapsed["itinerary"]}
              onToggle={() => toggle("itinerary")}
              extra={<span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{tr(`${trip.segments.filter((s) => s.type !== "gap").length} item${plural(trip.segments.filter((s) => s.type !== "gap").length)}${gaps.length > 0 ? ` · ${gaps.length} missing` : ""}`, `${trip.segments.filter((s) => s.type !== "gap").length} 个行程段${gaps.length > 0 ? ` · ${gaps.length} 个待补充` : ""}`)}</span>}
            >
              <div className="mt-3 flex flex-wrap items-start justify-between gap-2">
                <CalendarExportButton trip={trip} />
                {days.length > 1 && (
                  <span className="flex items-center gap-2">
                  <button
                    type="button"
                    aria-label={tr("Expand all days of the trip", "展开全部行程日期")}
                    onClick={() => itineraryDays.setAllDays(days.map((d) => d.date), true)}
                    className="h-8 rounded-lg border px-3 text-[13px] font-medium"
                    style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                  >
                    {tr("Expand all", "展开全部")}
                  </button>
                  <button
                    type="button"
                    aria-label={tr("Collapse all days of the trip", "折叠全部行程日期")}
                    onClick={() => itineraryDays.setAllDays(days.map((d) => d.date), false)}
                    className="h-8 rounded-lg border px-3 text-[13px] font-medium"
                    style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                  >
                    {tr("Collapse all", "折叠全部")}
                  </button>
                  </span>
                )}
              </div>
              {days.map((day, dayIdx) => {
                const allDates = days.map((d) => d.date);
                const open = itineraryDays.isOpen(day.date, dayIdx, allDates);
                const regionId = `itinerary-day-${trip.id}-${day.date}`;
                const dayTitle = day.label.split("·")[0]?.trim() ?? day.label;
                const gapCount = day.items.filter((s) => s.type === "gap").length;
                const planCount = day.items.filter((s) => !!(s as any).isPlan).length;
                const countText = tr(gapCount > 0 ? `${gapCount} of ${day.items.length} missing` : `${day.items.length} item${plural(day.items.length)}${planCount > 0 ? ` · ${planCount} planned` : ""}`, `${day.items.length} 个行程段${gapCount > 0 ? ` · ${gapCount} 个待补充` : ""}${planCount > 0 ? ` · ${planCount} 个规划` : ""}`);
                const summaryText = day.items.map((s) => s.title).join(" · ");
                const isToday = day.date === today;
                return (
                  <div key={day.date} id={`itin-${trip.id}-${day.date}`} className="jump-target mt-4">
                    <h3 className="border-b text-sm font-semibold" style={{ color: "var(--text)", borderColor: "var(--border)" }}>
                      <button
                        type="button"
                        aria-expanded={open}
                        aria-controls={regionId}
                        aria-label={tr(`${open ? "Collapse" : "Expand"} day: ${dayTitle}${day.date === today ? " · today" : ""} · ${countText}`, `${open ? "折叠" : "展开"}行程：${dayTitle}${day.date === today ? " · 今天" : ""} · ${countText}`)}
                        onClick={() => itineraryDays.toggleDay(day.date, dayIdx, allDates)}
                        className="block min-h-[44px] w-full py-2 text-left"
                      >
                        <span className="flex items-baseline gap-x-2">
                          <span className="font-mono-num shrink-0 whitespace-nowrap text-xs font-semibold" style={{ color: "var(--gold-dark)", letterSpacing: "0.12em" }}>CH. {dayIdx + 1}</span>
                          <span className="shrink-0 whitespace-nowrap font-display text-lg font-bold">{dayTitle}</span>
                          {isToday ? (
                            <span className="shrink-0 self-center whitespace-nowrap rounded-full px-2 py-px text-[11px] font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{tr("Today", "今天")}</span>
                          ) : (
                            <span className="tnum shrink-0 whitespace-nowrap font-normal max-[359px]:hidden" style={{ color: "var(--dim)" }}>{day.date}</span>
                          )}
                          <span className="tnum ml-auto min-w-0 truncate whitespace-nowrap text-xs font-normal" style={{ color: gapCount > 0 ? "var(--danger)" : "var(--dim)" }}>{countText}</span>
                          <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center self-center transition-transform duration-200" style={{ color: "var(--dim)", transform: open ? "rotate(0deg)" : "rotate(-90deg)" }}>
                            <Icon d={PATHS.chevron} size={15} />
                          </span>
                        </span>
                        {summaryText && (
                          // Each title led by its category icon, so a folded
                          // day still shows flight / hotel / train at a glance.
                          <span
                            title={summaryText}
                            className={open ? "mt-0.5 block break-words text-[13px] font-normal leading-relaxed" : "mt-0.5 block truncate text-[13px] font-normal leading-snug"}
                            style={{ color: "var(--dim)" }}
                          >
                            {day.items.map((s, i) => (
                              <Fragment key={s.id}>
                                {i > 0 && " · "}
                                <span className="mr-0.5 inline-block align-[-2px]" style={{ color: CAT_COLORS[segCat(s)].fg }}><Icon d={segIconD(s)} size={13} /></span>
                                {s.title}
                              </Fragment>
                            ))}
                          </span>
                        )}
                      </button>
                    </h3>
                    {open && (
                      <div id={regionId} className="mt-2 space-y-3">
                        {day.items.map((seg) => (
                          <div key={seg.id} id={`seg-${seg.id}`} className="jump-target rounded-[var(--radius)]">
                            <SegmentCard seg={seg} tripId={trip.id} trips={tripRefs} onMoved={onOpenTrip} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              <CancelledBookings trip={trip} />
            </CollapsibleSection>
    ),
    guide: (
      <CollapsibleSection
              hairline
              title={tr("Travel guide", "游玩攻略")}
              iconD={PATHS.map}
              ariaLabel={tr("Travel guide", "游玩攻略")}
              anchorId={`guide-${trip.id}`}
              open={!collapsed["guide"]}
              onToggle={() => toggle("guide")}
              extra={guideHeaderSummary ? <span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{guideHeaderSummary}</span> : undefined}
            >
              <GuideSection trip={trip} guideDays={guideDays} />
            </CollapsibleSection>
    ),
    checklist: (
      <CollapsibleSection
              hairline
              title={tr("To do and reminders", "准备与提醒")}
              iconD={PATHS.listCheck}
              ariaLabel={tr("To-do list and reminders", "准备与提醒清单")}
              anchorId={`checklist-${trip.id}`}
              open={!collapsed["checklist"]}
              onToggle={() => toggle("checklist")}
              extra={<span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{tr(`${checklistDone} of ${trip.checklist.length} done`, `${checklistDone} / ${trip.checklist.length} 已完成`)}</span>}
            >
              <ChecklistSection trip={trip} today={today} />
            </CollapsibleSection>
    ),
    notes: trip.notes.length > 0 && (
          <CollapsibleSection
            hairline
            title={tr("Trip notes", "行程备注")}
            iconD={PATHS.note}
            ariaLabel={tr("Trip notes", "行程备注")}
            anchorId={`notes-${trip.id}`}
            open={!collapsed["notes"]}
            onToggle={() => toggle("notes")}
            extra={<span className="tnum shrink-0 text-sm" style={{ color: "var(--dim)" }}>{tr(`${trip.notes.length}`, `${trip.notes.length} 条`)}</span>}
          >
            <div className="mt-3 space-y-2">
              {trip.notes.map((n) => (
                <div key={n.id} className="rounded-[var(--radius)] border px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
                  <p className="text-xs font-medium" style={{ color: "var(--accent)" }}>
                    {n.segmentTitle ? tr(`Item: ${n.segmentTitle}`, `行程段：${n.segmentTitle}`) : n.date ? `${n.date}` : tr("This trip", "本行程")}
                  </p>
                  <p className="mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>{n.text}</p>
                  {n.attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {n.attachments.map((a, ai) => (
                        a.url ? (
                          <a key={ai} href={a.url} target="_blank" rel="noopener" aria-label={tr(`Open the image of this note: ${a.label || n.text.slice(0, 20)}`, `打开备注原图：${a.label || n.text.slice(0, 20)}`)} className="block overflow-hidden rounded-lg border" style={{ borderColor: "var(--border)" }}>
                            {a.contentType === "application/pdf" ? (
                              <span className="flex h-20 w-20 items-center justify-center text-xs font-medium" style={{ color: "var(--accent)", background: "var(--surface-alt)" }}>{tr("Attached PDF", "附件 PDF")}</span>
                            ) : (
                              <img src={a.url} alt={a.label || tr("Image of the note", "备注原图")} className="h-20 w-20 object-cover" />
                            )}
                          </a>
                        ) : null
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </CollapsibleSection>
        ),
    costs: (
        <CollapsibleSection
          hairline
          title={tr("Costs", "费用")}
          iconD={PATHS.wallet}
          ariaLabel={tr("Costs: confirmed bookings and trip expenses", "费用：已确认的预订与旅途花费")}
          anchorId={`costs-${trip.id}`}
          open={!collapsed["costs"]}
          onToggle={() => toggle("costs")}
          extra={<span className="tnum shrink-0 text-sm font-semibold" style={{ color: "var(--accent)" }}>{grandUsd && grandTotals.size > 1 && grandUsd.usd > 0 && grandUsd.missing.length === 0 ? tr(`about ${fmtUsd(grandUsd.usd)}`, `约 ${fmtUsd(grandUsd.usd)}`) : formatTotals(grandTotals)}</span>}
        >
          <CostsSection trip={trip} priced={priced} plannedPriced={plannedPriced} today={today} />
        </CollapsibleSection>
      ),
  };

  // Page contents: the sections actually on this page, in page order (the import
  // tool is left out — it is not something one reads).
  const navItems: SectionNavItem[] = [
    ...(status.kind === "ongoing" ? [{ key: "today", label: tr("Today", "今天"), targetId: `today-${trip.id}` }] : []),
    { key: "overview", label: tr("Overview", "概览"), targetId: `overview-${trip.id}` },
    ...DETAIL_SECTION_ORDER[status.kind]
      .filter((k) => k !== "import" && !!sections[k])
      .map((k) => ({ key: k, label: SECTION_NAV_LABELS[k], targetId: `${k}-${trip.id}` })),
  ];
  const onSectionJump = (key: string) => {
    if (key !== "today" && key !== "overview") expand(key);
    jumpTo([`${key}-${trip.id}`], false);
  };

  return (
    <>
      <DetailActionBar
        trip={trip}
        onBack={onBack}
        onSync={() => tripRefreshMut.mutate()}
        syncPending={tripRefreshMut.isPending}
        syncMsg={tripScanMsg}
        nav={<SectionNav items={navItems} onJump={onSectionJump} />}
      />

      {/* The scan preview still shows here ("Sync this trip" and the search for
          a missing item start here and are confirmed here); "Last import" and
          its undo stay on the home page, so an import into another trip is
          never undone from here by mistake. */}
      <ImportSafetyPanel preview={preview} lastImport={null} />

      <TripAlerts reminders={reminders} onOpen={openReminder} />

      {status.kind === "ongoing" && (
        <div id={`today-${trip.id}`} className="jump-target">
          <TodayPanel trip={trip} today={today} weather={weather} guide={guideHeaderQ.data} onOpenItinerary={openItinerary} onOpenGuideDay={openGuideDay} />
        </div>
      )}

      <header id={`overview-${trip.id}`} className={`jump-target ${status.kind === "ongoing" ? "pt-6" : "pt-2"}`}>
        <div className="mag-rule-double pt-2" aria-hidden="true" />
        <p className="mag-kicker tnum mt-2" style={{ color: "var(--gold-dark)" }}>
          {trip.startDate} – {trip.endDate} · {status.label}
        </p>
        <TripTitle trip={trip} />
        <p className="font-display mt-2 text-[17px] italic leading-relaxed" style={{ color: "var(--dim)" }}>{trip.summary}</p>
        <p className="mt-2 flex flex-wrap items-center gap-2">
          <span className="rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>{(trip as any).status === "planning" ? tr("Planning", "规划中") : (trip as any).status === "partial" ? tr("Partly booked", "预订中") : tr("Confirmed", "已确认")}</span>
          {((trip as any).bookingTotal ?? 0) > 0 && <span className="tnum text-xs" style={{ color: "var(--dim)" }}>{tr(`Booked ${(trip as any).bookingDone}/${(trip as any).bookingTotal}`, `已预订 ${(trip as any).bookingDone}/${(trip as any).bookingTotal}`)}</span>}
          {(trip as any).origin && <span className="text-xs" style={{ color: "var(--dim)" }}>{tr(`from ${(trip as any).origin}`, `${(trip as any).origin} 出发`)}</span>}
        </p>

        {status.kind !== "ongoing" && <TripPicture trip={trip} cover={cover} />}

        <div className="mt-4 rounded-[var(--radius)] px-5 py-4" style={{ background: "var(--hero-bg)", color: "var(--hero-fg)", borderTop: "3px solid var(--gold)" }}>
          <div className="flex items-start gap-3">
            {heroOpen ? (
              <div className="flex min-w-0 flex-1 flex-wrap items-end justify-between gap-3">
                <div>
                  <p className="text-sm opacity-80">{status.kind === "past" ? tr("This trip", "本行程") : status.kind === "ongoing" ? tr("On the trip now", "正在旅行中") : tr("Until departure", "距出发")}</p>
                  <p className="tnum font-display text-6xl font-bold leading-none">
                    {status.kind === "past" ? tr("Ended", "已结束") : status.kind === "ongoing" ? <>{tr(`Day ${dayNo}`, `第 ${dayNo}`)}<span className="ml-1 text-xl">{tr("days", "天")}</span></> : <>{countdown}<span className="ml-1 text-xl">{tr("days", "天")}</span></>}
                  </p>
                  {status.kind === "ongoing" && <p className="tnum mt-1.5 text-sm opacity-80">{tr(`of ${tripDayCount}`, `共 ${tripDayCount} 天`)}</p>}
                </div>
                {heroLeg && (
                  <div className="tnum text-right">
                    <p className="text-sm opacity-80">{status.kind === "ongoing" ? tr(`Next up · ${heroLeg.dateLabel}`, `下一程 · ${heroLeg.dateLabel}`) : heroLeg.dateLabel}</p>
                    <p className="text-lg font-semibold">{heroLeg.startLabel}</p>
                    <p className="text-sm opacity-90">{heroLeg.title}{heroLeg.subtitle ? ` · ${heroLeg.subtitle.split("·")[0]?.trim()}` : ""}</p>
                  </div>
                )}
              </div>
            ) : (
              <div className="min-w-0 flex-1">
                <p className="tnum font-display text-2xl leading-none">
                  {status.kind === "past" ? tr("Ended", "已结束") : status.kind === "ongoing" ? <>{tr(`Day ${dayNo} of ${tripDayCount}`, `第 ${dayNo} 天 / 共 ${tripDayCount} 天`)}</> : <>{tr(`${countdown} day${plural(countdown)} to go`, `距出发 ${countdown} 天`)}</>}
                </p>
                <p className="tnum mt-1.5 text-sm opacity-80">{trip.startDate} – {trip.endDate}{heroLeg ? ` · ${status.kind === "ongoing" ? tr("Next up ", "下一程 ") : ""}${heroLeg.title}` : ""}</p>
              </div>
            )}
            <button
              type="button"
              aria-expanded={heroOpen}
              aria-label={heroOpen ? tr("Collapse the overview", "折叠行程总览") : tr("Expand the overview", "展开行程总览")}
              onClick={() => toggle("hero")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
              style={{ borderColor: "color-mix(in srgb, currentColor 45%, transparent)" }}
            >
              <span aria-hidden="true" className="transition-transform duration-200" style={{ transform: heroOpen ? "rotate(0deg)" : "rotate(-90deg)" }}>
                <Icon d={PATHS.chevron} size={18} />
              </span>
            </button>
          </div>
          {heroOpen && (
          <div className="mt-4 space-y-1.5 border-t pt-3 text-sm" style={{ borderColor: "color-mix(in srgb, currentColor 28%, transparent)" }}>
            {heroLines.map((line) => (
              <p key={line} className="flex items-start gap-2"><span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={15} /></span>{line}</p>
            ))}
            {nextDeadline && <p className="flex items-start gap-2"><span className="mt-0.5 shrink-0"><Icon d={PATHS.clock} size={15} /></span>{tr(`Next deadline: ${nextDeadline.label} — ${nextDeadline.dueLabel}`, `最近截止：${nextDeadline.label} — ${nextDeadline.dueLabel}`)}</p>}
            {gaps.length > 0 && <p className="flex items-start gap-2"><span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={15} /></span>{tr(`${gaps.length} not booked yet: ${gaps.map((g) => missingWhat(g.title)).join(", ")}`, `${gaps.length} 段尚未预订：${gaps.map((g) => missingWhat(g.title)).join("、")}`)}</p>}
            {weather && status.kind === "upcoming" && (
              <p className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0"><Icon d={PATHS.cloud} size={15} /></span>
                {weather.phase === "in_window"
                  ? tr("Time to pack · see the forecast below", "天气提醒窗口已到 · 见下方预报")
                  : tr(`Weather reminder: ${weather.mainReminderLabel}`, `天气提醒：${weather.mainReminderLabel}`)}
              </p>
            )}
          </div>
          )}

          {/* The facts continue the overview card below a tear line, with one line of booking status at its foot. */}
          <div className="perf-tear" aria-hidden="true">
            <span className="perf-notch perf-notch-l" />
            <span className="perf-notch perf-notch-r" />
          </div>
          <div className="mag-facts mag-facts-hero grid grid-cols-2 sm:grid-cols-4">
            <div className="px-3.5 py-2.5">
              <p className="text-[11px] font-semibold" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)", letterSpacing: "0.18em" }}>{tr("Date", "日期")}</p>
              <p className="font-mono-num mt-1 text-[15px] font-bold leading-snug">{trip.startDate.slice(5).replace("-", ".")} — {trip.endDate.slice(5).replace("-", ".")}</p>
              <p className="mt-0.5 text-xs" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)" }}>{tr(`${daysBetween(trip.startDate, trip.endDate) + 1} day${plural(daysBetween(trip.startDate, trip.endDate) + 1)}`, `${daysBetween(trip.startDate, trip.endDate) + 1} 天`)}</p>
            </div>
            <div className="px-3.5 py-2.5">
              <p className="text-[11px] font-semibold" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)", letterSpacing: "0.18em" }}>{tr("Party", "同行")}</p>
              <p className="mt-1 text-[15px] font-bold leading-snug">
                {(() => { const n = guideHeaderQ.data?.prefs?.partySize ?? (trip as any).partySize; return typeof n === "number" && n > 0 ? tr(`${n} traveler${plural(n)}`, `${n} 人同行`) : "—"; })()}
              </p>
              <p className="mt-0.5 text-xs" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)" }}>{tr("Travelers", "出行人数")}</p>
            </div>
            <div className="px-3.5 py-2.5">
              <p className="text-[11px] font-semibold" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)", letterSpacing: "0.18em" }}>{tr("Items", "行程段")}</p>
              <p className="mt-1 text-[15px] font-bold leading-snug">{tr("Booked ", "已订 ")}<span className="font-mono-num">{trip.segments.filter((s) => s.type !== "gap" && !(s as any).isPlan).length} / {trip.segments.length}</span></p>
              <p className="mt-0.5 text-xs" style={{ color: gaps.length > 0 ? "var(--hero-warn)" : "color-mix(in srgb, currentColor 62%, transparent)" }}>{gaps.length > 0 ? tr(`${gaps.length} missing`, `${gaps.length} 段待补充`) : tr("nothing missing", "无缺口段")}</p>
            </div>
            <div className="px-3.5 py-2.5">
              <p className="text-[11px] font-semibold" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)", letterSpacing: "0.18em" }}>{tr("Total spent", "总花费")}</p>
              <p className="font-mono-num mt-1 text-[15px] font-bold leading-snug">{formatTotals(grandTotals)}</p>
              <p className="mt-0.5 text-xs" style={{ color: "color-mix(in srgb, currentColor 62%, transparent)" }}>
                {spentTotals.size > 0 ? tr("bookings + expenses", "预订 + 随手记") : tr("Confirmed costs", "已确认费用")}
                {grandUsd && grandUsd.usd > 0 && grandUsd.missing.length === 0 ? tr(` · about ${fmtUsd(grandUsd.usd)}`, ` · 约 ${fmtUsd(grandUsd.usd)}`) : ""}
              </p>
            </div>
          </div>
          {(() => {
            const totalSegs = trip.segments.length;
            const bookedSegs = trip.segments.filter((s) => s.type !== "gap" && !(s as any).isPlan).length;
            const planSegs = trip.segments.filter((s) => (s as any).isPlan).length;
            if (totalSegs > 0 && bookedSegs === totalSegs) {
              return (
                <p className="mt-2 flex items-center gap-2 border-t pt-3 text-sm font-semibold" style={{ borderColor: "color-mix(in srgb, currentColor 18%, transparent)", color: "var(--hero-ok)" }}>
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full" style={{ background: "var(--hero-ok)", color: "var(--hero-bg)" }}><Icon d={PATHS.check} size={12} /></span>
                  {tr("everything is booked", "全部已订齐")}
                  <span className="font-mono-num font-normal" style={{ color: "color-mix(in srgb, currentColor 65%, transparent)" }}>{tr(`${bookedSegs} of ${totalSegs}`, `${bookedSegs} / ${totalSegs} 段`)}</span>
                </p>
              );
            }
            const parts: string[] = [];
            if (planSegs > 0) parts.push(tr(`${planSegs} to book`, `${planSegs} 段待预订`));
            if (gaps.length > 0) parts.push(tr(`${gaps.length} missing`, `${gaps.length} 段待补充`));
            return (
              <p className="mt-2 flex items-center gap-2 border-t pt-3 text-sm font-semibold" style={{ borderColor: "color-mix(in srgb, currentColor 18%, transparent)", color: gaps.length > 0 ? "var(--hero-warn)" : "color-mix(in srgb, currentColor 78%, transparent)" }}>
                <span className="shrink-0"><Icon d={PATHS.clock} size={15} /></span>
                {tr(`Booked ${bookedSegs} of ${totalSegs}${parts.length > 0 ? ` · ${parts.join(" · ")}` : ""}`, `已订 ${bookedSegs} / ${totalSegs} 段${parts.length > 0 ? ` · ${parts.join(" · ")}` : ""}`)}
              </p>
            );
          })()}
        </div>
      </header>

      {DETAIL_SECTION_ORDER[status.kind].map((key) => (
        <Fragment key={key}>{sections[key]}</Fragment>
      ))}

      <div className="mt-8 border-t pt-4" style={{ borderColor: "color-mix(in srgb, var(--text) 13%, transparent)" }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm" style={{ color: "var(--dim)" }}>{tr("Deletes this trip and everything in it. This cannot be undone.", "删除本行程及其全部内容，删除后无法恢复。")}</p>
          <button
            type="button"
            aria-label={tr(`Delete trip: ${trip.title}`, `删除行程：${trip.title}`)}
            onClick={onRequestDelete}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium"
            style={{ borderColor: "var(--border)", color: "var(--dim)", background: "var(--surface)" }}
          >
            <Icon d={PATHS.trash} size={15} />{tr(" Delete trip", " 删除行程")}
          </button>
        </div>
      </div>

      <div className="mt-8 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 pt-3 text-[11px]" style={{ borderTop: "1px solid color-mix(in srgb, var(--text) 13%, transparent)", color: "var(--dim)", letterSpacing: "0.1em" }}>
        <span>{tr(`Trip Organizer — ${trip.title}`, `行囊 · 旅行手记 — ${trip.title}`)}</span>
        <span className="tnum">{trip.startDate} – {trip.endDate}</span>
      </div>
    </>
  );
}

// ---------- travel guide (questionnaire → generated guide) ----------
type Guide = ApiResponse<typeof api, "getGuide">;
type GuidePrefs = NonNullable<Guide["prefs"]>;
type GuideDay = Guide["days"][number];
type GuideStop = GuideDay["stops"][number];

const SLOT_LABELS: Record<string, string> = { get morning() { return tr("Morning", "上午"); }, get lunch() { return tr("Lunch", "午餐"); }, get afternoon() { return tr("Afternoon", "下午"); }, get dinner() { return tr("Dinner", "晚餐"); }, get evening() { return tr("Evening", "晚上"); } };
const TRANSPORT_LABELS: Record<string, string> = { get car() { return tr("Rental car", "租车自驾"); }, get transit() { return tr("Transit + walk", "公共交通+步行"); }, get taxi() { return tr("Mostly taxis", "打车为主"); } };
const PACE_LABELS: Record<string, string> = { get relaxed() { return tr("Relaxed", "悠闲"); }, get moderate() { return tr("Moderate", "适中"); }, get packed() { return tr("Packed", "紧凑"); } };
const BUDGET_LABELS: Record<string, string> = { get low() { return tr("Budget", "经济"); }, get mid() { return tr("Mid-range", "中档"); }, get high() { return tr("High-end", "高档"); } };
const INTEREST_OPTIONS: Array<{ id: string; label: string }> = [
  { id: "history", get label() { return tr("History", "老城历史"); } },
  { id: "museum", get label() { return tr("Museums", "博物馆"); } },
  { id: "food", get label() { return tr("Food", "美食"); } },
  { id: "nature", get label() { return tr("Nature", "自然风光"); } },
  { id: "shopping", get label() { return tr("Shopping", "购物"); } },
  { id: "nightlife", get label() { return tr("Nightlife", "夜生活"); } },
];
const interestLabel = (id: string): string | undefined => INTEREST_OPTIONS.find((o) => o.id === id)?.label;

function chipStyle(active: boolean): React.CSSProperties {
  return active
    ? { background: "var(--btn-bg)", color: "var(--btn-fg)", borderColor: "var(--btn-bg)" }
    : { background: "var(--surface)", color: "var(--text)", borderColor: "var(--border)" };
}

function GuidePrefsForm({ trip, initial, onSaved, onCancel }: { trip: Trip; initial: GuidePrefs | null; onSaved: () => void; onCancel?: () => void }) {
  const queryClient = useQueryClient();
  // Prefill only what the bookings themselves state (“2 adults” on hotels /
  // summary); everything else — transport above all — is the user's call.
  const prefillParty = useMemo(() => {
    const text = `${trip.summary} ${trip.segments.map((s) => s.detailText).join(" ")}`;
    const m = text.match(/(\d+)\s*(?:位成人|adults?\b)/i);
    return m ? Number(m[1]) : 2;
  }, [trip]);
  // Text-backed while editing (same coercion bug as the creation form:
  // typing over the existing value appended digits instead of replacing).
  const [partyText, setPartyText] = useState(String(initial?.partySize ?? prefillParty));
  const partySize = Number.parseInt(partyText, 10) || 0;
  // Requirements typed when the trip was created were saved as the trip's
  // earliest trip-level note; carry them into “Special requests” until prefs exist.
  const creationNote = useMemo(() => {
    if (initial) return "";
    const tripLevel = (trip.notes ?? []).filter((n) => n.segmentId == null);
    return tripLevel.length > 0 ? tripLevel.reduce((a, b) => (a.id < b.id ? a : b)).text : "";
  }, [initial, trip]);
  const [hasKids, setHasKids] = useState(initial?.hasKids ?? false);
  const [hasElders, setHasElders] = useState(initial?.hasElders ?? false);
  const [transport, setTransport] = useState<string | null>(initial?.transport ?? null);
  const [pace, setPace] = useState(initial?.pace ?? "moderate");
  const [interests, setInterests] = useState<string[]>(initial?.interests ?? []);
  const [localFood, setLocalFood] = useState(initial?.localFood ?? true);
  const [dietNotes, setDietNotes] = useState(initial?.dietNotes ?? "");
  const [budgetTier, setBudgetTier] = useState(initial?.budgetTier ?? "mid");
  const [mustVisit, setMustVisit] = useState(initial?.mustVisit ?? "");
  const [avoidText, setAvoidText] = useState(initial?.avoidText ?? "");
  const [specialRequests, setSpecialRequests] = useState(initial?.specialRequests ?? creationNote);
  const [error, setError] = useState<string | null>(null);
  const saveMut = useMutation({
    mutationFn: () =>
      api.saveGuidePrefs({
        tripId: trip.id,
        prefs: {
          partySize,
          hasKids,
          hasElders,
          transport: transport as "car" | "transit" | "taxi",
          pace: pace as "relaxed" | "moderate" | "packed",
          interests,
          localFood,
          dietNotes,
          budgetTier: budgetTier as "low" | "mid" | "high",
          mustVisit,
          avoidText,
          specialRequests,
        },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["guide", trip.id] });
      onSaved();
    },
    onError: () => setError(tr("Could not save. Please try again.", "保存失败，请重试。")),
  });
  const toggleInterest = (id: string) => setInterests((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]));
  const canSave = transport != null && partySize >= 1 && partySize <= 30 && !saveMut.isPending;
  const fieldLabel = "text-sm font-semibold";
  const inputCls = "mt-1.5 w-full rounded-[var(--radius)] border px-3 py-2.5 text-sm outline-none";
  const inputStyle: React.CSSProperties = { borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" };

  return (
    <div className="mt-3 rounded-[var(--radius)] border px-4 py-4" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <div>
        <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Travelers", "出行人数")}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <input
            {...FIELDS.saveGuidePrefs.prefs.partySize}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            aria-label={tr("Travelers", "出行人数")}
            value={partyText}
            onChange={(e) => setPartyText(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
            onBlur={() => setPartyText(partySize > 0 ? String(Math.min(30, partySize)) : "")}
            onFocus={(e) => e.target.select()}
            className="tnum w-20 rounded-[var(--radius)] border px-3 py-2.5 text-sm outline-none"
            style={inputStyle}
          />
          <span className="text-sm" style={{ color: "var(--dim)" }}>{tr("People", "人")}</span>
          <button type="button" aria-pressed={hasKids} aria-label={tr("Traveling with children", "有儿童同行")} onClick={() => setHasKids(!hasKids)} className="h-7 rounded-full border px-3 text-[12.5px] font-medium" style={chipStyle(hasKids)}>{tr("Children", "有儿童")}</button>
          <button type="button" aria-pressed={hasElders} aria-label={tr("Traveling with seniors", "有长辈同行")} onClick={() => setHasElders(!hasElders)} className="h-7 rounded-full border px-3 text-[12.5px] font-medium" style={chipStyle(hasElders)}>{tr("Seniors", "有长辈")}</button>
        </div>
      </div>

      <div className="mt-4">
        <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Getting around ", "交通方式 ")}<span style={{ color: "var(--danger)" }}>{tr("· required", "· 必选")}</span></p>
        <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label={tr("Means of transport", "交通方式")}>
          {(["car", "transit", "taxi"] as const).map((t) => (
            <button key={t} type="button" role="radio" aria-checked={transport === t} onClick={() => setTransport(t)} className="h-7 rounded-lg border px-2 text-[12.5px] font-medium" style={chipStyle(transport === t)}>
              {TRANSPORT_LABELS[t]}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4">
        <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Pace", "游玩节奏")}</p>
        <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label={tr("Pace", "游玩节奏")}>
          {(["relaxed", "moderate", "packed"] as const).map((p) => (
            <button key={p} type="button" role="radio" aria-checked={pace === p} onClick={() => setPace(p)} className="h-7 rounded-lg border px-2 text-[12.5px] font-medium" style={chipStyle(pace === p)}>
              {PACE_LABELS[p]}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4">
        <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Interests (choose any)", "兴趣（多选）")}</p>
        <div className="mt-1.5 flex flex-wrap gap-2">
          {INTEREST_OPTIONS.map((o) => (
            <button key={o.id} type="button" aria-pressed={interests.includes(o.id)} aria-label={tr(`Interest: ${o.label}`, `兴趣：${o.label}`)} onClick={() => toggleInterest(o.id)} className="h-7 rounded-full border px-3 text-[12.5px] font-medium" style={chipStyle(interests.includes(o.id))}>
              {o.label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Local food", "当地特色餐饮")}</p>
          <div className="mt-1.5 grid grid-cols-2 gap-2" role="radiogroup" aria-label={tr("Local food or not", "是否当地特色餐饮")}>
            {([true, false] as const).map((v) => (
              <button key={String(v)} type="button" role="radio" aria-checked={localFood === v} onClick={() => setLocalFood(v)} className="h-7 rounded-lg border px-2 text-[12.5px] font-medium" style={chipStyle(localFood === v)}>
                {v ? tr("Yes, please", "希望安排") : tr("No preference", "无特别要求")}
              </button>
            ))}
          </div>
        </div>
        <div>
          <p className={fieldLabel} style={{ color: "var(--text)" }}>{tr("Restaurant budget (per person)", "餐厅预算（人均）")}</p>
          <div className="mt-1.5 grid grid-cols-3 gap-2" role="radiogroup" aria-label={tr("Restaurant budget level", "餐厅预算档位")}>
            {(["low", "mid", "high"] as const).map((b) => (
              <button key={b} type="button" role="radio" aria-checked={budgetTier === b} onClick={() => setBudgetTier(b)} className="h-7 rounded-lg border px-2 text-[12.5px] font-medium" style={chipStyle(budgetTier === b)}>
                {BUDGET_LABELS[b]}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-4">
        <label className={fieldLabel} style={{ color: "var(--text)" }} htmlFor={`diet-${trip.id}`}>{tr("Dietary restrictions / allergies (optional)", "忌口 / 过敏（选填）")}</label>
        <input id={`diet-${trip.id}`} value={dietNotes} onChange={(e) => setDietNotes(e.target.value)} placeholder={tr("e.g. no beef, allergic to seafood", "如：不吃牛肉、海鲜过敏")} className={inputCls} style={inputStyle} />
      </div>
      <div className="mt-3">
        <label className={fieldLabel} style={{ color: "var(--text)" }} htmlFor={`must-${trip.id}`}>{tr("Must-see places (optional)", "必去地点（选填）")}</label>
        <input id={`must-${trip.id}`} value={mustVisit} onChange={(e) => setMustVisit(e.target.value)} placeholder={tr("e.g. Central Park", "如：蒙莫朗西瀑布")} className={inputCls} style={inputStyle} />
      </div>
      <div className="mt-3">
        <label className={fieldLabel} style={{ color: "var(--text)" }} htmlFor={`avoid-${trip.id}`}>{tr("Places to avoid (optional)", "不希望前往（选填）")}</label>
        <input id={`avoid-${trip.id}`} value={avoidText} onChange={(e) => setAvoidText(e.target.value)} placeholder={tr("e.g. aquariums", "如：水族馆")} className={inputCls} style={inputStyle} />
      </div>
      <div className="mt-3">
        <label className={fieldLabel} style={{ color: "var(--text)" }} htmlFor={`special-${trip.id}`}>{tr("Special requests (optional)", "特殊需求（选填）")}</label>
        <textarea
          id={`special-${trip.id}`}
          value={specialRequests}
          onChange={(e) => setSpecialRequests(e.target.value)}
          placeholder={tr("e.g. a hot spring, no long lines, a live show…", "如：想找一家温泉、不想排队、想看一场演出…")}
          rows={3}
          className={`${inputCls} resize-y leading-relaxed`}
          style={inputStyle}
        />
      </div>

      {transport == null && <p className="mt-3 text-xs" style={{ color: "var(--danger)" }}>{tr("Please choose how you get around; it shapes routes, travel times and parking / transfer hints.", "请选择交通方式 — 将影响路线、耗时与停车/换乘提示。")}</p>}
      {error && <p className="mt-3 text-xs" style={{ color: "var(--danger)" }}>{error}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" disabled={!canSave} onClick={() => saveMut.mutate()} className="h-8 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}>
          {saveMut.isPending ? tr("Saving…", "保存中…") : tr("Save answers", "保存问卷")}
        </button>
        {onCancel && (
          <button type="button" onClick={onCancel} className="h-8 rounded-lg border px-3.5 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
            {tr("Cancel", "取消")}
          </button>
        )}
      </div>
    </div>
  );
}

// Directions to a guide stop in the user's map app (nav.ts): by name and
// address (Google finds the venue), coordinates for Apple / Amap.
function stopDirectionsUrl(stop: GuideStop, app: NavApp): string | null {
  return directionsUrl(app, { name: stop.name, address: stop.address, locality: stop.locality, lat: stop.lat, lng: stop.lng });
}

function fmtMonthDay(ymd: string): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  return monthDay(Number(m[2]), Number(m[3]));
}

function AiBadge() {
  return (
    <span className="absolute bottom-2 left-2 rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: "rgb(0 0 0 / 0.62)", color: "#fff" }}>
      {tr("Illustration", "示意图")}
    </span>
  );
}

function GuideStopCard({ stop, swapStopId, onSwap, pinIndex }: { stop: GuideStop; swapStopId: number | null; onSwap: (stopId: number) => void; pinIndex?: number }) {
  const [imageOpen, setImageOpen] = useState(false);
  const [showDriver, setShowDriver] = useState(false);
  const swapping = swapStopId === stop.id;
  const swapBusy = swapStopId != null || stop.isLocked;
  const nav = useNavApp();
  const dirUrl = stopDirectionsUrl(stop, nav);
  const driverAddress = stopAddress(stop);
  const copyButton = driverAddress ? <CopyAddressButton address={driverAddress} place={stop.name} strong /> : null;
  const driverButton = driverAddress ? (
    <button
      type="button"
      aria-label={tr(`Show the driver: ${stop.name}`, `给司机看：${stop.name}`)}
      onClick={() => setShowDriver(true)}
      className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold"
      style={{ borderColor: "var(--border)", color: "var(--text)" }}
    >
      <Icon d={PATHS.car} size={15} />{tr(" Show the driver", " 给司机看")}
    </button>
  ) : null;
  const driverCard = showDriver && driverAddress ? <DriverCard name={stop.name} address={driverAddress} phone={null} onClose={() => setShowDriver(false)} /> : null;
  const meta: string[] = [];
  if (stop.rating != null) meta.push(`★ ${stop.rating.toFixed(1)}${stop.ratingCount != null ? tr(` (${stop.ratingCount})`, `（${stop.ratingCount}）`) : ""}`);
  if (stop.priceText) meta.push(stop.priceText);
  if (stop.stayLabel) meta.push(tr(`Allow ${stop.stayLabel}`, `停留 ${stop.stayLabel}`));
  const foodMeta: string[] = [];
  if (stop.kind === "restaurant" && stop.signature) foodMeta.push(tr(`Known for: ${stop.signature}`, `招牌：${stop.signature}`));
  if (stop.kind === "restaurant" && stop.needsReservation != null) foodMeta.push(stop.needsReservation ? tr("Reservation recommended", "建议订位") : tr("Usually no reservation needed", "一般无需订位"));
  const pinChip = pinIndex != null ? (
    <span className="tnum inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>{pinIndex + 1}</span>
  ) : null;
  // Kind hue (sight / meal / event / stay) on the card's stripe and chips;
  // the number chip stays accent to match the map pins.
  const cat = CAT_COLORS[stopCat(stop)];

  if (stop.kind === "hotel") {
    return (
      <div className="cat-stripe rounded-[var(--radius)] border px-4 py-3" style={{ ...catVar(cat.fg), borderColor: "var(--border)", background: "var(--surface)" }}>
        <div className="flex items-start gap-3">
          {stop.imageUrl ? (
            <button
              type="button"
              aria-label={tr(`Enlarge picture: ${stop.name}`, `放大查看图片：${stop.name}`)}
              onClick={() => setImageOpen(true)}
              className="relative block h-16 w-20 shrink-0 cursor-zoom-in overflow-hidden rounded-lg p-0"
            >
              <img src={stop.imageUrl} alt={stop.name} className="h-full w-full object-cover" loading="lazy" />
              {stop.imageSource === "ai" && <AiBadge />}
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {pinChip}
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: cat.soft, color: cat.fg }}>
                <Icon d={PATHS.bed} size={12} />{tr(" Stay", " 住宿")}
              </span>
              <span className="min-w-0 break-words text-sm font-semibold" style={{ color: "var(--text)" }}>{stopName(stop)}</span>
            </p>
            {stop.highlight && <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>{stop.highlight}</p>}
            {stop.address && <p className="mt-0.5 break-words text-xs" style={{ color: "var(--dim)" }}>{stop.address}{stop.locality ? ` · ${stop.locality}` : ""}</p>}
            {!stop.imageUrl && <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{tr("No picture yet", "暂无图片")}</p>}
          </div>
        </div>
        {(dirUrl || driverButton) && (
          <div className="mt-2.5 flex flex-wrap gap-2">
            {dirUrl && (
              <a href={dirUrl} target="_blank" rel="noopener" aria-label={tr(`Directions to ${stop.name}`, `导航到 ${stop.name}`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
                <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
              </a>
            )}
            {copyButton}
            {driverButton}
          </div>
        )}
        {imageOpen && stop.imageUrl && (
          <GuideImageLightbox url={stop.imageUrl} title={stopName(stop)} isAi={stop.imageSource === "ai"} onClose={() => setImageOpen(false)} />
        )}
        {driverCard}
      </div>
    );
  }

  if (stop.isAlt) {
    return (
      <div className="rounded-[var(--radius)] border border-dashed px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        <div className="flex items-start gap-3">
          {stop.imageUrl ? (
            <button
              type="button"
              aria-label={tr(`Enlarge picture: ${stop.name}`, `放大查看图片：${stop.name}`)}
              onClick={() => setImageOpen(true)}
              className="relative block h-16 w-20 shrink-0 cursor-zoom-in overflow-hidden rounded-lg p-0"
            >
              <img src={stop.imageUrl} alt={stop.name} className="h-full w-full object-cover" loading="lazy" />
              {stop.imageSource === "ai" && <AiBadge />}
            </button>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {pinChip}
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold" style={{ background: cat.soft, color: cat.fg }}>
                <Icon d={stopIconD(stop)} size={12} />{tr(" Alternative", " 备选")}
              </span>
              {stop.isLocked && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
                  <Icon d={PATHS.lock} size={11} />{tr(" Must-see · locked", " 必去 · 已锁定")}
                </span>
              )}
              <span className="min-w-0 break-words text-sm font-semibold" style={{ color: "var(--text)" }}>{stopName(stop)}</span>
              {tr("", stop.nameZh) && <span className="text-xs" style={{ color: "var(--dim)" }}>{stop.name}</span>}
            </p>
            {meta.length > 0 && <p className="tnum mt-1 text-xs" style={{ color: "var(--dim)" }}>{meta.join(" · ")}</p>}
            {foodMeta.length > 0 && <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{foodMeta.join(" · ")}</p>}
            {!stop.imageUrl && <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{tr("No picture yet", "暂无图片")}</p>}
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap gap-2">
          {dirUrl && (
            <a href={dirUrl} target="_blank" rel="noopener" aria-label={tr(`Directions to ${stop.name}`, `导航到 ${stop.name}`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
              <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
            </a>
          )}
          {copyButton}
          <button type="button" disabled={swapBusy} onClick={() => onSwap(stop.id)} aria-label={tr(`Swap this recommendation: ${stop.name}`, `更换推荐：${stop.name}`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold disabled:opacity-50" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
            <Icon d={PATHS.swap} size={15} /> {swapping ? tr("Swapping…", "更换中…") : stop.isLocked ? tr("Locked · cannot be swapped", "已锁定 · 不可更换") : tr("Swap", "更换推荐")}
          </button>
        </div>
        {imageOpen && stop.imageUrl && (
          <GuideImageLightbox url={stop.imageUrl} title={stopName(stop)} isAi={stop.imageSource === "ai"} onClose={() => setImageOpen(false)} />
        )}
      </div>
    );
  }

  const isEvent = stop.kind === "event";
  return (
    <article
      className="cat-stripe overflow-hidden rounded-[var(--radius)] border"
      style={{ ...catVar(cat.fg), borderColor: isEvent ? cat.fg : "var(--border)", borderWidth: isEvent ? 2 : 1, background: "var(--surface)" }}
      aria-label={stop.name}
    >
      {stop.imageUrl ? (
        <button
          type="button"
          aria-label={tr(`Enlarge picture: ${stop.name}`, `放大查看图片：${stop.name}`)}
          onClick={() => setImageOpen(true)}
          className="relative block w-full cursor-zoom-in p-0 text-left"
        >
          <img src={stop.imageUrl} alt={stop.name} className="h-52 w-full object-cover" loading="lazy" />
          {stop.imageSource === "ai" && <AiBadge />}
          <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold" style={{ background: "rgb(0 0 0 / 0.62)", color: "#fff" }}>
            <Icon d={PATHS.expand} size={11} />{tr(" Enlarge", " 放大")}
          </span>
          {isEvent && (
            <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: cat.fg, color: "var(--surface)" }}>
              <Icon d={PATHS.star} size={12} />{tr(" Featured · local event", " 重点推荐 · 当地活动")}
            </span>
          )}
        </button>
      ) : (
        <p className="flex items-center gap-2 px-4 pt-3 text-xs" style={{ color: "var(--dim)" }}>
          <Icon d={PATHS.image} size={14} />{tr(" No picture yet", " 暂无图片")}
        </p>
      )}
      <div className="px-4 py-3">
        {isEvent && !stop.imageUrl && (
          <p className="mb-1.5">
            <span className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-bold" style={{ background: cat.fg, color: "var(--surface)" }}>
              <Icon d={PATHS.star} size={12} />{tr(" Featured · local event", " 重点推荐 · 当地活动")}
            </span>
          </p>
        )}
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          {pinChip}
          {stop.isLocked && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--accent)", color: "var(--accent-fg)" }}>
              <Icon d={PATHS.lock} size={11} />{tr(" Must-see · locked", " 必去 · 已锁定")}
            </span>
          )}
          <h4 className="font-display min-w-0 flex-1 break-words text-lg font-bold" style={{ color: "var(--text)" }}>{stopName(stop)}</h4>
          {stop.rating != null && (
            <span className="tnum inline-flex shrink-0 items-center gap-1 text-sm font-semibold" style={{ color: "var(--accent)" }}>
              <Icon d={PATHS.star} size={14} /> {stop.rating.toFixed(1)}{stop.ratingCount != null ? <span className="font-normal" style={{ color: "var(--dim)" }}>{tr(` (${stop.ratingCount})`, `（${stop.ratingCount}）`)}</span> : null}
            </span>
          )}
        </div>
        {tr("", stop.nameZh) && <p className="text-xs" style={{ color: "var(--dim)" }}>{stop.name}</p>}
        {isEvent && (stop.eventStartDate || stop.eventEndDate) && (
          <p className="tnum mt-1.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold" style={{ background: cat.soft, color: cat.fg }}>
            <Icon d={PATHS.ticket} size={13} />
            {tr(`Event dates ${stop.eventStartDate ? fmtMonthDay(stop.eventStartDate) : ""}${stop.eventEndDate ? ` – ${fmtMonthDay(stop.eventEndDate)}` : ""}`, `活动日期 ${stop.eventStartDate ? fmtMonthDay(stop.eventStartDate) : ""}${stop.eventEndDate ? ` – ${fmtMonthDay(stop.eventEndDate)}` : ""}`)}
          </p>
        )}
        {stop.highlight && <p className="mt-1.5 text-sm leading-relaxed" style={{ color: "var(--text)" }}>{stop.highlight}</p>}
        {(stop.priceText || stop.stayLabel) && (
          <p className="tnum mt-1.5 text-xs" style={{ color: "var(--dim)" }}>
            {[stop.priceText, stop.stayLabel ? tr(`Allow ${stop.stayLabel}`, `建议停留 ${stop.stayLabel}`) : null].filter(Boolean).join(" · ")}
          </p>
        )}
        {foodMeta.length > 0 && <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{foodMeta.join(" · ")}</p>}
        {stop.address && (
          <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            <span className="mt-0.5 shrink-0"><Icon d={PATHS.pin} size={13} /></span>
            <span className="min-w-0 break-words">{stop.address}{stop.locality ? ` · ${stop.locality}` : ""}</span>
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {dirUrl && (
            <a href={dirUrl} target="_blank" rel="noopener" aria-label={tr(`Directions to ${stop.name}`, `导航到 ${stop.name}`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold" style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}>
              <Icon d={PATHS.pin} size={15} />{tr(" Directions", " 导航")}
            </a>
          )}
          {copyButton}
          {driverButton}
          {isEvent && stop.eventSourceUrl && (
            <a href={stop.eventSourceUrl} target="_blank" rel="noopener" aria-label={tr(`Event page of ${stop.name}`, `${stop.name} 活动页面`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
              <Icon d={PATHS.ticket} size={15} />{tr(" Event page", " 活动页面")}
            </a>
          )}
          <button type="button" disabled={swapBusy} onClick={() => onSwap(stop.id)} aria-label={tr(`Swap this recommendation: ${stop.name}`, `更换推荐：${stop.name}`)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-semibold disabled:opacity-50" style={{ borderColor: "var(--border)", color: "var(--text)" }}>
            <Icon d={PATHS.swap} size={15} /> {swapping ? tr("Swapping…", "更换中…") : stop.isLocked ? tr("Locked · cannot be swapped", "已锁定 · 不可更换") : tr("Swap", "更换推荐")}
          </button>
        </div>
      </div>
      {imageOpen && stop.imageUrl && (
        <GuideImageLightbox url={stop.imageUrl} title={stopName(stop)} isAi={stop.imageSource === "ai"} onClose={() => setImageOpen(false)} />
      )}
      {driverCard}
    </article>
  );
}

// One interactive map per day: every stop of the day (hotel anchor, sights,
// restaurants, events, backup picks) gets a numbered pin in card order, the
// main line is connected by a dashed route, and pins ↔ cards select each
// other through mountDayMap (rows are the card wrappers themselves).
function GuideDayMap({ day, mapStops, rowRefs }: { day: GuideDay; mapStops: GuideStop[]; rowRefs: React.MutableRefObject<Map<number, HTMLElement | null>> }) {
  const mapRef = useRef<HTMLDivElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  // A swap / replace / undo rewrites a stop in place (same id, new place),
  // so the remount key carries each stop's position and name too.
  const stopsKey = mapStops.map((s) => `${s.id}:${s.lat ?? ""},${s.lng ?? ""}:${s.name}`).join("|");
  useEffect(() => {
    if (mapStops.length === 0 || unavailable) return;
    const el = mapRef.current;
    if (!el) return;
    const rows = mapStops.map((s) => rowRefs.current.get(s.id) ?? null).filter((r): r is HTMLElement => r != null);
    if (rows.length !== mapStops.length) return;
    const places: MapPlace[] = mapStops.map((s) => ({
      label: s.name,
      address: s.address ?? undefined,
      locality: s.locality,
      lat: s.lat ?? undefined,
      lng: s.lng ?? undefined,
    }));
    const routeStops = mapStops.filter((s) => !s.isAlt);
    const overlays =
      routeStops.length > 1
        ? [
            {
              id: `route-${day.id}`,
              data: {
                type: "Feature",
                geometry: { type: "LineString", coordinates: routeStops.map((s) => [s.lng, s.lat]) },
                properties: {},
              },
              layers: [
                {
                  id: `route-${day.id}-line`,
                  type: "line",
                  source: `route-${day.id}`,
                  paint: { "line-color": "#c2703e", "line-width": 3, "line-opacity": 0.8, "line-dasharray": [2, 1.4] },
                },
              ],
            },
          ]
        : [];
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const unmount = mountDayMap(el, { places, cards: rows, baseStyle: dark ? "dark" : "light", overlays, selectedClass: "guide-row-selected" }, () => setUnavailable(true));
    return () => {
      // Unmounts the map's own React root and its WebGL context and drops the
      // card listeners; clearing innerHTML alone leaked one live map per
      // fold/unfold.
      unmount?.();
      el.innerHTML = "";
    };
    // Mount once per day-stop set (ids + places), not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopsKey]);
  if (mapStops.length === 0) return null;
  if (unavailable) {
    // No interactive map here (maps.ts): the day's route is one tap away.
    const route = googleRouteUrl(mapStops.filter((s) => !s.isAlt).flatMap((s) => (s.lat != null && s.lng != null ? [{ lat: s.lat, lng: s.lng }] : [])));
    if (!route) return null;
    return (
      <a href={route} target="_blank" rel="noopener" className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
        <Icon d={PATHS.map} size={14} />{tr(" See the day's route in Google Maps", " 在 Google 地图中查看当天路线")}
      </a>
    );
  }
  return (
    <div className="mt-3">
      <div ref={mapRef} role="img" aria-label={tr(`Map for ${day.dateLabel}, ${day.cityLabel}`, `${day.dateLabel} ${day.cityLabel} 当天点位地图`)} className="w-full overflow-hidden rounded-[var(--radius)] border" style={{ height: 260, borderColor: "var(--border)" }} />
      <p className="mt-1.5 text-xs" style={{ color: "var(--dim)" }}>{tr("Tap a pin or a card below to find it on the other; the numbers match the top left of the cards.", "点击地图标钉或下方卡片可互相定位；编号与卡片左上角一致。")}</p>
    </div>
  );
}

function GuideDayView({ day, swapStopId, onSwap, open, onToggle }: { day: GuideDay; swapStopId: number | null; onSwap: (stopId: number) => void; open: boolean; onToggle: () => void }) {
  const rowRefs = useRef<Map<number, HTMLElement | null>>(new Map());
  const regionId = useId();
  const hotels = day.stops.filter((s) => s.kind === "hotel");
  const timeline = day.stops.filter((s) => s.kind !== "hotel");
  // Timeline stays in route order (travelFromPrev and the map line depend on
  // it); featured events stand out via their badge and accent border instead.
  const orderedTimeline = timeline;
  const displayStops = [...hotels, ...orderedTimeline];
  const mapStops = useMemo(() => displayStops.filter((s) => s.lat != null && s.lng != null), [day]);
  const pinIndexById = new Map(mapStops.map((s, i) => [s.id, i]));
  let lastSlot = "";
  const setRowRef = (id: number) => (el: HTMLElement | null) => {
    rowRefs.current.set(id, el);
  };
  const featuredCount = day.stops.filter((s) => s.isFeatured).length;
  const lockedCount = day.stops.filter((s) => s.isLocked).length;
  const dayTitle = `${day.dateLabel || day.date}${day.cityLabel ? ` · ${day.cityLabel}` : ""}`;
  return (
    <div id={`guide-day-${day.id}`} className="jump-target mt-5">
      <h3 className="border-b text-sm font-semibold" style={{ color: "var(--text)", borderColor: "var(--border)" }}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          aria-label={tr(`${open ? "Collapse" : "Expand"} guide: ${dayTitle}${day.theme ? ` · ${day.theme}` : ""}`, `${open ? "折叠" : "展开"}攻略：${dayTitle}${day.theme ? ` · ${day.theme}` : ""}`)}
          onClick={onToggle}
          className="block min-h-[44px] w-full py-2 text-left"
        >
          <span className="flex items-baseline gap-x-2">
            <span className="shrink-0 whitespace-nowrap font-display text-lg font-bold">{day.dateLabel || day.date}</span>
            {day.cityLabel && <span className="min-w-0 truncate whitespace-nowrap" style={{ color: "var(--accent)" }}>{day.cityLabel}</span>}
            <span className="tnum ml-auto min-w-0 truncate whitespace-nowrap text-xs font-normal" style={{ color: "var(--dim)" }}>
              {tr(`${day.stops.length} recommendation${plural(day.stops.length)}${featuredCount > 0 ? ` · ${featuredCount} featured` : ""}${lockedCount > 0 ? ` · ${lockedCount} must-see` : ""}`, `${day.stops.length} 个推荐点${featuredCount > 0 ? ` · ${featuredCount} 个重点` : ""}${lockedCount > 0 ? ` · ${lockedCount} 个必去` : ""}`)}
            </span>
            <span aria-hidden="true" className="flex h-7 w-7 shrink-0 items-center justify-center self-center transition-transform duration-200" style={{ color: "var(--dim)", transform: open ? "rotate(0deg)" : "rotate(-90deg)" }}>
              <Icon d={PATHS.chevron} size={15} />
            </span>
          </span>
          {day.theme && (
            <span
              title={day.theme}
              className={open ? "mt-0.5 block break-words text-[13px] font-normal leading-relaxed" : "mt-0.5 block truncate text-[13px] font-normal leading-snug"}
              style={{ color: "var(--dim)" }}
            >
              {day.theme}
            </span>
          )}
        </button>
      </h3>
      {open && (
      <div id={regionId}>
      {day.weatherNote && (
        <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
          <span className="mt-0.5 shrink-0"><Icon d={PATHS.cloud} size={13} /></span>
          {day.weatherNote}
        </p>
      )}
      <GuideDayMap day={day} mapStops={mapStops} rowRefs={rowRefs} />
      {displayStops.length === 0 ? (
        <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{tr("No recommendations for this day (a travel day, or place data is unavailable).", "当日暂无推荐（移动日或地点资料暂缺）。")}</p>
      ) : (
        <div className="mt-3 space-y-3">
          {hotels.map((stop) => (
            <div key={stop.id} ref={setRowRef(stop.id)} className="rounded-[var(--radius)]">
              <GuideStopCard stop={stop} swapStopId={swapStopId} onSwap={onSwap} pinIndex={pinIndexById.get(stop.id)} />
            </div>
          ))}
          {orderedTimeline.map((stop) => {
            const showSlot = stop.slot !== lastSlot && !stop.isAlt && stop.kind !== "event";
            lastSlot = stop.slot;
            return (
              <div key={stop.id}>
                {showSlot && (
                  <p className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold" style={{ color: CAT_COLORS[stopCat(stop)].fg }}>
                    {stop.kind === "restaurant" ? <Icon d={PATHS.food} size={13} /> : <Icon d={PATHS.pin} size={13} />}
                    {SLOT_LABELS[stop.slot] ?? stop.slot}
                  </p>
                )}
                {!stop.isAlt && stop.travelFromPrev && (
                  <p className="mb-1.5 flex items-center gap-1.5 pl-1 text-xs" style={{ color: "var(--dim)" }}>
                    <span aria-hidden="true">↳</span> {stop.travelFromPrev}
                  </p>
                )}
                <div ref={setRowRef(stop.id)} className="rounded-[var(--radius)]">
                  <GuideStopCard stop={stop} swapStopId={swapStopId} onSwap={onSwap} pinIndex={pinIndexById.get(stop.id)} />
                </div>
              </div>
            );
          })}
        </div>
      )}
      </div>
      )}
    </div>
  );
}


// ---------- “Adjust the guide” (incremental guide adjustment) ----------
// Append text and/or a screenshot, get a per-day preview of surgical ops
// (add / remove / replace / move / lock), confirm to apply only those ops. New
// places are verified server-side (Places + photo) before the preview is
// confirmable; ambiguous references stay "uncertain" until the user picks
// a target here — nothing uncertain is ever applied silently.
type GuideAdjustOp = NonNullable<Guide["adjustmentPreview"]>["ops"][number];
type AdjustDecision = { action: "apply" | "skip"; chosenId: number | null };

const ADJUST_TYPE_BADGES: Record<string, { text: string; bg: string; fg: string }> = {
  add: { get text() { return tr("New", "新增"); }, bg: "var(--accent)", fg: "var(--accent-fg)" },
  delete: { get text() { return tr("Delete", "删除"); }, bg: "var(--danger-soft)", fg: "var(--danger)" },
  replace: { get text() { return tr("Replace", "替换"); }, bg: "var(--accent-soft)", fg: "var(--accent)" },
  move: { get text() { return tr("Move", "移动"); }, bg: "var(--surface-alt)", fg: "var(--text)" },
  lock: { get text() { return tr("Lock as must-see", "锁定必去"); }, bg: "var(--accent)", fg: "var(--accent-fg)" },
  unlock: { get text() { return tr("Unlock", "解除锁定"); }, bg: "var(--surface-alt)", fg: "var(--dim)" },
};

// Adjustment screenshots are only recognized, never stored as vouchers.
type AdjustImage = Omit<ImportImage, "voucherBase64" | "voucherMimeType">;

function GuideAdjustPanel({ trip, guide }: { trip: Trip; guide: Guide }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [images, setImages] = useState<AdjustImage[]>([]);
  const [addingFiles, setAddingFiles] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [decisions, setDecisions] = useState<Record<string, AdjustDecision>>({});
  const [confirmUndo, setConfirmUndo] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const imagesRef = useRef<AdjustImage[]>([]);
  imagesRef.current = images;
  useEffect(() => () => { for (const im of imagesRef.current) URL.revokeObjectURL(im.previewUrl); }, []);
  const preview = guide.adjustmentPreview;
  const previewId = preview?.previewId ?? null;
  // A single-stop swap rewrites a stop in place; adjusting at the same time
  // could apply ops to a stop that is about to change, so wait for it.
  const swapPending = guide.swapStopId != null;

  // Decisions: ready ops default to applying; uncertain ops default to
  // skipping until the user resolves them. An op is re-seeded whenever its
  // status / kind changes (e.g. resolving → uncertain after the place check)
  // unless the user already made a choice for it.
  const touchedRef = useRef<Set<string>>(new Set());
  const seededRef = useRef<Record<string, string>>({});
  const seededPreviewRef = useRef<string | null>(null);
  const opsSig = (preview?.ops ?? []).map((op) => `${op.key}:${op.status}:${op.uncertainKind}:${op.candidates.length}`).join("|");
  useEffect(() => {
    if (!preview) {
      seededPreviewRef.current = null;
      touchedRef.current = new Set();
      seededRef.current = {};
      setDecisions({});
      return;
    }
    const isNew = seededPreviewRef.current !== preview.previewId;
    if (isNew) {
      seededPreviewRef.current = preview.previewId;
      touchedRef.current = new Set();
      seededRef.current = {};
    }
    const updates: Record<string, AdjustDecision> = {};
    for (const op of preview.ops) {
      const sig = `${op.status}:${op.uncertainKind}:${op.candidates.length}`;
      if (seededRef.current[op.key] === sig) continue;
      seededRef.current[op.key] = sig;
      if (touchedRef.current.has(op.key)) continue;
      updates[op.key] = { action: op.status === "uncertain" ? "skip" : "apply", chosenId: null };
    }
    if (isNew || Object.keys(updates).length > 0) setDecisions((prev) => ({ ...(isNew ? {} : prev), ...updates }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewId, opsSig]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["guide", trip.id] });
  const setDecision = (key: string, d: AdjustDecision) => {
    touchedRef.current.add(key);
    setDecisions((prev) => ({ ...prev, [key]: d }));
  };

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
    if (list.length === 0) return;
    setAddingFiles(true);
    try {
      const room = Math.max(0, 3 - imagesRef.current.length);
      const encoded: AdjustImage[] = [];
      for (const f of list.slice(0, room)) {
        const enc = await encodeImageForInference(f);
        encoded.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: f.name || tr("Pasted image", "粘贴的图片"),
          previewUrl: URL.createObjectURL(f),
          dataBase64: enc.dataBase64,
          mimeType: enc.mimeType,
        });
      }
      // The server takes at most 3 images: enforce it against the state at
      // commit time (a paste can land while a picked batch is encoding).
      setImages((prev) => {
        const keep = encoded.slice(0, Math.max(0, 3 - prev.length));
        for (const im of encoded.slice(keep.length)) URL.revokeObjectURL(im.previewUrl);
        return [...prev, ...keep];
      });
    } catch {
      setMsg(tr("One image could not be read. Please try another.", "有一张图片读取失败，请更换后重试。"));
    } finally {
      setAddingFiles(false);
    }
  };

  const parseMut = useMutation({
    mutationFn: () =>
      api.parseGuideAdjustment({
        tripId: trip.id,
        text: text.trim(),
        images: images.map((im) => ({ dataBase64: im.dataBase64, mimeType: im.mimeType })),
      }),
    onSuccess: (r) => {
      setMsg(r.message);
      if (r.ok) {
        setText("");
        for (const im of images) URL.revokeObjectURL(im.previewUrl);
        setImages([]);
      }
      return invalidate();
    },
    onError: () => setMsg(tr("Could not read it. Please try again in a moment.", "识别失败，请稍后重试。")),
  });
  const applyMut = useMutation({
    mutationFn: () =>
      api.applyGuideAdjustment({
        tripId: trip.id,
        previewId: previewId ?? "",
        decisions: (preview?.ops ?? []).map((op) => {
          const d = decisions[op.key] ?? { action: op.status === "uncertain" ? ("skip" as const) : ("apply" as const), chosenId: null };
          return { key: op.key, action: d.action, chosenId: d.chosenId };
        }),
      }),
    onSuccess: (r) => {
      setMsg(r.message);
      setConfirmUndo(false);
      return invalidate();
    },
    onError: () => setMsg(tr("Could not apply it. Please refresh in a moment to see the result.", "应用失败，请稍后刷新查看结果。")),
  });
  const discardMut = useMutation({
    mutationFn: () => api.discardGuideAdjustment({ tripId: trip.id }),
    onSuccess: () => {
      setMsg(tr("Preview discarded. The guide is unchanged.", "已放弃本次调整预览，攻略未变更。"));
      invalidate();
    },
    onError: () => setMsg(tr("Could not discard it. Please try again in a moment.", "放弃失败，请稍后重试。")),
  });
  const undoMut = useMutation({
    mutationFn: () => api.undoGuideAdjustment({ tripId: trip.id }),
    onSuccess: (r) => {
      setMsg(r.message);
      setConfirmUndo(false);
      return invalidate();
    },
    onError: () => setMsg(tr("Could not undo it. Please try again in a moment.", "撤销失败，请稍后重试。")),
  });

  const hasMaterial = text.trim().length > 0 || images.length > 0;
  const unresolvedBlocking = (preview?.ops ?? []).some((op) => {
    if (op.status !== "uncertain") return false;
    const d = decisions[op.key];
    if (!d || d.action === "skip") return false;
    if (op.uncertainKind === "unresolved") return true;
    if ((op.uncertainKind === "target" || op.uncertainKind === "day") && d.chosenId == null) return true;
    return false;
  });
  const canApply = preview != null && preview.status === "ready" && !unresolvedBlocking && !applyMut.isPending && !swapPending;

  // Group preview ops by their day, in guide-day order.
  const dayOrder = new Map(guide.days.map((d, i) => [d.date, i]));
  const opGroups: Array<{ label: string; ops: GuideAdjustOp[] }> = [];
  if (preview) {
    const byLabel = new Map<string, GuideAdjustOp[]>();
    for (const op of preview.ops) {
      const label = op.dayLabel || tr("Day to be chosen", "日期待确认");
      const list = byLabel.get(label) ?? [];
      list.push(op);
      byLabel.set(label, list);
    }
    const labels = [...byLabel.keys()].sort((a, b) => {
      const oa = guide.days.find((d) => d.dateLabel === a);
      const ob = guide.days.find((d) => d.dateLabel === b);
      return (oa ? (dayOrder.get(oa.date) ?? 99) : 99) - (ob ? (dayOrder.get(ob.date) ?? 99) : 99);
    });
    for (const label of labels) opGroups.push({ label, ops: byLabel.get(label) ?? [] });
  }

  return (
    <div className="mt-4 rounded-[var(--radius)] border" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <h3>
        <button
          type="button"
          aria-expanded={open || preview != null}
          aria-label={tr(`${open || preview != null ? "Close" : "Expand"}: adjust the guide`, `${open || preview != null ? "收起" : "展开"}：追加信息调整攻略`)}
          onClick={() => setOpen((v) => !v)}
          className="flex min-h-[44px] w-full items-center gap-2 px-4 py-2.5 text-left"
        >
          <span className="shrink-0" style={{ color: "var(--accent)" }}><Icon d={PATHS.note} size={19} /></span>
          <span className="min-w-0 flex-1">
            <span className="font-display block text-base leading-snug" style={{ color: "var(--text)" }}>{tr("Adjust the guide", "追加信息调整攻略")}</span>
            <span className="mt-0.5 block text-xs" style={{ color: "var(--dim)" }}>{tr("Add text or images · only the affected recommendations change · everything else stays the same", "追加文字或图片 · 仅调整受影响的推荐 · 其余内容保持不变")}</span>
          </span>
          <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center transition-transform duration-200" style={{ color: "var(--dim)", transform: open || preview != null ? "rotate(0deg)" : "rotate(-90deg)" }}>
            <Icon d={PATHS.chevron} size={17} />
          </span>
        </button>
      </h3>

      {(open || preview != null) && (
        <div className="px-4 pb-4">
          {swapPending && (
            <p className="mb-2 flex items-center gap-1.5 text-xs" style={{ color: "var(--dim)" }} role="status">
              <Icon d={PATHS.refresh} size={13} />{tr(" A recommendation is being swapped. Read, apply or undo adjustments once that is done.", " 正在更换推荐，完成后再解析、应用或撤销调整。")}
            </p>
          )}
          {!preview && (
            <>
              <div>
                <label htmlFor={`adjust-text-${trip.id}`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("What to change", "调整说明")}</label>
                <textarea
                  {...FIELDS.parseGuideAdjustment.text}
                  id={`adjust-text-${trip.id}`}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onPaste={(e) => {
                    const files = Array.from(e.clipboardData.files as ArrayLike<File>).filter((f) => f.type.startsWith("image/"));
                    if (files.length > 0) {
                      e.preventDefault();
                      // One batch at a time; the 3-image cap is enforced on commit.
                      if (!addingFiles) void addFiles(files);
                    }
                  }}
                  rows={3}
                  className="mt-1 w-full rounded-lg border px-3 py-2 text-sm leading-relaxed"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  placeholder={tr("e.g. swap dinner on day 2 for a well-rated local restaurant; add a museum on the afternoon of Nov 25; remove the shopping stop on day 3; lock the castle as a must-see", "例如：把第二天的晚餐换成评分高的本地餐厅；11月25日下午加一个博物馆；删掉第三天的购物点；把老城堡锁定为必去")}
                />
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label={tr("Upload a screenshot of a place", "上传地点截图")}
                  onClick={() => fileRef.current?.click()}
                  disabled={addingFiles || images.length >= 3}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
                  style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                >
                  <Icon d={PATHS.image} size={15} /> {addingFiles ? tr("Reading images…", "正在读取图片…") : images.length > 0 ? tr(`Add more images (${images.length}/3)`, `继续添加图片（${images.length}/3）`) : tr("Upload a screenshot of a place", "上传地点截图")}
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  multiple
                  aria-label={tr("Choose a screenshot of a place", "选择地点截图文件")}
                  className="hidden"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }}
                />
                <span className="text-xs" style={{ color: "var(--dim)" }}>{tr("Places in the screenshots are recognized and added to the guide", "截图中的地点将被识别并加入攻略")}</span>
              </div>
              {images.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2" aria-label={tr("Images chosen for the adjustment", "已选调整图片")}>
                  {images.map((im) => (
                    <span key={im.id} className="relative inline-block">
                      <img src={im.previewUrl} alt={im.name} className="h-16 w-16 rounded-lg border object-cover" style={{ borderColor: "var(--border)" }} />
                      <button
                        type="button"
                        aria-label={tr(`Remove image ${im.name}`, `移除图片 ${im.name}`)}
                        onClick={() => { URL.revokeObjectURL(im.previewUrl); setImages((prev) => prev.filter((x) => x.id !== im.id)); }}
                        className="absolute -right-2 -top-2 flex h-8 w-8 items-center justify-center rounded-full"
                        style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                      >
                        <Icon d={PATHS.x} size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="mt-3">
                <button
                  type="button"
                  aria-label={tr("Read the change and preview it", "解析调整并预览")}
                  onClick={() => parseMut.mutate()}
                  disabled={!hasMaterial || parseMut.isPending || addingFiles || swapPending}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
                  style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
                >
                  <Icon d={PATHS.spark} size={16} /> {parseMut.isPending ? tr("Reading…", "正在解析…") : tr("Read and preview", "解析并预览调整")}
                </button>
              </div>
            </>
          )}

          {preview && (
            <div>
              <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{tr("Preview — check before applying", "调整预览 — 核对后确认应用")}</p>
              {preview.summary && <p className="mt-1 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{preview.summary}</p>}
              {preview.status === "resolving" && (
                <p className="mt-2 flex items-center gap-2 text-sm" style={{ color: "var(--dim)" }}>
                  <Icon d={PATHS.refresh} size={14} />{tr(" Checking ratings, addresses and pictures of the new places; you can confirm once that is done…", " 正在核实新地点的评分、地址与图片，完成后即可确认…")}
                </p>
              )}
              {preview.status === "failed" && (
                <p className="mt-2 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--danger-soft)", color: "var(--text)" }} role="alert">
                  {tr("The new places could not be checked, so this cannot be applied. Please discard the preview and try again.", "新地点核实未完成，无法确认应用。请放弃本次预览后重试。")}
                </p>
              )}
              {opGroups.map((g) => (
                <div key={g.label} className="mt-3">
                  <p className="text-xs font-bold" style={{ color: "var(--accent)" }}>{g.label}</p>
                  <div className="mt-1.5 space-y-2">
                    {g.ops.map((op) => {
                      const badge = ADJUST_TYPE_BADGES[op.type] ?? ADJUST_TYPE_BADGES.move!;
                      const d = decisions[op.key] ?? { action: op.status === "uncertain" ? ("skip" as const) : ("apply" as const), chosenId: null };
                      const included = d.action === "apply";
                      return (
                        <div key={op.key} className="rounded-lg border p-3" style={{ borderColor: "var(--border)", background: "var(--bg)", opacity: included || op.status === "uncertain" ? 1 : 0.6 }}>
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: badge.bg, color: badge.fg }}>{badge.text}</span>
                            {op.status === "resolving" && <span className="text-xs font-medium" style={{ color: "var(--dim)" }}>{tr("Checking…", "核实中…")}</span>}
                            {op.status === "uncertain" && <span className="rounded-full px-2 py-0.5 text-xs font-bold" style={{ background: "var(--danger-soft)", color: "var(--danger)" }}>{tr("To decide", "待确认")}</span>}
                          </div>
                          <p className="mt-1.5 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>{op.message}</p>
                          {op.proposedStop && (
                            <div className="mt-1.5 rounded-lg px-3 py-2" style={{ background: "var(--surface)" }}>
                              <p className="break-words text-sm font-semibold" style={{ color: "var(--text)" }}>
                                {stopName(op.proposedStop)}
                                {op.proposedStop.rating != null && <span className="tnum ml-2 text-xs font-semibold" style={{ color: "var(--accent)" }}>★ {op.proposedStop.rating.toFixed(1)}{op.proposedStop.ratingCount != null ? tr(` (${op.proposedStop.ratingCount})`, `（${op.proposedStop.ratingCount}）`) : ""}</span>}
                                {op.proposedStop.priceText && <span className="tnum ml-2 text-xs" style={{ color: "var(--dim)" }}>{op.proposedStop.priceText}</span>}
                              </p>
                              {op.proposedStop.highlight && <p className="mt-0.5 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{op.proposedStop.highlight}</p>}
                              {op.proposedStop.address && <p className="mt-0.5 break-words text-xs" style={{ color: "var(--dim)" }}>{op.proposedStop.address}{op.proposedStop.locality ? ` · ${op.proposedStop.locality}` : ""}</p>}
                              <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>{op.proposedStop.imageSource === "real" ? tr("With real photo", "含实拍图片") : tr("Illustration (created after you confirm)", "图片为示意图（确认后生成）")}</p>
                            </div>
                          )}
                          {op.status === "uncertain" && (
                            <div className="mt-2 rounded-lg px-3 py-2" style={{ background: "var(--danger-soft)" }}>
                              <p className="text-sm leading-relaxed" style={{ color: "var(--text)" }}>{op.uncertainReason}</p>
                              {op.candidates.length > 0 && (
                                <div className="mt-2 flex flex-col gap-1.5" role="radiogroup" aria-label={tr(`Choose what to change: ${op.message}`, `选择调整对象：${op.message}`)}>
                                  {op.candidates.map((c) => (
                                    <button
                                      key={c.id}
                                      type="button"
                                      role="radio"
                                      aria-checked={d.chosenId === c.id && included}
                                      aria-label={tr(`Choose: ${c.label}`, `选择：${c.label}`)}
                                      onClick={() => setDecision(op.key, { action: "apply", chosenId: c.id })}
                                      className="min-h-[44px] rounded-lg border px-3 py-2 text-left text-sm font-medium"
                                      style={d.chosenId === c.id && included ? { borderColor: "var(--accent)", background: "var(--accent-soft)", color: "var(--text)" } : { borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" }}
                                    >
                                      {c.label}
                                    </button>
                                  ))}
                                </div>
                              )}
                              <div className="mt-2 flex flex-wrap gap-2">
                                {op.uncertainKind === "locked" && (
                                  <button
                                    type="button"
                                    role="radio"
                                    aria-checked={included}
                                    aria-label={tr(`Confirm the change and unlock: ${op.targetName}`, `确认调整并解除锁定：${op.targetName}`)}
                                    onClick={() => setDecision(op.key, { action: "apply", chosenId: null })}
                                    className="h-7 rounded-full border px-3 text-[12.5px] font-medium"
                                    style={chipStyle(included)}
                                  >
                                    {tr("Confirm (unlock and change)", "确认调整（解除锁定并执行）")}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={!included}
                                  aria-label={tr(`Skip this change: ${op.message}`, `跳过此项调整：${op.message}`)}
                                  onClick={() => setDecision(op.key, { action: "skip", chosenId: null })}
                                  className="h-7 rounded-full border px-3 text-[12.5px] font-medium"
                                  style={chipStyle(!included)}
                                >
                                  {tr("Skip", "跳过此项")}
                                </button>
                              </div>
                            </div>
                          )}
                          {op.status === "ready" && (
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={included}
                              aria-label={tr(`${included ? "Leave out" : "Include"} this change: ${op.message}`, `${included ? "不计入" : "计入"}此项调整：${op.message}`)}
                              onClick={() => setDecision(op.key, { action: included ? "skip" : "apply", chosenId: d.chosenId })}
                              className="mt-2 inline-flex min-h-[28px] items-center gap-2 text-[13px] font-medium"
                              style={{ color: "var(--text)" }}
                            >
                              <span className="flex h-6 w-6 items-center justify-center rounded-md border" style={{ borderColor: included ? "var(--accent)" : "var(--border)", background: included ? "var(--accent)" : "transparent", color: "var(--accent-fg)" }}>
                                {included && <Icon d={PATHS.check} size={14} />}
                              </span>
                              {tr("Include", "计入本次调整")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  aria-label={tr("Apply the guide adjustment", "确认应用攻略调整")}
                  onClick={() => applyMut.mutate()}
                  disabled={!canApply}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-60"
                  style={{ background: "var(--accent)", color: "var(--accent-fg)" }}
                >
                  <Icon d={PATHS.check} size={16} /> {applyMut.isPending ? tr("Applying…", "正在应用…") : preview.status === "resolving" ? tr("Waiting for the check…", "等待核实完成…") : tr("Apply", "确认应用调整")}
                </button>
                <button
                  type="button"
                  aria-label={tr("Discard this preview", "放弃本次攻略调整预览")}
                  onClick={() => discardMut.mutate()}
                  disabled={discardMut.isPending}
                  className="inline-flex h-8 items-center rounded-lg border px-3.5 text-[13px] disabled:opacity-60"
                  style={{ borderColor: "var(--border)", color: "var(--text)" }}
                >
                  {tr("Discard", "放弃本次调整")}
                </button>
              </div>
              {unresolvedBlocking && (
                <p className="mt-2 text-xs" style={{ color: "var(--danger)" }}>{tr("Some changes still need a choice. Please choose or skip them first.", "有待确认项尚未选择调整对象，请先选择或跳过。")}</p>
              )}
            </div>
          )}

          {guide.lastAdjustment && !preview && (
            <div className="mt-3 border-t pt-3" style={{ borderColor: "var(--border)" }}>
              <p className="text-sm font-semibold" style={{ color: "var(--text)" }}>{tr("Last adjustment", "最近一次调整")}</p>
              <p className="mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--dim)" }}>{guide.lastAdjustment.summary}</p>
              {confirmUndo ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-label={tr("Confirm undoing this adjustment", "确认撤销本次攻略调整")}
                    onClick={() => undoMut.mutate()}
                    disabled={undoMut.isPending || swapPending}
                    className="h-8 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                    style={{ background: "var(--danger)", color: "var(--danger-fg)" }}
                  >
                    {undoMut.isPending ? tr("Undoing…", "正在撤销…") : tr("Confirm undo", "确认撤销")}
                  </button>
                  <button
                    type="button"
                    aria-label={tr("Keep the adjustment", "取消撤销攻略调整")}
                    onClick={() => setConfirmUndo(false)}
                    className="h-8 rounded-lg border px-3 text-[13px]"
                    style={{ borderColor: "var(--border)", color: "var(--text)" }}
                  >
                    {tr("Cancel", "取消")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  aria-label={tr("Undo this adjustment", "撤销本次攻略调整")}
                  onClick={() => setConfirmUndo(true)}
                  disabled={swapPending}
                  className="mt-2 inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60"
                  style={{ borderColor: "var(--border)", color: "var(--danger)", background: "var(--surface)" }}
                >
                  <Icon d={PATHS.refresh} size={15} />{tr(" Undo this adjustment", " 撤销本次调整")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {msg && !(open || preview != null) && (
        <p className="px-4 pb-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }} role="status">{msg}</p>
      )}
      {msg && (open || preview != null) && (
        <p className="mx-4 mb-4 rounded-lg px-3 py-2 text-sm leading-relaxed" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">{msg}</p>
      )}
    </div>
  );
}

// Trips whose image-repair loop is currently running (module scope, so a
// remounted GuideSection never starts a parallel loop for the same trip).
const repairLoopTrips = new Set<number>();

// Day folding is owned by TripDetail (the Today panel opens a guide day too).
function GuideSection({ trip, guideDays }: { trip: Trip; guideDays: ReturnType<typeof useGuideDayState> }) {
  const queryClient = useQueryClient();
  const [editingPrefs, setEditingPrefs] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const guideQ = useQuery({
    queryKey: ["guide", trip.id],
    queryFn: () => api.getGuide({ tripId: trip.id }),
    refetchInterval: (q) => {
      const d = q.state.data;
      return d && (d.status === "generating" || d.swapStopId != null || d.adjustmentPreview?.status === "resolving") ? 4000 : false;
    },
  });
  // Both mutations stay pending until the refetched guide shows the new
  // state (generating / swapping), so a second tap can't start a second run.
  const generateMut = useMutation({
    mutationFn: () => api.generateGuide({ tripId: trip.id }),
    onSuccess: (r) => {
      setConfirmRegen(false);
      setActionMsg(r.started ? null : r.message);
      return queryClient.invalidateQueries({ queryKey: ["guide", trip.id] });
    },
    onError: () => setActionMsg(tr("Could not start. Please try again in a moment.", "生成启动失败，请稍后重试。")),
  });
  const swapMut = useMutation({
    mutationFn: (stopId: number) => api.requestGuideSwap({ stopId }),
    onSuccess: (r) => {
      setActionMsg(r.started ? null : r.message);
      return queryClient.invalidateQueries({ queryKey: ["guide", trip.id] });
    },
    onError: () => setActionMsg(tr("The swap could not start. Please try again in a moment.", "更换推荐未能启动，请稍后重试。")),
  });

  // ----- fill in missing pictures: repairGuideImages, batch by batch -----
  const [repairing, setRepairing] = useState(false);
  const [repairNote, setRepairNote] = useState<string | null>(null);
  const repairBusyRef = useRef(false);
  const repairGuardRef = useRef("");
  const runRepairRef = useRef<() => Promise<void>>(async () => {});
  // Leaving the guide stops the loop after the call in flight; the
  // module-level set keeps a reopened guide from starting a second loop
  // for the same trip while the first one's call is still running.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  const runRepair = async () => {
    if (repairBusyRef.current || repairLoopTrips.has(trip.id)) return;
    repairBusyRef.current = true;
    repairLoopTrips.add(trip.id);
    setRepairing(true);
    setRepairNote(null);
    try {
      // One image generation takes ~30–40s server-side and an action call
      // caps at 120s, so batches stay at 2 and the loop tolerates a batch
      // that times out after partially filling (progress is re-read either
      // way, and a manual tap resumes where it stopped).
      for (let i = 0; i < 20; i += 1) {
        if (!aliveRef.current) break;
        let r: Awaited<ReturnType<typeof api.repairGuideImages>>;
        try {
          r = await api.repairGuideImages({ tripId: trip.id, limit: 2 });
        } catch {
          setRepairNote(tr("Adding pictures was interrupted. Tap “Add pictures” to continue.", "图片补充中断，点击「补充图片」继续。"));
          break;
        } finally {
          await queryClient.invalidateQueries({ queryKey: ["guide", trip.id] });
        }
        if (r.remaining <= 0) {
          setRepairNote(null);
          break;
        }
        if (r.filled === 0) {
          setRepairNote(tr("Pictures could not be added. Tap “Add pictures” to try again.", "图片补充失败，点击「补充图片」重试。"));
          break;
        }
        if (i === 19) setRepairNote(tr("Adding pictures. Tap “Add pictures” to continue.", "图片补充中，点击「补充图片」继续。"));
      }
    } finally {
      repairBusyRef.current = false;
      repairLoopTrips.delete(trip.id);
      setRepairing(false);
    }
  };
  useEffect(() => {
    runRepairRef.current = runRepair;
  });
  // Auto-repair once per guide version: a finished guide with imageless
  // stops fills itself in instead of showing “No picture yet” forever.
  useEffect(() => {
    const d = guideQ.data;
    if (!d || d.status !== "ready" || d.swapStopId != null) return;
    const totalStops = d.days.reduce((n, day) => n + day.stops.length, 0);
    const missingCount = d.days.reduce((n, day) => n + day.stops.filter((s) => !s.imageUrl).length, 0);
    if (totalStops === 0 || missingCount === 0) return;
    const key = `${trip.id}:${d.generatedAt ?? ""}:${totalStops}`;
    if (repairGuardRef.current === key) return;
    repairGuardRef.current = key;
    void runRepairRef.current();
  }, [guideQ.data, trip.id]);

  if (guideQ.isLoading) return <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{tr("Loading…", "加载中…")}</p>;
  // Full error screen only when there is nothing to show: a failed
  // background refresh keeps the cached guide (and whatever the user is
  // typing in the adjust panel) and shows a small notice instead.
  if (!guideQ.data) {
    return (
      <div className="mt-3">
        <p className="text-sm" style={{ color: "var(--dim)" }}>{tr("The guide could not be loaded.", "攻略加载失败。")}</p>
        <button type="button" onClick={() => guideQ.refetch()} className="mt-2 h-8 rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Try again", "重试")}</button>
      </div>
    );
  }
  const guide = guideQ.data;
  const prefs = guide.prefs;
  const refreshFailed = guideQ.isError;
  // While a swap request is starting (before the server marks it), every
  // “Swap” stays disabled and the requested stop shows “Swapping…”.
  const swapStopForView = swapMut.isPending ? (swapMut.variables ?? guide.swapStopId) : guide.swapStopId;

  if (!prefs || editingPrefs) {
    return (
      <>
        {!prefs && <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>{tr("Answer a few questions for a guide that fits how you like to travel, or create one from the trip right away.", "完成问卷后按出行偏好生成攻略；也可以直接按行程信息生成。")}</p>}
        <GuidePrefsForm trip={trip} initial={prefs} onSaved={() => setEditingPrefs(false)} onCancel={prefs ? () => setEditingPrefs(false) : undefined} />
        {!prefs && (
          <div className="mt-3">
            <button type="button" aria-label={tr("Create the guide now", "直接生成攻略")} disabled={generateMut.isPending} onClick={() => generateMut.mutate()} className="h-8 rounded-lg border px-3.5 text-[13px] font-semibold disabled:opacity-60" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
              <span className="inline-flex items-center justify-center gap-1.5"><Icon d={PATHS.spark} size={15} /> {generateMut.isPending ? tr("Starting…", "启动中…") : tr("Create the guide now", "直接生成攻略")}</span>
            </button>
            {actionMsg && <p className="mt-1.5 text-xs" style={{ color: "var(--danger)" }}>{actionMsg}</p>}
          </div>
        )}
      </>
    );
  }

  const prefsSummary = [
    tr(`${prefs.partySize} traveler${plural(prefs.partySize)}${prefs.hasKids ? " · children" : ""}${prefs.hasElders ? " · seniors" : ""}`, `${prefs.partySize} 人${prefs.hasKids ? " · 有儿童" : ""}${prefs.hasElders ? " · 有长辈" : ""}`),
    TRANSPORT_LABELS[prefs.transport] ?? prefs.transport,
    PACE_LABELS[prefs.pace] ?? prefs.pace,
    prefs.interests.length > 0 ? prefs.interests.map((i) => interestLabel(i) ?? i).join(tr(", ", "、")) : null,
    tr(`${BUDGET_LABELS[prefs.budgetTier] ?? prefs.budgetTier} restaurants`, `餐厅${BUDGET_LABELS[prefs.budgetTier] ?? prefs.budgetTier}`),
    prefs.specialRequests ? tr(`Special requests: ${prefs.specialRequests}`, `特殊需求：${prefs.specialRequests}`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const generating = guide.status === "generating";
  const hasGuide = guide.days.length > 0;
  const guideDates = guide.days.map((d) => d.date);
  const missingImages = guide.days.reduce((n, day) => n + day.stops.filter((s) => !s.imageUrl).length, 0);

  return (
    <div>
      <div className="mt-3 flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <span className="tnum block break-words text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{prefsSummary}</span>
          {guide.generatedAt && guide.status === "ready" && (
            <p className="tnum mt-2 text-xs" style={{ color: "var(--dim)" }}>{tr(`Written ${localYmdOf(guide.generatedAt)}`, `生成于 ${localYmdOf(guide.generatedAt)}`)}</p>
          )}
          {refreshFailed && (
            <p className="mt-1 text-xs" style={{ color: "var(--danger)" }} role="status">
              {tr("The guide could not be refreshed; this is what was loaded last time.", "攻略刷新失败，显示的是上次加载的内容。")}<button type="button" onClick={() => guideQ.refetch()} className="underline">{tr("Try again", "重试")}</button>
            </p>
          )}
        </div>
        <div className="flex w-[136px] shrink-0 flex-col gap-2">
          <button type="button" onClick={() => setEditingPrefs(true)} className="h-8 w-full rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
            {tr("Edit answers", "编辑问卷")}
          </button>
          {!generating &&
            (confirmRegen && hasGuide ? (
              <>
                <button type="button" disabled={generateMut.isPending} onClick={() => generateMut.mutate()} className="h-8 w-full rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--danger)", color: "var(--danger-fg)" }}>
                  {generateMut.isPending ? tr("Starting…", "启动中…") : tr("Write again and replace", "重新生成并覆盖")}
                </button>
                <button type="button" onClick={() => setConfirmRegen(false)} className="h-8 w-full rounded-lg border px-3 text-[13px] font-semibold" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
                  {tr("Cancel", "取消")}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={generateMut.isPending}
                onClick={() => (hasGuide ? setConfirmRegen(true) : generateMut.mutate())}
                className="h-8 w-full rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60"
                style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
              >
                <span className="inline-flex items-center justify-center gap-1.5"><Icon d={PATHS.spark} size={15} /> {hasGuide ? tr("Write again", "重新生成") : tr("Create guide", "生成攻略")}</span>
              </button>
            ))}
        </div>
      </div>
      {confirmRegen && hasGuide && <p className="mt-1.5 text-xs" style={{ color: "var(--danger)" }}>{tr("This replaces the current guide.", "重新生成将覆盖现有攻略。")}</p>}
      {actionMsg && <p className="mt-1.5 text-xs" style={{ color: "var(--danger)" }}>{actionMsg}</p>}
      {generating && (
        <p className="mt-4 flex items-center gap-2 text-sm" style={{ color: "var(--dim)" }}>
          <Icon d={PATHS.refresh} size={15} />{tr(" Searching for places, photos and routes based on your answers. This takes a few minutes and appears when it is ready.", " 正在根据问卷检索地点、照片与路线，约需几分钟，完成后自动显示。")}
        </p>
      )}
      {guide.status === "failed" && (
        <p className="mt-4 text-sm" style={{ color: "var(--danger)" }}>
          {tr(`The guide was not finished last time${guide.statusNote ? `: ${guide.statusNote}` : ""}. Tap “${hasGuide ? "Write again" : "Create guide"}” to try again.`, `上次生成未完成${guide.statusNote ? `：${guide.statusNote}` : ""}。请点击「${hasGuide ? "重新生成" : "生成攻略"}」重试。`)}
        </p>
      )}
      {hasGuide && missingImages > 0 && !generating && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {repairing ? (
            <p className="flex items-center gap-2 text-xs" style={{ color: "var(--dim)" }}>
              <Icon d={PATHS.refresh} size={13} />{tr(` Adding pictures · ${missingImages} to go`, ` 正在补充图片 · 尚缺 ${missingImages} 张`)}
            </p>
          ) : (
            <button
              type="button"
              onClick={() => {
                repairGuardRef.current = "";
                void runRepair();
              }}
              className="h-8 rounded-lg border px-3 text-[13px] font-semibold"
              style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
            >
              <span className="inline-flex items-center gap-1.5"><Icon d={PATHS.image} size={15} />{tr(` Add pictures (${missingImages} missing)`, ` 补充图片（尚缺 ${missingImages} 张）`)}</span>
            </button>
          )}
          {repairNote && <p className="text-xs" style={{ color: "var(--danger)" }}>{repairNote}</p>}
        </div>
      )}
      {!hasGuide && !generating && guide.status !== "failed" && (
        <p className="mt-4 text-sm" style={{ color: "var(--dim)" }}>{tr("No guide yet. Tap “Create guide” for a day-by-day plan based on this trip's flights, hotels and your saved answers.", "暂无攻略。点击「生成攻略」，将根据本行程的航班、酒店与已保存问卷逐日规划。")}</p>
      )}
      {hasGuide && guide.status === "ready" && <GuideAdjustPanel trip={trip} guide={guide} />}
      {hasGuide && guide.days.length > 1 && (
        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            aria-label={tr("Expand all days of the guide", "展开全部攻略日期")}
            onClick={() => guideDays.setAllDays(guide.days.map((d) => d.id), true)}
            className="h-8 rounded-lg border px-3 text-[13px] font-medium"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            {tr("Expand all", "展开全部")}
          </button>
          <button
            type="button"
            aria-label={tr("Collapse all days of the guide", "折叠全部攻略日期")}
            onClick={() => guideDays.setAllDays(guide.days.map((d) => d.id), false)}
            className="h-8 rounded-lg border px-3 text-[13px] font-medium"
            style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
          >
            {tr("Collapse all", "折叠全部")}
          </button>
        </div>
      )}
      {guide.days.map((day, dayIndex) => (
        <GuideDayView key={day.id} day={day} swapStopId={swapStopForView} onSwap={(stopId) => { if (!swapMut.isPending) swapMut.mutate(stopId); }} open={guideDays.isOpen(day.id, day.date, dayIndex, guideDates)} onToggle={() => guideDays.toggleDay(day.id, day.date, dayIndex, guideDates)} />
      ))}
    </div>
  );
}

// ---------- app ----------
// The page's real scroll container is the SDK root element
// ([data-generated-space-root]: position fixed, overflow auto) — the window
// itself never scrolls, so window.scrollTo() alone cannot reset the view.
// Reset every plausible scroller, window included, to be safe.
function scrollToPageTop() {
  window.scrollTo(0, 0);
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
  const scroller = document.querySelector<HTMLElement>("[data-generated-space-root]");
  if (scroller) scroller.scrollTop = 0;
}

// ---------- offline copies (offline.ts) ----------
function isSavedDashboard(d: unknown): d is Dashboard {
  if (!d || typeof d !== "object") return false;
  const v = d as Dashboard;
  return (
    Array.isArray(v.trips) &&
    Array.isArray(v.weathers) &&
    v.trips.every(
      (t) =>
        !!t && typeof t.id === "number" && typeof t.title === "string" && typeof t.startDate === "string" && typeof t.endDate === "string" &&
        Array.isArray(t.segments) && Array.isArray(t.checklist) && Array.isArray(t.notes) && Array.isArray(t.expenses) &&
        t.segments.every((sg) => !!sg && typeof sg.startAt === "string" && Array.isArray(sg.vouchers) && Array.isArray(sg.appendedNotes)),
    )
  );
}
function isSavedGuide(g: unknown): g is Guide {
  if (!g || typeof g !== "object") return false;
  const v = g as Guide;
  return typeof v.status === "string" && Array.isArray(v.days) && v.days.every((d) => !!d && typeof d.date === "string" && Array.isArray(d.stops));
}
// Puts the copies saved on this device into the query cache before the
// first render — the app opens instantly, even with no connection — marked
// stale so they are refetched at once. Returns when the dashboard copy was
// saved, or null when there was none.
function restoreOfflineCopies(qc: QueryClient): number | null {
  if (qc.getQueryData(["dashboard"]) !== undefined) return null;
  const saved = readSavedDashboard(isSavedDashboard);
  if (!saved) return null;
  qc.setQueryData(["dashboard"], saved.data, { updatedAt: saved.savedAt });
  for (const id of savedGuideTripIds()) {
    const g = readSavedGuide(id, isSavedGuide);
    if (g && qc.getQueryData(["guide", id]) === undefined) qc.setQueryData(["guide", id], g.data, { updatedAt: g.savedAt });
  }
  void qc.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
  void qc.invalidateQueries({ queryKey: ["guide"], refetchType: "none" });
  return saved.savedAt;
}

// Restored once per page load, not per render: a render React discards and
// retries must not lose the fact that what is on screen is the saved copy
// (it would otherwise count as fresh and be re-saved with a new date).
let offlineRestore: { at: number | null } | null = null;

export function App() {
  const queryClient = useQueryClient();
  const [restoredAt] = useState(() => {
    if (!offlineRestore) offlineRestore = { at: restoreOfflineCopies(queryClient) };
    return offlineRestore.at;
  });
  const dash = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => api.getDashboard({}),
    // While a mailbox scan is running its result can land at any moment —
    // and a run that never returns has to be noticed: look again now and then.
    refetchInterval: (q) => (q.state.data?.scan?.state === "running" ? 15_000 : false),
  });
  // The language comes with the data. Applied before anything below renders,
  // and the whole page is keyed by it, so no text is left in the old one.
  const settings = dash.data?.settings;
  if (settings && (settings.lang !== locale().lang || settings.homeZone !== locale().homeZone || settings.tempUnit !== locale().tempUnit)) {
    setLocale({ lang: settings.lang, homeZone: settings.homeZone, tempUnit: settings.tempUnit });
  }
  useReportDevice(settings, dash.isSuccess && !(restoredAt != null && dash.dataUpdatedAt <= restoredAt));
  const [showSettings, setShowSettings] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  // What the tap answered (“Scan started…”) gives way to the stored status as
  // soon as that moves on — it must not sit there after the scan is done.
  const serverScanStatus = `${dash.data?.refreshStatus ?? ""}|${dash.data?.scan?.state ?? ""}|${dash.data?.scanPreview?.createdAt ?? ""}`;
  const scanStatusAtTap = useRef<string | null>(null);
  useEffect(() => {
    if (scanStatusAtTap.current != null && scanStatusAtTap.current !== serverScanStatus) {
      scanStatusAtTap.current = null;
      setScanMsg(null);
    }
  }, [serverScanStatus]);
  const [tripFocus, setTripFocus] = useState<TripFocus | null>(null);
  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<number | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const [showNewImport, setShowNewImport] = useState(false);
  // Auto-open: "saved" = decided on the restored copy, looked at once more
  // on the first fresh load (the copy may predate a trip imported since)
  // unless the user has moved around by then.
  const [autoOpen, setAutoOpen] = useState<"pending" | "saved" | "done">("pending");
  const [userNavigated, setUserNavigated] = useState(false);
  const navigate = (tripId: number | null) => {
    setUserNavigated(true);
    setSelectedTripId(tripId);
  };
  const { expanded: listSections, setExpanded: setListSectionExpanded } = useTripListSections();
  useEffect(() => {
    // Switching between the trip list and a trip detail must land at the top.
    scrollToPageTop();
    // The newly shown view can still settle after first paint (data refetch,
    // font/layout shifts); pin to the top once more on the next frame.
    const raf = requestAnimationFrame(scrollToPageTop);
    return () => cancelAnimationFrame(raf);
  }, [selectedTripId]);
  const refreshMut = useMutation({
    mutationFn: () => {
      scanStatusAtTap.current = serverScanStatus;
      return api.refreshFromEmail({ tripId: null });
    },
    onSuccess: (r) => {
      // A refusal (“A scan is already running…”) stays until the status moves.
      setScanMsg(r.started ? null : r.message);
      if (r.started) scanStatusAtTap.current = null;
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
    onError: () => setScanMsg(tr("The sync could not start. Please try again in a moment.", "同步启动失败，请稍后重试。")),
  });
  const scanRunning = dash.data?.scan?.state === "running";
  const openReminder = (r: Reminder) => {
    setTripFocus((prev) => ({ seq: (prev?.seq ?? 0) + 1, reminder: r }));
    navigate(r.tripId);
  };

  const today = useToday();
  const trips = dash.data?.trips ?? [];
  // Still showing the copy restored from this device (no fresh load yet).
  const showingSaved = restoredAt != null && dash.dataUpdatedAt <= restoredAt;
  // Opening the app during a trip lands straight in that trip, today's panel
  // on top. Decided on the first dashboard data (set during render so the
  // home list never flashes first) and, if that was the saved copy, once
  // more on the first fresh load; “Home” then stays on the list.
  if (dash.data && (autoOpen === "pending" || (autoOpen === "saved" && !showingSaved))) {
    setAutoOpen(showingSaved ? "saved" : "done");
    if (selectedTripId == null && !userNavigated) {
      const ongoing = pickOngoingTrip(dash.data.trips, today);
      if (ongoing) setSelectedTripId(ongoing.id);
    }
  }
  // What a scan saved without asking is announced on top of the list for a
  // day, with its undo; after that it is just the last import, below.
  const lastImport = dash.data?.lastImport ?? null;
  const freshAuto = lastImport != null && lastImport.auto === true && !lastImport.undone && Date.now() - Date.parse(lastImport.createdAt) < 86_400_000;
  const selectedTrip = selectedTripId != null ? trips.find((t) => t.id === selectedTripId) : undefined;
  const deleteTarget = deleteTargetId != null ? trips.find((t) => t.id === deleteTargetId) : undefined;
  const requestDelete = (tripId: number) => { setDeleteNotice(null); setDeleteTargetId(tripId); };
  const sortedTrips = useMemo(() => [...trips].sort((a, b) => (a.startDate < b.startDate ? -1 : 1)), [trips]);
  const upcomingTrips = sortedTrips.filter((t) => t.endDate >= today);
  const pastTrips = sortedTrips.filter((t) => t.endDate < today).reverse();
  const weathers = dash.data?.weathers ?? [];
  // Offline copies are kept for trips under way or starting within 3 days:
  // the dashboard after every successful load (never the restored copy
  // itself), their guides, and their voucher originals.
  const offlineTripIds = useMemo(
    () => new Set((dash.data?.trips ?? []).filter((t) => t.endDate >= today && t.startDate <= addDaysYmd(today, 3)).map((t) => t.id)),
    [dash.data, today],
  );
  const offlineTripIdsRef = useRef(offlineTripIds);
  offlineTripIdsRef.current = offlineTripIds;
  useEffect(() => {
    if (!dash.data || showingSaved) return;
    saveDashboard(dash.data);
    pruneSavedGuides(offlineTripIds);
    const wanted = dash.data.trips
      .filter((t) => offlineTripIds.has(t.id))
      .flatMap((t) => t.segments.flatMap((sg) => sg.vouchers))
      .flatMap((v) => (v.url ? [{ id: v.id, url: v.url }] : []));
    const timer = window.setTimeout(() => void syncVoucherCache(wanted), 1500);
    return () => window.clearTimeout(timer);
    // Runs once per fresh dashboard load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dash.dataUpdatedAt]);
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "success" || event.action.manual) return;
        const [k, id] = event.query.queryKey as [unknown, unknown];
        if (k === "guide" && typeof id === "number" && offlineTripIdsRef.current.has(id)) saveGuide(id, event.query.state.data);
      }),
    [queryClient],
  );
  const weatherFor = (tripId: number): Weather | null => weathers.find((w) => w.tripId === tripId) ?? (dash.data?.weather?.tripId === tripId ? dash.data.weather : null);

  const handleImported = (tripId: number, created: boolean) => {
    // A brand-new trip (or a match to a different trip) is worth opening so
    // the user sees where the material landed; same-trip fills stay put.
    if (created || (selectedTripId != null && tripId !== selectedTripId) || selectedTripId == null) {
      navigate(tripId);
    }
  };

  return (
    <div key={locale().lang} className="min-h-screen overflow-x-clip" style={{ background: "var(--bg)" }}>
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-5 pt-2">
        {dash.isPending && <p className="py-16 text-center text-sm" style={{ color: "var(--dim)" }}>{tr("Getting your trips ready…", "正在整理你的行程…")}</p>}
        {dash.isError && !dash.data && (
          <div className="py-16 text-center">
            <p className="text-sm" style={{ color: "var(--danger)" }}>{tr("Your trips could not be loaded.", "行程加载失败。")}</p>
            <button type="button" aria-label={tr("Try loading again", "重试加载")} onClick={() => dash.refetch()} className="mt-3 h-8 rounded-lg border px-3.5 text-[13px]" style={{ borderColor: "var(--border)", color: "var(--text)" }}>{tr("Try again", "重试")}</button>
          </div>
        )}
        {/* The saved copy is on screen while the fresh load is still running:
            say so, so a days-old copy never passes for current. */}
        {dash.data && showingSaved && restoredAt != null && !dash.isError && dash.fetchStatus !== "paused" && (
          <p className="mb-2 mt-1 text-center text-xs" style={{ color: "var(--dim)" }} role="status">
            {tr(`Updating · showing the trips saved on this device at ${fmtFetched(new Date(restoredAt).toISOString())}`, `正在更新 · 先显示 ${fmtFetched(new Date(restoredAt).toISOString())} 存在本机的行程`)}
          </p>
        )}
        {/* A failed background refresh keeps the loaded trips on screen. */}
        {dash.data && (dash.isError || dash.fetchStatus === "paused") && (
          <p className="mb-2 mt-1 flex flex-wrap items-center justify-center gap-2 text-xs" style={{ color: "var(--danger)" }} role="status">
            <span>
              {showingSaved && restoredAt != null
                ? tr(`No connection. Showing the trips saved on this device at ${fmtFetched(new Date(restoredAt).toISOString())}; vouchers open offline.`, `网络不可用，显示的是 ${fmtFetched(new Date(restoredAt).toISOString())} 存在本机的行程，凭证可离线打开。`)
                : tr("Your trips could not be refreshed; this is what was loaded last time.", "行程刷新失败，显示的是上次加载的内容。")}
            </span>
            <button type="button" aria-label={tr("Try refreshing again", "重试刷新行程")} onClick={() => dash.refetch()} className="underline">{tr("Try again", "重试")}</button>
          </p>
        )}

        {dash.data && trips.length === 0 && (
          <div className="page-enter py-16 text-center">
            <h1 className="font-display text-3xl font-bold" style={{ color: "var(--text)" }}>{tr("No trips yet", "暂无行程")}</h1>
            <p className="mx-auto mt-2 max-w-sm text-sm" style={{ color: "var(--dim)" }}>
              {tr("Scan your email, or create a trip and paste text / upload screenshots.", "检索邮件，或新建行程并粘贴文本 / 上传截图补充录入。")}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button type="button" aria-label={tr("Scan email for trips", "检索邮件查找行程")} onClick={() => refreshMut.mutate()} disabled={refreshMut.isPending || scanRunning} className="h-8 rounded-lg px-3.5 text-[13px] font-semibold disabled:opacity-70" style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}>
                {refreshMut.isPending ? tr("Starting…", "正在启动检索…") : scanRunning ? tr("Scanning…", "检索进行中…") : tr("Scan email", "检索邮件")}
              </button>
              <button type="button" aria-label={tr("New trip", "新建行程")} aria-expanded={showNewImport} onClick={() => setShowNewImport((v) => !v)} className="inline-flex h-8 items-center rounded-lg border px-3 text-[13px] font-medium" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
                {tr("+ New trip", "＋ 新建行程")}
              </button>
            </div>
            {/* With no trip yet this is the whole app: a scan's progress, its
                preview to confirm and the last import (with undo) must all
                be here, or a first scan would end nowhere. */}
            <div className="mx-auto mt-3 flex max-w-sm justify-center">
              <ScanStatus scan={dash.data.scan} refreshStatus={dash.data.refreshStatus} localMsg={scanMsg} />
            </div>
            <div className="text-left">
              <ImportSafetyPanel preview={dash.data.scanPreview} lastImport={dash.data.lastImport} />
            </div>
            {showNewImport && (
              <div className="mt-6 text-left">
                <NewTripChooser trips={trips} onImported={handleImported} />
              </div>
            )}
            {settings && <div className="mx-auto mt-8 max-w-md"><SettingsPanel settings={settings} app={dash.data?.app} /></div>}
          </div>
        )}

        {dash.data && trips.length > 0 && selectedTrip && (
          <div key={`trip-${selectedTrip.id}`} className="page-enter">
            <TripDetail
              trip={selectedTrip}
              allTrips={trips}
              weather={weatherFor(selectedTrip.id)}
              today={today}
              onBack={() => navigate(null)}
              onImported={handleImported}
              onRequestDelete={() => requestDelete(selectedTrip.id)}
              onOpenTrip={(tripId) => navigate(tripId)}
              preview={dash.data.scanPreview}
              reminders={(dash.data.reminders ?? []).filter((r) => r.tripId === selectedTrip.id)}
              focus={tripFocus && tripFocus.reminder.tripId === selectedTrip.id ? tripFocus : null}
              onFocusHandled={() => setTripFocus(null)}
              autoSaved={lastImport?.auto && !lastImport.undone ? { id: lastImport.id, text: dash.data.refreshStatus ?? "" } : null}
            />
          </div>
        )}

        {dash.data && trips.length > 0 && !selectedTrip && (
          <div key="home" className="page-enter">
            <header className="pt-5">
              <div className="mag-rule-double pt-3" aria-hidden="true" />
              <div className="mt-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <p className="mag-kicker" style={{ color: "var(--gold-dark)" }}>{tr("Travel Journal", "旅行手记 · Travel Journal")}</p>
                <p className="tnum text-xs" style={{ color: "var(--dim)" }}>{today}</p>
              </div>
              <h1 className="font-display mt-3 text-[42px] font-bold leading-[1.05]" style={{ color: "var(--text)" }}>{tr("My trips", "我的旅行")}</h1>
              <p className="font-display mt-2 text-[17px] italic leading-relaxed" style={{ color: "var(--dim)" }}>
                {tr(`${trips.length} trip${plural(trips.length)}${upcomingTrips.length > 0 ? ` · next one ${upcomingTrips[0]!.startDate}` : ""}`, `共 ${trips.length} 个行程${upcomingTrips.length > 0 ? ` · 下个行程 ${upcomingTrips[0]!.startDate}` : ""}`)}
              </p>
              <div className="mag-rule-gold mt-4" aria-hidden="true" />
              <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 border-y py-2.5 text-xs" style={{ borderColor: "var(--border)", color: "var(--dim)", letterSpacing: "0.14em" }}>
                <span>{tr(`${upcomingTrips.length} upcoming / ongoing`, `即将出发 / 进行中 ${upcomingTrips.length} 趟`)}</span>
                <span>{tr(`${pastTrips.length} past`, `已结束 ${pastTrips.length} 趟`)}</span>
                <span>{tr("Email scan · new confirmations are sorted into trips automatically", "邮箱扫描 · 新确认自动归入行程")}</span>
              </div>
            </header>

            {/* A pending scan preview needs a decision: it stays on top. */}
            <ImportSafetyPanel preview={dash.data.scanPreview} lastImport={freshAuto ? lastImport : null} />

            <ReminderPanel reminders={dash.data.reminders ?? []} onOpen={openReminder} />

            <section aria-label={tr("Trips", "旅行列表")} className="mt-10">
              <p className="mag-kicker" style={{ color: "var(--gold-dark)" }}>{tr("Contents", "目录 · Contents")}</p>
              <h2 className="font-display mt-1.5 text-2xl font-bold" style={{ color: "var(--text)" }}>{pastTrips.length > 0 ? tr("Upcoming / ongoing", "即将出发 / 进行中") : tr("All trips", "全部行程")}<span className="mag-latin ml-3 align-baseline text-[15px] font-medium" style={{ color: "var(--dim)" }}>Upcoming Journeys</span></h2>
              <div className="mag-rule-gold mt-3" aria-hidden="true" />
              <div className="mt-4 space-y-4">
                {upcomingTrips.map((t, i) => (
                  <TripCard key={t.id} trip={t} today={today} index={i} featured={i === 0} onOpen={() => navigate(t.id)} onRequestDelete={() => requestDelete(t.id)} />
                ))}
                {upcomingTrips.length === 0 && <p className="text-sm" style={{ color: "var(--dim)" }}>{tr("No upcoming or ongoing trips.", "暂无进行中或待出发的行程。")}</p>}
              </div>
            </section>

            {upcomingTrips.length > 0 && (
              <EditorPicks trip={upcomingTrips[0]!} onOpen={() => navigate(upcomingTrips[0]!.id)} />
            )}

            {pastTrips.length > 0 && (
              <CollapsibleSection
                compact
                hairline
                title={tr("Past trips", "已结束行程")}
                ariaLabel={tr("Past trips", "已结束行程")}
                open={listSections["pastTrips"] === true}
                onToggle={() => setListSectionExpanded("pastTrips", listSections["pastTrips"] !== true)}
                extra={<span className="tnum shrink-0 text-xs" style={{ color: "var(--dim)" }}>{tr(`${pastTrips.length} trip${plural(pastTrips.length)}`, `${pastTrips.length} 个行程`)}</span>}
              >
                <div className="mt-2 space-y-3">
                  {pastTrips.map((t, i) => (
                    <TripCard key={t.id} trip={t} today={today} index={i} onOpen={() => navigate(t.id)} onRequestDelete={() => requestDelete(t.id)} />
                  ))}
                </div>
              </CollapsibleSection>
            )}

            {/* Tools: mail scan, last import (undo), new trip, map app — kept
                below the trips so the list is what the home shows first. */}
            <section aria-label={tr("Tools", "工具")} className="mt-8 border-t pt-4" style={{ borderColor: "color-mix(in srgb, var(--text) 13%, transparent)" }}>
              <p className="mag-kicker" style={{ color: "var(--gold-dark)" }}>{tr("Tools", "工具 · Tools")}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label={tr("Scan email again", "重新检索邮件")}
                  onClick={() => refreshMut.mutate()}
                  disabled={refreshMut.isPending || scanRunning}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-70"
                  style={{ background: "var(--btn-bg)", color: "var(--btn-fg)" }}
                >
                  <Icon d={PATHS.refresh} size={15} /> {refreshMut.isPending ? tr("Starting…", "正在启动检索…") : scanRunning ? tr("Scanning…", "检索进行中…") : tr("Scan email again", "重新检索邮件")}
                </button>
                <ScanStatus scan={dash.data.scan} refreshStatus={dash.data.refreshStatus} localMsg={scanMsg} />
              </div>
              <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>{settings?.autoSave
                ? tr("New bookings are saved automatically · existing ones change only when an email reports a change or cancellation", "新预订自动保存 · 已有预订只在邮件显示改期或取消时才会变动")
                : tr("Nothing is saved until you confirm the preview · existing bookings change only when an email reports a change or cancellation", "预览确认后写入 · 已有预订只在邮件显示改期或取消时才会变动")}</p>
              <ImportSafetyPanel preview={null} lastImport={freshAuto ? null : lastImport} />
              <div className="mt-5 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  aria-label={tr("New trip", "新建行程")}
                  aria-expanded={showNewImport}
                  onClick={() => setShowNewImport((v) => !v)}
                  className="inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[13px] font-medium"
                  style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}
                >
                  <Icon d={PATHS.plus} size={15} />{tr(" New trip", " 新建行程")}
                </button>
                <span className="text-xs" style={{ color: "var(--dim)" }}>{tr("For creating a new trip · to add to an existing one, open that trip", "新建行程时使用 · 补充已有行程请进入对应行程详情")}</span>
              </div>
              {showNewImport && <NewTripChooser trips={trips} onImported={handleImported} />}
              <div className="mt-4">
                <NavAppPicker />
              </div>
              {settings && (
                <div className="mt-4">
                  <button type="button" aria-label={tr("Settings", "设置")} aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)} className="inline-flex h-8 items-center gap-1 rounded-lg border px-3 text-[13px] font-medium" style={{ borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" }}>
                    {tr("Settings · Language", "设置 · Language")}
                  </button>
                  {showSettings && <SettingsPanel settings={settings} app={dash.data.app} />}
                </div>
              )}
            </section>

            <div className="mt-6 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 pt-2.5 text-[11px]" style={{ borderTop: "1px solid color-mix(in srgb, var(--text) 13%, transparent)", color: "var(--dim)", letterSpacing: "0.1em" }}>
              <span>{tr("Trip Organizer", "行囊 · 旅行手记")}</span>
              <span className="tnum">{today}</span>
            </div>
          </div>
        )}

        {deleteNotice && !selectedTrip && (
          <p className="mt-4 flex items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm" style={{ background: "var(--accent-soft)", color: "var(--text)" }} role="status">
            <span>{deleteNotice}</span>
            <button
              type="button"
              aria-label={tr("Close the message", "关闭删除完成提示")}
              onClick={() => setDeleteNotice(null)}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
              style={{ color: "var(--dim)" }}
            >
              <Icon d={PATHS.x} size={14} />
            </button>
          </p>
        )}

        {deleteTarget && (
          <DeleteTripDialog
            trip={deleteTarget}
            onClose={() => setDeleteTargetId(null)}
            onDeleted={(title) => {
              setDeleteTargetId(null);
              navigate(null);
              setDeleteNotice(tr(`“${title}” deleted`, `已删除『${title}』`));
            }}
          />
        )}
      </main>
    </div>
  );
}

// Tools around a trip that are not the itinerary itself: what needs
// attention (reminders, a booking an email changed or cancelled), where a
// booking came from, and editing by hand (rename the trip; edit, move or
// restore a booking).
import { useEffect, useId, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { Icon, PATHS } from "./icons";
import { BOOKING_TYPE_OPTIONS, CAT_COLORS, isBookingType, segCat, segIconD, segTypeLabel, type BookingType } from "./segment-kind";
import { monthDayTime, plural, tr } from "./i18n";

const FIELDS = actionFields<typeof Actions>();

type Dashboard = ApiResponse<typeof api, "getDashboard">;
type Trip = Dashboard["trips"][number];
type Segment = Trip["segments"][number];
/** A "missing booking" card's title without its suffix, in either language. */
export function missingWhat(title: string): string {
  return title.replace(/\s*·\s*(?:(?:交通|返程|住宿)待补|(?:transport|way home|stay) missing)\s*$/, "").replace(/^(?:住宿待补|stay missing)$/, tr("stay", "住宿"));
}

export type Reminder = Dashboard["reminders"][number];
export type ScanHealth = Dashboard["scan"];

const inputCls = "mt-1 w-full rounded-lg border px-3 py-2 text-sm";
const inputStyle = { borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" } as const;
const labelCls = "break-words text-sm font-medium";
const ghostBtn = "inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium disabled:opacity-60";
const ghostStyle = { borderColor: "var(--border)", color: "var(--text)", background: "var(--surface)" } as const;
const primaryBtn = "inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60";
const primaryStyle = { background: "var(--accent)", color: "var(--accent-fg)" } as const;

function useDashboardRefresh(): () => Promise<void> {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: ["dashboard"] });
}

/** "May 22 08:12" in the phone's own time zone. */
export function fmtMoment(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return monthDayTime(d);
}

// ---------- where a booking came from ----------

// A Gmail message id is a hex string; anything else (an id from another
// source, a made-up one) gets no link.
function gmailUrl(messageId: string | null | undefined): string | null {
  const id = (messageId ?? "").trim();
  return /^[0-9a-f]{10,}$/i.test(id) ? `https://mail.google.com/mail/u/0/#all/${id}` : null;
}

// Sender, subject and send time of the email a booking was read from — so a
// preview entry can be judged by its source before it is confirmed, and a
// stored booking traced back to its confirmation.
export function SourceLine({ sender, subject, sentAt, messageId, what }: { sender: string | null; subject: string | null; sentAt: string | null; messageId: string | null; what: string }) {
  const url = gmailUrl(messageId);
  const when = fmtMoment(sentAt);
  if (!sender && !subject && !url) return null;
  return (
    <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
      <span className="inline-flex shrink-0 items-center gap-1">
        <Icon d={PATHS.mail} size={12} />{tr(" Source", " 来源")}
      </span>
      {sender && <span className="min-w-0 break-all">{sender}</span>}
      {subject && <span className="min-w-0 break-words">{tr(`“${subject}”`, `「${subject}」`)}</span>}
      {when && <span className="tnum shrink-0">{when}</span>}
      {url && (
        <a href={url} target="_blank" rel="noopener" aria-label={tr(`Open the original email in Gmail: ${what}`, `在 Gmail 中打开原邮件：${what}`)} className="shrink-0 underline" style={{ color: "var(--accent)" }}>
          {tr("Open email", "打开原邮件")}
        </a>
      )}
    </p>
  );
}

// ---------- reminders ----------

const URGENCY: Record<string, { label: string; bg: string; fg: string }> = {
  overdue: { get label() { return tr("Overdue", "已到期"); }, bg: "var(--danger)", fg: "var(--danger-fg)" },
  today: { get label() { return tr("Today", "今天"); }, bg: "var(--accent)", fg: "var(--accent-fg)" },
  soon: { get label() { return tr("Within 3 days", "3 天内"); }, bg: "var(--accent-soft)", fg: "var(--accent)" },
  later: { get label() { return tr("Within 2 weeks", "两周内"); }, bg: "var(--surface-alt)", fg: "var(--dim)" },
};

const REMINDER_ICON: Record<string, string> = {
  change: PATHS.swap,
  cancelled: PATHS.x,
  deadline: PATHS.clock,
  prepare: PATHS.listCheck,
  weather: PATHS.cloud,
  gap: PATHS.alert,
  plan: PATHS.calendar,
  departure: PATHS.plane,
};

function ReminderRow({ reminder, showTrip, divider, onOpen }: { reminder: Reminder; showTrip: boolean; divider: boolean; onOpen: (r: Reminder) => void }) {
  const u = URGENCY[reminder.urgency] ?? URGENCY["later"]!;
  const problem = reminder.kind === "change" || reminder.kind === "cancelled" || reminder.kind === "gap";
  return (
    <li style={divider ? { borderTop: "1px solid var(--border)" } : undefined}>
      <button
        type="button"
        aria-label={tr(`${u.label}: ${reminder.title}${showTrip ? ` (${reminder.tripTitle})` : ""}, open to view`, `${u.label}：${reminder.title}${showTrip ? `（${reminder.tripTitle}）` : ""}，打开查看`)}
        onClick={() => onOpen(reminder)}
        className="flex min-h-[44px] w-full items-start gap-3 px-4 py-2.5 text-left"
      >
        <span className="mt-0.5 shrink-0" style={{ color: problem ? "var(--danger)" : "var(--dim)" }}>
          <Icon d={REMINDER_ICON[reminder.kind] ?? PATHS.bell} size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium leading-snug" style={{ color: "var(--text)" }}>{reminder.title}</span>
          <span className="tnum mt-0.5 block break-words text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {[reminder.detail, showTrip ? reminder.tripTitle : ""].filter(Boolean).join(" · ")}
          </span>
        </span>
        <span className="mt-0.5 shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold" style={{ background: u.bg, color: u.fg }}>{u.label}</span>
      </button>
    </li>
  );
}

// Reminders on the home page: what is due or changed across every trip that
// is not over. Hidden when there is nothing — it never takes up the page
// just to say so.
export function ReminderPanel({ reminders, onOpen }: { reminders: Reminder[]; onOpen: (r: Reminder) => void }) {
  const [showAll, setShowAll] = useState(false);
  if (reminders.length === 0) return null;
  const LIMIT = 5;
  const shown = showAll ? reminders : reminders.slice(0, LIMIT);
  const urgent = reminders.filter((r) => r.urgency === "overdue" || r.urgency === "today").length;
  return (
    <section aria-label={tr("Upcoming reminders", "近期提醒")} className="mt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="mag-kicker" style={{ color: "var(--gold-dark)" }}>{tr("Reminders", "提醒 · Reminders")}</p>
        <p className="tnum text-xs" style={{ color: urgent > 0 ? "var(--danger)" : "var(--dim)" }}>
          {urgent > 0 ? tr(`${urgent} to handle today`, `${urgent} 件今天要处理`) : tr(`${reminders.length} coming up`, `${reminders.length} 件近期事项`)}
        </p>
      </div>
      <ul className="mt-2 overflow-hidden rounded-[var(--radius)] border" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
        {shown.map((r, i) => (
          <ReminderRow key={r.key} reminder={r} showTrip divider={i > 0} onOpen={onOpen} />
        ))}
      </ul>
      {reminders.length > LIMIT && (
        <button
          type="button"
          aria-expanded={showAll}
          aria-label={showAll ? tr("Collapse reminders", "收起提醒") : tr(`Show the other ${reminders.length - LIMIT} reminder${plural(reminders.length - LIMIT)}`, `显示其余 ${reminders.length - LIMIT} 条提醒`)}
          onClick={() => setShowAll((v) => !v)}
          className="mt-2 inline-flex h-8 items-center rounded-lg px-2 text-[13px] font-medium"
          style={{ color: "var(--accent)" }}
        >
          {showAll ? tr("Collapse", "收起") : tr(`${reminders.length - LIMIT} more`, `其余 ${reminders.length - LIMIT} 条`)}
        </button>
      )}
    </section>
  );
}

// At the top of a trip: bookings an email changed or cancelled that the
// user has not looked at yet. Everything else about the trip is already on
// the page below.
export function TripAlerts({ reminders, onOpen }: { reminders: Reminder[]; onOpen: (r: Reminder) => void }) {
  const alerts = reminders.filter((r) => r.kind === "change" || r.kind === "cancelled");
  if (alerts.length === 0) return null;
  return (
    <section aria-label={tr("Changed bookings", "预订变更提醒")} className="mt-3 overflow-hidden rounded-[var(--radius)] border" style={{ borderColor: "var(--danger)", background: "var(--danger-soft)" }}>
      <p className="flex items-center gap-1.5 px-4 pt-3 text-sm font-semibold" style={{ color: "var(--danger)" }}>
        <Icon d={PATHS.alert} size={15} />{tr(` Bookings changed by email: ${alerts.length}`, ` 邮件显示有 ${alerts.length} 个预订发生了变化`)}
      </p>
      <ul className="mt-1">
        {alerts.map((r) => (
          <ReminderRow key={r.key} reminder={r} showTrip={false} divider={false} onOpen={onOpen} />
        ))}
      </ul>
    </section>
  );
}

// ---------- mailbox scan status ----------

// The line beside “Scan email again”: whether a scan is running (and since when),
// what the last one concluded, when one last succeeded, and anything wrong
// — so "is the daily scan actually working?" can be answered by looking.
export function ScanStatus({ scan, refreshStatus, localMsg }: { scan: ScanHealth | undefined; refreshStatus: string | null; localMsg: string | null }) {
  const startedAt = scan?.startedAt ? new Date(scan.startedAt).getTime() : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (scan?.state !== "running") return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [scan?.state, scan?.startedAt]);
  const minutes = startedAt != null ? Math.max(0, Math.floor((now - startedAt) / 60_000)) : 0;
  const running = scan?.state === "running";
  // A run that stopped answering is described by the problem line below;
  // the stored “Scanning…” would contradict it.
  const stalled = scan?.state === "stalled";
  const main = localMsg ?? (running ? tr(`${scan?.label ?? "Scan email"} in progress${minutes > 0 ? ` (started ${minutes} min ago)` : ""}…`, `${scan?.label ?? "检索邮件"}进行中${minutes > 0 ? `（${minutes} 分钟前开始）` : ""}…`) : stalled ? "" : (refreshStatus ?? ""));
  const lastOk = fmtMoment(scan?.lastOkAt);
  return (
    <div className="min-w-0 flex-1 basis-56 text-xs leading-relaxed" role="status">
      {main && <p style={{ color: "var(--dim)" }}>{main}</p>}
      {scan?.problem && (
        <p className="mt-0.5 flex items-start gap-1 font-medium" style={{ color: "var(--danger)" }}>
          <span className="mt-0.5 shrink-0"><Icon d={PATHS.alert} size={12} /></span>
          <span className="min-w-0 break-words">{scan.problem}</span>
        </p>
      )}
      {lastOk && <p className="tnum mt-0.5" style={{ color: "var(--dim)" }}>{tr(`Last scan finished: ${lastOk}`, `上次检索完成：${lastOk}`)}</p>}
    </div>
  );
}

// ---------- a booking an email changed ----------

export function ChangeNotice({ seg }: { seg: Segment }) {
  const refresh = useDashboardRefresh();
  const ackMut = useMutation({ mutationFn: () => api.acknowledgeSegmentChange({ segmentId: seg.id }), onSuccess: refresh });
  const cancelMut = useMutation({ mutationFn: () => api.markSegmentCancelled({ segmentId: seg.id }), onSuccess: refresh });
  if (!seg.changePending || !seg.changeNote) return null;
  // One of the two numbers this booking is known under was cancelled and the
  // card was kept: the user says which it is.
  const keptAfterCancellation = /这一段也已取消|This one is canceled too/.test(seg.changeNote);
  const busy = ackMut.isPending || cancelMut.isPending;
  return (
    <div className="mt-2 rounded-lg border px-3 py-2" style={{ borderColor: "var(--danger)", background: "var(--danger-soft)" }} role="status">
      <p className="flex items-start gap-1.5 text-sm font-semibold" style={{ color: "var(--danger)" }}>
        <span className="mt-0.5 shrink-0"><Icon d={PATHS.swap} size={15} /></span>
        <span>{keptAfterCancellation ? tr("Please check this booking", "请核对这段预订") : tr("Booking changed", "预订有变")}</span>
      </p>
      <p className="tnum mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>{seg.changeNote}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" aria-label={keptAfterCancellation ? tr(`${seg.title} is still valid`, `${seg.title} 仍然有效`) : tr(`Got it: changes to ${seg.title}`, `已知晓 ${seg.title} 的变更`)} onClick={() => ackMut.mutate()} disabled={busy} className={ghostBtn} style={ghostStyle}>
          <Icon d={PATHS.check} size={14} /> {ackMut.isPending ? tr("Saving…", "正在保存…") : keptAfterCancellation ? tr("Still valid", "仍然有效") : tr("Got it", "知道了")}
        </button>
        {keptAfterCancellation && (
          <button type="button" aria-label={tr(`${seg.title}: this one is canceled too`, `${seg.title} 这一段也已取消`)} onClick={() => cancelMut.mutate()} disabled={busy} className={ghostBtn} style={{ ...ghostStyle, color: "var(--danger)" }}>
            {cancelMut.isPending ? tr("Saving…", "正在保存…") : tr("This one is canceled too", "这一段也已取消")}
          </button>
        )}
      </div>
    </div>
  );
}

// ---------- cancelled bookings ----------

// Bookings a later email cancelled. They are out of the itinerary, the
// totals and the calendar, and listed here so the user can see what went
// and put one back if the cancellation was wrong.
export function CancelledBookings({ trip }: { trip: Trip }) {
  const refresh = useDashboardRefresh();
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const ackMut = useMutation({ mutationFn: (segmentId: number) => api.acknowledgeSegmentChange({ segmentId }), onSuccess: refresh });
  const restoreMut = useMutation({
    mutationFn: (segmentId: number) => api.restoreCancelledSegment({ segmentId }),
    onSuccess: (r) => { setMsg(r.ok ? tr("Restored as a valid booking.", "已恢复为有效预订。") : tr("Could not restore it. Please refresh and try again.", "恢复失败，请刷新后重试。")); return refresh(); },
    onError: () => setMsg(tr("Could not restore it. Please try again in a moment.", "恢复失败，请稍后重试。")),
  });
  const deleteMut = useMutation({
    mutationFn: (segmentId: number) => api.deleteSegment({ segmentId }),
    onSuccess: () => { setConfirmId(null); return refresh(); },
    onError: () => setMsg(tr("Could not delete it. Please try again in a moment.", "删除失败，请稍后重试。")),
  });
  const list = trip.cancelledSegments;
  if (list.length === 0) return msg ? <p className="mt-3 text-sm" style={{ color: "var(--dim)" }} role="status">{msg}</p> : null;
  const busy = restoreMut.isPending || deleteMut.isPending;
  return (
    <div id={`cancelled-${trip.id}`} className="jump-target mt-5" aria-label={tr("Canceled bookings", "已取消的预订")}>
      <h3 className="border-b pb-1.5 text-sm font-semibold" style={{ color: "var(--text)", borderColor: "var(--border)" }}>
        {tr("Canceled bookings", "已取消的预订")}<span className="tnum ml-2 text-xs font-normal" style={{ color: "var(--dim)" }}>{tr(`${list.length} · not counted in the trip or its costs`, `${list.length} 个 · 不计入行程与费用`)}</span>
      </h3>
      <ul className="mt-2 space-y-2">
        {list.map((seg) => (
          <li key={seg.id} id={`seg-${seg.id}`} className="jump-target rounded-[var(--radius)] border border-dashed px-4 py-3" style={{ borderColor: "var(--border)", background: "var(--surface-alt)" }}>
            <p className="flex flex-wrap items-center gap-2 text-xs font-bold" style={{ color: "var(--dim)", letterSpacing: "0.14em" }}>
              <span style={{ color: CAT_COLORS[segCat(seg)].fg }}><Icon d={segIconD(seg)} size={14} /></span>
              {segTypeLabel(seg.type)}
              <span className="rounded-full px-2 py-0.5 text-[11px]" style={{ background: "var(--danger-soft)", color: "var(--danger)", letterSpacing: "normal" }}>{tr("Canceled", "已取消")}</span>
            </p>
            <p className="font-display mt-1 break-words text-lg font-bold leading-snug line-through" style={{ color: "var(--dim)" }}>{seg.title}</p>
            <p className="tnum mt-0.5 break-words text-sm" style={{ color: "var(--dim)" }}>
              {[seg.dateLabel, seg.bookingRef ? tr(`Ref ${seg.bookingRef}`, `预订号 ${seg.bookingRef}`) : ""].filter(Boolean).join(" · ")}
            </p>
            {seg.changeNote && <p className="mt-1 break-words text-sm leading-relaxed" style={{ color: "var(--text)" }}>{seg.changeNote}</p>}
            <SourceLine sender={seg.sourceSender} subject={seg.sourceSubject} sentAt={seg.sourceDate} messageId={seg.sourceMessageId} what={seg.title} />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {seg.changePending && (
                <button type="button" aria-label={tr(`Got it: ${seg.title} is canceled`, `已知晓 ${seg.title} 已取消`)} onClick={() => ackMut.mutate(seg.id)} disabled={ackMut.isPending} className={ghostBtn} style={ghostStyle}>
                  <Icon d={PATHS.check} size={14} />{tr(" Got it", " 知道了")}
                </button>
              )}
              <button type="button" aria-label={tr(`Restore ${seg.title} as a valid booking`, `把 ${seg.title} 恢复为有效预订`)} onClick={() => restoreMut.mutate(seg.id)} disabled={busy} className={ghostBtn} style={ghostStyle}>
                <Icon d={PATHS.undo} size={14} />{tr(" Not canceled, restore", " 其实没取消，恢复")}
              </button>
              {confirmId !== seg.id ? (
                <button type="button" aria-label={tr(`Delete canceled ${seg.title}`, `删除已取消的 ${seg.title}`)} onClick={() => setConfirmId(seg.id)} disabled={busy} className="inline-flex h-8 items-center gap-1 rounded-lg px-2 text-[13px] font-medium disabled:opacity-60" style={{ color: "var(--danger)" }}>
                  <Icon d={PATHS.trash} size={14} />{tr(" Delete", " 删除")}
                </button>
              ) : (
                <span className="inline-flex flex-wrap items-center gap-2" role="alertdialog" aria-label={tr("Confirm deleting the canceled booking", "确认删除已取消的预订")}>
                  <span className="text-[13px]" style={{ color: "var(--danger)" }}>{tr("Delete it together with its vouchers?", "连同凭证一起删除？")}</span>
                  <button type="button" aria-label={tr(`Confirm deleting ${seg.title}`, `确认删除 ${seg.title}`)} onClick={() => deleteMut.mutate(seg.id)} disabled={busy} className="h-8 rounded-lg px-3 text-[13px] font-semibold disabled:opacity-60" style={{ background: "var(--danger)", color: "var(--danger-fg)" }}>
                    {deleteMut.isPending ? tr("Deleting…", "正在删除…") : tr("Delete", "确认删除")}
                  </button>
                  <button type="button" aria-label={tr("Keep it", "取消删除")} onClick={() => setConfirmId(null)} className={ghostBtn} style={ghostStyle}>{tr("Cancel", "取消")}</button>
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
      {msg && <p className="mt-2 text-sm" style={{ color: "var(--dim)" }} role="status">{msg}</p>}
    </div>
  );
}

// ---------- editing a booking by hand ----------

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={labelCls} style={{ color: "var(--text)" }}>{label}</label>
      {children}
    </div>
  );
}

// Correct what a scan read wrong, or what changed without an email: type,
// name, times, address, reference, price, details. The card's time labels
// follow the new times (the server rewrites them).
export function SegmentEditForm({ seg, onClose }: { seg: Segment; onClose: () => void }) {
  const refresh = useDashboardRefresh();
  const uid = useId();
  const [type, setType] = useState<BookingType>(isBookingType(seg.type) ? seg.type : "manual");
  const [title, setTitle] = useState(seg.title);
  const [subtitle, setSubtitle] = useState(seg.subtitle);
  const [startDate, setStartDate] = useState(seg.startAt.slice(0, 10));
  const [startTime, setStartTime] = useState(seg.startAt.slice(11, 16));
  const [endDate, setEndDate] = useState(seg.endAt ? seg.endAt.slice(0, 10) : "");
  const [endTime, setEndTime] = useState(seg.endAt ? seg.endAt.slice(11, 16) : "");
  const [address, setAddress] = useState(seg.address ?? "");
  const [bookingRef, setBookingRef] = useState(seg.bookingRef ?? "");
  const [provider, setProvider] = useState(seg.provider);
  const [priceText, setPriceText] = useState(seg.priceText ?? "");
  const [detailText, setDetailText] = useState(seg.detailText);
  const [error, setError] = useState<string | null>(null);
  const saveMut = useMutation({
    mutationFn: () =>
      api.updateSegment({ segmentId: seg.id, type, title: title.trim(), subtitle, startDate, startTime, endDate, endTime, address, bookingRef, provider, priceText, detailText }),
    onSuccess: async (r) => {
      if (!r.ok) { setError(r.message); return; }
      await refresh();
      onClose();
    },
    onError: () => setError(tr("Could not save. Please check what you entered and try again.", "保存失败，请检查填写的内容后重试。")),
  });
  const isStay = type === "hotel";
  const submit = () => {
    if (!title.trim()) return setError(tr("Please enter a name.", "请填写名称。"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return setError(tr("Please choose a start date.", "请选择开始日期。"));
    if (endTime && !endDate) return setError(tr("You entered an end time, so please choose an end date too.", "填写了结束时间，请同时选择结束日期。"));
    if (endDate && (endDate < startDate || (endDate === startDate && startTime && endTime && endTime < startTime))) return setError(tr("The end is before the start. Please check.", "结束时间早于开始时间，请检查。"));
    setError(null);
    saveMut.mutate();
  };
  return (
    <form noValidate className="mt-3 space-y-3 rounded-lg p-3" style={{ background: "var(--surface-alt)" }} aria-label={tr(`Edit ${seg.title}`, `修改 ${seg.title}`)} onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field id={`${uid}-type`} label={tr("Type", "类型")}>
          <select id={`${uid}-type`} value={type} onChange={(e) => { if (isBookingType(e.target.value)) setType(e.target.value); }} className={inputCls} style={inputStyle}>
            {BOOKING_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </Field>
        <Field id={`${uid}-subtitle`} label={isStay ? tr("Room type (optional)", "房型（可选）") : tr("Flight / train number (optional)", "航班号 / 车次（可选）")}>
          <input {...FIELDS.updateSegment.subtitle} id={`${uid}-subtitle`} value={subtitle} onChange={(e) => setSubtitle(e.target.value)} className={inputCls} style={inputStyle} />
        </Field>
      </div>
      <Field id={`${uid}-title`} label={tr("Name", "名称")}>
        <input {...FIELDS.updateSegment.title} id={`${uid}-title`} value={title} onChange={(e) => { setTitle(e.target.value); setError(null); }} className={inputCls} style={inputStyle} />
      </Field>
      {/* One column on a phone: native date and time pickers need the width. */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field id={`${uid}-sd`} label={isStay ? tr("Check-in date", "入住日期") : tr("Start date", "开始日期")}>
          <input {...FIELDS.updateSegment.startDate} id={`${uid}-sd`} type="date" value={startDate} onChange={(e) => { setStartDate(e.target.value); setError(null); }} className={`tnum ${inputCls}`} style={inputStyle} />
        </Field>
        <Field id={`${uid}-st`} label={isStay ? tr("Check-in time (optional)", "入住时间（可选）") : tr("Start time (optional)", "开始时间（可选）")}>
          <input id={`${uid}-st`} type="time" value={startTime} onChange={(e) => { setStartTime(e.target.value); setError(null); }} className={`tnum ${inputCls}`} style={inputStyle} />
        </Field>
        <Field id={`${uid}-ed`} label={isStay ? tr("Check-out date", "退房日期") : tr("End date (optional)", "结束日期（可选）")}>
          <input id={`${uid}-ed`} type="date" value={endDate} onChange={(e) => { setEndDate(e.target.value); setError(null); }} className={`tnum ${inputCls}`} style={inputStyle} />
        </Field>
        <Field id={`${uid}-et`} label={isStay ? tr("Check-out time (optional)", "退房时间（可选）") : tr("End time (optional)", "结束时间（可选）")}>
          <input id={`${uid}-et`} type="time" value={endTime} onChange={(e) => { setEndTime(e.target.value); setError(null); }} className={`tnum ${inputCls}`} style={inputStyle} />
        </Field>
      </div>
      <Field id={`${uid}-addr`} label={tr("Address (optional)", "地址（可选）")}>
        <input {...FIELDS.updateSegment.address} id={`${uid}-addr`} value={address} onChange={(e) => setAddress(e.target.value)} className={inputCls} style={inputStyle} />
      </Field>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field id={`${uid}-ref`} label={tr("Booking number (optional)", "预订号（可选）")}>
          <input {...FIELDS.updateSegment.bookingRef} id={`${uid}-ref`} value={bookingRef} onChange={(e) => setBookingRef(e.target.value)} autoCapitalize="characters" autoComplete="off" className={`font-mono-num ${inputCls}`} style={inputStyle} />
        </Field>
        <Field id={`${uid}-prov`} label={tr("Carrier / merchant (optional)", "承运方 / 商家（可选）")}>
          <input {...FIELDS.updateSegment.provider} id={`${uid}-prov`} value={provider} onChange={(e) => setProvider(e.target.value)} className={inputCls} style={inputStyle} />
        </Field>
        <Field id={`${uid}-price`} label={tr("Price (optional)", "价格（可选）")}>
          <input {...FIELDS.updateSegment.priceText} id={`${uid}-price`} value={priceText} onChange={(e) => setPriceText(e.target.value)} placeholder={tr("e.g. USD $365.20", "如 USD $365.20")} className={`tnum ${inputCls}`} style={inputStyle} />
        </Field>
      </div>
      <Field id={`${uid}-detail`} label={tr("Details (optional)", "细节（可选）")}>
        <textarea {...FIELDS.updateSegment.detailText} id={`${uid}-detail`} rows={3} value={detailText} onChange={(e) => setDetailText(e.target.value)} className={inputCls} style={inputStyle} />
      </Field>
      {error && <p className="text-xs" style={{ color: "var(--danger)" }} role="status">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" aria-label={tr(`Save changes to ${seg.title}`, `保存对 ${seg.title} 的修改`)} disabled={saveMut.isPending} className={primaryBtn} style={primaryStyle}>
          {saveMut.isPending ? tr("Saving…", "正在保存…") : tr("Save changes", "保存修改")}
        </button>
        <button type="button" aria-label={tr("Cancel editing", "取消修改")} onClick={onClose} className={ghostBtn} style={ghostStyle}>{tr("Cancel", "取消")}</button>
      </div>
    </form>
  );
}

// Put a booking where it belongs: another trip, or a new trip of its own
// (how two trips grouped as one are told apart again).
export function SegmentMoveForm({ seg, trips, onClose, onMoved }: { seg: Segment; trips: Array<{ id: number; title: string; startDate: string; endDate: string }>; onClose: () => void; onMoved: (tripId: number) => void }) {
  const refresh = useDashboardRefresh();
  const uid = useId();
  const others = trips.filter((t) => t.id !== seg.tripId).sort((a, b) => (a.startDate < b.startDate ? -1 : 1));
  const [target, setTarget] = useState<string>("new");
  const [newTitle, setNewTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const moveMut = useMutation({
    mutationFn: () => api.moveSegment({ segmentId: seg.id, targetTripId: target === "new" ? null : Number(target), newTripTitle: target === "new" ? newTitle.trim() : "" }),
    onSuccess: async (r) => {
      if (!r.ok || r.tripId == null) { setError(r.message); return; }
      await refresh();
      onClose();
      onMoved(r.tripId);
    },
    onError: () => setError(tr("Could not move it. Please try again in a moment.", "移动失败，请稍后重试。")),
  });
  return (
    <form noValidate className="mt-3 space-y-3 rounded-lg p-3" style={{ background: "var(--surface-alt)" }} aria-label={tr(`Move ${seg.title}`, `移动 ${seg.title}`)} onSubmit={(e) => { e.preventDefault(); setError(null); moveMut.mutate(); }}>
      <Field id={`${uid}-target`} label={tr("Move to", "移到")}>
        <select id={`${uid}-target`} value={target} onChange={(e) => setTarget(e.target.value)} className={inputCls} style={inputStyle}>
          <option value="new">{tr("A new trip (split off from this one)", "新建一个行程（从本行程拆出）")}</option>
          {others.map((t) => <option key={t.id} value={String(t.id)}>{tr(`${t.title} (${t.startDate} – ${t.endDate})`, `${t.title}（${t.startDate} – ${t.endDate}）`)}</option>)}
        </select>
      </Field>
      {target === "new" && (
        <Field id={`${uid}-title`} label={tr("Name of the new trip (optional, named automatically if empty)", "新行程名称（可选，留空自动命名）")}>
          <input {...FIELDS.moveSegment.newTripTitle} id={`${uid}-title`} value={newTitle} onChange={(e) => setNewTitle(e.target.value)} className={inputCls} style={inputStyle} />
        </Field>
      )}
      <p className="text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{tr("Vouchers, notes and reminders move along, and both trips' dates adjust automatically.", "凭证、备注和相关提醒会跟着一起移动，两个行程的日期范围自动调整。")}</p>
      {error && <p className="text-xs" style={{ color: "var(--danger)" }} role="status">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" aria-label={tr(`Confirm moving ${seg.title}`, `确认移动 ${seg.title}`)} disabled={moveMut.isPending} className={primaryBtn} style={primaryStyle}>
          {moveMut.isPending ? tr("Moving…", "正在移动…") : tr("Move", "确认移动")}
        </button>
        <button type="button" aria-label={tr("Cancel moving", "取消移动")} onClick={onClose} className={ghostBtn} style={ghostStyle}>{tr("Cancel", "取消")}</button>
      </div>
    </form>
  );
}

// ---------- the trip's name ----------

// The title of a trip, with a small “Rename” control: a trip made from emails
// is named automatically and the name is the user's to change.
export function TripTitle({ trip }: { trip: Trip }) {
  const refresh = useDashboardRefresh();
  const uid = useId();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(trip.title);
  const [error, setError] = useState<string | null>(null);
  const renameMut = useMutation({
    mutationFn: () => api.renameTrip({ tripId: trip.id, title: title.trim() }),
    onSuccess: async (r) => {
      if (!r.ok) { setError(r.message); return; }
      await refresh();
      setEditing(false);
    },
    onError: () => setError(tr("Could not rename it. Please try again in a moment.", "改名失败，请稍后重试。")),
  });
  if (!editing) {
    return (
      <div className="mt-2 flex items-start gap-2">
        <h1 className="font-display min-w-0 flex-1 break-words text-4xl font-bold leading-[1.12]" style={{ color: "var(--text)" }}>{trip.title}</h1>
        <button
          type="button"
          aria-label={tr(`Rename trip: ${trip.title}`, `修改行程名称：${trip.title}`)}
          onClick={() => { setTitle(trip.title); setError(null); setEditing(true); }}
          className="mt-1 inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2.5 text-[13px] font-medium"
          style={ghostStyle}
        >
          <Icon d={PATHS.note} size={14} />{tr(" Rename", " 改名")}
        </button>
      </div>
    );
  }
  return (
    <form noValidate className="mt-2" aria-label={tr("Rename trip", "修改行程名称")} onSubmit={(e) => { e.preventDefault(); if (!title.trim()) { setError(tr("Please enter a trip name.", "请填写行程名称。")); return; } setError(null); renameMut.mutate(); }}>
      <label htmlFor={`${uid}-title`} className={labelCls} style={{ color: "var(--text)" }}>{tr("Trip name", "行程名称")}</label>
      <input {...FIELDS.renameTrip.title} id={`${uid}-title`} value={title} onChange={(e) => { setTitle(e.target.value); setError(null); }} autoFocus className={`font-display text-xl font-bold ${inputCls}`} style={inputStyle} />
      {error && <p className="mt-1 text-xs" style={{ color: "var(--danger)" }} role="status">{error}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="submit" aria-label={tr("Save trip name", "保存行程名称")} disabled={renameMut.isPending} className={primaryBtn} style={primaryStyle}>{renameMut.isPending ? tr("Saving…", "正在保存…") : tr("Save", "保存")}</button>
        <button type="button" aria-label={tr("Cancel renaming", "取消改名")} onClick={() => setEditing(false)} className={ghostBtn} style={ghostStyle}>{tr("Cancel", "取消")}</button>
      </div>
    </form>
  );
}

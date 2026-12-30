// The owner's settings: whether scans save by themselves, whether trips get
// pictures, language, home city and time zone, temperature unit.
// Stored on the server (saveSettings), so the scan, the reminders and every
// device agree on them.
import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import { deviceTempUnit, tr, type Lang } from "./i18n";
import { deviceZone } from "./tz";

const FIELDS = actionFields<typeof Actions>();

export type AppSettings = ApiResponse<typeof api, "getDashboard">["settings"];
export type AppVersion = ApiResponse<typeof api, "getDashboard">["app"];
type Patch = Partial<{ lang: Lang; homeZone: string; homeCity: string; tempUnit: "C" | "F"; autoSave: boolean; autoPictures: boolean }>;

const inputCls = "mt-1 w-full rounded-lg border px-3 py-2 text-sm";
const inputStyle = { borderColor: "var(--border)", background: "var(--surface)", color: "var(--text)" } as const;

function useSaveSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Patch) => api.saveSettings(patch),
    // Labels everywhere follow the language: reload whatever is on screen.
    onSuccess: () => queryClient.invalidateQueries(),
  });
}

// On first use the app takes the time zone and temperature unit from this
// device; from then on they are the owner's to change.
export function useReportDevice(settings: AppSettings | undefined, fresh: boolean): void {
  const save = useSaveSettings();
  const asked = useRef(false);
  useEffect(() => {
    if (!settings || !fresh || asked.current) return;
    const patch: Patch = {};
    const zone = deviceZone();
    if (settings.homeZone == null && zone) patch.homeZone = zone;
    if (settings.tempUnit == null) patch.tempUnit = settings.lang === "zh" ? "C" : deviceTempUnit();
    if (Object.keys(patch).length === 0) return;
    asked.current = true;
    save.mutate(patch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, fresh]);
}

function allZones(current: string | null): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const zones = intl.supportedValuesOf?.("timeZone") ?? [];
  return current && !zones.includes(current) ? [current, ...zones] : zones;
}

// The whole row is the switch: a thumb-sized target on a phone.
function Switch({ on, label, detail, disabled, onChange }: { on: boolean; label: string; detail: string; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className="mt-3 flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left"
      style={{ borderColor: "var(--border)", background: "var(--bg)" }}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium" style={{ color: "var(--text)" }}>{label}</span>
        <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>{detail}</span>
      </span>
      <span className="relative mt-0.5 inline-block h-6 w-10 shrink-0 rounded-full" style={{ background: on ? "var(--accent)" : "var(--dim)" }} aria-hidden="true">
        <span className="absolute top-0.5 h-5 w-5 rounded-full transition-[left]" style={{ left: on ? 18 : 2, background: "var(--surface)" }} />
      </span>
    </button>
  );
}

// Which version this is, and how to get a newer one. The update itself is
// done by Muse, in the chat.
function VersionNote({ app }: { app: AppVersion }) {
  return (
    <div className="mt-3 border-t pt-3 text-xs leading-relaxed" style={{ borderColor: "var(--border)", color: "var(--dim)" }}>
      {app.latest && (
        <div className="mb-2 rounded-lg px-3 py-2.5" style={{ background: "var(--accent-soft)", color: "var(--accent)" }}>
          <p className="font-semibold">{tr(`Version ${app.latest.version} is available`, `有新版本 ${app.latest.version}`)}</p>
          {app.latest.notes.length > 0 && <ul className="mt-1 list-disc pl-4">{app.latest.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
          <p className="mt-1">{tr("To get it, tell Muse: “Update Trip Organizer”. Your trips stay.", "想更新的话，对 Muse 说「更新行囊」。行程会保留。")}</p>
        </div>
      )}
      <p>{tr(`Trip Organizer ${app.version}`, `行囊 ${app.version}`)}</p>
    </div>
  );
}

export function SettingsPanel({ settings, app }: { settings: AppSettings; app?: AppVersion | undefined }) {
  const id = useId();
  const save = useSaveSettings();
  const [city, setCity] = useState(settings.homeCity);
  // It can be set elsewhere too (the first planned trip fills it in).
  useEffect(() => setCity(settings.homeCity), [settings.homeCity]);
  const message = save.isPending
    ? tr("Saving…", "正在保存…")
    : save.isError
      ? tr("Could not save. Please try again in a moment.", "保存失败，请稍后重试。")
      : (save.data?.message ?? "");
  const saveCity = () => {
    if (city.trim() !== settings.homeCity) save.mutate({ homeCity: city.trim() });
  };
  return (
    <section aria-label={tr("Settings", "设置")} className="mt-3 rounded-[var(--radius)] border p-4 text-left" style={{ borderColor: "var(--border)", background: "var(--surface)" }}>
      <h2 className="font-display text-lg" style={{ color: "var(--text)" }}>{tr("Settings", "设置")}</h2>
      <Switch
        on={settings.autoSave}
        label={tr("Save new bookings automatically", "新预订自动保存")}
        detail={settings.autoSave
          ? tr("On: what a scan finds goes straight into your trips. You can undo any import.", "已开启：检索到的预订直接进入行程，每次导入都能撤销。")
          : tr("Off: what a scan finds waits in a preview until you tap Save.", "已关闭：检索到的预订先进预览，等你点保存。")}
        disabled={save.isPending}
        onChange={(on) => save.mutate({ autoSave: on })}
      />
      <Switch
        on={settings.autoPictures !== false}
        label={tr("Find a picture for every trip", "自动为行程配图")}
        detail={settings.autoPictures !== false
          ? tr("On: Muse looks for a photo of the destination. You can change it on the trip's page.", "已开启：Muse 会找一张目的地的照片，不喜欢可以在行程页换一张。")
          : tr("Off: trips keep the picture they have, or none.", "已关闭：行程保持现有图片，或不配图。")}
        disabled={save.isPending}
        onChange={(on) => save.mutate({ autoPictures: on })}
      />
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor={`${id}-lang`} className="text-sm font-medium" style={{ color: "var(--text)" }}>Language · 语言</label>
          <select id={`${id}-lang`} value={settings.lang} disabled={save.isPending} onChange={(e) => save.mutate({ lang: e.target.value === "zh" ? "zh" : "en" })} className={inputCls} style={inputStyle}>
            <option value="en">English</option>
            <option value="zh">中文</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-unit`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Temperature", "温度单位")}</label>
          <select id={`${id}-unit`} value={settings.tempUnit ?? "C"} disabled={save.isPending} onChange={(e) => save.mutate({ tempUnit: e.target.value === "F" ? "F" : "C" })} className={inputCls} style={inputStyle}>
            <option value="F">°F</option>
            <option value="C">°C</option>
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-city`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Home city", "常住城市")}</label>
          <input {...FIELDS.saveSettings.homeCity} id={`${id}-city`} value={city} onChange={(e) => setCity(e.target.value)} onBlur={saveCity} onKeyDown={(e) => { if (e.key === "Enter") saveCity(); }} placeholder={tr("e.g. Seattle", "如：上海")} className={inputCls} style={inputStyle} />
        </div>
        <div>
          <label htmlFor={`${id}-zone`} className="text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Home time zone", "常住地时区")}</label>
          <select id={`${id}-zone`} value={settings.homeZone ?? ""} disabled={save.isPending} onChange={(e) => save.mutate({ homeZone: e.target.value })} className={inputCls} style={inputStyle}>
            {settings.homeZone == null && <option value="">{tr("Not set", "未设置")}</option>}
            {allZones(settings.homeZone).map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
          </select>
        </div>
      </div>
      <p className="mt-2 text-xs" style={{ color: "var(--dim)" }}>
        {tr("Text that came from your emails keeps the language it was saved in; new scans follow this setting.", "已保存的邮件内容保持原来的语言，之后的检索按这里的设置来写。")}
      </p>
      <p className="mt-1 min-h-4 text-xs" style={{ color: "var(--accent)" }} role="status">{message}</p>
      {app && <VersionNote app={app} />}
    </section>
  );
}

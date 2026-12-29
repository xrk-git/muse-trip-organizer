// The owner's settings: whether scans save by themselves, language, home city
// and time zone, temperature unit.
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
type Patch = Partial<{ lang: Lang; homeZone: string; homeCity: string; tempUnit: "C" | "F"; autoSave: boolean }>;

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

export function SettingsPanel({ settings }: { settings: AppSettings }) {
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
      {/* The whole row is the switch: a thumb-sized target on a phone. */}
      <button
        type="button"
        role="switch"
        aria-checked={settings.autoSave}
        aria-label={tr("Save new bookings automatically", "新预订自动保存")}
        disabled={save.isPending}
        onClick={() => save.mutate({ autoSave: !settings.autoSave })}
        className="mt-3 flex w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left"
        style={{ borderColor: "var(--border)", background: "var(--bg)" }}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium" style={{ color: "var(--text)" }}>{tr("Save new bookings automatically", "新预订自动保存")}</span>
          <span className="mt-0.5 block text-xs leading-relaxed" style={{ color: "var(--dim)" }}>
            {settings.autoSave
              ? tr("On: what a scan finds goes straight into your trips. You can undo any import.", "已开启：检索到的预订直接进入行程，每次导入都能撤销。")
              : tr("Off: what a scan finds waits in a preview until you tap Save.", "已关闭：检索到的预订先进预览，等你点保存。")}
          </span>
        </span>
        <span className="relative mt-0.5 inline-block h-6 w-10 shrink-0 rounded-full" style={{ background: settings.autoSave ? "var(--accent)" : "var(--dim)" }} aria-hidden="true">
          <span className="absolute top-0.5 h-5 w-5 rounded-full transition-[left]" style={{ left: settings.autoSave ? 18 : 2, background: "var(--surface)" }} />
        </span>
      </button>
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
    </section>
  );
}

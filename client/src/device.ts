// Small device helpers for use at the counter / gate / taxi rank. Every
// one degrades quietly: the app may run in a webview or an iframe that
// withholds clipboard, wake-lock or share permissions.
import { useEffect } from "react";

// Copies text; false when no method worked (the caller then says so).
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission withheld (iframe / webview): try the legacy path.
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export type PhoneNumber = { display: string; tel: string };

// Phone numbers written into a booking's details ("电话 1 (418) 555-0142",
// "Tel: +1 415-555-0100"). Only numbers labelled as a phone, or written in
// international "+" form, count — ticket numbers, card endings and booking
// references are long digit runs too and must never become call buttons.
export function phoneNumbers(...texts: Array<string | null | undefined>): PhoneNumber[] {
  const out: PhoneNumber[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    let display = raw.trim().replace(/[\s.\-–]+$/, "");
    // The match can run on past the number into the next figure ("Tel: +1
    // 415-555-0100 2 位成人"): drop a trailing 1–2 digit group when it is a
    // lone digit or the digits before it already make a full number. Real
    // short end groups ("+33 1 42 68 53 00") come after fewer digits.
    for (;;) {
      const m = /^(.*\d)\s+(\d{1,2})$/.exec(display);
      if (!m) break;
      const before = m[1]!.replace(/[^\d]/g, "").length;
      if (m[2]!.length === 1 || before >= 10) display = m[1]!.trim();
      else break;
    }
    const digits = display.replace(/[^\d]/g, "");
    if (digits.length < 7 || digits.length > 15) return;
    let tel = display.trim().startsWith("+") || display.trim().startsWith("＋") ? `+${digits}` : digits;
    // "1 (418) 555-0142": a North American number written with its country code.
    if (!tel.startsWith("+") && digits.length === 11 && digits.startsWith("1")) tel = `+${digits}`;
    if (seen.has(tel)) return;
    seen.add(tel);
    out.push({ display, tel });
  };
  for (const text of texts) {
    if (!text) continue;
    // \b keeps "Hotel 123 …" from reading as "tel 123 …".
    const labelled = /(?:电话|電話|联系电话|酒店电话|手机|\btel(?:ephone)?\.?|\bphone|☎|📞)\s*[:：]?\s*([+＋]?\(?\d[\d\s().\-–]{5,}\d)/gi;
    for (const m of text.matchAll(labelled)) if (m[1]) add(m[1]);
    const international = /(?:^|[^\w+＋])([+＋]\d{1,3}[\s.\-–]?\(?\d{1,4}\)?(?:[\s.\-–]?\d{2,4}){2,4})/g;
    for (const m of text.matchAll(international)) if (m[1]) add(m[1]);
  }
  return out;
}

type WakeLockSentinelLike = { release: () => Promise<void>; released?: boolean };
type WakeLockNavigator = Navigator & { wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> } };

// Keeps the screen on while `active` (a boarding pass held up to a scanner,
// an address shown to a driver). Re-acquired when the page returns to the
// foreground — the browser drops the lock whenever it is hidden.
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const nav = navigator as WakeLockNavigator;
    if (!nav.wakeLock?.request) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      try {
        const s = await nav.wakeLock!.request("screen");
        if (cancelled) void s.release().catch(() => {});
        else sentinel = s;
      } catch {
        // Not allowed here (iframe policy, battery saver): screen may dim.
      }
    };
    void acquire();
    const onVisible = () => {
      if (document.visibilityState === "visible" && (!sentinel || sentinel.released)) void acquire();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      if (sentinel) void sentinel.release().catch(() => {});
    };
  }, [active]);
}

type ShareNavigator = Navigator & { canShare?: (data: ShareData) => boolean };

// A download name that survives every browser: some replace a non-ASCII
// name wholesale with "download" — dropping the extension, so an .ics no
// longer opens in the calendar. ASCII is kept, the extension always is.
export function asciiFileName(name: string, fallbackStem = "trip"): string {
  const ext = /(\.[A-Za-z0-9]{1,5})$/.exec(name)?.[1] ?? "";
  const stem = name
    .slice(0, name.length - ext.length)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // "é" → "e", not "e" + a stray mark
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, " ") // brackets emptied of CJK text
    .trim()
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${stem || fallbackStem}${ext}`;
}

// Hands a file to the system share sheet, or downloads it where there is
// none (under `downloadName`, else an ASCII-safe form of its name).
// "cancelled" when the user dismissed the sheet.
export async function shareOrDownloadFile(file: File, title: string, downloadName?: string): Promise<"shared" | "downloaded" | "cancelled" | "failed"> {
  const nav = navigator as ShareNavigator;
  let canShare = false;
  try {
    canShare = typeof nav.share === "function" && typeof nav.canShare === "function" && nav.canShare({ files: [file] });
  } catch {
    canShare = false;
  }
  if (canShare) {
    try {
      await nav.share({ files: [file], title } as ShareData);
      return "shared";
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return "cancelled";
      // Share failed for another reason: fall back to a download.
    }
  }
  try {
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = downloadName ?? asciiFileName(file.name);
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    return "downloaded";
  } catch {
    return "failed";
  }
}

// Which version of the app this is, and what its owner is told when the
// public repository has a newer one. The scheduled task reads version.json
// there and hands it to reportLatestVersion; nothing updates by itself.
import { locale, tr } from "./i18n";

/** Raise together with version.json (a test compares them). */
export const APP_VERSION = "1.1.0";

export type Release = { version: string; notes: { en: string[]; zh: string[] } };

const PARTS = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

export function isNewer(candidate: string, than: string): boolean {
  const a = candidate.match(PARTS);
  const b = than.match(PARTS);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i += 1) {
    const d = Number(a[i]) - Number(b[i]);
    if (d !== 0) return d > 0;
  }
  return false;
}

// The notes come from the internet and are posted to the owner's chat: one
// plain line each, no links, no more than a message can hold.
export function cleanNotes(notes: string[]): string[] {
  return notes
    .map((n) =>
      n
        .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u206f]+/g, " ")
        .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160),
    )
    .filter(Boolean)
    .slice(0, 6);
}

export function updateMessage(release: Release): string {
  const notes = cleanNotes(release.notes[locale().lang]);
  return [
    tr(`Trip Organizer ${release.version} is out. You have ${APP_VERSION}.`, `行囊有新版本 ${release.version}，你现在用的是 ${APP_VERSION}。`),
    ...(notes.length > 0 ? [tr("What is new:", "更新内容："), ...notes.map((n) => `· ${n}`)] : []),
    tr("Say “update Trip Organizer” and I will update it. Your trips and settings stay.", "想更新的话，回复「更新行囊」。你的行程和设置都会保留。"),
  ].join("\n");
}

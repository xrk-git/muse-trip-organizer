// Loaded before every server test (bunfig.toml). The tests of the pure modules
// call them directly, without an action that loads the settings first; like
// the harness they run in Chinese unless a test says otherwise. English is
// covered by server/english.test.ts and e2e/english.e2e.ts.
import { beforeEach } from "bun:test";
import { DEFAULT_LOCALE, setLocale } from "../server/src/i18n";

beforeEach(() => setLocale({ ...DEFAULT_LOCALE, lang: process.env.TEST_LANG === "en" ? "en" : "zh", homeZone: "America/Chicago" }));

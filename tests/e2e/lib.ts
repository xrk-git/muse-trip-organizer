// Helpers for the browser checks (tests/e2e/*.e2e.ts): Chromium through
// Playwright, pages at phone sizes, collected page errors, screenshots,
// layout assertions and a tiny check runner.
//
// A check file is a plain script — smoke.e2e.ts shows the pattern:
//
//   const server = await startServer();            // ./serve
//   const browser = await launchBrowser();
//   try {
//     const { page, errors } = await openPage(browser, server.url);
//     await check("…", async () => { … });         // throw to fail
//   } finally {
//     await browser.close();
//     await server.stop();
//     finish();
//   }
//
// Two things to know when writing checks:
//  - Wait for what you expect (`locator.waitFor()`), never for
//    `waitForLoadState("networkidle")`: the SDK stand-in polls the server
//    every 400 ms, so the network is never idle.
//  - The Playwright types here are a hand-written slice (playwright-types.ts);
//    calls outside it compile but are untyped.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Browser, BrowserContext, Page, PlaywrightModule } from "./playwright-types";

export type * from "./playwright-types";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

/** Where screenshot() and failed checks save their files: tests/.tmp/shots/ (git-ignored). */
export const SHOTS_DIR = join(REPO_ROOT, "tests", ".tmp", "shots");

function fromRoot(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join("/");
}

// ---------- Playwright ----------
// Playwright and its Chromium are installed machine-wide, not through
// tests/package.json. Where the package lives is found at run time, first
// hit wins:
//   1. E2E_PLAYWRIGHT_PATH, if set (the package directory or its entry file);
//   2. ordinary resolution from this directory — a local install, or a
//      directory on NODE_PATH, which Bun honours like Node does;
//   3. the `playwright` command on PATH, followed to the package it belongs to;
//   4. whatever `node` itself resolves;
//   5. npm's global root.

const nodeRequire = createRequire(import.meta.url);

function isPlaywrightPackage(dir: string): boolean {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown }).name === "playwright";
  } catch {
    return false;
  }
}

function findPlaywright(): string {
  const override = process.env.E2E_PLAYWRIGHT_PATH;
  if (override) {
    if (!existsSync(override)) throw new Error(`E2E_PLAYWRIGHT_PATH points at ${override}, which does not exist.`);
    return override;
  }
  try {
    return nodeRequire.resolve("playwright");
  } catch {
    // Not resolvable from here; try the other places.
  }
  const command = Bun.which("playwright");
  if (command) {
    try {
      const packageDir = dirname(realpathSync(command));
      if (isPlaywrightPackage(packageDir)) return packageDir;
    } catch {
      // A dangling link; keep looking.
    }
  }
  const node = spawnSync("node", ["-p", "require.resolve('playwright')"], { cwd: import.meta.dir, encoding: "utf8" });
  const fromNode = node.status === 0 ? node.stdout.trim() : "";
  if (fromNode && existsSync(fromNode)) return fromNode;
  const npm = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  const globalRoot = npm.status === 0 ? npm.stdout.trim() : "";
  if (globalRoot && isPlaywrightPackage(join(globalRoot, "playwright"))) return join(globalRoot, "playwright");
  throw new Error(
    "Playwright was not found. The e2e checks use the machine-wide install (it is deliberately not in tests/package.json). " +
      "Put the directory that contains the `playwright` package on NODE_PATH, or set E2E_PLAYWRIGHT_PATH to the package directory.",
  );
}

let playwright: PlaywrightModule | undefined;

/** The Playwright module (`chromium`, `devices`, `errors`, …), located at run time. */
export function loadPlaywright(): PlaywrightModule {
  if (!playwright) {
    const entry = findPlaywright();
    const loaded = nodeRequire(entry) as PlaywrightModule | undefined;
    if (typeof loaded?.chromium?.launch !== "function") throw new Error(`${entry} does not look like the playwright package (no chromium.launch).`);
    playwright = loaded;
  }
  return playwright;
}

/** Launch headless Chromium. Close it when done (`await browser.close()`), or the process stays alive. */
export async function launchBrowser(): Promise<Browser> {
  return loadPlaywright().chromium.launch();
}

// ---------- pages ----------

export type OpenPageOptions = {
  /** Viewport width in CSS px. Default 390 (a current phone); use 320 for the narrow case. */
  width?: number;
  /** Viewport height in CSS px. Default 844. */
  height?: number;
  /** prefers-color-scheme. Default "light". */
  colorScheme?: "light" | "dark";
  /**
   * prefers-reduced-motion. Default "no-preference", what most phones send.
   * With "reduce" the app skips its 0.55 s page transition and smooth
   * scrolling, so a check that only moves between views runs faster.
   */
  reducedMotion?: "reduce" | "no-preference";
  /** IANA time zone of the "phone". Default "America/Chicago", the zone the server uses for today. */
  timezoneId?: string;
  /** Default "zh-CN". */
  locale?: string;
  /** Default timeout of page actions and waits, in ms. Default 10 000 (Playwright's own default is 30 000). */
  timeout?: number;
  /** Let the page reach hosts other than this machine. Default false: such requests are aborted and listed in `blocked`. */
  allowExternal?: boolean;
  /** false: create the page but do not load `url` yet (set up routes or the clock first, then `page.goto(url)`). */
  navigate?: boolean;
};

export type OpenedPage = {
  page: Page;
  context: BrowserContext;
  /** `console.error` output and uncaught errors of the page, oldest first. A live array: `errors.length = 0` forgets the ones seen so far. */
  errors: string[];
  /** URLs of requests to other hosts that were aborted (see `allowExternal`). A live array. */
  blocked: string[];
  /** Closes the page and its browser context. */
  close(): Promise<void>;
};

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const openPages = new Set<Page>();

/**
 * Open `url` in a fresh browser context that behaves like a phone: touch,
 * device pixel ratio 2, and the given viewport and color scheme. Every call
 * gets its own storage (localStorage, IndexedDB), so pages do not see each
 * other's saved state. To change the size later: `page.setViewportSize(…)`.
 */
export async function openPage(browser: Browser, url: string, opts: OpenPageOptions = {}): Promise<OpenedPage> {
  const context = await browser.newContext({
    viewport: { width: opts.width ?? 390, height: opts.height ?? 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: opts.colorScheme ?? "light",
    reducedMotion: opts.reducedMotion ?? "no-preference",
    timezoneId: opts.timezoneId ?? "America/Chicago",
    locale: opts.locale ?? "zh-CN",
  });
  context.setDefaultTimeout(opts.timeout ?? 10_000);

  const errors: string[] = [];
  const blocked: string[] = [];
  if (!opts.allowExternal) {
    // Checks must not depend on the outside world (exchange rates, map
    // tiles). A page-level `page.route(…)` wins over this one, so a check
    // can still answer such a request itself.
    await context.route(
      (target) => /^(https?|wss?):$/.test(target.protocol) && !LOCAL_HOSTS.has(target.hostname),
      (route, request) => {
        blocked.push(request.url());
        return route.abort("blockedbyclient");
      },
    );
  }

  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const at = message.location();
    // The browser logs every failed request as an error. Not the app's:
    // requests aborted above, and the SDK stand-in's own poll (it fails
    // every 400 ms while a check keeps the page offline).
    if (blocked.includes(at.url) || at.url.endsWith("/__invalidations")) return;
    // Where it came from: the failed resource, or the script line that logged it.
    const where = at.url ? ` (${at.url}${at.lineNumber > 0 ? `:${at.lineNumber}` : ""})` : "";
    errors.push(`console.error: ${message.text()}${where}`);
  });
  page.on("pageerror", (error) => {
    errors.push(`pageerror: ${error.stack || error.message}`);
  });
  openPages.add(page);
  page.on("close", () => {
    openPages.delete(page);
  });

  if (opts.navigate !== false) await page.goto(url);
  return { page, context, errors, blocked, close: () => context.close() };
}

/** Throws when the page logged a console error or threw; pass the `errors` array of openPage(). */
export function expectNoErrors(errors: readonly string[]): void {
  if (errors.length === 0) return;
  throw new Error(`the page reported ${errors.length} error(s):\n${errors.map((e) => `  - ${e}`).join("\n")}`);
}

// ---------- screenshots ----------

function fileSlug(name: string): string {
  return (
    name
      .trim()
      .replace(/[^\p{L}\p{N}._-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "shot"
  );
}

/**
 * Save a PNG of the viewport (or of the whole page with `fullPage`) as
 * tests/.tmp/shots/<name>.png and return its absolute path. Running CSS
 * animations are fast-forwarded first, so the picture is the settled state.
 */
export async function screenshot(page: Page, name: string, opts: { fullPage?: boolean } = {}): Promise<string> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  const path = join(SHOTS_DIR, `${fileSlug(name)}.png`);
  await page.screenshot({ path, fullPage: opts.fullPage ?? false, animations: "disabled" });
  console.log(`  shot  ${fromRoot(path)}`);
  return path;
}

// ---------- layout ----------

type LayoutReport = {
  scrollWidth: number;
  clientWidth: number;
  /** Elements reaching past a side edge of the viewport, in document order. */
  sticking: Array<{ element: string; left: number; right: number }>;
};

// Runs inside the page: Playwright sends this function's source text, so it
// cannot use anything else from this module.
function measureLayout(): LayoutReport {
  const root = document.documentElement;
  const viewport = root.clientWidth;
  const insideScroller = (el: Element): boolean => {
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const overflowX = getComputedStyle(p).overflowX;
      if ((overflowX === "auto" || overflowX === "scroll") && p.scrollWidth > p.clientWidth) return true;
    }
    return false;
  };
  const sticking: LayoutReport["sticking"] = [];
  for (const el of Array.from(document.querySelectorAll("body *"))) {
    const r = el.getBoundingClientRect();
    // Not rendered, or a 1px "screen reader only" helper.
    if (r.width <= 1 || r.height <= 1) continue;
    if (r.right <= viewport + 1 && r.left >= -1) continue;
    if (getComputedStyle(el).visibility === "hidden" || insideScroller(el)) continue;
    const cls = (el.getAttribute("class") ?? "").slice(0, 60);
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    sticking.push({
      element: `<${el.tagName.toLowerCase()}${cls ? ` class="${cls}"` : ""}>${text ? ` "${text}"` : ""}`,
      left: Math.round(r.left),
      right: Math.round(r.right),
    });
  }
  return { scrollWidth: root.scrollWidth, clientWidth: viewport, sticking };
}

/**
 * Asserts that the document does not scroll sideways at the current viewport:
 * `document.documentElement.scrollWidth <= clientWidth`.
 *
 * Note for this app: its root element clips with `overflow-x: clip`, so
 * content that sticks out INSIDE the app does not widen the document and
 * passes this check. expectNoClippedContent() looks at the elements instead.
 */
export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const m = await page.evaluate(measureLayout);
  if (m.scrollWidth <= m.clientWidth) return;
  const widest = [...m.sticking].sort((a, b) => b.right - a.right).slice(0, 5);
  throw new Error(
    `horizontal overflow: the document is ${m.scrollWidth}px wide in a ${m.clientWidth}px viewport${widest.map((w) => `\n  - ${w.element} reaches ${w.right}px`).join("")}`,
  );
}

/**
 * Elements that reach past the left or right edge of the viewport without
 * being inside a horizontal scroller — content the user sees cut off, even
 * when an `overflow-x: clip` ancestor keeps the document from scrolling.
 * Returns one description per element, in document order (empty array:
 * nothing sticks out).
 */
export async function clippedElements(page: Page): Promise<string[]> {
  const m = await page.evaluate(measureLayout);
  return m.sticking.map((s) => `${s.element} spans ${s.left}..${s.right}px of ${m.clientWidth}px`);
}

/** Asserts clippedElements() finds nothing at the current viewport. */
export async function expectNoClippedContent(page: Page): Promise<void> {
  const found = await clippedElements(page);
  if (found.length === 0) return;
  const shown = found.slice(0, 8).map((f) => `\n  - ${f}`);
  const more = found.length > shown.length ? `\n  … and ${found.length - shown.length} more` : "";
  throw new Error(`${found.length} element(s) stick out of the viewport:${shown.join("")}${more}`);
}

// ---------- check runner ----------

type CheckResult = { name: string; ok: boolean; ms: number; error?: string };
const results: CheckResult[] = [];

function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  // The first frame inside a check file says which line failed.
  const frame = (e.stack ?? "")
    .split("\n")
    .map((line) => /((?:\/|[A-Za-z]:\\)[^\s():]+\.e2e\.[a-z]+):(\d+):(\d+)/.exec(line))
    .find((m) => m != null);
  const where = frame ? `\nat ${fromRoot(frame[1] ?? "")}:${frame[2]}:${frame[3]}` : "";
  // Playwright colors its call log; the escape codes are noise in a log.
  const message = e.message.replace(/\u001b\[[0-9;]*m/g, "").trimEnd();
  return `${message}${where}`;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `        ${line}`)
    .join("\n");
}

// What the pages still open looked like when a check failed: a picture of
// the viewport and the page's whole text, next to the regular screenshots
// as FAILED-<check name>.png / .txt (-2, -3 … for further pages).
function failureFiles(checkName: string, pageNumber: number): { png: string; txt: string } {
  const base = join(SHOTS_DIR, `FAILED-${fileSlug(checkName)}${pageNumber > 1 ? `-${pageNumber}` : ""}`);
  return { png: `${base}.png`, txt: `${base}.txt` };
}

async function saveFailureState(checkName: string): Promise<string[]> {
  const saved: string[] = [];
  let n = 0;
  for (const page of openPages) {
    if (page.isClosed()) continue;
    n += 1;
    const files = failureFiles(checkName, n);
    try {
      mkdirSync(SHOTS_DIR, { recursive: true });
      await page.screenshot({ path: files.png, timeout: 5000 });
      saved.push(files.png);
      const text = await page.locator("body").innerText({ timeout: 2000 });
      writeFileSync(files.txt, `${page.url()}\n\n${text}\n`);
      saved.push(files.txt);
    } catch {
      // The page is gone or hung; the check's own error is what matters.
    }
  }
  return saved;
}

// A check that passes takes its failure files from an earlier run with it,
// so a FAILED-… file in the folder always belongs to a check that still fails.
function clearFailureState(checkName: string): void {
  for (let n = 1; n <= 4; n += 1) {
    const files = failureFiles(checkName, n);
    rmSync(files.png, { force: true });
    rmSync(files.txt, { force: true });
  }
}

/**
 * Run one check and print its result. `fn` fails the check by throwing (an
 * assert, a Playwright timeout). check() itself never throws, so the checks
 * after a failed one still run. Returns whether the check passed.
 */
export async function check(name: string, fn: () => unknown): Promise<boolean> {
  const started = performance.now();
  try {
    await fn();
    const ms = Math.round(performance.now() - started);
    results.push({ name, ok: true, ms });
    console.log(`  PASS  ${name} (${ms} ms)`);
    clearFailureState(name);
    return true;
  } catch (e) {
    const ms = Math.round(performance.now() - started);
    const error = describeError(e);
    results.push({ name, ok: false, ms, error });
    console.log(`  FAIL  ${name} (${ms} ms)`);
    console.log(indent(error));
    for (const path of await saveFailureState(name)) console.log(indent(`page at failure: ${fromRoot(path)}`));
    return false;
  }
}

/**
 * Print the summary and set a non-zero exit code if a check failed (or none
 * ran). Call it last, after closing the browser and stopping the server.
 * Returns whether everything passed.
 */
export function finish(): boolean {
  const failed = results.filter((r) => !r.ok);
  console.log("");
  if (results.length === 0) {
    console.log("  no checks ran");
    process.exitCode = 1;
  } else {
    console.log(`  ${results.length - failed.length} passed, ${failed.length} failed`);
    for (const f of failed) console.log(`  FAIL  ${f.name}`);
    if (failed.length > 0) process.exitCode = 1;
  }
  // A browser or server left open keeps the process alive for ever. This
  // timer does not (unref), so it only fires when something was left open.
  const watchdog = setTimeout(() => {
    console.error("  e2e: still running 5 s after finish() — a browser or server was left open; exiting anyway.");
    process.exit(process.exitCode ?? 0);
  }, 5000);
  watchdog.unref();
  return results.length > 0 && failed.length === 0;
}

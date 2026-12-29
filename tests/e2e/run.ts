// Runs every tests/e2e/*.e2e.ts, one after the other, each in its own Bun
// process (its own server, database and browser), then prints a summary.
// Exits non-zero if any file failed.
//
//   cd tests && bun run e2e              all check files
//   cd tests && bun run e2e smoke trip   only files whose name contains "smoke" or "trip"
//
// E2E_FILE_TIMEOUT_MS (default 300000) limits how long one file may run.
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const E2E_DIR = import.meta.dir;
const REPO_ROOT = resolve(E2E_DIR, "..", "..");
const filters = process.argv.slice(2);
const configuredLimit = Number(process.env.E2E_FILE_TIMEOUT_MS ?? "");
const limitMs = Number.isFinite(configuredLimit) && configuredLimit > 0 ? configuredLimit : 5 * 60 * 1000;

const all = readdirSync(E2E_DIR)
  .filter((name) => name.endsWith(".e2e.ts"))
  .sort();
const files = filters.length === 0 ? all : all.filter((name) => filters.some((f) => name.includes(f)));
if (files.length === 0) {
  console.error(filters.length === 0 ? "e2e: no *.e2e.ts files in tests/e2e/." : `e2e: no check file matches ${filters.join(", ")} (there are: ${all.join(", ") || "none"}).`);
  process.exit(1);
}

type FileResult = { file: string; ok: boolean; note: string; ms: number };
const results: FileResult[] = [];

for (const file of files) {
  console.log(`\n${file}`);
  const started = performance.now();
  const child = Bun.spawn([process.execPath, join(E2E_DIR, file)], { cwd: REPO_ROOT, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  let timedOut = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    // SIGTERM first, so Playwright can take its browser down with it.
    child.kill("SIGTERM");
    hardKill = setTimeout(() => child.kill("SIGKILL"), 5000);
  }, limitMs);
  const code = await child.exited;
  clearTimeout(timer);
  clearTimeout(hardKill);
  const ms = Math.round(performance.now() - started);
  if (timedOut) {
    console.log(`  e2e: ${file} was stopped after ${Math.round(limitMs / 1000)} s (E2E_FILE_TIMEOUT_MS).`);
    results.push({ file, ok: false, note: "timed out", ms });
  } else {
    results.push({ file, ok: code === 0, note: code === 0 ? "" : `exit code ${code}`, ms });
  }
}

const failed = results.filter((r) => !r.ok);
console.log("\ne2e summary");
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.file} (${(r.ms / 1000).toFixed(1)} s)${r.note ? ` — ${r.note}` : ""}`);
console.log(`  ${results.length - failed.length} of ${results.length} file(s) passed`);
process.exit(failed.length === 0 ? 0 : 1);

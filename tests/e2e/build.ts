// Bundles the real client (client/index.html) for the e2e server.
//
// On the hosting platform the bundle is produced by the SDK's own
// `buildClient`; that code is not available in a plain checkout, so this is a
// local equivalent: Bun's bundler with the Tailwind plugin and a production
// React build. Output goes to tests/.tmp/client-dist/ (git-ignored) — never
// to client/dist, which belongs to the platform.
//
// Two things the bundle depends on:
//  - The client imports `actionFields` as a bundle-time macro, and the SDK
//    stand-in resolves the server actions from the bundler's working
//    directory. The build therefore runs with cwd = repository root.
//  - Tailwind (theme.css starts with `@import "tailwindcss"`) is compiled by
//    bun-plugin-tailwind; without it the page would render unstyled.
import tailwind from "bun-plugin-tailwind";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const CLIENT_ENTRY = join(REPO_ROOT, "client", "index.html");

/** Where the bundle is written: tests/.tmp/client-dist/. */
export const CLIENT_DIST = join(REPO_ROOT, "tests", ".tmp", "client-dist");

export type ClientBundle = {
  /** Absolute path of the bundle directory (CLIENT_DIST). */
  dir: string;
  /** The files of this build: name relative to `dir` with forward slashes ("index.html", "chunk-….js", …) -> content. */
  files: Map<string, Uint8Array>;
};

// Files of an older build are removed only after a while: another e2e
// process may have written them a moment ago.
const STALE_AFTER_MS = 10 * 60 * 1000;

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

type BuildResult = Awaited<ReturnType<typeof Bun.build>>;

// "error: Could not resolve …" plus where it happened; String(log) alone drops the position.
function describeLog(log: BuildResult["logs"][number]): string {
  const at = log.position;
  const where = at ? `\n    at ${toPosix(relative(REPO_ROOT, at.file))}:${at.line}:${at.column}\n    ${at.lineText.trim()}` : "";
  return `${log.level}: ${log.message}${where}`;
}

async function bundle(): Promise<ClientBundle> {
  const previousCwd = process.cwd();
  process.chdir(REPO_ROOT);
  let result: BuildResult;
  try {
    // No outdir: the artifacts stay in memory and are written below.
    result = await Bun.build({
      entrypoints: [CLIENT_ENTRY],
      target: "browser",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      plugins: [tailwind],
      throw: false,
    });
  } finally {
    process.chdir(previousCwd);
  }
  const logs = result.logs.map(describeLog).join("\n");
  if (!result.success) throw new Error(`e2e build: bundling client/index.html failed.\n${logs || "(the bundler reported no messages)"}`);
  if (logs) console.warn(`e2e build: bundler messages:\n${logs}`);

  const files = new Map<string, Uint8Array>();
  for (const artifact of result.outputs) {
    const name = toPosix(artifact.path).replace(/^\.\//, "");
    if (name.startsWith("../") || isAbsolute(name)) throw new Error(`e2e build: unexpected output path ${artifact.path}`);
    files.set(name, new Uint8Array(await artifact.arrayBuffer()));
  }
  if (!files.has("index.html")) throw new Error(`e2e build: the bundle has no index.html (outputs: ${[...files.keys()].join(", ") || "none"})`);

  // Each file is written under a temporary name and renamed into place, and
  // index.html goes last: whoever reads the directory meanwhile (another
  // e2e process) sees complete files and a page whose assets exist.
  const names = [...files.keys()].sort((a, b) => Number(a === "index.html") - Number(b === "index.html"));
  for (const name of names) {
    const target = join(CLIENT_DIST, name);
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${process.pid}.tmp`;
    await Bun.write(temp, files.get(name) ?? new Uint8Array());
    renameSync(temp, target);
  }
  removeStaleFiles(files);

  return { dir: CLIENT_DIST, files };
}

function removeStaleFiles(current: Map<string, Uint8Array>): void {
  const now = Date.now();
  for (const name of readdirSync(CLIENT_DIST, { recursive: true, encoding: "utf8" })) {
    if (current.has(toPosix(name))) continue;
    const path = join(CLIENT_DIST, name);
    try {
      const stat = statSync(path);
      if (stat.isFile() && now - stat.mtimeMs > STALE_AFTER_MS) rmSync(path, { force: true });
    } catch {
      // Removed by another process in the meantime.
    }
  }
}

// One build at a time per process: a build changes the working directory
// while it runs.
let queue: Promise<unknown> = Promise.resolve();

/** Like buildClient(), and also returns what was built. Always rebuilds; throws with the bundler's messages on failure. */
export function bundleClient(): Promise<ClientBundle> {
  const run = queue.then(bundle, bundle);
  queue = run.catch(() => undefined);
  return run;
}

/** Bundle client/index.html into tests/.tmp/client-dist/ and return that directory. Throws with the bundler's messages on failure. */
export async function buildClient(): Promise<string> {
  return (await bundleClient()).dir;
}

// `bun tests/e2e/build.ts` — bundle once and list the files.
if (import.meta.main) {
  const started = performance.now();
  const built = await bundleClient();
  console.log(`e2e build: ${built.files.size} files in ${toPosix(relative(process.cwd(), built.dir)) || "."} (${Math.round(performance.now() - started)} ms)`);
  for (const [name, bytes] of built.files) console.log(`  ${name}  ${bytes.byteLength} bytes`);
}

// The e2e server: the bundled real client in front of the real server
// actions (tests/harness.ts), in one Bun process.
//
//   GET  /                   index.html of the bundle (other bundle files by name)
//   POST /actions            { action, args } -> { ok: true, result }
//                            a throwing action -> 500 { ok: false, error: <its message> }
//   GET  /blobs/<key>        bytes stored through ctx.blobs.put
//   GET  /__invalidations    { count } — how often an action called
//                            ctx.invalidateQueries(); the SDK stand-in polls
//                            it so open pages refetch, as on the platform
//
// The test script and the server share the process, so a test reaches the
// same database directly: `server.harness.call("ingestSegments", …)` plays
// the background agent, `server.harness.spawned` lists the agent tasks the
// page asked for.
import { Actions, createHarness, type Harness, type HarnessSettings } from "../harness";
import { bundleClient } from "./build";

export type ActionCall = {
  action: string;
  args: unknown;
  ok: boolean;
  /** The message sent to the page when the action threw. */
  error?: string;
};

export type E2EServer = {
  /** Origin without a trailing slash, e.g. "http://127.0.0.1:41873". */
  url: string;
  /** The real actions on a fresh in-memory database (see tests/harness.ts). */
  harness: Harness;
  /** Actions the page called over HTTP, oldest first. Direct harness.call(…) calls are not listed. */
  actionLog: ActionCall[];
  stop(): Promise<void>;
};

type StaticFile = { bytes: Uint8Array; type: string };

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
};

function contentTypeOf(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

// The client is bundled once per process and served from memory: the files
// answered are the ones of this build, even when another e2e process
// rebuilds tests/.tmp/client-dist/ meanwhile.
let bundle: Promise<Map<string, StaticFile>> | undefined;

async function loadBundle(): Promise<Map<string, StaticFile>> {
  const built = await bundleClient();
  const files = new Map<string, StaticFile>();
  for (const [name, bytes] of built.files) files.set(name, { bytes, type: contentTypeOf(name) });
  return files;
}

function decodePath(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const NO_STORE = { "cache-control": "no-store" };

export async function startServer(opts: { port?: number; settings?: HarnessSettings | null } = {}): Promise<E2EServer> {
  const files = await (bundle ??= loadBundle());
  const harness = createHarness({ settings: opts.settings });
  const actionLog: ActionCall[] = [];

  async function handleAction(req: Request): Promise<Response> {
    let body: { action?: unknown; args?: unknown } | null;
    try {
      body = (await req.json()) as { action?: unknown; args?: unknown } | null;
    } catch {
      return Response.json({ ok: false, error: "request body is not JSON" }, { status: 400, headers: NO_STORE });
    }
    const action = body?.action;
    const args = body?.args ?? {};
    if (typeof action !== "string" || !Object.hasOwn(Actions, action)) {
      return Response.json({ ok: false, error: `unknown action: ${String(action)}` }, { status: 404, headers: NO_STORE });
    }
    try {
      const result = await harness.call(action as keyof typeof Actions, args as never);
      actionLog.push({ action, args, ok: true });
      return Response.json({ ok: true, result }, { headers: NO_STORE });
    } catch (e) {
      // The handlers throw Error with a message written for the user; the
      // page shows it, so it is passed through unchanged.
      const error = e instanceof Error ? e.message : String(e);
      actionLog.push({ action, args, ok: false, error });
      return Response.json({ ok: false, error }, { status: 500, headers: NO_STORE });
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/actions") {
        if (req.method !== "POST") return Response.json({ ok: false, error: "POST only" }, { status: 405, headers: NO_STORE });
        return handleAction(req);
      }
      if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
      if (path === "/__invalidations") return Response.json({ count: harness.invalidations.count }, { headers: NO_STORE });
      if (path.startsWith("/blobs/")) {
        const key = decodePath(path.slice("/blobs/".length));
        const blob = key == null ? undefined : harness.blobs.get(key);
        if (!blob) return new Response("blob not found", { status: 404, headers: NO_STORE });
        return new Response(blob.bytes, { headers: { "content-type": blob.contentType, ...NO_STORE } });
      }
      const name = path === "/" ? "index.html" : decodePath(path.slice(1));
      const file = name == null ? undefined : files.get(name);
      if (!file) return new Response("not found", { status: 404, headers: NO_STORE });
      return new Response(file.bytes, { headers: { "content-type": file.type, ...NO_STORE } });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    harness,
    actionLog,
    async stop() {
      await server.stop(true);
    },
  };
}

// `bun tests/e2e/serve.ts` — the app on a local port, for poking at it by hand.
if (import.meta.main) {
  const port = Number(process.env.PORT ?? "");
  const server = await startServer({ settings: null, ...(Number.isInteger(port) && port > 0 ? { port } : {}) });
  console.log(`e2e server: ${server.url}  (fresh in-memory database; Ctrl-C to stop)`);
}

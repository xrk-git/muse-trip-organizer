// Local stand-in for `@hatch/space-sdk/client` (see ./index.ts for why).
//
// `createActionClient` POSTs `{ action, args }` to `./actions`, which is what
// the e2e server in tests/e2e/serve.ts answers with the real server actions.
import { QueryClient } from "@tanstack/react-query";
import type { z } from "zod";
import type { ActionDef, ActionsModule } from "./index";

export const spaceQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

// On the platform a server-side `ctx.invalidateQueries()` — for example when
// a background agent calls an action — makes every open page refetch. The
// e2e server counts those calls at `./__invalidations`; the page polls the
// counter and invalidates its queries whenever it moves. The first answer
// only sets the baseline (it is requested before the app's first query), and
// a failed poll is ignored: the next one catches up.
const INVALIDATION_POLL_MS = 400;

function watchServerInvalidations(): void {
  let seen: number | null = null;
  let polling = false;
  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      const res = await fetch("./__invalidations", { cache: "no-store" });
      const body = res.ok ? ((await res.json()) as { count?: unknown } | null) : null;
      const count = body?.count;
      if (typeof count === "number") {
        if (seen !== null && count !== seen) void spaceQueryClient.invalidateQueries();
        seen = count;
      }
    } catch {
      // Server gone or request aborted (page closing): nothing to do.
    } finally {
      polling = false;
    }
  };
  void poll();
  setInterval(() => void poll(), INVALIDATION_POLL_MS);
}

// Only in a page: the module is also imported where there is no document
// (type checks, unit tests of client code).
if (typeof document !== "undefined") watchServerInvalidations();

type ActionFn<A> = A extends ActionDef<infer Req, infer Res> ? (args: z.input<Req>) => Promise<z.infer<Res>> : never;

export type ActionClient<A extends ActionsModule> = { [K in keyof A]: ActionFn<A[K]> };

export type ApiRequest<C, K extends keyof C> = C[K] extends (args: infer Req) => unknown ? Req : never;
export type ApiResponse<C, K extends keyof C> = C[K] extends (...args: never[]) => Promise<infer Res> ? Res : never;

export function createActionClient<A extends ActionsModule>(): ActionClient<A> {
  return new Proxy({} as ActionClient<A>, {
    get(_target, prop) {
      if (typeof prop !== "string") return undefined;
      return async (args: unknown) => {
        const res = await fetch("./actions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: prop, args: args ?? {} }),
        });
        const body = (await res.json().catch(() => null)) as { ok?: boolean; result?: unknown; error?: string } | null;
        if (!res.ok || !body || body.ok === false) {
          throw new Error(body?.error ?? `action ${prop} failed (${res.status})`);
        }
        return body.result;
      };
    },
  });
}

export function SafeAreaTopScrim(_props: { backgroundColor?: string }): null {
  return null;
}

export async function fileToBase64(file: Blob): Promise<{ dataBase64: string; mimeType: string }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return { dataBase64: btoa(binary), mimeType: file.type || "application/octet-stream" };
}

// Local stand-in for the server half of `@hatch/space-sdk`.
//
// The real SDK ships only with the hosting platform, so the app cannot be
// type-checked or run from a plain checkout. This module reproduces the small
// surface the app uses — `defineAction`, the privileged-contract helpers,
// `InferenceSchemaError`, `z` and the `Ctx` type — closely enough that the
// real `server/src/actions.ts` runs unmodified under `bun test`.
//
// The runtime shapes (`defineAction`, `definePrivilegedContracts`) mirror the
// SDK code bundled into `server/dist/actions.js`. The types are an
// approximation written from how the app calls them; they are for local
// checking only and are never deployed.
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

export { z };

// ---------- actions ----------

const ACTION_BRAND = "@hatch/space-sdk/action/v1";

export type InferenceImage = { dataBase64: string; mimeType: string };

export type WeatherContent = {
  location?: string | null;
  conditions?: {
    description?: string | null;
    temperature?: number | null;
    unit?: string | null;
    high?: number | null;
    low?: number | null;
  } | null;
  forecast_days?: Array<{
    date?: string | null;
    summary?: string | null;
    high?: number | null;
    low?: number | null;
    precipitation_chance?: number | null;
  }> | null;
  alerts?: unknown[] | null;
  sources?: Array<{ title: string; url: string }> | null;
};

export type SpawnTaskOptions = {
  expectsAction?: string;
  dedupeKey?: string;
  allowParallel?: boolean;
};

export type SpawnTaskResult = { ok: true; error?: undefined } | { ok: false; error: string };

export type PrivilegedContract<Req extends z.ZodType = z.ZodType, Res extends z.ZodType = z.ZodType> = {
  __brand: string;
  name: string;
  request: Req;
  response: Res;
  capabilities?: unknown;
  timeoutMs?: number;
};

export interface Ctx {
  db<TSchema extends Record<string, unknown>>(): BunSQLiteDatabase<TSchema>;
  invalidateQueries(): void;
  blobs: {
    put(key: string, bytes: Uint8Array, opts?: { contentType?: string }): Promise<void>;
    delete(key: string): Promise<void>;
    getUrl(key: string): Promise<string>;
  };
  inference: {
    complete<S extends z.ZodType>(prompt: string, opts: { schema: S; images?: InferenceImage[] }): Promise<z.infer<S>>;
  };
  agent: {
    spawnTask(message: string, opts?: SpawnTaskOptions): Promise<SpawnTaskResult>;
  };
  tool: {
    weather(query: string): Promise<{ content: WeatherContent }>;
    generate_media(
      prompt: string,
      opts?: { orientation?: "landscape" | "portrait" | "square" },
    ): Promise<{ blobKey?: string | null; contentType?: string | null } | null>;
  };
  executePrivileged<C extends PrivilegedContract>(contract: C, args: z.input<C["request"]>): Promise<z.infer<C["response"]>>;
}

export type ActionDef<Req extends z.ZodType = z.ZodType, Res extends z.ZodType = z.ZodType> = {
  __brand: string;
  request: Req;
  response: Res;
  description?: string;
  privileged?: PrivilegedContract[];
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.input<Res>> | z.input<Res>;
};

export type ActionsModule = Record<string, ActionDef<any, any>>;

export function defineAction<Req extends z.ZodType, Res extends z.ZodType>(spec: {
  request: Req;
  response: Res;
  description?: string;
  privileged?: PrivilegedContract<any, any>[];
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.input<Res>> | z.input<Res>;
}): ActionDef<Req, Res> {
  return {
    __brand: ACTION_BRAND,
    request: spec.request,
    response: spec.response,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.privileged !== undefined ? { privileged: spec.privileged } : {}),
    handler: spec.handler,
  };
}

// ---------- privileged contracts ----------

const PRIVILEGED_CONTRACT_BRAND = "@hatch/space-sdk/privileged-contract/v1";

type PrivilegedSpec = { request: z.ZodType; response: z.ZodType; capabilities?: unknown; timeoutMs?: number };

export function definePrivilegedContracts<S extends Record<string, PrivilegedSpec>>(
  specs: S,
): { [K in keyof S]: PrivilegedContract<S[K]["request"], S[K]["response"]> } {
  const contracts: Record<string, PrivilegedContract> = {};
  for (const [name, spec] of Object.entries(specs)) {
    contracts[name] = {
      __brand: PRIVILEGED_CONTRACT_BRAND,
      name,
      request: spec.request,
      response: spec.response,
      ...(spec.capabilities !== undefined ? { capabilities: spec.capabilities } : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    };
  }
  return contracts as { [K in keyof S]: PrivilegedContract<S[K]["request"], S[K]["response"]> };
}

export function definePrivilegedHandlers<C extends Record<string, PrivilegedContract>>(
  _contracts: C,
  handlers: { [K in keyof C]: (args: z.infer<C[K]["request"]>) => Promise<z.input<C[K]["response"]>> },
): { [K in keyof C]: (args: z.infer<C[K]["request"]>) => Promise<z.input<C[K]["response"]>> } {
  return handlers;
}

// ---------- inference errors ----------

const INFERENCE_SCHEMA_ERROR_BRAND = "@hatch/space-sdk/InferenceSchemaError/v1";

export type InferenceIssue = { path: Array<string | number>; message: string };

export class InferenceSchemaError extends Error {
  __brand = INFERENCE_SCHEMA_ERROR_BRAND;
  issues: InferenceIssue[];
  constructor(issues: InferenceIssue[]) {
    super(`Inference output failed schema validation (${issues.length} issue${issues.length === 1 ? "" : "s"})`);
    this.name = "InferenceSchemaError";
    this.issues = issues;
  }
  static is(value: unknown): value is InferenceSchemaError {
    if (value instanceof InferenceSchemaError) return true;
    return (
      typeof value === "object" &&
      value !== null &&
      "__brand" in value &&
      (value as { __brand: unknown }).__brand === INFERENCE_SCHEMA_ERROR_BRAND &&
      "issues" in value &&
      Array.isArray((value as { issues: unknown }).issues)
    );
  }
}

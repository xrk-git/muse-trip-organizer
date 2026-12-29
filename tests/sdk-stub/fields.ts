// Local stand-in for `@hatch/space-sdk/fields`.
//
// The app imports `actionFields` as a bundle-time macro and spreads
// `FIELDS.<action>.<field>` onto form inputs, so input limits come from the
// action's request schema instead of being repeated in the markup. This
// version derives the same kind of HTML constraint attributes (required,
// minLength, maxLength, min, max, pattern) from the zod request schemas.
// The attribute set is an approximation of the platform's; it exists so the
// client can be bundled and exercised locally.
import type { z } from "zod";
import type { ActionDef, ActionsModule } from "./index";

export type FieldAttrs = {
  name?: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: string;
};

type Unwrap<T> = T extends z.ZodOptional<infer I>
  ? Unwrap<I>
  : T extends z.ZodNullable<infer I>
    ? Unwrap<I>
    : T extends z.ZodDefault<infer I>
      ? Unwrap<I>
      : T;

type FieldsOfShape<S> = { [K in keyof S]: Unwrap<S[K]> extends z.ZodObject<infer Inner> ? FieldsOfShape<Inner> : FieldAttrs };

type FieldsOfAction<A> = A extends ActionDef<infer Req, z.ZodType>
  ? Req extends z.ZodObject<infer Shape>
    ? FieldsOfShape<Shape>
    : Record<string, never>
  : never;

export type ActionFields<A extends ActionsModule> = { [K in keyof A]: FieldsOfAction<A[K]> };

type Def = {
  type?: string;
  innerType?: { _zod?: { def?: Def } };
  shape?: Record<string, { _zod?: { def?: Def } }>;
  checks?: Array<{ _zod?: { def?: Record<string, unknown> } }>;
};

function defOf(schema: unknown): Def {
  return ((schema as { _zod?: { def?: Def } })?._zod?.def ?? {}) as Def;
}

function attrsFor(name: string, schema: unknown): FieldAttrs | Record<string, unknown> {
  let def = defOf(schema);
  let required = true;
  while (def.type === "optional" || def.type === "nullable" || def.type === "default") {
    required = false;
    def = defOf(def.innerType);
  }
  if (def.type === "object" && def.shape) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(def.shape)) out[key] = attrsFor(key, child);
    return out;
  }
  const attrs: FieldAttrs = { name };
  let hasMin = false;
  for (const check of def.checks ?? []) {
    const c = check?._zod?.def ?? {};
    const kind = c["check"];
    if (kind === "min_length" && typeof c["minimum"] === "number") {
      attrs.minLength = c["minimum"];
      hasMin = c["minimum"] > 0;
    } else if (kind === "max_length" && typeof c["maximum"] === "number") {
      attrs.maxLength = c["maximum"];
    } else if (kind === "greater_than" && typeof c["value"] === "number") {
      attrs.min = c["value"];
    } else if (kind === "less_than" && typeof c["value"] === "number") {
      attrs.max = c["value"];
    } else if (kind === "string_format" && c["pattern"] instanceof RegExp) {
      attrs.pattern = c["pattern"].source.replace(/^\^/, "").replace(/\$$/, "");
    }
  }
  if (required && (def.type !== "string" || hasMin)) attrs.required = true;
  return attrs;
}

async function loadFields(): Promise<Record<string, unknown>> {
  // Resolved from the bundler's working directory (the repository root).
  const mod = (await import(`${process.cwd()}/server/src/actions.ts`)) as { Actions: ActionsModule };
  const out: Record<string, unknown> = {};
  for (const [name, action] of Object.entries(mod.Actions)) {
    const def = defOf(action.request);
    const fields: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(def.shape ?? {})) fields[key] = attrsFor(key, child);
    out[name] = fields;
  }
  return out;
}

// A bundle-time macro: the bundler awaits the returned promise and inlines
// the resolved object, so callers see the plain value (hence the cast).
export function actionFields<A extends ActionsModule>(): ActionFields<A> {
  return loadFields() as unknown as ActionFields<A>;
}

// Both languages, everywhere: every piece of Chinese text in the sources is
// the second half of a tr("English", "中文") pair, its first half is
// English, and no pair is resolved before the language is known.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { REPO_ROOT } from "../harness";

const HAN = /[\u4e00-\u9fff]/;
// Full-width punctuation in an English sentence is a translation left half done.
const FULL_WIDTH = /[\u3000-\u303f\uff00-\uff5b\uff5d-\uffef]/;

// Chinese that is data the code compares with, not text it shows: city and
// hotel names, words that emails use, weekday names. Listed by the constant
// or function that holds it.
const DATA: Record<string, string[]> = {
  "server/src/identity.ts": ["CITY_PAIRS_RAW", "HOTEL_BRAND_TOKENS", "HOTEL_NOISE_TOKENS"],
  "server/src/derive.ts": ["ALSO_A_REGION"],
  "server/src/dates.ts": ["WEEKDAYS", "ZH_DATE_RE", "translateDates"],
  "server/src/actions.ts": ["stripProvenance", "reconcileImportBatchCounts"],
  "client/src/i18n.ts": ["WEEKDAYS"],
  "client/src/App.tsx": ["splitPriceText"],
  "client/src/pdf-export.ts": ["splitPriceText", "isBreakable"],
  "client/src/device.ts": ["phoneNumbers"],
  "client/src/money.ts": ["parsePrice"],
};
// The languages' own names, shown as they are in either language.
const SHOWN_IN_BOTH = new Set(["Language · 语言", "中文"]);
// An English prompt that lists what to search a mailbox for in other languages.
const FOREIGN_SEARCH_WORDS = "If the mailbox also has mail in other languages";

function sources(): string[] {
  const out: string[] = [];
  for (const dir of ["server/src", "client/src"]) {
    for (const name of readdirSync(join(REPO_ROOT, dir))) if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(`${dir}/${name}`);
  }
  return out.sort();
}

const isTr = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "tr";

function holder(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name && ts.isIdentifier(p.name) && (ts.isFunctionDeclaration(p) || p.parent.parent.parent.kind === ts.SyntaxKind.SourceFile)) return p.name.text;
  }
  return "";
}

type Problem = string;

function inspect(file: string): { untranslated: Problem[]; halfDone: Problem[]; tooEarly: Problem[]; pairs: number } {
  const text = readFileSync(join(REPO_ROOT, file), "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const at = (n: ts.Node): string => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const untranslated: Problem[] = [];
  const halfDone: Problem[] = [];
  const tooEarly: Problem[] = [];
  let pairs = 0;
  const literal = (n: ts.Node): string | null => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isJsxText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) return n.text;
    return null;
  };
  const visit = (n: ts.Node, side: "en" | "zh" | null, inFunction: boolean): void => {
    if (isTr(n)) {
      pairs += 1;
      if (!inFunction) tooEarly.push(`${at(n)} ${n.getText(sf).slice(0, 60)}`);
      const [en, zh] = n.arguments;
      if (en) visit(en, "en", inFunction);
      if (zh) visit(zh, "zh", inFunction);
      return;
    }
    const s = literal(n);
    if (s != null && side !== "zh" && !SHOWN_IN_BOTH.has(s.trim())) {
      if (side === "en" && (HAN.test(s) || FULL_WIDTH.test(s)) && !s.includes(FOREIGN_SEARCH_WORDS)) halfDone.push(`${at(n)} ${s.trim().slice(0, 60)}`);
      if (side == null && (HAN.test(s) || FULL_WIDTH.test(s)) && !(DATA[file] ?? []).includes(holder(n))) untranslated.push(`${at(n)} ${s.trim().slice(0, 60)}`);
    }
    ts.forEachChild(n, (c) => visit(c, side, inFunction || ts.isFunctionLike(n)));
  };
  visit(sf, null, false);
  return { untranslated, halfDone, tooEarly, pairs };
}

describe("every text has an English and a Chinese wording", () => {
  const reports = sources().map((file) => ({ file, ...inspect(file) }));

  test("no Chinese text is shown without an English one", () => {
    expect(reports.flatMap((r) => r.untranslated)).toEqual([]);
  });

  test("the English halves are English", () => {
    expect(reports.flatMap((r) => r.halfDone)).toEqual([]);
  });

  test("no text is resolved when a module loads, before the language is known", () => {
    expect(reports.flatMap((r) => r.tooEarly)).toEqual([]);
  });

  test("the check sees the pairs at all", () => {
    expect(reports.reduce((n, r) => n + r.pairs, 0)).toBeGreaterThan(1500);
  });
});

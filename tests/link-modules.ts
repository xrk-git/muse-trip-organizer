// The app's sources import bare packages (`drizzle-orm`, `zod`,
// `@hatch/space-sdk`, React…) and resolve them from the repository root.
// The root package.json cannot be installed outside the hosting platform
// (its SDK dependency is a platform-local file path), so tests install their
// own copy under tests/node_modules — including the SDK stand-in — and this
// script exposes it at the root as a symlink. The link is git-ignored and is
// never created on the platform, which installs the real dependencies.
import { existsSync, lstatSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const target = join(root, "tests", "node_modules");
const link = join(root, "node_modules");

if (!existsSync(target)) {
  console.error("tests/node_modules is missing — run `bun install` in tests/ first.");
  process.exit(1);
}
if (existsSync(link)) {
  const stat = lstatSync(link);
  console.log(stat.isSymbolicLink() ? "node_modules link already in place." : "A real node_modules exists at the repository root; leaving it alone.");
} else {
  symlinkSync(target, link, "dir");
  console.log("Linked node_modules -> tests/node_modules");
}

// Local stand-in for `@hatch/space-sdk/build`. The platform owns the real
// production bundle; tests bundle the client themselves in tests/e2e/build.ts.
export async function buildClient(): Promise<void> {
  throw new Error("buildClient is provided by the hosting platform. For a local bundle run `bun run e2e` in tests/.");
}

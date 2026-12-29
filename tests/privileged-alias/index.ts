// `@space/privileged` is not a package: server/tsconfig.json maps it, with
// `paths`, to the contract the platform generates from
// server/src/privileged.ts.
//
// Bun 1.4 follows that mapping when it runs server/src/actions.ts. Bun 1.3
// (the version the root package.json declares) ignores `paths` that come
// without a `baseUrl`, looks for a package of that name instead, and finds
// this one — which hands back the same generated module. Either way there is
// one instance of the contract.
export * from "../../server/.generated/privileged.contract";

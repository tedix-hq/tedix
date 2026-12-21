export * from "./control-plane-policy-packs";
export * from "./control-plane-runtime-profiles";
export * from "./control-plane-scope";

// Resolve `system-default` by slug through `queries/control-plane/definitions.ts`.
// Publishing a revision changes its ID, so a compiled-in ID becomes stale.

import type { CmsDatabase } from "@tedix/db/queries/cms-control-plane/client";

// Minimal structural types — each caller worker has its own auto-generated
// CloudflareEnv (from `wrangler types`) that resolves to a different
// physical @cloudflare/workers-types install via bun's hoisting. Importing
// the upstream types here makes the package non-portable. We declare the
// surface we actually call.

interface R2HttpMetadata {
	contentType?: string;
	cacheControl?: string;
}
interface R2PutOptions {
	httpMetadata?: R2HttpMetadata;
}
interface R2Object {
	key: string;
}
interface R2ListResult {
	objects: R2Object[];
	truncated: boolean;
	cursor?: string;
}
interface R2Bucket {
	get(
		key: string,
	): Promise<{ body: ReadableStream<Uint8Array<ArrayBuffer>> } | null>;
	put(
		key: string,
		value: ArrayBuffer | Uint8Array,
		opts?: R2PutOptions,
	): Promise<unknown>;
	delete(keys: string | string[]): Promise<void>;
	list(opts: { prefix?: string; cursor?: string }): Promise<R2ListResult>;
}

/**
 * Bindings the caller must supply for any operation that touches the
 * tenant_bundles row or the bundles R2 bucket. The provisioning package
 * is environment-agnostic — it doesn't know how to acquire these — so
 * each caller supplies its own runtime bindings.
 */
export interface CmsBundlesBindings {
	bundlesBucket: R2Bucket;
	platformDb: CmsDatabase;
}

/**
 * Test stub for the `cloudflare:workers` module.
 *
 * `apps/api`'s unit tests run under plain Node, where this Worker-runtime
 * module does not resolve. Anything reaching it here does so transitively:
 * `agents/observability/ai` — the `wrapAISDK` span wrapper behind
 * `src/lib/traced-ai.ts` — reads `tracing` to open GenAI spans, so a node test
 * that imports a kernel router loads it.
 *
 * `tracing` is deliberately an EMPTY object rather than a fake span API. The
 * wrapper selects its runtime with `typeof candidate?.startActiveSpan ===
 * "function"` and otherwise uses its own no-op tracer, so an inert value makes
 * the wrapper pass every call straight through to the real AI SDK. A stub that
 * imitated the span API would instead have tests exercising a fake tracer.
 * Span emission is a Worker-runtime concern; these tests assert model calls.
 *
 * Only the symbols actually referenced by code-under-test need to be present.
 */

import { onTestFinished, afterAll } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
	organizationStorageReceipts,
	identityRoutingCacheKeys,
} from "@tedix/db/schema/deletion-inventory";

// This binding serves the dedicated D1 deletion ledger and routing-cache
// fallback. Tests supply their own core database when they need core rows.
const storageLedger = new DatabaseSync(":memory:");
storageLedger.exec(
	schemaDdl(
		organizationStorageDeletions,
		organizationStorageWrites,
		organizationStorageReceipts,
		identityRoutingCacheKeys,
	),
);
afterAll(() => storageLedger.close());

export const exports = {};

export function waitUntil(work: Promise<unknown>) {
	onTestFinished(async () => {
		await work;
	});
}

export const enteredSpans: Array<{
	name: string;
	attributes: Record<string, string>;
}> = [];

export const tracing = {
	// The API's oRPC interceptor uses enterSpan. Leave startActiveSpan absent so
	// wrapAISDK still selects its own no-op tracer in Node tests.
	enterSpan: async <T>(
		name: string,
		callback: (span: {
			setAttribute: (key: string, value: string) => void;
		}) => T | Promise<T>,
	): Promise<T> => {
		const attributes: Record<string, string> = {};
		enteredSpans.push({ name, attributes });
		return callback({
			setAttribute(key, value) {
				attributes[key] = value;
			},
		});
	},
};

export class DurableObject {}
export class RpcTarget {}
export class WorkerEntrypoint {}
export class WorkflowEntrypoint {
	protected env: unknown;
	protected ctx: unknown;
	constructor(ctx?: unknown, env?: unknown) {
		this.ctx = ctx;
		this.env = env;
	}
}
const outputBodies = new Map<
	string,
	{ bytes: ArrayBuffer; contentType?: string; etag: string }
>();
let nextOutputBodyEtag = 0;
export const env = {
	DB: createD1Facade(storageLedger),
	TEDI_R2_BUCKET_NAME: "test-tedi-artifacts",
	SKILL_ARTIFACTS_BUCKET_NAME: "test-skill-artifacts",
	R2_BUCKET_NAME: "test-assets",
	CONTENT_CMS_BUCKET_NAME: "test-content-cms",
	R2_BUCKET: {
		async put(
			key: string,
			value: ArrayBuffer,
			options?: {
				httpMetadata?: { contentType?: string };
				onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
			},
		) {
			const etag = outputBodies.get(key)?.etag;
			const condition = options?.onlyIf;
			if (condition?.etagMatches && condition.etagMatches !== etag) return null;
			if (condition?.etagDoesNotMatch === "*" && etag !== undefined)
				return null;
			outputBodies.set(key, {
				bytes: value.slice(0),
				contentType: options?.httpMetadata?.contentType,
				etag: String(++nextOutputBodyEtag),
			});
			return {};
		},
		async get(key: string) {
			const object = outputBodies.get(key);
			return object
				? {
						etag: object.etag,
						arrayBuffer: async () => object.bytes.slice(0),
						httpMetadata: { contentType: object.contentType },
					}
				: null;
		},
		async head(key: string) {
			return outputBodies.has(key) ? { key } : null;
		},
		async list({
			prefix,
			limit = 1000,
			cursor,
		}: {
			prefix: string;
			limit?: number;
			cursor?: string;
		}) {
			const keys = [...outputBodies.keys()]
				.filter((key) => key.startsWith(prefix) && (!cursor || key > cursor))
				.sort();
			const page = keys.slice(0, limit);
			const truncated = keys.length > page.length;
			return {
				objects: page.map((key) => ({ key })),
				truncated,
				cursor: truncated ? page.at(-1) : undefined,
			};
		},
		async delete(keys: string[]) {
			for (const key of keys) outputBodies.delete(key);
		},
	},
};

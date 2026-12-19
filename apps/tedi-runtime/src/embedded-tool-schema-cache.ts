import type { TedixMcpRuntimeBinding } from "@tedix/mcp-client-core/runtime";
import {
	resolveEmbeddedToolSchemas,
	type EmbeddedToolSchemaResolution,
} from "./embedded-tool-schemas";
import type { AgentMcpRuntime } from "./mcp-client-runtime";

const SCHEMA_CACHE_TTL_MS = 10 * 60 * 1000;
// Retry transient misses sooner without re-describing permanent misses on every turn.
const PARTIAL_SCHEMA_CACHE_TTL_MS = 60 * 1000;
const SCHEMA_CACHE_MAX_ENTRIES = 64;

// Resolved metadata survives DO hibernation. The key keeps tenants separate.
const schemaCache = new Map<
	string,
	EmbeddedToolSchemaResolution & { resolvedAt: number }
>();

// Share in-flight reads only within one runtime: a new runtime still needs
// its own connection and authorization preparation.
const pendingSchemaReads = new WeakMap<
	AgentMcpRuntime,
	Map<string, Promise<EmbeddedToolSchemaResolution>>
>();

/** Same conversation owner, same namespace, same admitted callables — or a miss. */
export function embeddedSchemaCacheKey(
	binding: Pick<
		TedixMcpRuntimeBinding,
		"toolNamespacePrefix" | "toolAllowedCallables" | "conversationId"
	>,
): string {
	// `conversationId` is `${tediRef}:${sessionKey}`; the tedi is the tenant
	// boundary and the session is not, so only the first segment belongs here.
	const owner = String(binding.conversationId ?? "").split(":", 1)[0] ?? "";
	return `${owner}|${binding.toolNamespacePrefix ?? ""}|${[
		...new Set(binding.toolAllowedCallables ?? []),
	]
		.sort()
		.join(",")}`;
}

export function getCachedEmbeddedToolSchemas(
	key: string,
	now: () => number,
): EmbeddedToolSchemaResolution | undefined {
	const cached = schemaCache.get(key);
	if (!cached) return;
	const ttl = cached.missing.length
		? PARTIAL_SCHEMA_CACHE_TTL_MS
		: SCHEMA_CACHE_TTL_MS;
	if (now() - cached.resolvedAt < ttl) return cached;
}

export function readEmbeddedToolSchemas(
	runtime: AgentMcpRuntime,
	binding: TedixMcpRuntimeBinding,
	key: string,
) {
	let pending = pendingSchemaReads.get(runtime);
	if (!pending) {
		pending = new Map();
		pendingSchemaReads.set(runtime, pending);
	}
	const reads = pending;
	const existing = reads.get(key);
	if (existing) return { read: existing, source: "shared_inflight" };

	const read = resolveEmbeddedToolSchemas(
		binding.toolAllowedCallables ?? [],
		(code) => runtime.executeTool("tedix_mcp_code", { code }, { binding }),
	).finally(() => {
		reads.delete(key);
	});
	reads.set(key, read);
	return { read, source: "resolved" };
}

export function cacheEmbeddedToolSchemas(
	key: string,
	resolution: EmbeddedToolSchemaResolution,
	resolvedAt: number,
): void {
	schemaCache.set(key, { ...resolution, resolvedAt });
	// Drop the oldest insertion rather than grow with tenants.
	while (schemaCache.size > SCHEMA_CACHE_MAX_ENTRIES) {
		const oldest = schemaCache.keys().next().value;
		if (oldest === undefined) break;
		schemaCache.delete(oldest);
	}
}

export function invalidateEmbeddedToolSchemas(
	binding: TedixMcpRuntimeBinding,
): void {
	schemaCache.delete(embeddedSchemaCacheKey(binding));
}

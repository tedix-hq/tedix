import { parseAdapterScopeStrict } from "@tedix/api-contract/schemas/tool-adapter-scope";
import type { DbClient } from "@tedix/db/client";
import { getAdaptersByAppId } from "@tedix/db/queries/adapters";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import { resolveMcpToolRequiredScopes } from "@tedix/mcp-shared/auth/tool-scopes";

export async function validateToolAdapterScopeForApp(
	db: DbClient,
	appId: string,
	adapterScope: string | null | undefined,
) {
	const parsed = parseAdapterScopeStrict(adapterScope);
	if (!parsed.success || parsed.value.mode !== "ids") {
		return { valid: true, errors: [], warnings: [] };
	}

	const adapters = await getAdaptersByAppId(db, appId);
	const existingAdapterIds = new Set(adapters.map((adapter) => adapter.id));
	const missing = parsed.value.adapterIds.filter(
		(id) => !existingAdapterIds.has(id),
	);

	if (missing.length > 0) {
		return {
			valid: false,
			errors: [
				{
					path: "adapterScope",
					message: `adapterScope references unknown adapters for this app: ${missing.join(", ")}`,
				},
			],
			warnings: [],
		};
	}

	return { valid: true, errors: [], warnings: [] };
}

export async function simulateAdapterScope(
	db: DbClient,
	appId: string,
	adapterScope: string | null | undefined,
) {
	const parsed = parseAdapterScopeStrict(adapterScope);
	if (!parsed.success) {
		return {
			adapterScope: {
				mode: "invalid" as const,
				requestedIds: [] as string[],
				resolvedIds: [] as string[],
				totalAvailable: 0,
			},
			warnings: [],
		};
	}

	const adapters = await getAdaptersByAppId(db, appId);
	const totalAvailable = adapters.length;
	const adapterIdsByPriority = adapters
		.slice()
		.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
		.map((adapter) => adapter.id);

	if (parsed.value.mode === "all") {
		return {
			adapterScope: {
				mode: "all" as const,
				requestedIds: [] as string[],
				resolvedIds: adapterIdsByPriority,
				totalAvailable,
			},
			warnings: [],
		};
	}

	if (parsed.value.mode === "primary") {
		return {
			adapterScope: {
				mode: "primary" as const,
				requestedIds: [] as string[],
				resolvedIds: adapterIdsByPriority.slice(0, 1),
				totalAvailable,
			},
			warnings:
				totalAvailable === 0
					? [
							{
								path: "adapterScope",
								message:
									"No adapters are configured for this app; execution will fail until an adapter is added.",
							},
						]
					: [],
		};
	}

	const existingAdapterIds = new Set(adapters.map((adapter) => adapter.id));
	const resolvedIds = parsed.value.adapterIds.filter((id) =>
		existingAdapterIds.has(id),
	);
	const missingIds = parsed.value.adapterIds.filter(
		(id) => !existingAdapterIds.has(id),
	);

	return {
		adapterScope: {
			mode: "ids" as const,
			requestedIds: parsed.value.adapterIds,
			resolvedIds,
			totalAvailable,
		},
		warnings:
			missingIds.length > 0
				? [
						{
							path: "adapterScope",
							message: `Some adapter IDs are not present on this app and would fail at write time: ${missingIds.join(", ")}`,
						},
					]
				: [],
	};
}

/**
 * The capability scope each tool actually requires, resolved by the SAME
 * function the MCP edge enforces with (`resolveMcpToolRequiredScopes`, now in
 * packages/mcp-shared) rather than re-derived here.
 *
 * Two things make this honest rather than approximate:
 *
 *  - The mcpConfig is read the way the EDGE reads it —
 *    `normalizeAppMetadata(getAppMetadataJson(app))` — not raw off the column,
 *    so defaults filled at read time match enforcement.
 *  - No options object is passed, matching both edge call sites. `tools/list`
 *    passes none and `tools/call` passes `fallbackOnAuthenticatedAuthMode:
 *    false`, and the flag is tested with `=== true`, so the two resolve
 *    identically.
 *  - Namespace resolution reads the persisted endpoint/aggregate metadata and
 *    D1 Code Mode overrides through the shared edge resolver. Tool verbs are
 *    not namespaces.
 *
 * The list returns persisted rows whether enabled or disabled, while the edge
 * serves only `enabled: true` tools. A disabled row reports the scope it WOULD
 * require if enabled.
 */
function resolveRequiredScopes(
	tool: {
		toolId: string;
		toolTypeId?: string | null;
		config?: Record<string, unknown> | null;
		authRequired?: boolean | null;
		visibility?: string | null;
		annotations?: unknown;
		writeCapability?: unknown;
	},
	mcpConfig: Record<string, unknown> | undefined,
): string[] {
	const namespaceOverrides = mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	return resolveMcpToolRequiredScopes(
		{
			toolId: tool.toolId,
			toolTypeId: tool.toolTypeId,
			config: tool.config,
			authRequired: tool.authRequired ?? undefined,
			visibility: tool.visibility ?? undefined,
			annotations: tool.annotations as never,
			writeCapability: tool.writeCapability as never,
		},
		resolveMcpToolNamespace(tool, namespaceOverrides),
		mcpConfig,
	);
}

export function resolveScopeMetadata(
	tool: Parameters<typeof resolveRequiredScopes>[0],
	mcpConfig: Record<string, unknown> | undefined,
): { requiredScopes: string[] } | { scopeMappingMissing: true } {
	try {
		return { requiredScopes: resolveRequiredScopes(tool, mcpConfig) };
	} catch (error) {
		if (
			error instanceof Error &&
			// The resolver can report either the stored ID or its unprefixed name.
			error.message.startsWith("Missing MCP capability mapping for tool: ")
		)
			return { scopeMappingMissing: true };
		throw error;
	}
}

import attentionAppViews from "@tedix/api-contract/assets/attention-app-views.v2.json";
import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import type { DbClient } from "@tedix/db/client";
import {
	listToolContractHashesForSchemaSync,
	listToolIdsForSchemaSync,
} from "@tedix/db/queries/tools/schema-sync";
import { resolveTedixAdminAppId } from "./tool-projection-sync";
import {
	compareEndpointPath,
	endpointPathOf,
	projectionCandidates,
} from "./tool-schema-endpoints";
import {
	generatedToolIdForEndpoint,
	generateToolIdMap,
} from "./tool-schema-names";
import {
	contractProjectionOverrides,
	WORKFLOW_CATALOG_WIDGET_OVERRIDES,
} from "./tool-schema-overrides";
import { projectionContractHash } from "./tool-schema-projection";

/** Sync input plus the admin-app settings that only code can declare. */
export type EffectiveToolSchemaSyncOptions = ToolSchemaSyncInput & {
	toolIdRenames?: Record<string, string>;
};

const adminProjectionOverrides = contractProjectionOverrides();

/**
 * Merge the Tedix admin app's built-in projection overrides into the caller's
 * options. Extracted so the batch planner resolves tool ids from exactly the
 * same override set a batch run will use — a planner that missed an override
 * would hand batches a different id map than the one the collision guard
 * validated.
 */
export function resolveEffectiveToolSchemaSyncOptions(
	options: ToolSchemaSyncInput,
	appId: string,
	adminAppId: string | undefined,
): EffectiveToolSchemaSyncOptions {
	return appId === adminAppId
		? {
				...options,
				toolIdRenames: adminProjectionOverrides.toolIdRenames,
				toolIdOverrides: {
					...adminProjectionOverrides.toolIdOverrides,
					...options.toolIdOverrides,
				},
				kindOverrides: {
					...adminProjectionOverrides.kindOverrides,
					...options.kindOverrides,
				},
				widgetOverrides: {
					...WORKFLOW_CATALOG_WIDGET_OVERRIDES,
					...attentionAppViews.views,
					...options.widgetOverrides,
				},
			}
		: options;
}

export interface ToolSchemaSyncProjectionPlan {
	appId: string;
	/** Endpoint paths in deterministic codepoint order. Frozen batch input. */
	endpoints: string[];
	/** endpointPath -> tool id, collision-resolved across the WHOLE plan. */
	toolIds: Record<string, string>;
}

/**
 * Enumerate the projection work list without generating a single JSON Schema.
 *
 * Walking the contract registry costs ~2 ms and allocates nothing beyond the
 * already-resident zod graph; the memory that exhausted the unscoped Worker run
 * is spent inside `buildProjectedTool` (`z.toJSONSchema` + re-validation +
 * `stableStringify` + `sha256` per endpoint). Planning is therefore cheap enough
 * to run whole, which is what makes deterministic batching possible.
 *
 * The tool id map MUST be resolved here, over the complete candidate set, and
 * sliced per batch. `generateToolIdMap` disambiguates colliding ids across the
 * set it is given, and `upsertTool` matches on `(app_id, tool_id)` — so a map
 * recomputed per batch would emit the same bare id for two endpoints in
 * different batches and let the later batch silently clobber the earlier
 * batch's row, with the residual-collision guard seeing only one member and
 * staying quiet.
 */
export function planToolSchemaSyncProjection(
	options: ToolSchemaSyncInput,
	adminAppId: string,
): ToolSchemaSyncProjectionPlan {
	const { appId, candidates, resolved } = resolveProjectionPlan(
		options,
		adminAppId,
	);
	const toolIds: Record<string, string> = {};
	const endpoints: string[] = [];
	for (const candidate of candidates) {
		const path = endpointPathOf(candidate);
		endpoints.push(path);
		const resolvedToolId = resolved.get(path);
		if (resolvedToolId) toolIds[path] = resolvedToolId;
	}
	return { appId, endpoints, toolIds };
}

function resolveProjectionPlan(
	options: ToolSchemaSyncInput,
	adminAppId: string,
) {
	const appId = options.appId ?? adminAppId;
	const effective = resolveEffectiveToolSchemaSyncOptions(
		options,
		appId,
		adminAppId,
	);
	const candidates = projectionCandidates(effective).sort(compareEndpointPath);
	const resolved = generateToolIdMap(candidates, effective.toolIdOverrides);
	return { appId, effective, candidates, resolved };
}

export interface ToolSchemaSyncIncrementalPlan extends ToolSchemaSyncProjectionPlan {
	/** Endpoints skipped because their stored row carries the current hash. */
	unchanged: number;
	/** Endpoints whose schemas cannot be generated; no batch could project them. */
	unsupported: string[];
}

/**
 * Projection plan narrowed to endpoints whose code-derived projection changed.
 *
 * Every candidate's contract hash is computed here, one endpoint at a time so
 * no generated schema outlives its hash (~1,000 endpoints is well under a
 * second), and compared with the hash stored on the row a batch would match
 * — by `config.endpoint` for rpc rows, else by the resolved tool id, the same
 * lookup `runToolProjectionSync` uses. A missing row or a missing or different
 * hash plans the endpoint; an unchanged deploy plans nothing.
 *
 * The tool id map is still resolved over the whole candidate set, then sliced
 * to the planned endpoints, so collision handling is identical to a full walk.
 */
export async function planIncrementalToolSchemaSyncProjection(
	db: DbClient,
	options: ToolSchemaSyncInput,
	adminAppId: string,
): Promise<ToolSchemaSyncIncrementalPlan> {
	const { appId, effective, candidates, resolved } = resolveProjectionPlan(
		options,
		adminAppId,
	);
	const rows = await listToolContractHashesForSchemaSync(db, appId);
	const byEndpoint = new Map<string, string | null>();
	const toolIdByEndpoint = new Map<string, string>();
	const byToolId = new Map<string, string | null>();
	for (const row of rows) {
		byToolId.set(row.toolId, row.contractHash);
		if (row.transport === "rpc" && typeof row.endpoint === "string") {
			byEndpoint.set(row.endpoint, row.contractHash);
			toolIdByEndpoint.set(row.endpoint, row.toolId);
		}
	}

	const endpoints: string[] = [];
	const toolIds: Record<string, string> = {};
	const unsupported: string[] = [];
	let unchanged = 0;
	for (const candidate of candidates) {
		const path = endpointPathOf(candidate);
		const resolvedToolId =
			resolved.get(path) ?? generatedToolIdForEndpoint(candidate);
		let contractHash: string;
		try {
			contractHash = await projectionContractHash(candidate, {
				toolIdOverrides: effective.toolIdOverrides,
				kindOverrides: effective.kindOverrides,
				widgetOverrides: effective.widgetOverrides,
				resolvedToolId,
				regenerateToolIds: effective.regenerateToolIds,
			});
		} catch {
			unsupported.push(path);
			continue;
		}
		const stored = byEndpoint.has(path)
			? byEndpoint.get(path)
			: byToolId.get(resolvedToolId);
		// The contract hash never sees the stored tool_id, so a row that still
		// carries a retired id matches it and must be planned explicitly.
		const renamePending =
			effective.toolIdRenames?.[path] !== undefined &&
			effective.toolIdRenames[path] === toolIdByEndpoint.get(path);
		if (stored === contractHash && !renamePending) {
			unchanged++;
			continue;
		}
		endpoints.push(path);
		const planned = resolved.get(path);
		if (planned) toolIds[path] = planned;
	}
	return { appId, endpoints, toolIds, unchanged, unsupported };
}

export interface ToolSchemaSyncRowPlan {
	appId: string;
	/** Stored tool ids in deterministic order. Frozen batch input. */
	toolIds: string[];
}

/**
 * Schema-mode work list: the app's stored tool ids, ordered by the same stable
 * key the sync reads rows with. Reads one column per row so planning never
 * materializes the ~3 MB of schema/config JSON that the batches page in.
 */
export async function planToolSchemaSyncRows(
	db: DbClient,
	options: ToolSchemaSyncInput,
): Promise<ToolSchemaSyncRowPlan> {
	const appId = options.appId ?? (await resolveTedixAdminAppId(db));
	const stored = await listToolIdsForSchemaSync(db, appId);
	const requested = options.toolIds ? new Set(options.toolIds) : null;
	const toolIds = (
		requested ? stored.filter((toolId) => requested.has(toolId)) : stored
	).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	return { appId, toolIds };
}

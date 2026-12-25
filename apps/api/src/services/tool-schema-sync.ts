import type {
	ToolSchemaSyncInput,
	ToolSchemaSyncResult,
} from "@tedix/api-contract/contracts/tool-schema-sync";
import type { DbClient } from "@tedix/db/client";
import { getAppByUniqueSlug } from "@tedix/db/queries/apps";
import { listMcpInventoryApps } from "@tedix/db/queries/mcp-subscription-targets";
import {
	listToolsForSchemaSync,
	listToolsForSchemaSyncScoped,
} from "@tedix/db/queries/tools/schema-sync";
import { publishMcpListChangedEvents } from "../lib/mcp-cache-invalidation";
import {
	resolveTedixAdminAppId,
	runToolProjectionSync,
	TEDIX_ADMIN_APP_SLUG,
} from "./tool-projection-sync";
import { endpointPathOf, projectionCandidates } from "./tool-schema-endpoints";
import { generateToolIdMap } from "./tool-schema-names";
import { resolveEffectiveToolSchemaSyncOptions } from "./tool-schema-sync-plan";
import { runToolSchemaRowSync } from "./tool-schema-rows-sync";

/**
 * After an applied (non-dry-run) sync that changed rows, nudge live MCP
 * subscribers on the synced app: tool rows changed, so tools/list and the
 * derived ui:// widget resource list are stale. No-op without an env (test
 * and CLI callers) — publishMcpListChangedEvents itself no-ops when the
 * MCP_SERVICE binding is absent.
 *
 * A batched sync therefore calls `runToolSchemaSync` WITHOUT an env per batch
 * and invokes this once, after every batch succeeded, so subscribers are never
 * told to re-read a half-projected tool surface.
 */
export async function publishToolSchemaSyncEvents(
	db: DbClient,
	env: CloudflareEnv | undefined,
	result: ToolSchemaSyncResult,
): Promise<void> {
	if (!env || !result.apply) return;
	if (result.created + result.updated + result.deleted === 0) return;
	const apps = await listMcpInventoryApps(db, [result.appId]);
	await publishMcpListChangedEvents(env, { apps }, [
		"notifications/tools/list_changed",
		"notifications/resources/list_changed",
	]);
}

export async function runToolSchemaSync(
	db: DbClient,
	options: ToolSchemaSyncInput,
	env?: CloudflareEnv,
): Promise<ToolSchemaSyncResult> {
	const appId = options.appId ?? (await resolveTedixAdminAppId(db));
	// A tenant projection names its own app and must not require the platform
	// admin app: a fresh local database has none, and first-run onboarding
	// projects workspace tools into the new tenant gateway.
	const adminAppId = options.appId
		? (await getAppByUniqueSlug(db, TEDIX_ADMIN_APP_SLUG))?.id
		: appId;
	const effectiveOptions = resolveEffectiveToolSchemaSyncOptions(
		options,
		appId,
		adminAppId,
	);
	const mode = options.mode ?? "schema";
	const source = options.source ?? "rpc";
	const target = options.target ?? "both";
	const apply = options.apply ?? false;

	if (source !== "rpc") {
		throw new Error(`Unsupported tool schema source: ${source}`);
	}

	if (mode === "projection") {
		// Resolve the work list and the tool id map BEFORE touching D1 so the
		// row read can be scoped to exactly the rows this run can match.
		const endpoints = projectionCandidates(effectiveOptions);
		const resolvedToolIds = generateToolIdMap(
			endpoints,
			effectiveOptions.toolIdOverrides,
		);
		// An explicitly scoped run (one batch of a batched sync) reads only the
		// rows it can possibly match. `runToolProjectionSync` looks an existing
		// row up by exactly two keys — the endpoint path and the resolved tool id
		// — so scoping the read to those two key sets returns the same rows the
		// unscoped read would have matched. Anything wider is memory the batch
		// does not need: the Tedix admin app carries ~3 MB of schema/config JSON.
		const projectionRows = options.endpoints?.length
			? await listToolsForSchemaSyncScoped(db, appId, {
					endpoints: endpoints.map(endpointPathOf),
					toolIds: [...resolvedToolIds.values(), ...(options.toolIds ?? [])],
				})
			: await listToolsForSchemaSync(db, appId);
		const projectionResult = await runToolProjectionSync(
			db,
			projectionRows,
			endpoints,
			resolvedToolIds,
			{
				...effectiveOptions,
				appId,
				source,
				target,
				apply,
				mode,
			},
		);
		await publishToolSchemaSyncEvents(db, env, projectionResult);
		return projectionResult;
	}

	const result = await runToolSchemaRowSync(
		db,
		options,
		appId,
		mode,
		source,
		target,
		apply,
	);
	await publishToolSchemaSyncEvents(db, env, result);
	return result;
}

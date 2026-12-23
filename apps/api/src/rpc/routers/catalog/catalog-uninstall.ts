import type {
	UninstallTenantMcpAppInput,
	UninstallTenantMcpAppOutput,
} from "@tedix/api-contract/schemas/catalog-install";
import { updateApp } from "@tedix/db/queries/app-records";
import { getAppBySlugForOrg } from "@tedix/db/queries/apps";
import { purgeMcpAggregateCache } from "../../../lib/mcp-cache-invalidation";
import { auditActor, emitAuditEvent } from "../../audit-helpers";
import { episodeTraceId } from "../../episode-trace";
import type { BaseContext } from "../../orpc";
import {
	detachAggregateAppEntries,
	readAggregateApps,
	readNamespaceToolScopes,
	removeNamespaceToolScopes,
	sanitizeNamespace,
} from "./catalog-aggregate-apps";
import { mcpConfigRecord, metadataRecord } from "./catalog-installability";
import { resolveTenantMcpTargetAggregator } from "./tenant-openapi-install";

export async function uninstallTenantMcpAppFromAggregator(
	context: BaseContext,
	input: UninstallTenantMcpAppInput,
): Promise<UninstallTenantMcpAppOutput> {
	const { orgId, targetAggregator } = await resolveTenantMcpTargetAggregator(
		context,
		input.targetAggregatorSlug,
	);
	const slug = input.slug?.toLowerCase();
	const metadata = metadataRecord(targetAggregator.metadata);
	const mcpConfig = mcpConfigRecord(metadata);
	// Entries link by id: resolve the slug to the org's app first. A slug that
	// names no app detaches nothing.
	const linkedApp = slug
		? await getAppBySlugForOrg(context.db, slug, orgId)
		: null;
	const aggregateApps = readAggregateApps(mcpConfig);
	const { aggregateEntry, remainingAggregateApps } =
		slug && !linkedApp
			? { aggregateEntry: null, remainingAggregateApps: aggregateApps }
			: detachAggregateAppEntries(aggregateApps, {
					appId: linkedApp?.id,
					prefix: input.prefix,
				});
	const scopeKeys = aggregateEntry
		? [
				aggregateEntry.prefix,
				input.prefix,
				sanitizeNamespace(aggregateEntry.slug),
				aggregateEntry.slug,
			].filter((value): value is string => typeof value === "string")
		: [];
	const { toolScopes, removedKeys } =
		input.removeToolScopes && aggregateEntry
			? removeNamespaceToolScopes(mcpConfig, scopeKeys)
			: {
					toolScopes: readNamespaceToolScopes(mcpConfig),
					removedKeys: [],
				};
	if (aggregateEntry && !input.dryRun) {
		await updateApp(context.db, targetAggregator.id, {
			metadata: {
				...metadata,
				mcpConfig: {
					...mcpConfig,
					aggregateApps: remainingAggregateApps,
					toolScopes,
				},
			},
			updatedAt: new Date().toISOString(),
		});
		await purgeMcpAggregateCache(context.env, "tenant-catalog-uninstall");
		const serviceBindingTediId =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		const traceId = episodeTraceId(context.headers);
		const mcpExecutionId =
			context.headers.get("X-Tedix-Mcp-Execution-Id") ??
			context.headers.get("x-tedix-mcp-execution-id");
		const mcpToolId =
			context.headers.get("X-Tedix-Mcp-Tool-Id") ??
			context.headers.get("x-tedix-mcp-tool-id");
		const actor =
			context.authType === "service-binding"
				? {
						actorId: serviceBindingTediId ?? "service-binding",
						actorType: serviceBindingTediId
							? ("tedi" as const)
							: ("service" as const),
						actorMetadata: {
							source: context.authType,
							tediId: serviceBindingTediId,
							delegatedBy: "service-binding",
						},
					}
				: auditActor(context);
		await emitAuditEvent(context.db, {
			organizationId: orgId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "catalog.tenant_mcp_app.uninstalled",
			resourceType: "app",
			resourceId: targetAggregator.id,
			metadata: {
				...actor.actorMetadata,
				aggregateEntry,
				removedToolScopeKeys: removedKeys,
				traceId,
				mcpExecutionId,
				mcpToolId,
			},
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
	}
	return {
		dryRun: input.dryRun,
		detached: Boolean(aggregateEntry),
		targetAggregator: {
			id: targetAggregator.id,
			slug: targetAggregator.slug,
			organizationId: targetAggregator.organizationId,
		},
		aggregateEntry,
		removedToolScopeKeys: removedKeys,
		remainingAggregateApps,
		summary: aggregateEntry
			? input.dryRun
				? `Dry run: would detach "${aggregateEntry.slug}" from "${targetAggregator.slug}".`
				: `Detached "${aggregateEntry.slug}" from "${targetAggregator.slug}".`
			: `No matching aggregate app was installed on "${targetAggregator.slug}".`,
	};
}

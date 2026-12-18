import { ORPCError } from "@orpc/server";
import type {
	InstallTenantMcpAppsInput,
	InstallTenantMcpAppsOutput,
} from "@tedix/api-contract/schemas/catalog-install";
import { getCatalogAppBySlug } from "@tedix/db/queries/catalog/get-app";
import { listCatalogApps } from "@tedix/db/queries/catalog/list-apps";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { installTenantMcpAppFromCatalog } from "./catalog-install";

function catalogQuerySlug(query: string): string {
	return query
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

type CatalogInstallCandidate = {
	keywordsForDiscovery: string[] | null;
	keywordsForTriggering: string[] | null;
};

/**
 * Prefer an operator-maintained exact catalog alias over broad prose matches.
 * A query such as "outlook" can occur incidentally in many descriptions; the
 * canonical Microsoft entry declares it as a discovery keyword and must win
 * even when the lexical SQL rank places a generic prose hit first.
 */
function selectCatalogInstallCandidate<T extends CatalogInstallCandidate>(
	query: string,
	candidates: readonly T[],
): T | null {
	const normalizedQuery = query.trim().toLowerCase();
	const exactAlias = candidates.find((candidate) =>
		[
			...(candidate.keywordsForDiscovery ?? []),
			...(candidate.keywordsForTriggering ?? []),
		].some((keyword) => keyword.trim().toLowerCase() === normalizedQuery),
	);
	return exactAlias ?? candidates[0] ?? null;
}

async function resolveCatalogInstallQuery(
	db: BaseContext["db"],
	query: string,
) {
	const exact = await getCatalogAppBySlug(db, catalogQuerySlug(query));
	if (exact) return exact;
	const { apps } = await listCatalogApps(db, {
		search: query,
		sortBy: "relevance",
		limit: 25,
		offset: 0,
	});
	return selectCatalogInstallCandidate(query, apps);
}

function installBlockReason(error: unknown): string {
	if (error instanceof ORPCError && error.message.trim()) return error.message;
	console.error("[catalog] Tenant MCP app installation failed", {
		exception: safeExceptionTopology(error),
	});
	return "This catalog app could not be installed.";
}

/**
 * Resolve product-language catalog queries and install every prepared result.
 * Each entry is preflighted before its mutation so an unprepared app produces a
 * precise per-app blocker without preventing independent ready apps.
 */
export async function installTenantMcpAppsFromCatalog(
	context: BaseContext,
	input: InstallTenantMcpAppsInput,
): Promise<InstallTenantMcpAppsOutput> {
	const queries = [
		...new Map(
			input.catalogAppQueries.map((query) => [
				query.trim().toLowerCase(),
				query,
			]),
		).values(),
	];
	const results: InstallTenantMcpAppsOutput["results"] = [];

	for (const query of queries) {
		const catalogApp = await resolveCatalogInstallQuery(context.db, query);
		if (!catalogApp) {
			results.push({
				query,
				status: "not_found",
				catalogAppId: null,
				catalogAppSlug: null,
				catalogAppName: null,
				proxySlug: null,
				requiresConnection: false,
				connectUrl: null,
				reason: `No released catalog app matched "${query}".`,
			});
			continue;
		}

		try {
			const result = await installTenantMcpAppFromCatalog(context, {
				catalogAppId: catalogApp.id,
				targetAggregatorSlug: input.targetAggregatorSlug,
				visibility: "private",
				toolScopes: ["mcp:content.write"],
				dryRun: input.dryRun,
			});
			results.push({
				query,
				status: input.dryRun ? "would_install" : "installed",
				catalogAppId: result.catalogApp.id,
				catalogAppSlug: result.catalogApp.slug,
				catalogAppName: result.catalogApp.name,
				proxySlug: result.proxyApp.slug,
				requiresConnection: result.requiresConnection ?? false,
				connectUrl: result.connectUrl ?? null,
				reason: result.connectionMessage ?? null,
			});
		} catch (error) {
			results.push({
				query,
				status: "blocked",
				catalogAppId: catalogApp.id,
				catalogAppSlug: catalogApp.slug,
				catalogAppName: catalogApp.name,
				proxySlug: null,
				requiresConnection: false,
				connectUrl: null,
				reason: installBlockReason(error),
			});
		}
	}

	const installedCount = results.filter((result) =>
		input.dryRun
			? result.status === "would_install"
			: result.status === "installed",
	).length;
	const blockedCount = results.length - installedCount;
	const action = input.dryRun ? "ready to install" : "installed";
	return {
		dryRun: input.dryRun,
		installedCount,
		blockedCount,
		results,
		summary: `${installedCount} catalog app${installedCount === 1 ? "" : "s"} ${action}; ${blockedCount} blocked or not found.`,
	};
}

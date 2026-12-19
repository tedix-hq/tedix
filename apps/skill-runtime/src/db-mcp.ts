import type { DbClient } from "@tedix/db/client";
import {
	recordMissingSkillMcpAppBindings,
	repairSkillMcpAppBindings,
	resolveSkillMcpNamespaceSlugs,
} from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import * as runtimeStore from "@tedix/db/queries/skill-runtime-store/gateway";
import { logRuntimeFailure } from "./control-log";
import { skillRuntimeDb } from "./db";

/**
 * Resolve manifest-friendly namespace names to real apps/mcp slugs.
 * Lookup order: exact slug match, then `${namespace}-tedix` (the common
 * tedix-aggregator pattern). Returns a map; namespaces with no match get
 * an underscore→dash fallback handled by the dispatch shim.
 */
export async function resolveNamespaceSlugs(
	db: D1Database | DbClient,
	namespaces: string[],
): Promise<Record<string, string>> {
	if (namespaces.length === 0) return {};
	const candidates = new Set<string>();
	for (const ns of namespaces) {
		candidates.add(ns);
		candidates.add(`${ns}-tedix`);
		candidates.add(ns.replace(/_/g, "-"));
	}
	const rows = await runtimeStore.listRuntimeAppSlugs(
		skillRuntimeDb(db),
		Array.from(candidates),
	);
	const known = new Set(rows.map((row) => row.slug));

	const out: Record<string, string> = {};
	for (const ns of namespaces) {
		if (known.has(ns)) {
			out[ns] = ns;
		} else if (known.has(`${ns}-tedix`)) {
			out[ns] = `${ns}-tedix`;
		} else if (known.has(ns.replace(/_/g, "-"))) {
			out[ns] = ns.replace(/_/g, "-");
		}
		// else: leave unset; resolveMcpTarget routes unmapped namespaces to the
		// org-wide aggregate under the prefixed wire name (gateway namespaces
		// like `seo`/`cognitive` are not apps).
	}
	return out;
}

/**
 * Namespace → slug map for a skill run's declared namespaces. A namespace the
 * skill bound to an app id (`skill_entries.mcp_app_bindings`) routes to that
 * app's current slug, so an app rename does not detach the skill; unbound
 * namespaces keep the slug matching of {@link resolveNamespaceSlugs}.
 *
 * Lazy backfill: a namespace that still resolved by slug is bound to that
 * app (org-owned or public only) so a later rename keeps working. The write is
 * best-effort and never changes this run's routing.
 */
export async function resolveSkillNamespaceSlugs(
	db: D1Database | DbClient,
	params: {
		orgId: string;
		skillId: string;
		namespaces: string[];
		runId?: string;
	},
): Promise<Record<string, string>> {
	if (params.namespaces.length === 0) return {};
	const client = skillRuntimeDb(db);
	let resolved: Awaited<ReturnType<typeof resolveSkillMcpNamespaceSlugs>>;
	try {
		resolved = await resolveSkillMcpNamespaceSlugs(client, {
			organizationId: params.orgId,
			skillId: params.skillId,
			namespaces: params.namespaces,
		});
	} catch (error) {
		logRuntimeFailure(
			"workflow.mcp_app_binding_lookup.failed",
			error,
			params.runId,
		);
		return resolveNamespaceSlugs(db, params.namespaces);
	}
	if (Object.keys(resolved.backfill).length > 0) {
		try {
			await recordMissingSkillMcpAppBindings(client, {
				organizationId: params.orgId,
				skillId: params.skillId,
				bindings: resolved.backfill,
			});
		} catch (error) {
			logRuntimeFailure(
				"workflow.mcp_app_binding_backfill.failed",
				error,
				params.runId,
			);
		}
	}
	if (Object.keys(resolved.repair).length > 0) {
		try {
			await repairSkillMcpAppBindings(client, {
				organizationId: params.orgId,
				skillId: params.skillId,
				bindings: resolved.repair,
			});
		} catch (error) {
			logRuntimeFailure(
				"workflow.mcp_app_binding_repair.failed",
				error,
				params.runId,
			);
		}
	}
	return resolved.namespaceToSlug;
}

/**
 * Org-owned Code Mode gateway plus the owning tedi's configured namespace.
 *
 * Neither value is safely derivable from the organization/tedi slug:
 * `acme-s-workspace-*` owns `acme-unified`, and a tedi such as
 * `acme-operator` is intentionally exposed as `operator`. Resolve both from
 * the same organization-scoped app metadata that apps/mcp uses to construct
 * the aggregate surface. The tedi lookup is also organization-scoped so a
 * forged cross-tenant run tuple fails closed.
 */
export interface SkillWorkflowMcpGateway {
	slug: string;
	tediNamespace: string | null;
}

function parseAppMetadata(value: unknown): Record<string, unknown> | null {
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value);
			return parsed && typeof parsed === "object"
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	}
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: null;
}

function configuredTediNamespace(
	metadata: Record<string, unknown>,
	tediSlug: string,
): string | null {
	const mcpConfig =
		metadata.mcpConfig && typeof metadata.mcpConfig === "object"
			? (metadata.mcpConfig as Record<string, unknown>)
			: null;
	const aggregateTedis = mcpConfig?.aggregateTedis;
	if (!Array.isArray(aggregateTedis)) return null;
	for (const value of aggregateTedis) {
		if (!value || typeof value !== "object") continue;
		const entry = value as Record<string, unknown>;
		if (entry.slug !== tediSlug) continue;
		const rawNamespace =
			typeof entry.namespace === "string" && entry.namespace.trim()
				? entry.namespace
				: tediSlug;
		return rawNamespace.replace(/[^a-zA-Z0-9_]/g, "_");
	}
	return null;
}

export async function resolveSkillWorkflowMcpGateway(
	db: D1Database | DbClient,
	organizationId: string,
	tediId: string,
): Promise<SkillWorkflowMcpGateway | null> {
	const tedi = await runtimeStore.getRuntimeTediSlug(
		skillRuntimeDb(db),
		organizationId,
		tediId,
	);
	if (!tedi?.slug) return null;

	const rows = await runtimeStore.listRuntimeGatewayApps(
		skillRuntimeDb(db),
		organizationId,
	);
	const candidates: SkillWorkflowMcpGateway[] = [];
	for (const row of rows) {
		if (row.organization_id !== organizationId) continue;
		const metadata = parseAppMetadata(row.metadata);
		if (!metadata) continue;
		const mcpConfig =
			metadata.mcpConfig && typeof metadata.mcpConfig === "object"
				? (metadata.mcpConfig as Record<string, unknown>)
				: null;
		const aggregateApps = mcpConfig?.aggregateApps;
		if (
			!mcpConfig ||
			!Array.isArray(aggregateApps) ||
			aggregateApps.length === 0 ||
			mcpConfig.authMode !== "authenticated" ||
			mcpConfig.codeMode !== true
		) {
			continue;
		}
		candidates.push({
			slug: row.slug,
			tediNamespace: configuredTediNamespace(metadata, tedi.slug),
		});
	}
	const chosen =
		candidates.find((candidate) => candidate.slug.endsWith("-unified")) ??
		candidates[0];
	return chosen ?? null;
}

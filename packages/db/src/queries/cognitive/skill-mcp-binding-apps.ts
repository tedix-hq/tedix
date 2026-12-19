import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/dialect";
import { apps } from "../../schema/apps";
import { chunkForBoundParams } from "../../utils/batch";
import { mcpNamespaceSlugCandidates } from "./skill-mcp-slugs";

export type SkillMcpAppBindings = Record<string, string>;

export function readBindings(value: unknown): SkillMcpAppBindings {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: SkillMcpAppBindings = {};
	for (const [namespace, appId] of Object.entries(value)) {
		if (typeof appId === "string" && appId.length > 0) out[namespace] = appId;
	}
	return out;
}

type BindableApp = Pick<typeof apps.$inferSelect, keyof typeof appColumns>;

export const appColumns = {
	id: apps.id,
	slug: apps.slug,
	organizationId: apps.organizationId,
	visibility: apps.visibility,
	metadata: apps.metadata,
};

export function isBindable(app: BindableApp, organizationId: string): boolean {
	return app.organizationId === organizationId || app.visibility === "public";
}

export async function groupAppsBySlug(
	db: DbClient,
	slugs: string[],
): Promise<Map<string, BindableApp[]>> {
	const bySlug = new Map<string, BindableApp[]>();
	for (const chunk of chunkForBoundParams([...new Set(slugs)], 50)) {
		const rows = await db
			.select(appColumns)
			.from(apps)
			.where(inArray(apps.slug, chunk));
		for (const app of rows) {
			const matches = bySlug.get(app.slug);
			if (matches) matches.push(app);
			else bySlug.set(app.slug, [app]);
		}
	}
	return bySlug;
}

export async function listAppsByIds(
	db: DbClient,
	ids: string[],
): Promise<BindableApp[]> {
	const rows: BindableApp[] = [];
	for (const chunk of chunkForBoundParams([...new Set(ids)], 50)) {
		rows.push(
			...(await db
				.select(appColumns)
				.from(apps)
				.where(inArray(apps.id, chunk))),
		);
	}
	return rows;
}

function matchBySlug(
	namespace: string,
	organizationId: string,
	bySlug: ReadonlyMap<string, BindableApp[]>,
	gatewayAppIds: ReadonlySet<string>,
): BindableApp | undefined {
	const candidates = mcpNamespaceSlugCandidates(namespace)
		.flatMap((slug) => bySlug.get(slug) ?? [])
		.filter((app) => isBindable(app, organizationId));
	return candidates.find((app) => gatewayAppIds.has(app.id)) ?? candidates[0];
}

/**
 * App ids the organization's unified gateway aggregates
 * (`mcpConfig.aggregateApps`). Only the Code Mode gateway counts (the same
 * choice as `getOrganizationAggregatorGateways`): an app that itself wraps a
 * base app (`github-tedix` over `github`) is not the gateway.
 */
export async function listOrganizationGatewayAppIds(
	db: DbClient,
	organizationId: string,
): Promise<Set<string>> {
	const rows = await db
		.select({ slug: apps.slug, metadata: apps.metadata })
		.from(apps)
		.where(
			and(
				eq(apps.organizationId, organizationId),
				sql`${jsonRead(db, apps.metadata, ["mcpConfig", "aggregateApps"])} IS NOT NULL`,
			),
		);
	const gateways = rows.filter((row) => {
		const config = (
			row.metadata as { mcpConfig?: Record<string, unknown> } | null
		)?.mcpConfig;
		return config?.codeMode === true && config.authMode === "authenticated";
	});
	const gateway =
		gateways.find((row) => row.slug.endsWith("-unified")) ?? gateways[0];
	const entries = (
		gateway?.metadata as { mcpConfig?: { aggregateApps?: unknown } } | null
	)?.mcpConfig?.aggregateApps;
	const ids = new Set<string>();
	if (Array.isArray(entries))
		for (const entry of entries)
			if (entry && typeof entry.appId === "string") ids.add(entry.appId);
	return ids;
}

/**
 * The app a namespace resolves to: its bound app, unless the gateway
 * aggregates a different app that matches the namespace and the bound one is
 * not aggregated (a stale binding).
 */
export function preferGatewayApp(
	namespace: string,
	organizationId: string,
	bound: BindableApp | undefined,
	bySlug: ReadonlyMap<string, BindableApp[]>,
	gatewayAppIds: ReadonlySet<string>,
): BindableApp | undefined {
	const matched = matchBySlug(namespace, organizationId, bySlug, gatewayAppIds);
	if (!bound || !isBindable(bound, organizationId)) return matched;
	if (gatewayAppIds.has(bound.id) || !matched || !gatewayAppIds.has(matched.id))
		return bound;
	return matched;
}

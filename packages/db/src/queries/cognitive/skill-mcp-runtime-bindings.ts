import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import { skillEntries } from "../../schema/cognitive";
import {
	groupAppsBySlug,
	listAppsByIds,
	listOrganizationGatewayAppIds,
	preferGatewayApp,
	readBindings,
	type SkillMcpAppBindings,
} from "./skill-mcp-binding-apps";
import {
	bindableNamespaces,
	isReservedMcpNamespace,
	mcpNamespaceSlugCandidates,
} from "./skill-mcp-slugs";

/**
 * Dispatch-time namespace → slug map for one skill. A bound namespace routes
 * to its app's current slug; an unbound (or stale) one falls back to slug
 * matching. Namespaces with no match stay unset so the bridge routes them to
 * the org aggregate. Reserved platform namespaces never produce an entry:
 * no app may own them, and a same-named app row would otherwise become the
 * dispatch target and the source slug the manifest authorization check
 * requires. The exception is `os`, which resolves only to its platform app
 * `tedix` and is never bound or backfilled.
 *
 * `backfill` lists slug-matched namespaces whose app is bindable, for
 * {@link recordMissingSkillMcpAppBindings}.
 */
export async function resolveSkillMcpNamespaceSlugs(
	db: DbClient,
	params: {
		organizationId: string;
		skillId: string;
		namespaces: string[];
	},
): Promise<{
	namespaceToSlug: Record<string, string>;
	backfill: SkillMcpAppBindings;
	repair: SkillMcpAppBindings;
}> {
	const namespaces = [...new Set(params.namespaces)];
	const namespaceToSlug: Record<string, string> = {};
	const backfill: SkillMcpAppBindings = {};
	const repair: SkillMcpAppBindings = {};
	if (!namespaces.length) return { namespaceToSlug, backfill, repair };

	const [row] = await db
		.select({ mcpAppBindings: skillEntries.mcpAppBindings })
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.id, params.skillId),
				eq(skillEntries.organizationId, params.organizationId),
			),
		)
		.limit(1);
	const bindings = readBindings(row?.mcpAppBindings);
	const bound = bindableNamespaces(namespaces).filter(
		(namespace) => bindings[namespace],
	);
	const byId = new Map(
		(bound.length
			? await listAppsByIds(
					db,
					bound.map((namespace) => bindings[namespace]!),
				)
			: []
		).map((app) => [app.id, app]),
	);
	const gatewayAppIds = await listOrganizationGatewayAppIds(
		db,
		params.organizationId,
	);
	const bySlug = await groupAppsBySlug(
		db,
		namespaces.flatMap(mcpNamespaceSlugCandidates),
	);
	for (const namespace of namespaces) {
		const reserved = isReservedMcpNamespace(namespace);
		// OS is the one reserved surface with a fixed platform app (tedix, see
		// mcpNamespaceSlugCandidates); it still resolves, but is never bound.
		if (reserved && namespace !== "os") continue;
		const boundApp = bound.includes(namespace)
			? byId.get(bindings[namespace]!)
			: undefined;
		const app = preferGatewayApp(
			namespace,
			params.organizationId,
			boundApp,
			bySlug,
			gatewayAppIds,
		);
		if (!app) continue;
		namespaceToSlug[namespace] = app.slug;
		if (reserved || !row) continue;
		if (!bindings[namespace]) backfill[namespace] = app.id;
		else if (bindings[namespace] !== app.id) repair[namespace] = app.id;
	}
	return { namespaceToSlug, backfill, repair };
}

/**
 * Add bindings for namespaces the skill has not bound yet. Existing keys win
 * (`json_patch(new, existing)`), so a concurrent content write is never
 * overwritten; `updated_at` and the revision are left alone because the skill
 * itself did not change.
 */
export async function recordMissingSkillMcpAppBindings(
	db: DbClient,
	params: {
		organizationId: string;
		skillId: string;
		bindings: SkillMcpAppBindings;
	},
): Promise<void> {
	if (!Object.keys(params.bindings).length) return;
	await db
		.update(skillEntries)
		.set({
			mcpAppBindings:
				coreStore(db) === "postgres"
					? sql`${jsonParameter(db, params.bindings)} || coalesce(${skillEntries.mcpAppBindings}, '{}'::jsonb)`
					: sql`json_patch(${JSON.stringify(params.bindings)}, coalesce(${skillEntries.mcpAppBindings}, '{}'))`,
		})
		.where(
			and(
				eq(skillEntries.id, params.skillId),
				eq(skillEntries.organizationId, params.organizationId),
			),
		);
}

/**
 * Replace stale bindings: namespaces whose bound app gave way to the app the
 * organization's gateway aggregates. New keys win (`json_patch(existing, new)`).
 */
export async function repairSkillMcpAppBindings(
	db: DbClient,
	params: {
		organizationId: string;
		skillId: string;
		bindings: SkillMcpAppBindings;
	},
): Promise<void> {
	if (!Object.keys(params.bindings).length) return;
	await db
		.update(skillEntries)
		.set({
			mcpAppBindings:
				coreStore(db) === "postgres"
					? sql`coalesce(${skillEntries.mcpAppBindings}, '{}'::jsonb) || ${jsonParameter(db, params.bindings)}`
					: sql`json_patch(coalesce(${skillEntries.mcpAppBindings}, '{}'), ${JSON.stringify(params.bindings)})`,
		})
		.where(
			and(
				eq(skillEntries.id, params.skillId),
				eq(skillEntries.organizationId, params.organizationId),
			),
		);
}

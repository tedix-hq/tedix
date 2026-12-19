import { readSkillToolRefs } from "@tedix/api-contract/utils/skill-frontmatter";
import { projectCatalogMeta } from "@tedix/mcp-shared/catalog-projection";
import type { CatalogToolEntry } from "./codemode-catalog-entries";
import { writeCodeModeLog } from "./codemode-telemetry";
import type { ServerContext } from "./server-context";
import { getCachedOrgSkillDiscovery } from "./skill-discovery-cache";

/**
 * Compact skill rows for discovery: the org library joins the one discovery
 * surface so a task query ("run measurement loop") surfaces the recorded
 * procedure above raw verbs, instead of requiring agents to already know the
 * skills.* namespace exists. Rows are summary-projected (never full SKILL.md)
 * and fetched lazily on the first ranked search, cached per org for one minute
 * with a five-second skill-write invalidation fence. Fetch failure degrades to
 * tools-only discovery.
 */
interface SkillDiscoveryRow {
	kind: "skill";
	uri: string;
	slug: string;
	name: string;
	displayName: string;
	description: string;
	lifecycleState?: string;
	successCount?: number;
	/** Namespaces or callables from the skill's frontmatter `tools` key. */
	toolRefs: string[];
}

/** Linked tools shown on one skill row; the rest are counted, not listed. */
const MAX_SKILL_ROW_TOOLS = 12;

/**
 * Catalog entries a skill's `tools` refs name: a namespace ref selects every
 * canonical tool in it, a `namespace.tool` ref selects that callable. A ref
 * whose namespace this gateway does not mount (skills recorded inside a tedi
 * call `tedis.create_task`; Connect mounts that tool as
 * `<org>_unified_tedix.create_task`) resolves by tool name within the skill's
 * own organization. Anything else is returned as unresolved.
 */
export function resolveSkillTools(
	catalog: Record<string, Record<string, CatalogToolEntry>>,
	refs: readonly string[],
	organization?: string,
): { entries: CatalogToolEntry[]; unresolved: string[] } {
	const entries = new Map<string, CatalogToolEntry>();
	const unresolved: string[] = [];
	for (const ref of refs) {
		const dot = ref.indexOf(".");
		let matches: CatalogToolEntry[];
		if (dot < 0) {
			matches = Object.values(catalog[ref] ?? {});
		} else {
			const namespace = ref.slice(0, dot);
			const tool = ref.slice(dot + 1);
			const entry = catalog[namespace]?.[tool];
			matches = entry
				? [entry]
				: namespace in catalog
					? []
					: Object.values(catalog)
							.map((tools) => tools[tool])
							.filter(
								(candidate): candidate is CatalogToolEntry =>
									candidate !== undefined &&
									(!organization || candidate.organization === organization),
							)
							.slice(0, 1);
		}
		if (matches.length === 0) unresolved.push(ref);
		for (const entry of matches) entries.set(entry.callable, entry);
	}
	return { entries: [...entries.values()], unresolved };
}

/** Compact linked-tool rows: enough to call or skip each without searching. */
export function skillToolFields(
	catalog: Record<string, Record<string, CatalogToolEntry>>,
	refs: readonly string[],
	organization?: string,
): Record<string, unknown> {
	if (refs.length === 0) return {};
	const { entries, unresolved } = resolveSkillTools(
		catalog,
		refs,
		organization,
	);
	const tools = entries.slice(0, MAX_SKILL_ROW_TOOLS).map((entry) => {
		const projected = projectCatalogMeta(entry, false, false) as Record<
			string,
			unknown
		>;
		return Object.fromEntries(
			[
				"callable",
				"description",
				"descriptionTruncated",
				"annotations",
				"authorized",
				"requiredScopes",
				"missingScopes",
			]
				.filter((key) => projected[key] !== undefined)
				.map((key) => [key, projected[key]]),
		);
	});
	return {
		tools,
		...(entries.length > tools.length
			? { toolsOmitted: entries.length - tools.length }
			: {}),
		...(unresolved.length > 0 ? { unresolvedTools: unresolved } : {}),
	};
}

type SkillDiscoveryContext = Partial<
	Pick<ServerContext, "apiClient" | "apiOrganizationId" | "env" | "ctx">
>;

const skillDiscoveryRowsCache = new WeakMap<
	SkillDiscoveryContext,
	Promise<SkillDiscoveryRow[]>
>();

const SKILL_DISCOVERY_HIDDEN_LIFECYCLES = new Set([
	"draft",
	"stale",
	"archived",
]);

export function getSkillDiscoveryRows(
	serverCtx: SkillDiscoveryContext,
): Promise<SkillDiscoveryRow[]> {
	const cached = skillDiscoveryRowsCache.get(serverCtx);
	if (cached) return cached;
	const loaded = (async (): Promise<SkillDiscoveryRow[]> => {
		if (!serverCtx.apiClient?.skills?.listByOrg || !serverCtx.env) return [];
		try {
			const result = await getCachedOrgSkillDiscovery({
				apiClient: serverCtx.apiClient,
				orgId: serverCtx.apiOrganizationId,
				env: serverCtx.env,
				ctx: serverCtx.ctx,
			});
			const rows: SkillDiscoveryRow[] = [];
			for (const entry of result.entries ?? []) {
				const lifecycle = (entry as { lifecycleState?: string | null })
					.lifecycleState;
				if (lifecycle && SKILL_DISCOVERY_HIDDEN_LIFECYCLES.has(lifecycle)) {
					continue;
				}
				const slug = entry.slug ?? entry.id;
				rows.push({
					kind: "skill",
					uri: `skill://${slug}/SKILL.md`,
					slug,
					name: slug,
					displayName: entry.title,
					description:
						entry.description ??
						entry.summary ??
						entry.title ??
						"Recorded org skill.",
					...(lifecycle ? { lifecycleState: lifecycle } : {}),
					...(typeof entry.successCount === "number"
						? { successCount: entry.successCount }
						: {}),
					// Summary listings truncate content, so the API reads `tools`
					// first; full content is parsed for an older API.
					toolRefs: entry.tools ?? readSkillToolRefs(entry.content ?? ""),
				});
			}
			return rows;
		} catch (error) {
			writeCodeModeLog(() =>
				console.warn(
					"[MCP] Skill discovery rows unavailable:",
					error instanceof Error ? error.message : error,
				),
			);
			return [];
		}
	})();
	skillDiscoveryRowsCache.set(serverCtx, loaded);
	return loaded;
}

/**
 * The mounted callable that loads a recorded skill, or undefined when none is
 * executable here. A direct `skills` namespace wins. On an aggregate surface
 * the loader lives under per-organization namespaces, so the one belonging to
 * the organization whose skills were listed is used; a single loader with no
 * conflicting organization is accepted too. Anything else is ambiguous.
 */
export function skillLoaderCallable(
	catalog: Record<string, Record<string, CatalogToolEntry>>,
	namespaceOrganizations: ReadonlyMap<string, string>,
	organizationId: string | undefined,
): string | undefined {
	const direct = catalog.skills?.get_skills_for_mcp;
	if (direct) return direct.callable;
	const owners = Object.entries(catalog)
		.filter(([, tools]) => tools.get_skills_for_mcp)
		.map(([ns, tools]) => ({
			organization: namespaceOrganizations.get(ns),
			callable: tools.get_skills_for_mcp!.callable,
		}));
	const sameOrg = owners.filter(
		(owner) => organizationId && owner.organization === organizationId,
	);
	if (sameOrg.length === 1) return sameOrg[0]!.callable;
	if (
		owners.length === 1 &&
		(!owners[0]!.organization || owners[0]!.organization === organizationId)
	) {
		return owners[0]!.callable;
	}
	return undefined;
}

/**
 * Recorded procedures with a track record rank above unproven ones for the
 * same term match: proven/crystallized skills earned their place through the
 * promotion gate; active skills have shipped at least once.
 */
export function skillLifecycleBoost(
	lifecycleState: string | undefined,
): number {
	if (lifecycleState === "proven" || lifecycleState === "crystallized")
		return 4;
	if (lifecycleState === "active") return 2;
	return 0;
}

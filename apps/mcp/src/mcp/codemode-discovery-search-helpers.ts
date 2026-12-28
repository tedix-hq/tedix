import {
	isTediNativeInterfaceTool,
	mirroredSkillWorkflowSurface,
	splitCallable,
	type CatalogPageEntry,
	type CatalogToolEntry,
	type tediNativeInterfaceGroups,
	type workflowTediOwners,
} from "./codemode-catalog-entries";
import { namedAppBonus, scoreCatalogSearch } from "./codemode-catalog-search";
import { CONNECT_PLATFORM_NAMESPACE } from "./codemode-connect-platform";
import type { Catalog, MountedCatalog } from "./codemode-mounted-catalog";

export function filterDiscoveryCatalog(
	{
		catalog,
		platformAliases,
		platformCatalogFor,
		retiredAliases,
	}: Pick<
		MountedCatalog,
		"catalog" | "platformAliases" | "platformCatalogFor" | "retiredAliases"
	>,
	{
		query,
		namespaceFilter,
		organizationId,
		legacyCatalog,
	}: {
		query: string | undefined;
		namespaceFilter: string | undefined;
		organizationId: string | undefined;
		legacyCatalog: Record<string, CatalogToolEntry> | undefined;
	},
): Catalog {
	let searchCatalog =
		!namespaceFilter && organizationId === undefined
			? catalog
			: Object.fromEntries(
					Object.entries(
						legacyCatalog ? { [namespaceFilter!]: legacyCatalog } : catalog,
					)
						.filter(([ns]) => !namespaceFilter || ns === namespaceFilter)
						.map(([ns, tools]) => [
							ns,
							organizationId !== undefined
								? ns === CONNECT_PLATFORM_NAMESPACE && platformAliases.size
									? platformCatalogFor(organizationId)
									: Object.fromEntries(
											Object.entries(tools).filter(
												([, meta]) => meta.organization === organizationId,
											),
										)
								: tools,
						]),
				);
	// A retired name appears only for a query that names it exactly.
	if (!query) return searchCatalog;
	const exactQuery = query.trim();
	for (const [ns, aliases] of retiredAliases) {
		if (namespaceFilter && ns !== namespaceFilter) continue;
		const name = exactQuery.startsWith(`${ns}.`)
			? exactQuery.slice(ns.length + 1)
			: exactQuery;
		const entry = Object.hasOwn(aliases, name) ? aliases[name] : undefined;
		if (
			!entry ||
			(organizationId !== undefined && entry.organization !== organizationId)
		)
			continue;
		searchCatalog = {
			...searchCatalog,
			[ns]: { ...searchCatalog[ns], [name]: entry },
		};
	}
	return searchCatalog;
}

export function scoreDiscoveryCatalog(
	searchCatalog: Catalog,
	{
		canonicalCatalog,
		terms,
		scoreSchema,
		tediOwners,
		roleGroups,
		platformNamespaces,
	}: {
		canonicalCatalog: Catalog;
		terms: string[];
		scoreSchema: boolean;
		tediOwners: ReturnType<typeof workflowTediOwners>;
		roleGroups: ReturnType<typeof tediNativeInterfaceGroups> | null;
		platformNamespaces: ReadonlySet<string>;
	},
): CatalogPageEntry[] {
	const rankedByCallable = new Map<string, CatalogPageEntry>();
	// for...in: Object.entries allocated a pair per row per search.
	for (const ns in searchCatalog) {
		const tools = searchCatalog[ns]!;
		const platform = platformNamespaces.has(ns);
		const appBonus = platform ? 0 : namedAppBonus(terms, ns, tools);
		for (const name in tools) {
			const meta = tools[name]!;
			const roleGroup = roleGroups?.get(name);
			const isGroupedRoleVerb =
				roleGroup !== undefined && isTediNativeInterfaceTool(meta);
			if (isGroupedRoleVerb && ns !== roleGroup[0]!.namespace) {
				continue;
			}
			const match = scoreCatalogSearch(
				terms,
				ns,
				name,
				meta,
				scoreSchema,
				platform,
				appBonus,
			);
			if (!match) continue;
			const mirror = mirroredSkillWorkflowSurface(ns, name, meta);
			const canonical = mirror
				? splitCallable(mirror.canonicalCallable)
				: { namespace: ns, tool: name };
			const canonicalMeta =
				canonicalCatalog[canonical.namespace]?.[canonical.tool];
			// A mirror is collapsed only when its canonical callable is mounted.
			// Otherwise keep the directly executable owner result.
			const targetMeta = canonicalMeta ?? meta;
			const targetNamespace = canonicalMeta ? canonical.namespace : ns;
			const targetTool = canonicalMeta ? canonical.tool : name;
			const callable = targetMeta.callable;
			const prior = rankedByCallable.get(callable);
			if (prior?.score !== undefined && prior.score >= match.score) continue;
			const groupOwners = isGroupedRoleVerb
				? roleGroup!.filter((owner) => owner.namespace !== ns)
				: undefined;
			rankedByCallable.set(callable, {
				namespace: targetNamespace,
				tool: targetTool,
				score: match.score,
				get meta() {
					return {
						...targetMeta,
						...(tediOwners.get(callable)
							? { equivalentTediOwners: tediOwners.get(callable) }
							: groupOwners && groupOwners.length > 0
								? { equivalentTediOwners: groupOwners }
								: {}),
						_match: match,
					};
				},
			});
		}
	}
	return [...rankedByCallable.values()];
}

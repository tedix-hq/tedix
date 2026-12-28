import { projectCatalogMeta } from "@tedix/mcp-shared/catalog-projection";
import {
	type CatalogToolEntry,
	workflowTediOwners,
	tediNativeInterfaceGroups,
	isTediNativeInterfaceTool,
	mirroredSkillWorkflowSurface,
	splitCallable,
	type CatalogPageEntry,
} from "./codemode-catalog-entries";
import {
	type CatalogDiscoveryResult,
	createCatalogDiscoveryResult,
} from "./codemode-discovery-result";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export {
	type CatalogDiscoveryResult,
	compactCatalogDiscoveryResult,
} from "./codemode-discovery-result";

const DEFAULT_DISCOVERY_LIMIT = 10;

const MAX_DISCOVERY_LIMIT = 100;

// Schema-bearing pages carry a full input JSON Schema per row, so a naive
// includeParameters search at the normal default limit is the single largest
// discovery payload (measured ~62k est. tokens over a 223-tool namespace).

// Full definitions stay bounded even when the caller asks for a broad page.
export const SCHEMA_DISCOVERY_DEFAULT_LIMIT = 5;

const DISCOVERY_SEARCH_ARGUMENT_TYPES = {
	query: "string",
	namespace: "string",
	organization: "string",
	limit: "number",
	offset: "number",
	includeParameters: "boolean",
	includeOutputSchema: "boolean",
	includeMetadata: "boolean",
	detail: "string",
} as const;

/**
 * `compact` (default) rows carry what a caller needs to pick and call a tool:
 * callable, a one-line description, authorization and the organization name.
 * `full` restores the catalog row (labels, annotations, policy metadata,
 * freshness and nearest-namespace hints); includeMetadata implies it.
 */
export type DiscoveryDetail = "compact" | "full";

const DISCOVERY_DETAILS: readonly DiscoveryDetail[] = ["compact", "full"];

export function normalizeDiscoverySearchInput(input: unknown): {
	includeParameters: boolean;
	includeOutputSchema: boolean;
	includeMetadata: boolean;
	detail: DiscoveryDetail;
	limit: number;
	offset: number;
	query: string;
	namespace: string;
	organization: string;
} {
	const record = asRecord(input);
	const accepted = `use { ${Object.keys(DISCOVERY_SEARCH_ARGUMENT_TYPES).join(", ")} }`;
	if (input !== undefined && typeof input !== "string" && !record) {
		throw new Error(
			`discover.search: expected a string or argument object; ${accepted}`,
		);
	}
	if (record) {
		const unknown = Object.keys(record).filter(
			(key) => !Object.hasOwn(DISCOVERY_SEARCH_ARGUMENT_TYPES, key),
		);
		if (unknown.length) {
			throw new Error(
				`discover.search: unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.map((key) => JSON.stringify(key)).join(", ")}; ${accepted}`,
			);
		}
		for (const [key, type] of Object.entries(DISCOVERY_SEARCH_ARGUMENT_TYPES)) {
			const value = record[key];
			if (
				value !== undefined &&
				(typeof value !== type ||
					(type === "number" && !Number.isFinite(value)))
			) {
				throw new Error(
					`discover.search: invalid argument "${key}"; expected ${type}; ${accepted}`,
				);
			}
		}
		if (
			record.detail !== undefined &&
			!DISCOVERY_DETAILS.includes(record.detail as DiscoveryDetail)
		) {
			throw new Error(
				`discover.search: invalid argument "detail"; expected "compact" or "full"; ${accepted}`,
			);
		}
	}
	const rawLimit = record?.limit;
	const rawOffset = record?.offset;
	const includeParameters = record?.includeParameters === true;
	// outputSchema blobs dominate discovery payload size (full JSON Schema per
	// tool); keep them out of the default response so casual discovery stays
	// lean and survives client-side truncation. Opt in with
	// { includeOutputSchema: true } when planning downstream composition.
	const includeOutputSchema = record?.includeOutputSchema === true;
	return {
		query: (typeof input === "string"
			? input
			: typeof record?.query === "string"
				? record.query
				: ""
		).trim(),
		organization:
			typeof record?.organization === "string"
				? record.organization.trim()
				: "",
		includeParameters,
		includeOutputSchema,
		includeMetadata: record?.includeMetadata === true,
		detail:
			record?.detail === "full" || record?.includeMetadata === true
				? "full"
				: "compact",
		namespace:
			typeof record?.namespace === "string" ? record.namespace.trim() : "",
		limit: clampCatalogNumber(
			typeof rawLimit === "number"
				? rawLimit
				: includeParameters || includeOutputSchema
					? SCHEMA_DISCOVERY_DEFAULT_LIMIT
					: DEFAULT_DISCOVERY_LIMIT,
			1,
			includeParameters || includeOutputSchema
				? SCHEMA_DISCOVERY_DEFAULT_LIMIT
				: MAX_DISCOVERY_LIMIT,
		),
		offset: clampCatalogNumber(
			typeof rawOffset === "number" ? rawOffset : 0,
			0,
		),
	};
}

function clampCatalogNumber(
	value: number,
	min: number,
	max = Number.MAX_SAFE_INTEGER,
) {
	if (!Number.isFinite(value)) return min;
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function paginateCatalog(
	catalog: Record<string, Record<string, CatalogToolEntry>>,
	limit: number,
	offset: number,
	includeParameters: boolean,
	includeOutputSchema: boolean,
	extraMeta?: Record<string, unknown>,
	namespaceFiltered = false,
	preferredTediNamespace?: string,
	includeMetadata = false,
): CatalogDiscoveryResult {
	const tediOwners = workflowTediOwners(catalog);
	// Filtered browsing shows a worker's own rows; unfiltered browsing
	// collapses repeated role verbs onto one representative row.
	const roleGroups = namespaceFiltered
		? null
		: tediNativeInterfaceGroups(catalog, preferredTediNamespace);
	// localeCompare per comparison dominated this sort at catalog scale; a
	// precomputed rank map preserves the same ordering with integer compares.
	const namespaceRank = new Map(
		Object.keys(catalog)
			.sort((a, b) => a.localeCompare(b))
			.map((ns, rank) => [ns, rank]),
	);
	const entries = Object.entries(catalog)
		.flatMap(([namespace, tools]) =>
			Object.entries(tools).flatMap(([tool, meta]) => {
				const roleGroup = roleGroups?.get(tool);
				const isGroupedRoleVerb =
					roleGroup !== undefined && isTediNativeInterfaceTool(meta);
				if (isGroupedRoleVerb && namespace !== roleGroup[0]!.namespace) {
					return [];
				}
				const mirror = mirroredSkillWorkflowSurface(namespace, tool, meta);
				if (mirror) {
					const canonical = splitCallable(mirror.canonicalCallable);
					if (catalog[canonical.namespace]?.[canonical.tool]) return [];
				}
				const groupOwners = isGroupedRoleVerb
					? roleGroup!.filter((owner) => owner.namespace !== namespace)
					: undefined;
				return [
					{
						namespace,
						tool,
						meta: {
							...meta,
							...(tediOwners.get(meta.callable)
								? {
										equivalentTediOwners: tediOwners.get(meta.callable),
									}
								: groupOwners && groupOwners.length > 0
									? { equivalentTediOwners: groupOwners }
									: {}),
						},
					},
				];
			}),
		)
		.sort((a, b) =>
			a.namespace === b.namespace
				? a.tool.localeCompare(b.tool)
				: (namespaceRank.get(a.namespace) ?? 0) -
					(namespaceRank.get(b.namespace) ?? 0),
		);
	return paginateCatalogEntries(
		entries,
		limit,
		offset,
		includeParameters,
		includeOutputSchema,
		extraMeta,
		includeMetadata,
	);
}

export function paginateCatalogEntries(
	entries: CatalogPageEntry[],
	limit: number,
	offset: number,
	includeParameters: boolean,
	includeOutputSchema: boolean,
	extraMeta?: Record<string, unknown>,
	includeMetadata = false,
): CatalogDiscoveryResult {
	const page = entries.slice(offset, offset + limit);
	const resultsArray: unknown[] = [];
	const namespaceMaps: Record<string, unknown> = {};
	for (const entry of page) {
		const projected = projectCatalogMeta(
			entry.meta,
			includeParameters,
			includeOutputSchema,
			false,
			includeMetadata,
		);
		const namespaceTools = asRecord(namespaceMaps[entry.namespace]) ?? {};
		namespaceTools[entry.tool] = projected;
		namespaceMaps[entry.namespace] = namespaceTools;
		// Flat ranked array for model-natural iteration and slicing.
		resultsArray.push(projected);
	}
	return createCatalogDiscoveryResult(resultsArray, namespaceMaps, {
		pagination: {
			limit,
			offset,
			total: entries.length,
		},
		...extraMeta,
	});
}

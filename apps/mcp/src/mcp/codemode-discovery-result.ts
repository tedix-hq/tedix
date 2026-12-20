import { isRecord } from "@tedix/api-contract/utils/is-record";

export interface CatalogDiscoveryResult {
	results: unknown[];
	namespaces: Record<string, unknown>;
	meta: Record<string, unknown>;
}

/**
 * Plain-object result on purpose. The previous shape was a decorated array
 * (expando `results`/`_meta`/per-namespace props on the ranked array), but
 * structured clone at the sandbox RPC boundary strips expando properties from
 * arrays — sandbox code received a bare array and every documented meta
 * property was silently undefined. A plain object survives the boundary
 * intact, so the declared types are finally honest.
 */
export function createCatalogDiscoveryResult(
	resultsArray: unknown[],
	namespaceMaps: Record<string, unknown>,
	meta: Record<string, unknown>,
): CatalogDiscoveryResult {
	return { results: resultsArray, namespaces: namespaceMaps, meta };
}

const COMPACT_DESCRIPTION_CHARS = 160;

// Appended by skill-tool-enrichment; the skill itself ranks as its own row.
const SKILL_ADVERT =
	/\s*\u{1F4CB} Skills \(proven procedures for this tool\):.*$/su;

const PAID_NOTICE = "Paid tool: ";

/**
 * First sentence of a projected description, bounded to one short line. The
 * paid-tool notice is kept whole: it changes how the call must be made.
 */
function oneLineDescription(row: Record<string, unknown>): {
	description: string;
	descriptionTruncated?: true;
} {
	const text = typeof row.description === "string" ? row.description : "";
	const paidIndex = text.lastIndexOf(PAID_NOTICE);
	const tail = paidIndex >= 0 ? ` ${text.slice(paidIndex)}` : "";
	let head = (paidIndex >= 0 ? text.slice(0, paidIndex) : text)
		.replace(SKILL_ADVERT, "")
		.replace(/\s+/g, " ")
		.trim();
	let truncated = row.descriptionTruncated === true;
	if (head.length > COMPACT_DESCRIPTION_CHARS) {
		const sentenceEnd = head.indexOf(". ");
		if (sentenceEnd > 0 && sentenceEnd < COMPACT_DESCRIPTION_CHARS) {
			head = head.slice(0, sentenceEnd + 1);
		} else {
			const cut = head.slice(0, COMPACT_DESCRIPTION_CHARS);
			const lastSpace = cut.lastIndexOf(" ");
			head = `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[\s…]+$/, "")}…`;
		}
		truncated = true;
	}
	return {
		description: `${head}${tail}`,
		...(truncated ? { descriptionTruncated: true as const } : {}),
	};
}

function compactAccess(row: Record<string, unknown>): Record<string, unknown> {
	return {
		...(row.authorized !== undefined ? { authorized: row.authorized } : {}),
		...(row.authorized === false && Array.isArray(row.missingScopes)
			? { missingScopes: row.missingScopes }
			: {}),
		...(typeof row.authorizationCondition === "string"
			? { authorizationCondition: row.authorizationCondition }
			: {}),
	};
}

function compactDiscoveryRow(
	row: unknown,
	organizationName: (organizationId: string) => string | undefined,
): unknown {
	if (!isRecord(row)) return row;
	const annotations = isRecord(row.annotations) ? row.annotations : undefined;
	return {
		callable: row.callable,
		...oneLineDescription(row),
		...compactAccess(row),
		...(typeof row.organization === "string"
			? {
					organization: organizationName(row.organization) ?? row.organization,
				}
			: {}),
		...(annotations?.destructiveHint === true ? { destructive: true } : {}),
		...(row.requiresEmbeddedSession === true
			? { requiresEmbeddedSession: true }
			: {}),
		...(row.kind === "skill"
			? {
					kind: row.kind,
					uri: row.uri,
					load: row.load,
					...(Array.isArray(row.tools)
						? {
								tools: row.tools.map((tool) =>
									isRecord(tool)
										? { callable: tool.callable, ...compactAccess(tool) }
										: tool,
								),
							}
						: {}),
					...(row.toolsOmitted !== undefined
						? { toolsOmitted: row.toolsOmitted }
						: {}),
					...(row.unresolvedTools !== undefined
						? { unresolvedTools: row.unresolvedTools }
						: {}),
				}
			: {}),
		...(row.parameters !== undefined ? { parameters: row.parameters } : {}),
		...(row.outputSchema !== undefined
			? { outputSchema: row.outputSchema }
			: {}),
	};
}

/**
 * Default discover.search shape. A full row repeats labels (name and
 * displayName), policy metadata and the organization UUID, and meta adds
 * catalog freshness plus nearest-namespace samples: about 2.5 kB per
 * three-hit search before any description. Compact rows keep callable,
 * a one-line description, authorization and the organization name; meta
 * keeps pagination, and nearest namespaces only when nothing matched.
 */
export function compactCatalogDiscoveryResult(
	result: CatalogDiscoveryResult,
	organizationName: (organizationId: string) => string | undefined,
): CatalogDiscoveryResult {
	const compacted = new Map<unknown, unknown>();
	const results = result.results.map((row) => {
		const compact = compactDiscoveryRow(row, organizationName);
		compacted.set(row, compact);
		return compact;
	});
	const namespaces = Object.fromEntries(
		Object.entries(result.namespaces).map(([namespace, tools]) => [
			namespace,
			isRecord(tools)
				? Object.fromEntries(
						Object.entries(tools).map(([tool, row]) => [
							tool,
							compacted.get(row) ?? compactDiscoveryRow(row, organizationName),
						]),
					)
				: tools,
		]),
	);
	const discovery = isRecord(result.meta.discovery)
		? result.meta.discovery
		: undefined;
	const nearest = Array.isArray(discovery?.nearestNamespaces)
		? discovery.nearestNamespaces
				.slice(0, 3)
				.map((entry) => (isRecord(entry) ? entry.namespace : entry))
		: [];
	return {
		results,
		namespaces,
		meta: {
			pagination: result.meta.pagination,
			...(results.length === 0 && discovery?.mode !== "browse" && discovery
				? {
						discovery: {
							nearestNamespaces: nearest,
							suggestedQueries: discovery.suggestedQueries ?? [],
						},
					}
				: {}),
		},
	};
}

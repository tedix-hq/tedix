/**
 * Namespaces the runtime routes without a durable app binding. A same-named
 * app cannot gain a durable link to these reserved platform surfaces.
 */
const UNBOUND_NAMESPACES = new Set([
	"os",
	"home",
	"kernel",
	"tedi",
	"cognitive",
	"rationale",
]);

export function isReservedMcpNamespace(namespace: string): boolean {
	return UNBOUND_NAMESPACES.has(namespace);
}

export function bindableNamespaces(namespaces: Iterable<string>): string[] {
	return [...new Set(namespaces)].filter(
		(namespace) => !isReservedMcpNamespace(namespace),
	);
}

/** Slug candidates for a namespace, in the runtime's match order. */
export function mcpNamespaceSlugCandidates(namespace: string): string[] {
	// OS is a platform surface whose tool rows belong to the tedix app.
	// A same-named tenant app must not shadow it.
	if (namespace === "os") return ["tedix"];
	return [
		...new Set([namespace, `${namespace}-tedix`, namespace.replace(/_/g, "-")]),
	];
}

import type {
	GraphBenchmarkEdge,
	GraphBenchmarkPath,
} from "../../schema/graph-retrieval-benchmarks";

export interface CanonicalBenchmarkFact {
	id: string;
	organizationId: string;
	validFrom: string | null;
	validTo: string | null;
	archivedAt: string | null;
}

export interface CanonicalBenchmarkEdge extends GraphBenchmarkEdge {
	organizationId: string;
}

export function edgeKey(edge: GraphBenchmarkEdge): string {
	return `${edge.sourceFactId}\u001f${edge.relationType}\u001f${edge.targetFactId}`;
}

export function pathKey(path: GraphBenchmarkPath): string {
	return `${path.factIds.join("\u001e")}::${path.edges
		.map(edgeKey)
		.join("\u001e")}`;
}

function parsedTime(value: string | null): number | null {
	if (value === null) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

export function isCanonicalFactValidAt(
	fact: CanonicalBenchmarkFact,
	organizationId: string,
	validAt: string,
): boolean {
	if (fact.organizationId !== organizationId) return false;
	const at = parsedTime(validAt);
	if (at === null) return false;
	const from = parsedTime(fact.validFrom);
	const to = parsedTime(fact.validTo);
	const archived = parsedTime(fact.archivedAt);
	if (fact.validFrom !== null && from === null) return false;
	if (fact.validTo !== null && to === null) return false;
	if (fact.archivedAt !== null && archived === null) return false;
	return (
		(from === null || from <= at) &&
		(to === null || at < to) &&
		(archived === null || at < archived)
	);
}

/**
 * A path is valid only when every node is a canonical, org-scoped fact active
 * at `validAt`, every returned edge exists in canonical D1, and the declared
 * edges connect each adjacent node. Neo4j's own path result is never accepted
 * as proof of its correctness.
 */
export function validateCanonicalGraphPath(
	path: GraphBenchmarkPath,
	input: {
		organizationId: string;
		validAt: string;
		factsById: ReadonlyMap<string, CanonicalBenchmarkFact>;
		canonicalEdgeKeys: ReadonlySet<string>;
	},
): boolean {
	if (
		path.factIds.length === 0 ||
		path.edges.length !== path.factIds.length - 1
	) {
		return false;
	}
	for (const factId of path.factIds) {
		const fact = input.factsById.get(factId);
		if (
			!fact ||
			!isCanonicalFactValidAt(fact, input.organizationId, input.validAt)
		) {
			return false;
		}
	}
	for (let index = 0; index < path.edges.length; index++) {
		const edge = path.edges[index];
		if (!edge) return false;
		const left = path.factIds[index];
		const right = path.factIds[index + 1];
		const connects =
			(edge.sourceFactId === left && edge.targetFactId === right) ||
			(edge.sourceFactId === right && edge.targetFactId === left);
		if (!connects || !input.canonicalEdgeKeys.has(edgeKey(edge))) return false;
	}
	return true;
}

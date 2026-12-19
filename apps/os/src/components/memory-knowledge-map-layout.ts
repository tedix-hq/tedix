// Map geometry (SVG user units).
const RING_GAP = 104;
const INNER_RING_R = 52;
const PAD = 76;
/** Arc each node needs so a crowded ring stays readable rather than a smear. */
const NODE_ARC = 24;

export type KnowledgeNodeType =
	| "fact"
	| "decision"
	| "domain"
	| "tedi"
	| "skill"
	| "knowledge_entry";

interface KnowledgeNodeInput {
	id: string;
	label: string;
	type: KnowledgeNodeType;
}

interface KnowledgeEdgeInput {
	source: string;
	target: string;
	type: string;
}

// Read outward from memory's anchors through consolidated knowledge to raw evidence.
const KNOWLEDGE_RING: Record<KnowledgeNodeType, number> = {
	tedi: 0,
	domain: 0,
	skill: 1,
	knowledge_entry: 1,
	fact: 2,
	decision: 2,
};

interface KnowledgeLayoutNode {
	id: string;
	label: string;
	type: KnowledgeNodeType;
	ring: number;
	degree: number;
	x: number;
	y: number;
}

interface KnowledgeLayoutEdge {
	id: string;
	from: string;
	to: string;
	type: string;
	path: string;
}

export interface KnowledgeLayout {
	nodes: KnowledgeLayoutNode[];
	edges: KnowledgeLayoutEdge[];
	size: number;
	/** Edges whose endpoints are not in the returned node set. */
	unresolvedEdgeCount: number;
}

/**
 * Lay out the knowledge graph as concentric rings. Sort each ring by descending
 * degree, then ID, so graph input order doesn't change node positions.
 */
export function layoutKnowledgeGraph(
	nodes: readonly KnowledgeNodeInput[],
	edges: readonly KnowledgeEdgeInput[],
): KnowledgeLayout {
	const byId = new Map(nodes.map((node) => [node.id, node]));
	const inSubgraph = edges.filter(
		(edge) => byId.has(edge.source) && byId.has(edge.target),
	);
	const resolved = inSubgraph.filter((edge) => edge.source !== edge.target);
	const unresolvedEdgeCount = edges.length - inSubgraph.length;

	const degree = new Map<string, number>();
	for (const edge of resolved) {
		for (const id of [edge.source, edge.target]) {
			degree.set(id, (degree.get(id) ?? 0) + 1);
		}
	}

	const rings = new Map<number, KnowledgeNodeInput[]>();
	for (const node of nodes) {
		const ring = KNOWLEDGE_RING[node.type] ?? 2;
		const bucket = rings.get(ring);
		if (bucket) bucket.push(node);
		else rings.set(ring, [node]);
	}

	// Compact ring VALUES to dense indices: a graph with no domains must not
	// leave an empty inner ring and push everything to the rim.
	const ringIndex = new Map(
		[...rings.keys()].sort((a, b) => a - b).map((ring, index) => [ring, index]),
	);

	let maxRadius = 0;
	// Rings must grow outward monotonically even after the crowding push below,
	// or a densely populated inner ring would swallow the one outside it.
	let previousRadius = 0;
	const laidOut: KnowledgeLayoutNode[] = [];
	for (const [ring, bucket] of [...rings.entries()].sort(
		(a, b) => a[0] - b[0],
	)) {
		const index = ringIndex.get(ring) ?? 0;
		const count = bucket.length;
		// Expand crowded rings to keep nodes readable.
		const crowded = (count * NODE_ARC) / (Math.PI * 2);
		const radius =
			index === 0 && count === 1
				? 0
				: Math.max(
						INNER_RING_R + index * RING_GAP,
						crowded,
						index === 0 ? 0 : previousRadius + RING_GAP / 2,
					);
		previousRadius = radius;
		maxRadius = Math.max(maxRadius, radius);
		bucket.sort(
			(a, b) =>
				(degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
				a.id.localeCompare(b.id),
		);
		// Every ring starting at the same angle stacks small rings into a single
		// vertical line — two domains and two skills drew as one column, not as
		// rings. Each ring is rotated by half a slot so they interleave.
		const slot = (Math.PI * 2) / Math.max(1, count);
		bucket.forEach((node, position) => {
			const angle =
				count === 1
					? -Math.PI / 2
					: -Math.PI / 2 + position * slot + (index * slot) / 2;
			laidOut.push({
				id: node.id,
				label: node.label,
				type: node.type,
				ring: index,
				degree: degree.get(node.id) ?? 0,
				x: Math.cos(angle) * radius,
				y: Math.sin(angle) * radius,
			});
		});
	}

	const size = Math.max(2 * (maxRadius + PAD), 2 * PAD);
	const center = size / 2;
	for (const node of laidOut) {
		node.x += center;
		node.y += center;
	}

	const positioned = new Map(laidOut.map((node) => [node.id, node]));
	const layoutEdges: KnowledgeLayoutEdge[] = [];
	for (const edge of resolved) {
		const from = positioned.get(edge.source);
		const to = positioned.get(edge.target);
		if (!from || !to) continue;
		layoutEdges.push({
			id: `${edge.source}->${edge.target}:${edge.type}`,
			from: edge.source,
			to: edge.target,
			type: edge.type,
			path: `M ${Math.round(from.x * 10) / 10} ${Math.round(from.y * 10) / 10} L ${Math.round(to.x * 10) / 10} ${Math.round(to.y * 10) / 10}`,
		});
	}
	// Stable keys: the read promises no edge order, and reshuffling keys between
	// two identical graphs churns the DOM for nothing.
	layoutEdges.sort((a, b) => a.id.localeCompare(b.id));

	return {
		nodes: laidOut,
		edges: layoutEdges,
		size: laidOut.length === 0 ? 0 : size,
		unresolvedEdgeCount,
	};
}

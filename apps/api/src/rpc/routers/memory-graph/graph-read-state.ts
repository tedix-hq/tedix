import type { BaseContext } from "../../orpc";
import type { CuriosityStatus } from "@tedix/db/queries/memory-graph/curiosity";
import type { GraphClient } from "../../../integrations/graph-db/neo4j";
import type { OptimizationSignalStatus } from "@tedix/db/queries/memory-graph/optimization-signals";
import { getFactsByIds } from "@tedix/db/queries/memory-graph/facts";
import { getGraphClient } from "../../../integrations/graph-db/client";
import { getGraphProjectionBacklogStats } from "@tedix/db/queries/graph-projection/backlog";
import { getGraphProjectionReadState } from "@tedix/db/queries/graph-projection/readiness";
import { requireOrgId } from "../../org-scope";
import { loadGraphProjectionCertification } from "./policy-operations";

export type GraphReadMeta = {
	graphConfigured: boolean;
	graphHealthy: boolean;
	projectionState: "disabled" | "catching_up" | "ready" | "degraded";
	projectionReady: boolean;
	projectionReason: string | null;
	persistedWatermark: number;
	gdsWatermark: number;
	degraded: boolean;
	source: "neo4j" | "none";
};

export async function getGraphReadState(
	context: BaseContext,
	options?: {
		requiresGds?: boolean;
	},
) {
	const orgId = requireOrgId(context);
	const checkedAt = new Date().toISOString();
	const graphClient = getGraphClient(context.env);
	if (!graphClient) {
		// No projection: answer "turned off" at once, without probing Neo4j or
		// counting an outbox nobody drains.
		const meta: GraphReadMeta = {
			graphConfigured: false,
			graphHealthy: false,
			projectionState: "disabled",
			projectionReady: false,
			projectionReason: "graph_view_turned_off",
			persistedWatermark: 0,
			gdsWatermark: 0,
			degraded: true,
			source: "none",
		};
		return { graphClient, meta };
	}
	const configured = graphClient !== null;
	const [healthy, readiness, backlog] = await Promise.all([
		graphClient ? graphClient.isHealthy().catch(() => false) : false,
		getGraphProjectionReadState(context.db, orgId),
		getGraphProjectionBacklogStats(context.db, orgId),
	]);
	const { graphProjectionReadAdmission } =
		await loadGraphProjectionCertification();
	const admission = graphProjectionReadAdmission({
		inspection: {
			transportHealthy: healthy,
			readiness,
			backlog,
			checkedAt,
		},
		requiresGds: options?.requiresGds,
	});
	const projectionState =
		readiness?.state === "ready" && !admission.allowed
			? "degraded"
			: (readiness?.state ?? (configured ? "degraded" : "disabled"));
	const meta: GraphReadMeta = {
		graphConfigured: configured,
		graphHealthy: healthy,
		projectionState,
		projectionReady: admission.allowed,
		projectionReason: admission.reason,
		persistedWatermark: readiness?.persistedWatermark ?? 0,
		gdsWatermark: readiness?.gdsWatermark ?? 0,
		degraded: !admission.allowed,
		source: admission.allowed ? "neo4j" : "none",
	};
	return {
		graphClient,
		meta,
	};
}

export function degradedGraphMeta(
	meta: GraphReadMeta,
	reason = "graph_query_failed",
): GraphReadMeta {
	return {
		...meta,
		projectionState: "degraded",
		projectionReady: false,
		projectionReason: reason,
		degraded: true,
		source: "none",
	};
}

export const curiosityStatuses = new Set<CuriosityStatus>([
	"queued",
	"exploring",
	"completed",
	"deferred",
]);

export const optimizationSignalStatuses = new Set<OptimizationSignalStatus>([
	"detected",
	"proposed",
	"approved",
	"executing",
	"completed",
	"dismissed",
]);

export function toCuriosityStatus(
	status?: string,
): CuriosityStatus | undefined {
	return status && curiosityStatuses.has(status as CuriosityStatus)
		? (status as CuriosityStatus)
		: undefined;
}

export function toOptimizationSignalStatus(
	status?: string,
): OptimizationSignalStatus | undefined {
	return status &&
		optimizationSignalStatuses.has(status as OptimizationSignalStatus)
		? (status as OptimizationSignalStatus)
		: undefined;
}

// =============================================================================
// ASSEMBLE CONTEXT
// =============================================================================

// NOTE: The Home kernel does NOT call this handler on the per-turn path.
// It uses the bounded relevance blend in kernel/context-assembly.ts
// (assembleHomeContext: one org-scoped D1 search, fail-soft,
// ahead of the static getTopPlatformFacts top-N). Explicit graph assembly
// rechecks the D1-owned projection and GDS freshness on every request; when
// admission fails it degrades to D1 without graph-derived boosts.
export async function getContextAssemblyGraphClient(
	context: BaseContext,
): Promise<GraphClient | undefined> {
	const { graphClient, meta } = await getGraphReadState(context, {
		requiresGds: true,
	});
	return meta.degraded ? undefined : (graphClient ?? undefined);
}

export // =============================================================================
// GRAPH DB QUERIES (Neo4j-powered)
// =============================================================================

type VizNode = {
	id: string;
	label: string;
	type: "fact" | "decision" | "domain" | "tedi" | "skill" | "knowledge_entry";
	properties: Record<string, unknown>;
};

export type VizEdge = {
	source: string;
	target: string;
	type: string;
	properties: Record<string, unknown>;
};

/** Filter null entries from Cypher OPTIONAL MATCH results and coerce labels */

export /** Filter null entries from Cypher OPTIONAL MATCH results and coerce labels */
function sanitizeViz(raw: { nodes: unknown[]; edges: unknown[] }): {
	nodes: VizNode[];
	edges: VizEdge[];
} {
	const nodes = (raw.nodes ?? [])
		.filter(
			(n: unknown): n is Record<string, unknown> =>
				n != null &&
				typeof n === "object" &&
				(n as Record<string, unknown>).id != null,
		)
		.map((n) => ({
			...n,
			label: String(n.label ?? n.id ?? ""),
			properties: (n.properties as Record<string, unknown>) ?? {},
		})) as VizNode[];
	const edges = (raw.edges ?? [])
		.filter(
			(e: unknown): e is Record<string, unknown> =>
				e != null &&
				typeof e === "object" &&
				(e as Record<string, unknown>).source != null &&
				(e as Record<string, unknown>).target != null,
		)
		.map((e) => ({
			...e,
			type: String(e.type ?? "RELATED_TO"),
			properties: (e.properties as Record<string, unknown>) ?? {},
		})) as VizEdge[];
	return {
		nodes,
		edges,
	};
}

export async function getCanonicalGraphFacts(
	context: BaseContext,
	orgId: string,
	factIds: string[],
) {
	const ids = [...new Set(factIds)].slice(0, 500);
	const facts = [];
	for (let offset = 0; offset < ids.length; offset += 80) {
		facts.push(
			...(await getFactsByIds(
				context.db,
				{ organizationId: orgId },
				ids.slice(offset, offset + 80),
				{
					includeGraphAnchors: true,
				},
			)),
		);
	}
	return facts.filter((fact) => fact.organizationId === orgId);
}

export async function hydrateGraphVisualization(
	context: BaseContext,
	orgId: string,
	raw: {
		nodes: unknown[];
		edges: unknown[];
	},
) {
	const sanitized = sanitizeViz(raw);
	const factIds = sanitized.nodes
		.filter((node) => node.type === "fact")
		.map((node) => node.id);
	const canonicalFacts = await getCanonicalGraphFacts(context, orgId, factIds);
	const canonicalById = new Map(canonicalFacts.map((fact) => [fact.id, fact]));
	const nodes = sanitized.nodes
		.filter((node) => node.type !== "fact" || canonicalById.has(node.id))
		.map((node) => {
			if (node.type !== "fact") return node;
			const fact = canonicalById.get(node.id)!;
			return {
				...node,
				label: fact.summary ?? fact.content.slice(0, 80),
				properties: {
					...node.properties,
					factType: fact.factType,
					confidence: fact.confidence,
					priority: fact.priority,
					visibility: fact.visibility,
					domainId: fact.domainId,
					tediId: fact.tediId,
				},
			};
		});
	const retainedIds = new Set(nodes.map((node) => node.id));
	return {
		nodes,
		edges: sanitized.edges.filter(
			(edge) => retainedIds.has(edge.source) && retainedIds.has(edge.target),
		),
	};
}

export // Helper: run a raw Cypher query using graph-db driver
async function runGraphQuery(
	context: BaseContext,
	queryObj: {
		query: string;
		params: Record<string, unknown>;
	},
): Promise<Record<string, unknown>[]> {
	const { runCypherWithParams } =
		await import("../../../integrations/graph-db/client");
	return runCypherWithParams(context.env, queryObj.query, queryObj.params);
}

export function toNumber(value: unknown): number {
	if (value === null || value === undefined) return 0;
	if (typeof value === "number") return value;
	return Number(value) || 0;
}

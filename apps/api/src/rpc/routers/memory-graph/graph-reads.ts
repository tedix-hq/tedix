import { getLatestGraphGdsRefreshRun } from "@tedix/db/queries/graph-projection-maintenance";
import type { GraphProjectionMaintenanceRun } from "@tedix/db/schema/graph-projection";
import { graphGdsTaskFromRun } from "./graph-gds-tasks";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { graphProjectionReadAdmission } from "../../../services/graph-projection-read-admission";
import { AUTHZ } from "../../orpc-authorization";
import { requireOrgId } from "../../org-scope";
import {
	degradedGraphMeta,
	getCanonicalGraphFacts,
	getGraphReadState,
	runGraphQuery,
	toNumber,
} from "./graph-read-state";
import { authed } from "./policy-operations";

export const graphCommunities = authed.graph.communities
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context, {
			requiresGds: true,
		});
		if (meta.degraded || !graphClient)
			return {
				communities: [],
				meta,
			};
		try {
			const communities = await graphClient.getCommunities(orgId, {
				domainId: input.domainId,
				minSize: input.minSize,
			});
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				communities.flatMap((community) => community.factIds),
			);
			const allowed = new Set(canonical.map((fact) => fact.id));
			return {
				communities: communities
					.map((community) => {
						const factIds = community.factIds.filter((id) => allowed.has(id));
						return {
							...community,
							factIds,
							size: factIds.length,
						};
					})
					.filter((community) => community.size >= (input.minSize ?? 2)),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] getCommunities handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				communities: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphInfluence = authed.graph.influence
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context, {
			requiresGds: true,
		});
		if (meta.degraded || !graphClient)
			return {
				scores: [],
				meta,
			};
		try {
			const scores = await graphClient.getInfluenceScores(orgId, {
				domainId: input.domainId,
				topK: input.topK,
			});
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				scores.map((score) => score.factId),
			);
			const allowed = new Set(canonical.map((fact) => fact.id));
			return {
				scores: scores.filter((score) => allowed.has(score.factId)),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] getInfluenceScores handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				scores: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphTraverse = authed.graph.traverse
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context);
		if (meta.degraded || !graphClient) {
			return {
				facts: [],
				edges: [],
				meta,
			};
		}
		try {
			const result = await graphClient.traverse(
				input.startFactId,
				orgId,
				input.maxDepth,
				input.maxNodes,
			);
			const canonical = await getCanonicalGraphFacts(context, orgId, [
				...result.facts.keys(),
			]);
			const facts = canonical.map((fact) => ({
				factId: fact.id,
				content: fact.content,
				summary: fact.summary,
				factType: fact.factType,
				confidence: fact.confidence,
				depth: result.facts.get(fact.id)?.depth ?? 0,
			}));
			const allowed = new Set(facts.map((fact) => fact.factId));
			return {
				facts,
				edges: result.edges.filter(
					(edge) =>
						allowed.has(edge.sourceFactId) && allowed.has(edge.targetFactId),
				),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] traverse handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				facts: [],
				edges: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphEdges = authed.graph.edges
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context);
		if (meta.degraded || !graphClient)
			return {
				edges: [],
				meta,
			};
		try {
			const edges = await graphClient.getEdges(input.factId, orgId, {
				relationType: input.relationType,
				direction: input.direction,
			});
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				edges.flatMap((edge) => [edge.sourceFactId, edge.targetFactId]),
			);
			const allowed = new Set(canonical.map((fact) => fact.id));
			return {
				edges: edges.filter(
					(edge) =>
						allowed.has(edge.sourceFactId) && allowed.has(edge.targetFactId),
				),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] getEdges handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				edges: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphCausalChain = authed.graph.causalChain
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context);
		if (meta.degraded || !graphClient) {
			return {
				decisionId: input.decisionId,
				nodes: [],
				edges: [],
				meta,
			};
		}
		try {
			const chain = await graphClient.getCausalChain(
				input.decisionId,
				orgId,
				input.maxDepth,
			);
			const factNodeIds = chain.nodes
				.filter((node) => node.type === "fact")
				.map((node) => node.id);
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				factNodeIds,
			);
			const visibleFacts = new Map(
				canonical
					.filter(
						(fact) =>
							fact.visibility === "org" ||
							fact.visibility === "shared" ||
							(context.tediId && fact.tediId === context.tediId),
					)
					.map((fact) => [fact.id, fact]),
			);
			const nodes = chain.nodes.flatMap((node) => {
				if (node.type === "decision") return [node];
				const fact = visibleFacts.get(node.id);
				return fact ? [{ ...node, label: fact.summary ?? fact.content }] : [];
			});
			const allowedNodes = new Set([
				input.decisionId,
				...nodes.map((node) => node.id),
			]);
			return {
				...chain,
				nodes,
				edges: chain.edges.filter(
					(edge) =>
						allowedNodes.has(edge.source) && allowedNodes.has(edge.target),
				),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] getCausalChain handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				decisionId: input.decisionId,
				nodes: [],
				edges: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphSimilarDecisions = authed.graph.similarDecisions
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const { graphClient, meta } = await getGraphReadState(context);
		if (meta.degraded || !graphClient)
			return {
				decisions: [],
				meta,
			};
		if (input.decisionId) {
			try {
				// Find decisions with shared evidence
				const { findDecisionsWithSharedEvidence } =
					await import("../../../integrations/graph-db/queries/decisions");
				const records = await runGraphQuery(
					context,
					findDecisionsWithSharedEvidence(input.decisionId, orgId, input.topK),
				);
				return {
					decisions: records.map((r) => ({
						decisionId: r.decisionId as string,
						action: r.action as string,
						rationale: r.rationale as string,
						outcomeStatus: r.outcomeStatus as string,
						confidence: toNumber(r.confidence),
						score: toNumber(r.sharedFacts) / 10,
					})),
					meta,
				};
			} catch (e) {
				console.warn(
					"[GraphDB] findDecisionsWithSharedEvidence handler failed",
					{ exception: safeExceptionTopology(e) },
				);
				return {
					decisions: [],
					meta: degradedGraphMeta(meta),
				};
			}
		}

		// General precedent search
		try {
			const decisions = await graphClient.findSimilarDecisions("", orgId, {
				category: input.category,
				tediId: input.tediId,
				topK: input.topK,
			});
			return {
				decisions,
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] findSimilarDecisions handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				decisions: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

function latestGraphGdsRun(row: GraphProjectionMaintenanceRun) {
	const { id, status, createdAt, startedAt, error } = graphGdsTaskFromRun(row);
	return {
		id,
		status,
		createdAt,
		startedAt: startedAt ?? null,
		completedAt: row.completedAt,
		error,
	};
}

export const graphHealth = authed.graph.health
	.use(AUTHZ.tedisRead)
	.handler(async ({ context }) => {
		const orgId = requireOrgId(context);
		const { inspectGraphProjection } =
			await import("../../../services/graph-projection-inspection");
		const [inspection, gdsRun] = await Promise.all([
			inspectGraphProjection({
				db: context.db,
				env: context.env,
				organizationId: orgId,
			}),
			getLatestGraphGdsRefreshRun(context.db, context.env.ENVIRONMENT, orgId),
		]);
		const admission = graphProjectionReadAdmission({
			inspection,
		});
		return {
			healthy: inspection.transportHealthy,
			configured: inspection.configured,
			passesGate: admission.allowed && inspection.parityPasses,
			checkedAt: inspection.checkedAt,
			projection: inspection.facts,
			edges: inspection.edges,
			lifecycle: inspection.lifecycle,
			managedCounts: inspection.managedCounts,
			schema: inspection.schema,
			readiness: inspection.readiness,
			backlog: inspection.backlog,
			latestGdsRun: gdsRun && latestGraphGdsRun(gdsRun),
		};
	});

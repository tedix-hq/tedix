import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ } from "../../orpc-authorization";
import { skipOutputValidation } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import {
	gapsDetect,
	gapsList,
	gapsReport,
	gapsResolve,
	health,
} from "./gaps-health";
import { graphPath, graphSimilar, graphVisualization } from "./graph-queries";
import {
	authed,
	degradedGraphMeta,
	getCanonicalGraphFacts,
	getGraphReadState,
	loadGraphProjectionCertification,
	runGraphQuery,
	toNumber,
} from "./policy-operations";
import {
	graphMaintenance,
	graphMaintenanceTaskCancel,
	graphMaintenanceTaskList,
	graphMaintenanceTaskStatus,
	graphSync,
} from "./graph-sync-maintenance";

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

export const graphHealth = authed.graph.health
	.use(AUTHZ.tedisRead)
	.handler(async ({ context }) => {
		const orgId = requireOrgId(context);
		const { graphProjectionReadAdmission, inspectGraphProjection } =
			await loadGraphProjectionCertification();
		const inspection = await inspectGraphProjection({
			db: context.db,
			env: context.env,
			organizationId: orgId,
		});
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
		};
	});

// =============================================================================
// ROUTER EXPORT
// =============================================================================

export const gapsRoute = {
	detect: gapsDetect,
	list: skipOutputValidation(gapsList),
	resolve: gapsResolve,
	report: skipOutputValidation(gapsReport),
};

export const healthRoute = skipOutputValidation(health);

export const graphRoute = {
	visualization: skipOutputValidation(graphVisualization),
	similar: skipOutputValidation(graphSimilar),
	path: skipOutputValidation(graphPath),
	communities: skipOutputValidation(graphCommunities),
	influence: skipOutputValidation(graphInfluence),
	traverse: skipOutputValidation(graphTraverse),
	edges: skipOutputValidation(graphEdges),
	causalChain: skipOutputValidation(graphCausalChain),
	similarDecisions: skipOutputValidation(graphSimilarDecisions),
	health: skipOutputValidation(graphHealth),
	sync: graphSync,
	maintenance: graphMaintenance,
	maintenanceTaskStatus: graphMaintenanceTaskStatus,
	maintenanceTaskList: graphMaintenanceTaskList,
	maintenanceTaskCancel: graphMaintenanceTaskCancel,
};

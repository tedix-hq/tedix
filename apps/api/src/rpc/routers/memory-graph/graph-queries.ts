import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { withOrg } from "../../org-scope";
import {
	degradedGraphMeta,
	getCanonicalGraphFacts,
	getGraphReadState,
	hydrateGraphVisualization,
	runGraphQuery,
} from "./graph-read-state";
import { authed } from "./policy-operations";

export const graphVisualization = authed.graph.visualization
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const { graphClient, meta } = await getGraphReadState(
			context,
			input.view === "knowledge_map" && !input.centerFactId
				? {
						requiresGds: true,
					}
				: undefined,
		);
		if (meta.degraded || !graphClient)
			return {
				nodes: [],
				edges: [],
				meta,
			};
		switch (input.view) {
			case "knowledge_map":
				try {
					const visualization = await graphClient.getVisualization({
						orgId,
						tediId: input.tediId,
						domainId: input.domainId,
						centerFactId: input.centerFactId,
						depth: input.depth,
						maxNodes: input.maxNodes,
					});
					return {
						...(await hydrateGraphVisualization(context, orgId, visualization)),
						meta,
					};
				} catch (e) {
					console.warn("[GraphDB] graphVisualization knowledge_map failed", {
						exception: safeExceptionTopology(e),
					});
					return {
						nodes: [],
						edges: [],
						meta: degradedGraphMeta(meta),
					};
				}
			case "decision_trace": {
				if (!input.decisionId)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"decisionId is required for decision_trace view",
					);
				try {
					const { decisionTrace } =
						await import("../../../integrations/graph-db/queries/visualization");
					const records = await runGraphQuery(
						context,
						decisionTrace(input.decisionId, orgId),
					);
					if (records.length === 0)
						return {
							nodes: [],
							edges: [],
							meta,
						};
					const r = records[0]!;
					return {
						...(await hydrateGraphVisualization(context, orgId, {
							nodes: (r.nodes ?? []) as unknown[],
							edges: (r.edges ?? []) as unknown[],
						})),
						meta,
					};
				} catch (e) {
					console.warn("[GraphDB] graphVisualization decision_trace failed", {
						exception: safeExceptionTopology(e),
					});
					return {
						nodes: [],
						edges: [],
						meta: degradedGraphMeta(meta),
					};
				}
			}
			case "expertise_radar": {
				const tediId = input.tediId ?? context.tediId;
				if (!tediId)
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"tediId is required for expertise_radar view",
					);
				try {
					const { expertiseRadar } =
						await import("../../../integrations/graph-db/queries/visualization");
					const records = await runGraphQuery(
						context,
						expertiseRadar(tediId, orgId),
					);
					if (records.length === 0)
						return {
							nodes: [],
							edges: [],
							meta,
						};
					const r = records[0]!;
					return {
						...(await hydrateGraphVisualization(context, orgId, {
							nodes: (r.nodes ?? []) as unknown[],
							edges: (r.edges ?? []) as unknown[],
						})),
						meta,
					};
				} catch (e) {
					console.warn("[GraphDB] graphVisualization expertise_radar failed", {
						exception: safeExceptionTopology(e),
					});
					return {
						nodes: [],
						edges: [],
						meta: degradedGraphMeta(meta),
					};
				}
			}
			case "cross_tedi": {
				try {
					const { crossTediFlow } =
						await import("../../../integrations/graph-db/queries/visualization");
					const records = await runGraphQuery(context, crossTediFlow(orgId));
					if (records.length === 0)
						return {
							nodes: [],
							edges: [],
							meta,
						};
					const r = records[0]!;
					return {
						...(await hydrateGraphVisualization(context, orgId, {
							nodes: (r.nodes ?? []) as unknown[],
							edges: (r.edges ?? []) as unknown[],
						})),
						meta,
					};
				} catch (e) {
					console.warn("[GraphDB] graphVisualization cross_tedi failed", {
						exception: safeExceptionTopology(e),
					});
					return {
						nodes: [],
						edges: [],
						meta: degradedGraphMeta(meta),
					};
				}
			}
			default:
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Unknown view: ${input.view}`,
				);
		}
	});

export const graphSimilar = authed.graph.similar
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const { graphClient, meta } = await getGraphReadState(context, {
			requiresGds: true,
		});
		if (meta.degraded || !graphClient)
			return {
				results: [],
				meta,
			};
		try {
			const results = await graphClient.findStructurallySimilar(
				input.factId,
				orgId,
				input.topK,
			);
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				results.map((result) => result.factId),
			);
			const allowed = new Set(canonical.map((fact) => fact.id));
			return {
				results: results.filter((result) => allowed.has(result.factId)),
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] findStructurallySimilar handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				results: [],
				meta: degradedGraphMeta(meta),
			};
		}
	});

export const graphPath = authed.graph.path
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const { graphClient, meta } = await getGraphReadState(context);
		if (meta.degraded || !graphClient)
			return {
				path: null,
				meta,
			};
		try {
			const path = await graphClient.findPath(
				input.factIdA,
				input.factIdB,
				orgId,
				input.maxHops,
			);
			if (!path)
				return {
					path,
					meta,
				};
			const canonical = await getCanonicalGraphFacts(
				context,
				orgId,
				path.factIds,
			);
			if (canonical.length !== new Set(path.factIds).size) {
				return {
					path: null,
					meta: degradedGraphMeta(meta),
				};
			}
			return {
				path,
				meta,
			};
		} catch (e) {
			console.warn("[GraphDB] findPath handler failed", {
				exception: safeExceptionTopology(e),
			});
			return {
				path: null,
				meta: degradedGraphMeta(meta),
			};
		}
	});

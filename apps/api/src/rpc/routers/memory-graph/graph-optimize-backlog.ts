import { listCuriosityQueue } from "@tedix/db/queries/memory-graph/curiosity";
import {
	getOptimizationBacklog,
	listOptimizationSignals,
} from "@tedix/db/queries/memory-graph/optimization-signals";
import { requireOrgId } from "../../org-scope";
import { AUTHZ } from "../../orpc-authorization";
import {
	toCuriosityStatus,
	toOptimizationSignalStatus,
} from "./graph-read-state";
import { authed } from "./policy-operations";

export const optimizeBacklog = authed.optimize.backlog
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);

		// Curiosity items
		const curiosityStatus = toCuriosityStatus(input.status);
		const optimizationStatus = toOptimizationSignalStatus(input.status);
		const curiosityItems =
			input.type === "all" || input.type === "curiosity"
				? await listCuriosityQueue(
						context.db,
						{ organizationId: orgId },
						{
							tediId: input.tediId,
							status: curiosityStatus,
							limit: input.limit,
						},
					)
				: [];

		// Optimization signals
		const optimizationSignals =
			input.type === "all" || input.type === "optimization"
				? await (optimizationStatus
						? listOptimizationSignals(
								context.db,
								{ organizationId: orgId },
								{
									tediId: input.tediId,
									status: optimizationStatus,
									limit: input.limit,
								},
							)
						: getOptimizationBacklog(
								context.db,
								{ organizationId: orgId },
								{
									tediId: input.tediId,
									limit: input.limit,
								},
							))
				: [];
		return {
			curiosityItems,
			optimizationSignals: optimizationSignals.map((s) => ({
				id: s.id,
				type: s.type,
				source: s.source,
				domain: s.domain,
				evidence: s.evidence,
				suggestedAction: s.suggestedAction,
				estimatedImpact: s.estimatedImpact,
				estimatedEffort: s.estimatedEffort,
				roi: s.roi,
				status: s.status,
				createdAt: s.createdAt,
			})),
		};
	});

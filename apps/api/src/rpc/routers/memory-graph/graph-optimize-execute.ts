import {
	createCuriosityItem,
	getNextCuriosityItem,
	updateCuriosityStatus,
} from "@tedix/db/queries/memory-graph/curiosity";
import {
	listOptimizationSignals,
	optimizationSignalExists,
	updateSignalStatus,
} from "@tedix/db/queries/memory-graph/optimization-signals";
import { requireOrgId } from "../../org-scope";
import { ErrorCodes, createError } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { authed } from "./policy-operations";

export const optimizeExecute = authed.optimize.execute
	.use(AUTHZ.tedisWrite)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgId(context);
		switch (input.action) {
			case "create_curiosity": {
				if (!input.topic || !input.domain || !input.reason || !input.tediId) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"create_curiosity requires topic, domain, reason, and tediId",
					);
				}
				const item = await createCuriosityItem(context.db, {
					id: crypto.randomUUID(),
					tediId: input.tediId,
					organizationId: orgId,
					topic: input.topic,
					domain: input.domain,
					reason: input.reason,
					priority: input.priority ?? 0.5,
					source: input.source ?? "human_request",
				});
				return {
					success: true,
					item,
					review: null,
				};
			}
			case "next_curiosity": {
				const item = await getNextCuriosityItem(
					context.db,
					{ organizationId: orgId },
					input.tediId,
				);
				return {
					success: true,
					item: item ?? null,
					review: null,
				};
			}
			case "complete_curiosity": {
				if (!input.id) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"complete_curiosity requires id",
					);
				}
				await updateCuriosityStatus(
					context.db,
					{ organizationId: orgId },
					input.id,
					"completed",
					{
						factsLearned: input.factsLearned,
						gapsFound: input.gapsFound,
					},
				);
				return {
					success: true,
					item: null,
					review: null,
				};
			}
			case "execute_signal": {
				if (!input.id) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						"execute_signal requires id",
					);
				}
				const tenantScope = { organizationId: orgId };
				const updated = await updateSignalStatus(
					context.db,
					tenantScope,
					input.id,
					"executing",
				);
				if (!updated) {
					if (
						!(await optimizationSignalExists(context.db, tenantScope, input.id))
					) {
						throw createError(
							ErrorCodes.NOT_FOUND,
							"Optimization signal not found",
						);
					}
					throw createError(
						ErrorCodes.CONFLICT,
						"Optimization signal is already resolved",
					);
				}
				return {
					success: true,
					item: null,
					review: null,
				};
			}
			case "review": {
				const completed = await listOptimizationSignals(
					context.db,
					{ organizationId: orgId },
					{
						tediId: input.tediId,
						status: "completed",
					},
				);
				const avgRoi =
					completed.length > 0
						? completed.reduce((s, c) => s + c.roi, 0) / completed.length
						: 0;
				return {
					success: true,
					item: null,
					review: {
						completed: completed.length,
						averageRoi: avgRoi,
						topImprovements: completed
							.sort((a, b) => b.roi - a.roi)
							.slice(0, 5)
							.map((s) => ({
								id: s.id,
								type: s.type,
								domain: s.domain,
								suggestedAction: s.suggestedAction,
								roi: s.roi,
							})),
					},
				};
			}
			default:
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Unknown action: ${input.action}`,
				);
		}
	});

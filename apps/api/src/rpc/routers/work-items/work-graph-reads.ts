import { excludedAgentReviewProjectId } from "../../../services/agent-review-access";
import { getOrgGraphHealth } from "@tedix/db/queries/org-graph-health/report";
import { getWorkGraphHealth } from "@tedix/db/queries/work-graph-health";
import { runWorkGraphSteward } from "@tedix/db/queries/work-graph-steward";
import {
	getSourceFreshness,
	listWorkItemSources,
} from "@tedix/db/queries/work-item-sources/reads";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import { listWorkItemRelations } from "@tedix/db/queries/work-items/relations";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { hasRequiredScope } from "../../orpc-authorization";
import { authOs } from "./work-authorization";
import { verifiedWorkFactoryMutator } from "./access-guards";
import { workRelationEdge } from "./work-item-get";

export const getWorkGraphHealthProcedure = authOs.getWorkGraphHealth.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const report = await getWorkGraphHealth(context.db, {
			orgId,
			projectId: input.projectId,
			idleThresholdDays: input.idleThresholdDays,
			dupThreshold: input.dupThreshold,
			scanCap: input.scanCap,
			now: new Date().toISOString(),
		});
		return report;
	},
);

export const runWorkGraphStewardProcedure = authOs.runWorkGraphSteward.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		if (input.apply) {
			if (!hasRequiredScope(context, "mcp:work.write"))
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Applying work-graph steward repairs requires the mcp:work.write scope",
				);
			await verifiedWorkFactoryMutator(context, orgId);
		}
		const outcome = await runWorkGraphSteward(context.db, {
			orgId,
			now: new Date().toISOString(),
			apply: input.apply,
			projectId: input.projectId,
			idleThresholdDays: input.idleThresholdDays,
			dupThreshold: input.dupThreshold,
			scanCap: input.scanCap,
			actions: input.actions,
			limit: input.limit,
		});
		return outcome;
	},
);

export const getOrgGraphHealthProcedure = authOs.getOrgGraphHealth.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const report = await getOrgGraphHealth(context.db, {
			orgId,
			projectId: input.projectId,
			limit: input.limit,
			now: new Date().toISOString(),
		});
		return report;
	},
);

export const listRelationsProcedure = authOs.listRelations.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const page = await listWorkItemRelations(context.db, {
			orgId,
			projectId: input.projectId,
			workItemId: input.workItemId?.toLowerCase(),
			limit: input.limit,
			offset: input.offset,
		});
		return {
			relations: page.relations.map(workRelationEdge),
			truncated: page.truncated,
		};
	},
);

/**
 * Who attached this source. Kept coarse on purpose — it answers "which surface
 * put this in the graph" for provenance, not "which principal", which the audit
 * log already owns.
 */
export function describeSourceAttribution(context: {
	authType?: string;
	tediId?: string | null;
}): string {
	const tediId = context.tediId?.trim();
	if (tediId) return `tedi:${tediId}`;
	return context.authType ? `auth:${context.authType}` : "system";
}

export const listWorkItemSourcesProcedure = authOs.listWorkItemSources.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const limit = input.limit ?? 100;
		const offset = input.offset ?? 0;
		const [{ data, total }, freshness] = await Promise.all([
			listWorkItemSources(context.db, {
				orgId,
				projectId: input.projectId,
				workItemId: input.workItemId,
				provider: input.provider,
				includeTombstoned: input.includeTombstoned,
				limit,
				offset,
			}),
			getSourceFreshness(context.db, {
				orgId,
				projectId: input.projectId,
				workItemId: input.workItemId,
				provider: input.provider,
			}),
		]);
		return {
			data,
			pagination: { limit, offset, total, hasMore: offset + limit < total },
			freshness,
		};
	},
);

export const listActivityProcedure = authOs.listActivity.handler(
	async ({ input, context }) => {
		const orgId = requireOrgId(context);
		const result = await listWorkActivity(context.db, {
			orgId,
			viewerUserId: context.authType === "user" ? context.userId : undefined,
			insights: input.insights,
			cursor: input.cursor,
			afterSequence: input.afterSequence,
			workItemId: input.workItemId,
			projectId: input.projectId,
			excludeProjectId: await excludedAgentReviewProjectId(context, orgId),
			objectiveId: input.objectiveId,
			eventTypes: input.eventTypes,
			limit: input.limit,
		});
		return {
			...result,
			events: result.events.map(({ workItemStatus, ...event }) => ({
				...event,
				workItemDisposition: workItemStatus,
			})),
		};
	},
);

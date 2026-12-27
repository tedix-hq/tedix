import {
	type ListWorkActivityInput,
	WORK_INSIGHT_METRICS,
} from "@tedix/api-contract/schemas/work-activity";
import { getOrgGraphHealth } from "@tedix/db/queries/org-graph-health/report";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getWorkGraphHealth } from "@tedix/db/queries/work-graph-health";
import { runWorkGraphSteward } from "@tedix/db/queries/work-graph-steward";
import {
	getSourceFreshness,
	listWorkItemSources,
} from "@tedix/db/queries/work-item-sources/reads";
import {
	findInsightActorMatches,
	hasVisibleInsightActor,
	listWorkActivity,
} from "@tedix/db/queries/work-items/activity";
import { listWorkItemRelations } from "@tedix/db/queries/work-items/relations";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import type { BaseContext } from "../../context";
import { requireOrgId } from "../../org-scope";
import { createError, ErrorCodes } from "../../orpc";
import { hasRequiredScope } from "../../orpc-authorization";
import { authOs } from "./work-authorization";
import { verifiedWorkFactoryMutator } from "./access-guards";
import { workRelationEdge } from "./work-item-get";
import { workActivityVisibility } from "./activity-viewer";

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

async function osOrigin(context: BaseContext, orgId: string) {
	const organization = await getOrganizationById(context.db, orgId);
	return buildSurfaceUrl("os", organization?.slug, {
		platformDomain: platformDomain(context.env),
	});
}

function insightReportUrl(
	origin: string,
	{ insights, projectId, objectiveId, workItemId }: ListWorkActivityInput,
) {
	if (!insights || workItemId || (insights.actorId?.length ?? 0) > 200)
		return undefined;
	const day = 86_400_000;
	const from = Date.parse(insights.from);
	const until = Date.parse(insights.until);
	// Desktop's custom range accepts whole UTC dates, with an inclusive end.
	if (from % day !== 0 || until % day !== 0) return undefined;

	const report = new URL("/work", origin);
	report.searchParams.set("tab", "insights");
	report.searchParams.set("period", "custom");
	report.searchParams.set("from", new Date(from).toISOString().slice(0, 10));
	report.searchParams.set(
		"until",
		new Date(until - day).toISOString().slice(0, 10),
	);
	if (projectId) report.searchParams.set("project", projectId);
	if (objectiveId) report.searchParams.set("goal", objectiveId);
	if (insights.actorId)
		report.searchParams.set("actor", JSON.stringify(insights.actorId));
	return report.href;
}

function buildInsightCards(
	totals: { eventType: string; count: number }[],
	eventTypes?: string[],
) {
	const counts = new Map(
		totals.map(({ eventType, count }) => [eventType, count]),
	);
	return Object.entries(WORK_INSIGHT_METRICS)
		.filter(
			([eventType]) => !eventTypes?.length || eventTypes.includes(eventType),
		)
		.map(([eventType, label]) => ({
			eventType,
			label,
			count: counts.get(eventType) ?? 0,
		}));
}

export const listActivityProcedure = authOs.listActivity.handler(
	async ({ input: request, context }) => {
		const orgId = requireOrgId(context);
		const visibility = await workActivityVisibility(context, orgId, request);
		let input = request;
		if (request.insights?.actorId) {
			const actor = request.insights.actorId;
			const matches = await findInsightActorMatches(
				context.db,
				orgId,
				actor,
				context.tediId,
				context.authType === "user" ? context.userId : undefined,
			);
			const [match, other] = matches;
			if (other && match?.id !== actor)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`More than one match, so nothing was counted. Ask the person which one they mean, by name, then use that ID: ${matches
						.map(
							({ id, name, kind }) => `${name.slice(0, 40)} (${kind}, ${id})`,
						)
						.join("; ")}.`,
				);
			if (
				!match &&
				("viewerReportOnly" in visibility ||
					!(await hasVisibleInsightActor(context.db, {
						...request,
						orgId,
						...visibility,
						insights: { ...request.insights, actorId: actor },
					})))
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"No tedi, member or outside agent has this name, so nothing was counted. Say that the name was not found; do not report zeros.",
				);
			input = {
				...request,
				insights: { ...request.insights, actorId: match?.id ?? actor },
			};
		}
		if ("viewerReportOnly" in visibility) {
			const viewerOrigin = await osOrigin(context, orgId);
			const reportUrl = viewerOrigin && insightReportUrl(viewerOrigin, input);
			if (!reportUrl)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This tedi cannot read every project this person can, so it cannot count these totals. Ask for whole UTC days, not one Work Item, to get a link to the person's own report.",
				);
			return {
				events: [],
				truncated: false,
				insightReportUrl: reportUrl,
				insightReportNotice:
					"No activity was read. This person can see projects that this tedi cannot, so its totals would not match their report. insightReportUrl opens the report with the person's own access.",
			};
		}
		const result = await listWorkActivity(context.db, {
			orgId,
			...visibility,
			insights: input.insights,
			cursor: input.cursor,
			afterSequence: input.afterSequence,
			workItemId: input.workItemId,
			projectId: input.projectId,
			objectiveId: input.objectiveId,
			eventTypes: input.eventTypes,
			limit: input.limit,
		});
		const origin =
			result.insightTotals || result.events.length
				? await osOrigin(context, orgId)
				: null;
		return {
			...result,
			...(result.insightTotals
				? {
						insightCards: buildInsightCards(
							result.insightTotals,
							input.eventTypes,
						),
						// Describe the filter even if every task happens to be visible.
						...(input.projectId && visibility.viewerUserId
							? {
									insightCountsScope:
										"These counts cover the tasks you can see." as const,
								}
							: {}),
						insightReportUrl: origin
							? insightReportUrl(origin, input)
							: undefined,
					}
				: {}),
			events: result.events.map(({ workItemStatus, ...event }) => ({
				...event,
				workItemUrl: origin
					? new URL(`/work/items/${event.workItemId}`, origin).href
					: undefined,
				workItemDisposition: workItemStatus,
			})),
		};
	},
);

import type { WorkItemReadinessProjectionCursor } from "@tedix/db/queries/work-items/readiness";
import { listWorkItemReadinessProjection } from "@tedix/db/queries/work-items/readiness-projection";
import {
	countContinuityResults,
	countProjectLandedAndOpen,
} from "@tedix/db/queries/work-items/stall-receipts";
import { requireOrgId } from "../rpc/org-scope";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import { excludedAgentReviewProjectId } from "./agent-review-access";

const READINESS_PAGE_LIMIT = 5;

async function readAreaCounts(
	context: BaseContext,
	orgId: string,
	projectId: string,
	readAt: string,
) {
	const counts = { running: 0, ready: 0, blocked: 0 };
	let cursor: WorkItemReadinessProjectionCursor | null = null;
	for (let page = 0; page < READINESS_PAGE_LIMIT; page++) {
		const result = await listWorkItemReadinessProjection(context.db, {
			orgId,
			projectId,
			chronological: true,
			cursor: cursor ?? undefined,
			limit: 50,
			observedAt: readAt,
		});
		for (const { hasLiveAttempt, readiness } of result.data) {
			if (hasLiveAttempt) counts.running++;
			else if (readiness.ready) counts.ready++;
			else if (
				readiness.state.endsWith("_blocked") ||
				readiness.state === "evaluation_required"
			)
				counts.blocked++;
		}
		cursor = result.nextCursor;
		if (!cursor) break;
	}
	return { counts, moreWork: cursor !== null };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Completed, landed and open Work over the last 7 days, with last week's counts. */
export async function readAreaWeekProgress(
	context: BaseContext,
	orgId: string,
	projectId: string,
	readAt: string,
) {
	const end = new Date(readAt).getTime();
	const weekStart = new Date(end - WEEK_MS).toISOString();
	const priorStart = new Date(end - 2 * WEEK_MS).toISOString();
	const scope = { kind: "project" as const, orgId, id: projectId };
	const [completed, priorCompleted, thisWeek, priorWeek] = await Promise.all([
		countContinuityResults(context.db, scope, weekStart, readAt),
		countContinuityResults(context.db, scope, priorStart, weekStart),
		countProjectLandedAndOpen(context.db, {
			orgId,
			projectId,
			start: weekStart,
			end: readAt,
		}),
		countProjectLandedAndOpen(context.db, {
			orgId,
			projectId,
			start: priorStart,
			end: weekStart,
		}),
	]);
	return {
		completed,
		landed: thisWeek.landed,
		open: thisWeek.open,
		previous: { completed: priorCompleted, landed: priorWeek.landed },
	};
}

export async function readWorkspaceAreaSummary(
	context: BaseContext,
	projectId: string,
) {
	const orgId = requireOrgId(context);
	if ((await excludedAgentReviewProjectId(context, orgId)) === projectId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Work read is not permitted for this slot",
		);

	const readAt = new Date().toISOString();
	// Read the same readiness and recipient-scoped inbox projections used by
	// Work. Request prompts and decision payloads stay out of the app.
	const [{ readInteractionInbox }, { verifiedActiveUserMembership }] =
		await Promise.all([
			import("../rpc/routers/work-interactions-inbox-projection"),
			import("../rpc/routers/work-items-user-membership"),
		]);
	const { userId } = await verifiedActiveUserMembership(context, orgId);
	const [work, inbox, week] = await Promise.all([
		readAreaCounts(context, orgId, projectId, readAt),
		readInteractionInbox(
			context,
			{ projectId, states: ["open"], limit: 25 },
			{ type: "user", id: userId },
			readAt,
		),
		readAreaWeekProgress(context, orgId, projectId, readAt),
	]);
	return {
		...work,
		week,
		readAt,
		decisions: inbox.data.map(({ request }) => ({
			id: request.id,
			subject: request.subject,
		})),
		moreDecisions: inbox.hasMore,
	};
}

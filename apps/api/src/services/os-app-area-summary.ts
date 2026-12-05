import {
	listWorkItemReadinessProjection,
	type WorkItemReadinessProjectionCursor,
} from "@tedix/db/queries/work-items/readiness";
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
			import("../rpc/routers/work-interactions"),
			import("../rpc/routers/work-items-principal"),
		]);
	const { userId } = await verifiedActiveUserMembership(context, orgId);
	const [work, inbox] = await Promise.all([
		readAreaCounts(context, orgId, projectId, readAt),
		readInteractionInbox(
			context,
			{ projectId, states: ["open"], limit: 25 },
			{ type: "user", id: userId },
			readAt,
		),
	]);
	return {
		...work,
		readAt,
		decisions: inbox.data.map(({ request }) => ({
			id: request.id,
			subject: request.subject,
		})),
		moreDecisions: inbox.hasMore,
	};
}

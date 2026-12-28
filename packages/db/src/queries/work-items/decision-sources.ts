import {
	tediEmailMessages,
	tediEmailThreads,
} from "../../schema-pg/tables/tedi-email";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import { workspaceOutputIndex } from "../../schema-pg/tables/workspaces";
import { informationalCapture } from "@tedix/api-contract/utils/deck-ask";
import {
	OUTBOUND_SCHEMA,
	outboundIsPending,
} from "@tedix/api-contract/schemas/outbound";
import { outboundInteractionOverlays } from "./outbound-overlays";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
	DecisionEnvelopeSchema,
	DecisionSourcesSchema,
	type DecisionSource,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { outlivesClosedWork } from "@tedix/api-contract/utils/request-outlives-work";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import type { DbQueryClient } from "../../query-client";

import { creditBudgetCardCurrent } from "./budgets";
import { decisionRelevantWorkComment } from "./decision-continuation";
import {
	laneBlockerAsk,
	type DecisionSourceRequest,
	type WithdrawalCause,
} from "./decision-source-request";
import type { DecisionSourcePrefetch } from "./decision-source-prefetch";

export const DECISION_SOURCE_CHANGED =
	"This card's sources changed or cannot be verified. Ask its agent to check the facts and create a fresh card before deciding.";

/** Read again at both boundaries; a previous display check is never answer authority. */
export async function decisionSourcesCurrent(
	db: DbQueryClient,
	orgId: string,
	request: DecisionSourceRequest,
	options: { reviewedThrough?: string } = {},
) {
	return (await decisionSourcesReview(db, orgId, request, options)).current;
}

type SourceReview =
	| { current: true }
	| { current: false; cause: WithdrawalCause; reviewable?: undefined }
	| {
			current: false;
			/**
			 * Set when the only change is newer comments on a cited Work: the
			 * person may read the latest and answer through its time.
			 */
			reviewable: { through: string; note: string };
	  };

async function citedWork(
	db: DbQueryClient,
	orgId: string,
	id: string,
	prefetch?: DecisionSourcePrefetch,
) {
	if (prefetch?.commentCounts.has(id)) return prefetch.works.get(id) ?? null;
	const [row] = await db
		.select({
			disposition: workItems.disposition,
			version: workItems.version,
			executorId: workItems.executorId,
		})
		.from(workItems)
		.where(and(eq(workItems.id, id), eq(workItems.orgId, orgId)))
		.limit(1);
	return row ?? null;
}

/**
 * A request kept open past its Work cites the version before the Work closed;
 * that one write is not a change of the facts it asks about.
 */
function onlyClosedSince(
	request: DecisionSourceRequest,
	source: { id: string; version: number },
	work: { disposition: string; version: number },
) {
	return (
		source.id === request.workItemId &&
		(work.disposition === "completed" || work.disposition === "cancelled") &&
		work.version === source.version + 1 &&
		outlivesClosedWork({
			kind: request.kind ?? "",
			subject: request.subject,
			prompt: request.prompt,
			creatorType: request.creatorType ?? "",
			creatorId: request.creatorId ?? "",
			metadata: request.metadata,
		})
	);
}

export async function decisionSourcesReview(
	db: DbQueryClient,
	orgId: string,
	request: DecisionSourceRequest,
	options: { reviewedThrough?: string; prefetch?: DecisionSourcePrefetch } = {},
): Promise<SourceReview> {
	const current = { current: true } as const;
	const withdraw = (cause: WithdrawalCause) =>
		({ current: false, cause }) as const;
	if (
		request.status !== "open" ||
		request.targetType !== "user" ||
		request.kind === "coordination"
	)
		return current;
	if (informationalCapture(request.metadata)) return withdraw("informational");
	const budgetCard = await creditBudgetCardCurrent(db, orgId, request.metadata);
	if (budgetCard !== undefined)
		return budgetCard ? current : withdraw("budget");
	const envelope = DecisionEnvelopeSchema.safeParse(
		request.metadata.decisionDeck,
	);
	if (request.metadata.decisionDeck !== undefined && !envelope.success)
		return withdraw("deck");
	const lane = laneBlockerAsk(request);
	if (lane) {
		// A runner's permission card cites one Work version. Its Allow is fenced
		// on that version, executor and owner, so comments such as the runner's
		// own notes leave the ask unchanged; a new version gets a new card.
		const work = await citedWork(db, orgId, lane.workItemId, options.prefetch);
		return work?.disposition === "accepted" &&
			work.version === lane.workVersion &&
			String(work.executorId ?? "") === lane.executor
			? current
			: withdraw("lane");
	}
	const records = [
		request.metadata.decisionSources,
		envelope.success ? envelope.data.sources : undefined,
	].filter((raw) => raw !== undefined);
	if (!records.length) {
		// Generated draft cards use the Work's revision and independent review.
		// The schema alone is caller-supplied; the Work must point back here.
		// metadata.personId is the recipient at creation, not the current one: an
		// owner edit may change it, and that edit already requires a fresh review.
		if (
			request.metadata.schema === OUTBOUND_SCHEMA &&
			request.id &&
			request.workItemId
		) {
			const [card] = await outboundInteractionOverlays(db, orgId, [request.id]);
			const state = card?.record.outbound;
			return state &&
				card.workItemId === request.workItemId &&
				state.ownerUserId === request.targetId &&
				outboundIsPending(state.status) &&
				(!state.stageExpiresAt || Date.parse(state.stageExpiresAt) > Date.now())
				? current
				: withdraw("outbound");
		}
		// Lane Done acknowledges a step the person performed; it approves no effect.
		const follow = request.metadata.followThrough;
		const handoff =
			request.metadata.laneHandoff ??
			(follow &&
			typeof follow === "object" &&
			!Array.isArray(follow) &&
			"laneHandoff" in follow
				? follow.laneHandoff
				: undefined);
		if (
			!envelope.success &&
			handoff &&
			typeof handoff === "object" &&
			!Array.isArray(handoff) &&
			"key" in handoff &&
			"nextClick" in handoff &&
			"requestId" in handoff &&
			typeof handoff.key === "string" &&
			typeof handoff.nextClick === "string" &&
			typeof handoff.requestId === "string"
		)
			return current;
		// Never grandfather irreversible approvals whose evidence was not recorded.
		if (
			humanReservedActionClasses(`${request.subject}\n${request.prompt}`).some(
				(kind) =>
					[
						"delete_data",
						"money",
						"external_message",
						"public_publish",
					].includes(kind),
			)
		)
			return withdraw("missing_sources");
		return !envelope.success ||
			!(
				envelope.data.reversibility === "one_way" ||
				envelope.data.protectedEffects.some((effect) =>
					["money", "message", "data"].includes(effect),
				)
			)
			? current
			: withdraw("missing_sources");
	}
	let reviewable: { through: string; note: string } | undefined;
	for (const raw of records) {
		const sources = DecisionSourcesSchema.safeParse(raw);
		if (!sources.success) return withdraw("changed_sources");
		for (const source of sources.data) {
			const match = await decisionSourceMatches(
				db,
				orgId,
				source,
				request,
				options.reviewedThrough,
				options.prefetch,
			);
			if (match === false) return withdraw("changed_sources");
			if (match !== true && (!reviewable || match.through > reviewable.through))
				reviewable = match;
		}
	}
	return reviewable ? { current: false, reviewable } : current;
}

/** Only tenant-scoped reads; missing/archived sources never validate a decision. */
async function decisionSourceMatches(
	db: DbQueryClient,
	orgId: string,
	source: DecisionSource,
	request: DecisionSourceRequest,
	reviewedThrough?: string,
	prefetch?: DecisionSourcePrefetch,
): Promise<boolean | { through: string; note: string }> {
	switch (source.kind) {
		case "work": {
			const work = await citedWork(db, orgId, source.id, prefetch);
			if (
				!work ||
				(work.version !== source.version &&
					!onlyClosedSince(request, source, work))
			)
				return false;
			// Same answer as the full count below, without reading again.
			const prefetched = prefetch?.commentCounts.get(source.id);
			if (prefetched !== undefined) {
				if (prefetched === source.commentCount) return true;
				if (prefetched < source.commentCount) return false;
			}
			const review = prefetch?.workReviews
				.get(request)
				?.get(`${source.id}:${source.commentCount}`);
			if (review !== undefined)
				return typeof review === "boolean" ||
					!reviewedThrough ||
					review.through > reviewedThrough
					? review
					: true;
			const relevant = decisionRelevantWorkComment(db, request);
			const [comments] = await db
				.select({
					count: sql<number>`count(*)`,
					relevantCount: sql<number>`coalesce(sum(case when ${relevant} then 1 else 0 end), 0)`,
					baselineCount: sql<number>`coalesce(sum(case when ${workItemComments.createdAt} <= ${request.createdAt ?? null} then 1 else 0 end), 0)`,
				})
				.from(workItemComments)
				.where(
					and(
						eq(workItemComments.orgId, orgId),
						eq(workItemComments.workItemId, source.id),
					),
				);
			const count = Number(comments?.count);
			if (count === source.commentCount) return true;
			if (count < source.commentCount) return false;
			// The pin counts all comments. Exempt progress only when its original baseline is intact.
			const progressExempt =
				Number(comments?.baselineCount) === source.commentCount;
			if (
				progressExempt &&
				Number(comments?.relevantCount) === source.commentCount
			)
				return true;
			// Only newer comments: current through what the person has read.
			const [latest] = await db
				.select({
					body: workItemComments.body,
					createdAt: workItemComments.createdAt,
				})
				.from(workItemComments)
				.where(
					and(
						eq(workItemComments.orgId, orgId),
						eq(workItemComments.workItemId, source.id),
						progressExempt ? relevant : undefined,
						reviewedThrough
							? gt(workItemComments.createdAt, reviewedThrough)
							: undefined,
					),
				)
				.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
				.limit(1);
			if (!latest) return true;
			return { through: latest.createdAt, note: latest.body.slice(0, 600) };
		}
		case "output": {
			if (prefetch) {
				const output = prefetch.outputs.get(source.id);
				return (
					output?.status === "active" && output.revisionId === source.revisionId
				);
			}
			const [output] = await db
				.select({
					status: workspaceOutputIndex.status,
					currentRevisionId: workspaceOutputIndex.revisionId,
				})
				.from(workspaceOutputIndex)
				.where(
					and(
						eq(workspaceOutputIndex.organizationId, orgId),
						eq(workspaceOutputIndex.outputId, source.id),
						eq(workspaceOutputIndex.isCurrent, 1),
					),
				)
				.limit(1);
			return (
				output?.status === "active" &&
				output.currentRevisionId === source.revisionId
			);
		}
		case "email_thread": {
			if (prefetch) {
				const thread = prefetch.emailThreads.get(source.id);
				return (
					!!thread &&
					thread.tediId === source.tediId &&
					thread.updatedAt === source.updatedAt &&
					thread.lastMessageAt === source.lastMessageAt &&
					thread.messageCount === source.messageCount
				);
			}
			const [thread] = await db
				.select({
					updatedAt: tediEmailThreads.updatedAt,
					lastMessageAt: tediEmailThreads.lastMessageAt,
				})
				.from(tediEmailThreads)
				.where(
					and(
						eq(tediEmailThreads.id, source.id),
						eq(tediEmailThreads.organizationId, orgId),
						eq(tediEmailThreads.tediId, source.tediId),
					),
				)
				.limit(1);
			if (
				!thread ||
				thread.updatedAt !== source.updatedAt ||
				thread.lastMessageAt !== source.lastMessageAt
			)
				return false;
			// Count also catches delayed inbound messages whose timestamp precedes the latest message.
			const [messages] = await db
				.select({ count: sql<number>`count(*)` })
				.from(tediEmailMessages)
				.where(
					and(
						eq(tediEmailMessages.threadId, source.id),
						eq(tediEmailMessages.organizationId, orgId),
						eq(tediEmailMessages.tediId, source.tediId),
					),
				);
			return Number(messages?.count) === source.messageCount;
		}
	}
}

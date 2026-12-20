import { coreTable } from "../../core-store/client";
import { booleanValue, jsonRead } from "../../core-store/dialect";
import { interactionColumns } from "./interaction-store";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { agentSessionRequests as d1AgentSessionRequests } from "../../schema/agent-session-requests";
import { tediRuntimeEvents as d1TediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	workInteractions as d1WorkInteractions,
	workInteractionResponses as d1WorkInteractionResponses,
	type WorkInteraction,
} from "../../schema/work-interactions";
import { WorkControlError, requireWorkItem } from "./factory-validation";
import {
	getDeadlineDecision,
	listDueWorkInteractionReviews,
	listUnreviewableInteractionIds,
	recordWorkInteractionReviewWake,
} from "./interaction-review-wakes";
import {
	getWorkInteraction,
	validateActor,
	type InteractionActor,
} from "./interactions";

// Keep the existing interaction-reviews package subpath compatible.
export {
	getDeadlineDecision,
	listDueWorkInteractionReviews,
	listUnreviewableInteractionIds,
	recordWorkInteractionReviewWake,
};

export interface ReviewWorkInteractionParams {
	orgId: string;
	interactionId: string;
	expectedVersion: number;
	actor: InteractionActor;
	action: "close" | "reask" | "continued";
	note: string;
	responseId?: string;
	evidenceId?: string;
	now: string;
}

function isSameReviewedDecision(
	request: WorkInteraction | null | undefined,
	p: ReviewWorkInteractionParams,
): request is WorkInteraction {
	if (!request || p.expectedVersion > request.version) return false;
	const rawFollow = request.metadata.followThrough;
	const follow =
		rawFollow && typeof rawFollow === "object" && !Array.isArray(rawFollow)
			? rawFollow
			: undefined;
	if (p.action === "continued") {
		const receipt = follow?.receipt;
		return (
			request.status === "resolved" &&
			Boolean(p.responseId) &&
			Boolean(p.evidenceId) &&
			receipt !== null &&
			typeof receipt === "object" &&
			!Array.isArray(receipt) &&
			receipt.responseId === p.responseId &&
			receipt.evidenceId === p.evidenceId
		);
	}
	if (typeof follow?.reviewedAt !== "string") return false;
	if (p.action === "close") {
		return request.status === "cancelled" && follow.note === p.note;
	}
	return (
		request.status === "open" &&
		typeof follow.reaskedAt === "string" &&
		follow.reaskNote === p.note
	);
}

/** Only the original asker (and exact harness session) owns the next step. */
export async function reviewWorkInteraction(
	db: DbQueryClient,
	p: ReviewWorkInteractionParams,
) {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	await validateActor(db, p.orgId, p.actor);
	const request = await getWorkInteraction(db, p);
	if (!request)
		throw new WorkControlError("NOT_FOUND", "Work interaction not found");
	if (
		request.creatorType !== p.actor.type ||
		request.creatorId !== p.actor.id ||
		(request.creatorType === "external_agent" &&
			request.creatorSessionId !== p.actor.sessionId)
	) {
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Only the original ask owner may review or continue it",
		);
	}
	if (p.action !== "continued" && isSameReviewedDecision(request, p))
		return request;
	const rawFollow = request.metadata.followThrough;
	const follow =
		rawFollow && typeof rawFollow === "object" && !Array.isArray(rawFollow)
			? rawFollow
			: undefined;
	let continuation: Record<string, JsonValue> | null = null;
	if (p.action === "continued") {
		const [answer] = await db
			.select()
			.from(workInteractionResponses)
			.where(
				and(
					eq(workInteractionResponses.orgId, p.orgId),
					eq(workInteractionResponses.interactionId, request.id),
					sql`(${workInteractionResponses.resolvesRequest}=${booleanValue(db, true)} OR ${jsonRead(db, workInteractionResponses.metadata, ["corrects"])} IS NOT NULL)`,
				),
			)
			.orderBy(
				desc(workInteractionResponses.respondedAt),
				desc(workInteractionResponses.id),
			)
			.limit(1);
		if (
			request.status !== "resolved" ||
			!answer ||
			answer.id !== p.responseId ||
			!p.evidenceId
		)
			throw new WorkControlError(
				"CONFLICT",
				"Continuation requires the current exact answer and action evidence",
			);
		const evidence =
			p.actor.type === "tedi"
				? await db
						.select({ id: tediRuntimeEvents.id })
						.from(tediRuntimeEvents)
						.where(
							and(
								eq(tediRuntimeEvents.organizationId, p.orgId),
								eq(tediRuntimeEvents.tediId, p.actor.id),
								eq(tediRuntimeEvents.id, p.evidenceId),
								eq(tediRuntimeEvents.kind, "tool.completed"),
								sql`${tediRuntimeEvents.createdAt}>=${answer.respondedAt}`,
								sql`coalesce(${jsonRead(db, tediRuntimeEvents.payload, ["success"], "boolean")},${booleanValue(db, true)})<>${booleanValue(db, false)}`,
							),
						)
						.limit(1)
				: p.actor.type === "external_agent"
					? await db
							.select({ id: workAttempts.id })
							.from(workAttempts)
							.where(
								and(
									eq(workAttempts.orgId, p.orgId),
									eq(workAttempts.id, p.evidenceId),
									eq(workAttempts.workItemId, request.workItemId ?? ""),
									eq(workAttempts.executorType, "external_agent"),
									eq(workAttempts.executorId, p.actor.id),
									eq(workAttempts.executorSessionId, p.actor.sessionId!),
									eq(workAttempts.outcome, "succeeded"),
									sql`${workAttempts.finishedAt}>=${answer.respondedAt}`,
								),
							)
							.limit(1)
					: [];
		if (!evidence.length)
			throw new WorkControlError(
				"CONFLICT",
				"Owner continuation action evidence was not found after the answer",
			);
		if (isSameReviewedDecision(request, p)) return request;
		continuation = {
			responseId: answer.id,
			evidenceId: p.evidenceId,
			note: p.note,
			at: p.now,
		};
	} else {
		const reviewAt =
			typeof follow?.reviewAt === "string"
				? follow.reviewAt
				: new Date(
						Date.parse(request.createdAt) + 3 * 86_400_000,
					).toISOString();
		if (
			request.status !== "open" ||
			(request.expiresAt && request.expiresAt <= p.now) ||
			reviewAt > p.now
		)
			throw new WorkControlError(
				"CONFLICT",
				"This ask is not due for an unanswered review",
			);
		if (p.action === "reask" && follow?.reaskedAt)
			throw new WorkControlError(
				"CONFLICT",
				"An unanswered ask may be re-asked only once",
			);
		if (p.action === "reask" && request.workItemId) {
			const work = await requireWorkItem(db, p.orgId, request.workItemId);
			if (work.disposition === "completed" || work.disposition === "cancelled")
				throw new WorkControlError(
					"CONFLICT",
					"Do not re-ask about completed or cancelled Work",
				);
		}
	}
	if (request.version !== p.expectedVersion)
		throw new WorkControlError(
			"CONFLICT",
			"Interaction changed; read it again",
		);
	const nextFollow: Record<string, JsonValue> = {
		...follow,
		reviewedAt: p.now,
		note: p.note,
		...(continuation ? { receipt: continuation } : {}),
		...(p.action === "reask"
			? {
					reaskedAt: p.now,
					reaskNote: p.note,
					reviewAt: new Date(Date.parse(p.now) + 3 * 86_400_000).toISOString(),
				}
			: {}),
	};
	const mutation = db
		.update(workInteractions)
		.set({
			metadata: { ...request.metadata, followThrough: nextFollow },
			...(p.action === "close"
				? {
						status: "cancelled" as const,
						cancelledAt: p.now,
						resolutionFence: crypto.randomUUID(),
					}
				: {}),
			version: sql`${workInteractions.version}+1`,
		})
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.id, request.id),
				eq(workInteractions.version, p.expectedVersion),
			),
		)
		.returning(interactionColumns(db));
	const [rows] = await db.batch([
		mutation,
		...(p.action === "close" &&
		request.targetType === "user" &&
		request.targetId &&
		(request.metadata.laneHandoff || follow?.laneHandoff)
			? [
					db
						.update(agentSessionRequests)
						.set({
							status: "cancelled",
							statusChangedAt: p.now,
							updatedAt: p.now,
						})
						.where(
							and(
								eq(agentSessionRequests.organizationId, p.orgId),
								eq(agentSessionRequests.userId, request.targetId),
								eq(
									agentSessionRequests.evidence,
									`/work/interactions/${request.id}`,
								),
								sql`EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id=${p.orgId} AND i.id=${request.id} AND i.status='cancelled' AND i.version=${p.expectedVersion + 1})`,
							),
						),
				]
			: []),
	]);
	const updated = rows[0];
	if (!updated) {
		const current = await getWorkInteraction(db, p);
		if (isSameReviewedDecision(current, p)) return current;
		throw new WorkControlError("CONFLICT", "Interaction changed during review");
	}
	return updated;
}

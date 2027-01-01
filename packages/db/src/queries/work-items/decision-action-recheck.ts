import { jsonRead } from "../../core-store/pg-sql";
import {
	workItemComments,
	workItemRelations,
} from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { and, desc, eq, gt, not, or, sql } from "drizzle-orm";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import type { DbQueryClient } from "../../query-client";
import { creditBudgetCardCurrent } from "./budgets";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { decisionRelevantWorkComment } from "./decision-continuation";
import {
	decisionSourcesReview,
	DECISION_SOURCE_CHANGED,
} from "./decision-sources";

type Decision = {
	creatorType?: string;
	creatorId?: string;
	id: string;
	workItemId: string | null;
	createdAt: string;
	resolvedAt?: string | null;
	status: string;
	kind: string;
	targetType: string | null;
	targetId: string | null;
	subject: string;
	prompt: string;
	metadata: Record<string, unknown>;
};

export type DecisionActionChange = {
	text: string;
	/**
	 * Set only for a newer Work comment: the person may read it and answer
	 * against it. Passing this time back as `reviewedThrough` binds the answer
	 * to that version; anything newer still blocks it.
	 */
	reviewableThrough?: string;
	/** Bounded comment text, for the person to read before answering. */
	note?: string;
};

/** The time a resolving answer said its person had read the Work through. */
async function answeredReviewThrough(
	db: DbQueryClient,
	orgId: string,
	requestId: string,
) {
	const [row] = await db
		.select({
			reviewedThrough: sql<
				string | null
			>`${jsonRead(workInteractionResponses.metadata, ["reviewedChangesThrough"])}`,
		})
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, orgId),
				eq(workInteractionResponses.interactionId, requestId),
				eq(workInteractionResponses.resolvesRequest, true),
			),
		)
		.orderBy(desc(workInteractionResponses.respondedAt))
		.limit(1);
	return typeof row?.reviewedThrough === "string"
		? row.reviewedThrough
		: undefined;
}

export async function decisionActionChangeDetail(
	db: DbQueryClient,
	orgId: string,
	request: Decision,
	options: { reviewedThrough?: string } = {},
): Promise<DecisionActionChange | null> {
	const text = (value: string | null) => (value ? { text: value } : null);
	if (request.targetType !== "user" || request.kind === "coordination")
		return null;
	const budgetCard = await creditBudgetCardCurrent(db, orgId, request.metadata);
	if (budgetCard !== undefined)
		return budgetCard
			? null
			: text("This budget's limit changed since the card was made.");
	const envelope = DecisionEnvelopeSchema.safeParse(
		request.metadata.decisionDeck,
	);
	const protectedAction =
		humanReservedActionClasses(`${request.subject}\n${request.prompt}`).length >
			0 ||
		(envelope.success &&
			(envelope.data.reversibility === "one_way" ||
				envelope.data.protectedEffects.length > 0 ||
				envelope.data.options.some(
					(option) =>
						option.effect?.kind === "publish_docs" ||
						option.effect?.kind === "publish_support",
				)));
	if (!protectedAction) return null;
	const reviewedThrough =
		options.reviewedThrough ??
		(request.status === "resolved"
			? await answeredReviewThrough(db, orgId, request.id)
			: undefined);
	if (request.workItemId) {
		const work = await getWorkItemById(db, request.workItemId, orgId);
		if (!work) return text("The linked Work is no longer available.");
		if (work.disposition === "completed" || work.disposition === "cancelled")
			return text(`The linked Work is now ${work.disposition}.`);
		const [replacement] = await db
			.select({ id: workItemRelations.fromWorkItemId })
			.from(workItemRelations)
			.where(
				and(
					eq(workItemRelations.orgId, orgId),
					eq(workItemRelations.toWorkItemId, work.id),
					eq(workItemRelations.relationType, "supersedes"),
				),
			)
			.limit(1);
		if (replacement)
			return text(`The linked Work was superseded by ${replacement.id}.`);
		const since =
			reviewedThrough && reviewedThrough > request.createdAt
				? reviewedThrough
				: request.createdAt;
		const [comment] = await db
			.select({
				body: workItemComments.body,
				createdAt: workItemComments.createdAt,
			})
			.from(workItemComments)
			.where(
				and(
					eq(workItemComments.orgId, orgId),
					eq(workItemComments.workItemId, work.id),
					gt(workItemComments.createdAt, since),
					decisionRelevantWorkComment(db, request),
				),
			)
			.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
			.limit(1);
		if (comment)
			return {
				text: `The linked Work has a newer comment: ${comment.body.slice(0, 2000)}`,
				reviewableThrough: comment.createdAt,
				note: comment.body.slice(0, 600),
			};
	}
	const subject = request.metadata.cardSubject;
	const subjectName =
		subject &&
		typeof subject === "object" &&
		"name" in subject &&
		typeof subject.name === "string"
			? subject.name
			: null;
	const sameWork = request.workItemId
		? eq(workInteractions.workItemId, request.workItemId)
		: undefined;
	// System run blockers reuse subject lines across independent Work Items.
	const isWorkRunBlock =
		sameWork !== undefined &&
		request.creatorType === "system" &&
		request.metadata.source === "work-run-block";
	// A plain question from a person carries no action, so another question about
	// the same task leaves it answerable; only asking it again replaces it.
	const isPersonsQuestion =
		request.creatorType === "user" &&
		request.metadata.decisionDeck === undefined;
	const runBlockCard = sql`(${workInteractions.creatorType} = 'system' AND coalesce(${workInteractions.source}, '') = 'work-run-block')`;
	const capability = jsonRead(workInteractions.metadata, ["capability"]);
	const [newer] = await db
		.select({ id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, orgId),
				eq(workInteractions.targetType, "user"),
				request.targetId
					? eq(workInteractions.targetId, request.targetId)
					: undefined,
				gt(workInteractions.createdAt, request.createdAt),
				// The facts-changed review this card raised is not a rival card.
				sql`coalesce(${jsonRead(workInteractions.metadata, ["replacesDecisionId"])}, '')<>${request.id}`,
				// A closed card no longer asks anything, unless it was answered
				// after this one was.
				sql`((${workInteractions.status} = 'open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt} > ${new Date().toISOString()}))
					OR (${workInteractions.status} = 'resolved' AND ${workInteractions.resolvedAt} > (SELECT original.resolved_at FROM work_interactions original
						WHERE original.org_id = ${orgId} AND original.id = ${request.id})))`,
				// Run blockers and questions someone asked never replace each other.
				isWorkRunBlock
					? and(
							sameWork,
							runBlockCard,
							sql`coalesce(${capability}, '') = ${String(request.metadata.capability ?? "")}`,
						)
					: and(
							not(runBlockCard),
							// A repeated Work question must come from the same task.
							isPersonsQuestion && request.kind === "question"
								? sameWork
								: undefined,
							or(
								isPersonsQuestion ? undefined : sameWork,
								eq(workInteractions.subject, request.subject),
								subjectName
									? sql`${jsonRead(workInteractions.metadata, ["cardSubject", "name"])}=${subjectName}`
									: undefined,
							),
						),
			),
		)
		.orderBy(desc(workInteractions.createdAt))
		.limit(1);
	if (newer)
		return text(`A newer card (${newer.id}) concerns the same subject.`);
	// Resolved answers need the same source comparison as an open card.
	const sources = await decisionSourcesReview(
		db,
		orgId,
		{ ...request, status: "open" },
		{ reviewedThrough },
	);
	if (sources.current) return null;
	return sources.reviewable
		? {
				text: `${DECISION_SOURCE_CHANGED} ${sources.reviewable.note}`,
				reviewableThrough: sources.reviewable.through,
				note: sources.reviewable.note,
			}
		: text(DECISION_SOURCE_CHANGED);
}

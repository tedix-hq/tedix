import { decisionExposures as exposures } from "../schema-pg/tables/memory";
import { tediApprovalRequests as requests } from "../schema-pg/tables/tedis";
import {
	workApprovalProposals as proposals,
	workApprovalDecisions as decisions,
} from "../schema-pg/tables/work";
import { workInteractionResponses as responses } from "../schema-pg/tables/work-interactions";
import { and, asc, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	advanceDecisionLabelScanCheckpoint,
	getDecisionLabelScanCheckpoint,
	type DecisionLabelScanSource,
	type DecisionReceiptRange,
} from "./decision-label-checkpoints";

/** A backstop page bounds input receipts, including already-labelled history. */
export async function beginDecisionLabelSweep(
	db: DbQueryClient,
	source: DecisionLabelScanSource,
	at: string,
) {
	const previous = await getDecisionLabelScanCheckpoint(db, `${source}:sweep`);
	const state: { afterRowid: number; completedAt: string | null } = previous
		? JSON.parse(previous)
		: { afterRowid: 0, completedAt: null };
	if (
		state.completedAt &&
		Date.parse(at) - Date.parse(state.completedAt) < 86_400_000
	)
		return null;
	const headOf = (
		table: typeof responses | typeof decisions | typeof requests,
	) =>
		db
			.select({
				rowid: sql<number>`coalesce(max(${table.sequence}), 0)`
					.mapWith(Number)
					.as("rowid"),
			})
			.from(table);
	const heads =
		source === "responses"
			? await headOf(responses)
			: await headOf(decisions).unionAll(headOf(requests));
	const head = Math.max(0, ...heads.map((row) => Number(row.rowid)));
	const afterRowid =
		state.completedAt || state.afterRowid > head ? 0 : state.afterRowid;
	return {
		source,
		previous,
		head,
		afterRowid,
		// Responses fan out across repeated exposures; keep their input page smaller.
		throughRowid: Math.min(
			head,
			afterRowid + (source === "responses" ? 100 : 1_000),
		),
	};
}

export async function finishDecisionLabelSweep(
	db: DbQueryClient,
	scan: NonNullable<Awaited<ReturnType<typeof beginDecisionLabelSweep>>>,
	at: string,
	rowCount: number,
	limit: number,
) {
	// A full output page may still have unlabelled receipts in the input page.
	if (rowCount >= limit) return;
	const complete = scan.throughRowid === scan.head;
	await advanceDecisionLabelScanCheckpoint(
		db,
		`${scan.source}:sweep`,
		scan.previous,
		JSON.stringify({
			afterRowid: complete ? 0 : scan.throughRowid,
			completedAt: complete ? at : null,
		}),
	);
}

function unlabelledResponseColumns() {
	return {
		exposureId: sql<string>`${exposures.id}`.as("exposure_id"),
		organizationId: exposures.organizationId,
		actorId: exposures.actorId,
		cardId: exposures.cardId,
		classId: exposures.classId,
		expiresAt: exposures.expiresAt,
		responseId: sql`${responses.id}`.mapWith(responses.id).as("response_id"),
		respondedAt: sql`${responses.respondedAt}`
			.mapWith(responses.respondedAt)
			.as("responded_at"),
		metadata: sql`${responses.metadata}`
			.mapWith(responses.metadata)
			.as("metadata"),
		responseKind: sql`${responses.responseKind}`
			.mapWith(responses.responseKind)
			.as("response_kind"),
	};
}
function unlabelledResponseOrder() {
	return [
		asc(responses.respondedAt),
		asc(responses.id),
		desc(exposures.occurredAt),
		desc(exposures.id),
	];
}
/** The exposure a response answers: same tenant, person, card and request version, shown first. */
function responseAnswersExposure() {
	return and(
		eq(responses.orgId, exposures.organizationId),
		eq(responses.interactionId, exposures.cardId),
		eq(responses.responderId, exposures.actorId),
		eq(responses.responderType, "user"),
		sql`${responses.respondedAt} >= ${exposures.occurredAt}`,
		// The response stores the post-save version; the exposure saw the prior request.
		sql`(CASE WHEN jsonb_typeof(${exposures.context}->'sourceVersion') = 'number' THEN (${exposures.context}->>'sourceVersion')::numeric END) + 1 = ${responses.resolvedRequestVersion}`,
	);
}
function unlabelledUnexpiredResponse(now: string) {
	return and(
		gt(exposures.expiresAt, now),
		sql`NOT EXISTS (SELECT 1 FROM decision_outcome_labels l WHERE l.organization_id=${exposures.organizationId} AND l.actor_id=${exposures.actorId} AND l.id=(${exposures.organizationId} || ':' || ${responses.id} || ':immediate'))`,
	);
}

/**
 * Responses that answer an unexpired exposure and have no immediate label yet,
 * oldest first. Labelled receipts are excluded in SQL, so undecided cards
 * cannot starve the page.
 *
 * Without `respondedFrom` this is the complete sweep: it reads every unexpired
 * exposure. With it, only responses at or after that time are read, through
 * the response time index, and each looks its exposures up by tenant, person
 * and card. A `range` instead seeks a bounded historical receipt page in sequence
 * order. The caller owns the checkpoint that makes the bounded read safe.
 */
export async function listUnlabelledDecisionResponses(
	db: DbQueryClient,
	now: string,
	limit = 50,
	respondedFrom: string | null = null,
	range?: DecisionReceiptRange,
) {
	const position = responses.sequence;
	if (respondedFrom === null && !range)
		return db
			.select(unlabelledResponseColumns())
			.from(exposures)
			.innerJoin(responses, responseAnswersExposure())
			.where(unlabelledUnexpiredResponse(now))
			.orderBy(...unlabelledResponseOrder())
			.limit(limit);
	return db
		.select(unlabelledResponseColumns())
		.from(responses)
		.crossJoin(exposures)
		.where(
			and(
				respondedFrom === null
					? undefined
					: gte(responses.respondedAt, respondedFrom),
				range
					? sql`${position} > ${range.afterRowid} AND ${position} <= ${range.throughRowid}`
					: undefined,
				responseAnswersExposure(),
				unlabelledUnexpiredResponse(now),
			),
		)
		.orderBy(
			...(range
				? [asc(position), desc(exposures.occurredAt), desc(exposures.id)]
				: unlabelledResponseOrder()),
		)
		.limit(limit);
}

/**
 * Approval decisions by the person an unexpired exposure was shown to, with
 * no immediate label yet, oldest first; up to `limit` rows from each of the
 * two approval tables.
 *
 * Without `decidedFrom` this is the complete sweep: it walks every Work
 * approval decision and every tedi approval request. With it, both walks start
 * at that time in their time index. The caller owns the checkpoint that makes
 * the bounded read safe. A `range` seeks historical receipts in sequence order.
 */
export async function listUnlabelledDecisionApprovals(
	db: DbQueryClient,
	now: string,
	limit = 50,
	decidedFrom: string | null = null,
	range?: DecisionReceiptRange,
) {
	const decisionPosition = decisions.sequence;
	const requestPosition = requests.sequence;
	const work = await db
		.select({
			exposureId: sql<string>`${exposures.id}`.as("exposure_id"),
			organizationId: exposures.organizationId,
			actorId: exposures.actorId,
			cardId: exposures.cardId,
			classId: exposures.classId,
			expiresAt: exposures.expiresAt,
			receiptId: decisions.id,
			decidedAt: decisions.decidedAt,
			decision: decisions.decision,
		})
		.from(decisions)
		.crossJoin(proposals)
		.crossJoin(exposures)
		.where(
			and(
				decidedFrom === null
					? undefined
					: gte(decisions.decidedAt, decidedFrom),
				range
					? sql`${decisionPosition} > ${range.afterRowid} AND ${decisionPosition} <= ${range.throughRowid}`
					: undefined,
				eq(decisions.proposalId, proposals.id),
				eq(decisions.deciderType, "user"),
				eq(proposals.orgId, exposures.organizationId),
				eq(decisions.deciderId, exposures.actorId),
				sql`${exposures.cardId} = ('work-approval:' || ${proposals.id})`,
				sql`${decisions.decidedAt}>=${exposures.occurredAt}`,
				gt(exposures.expiresAt, now),
				sql`NOT EXISTS (SELECT 1 FROM decision_outcome_labels l WHERE l.organization_id=${exposures.organizationId} AND l.id=(${exposures.organizationId} || ':' || ${decisions.id} || ':immediate'))`,
			),
		)
		.orderBy(range ? asc(decisionPosition) : asc(decisions.decidedAt))
		.limit(limit);
	const tedi = await db
		.select({
			exposureId: sql<string>`${exposures.id}`.as("exposure_id"),
			organizationId: exposures.organizationId,
			actorId: exposures.actorId,
			cardId: exposures.cardId,
			classId: exposures.classId,
			expiresAt: exposures.expiresAt,
			receiptId: requests.id,
			decidedAt: requests.resolvedAt,
			decision: requests.status,
		})
		.from(requests)
		.crossJoin(exposures)
		.where(
			and(
				decidedFrom === null
					? undefined
					: gte(requests.resolvedAt, decidedFrom),
				range
					? sql`${requestPosition} > ${range.afterRowid} AND ${requestPosition} <= ${range.throughRowid}`
					: undefined,
				and(
					eq(exposures.organizationId, requests.orgId),
					eq(exposures.actorId, requests.resolvedBy),
					sql`${exposures.cardId} = ('approval:' || ${requests.id})`,
				),
				inArray(requests.status, ["approved", "rejected"]),
				sql`${requests.resolvedAt}>=${exposures.occurredAt}`,
				gt(exposures.expiresAt, now),
				sql`NOT EXISTS (SELECT 1 FROM decision_outcome_labels l WHERE l.organization_id=${exposures.organizationId} AND l.id=(${exposures.organizationId} || ':' || ${requests.id} || ':immediate'))`,
			),
		)
		.orderBy(range ? asc(requestPosition) : asc(requests.resolvedAt))
		.limit(limit);
	return [...work, ...tedi];
}

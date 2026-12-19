import { advancePlatformCronCheckpoint } from "./platform-cron-executions/checkpoints";
import { and, asc, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead } from "../core-store/dialect";
import { decisionExposures } from "../schema/learning-feedback";
import { workInteractionResponses } from "../schema/work-interactions";
import {
	workApprovalProposals,
	workApprovalDecisions,
} from "../schema/work-approvals";
import { tediApprovalRequests } from "../schema/approvals";
import type { DbQueryClient } from "../query-client";
import { platformCronCheckpoints } from "../schema/platform-cron-executions";

const LABEL_SCAN_CHECKPOINT = "decision-outcome-labeller:";
export type DecisionLabelScanSource = "responses" | "approvals";

/** Latest scheduled time through which this source's receipts were all examined. */
export async function getDecisionLabelScanCheckpoint(
	db: DbQueryClient,
	source: DecisionLabelScanSource | `${DecisionLabelScanSource}:sweep`,
) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const [row] = await db
		.select({ through: checkpoints.through })
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, LABEL_SCAN_CHECKPOINT + source))
		.limit(1);
	return row?.through ?? null;
}
/** Compare-and-set progress; a delayed duplicate tick cannot rewind a newer checkpoint. */
export async function advanceDecisionLabelScanCheckpoint(
	db: DbQueryClient,
	source: DecisionLabelScanSource | `${DecisionLabelScanSource}:sweep`,
	previous: string | null,
	next: string,
) {
	await advancePlatformCronCheckpoint(db, {
		scheduleId: LABEL_SCAN_CHECKPOINT + source,
		through: next,
		mode: "cas",
		previous,
	});
}

export interface DecisionReceiptRange {
	afterRowid: number;
	throughRowid: number;
}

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
	const responses = coreTable(db, workInteractionResponses);
	const decisions = coreTable(db, workApprovalDecisions);
	const requests = coreTable(db, tediApprovalRequests);
	// D1 uses rowids; Postgres uses the identity sequence column.
	const postgres = coreStore(db) === "postgres";
	const position = (
		table:
			| typeof workInteractionResponses
			| typeof workApprovalDecisions
			| typeof tediApprovalRequests,
	) => (postgres ? sql`${table}.sequence` : sql`${table}.rowid`);
	const headOf = (
		table:
			| typeof workInteractionResponses
			| typeof workApprovalDecisions
			| typeof tediApprovalRequests,
	) =>
		db
			.select({
				rowid: sql<number>`coalesce(max(${position(table)}), 0)`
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

function unlabelledResponseColumns(db: DbQueryClient) {
	const exposures = coreTable(db, decisionExposures);
	const responses = coreTable(db, workInteractionResponses);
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
function unlabelledResponseOrder(db: DbQueryClient) {
	const exposures = coreTable(db, decisionExposures);
	const responses = coreTable(db, workInteractionResponses);
	return [
		asc(responses.respondedAt),
		asc(responses.id),
		desc(exposures.occurredAt),
		desc(exposures.id),
	];
}
/** The exposure a response answers: same tenant, person, card and request version, shown first. */
function responseAnswersExposure(db: DbQueryClient) {
	const exposures = coreTable(db, decisionExposures);
	const responses = coreTable(db, workInteractionResponses);
	return and(
		eq(responses.orgId, exposures.organizationId),
		eq(responses.interactionId, exposures.cardId),
		eq(responses.responderId, exposures.actorId),
		eq(responses.responderType, "user"),
		sql`${responses.respondedAt} >= ${exposures.occurredAt}`,
		// The response stores the post-save version; the exposure saw the prior request.
		sql`${jsonRead(db, exposures.context, ["sourceVersion"], "number")} + 1 = ${responses.resolvedRequestVersion}`,
	);
}
function unlabelledUnexpiredResponse(db: DbQueryClient, now: string) {
	const exposures = coreTable(db, decisionExposures);
	const responses = coreTable(db, workInteractionResponses);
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
 * and card. A `range` instead seeks a bounded historical receipt page in rowid
 * order. The caller owns the checkpoint that makes the bounded read safe.
 */
export async function listUnlabelledDecisionResponses(
	db: DbQueryClient,
	now: string,
	limit = 50,
	respondedFrom: string | null = null,
	range?: DecisionReceiptRange,
) {
	const postgres = coreStore(db) === "postgres";
	const exposures = coreTable(db, decisionExposures);
	const responses = coreTable(db, workInteractionResponses);
	// D1 uses rowids; Postgres uses the identity sequence column.
	const position = postgres
		? sql`${responses}.sequence`
		: sql`${responses}.rowid`;
	if (respondedFrom === null && !range)
		return db
			.select(unlabelledResponseColumns(db))
			.from(exposures)
			.innerJoin(responses, responseAnswersExposure(db))
			.where(unlabelledUnexpiredResponse(db, now))
			.orderBy(...unlabelledResponseOrder(db))
			.limit(limit);
	// CROSS JOIN fixes the loop order: the recent responses drive the exposure
	// lookup. Pin the time index too: live statistics can prefer scanning the
	// tenant/card index to satisfy the join, even with a recent-time predicate.
	return db
		.select(unlabelledResponseColumns(db))
		.from(
			postgres
				? responses
				: range
					? responses
					: sql`${responses} INDEXED BY idx_work_interaction_responses_time`,
		)
		.crossJoin(exposures)
		.where(
			and(
				respondedFrom === null
					? undefined
					: gte(responses.respondedAt, respondedFrom),
				range
					? sql`${position} > ${range.afterRowid} AND ${position} <= ${range.throughRowid}`
					: undefined,
				responseAnswersExposure(db),
				unlabelledUnexpiredResponse(db, now),
			),
		)
		.orderBy(
			...(range
				? [asc(position), desc(exposures.occurredAt), desc(exposures.id)]
				: unlabelledResponseOrder(db)),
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
 * the bounded read safe. A `range` seeks historical receipts in rowid order.
 */
export async function listUnlabelledDecisionApprovals(
	db: DbQueryClient,
	now: string,
	limit = 50,
	decidedFrom: string | null = null,
	range?: DecisionReceiptRange,
) {
	const postgres = coreStore(db) === "postgres";
	const exposures = coreTable(db, decisionExposures);
	const decisions = coreTable(db, workApprovalDecisions);
	const proposals = coreTable(db, workApprovalProposals);
	const requests = coreTable(db, tediApprovalRequests);
	// D1 uses rowids; Postgres uses the identity sequence column.
	const decisionPosition = postgres
		? sql`${decisions}.sequence`
		: sql`${decisions}.rowid`;
	const requestPosition = postgres
		? sql`${requests}.sequence`
		: sql`${requests}.rowid`;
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
		// CROSS JOIN fixes the loop order: decisions in time order, each one's
		// proposal by id, then the exposures of that tenant, person and card.
		// The card id is derived from the proposal id, so starting from the
		// exposures would walk the tenant's proposals once per exposure.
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
		// Keep approvals outermost so each receipt probes the exposure's
		// org/actor/card index instead of rescanning approvals per exposure.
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
				// Correlate the index lookup so SQLite cannot build a Bloom filter
				// by reading every exposure before examining recent approvals.
				postgres
					? and(
							eq(exposures.organizationId, requests.orgId),
							eq(exposures.actorId, requests.resolvedBy),
							sql`${exposures.cardId} = ('approval:' || ${requests.id})`,
						)
					: sql`${exposures}.rowid IN (
						SELECT rowid FROM decision_exposures candidates
						WHERE candidates.organization_id = ${requests.orgId}
						AND candidates.actor_id = ${requests.resolvedBy}
						AND candidates.card_id = ('approval:' || ${requests.id})
					)`,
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

import {
	and,
	eq,
	lte,
	max,
	ne,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	type WorkItem,
	workItemRelations,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { workAdmissions as d1WorkAdmissions } from "../../schema/work-factory";
import { workApprovalProposals } from "../../schema/work-approvals";
import { tediApprovalRequests as d1TediApprovalRequests } from "../../schema/approvals";

/** From this many failed Attempts in a row, the task waits before the next one. */
const FAILURES_BEFORE_WAIT = 4;

/** SQLite's two-argument max(); Postgres spells it greatest(). */
function latestOf(db: DbQueryClient, a: SQLWrapper, b: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`greatest(${a}, ${b})`
		: sql`max(${a}, ${b})`;
}

/**
 * The wait after failed Attempts in a row on one Work version, newest first.
 * A failed Attempt has outcome `failed` (the run broke) or `rejected` (the
 * runner settled a result that says the task is incomplete); a task that
 * cannot be finished produces both, mixed. A success, a landed result, a
 * deferral, an Attempt whose runner went away (`expired`) or a new Work
 * version ends the row.
 * The spacing is the one repeated deferrals get: 1, 4, then 24 hours.
 */
export function failedAttemptsWait(
	attempts: {
		outcome: string | null;
		finishedAt: string | null;
		workItemVersion: number;
	}[],
	version: number,
	now: string,
): string | undefined {
	let count = 0;
	for (const attempt of attempts) {
		if (
			(attempt.outcome !== "failed" && attempt.outcome !== "rejected") ||
			attempt.workItemVersion !== version
		)
			break;
		count++;
	}
	const finishedAt = attempts[0]?.finishedAt;
	if (count < FAILURES_BEFORE_WAIT || !finishedAt) return;
	const hours =
		count === FAILURES_BEFORE_WAIT
			? 1
			: count === FAILURES_BEFORE_WAIT + 1
				? 4
				: 24;
	const retryAt = Date.parse(finishedAt) + hours * 3_600_000;
	if (retryAt <= Date.parse(now)) return;
	return `Failed ${count} times in a row on this task version. Recheck at ${new Date(retryAt).toISOString()}; revising the task wakes it sooner.`;
}

const RUN_ANSWER_MESSAGE_ID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The wait a run leaves when it ends on a question: the newest Attempt for this
 * Work version settled `cancelled` carrying a `runQuestion`, and no answer was
 * recorded in `questionContinuation`. This mirrors the dispatcher's
 * `runQuestionAnswer` check so readiness names the same wait the lane enforces
 * instead of reporting the item ready while the dispatcher skips it.
 */
export function unansweredRunQuestionWait(
	item: Pick<WorkItem, "version" | "metadata">,
	attempt: {
		id: string;
		outcome: string | null;
		metadata: unknown;
		workItemVersion: number;
	},
): string | undefined {
	if (
		attempt.outcome !== "cancelled" ||
		attempt.workItemVersion !== item.version ||
		!isRecord(attempt.metadata) ||
		!isRecord(attempt.metadata.runQuestion) ||
		attempt.metadata.dispatchVersion !== item.version
	)
		return;
	const continuation = isRecord(item.metadata)
		? item.metadata.questionContinuation
		: undefined;
	if (
		isRecord(continuation) &&
		continuation.attemptId === attempt.id &&
		typeof continuation.messageId === "string" &&
		RUN_ANSWER_MESSAGE_ID_RE.test(continuation.messageId)
	)
		return;
	const question = attempt.metadata.runQuestion;
	const text =
		typeof question.text === "string"
			? question.text.trim().replace(/\s+/g, " ").slice(0, 300)
			: "";
	return `Waiting for an answer to the run's question${text ? `: "${text}"` : ""}. This ended run cannot accept answer messages. An organization owner/admin or the item's tedi owner/steward must record the answer in the Work description with update_work_item. The revised task can start a fresh Attempt; a Work comment alone does not resume it.`;
}

/** Six newest admitted Attempts per Work, suitable for a readiness batch. */
export function buildWorkDeferralHistoryStatement(
	db: DbQueryClient,
	orgId: string,
	workItemIds: string[],
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const ranked = db.$with("readiness_attempt_history").as(
		db
			.select({
				id: workAttempts.id,
				workItemId: workAttempts.workItemId,
				rank: sql<number>`row_number() OVER (PARTITION BY ${workAttempts.workItemId} ORDER BY ${workAttempts.attemptNumber} DESC)`.as(
					"attempt_history_rank",
				),
				outcome: workAttempts.outcome,
				metadata: workAttempts.metadata,
				startedAt: workAttempts.startedAt,
				finishedAt: workAttempts.finishedAt,
				workItemVersion: workAdmissions.workItemVersion,
			})
			.from(workAttempts)
			.innerJoin(
				workAdmissions,
				and(
					eq(workAdmissions.id, workAttempts.admissionId),
					eq(workAdmissions.orgId, workAttempts.orgId),
				),
			)
			.where(
				and(
					eq(workAttempts.orgId, orgId),
					anyIds(db, workAttempts.workItemId, workItemIds),
				),
			),
	);
	return db
		.with(ranked)
		.select()
		.from(ranked)
		.where(lte(ranked.rank, FAILURES_BEFORE_WAIT + 2))
		.orderBy(ranked.workItemId, ranked.rank);
}

export function workDeferralChangedAt(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "id"> | typeof d1WorkItems,
) {
	const items = coreTable(db, d1WorkItems);
	const deferred = alias(items, "deferred_item");
	const dependency = alias(items, "d");
	const relation = alias(coreTable(db, workItemRelations), "r");
	const approvals = coreTable(db, workApprovalProposals);
	const toolApprovals = coreTable(db, d1TediApprovalRequests);
	const changes = db
		.select({
			at: jsonRead(db, deferred.metadata, ["decisionContinuation", "at"]).as(
				"at",
			),
		})
		.from(deferred)
		.where(and(eq(deferred.orgId, item.orgId), eq(deferred.id, item.id)))
		.unionAll(
			db
				.select({
					at: latestOf(
						db,
						sql`coalesce(${dependency.updatedAt}, ${dependency.createdAt})`,
						relation.createdAt,
					).as("at"),
				})
				.from(relation)
				.innerJoin(
					dependency,
					and(
						eq(dependency.orgId, relation.orgId),
						eq(dependency.id, relation.fromWorkItemId),
					),
				)
				.where(
					and(
						eq(relation.orgId, item.orgId),
						eq(relation.toWorkItemId, item.id),
						eq(relation.relationType, "blocks").inlineParams(),
					),
				),
		)
		.unionAll(
			db
				.select({
					at: latestOf(
						db,
						approvals.createdAt,
						sql`coalesce(${approvals.resolvedAt}, ${approvals.createdAt})`,
					).as("at"),
				})
				.from(approvals)
				.where(
					and(
						eq(approvals.orgId, item.orgId),
						eq(approvals.workItemId, item.id),
					),
				),
		)
		.unionAll(
			// An exact-call approval a run parked on: its decision (or expiry) ends
			// the wait even when the call's own settlement recorded no signal, such
			// as a failed execution.
			db
				.select({
					at: sql<string>`coalesce(${toolApprovals.resolvedAt}, ${toolApprovals.expiresAt})`.as(
						"at",
					),
				})
				.from(toolApprovals)
				.where(
					and(
						eq(toolApprovals.orgId, item.orgId),
						eq(toolApprovals.actionType, "mcp.tool_call"),
						eq(toolApprovals.workItemId, item.id),
						ne(toolApprovals.status, "pending"),
					),
				),
		)
		.as("changes");
	return sql<
		string | null
	>`${db.select({ at: max(changes.at) }).from(changes)}`;
}

/** Undated legacy deferrals hold selection and start even on a fresh dispatcher. */
export function workUndatedDeferralWait(db: DbQueryClient) {
	const item = coreTable(db, d1WorkItems);
	const metadata = sql`deferred_attempt.metadata`;
	const reason = jsonRead(db, metadata, ["laneResult", "reason"]);
	const trimmedReason =
		coreStore(db) === "postgres"
			? sql`regexp_replace(${reason}, '[[:space:]]', '', 'g')`
			: sql`trim(${reason}, char(9,10,11,12,13,32))`;
	return sql<string | null>`${sql`(
		SELECT CASE
			WHEN deferred_attempt.outcome = 'cancelled'
				AND deferred_attempt.finished_at IS NOT NULL
				AND deferred_admission.work_item_version = ${item.version}
				AND ${jsonRead(db, metadata, ["laneResult", "outcome"])} = 'deferred'
				AND ${jsonType(db, metadata, ["laneResult", "reason"])} = 'string'
				AND ${trimmedReason} <> ''
				AND coalesce(${jsonType(db, metadata, ["laneResult", "notBefore"])}, '') <> 'string'
				AND coalesce(${jsonType(db, metadata, ["laneResult", "until"])}, '') <> 'string'
				AND coalesce(${workDeferralChangedAt(db, item)}, '') <= deferred_attempt.started_at
			THEN ${reason}
		END
		FROM work_attempts deferred_attempt
		JOIN work_admissions deferred_admission
			ON deferred_admission.id = deferred_attempt.admission_id
			AND deferred_admission.org_id = deferred_attempt.org_id
			AND deferred_admission.work_item_id = deferred_attempt.work_item_id
		WHERE deferred_attempt.org_id = ${item.orgId}
			AND deferred_attempt.work_item_id = ${item.id}
		ORDER BY deferred_attempt.attempt_number DESC
		LIMIT 1
	)`}`;
}

/** Readiness uses durable history, including on runners without local receipts. */
export async function workDeferralWait(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
	attempts: Awaited<ReturnType<typeof buildWorkDeferralHistoryStatement>>,
): Promise<string | undefined> {
	return evaluateWorkDeferralWait(item, now, attempts, async () => {
		const [change] = await db
			.select({
				at: workDeferralChangedAt(db, item).as("deferral_change_at"),
			})
			.from(sql`(SELECT 1) AS deferral_change`);
		return change?.at ?? "";
	});
}

export async function evaluateWorkDeferralWait(
	item: WorkItem,
	now: string,
	attempts: Awaited<ReturnType<typeof buildWorkDeferralHistoryStatement>>,
	getChangedAt: () => Promise<string>,
): Promise<string | undefined> {
	// Dispatched lanes use the shared, cause-aware retry gate instead.
	const failed =
		item.executorType === "external_agent" && item.dispatchState !== null
			? undefined
			: failedAttemptsWait(attempts, item.version, now);
	if (failed) return failed;
	const latest = attempts[0];
	const questionWait = latest
		? unansweredRunQuestionWait(item, latest)
		: undefined;
	if (questionWait) return questionWait;
	const result = latest?.metadata.laneResult;
	if (
		!latest ||
		latest.outcome !== "cancelled" ||
		!latest.finishedAt ||
		latest.workItemVersion !== item.version ||
		!result ||
		typeof result !== "object" ||
		Array.isArray(result) ||
		result.outcome !== "deferred" ||
		typeof result.reason !== "string"
	)
		return;
	const reason = result.reason.trim().replace(/\s+/g, " ");
	if (!reason) return;
	// Only decisions, dependency edits and approval changes wake a deferred run.
	const changedAt = await getChangedAt();
	if (changedAt > latest.startedAt) return;
	// Free-form explanations can paraphrase the same blocker on every run.
	// Only a relevant state change resets consecutive deferred Attempts.
	let count = 0;
	for (const attempt of attempts) {
		const previous = attempt.metadata.laneResult;
		if (
			attempt.outcome !== "cancelled" ||
			attempt.workItemVersion !== item.version ||
			attempt.startedAt < changedAt ||
			!previous ||
			typeof previous !== "object" ||
			Array.isArray(previous) ||
			previous.outcome !== "deferred" ||
			typeof previous.reason !== "string" ||
			!previous.reason.trim()
		)
			break;
		count++;
	}
	const declared =
		typeof result.notBefore === "string" ? result.notBefore : result.until;
	const declaredAt = typeof declared === "string" ? Date.parse(declared) : NaN;
	if (Number.isFinite(declaredAt)) {
		if (declaredAt <= Date.parse(now)) return;
		return `Waiting until ${new Date(declaredAt).toISOString()}. ${reason.slice(0, 1700)}`;
	}
	if (count >= 2)
		return `Waiting after two deferrals. ${reason.slice(0, 1700)}. Update the Work when the blocker clears.`;
	return `Waiting. ${reason.slice(0, 1700)}. Update the Work when the blocker clears.`;
}

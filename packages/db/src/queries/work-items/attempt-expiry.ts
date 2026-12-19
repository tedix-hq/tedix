import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	asc,
	eq,
	inArray,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonParameter,
	jsonWrite,
	sqliteIndexHint,
} from "../../core-store/dialect";
import { buildAttemptOutcomeInsert } from "./attempt-outcome-insert";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";
import { noteWorkItemChange } from "../../core-store/work-change";

/** The exact timed-out attempt a retirement is fenced to. */
interface TimedOutAttempt {
	id: string;
	admissionId: string | null;
	orgId: string;
	workItemId: string;
	expiresAt: string | null;
	version: number;
}

/**
 * Prices an expiring Attempt's last runner sample. Returns the sample with
 * costBasis, estimatedCostUsd and rateVersionIds added, or null to leave it
 * unpriced.
 */
export type RunnerSamplePricer = (attempt: {
	id: string;
	orgId: string;
	metadata: Record<string, JsonValue>;
}) => Promise<Record<string, JsonValue> | null>;

/**
 * A terminal Attempt row is immutable, so an Attempt whose last runner sample
 * has unpriced token usage is priced before it expires, whichever path reaps it.
 */
async function priceExpiringSample(
	attempt: { id: string; orgId: string; metadata: Record<string, JsonValue> },
	price: RunnerSamplePricer | undefined,
) {
	const sample = attempt.metadata?.runnerMetrics;
	return price &&
		sample &&
		typeof sample === "object" &&
		!Array.isArray(sample) &&
		sample.usage &&
		typeof sample.usage === "object" &&
		sample.costBasis === undefined
		? price(attempt)
		: null;
}

/**
 * A queued Attempt on a Check whose parent's review due time has passed never
 * started. It no longer holds the Check, so another eligible executor can take it.
 */
export function unstartedOverdueCheckAttempt(
	db: DbQueryClient,
	attempt: {
		orgId: SQLWrapper;
		workItemId: SQLWrapper;
		runtimeState: SQLWrapper;
	},
	at: string,
): SQL {
	const items = coreTable(db, d1WorkItems);
	return sql`(${attempt.runtimeState} = 'queued' AND EXISTS (
		SELECT 1 FROM ${items} review_parent
		WHERE review_parent.org_id = ${attempt.orgId}
			AND review_parent.id = (
				SELECT check_item.review_of_work_item_id FROM ${items} check_item
				WHERE check_item.org_id = ${attempt.orgId}
					AND check_item.id = ${attempt.workItemId}
			)
			AND review_parent.review_work_item_id = ${attempt.workItemId}
			AND review_parent.review_due_at < ${at}
	))`;
}

/**
 * Resolve the one active attempt on a Work Item whose lease has elapsed, or
 * whose Check never started by its due time.
 *
 * The boundary is `expires_at <= at`, exactly matching
 * `getAuthoritativeWorkItemAttempt`, which requires `expires_at > at`. An
 * attempt whose lease expires on the instant is therefore never authoritative
 * and always sweepable — there is no window in which both are true, and none in
 * which neither is. A NULL `expires_at` is a lease that never elapses and is
 * never touched by the lease rule.
 *
 * `uniq_work_attempt_active` guarantees at most one row can match.
 */
export function selectTimedOutAttempt(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; at: string },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return db
		.select({
			id: workAttempts.id,
			admissionId: workAttempts.admissionId,
			orgId: workAttempts.orgId,
			workItemId: workAttempts.workItemId,
			expiresAt: workAttempts.expiresAt,
			version: workAttempts.version,
			metadata: workAttempts.metadata,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`((${workAttempts.expiresAt} IS NOT NULL AND ${workAttempts.expiresAt} <= ${params.at}) OR ${unstartedOverdueCheckAttempt(db, { orgId: workAttempts.orgId, workItemId: workAttempts.workItemId, runtimeState: workAttempts.runtimeState }, params.at)})`,
			),
		)
		.limit(1);
}

export async function priceTimedOutAttempt(
	found:
		| (TimedOutAttempt & { metadata: Record<string, JsonValue> })
		| undefined,
	priceRunnerSample: RunnerSamplePricer,
) {
	if (!found) return null;
	const { metadata, ...timedOut } = found;
	return {
		...timedOut,
		runnerMetrics: await priceExpiringSample(
			{ id: timedOut.id, orgId: timedOut.orgId, metadata },
			priceRunnerSample,
		),
	};
}

/**
 * How a budget reservation settles. `consumed_micros` on an ACTIVE row is the
 * spend committed so far (recorded by heartbeat or settle); the row itself
 * still counts at its full reserved amount until it settles.
 *
 * Alert budgets record priced spend in full and release unpriced reservations.
 * Stop budgets cap spend at the reserved amount. With `fullOnUnknown`, a stop
 * budget charges the reserve when no spend was reported.
 */
export function budgetSettlementValues(
	db: DbQueryClient,
	p: {
		committedMicros: number | null | undefined;
		alertActualMicros?: number | null;
		fullOnUnknown: boolean;
	},
) {
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const fallback = p.fullOnUnknown
		? sql`${workBudgetReservations.amountMicros}`
		: sql`0`;
	const committed =
		p.committedMicros === undefined || p.committedMicros === null
			? sql`CASE WHEN ${workBudgetReservations.consumedMicros} IS NOT NULL THEN ${workBudgetReservations.consumedMicros} ELSE ${fallback} END`
			: sql`${Math.max(0, Math.trunc(p.committedMicros))}`;
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const alert = sql`EXISTS (SELECT 1 FROM ${envelopes} e WHERE e.org_id=${workBudgetReservations.orgId} AND e.id=${workBudgetReservations.envelopeId} AND e.mode='alert')`;
	const capped = sql`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${committed}, ${workBudgetReservations.amountMicros})`;
	const finalMicros = sql`CASE WHEN ${alert} THEN ${p.alertActualMicros ?? null} ELSE NULLIF(${capped}, 0) END`;
	return {
		state: sql<
			"consumed" | "released"
		>`CASE WHEN ${finalMicros} IS NOT NULL THEN 'consumed' ELSE 'released' END`,
		consumedMicros: sql<number | null>`${finalMicros}`,
	};
}

/**
 * The single retirement policy for a timed-out Attempt.
 *
 * Both the admission path (`startWorkItemAttempt`, which reaps the previous
 * lease as it acquires a fresh fence) and the standalone sweeper compose these
 * statements, so an Attempt retired without a successor is settled under
 * exactly the same rule as one retired by its successor: the Attempt goes
 * terminal, its capacity reservation is released as `expired`, its budget
 * reservation is settled to the spend actually committed against it (released
 * when nothing was committed, otherwise `consumed` at that amount, never the
 * full reserved amount), one `attempt.expired` event records it, and one
 * outcome row lands in `work_attempt_outcomes`.
 *
 * Every statement is fenced to `timedOut.version + 1`, so the reservations and
 * the event land only if this batch is the one that actually flipped the
 * Attempt. A concurrent winner leaves every statement here a no-op, which is
 * what makes the sweep idempotent and safe to run repeatedly.
 *
 * `chk_work_attempt_terminal_state` requires `runtime_state`, `outcome` and
 * `finished_at` to move together; they are set in one statement for that reason.
 *
 * `runnerMetrics`, when given, replaces the Attempt's last runner sample in the
 * same statement. A terminal Attempt row is immutable, so this is the last write
 * that can carry the price of that sample; the outcome row copies it.
 */
export function buildAttemptExpiryStatements(
	db: DbQueryClient,
	params: {
		timedOut: TimedOutAttempt;
		at: string;
		reapedBy: "admission" | "sweeper";
		runnerMetrics?: Record<string, JsonValue>;
	},
) {
	const { timedOut, at } = params;
	noteWorkItemChange(timedOut.orgId, timedOut.workItemId);
	const nextVersion = timedOut.version + 1;
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const workEvents = coreTable(db, d1WorkEvents);
	// A selected Attempt with time left on its lease was picked for the overdue
	// review. Recheck that condition here: the parent can change independently.
	const reviewOverdue =
		params.reapedBy === "admission" &&
		(timedOut.expiresAt === null || timedOut.expiresAt > at);
	const metadata = params.runnerMetrics
		? jsonWrite(
				db,
				workAttempts.metadata,
				["runnerMetrics"],
				params.runnerMetrics,
			)
		: sql`${workAttempts.metadata}`;
	const expireAttempt = db
		.update(workAttempts)
		.set({
			runtimeState: "expired",
			outcome: "expired",
			finishedAt: at,
			version: sql`${workAttempts.version} + 1`,
			metadata: sql`CASE WHEN ${workAttempts.executorType} = 'external_agent'
				THEN ${jsonWrite(db, metadata, ["failureClass"], "environment")}
				ELSE ${metadata} END`,
		})
		.where(
			and(
				eq(workAttempts.id, timedOut.id),
				eq(workAttempts.orgId, timedOut.orgId),
				eq(workAttempts.workItemId, timedOut.workItemId),
				eq(workAttempts.version, timedOut.version),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				reviewOverdue
					? unstartedOverdueCheckAttempt(db, workAttempts, at)
					: sql`${workAttempts.expiresAt} IS NOT NULL AND ${workAttempts.expiresAt} <= ${at}`,
			),
		)
		.returning({ expiredAttemptId: workAttempts.id });
	// Keep D1 on the admission index rather than walking the organization's pools.
	const expireResources = db
		.update(workResourceReservations)
		.set({
			state: "expired",
			settledAt: at,
			version: sql`${workResourceReservations.version} + 1`,
		})
		.where(
			and(
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workResourceReservations.orgId)} = ${timedOut.orgId}`
					: eq(workResourceReservations.orgId, timedOut.orgId),
				eq(workResourceReservations.workItemId, timedOut.workItemId),
				sql`${workResourceReservations.admissionId} = ${timedOut.admissionId}`,
				eq(workResourceReservations.state, "active"),
				reviewOverdue
					? undefined
					: sql`${workResourceReservations.expiresAt} <= ${at}`,
				sql`EXISTS (SELECT 1 FROM work_attempts AS timed_out_attempt WHERE timed_out_attempt.id = ${timedOut.id} AND timed_out_attempt.admission_id = ${workResourceReservations.admissionId} AND timed_out_attempt.org_id = ${workResourceReservations.orgId} AND timed_out_attempt.work_item_id = ${workResourceReservations.workItemId} AND timed_out_attempt.version = ${nextVersion} AND timed_out_attempt.runtime_state = 'expired' AND timed_out_attempt.finished_at = ${at})`,
			),
		);
	const consumeBudgets = db
		.update(workBudgetReservations)
		.set({
			...budgetSettlementValues(db, {
				committedMicros: null,
				fullOnUnknown: false,
			}),
			settledAt: at,
			version: sql`${workBudgetReservations.version} + 1`,
		})
		.where(
			and(
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workBudgetReservations.orgId)} = ${timedOut.orgId}`
					: eq(workBudgetReservations.orgId, timedOut.orgId),
				eq(workBudgetReservations.workItemId, timedOut.workItemId),
				sql`${workBudgetReservations.admissionId} = ${timedOut.admissionId}`,
				eq(workBudgetReservations.state, "active"),
				reviewOverdue
					? undefined
					: sql`${workBudgetReservations.expiresAt} <= ${at}`,
				sql`EXISTS (SELECT 1 FROM work_attempts AS timed_out_attempt WHERE timed_out_attempt.id = ${timedOut.id} AND timed_out_attempt.admission_id = ${workBudgetReservations.admissionId} AND timed_out_attempt.org_id = ${workBudgetReservations.orgId} AND timed_out_attempt.work_item_id = ${workBudgetReservations.workItemId} AND timed_out_attempt.version = ${nextVersion} AND timed_out_attempt.runtime_state = 'expired' AND timed_out_attempt.finished_at = ${at})`,
			),
		);
	const expiryEvent = db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("id"),
				orgId: sql`${workAttempts.orgId}`
					.mapWith(workAttempts.orgId)
					.as("org_id"),
				workItemId: sql`${workAttempts.workItemId}`
					.mapWith(workAttempts.workItemId)
					.as("work_item_id"),
				attemptId: sql`${workAttempts.id}`
					.mapWith(workAttempts.id)
					.as("attempt_id"),
				eventType: sql<string>`'attempt.expired'`.as("event_type"),
				actorType:
					sql`CASE WHEN ${workAttempts.executorType}='human' THEN 'user' ELSE ${workAttempts.executorType} END`
						.mapWith(workAttempts.executorType)
						.as("actor_type"),
				actorId: sql`${workAttempts.executorId}`
					.mapWith(workAttempts.executorId)
					.as("actor_id"),
				actorSessionId: sql`${workAttempts.executorSessionId}`
					.mapWith(workAttempts.executorSessionId)
					.as("actor_session_id"),
				payload: sql<Record<string, JsonValue>>`${jsonParameter(db, {
					outcome: "expired",
					reason: reviewOverdue ? "review_overdue" : "lease_elapsed",
					expiresAt: timedOut.expiresAt,
					reapedBy: params.reapedBy,
				})}`.as("payload"),
				occurredAt: sql<string>`${at}`.as("occurred_at"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, timedOut.id),
					eq(workAttempts.version, nextVersion),
					eq(workAttempts.runtimeState, "expired"),
					// `finished_at` is what distinguishes THIS batch's retirement
					// from a concurrent writer that reached the same version and
					// state at a different instant. Without it the event fires for
					// the winner's work.
					eq(workAttempts.finishedAt, at),
				),
			),
	);
	// The outcome row reads the budget reservations' committed spend, so it
	// must run after `consumeBudgets` settles them inside the same batch.
	const expiryOutcome = buildAttemptOutcomeInsert(db, {
		attemptId: timedOut.id,
		orgId: timedOut.orgId,
		workItemId: timedOut.workItemId,
		version: nextVersion,
		runtimeState: "expired",
		outcome: "expired",
		finishedAt: at,
	});
	return [
		expireAttempt,
		expireResources,
		consumeBudgets,
		expiryEvent,
		expiryOutcome,
	] as const;
}

export interface SweepElapsedWorkAttemptsResult {
	/** Timed-out attempts observed in this bounded pass. */
	observed: number;
	/** Attempts this pass moved to a terminal `expired` state. */
	expired: number;
	/** Attempts a concurrent writer had already retired. */
	skipped: number;
}

/**
 * Retire every Attempt whose lease has elapsed, without a fresh admission.
 *
 * An elapsed lease is normally reaped by the NEXT admitted `work start`, which
 * expires it and acquires a new fence in one batch. That path works, but it is
 * only reachable when the Work Item can be admitted at all: an item whose
 * operational purpose exception has expired fails admission on the purpose gate
 * BEFORE the reaping runs, so its dead lease is never retired, its capacity and
 * budget stay reserved against real envelopes, and `uniq_work_attempt_active`
 * keeps holding a slot for an executor that no longer exists. That is a
 * permanent strand: nothing in the admission path can ever clear it.
 *
 * This sweep decouples retirement from admission. It is scoped by lease, not by
 * org or item, so it needs no tenant context and no readiness evaluation, and
 * it reads through `idx_work_attempt_expiry` — an index that existed for this
 * job and had no user. It is bounded per pass and safe to run on any cadence:
 * re-running finds nothing because every retired Attempt has left the active
 * states its candidate query selects.
 */
export async function sweepElapsedWorkAttempts(
	db: DbQueryClient,
	options: {
		now?: string;
		limit?: number;
		dueIds?: string[];
		/** Written in the expiry statement itself. */
		priceRunnerSample?: RunnerSamplePricer;
	} = {},
): Promise<SweepElapsedWorkAttemptsResult> {
	const at = options.now ?? new Date().toISOString();
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 200);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const candidates = await db
		.select({
			id: workAttempts.id,
			admissionId: workAttempts.admissionId,
			orgId: workAttempts.orgId,
			workItemId: workAttempts.workItemId,
			expiresAt: workAttempts.expiresAt,
			version: workAttempts.version,
			metadata: workAttempts.metadata,
		})
		.from(workAttempts)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				options.dueIds
					? anyIds(db, workAttempts.id, options.dueIds)
					: undefined,
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${workAttempts.expiresAt} IS NOT NULL AND ${workAttempts.expiresAt} <= ${at}`,
			),
		)
		.orderBy(asc(workAttempts.expiresAt), asc(workAttempts.id))
		.limit(limit);
	const result: SweepElapsedWorkAttemptsResult = {
		observed: candidates.length,
		expired: 0,
		skipped: 0,
	};
	for (const { metadata, ...candidate } of candidates) {
		const runnerMetrics = await priceExpiringSample(
			{ id: candidate.id, orgId: candidate.orgId, metadata },
			options.priceRunnerSample,
		);
		// One batch per Attempt: D1 batches are the transaction primitive, and an
		// Attempt's own retirement must be all-or-nothing. Retiring several in one
		// batch would need a per-row event id, which SQL cannot mint uniquely here.
		const [expiredRows] = await db.batch(
			buildAttemptExpiryStatements(db, {
				timedOut: candidate,
				at,
				reapedBy: "sweeper",
				...(runnerMetrics && { runnerMetrics }),
			}),
		);
		if (expiredRows.length > 0) result.expired += 1;
		else result.skipped += 1;
	}
	return result;
}

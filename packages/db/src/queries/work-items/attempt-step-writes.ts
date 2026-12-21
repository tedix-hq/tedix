import { and, eq, gt, inArray, isNull, notExists, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead } from "../../core-store/dialect";
import {
	type WorkAttemptInspectionRow,
	type WorkAttemptMessageRow,
	type WorkAttemptStepKind,
	workAttemptInspections as d1WorkAttemptInspections,
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
} from "../../schema/work-attempt-activity";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { getAuthoritativeWorkItemAttempt } from "./attempt-authority";
import { WorkFactoryError, type WorkExecutor } from "./factory-state";
import { BEFORE_FIRST_ATTEMPT } from "./attempt-steps";

/** Nine bound values per step row; D1 allows 100 per statement. */
const STEP_INSERT_CHUNK = 11;

export interface AppendWorkAttemptStepsParams {
	orgId: string;
	workItemId: string;
	attemptId: string;
	executor: WorkExecutor;
	sessionId?: string;
	externalSessionKey?: string;
	steps: {
		seq: number;
		at: number;
		kind: WorkAttemptStepKind;
		text: string;
		choices?: string[];
	}[];
	appliedMessageIds?: string[];
	at?: string;
}

export interface AppendWorkAttemptStepsResult {
	accepted: number;
	/** The `seq` of every step this call stored; a retried step is not in it. */
	acceptedSeqs: number[];
	pending: WorkAttemptMessageRow[];
	/** Live repository inspections waiting for this runner's bounded answer. */
	inspections: WorkAttemptInspectionRow[];
}

/**
 * Store the steps a runner reports and hand it the messages waiting for its
 * run. Only the runner holding the Attempt may call this: a stale or foreign
 * Attempt is refused with STALE_ATTEMPT, as for a heartbeat. A step whose
 * `seq` is already stored is ignored, so a retry is safe.
 *
 * `pending` holds every message the runner has not yet reported as applied,
 * whether or not an earlier answer already carried it: a lost answer or a
 * restarted runner gets it again, and the runner tells them apart by id. The
 * first hand-over sets `delivered_at`. When the same agent session resumes
 * under a fresh Attempt after an interruption, the unapplied messages of its
 * expired or failed Attempts on this Work Item come along, except owner comment
 * updates that only their original Attempt can acknowledge. Follow-ups sent
 * before the Work Item had an Attempt become this Attempt's messages here.
 */
export async function appendWorkAttemptSteps(
	db: DbQueryClient,
	params: AppendWorkAttemptStepsParams,
): Promise<AppendWorkAttemptStepsResult> {
	const at = params.at ?? new Date().toISOString();
	const attempt = await getAuthoritativeWorkItemAttempt(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		attemptId: params.attemptId,
		executor: params.executor,
		sessionId: params.sessionId,
		externalSessionKey: params.externalSessionKey,
		at,
	});
	if (
		(attempt.executorSessionId ?? undefined) !== params.sessionId ||
		(attempt.externalSessionKey ?? undefined) !== params.externalSessionKey
	)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);

	if (params.steps.some((step) => step.kind === "question"))
		throw new WorkFactoryError(
			"INVALID_INPUT",
			"Ask through a canonical Work Interaction, not a run step",
		);

	const workAttemptSteps = coreTable(db, d1WorkAttemptSteps);
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const workAttemptInspections = coreTable(db, d1WorkAttemptInspections);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const workItems = coreTable(db, d1WorkItems);
	const rows = params.steps.map((step) => ({
		id: crypto.randomUUID(),
		orgId: params.orgId,
		workItemId: params.workItemId,
		attemptId: params.attemptId,
		seq: step.seq,
		at: step.at,
		kind: step.kind,
		text: step.text,
		choices:
			step.kind === "question" && step.choices?.length ? step.choices : null,
	}));
	const inserts = [];
	for (let index = 0; index < rows.length; index += STEP_INSERT_CHUNK) {
		inserts.push(
			db
				.insert(workAttemptSteps)
				.values(rows.slice(index, index + STEP_INSERT_CHUNK))
				.onConflictDoNothing({
					target: [workAttemptSteps.attemptId, workAttemptSteps.seq],
				})
				.returning({
					stepId: workAttemptSteps.id,
					stepSeq: workAttemptSteps.seq,
				}),
		);
	}
	const attemptMessages = and(
		eq(workAttemptMessages.orgId, params.orgId),
		eq(workAttemptMessages.workItemId, params.workItemId),
		params.externalSessionKey
			? // bound-params: a fixed-size subquery
				inArray(
					workAttemptMessages.attemptId,
					db
						.select({ runAttemptId: workAttempts.id })
						.from(workAttempts)
						.where(
							and(
								eq(workAttempts.orgId, params.orgId),
								eq(workAttempts.workItemId, params.workItemId),
								or(
									eq(workAttempts.id, params.attemptId),
									and(
										eq(
											workAttempts.externalSessionKey,
											params.externalSessionKey,
										),
										inArray(workAttempts.outcome, ["expired", "failed"]),
										notExists(
											db
												.select({ id: workInteractions.id })
												.from(workInteractions)
												.where(
													and(
														eq(workInteractions.id, workAttemptMessages.id),
														eq(
															workInteractions.orgId,
															workAttemptMessages.orgId,
														),
														eq(
															workInteractions.workItemId,
															workAttemptMessages.workItemId,
														),
														eq(
															jsonRead(db, workInteractions.metadata, [
																"source",
															]),
															"owner-comment-update",
														),
													),
												),
										),
									),
								),
							),
						),
				)
			: eq(workAttemptMessages.attemptId, params.attemptId),
	);
	// Runs first, so the statements below see these rows as this Attempt's.
	const adoptWaiting = db
		.update(workAttemptMessages)
		.set({ attemptId: params.attemptId })
		.where(
			and(
				eq(workAttemptMessages.orgId, params.orgId),
				eq(workAttemptMessages.workItemId, params.workItemId),
				eq(workAttemptMessages.attemptId, BEFORE_FIRST_ATTEMPT),
			),
		);
	const appliedIds = [...new Set(params.appliedMessageIds ?? [])];
	const markApplied = db
		.update(workAttemptMessages)
		.set({ appliedAt: at })
		.where(
			and(
				attemptMessages,
				isNull(workAttemptMessages.appliedAt),
				// An empty list matches no row; the statement stays in the batch
				// so its shape does not depend on the input.
				anyIds(db, workAttemptMessages.id, appliedIds),
			),
		)
		.returning({ appliedId: workAttemptMessages.id });
	// Runs after markApplied, so a message acknowledged in this call is not
	// handed over again.
	const handOver = db
		.update(workAttemptMessages)
		.set({
			deliveredAt: sql`coalesce(${workAttemptMessages.deliveredAt}, ${at})`,
		})
		.where(and(attemptMessages, isNull(workAttemptMessages.appliedAt)))
		.returning();
	// Inspection claims ride the same fenced channel: only a runner holding the
	// authoritative Attempt ever sees them, and only until they expire.
	const claimInspections = db
		.update(workAttemptInspections)
		.set({
			claimedAt: sql`coalesce(${workAttemptInspections.claimedAt}, ${at})`,
		})
		.where(
			and(
				eq(workAttemptInspections.orgId, params.orgId),
				eq(workAttemptInspections.workItemId, params.workItemId),
				eq(workAttemptInspections.attemptId, params.attemptId),
				eq(workAttemptInspections.status, "requested"),
				gt(workAttemptInspections.expiresAt, at),
			),
		)
		.returning();

	const [, , pending, inspections, ...inserted] = await db.batch([
		adoptWaiting,
		markApplied,
		handOver,
		claimInspections,
		...inserts,
	]);
	const acceptedSeqs = inserted.flatMap((result) =>
		result.map((row) => row.stepSeq),
	);
	return {
		accepted: acceptedSeqs.length,
		acceptedSeqs,
		pending: [...pending].sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		),
		inspections: [...inspections].sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		),
	};
}

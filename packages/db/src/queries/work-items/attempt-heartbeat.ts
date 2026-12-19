import type { WorkAttemptRunnerSample } from "@tedix/api-contract/schemas/work-agent-sessions";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { PAUSED_ATTEMPT_RUNTIME_STATE } from "./attempt-pause";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	type WorkExecutor,
} from "./factory-state";

/** Live states a heartbeat extends; a paused Attempt waits for resume. */
const HEARTBEAT_ATTEMPT_STATES = ACTIVE_ATTEMPT_STATES.filter(
	(state) => state !== PAUSED_ATTEMPT_RUNTIME_STATE,
);

async function pausedAttemptExists(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string; attemptId: string },
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [row] = await db
		.select({ id: workAttempts.id })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, p.attemptId),
				eq(workAttempts.orgId, p.orgId),
				eq(workAttempts.workItemId, p.workItemId),
				eq(workAttempts.runtimeState, PAUSED_ATTEMPT_RUNTIME_STATE),
			),
		)
		.limit(1);
	return Boolean(row);
}

export async function heartbeatWorkItemAttempt(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		executor: WorkExecutor;
		sessionId?: string;
		externalSessionKey?: string;
		heartbeatAt?: string;
		leaseTtlMs: number;
		runnerSample?: WorkAttemptRunnerSample;
		/** Spend committed so far by this Attempt, in micros; replaces the running total. */
		costMicros?: number;
	},
): Promise<WorkAttempt> {
	const heartbeatAt = params.heartbeatAt ?? new Date().toISOString();
	if (
		!Number.isFinite(params.leaseTtlMs) ||
		params.leaseTtlMs < 1_000 ||
		params.leaseTtlMs > 3_600_000
	) {
		throw new WorkFactoryError(
			"NOT_READY",
			"leaseTtlMs must be between 1000 and 3600000",
		);
	}
	const requestedExpiry = new Date(
		Date.parse(heartbeatAt) + params.leaseTtlMs,
	).toISOString();
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
	const expiresAt = sql<string>`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${requestedExpiry}, coalesce(${jsonRead(db, workAttempts.metadata, ["taskContract", "deadline"])}, ${requestedExpiry}))`;
	const sample = params.runnerSample;
	const sampledMetadata = sample
		? jsonWrite(db, workAttempts.metadata, ["runnerMetrics"], {
				...sample,
				tokensIn: sample.usage?.input ?? null,
				tokensOut: sample.usage?.output ?? null,
				cachedTokens: sample.usage?.cached ?? null,
				reasoningTokens: sample.usage?.reasoning ?? null,
			})
		: undefined;
	const heartbeatMutation = db
		.update(workAttempts)
		.set({
			heartbeatAt,
			expiresAt,
			version: sql`${workAttempts.version} + 1`,
			...(sampledMetadata && {
				// A resumed runner may report its model before it recovers usage.
				metadata: sample?.usage
					? sampledMetadata
					: sql`CASE WHEN ${jsonType(db, workAttempts.metadata, ["runnerMetrics", "usage"])} = 'object'
						THEN ${workAttempts.metadata} ELSE ${sampledMetadata} END`,
			}),
		})
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, HEARTBEAT_ATTEMPT_STATES),
				sql`${workAttempts.heartbeatAt} <= ${heartbeatAt}`,
				sql`${workAttempts.expiresAt} > ${heartbeatAt}`,
				sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
			),
		)
		.returning();
	// Tenant and Work scope are fenced here; reservation admission FKs preserve
	// that scope without an outer org_id predicate competing with admission indexes.
	const heartbeatAdmission = db
		.select({ admissionId: workAttempts.admissionId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.heartbeatAt, heartbeatAt),
				eq(workAttempts.expiresAt, expiresAt),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, HEARTBEAT_ATTEMPT_STATES),
				sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
			),
		);
	const extendResources = db
		.update(workResourceReservations)
		.set({
			expiresAt: sql`(SELECT expires_at FROM work_attempts WHERE id=${params.attemptId})`,
			version: sql`${workResourceReservations.version} + 1`,
		})
		.where(
			and(
				eq(workResourceReservations.state, "active"),
				eq(workResourceReservations.admissionId, heartbeatAdmission),
			),
		);
	const extendBudgets = db
		.update(workBudgetReservations)
		.set({
			expiresAt: sql`(SELECT expires_at FROM work_attempts WHERE id=${params.attemptId})`,
			...(params.costMicros === undefined
				? {}
				: {
						consumedMicros: sql`${coreStore(db) === "postgres" ? sql`LEAST` : sql`MIN`}(${Math.max(0, Math.trunc(params.costMicros))}, ${workBudgetReservations.amountMicros})`,
					}),
			version: sql`${workBudgetReservations.version} + 1`,
		})
		.where(
			and(
				eq(workBudgetReservations.state, "active"),
				eq(workBudgetReservations.admissionId, heartbeatAdmission),
			),
		);
	const [heartbeatRows] = await db.batch([
		heartbeatMutation,
		extendResources,
		extendBudgets,
	]);
	const attempt = heartbeatRows[0];
	if (!attempt && (await pausedAttemptExists(db, params)))
		throw new WorkFactoryError(
			"ATTEMPT_PAUSED",
			`Attempt ${params.attemptId} is paused. Stop the agent, keep its checkout and session, and resume the Attempt before heartbeating again.`,
		);
	if (!attempt)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} is no longer authoritative`,
		);
	return attempt;
}

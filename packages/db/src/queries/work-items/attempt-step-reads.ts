import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, sqliteIndexHint } from "../../core-store/dialect";
import { externalAgentSessions as d1ExternalAgentSessions } from "../../schema/external-agent-identity";
import {
	type WorkAttemptMessageRow,
	type WorkAttemptStepRow,
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
} from "../../schema/work-attempt-activity";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { mergeLogStoreRows } from "../../utils/log-store";
import {
	isWorkAttemptHistorySettled,
	workAttemptStepQueries,
} from "./attempt-step-archive";
import { ACTIVE_ATTEMPT_STATES, WorkFactoryError } from "./factory-state";
import { BEFORE_FIRST_ATTEMPT } from "./attempt-steps";
import { isWorkAttemptLive, findWorkAttemptForSteps } from "./attempt-liveness";

const MESSAGE_LIST_LIMIT = 200;

export interface ListWorkAttemptStepsParams {
	orgId: string;
	workItemId: string;
	/** Omitted, the newest Attempt of the Work Item is used. */
	attemptId?: string;
	afterSeq?: number;
	mode?: "incremental" | "snapshot";
	limit?: number;
	at?: string;
}

export interface ListWorkAttemptStepsResult {
	attemptId: string | null;
	live: boolean;
	/** How the Attempt ended; null while it has not, or when there is none. */
	outcome: WorkAttempt["outcome"];
	attempt?: Pick<
		WorkAttempt,
		| "executorType"
		| "executorId"
		| "externalSessionKey"
		| "runId"
		| "metadata"
		| "summary"
	>;
	steps: WorkAttemptStepRow[];
	messages: WorkAttemptMessageRow[];
	earliestSeq: number | null;
	latestSeq: number | null;
	replayMode: "incremental" | "snapshot";
	cursorReset: boolean;
	hasMore: boolean;
}

/** Steps of one run, oldest first, with the messages sent to it. */
export async function listWorkAttemptSteps(
	db: DbQueryClient,
	params: ListWorkAttemptStepsParams,
): Promise<ListWorkAttemptStepsResult> {
	const at = params.at ?? new Date().toISOString();
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const attempt = await findWorkAttemptForSteps(db, params);
	if (!attempt) {
		if (params.attemptId)
			throw new WorkFactoryError(
				"NOT_FOUND",
				`Attempt ${params.attemptId} was not found on this Work Item`,
			);
		const messages = await db
			.select()
			.from(workAttemptMessages)
			.where(
				and(
					eq(workAttemptMessages.attemptId, BEFORE_FIRST_ATTEMPT),
					eq(workAttemptMessages.orgId, params.orgId),
					eq(workAttemptMessages.workItemId, params.workItemId),
				),
			)
			.orderBy(asc(workAttemptMessages.createdAt), asc(workAttemptMessages.id))
			.limit(MESSAGE_LIST_LIMIT);
		return {
			attemptId: null,
			live: false,
			outcome: null,
			steps: [],
			messages,
			earliestSeq: null,
			latestSeq: null,
			replayMode: params.mode ?? "incremental",
			cursorReset: params.afterSeq !== undefined,
			hasMore: false,
		};
	}
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 200)), 500);
	const requestedSnapshot = params.mode === "snapshot";
	const scope = { ...params, attemptId: attempt.id };
	const coreSteps = workAttemptStepQueries(db, scope);
	const [rawSteps, messages, coreBounds] = await db.batch([
		coreSteps.page(limit, requestedSnapshot, params.afterSeq),
		db
			.select()
			.from(workAttemptMessages)
			.where(
				and(
					eq(workAttemptMessages.attemptId, attempt.id),
					eq(workAttemptMessages.orgId, params.orgId),
					eq(workAttemptMessages.workItemId, params.workItemId),
				),
			)
			.orderBy(asc(workAttemptMessages.createdAt), asc(workAttemptMessages.id))
			.limit(MESSAGE_LIST_LIMIT),
		coreSteps.bounds(),
	]);
	const partitions = isWorkAttemptHistorySettled(attempt)
		? (getLogStores(db)?.partitions ?? [])
		: [];
	const archiveSteps = partitions.map(({ db: partition }) => ({
		partition,
		queries: workAttemptStepQueries(partition, scope),
	}));
	const archived = await Promise.all(
		archiveSteps.map(({ partition, queries }) =>
			partition.batch([
				queries.page(limit, requestedSnapshot, params.afterSeq),
				queries.bounds(),
			]),
		),
	);
	const bounds = [coreBounds, ...archived.map(([, bounds]) => bounds)].flat();
	const earliest = bounds.flatMap((row) =>
		row.earliestSeq == null ? [] : [Number(row.earliestSeq)],
	);
	const latest = bounds.flatMap((row) =>
		row.latestSeq == null ? [] : [Number(row.latestSeq)],
	);
	const earliestSeq = earliest.length ? Math.min(...earliest) : null;
	const latestSeq = latest.length ? Math.max(...latest) : null;
	const merged = mergeLogStoreRows(
		[rawSteps, ...archived.map(([rows]) => rows)],
		{
			compare: (a, b) => (requestedSnapshot ? b.seq - a.seq : a.seq - b.seq),
			limit,
		},
	);
	const invalidCursor =
		!requestedSnapshot &&
		params.afterSeq !== undefined &&
		(latestSeq === null || params.afterSeq > latestSeq);
	let steps: WorkAttemptStepRow[];
	let replayMode: "incremental" | "snapshot";
	if (requestedSnapshot) {
		steps = merged.reverse();
		replayMode = "snapshot";
	} else if (invalidCursor) {
		replayMode = "snapshot";
		if (latestSeq === null) {
			steps = [];
		} else {
			const tail = await coreSteps.page(limit, true);
			const archivedTails = await Promise.all(
				archiveSteps.map(({ queries }) => queries.page(limit, true)),
			);
			steps = mergeLogStoreRows([tail, ...archivedTails], {
				compare: (a, b) => b.seq - a.seq,
				limit,
			}).reverse();
		}
	} else {
		steps = merged;
		replayMode = "incremental";
	}
	const hasMore =
		replayMode === "snapshot"
			? earliestSeq !== null && steps.length > 0 && steps[0]!.seq > earliestSeq
			: latestSeq !== null &&
				(steps.at(-1)?.seq ?? params.afterSeq ?? -1) < latestSeq;
	return {
		attemptId: attempt.id,
		live: isWorkAttemptLive(attempt, at),
		outcome: attempt.outcome,
		attempt: {
			executorType: attempt.executorType,
			executorId: attempt.executorId,
			externalSessionKey: attempt.externalSessionKey,
			runId: attempt.runId,
			metadata: attempt.metadata,
			summary: attempt.summary,
		},
		steps,
		messages,
		earliestSeq,
		latestSeq,
		replayMode,
		cursorReset: invalidCursor,
		hasMore,
	};
}

/**
 * Runs in progress in an organization, newest first: each Attempt that is
 * live by {@link isWorkAttemptLive} with its Work Item and its newest step.
 * An Attempt whose lease ran out without a settlement is left out, so a run
 * whose runner went away does not show as running. Live Attempts are few;
 * two reads after the first, with no join over Attempt history.
 */
export async function listLiveWorkRuns(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectIds?: string[] | null;
		at?: string;
		limit?: number;
	},
) {
	const at = params.at ?? new Date().toISOString();
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 50), 1), 50);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const workAttemptSteps = coreTable(db, d1WorkAttemptSteps);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const candidates = await db
		.select({
			attemptId: workAttempts.id,
			workItemId: workAttempts.workItemId,
			runtimeState: workAttempts.runtimeState,
			attemptExecutorType: workAttempts.executorType,
			attemptExecutorId: workAttempts.executorId,
			executorSessionId: workAttempts.executorSessionId,
			externalSessionKey: workAttempts.externalSessionKey,
			verifiedSessionId: sql<string>`${externalAgentSessions.id}`.as(
				"verified_session_id",
			),
			harness: externalAgentSessions.harness,
			harnessVersion: externalAgentSessions.harnessVersion,
			expiresAt: workAttempts.expiresAt,
			startedAt: workAttempts.startedAt,
			heartbeatAt: workAttempts.heartbeatAt,
		})
		.from(workAttempts)
		.leftJoin(
			externalAgentSessions,
			and(
				eq(workAttempts.executorType, "external_agent"),
				eq(externalAgentSessions.id, workAttempts.executorSessionId),
				eq(externalAgentSessions.organizationId, workAttempts.orgId),
				eq(externalAgentSessions.principalId, workAttempts.executorId),
				eq(
					externalAgentSessions.externalSessionKey,
					workAttempts.externalSessionKey,
				),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				inArray(workAttempts.runtimeState, [...ACTIVE_ATTEMPT_STATES]),
				isNull(workAttempts.outcome),
				gt(workAttempts.expiresAt, at),
				// Apply chat visibility before the limit; hidden projects cannot crowd out visible runs.
				sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.id} = ${workAttempts.workItemId} AND ${workItems.orgId} = ${params.orgId} ${params.projectIds == null ? sql`` : sql`AND ${anyIds(db, workItems.projectId, params.projectIds)}`})`,
			),
		)
		// See listLiveWorkAttemptHolders: `+started_at` keeps the planner on
		// the state index instead of walking every Attempt by start time.
		// Postgres orders the text column directly.
		.orderBy(
			coreStore(db) === "postgres"
				? desc(workAttempts.startedAt)
				: sql`${sqliteIndexHint(db, workAttempts.startedAt)} desc`,
			desc(workAttempts.id),
		)
		.limit(limit + 1);
	const complete = candidates.length <= limit;
	const attempts = candidates.slice(0, limit);
	if (attempts.length === 0) return { complete, limit, runs: [] };
	const [items, steps] = await db.batch([
		db
			.select({
				id: workItems.id,
				title: workItems.title,
				projectId: workItems.projectId,
				itemExecutorId: workItems.executorId,
				accountableOwnerType: workItems.accountableOwnerType,
				accountableOwnerId: workItems.accountableOwnerId,
				sourceSessionKey: workItems.sourceSessionKey,
			})
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, params.orgId),
					// bound-params: at most 50 Attempts, the limit of the read above.
					anyIds(
						db,
						workItems.id,
						attempts.map((attempt) => attempt.workItemId),
					),
				),
			),
		db
			.select({
				stepAttemptId: workAttemptSteps.attemptId,
				stepAt: workAttemptSteps.at,
				stepKind: workAttemptSteps.kind,
				stepText: workAttemptSteps.text,
			})
			.from(workAttemptSteps)
			.where(
				and(
					eq(workAttemptSteps.orgId, params.orgId),
					// bound-params: at most 50 Attempts, the limit of the read above.
					anyIds(
						db,
						workAttemptSteps.attemptId,
						attempts.map((attempt) => attempt.attemptId),
					),
					eq(
						workAttemptSteps.seq,
						sql`(SELECT max(newest.seq) FROM work_attempt_steps newest WHERE newest.attempt_id = ${workAttemptSteps.attemptId})`,
					),
				),
			),
	]);
	const byId = new Map(items.map((item) => [item.id, item]));
	const lastStep = new Map(steps.map((step) => [step.stepAttemptId, step]));
	const runs = attempts.flatMap((attempt) => {
		const item = byId.get(attempt.workItemId);
		if (!item) return [];
		const step = lastStep.get(attempt.attemptId);
		return [
			{
				...attempt,
				title: item.title,
				projectId: item.projectId,
				itemExecutorId: item.itemExecutorId,
				accountableOwnerType: item.accountableOwnerType,
				accountableOwnerId: item.accountableOwnerId,
				sourceSessionKey: item.sourceSessionKey,
				lastStep: step
					? { at: step.stepAt, kind: step.stepKind, text: step.stepText }
					: null,
			},
		];
	});
	return { complete, limit, runs };
}

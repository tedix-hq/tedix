import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { harnessSubjectEvalResults } from "../schema-pg/tables/evaluations";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "../schema-pg/tables/kernel";
import { tediRuntimeEvents } from "../schema-pg/tables/tedis";

import { getColumns } from "drizzle-orm";

import { chunkForBoundParams } from "../utils/batch";

// Keep generated lookup columns out of correction results.
const {
	workItemId: _workItemId,
	targetTediId: _targetTediId,
	...kernelRuntimeRunStoredColumns
} = getColumns(kernelRuntimeRuns);
const EVENT_PAGE_SIZE = 50;

export async function listSettledKernelRunsForEvaluation(
	db: DbClient,
	input: { organizationId: string; cutoff: string; limit: number },
) {
	const table = kernelRuntimeRuns;
	return db
		.select({
			id: table.id,
			organizationId: table.organizationId,
			status: table.status,
			metadata: table.metadata,
			createdAt: table.createdAt,
			delegatedTediId: table.delegatedTediId,
			childRunId: table.childRunId,
		})
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				inArray(table.status, ["completed", "failed", "canceled"]),
				gte(table.createdAt, input.cutoff),
				isNotNull(table.metadata),
			),
		)
		.orderBy(desc(table.createdAt))
		.limit(input.limit);
}

export async function listExistingKernelEvalResultIds(
	db: DbClient,
	input: {
		organizationId: string;
		subjectId: string;
		harnessVersionId: string;
		resultIds: string[];
	},
) {
	const table = harnessSubjectEvalResults;
	if (!input.resultIds.length) return [];
	return db
		.select({ id: sql<string>`${table.id}`.as("id") })
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.subjectKind, "kernel"),
				eq(table.subjectId, input.subjectId),
				eq(table.harnessVersionId, input.harnessVersionId),
				sql`${table.id} = ANY(${sql.param(input.resultIds)}::text[])`,
			),
		);
}

/** A late base grade must not revive a run already corrected on a newer run.
 * One grouped row per requested run keeps the result bounded to the batch. */
export async function listCorrectedKernelRunIds(
	db: DbClient,
	input: { organizationId: string; runIds: string[] },
): Promise<string[]> {
	if (input.runIds.length === 0) return [];
	const table = harnessSubjectEvalResults;
	const ids = [...new Set(input.runIds)];
	const metadata = table.metadata;
	const runId = sql<string>`${metadata} ->> 'runId'`;
	const source = sql`${metadata} ->> 'source'`;
	const rows = await db
		.select({ runId })
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.subjectKind, "kernel"),
				eq(table.subjectId, `kernel:${input.organizationId}`),
				sql`${source} = 'kernel-route-correction'`,
				sql`${runId} = ANY(${sql.param(ids)}::text[])`,
			),
		)
		.groupBy(runId)
		.limit(ids.length);
	return rows.map((row) => row.runId);
}

export async function listKernelEvaluationEvents(
	db: DbClient,
	input: {
		organizationId: string;
		runIds: string[];
		limitPerChunk?: number;
	},
) {
	if (input.runIds.length === 0) return [];
	const table = kernelRuntimeEvents;
	const selectChunk = (chunk: string[]) =>
		db
			.select({
				runId: table.runId,
				kind: table.kind,
				payload: table.payload,
			})
			.from(table)
			.where(
				and(
					eq(table.organizationId, input.organizationId),
					inArray(table.runId, chunk),
				),
			);
	const rows: Awaited<ReturnType<typeof selectChunk>> = [];
	for (const chunk of chunkForBoundParams(
		[...new Set(input.runIds)],
		EVENT_PAGE_SIZE,
	)) {
		rows.push(
			...(input.limitPerChunk
				? await selectChunk(chunk).limit(input.limitPerChunk)
				: await selectChunk(chunk)),
		);
	}
	return rows;
}

/** Corrections are events on a NEW run, so the prior run's age cannot bound this read. */
export async function listKernelRouteCorrectionEvents(
	db: DbClient,
	input: {
		organizationId: string;
		cutoff: string;
		limit: number;
		after?: { createdAt: string; id: string };
	},
) {
	const table = kernelRuntimeEvents;
	const validAction = sql`${table.payload} ->> 'action'`;
	return db
		.select({
			id: table.id,
			runId: table.runId,
			createdAt: table.createdAt,
			payload: table.payload,
		})
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				eq(table.kind, "decision.recorded"),
				gte(table.createdAt, input.cutoff),
				sql`${validAction} = 'kernel.route_corrected'`,
				input.after
					? or(
							gt(table.createdAt, input.after.createdAt),
							and(
								eq(table.createdAt, input.after.createdAt),
								gt(table.id, input.after.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(table.createdAt), asc(table.id))
		.limit(input.limit);
}

/** Resolve even an old corrected run, with the organization fence on every id. */
export async function listKernelRunsForCorrection(
	db: DbClient,
	input: { organizationId: string; runIds: string[] },
) {
	if (input.runIds.length === 0) return [];
	const table = kernelRuntimeRuns;
	return db
		.select(kernelRuntimeRunStoredColumns)
		.from(table)
		.where(
			and(
				eq(table.organizationId, input.organizationId),
				sql`${table.id} = ANY(${sql.param([...new Set(input.runIds)])}::text[])`,
			),
		);
}

/** This rare correction lookup preserves the version and original grade history. */
export async function listKernelEvalResultsForPriorRun(
	db: DbClient,
	input: { organizationId: string; runId: string },
) {
	const table = harnessSubjectEvalResults;
	const runId = sql<string>`${table.metadata} ->> 'runId'`;
	return db
		.select()
		.from(table)
		.where(
			and(
				eq(table.orgId, input.organizationId),
				eq(table.subjectKind, "kernel"),
				inArray(table.subjectId, [
					`kernel:${input.organizationId}`,
					`tedi-selection:${input.organizationId}`,
				]),
				sql`${runId} = ${input.runId}`,
			),
		)
		.orderBy(asc(table.createdAt), asc(table.id))
		.limit(40);
}

/** A correction revision may fall outside the bounded history window above. */
export async function getKernelCorrectionEvalRevision(
	db: DbClient,
	input: { organizationId: string; id: string },
) {
	const table = harnessSubjectEvalResults;
	return (
		await db
			.select()
			.from(table)
			.where(
				and(
					eq(table.orgId, input.organizationId),
					eq(table.subjectKind, "kernel"),
					eq(table.id, input.id),
				),
			)
			.limit(1)
	)[0];
}

export async function listChildTurnEvidenceEvents(
	db: DbClient,
	input: { organizationId: string; runIds: string[] },
) {
	if (input.runIds.length === 0) return [];
	const table = tediRuntimeEvents;
	const selectChunk = (chunk: string[]) =>
		db
			.select({
				runId: table.runId,
				kind: table.kind,
				payload: table.payload,
				createdAt: table.createdAt,
			})
			.from(table)
			.where(
				and(
					eq(table.organizationId, input.organizationId),
					inArray(table.runId, chunk),
					inArray(table.kind, ["tool.started", "message.completed"]),
				),
			);
	const rows: Awaited<ReturnType<typeof selectChunk>> = [];
	for (const chunk of chunkForBoundParams(
		[...new Set(input.runIds)],
		EVENT_PAGE_SIZE,
	)) {
		rows.push(...(await selectChunk(chunk)));
	}
	return rows;
}

import { and, desc, eq, lt, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";

import {
	findAgentApprovalWork as findApprovalWork,
	LIVE_WORK_ATTEMPT_RUNTIME_STATES as LIVE_STATES,
	type LiveWorkAttemptHolder as AttemptHolder,
	listLatestWorkAttemptSummaries as listSummaries,
	listLiveWorkAttemptHolders as listLiveHolders,
} from "./attempt-summaries";

// Keep these entry points available on the existing attempt reader path.
export const LIVE_WORK_ATTEMPT_RUNTIME_STATES = LIVE_STATES;
export type LiveWorkAttemptHolder = AttemptHolder;

export function listLatestWorkAttemptSummaries(
	db: DbQueryClient,
	params: Parameters<typeof listSummaries>[1],
) {
	return listSummaries(db, params);
}

export function listLiveWorkAttemptHolders(
	db: DbQueryClient,
	params: Parameters<typeof listLiveHolders>[1],
) {
	return listLiveHolders(db, params);
}

export function findAgentApprovalWork(
	db: DbQueryClient,
	params: Parameters<typeof findApprovalWork>[1],
) {
	return findApprovalWork(db, params);
}

export async function getWorkItemIdForAttempt(
	db: DbQueryClient,
	params: { orgId: string; attemptId: string },
): Promise<string | undefined> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select({ workItemId: workAttempts.workItemId })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.id, params.attemptId),
			),
		)
		.limit(1);
	return attempt?.workItemId;
}

/** Historical read; deliberately does not grant a live Attempt's write authority. */
export async function getRecordedWorkItemAttempt(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; attemptId: string },
): Promise<WorkAttempt | null> {
	const workAttempts = coreTable(db, d1WorkAttempts);
	const [attempt] = await db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.id, params.attemptId),
			),
		)
		.limit(1);
	return attempt ?? null;
}

function workItemAttemptPageQuery(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		cursor?: { startedAt: string; id: string };
		limit?: number;
	},
) {
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 50)), 100);
	const workAttempts = coreTable(db, d1WorkAttempts);
	return db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				params.cursor
					? or(
							lt(workAttempts.startedAt, params.cursor.startedAt),
							and(
								eq(workAttempts.startedAt, params.cursor.startedAt),
								lt(workAttempts.id, params.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
		.limit(limit + 1);
}

function attemptPage(rows: WorkAttempt[], limit: number) {
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		nextCursor:
			rows.length > limit && last
				? { startedAt: last.startedAt, id: last.id }
				: null,
	};
}

export async function listWorkItemAttempts(
	db: DbQueryClient,
	params: Parameters<typeof workItemAttemptPageQuery>[1],
) {
	const limit = Math.min(Math.max(1, Math.trunc(params.limit ?? 50)), 100);
	return attemptPage(
		await workItemAttemptPageQuery(db, { ...params, limit }),
		limit,
	);
}

export async function listWorkItemAttemptPages(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
	limit: number,
) {
	const [first, ...rest] = [...new Set(workItemIds)];
	if (!first) return [];
	const query = (workItemId: string) =>
		workItemAttemptPageQuery(db, { orgId, workItemId, limit });
	const pages = await db.batch([query(first), ...rest.map(query)]);
	return [first, ...rest].map((workItemId, i) => ({
		workItemId,
		...attemptPage(pages[i]!, limit),
	}));
}

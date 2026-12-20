import { and, count, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	tediEmailMessages as d1TediEmailMessages,
	tediEmailThreads as d1TediEmailThreads,
} from "../../schema/tedi-email";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../../schema/workspace-feed";
import {
	parsedDecisionSources,
	prefetchChangedWorkComments,
} from "./decision-source-prefetch-helpers";
import {
	laneBlockerAsk,
	type DecisionSourceRequest,
} from "./decision-source-request";

/**
 * Cited Work and their comment counts, read once for a page of cards. A card
 * whose cited Work and comment count still match needs no further read; the
 * inbox otherwise ran two or three reads per cited Work for every card
 * (72 D1 queries for one inbox page on 21 Nov 2026).
 */
export type DecisionSourcePrefetch = {
	works: Map<
		string,
		{ disposition: string; version: number; executorId: string | null }
	>;
	commentCounts: Map<string, number>;
	outputs: Map<
		string,
		Pick<typeof d1WorkspaceOutputIndex.$inferSelect, "status" | "revisionId">
	>;
	emailThreads: Map<
		string,
		Pick<
			typeof d1TediEmailThreads.$inferSelect,
			"tediId" | "updatedAt" | "lastMessageAt"
		> & { messageCount: number }
	>;
	workReviews: Map<
		DecisionSourceRequest,
		Map<string, boolean | { through: string; note: string }>
	>;
};

export async function prefetchDecisionSources(
	db: DbQueryClient,
	orgId: string,
	requests: DecisionSourceRequest[],
): Promise<DecisionSourcePrefetch> {
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workItems = coreTable(db, d1WorkItems);
	const requestSources = requests.map(parsedDecisionSources);
	const workIdSet = new Set<string>();
	const outputIdSet = new Set<string>();
	const threadIdSet = new Set<string>();
	for (let i = 0; i < requests.length; i++) {
		const lane = laneBlockerAsk(requests[i]!);
		if (lane) workIdSet.add(lane.workItemId);
		for (const source of requestSources[i]!) {
			if (source.kind === "work") workIdSet.add(source.id);
			else if (source.kind === "output") outputIdSet.add(source.id);
			else if (source.kind === "email_thread") threadIdSet.add(source.id);
		}
	}
	const ids = [...workIdSet];
	const outputIds = [...outputIdSet];
	const threadIds = [...threadIdSet];
	const prefetch: DecisionSourcePrefetch = {
		works: new Map(),
		commentCounts: new Map(),
		workReviews: new Map(),
		outputs: new Map(),
		emailThreads: new Map(),
	};

	const statements: BatchItem<"sqlite">[] = [];
	const push = (stmt: BatchItem<"sqlite">) => {
		const index = statements.length;
		statements.push(stmt);
		return index;
	};

	const worksIdx = ids.length
		? push(
				db
					.select({
						id: workItems.id,
						disposition: workItems.disposition,
						version: workItems.version,
						executorId: workItems.executorId,
					})
					.from(workItems)
					.where(
						and(eq(workItems.orgId, orgId), anyIds(db, workItems.id, ids)),
					),
			)
		: -1;
	const commentsIdx = ids.length
		? push(
				db
					.select({
						workItemId: workItemComments.workItemId,
						comments: count(),
					})
					.from(workItemComments)
					.where(
						and(
							eq(workItemComments.orgId, orgId),
							anyIds(db, workItemComments.workItemId, ids),
						),
					)
					.groupBy(workItemComments.workItemId),
			)
		: -1;
	const outputsIdx = outputIds.length
		? push(
				(() => {
					const outputs = coreTable(db, d1WorkspaceOutputIndex);
					return db
						.select({
							id: outputs.outputId,
							status: outputs.status,
							revisionId: outputs.revisionId,
						})
						.from(outputs)
						.where(
							and(
								eq(outputs.organizationId, orgId),
								eq(outputs.isCurrent, 1),
								anyIds(db, outputs.outputId, outputIds),
							),
						);
				})(),
			)
		: -1;
	const threadsIdx = threadIds.length
		? push(
				(() => {
					const threads = coreTable(db, d1TediEmailThreads);
					const messages = coreTable(db, d1TediEmailMessages);
					return db
						.select({
							id: threads.id,
							tediId: threads.tediId,
							updatedAt: threads.updatedAt,
							lastMessageAt: threads.lastMessageAt,
							messageCount: count(messages.id),
						})
						.from(threads)
						.leftJoin(
							messages,
							and(
								eq(messages.organizationId, threads.organizationId),
								eq(messages.tediId, threads.tediId),
								eq(messages.threadId, threads.id),
							),
						)
						.where(
							and(
								eq(threads.organizationId, orgId),
								anyIds(db, threads.id, threadIds),
							),
						)
						.groupBy(
							threads.id,
							threads.tediId,
							threads.updatedAt,
							threads.lastMessageAt,
						);
				})(),
			)
		: -1;

	if (!statements.length) return prefetch;

	const results =
		statements.length === 1
			? [await statements[0]]
			: await db.batch(
					statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
				);

	if (worksIdx >= 0) {
		const works = results[worksIdx] as Array<{
			id: string;
			disposition: string;
			version: number;
			executorId: string | null;
		}>;
		const comments = results[commentsIdx] as Array<{
			workItemId: string;
			comments: number;
		}>;
		for (const work of works) prefetch.works.set(work.id, work);
		const commentByWork = new Map(
			comments.map((row) => [row.workItemId, Number(row.comments)]),
		);
		for (const id of ids)
			prefetch.commentCounts.set(id, commentByWork.get(id) ?? 0);
	}
	if (outputsIdx >= 0) {
		const rows = results[outputsIdx] as Array<
			Pick<
				typeof d1WorkspaceOutputIndex.$inferSelect,
				"status" | "revisionId"
			> & { id: string }
		>;
		for (const row of rows) prefetch.outputs.set(row.id, row);
	}
	if (threadsIdx >= 0) {
		const rows = results[threadsIdx] as Array<{
			id: string;
			tediId: string;
			updatedAt: string | null;
			lastMessageAt: string;
			messageCount: number;
		}>;
		for (const row of rows)
			prefetch.emailThreads.set(row.id, {
				...row,
				messageCount: Number(row.messageCount),
			});
	}
	if (ids.length) {
		await prefetchChangedWorkComments(
			db,
			orgId,
			requests,
			requestSources,
			prefetch,
		);
	}
	return prefetch;
}

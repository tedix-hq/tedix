import {
	DecisionEnvelopeSchema,
	DecisionSourcesSchema,
	type DecisionSource,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { and, count, desc, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonParameter,
	jsonRead,
} from "../../core-store/dialect";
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
import { decisionRelevantWorkCommentFields } from "./decision-continuation";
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

function parsedDecisionSources(
	request: DecisionSourceRequest,
): DecisionSource[] {
	const envelope = DecisionEnvelopeSchema.safeParse(
		request.metadata.decisionDeck,
	);
	const out: DecisionSource[] = [];
	for (const raw of [
		request.metadata.decisionSources,
		envelope.success ? envelope.data.sources : undefined,
	]) {
		if (raw === undefined) continue;
		const sources = DecisionSourcesSchema.safeParse(raw);
		if (sources.success) out.push(...sources.data);
	}
	return out;
}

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

async function prefetchChangedWorkComments(
	db: DbQueryClient,
	orgId: string,
	requests: DecisionSourceRequest[],
	requestSources: readonly DecisionSource[][],
	prefetch: DecisionSourcePrefetch,
) {
	const workItemComments = coreTable(db, d1WorkItemComments);
	const pins = requests.flatMap((request, requestIndex) => {
		const sources = requestSources[requestIndex]!;
		return sources.flatMap((source) =>
			source.kind === "work" &&
			prefetch.works.get(source.id)?.version === source.version &&
			(prefetch.commentCounts.get(source.id) ?? 0) > source.commentCount
				? [
						{
							requestIndex,
							workId: source.id,
							commentCount: source.commentCount,
							createdAt: request.createdAt || null,
							creatorType: request.creatorType ?? null,
							creatorId: request.creatorId || null,
						},
					]
				: [],
		);
	});
	if (!pins.length) return;
	const input = db.$with("changed_work_pins").as(
		db
			.selectDistinct({
				requestIndex:
					sql<number>`${jsonRead(db, sql`value`, ["requestIndex"], "number")}`.as(
						"request_index",
					),
				workId: sql<string>`${jsonRead(db, sql`value`, ["workId"])}`.as(
					"work_id",
				),
				commentCount:
					sql<number>`${jsonRead(db, sql`value`, ["commentCount"], "number")}`.as(
						"comment_count",
					),
				createdAt: sql<
					string | null
				>`${jsonRead(db, sql`value`, ["createdAt"])}`.as("created_at"),
				creatorType: sql<
					string | null
				>`${jsonRead(db, sql`value`, ["creatorType"])}`.as("creator_type"),
				creatorId: sql<
					string | null
				>`${jsonRead(db, sql`value`, ["creatorId"])}`.as("creator_id"),
			})
			.from(
				coreStore(db) === "postgres"
					? sql`jsonb_array_elements(${jsonParameter(db, pins)}) AS pins(value)`
					: sql`json_each(${JSON.stringify(pins)})`,
			),
	);
	const relevant = decisionRelevantWorkCommentFields(db, {
		createdAt: sql`${input.createdAt}`,
		creatorType: sql`${input.creatorType}`,
		creatorId: sql`${input.creatorId}`,
	});
	const counts = db.$with("changed_work_counts").as(
		db
			.select({
				requestIndex: input.requestIndex,
				workId: input.workId,
				commentCount: input.commentCount,
				baselineCount:
					sql<number>`coalesce(sum(CASE WHEN ${workItemComments.createdAt} <= ${input.createdAt} THEN 1 ELSE 0 END), 0)`.as(
						"baseline_count",
					),
				relevantCount:
					sql<number>`coalesce(sum(CASE WHEN ${relevant} THEN 1 ELSE 0 END), 0)`.as(
						"relevant_count",
					),
			})
			.from(input)
			.crossJoin(workItemComments)
			.where(
				and(
					eq(workItemComments.orgId, orgId),
					eq(workItemComments.workItemId, input.workId),
				),
			)
			.groupBy(input.requestIndex, input.workId, input.commentCount),
	);
	const latestComment = db
		.select({
			latest:
				sql<string>`${coreStore(db) === "postgres" ? sql`jsonb_build_object('through', ${workItemComments.createdAt}, 'note', substr(${workItemComments.body}, 1, 600))::text` : sql`json_object('through', ${workItemComments.createdAt}, 'note', substr(${workItemComments.body}, 1, 600))`}`.as(
					"latest",
				),
		})
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, orgId),
				eq(workItemComments.workItemId, input.workId),
				sql`(${counts.baselineCount} <> ${input.commentCount} OR ${relevant})`,
			),
		)
		.orderBy(desc(workItemComments.createdAt), desc(workItemComments.id))
		.limit(1);
	// One JSON parameter holds the whole bounded inbox page, not one query per pin.
	const rows = await db
		.with(input, counts)
		.select({
			requestIndex: input.requestIndex,
			workId: input.workId,
			commentCount: input.commentCount,
			latest: sql<
				string | null
			>`CASE WHEN ${counts.baselineCount} = ${input.commentCount} AND ${counts.relevantCount} = ${input.commentCount} THEN NULL ELSE (${latestComment}) END`.as(
				"latest",
			),
		})
		.from(input)
		.innerJoin(
			counts,
			and(
				eq(counts.requestIndex, input.requestIndex),
				eq(counts.workId, input.workId),
				eq(counts.commentCount, input.commentCount),
			),
		);
	for (const row of rows) {
		const request = requests[row.requestIndex]!;
		const reviews = prefetch.workReviews.get(request) ?? new Map();
		const latest = row.latest
			? (JSON.parse(row.latest) as { through: string; note: string })
			: null;
		reviews.set(
			`${row.workId}:${row.commentCount}`,
			latest ? { ...latest, note: latest.note.slice(0, 600) } : true,
		);
		prefetch.workReviews.set(request, reviews);
	}
}

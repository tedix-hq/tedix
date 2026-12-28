import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { workItemComments } from "../../schema-pg/tables/work";
import {
	DecisionEnvelopeSchema,
	DecisionSourcesSchema,
	type DecisionSource,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { decisionRelevantWorkCommentFields } from "./decision-continuation";
import type { DecisionSourcePrefetch } from "./decision-source-prefetch";
import type { DecisionSourceRequest } from "./decision-source-request";

export function parsedDecisionSources(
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

export async function prefetchChangedWorkComments(
	db: DbQueryClient,
	orgId: string,
	requests: DecisionSourceRequest[],
	requestSources: readonly DecisionSource[][],
	prefetch: DecisionSourcePrefetch,
) {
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
							resolvedAt: request.resolvedAt || null,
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
					sql<number>`${jsonRead(sql`value`, ["requestIndex"], "number")}`.as(
						"request_index",
					),
				workId: sql<string>`${jsonRead(sql`value`, ["workId"])}`.as("work_id"),
				commentCount:
					sql<number>`${jsonRead(sql`value`, ["commentCount"], "number")}`.as(
						"comment_count",
					),
				createdAt: sql<
					string | null
				>`${jsonRead(sql`value`, ["createdAt"])}`.as("created_at"),
				creatorType: sql<
					string | null
				>`${jsonRead(sql`value`, ["creatorType"])}`.as("creator_type"),
				creatorId: sql<
					string | null
				>`${jsonRead(sql`value`, ["creatorId"])}`.as("creator_id"),
				resolvedAt: sql<
					string | null
				>`${jsonRead(sql`value`, ["resolvedAt"])}`.as("resolved_at"),
			})
			.from(sql`jsonb_array_elements(${jsonParameter(pins)}) AS pins(value)`),
	);
	const relevant = decisionRelevantWorkCommentFields(db, {
		createdAt: sql`${input.createdAt}`,
		creatorType: sql`${input.creatorType}`,
		creatorId: sql`${input.creatorId}`,
		resolvedAt: sql`${input.resolvedAt}`,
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
				sql<string>`${sql`jsonb_build_object('through', ${workItemComments.createdAt}, 'note', substr(${workItemComments.body}, 1, 600))::text`}`.as(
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

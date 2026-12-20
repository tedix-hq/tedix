import {
	and,
	eq,
	gte,
	inArray,
	lte,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { observerFlag } from "../repository-observer";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	unixTime,
} from "../../core-store/dialect";
import { workAttemptUsageFacts } from "../../schema-pg/core";
import { workInteractions as d1Interactions } from "../../schema/work-interactions";
import { workAttempts as d1Attempts } from "../../schema/work-attempts";
import { workItems as d1Work } from "../../schema/work-items";
import type { ScorecardScope } from "./agent-scorecard-query-support";
import { personalWorkFeedPredicate } from "./personal-feed";

const parseJsonValue = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
};

function historyWindow(
	db: DbQueryClient,
	input: ScorecardScope,
	at: SQLWrapper,
) {
	return and(
		gte(at, input.since.slice(0, 10)),
		gte(unixTime(db, at), Math.floor(Date.parse(input.since) / 1000)),
		lte(unixTime(db, at), Math.floor(Date.parse(input.now) / 1000)),
	);
}

/**
 * The Attempt cohort read of the scorecard history, before sessions are paired.
 *
 * Postgres reads the runner metrics and settlement from the Attempt's narrow
 * work_attempt_usage_facts row, not its ~13 KB out-of-line metadata; a
 * missing row falls back to the metadata through the same function. Work size
 * and tags are read only for Attempts started from `taskFeaturesSince`: only
 * the weekly scorecard groups by them.
 */
export function buildScorecardHistoryAttemptsQuery(
	db: DbQueryClient,
	input: ScorecardScope & { taskFeaturesSince?: string },
) {
	const attempts = coreTable(db, d1Attempts);
	const work = coreTable(db, d1Work);
	const postgres = coreStore(db) === "postgres";
	const jsonObject = postgres ? sql`jsonb_build_object` : sql`json_object`;
	const source = postgres
		? sql`coalesce(${workAttemptUsageFacts.facts}, work_attempt_usage_facts(${attempts.metadata}))`
		: sql`${attempts.metadata}`;
	// Each path read here must be copied by work_attempt_usage_facts().
	const metric = (key: string) =>
		jsonRead(db, source, ["runnerMetrics", key], "json");
	const metadata = sql`${jsonObject}(
		'runnerMetrics', ${jsonObject}(
			'modelId', ${metric("modelId")},
			'estimatedCostUsd', ${metric("estimatedCostUsd")},
			'tokensIn', ${metric("tokensIn")},
			'tokensOut', ${metric("tokensOut")}),
		'settlement', ${jsonRead(db, source, ["settlement"], "json")})`;
	const taskFeature = (value: SQL) =>
		input.taskFeaturesSince
			? sql`CASE WHEN ${attempts.startedAt} >= ${input.taskFeaturesSince} THEN ${value} END`
			: value;
	const query = db
		.select({
			id: attempts.id,
			workItemId: attempts.workItemId,
			attemptNumber: attempts.attemptNumber,
			executorType: attempts.executorType,
			executorId: attempts.executorId,
			externalSessionKey: attempts.externalSessionKey,
			startedAt: attempts.startedAt,
			finishedAt: attempts.finishedAt,
			outcome: attempts.outcome,
			metadata: metadata.mapWith(attempts.metadata).as("scorecard_metadata"),
			workKind: work.workKind,
			riskLevel: work.riskLevel,
			size: taskFeature(jsonRead(db, work.metadata, ["size"])).as(
				"scorecard_size",
			),
			tags: taskFeature(jsonRead(db, work.metadata, ["tags"], "json"))
				.mapWith(parseJsonValue)
				.as("scorecard_tags"),
		})
		.from(attempts)
		.$dynamic();
	if (postgres)
		query.leftJoin(
			sql`${workAttemptUsageFacts}`,
			sql`${workAttemptUsageFacts.attemptId} = ${attempts.id}`,
		);
	return query
		.innerJoin(
			work,
			and(eq(work.orgId, attempts.orgId), eq(work.id, attempts.workItemId)),
		)
		.where(
			and(
				eq(attempts.orgId, input.orgId),
				historyWindow(db, input, attempts.startedAt),
				input.projectId ? eq(work.projectId, input.projectId) : undefined,
				input.projectIds
					? anyIds(db, work.projectId, input.projectIds)
					: undefined,
				input.viewerUserId
					? personalWorkFeedPredicate(db, input.viewerUserId)
					: undefined,
			),
		);
}

/** Asks on one chunk of the cohort's Work, through the (org, Work, created) index. */
export function buildScorecardAsksQuery(
	db: DbQueryClient,
	input: ScorecardScope,
	workItemIds: string[],
) {
	const interactions = coreTable(db, d1Interactions);
	return db
		.select({
			id: interactions.id,
			workItemId: interactions.workItemId,
			createdAt: interactions.createdAt,
		})
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, input.orgId),
				anyIds(db, interactions.workItemId, workItemIds),
				historyWindow(db, input, interactions.createdAt),
			),
		);
}

/** Repository observations may belong to a different project than the commit's Work. */
export function buildScorecardObservationsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
) {
	const work = coreTable(db, d1Work);
	const eventKind = jsonRead(db, work.metadata, ["event", "kind"]);
	return db
		.select({
			createdAt: work.createdAt,
			kind: eventKind,
			repository: jsonRead(db, work.metadata, ["event", "repository"]),
			branch: jsonRead(db, work.metadata, ["event", "branch"]),
			sha: jsonRead(db, work.metadata, ["event", "sha"]),
			workItemId: jsonRead(db, work.metadata, ["event", "workItemId"]),
			occurredAt: jsonRead(db, work.metadata, ["event", "occurredAt"]),
			commits: jsonRead(
				db,
				work.metadata,
				["event", "commits"],
				"json",
			).mapWith(parseJsonValue),
		})
		.from(work)
		.where(
			and(
				eq(work.orgId, input.orgId),
				sql`${observerFlag(db, work)} = 1`,
				historyWindow(db, input, work.createdAt),
				inArray(eventKind, ["push", "ci_red", "ci_green"]),
			),
		);
}

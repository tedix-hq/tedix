import { and, eq, gte, inArray, lte, sql, type SQLWrapper } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	unixTime,
} from "../../core-store/dialect";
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

/** The Attempt cohort read of the scorecard history, before sessions are paired. */
export function buildScorecardHistoryAttemptsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
) {
	const attempts = coreTable(db, d1Attempts);
	const work = coreTable(db, d1Work);
	const jsonObject =
		coreStore(db) === "postgres" ? sql`jsonb_build_object` : sql`json_object`;
	const metrics = jsonRead(db, attempts.metadata, ["runnerMetrics"], "json");
	const settlement = jsonRead(db, attempts.metadata, ["settlement"], "json");
	return db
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
			metadata:
				sql`${jsonObject}('runnerMetrics', ${metrics}, 'settlement', ${settlement})`
					.mapWith(attempts.metadata)
					.as("scorecard_metadata"),
			workKind: work.workKind,
			riskLevel: work.riskLevel,
			size: jsonRead(db, work.metadata, ["size"]),
			tags: jsonRead(db, work.metadata, ["tags"], "json").mapWith(
				parseJsonValue,
			),
		})
		.from(attempts)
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
				eq(work.repositoryObserver, 1),
				historyWindow(db, input, work.createdAt),
				inArray(eventKind, ["push", "ci_red", "ci_green"]),
			),
		);
}

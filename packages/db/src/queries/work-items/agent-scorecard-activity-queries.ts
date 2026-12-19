import {
	and,
	eq,
	exists,
	gte,
	lte,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead, unixTime } from "../../core-store/dialect";
import { kernelRuntimeRuns as d1Home } from "../../schema/kernel-runtime-runs";
import { skillRuns as d1Skills } from "../../schema/cognitive";
import { machineToolCalls as d1Machines } from "../../schema/machines";
import { tedis as d1Tedis } from "../../schema/tedis";
import { tediCallCosts as d1Costs } from "../../schema/tedi-usage";
import { billingUsageCharges as d1Charges } from "../../schema/billing-usage";
import { workAttempts as d1Attempts } from "../../schema/work-attempts";
import { workItems as d1Work } from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";
import {
	nullableNumber,
	type ScorecardScope,
} from "./agent-scorecard-query-support";

/** Work the scorecard may count: the organization, narrowed by project or viewer. */
function scorecardVisibleWork(
	db: DbQueryClient,
	input: Omit<ScorecardScope, "since" | "now">,
	workId: SQLWrapper,
) {
	const work = coreTable(db, d1Work);
	return exists(
		db
			.select({ id: work.id })
			.from(work)
			.where(
				and(
					eq(work.orgId, input.orgId),
					eq(work.id, workId),
					input.projectId ? eq(work.projectId, input.projectId) : undefined,
					input.projectIds
						? anyIds(db, work.projectId, input.projectIds)
						: undefined,
					input.viewerUserId
						? personalWorkFeedPredicate(db, input.viewerUserId)
						: undefined,
				),
			),
	);
}

/** The 24 h Attempt read whose sessions supply the scorecard's local metrics. */
export function buildScorecardActivityAttemptsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
) {
	const attempts = coreTable(db, d1Attempts);
	return db
		.select({
			attemptId: attempts.id,
			workItemId: attempts.workItemId,
			externalSessionKey: attempts.externalSessionKey,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, input.orgId),
				activityWindow(db, input, attempts.startedAt),
				scorecardVisibleWork(db, input, attempts.workItemId),
			),
		);
}

/** The 24 h window; the raw date range stays available to indexes for mixed ISO/SQLite timestamps. */
function activityWindow(
	db: DbQueryClient,
	input: ScorecardScope,
	at: SQLWrapper,
) {
	return and(
		gte(at, input.since.slice(0, 10)),
		gte(unixTime(db, at), Math.ceil(Date.parse(input.since) / 1000)),
		lte(unixTime(db, at), Math.floor(Date.parse(input.now) / 1000)),
	);
}

/** Work-less rows count organization-wide unless a project narrows the read. */
function activityScope(
	db: DbQueryClient,
	input: ScorecardScope,
	workId: SQLWrapper,
) {
	return input.projectId || input.projectIds
		? scorecardVisibleWork(db, input, workId)
		: or(sql`${workId} IS NULL`, scorecardVisibleWork(db, input, workId));
}

/** The 24 h Home runs of the scorecard. */
export function buildScorecardHomeRunsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
) {
	const home = coreTable(db, d1Home);
	const window = (at: SQLWrapper) => activityWindow(db, input, at);
	const scope = (workId: SQLWrapper) => activityScope(db, input, workId);
	return db
		.select({
			id: home.id,
			tediId: sql<
				string | null
			>`coalesce(${home.delegatedTediId}, ${home.targetTediId})`.as(
				"scorecard_tedi_id",
			),
			childRunId: home.childRunId,
			status: home.status,
			startedAt: home.startedAt,
			createdAt: home.createdAt,
			finishedAt: home.completedAt,
		})
		.from(home)
		.where(
			and(
				eq(home.organizationId, input.orgId),
				// A run is updated no earlier than it was created: this bound
				// reaches the (organization, updated) index.
				gte(home.updatedAt, input.since.slice(0, 10)),
				window(home.createdAt),
				scope(home.workItemId),
			),
		);
}

/** The 24 h skill runs of the scorecard's tedis, through the (tedi, started) index. */
export function buildScorecardCodeRunsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
	agentIds: string[],
) {
	const skills = coreTable(db, d1Skills);
	const window = (at: SQLWrapper) => activityWindow(db, input, at);
	const scope = (workId: SQLWrapper) => activityScope(db, input, workId);
	return db
		.select({
			id: skills.id,
			tediId: skills.tediId,
			status: skills.status,
			startedAt: skills.startedAt,
			finishedAt: skills.completedAt,
		})
		.from(skills)
		.where(
			and(
				eq(skills.organizationId, input.orgId),
				anyIds(db, skills.tediId, agentIds),
				window(skills.startedAt),
				scope(skills.workItemId),
			),
		);
}

/**
 * Gateway calls and ledger charges a scorecard row can count: those of a
 * listed tedi or of a run one of them owns. Runner lanes make most of an
 * organization's calls and no tedi row counts them; the service still
 * attributes and deduplicates what is read.
 */
function attributableUsage(
	db: DbQueryClient,
	agentIds: string[],
	runIds: string[],
	tediId: SQLWrapper,
	runId: SQLWrapper,
) {
	return or(
		anyIds(db, tediId, agentIds),
		runIds.length ? anyIds(db, runId, runIds) : undefined,
	);
}

export function buildScorecardAgentsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
) {
	const tedis = coreTable(db, d1Tedis);
	return db
		.select({
			id: tedis.id,
			name: tedis.displayName,
			fallbackName: tedis.name,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, input.orgId),
				input.viewerUserId
					? or(
							eq(tedis.scope, "organization"),
							eq(tedis.ownerUserId, input.viewerUserId),
						)
					: undefined,
			),
		);
}

export function buildScorecardMachineCallsQuery(
	db: DbQueryClient,
	input: ScorecardScope,
	agentIds: string[],
) {
	const machines = coreTable(db, d1Machines);
	return db
		.select({
			id: machines.id,
			tediId: machines.requestedById,
			status: machines.status,
			startedAt: machines.createdAt,
			finishedAt: machines.finishedAt,
		})
		.from(machines)
		.where(
			and(
				eq(machines.orgId, input.orgId),
				eq(machines.requestedByType, "tedi"),
				anyIds(db, machines.requestedById, agentIds),
				activityWindow(db, input, machines.createdAt),
			),
		);
}

export async function readScorecardUsage(
	db: DbQueryClient,
	input: ScorecardScope,
	agentIds: string[],
	runIds: string[],
) {
	const costs = coreTable(db, d1Costs);
	const charges = coreTable(db, d1Charges);
	const scope = (workId: SQLWrapper) => activityScope(db, input, workId);
	const window = (at: SQLWrapper) => activityWindow(db, input, at);
	const ledgerRunId = jsonRead(db, charges.metadata, ["runId"]);
	const usage = await db
		.select({
			id: costs.gatewayLogId,
			runId: costs.runId,
			tediId: costs.tediId,
			model: costs.model,
			workItemId: costs.workItemId,
			tokens: costs.totalTokens,
			costUsd: costs.estimatedCostUsd,
			quality: costs.dataQuality,
			basis: costs.costBasis,
		})
		.from(costs)
		.where(
			and(
				eq(costs.orgId, input.orgId),
				window(costs.snapshotAt),
				scope(costs.workItemId),
				attributableUsage(db, agentIds, runIds, costs.tediId, costs.runId),
			),
		);
	// A charge counts through its Gateway call too. Ids, not a correlated
	// subquery: Postgres hashes an OR'ed EXISTS over the whole cost table.
	const usageIds = usage.map((call) => call.id);
	// A ledger charge supersedes the matching Gateway row; never add both.
	const ledger = await db
		.select({
			id: charges.gatewayLogId,
			runId: sql<string | null>`${ledgerRunId}`.as("scorecard_run_id"),
			tediId: charges.tediId,
			model: charges.model,
			tokens: sql<
				number | null
			>`${charges.inputTokens} + ${charges.outputTokens}`
				.mapWith(nullableNumber)
				.as("scorecard_tokens"),
			costUsd: sql<number | null>`${charges.providerCostMicros} / 1000000.0`
				.mapWith(nullableNumber)
				.as("scorecard_cost_usd"),
			quality: charges.providerCostQuality,
		})
		.from(charges)
		.where(
			and(
				eq(charges.organizationId, input.orgId),
				window(charges.occurredAt),
				scope(jsonRead(db, charges.metadata, ["workItemId"])),
				or(
					attributableUsage(db, agentIds, runIds, charges.tediId, ledgerRunId),
					usageIds.length
						? anyIds(db, charges.gatewayLogId, usageIds)
						: undefined,
				),
			),
		);
	return [usage, ledger] as const;
}

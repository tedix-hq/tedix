import {
	and,
	eq,
	exists,
	gte,
	inArray,
	lte,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	unixTime,
} from "../../core-store/dialect";
import { kernelRuntimeRuns as d1Home } from "../../schema/kernel-runtime-runs";
import { skillRuns as d1Skills } from "../../schema/cognitive";
import { machineToolCalls as d1Machines } from "../../schema/machines";
import { tedis as d1Tedis } from "../../schema/tedis";
import { tediCallCosts as d1Costs } from "../../schema/tedi-usage";
import { billingUsageCharges as d1Charges } from "../../schema/billing-usage";
import { workAgentSessions as d1Sessions } from "../../schema/work-agent-sessions";
import { workInteractions as d1Interactions } from "../../schema/work-interactions";
import { workAttempts as d1Attempts } from "../../schema/work-attempts";
import { workItems as d1Work } from "../../schema/work-items";
import { personalWorkFeedPredicate } from "./personal-feed";

const nullableNumber = (value: unknown): number | null => {
	if (value === null || value === undefined || value === "") return null;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) ? parsed : null;
};

const parseJsonValue = (value: unknown): unknown => {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
};

/** Whole epoch seconds, read as SQLite `unixepoch` and Postgres `timestamptz` do. */
const epochSeconds = (value: unknown): number | null => {
	if (typeof value !== "string" || !value) return null;
	const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
		value,
	);
	const ms = Date.parse(zoneless ? `${value.replace(" ", "T")}Z` : value);
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

const SESSION_KEY_CHUNK = 500;
/** Chunk reads in flight at once: the request-scoped Postgres pool's size. */
const CHUNK_READS = 3;

/** Run reads with at most `limit` in flight; a queued read waits for a connection. */
async function runLimited(reads: (() => Promise<void>)[], limit: number) {
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, reads.length) }, async () => {
			while (next < reads.length) await reads[next++]!();
		}),
	);
}

/** Per-phase timing of a scorecard read, reported as each phase settles. */
export type ScorecardPhase = (phase: string, ms: number, rows: number) => void;

async function timed<T>(
	onPhase: ScorecardPhase | undefined,
	phase: string,
	read: () => Promise<T>,
	rows: (value: T) => number,
): Promise<T> {
	const startedAt = Date.now();
	const value = await read();
	onPhase?.(phase, Date.now() - startedAt, rows(value));
	return value;
}

/** The session read the scorecard pairs with one chunk of Attempts. */
export function buildScorecardSessionsQuery(
	db: DbQueryClient,
	orgId: string,
	harness: string,
	sessionKeys: string[],
	workItemIds: string[],
) {
	const sessions = coreTable(db, d1Sessions);
	return db
		.select({
			sessionId: sessions.id,
			workItemId: sessions.workItemId,
			harness: sessions.harness,
			sessionKey: sessions.sessionKey,
			telemetryStartedAt: jsonRead(db, sessions.telemetry, ["startedAt"]),
			model: jsonRead(db, sessions.telemetry, ["model"]),
			inputTokens: jsonRead(
				db,
				sessions.telemetry,
				["usage", "input"],
				"number",
			).mapWith(nullableNumber),
			outputTokens: jsonRead(
				db,
				sessions.telemetry,
				["usage", "output"],
				"number",
			).mapWith(nullableNumber),
			costUsd: jsonRead(
				db,
				sessions.telemetry,
				["estimatedCostUsd"],
				"number",
			).mapWith(nullableNumber),
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.organizationId, orgId),
				sql`${sessions.harness} = ${harness}`,
				anyIds(db, sessions.sessionKey, sessionKeys),
				anyIds(db, sessions.workItemId, workItemIds),
			),
		);
}

/**
 * Look up only candidate sessions using the (organization, harness, session
 * key) index. Work ID alone would scan the organization's sessions per chunk.
 * Returns one read per chunk; `byWork` holds their sessions once they ran.
 */
function sessionReadsForWork(
	db: DbQueryClient,
	orgId: string,
	attempts: { workItemId: string; externalSessionKey: string | null }[],
) {
	const keysByHarness = new Map<string, Map<string, Set<string>>>();
	for (const { workItemId, externalSessionKey } of attempts) {
		if (!externalSessionKey) continue;
		const separator = externalSessionKey.indexOf(":");
		if (separator < 1) continue;
		const prefix = externalSessionKey.slice(0, separator);
		const harness = prefix === "claude" ? "claude-code" : prefix;
		const key = externalSessionKey.slice(separator + 1);
		const keys = keysByHarness.get(harness) ?? new Map<string, Set<string>>();
		const ids = keys.get(key) ?? new Set<string>();
		ids.add(workItemId);
		keys.set(key, ids);
		keysByHarness.set(harness, keys);
	}
	const byWork = new Map<
		string,
		Awaited<ReturnType<typeof buildScorecardSessionsQuery>>
	>();
	const reads: (() => Promise<void>)[] = [];
	for (const [harness, keys] of keysByHarness) {
		const entries = [...keys];
		for (let at = 0; at < entries.length; at += SESSION_KEY_CHUNK) {
			const chunk = entries.slice(at, at + SESSION_KEY_CHUNK);
			reads.push(async () => {
				const sessions = await buildScorecardSessionsQuery(
					db,
					orgId,
					harness,
					chunk.map(([key]) => key),
					[...new Set(chunk.flatMap(([, ids]) => [...ids]))],
				);
				for (const session of sessions) {
					if (!session.workItemId) continue;
					const list = byWork.get(session.workItemId) ?? [];
					list.push(session);
					byWork.set(session.workItemId, list);
				}
			});
		}
	}
	return { reads, byWork };
}

type WorkSessions = ReturnType<typeof sessionReadsForWork>["byWork"];

/** An Attempt records `<harness>:<host session key>`. */
function sessionsForAttempt(
	byWork: WorkSessions,
	attempt: { workItemId: string; externalSessionKey: string | null },
	window?: { startedAt: string; finishedAt: string },
) {
	const key = attempt.externalSessionKey;
	if (!key) return [];
	const from = window ? epochSeconds(window.startedAt) : null;
	const to = window ? epochSeconds(window.finishedAt) : null;
	return (byWork.get(attempt.workItemId) ?? []).filter((session) => {
		const harness =
			session.harness === "claude-code" ? "claude" : session.harness;
		if (`${harness}:${session.sessionKey}` !== key) return false;
		if (!window) return true;
		const started = epochSeconds(session.telemetryStartedAt);
		return (
			started !== null &&
			from !== null &&
			to !== null &&
			started >= from &&
			started <= to
		);
	});
}

interface ScorecardScope {
	orgId: string;
	projectId?: string;
	projectIds?: string[];
	viewerUserId?: string;
	since: string;
	now: string;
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
	const inWindow = (at: SQLWrapper) =>
		and(
			gte(at, input.since.slice(0, 10)),
			gte(unixTime(db, at), Math.floor(Date.parse(input.since) / 1000)),
			lte(unixTime(db, at), Math.floor(Date.parse(input.now) / 1000)),
		);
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
				inWindow(attempts.startedAt),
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
				gte(interactions.createdAt, input.since.slice(0, 10)),
				gte(
					unixTime(db, interactions.createdAt),
					Math.floor(Date.parse(input.since) / 1000),
				),
				lte(
					unixTime(db, interactions.createdAt),
					Math.floor(Date.parse(input.now) / 1000),
				),
			),
		);
}

/** Start-time cohorts, scoped before aggregation; session reports can be overwritten. */
export async function readAgentScorecardHistory(
	db: DbQueryClient,
	input: ScorecardScope & {
		/**
		 * Read repository observations and Work asks too. A caller that reads
		 * neither reverts, red CI nor human interventions can turn them off.
		 */
		qualityEvidence?: boolean;
		onPhase?: ScorecardPhase;
	},
) {
	const work = coreTable(db, d1Work);
	const qualityEvidence = input.qualityEvidence ?? true;
	const inWindow = (at: SQLWrapper) =>
		and(
			gte(at, input.since.slice(0, 10)),
			gte(unixTime(db, at), Math.floor(Date.parse(input.since) / 1000)),
			lte(unixTime(db, at), Math.floor(Date.parse(input.now) / 1000)),
		);
	const eventKind = jsonRead(db, work.metadata, ["event", "kind"]);
	// Observers may belong to a different project than the commit's Work.
	const observationQuery = db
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
				inWindow(work.createdAt),
				inArray(eventKind, ["push", "ci_red", "ci_green"]),
			),
		);
	// Human interventions: asks a person had to answer, counted per Work
	// item by the scorecard service against its Attempt windows. Only the
	// cohort's Work items count.
	const askReads = (
		workItemIds: string[],
		asks: { id: string; workItemId: string | null; createdAt: string }[],
	) => {
		const reads: (() => Promise<void>)[] = [];
		for (let at = 0; at < workItemIds.length; at += SESSION_KEY_CHUNK) {
			const chunk = workItemIds.slice(at, at + SESSION_KEY_CHUNK);
			reads.push(async () => {
				asks.push(...(await buildScorecardAsksQuery(db, input, chunk)));
			});
		}
		return reads;
	};
	const noSession = {
		sessionId: null,
		telemetryStartedAt: null,
		model: null,
		inputTokens: null,
		outputTokens: null,
		costUsd: null,
	};
	const { onPhase } = input;
	const [{ rows, asks }, observations] = await Promise.all([
		timed(
			onPhase,
			"history_attempts",
			() => buildScorecardHistoryAttemptsQuery(db, input),
			(rows) => rows.length,
		)
			// Read sessions and asks while the observation read is still running.
			.then(async (attemptRows) => {
				const { reads, byWork } = sessionReadsForWork(
					db,
					input.orgId,
					attemptRows,
				);
				const asks: {
					id: string;
					workItemId: string | null;
					createdAt: string;
				}[] = [];
				const chunkReads = [
					...reads,
					...(qualityEvidence
						? askReads(
								[...new Set(attemptRows.map((row) => row.workItemId))],
								asks,
							)
						: []),
				];
				await timed(
					onPhase,
					"history_sessions_and_asks",
					() => runLimited(chunkReads, CHUNK_READS),
					() => chunkReads.length,
				);
				const rows = attemptRows.flatMap((attempt) => {
					const matches = sessionsForAttempt(byWork, attempt, {
						startedAt: attempt.startedAt,
						finishedAt: attempt.finishedAt ?? input.now,
					});
					if (!matches.length) return [{ ...attempt, ...noSession }];
					return matches.map((session) => ({
						...attempt,
						sessionId: session.sessionId as string | null,
						telemetryStartedAt: session.telemetryStartedAt,
						model: session.model,
						inputTokens: session.inputTokens,
						outputTokens: session.outputTokens,
						costUsd: session.costUsd,
					}));
				});
				return { rows, asks };
			}),
		qualityEvidence
			? timed(
					onPhase,
					"history_observations",
					async () => await observationQuery,
					(rows) => rows.length,
				)
			: [],
	]);
	return { rows, observations, interactions: asks };
}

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
				gte(attempts.startedAt, input.since.slice(0, 10)),
				gte(
					unixTime(db, attempts.startedAt),
					Math.ceil(Date.parse(input.since) / 1000),
				),
				lte(
					unixTime(db, attempts.startedAt),
					Math.floor(Date.parse(input.now) / 1000),
				),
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

/** Lean execution and usage facts; each source retains its own identity. */
export async function readAgentScorecardActivity(
	db: DbQueryClient,
	input: {
		orgId: string;
		projectId?: string;
		projectIds?: string[];
		viewerUserId?: string;
		since: string;
		now: string;
		onPhase?: ScorecardPhase;
	},
) {
	const machines = coreTable(db, d1Machines);
	const tedis = coreTable(db, d1Tedis);
	const costs = coreTable(db, d1Costs);
	const charges = coreTable(db, d1Charges);
	const scope = (workId: SQLWrapper) => activityScope(db, input, workId);
	const window = (at: SQLWrapper) => activityWindow(db, input, at);
	const { onPhase } = input;
	// Only runs of these tedis reach a scorecard row; reading them first lets
	// the run reads use their tedi indexes instead of scanning the organization.
	const agents = await timed(
		onPhase,
		"activity_agents",
		async () =>
			await db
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
				),
		(rows) => rows.length,
	);
	const agentIds = agents.map((agent) => agent.id);
	// The request-scoped Postgres pool has three connections.
	const [homeRuns, codeRuns, machineCalls] = await timed(
		onPhase,
		"activity_runs",
		() =>
			Promise.all([
				buildScorecardHomeRunsQuery(db, input),
				agentIds.length ? buildScorecardCodeRunsQuery(db, input, agentIds) : [],
				input.projectId || input.projectIds || !agentIds.length
					? []
					: db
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
									window(machines.createdAt),
								),
							),
			]),
		(runs) => runs.reduce((total, list) => total + list.length, 0),
	);
	const runIds = [
		...new Set([
			...homeRuns.flatMap((run) =>
				run.childRunId ? [run.id, run.childRunId] : [run.id],
			),
			...codeRuns.map((run) => run.id),
		]),
	];
	const ledgerRunId = jsonRead(db, charges.metadata, ["runId"]);
	const readUsage = async () => {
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
						attributableUsage(
							db,
							agentIds,
							runIds,
							charges.tediId,
							ledgerRunId,
						),
						usageIds.length
							? anyIds(db, charges.gatewayLogId, usageIds)
							: undefined,
					),
				),
			);
		return [usage, ledger] as const;
	};
	// The runner metrics read uses the pool's third connection meanwhile.
	const readLocalMetrics = async () => {
		const localAttempts = await timed(
			onPhase,
			"activity_attempts",
			() => buildScorecardActivityAttemptsQuery(db, input),
			(rows) => rows.length,
		);
		const { reads, byWork } = sessionReadsForWork(
			db,
			input.orgId,
			localAttempts,
		);
		await timed(
			onPhase,
			"activity_sessions",
			() => runLimited(reads, 1),
			() => reads.length,
		);
		return localAttempts.flatMap((attempt) =>
			sessionsForAttempt(byWork, attempt).map((session) => ({
				attemptId: attempt.attemptId,
				telemetryStartedAt: session.telemetryStartedAt,
				inputTokens: session.inputTokens,
				outputTokens: session.outputTokens,
				costUsd: session.costUsd,
			})),
		);
	};
	const [[usage, ledger], localMetrics] = await Promise.all([
		agentIds.length
			? timed(
					onPhase,
					"activity_usage",
					readUsage,
					([usage, ledger]) => usage.length + ledger.length,
				)
			: [[], []],
		readLocalMetrics(),
	]);
	return {
		agents,
		homeRuns,
		codeRuns,
		machineCalls,
		usage,
		ledger,
		localMetrics,
	};
}

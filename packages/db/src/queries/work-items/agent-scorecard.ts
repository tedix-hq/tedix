import type { DbQueryClient } from "../../query-client";
import {
	buildScorecardActivityAttemptsQuery,
	buildScorecardAgentsQuery,
	buildScorecardCodeRunsQuery,
	buildScorecardHomeRunsQuery,
	buildScorecardMachineCallsQuery,
	readScorecardUsage,
} from "./agent-scorecard-activity-queries";
import {
	buildScorecardAsksQuery,
	buildScorecardHistoryAttemptsQuery,
	buildScorecardObservationsQuery,
} from "./agent-scorecard-history-queries";
import {
	SCORECARD_READ_CHUNK,
	type ScorecardScope,
} from "./agent-scorecard-query-support";
import {
	sessionReadsForWork,
	sessionsForAttempt,
} from "./agent-scorecard-sessions";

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

const reportedNumber = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * A session only fills in the model, cost and tokens the runner did not
 * report: every scorecard summary prefers the Attempt's runner metrics.
 */
function needsSessionUsage(attempt: { metadata: unknown }) {
	const { metadata } = attempt;
	const metrics =
		metadata && typeof metadata === "object" && "runnerMetrics" in metadata
			? (metadata.runnerMetrics as Record<string, unknown> | null)
			: null;
	return !(
		metrics &&
		typeof metrics.modelId === "string" &&
		reportedNumber(metrics.estimatedCostUsd) &&
		reportedNumber(metrics.tokensIn) &&
		reportedNumber(metrics.tokensOut)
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
		/** Read Work size and tags only for Attempts started from then. */
		taskFeaturesSince?: string;
		onPhase?: ScorecardPhase;
	},
) {
	const qualityEvidence = input.qualityEvidence ?? true;
	// Human interventions: asks a person had to answer, counted per Work
	// item by the scorecard service against its Attempt windows. Only the
	// cohort's Work items count.
	const askReads = (
		workItemIds: string[],
		asks: { id: string; workItemId: string | null; createdAt: string }[],
	) => {
		const reads: (() => Promise<void>)[] = [];
		for (let at = 0; at < workItemIds.length; at += SCORECARD_READ_CHUNK) {
			const chunk = workItemIds.slice(at, at + SCORECARD_READ_CHUNK);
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
					attemptRows.filter(needsSessionUsage),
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
					() => buildScorecardObservationsQuery(db, input),
					(rows) => rows.length,
				)
			: [],
	]);
	return { rows, observations, interactions: asks };
}

/** Lean execution and usage facts; each source retains its own identity. */
export async function readAgentScorecardActivity(
	db: DbQueryClient,
	input: ScorecardScope & { onPhase?: ScorecardPhase },
) {
	const { onPhase } = input;
	// Only runs of these tedis reach a scorecard row; reading them first lets
	// the run reads use their tedi indexes instead of scanning the organization.
	const agents = await timed(
		onPhase,
		"activity_agents",
		() => buildScorecardAgentsQuery(db, input),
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
					: buildScorecardMachineCallsQuery(db, input, agentIds),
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
					() => readScorecardUsage(db, input, agentIds, runIds),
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

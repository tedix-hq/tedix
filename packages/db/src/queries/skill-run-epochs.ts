import { summarizeRunError } from "@tedix/api-contract/utils/run-error";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { and, desc, eq, like, notLike, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { anyIds } from "../core-store/pg-sql";
import { skillRunArtifacts, skillRuns } from "../schema-pg/tables/skills";

const CONCURRENT_RUN_READS = 5;

export interface SkillRunPastEpoch {
	executionEpoch: number;
	status: "completed" | "failed";
	startedAt: string | null;
	completedAt: string | null;
	error: string | null;
	failedStep: string | null;
}

interface EpochEvidence {
	startedAt?: string | null;
	terminal?: {
		status: SkillRunPastEpoch["status"];
		at: string | null;
		fingerprint?: string;
	};
	history?: Pick<
		SkillRunPastEpoch,
		"status" | "startedAt" | "completedAt" | "error"
	>;
	failures: FailureArtifact[];
	lastAttempt?: FailureArtifact | null;
}

interface FailureArtifact {
	step: string;
	executionEpoch?: number;
	content: string | null;
	key: string | null;
}

interface RunEpochHistory {
	executionEpoch: number;
	failedStep: string | null;
	previousEpochs: SkillRunPastEpoch[];
}

interface RunEvidence {
	executionEpoch: number;
	error: string | null;
	epochs: Map<number, EpochEvidence>;
}

interface FailedStep {
	step: string;
	message: string;
}

interface ErrorMatch {
	fingerprint?: string;
	summary: string | null;
}

type ArtifactBody = {
	executionEpoch?: number;
	status?: string;
	startedAt?: string | null;
	completedAt?: string | null;
	terminalFingerprint?: string;
	error?: string | { message?: string } | null;
};

/** Reconstruct run history from the same immutable epoch fences used by restart. */
export async function listWorkflowRunEpochEvidence(
	db: DbQueryClient,
	orgId: string,
	runIds: string[],
	bucket?: Pick<R2Bucket, "get">,
): Promise<Map<string, RunEpochHistory>> {
	if (runIds.length === 0) return new Map();
	const rows = await db
		.select({
			runId: skillRunArtifacts.runId,
			executionEpoch: skillRuns.executionEpoch,
			error: sql<string | null>`substr(${skillRuns.error}, 1, 1200)`.as(
				"run_error",
			),
			path: skillRunArtifacts.path,
			outcome: skillRunArtifacts.outcome,
			content: skillRunArtifacts.contentInline,
			key: skillRunArtifacts.contentR2Key,
			size: skillRunArtifacts.sizeBytes,
			at: skillRunArtifacts.createdAt,
		})
		.from(skillRunArtifacts)
		.crossJoin(skillRuns)
		.where(
			and(
				eq(skillRuns.id, skillRunArtifacts.runId),
				eq(skillRuns.organizationId, orgId),
				sql`coalesce(${skillRuns.error}, '') <> 'REVOKED' AND substr(coalesce(${skillRuns.error}, ''), 1, 8) <> 'REVOKED:'`,
				anyIds(skillRunArtifacts.runId, runIds),
				or(
					and(
						eq(skillRunArtifacts.outcome, "success"),
						or(
							like(skillRunArtifacts.path, "epochs/%/started.json"),
							like(skillRunArtifacts.path, "epochs/%/completed.json"),
							like(skillRunArtifacts.path, "epochs/%/failed.json"),
							like(skillRunArtifacts.path, "epochs/%/history.json"),
						),
					),
					and(
						eq(skillRunArtifacts.outcome, "failure"),
						like(skillRunArtifacts.path, "outputs/x:%.error.json"),
					),
					and(
						like(skillRunArtifacts.path, "epochs/%/steps/x:%/attempts/%.json"),
						notLike(skillRunArtifacts.path, "epochs/%/steps/x:%/attempts/%/%"),
					),
				),
			),
		)
		.orderBy(
			desc(skillRunArtifacts.createdAt),
			desc(skillRunArtifacts.attempt),
			desc(skillRunArtifacts.path),
		);

	const evidence = new Map<string, RunEvidence>();
	const finalFailures = new Map<string, FailureArtifact[]>();
	for (const row of rows) {
		const marker =
			/^epochs\/(\d+)\/(started|completed|failed|history)\.json$/.exec(
				row.path,
			);
		const attempt =
			/^epochs\/(\d+)\/steps\/x:([^/]+)\/\d+\/attempts\/\d+\.json$/.exec(
				row.path,
			);
		const finalStep = /^outputs\/x:([^/]+)\.error\.json$/.exec(row.path);
		if (!marker && !attempt && !finalStep) continue;
		try {
			let run = evidence.get(row.runId);
			if (!run) {
				run = {
					executionEpoch: row.executionEpoch,
					error: row.error,
					epochs: new Map(),
				};
				evidence.set(row.runId, run);
			}
			const key =
				row.key?.startsWith(`${row.runId}/`) && row.size <= 65_536
					? row.key
					: null;
			if (finalStep) {
				const failures = finalFailures.get(row.runId) ?? [];
				failures.push({
					step: decodeURIComponent(finalStep[1]!),
					content: row.content,
					key,
				});
				finalFailures.set(row.runId, failures);
				continue;
			}
			const epoch = Number((marker ?? attempt)?.[1]);
			if (epoch > row.executionEpoch) continue;
			const entry: EpochEvidence = run.epochs.get(epoch) ?? { failures: [] };
			run.epochs.set(epoch, entry);
			if (attempt) {
				const failure =
					row.outcome === "failure"
						? {
								step: decodeURIComponent(attempt[2]!),
								executionEpoch: epoch,
								content: row.content,
								key,
							}
						: null;
				if (entry.lastAttempt === undefined) entry.lastAttempt = failure;
				if (failure) entry.failures.push(failure);
				continue;
			}
			const body = JSON.parse(row.content ?? "null") as ArtifactBody | null;
			if (!body) continue;
			const kind = marker?.[2];
			if (kind === "started") {
				entry.startedAt = row.at;
			} else if (kind === "completed" || kind === "failed") {
				entry.terminal = {
					status: kind,
					at: row.at,
					fingerprint: body.terminalFingerprint,
				};
			} else if (
				kind === "history" &&
				(body.status === "completed" || body.status === "failed")
			) {
				entry.history = {
					status: body.status,
					startedAt: body.startedAt ?? null,
					completedAt: body.completedAt ?? null,
					error: typeof body.error === "string" ? body.error : null,
				};
			}
		} catch {
			// Malformed artifacts carry no readable execution evidence.
		}
	}

	// Limit parallel reads, including while consuming each response body.
	const runs = [...evidence];
	const histories: [string, RunEpochHistory][] = [];
	let next = 0;
	await Promise.all(
		Array.from(
			{ length: Math.min(CONCURRENT_RUN_READS, runs.length) },
			async () => {
				while (next < runs.length) {
					const index = next++;
					const [runId, run] = runs[index]!;
					histories[index] = [
						runId,
						await resolveRunHistory(
							run,
							finalFailures.get(runId) ?? [],
							bucket,
						),
					];
				}
			},
		),
	);
	return new Map(histories);
}

async function resolveRunHistory(
	run: RunEvidence,
	finalFailures: FailureArtifact[],
	bucket?: Pick<R2Bucket, "get">,
): Promise<RunEpochHistory> {
	const previousEpochs: SkillRunPastEpoch[] = [];
	const matches = new Map<number, ErrorMatch>();
	for (const [executionEpoch, epoch] of run.epochs) {
		if (executionEpoch === run.executionEpoch) continue;
		const status = epoch.history?.status ?? epoch.terminal?.status;
		if (!status) continue;
		const error = epoch.history?.error ?? null;
		if (status === "failed") {
			matches.set(executionEpoch, {
				fingerprint: epoch.terminal?.fingerprint,
				summary: summarizeRunError(error),
			});
		}
		previousEpochs.push({
			executionEpoch,
			status,
			startedAt: epoch.history?.startedAt ?? epoch.startedAt ?? null,
			completedAt: epoch.history?.completedAt ?? epoch.terminal?.at ?? null,
			error,
			failedStep: null,
		});
	}
	if (run.error) {
		matches.set(run.executionEpoch, {
			fingerprint: run.epochs.get(run.executionEpoch)?.terminal?.fingerprint,
			summary: summarizeRunError(run.error),
		});
	}

	const failures = new Map<number, FailedStep>();
	const pending = new Map(
		[...matches].filter(([, match]) => match.fingerprint || match.summary),
	);
	// Mutable final-step artifacts take precedence over epoch-qualified attempts.
	// Read newest first and stop once every epoch that could match has its answer.
	for (const artifact of finalFailures) {
		if (pending.size === 0) break;
		const body = await readFailure(artifact, bucket);
		if (!body) continue;
		const executionEpoch = body.executionEpoch ?? 0;
		const match = pending.get(executionEpoch);
		if (!match) continue;
		const failure = readFailedStep(artifact, body);
		if (failure && (await matchesError(failure.message, match))) {
			failures.set(executionEpoch, failure);
			pending.delete(executionEpoch);
		}
	}

	for (const [executionEpoch, match] of matches) {
		if (failures.has(executionEpoch)) continue;
		const epoch = run.epochs.get(executionEpoch);
		if (!epoch) continue;
		const useLastAttempt =
			executionEpoch !== run.executionEpoch && !epoch.history?.error;
		const failure = await findFailedStep(epoch, match, useLastAttempt, bucket);
		if (failure) failures.set(executionEpoch, failure);
	}
	for (const epoch of previousEpochs) {
		const failure = failures.get(epoch.executionEpoch);
		epoch.error ??= failure?.message ?? null;
		epoch.failedStep = failure?.step ?? null;
	}
	previousEpochs.sort((a, b) => b.executionEpoch - a.executionEpoch);
	return {
		executionEpoch: run.executionEpoch,
		previousEpochs,
		failedStep: failures.get(run.executionEpoch)?.step ?? null,
	};
}

async function readFailure(
	artifact: FailureArtifact,
	bucket?: Pick<R2Bucket, "get">,
) {
	try {
		const body =
			artifact.content ??
			(artifact.key && bucket
				? await (await bucket.get(artifact.key))?.text()
				: null);
		return body ? (JSON.parse(body) as ArtifactBody | null) : null;
	} catch {
		return null;
	}
}

function readFailedStep(artifact: FailureArtifact, body: ArtifactBody | null) {
	if (
		artifact.executionEpoch !== undefined &&
		body?.executionEpoch !== artifact.executionEpoch
	)
		return undefined;
	const message = typeof body?.error === "object" ? body.error?.message : null;
	return typeof message === "string"
		? { step: artifact.step, message }
		: undefined;
}

async function matchesError(message: string, match: ErrorMatch) {
	return match.fingerprint
		? (await sha256Hex(`error:${message}`)) === match.fingerprint
		: !!match.summary &&
				summarizeRunError(message.slice(0, 1200)) === match.summary;
}

async function findFailedStep(
	epoch: EpochEvidence,
	match: ErrorMatch,
	useLastAttempt: boolean,
	bucket?: Pick<R2Bucket, "get">,
) {
	if (match.fingerprint || match.summary) {
		let lastAttemptFailure: FailedStep | undefined;
		for (const artifact of epoch.failures) {
			const failure = readFailedStep(
				artifact,
				await readFailure(artifact, bucket),
			);
			if (!failure) continue;
			if (await matchesError(failure.message, match)) return failure;
			if (useLastAttempt && artifact === epoch.lastAttempt)
				lastAttemptFailure = failure;
		}
		return lastAttemptFailure;
	}
	// A restart can leave only the terminal marker and this epoch's attempts.
	// A successful final attempt makes earlier retry failures ineligible here.
	const lastAttempt = useLastAttempt ? epoch.lastAttempt : null;
	return lastAttempt
		? readFailedStep(lastAttempt, await readFailure(lastAttempt, bucket))
		: undefined;
}

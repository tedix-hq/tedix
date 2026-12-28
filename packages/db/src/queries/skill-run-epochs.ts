import { summarizeRunError } from "@tedix/api-contract/utils/run-error";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { and, desc, eq, like, notLike, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { anyIds } from "../core-store/pg-sql";
import { skillRunArtifacts, skillRuns } from "../schema-pg/tables/skills";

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
	body?: ArtifactBody;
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
	const result = new Map<string, RunEpochHistory>();
	if (runIds.length === 0) return result;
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

	for (const [runId, run] of evidence) {
		const previousEpochs: SkillRunPastEpoch[] = [];
		let failedStep: string | null = null;
		// The mutable final-step artifact predates epoch-qualified attempts.
		// Its payload identifies which epoch still owns it.
		const hasFailure =
			run.error ||
			[...run.epochs.values()].some(
				(epoch) =>
					(epoch.history?.status ?? epoch.terminal?.status) === "failed",
			);
		const final = await Promise.all(
			(hasFailure ? (finalFailures.get(runId) ?? []) : []).map(
				async (artifact) => ({
					artifact,
					body: await readFailure(artifact, bucket),
				}),
			),
		);
		for (const { artifact, body } of final.reverse()) {
			if (!body) continue;
			const epoch = body.executionEpoch ?? 0;
			if (epoch > run.executionEpoch) continue;
			const entry = run.epochs.get(epoch) ?? { failures: [] };
			entry.failures.unshift({ ...artifact, body });
			run.epochs.set(epoch, entry);
		}
		for (const [executionEpoch, epoch] of run.epochs) {
			if (executionEpoch === run.executionEpoch) {
				if (run.error)
					failedStep =
						(await findFailedStep(epoch, run.error, bucket))?.step ?? null;
				continue;
			}
			const status = epoch.history?.status ?? epoch.terminal?.status;
			if (!status) continue;
			const storedError = epoch.history?.error ?? null;
			const failure =
				status === "failed"
					? await findFailedStep(epoch, storedError, bucket, !storedError)
					: undefined;
			previousEpochs.push({
				executionEpoch,
				status,
				startedAt: epoch.history?.startedAt ?? epoch.startedAt ?? null,
				completedAt: epoch.history?.completedAt ?? epoch.terminal?.at ?? null,
				error: storedError ?? failure?.message ?? null,
				failedStep: failure?.step ?? null,
			});
		}
		previousEpochs.sort((a, b) => b.executionEpoch - a.executionEpoch);
		result.set(runId, {
			executionEpoch: run.executionEpoch,
			previousEpochs,
			failedStep,
		});
	}
	return result;
}

async function readFailure(
	artifact: FailureArtifact,
	bucket?: Pick<R2Bucket, "get">,
) {
	if (artifact.body) return artifact.body;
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

async function findFailedStep(
	epoch: EpochEvidence,
	error: string | null,
	bucket?: Pick<R2Bucket, "get">,
	useLastAttempt = false,
) {
	const summary = summarizeRunError(error);
	let lastAttemptFailure: { step: string; message: string } | undefined;
	for (const failure of epoch.failures) {
		const body = await readFailure(failure, bucket);
		if (
			failure.executionEpoch !== undefined &&
			body?.executionEpoch !== failure.executionEpoch
		)
			continue;
		const message =
			typeof body?.error === "object" ? body.error?.message : null;
		if (typeof message !== "string") continue;
		if (useLastAttempt && failure === epoch.lastAttempt) {
			lastAttemptFailure = { step: failure.step, message };
		}
		if (epoch.terminal?.fingerprint) {
			if ((await sha256Hex(`error:${message}`)) === epoch.terminal.fingerprint)
				return { step: failure.step, message };
		} else if (
			summary &&
			summarizeRunError(message.slice(0, 1200)) === summary
		) {
			return { step: failure.step, message };
		}
	}
	// A restart can leave only the terminal marker and this epoch's attempts.
	// A successful final attempt makes earlier retry failures ineligible here.
	return lastAttemptFailure;
}

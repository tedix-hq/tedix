import type { DbClient } from "@tedix/db/client";
import {
	backfillSkillRunArtifactSha256,
	getSkillRunArtifactContentAndSha256,
	hasSkillRunSuccessArtifact,
	listSkillRunSuccessArtifacts,
} from "@tedix/db/queries/skill-runtime-fences/artifacts";
import {
	insertSkillRunEpochOutcomeFence,
	insertSkillRunEpochStartedFence,
} from "@tedix/db/queries/skill-runtime-fences/guarded-writes";
import { isSkillRunWorkflowRetired } from "@tedix/db/queries/skill-runtime-fences/predicates";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { skillRuntimeDb } from "./db";
import type { WorkflowEngineErrorValue } from "./workflow-engine-error";

type WorkflowExecutionEpochOutcome = "completed" | "failed" | null;

export interface WorkflowExecutionEpochOutcomeEvidence {
	outcome: Exclude<WorkflowExecutionEpochOutcome, null>;
	terminalFingerprint: string | null;
	recordedAt?: string;
}

export function epochStartPath(executionEpoch: number): string {
	if (!Number.isInteger(executionEpoch) || executionEpoch < 0) {
		throw new Error("executionEpoch must be a non-negative integer");
	}
	return `epochs/${executionEpoch}/started.json`;
}

export function epochOutcomePaths(executionEpoch: number): [string, string] {
	return [
		`epochs/${executionEpoch}/completed.json`,
		`epochs/${executionEpoch}/failed.json`,
	];
}

/**
 * Content-address a marker after its fencing INSERT has won. Hashing before
 * that INSERT yields to competing restart controls and changes their atomic
 * ordering; hashing the stored bytes afterward preserves the lock while an
 * idempotent replay repairs any interruption between the two writes.
 */
async function backfillWorkflowArtifactSha256(
	db: DbClient,
	runId: string,
	path: string,
): Promise<void> {
	const row = await getSkillRunArtifactContentAndSha256(db, runId, path);
	if (row?.content_inline == null || row.sha256 != null) return;
	await backfillSkillRunArtifactSha256(db, {
		runId,
		path,
		content: row.content_inline,
		sha256: await sha256Hex(row.content_inline),
	});
}

/** Fingerprint a serializable Workflow result without persisting its content. */
export async function fingerprintWorkflowOutput(
	value: unknown,
): Promise<string | null> {
	try {
		const serialized = JSON.stringify(value);
		return sha256Hex(
			`output:${serialized === undefined ? "<undefined>" : serialized}`,
		);
	} catch {
		return null;
	}
}

/** Fingerprint the engine-visible error message for terminal epoch fencing. */
export async function fingerprintWorkflowError(
	message: string | null,
): Promise<string | null> {
	return message == null ? null : sha256Hex(`error:${message}`);
}

/** The dispatcher records the raw message before the engine reports a snapshot. */
export async function fingerprintRawEmptyWorkflowError(
	error: WorkflowEngineErrorValue,
): Promise<string | null> {
	if (typeof error === "object" && error?.message === "") {
		return fingerprintWorkflowError(error.message);
	}
	return null;
}

/**
 * Record the first entry into a concrete execution epoch. This runs in the
 * static dispatcher factory, before tenant source is compiled or invoked, so
 * even loader/validation failures have an epoch fence.
 */
export async function recordWorkflowExecutionEpochStarted(input: {
	db: DbClient;
	runId: string;
	executionEpoch: number;
}): Promise<void> {
	const db = skillRuntimeDb(input.db);
	const path = epochStartPath(input.executionEpoch);
	const startedAt = new Date().toISOString();
	const content = JSON.stringify({
		executionEpoch: input.executionEpoch,
		startedAt,
	});
	const inserted = await insertSkillRunEpochStartedFence(db, {
		id: crypto.randomUUID(),
		runId: input.runId,
		path,
		content,
		createdAt: startedAt,
	});
	// Hash after the fence lands, never before. This insert is the epoch fence
	// that restart-safety races against (start must beat a concurrent abort), so
	// it has to be the first thing this function does to the DB — awaiting a
	// digest first widens that race window and lets an abort win. The digest is
	// evidence integrity, not a fence, so it patches the row afterwards.
	if (!inserted && (await isSkillRunWorkflowRetired(db, input.runId))) {
		throw new Error(
			`WORKFLOW_INSTANCE_RETIRED: run ${input.runId} cannot enter execution epoch ${input.executionEpoch}`,
		);
	}
	await backfillWorkflowArtifactSha256(db, input.runId, path);
}

/** Durable proof that the new epoch entered the static workflow factory. */
export async function hasWorkflowExecutionEpochStarted(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<boolean> {
	return hasSkillRunSuccessArtifact(
		skillRuntimeDb(db),
		runId,
		epochStartPath(executionEpoch),
	);
}

/** Replays return the original finish time from the sealed outcome. */
export async function recordWorkflowExecutionEpochOutcome(input: {
	db: DbClient;
	runId: string;
	executionEpoch: number;
	outcome: Exclude<WorkflowExecutionEpochOutcome, null>;
	terminalFingerprint?: string | null;
}): Promise<string> {
	const db = skillRuntimeDb(input.db);
	const path = `epochs/${input.executionEpoch}/${input.outcome}.json`;
	let recordedAt = new Date().toISOString();
	const content = JSON.stringify({
		executionEpoch: input.executionEpoch,
		outcome: input.outcome,
		terminalFingerprint: input.terminalFingerprint ?? null,
		recordedAt,
	});
	const inserted = await insertSkillRunEpochOutcomeFence(db, {
		id: crypto.randomUUID(),
		runId: input.runId,
		path,
		content,
		createdAt: recordedAt,
		outcomePaths: epochOutcomePaths(input.executionEpoch),
	});
	if (!inserted) {
		if (await isSkillRunWorkflowRetired(db, input.runId)) {
			throw new Error(
				`WORKFLOW_INSTANCE_RETIRED: run ${input.runId} cannot record execution epoch ${input.executionEpoch} outcome`,
			);
		}
		const existing = await getWorkflowExecutionEpochOutcome(
			db,
			input.runId,
			input.executionEpoch,
		);
		if (
			existing?.outcome !== input.outcome ||
			existing.terminalFingerprint !== (input.terminalFingerprint ?? null)
		) {
			throw new Error(
				`WORKFLOW_EPOCH_OUTCOME_CONFLICT: epoch ${input.executionEpoch} already has a different terminal outcome`,
			);
		}
		recordedAt = existing.recordedAt ?? recordedAt;
	}
	await backfillWorkflowArtifactSha256(db, input.runId, path);
	return recordedAt;
}

/** Read terminal proof emitted by the exact execution epoch. */
export async function getWorkflowExecutionEpochOutcome(
	db: DbClient,
	runId: string,
	executionEpoch: number,
): Promise<WorkflowExecutionEpochOutcomeEvidence | null> {
	const rows = await listSkillRunSuccessArtifacts(
		skillRuntimeDb(db),
		runId,
		epochOutcomePaths(executionEpoch),
	);
	for (const row of rows) {
		const outcome = row.path.endsWith("/completed.json")
			? "completed"
			: row.path.endsWith("/failed.json")
				? "failed"
				: null;
		if (!outcome) continue;
		let recordedAt: string | undefined;
		let terminalFingerprint: string | null = null;
		try {
			const parsed = JSON.parse(row.content_inline ?? "null") as {
				terminalFingerprint?: unknown;
				recordedAt?: unknown;
			} | null;
			if (
				typeof parsed?.recordedAt === "string" &&
				Number.isFinite(Date.parse(parsed.recordedAt))
			)
				recordedAt = parsed.recordedAt;
			terminalFingerprint =
				typeof parsed?.terminalFingerprint === "string"
					? parsed.terminalFingerprint
					: null;
		} catch {}
		return { outcome, terminalFingerprint, recordedAt };
	}
	return null;
}

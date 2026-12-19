import type { DbClient } from "@tedix/db/client";
import { compareAndSetSkillRunPendingReceipt } from "@tedix/db/queries/skill-runtime-fences/guarded-writes";
import {
	getSkillRunRestartRetirementEvidence,
	retireUnstartedSkillRunRestart,
} from "@tedix/db/queries/skill-runtime-fences/restart-retirement";
import { getRuntimeArtifactInlineContent } from "@tedix/db/queries/skill-runtime-store/artifacts";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { skillRuntimeDb } from "./db";
import {
	epochOutcomePaths,
	epochStartPath,
	type WorkflowExecutionEpochOutcomeEvidence,
} from "./workflow-execution-epoch";
import { encodeWorkflowArtifactPathSegment } from "./workflow-path";
import {
	findWorkflowRestartReceipt,
	normalizeWorkflowRestartFrom,
	parseWorkflowRestartReceipt,
	workflowRestartRequestMatches,
	workflowRestartReceiptPath,
	WorkflowRestartConflictError,
	type WorkflowRestartFrom,
	type WorkflowRestartReceipt,
	type WorkflowRestartRequest,
} from "./workflow-restart-receipt";

type WorkflowRestartBarrierState = "none" | "blocked" | "released";

/**
 * Classify whether engine state may be projected while a restart intent is
 * open. A pre-restart snapshot can only be terminal because Tedix admits a
 * restart from complete/errored. Once Cloudflare accepts the restart, every
 * recognized non-terminal/terminated state therefore belongs to the new
 * execution; only complete/errored still needs exact-epoch fingerprint proof.
 */
export function workflowRestartBarrierState(input: {
	restartRequestedAt: string | null;
	acceptedRestart: WorkflowRestartReceipt | null;
	engineStatus: string | null;
	executionEpochOutcome: WorkflowExecutionEpochOutcomeEvidence | null;
	engineTerminalFingerprint: string | null;
	rawEmptyErrorFingerprint?: string | null;
}): WorkflowRestartBarrierState {
	if (!input.restartRequestedAt) return "none";
	if (!input.acceptedRestart) return "blocked";
	if (input.engineStatus === "completed" || input.engineStatus === "failed") {
		return input.executionEpochOutcome?.outcome === input.engineStatus &&
			input.executionEpochOutcome.terminalFingerprint != null &&
			(input.executionEpochOutcome.terminalFingerprint ===
				input.engineTerminalFingerprint ||
				(input.engineStatus === "failed" &&
					input.executionEpochOutcome.terminalFingerprint ===
						input.rawEmptyErrorFingerprint))
			? "released"
			: "blocked";
	}
	return input.engineStatus === "queued" ||
		input.engineStatus === "running" ||
		input.engineStatus === "paused" ||
		input.engineStatus === "canceled"
		? "released"
		: "blocked";
}

/**
 * Explicitly close a fail-closed pending/unknown restart after an operator has
 * verified that Cloudflare did not begin the reserved epoch. This never calls
 * the engine; the route separately checks engine status and epoch-start proof.
 */
export async function abortAmbiguousWorkflowRestart(input: {
	db: D1Database | DbClient;
	runId: string;
	restartId: string;
	executionEpoch: number;
	from?: WorkflowRestartFrom | null;
	reason: string;
	dedupeOnly?: boolean;
}): Promise<{ deduplicated: boolean }> {
	const db = skillRuntimeDb(input.db);
	const path = workflowRestartReceiptPath(input.restartId);
	const row = await getRuntimeArtifactInlineContent(db, input.runId, path);
	const prior = parseWorkflowRestartReceipt(row?.content_inline);
	if (
		!prior ||
		prior.restartId !== input.restartId ||
		prior.executionEpoch !== input.executionEpoch ||
		!workflowRestartRequestMatches(prior.request, {
			from: normalizeWorkflowRestartFrom(input.from),
		})
	) {
		throw new WorkflowRestartConflictError(
			"restart abort does not match the active reserved command",
			prior?.status,
		);
	}
	if (prior.status === "accepted") {
		throw new WorkflowRestartConflictError(
			"an accepted restart cannot be aborted",
			prior.status,
		);
	}
	if (prior.status === "rejected") {
		if (prior.resolution?.action === "operator_abort") {
			if (prior.resolution.reason !== input.reason) {
				throw new WorkflowRestartConflictError(
					"restart was already operator-aborted with a different reason",
					prior.status,
				);
			}
			return { deduplicated: true };
		}
		throw new WorkflowRestartConflictError(
			"restart was already rejected for a different reason",
			prior.status,
		);
	}
	if (input.dedupeOnly) {
		throw new WorkflowRestartConflictError(
			"restart intent is no longer active and has no matching completed operator abort",
			prior.status,
		);
	}
	const resolvedAt = new Date().toISOString();
	const rejected: WorkflowRestartReceipt = {
		...prior,
		status: "rejected",
		updatedAt: resolvedAt,
		resolution: {
			action: "operator_abort",
			reason: input.reason,
			resolvedAt,
		},
	};
	const content = JSON.stringify(rejected);
	const [completedPath, failedPath] = epochOutcomePaths(input.executionEpoch);
	// parseWorkflowRestartReceipt accepted the row above, so its content is non-null.
	const updated = await compareAndSetSkillRunPendingReceipt(db, {
		runId: input.runId,
		path,
		content,
		expectedContent: row!.content_inline!,
		outcome: "failure",
		absentSuccessPaths: [
			epochStartPath(input.executionEpoch),
			completedPath,
			failedPath,
		],
	});
	if (!updated) {
		const racedRow = await getRuntimeArtifactInlineContent(
			db,
			input.runId,
			path,
		);
		const raced = parseWorkflowRestartReceipt(racedRow?.content_inline);
		if (
			raced?.restartId === input.restartId &&
			raced.executionEpoch === input.executionEpoch &&
			raced.status === "rejected" &&
			raced.resolution?.action === "operator_abort" &&
			raced.resolution.reason === input.reason &&
			workflowRestartRequestMatches(raced.request, {
				from: normalizeWorkflowRestartFrom(input.from),
			})
		) {
			return { deduplicated: true };
		}
		throw new WorkflowRestartConflictError(
			"restart receipt changed while the operator abort was recorded",
			prior.status,
		);
	}
	return { deduplicated: false };
}

interface UnstartedRestartRetirement {
	version: 1;
	action: "retire_unstarted_restart";
	runId: string;
	restartId: string;
	executionEpoch: number;
	request: WorkflowRestartRequest;
	reason: string;
	acceptedReceiptSha256: string;
	retiredAt: string;
	engine: { status: "complete" | "errored"; observedAt: string };
}

/** Retire before submission repair; the original accepted command stays immutable. */
export async function retireUnstartedWorkflowRestart(input: {
	db: D1Database | DbClient;
	runId: string;
	organizationId: string;
	runtimeEnvironment: string;
	restartId: string;
	executionEpoch: number;
	from?: WorkflowRestartFrom | null;
	reason: string;
	engine: { status: string; observedAt: string } | null;
}): Promise<{ deduplicated: boolean; receipt: UnstartedRestartRetirement }> {
	const path = `controls/restart-retirements/${encodeWorkflowArtifactPathSegment(input.restartId)}.json`;
	const request = { from: normalizeWorkflowRestartFrom(input.from) };
	const db = skillRuntimeDb(input.db);
	const readRetirement = async () => {
		const row = await getSkillRunRestartRetirementEvidence(db, {
			runId: input.runId,
			path,
			organizationId: input.organizationId,
			runtimeEnvironment: input.runtimeEnvironment,
			executionEpoch: input.executionEpoch,
		});
		if (!row) return null;
		let receipt: UnstartedRestartRetirement;
		try {
			receipt = JSON.parse(row.content_inline ?? "null");
		} catch {
			throw new WorkflowRestartConflictError("retirement evidence is invalid");
		}
		if (
			!row.workflow_retired_at ||
			row.workflow_retired_at !== receipt?.retiredAt ||
			receipt?.version !== 1 ||
			receipt.action !== "retire_unstarted_restart" ||
			receipt.runId !== input.runId ||
			receipt.restartId !== input.restartId ||
			receipt.executionEpoch !== input.executionEpoch ||
			receipt.reason !== input.reason ||
			!workflowRestartRequestMatches(receipt.request, request)
		) {
			throw new WorkflowRestartConflictError(
				"retirement does not match this exact command or permanent tombstone",
			);
		}
		return receipt;
	};
	const existing = await readRetirement();
	if (existing) return { deduplicated: true, receipt: existing };
	if (
		!input.reason.trim() ||
		!input.engine ||
		!["complete", "errored"].includes(input.engine.status)
	) {
		throw new WorkflowRestartConflictError(
			"retiring an unstarted restart requires an audit reason and a first-hand terminal engine read",
		);
	}
	const accepted = await findWorkflowRestartReceipt({
		db,
		runId: input.runId,
		executionEpoch: input.executionEpoch,
		restartCommandId: input.restartId,
	});
	if (
		accepted?.receipt.status !== "accepted" ||
		!workflowRestartRequestMatches(accepted.receipt.request, request)
	) {
		throw new WorkflowRestartConflictError(
			"retirement requires the exact accepted restart receipt and reserved epoch",
		);
	}
	const retiredAt = new Date().toISOString();
	const receipt: UnstartedRestartRetirement = {
		version: 1,
		action: "retire_unstarted_restart",
		runId: input.runId,
		restartId: input.restartId,
		executionEpoch: input.executionEpoch,
		request,
		reason: input.reason,
		acceptedReceiptSha256: await sha256Hex(accepted.content),
		retiredAt,
		engine: {
			status: input.engine.status as "complete" | "errored",
			observedAt: input.engine.observedAt,
		},
	};
	const content = JSON.stringify(receipt);
	// This atomic unit and the factory's epoch-start INSERT arbitrate on the
	// same store. Any marker, including malformed/pending evidence, prevents
	// absence claims.
	const { retired, recorded } = await retireUnstartedSkillRunRestart(db, {
		runId: input.runId,
		organizationId: input.organizationId,
		runtimeEnvironment: input.runtimeEnvironment,
		executionEpoch: input.executionEpoch,
		restartId: input.restartId,
		retiredAt,
		acceptedPath: accepted.path,
		acceptedContent: accepted.content,
		epochPaths: [
			epochStartPath(input.executionEpoch),
			...epochOutcomePaths(input.executionEpoch),
		],
		evidence: {
			id: crypto.randomUUID(),
			path,
			content,
			sha256: await sha256Hex(content),
		},
	});
	if (retired && recorded) return { deduplicated: false, receipt };
	const raced = await readRetirement();
	if (raced) return { deduplicated: true, receipt: raced };
	throw new WorkflowRestartConflictError(
		"restart changed or epoch evidence exists; no retirement was claimed",
	);
}

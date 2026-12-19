import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import type { ChildRunLiveness } from "./child-run-liveness";
import { readChildRunResultAndLiveness } from "./child-run-reads";
import {
	delegatedChildSteerRunId,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";

/** References and execution telemetry are descriptive; they do not authorize or prove task completion. */
export interface DelegationProofRefs {
	hasProof: boolean;
	evidenceState: "verified" | "missing" | "unknown";
	terminalExecutionSucceeded: boolean;
	repoCommitSha: string | null;
	prRef: string | null;
	artifactRefs: string[];
	rationaleRef: string | null;
	transcript: string | null;
}

export interface DelegationSteeringProofRefs {
	childRunId: string;
	hasProof: boolean;
	latestEventAt: string | null;
	latestEventKind: string | null;
	status: string | null;
	terminalAt: string | null;
	transcript: string | null;
}

export type DelegationRequiredProofKind = "code" | "terminal_execution" | null;

const DELEGATION_PROOF_TRANSCRIPT_PREVIEW_CHARS = 1600;

export function delegationProofTranscriptPreview(
	transcript: string | null,
): string | null {
	if (!transcript) return null;
	return transcript.length > DELEGATION_PROOF_TRANSCRIPT_PREVIEW_CHARS
		? transcript.slice(0, DELEGATION_PROOF_TRANSCRIPT_PREVIEW_CHARS)
		: transcript;
}

/** Extract result references and execution telemetry for inspection, not a completion gate. */
export function extractDelegationProofRefs(input: {
	metadata: Record<string, unknown> | undefined;
	transcript: string | null;
	liveness?: ChildRunLiveness | null;
	stopReason?: string | null;
}): DelegationProofRefs {
	const meta = input.metadata ?? {};
	const transcript = input.transcript?.trim() || null;
	const transcriptRepoCommit = transcript?.match(
		/\brepo_commit\s*[:=]?\s*([0-9a-f]{40})\b/i,
	)?.[1];
	const transcriptPrRef = transcript?.match(
		/https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/i,
	)?.[0];
	const repoCommitSha =
		stringFromPayload(meta.repoCommitSha) ??
		stringFromPayload(meta.commitSha) ??
		stringFromPayload(meta.commit_sha) ??
		transcriptRepoCommit ??
		null;
	const prRef =
		stringFromPayload(meta.prRef) ??
		stringFromPayload(meta.prUrl) ??
		stringFromPayload(meta.pullRequestUrl) ??
		transcriptPrRef ??
		null;
	const rationaleRef = stringFromPayload(meta.rationaleRef) ?? null;
	const artifactRefs: string[] = [];
	// Match the liveness reader's first-path-segment rule. Every run emits its
	// own turn_summary; that bookkeeping cannot prove the run executed its task.
	const proofTranscript =
		transcript
			?.replace(/\[artifact:([^\]]+)\]/g, (marker, label: string) =>
				label.trim().split("/", 1)[0] === "turn_summary" ? "" : marker,
			)
			?.trim() || null;
	if (transcript) {
		const artifactMatches = transcript.matchAll(/\[artifact:([^\]]+)\]/g);
		for (const m of artifactMatches) {
			const name = m[1]?.trim();
			if (name && name.split("/", 1)[0] !== "turn_summary")
				artifactRefs.push(name);
		}
	}
	// Discovery stall: the run CALLED tools but produced NO execution evidence
	// (only discovery/meta calls). Its transcript — even a "Completed N actions"
	// stub — is not proof of task completion. Answer-only runs (toolCallCount 0)
	// and fail-soft reads (liveness null) are NOT stalls. Nor is a run with an
	// UNCLASSIFIED tool call (a `step.completed` tally the `tool.started` events
	// didn't cover — a ledger blind spot). That is UNKNOWN evidence: accepting the
	// transcript would turn missing observability into an automatic success.
	const unknownEvidence =
		input.liveness != null &&
		input.liveness.toolCallCount > 0 &&
		!input.liveness.hasExecutionEvidence &&
		input.liveness.hasUnclassifiedToolCall;
	const discoveryStall =
		input.liveness != null &&
		input.liveness.toolCallCount > 0 &&
		!input.liveness.hasExecutionEvidence &&
		!input.liveness.hasUnclassifiedToolCall;
	const reportsNonCompletion =
		Boolean(input.stopReason) ||
		(transcript !== null &&
			/(?:^|\n)\s*(?:\*{0,2}Partial result\b|Outcome:\s*needs_follow_up\b|\[Turn stopped early:|\[partial-result\])/im.test(
				transcript,
			)) ||
		// A terminal refusal is an explicit non-completion report even when
		// liveness could not be read. Match status lines, not incidental mentions
		// of a blocked request in an otherwise successful explanatory answer.
		(transcript !== null &&
			/(?:^|\n)(?:[\s#*>`🔴⛔❌]|⚠\uFE0F?)*(?:(?:Status|Outcome):\s*[*`]*\s*)?(?:Blocked\b|(?:403\s+)?Forbidden\b|Execution\s+(?:blocked|denied)\b)/imu.test(
				transcript,
			));
	// Empty-assistant guard: a transcript that is only whitespace, or that the
	// child produced as an empty assistant message, is NOT proof. Explicit
	// runtime early-stop markers (budget/step ceilings) are partial output, not
	// completion proof, even when earlier tool calls left an inspectable trace.
	const transcriptIsProof =
		proofTranscript !== null &&
		proofTranscript.toLowerCase() !== "empty_assistant_message" &&
		!discoveryStall &&
		!unknownEvidence &&
		!reportsNonCompletion;
	const hasHardProof =
		repoCommitSha !== null ||
		prRef !== null ||
		rationaleRef !== null ||
		artifactRefs.length > 0;
	const hasProof = !reportsNonCompletion && (hasHardProof || transcriptIsProof);
	return {
		hasProof,
		evidenceState: hasProof
			? "verified"
			: unknownEvidence
				? "unknown"
				: "missing",
		terminalExecutionSucceeded:
			input.liveness?.hasTerminalExecutionEvidence === true,
		repoCommitSha,
		prRef,
		artifactRefs,
		rationaleRef,
		transcript,
	};
}

export async function readDelegatedChildSteeringProof(
	context: BaseContext,
	input: {
		delegatedTediId: string;
		metadata: Record<string, unknown>;
		organizationId: string;
		row: KernelRuntimeRun;
	},
): Promise<DelegationSteeringProofRefs | null> {
	const steerResult = nonNullRecord(input.metadata.delegatedChildSteerResult);
	const steerRunId =
		stringFromPayload(steerResult?.childRunId) ??
		delegatedChildSteerRunId(input.row);
	if (!steerRunId) return null;
	const fallbackTranscript = stringFromPayload(steerResult?.preview);
	let transcript = fallbackTranscript ?? null;
	let liveness: ChildRunLiveness | null = null;
	try {
		const result = await readChildRunResultAndLiveness(context, {
			tediId: input.delegatedTediId,
			runId: steerRunId,
			organizationId: input.organizationId,
		});
		transcript = result.transcript ?? fallbackTranscript ?? null;
		liveness = result.liveness;
	} catch (error) {
		console.warn("[kernelRuntime] read delegated steering proof failed", {
			childRunId: steerRunId,
			error: safeExceptionTopology(error),
		});
	}
	const proof = extractDelegationProofRefs({
		metadata: steerResult ?? {},
		transcript,
		liveness,
	});
	return {
		childRunId: steerRunId,
		hasProof: proof.hasProof,
		latestEventAt: stringFromPayload(steerResult?.latestEventAt) ?? null,
		latestEventKind: stringFromPayload(steerResult?.latestEventKind) ?? null,
		status: stringFromPayload(steerResult?.status) ?? null,
		terminalAt: stringFromPayload(steerResult?.terminalAt) ?? null,
		transcript: proof.transcript,
	};
}

export function delegationCompletionProofBody(input: {
	childRunId: string;
	proof: DelegationProofRefs;
}): string {
	const refs: string[] = [];
	if (input.proof.repoCommitSha) {
		refs.push(`repo_commit ${input.proof.repoCommitSha}`);
	}
	if (input.proof.prRef) refs.push(`PR ${input.proof.prRef}`);
	if (input.proof.rationaleRef) {
		refs.push(`rationale ${input.proof.rationaleRef}`);
	}
	for (const ref of input.proof.artifactRefs) refs.push(`artifact ${ref}`);
	if (refs.length === 0) refs.push(`child_run ${input.childRunId}`);
	return `Delegated tedi reported completion. Result references: ${refs.join("; ")}. Exact output remains in the child-run trace.`;
}

export type DelegationFeedOutcome =
	| "succeeded"
	| "blocked"
	| "partial"
	| "unverified"
	| "failed"
	| "no_output"
	| "never_dispatched"
	| "cancelled";

/**
 * The plain-English Activity headline for a delegation outcome: the tedi and
 * the task by name, never an outcome code or an id.
 */
export function delegationFeedSentence(
	outcome: DelegationFeedOutcome,
	tediName: string,
	taskTitle: string,
): string {
	const task = `“${taskTitle.trim().slice(0, 120)}”`;
	switch (outcome) {
		case "succeeded":
			return `${tediName} finished ${task}.`;
		case "blocked":
			return `${tediName} could not start ${task} because something it needs is missing.`;
		case "partial":
			return `${tediName} finished part of ${task} and needs you to check the rest.`;
		case "unverified":
			return `${tediName} says ${task} is done but did not show the check passing, so it needs another look.`;
		case "failed":
			return `${tediName} could not finish ${task}.`;
		case "no_output":
			return `${tediName} stopped ${task} before producing anything.`;
		case "never_dispatched":
			return `${task} never reached ${tediName}, so it needs to be sent again.`;
		case "cancelled":
			return `${tediName} stopped working on ${task} because it was cancelled.`;
	}
}

import type { FacetWorkflowTurnInput } from "./chat-turn-input";
import type { ComputerExecutionWakeRecord } from "./computer-execution-wake";

export function failComputerContinuation(reason: string): never {
	throw new Error(`computer_continuation_failed: ${reason}`);
}

export function computerSegmentNumber(input: FacetWorkflowTurnInput): number {
	const segment = input.computerContinuation ?? 0;
	if (!Number.isSafeInteger(segment) || segment < 0 || segment > 128)
		failComputerContinuation("invalid segment");
	return segment;
}

/** The original request and authority cannot change when a workflow resumes. */
export function computerContinuationIdentity(
	input: FacetWorkflowTurnInput,
): string {
	return JSON.stringify([
		input.runId,
		input.workItemId,
		input.homeRunId,
		input.sessionKey,
		input.conversationId,
		input.userText,
		input.userTs,
		input.clientRequestId,
		input.traceId,
		input.executionSurface,
		input.authorityEnvelope,
		input.authorityMode,
		input.operatorConsent,
		input.trustedInstructionOrigin,
		input.learningMode,
		input.agentName,
		...(input.repositoryMode ? [input.repositoryMode] : []),
		...(input.capabilityPlan ? [input.capabilityPlan] : []),
	]);
}

export function assertComputerSegmentExecution(
	input: FacetWorkflowTurnInput,
	record: ComputerExecutionWakeRecord | undefined,
	segment: number,
): asserts record is ComputerExecutionWakeRecord {
	if (
		!record ||
		record.launchedByRunId !== input.runId ||
		record.workItemId !== input.workItemId ||
		record.homeRunId !== input.homeRunId ||
		record.sessionKey !== input.sessionKey ||
		record.computerContinuation !== segment
	)
		failComputerContinuation(
			"execution does not belong to this run and segment",
		);
}

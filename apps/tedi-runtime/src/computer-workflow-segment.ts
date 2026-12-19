import type { FacetWorkflowTurnResult } from "./chat-turn-input";
import type { FacetTurnUsage } from "./step-telemetry";

export interface ComputerWorkflowSegmentResult extends FacetWorkflowTurnResult {
	facetUsage?: FacetTurnUsage;
	suppressMemoryEffects?: boolean;
	failureReason?: string;
}

export const computerSegmentKey = (runId: string, segment: number) =>
	`computer-continuation-segment:${JSON.stringify([runId, segment])}`;

export function hasPendingComputerExecutions(result: unknown): boolean {
	return (
		typeof result === "object" &&
		result !== null &&
		"pendingComputerExecutions" in result &&
		Array.isArray(result.pendingComputerExecutions) &&
		result.pendingComputerExecutions.length > 0
	);
}

/** Waiting may lack prose; it must never hide a real facet/provider failure. */
export function canWaitWithoutAssistant(input: {
	failureReason: string | null;
	turnError: string | null;
	pendingComputer: boolean;
}): boolean {
	return (
		input.pendingComputer &&
		!input.turnError &&
		input.failureReason === "empty_assistant_message"
	);
}

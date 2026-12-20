import type { WorkAttemptStepKind } from "@tedix/api-contract/schemas/work-attempt-steps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { scrubText } from "@tedix/context-core/trace-safety";

/** One line of a run's log, as people watching the task see it. */
export interface LaneStep {
	kind: WorkAttemptStepKind;
	text: string;
	/** Only on a question: the short answers the agent offers. */
	choices?: string[];
}

export type StepAdder = (kind: LaneStep["kind"], text: string) => void;

/** Reads one native event through the agent's `stepParser` trait. */
export type AgentStepParser = (
	event: Record<string, unknown>,
	steps: LaneStep[],
	add: StepAdder,
) => LaneStep[];

export const STEP_TEXT_LIMIT = 500;
export const COMMAND_LIMIT = 300;

/** Step text is masked for secret shapes and bounded; it is never reviewed. */
export function stepText(value: unknown, limit = STEP_TEXT_LIMIT): string {
	return typeof value === "string"
		? scrubText(value).trim().slice(0, limit)
		: "";
}

export function errorMessageText(value: unknown): string {
	if (typeof value === "string") return stepText(value, COMMAND_LIMIT);
	if (!isRecord(value)) return "";
	if (typeof value.message === "string")
		return stepText(value.message, COMMAND_LIMIT);
	if (isRecord(value.data) && typeof value.data.message === "string")
		return stepText(value.data.message, COMMAND_LIMIT);
	if (typeof value.name === "string")
		return stepText(value.name, COMMAND_LIMIT);
	return "";
}

export function fileTargetPath(
	input: Record<string, unknown> | undefined,
): string {
	if (!input) return "";
	return stepText(input.filePath ?? input.file_path ?? input.path);
}

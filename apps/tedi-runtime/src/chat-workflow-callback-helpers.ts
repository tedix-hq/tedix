import type { WorkflowDispatchContext } from "./workflow-start-watchdog";

/** WebSocket frame for ChatTurnWorkflow callbacks. Native ACP uses its own stream. */
export function workflowEvent(
	name: string,
	payload: unknown,
	seq?: number,
): { type: "event"; event: string; payload: unknown; seq?: number } {
	const frame: {
		type: "event";
		event: string;
		payload: unknown;
		seq?: number;
	} = { type: "event", event: name, payload };
	if (seq !== undefined) frame.seq = seq;
	return frame;
}

export function workflowDispatchAfterErrorCallback(
	context: WorkflowDispatchContext,
	error: string,
): WorkflowDispatchContext {
	return {
		...context,
		latestAttemptError: error,
		errorCallbackCount: (context.errorCallbackCount ?? 0) + 1,
	};
}

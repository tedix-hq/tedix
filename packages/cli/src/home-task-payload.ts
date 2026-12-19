import type { McpTaskState } from "@tedix/mcp-shared/tasks";

export function homePayloadFromTask(
	state: McpTaskState,
): Record<string, unknown> {
	const status =
		state.status === "working"
			? "running"
			: state.status === "input_required"
				? "requires_approval"
				: state.status === "cancelled"
					? "canceled"
					: state.status;
	return {
		run: {
			id: state.taskId,
			status,
			...(state.statusMessage
				? { progress: { label: state.statusMessage } }
				: {}),
		},
		mcpTask: state,
	};
}

import { McpTaskError, type McpTaskHandlers } from "@tedix/mcp-shared/tasks";

/** Probe only live-selected organizations; never retry a mutation in another org. */
export function buildSelectedOrganizationTaskHandlers(
	handlers: McpTaskHandlers[],
): McpTaskHandlers {
	async function locate(taskId: string) {
		for (const handler of handlers) {
			try {
				return { handler, state: await handler.get({ taskId }) };
			} catch (error) {
				if (
					!(error instanceof McpTaskError) ||
					error.code !== -32_602 ||
					error.message !== "Task not found"
				)
					throw error;
			}
		}
		throw McpTaskError.notFound(taskId);
	}
	return {
		async get({ taskId }) {
			return (await locate(taskId)).state;
		},
		async update(input) {
			return (await locate(input.taskId)).handler.update(input);
		},
		async cancel(input) {
			return (await locate(input.taskId)).handler.cancel(input);
		},
	};
}

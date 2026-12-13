import type {
	JSONRPCMessage,
	JSONRPCRequest,
} from "@modelcontextprotocol/server";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_TASKS_EXTENSION, clientDeclaresFormElicitation } from "./protocol";
import { ERR_MISSING_REQUIRED_CLIENT_CAPABILITY } from "./transport-protocol";
import { McpTaskError, clientSupportsTasks } from "./tasks";
import type { StatelessMcpTransportContext } from "./transport-internal";

/**
 * Tasks polling requires the same explicit extension declaration as task
 * creation. Missing client capabilities do not opt a caller into tasks.
 */
export async function handleTaskRequest(
	transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
): Promise<JSONRPCMessage> {
	if (!transport.taskHandlers) {
		return taskError(
			transport,
			request,
			-32_601,
			`Method not found: ${request.method}`,
		);
	}

	const params = isRecord(request.params) ? request.params : {};
	if (!clientSupportsTasks(params._meta)) {
		return taskError(
			transport,
			request,
			ERR_MISSING_REQUIRED_CLIENT_CAPABILITY,
			`Missing required client capability: ${MCP_TASKS_EXTENSION}`,
			{
				requiredCapabilities: {
					extensions: { [MCP_TASKS_EXTENSION]: {} },
				},
			},
		);
	}

	try {
		if (request.method === "tasks/get") {
			const taskId = requiredTaskId(transport, request);
			const task = await transport.taskHandlers.get({ taskId });
			if (
				!clientDeclaresFormElicitation(params._meta) &&
				Object.values(task.inputRequests ?? {}).some(
					(input) =>
						isRecord(input) &&
						input.method === "elicitation/create" &&
						isRecord(input.params) &&
						(input.params.mode === undefined || input.params.mode === "form"),
				)
			) {
				return taskError(
					transport,
					request,
					ERR_MISSING_REQUIRED_CLIENT_CAPABILITY,
					"This task is waiting for approval. Use a client that supports form elicitation or review the approval in Tedix OS.",
					{ requiredCapabilities: { elicitation: { form: {} } } },
				);
			}
			return taskResult(transport, request, {
				resultType: "complete",
				...task,
			});
		}

		if (request.method === "tasks/update") {
			const taskId = requiredTaskId(transport, request);
			const params = isRecord(request.params) ? request.params : {};
			const inputResponses = isRecord(params.inputResponses)
				? params.inputResponses
				: undefined;
			if (!inputResponses) {
				throw new McpTaskError(
					-32_602,
					"Invalid params: inputResponses is required",
				);
			}
			await transport.taskHandlers.update({
				taskId,
				inputResponses,
			});
			return taskResult(transport, request, { resultType: "complete" });
		}

		if (request.method === "tasks/cancel") {
			const taskId = requiredTaskId(transport, request);
			await transport.taskHandlers.cancel({ taskId });
			return taskResult(transport, request, { resultType: "complete" });
		}

		return taskError(
			transport,
			request,
			-32_601,
			`Method not found: ${request.method}`,
		);
	} catch (error) {
		if (error instanceof McpTaskError) {
			return taskError(
				transport,
				request,
				error.code,
				error.message,
				error.data,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		return taskError(transport, request, -32_603, message);
	}
}

export function requiredTaskId(
	_transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
): string {
	const params = isRecord(request.params) ? request.params : {};
	if (typeof params.taskId !== "string" || params.taskId.length === 0) {
		throw new McpTaskError(-32_602, "Invalid params: taskId is required");
	}
	return params.taskId;
}

export function taskResult(
	_transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
	result: Record<string, unknown>,
): JSONRPCMessage {
	return { jsonrpc: "2.0", id: request.id, result };
}

export function taskError(
	_transport: StatelessMcpTransportContext,
	request: JSONRPCRequest,
	code: number,
	message: string,
	data?: Record<string, unknown>,
): JSONRPCMessage {
	return {
		jsonrpc: "2.0",
		id: request.id,
		error: { code, message, ...(data ? { data } : {}) },
	};
}

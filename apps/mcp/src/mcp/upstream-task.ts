/**
 * Upstream MCP Tasks pass-through (`io.modelcontextprotocol/tasks`).
 *
 * A task-capable upstream may answer `tools/call` with a CreateTaskResult —
 * either the spec envelope (`{task: {taskId, status, ...}}`) or the Tedix
 * dialect (`{resultType: "task", taskId, ...}`). The gateway hands the caller
 * its own `upstream-<uuid>` task id and persists a routing row in the
 * `mcp_tasks` store mapping it to the upstream URL, the upstream task id, the
 * serving tool, and the credential owner the call resolved. The upstream id
 * never reaches the caller.
 *
 * Every `tasks/get`, `tasks/update` and `tasks/cancel` re-checks the caller's
 * access before touching the upstream: the org and subject boundary from the
 * routing row (a user-created task is invisible to other subjects), then the
 * credential leg is re-resolved exactly as a fresh `tools/call` would —
 * connection credentials go through the vault fetch (revocation and rotation
 * apply at once) and must still select the stored credential owner; org
 * tool-gateway policy, managed-MCP auth and service bindings are re-resolved
 * the same way. No token is stored on the row.
 */

import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { sanitizeUntrustedValue } from "@tedix/mcp-shared/content-sanitize";
import { McpTaskError, type McpTaskState } from "@tedix/mcp-shared/tasks";
import { optionalString } from "@tedix/worker-kit/text";
import { redactByPaths } from "./handlers/path-utils";
import { readToolConfigExtension } from "./tool-config-extensions";
import { upstreamTaskCallTarget } from "./upstream-task-call";
import { taskStatus } from "./upstream-task-ids";
import {
	readUpstreamTaskRoute,
	UPSTREAM_TASK_POLL_INTERVAL_MS,
	type UpstreamTaskHandlerInput,
} from "./upstream-task-links";
import type { UpstreamTaskMethod } from "./upstream-task-client";

const UPSTREAM_TASK_TIMEOUT_MS = 10_000;
const MAX_UPSTREAM_TASK_MESSAGE_LENGTH = 2_000;

function taskOutcomeError(
	taskId: string,
	outcome: {
		status: number;
		error: string;
		errorCode?: number;
		errorData?: unknown;
	},
): McpTaskError {
	if (outcome.status === 404 || outcome.errorCode === -32_602) {
		return McpTaskError.notFound(taskId);
	}
	if (typeof outcome.errorCode === "number") {
		return new McpTaskError(outcome.errorCode, outcome.error, {
			taskId,
			...(outcome.errorData !== undefined
				? { upstream: outcome.errorData }
				: {}),
		});
	}
	return new McpTaskError(
		-32_603,
		`Upstream task request failed: ${outcome.error}`,
		{ taskId },
	);
}

/**
 * Map an upstream `tasks/get` result to gateway task state, translating both
 * dialects (spec `ttl`/`pollInterval` and the Tedix `ttlMs`/`pollIntervalMs`
 * envelope) and replacing the upstream id with the gateway-owned one.
 */
export function upstreamTaskResultToState(
	taskId: string,
	result: Record<string, unknown>,
): McpTaskState {
	const record =
		isRecord(result.task) && typeof result.task.taskId === "string"
			? result.task
			: result;
	const status = taskStatus(record.status);
	const createdAt =
		optionalString(record.createdAt) ?? new Date().toISOString();
	const ttl =
		record.ttlMs === null || typeof record.ttlMs === "number"
			? (record.ttlMs as number | null)
			: record.ttl === null || typeof record.ttl === "number"
				? (record.ttl as number | null)
				: null;
	const state: McpTaskState = {
		taskId,
		status,
		createdAt,
		lastUpdatedAt: optionalString(record.lastUpdatedAt) ?? createdAt,
		ttlMs: ttl !== null && Number.isFinite(ttl) && ttl >= 0 ? ttl : null,
	};
	if (typeof record.statusMessage === "string") {
		state.statusMessage = record.statusMessage.slice(
			0,
			MAX_UPSTREAM_TASK_MESSAGE_LENGTH,
		);
	}
	if (status === "working" || status === "input_required") {
		const pollInterval =
			typeof record.pollIntervalMs === "number"
				? record.pollIntervalMs
				: typeof record.pollInterval === "number"
					? record.pollInterval
					: UPSTREAM_TASK_POLL_INTERVAL_MS;
		state.pollIntervalMs = Number.isFinite(pollInterval)
			? Math.min(60_000, Math.max(1_000, pollInterval))
			: UPSTREAM_TASK_POLL_INTERVAL_MS;
	}
	if (status === "input_required" && isRecord(record.inputRequests)) {
		state.inputRequests = record.inputRequests;
	}
	if (status === "completed" && isRecord(record.result)) {
		state.result = record.result;
	}
	if (status === "failed") {
		const error = isRecord(record.error) ? record.error : null;
		state.error = {
			code: typeof error?.code === "number" ? error.code : -32_603,
			message:
				typeof error?.message === "string"
					? error.message.slice(0, MAX_UPSTREAM_TASK_MESSAGE_LENGTH)
					: "Upstream task failed",
			...(error && "data" in error ? { data: error.data } : {}),
		};
	}
	return state;
}

async function callUpstreamTask(
	input: UpstreamTaskHandlerInput,
	taskId: string,
	method: UpstreamTaskMethod,
	extraParams?: Record<string, unknown>,
): Promise<{ result: Record<string, unknown>; config: ToolConfig }> {
	const { route, config } = await readUpstreamTaskRoute(input, taskId);
	const { url, headers, fetcher, modernOnly } = await upstreamTaskCallTarget(
		input,
		route,
		config,
		taskId,
	);
	// The SDK client stays off the Worker startup path, as in
	// handler-mcp-transport.
	const { callUpstreamMcpTask } = await import("./upstream-task-client");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), UPSTREAM_TASK_TIMEOUT_MS);
	try {
		const outcome = await callUpstreamMcpTask(
			{
				url,
				fetcher,
				headers,
				modernOnly,
				signal: controller.signal,
				timeoutMs: UPSTREAM_TASK_TIMEOUT_MS,
			},
			method,
			{ taskId: route.upstreamTaskId, ...extraParams },
		);
		if (!outcome.ok) throw taskOutcomeError(taskId, outcome);
		return { result: outcome.result, config };
	} finally {
		clearTimeout(timer);
	}
}

/** `tasks/get` for a gateway `upstream-<uuid>` id. */
export async function getUpstreamTaskState(
	input: UpstreamTaskHandlerInput,
	taskId: string,
): Promise<McpTaskState> {
	const { result, config } = await callUpstreamTask(input, taskId, "tasks/get");
	const state = upstreamTaskResultToState(taskId, result);
	if (state.result) {
		state.result = sanitizeUntrustedValue(state.result) as Record<
			string,
			unknown
		>;
		// Mask after sanitizing so HTML stripping leaves the <redacted> marker intact.
		redactByPaths(
			state.result,
			readToolConfigExtension(config, "responseRedact"),
		);
	}
	return state;
}

/** `tasks/update` (MRTR input responses) for a gateway task id. */
export async function updateUpstreamTaskInput(
	input: UpstreamTaskHandlerInput,
	taskId: string,
	inputResponses: Record<string, unknown>,
): Promise<void> {
	await callUpstreamTask(input, taskId, "tasks/update", { inputResponses });
}

/** `tasks/cancel` for a gateway task id. */
export async function cancelUpstreamTask(
	input: UpstreamTaskHandlerInput,
	taskId: string,
): Promise<void> {
	await callUpstreamTask(input, taskId, "tasks/cancel");
}

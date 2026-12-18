import { isRecord } from "@tedix/api-contract/utils/is-record";
import { boundMcpResponse } from "@tedix/mcp-shared/bounded-mcp-response";
import { callApiRpc } from "../lib/rpc";
import type {
	CapturedCaller,
	GenericTaskExecConfig,
} from "../mcp/generic-task-store";
import { getByPath } from "../mcp/handlers/path-utils";
import { buildQueryString } from "../mcp/utils/query-params";
import { materializeRestRoute } from "../mcp/utils/rest-route";
import {
	confirmActiveMembership,
	replayHeaders,
} from "./generic-task-authority";
import {
	isTerminalTaskStatus,
	loadTaskForDispatch,
	type DispatchOutcome,
	type JsonRpcErrorObject,
	type TaskKey,
} from "./generic-task-workflow-store";

const MISSING_CONFIG_ERROR: JsonRpcErrorObject = {
	code: -32_603,
	message:
		"Generic async task is missing the execution-config snapshot; cannot dispatch out-of-band.",
};

const TASK_ORG_ERROR: JsonRpcErrorObject = {
	code: -32_603,
	message:
		"The background task and caller must belong to the same organization.",
};

const AUTHORITY_REVOKED_ERROR: JsonRpcErrorObject = {
	code: -32_603,
	message:
		"Caller authority could not be re-confirmed at dispatch time (membership not active); refusing to dispatch (fail closed).",
};

const DISPATCH_TIMEOUT_MS = 60_000;
const MAX_REST_RESULT_BYTES = 512 * 1024;

/** Dispatch-boundary audit for a detached workflow with no MCP request context. */
function emitDispatchAudit(
	phase: "start" | "terminal",
	fields: {
		taskId: string;
		toolName?: string;
		orgId: string;
		caller: CapturedCaller | undefined;
		outcome?: "completed" | "failed" | "cancelled";
		errorCode?: number;
	},
): void {
	const { caller } = fields;
	const kernel = caller?.kernel === true;
	const actorType = caller?.tediId
		? "tedi"
		: kernel
			? "kernel"
			: caller?.userId
				? "user"
				: (caller?.authType ?? "service");
	console.log(
		JSON.stringify({
			source: "generic-tasks-workflow",
			event: "dispatch",
			phase,
			taskId: fields.taskId,
			toolName: fields.toolName ?? null,
			organizationId: fields.orgId,
			actorType,
			userId: caller?.userId || null,
			tediId: caller?.tediId || null,
			kernel,
			...(fields.outcome ? { outcome: fields.outcome } : {}),
			...(typeof fields.errorCode === "number"
				? { errorCode: fields.errorCode }
				: {}),
		}),
	);
}

export async function dispatchGenericTask(
	env: CloudflareEnv,
	task: TaskKey,
): Promise<DispatchOutcome> {
	// A prior run may have finished this task, or the row may have expired.
	const row = await loadTaskForDispatch(env, task);
	if (!row || isTerminalTaskStatus(row.status)) return { kind: "noop" };
	if (row.cancelRequestedAt) return { kind: "cancelled" };

	const snapshot = isRecord(row.inputRequests) ? row.inputRequests : {};
	const inputArgs = isRecord(snapshot.input) ? snapshot.input : {};
	const execConfig = isRecord(snapshot.execConfig)
		? (snapshot.execConfig as GenericTaskExecConfig)
		: undefined;
	const caller = isRecord(snapshot.caller)
		? (snapshot.caller as CapturedCaller)
		: undefined;
	const { taskId } = task;
	const { orgId } = row;
	const toolName = typeof row.toolName === "string" ? row.toolName : undefined;
	const auditFields = { taskId, toolName, orgId, caller };

	if (
		!orgId ||
		(caller?.organizationId !== undefined && caller.organizationId !== orgId)
	) {
		emitDispatchAudit("terminal", {
			...auditFields,
			outcome: "failed",
			errorCode: TASK_ORG_ERROR.code,
		});
		return { kind: "failed", error: TASK_ORG_ERROR };
	}

	emitDispatchAudit("start", auditFields);
	const result = await runTool(
		env,
		taskId,
		orgId,
		inputArgs,
		execConfig,
		caller,
	);
	emitDispatchAudit("terminal", {
		...auditFields,
		outcome: result.ok ? "completed" : "failed",
		...(result.ok ? {} : { errorCode: result.error.code }),
	});
	return result.ok
		? { kind: "completed", result: result.result }
		: { kind: "failed", error: result.error };
}

/** Dispatch RPC or REST against apps/api using the captured identity. */
async function runTool(
	env: CloudflareEnv,
	taskId: string,
	orgId: string,
	inputArgs: Record<string, unknown>,
	execConfig: GenericTaskExecConfig | undefined,
	caller: CapturedCaller | undefined,
): Promise<
	| { ok: true; result: Record<string, unknown> }
	| { ok: false; error: JsonRpcErrorObject }
> {
	if (!execConfig?.endpoint) {
		return { ok: false, error: MISSING_CONFIG_ERROR };
	}
	const transport = execConfig.transport ?? "rpc";
	if (transport !== "rpc" && transport !== "rest") {
		return {
			ok: false,
			error: {
				code: -32_601,
				message: `Generic async execution does not support the "${transport}" transport from a detached Workflow (needs live ServerContext credential injection). Do not mark this tool _asyncTask. The mcp_tasks lifecycle terminated cleanly.`,
			},
		};
	}

	const baseUrl = "https://api";

	// A revoked user may still have an org-scoped credential. Re-check active
	// membership before dispatch; apps/api remains authoritative if the check
	// itself is unavailable. Tedi callers use the tedi credential path.
	if (caller?.userId && !caller.tediId) {
		const confirmed = await confirmActiveMembership(env, orgId, caller);
		if (confirmed === false) {
			return { ok: false, error: AUTHORITY_REVOKED_ERROR };
		}
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...replayHeaders(orgId, caller, execConfig.endpoint),
		// Stable across retries so upstream can deduplicate dispatches.
		"Idempotency-Key": taskId,
		"X-Idempotency-Key": taskId,
	};

	try {
		let status: number;
		let data: unknown;
		if (transport === "rest") {
			const fetcher = env.API_SERVICE.fetch.bind(env.API_SERVICE);
			const method = execConfig.method ?? "POST";
			const route = materializeRestRoute(execConfig.endpoint, inputArgs);
			const queryString =
				method === "GET" ? buildQueryString(route.params) : "";
			const url = `${baseUrl}/v1/${route.endpoint}${queryString ? `?${queryString}` : ""}`;
			const upstream = await fetcher(url, {
				method,
				headers,
				body: method === "GET" ? undefined : JSON.stringify(route.params),
				signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
			});
			const response = await boundMcpResponse(upstream);
			status = response.status;
			const contentType = response.headers.get("content-type") ?? "";
			data = contentType.includes("application/json")
				? await response.json()
				: await response.text();
		} else {
			const result = await callApiRpc(env, execConfig.endpoint, inputArgs, {
				headers,
				timeoutMs: DISPATCH_TIMEOUT_MS,
			});
			status = result.status;
			data = { json: result.data };
		}

		if (status >= 400) {
			return {
				ok: false,
				error: {
					code: -32_603,
					message: `Upstream tool dispatch failed (${status}).`,
					data: { status },
				},
			};
		}

		const responsePath =
			execConfig.responsePath ?? (transport === "rpc" ? "json" : undefined);
		if (responsePath && isRecord(data)) {
			data = getByPath(data, responsePath) ?? data;
		}

		const result = {
			content: [
				{
					type: "text",
					text: typeof data === "string" ? data : JSON.stringify(data ?? null),
				},
			],
			structuredContent: data ?? null,
		};
		// Count both representations and JSON escaping before the Workflow
		// checkpoints dispatch or writes the result to the task row.
		if (
			transport === "rest" &&
			new TextEncoder().encode(JSON.stringify(result)).byteLength >
				MAX_REST_RESULT_BYTES
		) {
			return {
				ok: false,
				error: {
					code: -32_603,
					message: `Tool dispatch result too large (limit: ${MAX_REST_RESULT_BYTES} bytes).`,
				},
			};
		}
		return { ok: true, result };
	} catch (error) {
		if (
			error instanceof DOMException &&
			(error.name === "AbortError" || error.name === "TimeoutError")
		) {
			return {
				ok: false,
				error: {
					code: -32_603,
					message: `Tool dispatch timed out after ${DISPATCH_TIMEOUT_MS}ms.`,
				},
			};
		}
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, error: { code: -32_603, message } };
	}
}

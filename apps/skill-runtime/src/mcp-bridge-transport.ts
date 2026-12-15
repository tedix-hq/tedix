import { isRecord } from "@tedix/api-contract/utils/is-record";
import { collectBoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import { buildMcpParamHeaders } from "@tedix/mcp-shared/mcp-param-headers";
import { pollMcpTask } from "@tedix/mcp-shared/task-polling";
import { extractMcpTaskId } from "@tedix/mcp-shared/tasks";
import {
	McpInputRequiredError,
	McpToolError,
	stripCodeModeExecutionEnvelope,
	unwrapJsonRpcToolResult,
} from "@tedix/mcp-shared/tool-result";
import type { McpBridgeEnv, McpBridgeProps } from "./mcp-bridge";
import {
	MCP_BRIDGE_TIMEOUT_MS,
	McpCodeModeMethodNotFoundError,
	McpUpstreamError,
	McpUpstreamTimeoutError,
	isHeaderMismatch,
} from "./mcp-bridge-errors";
import {
	buildCodeModeCallSource,
	buildModernMcpBridgeRequest,
	extractPendingTediTaskId,
	resolveCodeModeNamespace,
} from "./mcp-bridge-utils";
import {
	McpUpstreamResponseTooLargeError,
	readBoundedMcpResponseText,
	unwrapMcpResponseBody,
} from "./mcp-response-reader";

export interface McpToolCallParams {
	name: string;
	arguments: unknown;
	_meta?: Record<string, unknown>;
}

/**
 * `tasks/get` failures on an accepted tedi turn that do not end the turn: a
 * read deadline, a lost service-binding request, or a 429/5xx event read.
 * The bare listEvents form comes from MCP workers that predate the status
 * suffix, so its status is unknown. A 4xx with a status stays final.
 */
const TRANSIENT_TEDI_TASK_READ_ERROR =
	/^MCP error -32603: cognitive runtime (?:request timed out after \d+ms|request failed: .*|listEvents failed(?: with status (?:429|5\d\d))?)$/s;
const MCP_BRIDGE_TOOL_LIST_MAX_PAGES = 5;

/**
 * Tool input schemas learned from a HeaderMismatch rejection, scoped to the
 * server, tool and trusted caller context used for tools/list.
 */
const mcpParamSchemas = new Map<string, Record<string, unknown>>();
const MCP_PARAM_SCHEMA_LIMIT = 500;

function unwrapJsonRpcResult(
	text: string,
	contentType: string | null,
): unknown {
	const body = unwrapMcpResponseBody(text, contentType);
	const parsed = JSON.parse(body) as {
		result?: unknown;
		error?: { code?: number; message?: string };
	};
	if (parsed.error) {
		throw new Error(
			`MCP error ${parsed.error.code ?? "unknown"}: ${
				parsed.error.message ?? "unknown"
			}`,
		);
	}
	return parsed.result !== undefined ? parsed.result : parsed;
}

/** Send and decode MCP requests for one authorized workflow call. */
export function createMcpBridgeTransport({
	env,
	props,
	namespace,
	method,
	upstreamMethod,
	resolvedSlug,
	params,
	headers,
	expectedTediRunId,
	recordTask,
}: {
	env: McpBridgeEnv;
	props: McpBridgeProps;
	namespace: string;
	method: string;
	upstreamMethod: string;
	resolvedSlug: string;
	params: McpToolCallParams;
	headers: Record<string, string>;
	expectedTediRunId?: string;
	recordTask: (result: unknown, expectedRunId?: string) => Promise<void>;
}) {
	const url = `https://${resolvedSlug}.${props.mcpBaseHost}/mcp`;

	// SEP-2243: a tool whose schema binds arguments to headers needs them mirrored.
	let paramHeaders: Record<string, string> = {};
	const postJsonRpc = async (
		body: unknown,
		targetUrl: string = url,
		pendingTediTaskId?: string,
	) => {
		const modernRequest = buildModernMcpBridgeRequest(body);
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), MCP_BRIDGE_TIMEOUT_MS);
		try {
			const res = await env.MCP_SERVICE.fetch(targetUrl, {
				method: "POST",
				headers: {
					...headers,
					...paramHeaders,
					...modernRequest.headers,
					...(pendingTediTaskId
						? { "X-Tedix-Workflow-Tedi-Task-Id": pendingTediTaskId }
						: {}),
				},
				body: JSON.stringify(modernRequest.body),
				signal: controller.signal,
			});
			const text = await readBoundedMcpResponseText(res);
			if (!res.ok) {
				throw new McpUpstreamError(res.status, text);
			}
			return {
				text,
				contentType: res.headers.get("content-type"),
			};
		} catch (error) {
			if (
				controller.signal.aborted &&
				!(error instanceof McpUpstreamResponseTooLargeError)
			) {
				throw new McpUpstreamTimeoutError(namespace, method, targetUrl);
			}
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	};

	const buildCallBody = (name: string) => ({
		jsonrpc: "2.0" as const,
		id: crypto.randomUUID(),
		method: "tools/call",
		params: {
			...params,
			name,
		},
	});

	// MCP 2026-07-28 Tasks (client side, shared detection with mcp-client-core).
	// Await a task-bearing tool result to a terminal state over the same
	// MCP_SERVICE transport, then unwrap the terminal result as if the tool had
	// returned synchronously. Two cases feed this (see invokeTool):
	//  - a protocol-native `resultType: "task"` result (config-driven
	//    `_asyncTask` tools) — the answer only arrives via `tasks/get`;
	//  - the Tedix `task: { id }` linkage that `run_tedi_turn`/`ask` attach, but
	//    Only when the in-band reply is still pending (a settled turn keeps its
	//    in-band shape untouched). The tedi-run task's completed result inlines
	//    the assistant content (apps/mcp aggregate-task-handlers), so the awaited
	//    path returns the same `{ assistant: { content } }` shape.
	// Bounded by the same abort budget; the per-step `step.do` timeout governs.
	const awaitTaskToTerminal = async (
		taskId: string,
		name: string,
		targetUrl?: string,
	) => {
		await recordTask({ taskId }, expectedTediRunId);
		const outcome = await pollMcpTask({
			taskId,
			request: async (method, taskParams) => {
				const { text, contentType } = await postJsonRpc(
					{
						jsonrpc: "2.0" as const,
						id: crypto.randomUUID(),
						method,
						params: taskParams,
					},
					targetUrl,
					taskId.startsWith("tedi:") ? taskId : undefined,
				);
				try {
					return unwrapJsonRpcResult(text, contentType);
				} catch (error) {
					// A failed read does not cancel the already accepted durable turn.
					if (
						method === "tasks/get" &&
						taskId.startsWith("tedi:") &&
						error instanceof Error &&
						TRANSIENT_TEDI_TASK_READ_ERROR.test(error.message)
					) {
						return { taskId, status: "working" };
					}
					throw error;
				}
			},
			timeoutMs: MCP_BRIDGE_TIMEOUT_MS,
			// Each poll is a service-binding subrequest out of the workflow step's
			// budget, so this caller polls slower than the interactive clients.
			defaultIntervalMs: 1_500,
			minIntervalMs: 750,
			maxIntervalMs: 3_000,
			// A tedi run's `tedi_runtime_events` flush ASYNCHRONOUSLY, so tasks/get
			// can answer "Task not found" right after dispatch even though we hold
			// the run id. Treat it as still working for the whole call budget.
			notFoundGraceMs: MCP_BRIDGE_TIMEOUT_MS,
		});
		if (outcome.status === "completed") {
			return unwrapJsonRpcToolResult(
				JSON.stringify({ result: outcome.result }),
				name,
			);
		}
		// A terminal failure is final: re-running the step would dispatch a new
		// turn and wait again, so the runner treats these codes as permanent.
		if (outcome.status === "failed" || outcome.status === "cancelled") {
			const error = outcome.state.error;
			const detail =
				error && typeof error === "object"
					? ((error as { message?: string }).message ?? JSON.stringify(error))
					: outcome.status;
			throw new Error(
				`MCP_TASK_${outcome.status.toUpperCase()}: ${name} task ${taskId} ${outcome.status}: ${detail}`,
			);
		}
		// The bridge has no human in the loop: fail closed on pending input.
		if (outcome.status === "input_required") {
			throw new McpInputRequiredError(name);
		}
		if (taskId.startsWith("tedi:")) {
			return {
				ok: true,
				accepted: true,
				pending: true,
				assistant: null,
				task: { id: taskId, pollWith: "tasks/get" },
			};
		}
		const lastStatus =
			typeof outcome.state?.status === "string"
				? outcome.state.status
				: "pending_events";
		throw new Error(
			`MCP_TASK_TIMEOUT: ${name} task ${taskId} did not reach a terminal state within ${MCP_BRIDGE_TIMEOUT_MS}ms (last status: ${lastStatus})`,
		);
	};

	// Parse a JSON-RPC tools/call envelope down to the tool result object.
	const parseToolResult = (body: string): unknown => {
		try {
			const parsed = JSON.parse(body) as { result?: unknown };
			return parsed && typeof parsed === "object" && "result" in parsed
				? (parsed as { result?: unknown }).result
				: parsed;
		} catch {
			return null;
		}
	};

	// A pending tedi turn: `run_tedi_turn`/`ask` returned the narrow accepted
	// `{ pending, task: { id, pollWith: "tasks/get" } }` linkage but no in-band
	// assistant content yet. Settled turns retain their in-band shape.
	const pendingTurnTaskId = (
		result: unknown,
		unwrapped: unknown,
	): string | null => {
		if (!result || typeof result !== "object") return null;
		const u =
			unwrapped && typeof unwrapped === "object"
				? (unwrapped as Record<string, unknown>)
				: null;
		const asst =
			u?.assistant && typeof u.assistant === "object"
				? (u.assistant as Record<string, unknown>)
				: null;
		const hasContent =
			(typeof asst?.content === "string" && asst.content.trim().length > 0) ||
			(typeof u?.content === "string" && u.content.trim().length > 0);
		if (hasContent) return null;
		return (
			extractPendingTediTaskId(unwrapped) ??
			extractPendingTediTaskId(result) ??
			extractPendingTediTaskId(
				(result as Record<string, unknown>).structuredContent,
			)
		);
	};

	const toolArgs = isRecord(params.arguments) ? params.arguments : {};
	const loadToolsList = async () => {
		const listed = await collectBoundedMcpList<unknown>(
			async (cursor) => {
				const { text, contentType } = await postJsonRpc({
					jsonrpc: "2.0" as const,
					id: crypto.randomUUID(),
					method: "tools/list",
					params: cursor === undefined ? {} : { cursor },
				});
				const result = unwrapJsonRpcResult(text, contentType);
				const record = isRecord(result) ? result : {};
				return {
					items: Array.isArray(record.tools) ? record.tools : [],
					nextCursor: record.nextCursor,
				};
			},
			{ maxPages: MCP_BRIDGE_TOOL_LIST_MAX_PAGES },
		);
		return listed.truncated ? null : listed.items;
	};
	const loadParamSchema = async (name: string) => {
		let cursor: unknown;
		for (let page = 0; page < MCP_BRIDGE_TOOL_LIST_MAX_PAGES; page++) {
			const { text, contentType } = await postJsonRpc({
				jsonrpc: "2.0" as const,
				id: crypto.randomUUID(),
				method: "tools/list",
				params: cursor ? { cursor } : {},
			});
			const listed = parseToolResult(unwrapMcpResponseBody(text, contentType));
			const record = isRecord(listed) ? listed : {};
			const tools = Array.isArray(record.tools) ? record.tools : [];
			const tool = tools.find(
				(entry): entry is Record<string, unknown> =>
					isRecord(entry) && entry.name === name,
			);
			if (tool && isRecord(tool.inputSchema)) return tool.inputSchema;
			cursor = record.nextCursor;
			if (!cursor) return undefined;
		}
		return undefined;
	};
	const callWithParamHeaders = async (name: string) => {
		const key = JSON.stringify([
			url,
			name,
			props.orgId,
			props.tediId,
			props.startedBy ?? null,
			props.runId,
			props.skillId,
			props.workItemId ?? null,
			props.executionEpoch,
			props.serviceToken,
		]);
		const known = mcpParamSchemas.get(key);
		paramHeaders = known ? buildMcpParamHeaders(known, toolArgs) : {};
		try {
			return await postJsonRpc(buildCallBody(name));
		} catch (error) {
			if (!isHeaderMismatch(error)) throw error;
			mcpParamSchemas.delete(key);
			// HeaderMismatch rejects before dispatch. Refresh once, without stale
			// parameter headers on tools/list, and never replay other failures.
			paramHeaders = {};
			const schema = await loadParamSchema(name);
			if (!schema) throw error;
			if (mcpParamSchemas.size >= MCP_PARAM_SCHEMA_LIMIT)
				mcpParamSchemas.clear();
			mcpParamSchemas.set(key, schema);
			paramHeaders = buildMcpParamHeaders(schema, toolArgs);
			return await postJsonRpc(buildCallBody(name));
		} finally {
			paramHeaders = {};
		}
	};

	const retryUnknownAcknowledgement = async (
		invoke: () => Promise<unknown>,
	) => {
		try {
			return await invoke();
		} catch (error) {
			if (
				method !== "run_tedi_turn" ||
				!(
					error instanceof McpToolError ||
					(error instanceof McpUpstreamError && error.status === 500)
				) ||
				!/Tedi run \S+ was dispatched but acknowledgement is unknown\. Read its status or retry with the same client_request_id\./.test(
					error instanceof McpUpstreamError ? error.bodyText : error.message,
				)
			)
				throw error;
			// Both transports carry the same client_request_id: redelivery repairs
			// the queued receipt without creating another model turn.
			return await invoke();
		}
	};

	const invokeToolOnce = async (name: string) => {
		const { text, contentType } = await callWithParamHeaders(name);
		const body = unwrapMcpResponseBody(text, contentType);
		const result = parseToolResult(body);
		// Protocol-native async task (config-driven _asyncTask) → always await.
		if (
			result &&
			typeof result === "object" &&
			(result as { resultType?: unknown }).resultType === "task"
		) {
			const id = extractMcpTaskId(result);
			if (id) return await awaitTaskToTerminal(id, name);
		}
		const unwrapped = unwrapJsonRpcToolResult(body, name);
		await recordTask(unwrapped, expectedTediRunId);
		// Pending tedi turn → await its run task (its completed result inlines
		// the assistant content); settled turns fall through unchanged.
		const pendingId = pendingTurnTaskId(result, unwrapped);
		if (pendingId) return await awaitTaskToTerminal(pendingId, name);
		return unwrapped;
	};
	const invokeTool = (name: string) =>
		retryUnknownAcknowledgement(() => invokeToolOnce(name));

	// Code Mode recovery: a code-mode app (e.g. firecrawl, firecrawl-tedix)
	// exposes only a `code` tool, so a bare `tools/call <method>` 404s. Re-run
	// the call through Code Mode on the aggregate, where the inner tools appear
	// under their gateway namespace (firecrawl_tedix.firecrawl_search). The
	// (namespace, method) capability gate above already authorised it.
	const invokeViaCodeModeOnce = async (
		gatewaySlug: string,
		namespaceOverride?: string,
	) => {
		const aggUrl = `https://${gatewaySlug}.${props.mcpBaseHost}/mcp`;
		// The aggregate `code` tool evaluates an async ARROW FUNCTION source
		// string (`async () => ...`) — a bare top-level `return` is a syntax
		// error ("Unexpected token 'return'", found live by the kitchen-sink
		// research step).
		// Safe methods use dot notation so apps/mcp's targeted provider hydrator
		// sees the call before sandbox execution. The helper retains a quoted
		// bracket fallback for non-identifier tool names without allowing source
		// injection from manifest-authored names or arguments.
		const codeModeNamespace =
			namespaceOverride ??
			resolveCodeModeNamespace(namespace, props.tediNamespace);
		const wrapper = buildCodeModeCallSource(
			codeModeNamespace,
			upstreamMethod,
			params.arguments,
		);
		const { text, contentType } = await postJsonRpc(
			{
				jsonrpc: "2.0" as const,
				id: crypto.randomUUID(),
				method: "tools/call",
				params: {
					name: "code",
					arguments: { code: wrapper },
					_meta: params._meta,
				},
			},
			aggUrl,
		);
		const body = unwrapMcpResponseBody(text, contentType);
		let envelope: unknown;
		try {
			envelope = JSON.parse(body);
		} catch {
			// Leave non-JSON tool responses to the shared result normalizer.
		}
		if (
			isRecord(envelope) &&
			envelope.jsonrpc === "2.0" &&
			isRecord(envelope.error) &&
			(envelope.error.code === -32601 ||
				(envelope.error.code === -32602 &&
					envelope.error.message === "Tool code not found"))
		) {
			throw new McpCodeModeMethodNotFoundError(
				`MCP tool error ${envelope.error.code}: ${envelope.error.message ?? "unknown"}`,
			);
		}
		const codeModeResult = stripCodeModeExecutionEnvelope(
			unwrapJsonRpcToolResult(body, `${codeModeNamespace}.${method}`),
		);
		await recordTask(codeModeResult, expectedTediRunId);
		// Code Mode preserves the inner tool's task linkage. Mirror the direct
		// path's task semantics and poll on the same aggregate that created it so
		// `run_tedi_turn` yields the completed assistant outcome, not merely a
		// queued task receipt.
		if (
			codeModeResult &&
			typeof codeModeResult === "object" &&
			(codeModeResult as { resultType?: unknown }).resultType === "task"
		) {
			const id = extractMcpTaskId(codeModeResult);
			if (id) {
				return await awaitTaskToTerminal(
					id,
					`${codeModeNamespace}.${method}`,
					aggUrl,
				);
			}
		}
		const pendingId = pendingTurnTaskId(codeModeResult, codeModeResult);
		if (pendingId) {
			return await awaitTaskToTerminal(
				pendingId,
				`${codeModeNamespace}.${method}`,
				aggUrl,
			);
		}
		return codeModeResult;
	};
	const invokeViaCodeMode = (
		gatewaySlug = props.aggregateMcpSlug,
		codeModeNamespace?: string,
	) =>
		retryUnknownAcknowledgement(() =>
			invokeViaCodeModeOnce(gatewaySlug, codeModeNamespace),
		);

	return { invokeTool, invokeViaCodeMode, loadToolsList };
}

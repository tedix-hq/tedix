import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { contentFreeMcpException, createMcpLogger } from "../log";
import { callApiRpc } from "../lib/rpc";
import { buildRpcToolRequest } from "./handler-rpc-request";
import { resolveInternalTransportTimeout } from "./handler-transport-timeouts";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { getByPath } from "./handlers/path-utils";
import { projectHomeRead } from "./home-read-projection";
import { linkOsGadgetTask, type OsGadgetTaskMarker } from "./os-gadget-task";
import { OS_GADGET_RUN_ENDPOINT } from "./os-gadget-task-identity";
import { readToolConfigExtension } from "./tool-config-extensions";
import { buildQueryString } from "./utils/query-params";
import { materializeRestRoute, RestRouteInputError } from "./utils/rest-route";

const log = createMcpLogger("mcp.tool_handler");

const MAX_ACCEPTED_FIELDS = 40;

const inputHints = new Map([
	[
		"workItems/listComments",
		"Pass the Work Item UUID or unique prefix (at least 8 hex characters) in id. Use limit 1–20 and order newest or oldest. For the next page, pass commentsNextCursor as cursor with the same order.",
	],
	[
		"workItems/listEvents",
		"Pass the Work Item UUID or unique prefix (at least 8 hex characters) in id. Use limit 1–200. Pass nextSequence as afterSequence for oldest_first or beforeSequence for newest_first.",
	],
	[
		"apps/get",
		"Pass the app UUID in appId. If you have a slug, use get_app_by_slug with slug.",
	],
	[
		"catalog/getBySlug",
		"Pass the catalog app's slug from list_catalog_apps in slug.",
	],
	[
		"osWorkspaces/workspaces/get",
		"Pass the workspace UUID from list_os_workspaces in workspaceId.",
	],
	[
		"osWorkspaces/workspaces/list",
		"Use search for a name or description. Set status to active or archived, or omit it for both. Use limit 1–200 and a nonnegative offset.",
	],
	[
		"cognitiveRuntime/listEvents",
		"Pass tediId and a limit of 1–500. Use an ISO timestamp for since. For older events, pass the previous nextBefore value as before.",
	],
	[
		"workInteractions/get",
		"Use request.id from list_work_interactions or list_work_interaction_outbox as requestId. Omit responseCursor on the first page.",
	],
	[
		"productionReports/run",
		"Choose reportId from list_production_reports. Pass the full workItemId and your active attemptId for that Work Item. Only reuse a cursor from the same paged report.",
	],
	[
		"osWorkspaces/resources/getFile",
		"Pass workspaceId and resourceId as UUIDs. Use list_os_workspace_resources in that workspace to find the file's resource ID.",
	],
]);

/** The API names an unknown argument; the tool's schema knows the right ones. */
function explainInputError(
	endpoint: string,
	data: unknown,
	schema: Record<string, unknown> | undefined,
): unknown {
	if (!isRecord(data) || typeof data.message !== "string") return data;
	const hint =
		data.code === "BAD_REQUEST" ? inputHints.get(endpoint) : undefined;
	let message = data.message;
	if (
		message.includes("(root): Unrecognized key") &&
		isRecord(schema?.properties)
	) {
		const names = Object.keys(schema.properties).filter(
			(name) => !name.startsWith("_"),
		);
		if (names.length) {
			const shown = names.slice(0, MAX_ACCEPTED_FIELDS).join(", ");
			message += `. This tool accepts: ${shown}${names.length > MAX_ACCEPTED_FIELDS ? ", …" : ""}`;
		}
	}
	if (hint) message += `\n${hint}`;
	return message === data.message ? data : { ...data, message };
}

export async function executeInternalTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: "rpc" | "rest",
	homeRead: { projection: unknown; compact: boolean },
): Promise<RpcToolResult> {
	const timeout = resolveInternalTransportTimeout(endpoint, config, input);
	const isDev = ctx.env.ENVIRONMENT === "development";

	const request = await buildRpcToolRequest(
		input,
		ctx,
		config,
		endpoint,
		transport,
	);
	if ("status" in request) return request;
	const { params, headers, orgId } = request;
	ctx.onStage?.("requestMs");
	const baseUrl = "https://api";

	if (ctx.expectedNativePolicyRevalidate) {
		const boundParams = JSON.stringify(params);
		let refusal: {
			reason:
				| "transport"
				| "revalidate_failed"
				| "revalidate_false"
				| "params_changed";
			errorClass?: string;
		} | null = null;
		if (transport !== "rpc") {
			refusal = { reason: "transport" };
		} else {
			try {
				if (!(await ctx.expectedNativePolicyRevalidate()))
					refusal = { reason: "revalidate_false" };
			} catch (error) {
				refusal = {
					reason: "revalidate_failed",
					errorClass:
						error instanceof Error ? error.constructor.name : typeof error,
				};
			}
			if (!refusal && JSON.stringify(params) !== boundParams)
				refusal = { reason: "params_changed" };
		}
		ctx.onStage?.("revalidateMs");
		if (refusal) {
			log.warn("Native tool policy revalidation refused", {
				event: "handler.native_policy_revalidate_refused",
				appId: ctx.appId,
				toolName: ctx.toolId,
				reason: refusal.reason,
				...(refusal.errorClass ? { errorClass: refusal.errorClass } : {}),
				...(ctx.traceId ? { traceId: ctx.traceId } : {}),
				...(ctx.executionId ? { executionId: ctx.executionId } : {}),
			});
			return {
				status: 403,
				data: { error: "Native tool policy or arguments changed" },
			};
		}
	}
	const controller = new AbortController();
	const startedAt = Date.now();
	const timer = setTimeout(() => controller.abort(), timeout);
	const signal = ctx.signal
		? AbortSignal.any([ctx.signal, controller.signal])
		: controller.signal;

	try {
		ctx.signal?.throwIfAborted();
		let url: string;
		let status: number;
		let data: unknown;
		let osGadgetTask: OsGadgetTaskMarker | null = null;

		if (transport === "rest") {
			let fetchInit: RequestInit;
			const method = config.method ?? "POST";
			const route = materializeRestRoute(endpoint, params);
			if (method === "GET") {
				const queryString = buildQueryString(route.params);
				url = `${baseUrl}/v1/${route.endpoint}${queryString ? `?${queryString}` : ""}`;
				fetchInit = { method, headers, signal };
			} else {
				url = `${baseUrl}/v1/${route.endpoint}`;
				fetchInit = {
					method,
					headers,
					body: JSON.stringify(route.params),
					signal,
				};
			}
			const fetcher = ctx.env.API_SERVICE.fetch.bind(ctx.env.API_SERVICE);
			const response = await fetcher(url, fetchInit);
			status = response.status;
			const contentType = response.headers.get("content-type") ?? "";
			data = contentType.includes("application/json")
				? await response.json()
				: await response.text();
		} else {
			url = `${baseUrl}/rpc/${endpoint}`;
			const result = await callApiRpc(ctx.env, endpoint, params, {
				headers,
				timeoutMs: timeout,
				signal: ctx.signal,
				onServerTiming: ctx.onServerTiming,
				// A heartbeat only refreshes the lease, so repeating it is safe.
				...(endpoint === "workItems/heartbeatAttempt"
					? { retry: 1, retryStatusCodes: [0, 502, 503] }
					: {}),
			});
			ctx.onStage?.("apiMs");
			status = result.status;
			// Keep existing responsePath configuration stable while the official
			// client owns the transport envelope.
			data = { json: result.data };
		}

		if (isDev) {
			console.log(`[rpc-handler] ${url} → ${status}`);
		}

		if (status >= 400) {
			log.warn("RPC upstream returned error", {
				event: "handler.rpc_upstream_error",
				appId: ctx.appId,
				toolName: ctx.toolId,
				status,
				...(ctx.traceId ? { traceId: ctx.traceId } : {}),
				...(ctx.executionId ? { executionId: ctx.executionId } : {}),
				outcome:
					status >= 500
						? "unavailable"
						: status === 401 || status === 403
							? "denied"
							: status === 409
								? "conflict"
								: "invalid",
			});
		}

		// Extract via responsePath
		const responsePath =
			config.responsePath ?? (transport === "rpc" ? "json" : undefined);
		if (responsePath && data != null && typeof data === "object") {
			const extracted = getByPath(data, responsePath);
			if (extracted !== undefined) data = extracted;
		}
		if (status === 400)
			data = explainInputError(endpoint, data, ctx.toolInputSchema);
		if (status < 400) {
			if (homeRead.compact || homeRead.projection === "title")
				data = projectHomeRead(homeRead.projection, data, input);
		}

		// MCP tasks extension linkage (io.modelcontextprotocol/tasks): tools
		// that enqueue a Home run opt in via `_emitTaskLinkage` (home-surface.ts)
		// so the result carries `task: { id: homeRunId, pollWith: "tasks/get" }`.
		// Callers that hit short client timeouts recover the outcome by polling
		// tasks/get — served org-scoped by home-task-handlers.ts.
		if (
			status < 400 &&
			readToolConfigExtension(config, "_emitTaskLinkage") === true &&
			ctx.clientSupportsTasks !== false &&
			isRecord(data)
		) {
			const run = data.run;
			if (isRecord(run) && typeof run.id === "string" && run.id) {
				data = { ...data, task: { id: run.id, pollWith: "tasks/get" } };
			}
		}

		// Governed OS Gadget dispatch: persist the aggregate task-routing row
		// beside the schema-valid API receipt. Tool execution emits its internal
		// marker through the native MCP Task transport; structuredContent never
		// gains a compatibility task field. Admission-only receipts remain
		// synchronous.
		if (
			status < 400 &&
			endpoint === OS_GADGET_RUN_ENDPOINT &&
			ctx.clientSupportsTasks !== false &&
			isRecord(data) &&
			orgId
		) {
			const linked = await linkOsGadgetTask({
				env: ctx.env,
				appId: ctx.app?.id ?? ctx.appId,
				organizationId: orgId,
				toolId: ctx.toolId,
				requestId: ctx.requestId,
				data,
			});
			data = linked.data;
			osGadgetTask = linked.task;
		}

		const dataRecord = isRecord(data) ? data : null;
		const usageRecord =
			dataRecord && isRecord(dataRecord.usage) ? dataRecord.usage : null;
		const rawTokensUsed =
			dataRecord?.tokensUsed ??
			usageRecord?.totalTokens ??
			usageRecord?.total_tokens;
		const tokensUsed =
			typeof rawTokensUsed === "number" &&
			Number.isFinite(rawTokensUsed) &&
			rawTokensUsed >= 0
				? rawTokensUsed
				: undefined;

		return {
			data,
			status,
			...(tokensUsed !== undefined ? { tokensUsed } : {}),
			...(osGadgetTask ? { osGadgetTask } : {}),
		};
	} catch (error) {
		ctx.signal?.throwIfAborted();
		if (error instanceof RestRouteInputError) {
			return { data: { error: error.message }, status: 400 };
		}
		if (
			(error instanceof DOMException && error.name === "AbortError") ||
			(error instanceof Error && error.message.includes("timed out"))
		) {
			log.warn("RPC transport failed", {
				event: "handler.rpc_transport_failed",
				appId: ctx.appId,
				toolName: ctx.toolId,
				...(ctx.traceId ? { traceId: ctx.traceId } : {}),
				...(ctx.executionId ? { executionId: ctx.executionId } : {}),
				outcome: "timeout",
				endpoint,
				durationMs: Date.now() - startedAt,
				timeoutMs: timeout,
				error: contentFreeMcpException(error),
			});
			return {
				data: { error: `Request timed out after ${timeout}ms` },
				status: 408,
			};
		}
		log.warn("RPC transport failed", {
			event: "handler.rpc_transport_failed",
			appId: ctx.appId,
			toolName: ctx.toolId,
			...(ctx.traceId ? { traceId: ctx.traceId } : {}),
			...(ctx.executionId ? { executionId: ctx.executionId } : {}),
			outcome: "unavailable",
			endpoint,
			durationMs: Date.now() - startedAt,
			timeoutMs: timeout,
			error: contentFreeMcpException(error),
		});
		return {
			data: { error: "Tedix API unreachable; retry", retryable: true },
			status: 502,
		};
	} finally {
		clearTimeout(timer);
	}
}

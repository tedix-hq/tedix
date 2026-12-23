/**
 * Aggregate MCP tasks handlers (`io.modelcontextprotocol/tasks`) for any
 * tenant aggregator surface — the `*-unified` apps (e.g. `tedix-unified`,
 * `acme-unified`) and any app that exposes the home/kernel surface
 * (`shouldExposeHomeSurface`: the operator slug or any app with
 * `aggregateApps`). This is not specific to `tedix-unified`.
 *
 * Tenants that talk to a tedi directly (`{slug}.tedi.<domain>/mcp`) or to the
 * kernel without an aggregator are served by those surfaces' own task handlers
 * (apps/tedi `buildTediRunTaskHandlers`, home `buildHomeTaskHandlers`); this
 * handler only adds the aggregator's cross-surface routing.
 *
 * The aggregate serves two kinds of task ids through one `tasks/get|cancel`:
 *  - **Kernel runs** — bare ids (the `ask` tool returns `task.id = the
 *    kernel runId`), resolved by the kernel-run handler
 *    (`buildHomeTaskHandlers` → kernelRuntime.readRun/cancelRun; the "home"
 *    naming is the legacy MCP-surface label — the runtime is the kernel).
 *  - **Tedi runs** — namespaced `tedi:<tediId>:<runId>` ids. Aggregate tedi
 *    tools (e.g. `cto.run_tedi_turn`) emit a tedi-run linkage; handler.ts
 *    namespaces it with the owning tedi so this surface can route the poll to
 *    the per-tedi run projection (cognitiveRuntime.listEvents over
 *    `tedi_runtime_events`), mirroring apps/tedi's per-tedi task handlers.
 *
 * This makes kernel→tedi (delegation child runs) and tedi→tedi (proxied
 * `run_tedi_turn`) flows pollable end to end through the aggregate, not only at
 * each per-tedi server.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	delegatedMachineScopes,
	hasScope,
} from "@tedix/mcp-shared/auth/scopes";
import {
	eventsFromApi,
	McpTaskError,
	type McpTaskHandlers,
	type McpTaskState,
	runEventsToTaskState,
} from "@tedix/mcp-shared/tasks";
import { callApiRpc } from "../lib/rpc";
import { publishMcpTaskNotification } from "../subscription-publisher";
import { tediToolCeilingDenial } from "../tedi-tool-ceiling";
import type { CallerIdentity } from "./caller-identity";
import { isGenericTaskId } from "./generic-task-id";
import {
	cancelGenericTask,
	getGenericTaskState,
	updateGenericTaskInput,
} from "./generic-task-store";
import {
	cancelGraphMaintenanceTask,
	getGraphMaintenanceTaskState,
	isGraphGdsTaskId,
} from "./graph-maintenance-tasks";
import {
	type BuildHomeTaskHandlersInput,
	buildHomeTaskHandlers,
} from "./home-task-handlers";
import { getOsGadgetTaskState } from "./os-gadget-task";
import {
	isOsGadgetTaskId,
	OS_GADGET_RUN_ENDPOINT,
} from "./os-gadget-task-identity";
import {
	requireTaskApprovalAnswer,
	submitTaskApprovalAnswer,
} from "./task-approval-answer";
import {
	cancelUpstreamTask,
	getUpstreamTaskState,
	updateUpstreamTaskInput,
} from "./upstream-task";
import { isUpstreamTaskId } from "./upstream-task-ids";
import type { UpstreamTaskToolDescriptor } from "./upstream-task-links";
import { parseTediTaskId } from "./workflow-tedi-task-id";

const AGG_TASK_RPC_TIMEOUT_MS = 10_000;
const AGG_TASK_EVENT_LIMIT = 200;

/** Minimal oRPC client against apps/api `cognitiveRuntime` (mirrors the
 * service-binding mechanics in home-task-handlers.ts::callKernelRuntime). */
async function callCognitiveRuntime(
	env: CloudflareEnv,
	organizationId: string,
	endpoint:
		| "cognitiveRuntime/listEvents"
		| "cognitiveRuntime/stopRun"
		| "cognitiveRuntime/readMessages",
	params: Record<string, unknown>,
	delegatedHeaders: Record<string, string> = {},
): Promise<{ data: unknown; status: number }> {
	try {
		return await callApiRpc(env, endpoint, params, {
			headers: { "X-Tedix-Org-Id": organizationId, ...delegatedHeaders },
			timeoutMs: AGG_TASK_RPC_TIMEOUT_MS,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("timed out")) {
			throw new McpTaskError(
				-32_603,
				`cognitive runtime request timed out after ${AGG_TASK_RPC_TIMEOUT_MS}ms`,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new McpTaskError(
			-32_603,
			`cognitive runtime request failed: ${message}`,
		);
	}
}

/**
 * Inline the tedi run's final assistant content into a COMPLETED task state so
 * `tasks/get` is self-sufficient — a Tasks client no longer needs a follow-up
 * `read_messages`. The pure projection (`runEventsToTaskState`) only has the
 * durable events, so it leaves a `readWith` pointer with the
 * `outputMessageId`; here (where we have `env`) we resolve that message and add
 * `result.assistant.content`, matching the shape the in-band `run_tedi_turn`
 * reply returns. Best-effort: on any failure the pointer stays, so a client can
 * still recover manually.
 */
async function inlineCompletedTediRunOutput(
	env: CloudflareEnv,
	organizationId: string,
	tediId: string,
	state: McpTaskState,
	delegatedHeaders: Record<string, string> = {},
): Promise<void> {
	if (state.status !== "completed" || !isRecord(state.result)) return;
	const result = state.result;
	if (isRecord(result.assistant)) return; // already inlined
	const conversationId =
		typeof result.conversationId === "string" ? result.conversationId : "";
	const outputMessageId =
		typeof result.outputMessageId === "string" ? result.outputMessageId : "";
	if (!conversationId) return;
	try {
		const { data, status } = await callCognitiveRuntime(
			env,
			organizationId,
			"cognitiveRuntime/readMessages",
			{ tediId, conversationId, limit: 50 },
			delegatedHeaders,
		);
		if (status >= 400 || !isRecord(data)) return;
		const messages = Array.isArray(data.messages) ? data.messages : [];
		const assistantRows = messages.filter(
			(m): m is Record<string, unknown> =>
				isRecord(m) && m.role === "assistant",
		);
		// Prefer the exact output message; fall back to the latest assistant row.
		const match =
			(outputMessageId &&
				assistantRows.find((m) => m.id === outputMessageId)) ||
			assistantRows[assistantRows.length - 1] ||
			null;
		const content =
			match && typeof match.content === "string" ? match.content : "";
		if (content) {
			result.assistant = {
				role: "assistant",
				content,
				messageId: typeof match?.id === "string" ? match.id : outputMessageId,
			};
			result.content = content;
		}
	} catch {
		// best-effort — leave the readWith pointer for manual recovery
	}
}

export interface BuildAggregateTaskHandlersInput extends BuildHomeTaskHandlersInput {
	/** App id that owns this task surface, used to fan out subscription events. */
	appId?: string;
	/**
	 * Whether this surface exposes the home/kernel runtime. When false (a plain
	 * app that only has generic async tools), bare ids are not routed to the
	 * kernel runtime — only `generic-<uuid>` ids are served, everything else is
	 * not-found.
	 */
	includeHomeSurface?: boolean;
	callerIdentity?: CallerIdentity;
	bearerToken?: string;
	connectionLabel?: string;
	/** Loaded tools for this surface — `upstream-` task polls rebuild auth
	 * from the owning tool row's config. */
	tools?: ReadonlyArray<UpstreamTaskToolDescriptor>;
	resolveTool?: (
		toolId: string,
	) => Promise<UpstreamTaskToolDescriptor | undefined>;
	/** Exact task receipt carried by the trusted skill-runtime bridge after its
	 * own run_tedi_turn call. External ingress strips this header. */
	delegatedTediTaskId?: string;
}

export function hasAggregateTaskCapableTool(
	tools: ReadonlyArray<{ config?: Record<string, unknown> | null }>,
): boolean {
	return tools.some(
		(tool) =>
			tool.config?._asyncTask === true ||
			tool.config?.endpoint === "memoryGraph/graph/maintenance" ||
			tool.config?.endpoint === OS_GADGET_RUN_ENDPOINT ||
			// An upstream MCP server may answer tools/call with CreateTaskResult;
			// the gateway then serves its `upstream-<uuid>` id through tasks/*.
			tool.config?.transport === "mcp",
	);
}

/**
 * Build the aggregate task handlers over one `tasks/get|update|cancel` surface:
 *  - `generic-<uuid>` ids → the durable `mcp_tasks` store (config-driven async
 *    tools without a first-class run ledger).
 *  - `tedi:<tediId>:<runId>` ids → per-tedi run projection.
 *  - bare ids → home/kernel run projection (only when `includeHomeSurface`).
 */
export function buildAggregateTaskHandlers(
	input: BuildAggregateTaskHandlersInput,
): McpTaskHandlers {
	const includeHomeSurface = input.includeHomeSurface !== false;
	const home = buildHomeTaskHandlers({
		...input,
		callerScopes: input.callerIdentity?.scopes,
	});
	const { appId, env, organizationId } = input;

	function taskReadHeaders(
		taskId: string,
		endpoint:
			| "osWorkspaces/executions/get"
			| "cognitiveRuntime/listEvents"
			| "cognitiveRuntime/readMessages",
	): Record<string, string> {
		const caller = input.callerIdentity;
		const scope =
			endpoint === "osWorkspaces/executions/get" ? "apps:read" : "tedis:read";
		if (
			scope === "tedis:read" &&
			caller?.authType === "service" &&
			caller.tediId &&
			caller.skillRunId &&
			input.delegatedTediTaskId === taskId
		) {
			// The workflow bridge received this exact id from run_tedi_turn.
			// The API still enforces the organization's tedi boundary.
			return { "X-Tedix-Tedi-Scopes": "tedis:read" };
		}
		if (!caller || caller.authType === "anonymous") return {};
		if (
			caller.tediId &&
			tediToolCeilingDenial(caller.mcpEndpoints, "rpc", endpoint)
		)
			return {};

		const scopes = caller.scopes ?? [];
		if (
			caller.authType === "user" ||
			(caller.authType === "oauth" && caller.credentialMode !== "aih-m2m")
		) {
			if (!input.bearerToken) return {};
			return {
				"X-Tedix-Caller-Type": "mcp-edge-user",
				"X-Forwarded-Authorization": `Bearer ${input.bearerToken}`,
				...(caller.scopes
					? { "X-Tedix-Mcp-Caller-Scopes": scopes.join(" ") }
					: {}),
			};
		}
		if (!hasScope([...scopes, ...delegatedMachineScopes(scopes)], scope))
			return {};
		return {
			"X-Tedix-Tedi-Scopes": scope,
			...(caller.tediId ? { "X-Tedix-Tedi-Id": caller.tediId } : {}),
		};
	}

	function homeNotFound(taskId: string): McpTaskState {
		throw McpTaskError.notFound(taskId);
	}

	async function readTediRunEvents(
		taskId: string,
		tediId: string,
		runId: string,
	) {
		const { data, status } = await callCognitiveRuntime(
			env,
			organizationId,
			"cognitiveRuntime/listEvents",
			{ tediId, runId, limit: AGG_TASK_EVENT_LIMIT },
			taskReadHeaders(taskId, "cognitiveRuntime/listEvents"),
		);
		if (status >= 400) {
			// The status stays in the message: JSON-RPC clients such as the
			// skill workflow bridge only see the message, and a 5xx read of an
			// accepted turn is retryable while a 4xx is not.
			throw new McpTaskError(
				-32_603,
				`cognitive runtime listEvents failed with status ${status}`,
				{ taskId, status },
			);
		}
		return eventsFromApi(data);
	}

	/** Record a person's answer to a tedi approval the task is waiting on. */
	async function resolveTediApproval(
		taskId: string,
		state: McpTaskState,
		inputResponses: Record<string, unknown>,
	): Promise<void> {
		const { approvalId, answer } = requireTaskApprovalAnswer(
			taskId,
			state,
			inputResponses,
		);
		await submitTaskApprovalAnswer(
			input,
			taskId,
			"tediApprovals/resolve",
			{
				id: approvalId,
				status: answer.decision === "approve" ? "approved" : "rejected",
				...(answer.note ? { resolution: answer.note } : {}),
			},
			{ approvalRequestId: approvalId },
		);
	}

	function upstreamTaskInput() {
		return {
			env,
			organizationId,
			appId,
			callerIdentity: input.callerIdentity,
			bearerToken: input.bearerToken,
			connectionLabel: input.connectionLabel,
			tools: input.tools,
			resolveTool: input.resolveTool,
		};
	}

	return {
		async get({ taskId }) {
			if (isGenericTaskId(taskId)) {
				return getGenericTaskState(
					env,
					taskId,
					organizationId,
					input.callerIdentity?.userId,
					{ preferReplica: true },
				);
			}
			if (isUpstreamTaskId(taskId)) {
				// Proxied upstream task: routing row from the mcp_tasks store,
				// authoritative state resolved live from the upstream after
				// re-checking the caller's access (org + subject boundary, then
				// the credential leg the create call used).
				return getUpstreamTaskState(upstreamTaskInput(), taskId);
			}
			if (isOsGadgetTaskId(taskId)) {
				// Governed gadget execution: routing triple from the store row,
				// authoritative state from the org-scoped execution receipt
				// (osWorkspaces/executions/get), terminal receipts inlined.
				return getOsGadgetTaskState({
					env,
					organizationId,
					taskId,
					readHeaders: taskReadHeaders(taskId, "osWorkspaces/executions/get"),
				});
			}
			if (isGraphGdsTaskId(taskId)) {
				return getGraphMaintenanceTaskState(input, taskId);
			}
			const tedi = parseTediTaskId(taskId);
			if (!tedi) {
				return includeHomeSurface ? home.get({ taskId }) : homeNotFound(taskId);
			}
			const events = await readTediRunEvents(taskId, tedi.tediId, tedi.runId);
			// Foreign tedi/org/unknown run ids project as an empty page → not found.
			if (events.length === 0) throw McpTaskError.notFound(taskId);
			const state = runEventsToTaskState(tedi.runId, events, "read_messages");
			// Keep the namespaced id the client polls with; the bare run id stays
			// in state.result.runId.
			state.taskId = taskId;
			// Make tasks/get self-sufficient: inline the assistant reply on
			// completion so a Tasks client (skill-runtime bridge, mcp-client-core)
			// gets content without a follow-up read_messages.
			await inlineCompletedTediRunOutput(
				env,
				organizationId,
				tedi.tediId,
				state,
				taskReadHeaders(taskId, "cognitiveRuntime/readMessages"),
			);
			return state;
		},

		async update(updateInput) {
			const { taskId } = updateInput;
			if (isUpstreamTaskId(taskId)) {
				return updateUpstreamTaskInput(
					upstreamTaskInput(),
					taskId,
					updateInput.inputResponses,
				);
			}
			if (isGenericTaskId(taskId)) {
				await updateGenericTaskInput(
					env,
					taskId,
					organizationId,
					updateInput.inputResponses,
					input.callerIdentity?.userId,
				);
				if (appId) {
					await publishMcpTaskNotification({
						env,
						appId,
						organizationId,
						state: await getGenericTaskState(
							env,
							taskId,
							organizationId,
							input.callerIdentity?.userId,
						),
					});
				}
				return undefined;
			}
			if (isOsGadgetTaskId(taskId)) {
				const state = await getOsGadgetTaskState({
					env,
					organizationId,
					taskId,
					readHeaders: taskReadHeaders(taskId, "osWorkspaces/executions/get"),
				});
				await resolveTediApproval(taskId, state, updateInput.inputResponses);
				return undefined;
			}
			if (isGraphGdsTaskId(taskId)) {
				throw new McpTaskError(
					-32_000,
					"Graph GDS refresh tasks do not accept mid-flight input.",
					{ taskId },
				);
			}
			const tedi = parseTediTaskId(taskId);
			if (!tedi) {
				if (includeHomeSurface) return home.update(updateInput);
				throw McpTaskError.notFound(taskId);
			}
			const events = await readTediRunEvents(taskId, tedi.tediId, tedi.runId);
			if (events.length === 0) throw McpTaskError.notFound(taskId);
			await resolveTediApproval(
				taskId,
				runEventsToTaskState(tedi.runId, events, "read_messages"),
				updateInput.inputResponses,
			);
			return undefined;
		},

		async cancel({ taskId }) {
			if (isUpstreamTaskId(taskId)) {
				return cancelUpstreamTask(upstreamTaskInput(), taskId);
			}
			if (isGenericTaskId(taskId)) {
				const state = await cancelGenericTask(
					env,
					taskId,
					organizationId,
					input.callerIdentity?.userId,
				);
				if (appId) {
					await publishMcpTaskNotification({
						env,
						appId,
						organizationId,
						state,
					});
				}
				return undefined;
			}
			if (isOsGadgetTaskId(taskId)) {
				throw new McpTaskError(
					-32_000,
					"App executions expose no cancel verb: the receipt settles from the governed skill run's evidence. Poll tasks/get for the terminal receipt.",
					{ taskId },
				);
			}
			if (isGraphGdsTaskId(taskId)) {
				return cancelGraphMaintenanceTask(input, taskId);
			}
			const tedi = parseTediTaskId(taskId);
			if (!tedi) {
				if (includeHomeSurface) return home.cancel({ taskId });
				throw McpTaskError.notFound(taskId);
			}

			const events = await readTediRunEvents(taskId, tedi.tediId, tedi.runId);
			if (events.length === 0) throw McpTaskError.notFound(taskId);
			const pre = runEventsToTaskState(tedi.runId, events);
			if (
				pre.status === "completed" ||
				pre.status === "failed" ||
				pre.status === "cancelled"
			) {
				throw new McpTaskError(
					-32_000,
					`Tedi run is already ${pre.status}; nothing to cancel.`,
					{ taskId, status: pre.status },
				);
			}

			const conversationId = events.find(
				(event) => typeof event.conversationId === "string",
			)?.conversationId;
			const stop = await callCognitiveRuntime(
				env,
				organizationId,
				"cognitiveRuntime/stopRun",
				{
					tediId: tedi.tediId,
					runId: tedi.runId,
					...(typeof conversationId === "string" ? { conversationId } : {}),
					reason: "Canceled via MCP tasks/cancel",
				},
			);
			if (stop.status === 404) throw McpTaskError.notFound(taskId);
			if (stop.status >= 400) {
				throw new McpTaskError(-32_000, "cognitive runtime stopRun failed", {
					taskId,
				});
			}
		},
	};
}

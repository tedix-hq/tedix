import type { HomeRunDetail } from "@tedix/api-contract/schemas/kernel-runs";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import {
	buildTaskApprovalInputRequest,
	taskApprovalInputKey,
} from "@tedix/mcp-shared/task-approval-input";
import {
	McpTaskError,
	type McpTaskState,
	type McpTaskStatus,
} from "@tedix/mcp-shared/tasks";
import { callApiRpc } from "../lib/rpc";

/** Home read status → MCP task status. Partial results are available to read. */
const HOME_RUN_TASK_STATUS: Record<string, McpTaskStatus> = {
	queued: "working",
	running: "working",
	requires_approval: "input_required",
	completed: "completed",
	partial: "completed",
	failed: "failed",
	canceled: "cancelled",
};

const TERMINAL_TASK_STATUSES: ReadonlySet<McpTaskStatus> = new Set([
	"completed",
	"failed",
	"cancelled",
]);

/** Suggested poll cadence while a Home run is still working. */
const HOME_TASK_POLL_INTERVAL_MS = 2_500;

/** Same ceiling class as the home-surface RPC tools — apps/api is a service
 * binding hop away, these are single-row reads/patches. */
const HOME_TASK_RPC_TIMEOUT_MS = 10_000;

/**
 * Minimal oRPC client against the apps/api `kernelRuntime` router, mirroring
 * the canonical dynamic API transport (service binding preferred and
 * `X-Tedix-Org-Id` org scoping).
 */
export async function callKernelRuntime(
	env: CloudflareEnv,
	organizationId: string,
	callerScopes: readonly string[],
	endpoint: "kernelRuntime/readRun" | "kernelRuntime/cancelRun",
	params: Record<string, unknown>,
): Promise<{ data: unknown; status: number }> {
	try {
		const delegatedScopes = [
			...new Set([
				...callerScopes,
				...delegatedMachineScopes([...callerScopes]),
			]),
		];
		return await callApiRpc(env, endpoint, params, {
			headers: {
				"X-Tedix-Org-Id": organizationId,
				...(delegatedScopes.length > 0
					? { "X-Tedix-Tedi-Scopes": delegatedScopes.join(" ") }
					: {}),
			},
			timeoutMs: HOME_TASK_RPC_TIMEOUT_MS,
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes("timed out")) {
			throw new McpTaskError(
				-32_603,
				`kernel runtime request timed out after ${HOME_TASK_RPC_TIMEOUT_MS}ms`,
			);
		}
		throw new McpTaskError(-32_603, "Home task request failed");
	}
}

export function checkHomeTaskResponse(status: number, taskId: string): void {
	if (status < 400) return;
	// The runtime uses 404 for both unknown tasks and tasks in another org.
	if (status === 404) throw McpTaskError.notFound(taskId);
	if (status === 401 || status === 403) {
		throw new McpTaskError(-32_600, "Access to the Home task is denied", {
			taskId,
		});
	}
	if (status < 500) {
		throw new McpTaskError(-32_000, "Home task request was rejected", {
			taskId,
		});
	}
	throw new McpTaskError(-32_603, "Home task request failed", { taskId });
}

/** Loose structural check — the contract (`HomeRunDetailSchema`) guarantees shape;
 * we only assert the fields the mapping depends on. */
export function extractRun(data: unknown): HomeRunDetail | undefined {
	if (!isRecord(data)) return undefined;
	const run = data.run;
	if (!isRecord(run)) return undefined;
	if (typeof run.id !== "string" || typeof run.status !== "string") {
		return undefined;
	}
	return run as unknown as HomeRunDetail;
}

/**
 * The approval a waiting Home run asks about. Approval-backed waits carry
 * `metadata.approvalRequestId`; plan and delegation holds are decided on the
 * run itself, so the run id names them.
 */
function homeRunApprovalId(
	run: HomeRunDetail,
	metadata: Record<string, unknown>,
): string {
	const approvalRequestId = metadata.approvalRequestId;
	return typeof approvalRequestId === "string" && approvalRequestId
		? approvalRequestId
		: `home-run:${run.id}`;
}

/**
 * Map a Home run row to MCP task state:
 * queued|running → working, requires_approval → input_required,
 * completed|partial → completed, failed → failed, canceled → cancelled.
 */
export function homeRunToTaskState(run: HomeRunDetail): McpTaskState {
	// Unknown (future) statuses degrade to "working" rather than erroring —
	// the Home read contract is the source of truth.
	const metadata: Record<string, unknown> = isRecord(run.metadata)
		? run.metadata
		: {};
	// Home persists the run envelope before the asynchronous turn body finishes.
	// During that window the row can already say `completed`, while the route,
	// answer, usage, and execution result have not been written yet. Exposing that
	// provisional row as a terminal MCP Task makes clients stop polling and render
	// an empty answer. `bodyExecutionResult` fences local turn completion.
	const hasCompletedTurnBody = isRecord(metadata.bodyExecutionResult);
	// Explicit delegation skips the local turn body. Its completion comes from
	// the durable child event ledger, reconciled by kernelRuntime.readRun along
	// with the classified child status and answer preview. An output-message
	// pointer alone is insufficient: it can precede the completion message write.
	const hasCompletedDelegation = Boolean(
		run.delegatedTediId &&
		run.childRunId &&
		metadata.childRunStatus === "completed" &&
		metadata.childRunTerminalEventKind === "run.completed",
	);
	const mappedStatus = HOME_RUN_TASK_STATUS[run.status] ?? "working";
	const status =
		run.status === "completed" &&
		!hasCompletedTurnBody &&
		!hasCompletedDelegation
			? "working"
			: mappedStatus;
	const terminal = TERMINAL_TASK_STATUSES.has(status);

	const state: McpTaskState = {
		taskId: run.id,
		status,
		createdAt: run.createdAt,
		lastUpdatedAt:
			run.updatedAt ?? run.completedAt ?? run.startedAt ?? run.createdAt,
		ttlMs: null,
	};

	if (!terminal) {
		state.pollIntervalMs = HOME_TASK_POLL_INTERVAL_MS;
	}

	const progressDetail = run.progress?.detail ?? run.progress?.label;
	if (status === "input_required") {
		state.statusMessage =
			"Home run is waiting on approval. Answer its inputRequests entry with tasks/update (decision approve or reject).";
		const what = progressDetail ? ` ${progressDetail.slice(0, 500)}` : "";
		state.inputRequests = {
			[taskApprovalInputKey(homeRunApprovalId(run, metadata))]:
				buildTaskApprovalInputRequest(
					`Tedix Home is waiting for your approval before it continues.${what} Approve or reject it.`,
				),
		};
	} else if (progressDetail) {
		state.statusMessage = progressDetail;
	}

	if (terminal) {
		// Cheaply available from the run row: route metadata + pointers to the
		// assistant output. Full assistant content lives on the transcript —
		// read_home_run / read_home_messages retrieve it.
		const result: Record<string, unknown> = {
			homeRunId: run.id,
			conversationId: run.conversationId,
			runStatus: run.status,
			readWith: "read_home_run / read_home_messages",
		};
		if (run.outputMessageId != null) {
			result.outputMessageId = run.outputMessageId;
		}
		if (run.delegatedTediId != null) {
			result.delegatedTediId = run.delegatedTediId;
		}
		if (run.childRunId != null) result.childRunId = run.childRunId;
		if (run.completedAt != null) result.completedAt = run.completedAt;
		if (metadata.kernelRoute !== undefined) {
			result.kernelRoute = metadata.kernelRoute;
		}
		const kernelRoute = isRecord(metadata.kernelRoute)
			? metadata.kernelRoute
			: {};
		const bodyExecutionResult = isRecord(metadata.bodyExecutionResult)
			? metadata.bodyExecutionResult
			: {};
		const assistantText = [
			kernelRoute.answer,
			kernelRoute.clarifyingQuestion,
			bodyExecutionResult.summary,
			metadata.childRunPreview,
		].find((value) => typeof value === "string" && value.trim());
		if (typeof assistantText === "string") result.assistantText = assistantText;
		if (typeof metadata.childRunPreview === "string") {
			result.childRunPreview = metadata.childRunPreview;
		}
		state.result = result;

		if (status === "failed") {
			state.error = {
				code: -32_603,
				message:
					typeof metadata.error === "string" && metadata.error
						? metadata.error
						: "Home run failed",
				data: { homeRunId: run.id },
			};
		}
	}

	return state;
}

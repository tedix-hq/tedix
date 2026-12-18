import { isRecord } from "@tedix/api-contract/utils/is-record";
import { delegatedMachineScopes } from "@tedix/mcp-shared/auth/scopes";
import { McpTaskError, type McpTaskState } from "@tedix/mcp-shared/tasks";
import { callApiRpc } from "../lib/rpc";
import type { CallerIdentity } from "./caller-identity";

const GRAPH_GDS_TASK_PREFIX = "graph-gds-";
const GRAPH_TASK_RPC_TIMEOUT_MS = 10_000;

export function isGraphGdsTaskId(taskId: string): boolean {
	return taskId.startsWith(GRAPH_GDS_TASK_PREFIX);
}

interface GraphMaintenanceTaskContext {
	env: CloudflareEnv;
	organizationId: string;
	callerIdentity?: CallerIdentity;
	bearerToken?: string;
}

async function callGraphMaintenance(
	{
		env,
		organizationId,
		callerIdentity,
		bearerToken,
	}: GraphMaintenanceTaskContext,
	endpoint:
		| "memoryGraph/graph/maintenanceTaskStatus"
		| "memoryGraph/graph/maintenanceTaskCancel",
	taskId: string,
): Promise<{ data: unknown; status: number }> {
	const requiresCredentialReplay = callerIdentity?.authType === "apiKey";
	const useServiceBinding = !requiresCredentialReplay;
	const headers: Record<string, string> = {
		"X-Tedix-Org-Id": organizationId,
	};
	if (
		callerIdentity?.authType === "user" ||
		callerIdentity?.authType === "oauth"
	) {
		if (!bearerToken) {
			throw new McpTaskError(
				-32_603,
				"Graph maintenance task authority cannot be revalidated",
			);
		}
		if (useServiceBinding) {
			headers["X-Forwarded-Authorization"] = `Bearer ${bearerToken}`;
			headers["X-Tedix-Caller-Type"] = "mcp-edge-user";
		} else {
			headers.Authorization = `Bearer ${bearerToken}`;
		}
	} else if (
		(callerIdentity?.authType === "tedi" ||
			callerIdentity?.authType === "service") &&
		callerIdentity.tediId
	) {
		headers["X-Tedix-Tedi-Id"] = callerIdentity.tediId;
		if ((callerIdentity.scopes ?? []).length > 0) {
			headers["X-Tedix-Tedi-Scopes"] = [
				...new Set([
					...callerIdentity.scopes!,
					...delegatedMachineScopes(callerIdentity.scopes!),
				]),
			].join(" ");
		}
	} else if (callerIdentity?.authType === "external_agent") {
		throw new McpTaskError(
			-32_603,
			"External agents cannot run graph projection maintenance",
		);
	} else if (requiresCredentialReplay) {
		if (!bearerToken) {
			throw new McpTaskError(
				-32_603,
				"Graph maintenance task credential cannot be replayed",
			);
		}
		headers.Authorization = `Bearer ${bearerToken}`;
	} else {
		throw new McpTaskError(
			-32_603,
			"Graph maintenance task authority cannot be revalidated",
		);
	}
	try {
		return await callApiRpc(
			env,
			endpoint,
			{ taskId },
			{
				headers,
				serviceBinding: useServiceBinding,
				timeoutMs: GRAPH_TASK_RPC_TIMEOUT_MS,
			},
		);
	} catch (error) {
		if (error instanceof Error && error.message.includes("timed out")) {
			throw new McpTaskError(
				-32_603,
				`graph maintenance request timed out after ${GRAPH_TASK_RPC_TIMEOUT_MS}ms`,
			);
		}
		throw new McpTaskError(
			-32_603,
			`graph maintenance request failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function graphGdsTaskState(taskId: string, value: unknown): McpTaskState {
	if (!isRecord(value) || value.id !== taskId) {
		throw McpTaskError.notFound(taskId);
	}
	const rawStatus = typeof value.status === "string" ? value.status : "queued";
	const status =
		rawStatus === "completed" && isRecord(value.result)
			? "completed"
			: rawStatus === "completed" || rawStatus === "failed"
				? "failed"
				: rawStatus === "cancelled"
					? "cancelled"
					: "working";
	const createdAt =
		typeof value.createdAt === "string"
			? value.createdAt
			: new Date().toISOString();
	const lastUpdatedAt =
		typeof value.lastUpdatedAt === "string" ? value.lastUpdatedAt : createdAt;
	const base = {
		taskId,
		status,
		createdAt,
		lastUpdatedAt,
		ttlMs: null,
		pollIntervalMs:
			typeof value.pollIntervalMs === "number" ? value.pollIntervalMs : 2_500,
	};
	if (status === "completed") {
		return {
			...base,
			status,
			result: isRecord(value.result)
				? { workflowId: value.workflowId, ...value.result }
				: { workflowId: value.workflowId },
		};
	}
	if (status === "failed") {
		return {
			...base,
			status,
			error: {
				code: -32_603,
				message:
					rawStatus === "completed"
						? "Graph GDS refresh completed without a valid atomic receipt"
						: typeof value.error === "string"
							? value.error
							: "Graph GDS refresh failed",
				data: { workflowId: value.workflowId },
			},
		};
	}
	if (status === "cancelled") return { ...base, status };
	return {
		...base,
		status: "working",
		statusMessage:
			rawStatus === "cancel_requested"
				? "Cancellation requested; waiting for the next safe GDS phase boundary."
				: "Graph GDS refresh is running in a durable Cloudflare Workflow.",
	};
}

export async function getGraphMaintenanceTaskState(
	context: GraphMaintenanceTaskContext,
	taskId: string,
): Promise<McpTaskState> {
	const { data, status } = await callGraphMaintenance(
		context,
		"memoryGraph/graph/maintenanceTaskStatus",
		taskId,
	);
	if (status === 404) throw McpTaskError.notFound(taskId);
	if (status >= 400) {
		throw new McpTaskError(-32_603, "Graph GDS task status request failed", {
			taskId,
			status,
		});
	}
	return graphGdsTaskState(taskId, data);
}

export async function cancelGraphMaintenanceTask(
	context: GraphMaintenanceTaskContext,
	taskId: string,
): Promise<void> {
	const { status } = await callGraphMaintenance(
		context,
		"memoryGraph/graph/maintenanceTaskCancel",
		taskId,
	);
	if (status === 404) throw McpTaskError.notFound(taskId);
	if (status >= 400) {
		throw new McpTaskError(-32_000, "Graph GDS task cancellation failed", {
			taskId,
			status,
		});
	}
}

import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import { McpTaskError, type McpTaskStatus } from "@tedix/mcp-shared/tasks";
import { contentFreeMcpException, createMcpLogger } from "../log";
import type { CallerIdentity } from "./caller-identity";
import {
	type CapturedCaller,
	createGenericTask,
	readGenericTaskInputSnapshot,
} from "./generic-task-store";
import type { ToolExecutionContext } from "./handler";
import {
	actingUserId,
	newUpstreamTaskId,
	stringField,
	type UpstreamCreatedTask,
} from "./upstream-task-ids";

const log = createMcpLogger("mcp.upstream_task");

/** Suggested poll cadence while the upstream task is still working. */
export const UPSTREAM_TASK_POLL_INTERVAL_MS = 2_500;
/**
 * Routing rows must outlive long upstream jobs, so they get a far longer TTL
 * than the generic 15 minutes. The row's own status/TTL is never projected to
 * the client — `tasks/get` resolves the upstream state live.
 */
const UPSTREAM_TASK_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Internal transport marker consumed by `tool-execution.ts` and rewritten by
 * the outer MCP transport into the protocol-native `resultType: "task"`
 * response. Never placed inside structuredContent.
 */
export interface UpstreamTaskMarker {
	taskId: string;
	status: McpTaskStatus;
	createdAt?: string;
	lastUpdatedAt?: string;
	ttlMs: number | null;
	pollIntervalMs: number;
}

/** How the original call authenticated to the upstream. */
export type UpstreamTaskAuthKind =
	| "connection"
	| "static"
	| "service"
	| "managed"
	| "gateway"
	| "none";

/**
 * The credential identity the original call selected. On every later poll the
 * re-resolved selection must match — a caller that would now land on a
 * different account never reads another account's task.
 */
export interface UpstreamTaskCredentialOwner {
	providerId: string;
	scope: string;
	organizationId?: string;
	userId?: string;
	connectionInstanceId?: string;
}

export interface UpstreamTaskRoute {
	url: string;
	upstreamTaskId: string;
	toolId: string;
	authKind: UpstreamTaskAuthKind;
	connectionLabel?: string;
	credentialOwner?: UpstreamTaskCredentialOwner;
}

export interface LinkUpstreamTaskInput {
	env: CloudflareEnv;
	appId: string;
	organizationId: string;
	toolId: string;
	requestId?: string;
	url: string;
	created: UpstreamCreatedTask;
	authKind: UpstreamTaskAuthKind;
	connectionLabel?: string;
	credentialOwner?: SelectedConnectionCredential;
	callerIdentity?: CallerIdentity;
}

export interface LinkedUpstreamTaskResult {
	data: Record<string, unknown>;
	task: UpstreamTaskMarker | null;
}

/**
 * Persist the gateway→upstream mapping and return the internal task marker.
 * If the routing row cannot be written the caller still gets the upstream's
 * task record as plain data — a task id that can never resolve is worse than
 * no task handle.
 */
export async function linkUpstreamTask(
	input: LinkUpstreamTaskInput,
): Promise<LinkedUpstreamTaskResult> {
	const taskId = newUpstreamTaskId();
	const pollIntervalMs =
		input.created.pollIntervalMs ?? UPSTREAM_TASK_POLL_INTERVAL_MS;
	const caller = input.callerIdentity;
	const subjectUserId = actingUserId(caller);
	const capturedCaller: CapturedCaller | undefined = caller
		? {
				authType: caller.authType,
				organizationId: input.organizationId,
				...(subjectUserId ? { userId: subjectUserId } : {}),
				...(caller.tediId ? { tediId: caller.tediId } : {}),
				...(input.connectionLabel
					? { connectionLabel: input.connectionLabel }
					: {}),
			}
		: undefined;
	try {
		await createGenericTask({
			env: input.env,
			taskId,
			orgId: input.organizationId,
			appId: input.appId,
			toolName: input.toolId,
			requestId: input.requestId ?? null,
			inputArgs: {
				upstream: {
					url: input.url,
					upstreamTaskId: input.created.taskId,
					toolId: input.toolId,
					authKind: input.authKind,
					...(input.connectionLabel
						? { connectionLabel: input.connectionLabel }
						: {}),
					...(input.credentialOwner
						? {
								credentialOwner: {
									providerId: input.credentialOwner.providerId,
									scope: input.credentialOwner.scope,
									...(input.credentialOwner.organizationId
										? {
												organizationId: input.credentialOwner.organizationId,
											}
										: {}),
									...("userId" in input.credentialOwner &&
									input.credentialOwner.userId
										? { userId: input.credentialOwner.userId }
										: {}),
									...(input.credentialOwner.connectionInstanceId
										? {
												connectionInstanceId:
													input.credentialOwner.connectionInstanceId,
											}
										: {}),
								},
							}
						: {}),
				},
			},
			caller: capturedCaller,
			ttlMs: UPSTREAM_TASK_TTL_MS,
			pollIntervalMs,
		});
	} catch (error) {
		log.error("Upstream task routing write failed", {
			event: "upstream_task.routing_write_failed",
			appId: input.appId,
			organizationId: input.organizationId,
			toolName: input.toolId,
			taskId,
			outcome: "unavailable",
			error: contentFreeMcpException(error),
		});
		return {
			data: {
				task: { id: input.created.taskId, status: input.created.status },
			},
			task: null,
		};
	}
	return {
		data: {
			task: {
				id: taskId,
				status: input.created.status,
				pollWith: "tasks/get",
			},
		},
		task: {
			taskId,
			status: input.created.status,
			...(input.created.createdAt
				? { createdAt: input.created.createdAt }
				: {}),
			...(input.created.lastUpdatedAt
				? { lastUpdatedAt: input.created.lastUpdatedAt }
				: {}),
			ttlMs: input.created.ttlMs,
			pollIntervalMs,
		},
	};
}

// =============================================================================
// POLL PATH — every tasks/* call re-resolves the caller's access first.
// =============================================================================

/** The tool descriptor fields the poll path needs for credential replay.
 * `config` stays the row's loose JSON; the stored `transport === "mcp"`
 * marker plus the field reads below supply the shape. */
export interface UpstreamTaskToolDescriptor {
	id?: string | null;
	toolId?: string;
	config?: Record<string, unknown> | null;
}

export interface UpstreamTaskHandlerInput {
	env: CloudflareEnv;
	organizationId: string;
	appId?: string;
	callerIdentity?: CallerIdentity;
	bearerToken?: string;
	connectionLabel?: string;
	/** Loaded tools for this surface — the owning row's config rebuilds auth. */
	tools?: ReadonlyArray<UpstreamTaskToolDescriptor>;
	resolveTool?: (
		toolId: string,
	) => Promise<UpstreamTaskToolDescriptor | undefined>;
}

const AUTH_KINDS: ReadonlySet<string> = new Set([
	"connection",
	"static",
	"service",
	"managed",
	"gateway",
	"none",
]);

/**
 * Resolve the routing row for one gateway task id, enforcing the org and
 * subject boundary. Missing rows, missing snapshots, a deleted owning tool
 * and a foreign subject are all indistinguishable not-found.
 */
export async function readUpstreamTaskRoute(
	input: UpstreamTaskHandlerInput,
	taskId: string,
): Promise<{ route: UpstreamTaskRoute; config: ToolConfig }> {
	const snapshot = await readGenericTaskInputSnapshot(
		input.env,
		taskId,
		input.organizationId,
		{
			preferReplica: true,
			subjectUserId: actingUserId(input.callerIdentity),
		},
	);
	const upstream = isRecord(snapshot?.upstream) ? snapshot.upstream : null;
	const url = stringField(upstream?.url);
	const upstreamTaskId = stringField(upstream?.upstreamTaskId);
	const toolId = stringField(upstream?.toolId);
	const authKind = stringField(upstream?.authKind);
	if (
		!url ||
		!upstreamTaskId ||
		!toolId ||
		!authKind ||
		!AUTH_KINDS.has(authKind)
	)
		throw McpTaskError.notFound(taskId);
	const tool = input.resolveTool
		? await input.resolveTool(toolId)
		: input.tools?.find(
				(descriptor) =>
					descriptor.toolId === toolId || descriptor.id === toolId,
			);
	// The owning row must still exist and still serve MCP — a rewritten tool
	// can never prove it would replay the same credential leg.
	if (!tool?.config || tool.config.transport !== "mcp")
		throw McpTaskError.notFound(taskId);
	const config = tool.config as unknown as ToolConfig;
	const owner = isRecord(upstream?.credentialOwner)
		? upstream.credentialOwner
		: null;
	return {
		route: {
			url,
			upstreamTaskId,
			toolId,
			authKind: authKind as UpstreamTaskAuthKind,
			connectionLabel: stringField(upstream?.connectionLabel),
			credentialOwner:
				owner && typeof owner.providerId === "string"
					? {
							providerId: owner.providerId,
							scope: typeof owner.scope === "string" ? owner.scope : "tenant",
							organizationId: stringField(owner.organizationId),
							userId: stringField(owner.userId),
							connectionInstanceId: stringField(owner.connectionInstanceId),
						}
					: undefined,
		},
		config,
	};
}

/**
 * Minimal execution context for credential and policy re-resolution. Every
 * check inside `fetchConnectionToken` and `resolveOrgToolGateway` runs on the
 * polling caller's live identity, so revoked grants and changed policy stop a
 * poll exactly as they would stop a fresh `tools/call`.
 */
export function taskPollContext(
	input: UpstreamTaskHandlerInput,
	config: ToolConfig,
	toolId: string,
	connectionLabel: string | undefined,
): ToolExecutionContext<ToolConfig> {
	return {
		env: input.env,
		appId: input.appId ?? "",
		app: {
			id: input.appId ?? "",
			slug: "",
			name: "",
			organizationId: input.organizationId,
		} as ToolExecutionContext["app"],
		appCapabilities: {},
		config,
		toolId,
		requestId: "task-poll",
		callerIdentity: input.callerIdentity,
		connectionLabel,
		bearerToken: input.bearerToken,
	};
}

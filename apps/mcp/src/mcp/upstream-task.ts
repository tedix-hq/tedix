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

import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connections";
import {
	DOCS_TOOL_SCOPES,
	type DocsToolName,
} from "@tedix/api-contract/contracts/docs-tool-scopes";
import {
	McpTaskError,
	type McpTaskState,
	type McpTaskStatus,
} from "@tedix/mcp-shared/tasks";
import {
	CALLER_TRUST_HEADER,
	resolveCallerTrustTier,
} from "@tedix/mcp-shared/auth/caller-trust";
import { requiredTediMcpToolScope } from "@tedix/mcp-shared/auth/scopes";
import { contentFreeMcpException, createMcpLogger } from "../log";
import {
	actingMemberSubject,
	normalizeCallerIdentity,
	type CallerIdentity,
} from "./caller-identity";
import {
	type CapturedCaller,
	createGenericTask,
	readGenericTaskInputSnapshot,
} from "./generic-task-store";
import {
	fetchConnectionToken,
	getClientCredentialsCacheKey,
	resolveClientCredentialsToken,
} from "./handler-connection-credentials";
import {
	getTedixManagedTediHost,
	resolveManagedMcpAuthHeaders,
} from "./managed-mcp-auth";
import { resolveServiceBinding } from "./service-binding";
import {
	readToolConfigExtension,
	readToolConfigString,
} from "./tool-config-extensions";
import { resolveOrgToolGateway } from "./tool-gateway";
import type { ToolExecutionContext } from "./handler";
import type { UpstreamTaskMethod } from "./upstream-task-client";

const log = createMcpLogger("mcp.upstream_task");

export const UPSTREAM_TASK_PREFIX = "upstream-";

const UPSTREAM_TASK_TIMEOUT_MS = 10_000;
/** Suggested poll cadence while the upstream task is still working. */
const UPSTREAM_TASK_POLL_INTERVAL_MS = 2_500;
/**
 * Routing rows must outlive long upstream jobs, so they get a far longer TTL
 * than the generic 15 minutes. The row's own status/TTL is never projected to
 * the client — `tasks/get` resolves the upstream state live.
 */
const UPSTREAM_TASK_TTL_MS = 24 * 60 * 60 * 1000;

export function isUpstreamTaskId(taskId: string): boolean {
	return taskId.startsWith(UPSTREAM_TASK_PREFIX);
}

/** Mint a fresh `upstream-<uuid>` task id. */
export function newUpstreamTaskId(): string {
	return `${UPSTREAM_TASK_PREFIX}${crypto.randomUUID()}`;
}

const MCP_TASK_STATUSES: ReadonlySet<string> = new Set([
	"working",
	"input_required",
	"completed",
	"failed",
	"cancelled",
]);

function taskStatus(value: unknown): McpTaskStatus {
	return typeof value === "string" && MCP_TASK_STATUSES.has(value)
		? (value as McpTaskStatus)
		: "working";
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

/** A task the upstream created for a `tools/call`, in either wire dialect. */
export interface UpstreamCreatedTask {
	taskId: string;
	status: McpTaskStatus;
	createdAt?: string;
	lastUpdatedAt?: string;
	ttlMs: number | null;
	pollIntervalMs?: number;
	statusMessage?: string;
}

/**
 * Detect a CreateTaskResult in a `tools/call` result. Two dialects:
 * the Tedix envelope (`resultType: "task"` with fields at top level) and the
 * spec vocabulary (`{task: {...}}` with `ttl`/`pollInterval` names). Returns
 * null for a normal synchronous result.
 */
export function readUpstreamCreateTaskResult(
	result: unknown,
): UpstreamCreatedTask | null {
	if (!isRecord(result)) return null;
	if (
		result.resultType === "task" &&
		typeof result.taskId === "string" &&
		result.taskId
	) {
		return {
			taskId: result.taskId,
			status: taskStatus(result.status),
			createdAt: stringField(result.createdAt),
			lastUpdatedAt: stringField(result.lastUpdatedAt),
			ttlMs: typeof result.ttlMs === "number" ? result.ttlMs : null,
			pollIntervalMs:
				typeof result.pollIntervalMs === "number"
					? result.pollIntervalMs
					: undefined,
			statusMessage: stringField(result.statusMessage),
		};
	}
	const task = isRecord(result.task) ? result.task : null;
	if (task && typeof task.taskId === "string" && task.taskId) {
		return {
			taskId: task.taskId,
			status: taskStatus(task.status),
			createdAt: stringField(task.createdAt),
			lastUpdatedAt: stringField(task.lastUpdatedAt),
			ttlMs: typeof task.ttl === "number" ? task.ttl : null,
			pollIntervalMs:
				typeof task.pollInterval === "number" ? task.pollInterval : undefined,
			statusMessage: stringField(task.statusMessage),
		};
	}
	return null;
}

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

interface UpstreamTaskRoute {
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
 * The human whose personal access the caller may replay. Mirrors
 * `credentialActingUserId` in handler-connection-credentials: a tedi or M2M
 * caller's `userId` names a machine record, not an acting human.
 */
function actingUserId(caller: CallerIdentity | undefined): string | undefined {
	if (!caller?.userId) return undefined;
	if (caller.authType === "oauth" || caller.authType === "user") {
		return caller.userId;
	}
	if (caller.authType === "service" && caller.kernel === true) {
		return caller.userId;
	}
	return undefined;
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
async function readUpstreamTaskRoute(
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
function taskPollContext(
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

/**
 * Rebuild the outbound headers for one upstream tasks/* call, re-resolving
 * the credential leg exactly as a fresh `tools/call` would. Throws
 * `McpTaskError` when access can no longer be proven.
 */
async function upstreamTaskCallTarget(
	input: UpstreamTaskHandlerInput,
	route: UpstreamTaskRoute,
	config: ToolConfig,
	taskId: string,
): Promise<{
	url: string;
	headers: Record<string, string>;
	fetcher: typeof globalThis.fetch;
	modernOnly: boolean;
}> {
	const env = input.env;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	const connectionLabel = route.connectionLabel ?? input.connectionLabel;
	if (connectionLabel) {
		headers["X-Tedix-Connection-Label"] = connectionLabel;
	}
	let url = route.url;
	let fetcher: typeof globalThis.fetch = globalThis.fetch.bind(globalThis);
	let modernOnly = false;
	const ctx = taskPollContext(input, config, route.toolId, connectionLabel);
	const isDev = env.ENVIRONMENT === "development";

	switch (route.authKind) {
		case "connection": {
			if (config.auth?.type !== "connection" || !config.auth.connectionId) {
				throw McpTaskError.notFound(taskId);
			}
			const credentialResult = await fetchConnectionToken(
				ctx,
				config.auth.connectionId,
				config.auth.credentialScope ?? config.auth.scope,
				config.auth.scopes,
				connectionLabel,
				config.auth.credentialPreference,
				{},
			);
			if (!credentialResult.token) {
				throw new McpTaskError(
					-32_603,
					"Connection credential is no longer available for this task",
					{ taskId, status: credentialResult.status },
				);
			}
			const owner = route.credentialOwner;
			if (owner) {
				const selected = credentialResult.selectedCredential;
				if (
					!selected ||
					selected.providerId !== owner.providerId ||
					selected.scope !== owner.scope ||
					(selected.organizationId ?? undefined) !== owner.organizationId ||
					("userId" in selected ? selected.userId : undefined) !==
						owner.userId ||
					(selected.connectionInstanceId ?? undefined) !==
						owner.connectionInstanceId
				) {
					throw new McpTaskError(
						-32_603,
						"The credential the upstream task was created under changed; refusing to poll it",
						{ taskId },
					);
				}
			}
			let token = credentialResult.token;
			if (config.auth.clientCredentials?.tokenUrl) {
				const result = await resolveClientCredentialsToken(
					token,
					config.auth.clientCredentials.tokenUrl,
					config.auth.clientCredentials.grantType ?? "client_credentials",
					getClientCredentialsCacheKey(
						input.callerIdentity?.tediId ??
							input.callerIdentity?.organizationId ??
							"",
						config.auth.connectionId,
						config.auth.clientCredentials.tokenUrl,
						connectionLabel,
					),
					isDev,
				);
				if (!result.token) {
					throw new McpTaskError(
						-32_603,
						result.error ?? "Client credentials exchange failed",
						{ taskId },
					);
				}
				token = result.token;
			}
			const headerName = config.auth.header ?? "Authorization";
			const template = config.auth.template ?? "Bearer {token}";
			const finalToken =
				config.auth.encoding === "base64" ? btoa(token) : token;
			headers[headerName] = template.replace("{token}", finalToken);
			break;
		}
		case "static": {
			if (config.auth?.type !== "header" || !config.auth.value) {
				throw McpTaskError.notFound(taskId);
			}
			headers[config.auth.header ?? "Authorization"] = config.auth.value;
			break;
		}
		case "service": {
			const binding = resolveServiceBinding(route.url, env);
			if (!binding) throw McpTaskError.notFound(taskId);
			fetcher = binding.fetch.bind(binding);
			if (!env.PLATFORM_SERVICE_TOKEN) {
				throw new McpTaskError(
					-32_603,
					"Platform service token is not configured",
					{ taskId },
				);
			}
			headers.Authorization = `Bearer ${env.PLATFORM_SERVICE_TOKEN}`;
			headers["X-Service-Binding"] = "true";
			const managedTediHost = getTedixManagedTediHost(route.url);
			if (managedTediHost) {
				modernOnly = true;
				headers["X-Tedix-Host"] = managedTediHost;
				const targetTediOrgId = readToolConfigString(
					config,
					"_aggregateTediOrgId",
				);
				headers[CALLER_TRUST_HEADER] = resolveCallerTrustTier(
					input.callerIdentity,
					targetTediOrgId,
				);
				const aggregateRemoteName = readToolConfigExtension(
					config,
					"_aggregateTediRemoteName",
				);
				const namespacedRemoteName = route.toolId.includes("__")
					? route.toolId.slice(route.toolId.indexOf("__") + 2)
					: route.toolId.includes(":")
						? route.toolId.slice(route.toolId.lastIndexOf(":") + 1)
						: route.toolId.includes(".")
							? route.toolId.slice(route.toolId.lastIndexOf(".") + 1)
							: null;
				const delegatedToolName =
					typeof aggregateRemoteName === "string"
						? aggregateRemoteName
						: (namespacedRemoteName ?? config.mcpToolName ?? route.toolId);
				headers["X-Tedix-Tedi-Scopes"] =
					requiredTediMcpToolScope(delegatedToolName);
				headers["X-Tedix-Mcp-Delegated-Tool"] = delegatedToolName;
				const aggregateTediOrgId = readToolConfigExtension(
					config,
					"_aggregateTediOrgId",
				);
				headers["X-Tedix-Org-Id"] =
					typeof aggregateTediOrgId === "string"
						? aggregateTediOrgId
						: input.organizationId;
				const actingMember = actingMemberSubject(input.callerIdentity);
				if (actingMember) headers["X-Tedix-Acting-User"] = actingMember;
			} else if (binding === env.DOCS) {
				modernOnly = true;
				const delegatedScope =
					DOCS_TOOL_SCOPES[(config.mcpToolName ?? "") as DocsToolName];
				if (delegatedScope) {
					headers["X-Tedix-Delegated-Scope"] = delegatedScope;
				}
			}
			if (
				input.bearerToken &&
				(input.callerIdentity?.authType === "oauth" ||
					input.callerIdentity?.authType === "user" ||
					input.callerIdentity?.authType === "external_agent")
			) {
				headers["X-Forwarded-Authorization"] = `Bearer ${input.bearerToken}`;
			}
			if (input.callerIdentity) {
				const actor = normalizeCallerIdentity(input.callerIdentity);
				headers["X-Tedix-Actor-Type"] = actor.actorType;
				headers["X-Tedix-Actor-Id"] = actor.actorId;
				if (actor.externalAgentSessionId) {
					headers["X-Tedix-Agent-Session-Id"] = actor.externalAgentSessionId;
				}
			}
			// Docs may also carry the caller's governed provider credential on a
			// dedicated internal header (private checkouts); the same re-check
			// applies as the standalone connection leg below.
			if (
				binding === env.DOCS &&
				config.auth?.type === "connection" &&
				config.auth.connectionId
			) {
				const providerResult = await fetchConnectionToken(
					ctx,
					config.auth.connectionId,
					config.auth.credentialScope ?? config.auth.scope,
					config.auth.scopes,
					connectionLabel,
					config.auth.credentialPreference,
					{},
				);
				if (!providerResult.token) {
					throw new McpTaskError(
						-32_603,
						"Connection credential is no longer available for this task",
						{ taskId, status: providerResult.status },
					);
				}
				const owner = route.credentialOwner;
				if (owner) {
					const selected = providerResult.selectedCredential;
					if (
						!selected ||
						selected.providerId !== owner.providerId ||
						selected.scope !== owner.scope ||
						(selected.organizationId ?? undefined) !== owner.organizationId ||
						("userId" in selected ? selected.userId : undefined) !==
							owner.userId ||
						(selected.connectionInstanceId ?? undefined) !==
							owner.connectionInstanceId
					) {
						throw new McpTaskError(
							-32_603,
							"The credential the upstream task was created under changed; refusing to poll it",
							{ taskId },
						);
					}
				}
				const finalToken =
					config.auth.encoding === "base64"
						? btoa(providerResult.token)
						: providerResult.token;
				const template = config.auth.template ?? "Bearer {token}";
				headers["X-Tedix-Provider-Authorization"] = template.replace(
					"{token}",
					finalToken,
				);
			}
			break;
		}
		case "managed": {
			const aggregateTediId = readToolConfigExtension(
				config,
				"_aggregateTediId",
			);
			const aggregateTediOrgId = readToolConfigExtension(
				config,
				"_aggregateTediOrgId",
			);
			Object.assign(
				headers,
				await resolveManagedMcpAuthHeaders({
					serverUrl: route.url,
					env,
					tediId:
						typeof aggregateTediId === "string"
							? aggregateTediId
							: (input.callerIdentity?.tediId ?? null),
					orgId:
						typeof aggregateTediOrgId === "string"
							? aggregateTediOrgId
							: input.organizationId,
				}),
			);
			break;
		}
		case "gateway": {
			const resolution = await resolveOrgToolGateway(ctx);
			if (resolution.kind !== "ready") {
				throw new McpTaskError(
					-32_603,
					`Organization tool gateway is not usable: ${
						resolution.kind === "none"
							? "no gateway is configured anymore"
							: resolution.reason
					}`,
					{ taskId },
				);
			}
			const gateway = resolution.gateway;
			// Policy may have moved the endpoint since create; poll the
			// re-resolved one, with the same redirect veto as tools/call.
			url = gateway.endpoint;
			fetcher = async (fetchInput, init) => {
				const response = await globalThis.fetch(fetchInput, {
					...init,
					redirect: "manual",
				});
				if (response.status >= 300 && response.status < 400)
					throw new Error(
						`organization tool gateway attempted a redirect (status ${response.status})`,
					);
				return response;
			};
			headers[gateway.authHeader] =
				gateway.authHeader === "authorization"
					? `Bearer ${gateway.credential}`
					: gateway.credential;
			break;
		}
		case "none":
			break;
	}
	return { url, headers, fetcher, modernOnly };
}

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
function upstreamTaskResultToState(
	taskId: string,
	result: Record<string, unknown>,
): McpTaskState {
	const record =
		isRecord(result.task) && typeof result.task.taskId === "string"
			? result.task
			: result;
	const status = taskStatus(record.status);
	const createdAt = stringField(record.createdAt) ?? new Date().toISOString();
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
		lastUpdatedAt: stringField(record.lastUpdatedAt) ?? createdAt,
		ttlMs: ttl,
	};
	if (typeof record.statusMessage === "string") {
		state.statusMessage = record.statusMessage;
	}
	if (status === "working" || status === "input_required") {
		state.pollIntervalMs =
			typeof record.pollIntervalMs === "number"
				? record.pollIntervalMs
				: typeof record.pollInterval === "number"
					? record.pollInterval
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
					? error.message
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
): Promise<Record<string, unknown>> {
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
		return outcome.result;
	} finally {
		clearTimeout(timer);
	}
}

/** `tasks/get` for a gateway `upstream-<uuid>` id. */
export async function getUpstreamTaskState(
	input: UpstreamTaskHandlerInput,
	taskId: string,
): Promise<McpTaskState> {
	const result = await callUpstreamTask(input, taskId, "tasks/get");
	return upstreamTaskResultToState(taskId, result);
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

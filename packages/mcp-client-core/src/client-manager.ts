import {
	ProtocolError,
	ProtocolErrorCode,
	TRACEPARENT_META_KEY,
	TRACESTATE_META_KEY,
} from "@modelcontextprotocol/client";
import { buildMcpParamHeaders } from "@tedix/mcp-shared/mcp-param-headers";
import { type McpTaskState } from "@tedix/mcp-shared/tasks";
import {
	outboundTraceMeta,
	type TraceContext,
} from "@tedix/mcp-shared/trace-context";
import type {
	McpConnection,
	McpGuidanceInfo,
	McpPromptInfo,
	McpResourceInfo,
	McpResourceTemplateInfo,
	McpServerConfig,
	McpToolInfo,
} from "./types";
import { createAgentElicitationResolver } from "./elicitation-resolver";
import {
	createStatelessTransport,
	isHeaderMismatchError,
} from "./stateless-transport";
import { createTaskClient } from "./tasks";
import { mapToolsListResult } from "./list-mappers";
import { isAuthRecoveryError, isTransportRecoveryError } from "./recovery";
import { priorDiscoveryFromConnection } from "./discovery-cache";
import type { ManagedConnection, BoundedPriorDiscovery } from "./connections";
import {
	assertNoAuthRecoveryResult,
	resolveRequestHeaders,
} from "./client-auth";
import {
	closeConnection,
	connect,
	connectStatelessSnapshot,
	disconnect,
	disconnectAll,
	listConnections,
	openConnection,
	reconnect,
	refreshConnection,
} from "./client-connections";
import {
	cancelTask,
	getTask,
	resolveTaskResult,
	resumeTask,
	taskServerConfig,
	updateTask,
} from "./client-tasks";
import {
	complete,
	getPrompt,
	getSkill,
	listGuidanceResources,
	listPrompts,
	listResourceTemplates,
	listResources,
	listTools,
	readDirectory,
	readGuidance,
	readResource,
	serverSupportsCompletions,
	serverSupportsDirectoryRead,
} from "./client-resources";

/**
 * MCP 2026-07-28 `completion/complete` (autocomplete) request/response shapes.
 * `ref/prompt` completes a prompt argument; `ref/resource` completes a
 * resource URI-template variable.
 */
export type McpCompletionRef =
	| {
			type: "ref/prompt";
			name: string;
	  }
	| {
			type: "ref/resource";
			uri: string;
	  };

export interface McpCompletionResult {
	values: string[];
	total?: number;
	hasMore?: boolean;
}

export interface McpManagerOptions {
	/** Request-only hosts discover optional guidance only when explicitly refreshed. */
	deferOptionalDiscovery?: boolean;
	guidanceMaxChars?: number;
	guidanceSummaryMaxChars?: number;
	disabledSkills?: string[];
	traceContext?: () => TraceContext | null | undefined;
	/** Bounded, credential-free visibility into private discovery cache behavior. */
	onDiscoveryCacheEvent?: (event: McpDiscoveryCacheEvent) => void;
	/**
	 * Per-call timeout for the OPTIONAL stateless-snapshot lists
	 * (`resources/list`, `resources/templates/list`, `prompts/list`). The
	 * required `tools/list` is never bounded here — the outer connect timeout
	 * governs it. A slow optional list that crosses this bound degrades to an
	 * empty result (exactly like a rejected list) instead of gating the whole
	 * snapshot behind its latency.
	 *
	 * Why this exists: on an aggregate gateway `resources/list` enumerates skill
	 * resources across every assigned app and can run 8-10 s while `tools/list`
	 * returns in ~1.5 s. `loadStatelessSnapshot` awaits all four via
	 * `Promise.allSettled`, so without this bound the optional lists set the
	 * connect wall clock — pushing a Code-Mode connect past a tight
	 * `connectTimeoutMs` and poisoning the caller's sync-failure backoff even
	 * though the tool surface the turn needs was ready seconds earlier.
	 *
	 * Undefined (default) = unbounded, preserving prior behavior for callers
	 * with a generous connect budget.
	 */
	optionalSnapshotListTimeoutMs?: number;
}

export interface McpDiscoveryCacheEvent {
	outcome: "hit" | "miss";
	endpoint: string;
	modern: boolean;
	ttlMs: number;
	/** Stable SHA-256 of the discovery result, never of request headers. */
	digest?: string;
}

export class McpClientManager {
	rawMcpPost(
		...args: Parameters<
			ReturnType<typeof createStatelessTransport>["rawMcpPost"]
		>
	): Promise<unknown> {
		return this.stateless.rawMcpPost(...args);
	}
	// Shared with the sibling client-* modules; not part of the public API.
	readonly stateless;
	readonly tasks;
	readonly connections = new Map<string, ManagedConnection>();
	readonly reconnectInFlight = new Map<string, Promise<ManagedConnection>>();
	readonly maxConnections: number;
	readonly guidanceMaxChars: number;
	readonly guidanceSummaryMaxChars: number;
	readonly disabledSkills: Set<string>;
	private readonly traceContext?: () => TraceContext | null | undefined;
	readonly deferOptionalDiscovery: boolean;

	constructor(maxConnections = 50, options: McpManagerOptions = {}) {
		this.maxConnections = maxConnections;
		this.stateless = createStatelessTransport(
			options,
			(config) => resolveRequestHeaders(config),
			() => this.outboundTraceContext(),
		);
		this.tasks = createTaskClient(
			this.stateless,
			(serverId) => taskServerConfig(this, serverId),
			() => this.outboundTraceContext(),
		);
		this.deferOptionalDiscovery = options.deferOptionalDiscovery ?? false;
		this.guidanceMaxChars = options.guidanceMaxChars ?? 4000;
		this.guidanceSummaryMaxChars = options.guidanceSummaryMaxChars ?? 220;
		this.disabledSkills = new Set(options.disabledSkills ?? []);
		this.traceContext = options.traceContext;
	}

	outboundTraceContext(): {
		headers: Record<string, string>;
		meta: Record<string, unknown>;
	} {
		const context = this.traceContext?.();
		const extraMeta =
			context?.metadata && typeof context.metadata === "object"
				? context.metadata
				: {};
		const traceId =
			typeof context?.traceId === "string" ? context.traceId.trim() : "";
		if (!traceId) return { headers: {}, meta: { ...extraMeta } };
		const meta = outboundTraceMeta(traceId, context?.tracestate ?? undefined);
		const headers: Record<string, string> = {
			"X-Trace-Id": traceId,
			"X-Tedix-Trace-Id": traceId,
		};
		if (meta[TRACEPARENT_META_KEY]) {
			headers.traceparent = meta[TRACEPARENT_META_KEY];
		}
		if (meta[TRACESTATE_META_KEY]) {
			headers.tracestate = meta[TRACESTATE_META_KEY];
		}
		return { headers, meta: { ...extraMeta, ...meta } };
	}

	connect(
		serverId: string,
		config: McpServerConfig,
		options?: { signal?: AbortSignal; priorDiscovery?: BoundedPriorDiscovery },
	): Promise<McpConnection> {
		return connect(this, serverId, config, options);
	}

	connectStatelessSnapshot(
		serverId: string,
		config: McpServerConfig,
	): Promise<McpConnection> {
		return connectStatelessSnapshot(this, serverId, config);
	}

	disconnect(serverId: string): Promise<void> {
		return disconnect(this, serverId);
	}

	disconnectAll(): Promise<void> {
		return disconnectAll(this);
	}

	listConnections(): McpConnection[] {
		return listConnections(this);
	}

	reconnect(
		serverId: string,
		signal?: AbortSignal,
	): Promise<ManagedConnection> {
		return reconnect(this, serverId, signal);
	}

	refreshConnection(
		serverId: string,
		options: { allowRecovery?: boolean } = {},
	): Promise<McpConnection> {
		return refreshConnection(this, serverId, options);
	}

	listTools(serverId?: string): McpToolInfo[] {
		return listTools(this, serverId);
	}

	async callTool(
		serverId: string,
		toolName: string,
		args?: Record<string, unknown>,
		options?: {
			signal?: AbortSignal;
			embeddedSessionToken?: string;
			onTaskInputRequired?: McpServerConfig["onTaskInputRequired"] | null;
		},
	): Promise<unknown> {
		const original = this.connections.get(serverId);
		if (!original) throw new Error(`Connection "${serverId}" not found.`);
		const signal = options?.signal;
		signal?.throwIfAborted();
		const originalResolver =
			options && Object.hasOwn(options, "onTaskInputRequired")
				? (options.onTaskInputRequired ?? createAgentElicitationResolver({}))
				: createAgentElicitationResolver({});
		const resolver: McpServerConfig["onTaskInputRequired"] = async (input) => {
			signal?.throwIfAborted();
			const result = await originalResolver(input);
			signal?.throwIfAborted();
			return result;
		};
		const bindInvocation = (
			connection: ManagedConnection,
		): ManagedConnection => ({
			...connection,
			config: { ...connection.config, onTaskInputRequired: resolver },
			get tools() {
				return connection.tools;
			},
			set tools(value) {
				connection.tools = value;
			},
		});
		const conn = bindInvocation(original);
		// Private proof belongs to this request only, never shared connection state.
		if (options?.embeddedSessionToken) {
			const result = await this.callToolWithSchemaRefresh(
				conn,
				toolName,
				args ?? {},
				options.embeddedSessionToken,
				signal,
			);
			return resolveTaskResult(this, conn.config, result, signal);
		}

		const retrySafe = this.isToolRetrySafe(conn, toolName);
		try {
			return await this.callToolOnConnectionWithAuthResultCheck(
				conn,
				toolName,
				args,
				signal,
			);
		} catch (firstError) {
			signal?.throwIfAborted();
			if (!this.shouldRecoverToolCall(firstError, retrySafe)) {
				throw firstError;
			}

			let recovered = conn;
			try {
				recovered = bindInvocation(await this.reconnect(serverId, signal));
			} catch (reconnectError) {
				signal?.throwIfAborted();
				if (!this.shouldRecoverToolCall(reconnectError, retrySafe)) {
					throw firstError;
				}
			}

			try {
				return await this.callToolOnConnectionWithAuthResultCheck(
					recovered,
					toolName,
					args,
					signal,
				);
			} catch (secondError) {
				signal?.throwIfAborted();
				if (!this.shouldRecoverToolCall(secondError, retrySafe)) {
					throw secondError;
				}
			}

			try {
				return assertNoAuthRecoveryResult(
					await this.callToolWithFreshClient(recovered, toolName, args, signal),
					toolName,
				);
			} catch (thirdError) {
				signal?.throwIfAborted();
				if (!this.shouldRecoverToolCall(thirdError, retrySafe)) {
					throw thirdError;
				}
			}

			return this.callToolWithStatelessPost(recovered, toolName, args, signal);
		}
	}

	private shouldRecoverToolCall(error: unknown, retrySafe: boolean): boolean {
		if (isAuthRecoveryError(error)) return true;
		return retrySafe && isTransportRecoveryError(error);
	}

	private isToolRetrySafe(conn: ManagedConnection, toolName: string): boolean {
		const toolInfo = conn.tools.find((tool) => tool.name === toolName);
		const annotations = toolInfo?.annotations;
		if (!annotations || annotations.destructiveHint) return false;
		return Boolean(annotations.readOnlyHint || annotations.idempotentHint);
	}

	getTask(serverId: string, taskId: string): Promise<McpTaskState> {
		return getTask(this, serverId, taskId);
	}

	resumeTask(
		serverId: string,
		taskId: string,
		options?: Parameters<typeof resumeTask>[3],
	): Promise<unknown> {
		return resumeTask(this, serverId, taskId, options);
	}

	updateTask(
		serverId: string,
		taskId: string,
		inputResponses: Record<string, unknown>,
	): Promise<void> {
		return updateTask(this, serverId, taskId, inputResponses);
	}

	cancelTask(serverId: string, taskId: string): Promise<void> {
		return cancelTask(this, serverId, taskId);
	}

	private async callToolOnConnectionWithAuthResultCheck(
		conn: ManagedConnection,
		toolName: string,
		args?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		const result = await this.callToolOnConnection(
			conn,
			toolName,
			args,
			signal,
		);
		return assertNoAuthRecoveryResult(result, toolName);
	}

	private async callToolOnConnection(
		conn: ManagedConnection,
		toolName: string,
		args?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		const callArgs = args ?? {};
		const toolInfo = conn.tools.find((tool) => tool.name === toolName);
		const paramHeaders = buildMcpParamHeaders(toolInfo?.inputSchema, callArgs);
		if (conn.mode === "stateless" || Object.keys(paramHeaders).length > 0) {
			const result = await this.callToolWithSchemaRefresh(
				conn,
				toolName,
				callArgs,
				undefined,
				signal,
			);
			return resolveTaskResult(this, conn.config, result, signal);
		}
		const trace = this.outboundTraceContext();
		let result;
		try {
			result = await conn.client.callTool(
				{
					name: toolName,
					arguments: args,
					...(Object.keys(trace.meta).length > 0 ? { _meta: trace.meta } : {}),
				},
				{ signal },
			);
		} catch (error) {
			// Validation happens AFTER dispatch. Refresh metadata for the next call,
			// but preserve this failure: replay could duplicate a completed action.
			if (
				ProtocolError.isInstance(error) &&
				error.code === ProtocolErrorCode.InvalidParams &&
				error.message.includes(
					"Structured content does not match the tool's output schema:",
				)
			) {
				await this.refreshConnection(conn.info.serverId, {
					allowRecovery: false,
				}).catch((refreshError) => {
					console.error(
						"[mcp-client-core] tool schema refresh failed:",
						refreshError instanceof Error
							? refreshError.message
							: String(refreshError),
					);
				});
			}
			throw error;
		}
		return resolveTaskResult(this, conn.config, result, signal);
	}

	private async callToolWithFreshClient(
		conn: ManagedConnection,
		toolName: string,
		args?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		const fresh = await openConnection(
			this,
			conn.info.serverId,
			conn.config,
			priorDiscoveryFromConnection(conn),
			signal,
		);
		fresh.tools = conn.tools;
		try {
			return await this.callToolOnConnection(fresh, toolName, args, signal);
		} finally {
			await closeConnection(fresh).catch(() => {});
		}
	}

	private async callToolWithStatelessPost(
		conn: ManagedConnection,
		toolName: string,
		args?: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<unknown> {
		const callArgs = args ?? {};
		const result = await this.callToolWithSchemaRefresh(
			conn,
			toolName,
			callArgs,
			undefined,
			signal,
		);
		return resolveTaskResult(this, conn.config, result, signal);
	}

	/**
	 * MCP 2026-07-28 HeaderMismatch recovery. A `tools/call` rejected with
	 * -32020 has not executed. Refresh the authoritative tool schema, rebuild
	 * Mcp-Param-* bindings, and retry the original call exactly once.
	 */
	private async callToolWithSchemaRefresh(
		conn: ManagedConnection,
		toolName: string,
		callArgs: Record<string, unknown>,
		embeddedSessionToken?: string,
		signal?: AbortSignal,
	): Promise<unknown> {
		const call = (): Promise<unknown> => {
			const toolInfo = conn.tools.find((tool) => tool.name === toolName);
			return this.rawMcpPost(
				conn.config,
				"tools/call",
				{
					name: toolName,
					arguments: callArgs,
					...(embeddedSessionToken
						? { _meta: { "tedix/embedded-session": embeddedSessionToken } }
						: {}),
				},
				buildMcpParamHeaders(toolInfo?.inputSchema, callArgs),
				undefined,
				signal,
			);
		};

		try {
			return await call();
		} catch (error) {
			if (!isHeaderMismatchError(error)) throw error;
			const tools = await this.stateless.rawMcpListAll(
				conn.config,
				"tools/list",
				"tools",
			);
			conn.tools = mapToolsListResult(conn.info.serverId, tools);
			return call();
		}
	}

	listResources(serverId?: string): McpResourceInfo[] {
		return listResources(this, serverId);
	}

	listResourceTemplates(serverId?: string): McpResourceTemplateInfo[] {
		return listResourceTemplates(this, serverId);
	}

	readResource(serverId: string, uri: string): Promise<unknown> {
		return readResource(this, serverId, uri);
	}

	getSkill(serverId: string, uri: string): Promise<unknown> {
		return getSkill(this, serverId, uri);
	}

	serverSupportsDirectoryRead(serverId: string): boolean {
		return serverSupportsDirectoryRead(this, serverId);
	}

	readDirectory(
		serverId: string,
		uri: string,
		cursor?: string,
	): Promise<unknown> {
		return readDirectory(this, serverId, uri, cursor);
	}

	listPrompts(serverId?: string): McpPromptInfo[] {
		return listPrompts(this, serverId);
	}

	getPrompt(
		serverId: string,
		name: string,
		args?: Record<string, string>,
	): Promise<unknown> {
		return getPrompt(this, serverId, name, args);
	}

	serverSupportsCompletions(serverId: string): boolean {
		return serverSupportsCompletions(this, serverId);
	}

	complete(
		serverId: string,
		ref: McpCompletionRef,
		argument: { name: string; value: string },
		context?: { arguments?: Record<string, string> },
	): Promise<McpCompletionResult> {
		return complete(this, serverId, ref, argument, context);
	}

	listGuidanceResources(serverId?: string): McpGuidanceInfo[] {
		return listGuidanceResources(this, serverId);
	}

	readGuidance(
		serverId: string,
		uri: string,
	): Promise<{ text: string; guidance: McpGuidanceInfo }> {
		return readGuidance(this, serverId, uri);
	}
}

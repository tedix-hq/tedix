import {
	CLIENT_CAPABILITIES_META_KEY,
	CLIENT_INFO_META_KEY,
	PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/client";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { collectBoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import type { McpServerConfig } from "./types";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { guardedMcpFetch } from "./managed-fetch";
import {
	MODERN_CLIENT_INFO,
	statelessClientCapabilities,
} from "./client-capabilities";
import type {
	StatelessRequestContext,
	McpListKey,
	McpListSnapshots,
} from "./connections";
import {
	mapToolsListResult,
	mapResourcesListResult,
	mapResourceTemplatesListResult,
	mapPromptsListResult,
} from "./list-mappers";
import {
	createStatelessRequestContextResolver,
	type DiscoveryCacheEvent,
} from "./stateless-discovery";
import { modernRequestHeaders } from "./stateless-headers";
import { readMcpResponse } from "./stateless-response";

const MAX_SYNC_INPUT_ROUNDS = 8;

export function createStatelessTransport(
	options: {
		onDiscoveryCacheEvent?: (event: DiscoveryCacheEvent) => void;
		optionalSnapshotListTimeoutMs?: number;
	},
	resolveRequestHeaders: (
		config: McpServerConfig,
	) => Promise<Record<string, string>>,
	outboundTraceContext: () => {
		headers: Record<string, string>;
		meta: Record<string, unknown>;
	},
) {
	const { onDiscoveryCacheEvent, optionalSnapshotListTimeoutMs } = options;
	const resolveStatelessRequestContext = createStatelessRequestContextResolver(
		resolveRequestHeaders,
		onDiscoveryCacheEvent,
	);

	async function rawMcpPost(
		config: McpServerConfig,
		method: string,
		params?: Record<string, unknown>,
		extraHeaders?: Record<string, string>,
		requestContext?: StatelessRequestContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		signal?.throwIfAborted();
		let result = await rawMcpPostOnce(
			config,
			method,
			params,
			extraHeaders,
			requestContext,
			signal,
		);

		// 2026-07-28 synchronous MRTR. A tool/handler may answer a `tools/call`
		// directly (no Tasks round-trip) with `resultType: "input_required"`,
		// carrying `inputRequests` + an opaque `requestState`. When an
		// `onTaskInputRequired` resolver is configured, gather responses and RETRY
		// the original request with `inputResponses` + the echoed `requestState`
		// (a fresh JSON-RPC id is minted per attempt by `rawMcpPostOnce`). This
		// mirrors the async `tasks/update` flow without a task id.
		if (!config.onTaskInputRequired) return result;
		let nextParams = params;
		for (let round = 0; round < MAX_SYNC_INPUT_ROUNDS; round++) {
			if (!isRecord(result) || result.resultType !== "input_required") {
				return result;
			}
			const inputRequests = isRecord(result.inputRequests)
				? result.inputRequests
				: {};
			const responses = await config.onTaskInputRequired({
				taskId: typeof result.taskId === "string" ? result.taskId : "",
				inputRequests,
			});
			if (!responses) return result; // cannot fulfill — surface to caller
			nextParams = {
				...nextParams,
				inputResponses: responses,
				...(result.requestState !== undefined
					? { requestState: result.requestState }
					: {}),
			};
			result = await rawMcpPostOnce(
				config,
				method,
				nextParams,
				extraHeaders,
				requestContext,
				signal,
			);
		}
		return result;
	}

	async function rawMcpPostOnce(
		config: McpServerConfig,
		method: string,
		params?: Record<string, unknown>,
		extraHeaders?: Record<string, string>,
		requestContext?: StatelessRequestContext,
		signal?: AbortSignal,
	): Promise<unknown> {
		signal?.throwIfAborted();
		const context =
			requestContext ?? (await resolveStatelessRequestContext(config));
		const { headers } = context;
		const modern = context.negotiation.modern;
		const trace = outboundTraceContext();
		// Only declare the 2026-07-28 `_meta` contract when the server negotiated
		// modern. Stamping protocolVersion without the matching MCP-Protocol-Version
		// header makes a dual-era server reject the request for header/_meta
		// inconsistency (`-32004`). Legacy requests carry only trace `_meta`.
		const meta: Record<string, unknown> = {
			...(params && typeof params._meta === "object" && params._meta !== null
				? (params._meta as Record<string, unknown>)
				: {}),
			...trace.meta,
			...(modern
				? {
						[PROTOCOL_VERSION_META_KEY]: MCP_MODERN_PROTOCOL_VERSION,
						[CLIENT_INFO_META_KEY]: MODERN_CLIENT_INFO,
						[CLIENT_CAPABILITIES_META_KEY]: statelessClientCapabilities(config),
					}
				: {}),
		};
		const outboundParams =
			Object.keys(meta).length > 0 ? { ...params, _meta: meta } : { ...params };
		signal?.throwIfAborted();
		const res = await guardedMcpFetch(config.url, {
			signal,
			method: "POST",
			headers: {
				...headers,
				...trace.headers,
				...modernRequestHeaders(method, params, modern),
				...extraHeaders,
				"Accept-Encoding": "identity",
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: crypto.randomUUID(),
				method,
				params: outboundParams,
			}),
		});
		return readMcpResponse(res, method);
	}

	async function rawMcpListAll(
		config: McpServerConfig,
		method: string,
		key: McpListKey,
		requestContext?: StatelessRequestContext,
	): Promise<Record<string, unknown[]>> {
		// The upstream is untrusted: a constant or endless nextCursor must not spin
		// the runtime, so the walk is bounded (pages, items, bytes, repeat cursor).
		const { items, truncated } = await collectBoundedMcpList<unknown>(
			async (cursor) => {
				const result = (await rawMcpPost(
					config,
					method,
					cursor === undefined ? undefined : { cursor },
					undefined,
					requestContext,
				)) as Record<string, unknown>;
				const pageItems = result[key];
				if (!Array.isArray(pageItems)) {
					throw new Error(`MCP ${method} result is missing ${key}`);
				}
				return { items: pageItems, nextCursor: result.nextCursor };
			},
		);
		if (truncated) {
			console.warn(
				`[mcp-list] ${method} truncated at ${items.length} ${key} (page, item, byte, or repeated-cursor bound)`,
			);
		}
		return { [key]: items };
	}

	async function loadStatelessSnapshot(
		serverId: string,
		config: McpServerConfig,
	): Promise<McpListSnapshots> {
		// Per-leg latency probe (non-behavioral): attribute the cold connect wall
		// clock across request-context setup (server/discover + credential header
		// resolve) and each of the four lists, so the timeout-vs-value decision is
		// made on measurement. Each list logs its REAL latency even when the
		// optional cap below rejects the race early. Pairs with tedi-runtime's
		// `[mcp-cred-timing]`.
		const ctx0 = performance.now();
		const requestContext = await resolveStatelessRequestContext(config);
		console.log(
			`[mcp-list-timing] ${serverId} request-context ms=${Math.round(performance.now() - ctx0)}`,
		);
		const timedRaw = (
			method: string,
			key: McpListKey,
		): Promise<Record<string, unknown[]>> => {
			const t = performance.now();
			return rawMcpListAll(config, method, key, requestContext).then(
				(result) => {
					console.log(
						`[mcp-list-timing] ${serverId} ${method} ms=${Math.round(performance.now() - t)} ok=true`,
					);
					return result;
				},
				(error: unknown) => {
					console.log(
						`[mcp-list-timing] ${serverId} ${method} ms=${Math.round(performance.now() - t)} ok=false`,
					);
					throw error;
				},
			);
		};
		// `tools/list` is required and governed by the outer connect timeout. The
		// other three lists are optional (they degrade to `[]` below), so a slow
		// one must not gate the snapshot behind its latency — bound each to
		// `optionalSnapshotListTimeoutMs` when configured so it rejects (→ `[]`)
		// instead of holding the whole `Promise.allSettled` open. See the option's
		// doc for the aggregate-gateway `resources/list` case this guards.
		const optionalList = (
			method: string,
			key: McpListKey,
		): Promise<Record<string, unknown[]>> => {
			const list = timedRaw(method, key);
			const bound = optionalSnapshotListTimeoutMs;
			if (bound === undefined || bound <= 0) return list;
			return Promise.race([
				list,
				new Promise<never>((_, reject) => {
					const timer = setTimeout(
						() =>
							reject(
								new Error(
									`MCP ${method} timed out after ${bound}ms (optional snapshot list)`,
								),
							),
						bound,
					);
					// Never let the losing timer keep the promise (or a worker) alive.
					list.finally(() => clearTimeout(timer)).catch(() => {});
				}),
			]);
		};
		const [toolsResult, resourcesResult, templatesResult, promptsResult] =
			await Promise.allSettled([
				timedRaw("tools/list", "tools"),
				optionalList("resources/list", "resources"),
				optionalList("resources/templates/list", "resourceTemplates"),
				optionalList("prompts/list", "prompts"),
			]);

		if (toolsResult.status === "rejected") {
			throw toolsResult.reason;
		}

		return {
			tools: mapToolsListResult(serverId, toolsResult.value),
			resources:
				resourcesResult.status === "fulfilled"
					? mapResourcesListResult(serverId, resourcesResult.value)
					: [],
			resourceTemplates:
				templatesResult.status === "fulfilled"
					? mapResourceTemplatesListResult(serverId, templatesResult.value)
					: [],
			prompts:
				promptsResult.status === "fulfilled"
					? mapPromptsListResult(serverId, promptsResult.value)
					: [],
			capabilities: {
				tools: true,
				resources: resourcesResult.status === "fulfilled",
				resourceTemplates: templatesResult.status === "fulfilled",
				prompts: promptsResult.status === "fulfilled",
				completions: requestContext.negotiation.completions,
			},
			extensions: requestContext.negotiation.extensions,
		};
	}

	return {
		rawMcpPost,
		rawMcpListAll,
		loadStatelessSnapshot,
		resolveStatelessRequestContext,
	};
}

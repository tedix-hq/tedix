import { ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { PersonalAgentVisitor } from "@tedix/api-contract/schemas/personal-agent-session";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION } from "@tedix/mcp-shared/protocol";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { formatTraceparent } from "@tedix/mcp-shared/trace-context";
import { mountMcp } from "@tedix/mcp-shared/transport";
import type {
	McpCompletionRequest,
	McpCompletionResult,
	McpDirectoryReadHandler,
} from "@tedix/mcp-shared/transport-options";
import { MCP_SUPPORTED_PROTOCOL_VERSIONS } from "@tedix/mcp-shared/transport-protocol";
import { isDiscoveryShardTool } from "./aggregate-discovery-shard-build";
import { loadDiscoveryToolDefinition } from "./aggregate-discovery-shard-lookup";
import {
	AGGREGATE_SURFACE_CACHE_TTL_MS,
	releaseAggregateSchemaCaches,
} from "./aggregate-surface-cache";
import { compactCodeModeTools } from "./codemode-fast-paths";
import { modernDiscoverInstructions } from "./mcp-discover-instructions";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import {
	decorateModernFastPathResult,
	jsonRpcEnvelopeResponse,
	resolvedMcpServerInfo,
	validateModernFastPathRequest,
} from "./json-rpc-envelope";
import { getApiClient } from "./lib/api-client";
import { MCP_EVENTS_EXTENSION } from "./mcp-events-routes";
import type { McpSubscriptionBindingEnv } from "./mcp-subscription-forwarding";
import { getAllowedMcpOrigins, normalizeOrigin } from "./mcp-origin";
import type { McpRequestCatalog } from "./mcp-request-catalog-hydrate";
import { buildMcpRequestListTransform } from "./mcp-request-list-transform";
import {
	resolveWorkflowTaskTraceId,
	type McpRequestEnvelope,
	type McpRequestTrace,
} from "./mcp-request-trace";
import { buildAggregateTaskHandlers } from "./mcp/aggregate-task-handlers";
import { buildSelectedOrganizationTaskHandlers } from "./mcp/selected-organization-task-handlers";
import type { CallerIdentity } from "./mcp/caller-identity";
import {
	APPS_SESSION_PREFIX,
	clientSupportsMcpApps,
} from "./mcp/client-apps-capability";
import { assertCodeModeInnerToolAuthorized } from "./mcp/codemode-auth";
import { buildAggregateCompletionHandler } from "./mcp/completions";
import type { requestPhaseTimings } from "./mcp/phase-timings";
import { preToolDeadlineResponse } from "./upstream";
import { buildBootstrapInfo } from "./mcp/registration/bootstrap";
import {
	buildEdgeListCacheHints,
	buildMcpServer,
	buildServerContext,
} from "./mcp/server-factory";
import { sidebarAppToolMeta } from "./mcp/sidebar-app";
import type { ResolvedApp } from "./resolution-types";
import { countToolCall } from "./tool-call-counts";

export function resolveMcpResponseOrigin(
	request: Request,
	env: CloudflareEnv,
	resolvedApp: ResolvedApp,
): string {
	const allowedOrigins = getAllowedMcpOrigins(request, env, resolvedApp);
	return (
		normalizeOrigin(request.headers.get("Origin") ?? "") ??
		allowedOrigins[0] ??
		new URL(request.url).origin
	);
}

export function mountMcpGet(
	request: Request,
	env: CloudflareEnv,
	resolvedApp: ResolvedApp,
): Promise<Response> {
	const origin = resolveMcpResponseOrigin(request, env, resolvedApp);
	// GET cannot open a stateless stream. Preserve the transport response
	// without hydrating the catalog; events and org-target checks ran above.
	return mountMcp(
		createMcpServer(resolvedMcpServerInfo(resolvedApp)),
		request,
		{ route: "/mcp", cors: { origin } },
	);
}

export async function mountMcpWorkflowTask({
	request,
	resolvedApp,
	env,
	responseOrigin,
	homeTaskOrgId,
	callerIdentity,
	delegatedTediTaskId,
	workflowTaskBody,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	responseOrigin: string;
	homeTaskOrgId: string;
	callerIdentity: CallerIdentity;
	delegatedTediTaskId: string;
	workflowTaskBody: NonNullable<
		Awaited<ReturnType<McpRequestEnvelope["readBody"]>>
	>;
}): Promise<Response> {
	const response = await mountMcp(
		createMcpServer(resolvedMcpServerInfo(resolvedApp)),
		request,
		{
			route: "/mcp",
			cors: { origin: responseOrigin },
			taskHandlers: buildAggregateTaskHandlers({
				env,
				organizationId: homeTaskOrgId,
				callerIdentity,
				delegatedTediTaskId,
			}),
		},
	);
	const headers = new Headers(response.headers);
	headers.set(
		"traceparent",
		formatTraceparent(resolveWorkflowTaskTraceId(request, workflowTaskBody))!,
	);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export async function mountMcpRequest({
	request,
	resolvedApp,
	env,
	ctx,
	callerIdentity,
	requestedToolName,
	multiOrgResource,
	connectTaskOrganizations,
	appTaskOrgId,
	homeTaskOrgId,
	exposeHomeSurface,
	delegatedTediTaskId,
	interactionEventsEnabled,
	connectionAppSlug,
	personalAgentSession,
	responseOrigin,
	connectionLabel,
	bearerToken,
	trace,
	envelope,
	catalog,
	phaseTimings,
	catalogStartedAt,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	callerIdentity: CallerIdentity | undefined;
	requestedToolName: string | undefined;
	multiOrgResource: boolean;
	connectTaskOrganizations: MultiOrgMcpSelection["organizations"] | undefined;
	appTaskOrgId: string | undefined;
	homeTaskOrgId: string | undefined;
	exposeHomeSurface: boolean;
	delegatedTediTaskId: string | undefined;
	interactionEventsEnabled: boolean;
	connectionAppSlug: string;
	personalAgentSession: PersonalAgentVisitor | undefined;
	responseOrigin: string;
	connectionLabel: string | undefined;
	bearerToken: string | undefined;
	trace: McpRequestTrace;
	envelope: McpRequestEnvelope;
	catalog: McpRequestCatalog;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	catalogStartedAt: number;
}): Promise<Response> {
	const { traceId, tracestate, inboundTraceMeta } = trace;
	const { readEnvelope, readBody } = envelope;
	const {
		cachedData,
		requestedCodeModeNamespaces,
		aggregateApps,
		filteredAggregateApps,
		shardDiscovery,
		loadGatewayTool,
		hydratedAggregateTedis,
		codeModeCatalogComplete,
	} = catalog;
	if (requestedToolName === "get_info") {
		if (!phaseTimings.reachTool()) return preToolDeadlineResponse();
		const envelope = await readEnvelope();
		if (envelope && "error" in envelope) return envelope.error;
		if (!envelope) return new Response("Invalid MCP request", { status: 400 });
		const modernError = validateModernFastPathRequest(request, envelope);
		if (modernError) return modernError;
		const bootstrapServer = createMcpServer({
			name: cachedData.app.name,
			version: cachedData.metadata?.mcpConfig?.serverVersion ?? "1.0.0",
		});
		const bootstrapContext = buildServerContext(
			bootstrapServer,
			cachedData,
			callerIdentity,
			env,
			ctx,
			connectionLabel,
			traceId,
			tracestate,
			bearerToken,
			inboundTraceMeta,
			requestedCodeModeNamespaces,
			connectionAppSlug,
		);
		for (const tool of cachedData.tools)
			bootstrapContext.loadedTools.set(tool.toolId, tool);
		const info = {
			...buildBootstrapInfo(bootstrapContext, cachedData.tools),
			toolCount:
				multiOrgResource && resolvedApp.metadata?.mcpConfig?.codeMode === true
					? compactCodeModeTools(
							resolvedApp,
							request.headers,
							connectionAppSlug,
						).length
					: 1,
			fastPath: "bootstrap",
		};
		return jsonRpcEnvelopeResponse(
			envelope,
			decorateModernFastPathResult(envelope, resolvedApp, {
				resultType: "complete",
				content: [
					{
						type: "text",
						text: `${info.name} MCP Server v${info.serverVersion}`,
					},
				],
				structuredContent: info,
				...(info.sidebarApp
					? {
							_meta: sidebarAppToolMeta(
								cachedData.app.slug,
								cachedData.metadata?.mcpConfig,
							),
						}
					: {}),
			}),
		);
	}
	const requestBody = await readBody();
	const clientAppsSupported = clientSupportsMcpApps(
		requestBody,
		request.headers,
	);
	// A Connect selection may span many gateways. Release any schemas another
	// request loaded since we read the shards before importing Code Mode.
	if (shardDiscovery) releaseAggregateSchemaCaches();
	const server = await buildMcpServer(
		cachedData,
		callerIdentity,
		env,
		ctx,
		connectionLabel,
		traceId,
		tracestate,
		bearerToken,
		requestedToolName,
		inboundTraceMeta,
		requestedCodeModeNamespaces,
		connectionAppSlug,
		clientAppsSupported,
		shardDiscovery
			? (tool) =>
					loadDiscoveryToolDefinition(
						tool,
						aggregateApps,
						getApiClient({ serviceFetch: env.API_SERVICE }),
					)
			: loadGatewayTool,
		codeModeCatalogComplete,
		personalAgentSession,
	);
	const directoryReadHandler = (
		server as unknown as {
			tedixSkillDirectoryReadHandler?: McpDirectoryReadHandler;
		}
	).tedixSkillDirectoryReadHandler;
	const taskHandlers =
		multiOrgResource && connectTaskOrganizations?.length && callerIdentity
			? buildSelectedOrganizationTaskHandlers(
					connectTaskOrganizations.map((organization) => {
						const scopedCaller = {
							...callerIdentity,
							organizationId: organization.organizationId,
							tediId: undefined,
						};
						return buildAggregateTaskHandlers({
							env,
							appId: resolvedApp.app.id,
							organizationId: organization.organizationId,
							includeHomeSurface: true,
							callerIdentity: scopedCaller,
							bearerToken,
							connectionLabel,
							resolveTool: async (toolId) => {
								const descriptor = cachedData.tools.find(
									(tool) =>
										tool.toolId === toolId &&
										tool.config?._multiOrgOrganizationId ===
											organization.organizationId,
								);
								if (!descriptor) return undefined;
								const tool = isDiscoveryShardTool(descriptor.config)
									? await loadDiscoveryToolDefinition(
											descriptor,
											aggregateApps,
											getApiClient({ serviceFetch: env.API_SERVICE }),
										)
									: descriptor;
								assertCodeModeInnerToolAuthorized(
									{
										appMetadata: cachedData.metadata,
										callerIdentity: scopedCaller,
									},
									tool,
									tool.toolId.split("__")[0]!,
								);
								return tool;
							},
						});
					}),
				)
			: appTaskOrgId
				? buildAggregateTaskHandlers({
						env,
						appId: resolvedApp.app.id,
						organizationId: appTaskOrgId,
						includeHomeSurface: exposeHomeSurface,
						callerIdentity,
						bearerToken,
						connectionLabel,
						tools: cachedData.tools,
						delegatedTediTaskId,
					})
				: undefined;
	// 2026-07-28 completion/complete: serve argument autocompletion for
	// kernel→tedi composition on surfaces that carry the kernel/aggregate
	// surface. Completes tedi-targeting arguments (tediId/slug/namespace) from
	// the already-resolved aggregate tedis and conversation/session arguments
	// from one bounded kernelRuntime conversation read. Other surfaces omit it,
	// so the `completions` capability is only advertised where it is useful.
	const aggregateCompletionHandler =
		exposeHomeSurface || hydratedAggregateTedis.length > 0
			? buildAggregateCompletionHandler({
					aggregateTedis: hydratedAggregateTedis,
					...(homeTaskOrgId ? { organizationId: homeTaskOrgId } : {}),
					env,
				})
			: undefined;
	// SEP-2640: skill:// resource-template variable completion
	// (`skill_name`/`app_slug`), attached by registerAppSkills on skill-serving
	// surfaces. Merge it ahead of the kernel/aggregate completer; either handler
	// alone makes mountMcp advertise the `completions` capability here.
	const skillCompletionHandler = (
		server as unknown as {
			tedixSkillCompletionHandler?: (
				input: McpCompletionRequest,
			) => McpCompletionResult | null;
		}
	).tedixSkillCompletionHandler;
	const completionHandler =
		skillCompletionHandler || aggregateCompletionHandler
			? async (input: McpCompletionRequest): Promise<McpCompletionResult> => {
					const skillResult = skillCompletionHandler?.(input) ?? null;
					if (skillResult) return skillResult;
					return (await aggregateCompletionHandler?.(input)) ?? { values: [] };
				}
			: undefined;
	// `subscriptions/listen` is served out-of-band by McpSubscriptionDurableObject
	// (routeMcpSubscriptionRequest) when the binding exists. Advertise the
	// per-primitive notification capabilities the do honors (resources
	// subscribe/listChanged, tools/prompts listChanged) so a discover-first
	// client can learn the stream exists instead of probing for it. Prompts are
	// intentionally not advertised: this edge does not mount prompt handlers.
	const hasSubscriptionStream = Boolean(
		(env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS,
	);
	phaseTimings.add("catalogResolution", catalogStartedAt);
	phaseTimings.mark("catalog_ready");
	if (!phaseTimings.reachTool()) return preToolDeadlineResponse();
	const listTransform = buildMcpRequestListTransform(
		cachedData,
		request,
		requestBody,
		env.GIT_SHA,
		callerIdentity,
	);
	const response = await mountMcp(server, request, {
		toolResponseTimeoutMs: server.toolResponseTimeoutMs,
		route: "/mcp",
		cors: { origin: responseOrigin },
		// SEP-2549: explicit list-surface freshness hints mirroring the cache
		// actually backing this mount — aggregate surfaces rebuild on the 120s
		// L1 surface cache, plain apps on the 60s per-app D1 cache (default).
		cacheHints: buildEdgeListCacheHints(
			filteredAggregateApps.length > 0 || hydratedAggregateTedis.length > 0
				? AGGREGATE_SURFACE_CACHE_TTL_MS
				: undefined,
		),
		discover: {
			supportedVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS,
			serverInfo: resolvedMcpServerInfo(resolvedApp),
			instructions: modernDiscoverInstructions(resolvedApp, connectionAppSlug),
			capabilities: {
				...(interactionEventsEnabled ? { events: {} } : {}),
				tools: hasSubscriptionStream ? { listChanged: true } : {},
				resources: hasSubscriptionStream
					? { listChanged: true, subscribe: true }
					: {},
				extensions: {
					"io.modelcontextprotocol/apps": {},
					"io.modelcontextprotocol/ui": {},
					// SEP-3415 names the events extension here; the top-level
					// `events` key above stays for hosts that read the older shape.
					...(interactionEventsEnabled ? { [MCP_EVENTS_EXTENSION]: {} } : {}),
					"io.modelcontextprotocol/skills": directoryReadHandler
						? { directoryRead: true }
						: {},
					// SEP-1046: advertise the client-credentials M2M flow when the
					// app is backed by an OAuth as (Descope AIH). Token validation +
					// scope enforcement already run at the edge; this is discovery so
					// non-interactive callers can skip the authorization-code flow.
					...(cachedData.metadata?.mcpConfig?.descopeResourceId
						? { [MCP_OAUTH_CLIENT_CREDENTIALS_EXTENSION]: {} }
						: {}),
				},
			},
		},
		resultTransform: (exchange) => {
			const response = listTransform(exchange);
			if (exchange.request.method !== "tools/call") return response;
			if ("error" in response) {
				// Unresolved calls never reach registered-tool telemetry. A mount
				// without any registered tools has no tools/call handler at all.
				const name = exchange.request.params?.name;
				const { code, message } = response.error;
				if (
					typeof name === "string" &&
					(code === ProtocolErrorCode.MethodNotFound ||
						(code === ProtocolErrorCode.InvalidParams &&
							message === `Tool ${name} not found`))
				) {
					countToolCall(env, ctx, "(unknown)");
				}
				return response;
			}
			if (!("result" in response) || !isRecord(response.result))
				return response;
			return {
				...response,
				result: {
					...response.result,
					_meta: {
						...(isRecord(response.result._meta) ? response.result._meta : {}),
						"com.tedix/timings": phaseTimings.snapshot(),
					},
				},
			};
		},
		taskHandlers,
		completionHandler,
		directoryReadHandler,
	});
	const headers = new Headers(response.headers);
	headers.set("traceparent", formatTraceparent(traceId)!);
	if (
		requestBody?.method === "initialize" &&
		clientAppsSupported &&
		response.ok
	) {
		headers.set(
			"Mcp-Session-Id",
			`${APPS_SESSION_PREFIX}${crypto.randomUUID()}`,
		);
		headers.append("Access-Control-Expose-Headers", "Mcp-Session-Id");
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

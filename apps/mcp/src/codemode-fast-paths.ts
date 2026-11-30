import { McpStructuredInvocationSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { sidebarAppConfig, sidebarAppToolMeta } from "./mcp/sidebar-app";
import {
	capServerInstructions,
	codeModeInstructionParts,
} from "./mcp/codemode-guidance";
import { clientSupportsMcpApps } from "./mcp/client-apps-capability";
import { resolveToolWidgetRoute } from "./mcp/utils/render-widget";
import { isCodeModeNativeOptIn } from "./mcp/code-mode-native-tools";
import { z } from "zod";
import {
	directlyCalledCodeModeNamespaces,
	extractCodeModeProviderNamespacesFromCode,
} from "./mcp/code-mode-namespaces";
import { parseMcpCallerFromHeaders } from "./mcp-result-transform";
import {
	codeModeInputSchema,
	codeModeOutputSchema,
} from "./mcp/connect-payment-policy";
import { getInfoOutputSchema } from "./mcp/registration/get-info-schema";
import {
	isConfiguredCatalogTool,
	nativeCatalogToolMeta,
} from "./mcp/registration/bootstrap";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tools";
import { isDelegatedWorkTool } from "@tedix/auth/delegated-mcp-token";
import { CODE_MODE_TOOL_ANNOTATIONS } from "@tedix/mcp-shared/codemode";
import {
	MCP_MODERN_PROTOCOL_VERSION,
	MCP_PROTOCOL_VERSION_HEADER,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import {
	DEFAULT_MCP_CACHE_HINT,
	MCP_SUPPORTED_PROTOCOL_VERSIONS,
} from "@tedix/mcp-shared/transport";
import {
	codeModeSecurityMeta,
	codeModeToolMeta,
} from "./mcp/codemode-security";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-scopes";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import {
	NATIVE_CATALOG_REQUIRED_SCOPES,
	withNativeCatalogTools,
} from "./mcp/native-catalog-tools";
import { shouldExposeHomeSurface } from "./mcp/home-surface";
import {
	accountProfileEnabled,
	accountProfileResult,
	accountProfileTool,
} from "./mcp/registration/account-profile";
import { extractCallerIdentity } from "./mcp/server-factory";
import { codeModeAnalyticsSessionId } from "./mcp/caller-identity";
import { buildMcpCodeModeAnalyticsDataPoint } from "@tedix/api-contract/schemas/mcp-analytics";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import { sortToolsDeterministically } from "./mcp/tools-list-order";
import { paginateSortedToolsList } from "./mcp/tools-list-pagination";
import type { ResolvedApp } from "./resolution";
import {
	decorateModernFastPathResult,
	jsonRpcEnvelopeErrorResponse,
	jsonRpcEnvelopeResponse,
	readJsonRpcBody,
	readJsonRpcEnvelope,
	validateModernFastPathRequest,
} from "./json-rpc-envelope";
import {
	MCP_EVENTS_EXTENSION,
	type McpSubscriptionBindingEnv,
} from "./mcp-events-routes";

const writeListTelemetry = createTelemetryWriter("mcp.codemode.list");

type CatalogSize = { chars: number; toolCount: number };
// Keyed by the cached tool array: the stored-app size is computed once per
// app resolution, not on every tools/list.
const catalogSizes = new WeakMap<ResolvedApp["tools"], CatalogSize>();

/** Stored wrapper tools only; exec telemetry counts the hydrated underlying catalog. */
function catalogSize(tools: ResolvedApp["tools"]): CatalogSize {
	let size = catalogSizes.get(tools);
	if (!size) {
		let chars = 0;
		for (const tool of tools)
			chars +=
				tool.toolId.length +
				(tool.description?.length ?? 0) +
				(JSON.stringify(tool.inputSchema)?.length ?? 0);
		size = { chars, toolCount: tools.length };
		catalogSizes.set(tools, size);
	}
	return size;
}

/** One `list` analytics event per compact tools/list or server/discover answer. */
function writeCodeModeListAnalytics(
	request: Request,
	resolvedApp: ResolvedApp,
	env: CloudflareEnv,
	method: "tools/list" | "server/discover",
	result: Record<string, unknown>,
): void {
	const dataset = env.CODEMODE_ANALYTICS;
	if (!dataset) return;
	writeListTelemetry(() => {
		const identity = extractCallerIdentity(request);
		const catalog =
			method === "tools/list" ? catalogSize(resolvedApp.tools ?? []) : null;
		dataset.writeDataPoint(
			buildMcpCodeModeAnalyticsDataPoint({
				eventType: "list",
				appId: resolvedApp.app.id,
				appSlug: resolvedApp.app.slug,
				organizationId: resolvedApp.app.organizationId ?? undefined,
				toolName: method,
				sessionId: codeModeAnalyticsSessionId(identity),
				userId: identity?.userId,
				tediId: identity?.tediId,
				authType: identity?.authType,
				success: true,
				listChars: JSON.stringify(result).length,
				catalogChars: catalog?.chars,
				catalogToolCount: catalog?.toolCount,
			}),
		);
	});
}

/**
 * Code Mode fast paths the Worker answers before building a server: the
 * bootstrap tool call, the compact two-tool `tools/list` and `server/discover`
 * surface, and the request readers that pick Code Mode namespaces.
 */

export async function extractRequestedCodeModeNamespaces(
	request: Request,
): Promise<Set<string> | null> {
	const body = await readJsonRpcBody(request);
	if (body?.method !== "tools/call") return null;
	const params = isRecord(body.params) ? body.params : {};
	if (params.name !== "code") return null;
	const args = isRecord(params.arguments) ? params.arguments : {};
	if (args.invocation !== undefined) {
		const invocation = McpStructuredInvocationSchema.safeParse(args.invocation);
		if (!invocation.success || args.code !== undefined) return new Set();
		if (invocation.data.callable === "home.read_turn_context")
			return new Set(["home", "os", "work", "agent"]);
		if (invocation.data.callable === "home.read_work_boundary")
			return new Set(["home", "work", "projects", "tedis"]);
		const namespace = invocation.data.callable.split(".")[0]!;
		return ["discover", "flow", "ui", "codemode"].includes(namespace)
			? null
			: new Set([namespace]);
	}
	const code = typeof args.code === "string" ? args.code : "";
	if (!code) return new Set();
	const namespaces = extractCodeModeProviderNamespacesFromCode(code);
	if (namespaces?.has("home")) {
		if (/\bhome\.read_turn_context\s*\(/.test(code))
			for (const namespace of ["os", "work", "agent"])
				namespaces.add(namespace);
		if (/\bhome\.read_work_boundary\s*\(/.test(code))
			for (const namespace of ["work", "projects", "tedis"])
				namespaces.add(namespace);
	}
	return namespaces;
}

/**
 * Namespaces a `code` call reaches directly: the structured invocation's own
 * namespace, or the undeclared names a program calls. Empty for anything else.
 */
export async function extractDirectlyCalledCodeModeNamespaces(
	request: Request,
): Promise<Set<string>> {
	const body = await readJsonRpcBody(request);
	if (body?.method !== "tools/call") return new Set();
	const params = isRecord(body.params) ? body.params : {};
	if (params.name !== "code") return new Set();
	const args = isRecord(params.arguments) ? params.arguments : {};
	if (args.invocation !== undefined) {
		const invocation = McpStructuredInvocationSchema.safeParse(args.invocation);
		return invocation.success && args.code === undefined
			? new Set([invocation.data.callable.split(".")[0]!])
			: new Set();
	}
	return typeof args.code === "string" && args.code
		? directlyCalledCodeModeNamespaces(args.code)
		: new Set();
}

export async function extractDirectToolCallArguments(
	request: Request,
): Promise<Record<string, unknown>> {
	const body = await readJsonRpcBody(request);
	const params = isRecord(body?.params) ? body.params : {};
	return isRecord(params.arguments) ? params.arguments : {};
}

export async function maybeHandleBootstrapFastMcp(
	request: Request,
	resolvedApp: ResolvedApp,
): Promise<Response | null> {
	if (request.method !== "POST") return null;
	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	if (!envelope) return null;
	const modernError = validateModernFastPathRequest(request, envelope);
	if (modernError) return modernError;
	const body = envelope.body;
	if (body?.method !== "tools/call") return null;
	const params = isRecord(body.params) ? body.params : {};
	if (
		params.name === "get_profile" &&
		accountProfileEnabled(resolvedApp.metadata?.mcpConfig)
	) {
		return jsonRpcEnvelopeResponse(
			envelope,
			decorateModernFastPathResult(envelope, resolvedApp, {
				resultType: "complete",
				...accountProfileResult(
					extractCallerIdentity(request),
					params.arguments ?? {},
				),
			}),
		);
	}
	// get_info needs the same full authenticated registry as session bootstrap.
	// Its no-loader response is built after selected-org routing and hydration.
	return null;
}

function compactCodeModeToolDescription(resolvedApp: ResolvedApp): string {
	const appName = resolvedApp.app.name ?? "Tedix";
	return [
		`Run one async JavaScript function that calls ${appName} tools: Work Items, knowledge, apps, workspace outputs and connected services in the organizations you authorized.`,
		'Find tools first with discovery, for example `async () => await discover.search({"query":"list work items","limit":3})`, then call each returned callable exactly as given, namespace included. A search or `discover.describe("namespace.tool")` with a known namespace loads only that namespace.',
		"The function's return value comes back as the result, with completionEvidence describing what the calls actually did. Tools that change or delete data may ask the user to approve first.",
		"Call `codemode.__runtime()` to see which organization and caller the run uses.",
	].join(" ");
}

export function modernDiscoverInstructions(
	resolvedApp: ResolvedApp,
	connectionAppSlug: string,
	defaultOrganization?: string,
): string | undefined {
	const mcpConfig = resolvedApp.metadata?.mcpConfig;
	const configured =
		typeof mcpConfig?.serverInstructions === "string"
			? mcpConfig.serverInstructions.trim()
			: "";
	const codeMode =
		mcpConfig?.codeMode === true
			? [
					[
						"Use Code Mode for broad Tedix operations.",
						"Long-running work may return task handles; poll tasks/get and provide requested input through tasks/update.",
						"For operator-to-tedi validation, prefer the governed Home/kernel path or direct tedi namespace run_tedi_turn/messages_read when explicitly requested.",
					].join(" "),
					...codeModeInstructionParts(connectionAppSlug, defaultOrganization),
				]
			: [];
	// Platform guidance first: the cap trims tenant text, not Code Mode rules.
	return capServerInstructions(
		[...codeMode, configured],
		"see the code tool description",
	).instructions;
}

// Exported for the outer-surface lane conformance test: the stateless fast
// path advertises `code` (plus configured catalog rows and explicit
// `codeModeNativeTools` opt-ins) and never `ask` — see
// outer-surface-lanes.test.ts and docs/engineering/mcp/codemode.md.
export function compactCodeModeTools(
	resolvedApp: ResolvedApp,
	requestHeaders: Headers,
	connectionAppSlug = resolvedApp.app.slug,
): Array<Record<string, unknown>> {
	const appName = resolvedApp.app.name ?? "Tedix";
	const tools: Array<Record<string, unknown>> = [
		{
			name: "code",
			title: "Code Mode",
			annotations: CODE_MODE_TOOL_ANNOTATIONS,
			...codeModeSecurityMeta(resolvedApp.metadata?.mcpConfig),
			_meta: codeModeToolMeta(resolvedApp.metadata?.mcpConfig),
			description: compactCodeModeToolDescription(resolvedApp),
			inputSchema: z.toJSONSchema(codeModeInputSchema(connectionAppSlug)),
			outputSchema: z.toJSONSchema(codeModeOutputSchema),
		},
		{
			name: "get_info",
			title:
				sidebarAppConfig(resolvedApp.metadata?.mcpConfig)?.title ??
				`${appName} Info`,
			_meta: sidebarAppToolMeta(
				resolvedApp.app.slug,
				resolvedApp.metadata?.mcpConfig,
			),
			description: `Get metadata about the ${appName} MCP server itself.`,
			inputSchema: { type: "object", properties: {} },
			outputSchema: z.toJSONSchema(getInfoOutputSchema),
			annotations: {
				readOnlyHint: true,
				openWorldHint: false,
				destructiveHint: false,
			},
		},
		...(accountProfileEnabled(resolvedApp.metadata?.mcpConfig)
			? [accountProfileTool]
			: []),
	].filter(
		(tool) =>
			tool.name === "code" ||
			isCodeModeNativeOptIn(resolvedApp.metadata?.mcpConfig, tool.name),
	);
	const config = resolvedApp.metadata?.mcpConfig;
	const caller = parseMcpCallerFromHeaders(requestHeaders);
	const overrides = config?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	const registry = withNativeCatalogTools(
		resolvedApp.tools ?? [],
		resolvedApp.app.slug,
		resolvedApp.metadata,
	);
	const names = new Map<string, number>();
	for (const tool of registry)
		names.set(tool.toolId, (names.get(tool.toolId) ?? 0) + 1);
	const baseNames = new Set(tools.map((tool) => tool.name));
	const scopes = [...NATIVE_CATALOG_REQUIRED_SCOPES];
	const visible =
		caller.authType === "service" ||
		(!!caller.authType &&
			scopes.every((scope) => hasScope(caller.scopes ?? [], scope)));
	for (const tool of registry.filter(isConfiguredCatalogTool)) {
		if (names.get(tool.toolId) !== 1 || baseNames.has(tool.toolId)) continue;
		if (!visible) continue;
		if (
			requestHeaders.get("x-tedix-auth-credential-mode") === "delegated-mcp" &&
			isDelegatedWorkTool(
				tool.toolId,
				resolveMcpToolNamespace(tool, overrides),
				tool.config,
				tool.toolTypeId,
			)
		)
			continue;
		const securitySchemes = [{ type: "oauth2", scopes }];
		tools.push({
			name: tool.toolId,
			title: tool.title,
			description: tool.description ?? "",
			inputSchema: tool.inputSchema,
			...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
			annotations: resolveToolAnnotations({
				annotations: tool.annotations,
				writeCapability: tool.writeCapability ?? null,
				meta: tool.meta,
			}),
			securitySchemes,
			_meta: { ...nativeCatalogToolMeta(tool), securitySchemes },
		});
	}
	// Directory listings read the display name from `annotations.title`
	// (the 2025-03-26 location); newer clients read the top-level `title`.
	for (const tool of tools) {
		const annotations = tool.annotations as Record<string, unknown> | undefined;
		if (typeof tool.title === "string" && annotations?.title === undefined)
			tool.annotations = { ...annotations, title: tool.title };
	}
	return sortToolsDeterministically(tools);
}

export async function maybeHandleCodeModeCompactMcp(
	request: Request,
	resolvedApp: ResolvedApp,
	env: CloudflareEnv,
	interactionEventsEnabled = false,
	connectionAppSlug = resolvedApp.app.slug,
	crossOrganizationConnect = false,
	defaultOrganization?: string,
): Promise<Response | null> {
	if (request.method !== "POST") return null;
	if (resolvedApp.metadata?.mcpConfig?.codeMode !== true) return null;
	// Legacy hosts use the SDK's initialization and response codec below.
	if (
		request.headers.get(MCP_PROTOCOL_VERSION_HEADER) !==
		MCP_MODERN_PROTOCOL_VERSION
	)
		return null;

	const envelope = await readJsonRpcEnvelope(request);
	if (envelope && "error" in envelope) return envelope.error;
	if (!envelope) return null;
	const body = envelope.body;
	const method = typeof body.method === "string" ? body.method : "";
	if (method === "initialize") {
		return jsonRpcEnvelopeErrorResponse(
			envelope,
			-32_601,
			"Method not found: the initialize handshake is removed in MCP 2026-07-28; use server/discover",
		);
	}
	const modernError = validateModernFastPathRequest(request, envelope);
	if (modernError) return modernError;

	if (method === "server/discover") {
		const exposesHomeTasks = shouldExposeHomeSurface({
			appSlug: resolvedApp.app.slug,
			metadata: resolvedApp.metadata,
		});
		const hasSubscriptionStream = Boolean(
			(env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS,
		);
		const result = decorateModernFastPathResult(envelope, resolvedApp, {
			resultType: "complete",
			supportedVersions: MCP_SUPPORTED_PROTOCOL_VERSIONS,
			capabilities: {
				...(interactionEventsEnabled ? { events: {} } : {}),
				tools: hasSubscriptionStream ? { listChanged: true } : {},
				resources: hasSubscriptionStream
					? { listChanged: true, subscribe: true }
					: {},
				extensions: {
					"io.modelcontextprotocol/apps": {},
					"io.modelcontextprotocol/ui": {},
					"io.modelcontextprotocol/skills": {},
					...(interactionEventsEnabled ? { [MCP_EVENTS_EXTENSION]: {} } : {}),
					...(exposesHomeTasks ? { [MCP_TASKS_EXTENSION]: {} } : {}),
				},
			},
			instructions: modernDiscoverInstructions(
				resolvedApp,
				connectionAppSlug,
				defaultOrganization,
			),
			...DEFAULT_MCP_CACHE_HINT,
		});
		writeCodeModeListAnalytics(
			request,
			resolvedApp,
			env,
			"server/discover",
			result,
		);
		return jsonRpcEnvelopeResponse(envelope, result);
	}

	if (method === "tools/list") {
		// Connect lists its outer tools without an organization registry. An
		// Apps declaration alone cannot make scoped widgets available there.
		const nativeToolNames =
			resolvedApp.metadata?.mcpConfig?.codeModeNativeTools;
		if (
			!crossOrganizationConnect &&
			clientSupportsMcpApps(body) &&
			Array.isArray(nativeToolNames) &&
			nativeToolNames.length > 0 &&
			((resolvedApp.tools ?? []).some(
				(tool) =>
					tool.config?.nativeDirect === true &&
					resolveToolWidgetRoute(tool) &&
					nativeToolNames.includes(tool.toolId),
			) ||
				(Array.isArray(resolvedApp.metadata?.mcpConfig?.aggregateApps) &&
					resolvedApp.metadata.mcpConfig.aggregateApps.length > 0) ||
				resolvedApp.metadata?.mcpConfig?.multiOrgConsent === true)
		)
			return null;
		// SEP-2549 CacheableResult on this fast path: the 60s/private default
		// mirrors the app-resolution cache backing the compact tool list
		// (APP_RESOLUTION_TTL_MS in resolution.ts).
		const page = paginateSortedToolsList(
			compactCodeModeTools(resolvedApp, request.headers, connectionAppSlug),
			isRecord(body.params) ? body.params.cursor : undefined,
		);
		if (!page.ok)
			return jsonRpcEnvelopeErrorResponse(
				envelope,
				-32_602,
				"Invalid params: unrecognized tools/list cursor",
			);
		const result = decorateModernFastPathResult(envelope, resolvedApp, {
			resultType: "complete",
			tools: page.tools,
			...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
			...DEFAULT_MCP_CACHE_HINT,
		});
		writeCodeModeListAnalytics(request, resolvedApp, env, "tools/list", result);
		return jsonRpcEnvelopeResponse(envelope, result);
	}

	return null;
}

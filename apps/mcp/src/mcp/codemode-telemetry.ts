import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
import { catalogProjectionSource } from "./catalog-projection";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import { gateDecisionMetadata } from "./gate-decision";
import { projectedToolIdentity } from "./codemode-catalog-entries";
import {
	CodeModeAuthorizationError,
	evaluateMcpToolScopeAuthorization,
} from "./codemode-auth";
import { type ServerContext, type AppTool } from "./server-context";
import { createTelemetryWriter } from "@tedix/worker-kit/telemetry";
import {
	type McpCodeModeAnalyticsDataPointEvent,
	buildMcpCodeModeAnalyticsDataPoint,
} from "@tedix/api-contract/schemas/mcp-analytics";
import {
	type McpEvent,
	getJsonSize,
	truncateErrorMessage,
	buildCallerAuditMetadata,
	trackMcpEvent,
	emitMcpAuditEvent,
} from "./utils/analytics";
import { toolRiskAuditMetadata } from "./tool-risk-policy";
import { codeModeAnalyticsSessionId } from "./caller-identity-resolution";
import type { CodeModeExecutionRefs } from "./codemode-execution";
import { ownerHostAuditMetadata } from "./owner-host-session";

export function callerOrganizationMetadata(
	serverCtx: ServerContext,
): Record<string, string> {
	const callerOrganizationId = serverCtx.callerIdentity?.organizationId;
	if (
		!callerOrganizationId ||
		callerOrganizationId === serverCtx.app.organizationId
	) {
		return {};
	}
	return { callerOrganizationId };
}

export function codeModeTailContext(
	serverCtx: ServerContext,
	executionId: string | undefined,
): Record<string, string> {
	return {
		appId: serverCtx.appId,
		appSlug: serverCtx.appSlug,
		orgId: serverCtx.app.organizationId ?? "",
		userId: serverCtx.callerIdentity?.userId ?? "",
		tediId: serverCtx.callerIdentity?.tediId ?? "",
		authType: serverCtx.callerIdentity?.authType ?? "anonymous",
		executionId: executionId ?? "",
		traceId: serverCtx.traceId,
	};
}

export const writeCodeModeLog = createTelemetryWriter("mcp.codemode.log");

const schemaSizes = new WeakMap<AppTool, number>();

/** Count source contracts without projecting discovery entries or loading schemas. */
export function codeModeCatalogSize(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
): {
	catalogChars: number;
	catalogToolCount: number;
	catalogComplete: boolean;
} {
	let catalogChars = 0;
	let catalogToolCount = 0;
	let catalogComplete = serverCtx.codeModeCatalogComplete === true;
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const { namespace, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (collisionKeys.has(ownerKey)) continue;
		try {
			if (
				!evaluateMcpToolScopeAuthorization(serverCtx, tool, namespace)
					.authorized
			)
				continue;
		} catch (error) {
			// Discovery and dispatch deny missing mappings. These rows cannot
			// contribute to the caller's reachable catalog, just like missing scopes.
			if (
				!(error instanceof Error) ||
				!error.message.startsWith("Missing MCP capability mapping for tool:")
			)
				catalogComplete = false;
			continue;
		}
		const source = catalogProjectionSource(tool) ?? tool;
		let chars = tool.inputSchemaChars ?? schemaSizes.get(source);
		if (chars === undefined) {
			if (isDiscoveryShardTool(tool.config)) {
				catalogComplete = false;
				continue;
			}
			chars = JSON.stringify(tool.inputSchema).length;
			schemaSizes.set(source, chars);
		}
		catalogChars += toolId.length + (tool.description?.length ?? 0) + chars;
		catalogToolCount++;
	}
	return { catalogChars, catalogToolCount, catalogComplete };
}

const writeCodeModeTelemetry = createTelemetryWriter("mcp.codemode.analytics");

export function writeCodeModeAnalytics(
	serverCtx: ServerContext,
	event: McpCodeModeAnalyticsDataPointEvent,
): void {
	const dataset = serverCtx.env.CODEMODE_ANALYTICS;
	if (!dataset) return;
	writeCodeModeTelemetry(
		() =>
			dataset.writeDataPoint(
				buildMcpCodeModeAnalyticsDataPoint({
					...event,
					clientComponent: serverCtx.callerIdentity?.clientComponent,
					cliVersion: serverCtx.callerIdentity?.cliVersion,
				}),
			),
		serverCtx.ctx.waitUntil.bind(serverCtx.ctx),
	);
}

export function createCodeModeExecutionTelemetry({
	serverCtx,
	organizationId,
	executionRefs,
	executionId,
	execStart,
	waitUntil,
	executionMode,
	code,
	catalogSize,
	exposedToolCount,
	namespaceCount,
}: {
	serverCtx: ServerContext;
	organizationId: ServerContext["app"]["organizationId"];
	executionRefs: CodeModeExecutionRefs;
	executionId: string;
	execStart: number;
	waitUntil: ExecutionContext["waitUntil"];
	executionMode: "structured" | "javascript";
	code: string;
	catalogSize: ReturnType<typeof codeModeCatalogSize> | undefined;
	exposedToolCount: number;
	namespaceCount: number;
}) {
	return (
		success: boolean,
		failure?: string,
		resultMetrics?: {
			resultChars: number;
			resultTokensApprox: number;
			resultTruncated: boolean;
		},
	) => {
		// The database boundary has the useful cause. The Drizzle wrapper
		// may carry SQL and values even after crossing the sandbox as text.
		const errorMsg = failure?.includes("Failed query:")
			? "Database query failed"
			: failure;
		const durationMs = Date.now() - execStart;
		const toolCount = executionRefs.rpcCallCount;
		const accessedNamespaceCount = executionRefs.rpcNamespaces.size;
		const discoverCalls = executionRefs.discoverCalls;
		const discoverParameterRequests = executionRefs.discoverParameterRequests;
		const discoverResultChars = executionRefs.discoverResultChars;
		writeCodeModeLog(() =>
			console.log(
				JSON.stringify({
					_cm: "exec",
					...codeModeTailContext(serverCtx, executionId),
					toolCount,
					namespaceCount: accessedNamespaceCount,
					totalDurationMs: durationMs,
					executionMode: executionMode,
					codeLength: code.length,
					// Cost-shape telemetry: what the model
					// actually re-reads, and how it discovered. Without these payload
					// amplification is invisible server-side.
					discoverCalls,
					discoverParameterRequests,
					discoverResultChars,
					workerLoads: executionRefs.workerLoads,
					// Spreading undefined is a no-op, so no fallback object needed.
					...resultMetrics,
					success,
					...(errorMsg && { error: errorMsg.slice(0, 200) }),
				}),
			),
		);
		writeCodeModeAnalytics(serverCtx, {
			eventType: "exec",
			appId: serverCtx.appId,
			appSlug: serverCtx.appSlug,
			organizationId,
			toolName: "code",
			errorCode: errorMsg?.slice(0, 200),
			sessionId: codeModeAnalyticsSessionId(serverCtx.callerIdentity),
			userId: serverCtx.callerIdentity?.userId,
			tediId: serverCtx.callerIdentity?.tediId,
			authType: serverCtx.callerIdentity?.authType,
			executionId,
			traceId: serverCtx.traceId,
			durationMs,
			codeLength: code.length,
			toolCount,
			namespaceCount: accessedNamespaceCount,
			discoverCalls,
			discoverParameterRequests,
			discoverResultChars,
			workerLoads: executionRefs.workerLoads,
			...catalogSize,
			resultChars: resultMetrics?.resultChars,
			resultTokensApprox: resultMetrics?.resultTokensApprox,
			resultTruncated: resultMetrics?.resultTruncated,
			success,
		});

		const event: McpEvent = {
			timestamp: new Date().toISOString(),
			eventType: "code_exec",
			appId: serverCtx.appId,
			appSlug: serverCtx.appSlug,
			organizationId,
			toolName: "code",
			traceId: serverCtx.traceId,
			executionId,
			userId: serverCtx.callerIdentity?.userId,
			tediId: serverCtx.callerIdentity?.tediId,
			clientId: serverCtx.callerIdentity?.clientId,
			authType: serverCtx.callerIdentity?.authType,
			durationMs,
			success,
			toolInputSize: code.length,
			...(errorMsg && { errorMessage: errorMsg.slice(0, 500) }),
			metadata: {
				...buildCallerAuditMetadata(serverCtx.callerIdentity),
				...(serverCtx.personalAgentSession
					? personalAgentAuditMetadata(serverCtx.personalAgentSession)
					: {}),
				...ownerHostAuditMetadata(executionRefs.ownerHostSession),
				...callerOrganizationMetadata(serverCtx),
				toolCount: exposedToolCount,
				namespaceCount,
			},
		};
		trackMcpEvent(serverCtx.env, event);
		emitMcpAuditEvent(serverCtx.env, event, waitUntil);
	};
}

export function emitCodeModeAuthorizationDenied(
	serverCtx: ServerContext,
	tool: AppTool,
	namespace: string,
	args: Record<string, unknown>,
	error: CodeModeAuthorizationError,
	executionId: string | undefined,
): void {
	if (!executionId) return;

	const event: McpEvent = {
		timestamp: new Date().toISOString(),
		eventType: "tool_call",
		appId: serverCtx.appId,
		appSlug: serverCtx.appSlug,
		organizationId: serverCtx.app?.organizationId,
		toolName: tool.toolId,
		toolInputSize: getJsonSize(args),
		userId: serverCtx.callerIdentity?.userId,
		tediId: serverCtx.callerIdentity?.tediId,
		clientId: serverCtx.callerIdentity?.clientId,
		authType: serverCtx.callerIdentity?.authType,
		traceId: serverCtx.traceId,
		executionId,
		success: false,
		durationMs: 0,
		errorCode: error.name,
		errorMessage: truncateErrorMessage(error.message),
		metadata: {
			...buildCallerAuditMetadata(serverCtx.callerIdentity),
			...(serverCtx.personalAgentSession
				? personalAgentAuditMetadata(serverCtx.personalAgentSession)
				: {}),
			...toolRiskAuditMetadata(tool),
			...gateDecisionMetadata("tool_scope", "deny", "insufficient_scope"),
			namespace,
			requiredScopes: error.requiredScopes.join(","),
			missingScopes: error.missingScopes.join(","),
		},
	};

	trackMcpEvent(serverCtx.env, event);
	emitMcpAuditEvent(
		serverCtx.env,
		event,
		serverCtx.ctx.waitUntil.bind(serverCtx.ctx),
	);
}

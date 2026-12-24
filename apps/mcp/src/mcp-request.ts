import type { PersonalAgentVisitor } from "@tedix/api-contract/schemas/personal-agent-session";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { maybeHandleCodeModeCompactMcp } from "./codemode-fast-paths";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { maybeHandleInteractionEvents } from "./mcp-events-routes";
import type { McpSubscriptionBindingEnv } from "./mcp-subscription-forwarding";
import {
	resolveMcpBearerToken,
	resolveMcpRequestCaller,
} from "./mcp-request-auth";
import { hydrateMcpRequestCatalog } from "./mcp-request-catalog-hydrate";
import { prepareMcpRequestCatalog } from "./mcp-request-catalog-prepare";
import {
	mountMcpGet,
	mountMcpRequest,
	mountMcpWorkflowTask,
	resolveMcpResponseOrigin,
} from "./mcp-request-mount";
import {
	createMcpRequestEnvelope,
	resolveMcpRequestTrace,
} from "./mcp-request-trace";
import { hasAggregateTaskCapableTool } from "./mcp/aggregate-task-handlers";
import { shouldExposeHomeSurface } from "./mcp/home-surface";
import { requestPhaseTimings } from "./mcp/phase-timings";
import { ensurePlatformOperatorAggregateApps } from "./mcp/platform-operator-aggregation";
import { WORKFLOW_TEDI_TASK_ID_HEADER } from "./mcp/workflow-tedi-task-id";
import type { ResolvedApp } from "./resolution-types";

/**
 * Handle MCP request statelessly — new McpServer per request.
 * Tool data cached in Worker memory (60s TTL).
 */
export async function handleMcpRequest(
	request: Request,
	resolvedApp: ResolvedApp,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	multiOrgSelection?: MultiOrgMcpSelection | null,
	interactionEventsEnabled = resolvedApp.metadata?.mcpConfig
		?.interactionEvents === true &&
		Boolean((env as McpSubscriptionBindingEnv).MCP_SUBSCRIPTIONS),
	// Server-owned ingress identity: organization selection must not lift its restrictions.
	connectionAppSlug = resolvedApp.app.slug,
	personalAgentSession?: PersonalAgentVisitor,
): Promise<Response> {
	const phaseTimings = requestPhaseTimings(ctx);
	const envelope = createMcpRequestEnvelope(request);
	const { readBody } = envelope;
	const catalogStartedAt = performance.now();
	const eventResponse = await maybeHandleInteractionEvents(
		request,
		env,
		interactionEventsEnabled,
		resolvedApp.metadata?.mcpConfig?.eventWebhooks === true,
		resolvedApp,
	);
	if (eventResponse) return eventResponse;
	const auth = await resolveMcpRequestCaller(
		request,
		resolvedApp,
		env,
		ctx,
		multiOrgSelection,
		readBody,
	);
	if (auth instanceof Response) return auth;
	phaseTimings.mark("caller_ready");
	if (auth.gateway) {
		return handleMcpRequest(
			auth.scopedRequest,
			auth.gateway,
			env,
			ctx,
			auth.selection,
			interactionEventsEnabled,
			connectionAppSlug,
		);
	}
	const {
		callerIdentity,
		multiOrgResource,
		multiOrgSelection: effectiveMultiOrgSelection,
		requestedToolName,
		taskBody,
		connectTaskRequest,
	} = auth;
	if (request.method === "GET") return mountMcpGet(request, env, resolvedApp);
	const appMetadata = resolvedApp.metadata ?? resolvedApp.app.metadata;
	const exposeHomeSurface = shouldExposeHomeSurface({
		appSlug: resolvedApp.app.slug,
		metadata: appMetadata,
	});
	const homeTaskOrgId =
		callerIdentity?.organizationId ?? resolvedApp.app.organizationId;
	// A targeted Connect request describes its selected gateway, while task
	// methods stay on the ingress and use the same verified selection.
	const connectTaskOrganizations =
		connectionAppSlug === "connect" && callerIdentity?.authType === "oauth"
			? effectiveMultiOrgSelection?.organizations
			: undefined;
	// Aggregate mounts can issue task handles. Use their routing metadata so
	// discovery and polling do not depend on loading every mounted tool.
	const appTaskOrgId =
		!multiOrgResource &&
		homeTaskOrgId &&
		(Boolean(connectTaskOrganizations?.length) ||
			exposeHomeSurface ||
			hasAggregateTaskCapableTool(resolvedApp.tools) ||
			ensurePlatformOperatorAggregateApps(
				resolvedApp.app.slug,
				appMetadata?.mcpConfig?.aggregateApps ?? [],
			).length > 0)
			? homeTaskOrgId
			: undefined;
	const compactResponse = await maybeHandleCodeModeCompactMcp(
		request,
		resolvedApp,
		env,
		{
			interactionEventsEnabled,
			connectionAppSlug,
			crossOrganizationConnect: multiOrgResource,
			defaultOrganization:
				callerIdentity?.connectDefaultOrganization?.gatewaySlug,
			taskHandlersEnabled: Boolean(
				connectTaskOrganizations?.length || appTaskOrgId,
			),
		},
	);
	if (compactResponse) return compactResponse;
	const responseOrigin = resolveMcpResponseOrigin(request, env, resolvedApp);
	const delegatedTediTaskId =
		callerIdentity?.authType === "service" && callerIdentity.skillRunId
			? (request.headers.get(WORKFLOW_TEDI_TASK_ID_HEADER) ?? undefined)
			: undefined;
	const workflowTaskBody = delegatedTediTaskId ? await readBody() : null;
	// A trusted workflow polling its exact tedi task needs only the canonical
	// run projection. Upstream task lookups still need their owning tool row.
	if (
		delegatedTediTaskId &&
		callerIdentity?.tediId &&
		homeTaskOrgId &&
		workflowTaskBody?.method === "tasks/get" &&
		isRecord(workflowTaskBody.params) &&
		workflowTaskBody.params.taskId === delegatedTediTaskId &&
		exposeHomeSurface
	) {
		return mountMcpWorkflowTask({
			request,
			resolvedApp,
			env,
			responseOrigin,
			homeTaskOrgId,
			callerIdentity,
			delegatedTediTaskId,
			workflowTaskBody,
		});
	}
	const preparedCatalog = await prepareMcpRequestCatalog({
		request,
		resolvedApp,
		env,
		callerIdentity,
		multiOrgResource,
		multiOrgSelection: effectiveMultiOrgSelection,
		requestedToolName,
		readBody,
	});
	phaseTimings.mark("catalog_prepared");
	const trace = await resolveMcpRequestTrace(request, envelope.readEnvelope);
	const bearerToken = resolveMcpBearerToken(request, callerIdentity);
	const { cachedData } = preparedCatalog;
	const headerConnectionLabel =
		request.headers.get("X-Tedix-Connection-Label") ?? undefined;
	const mcpConnectionLabel =
		(cachedData?.metadata?.mcpConfig?.connectionLabel as string | undefined) ||
		undefined;
	const catalog = await hydrateMcpRequestCatalog({
		request,
		resolvedApp,
		env,
		ctx,
		callerIdentity,
		multiOrgResource,
		multiOrgSelection: effectiveMultiOrgSelection,
		requestedToolName,
		connectTaskRequest,
		taskBody,
		readBody,
		exposeHomeSurface,
		preparedCatalog,
	});
	if (catalog instanceof Response) return catalog;
	phaseTimings.mark("catalog_hydrated");

	// connectionLabel: header takes precedence, then mcpConfig fallback for
	// forked D1 tools that inherit app-level connection routing.
	const connectionLabel = headerConnectionLabel ?? mcpConnectionLabel;
	return mountMcpRequest({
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
	});
}

import type { ToolSchemaSyncInput } from "@tedix/api-contract/contracts/tool-schema-sync";
import {
	WORKFLOW_DEFINITIONS_WIDGET,
	WORKFLOW_HEALTH_WIDGET,
} from "@tedix/api-contract/contracts/workflows";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";

/** The admin catalog and local workspace gateway opt into contract defaults. */
export function contractProjectionOverrides(router?: string) {
	const toolIdOverrides: Record<string, string> = {};
	const kindOverrides: NonNullable<ToolSchemaSyncInput["kindOverrides"]> = {};
	const toolIdRenames: Record<string, string> = {};
	for (const [endpoint, mcp] of CONTRACT_MCP_ROUTES) {
		if (router && !endpoint.startsWith(`${router}/`)) continue;
		if (mcp.tool) toolIdOverrides[endpoint] = mcp.tool;
		if (mcp.kind) kindOverrides[endpoint] = mcp.kind;
		if (mcp.renameFrom) toolIdRenames[endpoint] = mcp.renameFrom;
	}
	return { toolIdOverrides, kindOverrides, toolIdRenames };
}

export const OPEN_WORLD_ENDPOINTS = new Set([
	"seo/researchKeywords",
	"seo/getSerpResults",
	"seo/getDomainOverview",
	"seo/getBacklinksOverview",
]);

export const EXTERNAL_AGENT_MCP_ENDPOINTS = new Set([
	"externalAgentIdentity/createPrincipal",
	"externalAgentIdentity/renamePrincipal",
	"externalAgentIdentity/setWorkManagement",
	"externalAgentIdentity/openOwnerHostSession",
	"externalAgentIdentity/recordKnowledgeCheckpoint",
	"externalAgentIdentity/recordKnowledgeDisposition",
	"externalAgentIdentity/endSession",
	"externalAgentIdentity/retireAbandonedSession",
	"externalAgentIdentity/revokeMcpCredential",
	"externalAgentIdentity/listStaleKnowledgeSessions",
	"externalAgentIdentity/listVerificationFixtures",
	"externalAgentIdentity/setVerificationFixtureStatus",
]);

export const WORKFLOW_CATALOG_WIDGET_OVERRIDES: NonNullable<
	ToolSchemaSyncInput["widgetOverrides"]
> = {
	"workflows/listDefinitions": WORKFLOW_DEFINITIONS_WIDGET,
	"workflows/listDefinitionHealth": WORKFLOW_HEALTH_WIDGET,
};

/**
 * Routers whose org-sub-collection procedures are unambiguously scoped to the
 * CALLER's own org (and backstopped by requireOrganizationAccess), so a
 * forwarded MCP user's org may be auto-injected into their `organizationId`
 * input. An explicit allowlist — NOT a path heuristic — because
 * `/{organizationId}/members` and `/{organizationId}/cancel` are structurally
 * identical but semantically opposite: the latter is a platform-admin CROSS-org action that skips requireOrganizationAccess
 * and must keep its explicit target org. Only add a router here after confirming
 * every org-path procedure in it targets the caller's own org.
 */
export const ORG_INJECT_ROUTERS = new Set<string>(["members"]);

/**
 * Liveness and session reports: heartbeats and status reports that agents
 * send many times an hour. Session feedback is not here: it creates lessons,
 * which is a change worth a record. An allowed call that applied
 * needs no gateway change record, so the projection declares
 * `skipAppliedChangeRecord` in its `com.tedix/policy`. A refused or failed
 * call is still recorded. Add an endpoint here only when it reports on a
 * session or lane rather than changing shared work.
 */
export const LIVENESS_REPORT_ENDPOINTS = new Set<string>([
	"workItems/heartbeatAttempt",
	"workItems/appendAttemptSteps",
	"workItems/reportAttemptRepositoryInspection",
	"workAgentSessions/report",
	"dispatcherHealth/report",
	"dispatcherHealth/reportRunnerThroughput",
	"machines/claimSharedBrowserCalls",
	"machines/claimToolCalls",
]);

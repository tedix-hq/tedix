import {
	MCP_CAPABILITY_SCOPES,
	toolToAccessLevel,
} from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { resolveMcpToolNamespace } from "@tedix/mcp-shared/auth/tool-namespaces";
import {
	isMcpToolVisibleToCaller,
	resolveMcpToolRequiredScopes,
} from "@tedix/mcp-shared/auth/tool-scopes";
import type { App } from "@tedix/db/schema/apps";
import { normalizeAppMetadata } from "./app-metadata";
import { requireAppForOrgOrNotFound } from "../app-scope";
import { withOrg } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { authedMcpServerOs } from "./mcp-server-procedures";
import {
	collectPreviewToolsForApp,
	loadPreviewGraph,
	type PreviewTool,
} from "./mcp-server-preview";

/**
 * Bucket key for tools the edge lets through with NO scope at all. Those tools
 * belong in the grouped view — "your app enforces nothing on these 40 tools" is
 * the single most useful thing this preview can tell an operator — but they
 * have no scope to group under, and inventing one would make the preview
 * disagree with enforcement again. `(none)` cannot collide with a real scope:
 * every scope this resolver can return is `mcp:`-prefixed or an operator's own
 * configured string, and a bare parenthesised word is neither.
 */
const UNENFORCED_SCOPE_KEY = "(none)";

/**
 * The scopes the MCP edge ACTUALLY requires for a tool, from the same resolver
 * `tools/call` gates on. Previously this endpoint ran the tool NAME through
 * `toolToCapabilityScope`, which is only the resolver's last fallback: it
 * silently ignored per-app `toolScopes` overrides, `enforcePolicies` mode,
 * dangerous-tool promotion to `platform:admin`, and the namespace fallbacks, so the
 * preview an operator copied into D1 described a policy model nothing enforced.
 *
 * No options object is passed, matching both edge call sites: `tools/list`
 * passes none and `tools/call` passes `fallbackOnAuthenticatedAuthMode: false`,
 * and the flag is tested with `=== true`, so the two resolve identically.
 * The namespace itself comes from the same persisted-metadata resolver as Code
 * Mode/native dispatch; using `inferToolNamespace(toolId)` here classified
 * `get_*` and `list_*` by verb and made a single unmapped row abort the report.
 */
function resolveEnforcedScopes(
	tool: PreviewTool,
	mcpConfig: Record<string, unknown> | undefined,
): string[] {
	const namespaceOverrides = mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	return resolveMcpToolRequiredScopes(
		{
			toolId: tool.toolId,
			toolTypeId: tool.toolTypeId,
			config: tool.config,
			annotations: tool.annotations as never,
			writeCapability: tool.writeCapability as never,
			authRequired: tool.authRequired ?? undefined,
			visibility: tool.visibility ?? undefined,
		},
		resolveMcpToolNamespace(tool, namespaceOverrides),
		mcpConfig,
	);
}

function isScopePreviewToolVisible(
	tool: PreviewTool,
	mcpConfig: Record<string, unknown> | undefined,
): boolean {
	const namespaceOverrides = mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	return isMcpToolVisibleToCaller(
		{
			toolId: tool.toolId,
			toolTypeId: tool.toolTypeId,
			config: tool.config,
			annotations: tool.annotations as never,
			writeCapability: tool.writeCapability as never,
			authRequired: tool.authRequired ?? undefined,
			visibility: tool.visibility ?? undefined,
		},
		resolveMcpToolNamespace(tool, namespaceOverrides),
		mcpConfig,
		{ authType: "service" },
	);
}

/**
 * The granular (`.read`/`.write`/`.admin`) refinement of an ENFORCED scope,
 * offered as the stricter policy an operator could move to.
 *
 * Only capability-family scopes are refined for preview. `platform:admin` is separate
 * platform authority, and an operator's configured exact scope is not ours to
 * decorate — appending a tier there would advertise a scope that exists nowhere
 * in Descope.
 */
function toGranularScope(scope: string, tool: PreviewTool): string {
	if (scope === "platform:admin") return scope;
	if (!Object.hasOwn(MCP_CAPABILITY_SCOPES, scope)) return scope;
	return `${scope}.${toolToAccessLevel(tool.toolId, tool.annotations)}`;
}

function groupToolByScopes(
	groups: Record<string, string[]>,
	toolId: string,
	scopes: string[],
): void {
	for (const scope of scopes.length > 0 ? scopes : [UNENFORCED_SCOPE_KEY]) {
		(groups[scope] ??= []).push(toolId);
	}
}

function readMcpConfig(app: App): Record<string, unknown> | undefined {
	// Read metadata the way the edge does, so the preview matches enforcement.
	const metadata = normalizeAppMetadata(getAppMetadataJson(app));
	return (metadata?.mcpConfig ?? undefined) as
		| Record<string, unknown>
		| undefined;
}

export const previewToolScopesProcedure = authedMcpServerOs.previewToolScopes
	.use(AUTHZ.appsRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId } = input;

		const orgId = context.organizationId;
		const app = await requireAppForOrgOrNotFound(db, orgId, appId);

		const preview = collectPreviewToolsForApp(
			app,
			await loadPreviewGraph(db, app),
		);
		const toolsById = new Map<string, PreviewTool>();
		for (const tool of preview.tools) {
			toolsById.set(tool.toolId, tool);
		}

		// The mcpConfig of the app being SERVED governs every tool it exposes,
		// aggregated sources included — that is the config the edge resolves
		// against, so the preview must resolve against the same one.
		const mcpConfig = readMcpConfig(app);
		// Tools the edge hides for missing capability mappings are reported by
		// id, not scoped: they fail closed for every caller until mapped.
		const effectiveTools: PreviewTool[] = [];
		const unmappedTools: string[] = [];
		for (const tool of [...toolsById.values()].sort((a, b) =>
			a.toolId.localeCompare(b.toolId),
		)) {
			if (isScopePreviewToolVisible(tool, mcpConfig)) effectiveTools.push(tool);
			else unmappedTools.push(tool.toolId);
		}
		const toolNames = effectiveTools.map((t) => t.toolId);

		const toolScopes: Record<string, string[]> = {};
		const granularToolScopes: Record<string, string[]> = {};
		const grouped: Record<string, string[]> = {};
		const granularGrouped: Record<string, string[]> = {};
		for (const tool of effectiveTools) {
			const enforced = resolveEnforcedScopes(tool, mcpConfig);
			const granular = [
				...new Set(enforced.map((scope) => toGranularScope(scope, tool))),
			];
			toolScopes[tool.toolId] = enforced;
			granularToolScopes[tool.toolId] = granular;
			groupToolByScopes(grouped, tool.toolId, enforced);
			groupToolByScopes(granularGrouped, tool.toolId, granular);
		}

		const scopeSummary: Record<string, number> = {};
		for (const [scope, scopeTools] of Object.entries(grouped)) {
			scopeSummary[scope] = scopeTools.length;
		}
		const granularScopeSummary: Record<string, number> = {};
		for (const [scope, scopeTools] of Object.entries(granularGrouped)) {
			granularScopeSummary[scope] = scopeTools.length;
		}

		return {
			toolScopes,
			grouped,
			granularToolScopes,
			granularGrouped,
			toolCount: toolNames.length,
			complete: preview.skippedSources.length === 0,
			unmappedTools,
			scopeSummary,
			granularScopeSummary,
			sources: preview.sources,
			skippedSources: preview.skippedSources,
		};
	});

/** Home tool schemas load only when an aggregate surface mounts Home. */
import { builtinToolPolicyMetadata } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { HOME_SURFACE_CHAT_TOOL_SPECS } from "./home-surface-chat-tools";
import type { HomeSurfaceToolSpec } from "./home-surface-tool-spec";
import { HOME_SURFACE_WORK_TOOL_SPECS } from "./home-surface-work-tools";
import { HOME_SURFACE_WORKSPACE_TOOL_SPECS } from "./home-surface-workspace-tools";
import type { AppTool } from "./server-context";

const HOME_SURFACE_NAMESPACE = "home";

const HOME_SURFACE_TOOL_SPECS: HomeSurfaceToolSpec[] = [
	...HOME_SURFACE_WORKSPACE_TOOL_SPECS,
	...HOME_SURFACE_CHAT_TOOL_SPECS,
	...HOME_SURFACE_WORK_TOOL_SPECS,
];

function buildHomeSurfaceTool(spec: HomeSurfaceToolSpec): AppTool {
	const toolId =
		spec.name === "ask" ? "ask" : `${HOME_SURFACE_NAMESPACE}__${spec.name}`;
	return {
		id: `home:${spec.name}`,
		toolId,
		title: toolId,
		description: spec.description,
		toolTypeId: "rpc",
		inputSchema: spec.inputSchema,
		outputSchema: null,
		config: spec.projectionEndpoint
			? {
					transport: "projection",
					endpoint: spec.projectionEndpoint,
					_aggregateNamespace: HOME_SURFACE_NAMESPACE,
				}
			: {
					transport: "rpc",
					endpoint: spec.rpcEndpoint,
					...(spec.readProjection
						? { _homeReadProjection: spec.readProjection }
						: {}),
					...(spec.retiredAliasOf
						? {
								_retiredAliasOf: `${HOME_SURFACE_NAMESPACE}__${spec.retiredAliasOf}`,
								_compactHomeRead: true,
							}
						: {}),
					...(spec.readProjection === "title"
						? {
								paramMap: {
									limit: "limit",
									cursor: "cursor",
									search: "search",
									channel: "channel",
									includeArchived: "includeArchived",
								},
							}
						: {}),
					method: "POST",
					// Home is not a tedi: never accept or inject a tedi identity. The
					// caller's org is carried on the X-Tedix-Org-Id header (handler.ts)
					// and resolved server-side by resolveOrganizationId.
					allowExplicitTediId: false,
					// allowExplicitAppId:true mirrors the per-tedi home tools — with no
					// appId in the (closed) input schema, enforceContextParams leaves
					// params.appId undefined rather than injecting the tedix-unified app
					// id, which the kernelRuntime procedures do not accept.
					allowExplicitAppId: true,
					...(spec.name === "synthesize_spoken_reply"
						? { staticParams: { subject: { type: "kernel" } } }
						: {}),
					// Forward the authenticated caller's auth to apps/api so the Home
					// kernel runs under the user's speaker authority (docs/engineering/product/tedix-os.md).
					// The operator surface is public-auth; this opt-in flag forwards only an
					// already-authenticated oauth/user caller, with no escalation.
					_forwardCallerAuth: true,
					_aggregateNamespace: HOME_SURFACE_NAMESPACE,
					// MCP tasks extension: enqueue tools surface task.id = homeRunId in
					// their result so callers can poll tasks/get past client timeouts.
					...(spec.emitTaskLinkage ? { _emitTaskLinkage: true } : {}),
				},
		annotations: spec.annotations,
		meta: {
			source: "homeSurface",
			namespace: HOME_SURFACE_NAMESPACE,
			...(builtinToolPolicyMetadata(spec.name)
				? { "com.tedix/policy": builtinToolPolicyMetadata(spec.name)! }
				: {}),
		},
		icons: null,
		executionTaskSupport: null,
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		schemaDialect: "json-schema-2020-12",
		schemaSource: "manual",
		schemaSourceRef:
			spec.rpcEndpoint ?? "@tedix/api-contract/schemas/hook-context",
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
	};
}

export function buildHomeSurfaceTools(): AppTool[] {
	return HOME_SURFACE_TOOL_SPECS.map(buildHomeSurfaceTool);
}

let generatedHomeTools: Map<string, AppTool> | undefined;

/**
 * Whether a tool is one Tedix generated for Home, not a stored row claiming
 * `meta.source: "homeSurface"`. Stored rows can set any meta; they cannot
 * take a generated id together with its tool name and route.
 */
export function isGeneratedHomeTool(
	tool: Pick<AppTool, "toolId"> &
		Partial<Pick<AppTool, "id" | "config" | "meta">>,
): boolean {
	generatedHomeTools ??= new Map(
		buildHomeSurfaceTools().map((home) => [home.id, home]),
	);
	const home = tool.id ? generatedHomeTools.get(tool.id) : undefined;
	return (
		home !== undefined &&
		tool.meta?.source === "homeSurface" &&
		home.toolId === tool.toolId &&
		home.config?.transport === tool.config?.transport &&
		home.config?.endpoint === tool.config?.endpoint
	);
}

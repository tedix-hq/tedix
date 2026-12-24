import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isTrustedBrowserBridge } from "./auth-token";
import {
	extractDirectToolCallArguments,
	extractRequestedCodeModeNamespaces,
} from "./codemode-request-extractors";
import { directToolCallNamespaces } from "./codemode-targeting";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import type { McpRequestEnvelope } from "./mcp-request-trace";
import type { CallerIdentity } from "./mcp/caller-identity";
import {
	isDirectHomeKernelCall,
	shouldBypassCodeModeForCaller,
} from "./mcp/caller-identity-routing";
import {
	isNativeCatalogTool,
	withNativeCatalogTools,
} from "./mcp/native-catalog-tools";
import { withRetiredToolAliases } from "./mcp/with-retired-tool-aliases";
import { getAppContext } from "./mcp/server-factory";
import type { ResolvedApp } from "./resolution-types";

export async function prepareMcpRequestCatalog({
	request,
	resolvedApp,
	env,
	callerIdentity,
	multiOrgResource,
	multiOrgSelection,
	requestedToolName,
	readBody,
}: {
	request: Request;
	resolvedApp: ResolvedApp;
	env: CloudflareEnv;
	callerIdentity: CallerIdentity | undefined;
	multiOrgResource: boolean;
	multiOrgSelection: MultiOrgMcpSelection | null | undefined;
	requestedToolName: string | undefined;
	readBody: McpRequestEnvelope["readBody"];
}) {
	// Tool merging builds a per-request copy without mutating the cache.
	let cachedData = await getAppContext(
		resolvedApp.app.id,
		resolvedApp.app.slug,
		env,
		resolvedApp,
	);
	const directAccountBinding =
		cachedData.metadata?.mcpConfig?.connectionInstanceId;
	const directAccountProvider =
		cachedData.metadata?.mcpConfig?.connectionProviderId;
	const configuredAccountScope =
		cachedData.metadata?.mcpConfig?.connectionScope;
	const directAccountScope =
		configuredAccountScope === "user" ||
		configuredAccountScope === "tenant" ||
		configuredAccountScope === "hybrid"
			? configuredAccountScope
			: "tenant";

	if (directAccountBinding) {
		cachedData = {
			...cachedData,
			tools: cachedData.tools.map((tool) => {
				const config = tool.config as Record<string, unknown> | null;
				const auth = config?.auth as Record<string, unknown> | undefined;
				if (
					auth?.type !== "connection" ||
					auth.connectionId !== directAccountProvider
				)
					return tool;
				return {
					...tool,
					config: {
						...config,
						auth: {
							...auth,
							connectionInstanceId: directAccountBinding,
							credentialScope: directAccountScope,
						},
					},
				};
			}),
		};
	}
	if (multiOrgResource && callerIdentity && multiOrgSelection) {
		callerIdentity.verifiedMultiOrgOrganizations =
			multiOrgSelection.organizations;
		// This resource is populated only from the live selected organizations.
		// Ignore any static tools or catalog entries that drift into its D1 row.
		cachedData = {
			...cachedData,
			tools: [],
			catalogResources: [],
			catalogResourceTemplates: [],
			catalogPrompts: [],
		};
	} else {
		// Before direct-call targeting: a catalog call names the namespace to hydrate.
		cachedData = {
			...cachedData,
			tools: withNativeCatalogTools(
				withRetiredToolAliases(cachedData.tools),
				resolvedApp.app.slug,
				cachedData.metadata,
			),
		};
	}
	const requestedCodeModeNamespaces =
		requestedToolName === "code"
			? await extractRequestedCodeModeNamespaces(request)
			: null;
	// Code Mode names its namespaces in the program; a direct call names them in
	// the tool name or its catalog arguments. Only these are hydrated.
	// Cross-org Connect metadata uses verified selection, not a native registry.
	// Explicit organization targets already routed to their gateway above.
	// On Connect, initialize, tools/list and every other non-call method list
	// the same built-in tools whatever the organizations hold, so they hydrate
	// nothing: each client bootstrap otherwise parsed every organization graph
	// on a cold isolate (4-5 s CPU, exceededMemory, 7 Nov 2026).
	// OS reads the built-in widget shell from the app that owns its URI.
	// Its generated layout and data already ride on the chat turn, and any
	// configured widget for this app can be resolved from its own tools.
	const widgetRead =
		!requestedToolName && isTrustedBrowserBridge(request.headers)
			? await readBody()
			: null;
	const ownWidgetPrefix = `ui://widgets/mcp-app/${resolvedApp.app.slug}/r/`;
	const widgetUri = isRecord(widgetRead?.params) ? widgetRead.params.uri : null;
	const ownWidgetRead =
		widgetRead?.method === "resources/read" &&
		typeof widgetUri === "string" &&
		widgetUri.startsWith(ownWidgetPrefix) &&
		/^[a-z0-9-]+\.html$/.test(widgetUri.slice(ownWidgetPrefix.length));
	// A gateway with a unique, eligible root catalog tool already knows
	// native transport is available. Aggregate names are prefixed, so they
	// cannot change either unprefixed catalog descriptor in get_info.
	const rootNativeBootstrap =
		requestedToolName === "get_info" &&
		cachedData.tools.some(
			(tool) =>
				isNativeCatalogTool(tool) &&
				shouldBypassCodeModeForCaller(
					callerIdentity,
					tool.toolId,
					cachedData.tools,
				),
		);
	const aggregateNamespaces =
		ownWidgetRead ||
		rootNativeBootstrap ||
		(multiOrgResource &&
			(requestedToolName === "get_info" || requestedToolName === undefined))
			? new Set<string>()
			: (requestedCodeModeNamespaces ??
				directToolCallNamespaces(
					requestedToolName,
					requestedToolName
						? await extractDirectToolCallArguments(request)
						: {},
					cachedData.tools,
				));
	// A programmatic direct call to a first-class home/kernel surface tool — e.g. a
	// skill-runtime goal-loop calling `ask` through the env.MCP bridge —
	// does not need the aggregate-app fan-out (the home surface is mounted
	// separately below, and `home__*`/`kernel__*` tools never come from the
	// aggregate). Skipping the fan-out removes the cold multi-second aggregate build
	// from the hot path for those direct calls. Operator/Code Mode/oauth callers and
	// aggregate-tool calls are unaffected (they don't satisfy the bypass).
	const directHomeKernelCall =
		!["home__read_turn_context", "home__read_work_boundary"].includes(
			requestedToolName ?? "",
		) && isDirectHomeKernelCall(callerIdentity, requestedToolName);
	return {
		cachedData,
		requestedCodeModeNamespaces,
		aggregateNamespaces,
		directHomeKernelCall,
	};
}

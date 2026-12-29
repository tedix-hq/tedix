import { type ServerContext } from "./server-context";
import { type CodeModeExecutionRefs } from "./codemode-execution";
import type { addPlatformAliasGroups } from "./codemode-namespace-aliases";
import type { buildLazyNamespaceGroups } from "./codemode-namespace-groups";
import { writeCodeModeLog } from "./codemode-telemetry";
import { resolveProvider, type ResolvedProvider } from "@cloudflare/codemode";
import {
	type codeModeCollisionOwners,
	CODEMODE_TOOL_COUNT,
	CODEMODE_NAMESPACE,
} from "./codemode-catalog-entries";
import { FLOW_TOOL_COUNT, FLOW_NAMESPACE } from "./codemode-flow";
import { UI_NAMESPACE } from "./codemode-ui";
import {
	CONNECT_PLATFORM_NAMESPACE,
	connectPlatformMounts,
} from "./codemode-connect-platform";
import { configuredAggregateNamespaces } from "./aggregate-namespaces";
import { buildCompactTypes } from "@tedix/mcp-shared/compact-types";
import {
	buildCodeModeDescription,
	MAX_CODEMODE_DESCRIPTION_CHARS,
} from "./codemode-guidance";
import type { AppTool } from "./server-context";
import { roleDiscoveryProbe } from "./codemode-role-discovery";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import { buildResultReader } from "./codemode-discovery-filesystem";
import { UI_TOOL_COUNT } from "./codemode-register-runtime-ui";

const MAX_INLINE_COMPACT_TYPE_TOOLS = 300;

export function describeCodeModeTools({
	serverCtx,
	mcpConfig,
	initialExecution,
	collisionOwners,
	modules,
	timeout,
}: {
	serverCtx: ServerContext;
	mcpConfig: Record<string, unknown> | undefined;
	initialExecution: {
		groups: ReturnType<typeof buildLazyNamespaceGroups>;
		aliasOnly: ReturnType<typeof addPlatformAliasGroups>;
	};
	collisionOwners: ReturnType<typeof codeModeCollisionOwners>;
	modules: Record<string, string> | undefined;
	timeout: number;
}) {
	const platformMounts = connectPlatformMounts(serverCtx);
	const platformGroup = platformMounts
		? initialExecution.groups.get(CONNECT_PLATFORM_NAMESPACE)
		: undefined;
	// Describe Connect's `tedix` namespace; other aliases stay callable but
	// unlisted, like the tools they forward to.
	const namespaceGroups = new Map(
		[...initialExecution.groups].filter(
			([ns]) =>
				!initialExecution.aliasOnly.has(ns) ||
				(platformMounts && ns === CONNECT_PLATFORM_NAMESPACE),
		),
	);
	const hiddenMounts = [...namespaceGroups].filter(([ns]) =>
		platformMounts?.byNamespace.has(ns),
	);
	const appToolCount = serverCtx.loadedTools.size;
	const quarantinedToolCount = [...collisionOwners.values()].reduce(
		(sum, owners) => sum + owners.length,
		0,
	);
	const exposedToolCount =
		appToolCount -
		quarantinedToolCount +
		Object.keys(platformGroup?.fns ?? {}).length -
		hiddenMounts.reduce(
			(sum, [, group]) => sum + Object.keys(group.fns).length,
			0,
		) +
		UI_TOOL_COUNT +
		CODEMODE_TOOL_COUNT +
		FLOW_TOOL_COUNT;
	const namespaceCount = new Set([
		...[...namespaceGroups.keys()].filter(
			(ns) => !platformMounts?.byNamespace.has(ns),
		),
		UI_NAMESPACE,
		CODEMODE_NAMESPACE,
		FLOW_NAMESPACE,
	]).size;
	const moduleNames = modules ? Object.keys(modules) : [];

	// Potential namespaces from aggregate config vs bindings actually mounted.
	// The difference supports discovery guidance, but does not identify why a
	// namespace is absent (for example, explicit filters or resolution failure).
	const knownAggregateNamespaces = configuredAggregateNamespaces(
		mcpConfig ?? null,
	);
	const mountedNamespaces = new Set<string>([
		...initialExecution.groups.keys(),
		"discover",
		CODEMODE_NAMESPACE,
		UI_NAMESPACE,
		FLOW_NAMESPACE,
	]);

	// Per-tool compact types are inlined only when they fit the description
	// budget. Large aggregate servers rely on discovery, so skip generating
	// types that would be discarded.
	const shouldInlineCompactTypes =
		exposedToolCount <= MAX_INLINE_COMPACT_TYPE_TOOLS;
	const compactTypes = shouldInlineCompactTypes
		? buildCompactTypes(namespaceGroups)
		: "";
	const smallCatalogNamespaces =
		shouldInlineCompactTypes && !platformMounts
			? [
					...[...namespaceGroups].map(
						([ns, group]) => `${ns} (${Object.keys(group.fns).length})`,
					),
					`${CODEMODE_NAMESPACE} (${CODEMODE_TOOL_COUNT})`,
					`${UI_NAMESPACE} (${UI_TOOL_COUNT})`,
					`${FLOW_NAMESPACE} (${FLOW_TOOL_COUNT})`,
				]
					.join(", ")
					.slice(0, 500)
			: undefined;

	const { description, compactTypesInlined } = buildCodeModeDescription({
		toolCount: exposedToolCount,
		namespaceCount,
		smallCatalogNamespaces,
		moduleNames,
		compactTypes,
		connectionAppSlug: serverCtx.connectionAppSlug ?? serverCtx.appSlug,
		timeoutMs: timeout,
	});

	writeCodeModeLog(() =>
		console.log(
			`[MCP] Code Mode description: compactTypes=${compactTypes.length} compactTypesInlined=${compactTypesInlined} total=${description.length} budget=${MAX_CODEMODE_DESCRIPTION_CHARS}`,
		),
	);

	return {
		description,
		appToolCount,
		exposedToolCount,
		namespaceCount,
		moduleNames,
		knownAggregateNamespaces,
		mountedNamespaces,
	};
}

/** Execution-only requests do not need discovery's full catalog projection. */
export function resolveLazyCatalogProvider(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string>,
	enrichDiscovery?: () => Promise<void>,
	roleDiscoveryTools?: readonly AppTool[],
): ResolvedProvider {
	let resolving: Promise<ResolvedProvider> | undefined;
	const resolveCatalog = async () => {
		await enrichDiscovery?.();
		return resolveProvider(
			buildCatalogProvider(
				serverCtx,
				namespaceOverrides,
				executionRefs,
				collisionKeys,
			),
		);
	};
	const functions = Object.fromEntries(
		["search", "describe", "list_namespaces", "ls", "read"].map((name) => [
			name,
			async (...args: unknown[]) => {
				const resolved = await (resolving ??= resolveCatalog());
				const result = await resolved.fns[name]!(...args);
				// Token telemetry: discovery output stays in the sandbox, but its
				// size is what a direct client would have read.
				executionRefs.discoverResultChars +=
					JSON.stringify(result)?.length ?? 0;
				return result;
			},
		]),
	);
	// Paging a stored result is not discovery and needs no catalog.
	functions.read_result = buildResultReader(serverCtx).execute;
	const verifyRoles =
		roleDiscoveryTools &&
		roleDiscoveryProbe(
			serverCtx,
			roleDiscoveryTools,
			namespaceOverrides,
			executionRefs,
		);
	if (verifyRoles) functions.verify_role_visibility = verifyRoles;
	return { name: "discover", fns: functions };
}

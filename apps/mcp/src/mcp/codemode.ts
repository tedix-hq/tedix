/**
 * Code Mode for Tedix MCP
 *
 * Collapses all app tools into a single `code` tool using
 * @cloudflare/codemode ToolProvider namespaces.
 *
 * Namespaces are auto-derived from endpoint prefixes and can be
 * overridden per-app via mcpConfig.codeModeNamespaces in D1.
 * Works for any MCP app on the platform — fully config-driven.
 *
 * Registration starts here; discovery, provider wiring and execution live
 * in the sibling codemode-register-*.ts modules.
 *
 * @see docs/engineering/mcp/codemode.md
 * @module @tedix/mcp/mcp/codemode
 */
import { type McpServer } from "@modelcontextprotocol/server";
import type { AppTool, ServerContext } from "./server-context";
import { isCodeModeAvailable } from "@tedix/mcp-shared/codemode";
import { addPlatformAliasGroups } from "./codemode-namespace-aliases";
import { buildLazyNamespaceGroups } from "./codemode-namespace-groups";
import { writeCodeModeLog, codeModeCatalogSize } from "./codemode-telemetry";
import { resolveCodeModeTimeoutMs } from "../tool-response-timeout";
import { codeModeCollisionOwners } from "./codemode-catalog-entries";
import { platformCallableOwners } from "./codemode-connect-platform";
import { resolveCodeModeResultBudget } from "./codemode-results";
import { createExecutionRefs } from "./codemode-credit-admission";
import { describeCodeModeTools } from "./codemode-register-discovery";
import { registerCodeModeExecute } from "./codemode-register-execute";
import { UI_TOOL_COUNT } from "./codemode-register-runtime-ui";

// Only diagnostic history is shared across requests. Keep the most recent
// collision signatures so catalog churn cannot grow isolate memory indefinitely.
const MAX_COLLISION_WARNINGS = 256;
const recentCollisionWarnings = new Set<string>();

/**
 * Register the unified Code Mode `code` tool on an McpServer.
 *
 * All app tools are grouped by namespace and exposed as typed
 * methods in a single sandbox execution. A `catalog.*` namespace
 * provides tool discovery.
 *
 * Namespaces are auto-derived from endpoint prefixes. Per-app
 * overrides via mcpConfig.codeModeNamespaces in D1.
 *
 * Returns false if LOADER binding is not available (fallback to standard tools).
 */
export async function registerCodeModeTools(
	server: McpServer,
	serverCtx: ServerContext,
	enrichDiscovery?: () => Promise<void>,
	roleDiscoveryTools?: readonly AppTool[],
): Promise<boolean> {
	const env = serverCtx.env;

	if (!isCodeModeAvailable(env as unknown as Record<string, unknown>)) {
		writeCodeModeLog(() =>
			console.warn(
				"[MCP] Code Mode requested but LOADER binding not available. Falling back to standard tools.",
			),
		);
		return false;
	}

	const loader = env.LOADER as WorkerLoader;
	const mcpConfig = serverCtx.appMetadata?.mcpConfig as
		| Record<string, unknown>
		| undefined;
	const timeout = resolveCodeModeTimeoutMs(mcpConfig?.codeModeTimeout);
	// Per-app override for the model-facing result token budget (D1
	// mcpConfig.codeModeResultMaxTokens). Defaults to the Tedix 3,000-token cap
	// (DEFAULT_CODEMODE_RESULT_MAX_TOKENS); an oversized result is kept whole behind a
	// `__tedix_result_handle` envelope (paged via discover.read_result), or
	// comes back as a detectable `__tedix_truncated` envelope when it cannot be
	// stored — never a bare clipped string.
	const resultTruncationOptions = resolveCodeModeResultBudget(serverCtx);
	const namespaceOverrides = mcpConfig?.codeModeNamespaces as
		| Record<string, string>
		| undefined;
	const modules = mcpConfig?.codeModeModules as
		| Record<string, string>
		| undefined;

	const collisionOwners = codeModeCollisionOwners(
		serverCtx,
		namespaceOverrides,
	);
	for (const [ownerKey, owners] of collisionOwners) {
		// codeModeCollisionOwners returns sorted owner IDs.
		const warning = JSON.stringify({
			component: "mcp.codemode",
			event: "tool_collision_quarantined",
			ownerKey,
			owners,
		});
		const seen = recentCollisionWarnings.delete(warning);
		recentCollisionWarnings.add(warning);
		if (seen) continue;
		if (recentCollisionWarnings.size > MAX_COLLISION_WARNINGS) {
			const oldest = recentCollisionWarnings.values().next().value;
			if (oldest !== undefined) recentCollisionWarnings.delete(oldest);
		}
		writeCodeModeLog(() => console.warn(warning));
	}
	const collisionKeys = new Set(collisionOwners.keys());
	const catalogSize = env.CODEMODE_ANALYTICS
		? codeModeCatalogSize(serverCtx, namespaceOverrides, collisionKeys)
		: undefined;

	// Build namespace groups from D1 tools. Every owner of an ambiguous
	// projected key is quarantined; choosing one by insertion order would route
	// a model call to the wrong installed app.
	const platformOwners = platformCallableOwners(
		serverCtx,
		namespaceOverrides,
		collisionKeys,
	);
	const createExecution = () => {
		const refs = createExecutionRefs();
		const groups = buildLazyNamespaceGroups(
			serverCtx,
			namespaceOverrides,
			refs,
			collisionKeys,
		);
		const aliasOnly = addPlatformAliasGroups(groups, platformOwners);
		return { refs, groups, aliasOnly };
	};
	// Registration already needs the namespace index. Reuse it for the first
	// call, then give subsequent calls their own refs, even after a timeout.
	const initialExecution = createExecution();
	let firstExecution: typeof initialExecution | undefined = initialExecution;
	const discovery = describeCodeModeTools({
		serverCtx,
		mcpConfig,
		initialExecution,
		collisionOwners,
		modules,
		timeout,
	});
	const takeExecution = () => {
		const execution = firstExecution ?? createExecution();
		firstExecution = undefined;
		return execution;
	};

	registerCodeModeExecute(server, serverCtx, {
		discovery,
		mcpConfig,
		loader,
		timeout,
		modules,
		resultTruncationOptions,
		namespaceOverrides,
		platformOwners,
		collisionKeys,
		catalogSize,
		takeExecution,
		enrichDiscovery,
		roleDiscoveryTools,
	});

	writeCodeModeLog(() =>
		console.log(
			`[MCP] Code Mode enabled: 1 code tool wrapping ${discovery.appToolCount} app tools plus ${UI_TOOL_COUNT} ui tools across ${discovery.namespaceCount} namespaces`,
		),
	);

	return true;
}

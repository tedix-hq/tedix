import { type ServerContext } from "./server-context";
import {
	type CodeModeExecutionRefs,
	runSerializedSideEffect,
	buildRuntimeProvider,
} from "./codemode-execution";
import type { buildLazyNamespaceGroups } from "./codemode-namespace-groups";
import { resolveProvider } from "@cloudflare/codemode";
import { projectedToolIdentity } from "./codemode-catalog-entries";
import { buildFlowProvider } from "./codemode-flow";
import { registerFlowWatchTask } from "./flow-watch-task";
import { buildUiProvider } from "./codemode-ui";
import {
	CodeModeAuthorizationError,
	evaluateMcpToolScopeAuthorization,
} from "./codemode-auth";

export const UI_TOOL_COUNT = 5;

export function resolveCodeModeRuntimeUiProviders({
	serverCtx,
	executionRefs,
	groups,
	namespaceOverrides,
	organizationId,
	moduleNames,
	namespaceCount,
	exposedToolCount,
}: {
	serverCtx: ServerContext;
	executionRefs: CodeModeExecutionRefs;
	groups: ReturnType<typeof buildLazyNamespaceGroups>;
	namespaceOverrides: Record<string, string> | undefined;
	organizationId: ServerContext["app"]["organizationId"];
	moduleNames: string[];
	namespaceCount: number;
	exposedToolCount: number;
}) {
	const resolvedUiProvider = resolveProvider(buildUiProvider(serverCtx));
	for (const name of ["create_view", "create_mcp_app", "create_health_sweep"]) {
		const execute = resolvedUiProvider.fns[name];
		if (!execute) continue;
		resolvedUiProvider.fns[name] = (...args: unknown[]) =>
			runSerializedSideEffect(executionRefs, async () => {
				if (executionRefs.approvalResult)
					throw new Error("Destructive approval pending");
				executionRefs.replayUnsafeBuiltinCalls++;
				return execute(...args);
			});
	}
	const resolvedRuntimeProvider = resolveProvider(
		buildRuntimeProvider(serverCtx, executionRefs, () => ({
			modules: moduleNames,
			namespaceCount,
			toolCount: exposedToolCount,
		})),
	);

	const resolvedFlowProvider = resolveProvider(
		buildFlowProvider(
			groups,
			(namespace, toolName) => {
				const owner = [...serverCtx.loadedTools].find(([toolId, tool]) => {
					const identity = projectedToolIdentity(
						toolId,
						tool,
						namespaceOverrides,
					);
					return (
						identity.safeName === toolName && identity.namespace === namespace
					);
				});
				if (!owner)
					throw new Error(
						`flow: ${namespace}.${toolName} has no mounted owner`,
					);
				const decision = evaluateMcpToolScopeAuthorization(
					serverCtx,
					owner[1],
					namespace,
				);
				if (!decision.authorized) {
					const denial = new CodeModeAuthorizationError({
						...decision,
						toolId: `${namespace}.${toolName}`,
					});
					executionRefs.authorizationDenial ??= denial;
					throw denial;
				}
			},
			async (runId) =>
				serverCtx.appId && organizationId
					? registerFlowWatchTask({
							env: serverCtx.env,
							orgId: organizationId,
							appId: serverCtx.appId,
							runId,
						})
					: null,
		),
	);

	return [resolvedRuntimeProvider, resolvedUiProvider, resolvedFlowProvider];
}

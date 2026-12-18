import type { NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import { isDiscoveryShardTool } from "../aggregate-discovery-shard-build";
import {
	codeModeCollisionOwners,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import { lazyRecord, type CodeModeExecutionRefs } from "./codemode-execution";
import { executeCodeModeInnerTool } from "./codemode-inner-tool";
import { defineCodeModeToolSchema } from "./codemode-tool-schema";
import { CONNECT_PAYMENT_DENIED } from "./connect-payment-policy";
import { recordGatewayRefusal } from "./gateway-guard";
import { hasNoFundsRestriction, isNoFundsToolDenied } from "./no-funds-policy";
import type { AppTool, ServerContext } from "./server-context";
import { resolveWireAnnotations } from "./tool-registration-policy";

export function buildLazyNamespaceGroups(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string>,
): Map<string, NamespaceGroup> {
	const names = new Map<string, Map<string, string>>();
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const { namespace, safeName, ownerKey } = projectedToolIdentity(
			toolId,
			tool,
			namespaceOverrides,
		);
		if (collisionKeys.has(ownerKey)) continue;
		if (!names.has(namespace)) names.set(namespace, new Map());
		names.get(namespace)!.set(safeName, toolId);
	}
	return new Map(
		[...names].map(([namespace, tools]) => {
			const bindings = new Map<string, NamespaceGroup>();
			let schemaGroup: NamespaceGroup | undefined;
			const load = (name: string) => {
				let group = bindings.get(name);
				if (!group) {
					const toolId = tools.get(name)!;
					group = buildNamespaceGroups(
						serverCtx,
						namespaceOverrides,
						executionRefs,
						collisionKeys,
						undefined,
						new Map([[toolId, serverCtx.loadedTools.get(toolId)!]]),
					).get(namespace)!;
					bindings.set(name, group);
				}
				return group;
			};
			const toolNames = [...tools.keys()];
			return [
				namespace,
				{
					fns: lazyRecord(toolNames, (name) => load(name).fns[name]!),
					get schemas() {
						schemaGroup ??= buildNamespaceGroups(
							serverCtx,
							namespaceOverrides,
							executionRefs,
							collisionKeys,
							new Set([namespace]),
						).get(namespace)!;
						return schemaGroup.schemas;
					},
				},
			];
		}),
	);
}

export function buildNamespaceGroups(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	executionRefs: CodeModeExecutionRefs,
	collisionKeys: ReadonlySet<string> = new Set(
		codeModeCollisionOwners(serverCtx, namespaceOverrides).keys(),
	),
	namespaceFilter?: ReadonlySet<string>,
	selectedTools: ReadonlyMap<string, AppTool> = serverCtx.loadedTools,
): Map<string, NamespaceGroup> {
	const groups = new Map<string, NamespaceGroup>();

	// Connection-level denial is constant for the whole pass; only the
	// per-tool financial check varies.
	const connectionRestricted = hasNoFundsRestriction(serverCtx);

	for (const [toolId, tool] of selectedTools) {
		const identity = projectedToolIdentity(toolId, tool, namespaceOverrides);
		const { namespace: ns, safeName, ownerKey } = identity;
		if (namespaceFilter && !namespaceFilter.has(ns)) continue;
		if (collisionKeys.has(ownerKey)) continue;

		if (!groups.has(ns)) {
			groups.set(ns, { fns: {}, schemas: {} });
		}
		const group = groups.get(ns)!;
		const refuse = (
			args: Record<string, unknown>,
			gate: Parameters<typeof recordGatewayRefusal>[1],
			reason: string,
		) =>
			recordGatewayRefusal(
				{
					agent: serverCtx,
					tool,
					args,
					annotations: resolveWireAnnotations(tool),
					toolName: `${ns}.${safeName}`,
					surface: "mcp_codemode",
				},
				gate,
				reason,
			);
		if (connectionRestricted && isNoFundsToolDenied(tool)) {
			group.fns[safeName] = async (args) => {
				await refuse(args, "tool_scope", "payment_denied");
				throw new Error(CONNECT_PAYMENT_DENIED);
			};
			continue;
		}

		// Executable function — routes through the full ToolHandler pipeline
		group.fns[safeName] = async (args: Record<string, unknown>) => {
			executionRefs.signal?.throwIfAborted();
			// Resolve before authorization, approvals and egress checks so all
			// decisions use the current definition, never the index placeholder.
			if (isDiscoveryShardTool(tool.config)) {
				if (!serverCtx.loadDiscoveryTool)
					throw new Error("Discovery schema loader is unavailable");
				const full = await serverCtx.loadDiscoveryTool(tool);
				const scoped = { ...serverCtx, loadedTools: new Map([[toolId, full]]) };
				const binding = buildNamespaceGroups(
					scoped,
					namespaceOverrides,
					executionRefs,
					collisionKeys,
				).get(ns)?.fns[safeName];
				if (!binding) throw new Error("Discovery tool is no longer callable");
				return binding(args);
			}
			return executeCodeModeInnerTool(
				serverCtx,
				tool,
				executionRefs,
				identity,
				args,
				refuse,
			);
		};

		defineCodeModeToolSchema(group.schemas, safeName, toolId, tool);
	}

	return groups;
}

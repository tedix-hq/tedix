import { type ToolProvider } from "@cloudflare/codemode";
import { type NamespaceGroup } from "@tedix/mcp-shared/compact-types";
import {
	type FlowToolDefinitions,
	createFlowContext,
} from "./codemode-flow-context";
import { buildFlowAuthoring } from "./codemode-flow-authoring";
import { buildFlowRunTools } from "./codemode-flow-run";
import { buildFlowPromoteTools } from "./codemode-flow-promote";
import { FLOW_PROVIDER_TYPES } from "./codemode-flow-types";

export const FLOW_NAMESPACE = "flow";

export const FLOW_TOOL_COUNT = 11;

const FLOW_TOOL_ORDER = [
	"tools",
	"run",
	"save",
	"saved",
	"remove",
	"status",
	"inspect",
	"watch",
	"cancel",
	"promote",
	"list",
] as const;

/**
 * Built-in `flow.*` provider — one-call ephemeral workflows for GATEWAY
 * agents.
 *
 * The tedix CLI ships `tedix flow run`; gateway-native Code Mode callers
 * (ChatGPT, Claude over MCP, tedis) previously only had a preamble recipe
 * telling them to hand-compose `skills.record_skills` +
 * `<tedi>.run_skill_workflow`. This provider is that composition as a
 * first-class tool — deliberately THIN: it calls the already-mounted inner
 * tool closures, so authorization, tool-call receipts, completionEvidence,
 * and the identical-failure budget are exactly what direct calls get. No
 * second dispatch path, no new capability model.
 *
 * `flow.run` never waits for the run: workflows exist to outlive the calling
 * execution, and a busy-wait here would burn the outer request's budget on
 * exactly the polling the pattern exists to avoid.
 */
export function buildFlowProvider(
	namespaceGroups: Map<string, NamespaceGroup>,
	assertAuthorized: (namespace: string, tool: string) => void = () => {},
	/** Records the MCP task handle for a started watch; returns its task id. */
	registerWatchTask: (runId: string) => Promise<string | null> = async () =>
		null,
): ToolProvider {
	const ctx = createFlowContext(
		namespaceGroups,
		assertAuthorized,
		registerWatchTask,
	);
	const authoring = buildFlowAuthoring(ctx);
	const tools: FlowToolDefinitions = {
		...buildFlowPromoteTools(ctx),
		...buildFlowRunTools(ctx, authoring),
		...authoring.tools,
	};
	return {
		name: FLOW_NAMESPACE,
		tools: Object.fromEntries(
			FLOW_TOOL_ORDER.map((name) => {
				const tool = tools[name];
				if (!tool) throw new Error(`Flow tool ${name} is not built`);
				return [name, tool];
			}),
		),
		types: FLOW_PROVIDER_TYPES,
	};
}

import { hasOperatorRecordPlan } from "@tedix/api-contract/schemas/operator-records";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { ToolSet } from "ai";
import { tedixMcpAITools } from "./mcp-ai-tools";
import type { ComputerWorkspaceScope } from "./computer-workspace-scope";
import {
	computerToolsForDelegatedTurn,
	restrictDelegatedToolSet,
	supervisedDelegationToolSet,
} from "./delegation-authority";
import { capabilityToolSet } from "./delegation-capabilities";
import { delegatedWorkTools } from "./delegated-work-tools";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { operatorRecordTools } from "./operator-record-tools";
import { createPoppyAgentAiTools } from "./poppy-agent-tools";
import { tediRepositoryReadTools } from "./repository-read-tools";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";
import type { ActiveTurnBinding } from "./runtime-state";
import { selectRepositoryToolSurface } from "./runtime-tool-guidance";
import {
	isMemoryReflectionSession,
	memoryNotesOnly,
	memoryReflectionToolSet,
	tediMemoryTools,
} from "./tedi-memory-tools";
import {
	selectTrustedTurnTools,
	untrustedTurnToolAllowlist,
} from "./turn-trust";
import { createWebSearchAiTools } from "./web-search-tool";
import { createWorkApprovalAiTools as workAiTools } from "./work-approval-tools";
import type { WorkstationTurnContext } from "./workstation-turn-context";

type ToolSurfaceHost = Pick<
	RuntimeFacetTurnsHost,
	| "env"
	| "state"
	| "getPlatformClient"
	| "eventOutbox"
	| "workspaceAiTools"
	| "browserAiTools"
	| "skillReadTool"
	| "durableCodemodeAiTools"
	| "workstationAiTool"
	| "objectStoreAiTools"
	| "r2SqlAiTool"
>;

export interface FacetMcpToolSurfaceContext {
	supervised: boolean;
	pickedInChat: boolean;
	delegatedOnly: boolean;
	mcpRuntime: AgentMcpRuntime | null;
	turnBinding: ActiveTurnBinding | null;
	runTools: ToolSet;
	cronTool: ToolSet;
	computerScope: ComputerWorkspaceScope;
	computerTurnContext: WorkstationTurnContext;
}

/**
 * Assemble the MCP facet turn's tools, then narrow them by delegation
 * supervision, capability plan, authority envelope and turn trust.
 *
 * Workspace tools spread first so an MCP tool that ever collides on a
 * generic name (`read`, `list`, ...) wins.
 */
export function facetMcpToolSurface(
	host: ToolSurfaceHost,
	input: McpFacetTurnInput,
	context: FacetMcpToolSurfaceContext,
): ToolSet {
	const {
		supervised,
		pickedInChat,
		delegatedOnly,
		mcpRuntime,
		turnBinding,
		runTools,
		computerScope,
		computerTurnContext,
	} = context;
	const repositoryTools = tediRepositoryReadTools(host.env, host.state.tediId);
	const reflectionTurn = isMemoryReflectionSession(input.sessionKey);
	// A tedi keeps its own memory in its own conversation or when a person
	// picked it, never as a delegated child working on someone's task.
	const memoryTools: ToolSet =
		supervised && !pickedInChat
			? {}
			: tediMemoryTools({
					tediId: host.state.tediId,
					sessionKey: input.sessionKey,
					getPlatform: () => host.getPlatformClient(),
					notesOnly: memoryNotesOnly(input),
					...(reflectionTurn ? { origin: "reflection" as const } : {}),
				});
	const unrestrictedTools: ToolSet = {
		// Computer owns the durable filesystem and no-network isolate shell;
		// native Git and checkpoints share that same workspace substrate.
		...host.workspaceAiTools(computerScope, computerTurnContext),
		...(mcpRuntime ? tedixMcpAITools(mcpRuntime, turnBinding) : {}),
		...workAiTools(() => host.getPlatformClient()),
		...runTools,
		...repositoryTools,
		...memoryTools,
		...(supervised &&
		host.state.tediId &&
		host.state.orgId &&
		hasOperatorRecordPlan(input.capabilityPlan)
			? operatorRecordTools({
					env: host.env,
					tediId: host.state.tediId,
					organizationId: host.state.orgId,
					runId: input.runId,
					homeRunId: input.homeRunId!,
					workItemId: input.workItemId!,
					executeMcp: async (name, args) => {
						if (!mcpRuntime)
							throw new Error(
								"No connected calendar or mail reader is available for this delegation",
							);
						return mcpRuntime.executeTool(name, args, {
							binding: turnBinding,
						});
					},
				})
			: {}),
		...(supervised &&
		input.homeRunId &&
		input.workItemId &&
		input.capabilityPlan?.allowedToolIds.some((id) =>
			[
				"close_completed_work_item",
				"read_steward_work",
				"complete_steward_work",
			].includes(id),
		)
			? delegatedWorkTools({
					getPlatform: () => host.getPlatformClient(),
					homeRunId: input.homeRunId,
					runId: input.runId,
					linkedWorkItemId: input.workItemId,
					stewardCloseoutTargets: input.capabilityPlan.stewardCloseoutTargets,
				})
			: {}),
		...host.browserAiTools(computerScope, turnBinding),
		...host.skillReadTool(turnBinding),
		...host.durableCodemodeAiTools(computerScope, turnBinding),
		...context.cronTool,
		...computerToolsForDelegatedTurn(
			host.workstationAiTool(computerScope, computerTurnContext),
			input.executionSurface,
		),
		...host.objectStoreAiTools(turnBinding),
		...host.r2SqlAiTool(),
		...createWebSearchAiTools({
			ai: host.env.AI,
			organizationWebSearch: host.state.organizationWebSearch,
			toolPolicy: host.state.toolPolicy,
			runId: input.runId,
			getPlatform: () => host.getPlatformClient(),
		}),
		...createPoppyAgentAiTools({
			enabled: host.state.poppyAgentEnabled,
			db: coreQueryDb(host.env),
			masterKey: host.env.SECRETS_MASTER_KEY,
			apiBaseUrl: host.env.API_URL,
			tediId: host.state.tediId,
			slug: host.state.slug,
		}),
	};
	const supervisedTools = {
		...supervisedDelegationToolSet(
			selectRepositoryToolSurface(unrestrictedTools, input.repositoryMode),
			supervised,
			input.authorityMode === "enforce" || Boolean(input.capabilityPlan),
			hasOperatorRecordPlan(input.capabilityPlan),
		),
		// The delegated surface names none of the agent-run or repository read
		// tools; a tedi the person picked keeps them. A delegated run adds only
		// the machine command tools. A capability plan, an enforced authority
		// envelope and turn trust below still narrow them.
		...(pickedInChat
			? { ...runTools, ...repositoryTools, ...memoryTools }
			: delegatedOnly
				? runTools
				: {}),
	};
	const capabilityTools = capabilityToolSet({
		tools: input.capabilityPlan
			? {
					...supervisedTools,
					tedix_mcp_search_tools: unrestrictedTools.tedix_mcp_search_tools!,
				}
			: supervisedTools,
		plan: input.capabilityPlan,
		onEvaluation: async (evaluation) => {
			await host.eventOutbox.publish({
				id: `${input.runId}:capability:${evaluation.toolCallId}`,
				tediId: host.state.tediId!,
				kind: "delegation.authority.evaluated",
				runId: input.runId,
				conversationId: input.conversationId,
				sequence: 0,
				payload: {
					source: "delegation-capabilities",
					mode: "enforce",
					enforced: true,
					...evaluation,
					capabilityPlan: input.capabilityPlan,
					workItemId: input.workItemId,
					homeRunId: input.homeRunId,
				},
				runtime: { backend: "cloudflare-agents" },
				createdAt: new Date().toISOString(),
			});
		},
	});
	return memoryReflectionToolSet(
		input.sessionKey,
		selectTrustedTurnTools({
			trust: input.trust ?? "trusted",
			allowlist: untrustedTurnToolAllowlist("mcp"),
			full: restrictDelegatedToolSet(
				capabilityTools,
				input.authorityEnvelope,
				input.authorityMode,
			),
		}),
	);
}

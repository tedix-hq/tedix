import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { ToolSet } from "ai";
import { CODE_MODE_BATCHING_NOTE } from "./facet-turn-context";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import type { AgentMcpRuntime } from "./mcp-client-runtime";
import { NO_FUNDS_TURN_MESSAGE } from "./no-funds-turn";
import { renderOperatorConsentBlock } from "./operator-consent";
import { cacheOrderedSystemPrompt } from "./prompt-cache";
import {
	MACHINE_AND_AGENT_TOOLS_NOTE,
	MACHINE_COMMAND_TOOLS_NOTE,
	PERSONAL_REQUEST_READ_GUIDANCE,
	eventTriggerReplyNote,
	workspaceToolGuidance,
} from "./runtime-tool-guidance";
import { untrustedTurnSystemAddendum } from "./turn-trust";

export interface FacetMcpSystemPromptContext {
	tediSystemPrompt: string;
	mcpRuntime: AgentMcpRuntime | null;
	tools: ToolSet;
	supervised: boolean;
	isolatedRequest: boolean;
	scheduledMaintenance: boolean;
	requiredSchemas: string[];
	coreMemory: string;
	addenda: string;
}

/**
 * The MCP facet turn's system prompt. Per-turn addenda (memory recall,
 * matched directives, retrieved skills) follow the turn-invariant runtime
 * contract so the provider prefix cache can reuse everything before them.
 */
export function facetMcpSystemPrompt(
	input: McpFacetTurnInput,
	context: FacetMcpSystemPromptContext,
): { system: string; stableSystemPrefix?: string } {
	const { tools, supervised, scheduledMaintenance } = context;
	const toolsNote = scheduledMaintenance
		? "Use Tedix Unified Code Mode for scheduled work. Discover the exact callable and schema on demand, including tools for finding skills and reading their instructions."
		: workspaceToolGuidance({
				supervised,
				repositoryMode: input.repositoryMode,
			}) +
			(input.capabilityPlan
				? ` This delegation is restricted to ${input.capabilityPlan.allowedToolIds.join(", ")}. Use tedix_mcp_call_tool with the exact schemas supplied below; arbitrary Code Mode is unavailable. If retrieval fails, report the capability gap rather than inventing a result.\n${wrapUntrustedInput(context.requiredSchemas.join("\n"), "delegated_tool_schemas")}`
				: "");
	const stableBlocks = [
		context.tediSystemPrompt,
		context.mcpRuntime?.getSystemInstructions({
			includeGuidance: !supervised && !scheduledMaintenance,
		}) ?? "",
		toolsNote,
		tools.run_machine_command && tools.start_agent_run
			? MACHINE_AND_AGENT_TOOLS_NOTE
			: tools.run_machine_command
				? MACHINE_COMMAND_TOOLS_NOTE
				: "",
		context.isolatedRequest ? PERSONAL_REQUEST_READ_GUIDANCE : "",
		CODE_MODE_BATCHING_NOTE,
		(input.trust ?? "trusted") === "untrusted"
			? untrustedTurnSystemAddendum("mcp")
			: "",
	];
	const stableSystemPrefix = scheduledMaintenance
		? cacheOrderedSystemPrompt(stableBlocks, [])
		: undefined;
	let system = cacheOrderedSystemPrompt(stableBlocks, [
		context.coreMemory,
		context.addenda,
		input.taskReference ?? "",
		tools.tedix_mcp_code && (input.homeConversationId || !supervised)
			? eventTriggerReplyNote(input.homeConversationId ?? input.conversationId)
			: "",
	]);
	// Runtime-authored consent block: appended to the SYSTEM prompt, never the
	// user message, so the one trustworthy consent representation lives on the
	// side of the turn tenant text cannot reach. The log pairs with the
	// gateway's "operator-consent attached" line so attach→render is auditable
	// end to end.
	if (input.operatorConsent) {
		system = `${system}\n\n${renderOperatorConsentBlock(input.operatorConsent)}`;
		console.log(
			`[isolate.do] operator-consent rendered: run=${input.operatorConsent.runId} createdBy=${input.operatorConsent.createdBy} turnRun=${input.runId}`,
		);
	}
	return {
		system: input.noFunds ? `${system}\n\n${NO_FUNDS_TURN_MESSAGE}` : system,
		...(stableSystemPrefix ? { stableSystemPrefix } : {}),
	};
}

import { AGENT_RUN_SUPERVISION_SESSION_PREFIX } from "@tedix/api-contract/schemas/work-agent-runs";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { ToolSet } from "ai";
import { agentRunTools } from "./agent-run-tools";
import type { McpFacetTurnInput } from "./facet-mcp-turn-input";
import { machineTools } from "./machine-tools";
import type { RuntimeFacetTurnsHost } from "./runtime-facet-turns";

/**
 * Agent-run and machine tools for an MCP facet turn.
 *
 * A delegated child works on the task Home gave it. Only a tedi in its own
 * conversation, or one a person picked in the chat, starts and steers agent
 * runs and reads from the organization's machines.
 *
 * A run Home delegated has no person in the chat, but a person asked for the
 * work. It may request visible browser tabs, run commands and read machine
 * status, nothing else there: no workspace, no file tool, no agent-run tools.
 * The API requires the computer owner to approve commands; status reads
 * change nothing and need no approval.
 */
export async function facetMcpRunTools(
	host: Pick<RuntimeFacetTurnsHost, "getPlatformClient" | "ctx">,
	input: McpFacetTurnInput,
	options: { delegatedOnly: boolean; pickedInChat: boolean },
): Promise<ToolSet> {
	if (options.delegatedOnly)
		return machineTools({
			getPlatform: () => host.getPlatformClient(),
			commandChat: await delegatedCommandChat(input),
			replyConversationId: input.homeConversationId,
			waitUntil: (promise) => host.ctx.waitUntil(promise),
			write: "commands",
		});
	return {
		...agentRunTools({
			getPlatform: () => host.getPlatformClient(),
			sessionKey: input.sessionKey,
			personChatConversationId: options.pickedInChat
				? input.personChatConversationId
				: undefined,
			conversationId: input.conversationId,
			runId: input.runId,
			allowDesktop:
				!input.trustedInstructionOrigin && input.trust !== "untrusted",
		}),
		...machineTools({
			getPlatform: () => host.getPlatformClient(),
			commandChat: input.personChatConversationId ?? input.sessionKey,
			replyConversationId:
				input.homeConversationId ??
				input.personChatConversationId ??
				input.conversationId,
			waitUntil: (promise) => host.ctx.waitUntil(promise),
			// Changing files and running commands on a machine is for a chat
			// with a person: never a scheduled turn, a turn the runtime
			// started, or a round that checks on agent runs.
			write:
				!input.trustedInstructionOrigin &&
				!input.sessionKey.startsWith(AGENT_RUN_SUPERVISION_SESSION_PREFIX),
		}),
	};
}

/**
 * Each delegated run has its own session key, so a computer owner's standing
 * approval keyed on it never reached the next run. Runs the same person
 * delegates from the same Home conversation share one command chat instead;
 * without both, the run keeps its own key.
 */
async function delegatedCommandChat(input: {
	sessionKey: string;
	homeConversationId?: string;
	actingUserId?: string;
}) {
	if (!input.homeConversationId || !input.actingUserId) return input.sessionKey;
	const key = await sha256Hex(
		JSON.stringify([input.actingUserId, input.homeConversationId]),
	);
	return `delegated:${key.slice(0, 32)}`;
}

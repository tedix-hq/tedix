import {
	type WorkspaceChatCommand,
	WORKSPACE_GOAL_TURN_LIMIT,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import type { ModelPort } from "./model";
import { closeOpenToolCalls } from "./turn-compaction";
import type { TurnResult } from "./turn-result";
import { summarizeHistory } from "./turn-summary";
import type { WorkspaceGoals } from "./workspace-goal";
import { reportedUsage } from "./workspace-pi-model";
import type { TurnPlan } from "./workspace-plan-types";
import type { createWorkspaceTurnRecords } from "./workspace-turn-records";
import type { WorkspaceStorage } from "./runtime";
import type { SqlEventLedger } from "./event-ledger";

interface Host {
	readonly store: Pick<WorkspaceStorage, "delete" | "run">;
	readonly events: Pick<SqlEventLedger, "append">;
	readonly ctx: DurableObjectState;
	readonly records: Pick<
		ReturnType<typeof createWorkspaceTurnRecords>,
		"emitLoopEvent" | "saveProgress"
	>;
	readonly goals: Pick<WorkspaceGoals, "read" | "end">;
}

export interface ChatControlReply {
	/** Omitted when the control's own event is the confirmation. */
	text?: string;
	/** `workspace-chat` when no model wrote the reply. */
	model: string;
	/** Set when a model was called: what to price. */
	usage?: NonNullable<TurnResult["usage"]>;
}

const NO_MODEL = "workspace-chat";

/**
 * Carry out a chat control the workspace handles itself: `/clear`, `/compact`,
 * and `/goal` or `/goal clear`. `/goal <criterion>` is an ordinary model turn.
 * Null when the turn was stopped meanwhile.
 */
export async function runChatControl(
	host: Host,
	turn: {
		conversationId: string;
		turnId: string;
		command: WorkspaceChatCommand;
		goalClearedAtIntake?: true;
		signal: AbortSignal;
		stillRunning: () => boolean;
		/** The turn's plan and model, prepared only for a command that needs them. */
		planTurn: () => Promise<{ plan: TurnPlan; model: ModelPort }>;
	},
): Promise<ChatControlReply | null> {
	const { conversationId, turnId, command } = turn;
	const reply = (text: string): ChatControlReply => ({
		text,
		model: NO_MODEL,
	});

	if (command.name === "clear") {
		host.ctx.storage.transactionSync(() => {
			host.store.run(
				"DELETE FROM messages WHERE conversation_id = ?",
				conversationId,
			);
			host.store.delete(`compaction:${conversationId}`);
			host.store.delete(`decision-notes:${conversationId}`);
		});
		host.goals.end(conversationId, turnId, "cleared");
		host.events.append(conversationId, {
			type: "conversation.cleared",
			turnId,
		});
		return reply("");
	}

	if (command.name === "goal") {
		if (command.argument === "clear") {
			// The goal event already carries the confirmation for the transcript.
			if (
				turn.goalClearedAtIntake ||
				host.goals.end(conversationId, turnId, "cleared")
			)
				return { model: NO_MODEL };
			return reply("No goal is set.");
		}
		const goal = host.goals.read(conversationId);
		return reply(
			goal
				? `Goal (${goal.turns} of ${WORKSPACE_GOAL_TURN_LIMIT} turns used): ${goal.criterion}\n\nSend \`/goal clear\` to remove it.`
				: "No goal is set. Send `/goal` followed by what has to be true when the work is done.",
		);
	}

	const { plan, model } = await turn.planTurn();
	if (!turn.stillRunning()) return null;
	// The latest exchange stays word for word; everything before it is summarized.
	const cut = plan.history.findLastIndex((message) => message.role === "user");
	if (cut <= 0) return reply("There is nothing older to summarize yet.");
	host.records.emitLoopEvent(conversationId, turnId, {
		type: "compacting",
		data: { messages: plan.history.length },
	});
	const { summary, usage: billed } = await summarizeHistory(
		model,
		closeOpenToolCalls(plan.history.slice(0, cut)),
		plan.priorSummary,
		turn.signal,
	);
	if (!turn.stillRunning()) return null;
	const text = summary.trim();
	// A credit refusal reaches the stream as a connection error; ask the model why.
	if (!text)
		throw new Error(
			model.admissionRefusal?.() ??
				model.ownProviderFailed?.() ??
				"The model couldn't summarize the earlier messages, so nothing was changed. Try again.",
		);
	host.records.saveProgress(conversationId, turnId, {
		messages: [],
		compaction: {
			summary: text,
			retainedMessages: plan.history.length - cut,
		},
	});
	host.records.emitLoopEvent(conversationId, turnId, {
		type: "compacted",
		data: { summary: text },
	});
	const receipt = billed && reportedUsage(model, billed);
	const usage = receipt && {
		input: receipt.input,
		output: receipt.output,
		cacheRead: receipt.cacheRead,
		cacheWrite: receipt.cacheWrite,
		partial: receipt.totalTokens === 0,
	};
	return {
		text: `Summarized ${cut === 1 ? "1 older message" : `${cut} older messages`}. The latest exchange is kept word for word.`,
		model: plan.modelId ?? model.id,
		...(usage ? { usage } : {}),
	};
}

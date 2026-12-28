import type { Message } from "@earendil-works/pi-ai";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import { memberPreferences } from "./member-agent-defaults";
import type { ModelPort } from "./model";
import type { WorkspaceStorage } from "./runtime";
import {
	workspaceSessionAccess,
	type WorkspaceSession,
} from "./session-access";
import { control } from "./workspace-socket-frames";
import { messageText } from "./workspace-side-chat";
import type { TurnPlan } from "./workspace-plan-types";

/** The next message one person may type after a reply, offered in their empty box. */
export interface NextMessage {
	turnId: string;
	userId: string;
	text: string;
}

export function nextMessageKey(conversationId: string) {
	return `next-message:${conversationId}`;
}

const PROMPT =
	"You predict the next message a person will type in a chat with an AI agent. Reply with that one message only, in their words and language, at most 20 words, with no quotes. If no next message is likely, reply with nothing.";

/** The latest messages the prediction reads, each cut to its end. */
const MESSAGES = 6;
const MESSAGE_CHARS = 2_000;
const SUGGESTION_CHARS = 200;

function suggestedText(answer: string): string | null {
	const line = answer
		.split("\n")
		.map((part) => part.trim())
		.find(Boolean)
		?.replace(/^["'“‘]+|["'”’]+$/g, "")
		.trim();
	return line && line.length <= SUGGESTION_CHARS ? line : null;
}

/** One call with no tools, so predicting can never act. */
export async function predictNextMessage(
	model: ModelPort,
	messages: readonly Message[],
): Promise<string | null> {
	const transcript = messages
		.flatMap((message) => {
			if (message.role !== "user" && message.role !== "assistant") return [];
			const text = messageText(message).trim();
			return text
				? [
						`${message.role === "user" ? "Person" : "Agent"}:\n${text.slice(-MESSAGE_CHARS)}`,
					]
				: [];
		})
		.join("\n\n");
	if (!transcript) return null;
	const answer = await model
		.stream(
			{
				systemPrompt: PROMPT,
				messages: [
					{ role: "user", content: transcript, timestamp: Date.now() },
				],
			},
			{ maxTokens: 200, signal: AbortSignal.timeout(20_000) },
		)
		.result();
	if (answer.stopReason === "error" || answer.stopReason === "aborted")
		return null;
	return suggestedText(
		answer.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join(""),
	);
}

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: Pick<WorkspaceStorage, "exec" | "get" | "put">;
	readonly titleModelFor: (plan: TurnPlan) => Promise<ModelPort | null>;
}

/**
 * After a reply, predict the sender's next message with the organization's
 * background model. Never delays the reply; a failure only means no
 * suggestion. A person who turned suggestions off causes no model call.
 */
export function createNextMessageSuggester(host: Host) {
	return async function suggestNextMessage(
		scope: WorkspaceScope,
		plan: TurnPlan,
		userId: string,
	) {
		const { conversationId, turnId } = plan;
		const latest = () =>
			host.store.exec<{ turn_id: string }>(
				"SELECT turn_id FROM events WHERE conversation_id = ? AND type = 'turn.started' ORDER BY seq DESC LIMIT 1",
				conversationId,
			)[0]?.turn_id === turnId;
		try {
			const preferences = await memberPreferences(host.env, scope, userId);
			if (!preferences || preferences.value.suggestNextMessage === false)
				return;
			const model = await host.titleModelFor(plan);
			if (!model || !latest()) return;
			const messages = host.store
				.exec<{ message: string }>(
					"SELECT message FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?",
					conversationId,
					MESSAGES,
				)
				.reverse()
				.map((row) => JSON.parse(row.message) as Message);
			const text = await predictNextMessage(model, messages);
			if (!text || !latest()) return;
			const next: NextMessage = { turnId, userId, text };
			host.store.put(nextMessageKey(conversationId), next);
			for (const ws of host.ctx.getWebSockets()) {
				const session = ws.deserializeAttachment() as
					| (WorkspaceSession & { conversationId?: string | null })
					| null;
				if (
					session?.actorId !== userId ||
					session.scopes !== null ||
					session.conversationId !== conversationId ||
					(await workspaceSessionAccess(host.env, session)) !== "allowed"
				)
					continue;
				control(ws, {
					type: "next_message.suggested",
					conversationId,
					turnId,
					text,
				});
			}
		} catch (error) {
			workspaceLog.warn("No next message was suggested", {
				event: "workspace.next_message_failed",
				error,
			});
		}
	};
}

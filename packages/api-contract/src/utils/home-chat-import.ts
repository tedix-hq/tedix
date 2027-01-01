import { chatImportSections } from "../integrations/t3-code/chat-import";
import {
	type ChatImportMessage,
	type ChatImportSender,
	type ChatImportTranscript,
	HOME_CHAT_PROVIDER,
} from "../schemas/chat-import";
import type {
	HomeConversation,
	HomeMessage,
} from "../schemas/kernel-conversations";

/** Where something still waiting from an earlier chat is answered. */
const WAITING_LINK = "[Work → Needs you](/work?tab=needs-you&type=approvals)";

type Conversation = Pick<HomeConversation, "id" | "title" | "origin">;

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

/** Set by the product on the messages it writes into a chat itself. */
const SYSTEM_MARKS = [
	"agentRunEnded",
	"agentRunUpdate",
	"machineCommandEnded",
	"providerEvent",
] as const;

/** Who wrote a prompt, when it was not a person. */
function promptSender(
	message: HomeMessage,
	origin: Conversation["origin"],
): ChatImportSender | undefined {
	const author = record(message.metadata?.author).type;
	const turn = record(message.metadata?.metadata);
	if (
		author === "service" ||
		author === "kernel" ||
		turn.source === "goal_loop" ||
		SYSTEM_MARKS.some((mark) => turn[mark] === true) ||
		message.content.startsWith("[System:")
	)
		return "system";
	if (author === "tedi" || author === "external_agent") return "agent";
	return origin === "agent" ? "agent" : undefined;
}

/**
 * Approvals and agent runs are not copied, so the reply that started one says
 * so and where to answer.
 */
function leftBehind(message: HomeMessage): string[] {
	const turn = { ...message.metadata, ...record(message.metadata?.metadata) };
	const notes: string[] = [];
	if (message.delegatedTediId || message.childRunId)
		notes.push("This step was handed to an agent. Its run was not copied.");
	if (
		turn.approvalRequestId ||
		record(record(turn.homeDelegation).decision).mode === "needs_approval"
	)
		notes.push(
			`This step asked for approval. If it is still waiting, answer it in ${WAITING_LINK}.`,
		);
	return notes;
}

/** The files of one message, by their place in it. */
export function homeMessageFiles({ attachments = [] }: HomeMessage) {
	return attachments.map(({ fileName, size }, index) => ({
		id: String(index),
		name: fileName.trim().slice(0, 255) || "file",
		...(size !== undefined ? { size } : {}),
	}));
}

/** What a person saw of one message; a reply still being written is left out. */
function shownMessage(
	message: HomeMessage,
	origin: Conversation["origin"],
): ChatImportMessage[] {
	const { role, status, content, id, runId, createdAt } = message;
	if (role !== "user" && role !== "assistant") return [];
	if (status === "pending" || status === "streaming") return [];
	const files = homeMessageFiles(message);
	const notes = role === "assistant" ? leftBehind(message) : [];
	const text = [content.trim(), ...notes].filter(Boolean).join("\n\n");
	if (!text && !files.length) return [];
	const sender = role === "user" ? promptSender(message, origin) : undefined;
	const at = Date.parse(createdAt);
	return [
		{
			role,
			text,
			...(sender ? { sender } : {}),
			...(Number.isNaN(at) ? {} : { at: new Date(at).toISOString() }),
			...(files.length ? { files } : {}),
			source: { id: id.slice(0, 500), ...(runId ? { runId } : {}) },
		},
	];
}

/**
 * A chat from the older Home as the requests that save it in one workspace
 * chat. `messages` are in the order they were written.
 */
export function homeChatSections(
	conversation: Conversation,
	messages: HomeMessage[],
): ChatImportTranscript[] {
	return chatImportSections({
		provider: HOME_CHAT_PROVIDER,
		title: conversation.title?.trim().slice(0, 80) || "Earlier chat",
		thread: { threadId: conversation.id.slice(0, 500) },
		messages: messages.flatMap((message) =>
			shownMessage(message, conversation.origin),
		),
	});
}

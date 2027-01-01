import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "./conversation-markdown";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import { initialWorkspaceChatState } from "./workspace-chat-state";
import type { ChatTurn } from "./workspace-chat-state-types";
import { applyWorkspaceChatEvents } from "./workspace-chat-turn-events";

type Page = {
	events: WorkspaceChatLedgerEvent[];
	next: number | null;
	viewerId: string;
};
type AuthorName = (id: string, kind: "person" | "tedi") => string;

/** Every message of the turns, with who wrote it. */
function turnMessages(
	turns: readonly ChatTurn[],
	viewerId: string,
	nameOf: AuthorName,
) {
	const sender = (id: string, kind: "person" | "tedi") =>
		kind === "person" && (!id || id === viewerId) ? "You" : nameOf(id, kind);
	return turns.flatMap((turn) => {
		const reply = [turn.reply, turn.question?.text]
			.filter(Boolean)
			.join("\n\n");
		const files = turn.attachments?.map(({ title }) => ({
			fileName: title,
		}));
		return [
			...(turn.text || files?.length
				? [
						{
							id: turn.turnId,
							role: "user" as const,
							author:
								turn.handedFrom || turn.runReport || turn.commandReport
									? "Tedix"
									: sender(turn.authorId, turn.authorKind),
							content: turn.text,
							createdAt: turn.startedAt,
							attachments: files,
						},
					]
				: []),
			...(turn.added ?? []).map((message) => ({
				id: message.messageId,
				role: "user" as const,
				author: sender(message.authorId, message.authorKind),
				content: message.text,
				createdAt: message.at,
			})),
			...(reply
				? [
						{
							id: `${turn.turnId}:reply`,
							role: "assistant" as const,
							author: turn.plainNotice
								? "Tedix"
								: turn.respondingTediId
									? nameOf(turn.respondingTediId, "tedi")
									: turn.importedFrom
										? undefined
										: "Workspace agent",
							content: reply,
							createdAt: turn.finishedAt ?? turn.startedAt,
						},
					]
				: []),
		];
	});
}

/** Every turn of a workspace chat, also the ones no tab has loaded. */
export async function readWorkspaceChatTurns({
	workspaceId,
	conversationId,
}: {
	workspaceId: string;
	conversationId: string;
}) {
	const pages: Page["events"][] = [];
	let viewerId = "";
	let before: number | null = Number.MAX_SAFE_INTEGER;
	while (before !== null) {
		const search = new URLSearchParams({
			messages: conversationId,
			before: String(before),
		});
		const response = await fetch(`/workspace/${workspaceId}/chat?${search}`, {
			credentials: "include",
		});
		if (!response.ok) throw new Error("Could not read the chat.");
		const page = (await response.json()) as Page;
		pages.unshift(page.events);
		({ next: before, viewerId } = page);
	}
	const { turns } = applyWorkspaceChatEvents(
		initialWorkspaceChatState(conversationId),
		pages.flat(),
	);
	return { turns, viewerId };
}

/** Every message of a workspace chat, with who wrote it. */
export async function readWorkspaceChatMessages(
	chat: { workspaceId: string; conversationId: string },
	nameOf: AuthorName,
) {
	const { turns, viewerId } = await readWorkspaceChatTurns(chat);
	return turnMessages(turns, viewerId, nameOf);
}

/** Saves a whole workspace chat. */
export async function downloadWorkspaceChatMarkdown(
	chat: { workspaceId: string; conversationId: string },
	title: string,
	nameOf: AuthorName,
) {
	downloadMarkdownFile(
		conversationMarkdownFilename(title),
		conversationToMarkdown(
			title,
			await readWorkspaceChatMessages(chat, nameOf),
		),
	);
}

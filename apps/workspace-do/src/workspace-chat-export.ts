import { OS_OUTPUT_ZIP_MIB_LIMIT } from "@tedix/api-contract/schemas/os-output-bulk";
import type { WorkspaceSession } from "./session-access";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
} from "./workspace-private-memory";
import type { WorkspaceSocketHost } from "./workspace-socket-host";
import type { WireEvent } from "./wire-events";

type Chat = { id: string; title: string | null };
type Message = { label: string; at: string; text: string };
type Turn = { messages: Message[]; reply?: Message; question?: Message };

function addEvent(turns: Map<string, Turn>, event: WireEvent, viewer: string) {
	if (event.type === "conversation.rewound") {
		for (const id of event.turnIds) turns.delete(id);
		return;
	}
	if (!("turnId" in event) || !event.turnId) return;
	const message = (label: string, text: string) => ({
		label,
		at: event.at,
		text,
	});
	if (event.type === "turn.started") {
		const label =
			event.handedFrom || event.runReport || event.commandReport
				? "Tedix"
				: event.authorKind === "tedi"
					? "Tedi"
					: event.authorId === viewer
						? "You"
						: "Participant";
		turns.set(event.turnId, {
			messages: [message(label, event.displayText ?? event.text)],
		});
		return;
	}
	const turn = turns.get(event.turnId);
	if (!turn) return;
	switch (event.type) {
		case "message.read":
			turn.messages.push(
				message(
					event.authorKind === "tedi"
						? "Tedi"
						: event.authorId === viewer
							? "You"
							: "Participant",
					event.displayText ?? event.text,
				),
			);
			break;
		case "assistant.done":
			turn.reply = message("Assistant", event.text);
			break;
		case "question.asked":
			turn.question = message("Assistant", event.question.text);
			break;
		case "turn.retrying":
			delete turn.reply;
			delete turn.question;
			break;
	}
}

/** The browser's workspace/session and ledger visibility checks also apply here. */
export async function exportWorkspaceChat(
	host: WorkspaceSocketHost,
	session: WorkspaceSession,
	params: URLSearchParams,
): Promise<Response> {
	host.bindScope(session.scope);
	const viewer = privateMemoryViewer(session);
	const readable = (id: string) =>
		canReadPrivateMemoryChat(host.store, id, viewer);
	const id = params.get("id");
	if (id === null) {
		const rows = host.store.exec<Chat>(
			"SELECT id, title FROM conversations WHERE id > ? ORDER BY id LIMIT 50",
			params.get("after") ?? "",
		);
		// Advance over a full page even when some or all of its chats are private.
		return Response.json({
			chats: rows.filter((chat) => readable(chat.id)),
			next: rows.length === 50 ? rows.at(-1)!.id : null,
		});
	}

	const [chat] = host.store.exec<Chat>(
		"SELECT id, title FROM conversations WHERE id = ?",
		id,
	);
	if (!chat || !readable(id)) return new Response(null, { status: 404 });
	const maxBytes = Number(params.get("bytes"));
	if (
		!Number.isInteger(maxBytes) ||
		maxBytes < 0 ||
		maxBytes > OS_OUTPUT_ZIP_MIB_LIMIT * 1024 * 1024
	)
		return new Response(null, { status: 400 });

	const turns = new Map<string, Turn>();
	const through = host.events.latestSeq();
	let after = 0;
	let textLength = 0;
	while (after < through) {
		const page = host.events.replayPage(after, id, 500, 512 * 1024);
		const events = page.events.filter(
			(event) =>
				event.seq <= through &&
				(event.type === "turn.started" ||
					event.type === "message.read" ||
					event.type === "assistant.done" ||
					event.type === "question.asked" ||
					event.type === "turn.retrying" ||
					event.type === "conversation.rewound"),
		);
		for (const event of await host.visibleChatEvents(session, events)) {
			const text =
				event.type === "question.asked"
					? event.question.text
					: "displayText" in event
						? (event.displayText ?? event.text)
						: "text" in event
							? event.text
							: "";
			textLength += text.length;
			if (textLength > maxBytes) return new Response(null, { status: 413 });
			addEvent(turns, event, session.actorId);
		}
		if (!page.more) break;
		after = page.events.at(-1)!.seq;
	}
	if (!readable(id)) return new Response(null, { status: 404 });

	const title = chat.title?.replace(/\s+/g, " ").trim() || "Chat";
	const lines = [`# ${title}\n`];
	for (const { messages, reply, question } of turns.values()) {
		for (const { label, at, text } of [
			...messages,
			...(reply ? [reply] : []),
			...(question ? [question] : []),
		]) {
			if (text.trim()) lines.push(`## ${label} · ${at}\n\n${text.trim()}\n`);
		}
	}
	const bytes = new TextEncoder().encode(`${lines.join("\n")}\n`);
	return bytes.byteLength <= maxBytes
		? new Response(bytes, {
				headers: { "Content-Type": "text/markdown; charset=utf-8" },
			})
		: new Response(null, { status: 413 });
}

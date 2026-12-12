import { expect, it } from "vite-plus/test";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import { applyWorkspaceChatEvents } from "./workspace-chat-turn-events";
import { initialWorkspaceChatState } from "./workspace-chat-state";

const at = (seconds: number) =>
	new Date(Date.UTC(2026, 10, 7, 12, 0, seconds)).toISOString();

const message = (
	type: "message.queued" | "message.returned",
	seq: number,
): WorkspaceChatLedgerEvent => ({
	seq,
	at: at(seq),
	conversationId: "c1",
	type,
	turnId: "t1",
	messageId: "m2",
	text: "text of m2",
	authorId: "person:aaron",
	authorKind: "person",
});

it("hands a message queued during a turn back to the person on Stop", () => {
	const stopped = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
		{
			seq: 1,
			at: at(0),
			conversationId: "c1",
			type: "turn.started",
			turnId: "t1",
			text: "How many challenges are open?",
			authorId: "person:aaron",
			authorKind: "person",
		},
		message("message.queued", 10),
		message("message.returned", 11),
	]);
	expect(stopped.queued).toEqual([]);
	expect(stopped.returned.map((item) => item.messageId)).toEqual(["m2"]);
});

import { expect, it } from "vite-plus/test";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import { applyWorkspaceChatEvents } from "./workspace-chat-turn-events";
import { initialWorkspaceChatState } from "./workspace-chat-state";
import { replyParts } from "./workspace-chat-reply-parts";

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

it("keeps the chat's tedi after a background task, live and after reload", () => {
	const started = (
		seq: number,
		extra: Partial<WorkspaceChatLedgerEvent>,
	): WorkspaceChatLedgerEvent =>
		({
			seq,
			at: at(seq),
			conversationId: "c1",
			type: "turn.started",
			turnId: `t${seq}`,
			text: "Research this",
			authorId: "person:aaron",
			authorKind: "person",
			...extra,
		}) as WorkspaceChatLedgerEvent;
	const task = started(2, { backgroundTask: true });
	const live = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
		started(1, { respondingTediId: "tedi-cto" }),
		task,
	]);
	expect(live.conversations[0]?.tediId).toBe("tedi-cto");
	const listed = initialWorkspaceChatState("c1");
	const reloaded = applyWorkspaceChatEvents(
		{
			...listed,
			conversations: [
				{
					id: "c1",
					title: "Research",
					updatedAt: task.at,
					lastTurnAt: task.at,
					tediId: "tedi-cto",
				},
			],
		},
		[task],
	);
	expect(reloaded.conversations[0]?.tediId).toBe("tedi-cto");
});

it("keeps an app change's card under the last reply that worked on it", () => {
	const turn = (seq: number, turnId: string): WorkspaceChatLedgerEvent => ({
		seq,
		at: at(seq),
		conversationId: "c1",
		type: "turn.started",
		turnId,
		text: "Change the dashboard",
		authorId: "person:aaron",
		authorKind: "person",
	});
	const draft = (
		seq: number,
		turnId: string,
		sequence: number,
	): WorkspaceChatLedgerEvent => ({
		seq,
		at: at(seq),
		conversationId: "c1",
		type: "app_draft.staged",
		turnId,
		draft: {
			appId: "app",
			name: "Sales",
			proposalId: "change",
			sequence,
			baseRevisionId: "base",
			files: ["client.js"],
		},
	});
	const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
		turn(1, "t1"),
		draft(2, "t1", 0),
		turn(3, "t2"),
		draft(4, "t2", 1),
		draft(5, "t1", 0),
	]);
	expect(
		state.turns.map((item) => item.appDrafts?.map((shown) => shown.sequence)),
	).toEqual([[], [1]]);
});

it("keeps a renamed chat in place, and moves it up on a new message", () => {
	const chat = (id: string, seconds: number) => ({
		id,
		title: id,
		updatedAt: at(seconds),
		lastTurnAt: null,
	});
	const rename = (seq: number, id: string): WorkspaceChatLedgerEvent => ({
		seq,
		at: at(seq),
		conversationId: id,
		type: "conversation.updated",
		title: "Renamed",
		updatedAt: at(1),
		lastTurnAt: null,
	});
	const renamed = applyWorkspaceChatEvents(
		{
			...initialWorkspaceChatState(null),
			conversations: [chat("new", 5), chat("old", 1)],
			conversationsLoaded: true,
		},
		[rename(10, "old"), rename(11, "beyond-the-page")],
	);
	expect(
		renamed.conversations.map((row) => [
			row.id,
			row.updatedAt,
			row.olderThanPage === true,
		]),
	).toEqual([
		["new", at(5), false],
		["old", at(1), false],
		["beyond-the-page", at(1), true],
	]);
	const written = applyWorkspaceChatEvents(renamed, [
		{
			seq: 12,
			at: at(12),
			conversationId: "old",
			type: "turn.started",
			turnId: "t12",
			text: "Again",
			authorId: "person:aaron",
			authorKind: "person",
		},
	]);
	expect(written.conversations[0]?.id).toBe("old");
	const replayed = applyWorkspaceChatEvents(written, [
		{
			seq: 2,
			at: at(1),
			conversationId: "beyond-the-page",
			type: "turn.started",
			turnId: "t2",
			text: "First",
			authorId: "person:aaron",
			authorKind: "person",
		},
	]);
	expect(
		replayed.conversations.find((row) => row.id === "beyond-the-page"),
	).toMatchObject({ title: "Renamed", olderThanPage: true });
});

it("keeps the text written before a tool call, live, finished and restarted", () => {
	const event = (seq: number, body: object) =>
		({
			seq,
			at: at(seq),
			conversationId: "c1",
			turnId: "t1",
			messageId: "t1",
			...body,
		}) as WorkspaceChatLedgerEvent;
	const delta = (seq: number, text: string) =>
		event(seq, { type: "assistant.delta", text });
	const events = [
		event(1, {
			type: "turn.started",
			text: "Check it",
			authorId: "person:aaron",
			authorKind: "person",
		}),
		delta(2, "Here is the answer."),
		event(3, {
			type: "step.started",
			stepId: "s1",
			label: "Running a script",
			kind: "code",
		}),
		delta(4, "Cut o"),
		event(5, { type: "reply.restarted", afterSeq: 3 }),
		delta(6, "Confirmed."),
		event(7, { type: "assistant.done", text: "Confirmed." }),
	];
	const parts = (list: WorkspaceChatLedgerEvent[]) => {
		const [turn] = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			list,
		).turns;
		const found = replyParts(turn!);
		return [found?.sections.map(({ text }) => text), found?.final];
	};
	const expected = [["Here is the answer."], "Confirmed."];
	expect(parts(events.slice(0, 6))).toEqual(expected);
	expect(parts(events)).toEqual(expected);
	// An earlier history page arrives after the newer one.
	expect(
		parts([events[0]!, ...events.slice(4), ...events.slice(1, 4)]),
	).toEqual(expected);
});

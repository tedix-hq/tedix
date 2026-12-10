import { describe, expect, it } from "vite-plus/test";
import type { WorkspaceChatLedgerEvent } from "./workspace-chat-protocol";
import {
	activeTurn,
	addUsage,
	applyWorkspaceChatEvent,
	applyWorkspaceChatEvents,
	conversationUsage,
	elapsedLabel,
	initialWorkspaceChatState,
	markPendingSend,
	messageAccepted,
	pendingApproval,
	setConversations,
	setWorkspaceUsage,
	turnDetails,
	waitingForDecision,
} from "./workspace-chat-state";

const at = (seconds: number) =>
	new Date(Date.UTC(2026, 10, 7, 12, 0, seconds)).toISOString();

const turn: WorkspaceChatLedgerEvent[] = [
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
	{
		seq: 2,
		at: at(1),
		conversationId: "c1",
		type: "step.started",
		turnId: "t1",
		stepId: "s1",
		label: "Reading Challenges sheet",
		kind: "read",
	},
	{
		seq: 3,
		at: at(2),
		conversationId: "c1",
		type: "step.finished",
		turnId: "t1",
		stepId: "s1",
		status: "ok",
		summary: "12 rows",
		durationMs: 900,
	},
	{
		seq: 4,
		at: at(3),
		conversationId: "c1",
		type: "assistant.delta",
		turnId: "t1",
		messageId: "m1",
		text: "Twelve ",
	},
	{
		seq: 5,
		at: at(3),
		conversationId: "c1",
		type: "assistant.delta",
		turnId: "t1",
		messageId: "m1",
		text: "are open.",
	},
	{
		seq: 6,
		at: at(4),
		conversationId: "c1",
		type: "assistant.done",
		turnId: "t1",
		messageId: "m1",
		text: "Twelve are open.",
		usage: { inputTokens: 1000, outputTokens: 20 },
		model: "mock",
	},
	{
		seq: 7,
		at: at(4),
		conversationId: "c1",
		type: "turn.finished",
		turnId: "t1",
		status: "done",
		durationMs: 4000,
	},
];

describe("applyWorkspaceChatEvent", () => {
	it("keeps a registered schedule once when its receipt is replayed", () => {
		const event: WorkspaceChatLedgerEvent = {
			seq: 8,
			at: at(4),
			conversationId: "c1",
			turnId: "t1",
			type: "schedule.registered",
			gadgetId: "app",
			triggerId: "morning",
			name: "Planner",
		};
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			...turn,
			event,
			{ ...event, seq: 9 },
		]);
		expect(state.turns[0]?.schedules).toEqual([
			{ gadgetId: "app", triggerId: "morning", name: "Planner" },
		]);
	});
	it("folds a turn's events into one row with steps, prose and usage", () => {
		const state = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn,
		);
		expect(state.turns).toHaveLength(1);
		const [row] = state.turns;
		expect(row?.text).toBe("How many challenges are open?");
		expect(
			row?.steps.map((step) => [step.label, step.status, step.summary]),
		).toEqual([["Reading Challenges sheet", "ok", "12 rows"]]);
		expect(row?.reply).toBe("Twelve are open.");
		expect(row?.replyDone).toBe(true);
		expect(row?.status).toBe("done");
		expect(row?.usage).toEqual({ inputTokens: 1000, outputTokens: 20 });
		expect(state.cursor).toBe(7);
		expect(state.lastEventAt).toBe(Date.parse(at(4)));
		expect(activeTurn(state)).toBeNull();
	});

	it("keeps one Connect request per source a turn asked for, in order", () => {
		const ask = (
			seq: number,
			resourceId: string,
			reason?: string,
		): Extract<WorkspaceChatLedgerEvent, { type: "connection.requested" }> => ({
			seq,
			at: at(3),
			conversationId: "c1",
			type: "connection.requested",
			turnId: "t1",
			requestId: `t1:${resourceId}`,
			resourceId,
			resourceName: `Source ${resourceId}`,
			providerId: "drive",
			service: "Example Drive",
			connectionScope: resourceId === "shared" ? "organization" : "personal",
			...(reason ? { reason } : {}),
		});
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			...turn,
			ask(8, "own", "To read the planning folder."),
			ask(9, "shared"),
			{ ...ask(10, "own"), reconnect: true, connectionInstanceId: "account-1" },
			ask(11, "own"),
		]);
		expect(state.turns[0]?.connectionRequests).toEqual([
			{
				requestId: "t1:own",
				resourceId: "own",
				resourceName: "Source own",
				providerId: "drive",
				service: "Example Drive",
				connectionScope: "personal",
				reason: "To read the planning folder.",
				reconnect: true,
				connectionInstanceId: "account-1",
			},
			{
				requestId: "t1:shared",
				resourceId: "shared",
				resourceName: "Source shared",
				providerId: "drive",
				service: "Example Drive",
				connectionScope: "organization",
			},
		]);
		expect(state.cursor).toBe(11);
	});

	it("keeps the views a turn showed, once each, in order", () => {
		const view = (seq: number, viewId: string): WorkspaceChatLedgerEvent => ({
			seq,
			at: at(3),
			conversationId: "c1",
			type: "view.shown",
			turnId: "t1",
			viewId,
			appSlug: "tedix-unified",
			resourceUri: `ui://widgets/mcp-app/tedix-unified/r/${viewId}.html`,
			title: `View ${viewId}`,
			toolResult: { rows: [], layoutSpec: { root: "r", elements: {} } },
		});
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			...turn,
			view(8, "a"),
			view(9, "b"),
			{ ...view(10, "a") },
		]);
		expect(state.turns[0]?.views?.map((item) => item.viewId)).toEqual([
			"a",
			"b",
		]);
	});

	it("ignores a seq it already folded, so a replay after a drop changes nothing", () => {
		const once = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn,
		);
		const twice = applyWorkspaceChatEvents(once, turn.slice(2));
		expect(twice.turns[0]?.reply).toBe("Twelve are open.");
		expect(twice.turns[0]?.steps).toHaveLength(1);
	});

	it("keeps streaming prose growing and marks the turn active until it finishes", () => {
		const state = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn.slice(0, 5),
		);
		expect(state.turns[0]?.reply).toBe("Twelve are open.");
		expect(state.turns[0]?.replyDone).toBe(false);
		expect(activeTurn(state)?.turnId).toBe("t1");
	});

	it("clears the pending send when its own turn starts", () => {
		const pending = markPendingSend(initialWorkspaceChatState("c1"), {
			clientTurnId: "t1",
			text: "How many challenges are open?",
			sentAt: 1,
		});
		expect(pending.pendingSend).not.toBeNull();
		const own = turn[0]!;
		if (own.type !== "turn.started") throw new Error("Expected a turn start");
		const other = applyWorkspaceChatEvent(pending, {
			...own,
			seq: 0,
			turnId: "other",
		});
		expect(other.pendingSend).not.toBeNull();
		const echoed = applyWorkspaceChatEvent(other, own);
		expect(echoed.pendingSend).toBeNull();
	});

	it("tracks an approval from request to decision", () => {
		const base = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn.slice(0, 2),
		);
		const asked = applyWorkspaceChatEvent(base, {
			seq: 10,
			at: at(5),
			conversationId: "c1",
			type: "approval.requested",
			turnId: "t1",
			stepId: "s2",
			approvalId: "a1",
			title: "Write to the sheet",
			reason: "Policy requires a person.",
			target: { id: "sheet-1", title: "Challenges" },
		});
		expect(pendingApproval(activeTurn(asked))?.approvalId).toBe("a1");
		expect(pendingApproval(activeTurn(asked))?.target).toEqual({
			id: "sheet-1",
			title: "Challenges",
		});
		const decided = applyWorkspaceChatEvent(asked, {
			seq: 11,
			at: at(6),
			conversationId: "c1",
			type: "approval.decided",
			approvalId: "a1",
			decision: "approve",
			by: "person:aaron",
		});
		expect(pendingApproval(activeTurn(decided))).toBeNull();
		expect(decided.turns).toHaveLength(1);
		expect(decided.turns[0]?.approvals[0]?.decision).toBe("approve");
	});

	it("keeps a staged change's row current as edits fold in and flags why it ended", () => {
		const base = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn.slice(0, 2),
		);
		const staged = applyWorkspaceChatEvents(base, [
			{
				seq: 10,
				at: at(5),
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: "s2",
				approvalId: "a1",
				title: "File Work Item “Board”",
				reason: "staged_for_review",
				staged: { kind: "work", expiresAt: at(50) },
			},
			{
				seq: 11,
				at: at(6),
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: "s3",
				approvalId: "a2",
				title: "Comment on “Board”: first",
				reason: "staged_for_review",
				staged: { kind: "work", expiresAt: at(50), dependsOn: "a1" },
			},
			{
				seq: 12,
				at: at(7),
				conversationId: "c1",
				type: "approval.restaged",
				approvalId: "a1",
				title: "File Work Item “Live board”",
				staged: { kind: "work", expiresAt: at(60) },
			},
			{
				seq: 13,
				at: at(8),
				conversationId: "c1",
				type: "approval.decided",
				approvalId: "a2",
				decision: "deny",
				by: "person:aaron",
				dependsOnRejected: true,
			},
		]);
		const [create, comment] = staged.turns[0]!.approvals;
		expect(create).toMatchObject({
			title: "File Work Item “Live board”",
			staged: { expiresAt: at(60) },
			decision: null,
		});
		expect(comment).toMatchObject({
			decision: "deny",
			dependsOnRejected: true,
			staged: { dependsOn: "a1" },
		});
	});

	it.each(["approve", "deny"] as const)(
		"replays a %s decision before an older approval page without a phantom turn",
		(decision) => {
			const decided: WorkspaceChatLedgerEvent = {
				seq: 11,
				at: at(6),
				conversationId: "c1",
				type: "approval.decided",
				approvalId: "a1",
				decision,
				by: "person:aaron",
			};
			const requested: WorkspaceChatLedgerEvent = {
				seq: 3,
				at: at(2),
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: "s2",
				approvalId: "a1",
				title: "Create a document",
				reason: "Review required",
			};
			const events = [turn[0]!, requested, turn[6]!, decided];
			const live = applyWorkspaceChatEvents(
				initialWorkspaceChatState("c1"),
				events,
			);
			const paged = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
				decided,
				...events.slice(0, 3),
			]);
			for (const state of [live, paged]) {
				expect(state.turns).toHaveLength(1);
				expect(state.turns[0]?.approvals[0]?.decision).toBe(decision);
				expect(activeTurn(state)).toBeNull();
			}
		},
	);

	it.each(["applied", "failed"] as const)(
		"retains a %s execution before an older approval request without a phantom turn",
		(status) => {
			const requested: WorkspaceChatLedgerEvent = {
				type: "approval.requested",
				seq: 2,
				at: at(1),
				conversationId: "c1",
				turnId: "t1",
				stepId: "write",
				approvalId: "a1",
				title: "Create document",
				reason: "Review required",
			};
			const decided: WorkspaceChatLedgerEvent = {
				type: "approval.decided",
				seq: 3,
				at: at(2),
				conversationId: "c1",
				approvalId: "a1",
				decision: "approve",
				by: "person",
			};
			const executed: WorkspaceChatLedgerEvent = {
				type: "approval.executed",
				seq: 4,
				at: at(3),
				conversationId: "c1",
				approvalId: "a1",
				status,
				...(status === "failed" ? { error: "Revision conflict" } : {}),
			};
			const approved = applyWorkspaceChatEvents(
				initialWorkspaceChatState("c1"),
				[turn[0]!, requested, decided],
			);
			expect(approved.turns[0]?.approvals[0]?.execution).toBeUndefined();
			const live = applyWorkspaceChatEvent(approved, executed);
			const paged = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
				executed,
				decided,
				turn[0]!,
				requested,
			]);
			for (const state of [live, paged]) {
				expect(state.turns).toHaveLength(1);
				expect(state.turns[0]?.approvals[0]).toMatchObject({
					decision: "approve",
					execution: { status },
				});
				expect(state.turns[0]?.approvals[0]?.execution?.error).toBe(
					status === "failed" ? "Revision conflict" : undefined,
				);
			}
		},
	);

	it("shows the continuation label while preserving its model context on the wire", () => {
		const state = applyWorkspaceChatEvent(initialWorkspaceChatState("c1"), {
			...(turn[0] as Extract<
				WorkspaceChatLedgerEvent,
				{ type: "turn.started" }
			>),
			text: 'Approved by person:aaron; outputs.create applied: {"id":"private-id"}',
			displayText: "Approved the requested action.",
		});
		expect(state.turns[0]?.text).toBe("Approved the requested action.");
	});

	it("drops events of another conversation but still advances the cursor", () => {
		const state = applyWorkspaceChatEvent(initialWorkspaceChatState("c1"), {
			...turn[0]!,
			conversationId: "c2",
			seq: 99,
		});
		expect(state.turns).toHaveLength(0);
		expect(state.cursor).toBe(99);
	});

	it("keeps an unassigned draft empty while workspace replay advances", () => {
		const state = applyWorkspaceChatEvents(
			initialWorkspaceChatState(null),
			turn,
		);
		expect(state.turns).toEqual([]);
		expect(state.cursor).toBe(7);
		expect(state.seen.size).toBe(0);
	});

	it("updates summaries from new turns without replaying older metadata over them", () => {
		const first = turn[0]!;
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			first,
			{
				...first,
				seq: 20,
				at: at(20),
				turnId: "t2",
				text: "A follow-up",
			} as WorkspaceChatLedgerEvent,
			{ ...first, seq: 0, at: at(0) },
		]);
		expect(state.conversations).toEqual([
			{
				id: "c1",
				title: "How many challenges are open?",
				updatedAt: at(20),
				lastTurnAt: at(20),
				running: true,
				tediId: null,
			},
		]);
	});

	it("keeps the conversation's recipient when another tedi handles a handoff", () => {
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState(null), [
			{ ...turn[0]!, respondingTediId: "tedi-1" } as WorkspaceChatLedgerEvent,
			{
				...turn[0]!,
				seq: 20,
				at: at(20),
				turnId: "t2",
				respondingTediId: "tedi-2",
				handedFrom: { tediId: "tedi-1" },
			} as WorkspaceChatLedgerEvent,
		]);
		expect(state.conversations[0]?.tediId).toBe("tedi-1");
	});

	it("marks a conversation working until its turn finishes, even when history arrives later", () => {
		const elsewhere = applyWorkspaceChatEvents(
			initialWorkspaceChatState(null),
			[turn[0]!],
		);
		expect(elsewhere.conversations[0]?.running).toBe(true);
		const finished = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			turn,
		);
		expect(finished.conversations[0]?.running).toBe(false);
		const older = applyWorkspaceChatEvents(finished, [
			{
				...turn[0]!,
				seq: 0,
				at: at(0),
				turnId: "t0",
			} as WorkspaceChatLedgerEvent,
		]);
		expect(older.conversations[0]?.running).toBe(false);
	});

	it("upserts conversation titles without replacing them with older history", () => {
		const event: WorkspaceChatLedgerEvent = {
			type: "conversation.updated",
			seq: 10,
			at: at(5),
			conversationId: "new",
			title: "New conversation",
		};
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			event,
			{ ...event, seq: 1, at: at(0), title: "Old title" },
		]);
		expect(
			state.conversations.map((conversation) => conversation.title),
		).toEqual(["New conversation"]);
		expect(state.seen.size).toBe(0);
	});

	it("assembles earlier delta pages in sequence order after a terminal event", () => {
		const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
			turn[6]!,
			turn[4]!,
			turn[0]!,
			turn[3]!,
		]);
		expect(state.turns[0]?.text).toBe("How many challenges are open?");
		expect(state.turns[0]?.reply).toBe("Twelve are open.");
		expect(state.turns[0]?.status).toBe("done");
	});
});

describe("labels", () => {
	it("formats elapsed time and shows available turn details", () => {
		expect(elapsedLabel(125_000)).toBe("2m 05s");
		expect(turnDetails({})).toEqual([]);
		expect(turnDetails({ durationMs: 4_200 }, "mock")).toEqual([
			"Took 4s",
			"mock",
		]);
	});
});

it("model and cumulative usage converge when progress arrives after completion", () => {
	const events: WorkspaceChatLedgerEvent[] = [
		{
			type: "turn.model",
			seq: 1,
			at: at(0),
			conversationId: "c1",
			turnId: "t1",
			model: "configured-deployment",
		},
		{
			type: "turn.usage",
			seq: 2,
			at: at(0),
			conversationId: "c1",
			turnId: "t1",
			usage: { inputTokens: 10, outputTokens: 2 },
		},
		{
			type: "assistant.done",
			seq: 3,
			at: at(0),
			conversationId: "c1",
			turnId: "t1",
			messageId: "m1",
			text: "Done",
			model: "provider-snapshot",
			usage: { inputTokens: 20, outputTokens: 4, partial: true },
		},
	];
	for (const order of [events, [...events].reverse()]) {
		const state = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			order,
		);
		expect(state.turns[0]?.model).toBe("provider-snapshot");
		expect(state.turns[0]?.usage).toEqual({
			inputTokens: 20,
			outputTokens: 4,
			partial: true,
		});
	}
});

it("keeps final receipts authoritative when facet progress gets a later ledger sequence", () => {
	const base = { at: at(0), conversationId: "c1", turnId: "t1" };
	const done: WorkspaceChatLedgerEvent = {
		...base,
		type: "assistant.done",
		seq: 3,
		messageId: "m1",
		text: "Done",
		model: "provider-snapshot",
		usage: { inputTokens: 100, outputTokens: 10, partial: false },
	};
	const late: WorkspaceChatLedgerEvent[] = [
		{
			...base,
			type: "turn.usage",
			seq: 4,
			usage: { inputTokens: 50, outputTokens: 5 },
		},
		{ ...base, type: "turn.model", seq: 5, model: "configured-deployment" },
	];
	for (const events of [[done, ...late], [...late].reverse().concat(done)]) {
		const state = applyWorkspaceChatEvents(
			initialWorkspaceChatState("c1"),
			events,
		);
		expect(state.turns[0]?.usage).toEqual({
			inputTokens: 100,
			outputTokens: 10,
			partial: false,
		});
		expect(state.turns[0]?.model).toBe("provider-snapshot");
	}
});

describe("usage totals", () => {
	const reply = (
		seq: number,
		conversationId: string,
		usage: Extract<
			WorkspaceChatLedgerEvent,
			{ type: "assistant.done" }
		>["usage"],
	): WorkspaceChatLedgerEvent => ({
		seq,
		at: at(seq),
		conversationId,
		type: "assistant.done",
		turnId: `t${seq}`,
		messageId: `m${seq}`,
		text: "Done.",
		usage,
	});

	it("adds only replies after the hello, once each, to the conversation and the workspace", () => {
		let state = setWorkspaceUsage(
			setConversations(initialWorkspaceChatState("c1"), [
				{
					id: "c1",
					title: "Open challenges",
					updatedAt: at(0),
					lastTurnAt: at(0),
					usage: { inputTokens: 10_000, outputTokens: 2_000, costUsd: 0.02 },
				},
			]),
			{ inputTokens: 30_000, outputTokens: 5_000, costUsd: 0.06 },
			10,
		);
		// Replayed history up to the hello cursor is already in the totals.
		state = applyWorkspaceChatEvent(
			state,
			reply(9, "c1", { inputTokens: 999, outputTokens: 1, costUsd: 1 }),
		);
		expect(conversationUsage(state)?.inputTokens).toBe(10_000);

		const live = reply(11, "c1", {
			inputTokens: 10_000,
			outputTokens: 2_399,
			costUsd: 0.027,
		});
		state = applyWorkspaceChatEvent(state, live);
		state = applyWorkspaceChatEvents(state, [live]);
		expect(conversationUsage(state)).toEqual({
			inputTokens: 20_000,
			outputTokens: 4_399,
			costUsd: 0.047,
		});
		expect(state.usage?.costUsd).toBeCloseTo(0.087);

		// A reply in another conversation counts toward the workspace only.
		state = applyWorkspaceChatEvent(
			state,
			reply(12, "c2", { inputTokens: 100, outputTokens: 0, costUsd: 0.001 }),
		);
		expect(conversationUsage(state)?.inputTokens).toBe(20_000);
		expect(state.usage?.inputTokens).toBe(40_100);
	});

	it("waits for the hello before counting anything", () => {
		const state = applyWorkspaceChatEvent(
			initialWorkspaceChatState("c1"),
			reply(3, "c1", { inputTokens: 5, outputTokens: 5, costUsd: 0.01 }),
		);
		expect(state.usage).toBeNull();
	});

	it("counts a change as waiting only when it waits for a person", () => {
		let state = setWorkspaceUsage(
			setConversations(initialWorkspaceChatState("c1"), [
				{ id: "c1", title: null, updatedAt: at(0), lastTurnAt: null },
			]),
			undefined,
			0,
		);
		const waiting = () => state.conversations[0]?.pendingApprovals ?? 0;
		const requested = (seq: number, approvalId: string, automatic?: true) =>
			({
				seq,
				at: at(seq),
				conversationId: "c1",
				type: "approval.requested",
				turnId: "t1",
				stepId: `s-${approvalId}`,
				approvalId,
				title: "Creating a new output",
				reason: "r",
				...(automatic ? { automatic } : {}),
			}) as const;
		state = applyWorkspaceChatEvents(state, [
			{
				seq: 1,
				at: at(1),
				conversationId: "c1",
				type: "turn.started",
				turnId: "t1",
				text: "Write it",
				authorId: "p",
				authorKind: "person",
			},
			requested(2, "held"),
			requested(3, "at-once", true),
		]);
		// The change that applies at once is not waiting, even undecided.
		expect(waiting()).toBe(1);
		expect(waitingForDecision(state).map((item) => item.approvalId)).toEqual([
			"held",
		]);
		expect(pendingApproval(state.turns[0] ?? null)?.approvalId).toBe("held");
		state = applyWorkspaceChatEvent(state, {
			seq: 4,
			at: at(4),
			conversationId: "c1",
			type: "approval.decided",
			approvalId: "at-once",
			decision: "approve",
			by: "agent",
			automatic: true,
		});
		expect(waiting()).toBe(1);
		expect(state.turns[0]?.approvals[1]).toMatchObject({
			decision: "approve",
			automatic: true,
			decidedBy: "agent",
		});
	});

	it("keeps a conversation's usage when its title changes or a turn starts", () => {
		const usage = { inputTokens: 5, outputTokens: 5 };
		let state = setConversations(initialWorkspaceChatState("c1"), [
			{ id: "c1", title: null, updatedAt: at(0), lastTurnAt: null, usage },
		]);
		state = applyWorkspaceChatEvents(state, [
			{
				seq: 1,
				at: at(1),
				conversationId: "c1",
				type: "conversation.updated",
				title: "Named",
			},
			{
				seq: 2,
				at: at(2),
				conversationId: "c1",
				type: "turn.started",
				turnId: "t2",
				text: "Again",
				authorId: "p",
				authorKind: "person",
			},
		]);
		expect(conversationUsage(state)).toEqual(usage);
	});

	it("ignores old zero receipts and hides when nothing was used", () => {
		expect(addUsage(null, { inputTokens: 0, outputTokens: 0 })).toBeNull();
		expect(conversationUsage(initialWorkspaceChatState(null))).toBeNull();
	});
});

describe("messages sent while a turn works", () => {
	const started = turn[0]!;
	const message = (
		type: "message.queued" | "message.read" | "message.returned",
		seq: number,
		messageId: string,
	): WorkspaceChatLedgerEvent => ({
		seq,
		at: at(seq),
		conversationId: "c1",
		type,
		turnId: "t1",
		messageId,
		text: `text of ${messageId}`,
		authorId: "person:aaron",
		authorKind: "person",
	});
	const fold = (events: WorkspaceChatLedgerEvent[]) =>
		applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), events);

	it("waits unread, then joins the turn that read it", () => {
		let state = markPendingSend(fold([started]), {
			clientTurnId: "m1",
			text: "text of m1",
			sentAt: 0,
		});
		state = applyWorkspaceChatEvent(state, message("message.queued", 10, "m1"));
		expect(state.pendingSend).toBeNull();
		expect(state.queued.map((item) => item.messageId)).toEqual(["m1"]);
		expect(state.turns).toHaveLength(1);
		expect(messageAccepted(state, "m1")).toBe(true);
		expect(messageAccepted(state, "m2")).toBe(false);

		state = applyWorkspaceChatEvent(state, message("message.read", 11, "m1"));
		expect(state.queued).toEqual([]);
		expect(state.turns[0]!.added).toEqual([
			expect.objectContaining({ messageId: "m1", text: "text of m1" }),
		]);
		expect(activeTurn(state)?.turnId).toBe("t1");
		expect(messageAccepted(state, "m1")).toBe(true);
	});

	it("starts the next turn when no turn read it, and is handed back on Stop", () => {
		const leftover = fold([
			started,
			message("message.queued", 10, "m1"),
			{
				seq: 20,
				at: at(20),
				conversationId: "c1",
				type: "turn.started",
				turnId: "m1",
				text: "text of m1",
				authorId: "person:aaron",
				authorKind: "person",
			},
		]);
		expect(leftover.queued).toEqual([]);
		expect(leftover.turns.map((item) => item.turnId)).toEqual(["t1", "m1"]);

		const stopped = fold([
			started,
			message("message.queued", 10, "m2"),
			message("message.returned", 11, "m2"),
		]);
		expect(stopped.queued).toEqual([]);
		expect(stopped.returned.map((item) => item.messageId)).toEqual(["m2"]);
		expect(stopped.turns).toHaveLength(1);
	});

	it("an older history page does not bring a settled message back", () => {
		const state = fold([
			started,
			message("message.read", 11, "m1"),
			message("message.returned", 13, "m2"),
			message("message.queued", 10, "m1"),
			message("message.queued", 12, "m2"),
		]);
		expect(state.queued).toEqual([]);
		expect(state.turns[0]!.added).toHaveLength(1);
	});
});

it("updates one app draft card in its original turn across edits, replay and later turns", () => {
	const started = turn[0] as Extract<
		WorkspaceChatLedgerEvent,
		{ type: "turn.started" }
	>;
	const draft = {
		appId: "app",
		name: "Cards",
		proposalId: "draft",
		sequence: 0,
		baseRevisionId: "base",
		files: ["client.js"],
	};
	const state = applyWorkspaceChatEvents(initialWorkspaceChatState("c1"), [
		turn[0]!,
		{
			type: "app_draft.staged",
			conversationId: "c1",
			turnId: "t1",
			seq: 2,
			at: at(1),
			draft,
		},
		{ ...started, turnId: "t2", seq: 3 },
		{
			type: "app_draft.staged",
			conversationId: "c1",
			turnId: "t2",
			seq: 4,
			at: at(2),
			draft: { ...draft, sequence: 1, files: ["client.js", "README.md"] },
		},
		{
			type: "app_draft.staged",
			conversationId: "c1",
			turnId: "t2",
			seq: 5,
			at: at(3),
			draft: { ...draft, sequence: 1, files: ["client.js", "README.md"] },
		},
	]);
	expect(state.turns.flatMap((entry) => entry.appDrafts ?? [])).toEqual([
		{ ...draft, sequence: 1, files: ["client.js", "README.md"] },
	]);
	expect(state.turns[0]!.appDrafts).toHaveLength(1);
	expect(state.turns[1]!.appDrafts).toBeUndefined();
});

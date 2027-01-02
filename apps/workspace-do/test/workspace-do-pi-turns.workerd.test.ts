import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import type { WorkspaceDO } from "../src/do";
import {
	restartWorkspacePiFacet,
	workspacePiFacet,
} from "../src/workspace-pi-alarm";
import {
	piCheckpointKey,
	UnreadablePiCheckpointError,
} from "../src/workspace-pi-checkpoint";
import { countSavedTurns } from "../src/workspace-saved-turns";
import {
	scope,
	testEnv,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	expectMatch,
	expectFinished,
	fixtureSql,
	runSettledTurn,
	firstOfType,
	ofType,
	workspaceChat,
	openWorkspaceSocket,
	socketFramesUntil,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	seedCore,
	coreSql,
} from "./storage-fence-setup";
import {
	expectParked,
	finishAlarm,
	parkedPiTurn,
	tediRow,
} from "./workspace-do-suite";

beforeEach(seedCore);

test("parallel binding calls and repeated scripts have distinct reproducible call keys", async () => {
	const own = { ...scope, workspaceId: "pilot-scripts" };
	await seedWorkspaceRows([own]);
	const ws = workspace(own);
	const code =
		"export default async env => Promise.all([env.outputs.list(), env.outputs.list()])";
	const turn = await runSettledTurn(ws, own, "Check twice.", [
		{ code },
		{ code },
		{ text: "Done." },
	]);
	const events = await conversationEvents(ws, own, turn.conversationId);
	const keys = ofType(events, "step.started")
		.filter((event) => event.tool === "outputs.list")
		.map((event) => event.stepId);
	const calls = keys.map((key) => JSON.parse(key) as [string, string, number]);
	expect(calls).toHaveLength(4);
	const operations = [...new Set(calls.map(([, operation]) => operation))];
	expect(operations).toHaveLength(2);
	for (const operation of operations)
		expect(
			calls
				.filter((call) => call[1] === operation)
				.map((call) => [call[0], call[2]]),
		).toEqual([
			[turn.turnId, 1],
			[turn.turnId, 2],
		]);
});

test("Workspace Pi reports unknown call counts after an interrupted script without resending actions", async () => {
	const own = { ...scope, workspaceId: "pilot-scripts" };
	await seedWorkspaceRows([own]);
	await privateTo(own, "u1");
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	await runInDurableObject(ws, (instance, state) => {
		const { bindingCalls, store } = (instance as WorkspaceDO)["svc"];
		state.storage.kv.put("test:interruptPiScript", true);
		const invoke = bindingCalls.invokeBinding;
		bindingCalls.invokeBinding = async (...args) => {
			const [, , binding, method] = args;
			if (binding === "chat" && method === "listSchedules")
				throw new Error("Injected lost reply while listing reminders");
			if (binding !== "chat" || method !== "remind") return invoke(...args);
			const count = (store.get<number>("test:reminderSends") ?? 0) + 1;
			store.put("test:reminderSends", count);
			const result = await invoke(...args);
			if (count > 1)
				throw new Error("Injected lost reply after reminder write");
			return result;
		};
	});
	await ws.scriptModel(own, [
		{
			code: `export default async ({ chat }) => {
			await chat.remind({ text: "First reminder", delayMinutes: 2 });
			await chat.remind({ text: "Second reminder", delayMinutes: 2 }).catch(() => {});
			await chat.remind({ text: "Third reminder", delayMinutes: 2 }).catch(() => {});
			await chat.listSchedules().catch(() => {});
			return "Script finished.";
		}`,
		},
		{ code: `export default async () => "Next script finished."` },
		{ text: "Continued after the script." },
	]);
	const turn = await sendUserTurn(ws, own, "Set three reminders.");
	await expectFinished(ws, own, turn.turnId, "Continued after the script.");
	expect(await ws.listPersonSchedules(own, "u1")).toHaveLength(3);
	await runInDurableObject(ws, (instance) =>
		expect(
			(instance as WorkspaceDO)["svc"].store.get("test:reminderSends"),
		).toBe(3),
	);
	const messages = await ws.readMessages(own, turn.conversationId);
	const results = messages.filter((message) => message.role === "toolResult");
	expect(results).toHaveLength(2);
	const interrupted = JSON.stringify(results[0]?.content);
	expect(interrupted).toContain(
		"Unknown calls by tool: chat.listSchedules: 1, chat.remind: 2.",
	);
	expect(interrupted).toContain("Do not retry automatically");
	expect(interrupted).not.toMatch(
		/First reminder|Second reminder|Third reminder/,
	);
	expect(JSON.stringify(results[1]?.content)).not.toContain(
		"Unknown calls by tool",
	);
});

test("Workspace Pi stays parked for approval while a reminder fires, then finishes the same turn", async () => {
	const own = { ...scope, workspaceId: "pilot-scripts" };
	await seedWorkspaceRows([own]);
	await privateTo(own, "u1");
	const { ws, run, chatEvents, decide } = workspaceChat(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	await ws.outputQuery(own, { op: "initialize" });
	const started = await run(
		"Set a reminder and stage a document.",
		`export default async ({ chat, outputs }) => {
		await chat.remind({ text: "Keep both alarm deadlines", delayMinutes: 2 });
		return outputs.create({ title: "Pilot document", content: { kind: "document", blocks: [{ type: "paragraph", text: "Draft" }] } });
	}`,
	);
	const [card] = ofType(
		await chatEvents(started.conversationId),
		"approval.requested",
	);
	expect(card).toBeDefined();
	await ws.scriptModel(own, [
		{
			waitForApprovalId: card!.approvalId,
			reply: "I’ll continue after approval.",
		},
		{ text: "The document is ready." },
	]);
	const paused = await sendUserTurn(ws, own, "Wait for the approval.", {
		conversationId: started.conversationId,
	});
	await expect
		.poll(async () =>
			(await chatEvents(started.conversationId)).some(
				(event) =>
					event.type === "assistant.delta" &&
					event.turnId === paused.turnId &&
					event.text === "I’ll continue after approval.",
			),
		)
		.toBe(true);
	await runInDurableObject(ws, (instance, state) => {
		state.storage.sql.exec("UPDATE chat_schedules SET due_at = ?", Date.now());
		return (instance as WorkspaceDO)["svc"].scheduleAlarm(Date.now());
	});
	await finishAlarm(ws);
	expect(
		ofType(await chatEvents(started.conversationId), "reminder.posted"),
	).toHaveLength(1);
	expect(await ws.readTurn(own, paused.turnId)).toMatchObject({
		status: "running",
	});
	await expect
		.poll(() =>
			runInDurableObject(ws, (instance) =>
				(instance as WorkspaceDO)["svc"].running.has(paused.turnId),
			),
		)
		.toBe(false);
	await evictDurableObject(ws);
	expect(await decide(card!.approvalId)).toMatchObject({ applied: true });
	await expectFinished(ws, own, paused.turnId, "The document is ready.");
	expect(await ws.outputQuery(own, { op: "list" })).toHaveLength(1);
});

test.each(["chat", "workspace"] as const)(
	"a turn whose progress in the %s store cannot be read ends with a message, and the chat answers the next one",
	async (store) => {
		const { ws, own, paused, chatEvents } = await parkedPiTurn();
		const { conversationId, turnId } = paused;
		const deadline = `workspace-pi-deadline:${conversationId}`;
		await runInDurableObject(ws, async (_instance, state) => {
			if (store === "chat")
				await (
					workspacePiFacet(state, conversationId) as unknown as {
						damageSavedTurn(): Promise<void>;
					}
				).damageSavedTurn();
			else state.storage.kv.put(`${piCheckpointKey(turnId)}:0`, "[see /usage]");
		});
		const count = async () =>
			(await countSavedTurns(testEnv, [ws.id.toString()])).counts;
		expect(await count()).toMatchObject({
			unreadable: 1,
			unreadableRunning: 1,
		});
		await evictDurableObject(ws);
		// The wake that found it used to fail and come again every 30 seconds.
		await runInDurableObject(ws, (instance, state) => {
			// The chat's object outlives the workspace here and holds its turn.
			restartWorkspacePiFacet(state, conversationId);
			return (instance as WorkspaceDO).scheduleWorkspacePiWake(
				own,
				conversationId,
				Date.now(),
			);
		});
		await finishAlarm(ws);
		await expect
			.poll(async () =>
				ofType(await chatEvents(conversationId), "turn.finished").at(-1),
			)
			.toMatchObject({
				turnId,
				status: "error",
				error: new UnreadablePiCheckpointError().message,
			});
		if (store === "chat")
			await expect
				.poll(() =>
					runInDurableObject(ws, (_instance, state) =>
						state.storage.get<number>(deadline),
					),
				)
				.toBeUndefined();

		// The parked call of the lost turn is still open in Pi.
		await ws.scriptModel(own, [{ text: "Here is the answer." }]);
		const next = await sendUserTurn(ws, own, "Please go on.", {
			conversationId,
		});
		await expectFinished(ws, own, next.turnId, "Here is the answer.");
		expect(await count()).toMatchObject({ unreadable: 0 });
	},
);

test.each([
	{ read: "workspace access", table: "os_workspaces", tediId: undefined },
	{ read: "guest tedi access", table: "tedis", tediId: "tedi1" },
])(
	"Workspace Pi retries a failed $read read without leaving approval wait",
	async ({ table, tediId }) => {
		const { ws, own, card, paused, wake, registration, chatEvents, decide } =
			await parkedPiTurn(tediId);
		const first = await registration();
		const calls = (await ws.readModelCalls(own)).length;
		const before = (await chatEvents(paused.conversationId)).at(-1)!.seq;
		const deadline = () =>
			runInDurableObject(ws, (_, state) =>
				state.storage.get<number>(
					`workspace-pi-deadline:${paused.conversationId}`,
				),
			);
		await fixtureSql(`ALTER TABLE ${table} RENAME TO offline_access`).run();
		try {
			await wake();
			await expect
				.poll(async () => (await registration())?.signalKey, { timeout: 5_000 })
				.not.toBe(first!.signalKey);
			expect(await registration()).toMatchObject({
				pending: true,
				taskId: first!.taskId,
			});
			const after = (await chatEvents(paused.conversationId)).filter(
				(event) => event.seq > before,
			);
			expect(await ws.readTurn(own, paused.turnId)).toMatchObject({
				status: "running",
			});
			expect((await ws.readModelCalls(own)).length).toBe(calls);
			expect(ofType(after, "step.started")).toEqual([]);
			expect(ofType(after, "turn.finished")).toEqual([]);
			await expect.poll(deadline).toBeLessThan(Date.now() + 5_000);
		} finally {
			await fixtureSql(`ALTER TABLE offline_access RENAME TO ${table}`).run();
		}
		// A short durable retry rechecks access and restores the normal wait.
		await expect
			.poll(
				async () => {
					const due = await deadline();
					if (due !== undefined && due <= Date.now()) await finishAlarm(ws);
					const wait = await registration();
					return wait?.pending && due !== undefined && due > Date.now() + 5_000;
				},
				{ timeout: 5_000 },
			)
			.toBe(true);
		expect((await ws.readModelCalls(own)).length).toBe(calls);
		expect(await decide(card.approvalId)).toMatchObject({ applied: true });
		await expectFinished(ws, own, paused.turnId, "The document is ready.");
		expect(await ws.outputQuery(own, { op: "list" })).toHaveLength(1);
	},
);

test.each(["a timed recheck", "a decision", "a new message"] as const)(
	"Workspace Pi checks access again when %s resumes a parked turn",
	async (resume) => {
		const {
			ws,
			own,
			card,
			paused,
			wake,
			send,
			chatEvents,
			decide,
			registration,
		} = await parkedPiTurn();
		const waitKey = async () => (await registration())?.signalKey;
		// The first resume still has access, and parks again.
		const first = await waitKey();
		await wake();
		await expect.poll(waitKey).not.toBe(first);
		const calls = (await ws.readModelCalls(own)).length;
		const before = (await chatEvents(paused.conversationId)).at(-1)!.seq;
		const messageId = crypto.randomUUID();
		const failures: Record<string, unknown>[] = [];
		const warn = vi
			.spyOn(console, "warn")
			.mockImplementation((line: unknown) => {
				if (line && typeof line === "object")
					failures.push(line as Record<string, unknown>);
			});
		await privateTo(own, "another-owner");
		try {
			if (resume === "a timed recheck") await wake();
			if (resume === "a decision") await decide(card.approvalId);
			if (resume === "a new message") await send(messageId, "Use euros.");
			await expect
				.poll(async () => (await ws.readTurn(own, paused.turnId))?.status)
				.toBe("failed");
			await finishAlarm(ws);
			const after = (await chatEvents(paused.conversationId)).filter(
				(event) => event.seq > before,
			);
			expect(
				failures.filter((line) => line.event === "workspace.turn_failed"),
			).toEqual([expect.objectContaining({ reason: "permission_refused" })]);
			expect(ofType(after, "turn.finished")).toEqual([
				expect.objectContaining({
					error: "Chat could not resume because workspace access was denied.",
					errorKind: "other",
				}),
			]);
			expect(JSON.stringify(failures)).not.toContain(
				"Chat could not resume because workspace access was denied.",
			);
			expect((await ws.readModelCalls(own)).length).toBe(calls);
			for (const type of ["turn.started", "assistant.delta"] as const)
				expect(ofType(after, type)).toEqual([]);
			// An accepted change still applies; the agent runs nothing after it.
			expect(
				ofType(after, "step.started").filter(
					(event) => event.tool === "run_code",
				),
			).toEqual([]);
			if (resume === "a new message")
				await expect
					.poll(async () =>
						ofType(
							await chatEvents(paused.conversationId),
							"message.returned",
						).map((event) => event.messageId),
					)
					.toContain(messageId);
		} finally {
			warn.mockRestore();
			await privateTo(own, "u1");
		}
	},
);

test("Workspace Pi answers a message sent while parked for approval, and still continues after it", async () => {
	const { ws, own, card, paused, send, chatEvents, decide } =
		await parkedPiTurn();
	const calls = (await ws.readModelCalls(own)).length;
	await ws.scriptModel(own, [{ text: "Euros noted." }]);
	const messageId = crypto.randomUUID();
	expect(await send(messageId, "Use euros")).toMatchObject({ queued: true });
	await expect
		.poll(async () => (await ws.readTurn(own, messageId))?.status, {
			timeout: 20_000,
		})
		.toBe("finished");
	expect(await ws.readTurn(own, messageId)).toMatchObject({
		text: "Euros noted.",
	});
	expect(await ws.readTurn(own, paused.turnId)).toMatchObject({
		status: "finished",
		text: "Waiting for approval.",
	});
	expect(
		(await ws.readModelCalls(own))
			.slice(calls)
			.filter((call) => call.at(-1) === "Use euros"),
	).toHaveLength(1);
	await ws.scriptModel(own, [{ text: "The document is ready." }]);
	const before = (await chatEvents(paused.conversationId)).at(-1)!.seq;
	expect(await decide(card.approvalId)).toMatchObject({ applied: true });
	await expect
		.poll(
			async () =>
				ofType(
					(await chatEvents(paused.conversationId)).filter(
						(event) => event.seq > before,
					),
					"assistant.done",
				).map((event) => event.text),
			{ timeout: 20_000 },
		)
		.toEqual(["The document is ready."]);
});

/** A chat whose document deletions need approval; reminders run at once. */
async function chatWithHolds() {
	const own = await newWorkspaceScope();
	await privateTo(own, "u1");
	const chat = workspaceChat(own);
	await seedOutputs(chat.ws, own);
	await seedWorkspaceApprovalPreference(chat.ws, "auto");
	const cards = async (conversationId: string, count: number) => {
		const all = async () =>
			ofType(await chat.chatEvents(conversationId), "approval.requested");
		await expect.poll(async () => (await all()).length).toBe(count);
		return all();
	};
	const reminders = async () =>
		(await chat.ws.listPersonSchedules(own, "u1")).map(({ text }) => text);
	return { ...chat, own, cards, reminders };
}
const TRIM = `const trim = async (documents, index) => {
	const doc = await documents.read({ outputId: "out-doc" });
	return documents.edit({ outputId: doc.id, expectedRevision: doc.revision, ops: [{ op: "delete", index }] });
};`;

test("a script pauses at a call that needs approval and goes on there after an eviction, with each effect once", async () => {
	const { ws, own, cards, decide, reminders, chatEvents } =
		await chatWithHolds();
	// The later reminder repeats values from before the pause: a replay that
	// drew other ones would send a changed call and be refused.
	await ws.scriptModel(own, [
		{
			code: `${TRIM}
			export default async ({ chat, documents }) => {
				const seen = [Math.random(), Date.now(), crypto.randomUUID()].join(" ");
				await chat.remind({ text: "Before " + seen, delayMinutes: 2 });
				const saved = await trim(documents, 1);
				await chat.remind({ text: "After " + seen, delayMinutes: 2 });
				return { revision: saved.revision };
			}`,
		},
		{ text: "Trimmed." },
	]);
	const turn = await sendUserTurn(ws, own, "Trim the document.");
	const [card] = await cards(turn.conversationId, 1);
	await expectParked(ws, turn.turnId);
	expect(await ws.awaitTurn(own, turn.turnId, 0)).toMatchObject({
		status: "running",
		waitingForApproval: true,
	});
	expect(await reminders()).toHaveLength(1);
	await evictDurableObject(ws);
	expect(await decide(card!.approvalId)).toMatchObject({ applied: true });
	await expectFinished(ws, own, turn.turnId, "Trimmed.");
	const texts = await reminders();
	expect(texts).toHaveLength(2);
	expect(new Set(texts.map((text) => text.replace(/^\w+ /, ""))).size).toBe(1);
	const events = await chatEvents(turn.conversationId);
	expect(ofType(events, "approval.executed")).toMatchObject([
		{ status: "applied", output: { outputId: "out-doc", revision: 2 } },
	]);
	// The decision continued this turn; it did not start another.
	expect(ofType(events, "turn.started")).toHaveLength(1);
	expect(
		ofType(events, "step.finished").findLast(({ stepId }) =>
			stepId.startsWith("tool:"),
		),
	).toMatchObject({
		status: "ok",
		result: expect.stringContaining('"revision": 2'),
	});
	// Without this the model reads a plain return value and can say it still waits.
	expect(
		ofType(events, "step.finished").findLast(({ stepId }) =>
			stepId.startsWith("tool:"),
		)?.result,
	).toContain("Report it as done: documents.edit");
});

test("a script with several held calls gets each answer, whatever order they are decided in", async () => {
	const { ws, own, cards, decide, reminders, chatEvents } =
		await chatWithHolds();
	await ws.scriptModel(own, [
		{
			code: `${TRIM}
			export default async ({ chat, documents }) => {
				const answers = await Promise.all([1, 0].map(async (index) => {
					const answer = await trim(documents, index).then(() => "applied", (error) => error.message);
					await chat.remind({ text: "Block " + index, delayMinutes: 2 });
					return answer;
				}));
				return answers;
			}`,
		},
		{ text: "Both decided." },
	]);
	const turn = await sendUserTurn(ws, own, "Trim two blocks.");
	const [first, second] = await cards(turn.conversationId, 2);
	await expectParked(ws, turn.turnId);
	await decide(second!.approvalId, "deny");
	await expect.poll(reminders).toEqual(["Block 0"]);
	await expectParked(ws, turn.turnId);
	await evictDurableObject(ws);
	await decide(first!.approvalId);
	await expectFinished(ws, own, turn.turnId, "Both decided.");
	expect((await reminders()).sort()).toEqual(["Block 0", "Block 1"]);
	const events = await chatEvents(turn.conversationId);
	expect(ofType(events, "approval.requested")).toHaveLength(2);
	expect(ofType(events, "turn.started")).toHaveLength(1);
	const [applied, denied] = JSON.parse(
		ofType(events, "step.finished")
			.findLast(({ stepId }) => stepId.startsWith("tool:"))!
			.result!.split("return value:\n")[1]!,
	) as string[];
	expect(applied).toBe("applied");
	expect(denied).toContain("The person denied this");
});

test("a message sent while a script waits for approval is answered, and a later approval still applies", async () => {
	const { ws, own, cards, decide, chatEvents } = await chatWithHolds();
	await ws.scriptModel(own, [
		{
			code: `${TRIM}
			export default async ({ documents }) => trim(documents, 1);`,
		},
		{ text: "The deletion still waits for you." },
	]);
	const turn = await sendUserTurn(ws, own, "Trim the document.");
	const [card] = await cards(turn.conversationId, 1);
	await expectParked(ws, turn.turnId);
	await sendUserTurn(ws, own, "What is it waiting for?", {
		conversationId: turn.conversationId,
	});
	await expectFinished(
		ws,
		own,
		turn.turnId,
		"The deletion still waits for you.",
	);
	await ws.scriptModel(own, [{ text: "Now it is trimmed." }]);
	const decided = await decide(card!.approvalId);
	expect(decided).toMatchObject({ applied: true });
	await expectFinished(ws, own, decided.turnId!, "Now it is trimmed.");
	expect(
		ofType(await chatEvents(turn.conversationId), "approval.executed"),
	).toHaveLength(1);
});

test("a script replay reuses the saved result, refuses changed arguments and never resends an uncertain call", async () => {
	const own = { ...scope, workspaceId: "pilot-scripts" };
	await seedWorkspaceRows([own]);
	await privateTo(own, "u1");
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const turnId = crypto.randomUUID();
	const conversationId = crypto.randomUUID();
	await runInDurableObject(ws, async (object, { storage }) => {
		const instance = object as WorkspaceDO;
		storage.sql.exec(
			"INSERT INTO conversations(id, created_at, updated_at) VALUES (?, 'now', 'now')",
			conversationId,
		);
		storage.sql.exec(
			"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind) VALUES (?, ?, 'now', 'running', 'u1', 'user')",
			turnId,
			conversationId,
		);
		const operationId = "op";
		const call = {
			turnId,
			callKey: JSON.stringify([turnId, operationId, 1]),
			binding: "chat",
			method: "remind",
			args: [{ text: "Review the result.", delayMinutes: 2 }],
		};
		instance.startCodeRun(own, turnId, "original", false);
		const first = await instance.callBinding(own, {
			...call,
			runId: "original",
		});
		expect(first).toMatchObject({ ok: true });
		await instance.endCodeRun(own, turnId, "original");
		instance.startCodeRun(own, turnId, "replay", false);
		const repeated = { ...call, runId: "replay" };
		expect(await instance.callBinding(own, repeated)).toEqual(first);
		expect(
			await instance.callBinding(own, { ...repeated, args: ["different"] }),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("changed during replay"),
		});
		// Preserve the exact identity the sender claimed, but lose its return.
		storage.sql.exec(
			"UPDATE binding_calls SET status = 'claimed', result = NULL, run_id = 'replay' WHERE turn_id = ?",
			turnId,
		);
		expect(
			await instance.endCodeRun(own, turnId, "replay", operationId),
		).toMatchObject({ unknownCalls: [{ tool: "chat.remind", count: 1 }] });
		instance.startCodeRun(own, turnId, "after-timeout", false);
		expect(
			await instance.callBinding(own, { ...call, runId: "after-timeout" }),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("Do not retry automatically"),
		});
		expect(
			await instance.endCodeRun(own, turnId, "after-timeout", operationId),
		).toMatchObject({ unknownCalls: [{ tool: "chat.remind", count: 1 }] });
		const events = instance.readEvents(own, { conversationId });
		expect(ofType(events, "step.started")).toHaveLength(1);
		expect(ofType(events, "step.finished").at(-1)).toMatchObject({
			stepId: call.callKey,
			status: "unknown",
		});
		// Refused before anything was sent, so its result is not in doubt.
		instance.startCodeRun(own, turnId, "refused", false);
		expect(
			await instance.callBinding(own, {
				...call,
				callKey: JSON.stringify([turnId, operationId, 2]),
				args: [{ text: "Review the result." }],
				runId: "refused",
			}),
		).toMatchObject({
			ok: false,
			error: expect.stringMatching(
				/^Invalid arguments: Give one of delayMinutes, at/,
			),
		});
	});
});

test("a call that ran but could not save its result says so and is not sent again", async () => {
	const own = { ...scope, workspaceId: "pilot-unsaved" };
	await seedWorkspaceRows([own]);
	await privateTo(own, "u1");
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const turnId = crypto.randomUUID();
	const conversationId = crypto.randomUUID();
	await runInDurableObject(ws, async (object, { storage }) => {
		const instance = object as WorkspaceDO;
		storage.sql.exec(
			"INSERT INTO conversations(id, created_at, updated_at) VALUES (?, 'now', 'now')",
			conversationId,
		);
		storage.sql.exec(
			"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind) VALUES (?, ?, 'now', 'running', 'u1', 'user')",
			turnId,
			conversationId,
		);
		instance.startCodeRun(own, turnId, "run", false);
		// Every save after the call fails.
		storage.sql.exec(
			"CREATE TRIGGER refuse_save BEFORE UPDATE ON binding_calls BEGIN SELECT RAISE(ABORT, 'save refused'); END",
		);
		const change = {
			turnId,
			runId: "run",
			callKey: JSON.stringify([turnId, "op", 1]),
			binding: "chat",
			method: "remind",
			args: [{ text: "Review the result.", delayMinutes: 2 }],
		};
		const unsaved = {
			ok: false,
			unknown: true,
			error: expect.stringContaining("This action may have happened"),
		};
		expect(await instance.callBinding(own, change)).toMatchObject(unsaved);
		expect(await instance.callBinding(own, change)).toMatchObject({
			ok: false,
			error: expect.stringContaining("This action may have happened"),
		});
		const read = await instance.callBinding(own, {
			...change,
			callKey: JSON.stringify([turnId, "op", 2]),
			method: "listChats",
			args: [],
		});
		expect(read).toMatchObject({
			ok: false,
			error: expect.stringContaining("you may run it again"),
		});
		expect(read).not.toHaveProperty("unknown");
		expect(
			ofType(instance.readEvents(own, { conversationId }), "step.started"),
		).toHaveLength(2);
	});
});

test("code that ran out of time cannot change a file afterwards", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	await seedOutputs(ws, own);
	// Wide margins on purpose: on a slow machine the second run must
	// still finish well inside the limit.
	await ws.limitCodeRuns(own, 4_000);
	const create = (title: string) =>
		`env.outputs.create({ title: "${title}", content: { kind: "document", blocks: [] } })`;
	// The first run is given up at 4 s and writes at 6 s, while the turn
	// is still running its second piece of code.
	const LATE = `export default async (env) => {
			await new Promise((resolve) => setTimeout(resolve, 6000));
			await ${create("written too late")};
		}`;
	const NEXT = `export default async (env) => {
			const made = await ${create("written in time")};
			await new Promise((resolve) => setTimeout(resolve, 2500));
			return made.title;
		}`;
	await ws.scriptModel(own, [
		{ code: LATE },
		{ code: NEXT },
		{ text: "Done." },
	]);
	const { turnId, conversationId } = await sendUserTurn(
		ws,
		own,
		"Write two files",
	);
	expect(await ws.awaitTurn(own, turnId, 30_000)).toMatchObject({
		status: "finished",
	});
	const events = await conversationEvents(ws, own, conversationId);
	expectMatch(events, {
		type: "step.finished",
		detail: expect.stringContaining("did not finish within 4 s"),
	});
	// Only the run the turn was waiting for reached the workspace.
	const written = events.flatMap((event) =>
		event.type === "step.started" && event.tool === "outputs.create"
			? [(event.input as { title?: string }).title]
			: [],
	);
	expect([...new Set(written)]).toEqual(["written in time"]);
	expect(
		events.filter(
			(event) => event.type === "approval.requested" && event.staged,
		),
	).toHaveLength(1);
});

test("fresh chats keep an eligible default tedi on slow profiles and retry", async () => {
	const organizationId = "org_default_tedi";
	const ownChat = { organizationId, workspaceId: crypto.randomUUID() };
	const other = { organizationId, workspaceId: crypto.randomUUID() };
	await seedWorkspaceRows([ownChat, other]);
	await privateTo(ownChat, "u1");
	const setDefault = (workspaceId: string, tediId: string) =>
		fixtureSql(
			"UPDATE os_workspaces SET default_tedi_id = ? WHERE id = ?",
			tediId,
			workspaceId,
		);
	await coreSql.batch([
		tediRow(organizationId, "org-helper", "Helper"),
		tediRow(organizationId, "u2-personal", "Sam's tedi", "u2"),
		setDefault(ownChat.workspaceId, "org-helper"),
		setDefault(other.workspaceId, "u2-personal"),
	]);

	const ws = workspace(ownChat);
	const answer = "An answer.";
	await ws.scriptModel(ownChat, [{ text: answer }, { text: answer }]);
	const turns = await Promise.all(
		[1, 2].map(() =>
			sendUserTurn(ws, ownChat, "Simulate a slow tedi profile", {
				defaultTedi: true,
			}),
		),
	);
	expect(turns[0]?.conversationId).not.toBe(turns[1]?.conversationId);
	for (const turn of turns) {
		await expectFinished(ws, ownChat, turn.turnId, answer);
		const started = firstOfType(
			await conversationEvents(ws, ownChat, turn.conversationId),
			"turn.started",
		);
		expect(started?.respondingTediId).toBe("org-helper");
		expect(started?.answererNote).toBeUndefined();
	}
	expect(await ws.readSystemPrompts(ownChat)).toEqual([
		expect.stringMatching(/^You are tedi org-helper\./),
		expect.stringMatching(/^You are tedi org-helper\./),
	]);

	const text = "Simulate a tedi profile failure";
	const failed = await sendUserTurn(ws, ownChat, text, { defaultTedi: true });
	await ws.awaitTurn(ownChat, failed.turnId, 20_000);
	const failedEvents = await conversationEvents(
		ws,
		ownChat,
		failed.conversationId,
	);
	expect(firstOfType(failedEvents, "turn.started")?.respondingTediId).toBe(
		"org-helper",
	);
	expect(firstOfType(failedEvents, "turn.finished")).toMatchObject({
		status: "error",
		errorKind: "service",
		error:
			"Chat couldn’t load this tedi’s profile. Wait a moment and try again.",
	});
	expect(ofType(failedEvents, "assistant.done")).toHaveLength(0);
	// No model call was made, so nothing was charged; the retry makes one.
	expect(await ws.readSystemPrompts(ownChat)).toHaveLength(2);

	const socket = await openWorkspaceSocket(ws, ownChat);
	onTestFinished(() => socket.close(1000, "test complete"));
	await ws.scriptModel(ownChat, [{ text: answer }]);
	const turnId = crypto.randomUUID();
	const accepted = socketFramesUntil(
		socket,
		(frame) => frame.type === "turn.accepted",
	);
	socket.send(
		JSON.stringify({
			type: "send_turn",
			clientTurnId: turnId,
			conversationId: failed.conversationId,
			retryOfTurnId: failed.turnId,
			text,
		}),
	);
	await accepted;
	await expectFinished(ws, ownChat, turnId, answer);
	expect(
		ofType(
			await conversationEvents(ws, ownChat, failed.conversationId),
			"turn.started",
		).at(-1),
	).toMatchObject({
		respondingTediId: "org-helper",
		retryOfTurnId: failed.turnId,
	});
	expect(await ws.readSystemPrompts(ownChat)).toHaveLength(3);

	const otherWorkspace = workspace(other);
	const denied = await runSettledTurn(
		otherWorkspace,
		other,
		"Who answers?",
		[{ text: answer }],
		{ defaultTedi: true },
	);
	expect(
		firstOfType(
			await conversationEvents(otherWorkspace, other, denied.conversationId),
			"turn.started",
		),
	).toMatchObject({
		respondingTediId: null,
		answererNote: expect.stringMatching(/can’t select the default tedi/),
	});
	expect((await otherWorkspace.readSystemPrompts(other)).at(-1)).not.toMatch(
		/^You are tedi/,
	);
});

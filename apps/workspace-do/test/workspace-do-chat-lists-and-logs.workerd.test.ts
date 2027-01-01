import { runInDurableObject } from "cloudflare:test";
import type { WorkspaceChatAttentionInput } from "@tedix/api-contract/schemas/workspace-chat-attention";
import {
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vite-plus/test";
import type { WorkspaceDO } from "../src/do";
import { privateMemoryKey } from "../src/workspace-private-memory";
import {
	scope,
	type Stub,
	insertRows,
	workspace,
	sendUserTurn,
	expectMatch,
	fixtureSql,
	runCode,
	runScriptedTurn,
	ofType,
	openWorkspaceSocket,
	collectFrames,
	newWorkspaceScope,
	privateTo,
	seedWorkspaceApprovalPreference,
	seedCore,
} from "./storage-fence-setup";
import { codeReturn, newWorkspace, personIndex } from "./workspace-do-suite";

beforeEach(seedCore);

describe("Home lists each person's workspace chats", () => {
	async function listed(userId: string, conversationId: string) {
		const { owner, index } = personIndex(userId);
		for (let attempt = 0; attempt < 50; attempt++) {
			const chats = await index.listPersonChats(owner);
			if (chats.some((chat) => chat.conversationId === conversationId))
				return chats;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return index.listPersonChats(owner);
	}

	test.each([
		{ agent: "workspace agent", tediId: undefined },
		{ agent: "named tedi", tediId: "tedi1" },
	])(
		"$agent changes the Inbox comment preference for the person who sent the turn",
		async ({ tediId }) => {
			const { own, ws } = await newWorkspace("private");
			await seedWorkspaceApprovalPreference(ws, "auto");
			const target = { type: "inbox_kind", kind: "task_comment" } as const;
			await runInDurableObject(ws, (instance: WorkspaceDO) => {
				const { env } = instance as unknown as { env: Record<string, unknown> };
				const before = env.API_SERVICE;
				onTestFinished(() => {
					env.API_SERVICE = before;
				});
				let choice = "default";
				env.API_SERVICE = {
					async workspaceChatAttention(input: WorkspaceChatAttentionInput) {
						const { action } = input;
						if (
							input.senderSubject !== "u1" ||
							input.workspaceId !== own.workspaceId ||
							input.organizationId !== own.organizationId ||
							!("target" in action) ||
							action.target.type !== target.type ||
							action.target.kind !== target.kind
						)
							throw new Error("Wrong sender or target");
						if (action.type === "set_resource_news") choice = action.choice;
						return { choice, getsUpdates: choice !== "mute" };
					},
				};
			});
			const run = await runCode(
				ws,
				own,
				"Turn off routine comments from followed tasks.",
				`export default async (env) => {
			const target = ${JSON.stringify(target)};
			await env.chat.setResourceNews({ target, choice: "mute" });
			return env.chat.resourceNews({ target });
		}`,
				{ tediId },
			);
			expect(await codeReturn(ws, own, run.conversationId, run.turnId)).toEqual(
				{ choice: "mute", getsUpdates: false },
			);
		},
	);

	test("an agent files its sender's chats in groups that span workspaces and survive a move", async () => {
		const { own, ws } = await newWorkspace("private");
		const other = await newWorkspace("private");
		const { owner, index } = personIndex("u1");
		const started = await runCode(
			ws,
			own,
			"Put this chat in a group called Launch.",
			`export default async (env) => {
				const [chat] = await env.chat.listChats();
				await env.chat.changeGroups({ action: "create", name: "Old" });
				const made = await env.chat.changeGroups({ action: "create", name: "Launch", chatIds: [chat.id] });
				await env.chat.changeGroups({ action: "remove", groupId: made.find((group) => group.name === "Old").id });
				return env.chat.listGroups();
			}`,
		);
		expect(
			await codeReturn(ws, own, started.conversationId, started.turnId),
		).toMatchObject([
			{
				name: "Launch",
				chats: [{ id: started.conversationId }],
				chatsElsewhere: 0,
			},
		]);
		const moved = await ws.moveConversation(
			own,
			started.conversationId,
			other.own.workspaceId,
		);
		if (!moved.ok) throw new Error(moved.reason);
		const { groups } = await index.personChatGroups(owner);
		expect(groups.find((group) => group.name === "Launch")?.chatIds).toEqual([
			`ws:${other.own.workspaceId}:${moved.destination.conversationId}`,
		]);
		const someoneElse = personIndex("u2");
		expect(await someoneElse.index.personChatGroups(someoneElse.owner)).toEqual(
			{ groups: [] },
		);
	});

	test("an agent organizes its sender's chats in another workspace, and none the sender cannot open", async () => {
		const { own, ws } = await newWorkspace("private");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		const other = await newWorkspace("private");
		const theirs = await newWorkspaceScope();
		await privateTo(theirs, "u2");
		const plan = await runScriptedTurn(other.ws, other.own, "Plan the launch", [
			{ text: "Noted." },
		]);
		await listed("u1", plan.conversationId);
		const chat = `ws:${other.own.workspaceId}:${plan.conversationId}`;
		// Before it changes anything, the card names the chat, not its id.
		const asked = await runCode(
			ws,
			own,
			"Pin my launch chat.",
			`export default (env) => env.chat.organize({ id: "${chat}", action: "pin" })`,
		);
		expect(
			ofType(
				await ws.readEvents(own, { conversationId: asked.conversationId }),
				"approval.requested",
			),
		).toMatchObject([{ target: { id: chat, title: "Plan the launch" } }]);
		await seedWorkspaceApprovalPreference(ws, "auto");
		const run = await runCode(
			ws,
			own,
			"Tidy up my launch chat in the other workspace.",
			`export default async (env) => {
				const refused = async (work) => {
					try { await work(); return "done"; } catch (error) { return error.message; }
				};
				const recent = await env.chat.listChats({ everywhere: true });
				await env.chat.organize({ id: "${chat}", action: "rename", title: "Launch plan" });
				await env.chat.organize({ id: "${chat}", action: "pin" });
				await env.chat.changeGroups({ action: "create", name: "Launch", chatIds: ["${chat}"] });
				await env.chat.organize({ id: "${chat}", action: "archive" });
				return {
					recent: recent.map((row) => row.id),
					archived: await env.chat.listChats({ workspaceId: "${other.own.workspaceId}", archived: true }),
					groups: await env.chat.listGroups(),
					foreignList: await refused(() => env.chat.listChats({ workspaceId: "${theirs.workspaceId}" })),
					foreignChange: await refused(() => env.chat.organize({ id: "ws:${theirs.workspaceId}:c1", action: "pin" })),
					foreignGroup: await refused(() => env.chat.changeGroups({ action: "create", name: "X", chatIds: ["ws:${theirs.workspaceId}:c1"] })),
				};
			}`,
		);
		expect(
			await codeReturn(ws, own, run.conversationId, run.turnId),
		).toMatchObject({
			recent: expect.arrayContaining([chat]),
			archived: [
				{ id: chat, title: "Launch plan", pinned: true, archived: true },
			],
			groups: [{ name: "Launch", chatsElsewhere: 1 }],
			foreignList: expect.stringContaining("cannot change chats"),
			foreignChange: expect.stringContaining("cannot change chats"),
			foreignGroup: expect.stringContaining("Choose a chat"),
		});
	});

	test("rebuilds after a producer restore behind the index, then removes deleted chats", async () => {
		const ws = workspace();
		const turn = await runScriptedTurn(ws, scope, "Plan the launch checklist", [
			{ text: "Noted." },
		]);
		const chats = await listed("u1", turn.conversationId);
		expectMatch(chats, {
			workspaceId: scope.workspaceId,
			conversationId: turn.conversationId,
		});
		// Someone who never posted there gets no entry.
		const other = personIndex("u2");
		expect(
			(await other.index.listPersonChats(other.owner)).map(
				(chat) => chat.conversationId,
			),
		).not.toContain(turn.conversationId);

		const { owner, index } = personIndex("u1");
		const stale = {
			conversationId: "deleted-before-restore",
			title: "Deleted title",
			lastMessageAt: "2026-11-21",
		};
		await index.recordPersonChats(owner, {
			workspaceId: scope.workspaceId,
			seq: 1_000_000,
			chats: [stale],
		});
		await other.index.recordPersonChats(other.owner, {
			workspaceId: scope.workspaceId,
			seq: 1_000_000,
			chats: [stale],
		});
		// Simulate restored producer state with no pending delivery and a low sequence.
		await runInDurableObject(ws, (_instance, state) => {
			state.storage.kv.put("person-chats-seq", 1);
			state.storage.kv.put("person-chats-pending", {});
		});
		await ws.rebuildPersonChats(scope, ["u2"]);
		expect(await index.listPersonChats(owner)).toEqual(chats);
		// u2 did post in this workspace earlier in the file, so their index
		// rebuilds to their own chats — never u1's conversation or the stale
		// pre-restore entry recorded above.
		const rebuiltOther = await other.index.listPersonChats(other.owner);
		expect(rebuiltOther.map((chat) => chat.conversationId)).not.toContain(
			turn.conversationId,
		);
		expect(rebuiltOther.map((chat) => chat.conversationId)).not.toContain(
			"deleted-before-restore",
		);
		// A delayed pre-restore payload cannot reintroduce a deleted title.
		expect(
			await index.recordPersonChats(owner, {
				workspaceId: scope.workspaceId,
				seq: 999_999,
				chats: [stale],
			}),
		).toBe(false);

		await runInDurableObject(ws, (instance: WorkspaceDO) =>
			instance.deleteConversation(scope, turn.conversationId),
		);
		let after = await index.listPersonChats(owner);
		for (
			let attempt = 0;
			attempt < 50 &&
			after.some((chat) => chat.conversationId === turn.conversationId);
			attempt++
		) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			after = await index.listPersonChats(owner);
		}
		expect(after.map((chat) => chat.conversationId)).not.toContain(
			turn.conversationId,
		);
	});

	test("a person whose only chat is archived still has one, though none is listed", async () => {
		const own = await newWorkspaceScope();
		const ws = workspace(own);
		await ws.listConversations(own);
		const at = "2026-12-28T09:00:00.000Z";
		const userId = `u-${crypto.randomUUID()}`;
		await insertRows(ws, {
			table: "conversations",
			rows: [{ id: "only", created_at: at, updated_at: at, archived_at: at }],
		});
		await insertRows(ws, {
			table: "turns",
			rows: [
				{
					turn_id: "first",
					conversation_id: "only",
					started_at: at,
					status: "completed",
					actor_id: userId,
					actor_kind: "user",
				},
			],
		});
		await ws.rebuildPersonChats(own);
		const { owner, index } = personIndex(userId);
		expect(await index.listPersonChats(owner)).toEqual([]);
		expect(await index.listPersonChatWorkspaces(owner)).toEqual([]);
		expect(await index.listPersonChatWorkspaces(owner, true)).toEqual([
			own.workspaceId,
		]);
		expect(await ws.hasPersonChat(own, userId)).toBe(true);
		expect(await ws.hasPersonChat(own, "someone-else")).toBe(false);
	});

	test("an older snapshot never replaces a newer one, and the index serves one person only", async () => {
		const { owner, index } = personIndex(`u-${crypto.randomUUID()}`);
		const chat = (id: string, at: string) => ({
			conversationId: id,
			title: id,
			lastMessageAt: at,
		});
		expect(
			await index.recordPersonChats(owner, {
				workspaceId: "w1",
				seq: 2,
				chats: [chat("kept", "2026-11-21T10:00:00Z")],
			}),
		).toBe(true);
		expect(
			await index.recordPersonChats(owner, {
				workspaceId: "w1",
				seq: 1,
				chats: [chat("stale", "2026-11-21T11:00:00Z")],
			}),
		).toBe(false);
		await index.recordPersonChats(owner, {
			workspaceId: "w2",
			seq: 1,
			chats: [chat("newer", "2026-11-21T12:00:00Z")],
		});
		expect(
			(await index.listPersonChats(owner)).map((row) => row.conversationId),
		).toEqual(["newer", "kept"]);
		await index.forgetPersonChatWorkspace(owner, "w2");
		expect(
			(await index.listPersonChats(owner)).map((row) => row.conversationId),
		).toEqual(["kept"]);

		/** Await an RPC that must fail; `expect().rejects` leaks RPC rejections. */
		const failure = async (call: () => Promise<unknown>) => {
			try {
				await call();
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
			return "no error";
		};
		expect(
			await failure(() =>
				index.listPersonChats({ ...owner, userId: "someone-else" }),
			),
		).toContain("does not match this object");
		// A workspace store never serves as an index.
		expect(
			await failure(() =>
				workspace().listPersonChats({
					organizationId: scope.organizationId,
					userId: "u1",
				}),
			),
		).toContain("does not match this object");
		// And the index never serves workspace calls.
		expect(
			await failure(() => (index as unknown as Stub).listConversations(scope)),
		).toContain("does not match this object");
	});
});

test("answer search uses the responding tedi and answer date and omits private chats", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await ws.listConversations(own);
	const older = "2026-08-20T12:00:00.000Z";
	const newer = "2026-09-01T12:00:00.000Z";
	const cases = [
		{ id: "older", tedi: "tedi1", at: older },
		{ id: "newer", tedi: "tedi2", at: newer },
		{ id: "private", tedi: "tedi1", at: older },
	];
	await insertRows(ws, {
		table: "conversations",
		rows: cases.map(({ id, at }) => ({
			id,
			title: id,
			created_at: at,
			updated_at: newer,
		})),
	});
	await insertRows(ws, {
		table: "turns",
		rows: cases.map(({ id, tedi, at }) => ({
			turn_id: id,
			conversation_id: id,
			started_at: at,
			status: "completed",
			actor_id: "u1",
			actor_kind: "user",
			tedi_id: tedi,
		})),
	});
	await insertRows(ws, {
		table: "events",
		rows: cases.map(({ id, at }) => ({
			conversation_id: id,
			turn_id: id,
			at,
			type: "assistant.done",
			body: JSON.stringify({
				type: "assistant.done",
				text: `${id} lighthouse answer. ${
					id === "older"
						? "Die Lieferkosten Abrechnung liegt hier. Cypress."
						: "Die Lieferkostenabrechnung ist fertig."
				}`,
				messageId: id,
			}),
		})),
	});
	await runInDurableObject(ws, (_instance, state) => {
		state.storage.kv.put(privateMemoryKey("private"), "u2");
	});
	await insertRows(ws, {
		table: "events",
		rows: [
			{
				conversation_id: "older",
				turn_id: "follow-up",
				at: newer,
				type: "assistant.done",
				body: JSON.stringify({
					type: "assistant.done",
					text: "The old quote expired.",
					messageId: "follow-up-answer",
				}),
			},
		],
	});
	const search = async (params: Record<string, string>) => {
		const response = await ws.fetch(
			new Request(
				`https://workspace.test/search?${new URLSearchParams(params)}`,
				{
					headers: {
						"X-Workspace-Org": own.organizationId,
						"X-Workspace-Id": own.workspaceId,
						"X-Workspace-Actor-Id": "u1",
					},
				},
			),
		);
		expect(response.status).toBe(200);
		return response.json();
	};
	expect(
		await search({
			search: "lighthouse",
			answerTedi: "tedi1",
			createdBefore: newer,
		}),
	).toMatchObject([
		{
			id: "older",
			match: "older lighthouse answer.",
			matchMessageId: "older",
			newerMessageId: "follow-up",
		},
	]);
	const latest = await search({ search: "old quote expired" });
	expect(latest).toMatchObject([{ id: "older", matchMessageId: "follow-up" }]);
	expect(latest).toEqual([
		expect.not.objectContaining({ newerMessageId: expect.anything() }),
	]);
	expect(
		await search({ search: "", answerTedi: "tedi2", createdFrom: newer }),
	).toMatchObject([{ id: "newer", match: "newer lighthouse answer." }]);
	expect(await search({ search: "lighthouse", answerTedi: "u1" })).toEqual([]);
	expect(await search({ search: "cyprses" })).toMatchObject([
		{ id: "older", match: "Cypress." },
	]);
	expect(await search({ search: "Lieferkostenabrechnung" })).toMatchObject([
		{ id: "newer", match: "Die Lieferkostenabrechnung ist fertig." },
		{ id: "older", match: "Die Lieferkosten Abrechnung liegt hier." },
	]);
	expect(await search({ search: "Lieferkosten Abrechnung" })).toMatchObject([
		{ id: "older" },
		{ id: "newer" },
	]);
});

test("the chat list pages past its newest 200 chats without skipping or repeating one", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await ws.listConversations(own);
	// 450 chats: two pinned, the rest sharing a few times of day, so the pages
	// split between chats that only their id orders.
	await insertRows(ws, {
		table: "conversations",
		rows: Array.from({ length: 450 }, (_, index) => ({
			id: `c${String(index).padStart(3, "0")}`,
			title: `Chat ${index}`,
			created_at: "2026-01-01T00:00:00.000Z",
			updated_at: `2026-01-0${1 + (index % 3)}T00:00:00.000Z`,
			pinned_at: index < 2 ? "2026-01-01T00:00:00.000Z" : null,
		})),
	});
	type Row = { id: string; updatedAt: string; pinnedAt?: string };
	const seen: Row[] = await ws.listConversations(own);
	expect(seen).toHaveLength(200);
	for (let more = true; more;) {
		const last = seen.at(-1)!;
		const page = await ws.fetch(
			new Request(
				`https://workspace.test/conversations?${new URLSearchParams({
					before: last.updatedAt,
					beforeId: last.id,
					...(last.pinnedAt ? { pinned: "1" } : {}),
				})}`,
				{
					headers: {
						"X-Workspace-Org": own.organizationId,
						"X-Workspace-Id": own.workspaceId,
						"X-Workspace-Actor-Id": "u1",
					},
				},
			),
		);
		const body = (await page.json()) as {
			conversations: Row[];
			more: boolean;
		};
		seen.push(...body.conversations);
		more = body.more;
	}
	expect(seen).toHaveLength(450);
	expect(new Set(seen.map((row) => row.id)).size).toBe(450);
});

test("opening a chat past the newest 200 sends its stored name", async () => {
	const { own, ws } = await newWorkspace();
	await runInDurableObject(ws, (_instance, state) => {
		for (let index = 0; index <= 200; index += 1) {
			const at = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
			state.storage.sql.exec(
				"INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)",
				`chat-${index}`,
				`Name ${index}`,
				at,
				at,
			);
		}
	});
	const socket = await openWorkspaceSocket(ws, own);
	onTestFinished(() => socket.close(1000, "test complete"));
	const { frames, got, send } = collectFrames(socket, 20_000);
	send({ type: "subscribe", conversationId: "chat-0", cursor: null });
	await got({ type: "caught_up" });
	const hello = frames.findLast((frame) => frame.type === "hello");
	expect((hello?.conversations as unknown[]).at(-1)).toMatchObject({
		id: "chat-0",
		title: "Name 0",
		olderThanPage: true,
	});
});

test("a reply after cancelling a busy facet is not logged as failed", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const lines: Record<string, unknown>[] = [];
	const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
		if (line && typeof line === "object")
			lines.push(line as Record<string, unknown>);
	});
	onTestFinished(() => warn.mockRestore());
	await ws.scriptModel(own, [
		{
			code: "export default async () => { await new Promise(r => setTimeout(r, 9000)); return 42; }",
		},
		{ text: "Second reply finished" },
	]);
	const first = await sendUserTurn(ws, own, "Slow reply");
	await new Promise((resolve) => setTimeout(resolve, 2500));
	expect(await ws.cancelTurn(own, first.turnId)).toBe(true);
	await ws.scriptModel(own, [{ text: "Second reply finished" }]);
	const second = await sendUserTurn(ws, own, "Next reply", {
		conversationId: first.conversationId,
	});
	expect(await ws.awaitTurn(own, second.turnId, 15000)).toMatchObject({
		status: "finished",
	});
	expect(
		lines.filter(
			(line) =>
				line.event === "workspace.turn_failed" &&
				line.traceId === second.turnId,
		),
	).toEqual([]);
	expect(
		lines.filter(
			(line) =>
				line.event === "workspace.turn_retry" && line.traceId === second.turnId,
		).length,
	).toBeLessThanOrEqual(1);
});
test("an unavailable continuation access check logs service without changing the reply", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await ws.scriptModel(own, [{ text: "First reply" }]);
	const first = await sendUserTurn(ws, own, "Hello");
	expect(await ws.awaitTurn(own, first.turnId, 2000)).toMatchObject({
		status: "finished",
	});
	const lines: Record<string, unknown>[] = [];
	const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
		if (line && typeof line === "object")
			lines.push(line as Record<string, unknown>);
	});
	onTestFinished(() => warn.mockRestore());
	await fixtureSql("ALTER TABLE os_workspaces RENAME TO offline_access").run();
	try {
		const second = await sendUserTurn(ws, own, "Continue", {
			conversationId: first.conversationId,
			checkoutContinuation: true,
		});
		expect(await ws.awaitTurn(own, second.turnId, 2000)).toMatchObject({
			status: "failed",
			error:
				"Chat could not resume because workspace access could not be verified.",
		});
		expect(
			lines.filter(
				(line) =>
					line.event === "workspace.turn_failed" &&
					line.traceId === second.turnId,
			),
		).toEqual([
			expect.objectContaining({ reason: "service", stage: "prepare" }),
		]);
	} finally {
		await fixtureSql(
			"ALTER TABLE offline_access RENAME TO os_workspaces",
		).run();
	}
});

for (const recovered of [false, true]) {
	test(
		recovered
			? "a recovered model retry does not mislabel a later stalled code step"
			: "a busy facet retry keeps the latest missing model reason",
		async () => {
			const own = await newWorkspaceScope();
			const ws = workspace(own);
			const lines: Record<string, unknown>[] = [];
			const warn = vi
				.spyOn(console, "warn")
				.mockImplementation((line: unknown) => {
					if (line && typeof line === "object")
						lines.push(line as Record<string, unknown>);
				});
			onTestFinished(() => warn.mockRestore());
			let conversationId: string | undefined;
			if (!recovered) {
				await ws.scriptModel(own, [
					{
						code: "export default async () => { await new Promise(r => setTimeout(r, 9000)); return 42; }",
					},
				]);
				const first = await sendUserTurn(ws, own, "Slow reply");
				await new Promise((resolve) => setTimeout(resolve, 2500));
				expect(await ws.cancelTurn(own, first.turnId)).toBe(true);
				conversationId = first.conversationId;
			}
			await ws.scriptModel(own, [
				{ text: "test:model-preparation-unavailable" },
			]);
			const turn = await sendUserTurn(ws, own, "Next reply", {
				conversationId,
			});
			const retryLines = () =>
				lines.filter(
					(line) =>
						line.event === "workspace.turn_retry" &&
						line.traceId === turn.turnId,
				);
			await expect
				.poll(
					() =>
						retryLines().some((line) => line.reason === "model_unavailable"),
					{ timeout: 15000 },
				)
				.toBe(true);
			if (recovered) {
				await ws.scriptModel(own, [
					{
						code: "export default async () => { await new Promise(r => setTimeout(r, 20000)); return 42; }",
					},
				]);
				await expect
					.poll(
						async () =>
							ofType(await ws.readEvents(own), "step.started").some(
								(event) => event.turnId === turn.turnId,
							),
						{ timeout: 10000 },
					)
					.toBe(true);
			} else {
				expect(retryLines().map((line) => line.reason)).toEqual([
					"other",
					"model_unavailable",
				]);
				await new Promise((resolve) => setTimeout(resolve, 2500));
				expect(retryLines().map((line) => line.reason)).toEqual([
					"other",
					"model_unavailable",
				]);
			}
			expect(
				lines.filter(
					(line) =>
						line.event === "workspace.turn_failed" &&
						line.traceId === turn.turnId,
				),
			).toEqual([]);
			await runInDurableObject(ws, (instance, state) => {
				state.storage.sql.exec(
					"UPDATE events SET at = ? WHERE turn_id = ?",
					new Date(Date.now() - 16 * 60000).toISOString(),
					turn.turnId,
				);
				return (instance as WorkspaceDO).alarm();
			});
			expect(await ws.awaitTurn(own, turn.turnId, 1000)).toMatchObject({
				status: "failed",
				error: "Stopped: no progress for 15 minutes.",
			});
			expect(
				lines.filter(
					(line) =>
						line.event === "workspace.turn_failed" &&
						line.traceId === turn.turnId,
				),
			).toEqual([
				expect.objectContaining({
					reason: recovered ? "other" : "model_unavailable",
				}),
			]);
		},
	);
}

test("alternating retry reasons are logged once each and retain the latest cause", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const lines: Record<string, unknown>[] = [];
	const warn = vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
		if (line && typeof line === "object")
			lines.push(line as Record<string, unknown>);
	});
	onTestFinished(() => warn.mockRestore());
	await ws.scriptModel(own, [{ text: "test:model-preparation-unavailable" }]);
	const turn = await sendUserTurn(ws, own, "Hello");
	const retries = () =>
		lines.filter(
			(line) =>
				line.event === "workspace.turn_retry" && line.traceId === turn.turnId,
		);
	await expect.poll(() => retries().length).toBe(1);
	for (const marker of ["forbidden", "unavailable", "forbidden"]) {
		await ws.scriptModel(own, [{ text: "test:model-preparation-" + marker }]);
		await new Promise((resolve) => setTimeout(resolve, 2500));
	}
	expect(retries().map((line) => line.reason)).toEqual([
		"model_unavailable",
		"permission_refused",
	]);
	await runInDurableObject(ws, (instance, state) => {
		state.storage.sql.exec(
			"UPDATE events SET at = ? WHERE turn_id = ?",
			new Date(Date.now() - 16 * 60000).toISOString(),
			turn.turnId,
		);
		return (instance as WorkspaceDO).alarm();
	});
	expect(await ws.awaitTurn(own, turn.turnId, 1000)).toMatchObject({
		status: "failed",
	});
	expect(
		lines.filter(
			(line) =>
				line.event === "workspace.turn_failed" && line.traceId === turn.turnId,
		),
	).toEqual([expect.objectContaining({ reason: "permission_refused" })]);
});

import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test, vi } from "vite-plus/test";
import type { WorkspaceScope } from "../src/env";
import { type ScriptStep } from "./worker";
import {
	scope,
	testEnv,
	type Stub,
	workspace,
	seedWorkspaceApprovalPreference,
	conversationEvents,
	scriptTool,
	expectFinished,
	fixtureSql,
	runSettledTurn,
	ofType,
	runCode,
	openWorkspaceSocket,
	collectFrames,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedCore,
} from "./storage-fence-setup";
import {
	transferWorkspaces,
	FIGURES,
	chatText,
	withheldByVersion,
} from "./workspace-do-suite";

beforeEach(seedCore);

test.each([undefined, "tedi1"])(
	"organization memory stays with the sender after sharing the workspace (answerer: %s)",
	async (tediId) => {
		const own = await newWorkspaceScope();
		await privateTo(own, "u1");
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		await fixtureSql(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('fixture-u2', ?, 'u2', 'u2@example.test', 'member', 'active', 'human') ON CONFLICT DO NOTHING",
			own.organizationId,
		).run();
		const ws = workspace(own);
		const phrase = "Orchard launch phrase";
		const { conversationId, turnId } = await runSettledTurn(
			ws,
			own,
			"Look up the launch note.",
			[
				{
					code: `export default ({organization}) => organization.searchMemory({source: "facts", query: "launch"})`,
				},
				{ text: phrase },
			],
			{ tediId },
		);
		const events = JSON.stringify(await ws.readEvents(own, { conversationId }));
		expect(events).toContain(phrase);
		expect(events).toContain("<<<external_organization_memory>>>");
		expect(await ws.readGuestChat(own, conversationId, "u1")).toEqual({
			refusal: "personal_account",
		});

		await fixtureSql(
			"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
			own.workspaceId,
		).run();
		const shared = await runSettledTurn(ws, own, "Shared workspace question", [
			{ text: "Shared workspace answer" },
		]);
		const exportChat = (userId: string, params: Record<string, string> = {}) =>
			ws.fetch(
				new Request(
					`https://workspace.test/internal/chat-export?${new URLSearchParams(params)}`,
					{
						headers: {
							"X-Workspace-Org": own.organizationId,
							"X-Workspace-Id": own.workspaceId,
							"X-Workspace-Actor-Id": userId,
						},
					},
				),
			);
		expect(await (await exportChat("u2")).json()).toMatchObject({
			chats: [{ id: shared.conversationId }],
			next: null,
		});
		const privateChat = { id: conversationId, bytes: "16384" };
		expect(await (await exportChat("u1", privateChat)).text()).toContain(
			phrase,
		);
		expect((await exportChat("u2", privateChat)).status).toBe(404);
		const sharedMarkdown = await (
			await exportChat("u2", {
				id: shared.conversationId,
				bytes: "16384",
			})
		).text();
		expect(sharedMarkdown).toContain("Shared workspace question");
		expect(sharedMarkdown).toContain("Shared workspace answer");
		const ownerSocket = await openWorkspaceSocket(ws, own);
		const otherSocket = await openWorkspaceSocket(ws, own, "u2");
		const owner = collectFrames(ownerSocket);
		const other = collectFrames(otherSocket);
		try {
			owner.send({ type: "subscribe", conversationId, cursor: null });
			await owner.got({ type: "caught_up", conversationId });
			expect(JSON.stringify(owner.frames)).toContain(phrase);
			owner.send({
				type: "fork_chat",
				conversationId,
				requestId: "memory-fork",
			});
			await owner.got({ type: "history.changed", requestId: "memory-fork" });
			const fork = String(
				owner.frames.find((frame) => frame.requestId === "memory-fork")
					?.conversationId,
			);
			expect(await ws.readParentChat(own, fork, "u1")).not.toBeNull();
			expect(await ws.readParentChat(own, fork, "u2")).toBeNull();

			other.send({ type: "subscribe", conversationId: null, cursor: 0 });
			await other.got({ type: "caught_up" });
			expect(JSON.stringify(other.frames)).not.toContain(phrase);
			other.send({ type: "subscribe", conversationId, cursor: null });
			await other.got({
				type: "error",
				message:
					"This chat is private to the person who read organization memory here.",
			});

			const search = await ws.fetch(
				new Request(
					`https://workspace.test/search?search=${encodeURIComponent(phrase)}`,
					{
						headers: {
							"X-Workspace-Org": own.organizationId,
							"X-Workspace-Id": own.workspaceId,
							"X-Workspace-Actor-Id": "u2",
						},
					},
				),
			);
			expect(await search.json()).toEqual([]);
			expect(await ws.readParentChat(own, conversationId, "u2")).toBeNull();
			other.send({
				type: "send_turn",
				clientTurnId: "repeat-lookup",
				conversationId,
				text: "Repeat the lookup.",
			});
			await other.got({
				type: "error",
				clientTurnId: "repeat-lookup",
				message:
					"This chat is private to the person who read organization memory here.",
			});
			expect(await ws.awaitTurn(own, turnId, 20_000)).toMatchObject({
				text: phrase,
			});
		} finally {
			ownerSocket.close();
			otherSocket.close();
		}
	},
	60_000,
);

test("billing figures never reach a chat, its readers or its model, even for a sender who may read them", async () => {
	const READ = `export default async ({usage, tedi}) => [
		await usage.limits().catch(e => e.message),
		await tedi.call({ tool: "billing.get_agent_usage" }).catch(e => e.message),
	]`;
	const ask = async (
		own: WorkspaceScope,
		actor: { actorKind: "user" | "tedi"; actorId: string; tediId?: string },
	) => {
		const ws = workspace(own);
		const socket = await openWorkspaceSocket(ws, own);
		const live = collectFrames(socket, 10_000);
		await scriptTool(ws, own, READ, "Open [Usage](/usage).");
		const { turnId, conversationId } = await ws.sendTurn(own, {
			...actor,
			text: "How much of our plan is left?",
		});
		await expectFinished(ws, own, turnId);
		await live.got({ type: "turn.finished", turnId });
		socket.close();
		return { ws, turnId, conversationId, live: JSON.stringify(live.frames) };
	};
	const shared = await newWorkspaceScope();
	const own = await newWorkspaceScope();
	await privateTo(own, "u1");
	const guest = await newWorkspaceScope();
	await fixtureSql(
		"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
	).run();
	const u1 = { actorKind: "user", actorId: "u1" } as const;
	for (const [scope, actor] of [
		[shared, u1],
		[own, u1],
		[guest, { ...u1, tediId: "tedi1" }],
	] as const) {
		const { ws, turnId, conversationId, live } = await ask(scope, actor);
		expect(await ws.readUsageCalls(scope)).toEqual([
			{ ...scope, userId: "u1", turnId },
		]);
		expect(await ws.readMachineCalls(scope)).toEqual([]);
		expect(live).toContain("/usage");
		expect(live).not.toMatch(FIGURES);

		await ws.scriptModel(scope, [{ text: "It is on that page." }]);
		const next = await ws.sendTurn(scope, {
			...actor,
			conversationId,
			text: "And the number?",
		});
		await expectFinished(ws, scope, next.turnId);
		const contexts = await ws.readModelContexts(scope);
		expect(contexts.at(-1)).toContain("How much of our plan is left?");
		expect(contexts.join()).not.toMatch(FIGURES);

		// Later shared with the organization: another member opens the history.
		await fixtureSql(
			"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
			scope.workspaceId,
		).run();
		const text = await chatText(ws, scope, conversationId, [
			turnId,
			next.turnId,
		]);
		expect(text).toContain("The person can see the figures on the Limits tab");
		expect(text).not.toMatch(FIGURES);
	}

	const deniedScope = await newWorkspaceScope();
	const denied = await ask(deniedScope, { actorKind: "user", actorId: "u2" });
	expect(denied.live).toContain("No billing access (billing:read)");
	expect(denied.live).not.toContain("Limits tab of this page");

	// No signed-in person sent it: the API is not asked at all.
	const unattendedScope = await newWorkspaceScope();
	const unattended = await ask(unattendedScope, {
		actorKind: "tedi",
		actorId: "tedi1",
	});
	expect(unattended.live).toContain("Plan limits can be opened only");
	expect(await unattended.ws.readUsageCalls(unattendedScope)).toEqual([]);
}, 60_000);

test.each([
	["plan limits", 10, { usedPercent: 27.31 }],
	[
		"a routing receipt",
		12,
		{ comments: [{ body: "Runner choice: example used 27.31%" }] },
	],
	[
		"a Work note in plain words",
		12,
		{ comments: [{ body: "The lane used 27.31% of its weekly plan." }] },
	],
	[
		"a Work note that version 13 missed",
		13,
		{ latestRun: { workItemId: "w1", report: "Plan usage: 27.31%" } },
	],
] as const)(
	"a private chat that read %s withholds old figures on replay and sharing",
	async (_sourceRead, version, value) => {
		const { source, target, from, to } = await transferWorkspaces();
		await privateTo(source, "u1");
		const FIGURE_READ = `export default async ({usage}) => { await usage.limits(); return { usedPercent: "27.31%" } }`;
		const chat = async (
			text: string,
			steps: ScriptStep[],
			conversationId?: string,
		) =>
			runSettledTurn(from, source, text, steps, {
				...(conversationId ? { conversationId } : {}),
			});
		const first = await chat("How much of our plan is left?", [
			{ code: FIGURE_READ },
			{ text: "You have used 27.31% of the plan." },
		]);
		const { conversationId } = first;
		const later = await chat(
			"So how much is left?",
			[{ text: "72.69% is left." }],
			conversationId,
		);
		const clean = await chat(
			"Draft the notice.",
			[{ text: "The notice is ready." }],
			conversationId,
		);
		const other = await chat("How far is the draft?", [
			{ text: "The draft is 50% done." },
		]);
		const turnIds = [first.turnId, later.turnId, clean.turnId];
		expect(await chatText(from, source, conversationId, turnIds, "u1")).toMatch(
			FIGURES,
		);
		await runInDurableObject(from, (_instance, { storage }) => {
			// As a release that journaled and summarized the figures left them.
			storage.sql.exec(
				"UPDATE binding_calls SET result = ? WHERE tool = 'usage.limits'",
				JSON.stringify({ ok: true, value }),
			);
			storage.sql.exec(
				"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, 'now', 'view.shown', ?)",
				conversationId,
				first.turnId,
				JSON.stringify({
					type: "view.shown",
					turnId: first.turnId,
					viewId: "v1",
					appSlug: "views",
					resourceUri: "ui://views/table",
					title: "Plans",
					toolResult: { rows: [["Example plan", 27.31]] },
				}),
			);
			storage.kv.put(`compaction:${conversationId}`, "They used 27.31%.");
			storage.sql.exec("DROP TABLE withheld_records");
			storage.sql.exec(
				"UPDATE workspace_schema_version SET version = ?",
				version,
			);
		});
		await evictDurableObject(from);
		await fixtureSql(
			"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
			source.workspaceId,
		).run();

		const text = await chatText(from, source, conversationId, turnIds);
		expect(text).not.toMatch(FIGURES);
		expect(text).toContain("no longer shown in the chat");
		for (const kept of [
			"How much of our plan is left?",
			"So how much is left?",
			"The notice is ready.",
		])
			expect(text).toContain(kept);
		expect(
			await chatText(from, source, other.conversationId, [other.turnId]),
		).toContain("The draft is 50% done.");

		await from.scriptModel(source, [{ text: "Sent." }]);
		const next = await from.sendTurn(source, {
			actorKind: "user",
			actorId: "u2",
			conversationId,
			text: "Send the notice.",
		});
		await expectFinished(from, source, next.turnId);
		const context = (await from.readModelContexts(source)).at(-1);
		expect(context).toContain("The notice is ready.");
		expect(context).not.toMatch(FIGURES);

		const originals = () =>
			runInDurableObject(from, (_instance, { storage }) =>
				storage.sql
					.exec<{ source: string; record: string }>(
						"SELECT source, record FROM withheld_records WHERE conversation_id = ?",
						conversationId,
					)
					.toArray(),
			);
		const kept = await originals();
		for (const store of [
			"events",
			"messages",
			"turns",
			"binding_calls",
			"compaction",
		])
			expect(
				kept.some((row) => row.source === store && FIGURES.test(row.record)),
				store,
			).toBe(true);

		const moved = await from.moveConversation(
			source,
			conversationId,
			target.workspaceId,
		);
		if (!moved.ok) throw new Error(moved.reason);
		const movedText = await chatText(
			to,
			target,
			moved.destination.conversationId,
			turnIds,
		);
		expect(movedText).toContain("no longer shown in the chat");
		expect(movedText).not.toMatch(FIGURES);
		expect(await originals()).toEqual(kept);
	},
);

test.each([
	["never withheld", 12],
	["withheld by version 13", 13],
	["put back by version 14", 14],
] as const)(
	"a Work note with a plan heading above its share, %s, stays out of replay, history and tool results",
	async (_state, version) => {
		const own = await newWorkspaceScope();
		await privateTo(own, "u1");
		const ws = workspace(own);
		const ask = (
			text: string,
			steps: ScriptStep[],
			turn?: { conversationId: string },
		) =>
			runSettledTurn(
				ws,
				own,
				text,
				steps,
				turn ? { conversationId: turn.conversationId } : {},
			);
		const work = (answer: string): ScriptStep[] => [
			{ code: "export default async ({work}) => work.list()" },
			{ text: answer },
		];
		const dirty = await ask("What does the note say?", work("It says 27.31%."));
		// The model could still read the figure, so this answer repeats it.
		const later = await ask("Again?", [{ text: "It was 27.31." }], dirty);
		const notice = await ask("Draft it.", [{ text: "It is drafted." }], dirty);
		const clean = await ask(
			"Which route?",
			work("Codex. The ads spend is $412.77."),
		);
		const receipt =
			'Clef chose Codex on example-5.2 at high effort.\nRunner choice: {"workVersion":3,"selected":{"executor":"codex","reason":"Allowance pacing chose codex."}}';
		const turnIds = [dirty.turnId, later.turnId, notice.turnId];
		await runInDurableObject(ws, (_instance, { storage }) => {
			for (const [turn, body] of [
				[dirty, "Plan usage\n\nCodex\n27.31%"],
				[clean, `${receipt}\n\nTests\n98%`],
			] as const) {
				const value = JSON.stringify({
					workItemId: "w1",
					comments: [
						{
							body: `<<<external_work_comment>>>\n${body}\n<<<end_external_work_comment>>>`,
						},
					],
				});
				storage.sql.exec(
					"UPDATE binding_calls SET result = ? WHERE turn_id = ?",
					`{"ok":true,"value":${value}}`,
					turn.turnId,
				);
				storage.sql.exec(
					"UPDATE events SET body = json_set(body, '$.result', ?) WHERE turn_id = ? AND type = 'step.finished'",
					value,
					turn.turnId,
				);
				storage.sql.exec(
					"UPDATE messages SET message = json_set(message, '$.content', json(?)) WHERE turn_id = ? AND json_extract(message, '$.role') = 'toolResult'",
					JSON.stringify([{ type: "text", text: value }]),
					turn.turnId,
				);
			}
			storage.sql.exec(
				"UPDATE conversations SET title = 'Codex at 27.31%' WHERE id = ?",
				dirty.conversationId,
			);
			storage.sql.exec(
				"INSERT INTO events (conversation_id, at, type, body) VALUES (?, 'now', 'conversation.updated', ?)",
				dirty.conversationId,
				JSON.stringify({
					type: "conversation.updated",
					conversationId: dirty.conversationId,
					title: "Codex at 27.31%",
				}),
			);
			const summary = "The note says 27.31%.";
			storage.kv.put(`compaction:${dirty.conversationId}`, summary);
			storage.sql.exec(
				"UPDATE workspace_schema_version SET version = ?",
				version,
			);
			if (version === 13) withheldByVersion(13, storage, dirty, summary);
		});
		const rows = (conversationId: string, tables: string[]) =>
			runInDurableObject(ws, (_instance, { storage }) =>
				tables.map((table) =>
					storage.sql
						.exec(
							`SELECT * FROM ${table} WHERE conversation_id = ? ORDER BY rowid`,
							conversationId,
						)
						.toArray(),
				),
			);
		const CHAT = ["events", "messages", "turns", "binding_calls"];
		const cleanRows = await rows(clean.conversationId, CHAT);
		expect(JSON.stringify(cleanRows)).toContain("Tests");
		await evictDurableObject(ws);
		// The private chat is shared, and a member without billing access reads it.
		await fixtureSql(
			"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
			own.workspaceId,
		).run();

		const read = () => chatText(ws, own, dirty.conversationId, turnIds);
		const text = (await read()).replaceAll("$412.77", "");
		expect(text).not.toMatch(FIGURES);
		expect(text).toContain("no longer shown in the chat");
		expect(text).toContain("It is drafted.");
		expect(await rows(clean.conversationId, CHAT)).toEqual(cleanRows);

		await ws.scriptModel(own, [{ text: "I cannot see it." }]);
		const next = await ws.sendTurn(own, {
			actorKind: "user",
			actorId: "u2",
			conversationId: dirty.conversationId,
			text: "Quote the number from the note.",
		});
		await expectFinished(ws, own, next.turnId);
		const context = (await ws.readModelContexts(own)).at(-1);
		expect(context).toContain("Quote the number from the note.");
		expect(context).toContain("It is drafted.");
		expect(context).not.toMatch(FIGURES);

		// Every original is kept once, where nothing serves it.
		const kept = await rows(dirty.conversationId, ["withheld_records"]);
		for (const source of [...CHAT, "compaction", "title"])
			expect(
				kept[0]!.some(
					(row) => row.source === source && FIGURES.test(String(row.record)),
				),
				source,
			).toBe(true);
		await evictDurableObject(ws);
		expect((await read()).replaceAll("$412.77", "")).not.toMatch(FIGURES);
		expect(await rows(dirty.conversationId, ["withheld_records"])).toEqual(
			kept,
		);

		// An earlier version withheld the answers and left the chat's name.
		await runInDurableObject(ws, (_instance, { storage }) => {
			storage.sql.exec(
				"UPDATE conversations SET title = 'Codex at 27.31%' WHERE id = ?",
				dirty.conversationId,
			);
			storage.sql.exec("UPDATE workspace_schema_version SET version = 14");
		});
		await evictDurableObject(ws);
		expect((await read()).replaceAll("$412.77", "")).not.toMatch(FIGURES);
	},
	60_000,
);

test.each([
	[14, "QA rollout 40%"],
	[14, "QA rollout 27.31%"],
	[15, "QA rollout 40%"],
	// The number is the one withheld, but the name says what it measures.
	[16, "QA rollout 27.31%"],
	[16, "Team offsite 27.31%"],
] as const)(
	"after version %i a chat keeps its own name %s and an answer about load balancing",
	async (version, TITLE) => {
		const own = await newWorkspaceScope();
		const ws = workspace(own);
		const ask = (
			text: string,
			steps: ScriptStep[],
			turn?: { conversationId: string },
		) =>
			runSettledTurn(
				ws,
				own,
				text,
				steps,
				turn ? { conversationId: turn.conversationId } : {},
			);
		const work = (answer: string): ScriptStep[] => [
			{ code: "export default async ({work}) => work.list()" },
			{ text: answer },
		];
		const dirty = await ask("What does the note say?", work("It says 27.31%."));
		const tests = await ask(
			"And the tests?",
			[{ text: "98% of tests pass." }],
			dirty,
		);
		const balanced = await ask("How is the load?", work("Node A takes 61%."));
		// A name that quotes the figure, given while the chat still held it.
		const quoted = await ask("What else?", work("It says 27.31%."));
		await runInDurableObject(ws, (_instance, { storage }) => {
			const { sql } = storage;
			for (const [turn, body] of [
				[dirty, "Plan usage\n\nCodex\n27.31%"],
				[quoted, "Plan usage\n\nCodex\n27.31%"],
				[balanced, "Load balance\n61%\n\nAll nodes answer."],
			] as const) {
				const value = JSON.stringify({
					workItemId: "w1",
					comments: [{ body }],
				});
				sql.exec(
					"UPDATE binding_calls SET result = ? WHERE turn_id = ?",
					`{"ok":true,"value":${value}}`,
					turn.turnId,
				);
				sql.exec(
					"UPDATE events SET body = json_set(body, '$.result', ?) WHERE turn_id = ? AND type = 'step.finished'",
					value,
					turn.turnId,
				);
				sql.exec(
					"UPDATE messages SET message = json_set(message, '$.content', json(?)) WHERE turn_id = ? AND json_extract(message, '$.role') = 'toolResult'",
					JSON.stringify([{ type: "text", text: value }]),
					turn.turnId,
				);
			}
			storage.kv.put(
				`compaction:${balanced.conversationId}`,
				"The load is even.",
			);
		});
		const rename = (turn: { conversationId: string }, title: string) =>
			(
				ws as unknown as {
					renameConversation(
						scope: WorkspaceScope,
						input: { conversationId: string; title: string },
					): Promise<void>;
				}
			).renameConversation(own, { conversationId: turn.conversationId, title });
		await rename(dirty, TITLE);
		await rename(quoted, "Codex stands at 27%");
		const rows = (conversationId: string) =>
			runInDurableObject(ws, (_instance, { storage }) => [
				...[
					"conversations",
					"events",
					"messages",
					"turns",
					"binding_calls",
				].map((table) =>
					storage.sql
						.exec(
							`SELECT * FROM ${table} WHERE ${table === "conversations" ? "id" : "conversation_id"} = ? ORDER BY rowid`,
							conversationId,
						)
						.toArray()
						// No version kept the time of a row it took out.
						.map((row) => (table === "messages" ? { ...row, at: "" } : row)),
				),
				storage.kv.get(`compaction:${conversationId}`),
			]);
		const before = await rows(balanced.conversationId);
		await runInDurableObject(ws, (_instance, { storage }) => {
			const { sql } = storage;
			withheldByVersion(15, storage, dirty, "The note says 27.31%.");
			if (version >= 15) {
				withheldByVersion(15, storage, tests, "The note says 27.31%.");
				withheldByVersion(15, storage, balanced, "The load is even.");
				// Version 15 took every name with a share.
				const at = new Date().toISOString();
				const first = "What does the note say?";
				for (const { seq, body } of sql
					.exec<{ seq: number; body: string }>(
						"SELECT seq, body FROM events WHERE conversation_id = ? AND type = 'conversation.updated' AND json_extract(body, '$.title') = ?",
						dirty.conversationId,
						TITLE,
					)
					.toArray()) {
					sql.exec(
						"INSERT INTO withheld_records (conversation_id, source, source_key, record, withheld_at) VALUES (?, 'events', ?, ?, ?)",
						dirty.conversationId,
						String(seq),
						body,
						at,
					);
					sql.exec(
						"UPDATE events SET body = json_set(body, '$.title', ?) WHERE seq = ?",
						first,
						seq,
					);
				}
				sql.exec(
					"INSERT INTO withheld_records (conversation_id, source, source_key, record, withheld_at) VALUES (?, 'title', ?, ?, ?)",
					dirty.conversationId,
					dirty.conversationId,
					TITLE,
					at,
				);
				sql.exec(
					"UPDATE conversations SET title = ? WHERE id = ?",
					first,
					dirty.conversationId,
				);
			}
			sql.exec("UPDATE workspace_schema_version SET version = ?", version);
		});
		// Asked after the figures were gone, so it cannot repeat one.
		const after = await ask("A price?", [{ text: "Offer 15% off." }], dirty);
		await evictDurableObject(ws);

		const names = JSON.stringify(await ws.listConversations(own));
		expect(names).toContain(TITLE);
		expect(names).not.toContain("27%");
		const text = await chatText(ws, own, dirty.conversationId, [
			dirty.turnId,
			tests.turnId,
			after.turnId,
		]);
		expect(text.replaceAll(TITLE, "")).not.toMatch(FIGURES);
		expect(text).toContain("no longer shown in the chat");
		for (const kept of [TITLE, "98% of tests pass.", "Offer 15% off."])
			expect(text).toContain(kept);
		// Replay, model history, the saved tool result and the summary.
		expect(await rows(balanced.conversationId)).toEqual(before);
		const other = await chatText(ws, own, quoted.conversationId, [
			quoted.turnId,
		]);
		// The list of chats beside it holds the kept name.
		expect(other.replaceAll(TITLE, "")).not.toMatch(FIGURES);

		// The replaced name and its original, and the name that came back.
		expect(
			await runInDurableObject(ws, (_instance, { storage }) =>
				storage.sql
					.exec(
						"SELECT source, count(*) AS names FROM withheld_records WHERE source IN ('title', 'restored_title') GROUP BY source ORDER BY source",
					)
					.toArray(),
			),
		).toEqual([
			...(version === 14 ? [] : [{ source: "restored_title", names: 1 }]),
			{ source: "title", names: 1 },
		]);

		const settled = () =>
			runInDurableObject(ws, (_instance, { storage }) =>
				storage.sql.exec("SELECT * FROM withheld_records").toArray(),
			);
		const kept = await settled();
		await runInDurableObject(ws, (_instance, { storage }) =>
			storage.sql.exec("UPDATE workspace_schema_version SET version = 15"),
		);
		await evictDurableObject(ws);
		await ws.listConversations(own);
		expect(await settled()).toEqual(kept);
	},
	60_000,
);

test("answers that read a clean routing receipt stay, come back after version 13, and saved run reports lose their figures", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const receipt = (reason: string) =>
		`<<<external_work_comment>>>\nClef chose Codex on example-5.2 at high effort.\nRunner choice: ${JSON.stringify({ workVersion: 3, selected: { executor: "codex", reason }, confidence: 0.8 })}\n<<<end_external_work_comment>>>`;
	const CLEAN = receipt("Allowance pacing chose codex example-5.2 high.");
	const DIRTY = receipt("Allowance pacing chose it: 27.31% used.");
	const chat = (text: string, answer: string, conversationId?: string) =>
		runSettledTurn(
			ws,
			own,
			text,
			[
				{ code: "export default async ({work}) => work.list()" },
				{ text: answer },
			],
			conversationId ? { conversationId } : {},
		);
	// The same chat also has a customer's own spend, which is not ours.
	const clean = await chat("Which route?", "Codex. The ads spend is $412.77.");
	const cleanLater = await runSettledTurn(
		ws,
		own,
		"And the tests?",
		[{ text: "98% of tests pass." }],
		{ conversationId: clean.conversationId },
	);
	const dirty = await chat("Which route?", "Codex, 27.31% used.");
	const report = await runSettledTurn(ws, own, "placeholder", [
		{ text: "It ended with 72.69% left." },
	]);
	const REPORT = `The agent run "Fix" has ended.\n\nResult: <<<external_agent_run>>>\nThe weekly plan is 27.31% used. The fix is on main.\n<<<end_external_agent_run>>>`;
	const read = (turn: typeof clean, more: string[] = []) =>
		chatText(ws, own, turn.conversationId, [turn.turnId, ...more]);

	await runInDurableObject(ws, (_instance, { storage }) => {
		for (const [turn, body] of [
			[clean, CLEAN],
			[dirty, DIRTY],
		] as const) {
			const result = JSON.stringify({ workItemId: "w1", comments: [{ body }] });
			storage.sql.exec(
				"UPDATE binding_calls SET result = ? WHERE turn_id = ?",
				`{"ok":true,"value":${result}}`,
				turn.turnId,
			);
			storage.sql.exec(
				"UPDATE events SET body = json_set(body, '$.result', ?) WHERE turn_id = ? AND type = 'step.finished'",
				result,
				turn.turnId,
			);
		}
		storage.sql.exec(
			"UPDATE events SET body = json_set(body, '$.text', ?, '$.runReport', json('{\"workItemId\":\"w1\",\"title\":\"Fix\"}')) WHERE turn_id = ? AND type = 'turn.started'",
			REPORT,
			report.turnId,
		);
		storage.sql.exec(
			"UPDATE messages SET message = json_set(message, '$.content', ?) WHERE turn_id = ? AND json_extract(message, '$.role') = 'user'",
			REPORT,
			report.turnId,
		);
		storage.sql.exec(
			"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, 'notice', 'now', 'agent_run.ended', ?)",
			report.conversationId,
			JSON.stringify({
				type: "agent_run.ended",
				turnId: "notice",
				text: "“Fix” did not finish.",
				details: ["Result: 412.77 credits left, then the build failed."],
			}),
		);
		storage.kv.put(`compaction:${clean.conversationId}`, "They use Codex.");
		storage.sql.exec("UPDATE workspace_schema_version SET version = 12");
	});
	const cleanRows = () =>
		runInDurableObject(ws, (_instance, { storage }) => [
			...["events", "messages", "turns", "binding_calls"].map((table) =>
				storage.sql
					.exec(
						`SELECT * FROM ${table} WHERE conversation_id = ? ORDER BY rowid`,
						clean.conversationId,
					)
					.toArray()
					// Version 13 did not keep the time of a row it took out.
					.map((row) => (table === "messages" ? { ...row, at: "" } : row)),
			),
			storage.kv.get(`compaction:${clean.conversationId}`),
		]);
	const before = await cleanRows();
	await evictDurableObject(ws);

	const shown = await read(clean, [cleanLater.turnId]);
	expect(shown).toContain("$412.77");
	expect(shown).toContain("98% of tests pass.");
	expect(await cleanRows()).toEqual(before);
	const reports = async () => {
		const text = await read(report);
		expect(text).not.toMatch(FIGURES);
		expect(text).toContain("The fix is on main.");
		expect(text).toContain("then the build failed.");
	};
	await reports();
	const hidden = await read(dirty);
	expect(hidden.replaceAll("$412.77", "")).not.toMatch(FIGURES);
	expect(hidden).toContain("no longer shown in the chat");

	// As version 13 left the store: it took out every answer with a receipt.
	await runInDurableObject(ws, (_instance, { storage }) =>
		withheldByVersion(13, storage, clean, "They use Codex."),
	);
	expect(await read(clean)).toContain("no longer shown in the chat");
	await evictDurableObject(ws);
	expect(await read(clean)).toContain("$412.77");
	expect(await cleanRows()).toEqual(before);
	expect((await read(dirty)).replaceAll("$412.77", "")).not.toMatch(FIGURES);
	await reports();
}, 60_000);

test("a store upgraded before credit reads were listed withholds those too, and keeps answers that only link", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const chat = (steps: ScriptStep[]) =>
		runSettledTurn(ws, own, "How much is left?", steps);
	const credits = await chat([
		{
			code: `export default async () => ({ tool: "billing.get_tedi_credits", usedCredits: 412.77 })`,
		},
		{ text: "It used 412.77 credits." },
	]);
	const linked = await chat([
		{ code: "export default async ({usage}) => usage.limits()" },
		{ text: "Open [Usage](/usage)." },
	]);
	const read = (turn: typeof credits) =>
		chatText(ws, own, turn.conversationId, [turn.turnId]);
	expect(await read(credits)).toMatch(FIGURES);
	const before = await read(linked);

	await runInDurableObject(ws, (_instance, { storage }) => {
		storage.sql.exec("UPDATE workspace_schema_version SET version = 11");
	});
	await evictDurableObject(ws);

	const withheld = await read(credits);
	expect(withheld).not.toMatch(FIGURES);
	expect(withheld).toContain("no longer shown in the chat");
	const kept = await read(linked);
	expect(before).toContain("Open [Usage](/usage).");
	expect(kept).toContain("Open [Usage](/usage).");
	expect(kept).not.toContain("no longer shown in the chat");
}, 60_000);

test.each([
	["the workspace agent", undefined],
	["a named tedi", "tedi1"],
] as const)(
	"%s changes the sender's settings only in their own private chat, and asks first for what others feel",
	async (_name, tediId) => {
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		const own = await newWorkspaceScope();
		const team = await newWorkspaceScope();
		await privateTo(own, "u1");
		const support = {
			title: "Sign-in loops",
			expected: "It opens",
			actual: "It returns, see https://example.test/a?token=abc123",
		};
		const CODE = `export default async ({settings}) => [
			await settings.read({ view: "preferences" }).catch(e => e.message),
			await settings.updatePreferences({ theme: "dark" }).catch(e => e.message),
			await settings.updatePreferences({ autonomy: { privateLearning: true } }).catch(e => e.message),
			...await Promise.allSettled([
				settings.setNewChatModel({ modelRef: null }),
				settings.requestSupport(${JSON.stringify(support)}),
			]),
		]`;
		const run = async (scope: WorkspaceScope, mode: "auto" | "read_only") => {
			const ws = workspace(scope);
			await seedWorkspaceApprovalPreference(ws, mode);
			const turn = await runSettledTurn(
				ws,
				scope,
				"Use the dark theme and tell Support.",
				[{ code: CODE }, { text: "Done." }],
				tediId ? { tediId } : {},
			);
			const operations = async () =>
				(await ws.readSettingsCalls(scope)).map(
					(call) => call.action.operation,
				);
			return { ws, turn, operations };
		};

		const { ws, turn, operations } = await run(own, "auto");
		expect(await operations()).toEqual(["read", "updatePreferences"]);
		expect((await ws.readSettingsCalls(own))[0]).toMatchObject({
			...own,
			userId: "u1",
			turnId: turn.turnId,
		});
		// Auto still shows the exact text that would leave the organization.
		const [defaultCard, card] = ofType(
			await conversationEvents(ws, own, turn.conversationId),
			"approval.requested",
		);
		expect(defaultCard?.input).toEqual({ modelRef: null });
		expect(card?.input).toMatchObject({ title: "Sign-in loops" });
		expect(JSON.stringify(card)).not.toContain("abc123");
		const decide = (by: string) =>
			ws.decideApproval(own, {
				approvalId: card!.approvalId,
				decision: "approve",
				by,
			});
		expect(await decide("u2")).toMatchObject({ applied: false });
		expect(await operations()).toHaveLength(2);
		expect(await decide("u1")).toMatchObject({ applied: true });
		expect((await ws.readSettingsCalls(own)).at(-1)).toMatchObject({
			approvalId: card!.approvalId,
			action: { operation: "requestSupport" },
		});
		expect(
			await ws.decideApproval(own, {
				approvalId: defaultCard!.approvalId,
				decision: "approve",
				by: "u1",
			}),
		).toMatchObject({ applied: true });
		expect((await ws.readSettingsCalls(own)).at(-1)).toMatchObject({
			approvalId: defaultCard!.approvalId,
			action: { operation: "setNewChatModel", input: defaultCard!.input },
		});

		// Others can open the team's chat: the API is not asked at all.
		expect(await (await run(team, "auto")).operations()).toEqual([]);

		const quiet = await newWorkspaceScope();
		await privateTo(quiet, "u1");
		expect(await (await run(quiet, "read_only")).operations()).toEqual([
			"read",
		]);
	},
	60_000,
);

test("a person's priorities are saved only after they agree, and only their private chats show them", async () => {
	const organizationId = crypto.randomUUID();
	const own = { organizationId, workspaceId: crypto.randomUUID() };
	const team = { organizationId, workspaceId: crypto.randomUUID() };
	await seedWorkspaceRows([own, team]);
	await fixtureSql(
		"UPDATE organization_members SET user_id = 'canonical-u1' WHERE organization_id = ?",
		organizationId,
	).run();
	await fixtureSql(signInIdentities({ "canonical-u1": "u1" })).run();
	await privateTo(own, "u1");
	const [mine, shared] = [workspace(own), workspace(team)];
	await seedWorkspaceApprovalPreference(mine, "auto");
	const LINES = "Ship the pilot\nHire two engineers";
	const save = (text: string, replace?: boolean) =>
		`export default async ({person}) => person.savePriorities(${JSON.stringify({ text, replace })}).catch(e => e.message)`;
	const cards = async (conversationId: string) =>
		ofType(
			await conversationEvents(mine, own, conversationId),
			"approval.requested",
		);
	const prompt = async (ws: Stub, scope: WorkspaceScope) => {
		await runSettledTurn(ws, scope, "What's the focus?", [{ text: "Hm." }]);
		return (await ws.readSystemPrompts(scope)).at(-1)!;
	};

	// Stated but not yet shown back: even in Auto it waits for the person.
	const stated = await runSettledTurn(mine, own, "My priority: the pilot.", [
		{ code: save(LINES) },
		{ text: "Waiting for you." },
	]);
	const [card] = await cards(stated.conversationId);
	expect(card).toBeDefined();
	expect(await prompt(mine, own)).toContain("None saved");
	// Nobody else can confirm it.
	await mine.decideApproval(own, {
		approvalId: card!.approvalId,
		decision: "approve",
		by: "u2",
	});
	expect(await prompt(mine, own)).toContain("None saved");

	// Shown in a reply, then agreed to with an edit: saved without a card.
	const drafted = await runSettledTurn(mine, own, "What's the focus?", [
		{ text: "1. **Ship the pilot**\n2. Hire one engineer\n\nSave these?" },
	]);
	await runSettledTurn(
		mine,
		own,
		"Yes, but hire two engineers.",
		[{ code: save(LINES) }, { text: "Saved." }],
		{ conversationId: drafted.conversationId },
	);
	expect(await cards(drafted.conversationId)).toEqual([]);

	const privatePrompt = await prompt(mine, own);
	expect(privatePrompt).toContain("Hire two engineers");
	expect(privatePrompt).toContain("confirmed these on");
	const sharedPrompt = await prompt(shared, team);
	expect(sharedPrompt).toContain("Other people can open this chat");
	expect(sharedPrompt).not.toContain("Hire two engineers");

	// Added from a shared chat, never replaced, and the answer names no others.
	const offered = await runSettledTurn(shared, team, "I must fix billing.", [
		{ text: "Save “Fix billing” as a priority?" },
	]);
	await runSettledTurn(
		shared,
		team,
		"Yes",
		[{ code: save("Fix billing") }, { text: "Saved." }],
		{ conversationId: offered.conversationId },
	);
	expect(
		JSON.stringify(
			await conversationEvents(shared, team, offered.conversationId),
		),
	).not.toContain("Ship the pilot");
	const both = await prompt(mine, own);
	expect(both).toContain("Hire two engineers");
	expect(both).toContain("Fix billing");

	// Saved again on its own, a line keeps the others; only replace drops them.
	const again = await runSettledTurn(mine, own, "Billing comes first.", [
		{ text: "Save “Fix billing” as a priority?" },
	]);
	const answer = (code: string) =>
		runSettledTurn(mine, own, "Yes", [{ code }, { text: "Fix billing" }], {
			conversationId: again.conversationId,
		});
	await answer(save("Fix billing"));
	const kept = await prompt(mine, own);
	expect(kept).toContain("Fix billing\nShip the pilot\nHire two engineers");
	await answer(save("Fix billing", true));
	const replaced = await prompt(mine, own);
	expect(replaced).toContain("Fix billing");
	expect(replaced).not.toContain("Ship the pilot");
	expect(await cards(again.conversationId)).toEqual([]);
	const back = await runSettledTurn(mine, own, "Put them back.", [
		{ text: LINES },
	]);
	await runSettledTurn(
		mine,
		own,
		"Yes",
		[{ code: save(LINES, true) }, { text: "Saved." }],
		{ conversationId: back.conversationId },
	);

	// Read back on request, and only where nobody else reads the chat.
	const READ = `export default async ({person}) => person.priorities().catch(e => e.message)`;
	const read = async (ws: Stub, scope: WorkspaceScope) => {
		const { conversationId } = await runCode(ws, scope, "Read them.", READ);
		return JSON.stringify(await conversationEvents(ws, scope, conversationId));
	};
	expect(await read(mine, own)).toContain("Hire two engineers");
	const refused = await read(shared, team);
	expect(refused).toContain("only in a chat nobody else can open");
	expect(refused).not.toContain("Hire two engineers");

	// Area goals: every area in the private chat, only linked ones elsewhere.
	await fixtureSql(
		"INSERT INTO projects (id, org_id, key, name, description, created_at, updated_at) VALUES (?, ?, 'BIL', 'Billing', 'Area: standing work. Goal: Every run is metered.', ?, ?)",
		crypto.randomUUID(),
		organizationId,
		"2026-11-07T10:00:00.000Z",
		"2026-11-07T10:00:00.000Z",
	).run();
	const goals = async (ws: Stub, scope: WorkspaceScope) => {
		const { conversationId } = await runCode(
			ws,
			scope,
			"What are the area goals?",
			"export default async ({work}) => work.listGoals()",
		);
		return JSON.stringify(await conversationEvents(ws, scope, conversationId));
	};
	const privateGoals = await goals(mine, own);
	expect(privateGoals).toContain("Every run is metered.");
	expect(privateGoals).not.toContain("standing work");
	expect(await goals(shared, team)).not.toContain("Every run is metered.");

	// An organization tedi does not learn from a reply that repeats them.
	const learned = async (reply: string) => {
		await fixtureSql(
			"INSERT INTO tedis (id, organization_id, name, slug, status, scope, isolate_agent_id) VALUES (?, ?, 'Guest', ?, 'active', 'organization', ?) ON CONFLICT DO NOTHING",
			`tedi-${organizationId}`,
			organizationId,
			`guest-${organizationId}`,
			`tedi-${organizationId}`,
		).run();
		const { conversationId } = await runSettledTurn(
			mine,
			own,
			"What's the focus?",
			[{ text: reply }],
			{ tediId: `tedi-${organizationId}` },
		);
		const stub = durableObjectStubByName(
			testEnv.TEDI_AGENT,
			testEnv,
			`tedi-${organizationId}`,
		) as unknown as {
			guestCalls(): Promise<
				Array<{ method: string; input: { conversationId?: string } }>
			>;
		};
		await new Promise((resolve) => setTimeout(resolve, 500));
		return (await stub.guestCalls()).some(
			(call) =>
				call.method === "guestTurnLearn" &&
				call.input.conversationId === conversationId,
		);
	};
	expect(await learned("Nothing special today.")).toBe(true);
	expect(await learned("First: ship the pilot.")).toBe(false);

	// Removing them all waits on a card, and the next read finds none.
	const removal = await runSettledTurn(mine, own, "Remove my priorities.", [
		{ code: save("", true) },
		{ text: "Waiting for you." },
	]);
	const [remove] = await cards(removal.conversationId);
	await mine.decideApproval(own, {
		approvalId: remove!.approvalId,
		decision: "approve",
		by: "u1",
	});
	await vi.waitFor(async () =>
		expect(await read(mine, own)).toContain('\\"status\\":\\"none'),
	);
}, 60_000);

test("personal memory is read only in a workspace nobody but the sender can open", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	const READ = `export default async ({person}) => person.memory({ query: "summaries" }).catch(e => e.message)`;
	const ask = async () => {
		const { turnId, conversationId } = await runCode(
			ws,
			own,
			"What do you remember about me?",
			READ,
		);
		return JSON.stringify(await ws.readEvents(own, { conversationId }));
	};
	// The organization can open this workspace: nothing is read.
	expect(await ask()).toContain("Personal memory can be read only");
	expect(await ws.readPersonCalls(own)).toEqual([]);

	await privateTo(own, "u1");
	expect(await ask()).toContain("<<<external_personal_memory>>>");
	expect(await ws.readPersonCalls(own)).toEqual([
		{ ...own, userId: "u1", query: "summaries" },
	]);
});

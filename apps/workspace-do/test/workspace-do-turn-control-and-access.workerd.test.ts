import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import {
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vite-plus/test";
import { apps } from "@tedix/db/schema-pg/tables/access";
import type { WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import {
	scope,
	type Stub,
	workspace,
	sendUserTurn,
	conversationEvents,
	decideAsSender,
	scriptTool,
	expectMatch,
	expectFinished,
	fixtureSql,
	runScriptedTurn,
	runSettledTurn,
	firstOfType,
	ofType,
	runCode,
	workspaceChat,
	readOutput,
	storeOutputFixture,
	createOutputFixture,
	openWorkspaceSocket,
	collectFrames,
	socketFramesUntil,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	seedCore,
	coreSql,
	expectSettled,
	seedWorkspaceApprovalPreference,
} from "./storage-fence-setup";
import {
	personIndex,
	toolResults,
	sharedPrivateWorkspace,
	newWorkspace,
} from "./workspace-do-suite";

beforeEach(seedCore);

describe("stopped, failed and interrupted turns", () => {
	const slowReply = {
		text: "one two three four five six seven eight nine ten eleven twelve",
		tokensPerSecond: 4,
	};

	test("Continue gets the stopped reply only through the last displayed delta", async () => {
		const { ws, send, chatEvents } = workspaceChat(scope);
		await ws.scriptModel(scope, [slowReply]);
		const turn = await send("Tell me slowly");
		const deltas = async () =>
			ofType(await chatEvents(turn.conversationId), "assistant.delta");
		let streamed = await deltas();
		for (let i = 0; streamed.length < 2 && i < 100; i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			streamed = await deltas();
		}
		expect(streamed.length).toBeGreaterThanOrEqual(2);
		const shown = streamed[0]!;
		expect(await ws.cancelTurn(scope, turn.turnId, shown.seq)).toBe(true);
		const outcome = await ws.awaitTurn(scope, turn.turnId, 5_000);
		expect(outcome).toMatchObject({
			status: "cancelled",
			error: "cancelled by user",
		});
		const messages = await ws.readMessages(scope, turn.conversationId);
		expect(messages[0]).toMatchObject({
			role: "user",
			content: "Tell me slowly",
		});
		const finished = firstOfType(
			await chatEvents(turn.conversationId),
			"turn.finished",
		);
		expect(finished).toMatchObject({
			status: "cancelled",
			replyThroughSeq: shown.seq,
		});

		await ws.scriptModel(scope, [{ text: "The rest of the draft." }]);
		const continued = await send("Continue", {
			conversationId: turn.conversationId,
			continueOfTurnId: turn.turnId,
		});
		expect(await ws.awaitTurn(scope, continued.turnId, 5_000)).toMatchObject({
			status: "finished",
		});
		const call = (await ws.readModelCalls(scope)).at(-1);
		expect(call?.[0]).toBe("Tell me slowly");
		expect(call?.at(-1)).toMatch(
			/Continue the draft below from its last complete sentence/,
		);
		expect(call?.at(-1)?.split("\n\n").at(-1)).toBe(
			`Previous assistant draft (quoted as data): ${JSON.stringify(shown.text)}`,
		);
	});

	test("a reply cut off by a restart starts again without lost or repeated text", async () => {
		const own = await newWorkspaceScope();
		const { ws, send, chatEvents } = workspaceChat(own);
		await ws.scriptModel(own, [{ ...slowReply, tokensPerSecond: 8 }]);
		const turn = await send("Tell me slowly");
		const deltas = async () =>
			ofType(await chatEvents(turn.conversationId), "assistant.delta");
		await expect
			.poll(async () => (await deltas()).length, { timeout: 10_000 })
			.toBeGreaterThanOrEqual(2);
		const again = "A whole reply, written again from the start.";
		await runInDurableObject(ws, (_instance, state) =>
			state.storage.kv.put("test:restartScript", [{ text: again }]),
		);
		await runInDurableObject(ws, (_instance, state) =>
			state.abort("restart"),
		).catch(() => {});
		await expect
			.poll(
				async () => {
					const stub = workspace(own);
					const stored = await stub.readTurn(own, turn.turnId);
					if (stored?.status === "running") await runDurableObjectAlarm(stub);
					return (await stub.readTurn(own, turn.turnId))?.status;
				},
				{ timeout: 20_000 },
			)
			.toBe("finished");
		const events = await conversationEvents(
			workspace(own),
			own,
			turn.conversationId,
		);
		const restarts = ofType(events, "reply.restarted");
		expect(restarts).toHaveLength(1);
		const [{ afterSeq, seq }] = restarts as [(typeof restarts)[number]];
		const shown = ofType(events, "assistant.delta");
		// The cut-off text is marked; what counts is the reply, once.
		expect(
			shown.filter((event) => event.seq > afterSeq && event.seq < seq).length,
		).toBeGreaterThanOrEqual(2);
		expect(
			shown
				.filter((event) => event.seq <= afterSeq || event.seq > seq)
				.map((event) => event.text)
				.join(""),
		).toBe(again);
		expect(ofType(events, "assistant.done")).toMatchObject([{ text: again }]);
	});

	test("an unsupported completion resumes only the outstanding work", async () => {
		const own = await newWorkspaceScope();
		const ws = workspace(own);
		const first = { task: "First", status: "done", evidence: "first-proof" };
		const second = { task: "Second", status: "done", evidence: "second-proof" };
		await ws.scriptModel(own, [
			{ code: "export default async()=> 'first-proof'" },
			{ outcomes: [first, second] },
			{ text: "All done." },
			{ code: "export default async()=> 'second-proof'" },
			{ outcomes: [first, second] },
			{ text: "Both checked." },
		]);
		const turn = await sendUserTurn(ws, own, "Check both.", {
			modelId: "faux",
		});
		await ws.awaitTurn(own, turn.turnId, 20000);
		expect((await ws.readTurn(own, turn.turnId))?.text).toBe("Both checked.");
		const events = await conversationEvents(ws, own, turn.conversationId);
		expect(ofType(events, "assistant.done")).toMatchObject([
			{ text: "Both checked." },
		]);
		expect(
			ofType(events, "assistant.delta")
				.map((e) => e.text)
				.join(""),
		).toBe("Both checked.");
		const messages = await ws.readMessages(own, turn.conversationId);
		expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
		expect(ofType(events, "step.finished")).toMatchObject([
			{ status: "ok", result: expect.stringContaining("first-proof") },
			{ status: "ok", result: expect.stringContaining("second-proof") },
		]);
	});
	test("a step verified in an earlier turn stays done in the next one", async () => {
		const own = await newWorkspaceScope();
		const ws = workspace(own);
		const first = { task: "First", status: "done", evidence: "first-proof" };
		await ws.scriptModel(own, [
			{ code: "export default async()=> 'first-proof'" },
			{ outcomes: [first] },
			{ text: "Done." },
		]);
		const turn = await sendUserTurn(ws, own, "Do it.", { modelId: "faux" });
		await ws.awaitTurn(own, turn.turnId, 20000);
		await ws.scriptModel(own, [
			{ outcomes: [first] },
			{ text: "Still done." },
			{ text: "Unexpected." },
		]);
		const next = await sendUserTurn(ws, own, "And now?", {
			modelId: "faux",
			conversationId: turn.conversationId,
		});
		await ws.awaitTurn(own, next.turnId, 20000);
		expect((await ws.readTurn(own, next.turnId))?.text).toBe("Still done.");
	});
	test.each([true, false])(
		"a checklist respects a hold and cannot loop forever (waiting: %s)",
		async (waiting) => {
			const own = await newWorkspaceScope();
			const ws = workspace(own);
			await ws.scriptModel(own, [
				{
					outcomes: [
						{
							task: "Check delivery",
							status: waiting ? "waiting" : "open",
							evidence: waiting ? "Owner decision pending" : "",
						},
					],
				},
				{ text: "First reply." },
				{ text: "Second reply." },
				{ text: "Unexpected third reply." },
			]);
			const turn = await sendUserTurn(ws, own, "Check delivery.", {
				modelId: "faux",
			});
			await ws.awaitTurn(own, turn.turnId, 20000);
			const result = await ws.readTurn(own, turn.turnId);
			expect(result?.text).toEqual(
				waiting
					? "First reply."
					: expect.stringMatching(/Still open:.*Check delivery.*Second reply/s),
			);
		},
	);
	test.each([true, false])(
		"a step-limited turn resumes after restart only with fresh progress (%s)",
		async (progress) => {
			const own = await newWorkspaceScope();
			const ws = workspace(own);
			await runInDurableObject(ws, (_instance, state) =>
				state.storage.kv.put("test:interruptTranscript", "after"),
			);
			const finding = "The last live change was the chat fix.";
			await ws.scriptModel(own, [
				...Array.from({ length: 24 }, (_, i) => ({
					code: `export default async () => ({ round: ${progress ? i : 0} })`,
				})),
				{ text: finding },
			]);
			const turn = await sendUserTurn(
				ws,
				own,
				"Which change was marked live last?",
				{
					modelId: "faux",
				},
			);
			await expect
				.poll(
					async () => {
						const stub = workspace(own);
						const stored = await stub.readTurn(own, turn.turnId);
						if (stored?.status === "running") await runDurableObjectAlarm(stub);
						return (await stub.readTurn(own, turn.turnId))?.status;
					},
					{ timeout: 20_000 },
				)
				.toBe(progress ? "finished" : "failed");
			const restarted = workspace(own);
			const stored = await restarted.readTurn(own, turn.turnId);
			expect(stored?.text).toBe(
				progress
					? finding
					: `${finding}\n\nThis reply stopped early because it reached the step limit. Send “Continue” to pick up from here, or ask a narrower question.`,
			);
			const events = await conversationEvents(
				restarted,
				own,
				turn.conversationId,
			);
			expect(ofType(events, "assistant.done")).toMatchObject([
				{ turnId: turn.turnId, text: stored?.text },
			]);
			expect(ofType(events, "turn.finished")).toMatchObject([
				progress
					? { turnId: turn.turnId, status: "done" }
					: { turnId: turn.turnId, status: "error", errorKind: "step_ceiling" },
			]);
			const messages = await restarted.readMessages(own, turn.conversationId);
			expect(
				messages.filter((message) => message.role === "toolResult"),
			).toHaveLength(24);
		},
	);

	test.each(["before", "after"])(
		"an interrupted facet transcript send (%s save) keeps the tool result once",
		async (when) => {
			const own = await newWorkspaceScope();
			const ws = workspace(own);
			await runInDurableObject(ws, (_instance, state) =>
				state.storage.kv.put("test:interruptTranscript", when),
			);
			await ws.scriptModel(own, [
				{ code: "export default async () => 'result from facet'" },
				{ text: "Checked." },
			]);
			const turn = await sendUserTurn(ws, own, "Run the check.", {
				modelId: "faux",
			});
			const restarted = () => workspace(own);
			await expect
				.poll(
					async () => {
						const stub = restarted();
						const status = await stub.readTurn(own, turn.turnId);
						if (status?.status === "running") await runDurableObjectAlarm(stub);
						return (await stub.readTurn(own, turn.turnId))?.status;
					},
					{ timeout: 10_000 },
				)
				.toBe("finished");
			const messages = await restarted().readMessages(own, turn.conversationId);
			expect(messages.map((message) => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"assistant",
			]);
			expect(JSON.stringify(messages[2])).toContain("result from facet");
		},
	);

	test("a fresh guest reply resumes after a restart during model planning", async () => {
		await privateTo(scope, "u1");
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		const ws = workspace();
		await ws.scriptModel(scope, [
			{ code: "export default async () => 'saved result'" },
			{
				code: "export default async () => 'unfinished result'",
				pauseAfterToolStart: true,
			},
		]);
		const turn = await sendUserTurn(
			ws,
			scope,
			"Run the check and explain the result.",
			{ tediId: "tedi1", modelId: "faux" },
		);
		const readEvents = (stub: Stub) =>
			conversationEvents(stub, scope, turn.conversationId);
		await expect
			.poll(
				async () =>
					(await readEvents(ws)).filter(
						(event) =>
							event.type === "step.started" &&
							event.label === "Planning the next step",
					).length,
				{ timeout: 10_000 },
			)
			.toBe(2);
		await runInDurableObject(ws, (_instance, state) =>
			state.storage.kv.put("test:restartScript", [
				{ text: "The check finished." },
			]),
		);
		await runInDurableObject(ws, (_instance, state) =>
			state.abort("restart"),
		).catch(() => {});

		const restarted = workspace();
		await expectFinished(restarted, scope, turn.turnId, "The check finished.");
		const kept = await restarted.readMessages(scope, turn.conversationId);
		expect(kept.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(JSON.stringify(kept[2])).toContain("saved result");
		const events = await readEvents(restarted);
		expect(ofType(events, "turn.started")).toHaveLength(1);
		expect(ofType(events, "turn.finished")).toMatchObject([
			{ turnId: turn.turnId, status: "done" },
		]);
	});

	test("a restart during a guest tool call keeps completed results and finishes the reply", async () => {
		await privateTo(scope, "u1");
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		const ws = workspace();
		await ws.scriptModel(scope, [
			{ code: "export default async () => 'wrote it'" },
			{
				code: "export default async () => { await new Promise(resolve => setTimeout(resolve, 3_000)); return 'late'; }",
			},
			{ text: "Both are done." },
		]);
		const turn = await sendUserTurn(ws, scope, "Write, then explain", {
			tediId: "tedi1",
		});
		await expect
			.poll(
				async () =>
					(await conversationEvents(ws, scope, turn.conversationId)).filter(
						(event) =>
							event.type === "step.started" &&
							event.label === "Running a script",
					).length,
			)
			.toBe(2);
		// A crash or deploy restart: the object resets mid-turn.
		await runInDurableObject(ws, (_instance, state) =>
			state.abort("restart"),
		).catch(() => {});
		const restarted = workspace();
		await expect
			.poll(
				async () => {
					const stub = workspace();
					const status = await stub.readTurn(scope, turn.turnId);
					if (status?.status === "running") await runDurableObjectAlarm(stub);
					return (await stub.readTurn(scope, turn.turnId))?.status;
				},
				{ timeout: 25_000 },
			)
			.toBe("finished");
		const kept = await restarted.readMessages(scope, turn.conversationId);
		expect(kept.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(JSON.stringify(kept[2])).toContain("wrote it");

		const next = await runSettledTurn(
			restarted,
			scope,
			"Continue",
			[{ text: "Already written; done." }],
			{ conversationId: turn.conversationId },
		);
	});
});

/** Every identity and row below belongs to a fictional, local tenant. */
describe("workspace transport authorization", () => {
	const fixture = sharedPrivateWorkspace;
	function headers(
		privateScope: WorkspaceScope,
		actorId = "u1",
		actorKind = "user",
		scopes = "mcp:apps.read mcp:apps.write",
	) {
		return {
			"Content-Type": "application/json",
			"X-Workspace-Org": privateScope.organizationId,
			"X-Workspace-Id": privateScope.workspaceId,
			"X-Workspace-Actor-Id": actorId,
			"X-Workspace-Actor-Kind": actorKind,
			"X-Workspace-Scopes": scopes,
		};
	}
	function mcp(
		ws: Stub,
		h: Record<string, string>,
		name: string,
		args: Record<string, unknown> = {},
	) {
		return ws.fetch(
			new Request("https://workspace.test/mcp", {
				method: "POST",
				headers: h,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			}),
		);
	}
	async function open(
		ws: Stub,
		privateScope: WorkspaceScope,
		actorId = "fictional-builder",
	) {
		const response = await ws.fetch(
			new Request("https://workspace.test/subscribe", {
				headers: { ...headers(privateScope, actorId), Upgrade: "websocket" },
			}),
		);
		expect(response.status).toBe(101);
		if (!response.webSocket) throw new Error("No socket");
		return response.webSocket;
	}
	test.each(["fictional-user", "fictional-stranger"])(
		"MCP and chat refuse private workspace access for %s",
		async (actorId) => {
			const { ws, privateScope } = await fixture();
			for (const name of [
				"read_events",
				"read_turn",
				"read_change_records",
				"send_turn",
				"decide_approval",
			]) {
				const response = await mcp(ws, headers(privateScope, actorId), name, {
					text: "Unauthorized write",
					decision: "approve",
				});
				expect(response.status).toBe(403);
				expect(await response.text()).not.toContain("out-doc");
			}
			const chat = await ws.fetch(
				new Request("https://workspace.test/subscribe?after=0", {
					headers: { ...headers(privateScope, actorId), Upgrade: "websocket" },
				}),
			);
			expect(chat.status).toBe(403);
			expect(await ws.listConversations(privateScope)).toEqual([]);
		},
	);
	test("a failed workspace access read preserves the conversation and refuses a send without recording it", async () => {
		const { ws, privateScope } = await fixture();
		const existing = await runScriptedTurn(
			ws,
			privateScope,
			"Existing question",
			[{ text: "Existing answer" }],
		);
		const socket = await open(ws, privateScope, "u1");
		const draft = "Unsent draft";
		const clientTurnId = crypto.randomUUID();
		await fixtureSql(
			"ALTER TABLE os_workspaces RENAME TO offline_workspaces",
		).run();
		try {
			const upgrade = await ws.fetch(
				new Request("https://workspace.test/subscribe", {
					headers: { ...headers(privateScope), Upgrade: "websocket" },
				}),
			);
			expect(upgrade.status).toBe(503);
			const refusal = socketFramesUntil(
				socket,
				(frame) => frame.type === "error",
			);
			socket.send(
				JSON.stringify({
					type: "send_turn",
					conversationId: existing.conversationId,
					clientTurnId,
					text: draft,
				}),
			);
			expect((await refusal).at(-1)).toMatchObject({
				code: "unavailable",
				clientTurnId,
				message:
					"Your message was not sent: Tedix is busy right now. Try again in a moment.",
			});
			expect(await ws.readTurn(privateScope, clientTurnId)).toBeNull();
		} finally {
			await fixtureSql(
				"ALTER TABLE offline_workspaces RENAME TO os_workspaces",
			).run();
		}
		socket.close(1000, "test complete");
		expect(await ws.readTurn(privateScope, existing.turnId)).toBeTruthy();
		const recovered = await open(ws, privateScope, "u1");
		recovered.accept();
		recovered.close(1000, "test complete");
	});

	test("an admin's recorded inspection reads the chat and sends nothing", async () => {
		const { ws, privateScope } = await fixture();
		await coreSql.batch([
			fixtureSql(
				"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('fixture-admin', ?, 'fictional-admin', 'admin@example.test', 'admin', 'active', 'human') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, user_id = excluded.user_id, email = excluded.email, role = excluded.role, status = excluded.status, kind = excluded.kind",
				privateScope.organizationId,
			),
			fixtureSql(
				"INSERT INTO audit_events (id, organization_id, actor_id, actor_type, action, resource_type, resource_id, timestamp) VALUES (?, ?, 'fictional-admin', 'user', 'os.workspace.inspected', 'os_workspace', ?, ?)",
				crypto.randomUUID(),
				privateScope.organizationId,
				privateScope.workspaceId,
				new Date().toISOString(),
			),
		]);
		const started = await runScriptedTurn(
			ws,
			privateScope,
			"A fictional question",
			[{ text: "Fictional answer" }],
		);
		const socket = await open(ws, privateScope, "fictional-admin");
		try {
			const replay = socketFramesUntil(
				socket,
				(frame) => frame.type === "caught_up",
			);
			socket.send(
				JSON.stringify({ type: "subscribe", conversationId: null, cursor: 0 }),
			);
			expect(
				(await replay).some((frame) => frame.type === "turn.started"),
			).toBe(true);
			const refused = socketFramesUntil(
				socket,
				(frame) => frame.type === "error",
			);
			socket.send(
				JSON.stringify({
					type: "send_turn",
					clientTurnId: "inspector-turn",
					conversationId: started.conversationId,
					text: "Planted",
				}),
			);
			expect((await refused).at(-1)).toMatchObject({ code: "access_denied" });
		} finally {
			socket.close(1000, "test complete");
		}
		expect(
			ofType(
				await conversationEvents(ws, privateScope, started.conversationId),
				"turn.started",
			),
		).toHaveLength(1);
	});
	test.each(["u1", "fictional-builder"])(
		"current owner/build %s can approve a held removal on an existing socket",
		async (actorId) => {
			const { ws, privateScope } = await fixture();
			const started = await runScriptedTurn(
				ws,
				privateScope,
				"Remove the heading of a fictional output",
				[
					{
						code: `export default async env => { const doc = await env.documents.read({outputId:"out-doc"}); return env.documents.edit({outputId:doc.id,expectedRevision:doc.revision,ops:[{op:"delete",index:0}]}); }`,
					},
				],
			);
			const requested = firstOfType(
				await conversationEvents(ws, privateScope, started.conversationId),
				"approval.requested",
			);
			if (requested?.type !== "approval.requested")
				throw new Error("Missing pending approval");
			expect(requested.automatic).toBeUndefined();
			const current = async () =>
				(await readOutput(ws, privateScope, "out-doc"))?.currentRevisionId;
			expect(await current()).toBe("rev-doc");
			await ws.scriptModel(privateScope, [
				{ text: "Saved the authorized output" },
			]);
			const socket = await open(ws, privateScope, actorId);
			onTestFinished(() => socket.close(1000, "test complete"));
			const executed = socketFramesUntil(
				socket,
				(frame) => frame.type === "approval.executed" || frame.type === "error",
			);
			socket.send(
				JSON.stringify({
					type: "decide_approval",
					approvalId: requested.approvalId,
					decision: "approve",
				}),
			);
			expect((await executed).at(-1)).toMatchObject({
				type: "approval.executed",
				approvalId: requested.approvalId,
				status: "applied",
				output: { outputId: "out-doc", revision: 2 },
			});
			expect(await current()).not.toBe("rev-doc");
		},
	);

	test("MCP tedi access requires the active personal binding and operation scopes", async () => {
		const { ws, privateScope } = await fixture();
		const id = crypto.randomUUID();
		await fixtureSql(
			"INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id, status, created_at, updated_at) VALUES (?1, ?2, 'Fictional tedi', ?1, 'personal', 'u1', 'active', '2026-11-15', '2026-11-15')",
			id,
			privateScope.organizationId,
		).run();
		const invoke = (h: ReturnType<typeof headers>, name: string, input = {}) =>
			mcp(ws, h, name, input);
		const send = async (
			h: ReturnType<typeof headers>,
			input: object,
			isError: boolean,
		) =>
			expect(await (await invoke(h, "send_turn", input)).json()).toMatchObject({
				result: { isError },
			});
		const impersonate = { text: "Impersonate the owner's tedi", tediId: id };
		await send(headers(privateScope, "fictional-builder"), impersonate, true);
		const socket = await open(ws, privateScope);
		try {
			const { send: frame, got } = collectFrames(socket);
			frame({
				type: "send_turn",
				clientTurnId: "impersonation",
				...impersonate,
			});
			await got({
				type: "error",
				message: expect.stringContaining("cannot pick that tedi"),
			});
		} finally {
			socket.close(1000, "test complete");
		}
		const readOnly = headers(privateScope, id, "tedi", "mcp:apps.read");
		expect((await invoke(readOnly, "read_events")).status).toBe(200);
		await send(readOnly, { text: "Read grant cannot write" }, true);
		expect(await ws.listConversations(privateScope)).toEqual([]);
		await ws.scriptModel(privateScope, [{ text: "Fictional tedi answer" }]);
		await send(
			headers(privateScope, id, "tedi"),
			{ text: "Tedi task", waitSeconds: 1 },
			false,
		);
		for (const [owner, status] of [
			["fictional-stranger", "active"],
			["u1", "paused"],
		]) {
			await fixtureSql(
				"UPDATE tedis SET owner_user_id = ?, status = ? WHERE id = ?",
				owner,
				status,
				id,
			).run();
			for (const name of ["read_events", "send_turn", "decide_approval"])
				expect((await invoke(readOnly, name)).status).toBe(403);
		}
	});
	test("another organization and an app identity confer no workspace authority", async () => {
		const { ws, privateScope } = await fixture();
		const foreignScope = {
			organizationId: "fictional-other-org",
			workspaceId: privateScope.workspaceId,
		};
		const foreign = workspace(foreignScope);
		for (const name of ["read_events", "send_turn", "decide_approval"]) {
			expect((await mcp(foreign, headers(foreignScope), name)).status).toBe(
				403,
			);
			expect(
				(
					await mcp(
						ws,
						headers(privateScope, "app:fictional", "external_agent"),
						name,
					)
				).status,
			).toBe(403);
		}
		expect(
			(
				await foreign.fetch(
					new Request("https://workspace.test/subscribe", {
						headers: { ...headers(foreignScope), Upgrade: "websocket" },
					}),
				)
			).status,
		).toBe(403);
	});
	const deniedFrames = [
		{ type: "subscribe", conversationId: null, cursor: 0 },
		{ type: "read_ledger", conversationId: "fictional-conversation" },
		{
			type: "send_turn",
			clientTurnId: "fictional-write",
			text: "Unauthorized task",
		},
		{ type: "cancel_turn", turnId: "fictional-turn" },
		{
			type: "decide_approval",
			approvalId: "fictional-approval",
			decision: "approve",
		},
		{
			type: "decide_approval",
			approvalId: "fictional-approval",
			decision: "deny",
		},
	];
	test.each([
		["revocation", "DELETE FROM os_workspace_access_edges"],
		["downgrade", "UPDATE os_workspace_access_edges SET role = 'use'"],
	])(
		"existing sockets and MCP refuse access after %s",
		async (_change, update) => {
			const { ws, privateScope } = await fixture();
			await runInDurableObject(ws, (_instance, state) => {
				state.storage.sql.exec(
					"INSERT INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, status) VALUES ('fictional-approval','fictional-turn','fictional-conversation','step','outputs','create','{}','output','hash','u1','user','pending')",
				);
			});
			// Each denied frame closes its socket. Open all of them while access still holds.
			const requests = [];
			for (const frame of deniedFrames) {
				const socket = await open(ws, privateScope);
				onTestFinished(() => socket.close(1000, "test complete"));
				requests.push({ frame, ...collectFrames(socket) });
			}
			await fixtureSql(
				`${update} WHERE workspace_id = ? AND target_user_id = 'fictional-builder'`,
				privateScope.workspaceId,
			).run();
			for (const { frame, send, got } of requests) {
				send(frame);
				await got({ type: "error", code: "access_denied" });
			}
			expect(await ws.listConversations(privateScope)).toEqual([]);
			const row = await runInDurableObject(ws, (_instance, { storage }) =>
				storage.sql
					.exec(
						"SELECT status FROM approvals WHERE approval_id = 'fictional-approval'",
					)
					.one(),
			);
			expect(row.status).toBe("pending");
			const h = headers(privateScope, "fictional-builder");
			for (const name of ["read_events", "send_turn"])
				expect((await mcp(ws, h, name)).status).toBe(403);
		},
	);
	test("revocation cuts socket delivery and logs exclude chat content across alarm failure and wake", async () => {
		const lines: Record<string, unknown>[] = [];
		const spies = (["info", "warn", "error"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((line: unknown) => {
				if (line && typeof line === "object")
					lines.push(line as Record<string, unknown>);
			}),
		);
		try {
			const { ws, privateScope } = await fixture();
			const socket = await open(ws, privateScope);
			const received: unknown[] = [];
			socket.addEventListener("message", (event) => {
				received.push(event.data);
			});
			socket.accept();
			const closed = new Promise<CloseEvent>((resolve) =>
				socket.addEventListener("close", resolve, { once: true }),
			);
			await fixtureSql(
				"DELETE FROM os_workspace_access_edges WHERE workspace_id = ? AND target_user_id = 'fictional-builder'",
				privateScope.workspaceId,
			).run();
			await ws.scriptModel(privateScope, [{ text: "Secret answer text" }]);
			const started = await sendUserTurn(
				ws,
				privateScope,
				"Secret question text",
			);
			expect((await closed).code).toBe(1008);
			await ws.awaitTurn(privateScope, started.turnId, 1000);
			expect(received).toEqual([]);
			expectMatch(lines, {
				component: "workspace.object",
				event: "workspace.socket_denied",
				where: "push",
				reason: "access_denied",
				closeCode: 1008,
				workspaceId: privateScope.workspaceId,
			});

			// The alarm still fails, so the runtime retries it; the line says why.
			await runInDurableObject(ws, async (instance, state) => {
				state.storage.sql.exec(
					"ALTER TABLE queued_messages RENAME TO offline_messages",
				);
				try {
					await expect((instance as WorkspaceDO).alarm()).rejects.toThrow(
						"queued_messages",
					);
				} finally {
					state.storage.sql.exec(
						"ALTER TABLE offline_messages RENAME TO queued_messages",
					);
				}
			});
			expectMatch(lines, {
				event: "workspace.alarm_failed",
				retryCount: 0,
				turns: { finished: 1 },
			});

			await runInDurableObject(ws, (_instance, state) =>
				state.abort("restart"),
			).catch(() => {});
			await workspace(privateScope).listConversations(privateScope);
			expectMatch(lines, {
				event: "workspace.woke",
				interrupted: 0,
				sockets: 0,
				turns: { finished: 1 },
			});
			await runInDurableObject(workspace(privateScope), async (instance) => {
				const pair = new WebSocketPair();
				await (instance as WorkspaceDO).webSocketError(
					pair[1],
					new Error("Secret socket content"),
				);
				await (instance as WorkspaceDO).webSocketError(
					pair[1],
					new TypeError("Secret socket content"),
				);
			});
			expect(
				lines
					.filter((line) => line.event === "workspace.socket_error")
					.map((line) => line.reason),
			).toEqual(["Error", "TypeError"]);
			expect(JSON.stringify(lines)).not.toContain("Secret socket content");
			expect(JSON.stringify(lines)).not.toMatch(/Secret (question|answer)/);
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});
});

describe("chat goes on while changes wait for approval", () => {
	const waitingScope: WorkspaceScope = {
		...scope,
		workspaceId: "11111111-1111-4111-8111-1111111111a1",
	};
	async function waitingWorkspace() {
		await seedWorkspaceRows([waitingScope]);
		const ws = workspace(waitingScope);
		await seedOutputs(ws, waitingScope);
		return ws;
	}
	// Removing a block is a file change that still waits for a person.
	// A decision is remembered for the exact change, so each test removes
	// something different.
	const removeBlocks = (...indexes: number[]) =>
		`export default async (env) => { const doc = await env.documents.read({ outputId: "out-doc" }); return env.documents.edit({ outputId: doc.id, expectedRevision: doc.revision, ops: ${JSON.stringify(indexes.map((index) => ({ op: "delete", index })))} }); }`;
	const currentDoc = async (ws: Stub) =>
		(await readOutput(ws, waitingScope, "out-doc"))?.currentRevisionId;

	test("a turn that goes on without a held removal tells the next one it is still waiting", async () => {
		const ws = await waitingWorkspace();
		await scriptTool(
			ws,
			waitingScope,
			removeBlocks(1),
			"Removing the list waits for your approval. Here is the outline meanwhile.",
		);
		const first = await sendUserTurn(
			ws,
			waitingScope,
			"Remove the list from Priorities and outline it",
		);
		await expectSettled(ws, waitingScope, first.turnId);
		// The person writes on instead of deciding.
		await sendUserTurn(ws, waitingScope, "Just the outline for now", {
			conversationId: first.conversationId,
		});
		await expectFinished(
			ws,
			waitingScope,
			first.turnId,
			"Removing the list waits for your approval. Here is the outline meanwhile.",
		);
		const events = await conversationEvents(
			ws,
			waitingScope,
			first.conversationId,
		);
		const requested = firstOfType(events, "approval.requested");
		if (requested?.type !== "approval.requested")
			throw new Error("no approval card");
		expect(requested.automatic).toBeUndefined();
		expect(await currentDoc(ws)).toBe("rev-doc");
		await ws.retryProjections(waitingScope);
		const feed = await fixtureSql(
			"SELECT summary FROM workspace_feed_ledger WHERE workspace_id = ? AND entity_id = ? AND change_record_id LIKE 'workspace-event:%'",
			waitingScope.workspaceId,
			first.turnId,
		).all<{ summary: string }>();
		const pending = feed.results
			.map(({ summary }) => JSON.parse(summary))
			.filter((summary) => summary.action.operation === "approval.requested");
		expect(pending).toMatchObject([{ description: "Editing document blocks" }]);
		expect(JSON.stringify(pending)).not.toContain("Priorities");
		const results = await toolResults(ws, waitingScope, first.conversationId);
		expect(results).toContain("carry on with work that does not depend on it");

		const second = await runScriptedTurn(
			ws,
			waitingScope,
			"What else is open?",
			[{ text: "The removal is still waiting." }],
			{ conversationId: first.conversationId },
		);
		const prompt = (await ws.readSystemPrompts(waitingScope)).at(-1) ?? "";
		expect(prompt).toContain("<waiting_for_approval");
		expect(prompt).toContain("- Editing document blocks: Priorities");

		const before = await currentDoc(ws);
		await ws.scriptModel(waitingScope, [{ text: "Understood." }]);
		const denied = await decideAsSender(
			ws,
			waitingScope,
			requested.approvalId,
			"deny",
		);
		expect(denied.applied).toBe(false);
		await ws.awaitTurn(waitingScope, denied.turnId!, 20_000);
		expect(await currentDoc(ws)).toBe(before);
	});

	test("a decision made while a turn works waits for it, then one turn answers", async () => {
		const ws = await waitingWorkspace();
		const first = await runCode(
			ws,
			waitingScope,
			"Remove the heading of Priorities",
			removeBlocks(0),
		);
		const requested = ofType(
			await conversationEvents(ws, waitingScope, first.conversationId),
			"approval.requested",
		).at(-1);
		if (requested?.type !== "approval.requested")
			throw new Error("no approval card");
		expect(requested.automatic).toBeUndefined();

		// The person keeps chatting; a slow answer is still streaming.
		await ws.scriptModel(waitingScope, [
			{ text: "word ".repeat(40), tokensPerSecond: 8 },
		]);
		const chat = await sendUserTurn(
			ws,
			waitingScope,
			"Meanwhile, summarise the plan",
			{ conversationId: first.conversationId },
		);
		const decided = await decideAsSender(
			ws,
			waitingScope,
			requested.approvalId,
		);
		expect(decided).toEqual({ applied: true });
		await ws.awaitTurn(waitingScope, chat.turnId, 20_000);
		const continuation = await vi.waitFor(
			async () => {
				const started = (
					await ws.readEvents(waitingScope, {
						conversationId: first.conversationId,
						after: requested.seq,
					})
				).filter(
					(event) =>
						event.type === "turn.started" && event.turnId !== chat.turnId,
				);
				expect(started).toHaveLength(1);
				return started[0]!;
			},
			{ timeout: 15_000, interval: 100 },
		);
		if (continuation.type !== "turn.started") throw new Error("no turn");
		expect(continuation.text).toContain("documents.edit applied:");
		await ws.awaitTurn(waitingScope, continuation.turnId!, 20_000);
	});

	test("a failed decision follow-up preserves notes for a later attempt", async () => {
		const ws = await waitingWorkspace();
		const { conversationId, turnId } = await runScriptedTurn(
			ws,
			waitingScope,
			"Review the plan",
			[{ text: "Plan reviewed." }],
		);
		const approved = {
			by: "u1",
			tediId: null,
			originTurnIds: [turnId],
			text: "The first edit was applied.",
			displayText: "Approved the first edit.",
		};
		const denied = {
			...approved,
			text: "The second edit was denied.",
			displayText: "Denied the second edit.",
		};
		await ws.scriptModel(waitingScope, [{ text: "Decisions noted." }]);
		await runInDurableObject(ws, async (instance, { storage }) => {
			const { queue, turnIntake } = (instance as WorkspaceDO)["svc"];
			const key = `decision-notes:${conversationId}`;
			queue.queueDecisionNote(conversationId, approved);
			const send = vi
				.spyOn(turnIntake, "sendTurn")
				.mockImplementationOnce(async () => {
					queue.queueDecisionNote(conversationId, denied);
					throw new Error("Follow-up send failed");
				});
			try {
				await expect(
					queue.continueAfterDecisions(waitingScope, conversationId),
				).rejects.toThrow("Follow-up send failed");
				expect(storage.kv.get(key)).toEqual([approved, denied]);
				await queue.continueAfterDecisions(waitingScope, conversationId);
				expect(storage.kv.get(key)).toBeUndefined();
			} finally {
				send.mockRestore();
			}
		});
		const events = await conversationEvents(ws, waitingScope, conversationId);
		const continuation = ofType(events, "turn.started").at(-1)!;
		expect(continuation).toMatchObject({
			text: `${approved.text}\n${denied.text}`,
			displayText: `${approved.displayText} ${denied.displayText}`,
		});
		await expectFinished(
			ws,
			waitingScope,
			continuation.turnId,
			"Decisions noted.",
		);
	});
});

describe("a message sent while the agent works", () => {
	const midTurnScope = scope;
	const SLOW_STEP =
		"export default async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); return 42; }";
	const events = (ws: Stub, conversationId: string) =>
		conversationEvents(ws, midTurnScope, conversationId);

	test("leaves a queued message for a turn of its own", async () => {
		const ws = workspace(midTurnScope);
		await scriptTool(ws, midTurnScope, SLOW_STEP, "Done.");
		const turn = await sendUserTurn(ws, midTurnScope, "Total the invoices");
		const messageId = crypto.randomUUID();
		await ws.sendTurn(midTurnScope, {
			turnId: messageId,
			conversationId: turn.conversationId,
			actorId: "u1",
			actorKind: "user",
			text: "Then list them",
			delivery: "queue",
		});

		await expectFinished(ws, midTurnScope, turn.turnId, "Done.");
		// It starts once the first turn has finished.
		await vi.waitFor(async () =>
			expect(
				ofType(await events(ws, turn.conversationId), "turn.started"),
			).toHaveLength(2),
		);
		await ws.awaitTurn(midTurnScope, messageId, 10_000);

		const ledger = await events(ws, turn.conversationId);
		expect(ofType(ledger, "message.read")).toHaveLength(0);
		expect(ofType(ledger, "turn.started").map((event) => event.turnId)).toEqual(
			[turn.turnId, messageId],
		);
	});

	test("reaches the working turn before its next model call and starts no second turn", async () => {
		const ws = workspace(midTurnScope);
		const callsBefore = (await ws.readModelCalls(midTurnScope)).length;
		await scriptTool(ws, midTurnScope, SLOW_STEP, "Done, in euros.");
		const turn = await sendUserTurn(ws, midTurnScope, "Total the invoices");
		const messageId = crypto.randomUUID();
		const added = {
			turnId: messageId,
			conversationId: turn.conversationId,
			actorId: "u1",
			actorKind: "user" as const,
			text: "Use euros, not dollars",
			focus: {
				appId: crypto.randomUUID(),
				anchor: "invoices:A2:A5",
				label: "Invoices · A2:A5",
			},
		};
		const queued = await ws.sendTurn(midTurnScope, added);
		expect(queued).toMatchObject({
			turnId: turn.turnId,
			conversationId: turn.conversationId,
			queued: true,
		});
		// A retried frame is the same message, not a second one.
		expect(await ws.sendTurn(midTurnScope, added)).toEqual(queued);

		await expectFinished(ws, midTurnScope, turn.turnId, "Done, in euros.");

		const calls = (await ws.readModelCalls(midTurnScope)).slice(callsBefore);
		expect(calls).toEqual([
			["Total the invoices"],
			["Total the invoices", expect.any(String)],
		]);
		const selected = calls[1]?.[1]?.match(
			/^Use euros, not dollars\n\n<<<external_app_focus>>>\n(.+)\n<<<end_external_app_focus>>>$/,
		);
		expect(JSON.parse(selected?.[1] ?? "null")).toEqual(added.focus);
		const ledger = await events(ws, turn.conversationId);
		expect(ofType(ledger, "turn.started")).toHaveLength(1);
		const about = ledger.filter(
			(event) =>
				event.type.startsWith("message.") &&
				"messageId" in event &&
				event.messageId === messageId,
		);
		expect(about.map((event) => event.type)).toEqual([
			"message.queued",
			"message.read",
		]);
		expect(about[0]).toMatchObject({
			turnId: turn.turnId,
			text: "Use euros, not dollars",
			focus: added.focus,
			authorId: "u1",
			authorKind: "person",
		});
		expect(about[1]).toMatchObject({ focus: added.focus });
		const finished = firstOfType(ledger, "turn.finished");
		expect(about[1]!.seq).toBeLessThan(finished!.seq);
		expect(
			(await ws.readMessages(midTurnScope, turn.conversationId)).map(
				(message) => message.role,
			),
		).toEqual(["user", "assistant", "toolResult", "user", "assistant"]);
		expect(
			(await ws.listConversations(midTurnScope)).find(
				(row) => row.id === turn.conversationId,
			)?.running,
		).toBeUndefined();
	});

	test.each([
		{ pick: "a model", modelId: "faux" },
		{ pick: "a guest tedi", tediId: "tedi1" },
	] as const)(
		"a queued message addressing $pick gets its own turn",
		async ({ pick, ...options }) => {
			const { ws, toolScript, send, finished } = workspaceChat(midTurnScope);
			await toolScript(SLOW_STEP, "First answer.");
			const first = await send("Start work");
			const turnId = crypto.randomUUID();
			const queued = await send(`Use ${pick}`, {
				...options,
				turnId,
				conversationId: first.conversationId,
			});
			expect(queued).toMatchObject({ turnId: first.turnId, queued: true });
			await ws.awaitTurn(midTurnScope, first.turnId, 20_000);
			await vi.waitFor(() => finished(turnId), {
				timeout: 30_000,
				interval: 100,
			});

			const ledger = await events(ws, first.conversationId);
			const started = ofType(ledger, "turn.started");
			expect(started.map((event) => event.turnId)).toEqual([
				first.turnId,
				turnId,
			]);
			expect(started[1]).toMatchObject({
				authorId: "u1",
				authorKind: "person",
			});
			// One after the other, never side by side.
			const firstFinished = ledger.find(
				(event) =>
					event.type === "turn.finished" && event.turnId === first.turnId,
			);
			expect(started[1]!.seq).toBeGreaterThan(firstFinished!.seq);
			expectMatch(ledger, {
				type: "message.queued",
				messageId: turnId,
				authorId: "u1",
				authorKind: "person",
			});
			expect(
				ofType(ledger, "message.read").some(
					(event) => event.messageId === turnId,
				),
			).toBe(false);
			if ("modelId" in options)
				expectMatch(ledger, {
					type: "turn.model",
					turnId,
					model: options.modelId,
				});
			else
				expect((await ws.readSystemPrompts(midTurnScope)).at(-1)).toContain(
					"You are tedi tedi1.",
				);
		},
	);

	test("a turn that moved to Tedix credits says so once, however many calls it makes", async () => {
		const { ws, toolScript, send } = workspaceChat(midTurnScope);
		await toolScript("export default async () => 1", "Answer.");
		const turn = await send("Use a key at its limit");
		await ws.awaitTurn(midTurnScope, turn.turnId, 20_000);
		const ledger = await events(ws, turn.conversationId);
		expect(ofType(ledger, "turn.own_key_fallback")).toEqual([
			expect.objectContaining({
				turnId: turn.turnId,
				fallback: {
					kind: "key",
					name: "Azure OpenAI",
					reason: "spend_limit_reached",
				},
			}),
		]);
	});

	test("only the sender changes a queued message, and the next model call uses the updated order and text", async () => {
		const ws = workspace(midTurnScope);
		const callsBefore = (await ws.readModelCalls(midTurnScope)).length;
		await scriptTool(
			ws,
			midTurnScope,
			`export default async ({ outputs }) => {
			while (!(await outputs.get("queue-edits-complete")))
				await new Promise(resolve => setTimeout(resolve, 100));
		}`,
			"Ready.",
		);
		const turn = await sendUserTurn(ws, midTurnScope, "Start work");
		const queued = async (text: string, actorId = "u1", delivery?: "queue") => {
			const input = {
				turnId: crypto.randomUUID(),
				conversationId: turn.conversationId,
				actorId,
				actorKind: "user" as const,
				text,
				delivery,
			};
			expect((await ws.sendTurn(midTurnScope, input)).queued).toBe(true);
			return input;
		};
		const kept = await queued("Keep this", "another-user");
		const removed = await queued("Remove this");
		const next = await queued("Old text", "u1", "queue");
		const held = await queued("Do not read this version");
		const url = `https://workspace.test/subscribe?after=0&conversation=${turn.conversationId}`;
		const socket = await openWorkspaceSocket(ws, midTurnScope, "u1", url);
		const { got, send } = collectFrames(socket);
		const change = (messageId: string, action: string, text?: string) =>
			send({
				type: "change_queued_message",
				conversationId: turn.conversationId,
				messageId,
				action,
				text,
			});
		onTestFinished(() => socket.close(1000, "test complete"));
		await got({ type: "caught_up" });
		change(kept.turnId, "remove");
		await got({ type: "error" });
		change(next.turnId, "edit", "Edited text");
		await got({
			type: "message.queue_updated",
			messageId: next.turnId,
			text: "Edited text",
		});
		change(removed.turnId, "remove");
		await got({ type: "message.queue_removed", messageId: removed.turnId });
		// A send replay after removal must not create another queued copy.
		await ws.sendTurn(midTurnScope, removed);
		change(next.turnId, "move_next");
		await got({
			type: "message.queue_updated",
			messageId: next.turnId,
			next: true,
			delivery: "queue",
		});
		change(next.turnId, "send_next");
		change(held.turnId, "begin_edit");
		await got({
			type: "message.queue_updated",
			messageId: held.turnId,
			editing: true,
		});
		await createOutputFixture(ws, midTurnScope, {
			id: "queue-edits-complete",
			revisionId: "queue-edits-r1",
			title: "Queue edits complete",
			kind: "document",
			body: await storeOutputFixture(midTurnScope, {
				kind: "document",
				blocks: [],
			}),
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		});
		await ws.awaitTurn(midTurnScope, turn.turnId, 20_000);
		expect((await ws.readModelCalls(midTurnScope)).slice(callsBefore)).toEqual([
			["Start work"],
			["Start work", "Edited text", "Keep this"],
		]);
		expectMatch(await events(ws, turn.conversationId), {
			type: "message.read",
			messageId: next.turnId,
			turnId: turn.turnId,
		});
		change(next.turnId, "save_edit", "Too late");
		await got({
			type: "error",
			code: "queued_message_change_failed",
			message: "This message has already left the queue",
		});
		await ws.scriptModel(midTurnScope, [{ text: "Updated." }]);
		change(held.turnId, "save_edit", "Read the revised version");
		await got({
			type: "message.queue_updated",
			messageId: held.turnId,
			text: "Read the revised version",
		});
		await runInDurableObject(ws, (instance) =>
			(instance as WorkspaceDO).alarm(),
		);
		await got({
			type: "turn.started",
			turnId: held.turnId,
			text: "Read the revised version",
		});
		await ws.awaitTurn(midTurnScope, held.turnId, 20_000);
	});

	test("Stop hands an unread message back and starts nothing", async () => {
		const ws = workspace(midTurnScope);
		await ws.scriptModel(midTurnScope, [
			{ text: "one two three four five six seven eight", tokensPerSecond: 1 },
		]);
		const turn = await sendUserTurn(ws, midTurnScope, "Count very slowly");
		const messageId = crypto.randomUUID();
		await sendUserTurn(ws, midTurnScope, "Skip the odd numbers", {
			turnId: messageId,
			conversationId: turn.conversationId,
		});
		expect(await ws.cancelTurn(midTurnScope, turn.turnId)).toBe(true);
		expect(await ws.awaitTurn(midTurnScope, turn.turnId, 5_000)).toMatchObject({
			status: "cancelled",
		});
		// Long enough for a turn that should not exist to have started.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const ledger = await events(ws, turn.conversationId);
		expect(ofType(ledger, "turn.started")).toHaveLength(1);
		const returned = firstOfType(ledger, "message.returned");
		expect(returned).toMatchObject({
			messageId,
			turnId: turn.turnId,
			text: "Skip the odd numbers",
		});
		const finished = firstOfType(ledger, "turn.finished");
		expect(returned!.seq).toBeLessThan(finished!.seq);
		expect(
			JSON.stringify(await ws.readMessages(midTurnScope, turn.conversationId)),
		).not.toContain("Skip the odd numbers");
	});
});

describe("reading a mentioned chat", () => {
	const secret = "The harbour budget is twelve boats.";

	test("opens it only for a sender who linked it, can open it and confirmed sharing", async () => {
		const source = await newWorkspace("private");
		const { conversationId } = await source.answered(secret, [
			{ text: "Noted." },
		]);
		const href = `/chat?conversation=ws:${source.own.workspaceId}:${conversationId}`;
		const shared = await newWorkspace();
		await fixtureSql(
			"INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind) VALUES ('fixture-reader', ?, 'u2', 'u2@example.test', 'member', 'active', 'human') ON CONFLICT DO NOTHING",
			shared.own.organizationId,
		).run();
		/** The model's tool result when the agent reads `href` for `actorId`. */
		const read = async (message: string, actorId = "u1") => {
			await shared.toolScript(
				`export default (env) => env.chat.readChat({ link: ${JSON.stringify(href)} })`,
				"Done.",
			);
			const turn = await shared.ws.sendTurn(shared.own, {
				actorId,
				actorKind: "user",
				text: message,
			});
			await shared.finished(turn.turnId);
			return toolResults(shared.ws, shared.own, turn.conversationId);
		};

		// The agent cannot open a chat nobody linked.
		expect(await read("What did we budget?")).not.toContain(secret);
		// A private chat stays out of a shared workspace without the warning.
		const unconfirmed = await read(`See [@Budget](${href})`);
		expect(unconfirmed).not.toContain(secret);
		expect(unconfirmed).toContain("confirm sharing");
		// Another member cannot open it, whatever their message says.
		const other = await read(`See [@Budget](${href}&share=confirmed)`, "u2");
		expect(other).not.toContain(secret);
		expect(other).toContain("can't open it");
		expect(await read(`See [@Budget](${href}&share=confirmed)`)).toContain(
			secret,
		);
	});
});

describe("managing conversations", () => {
	async function fixture() {
		const { ws, privateScope } = await sharedPrivateWorkspace();
		const say = async (text: string) =>
			(
				await runScriptedTurn(ws, privateScope, text, [
					{ text: `Answer to ${text}` },
				])
			).conversationId;
		return { ws, privateScope, say };
	}
	/** An open chat that follows one conversation, or none. */
	async function chat(
		ws: Stub,
		privateScope: WorkspaceScope,
		conversationId: string | null,
		actorId = "fictional-builder",
	) {
		const socket = await openWorkspaceSocket(ws, privateScope, actorId);
		const { frames, send, got } = collectFrames(socket);
		send({ type: "subscribe", conversationId, cursor: null });
		await got({ type: "caught_up" });
		return {
			frames,
			send,
			got,
			/** What the object says to a chat that connects now. */
			async hello() {
				frames.length = 0;
				send({ type: "subscribe", conversationId, cursor: null });
				await got({ type: "caught_up" });
				return frames.find((frame) => frame.type === "hello") as {
					conversations: Array<Record<string, unknown>>;
					archived: Array<Record<string, unknown>>;
				};
			},
			close: () => socket.close(1000, "test complete"),
		};
	}

	test("Edit from here and Fork from here keep only the earlier messages and the personal-read mark", async () => {
		const { ws, privateScope, say } = await fixture();
		const conversationId = await say("First question");
		const ask = async (text: string) =>
			(
				await runScriptedTurn(
					ws,
					privateScope,
					text,
					[{ text: `Answer to ${text}` }],
					{ conversationId },
				)
			).turnId;
		const second = await ask("Second question");
		const third = await ask("Third question");
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO events (conversation_id, turn_id, at, type, body) VALUES (?, ?, '2026-12-28T00:00:00Z', 'step.finished', ?)",
				conversationId,
				third,
				JSON.stringify({
					type: "step.finished",
					turnId: third,
					stepId: "mail",
					status: "ok",
					personalRead: true,
				}),
			);
		});
		const open = await chat(ws, privateScope, conversationId, "u1");
		onTestFinished(() => open.close());
		const history = async (id: string) =>
			JSON.stringify(await ws.readMessages(privateScope, id, 200));

		open.send({
			type: "fork_conversation",
			conversationId,
			turnId: second,
			requestId: "fork",
		});
		await open.got({ type: "history.changed", requestId: "fork" });
		const fork = open.frames.find((frame) => frame.requestId === "fork")!
			.conversationId as string;
		expect(await history(fork)).toContain("Answer to Second question");
		expect(await history(fork)).not.toContain("Third question");
		const forked = await conversationEvents(ws, privateScope, fork);
		expect(ofType(forked, "turn.started")).toHaveLength(2);
		// The read came after the fork point, and the copy still carries it.
		expect(ofType(forked, "conversation.forked")).toEqual([
			expect.objectContaining({
				sourceConversationId: conversationId,
				personalRead: true,
			}),
		]);

		open.send({
			type: "rewind_conversation",
			conversationId,
			turnId: second,
			requestId: "rewind",
		});
		await open.got({ type: "history.changed", requestId: "rewind" });
		expect(await history(conversationId)).toContain("First question");
		expect(await history(conversationId)).not.toContain("Second question");
		expect(await history(conversationId)).not.toContain("Third question");
		const events = await conversationEvents(ws, privateScope, conversationId);
		expect(ofType(events, "turn.started")).toHaveLength(1);
		expect(ofType(events, "conversation.rewound")).toEqual([
			expect.objectContaining({ personalRead: true }),
		]);
	});

	test("a pin reaches everyone in the chat, adds no message and leaves with its message", async () => {
		const { ws, privateScope, say } = await fixture();
		const conversationId = await say("What is the price?");
		const turnId = (
			await runScriptedTurn(
				ws,
				privateScope,
				"And agreed?",
				[{ text: "**Agreed:** 40 EUR" }],
				{ conversationId },
			)
		).turnId;
		const mine = await chat(ws, privateScope, conversationId, "u1");
		const theirs = await chat(ws, privateScope, conversationId);
		onTestFinished(() => {
			mine.close();
			theirs.close();
		});
		const before = await conversationEvents(ws, privateScope, conversationId);
		const pin = (note: string | null) =>
			mine.send({
				type: "set_message_pin",
				conversationId,
				pin: { turnId, part: "reply", note },
			});
		const pinned = {
			type: "chat_pins",
			conversationId,
			pins: [
				expect.objectContaining({
					turnId,
					note: "Agreed price",
					excerpt: "Agreed: 40 EUR",
					pinnedBy: "u1",
				}),
			],
		};
		pin("Agreed price");
		await theirs.got(pinned);
		expect(
			await conversationEvents(ws, privateScope, conversationId),
		).toHaveLength(before.length);
		theirs.frames.length = 0;
		pin(null);
		await theirs.got({ type: "chat_pins", conversationId, pins: [] });
		pin("Agreed price");
		await theirs.got(pinned);
		theirs.frames.length = 0;
		mine.send({
			type: "rewind_conversation",
			conversationId,
			turnId,
			requestId: "rewind",
		});
		await theirs.got({ type: "chat_pins", conversationId, pins: [] });
	});

	test("a staged output preview is private to the sender's subscribed conversation and requires output access", async () => {
		const { ws, privateScope, say } = await fixture();
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		const differentConversation = await say("Another conversation");
		const { turnId, conversationId } = await runCode(
			ws,
			privateScope,
			"Stage a document edit",
			`export default async env => {
					const doc = await env.documents.read({outputId: "out-doc"});
					await env.documents.edit({outputId: doc.id, expectedRevision: doc.revision,
						ops: [{op: "insert", index: 0, block: {type: "paragraph", text: "Staged preview text"}}]});
				}`,
		);
		const request = firstOfType(
			await ws.readEvents(privateScope, { conversationId }),
			"approval.requested",
		);
		if (request?.type !== "approval.requested")
			throw new Error("No staged approval");
		const { approvalId } = request;
		const own = await chat(ws, privateScope, conversationId, "u1");
		const other = await chat(ws, privateScope, differentConversation, "u1");
		const otherViewer = await chat(ws, privateScope, conversationId);
		onTestFinished(() => {
			own.close();
			other.close();
			otherViewer.close();
		});
		const read = { type: "read_staged", approvalId };
		const response = { type: "staged.output", approvalId };
		own.send(read);
		await own.got({
			...response,
			preview: expect.objectContaining({
				baseRevision: 1,
				baseContent: expect.objectContaining({ kind: "document" }),
				output: expect.objectContaining({
					id: "out-doc",
					content: expect.objectContaining({
						blocks: expect.arrayContaining([
							{ type: "paragraph", text: "Staged preview text" },
							{ type: "heading", level: 1, text: "Priorities" },
						]),
					}),
				}),
			}),
		});
		other.send(read);
		otherViewer.send(read);
		await other.got({ ...response, preview: null });
		await otherViewer.got({ ...response, preview: null });
		expect(
			other.frames.filter((frame) => frame.type === response.type),
		).toEqual([{ ...response, preview: null }]);
		expect(
			otherViewer.frames.filter((frame) => frame.type === response.type),
		).toEqual([{ ...response, preview: null }]);

		await ws.outputQuery(privateScope, { op: "delete", outputId: "out-doc" });
		own.send({ ...read, requestId: "after-delete" });
		await own.got({ ...response, preview: null, requestId: "after-delete" });
	});

	test("a chat keeps its picked model across reconnects and saves effort only on the turn that asks for it", async () => {
		const { ws, privateScope } = await fixture();
		const send = async (
			open: Awaited<ReturnType<typeof chat>>,
			conversationId: string | null,
			modelId?: string,
			reasoningEffort?: "high",
		) => {
			await ws.scriptModel(privateScope, [{ text: "An answer." }]);
			const turnId = crypto.randomUUID();
			open.send({
				type: "send_turn",
				clientTurnId: turnId,
				conversationId,
				text: "A message",
				...(modelId ? { modelId } : {}),
				...(reasoningEffort ? { reasoningEffort } : {}),
			});
			await open.got({ type: "turn.accepted", turnId });
			const result = await ws.awaitTurn(privateScope, turnId, 20_000);
			expect(result.status).toBe("finished");
			const [started] = ofType(
				await ws.readEvents(privateScope, {
					conversationId: result.conversationId,
				}),
				"turn.started",
			).filter((event) => event.turnId === turnId);
			return {
				conversationId: result.conversationId,
				asked: started?.requestedModelId,
				effort: started?.reasoningEffort,
			};
		};
		const fresh = await chat(ws, privateScope, null, "u1");
		onTestFinished(() => fresh.close());
		const unpicked = await send(fresh, null);
		expect(unpicked.asked).toBeUndefined();
		expect(unpicked.effort).toBeUndefined();
		const picked = await send(fresh, null, "faux", "high");
		expect(picked.effort).toBe("high");
		const { conversationId } = picked;

		const reopened = await chat(ws, privateScope, conversationId, "u1");
		onTestFinished(() => reopened.close());
		expect(await reopened.hello()).toMatchObject({
			conversationModel: { conversationId, modelId: "faux" },
		});
		await reopened.got({
			type: "hello",
			models: expect.arrayContaining([
				expect.objectContaining({
					id: "faux",
					reasoningEfforts: ["low", "high"],
				}),
			]),
		});
		expect(await send(reopened, conversationId)).toMatchObject({
			asked: "faux",
			effort: undefined,
		});
		const unsupported = crypto.randomUUID();
		reopened.send({
			type: "send_turn",
			clientTurnId: unsupported,
			conversationId,
			modelId: "faux",
			reasoningEffort: "max",
			text: "This effort is not offered",
		});
		await reopened.got({
			type: "error",
			clientTurnId: unsupported,
			message: "This model does not support the selected effort.",
		});

		const other = await chat(ws, privateScope, unpicked.conversationId, "u1");
		onTestFinished(() => other.close());
		expect(await other.hello()).not.toHaveProperty("conversationModel");
	});

	test("plain chat messages keep the selected tedi across a reconnect until the person switches", async () => {
		const { ws, privateScope } = await fixture();
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		const send = async (
			open: Awaited<ReturnType<typeof chat>>,
			conversationId: string | null,
			text: string,
			recipient: {
				tediId?: string;
				answerer?: "agent";
				fromAppId?: string;
				sideChatParentId?: string;
			},
			respondingTediId: string | null,
		) => {
			await ws.scriptModel(privateScope, [{ text: "An answer." }]);
			const turnId = crypto.randomUUID();
			open.send({
				type: "send_turn",
				clientTurnId: turnId,
				conversationId,
				text,
				...recipient,
			});
			await open.got({ type: "turn.started", turnId, respondingTediId });
			const result = await ws.awaitTurn(privateScope, turnId, 20_000);
			expect(result.status).toBe("finished");
			return result.conversationId;
		};
		const fresh = await chat(ws, privateScope, null, "u1");
		let conversationId: string;
		try {
			conversationId = await send(
				fresh,
				null,
				"First message",
				{ tediId: "tedi1", sideChatParentId: "home:os:parent" },
				"tedi1",
			);
			await send(fresh, conversationId, "Plain follow-up", {}, "tedi1");
			await send(
				fresh,
				conversationId,
				"An app request",
				{ fromAppId: crypto.randomUUID() },
				null,
			);
		} finally {
			fresh.close();
		}
		const reopened = await chat(ws, privateScope, conversationId, "u1");
		onTestFinished(() => reopened.close());
		const row = expect.objectContaining({
			id: conversationId,
			sideChatParentId: "home:os:parent",
			tediId: "tedi1",
		});
		expect((await reopened.hello()).conversations).toContainEqual(row);
		const siblings = await ws.fetch(
			new Request(
				"https://workspace.test/conversations?sideChatParentId=home:os:parent",
				{
					headers: {
						"X-Workspace-Org": privateScope.organizationId,
						"X-Workspace-Id": privateScope.workspaceId,
						"X-Workspace-Actor-Id": "u1",
					},
				},
			),
		);
		expect(await siblings.json()).toEqual([
			expect.objectContaining({ id: conversationId }),
		]);
		// The chat list shows a side chat only when its parent is not among these.
		const existing = await ws.fetch(
			new Request(
				`https://workspace.test/conversations?exists=${conversationId},gone`,
				{
					headers: {
						"X-Workspace-Org": privateScope.organizationId,
						"X-Workspace-Id": privateScope.workspaceId,
						"X-Workspace-Actor-Id": "u1",
					},
				},
			),
		);
		expect(await existing.json()).toEqual([conversationId]);
		await send(reopened, conversationId, "After reload", {}, "tedi1");
		await send(
			reopened,
			conversationId,
			"Switch to the workspace agent",
			{ answerer: "agent" },
			null,
		);
		await send(
			reopened,
			conversationId,
			"Plain message after switching",
			{},
			null,
		);
	});

	test("chat-list actions persist, reach open chats and refresh the participant's index", async () => {
		const { ws, privateScope, say } = await fixture();
		const target = await say("Plan the launch");
		const newer = await say("Draft the budget");
		const open = await chat(ws, privateScope, newer);
		const change = (
			action: Record<string, unknown>,
			actorId = "fictional-builder",
		) =>
			ws.fetch(
				new Request("https://workspace.test/chat-actions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Workspace-Org": privateScope.organizationId,
						"X-Workspace-Id": privateScope.workspaceId,
						"X-Workspace-Actor-Id": actorId,
					},
					body: JSON.stringify({ conversationId: target, ...action }),
				}),
			);
		onTestFinished(() => open.close());
		expect((await change({ type: "delete" }, "unrelated-user")).status).toBe(
			403,
		);
		expect(
			(await change({ type: "rename", title: "Launch plan" })).status,
		).toBe(204);
		expect((await change({ type: "pin", pinned: true })).status).toBe(204);
		await open.got({
			type: "conversation.updated",
			conversationId: target,
			pinnedAt: expect.any(String),
		});
		expect((await open.hello()).conversations[0]).toMatchObject({
			id: target,
			title: "Launch plan",
			pinnedAt: expect.any(String),
		});
		const { owner, index } = personIndex("u1");
		const recent = async () =>
			(await index.listPersonChats(owner)).filter(
				(row) => row.workspaceId === privateScope.workspaceId,
			);
		expect((await recent())[0]).toMatchObject({
			conversationId: target,
			title: "Launch plan",
			pinnedAt: expect.any(String),
		});
		expect((await change({ type: "pin", pinned: false })).status).toBe(204);
		expect((await recent())[0]?.conversationId).toBe(newer);
		await runInDurableObject(ws, (_instance: WorkspaceDO, state) =>
			state.storage.kv.put("test:title", "Launch checklist"),
		);
		expect((await change({ type: "regenerate_title" })).status).toBe(204);
		expect((await open.hello()).conversations).toContainEqual(
			expect.objectContaining({ id: target, title: "Launch checklist" }),
		);
		// What a model on someone's own computer answered never goes to another.
		await runInDurableObject(ws, (_instance: WorkspaceDO, state) => {
			state.storage.kv.put("test:title", "Leaked");
			state.storage.sql.exec(
				"UPDATE events SET body = json_set(body, '$.requestedModelId', 'local-machine/mac/ollama/qwen') WHERE conversation_id = ? AND type = 'turn.started'",
				target,
			);
		});
		expect((await change({ type: "regenerate_title" })).status).toBe(409);
		expect((await recent()).map((row) => row.title)).not.toContain("Leaked");
		// Its next message waits for a choice; Tedix credits never take over.
		const refusedTurn = crypto.randomUUID();
		open.send({
			type: "send_turn",
			clientTurnId: refusedTurn,
			conversationId: target,
			text: "And then?",
		});
		await open.got({
			type: "error",
			clientTurnId: refusedTurn,
			message: expect.stringContaining("Choose another model"),
			models: expect.any(Array),
		});
		expect((await change({ type: "archive", archived: true })).status).toBe(
			204,
		);
		expect((await recent()).map((row) => row.conversationId)).toEqual([newer]);
		expect((await open.hello()).archived).toEqual([
			expect.objectContaining({ id: target }),
		]);
	});

	test.each([
		["claude-code", "Claude Code"],
		["codex", "Codex"],
	])(
		"a chat the sender moved to %s on their own computer is answered and named nowhere else",
		async (modelId, agent) => {
			const systems: string[] = [];
			const { ws, privateScope } = await fixture();
			const turnId = crypto.randomUUID();
			// No scripted model: a call to one would fail this turn.
			await runInDurableObject(ws, async (instance: WorkspaceDO, state) => {
				state.storage.kv.put("test:title", "Named by Tedix");
				const { env } = instance as unknown as { env: Record<string, unknown> };
				const before = env.API_SERVICE;
				onTestFinished(() => {
					env.API_SERVICE = before;
				});
				const callId = crypto.randomUUID();
				env.API_SERVICE = {
					useRunnerChatTurn: async (input: {
						op: string;
						modelId?: string;
						turn?: { system: string };
					}) => {
						if (input.turn) systems.push(input.turn.system);
						return input.op === "list"
							? {
									status: "models",
									models: [{ id: modelId, label: agent }],
								}
							: input.op === "queue" && input.modelId === modelId
								? {
										status: "queued",
										callId,
										machine: "test-mac",
										online: true,
									}
								: input.op === "read"
									? {
											status: "call",
											callStatus: "done",
											result: "From your computer",
										}
									: { status: "refused", message: "not chosen" };
					},
				};
			});
			const { conversationId } = await ws.sendTurn(privateScope, {
				turnId,
				text: "Carry on here",
				modelId,
				actorId: "fictional-builder",
				actorKind: "user",
			});
			expect(await ws.awaitTurn(privateScope, turnId, 10_000)).toMatchObject({
				status: "finished",
			});
			const events = await conversationEvents(ws, privateScope, conversationId);
			expect(firstOfType(events, "assistant.done")).toMatchObject({
				text: "From your computer",
				model: modelId,
			});
			expect(systems.join()).toContain(`written by ${agent} on`);
			expect(JSON.stringify(events)).not.toContain("Named by Tedix");
		},
	);

	test("stopping a reply that still waits for the sender's computer takes it back", async () => {
		const { ws, privateScope } = await fixture();
		const turnId = crypto.randomUUID();
		const callId = crypto.randomUUID();
		const stops: unknown[] = [];
		const reads: string[] = [];
		await runInDurableObject(ws, async (instance: WorkspaceDO) => {
			const { env } = instance as unknown as { env: Record<string, unknown> };
			const before = env.API_SERVICE;
			onTestFinished(() => {
				env.API_SERVICE = before;
			});
			env.API_SERVICE = {
				useRunnerChatTurn: async (input: { op: string; callId?: string }) => {
					if (input.op === "stop") stops.push(input);
					if (input.op === "read") reads.push(input.callId!);
					return input.op === "list"
						? { status: "models", models: [{ id: "codex", label: "Codex" }] }
						: input.op === "queue"
							? {
									status: "queued",
									callId,
									machine: "test-mac",
									online: false,
								}
							: { status: "call", callStatus: "pending" };
				},
			};
		});
		await ws.sendTurn(privateScope, {
			turnId,
			text: "Carry on here",
			modelId: "codex",
			actorId: "fictional-builder",
			actorKind: "user",
		});
		await vi.waitFor(() => expect(reads).toContain(callId), 10_000);
		const approvalId = crypto.randomUUID();
		const saved = (query: string, ...values: string[]) =>
			runInDurableObject(ws, (_, { storage }) =>
				storage.sql.exec(query, ...values).toArray(),
			);
		await saved(
			"INSERT INTO approvals (approval_id, turn_id, conversation_id, step_id, binding, method, args, resource, args_hash, actor_id, actor_kind, status) SELECT ?, turn_id, conversation_id, 'step', 'folder', 'write', '[]', 'folder', 'hash', actor_id, actor_kind, 'pending' FROM turns WHERE turn_id = ?",
			approvalId,
			turnId,
		);
		expect(await ws.cancelTurn(privateScope, turnId)).toBe(true);
		// A yes that comes after Stop must not carry out what was stopped.
		expect(
			await saved(
				"SELECT status FROM approvals WHERE approval_id = ?",
				approvalId,
			),
		).toEqual([{ status: "denied" }]);
		await vi.waitFor(() =>
			expect(stops).toMatchObject([
				{ op: "stop", callId, userId: "fictional-builder" },
			]),
		);
	});

	test("snooze, settle and unread stay with one person, and new activity brings the chat back", async () => {
		const { ws, privateScope, say } = await fixture();
		const target = await say("Plan the launch");
		const mine = await chat(ws, privateScope, null);
		const theirs = await chat(ws, privateScope, null, "u1");
		onTestFinished(() => {
			mine.close();
			theirs.close();
		});
		const change = (state: Record<string, unknown>) =>
			ws.fetch(
				new Request("https://workspace.test/chat-actions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Workspace-Org": privateScope.organizationId,
						"X-Workspace-Id": privateScope.workspaceId,
						"X-Workspace-Actor-Id": "fictional-builder",
					},
					body: JSON.stringify({
						type: "state",
						conversationId: target,
						change: state,
					}),
				}),
			);
		expect(
			(await change({ snoozedUntil: "2020-01-01T00:00:00.000Z" })).status,
		).toBe(409);
		const until = "2099-01-01T00:00:00.000Z";
		expect((await change({ snoozedUntil: until, unread: true })).status).toBe(
			204,
		);
		await mine.got({
			type: "chat_states",
			states: [
				{
					conversationId: target,
					snoozedUntil: until,
					unreadAt: expect.any(String),
				},
			],
		});
		expect(await theirs.hello()).toMatchObject({ chatStates: [] });
		await runScriptedTurn(ws, privateScope, "Any news?", [{ text: "Yes." }], {
			conversationId: target,
		});
		expect(await mine.hello()).toMatchObject({
			chatStates: [{ conversationId: target, unreadAt: expect.any(String) }],
		});
		expect(
			((await mine.hello()) as { chatStates?: object[] }).chatStates?.[0],
		).not.toHaveProperty("snoozedUntil");
		expect(
			theirs.frames.filter((frame) => frame.type === "chat_states"),
		).toEqual([]);
	});

	test("a delete removes the conversation for good and tells every open chat", async () => {
		const { ws, privateScope, say } = await fixture();
		const kept = await say("Draft the budget");
		const gone = await say("Plan the launch");
		const here = await chat(ws, privateScope, gone);
		const elsewhere = await chat(ws, privateScope, kept);
		onTestFinished(() => {
			here.close();
			elsewhere.close();
		});
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind) VALUES ('fictional-working', ?, '2026-11-18T00:00:00Z', 'running', 'u1', 'user')",
				gone,
			);
		});
		here.send({ type: "delete_conversation", conversationId: gone });
		await here.got({
			type: "error",
			message: "Stop the reply before you delete this conversation",
		});
		await runInDurableObject(ws, async (_instance, state) => {
			state.storage.sql.exec(
				"DELETE FROM turns WHERE turn_id = 'fictional-working'",
			);
		});

		here.send({ type: "delete_conversation", conversationId: gone });
		for (const open of [here, elsewhere])
			await open.got({ type: "conversation.deleted", conversationId: gone });
		expect(
			(await ws.listConversations(privateScope)).map((row) => row.id),
		).toEqual([kept]);
		expect(await conversationEvents(ws, privateScope, gone)).toEqual([]);
		await runInDurableObject(ws, async (_instance, state) => {
			for (const table of ["messages", "turns", "approvals"])
				expect(
					state.storage.sql
						.exec(`SELECT 1 FROM ${table} WHERE conversation_id = ?`, gone)
						.toArray(),
				).toEqual([]);
			expect(
				state.storage.sql
					.exec("SELECT 1 FROM messages WHERE conversation_id = ?", kept)
					.toArray().length,
			).toBeGreaterThan(0);
		});
		const hello = await elsewhere.hello();
		expect(hello.conversations.map((row) => row.id)).toEqual([kept]);
		expect(hello.archived).toEqual([]);

		here.send({ type: "delete_conversation", conversationId: gone });
		await here.got({ type: "error", message: "Unknown conversation" });
	});

	test.each([
		{ type: "rename_conversation", title: "Taken over" },
		{ type: "archive_conversation", archived: true },
		{ type: "delete_conversation" },
	])("a person who can only view is refused $type", async (frame) => {
		const { ws, privateScope, say } = await fixture();
		const conversationId = await say("Plan the launch");
		const viewer = await chat(ws, privateScope, null);
		onTestFinished(() => viewer.close());
		await fixtureSql(
			"UPDATE os_workspace_access_edges SET role = 'use' WHERE workspace_id = ? AND target_user_id = 'fictional-builder'",
			privateScope.workspaceId,
		).run();
		viewer.send({ ...frame, conversationId });
		await viewer.got({ type: "error", code: "access_denied" });
		expect(await ws.listConversations(privateScope)).toEqual([
			expect.objectContaining({ id: conversationId, title: "Plan the launch" }),
		]);
	});
});

describe("chat controls", () => {
	async function chat() {
		const own = await newWorkspaceScope();
		const controls = workspaceChat(own);
		const events = (id: string) => controls.chatEvents(id);
		const goalEnd = async (id: string) =>
			ofType(await events(id), "goal.updated").find((event) => event.ended);
		return { own, ...controls, events, goalEnd };
	}

	test("a goal keeps taking turns until the agent reports it met or the limit", async () => {
		const met = await chat();
		const done = await met.answered("/goal the tests pass", [
			{ text: "Ran them.\nGoal met." },
		]);
		expect(await met.goalEnd(done.conversationId)).toMatchObject({
			ended: "met",
			goal: null,
		});
		expect(
			ofType(await met.events(done.conversationId), "turn.started"),
		).toHaveLength(1);

		const unmet = await chat();
		const started = await unmet.answered("/goal the tests pass", [
			{ text: "Still working." },
		]);
		await expect
			.poll(async () => (await unmet.goalEnd(started.conversationId))?.ended, {
				timeout: 20_000,
			})
			.toBe("turn_limit");
		const turns = ofType(
			await unmet.events(started.conversationId),
			"turn.started",
		);
		expect(turns).toHaveLength(10);
		expect(turns[1]).toMatchObject({
			displayText: "Working toward the goal, turn 2 of 10",
		});
	});

	test("Stop and a failed reply end a goal and start nothing", async () => {
		const stopped = await chat();
		await stopped.ws.scriptModel(stopped.own, [
			{ text: "one two three four five six seven eight", tokensPerSecond: 1 },
		]);
		const turn = await stopped.send("/goal count to a hundred");
		expect(await stopped.ws.cancelTurn(stopped.own, turn.turnId)).toBe(true);
		expect(await stopped.goalEnd(turn.conversationId)).toMatchObject({
			ended: "stopped",
		});

		const failed = await chat();
		await failed.ws.scriptModel(failed.own, [
			{ text: "", stopReason: "error" },
		]);
		const refused = await failed.send("/goal count to a hundred");
		await failed.ws.awaitTurn(failed.own, refused.turnId, 20_000);
		expect(await failed.goalEnd(refused.conversationId)).toMatchObject({
			ended: "failed",
		});

		await new Promise((resolve) => setTimeout(resolve, 300));
		for (const [at, id] of [
			[stopped, turn.conversationId],
			[failed, refused.conversationId],
		] as const)
			expect(ofType(await at.events(id), "turn.started")).toHaveLength(1);
	});

	test.each([false, true])(
		"clearing a goal emits one confirmation (working: %s)",
		async (working) => {
			const { own, ws, send, finished, events } = await chat();
			await ws.scriptModel(own, [
				working
					? { text: "one two three four five", tokensPerSecond: 1 }
					: { text: "Goal paused." },
			]);
			const { conversationId, turnId } = await send("/goal count to a hundred");
			if (!working) await finished(turnId);
			const cleared = await send("/goal clear", { conversationId });
			await finished(cleared.turnId);
			const log = await events(conversationId);
			expect(
				ofType(log, "goal.updated").filter((event) => event.ended),
			).toEqual([expect.objectContaining({ goal: null, ended: "cleared" })]);
			expect(
				ofType(log, "assistant.done").some(
					(event) => event.turnId === cleared.turnId,
				),
			).toBe(false);
			expect(
				ofType(log, "turn.started").find(
					(event) => event.turnId === cleared.turnId,
				),
			).toMatchObject({ goalClear: true });
		},
	);

	test("a refused message that is sent again reaches the agent once", async () => {
		const { own, ws, send, answered } = await chat();
		const first = await answered("Remember apples", [{ text: "Apples." }]);
		const { conversationId } = first;
		await ws.failNextModelCall(own, "The provider refused this request");
		const refused = await send("What is in it?", { conversationId });
		await ws.awaitTurn(own, refused.turnId, 20_000);
		await answered("What is in it?", [{ text: "Pears." }], {
			conversationId,
			retryOfTurnId: refused.turnId,
		});
		await answered("And how many?", [{ text: "Two." }], { conversationId });
		const calls = await ws.readModelCalls(own);
		expect(calls.at(-2)).toEqual(["Remember apples", "What is in it?"]);
		expect(calls.at(-1)).toEqual([
			"Remember apples",
			"What is in it?",
			"And how many?",
		]);
	});

	test("/compact, /clear and /fork change what the agent reads, not what is shown", async () => {
		const { own, ws, send, answered, events } = await chat();
		const first = await answered("Remember apples", [{ text: "Apples." }]);
		const conversationId = first.conversationId;
		await answered("Remember pears", [{ text: "Pears." }], { conversationId });

		await answered("/compact", [{ text: "They asked about apples." }], {
			conversationId,
		});
		expect(
			JSON.stringify(await ws.readMessages(own, conversationId)),
		).not.toContain("Apples.");
		expect(
			ofType(await events(conversationId), "conversation.summarized"),
		).toHaveLength(1);

		const socket = collectFrames(await openWorkspaceSocket(ws, own));
		socket.send({
			type: "fork_chat",
			conversationId,
			requestId: "fork-1",
		});
		await socket.got({ type: "history.changed", requestId: "fork-1" });
		const forked = String(
			socket.frames.find((frame) => frame.type === "history.changed")
				?.conversationId,
		);
		expect(forked).not.toBe(conversationId);
		expect(await ws.readMessages(own, forked)).toEqual(
			await ws.readMessages(own, conversationId),
		);
		expect(
			ofType(await events(forked), "turn.started").map((event) => event.text),
		).toEqual(["Remember apples", "Remember pears", "/compact"]);

		await answered("/clear", [], { conversationId });
		expect(await ws.readMessages(own, conversationId)).toEqual([]);
		await answered("What did I ask?", [{ text: "Nothing yet." }], {
			conversationId,
		});
		const call = JSON.stringify((await ws.readModelCalls(own)).at(-1));
		expect(call).not.toMatch(/apples|pears/);
		expect(ofType(await events(conversationId), "turn.started")).toHaveLength(
			5,
		);
		expect(await ws.readMessages(own, forked)).not.toEqual([]);

		// While a reply works, only `/goal clear` may act.
		await ws.scriptModel(own, [{ text: "slow slow slow", tokensPerSecond: 1 }]);
		const working = await send("Think", { conversationId });
		await runInDurableObject(ws, async (instance) => {
			await expect(
				(instance as WorkspaceDO).sendTurn(own, {
					actorId: "u1",
					actorKind: "user",
					text: "/clear",
					conversationId,
				}),
			).rejects.toThrow(/before \/clear/);
		});
		await ws.cancelTurn(own, working.turnId);
	});
});

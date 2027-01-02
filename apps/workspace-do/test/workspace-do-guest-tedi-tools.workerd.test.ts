import { T3_CHAT_PROVIDER } from "@tedix/api-contract/schemas/chat-import";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { runInDurableObject } from "cloudflare:test";
import {
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vite-plus/test";
import type { WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import {
	scope,
	testEnv,
	type Stub,
	workspace,
	seedWorkspaceApprovalPreference,
	conversationEvents,
	decideAsSender,
	scriptTool,
	expectMatch,
	expectFinished,
	expectSettled,
	sendUserTurn,
	fixtureSql,
	runScriptedTurn,
	runSettledTurn,
	firstOfType,
	ofType,
	runCode,
	workspaceChat,
	studioMachine,
	openWorkspaceSocket,
	collectFrames,
	socketFramesUntil,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedCore,
	coreSql,
} from "./storage-fence-setup";
import {
	newWorkspace,
	toolResults,
	codeReturn,
	tediRow,
} from "./workspace-do-suite";

beforeEach(seedCore);

describe("a guest tedi's own skills and tools", () => {
	type GuestCall = {
		method: string;
		input: Record<string, unknown>;
		at: number;
	};
	const guestStub = (objectId = "tedi-object-1") =>
		durableObjectStubByName(
			testEnv.TEDI_AGENT,
			testEnv,
			objectId,
		) as unknown as {
			guestCalls(): Promise<GuestCall[]>;
			askForBrowserApproval(workspaceId: string): Promise<void>;
		};
	const guestCalls = async (conversationId: string, objectId?: string) =>
		(await guestStub(objectId).guestCalls()).filter(
			(call) => call.input.conversationId === conversationId,
		);
	const ask = async (
		ws: Stub,
		own: WorkspaceScope,
		code: string,
		reply: string,
		text: string,
		tediId?: string,
		inConversation?: string,
	) => {
		await scriptTool(ws, own, code, reply);
		const { turnId, conversationId } = await ws.sendTurn(own, {
			actorKind: "user",
			actorId: "u1",
			text,
			...(tediId ? { tediId } : {}),
			...(inConversation ? { conversationId: inConversation } : {}),
		});
		await expectSettled(ws, own, turnId);
		return {
			turnId,
			conversationId,
			events: await ws.readEvents(own, { conversationId }),
		};
	};
	const setup = async () => {
		const fixture = await newWorkspace();
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		return fixture;
	};

	test("the cloud browser follows the asking person's own last message in a shared chat", async () => {
		const { own, ws } = await setup();
		await coreSql.batch([
			tediRow(own.organizationId, "browser-tedi", "Browser Tedi"),
			...["browser-writer", "browser-reader"].map((userId) =>
				fixtureSql(
					`INSERT INTO organization_members (id, organization_id, user_id, email, role, status, kind)
					VALUES (?, ?, ?, ?, 'member', 'active', 'human')`,
					userId,
					own.organizationId,
					userId,
					`${userId}@example.test`,
				),
			),
		]);

		const send = async (
			actorId: string,
			tediId: string,
			text: string,
			conversationId?: string,
		) => {
			await ws.scriptModel(own, [{ text: "Ready." }]);
			const turn = await ws.sendTurn(own, {
				actorKind: "user",
				actorId,
				tediId,
				text,
				conversationId,
			});
			await expectFinished(ws, own, turn.turnId);
			return turn;
		};
		const { conversationId } = await send("u1", "tedi1", "My first message.");
		await send("u1", "browser-tedi", "My latest message.", conversationId);
		await send("browser-writer", "tedi1", "My message too.", conversationId);

		// Store newer non-message turns by u1. Give each a different tedi from
		// u1's latest message so selecting any of them changes the result.
		await runInDurableObject(ws, (_instance, { storage }) => {
			const at = new Date(Date.now() + 60_000).toISOString();
			const origins = {
				app: { fromAppId: "notes" },
				import: { importedFrom: T3_CHAT_PROVIDER },
				report: { runReport: { workItemId: "w1", title: "Run report" } },
			};
			for (const [turnId, origin] of Object.entries(origins)) {
				const { seq } = storage.sql
					.exec<{ seq: number }>(
						`INSERT INTO events (conversation_id, turn_id, at, type, body)
						VALUES (?, ?, ?, 'turn.started', ?) RETURNING seq`,
						conversationId,
						turnId,
						at,
						JSON.stringify({
							type: "turn.started",
							turnId,
							authorId: "u1",
							authorKind: "person",
							...origin,
						}),
					)
					.one();
				storage.sql.exec(
					`INSERT INTO turns (turn_id, conversation_id, started_at, finished_at, status, actor_id, actor_kind, tedi_id, first_seq)
					VALUES (?, ?, ?, ?, 'finished', 'u1', 'user', 'tedi1', ?)`,
					turnId,
					conversationId,
					at,
					at,
					seq,
				);
			}
		});

		const command = { type: "status" };
		const browserStatus = (actorId: string) =>
			ws.fetch(
				new Request("https://workspace.test/chat-actions", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Workspace-Org": own.organizationId,
						"X-Workspace-Id": own.workspaceId,
						"X-Workspace-Actor-Id": actorId,
					},
					body: JSON.stringify({
						type: "cloud_browser",
						conversationId,
						command,
					}),
				}),
			);
		for (const actorId of ["u1", "browser-writer"]) {
			const response = await browserStatus(actorId);
			expect(response.status, actorId).toBe(200);
			expect(await response.json()).toEqual({ state: "closed" });
		}
		const reader = await browserStatus("browser-reader");
		expect(reader.status).toBe(403);
		expect(await reader.json()).toEqual({
			state: "error",
			message:
				"Send a tedi a message in this chat first, then open the cloud browser.",
		});

		const browserCalls = async (objectId?: string) =>
			(await guestCalls(conversationId, objectId))
				.filter(({ method }) => method === "workspaceCloudBrowser")
				.map(({ input }) => input);
		expect(await browserCalls("browser-tedi-object")).toMatchObject([
			{
				tediId: "browser-tedi",
				senderUserId: "u1",
				othersCanOpen: true,
				command,
			},
		]);
		expect(await browserCalls()).toMatchObject([
			{
				tediId: "tedi1",
				senderUserId: "browser-writer",
				othersCanOpen: true,
				command,
			},
		]);
	});

	test("are offered only on a turn a person sent to the tedi, with who else can open the workspace", async () => {
		const { own, ws } = await setup();
		const LIST = `export default async ({tedi}) => tedi.list({ query: "mail" }).then(r => r.tools.map(t => t.tool)).catch(e => e.message)`;
		const agent = await ask(ws, own, LIST, "Done.", "Which mail tools?");
		expect(JSON.stringify(agent.events)).toContain("signed-in person picked");
		expect(await guestCalls(agent.conversationId)).toEqual([]);

		// The model can ask for catalog entries without a standing catalog read.
		const guest = await ask(ws, own, LIST, "Done.", "Which?", "tedi1");
		const modelPrompt = (await ws.readSystemPrompts(own)).at(-1)!;
		expect(modelPrompt).not.toContain("Sum up.");
		expect(modelPrompt).toContain("Approval required");
		expect(modelPrompt).toContain("Recall for: Which?");
		expect(
			(await guestCalls(guest.conversationId)).filter(
				(call) => call.method === "guestToolCatalog",
			),
		).toHaveLength(1);
		expect(JSON.stringify(guest.events)).toContain("mail.send");
		expectMatch(await guestCalls(guest.conversationId), {
			method: "guestToolCatalog",
			input: expect.objectContaining({
				query: "mail",
				tediId: "tedi1",
				organizationId: own.organizationId,
				workspaceId: own.workspaceId,
				trust: "trusted",
				senderUserId: "u1",
				tediOwnerUserId: null,
				othersCanOpen: true,
			}),
		});
	});

	test("a chat started without memory reads and keeps nothing, and neither do its side chats and forks", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await ws.setMemoryMode(own, "u1", "automatic");
		const start = (text: string, input: Record<string, unknown>) =>
			runSettledTurn(ws, own, text, [{ text: "Noted." }], {
				tediId: "tedi1",
				...input,
			});
		const prompt = async () => (await ws.readSystemPrompts(own)).at(-1)!;
		const learned = async (conversationId: string) =>
			(await guestCalls(conversationId)).filter(
				(call) => call.method === "guestTurnLearn",
			).length;

		const plain = await start("Hello", {});
		expect(await prompt()).toContain("Recall for: Hello");
		expect(await prompt()).toContain("drinks tea");
		await vi.waitFor(async () =>
			expect(await learned(plain.conversationId)).toBe(1),
		);

		const bare = await start("Hello", { withoutMemory: true });
		const chats = [bare.conversationId];
		expect(await prompt()).toContain("This chat has no memory");
		expect(await prompt()).not.toContain("Recall for:");
		expect(await prompt()).not.toContain("## Current priorities");
		expect(await prompt()).not.toContain("drinks tea");
		expect(await prompt()).toContain("Be brief.");
		// Later messages, a side chat and a fork stay without memory too.
		await start("And now?", { conversationId: bare.conversationId });
		expect(await prompt()).not.toContain("Recall for:");
		const side = await start("Side", {
			sideChatParentId: `ws:${own.workspaceId}:${bare.conversationId}`,
		});
		expect(await prompt()).not.toContain("Recall for:");
		chats.push(side.conversationId);
		const socket = collectFrames(await openWorkspaceSocket(ws, own));
		socket.send({
			type: "subscribe",
			conversationId: bare.conversationId,
			cursor: null,
		});
		await socket.got({
			type: "caught_up",
			conversationId: bare.conversationId,
		});
		socket.send({
			type: "fork_chat",
			conversationId: bare.conversationId,
			requestId: "fork",
		});
		await socket.got({ type: "history.changed", requestId: "fork" });
		const fork = String(
			socket.frames.find((frame) => frame.requestId === "fork")?.conversationId,
		);
		await start("Forked", { conversationId: fork });
		expect(await prompt()).not.toContain("Recall for:");
		chats.push(fork);

		await start("Remember for this workspace: Desk: Blue", {
			conversationId: bare.conversationId,
		});
		expect(
			JSON.stringify(
				await ws.readEvents(own, { conversationId: bare.conversationId }),
			),
		).toContain("neither uses nor saves memory");
		const refused = await ask(
			ws,
			own,
			`export default async ({memory, person, organization, tedi}) => (await Promise.allSettled([
				memory.list(), memory.write({ key: "a", value: 1 }), person.memory(),
				organization.searchMemory({ query: "x" }), tedi.call({ tool: "tedix.browse_memory", args: {} }),
			])).map((r) => r.status === "rejected" ? r.reason.message : "READ")`,
			"Done.",
			"Look it up",
			"tedi1",
			bare.conversationId,
		);
		const steps = ofType(refused.events, "step.finished").map((step) =>
			JSON.stringify(step),
		);
		expect(
			steps.filter((step) => step.includes("neither uses nor saves memory")),
		).not.toHaveLength(0);
		expect(
			JSON.stringify(
				refused.events.filter((event) => event.type === "step.finished"),
			),
		).not.toContain("READ");
		for (const id of chats) expect(await learned(id)).toBe(0);
	});

	test("a personal account read is shown, and the tedi learns nothing from that chat again", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		const read = await ask(
			ws,
			own,
			`export default async ({tedi}) => tedi.call({ tool: "gmail.search_threads", args: {} })`,
			"Ben asks about lunch.",
			"Review my Gmail",
			"tedi1",
		);
		expect(
			ofType(read.events, "step.finished").map((step) => step.summary),
		).toContain("Read your Gmail for this request");
		await runSettledTurn(
			ws,
			own,
			"When is it?",
			[{ text: "Lunch is on Friday." }],
			{ tediId: "tedi1", conversationId: read.conversationId },
		);
		const other = await runSettledTurn(ws, own, "Hello", [{ text: "Hi." }], {
			tediId: "tedi1",
		});
		const learned = async (conversationId: string) =>
			(await guestCalls(conversationId)).filter(
				(call) => call.method === "guestTurnLearn",
			).length;
		await vi.waitFor(async () =>
			expect(await learned(other.conversationId)).toBe(1),
		);
		expect(await learned(read.conversationId)).toBe(0);

		// Learning turned off for the workspace covers the tedi's own memory.
		await ws.setMemoryMode(own, "u1", "off");
		const off = await runSettledTurn(ws, own, "Hello", [{ text: "Hi." }], {
			tediId: "tedi1",
		});
		await ws.setMemoryMode(own, "u1", "automatic");
		const on = await runSettledTurn(ws, own, "Hello", [{ text: "Hi." }], {
			tediId: "tedi1",
		});
		await vi.waitFor(async () =>
			expect(await learned(on.conversationId)).toBe(1),
		);
		expect(await learned(off.conversationId)).toBe(0);

		// A side chat knows its parent, and so repeats what was read there.
		const side = await runSettledTurn(
			ws,
			own,
			"Who asked about lunch?",
			[{ text: "Ben did." }],
			{
				tediId: "tedi1",
				sideChatParentId: `ws:${own.workspaceId}:${read.conversationId}`,
			},
		);
		expect((await ws.readSystemPrompts(own)).at(-1)).toContain(
			"Agent: Ben asks about lunch.",
		);
		const plain = await runSettledTurn(ws, own, "Bye", [{ text: "Bye." }], {
			tediId: "tedi1",
			sideChatParentId: `ws:${own.workspaceId}:${other.conversationId}`,
		});
		await vi.waitFor(async () =>
			expect(await learned(plain.conversationId)).toBe(1),
		);
		expect(await learned(side.conversationId)).toBe(0);
		expect(await ws.readParentChat(own, read.conversationId, "u2")).toBe(null);

		// A guest link never shows a personal read, not even through a side chat.
		for (const id of [read.conversationId, side.conversationId])
			expect(await ws.readGuestChat(own, id, "u1")).toEqual({
				refusal: "personal_account",
			});
		// A guest's message is held, and one decision alone can take it.
		expect(
			await ws.submitGuestChatMessage(own, other.conversationId, "u1", "More?"),
		).toBe("held");
		const shown = await ws.readGuestChat(own, other.conversationId, "u1");
		if (shown.refusal !== null) throw new Error(shown.refusal);
		expect(shown.messages.map(({ role, text }) => `${role}:${text}`)).toEqual([
			"user:Hello",
			"assistant:Hi.",
		]);
		const [waiting] = shown.pending;
		expect(shown.working).toBe(false);
		expect(
			await ws.takeGuestChatRequest(own, other.conversationId, waiting!.id),
		).toMatchObject({ text: "More?" });
		expect(
			await ws.takeGuestChatRequest(own, other.conversationId, waiting!.id),
		).toBeNull();
	});

	test("a pasted GitHub commit returns files or a known read failure in private chat", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		for (const repo of ["demo", "hidden"]) {
			const sha = "1234abcd".repeat(5);
			const url = `https://github.com/example/${repo}/commit/${sha}`;
			const { events, turnId, conversationId } = await ask(
				ws,
				own,
				`export default async ({tedi}) => tedi.githubCommit("${url}")`,
				"Done.",
				`What changed in ${url}?`,
				"tedi1",
			);
			expectMatch(await guestCalls(conversationId), {
				method: "guestToolRun",
				input: expect.objectContaining({
					othersCanOpen: false,
					tool: "github_demo.get_commit",
					args: expect.objectContaining({ repo, sha }),
				}),
			});
			const steps = ofType(events, "step.finished").filter(
				(step) => step.turnId === turnId,
			);
			expect(steps.some((step) => step.status === "unknown")).toBe(false);
			expect(JSON.stringify(steps)).toContain(
				repo === "demo" ? "orders.test.ts" : "Contents read access",
			);
		}
	});

	test("a tedi with the owner's permission opens a terminal without a card, but not a destructive one or in Read only", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		const listed = studioMachine("terminal_open", new Date().toISOString());
		const open = (input: string) =>
			`machine.call({ machine: "Studio", tool: "terminal_open", input: ${input} }).catch(e => e.message)`;
		const callId = "11111111-2222-4333-8444-555555555555";
		await seedWorkspaceApprovalPreference(ws, "ask_every_time");
		await ws.scriptMachine(own, [
			listed,
			{ status: "grant", covered: true },
			{ status: "queued", callId, callStatus: "pending" },
			{
				status: "call",
				call: {
					callId,
					machine: "Studio",
					tool: "terminal_open",
					status: "done",
					result: "terminal: opened",
					createdAt: new Date().toISOString(),
				},
			},
			listed,
			listed,
			{ status: "grant", covered: false },
		]);
		const { events } = await ask(
			ws,
			own,
			`export default async ({machine}) => [
				await ${open("{}")},
				...(await Promise.all([
					${open('{ command: "rm -rf build" }')},
					${open('{ folder: "other" }')},
				])),
			]`,
			"Opened.",
			"Open a terminal.",
			"tedi1",
		);
		expect(
			ofType(events, "approval.requested").map((card) => card.input),
		).toEqual([
			expect.objectContaining({ input: { command: "rm -rf build" } }),
			expect.objectContaining({ input: { folder: "other" } }),
		]);
		const calls = await ws.readMachineCalls(own);
		expect(calls.map((call) => call.op)).toEqual([
			"list",
			"grantCovers",
			"call",
			"read",
			"list",
			"list",
			"grantCovers",
		]);
		expect(calls[2]).toMatchObject({ underGrant: true });

		const readOnly = await setup();
		await privateTo(readOnly.own, "u1");
		await seedWorkspaceApprovalPreference(readOnly.ws, "read_only");
		await readOnly.ws.scriptMachine(readOnly.own, [listed]);
		await ask(
			readOnly.ws,
			readOnly.own,
			`export default async ({machine}) => ${open("{}")}`,
			"Not opened.",
			"Open a terminal.",
			"tedi1",
		);
		expect(
			(await readOnly.ws.readMachineCalls(readOnly.own)).map((call) => call.op),
		).toEqual(["list"]);
	});

	// The workspace agent and a named tedi reach these actions separately.
	test.each([undefined, "tedi1"])(
		"app tools are read at once and changed only after the sender approves (answered by %s)",
		async (tediId) => {
			const { own, ws } = await setup();
			await privateTo(own, "u1");
			await seedWorkspaceApprovalPreference(ws, "auto");
			const change = { app: "orchard-mail", tool: "send", enabled: true };
			const { conversationId, events } = await ask(
				ws,
				own,
				`export default async ({connections}) => {
					const read = await connections.apps();
					const steps = await connections.handoff({ task: "connect_account", providerId: "gmail", connectionScope: "personal" });
					const secret = await connections.setTool({ ...${JSON.stringify(change)}, apiKey: "x" }).catch(e => "refused: " + e.message);
					return [read, steps, secret, await connections.setTool(${JSON.stringify(change)})];
				}`,
				"Waiting for approval.",
				"Turn on sending.",
				tediId,
			);
			const cards = ofType(events, "approval.requested");
			expect(cards.map(({ title, input }) => ({ title, input }))).toEqual([
				{ title: "Turning on send in orchard-mail", input: change },
			]);
			const calls = async () =>
				(await ws.readConnectionSetupCalls(own)).map(
					({ userId, call }) => `${userId} ${call.action}`,
				);
			expect(await calls()).toEqual(["u1 apps"]);

			const { approvalId } = cards[0]!;
			await fixtureSql(
				"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
				own.workspaceId,
			).run();
			expect(
				await ws.decideApproval(own, {
					approvalId,
					decision: "approve",
					by: "u2",
				}),
			).toMatchObject({ applied: false });
			expect(await calls()).toEqual(["u1 apps"]);

			await privateTo(own, "u1");
			await ws.scriptModel(own, [{ text: "Sending is on." }]);
			const decided = await decideAsSender(ws, own, approvalId);
			expect(decided).toMatchObject({ applied: true });
			if (decided.turnId) await ws.awaitTurn(own, decided.turnId, 20_000);
			expect(await calls()).toEqual(["u1 apps", "u1 setTool"]);
			expect(
				ofType(
					await ws.readEvents(own, { conversationId }),
					"approval.executed",
				),
			).toHaveLength(1);
		},
	);

	test.each([undefined, "tedi1"])(
		"app tools stay closed in a shared workspace and unchanged in Read only (answered by %s)",
		async (tediId) => {
			const attempt = `export default async ({connections}) => [
				await connections.apps().catch(e => e.message),
				await connections.setTool({ app: "orchard-mail", tool: "send", enabled: true }).catch(e => e.message),
			]`;
			const shared = await setup();
			await seedWorkspaceApprovalPreference(shared.ws, "auto");
			const open = await ask(
				shared.ws,
				shared.own,
				attempt,
				"Not here.",
				"Turn on sending.",
				tediId,
			);
			expect(JSON.stringify(open.events)).toContain(
				"their own private workspace",
			);
			expect(await shared.ws.readConnectionSetupCalls(shared.own)).toEqual([]);

			const reading = await setup();
			await privateTo(reading.own, "u1");
			await seedWorkspaceApprovalPreference(reading.ws, "read_only");
			const read = await ask(
				reading.ws,
				reading.own,
				attempt,
				"Read only.",
				"Turn on sending.",
				tediId,
			);
			expect(ofType(read.events, "approval.requested")).toEqual([]);
			expect(
				(await reading.ws.readConnectionSetupCalls(reading.own)).map(
					({ call }) => call.action,
				),
			).toEqual(["apps"]);
		},
	);

	test("a refused or unanswered request teaches the tedi nothing, an approved one does", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "ask_every_time");
		const mute = `export default ({chat}) => chat.setResourceNews({ target: { type: "inbox_kind", kind: "task_comment" }, choice: "mute" }).catch(() => "Not muted.")`;
		const request = "Mute routine comments.";
		const learned = async (conversationId: string) =>
			(await guestCalls(conversationId)).filter(
				(call) => call.method === "guestTurnLearn",
			);
		// The card stays open in a finished reply: the person wrote something else.
		const leftOpen = async () => {
			const asked = await ask(ws, own, mute, "Waiting.", request, "tedi1");
			await sendUserTurn(ws, own, "Is it done?", {
				conversationId: asked.conversationId,
				tediId: "tedi1",
			});
			await expectFinished(ws, own, asked.turnId, "Waiting.");
			const card = firstOfType(
				await conversationEvents(ws, own, asked.conversationId),
				"approval.requested",
			)!;
			return { ...asked, approvalId: card.approvalId };
		};
		const turns = async (conversationId: string) =>
			(await learned(conversationId)).map((call) => call.input.turnId);

		const denied = await leftOpen();
		expect(await turns(denied.conversationId)).not.toContain(denied.turnId);
		await decideAsSender(ws, own, denied.approvalId, "deny");

		const approved = await leftOpen();
		expect(await turns(approved.conversationId)).not.toContain(approved.turnId);
		await ws.scriptModel(own, [{ text: "Muted." }]);
		await decideAsSender(ws, own, approved.approvalId);
		await vi.waitFor(async () =>
			expect(await turns(approved.conversationId)).toContain(approved.turnId),
		);
		expect(await turns(denied.conversationId)).not.toContain(denied.turnId);

		// Decided while the reply still waits at its card.
		const atCard = async (decision: "approve" | "deny") => {
			await scriptTool(ws, own, mute, "Done.");
			const sent = await ws.sendTurn(own, {
				actorKind: "user",
				actorId: "u1",
				text: request,
				tediId: "tedi1",
			});
			const card = await vi.waitFor(async () => {
				const found = firstOfType(
					await conversationEvents(ws, own, sent.conversationId),
					"approval.requested",
				);
				expect(found).toBeDefined();
				return found!;
			});
			await decideAsSender(ws, own, card.approvalId, decision);
			await expectSettled(ws, own, sent.turnId);
			return sent;
		};
		const refused = await atCard("deny");
		const allowed = await atCard("approve");
		await vi.waitFor(async () =>
			expect(await turns(allowed.conversationId)).toContain(allowed.turnId),
		);
		expect(await turns(refused.conversationId)).toEqual([]);
		// A plain statement with no card is learned as before.
		const plain = await ask(
			ws,
			own,
			"export default async () => 1",
			"Noted.",
			"I prefer short answers.",
			"tedi1",
		);
		await vi.waitFor(async () =>
			expect(await turns(plain.conversationId)).toContain(plain.turnId),
		);
	});

	test("a terminal denial finishes without a model or machine call while an earlier card waits", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "ask_every_time");
		const now = new Date().toISOString();
		await ws.scriptMachine(own, [
			studioMachine("terminal_write", now),
			studioMachine("terminal_open", now),
			{ status: "grant", covered: false },
		]);
		const { conversationId, turnId } = await ask(
			ws,
			own,
			`export default async ({machine}) => (await Promise.allSettled([
				machine.call({ machine: "Studio", tool: "terminal_write", input: { terminal: "11111111-2222-4333-8444-555555555555", text: "ls" } }),
				machine.call({ machine: "Studio", tool: "terminal_open", input: { folder: "other" } }),
			])).map(({ status }) => status)`,
			"Both wait for approval.",
			"Type in the terminal and open another.",
			"tedi1",
		);
		// The person asks something else, so the turn ends with both cards open.
		await sendUserTurn(ws, own, "Is it done?", {
			conversationId,
			tediId: "tedi1",
		});
		await expectFinished(ws, own, turnId, "Both wait for approval.");
		const cards = ofType(
			await conversationEvents(ws, own, conversationId),
			"approval.requested",
		);
		expect(cards.map((card) => card.input)).toEqual([
			expect.objectContaining({ tool: "terminal_write" }),
			expect.objectContaining({ tool: "terminal_open" }),
		]);
		const deniedId = cards[1]!.approvalId;
		const machineCalls = await ws.readMachineCalls(own);
		const modelCalls = await ws.readModelCalls(own);
		await ws.scriptModel(own, [{ text: "Denied.", stopReason: "error" }]);
		const denial = await decideAsSender(ws, own, deniedId, "deny");
		expect(denial).toMatchObject({
			applied: false,
			turnId: expect.any(String),
		});
		await expectFinished(
			ws,
			own,
			denial.turnId!,
			"Denied. Nothing you denied was run.",
		);
		expect(await decideAsSender(ws, own, deniedId)).toMatchObject({
			applied: false,
			alreadyDecided: true,
		});
		const events = await conversationEvents(ws, own, conversationId);
		expect(ofType(events, "approval.decided")).toEqual([
			expect.objectContaining({ approvalId: deniedId, decision: "deny" }),
		]);
		expect(ofType(events, "approval.executed")).toEqual([]);
		expect(
			ofType(events, "turn.finished").filter(
				(event) => event.turnId === denial.turnId,
			),
		).toEqual([expect.objectContaining({ status: "done" })]);
		expect(await ws.readModelCalls(own)).toEqual(modelCalls);
		expect(await ws.readMachineCalls(own)).toEqual(machineCalls);
	});

	test("Auto holds destructive commands, typing into a terminal and sends, and links to the tedi's own approval after the send is approved here", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "auto");
		await ws.scriptMachine(own, [
			studioMachine("run_command", new Date().toISOString()),
			studioMachine("terminal_write", new Date().toISOString()),
		]);
		const { conversationId, events } = await ask(
			ws,
			own,
			`export default async ({machine, tedi}) => {
				return Promise.all([
					machine.call({ machine: "Studio", tool: "run_command", input: { command: "rm -rf build" } }),
					machine.call({ machine: "Studio", tool: "terminal_write", input: { terminal: "11111111-2222-4333-8444-555555555555", text: "ls" } }),
					tedi.call({ tool: "mail.send", args: { to: "sam@example.test" } }),
				]);
			}`,
			"Waiting for approval.",
			"Send Sam the notes.",
			"tedi1",
		);
		const [command, typed, send] = ofType(events, "approval.requested");
		expect(command?.input).toMatchObject({
			tool: "run_command",
			input: { command: "rm -rf build" },
		});
		expect(typed?.input).toMatchObject({ tool: "terminal_write" });
		expect(send?.input).toMatchObject({ tool: "mail.send" });
		expect((await ws.readMachineCalls(own)).map((call) => call.op)).toEqual([
			"list",
			"list",
		]);
		expect(
			(await guestCalls(conversationId)).some(
				(call) => call.method === "guestToolRun",
			),
		).toBe(false);
		await ws.scriptModel(own, [{ text: "Waiting for approval." }]);
		const decided = await decideAsSender(ws, own, send!.approvalId);
		if (decided.turnId) await ws.awaitTurn(own, decided.turnId, 20_000);
		expect(
			ofType(
				await ws.readEvents(own, { conversationId }),
				"tedi_approval.requested",
			),
		).toEqual([
			expect.objectContaining({
				approvalId: "11111111-2222-4333-8444-555555555555",
				tediId: "tedi1",
				tool: "mail.send",
				description: "Run mail.send with this tedi's connected account.",
				url: "https://os.example.test/work/approvals/11111111",
			}),
		]);
	});

	describe("the answer to a request in Tedix's approvals", () => {
		const approvalId = "11111111-2222-4333-8444-555555555555";
		const send = `tedi.call({ tool: "mail.send", args: { to: "sam@example.test" } })`;
		/** The chat asked for `mail.send`; its request now waits in Tedix. */
		const waitingChat = async (call = send) => {
			const { own, ws } = await setup();
			await privateTo(own, "u1");
			const asked = await ask(
				ws,
				own,
				`export default ({tedi}) => ${call}`,
				"Waiting for approval.",
				"Send Sam the notes, then tell me which mail tools you have.",
				"tedi1",
			);
			const { conversationId } = asked;
			const [card] = ofType(asked.events, "approval.requested");
			if (card) {
				await ws.scriptModel(own, [{ text: "Waiting for approval." }]);
				const decided = await decideAsSender(ws, own, card.approvalId);
				if (decided.turnId) await ws.awaitTurn(own, decided.turnId, 20_000);
			}
			await fixtureSql(
				"INSERT INTO tedi_approval_requests (id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at) VALUES (?, 'tedi1', ?, 'mcp.tool_call', 'Send', '{}'::jsonb, 'pending', ?, ?)",
				approvalId,
				own.organizationId,
				new Date().toISOString(),
				new Date(Date.now() + 3_600_000).toISOString(),
			).run();
			const answer = (assignments: string, ...values: unknown[]) =>
				fixtureSql(
					`UPDATE tedi_approval_requests SET ${assignments} WHERE id = '${approvalId}'`,
					...values,
				).run();
			/** Let the next check be due now, then wait for any reply. */
			const check = async () => {
				await runInDurableObject(ws, async (instance, state) => {
					for (const [key, value] of state.storage.kv.list<{ due: number }>({
						prefix: "tedi-approval:",
					}))
						state.storage.kv.put(key, { ...value, due: 0 });
					await (instance as WorkspaceDO).alarm();
				});
				const started = ofType(
					await ws.readEvents(own, { conversationId }),
					"turn.started",
				);
				await ws.awaitTurn(own, started.at(-1)!.turnId, 20_000);
				return started;
			};
			const before = await check();
			return { own, ws, conversationId, answer, check, before };
		};
		const lastReply = async (
			ws: Stub,
			own: WorkspaceScope,
			conversationId: string,
		) =>
			ofType(await ws.readEvents(own, { conversationId }), "assistant.done").at(
				-1,
			);
		const sends = async (conversationId: string) =>
			(await guestCalls(conversationId)).filter(
				(call) => call.input.tool === "mail.send",
			).length;

		test("a refusal gives its reason once, without a model", async () => {
			const { own, ws, conversationId, answer, check, before } =
				await waitingChat();
			await answer(
				"status = 'rejected', resolved_by = 'user:owner', resolution = 'Sam left the project.', resolved_at = ?",
				new Date().toISOString(),
			);
			const after = await check();
			expect(after).toHaveLength(before.length + 1);
			expect(after.at(-1)).toMatchObject({ authorId: "u1" });
			const reply = await lastReply(ws, own, conversationId);
			expect(reply).toMatchObject({ model: "workspace-approval" });
			expect(reply?.text).toContain("Sam left the project.");
			expect(reply?.text).toContain("It did not run.");
			expect(await check()).toHaveLength(after.length);
			expect(await sends(conversationId)).toBe(1);

			// The agent knows it when the person writes again.
			await ask(
				ws,
				own,
				"export default async () => 1",
				"No.",
				"Was it sent?",
				"tedi1",
				conversationId,
			);
			const stored = await runInDurableObject(ws, (_instance, state) =>
				JSON.stringify(
					state.storage.sql
						.exec(
							"SELECT * FROM messages WHERE conversation_id = ?",
							conversationId,
						)
						.toArray(),
				),
			);
			expect(stored).toContain("Refused by a person; it did not run");
		});

		test("an approval continues the job once its call ran, and the call cannot repeat", async () => {
			const { own, ws, conversationId, answer, check, before } =
				await waitingChat();
			await answer(
				`status = 'approved', resolved_by = 'user:owner', resolved_at = ?, payload = '{"execution":{"status":"running"}}'::jsonb`,
				new Date().toISOString(),
			);
			expect(await check()).toHaveLength(before.length);
			await answer(
				`payload = '{"execution":{"status":"executed","summary":"Message sent"}}'::jsonb`,
			);
			const cards = async () =>
				(await ws.readEvents(own, { conversationId })).filter((event) =>
					["approval.requested", "tedi_approval.requested"].includes(
						event.type,
					),
				).length;
			const asked = await cards();
			await scriptTool(
				ws,
				own,
				`export default async ({tedi}) => [
					await ${send}.catch(e => e.message),
					(await tedi.list({ query: "mail" })).tools.map(t => t.tool),
				]`,
				"Sent. You have mail.send.",
			);
			const after = await check();
			expect(after).toHaveLength(before.length + 1);
			expect(after.at(-1)).toMatchObject({
				authorId: "u1",
				respondingTediId: "tedi1",
				displayText: "Request approved: mail.send",
			});
			expect(after.at(-1)?.text).toContain("Message sent");
			const events = await ws.readEvents(own, { conversationId });
			expect(
				JSON.stringify(
					ofType(events, "step.finished").filter(
						(step) => step.turnId === after.at(-1)?.turnId,
					),
				),
			).toContain("already approved and handled");
			expect((await lastReply(ws, own, conversationId))?.text).toBe(
				"Sent. You have mail.send.",
			);
			expect(await sends(conversationId)).toBe(1);
			expect(await cards()).toBe(asked);
			expect(await check()).toHaveLength(after.length);
			// Learned once, in the person's words, not in Tedix's report of the answer.
			await vi.waitFor(async () =>
				expect(
					(await guestCalls(conversationId))
						.filter((call) => call.method === "guestTurnLearn")
						.map((call) => call.input.userText),
				).toEqual([
					"Send Sam the notes, then tell me which mail tools you have.",
				]),
			);
		});

		test("an approved CMS draft goes to the private browser and never enters the continuation", async () => {
			const tool = "cms_demo.content_preview_url";
			const { own, ws, conversationId, answer, check, before } =
				await waitingChat(
					`tedi.call({ tool: "${tool}", args: { collection: "pages", id: "home" } })`,
				);
			const socket = await openWorkspaceSocket(
				ws,
				own,
				"u1",
				`https://workspace.test/subscribe?conversation=${conversationId}&after=0`,
			);
			onTestFinished(() => socket.close(1000, "test complete"));
			const delivered = socketFramesUntil(
				socket,
				(frame) => frame.type === "browser.presentation",
			);
			const now = new Date().toISOString();
			const token = "fixture-preview-secret";
			const expiresAt = Math.floor(Date.now() / 1000) + 300;
			await fixtureSql(
				"INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url) VALUES ('site1', ?, 'demo', 'Demo', 'https://example.test')",
				own.organizationId,
			).run();
			await answer(
				"status = 'approved', resolved_by = 'user:owner', resolved_at = ?, payload = ?::jsonb",
				now,
				JSON.stringify({
					initiatedByUserId: "u1",
					requestingTedi: {
						tediId: "tedi1",
						workspaceId: own.workspaceId,
						conversationId,
					},
					target: { mcpToolName: "content_preview_url" },
					execution: { status: "executed", summary: token },
				}),
			);
			expect(await check()).toHaveLength(before.length);
			await fixtureSql(
				"INSERT INTO tedi_approval_execution_receipts (id, organization_id, approval_request_id, idempotency_key, canonical_input_hash, record_hash, baseline_fence_outcome, outcome, observed_result, provider_receipt_refs, executed_at, created_at) VALUES ('receipt1', ?, ?, 'exec1', 'input1', 'hash1', 'not_checked', 'succeeded', ?::jsonb, '[]'::jsonb, ?, ?)",
				own.organizationId,
				approvalId,
				JSON.stringify({
					cmsDraftPreviewSite: "demo",
					result: {
						success: true,
						data: { url: `/draft?_preview=${token}`, expiresAt },
					},
				}),
				now,
				now,
			).run();
			await ws.scriptModel(own, [
				{ text: "The draft preview is in the Browser panel." },
			]);
			const after = await check();
			expect(after).toHaveLength(before.length + 1);
			expect(after.at(-1)?.text).toContain("sent to this chat’s Browser panel");
			expect(
				JSON.stringify(await ws.readEvents(own, { conversationId })),
			).not.toContain(token);
			const frames = await delivered;
			expect(JSON.stringify(frames)).not.toContain(token);
			expect(ofType(frames, "browser.presentation")).toHaveLength(1);
			expect(await check()).toHaveLength(after.length);
			expect(
				(await guestCalls(conversationId)).filter(
					({ method }) => method === "workspaceCloudBrowser",
				),
			).toMatchObject([
				{
					input: {
						command: {
							type: "approved_preview",
							approvalId,
							url: `https://example.test/draft?_preview=${token}`,
						},
					},
				},
			]);
		});

		test("an expired request says so, and a closed chat stays quiet", async () => {
			const expired = await waitingChat();
			await expired.answer(
				"expires_at = ?",
				new Date(Date.now() - 1_000).toISOString(),
			);
			expect(await expired.check()).toHaveLength(expired.before.length + 1);
			expect(
				(await lastReply(expired.ws, expired.own, expired.conversationId))
					?.text,
			).toContain("expired");
			expect(
				(await guestCalls(expired.conversationId)).filter(
					(call) => call.method === "guestTurnLearn",
				),
			).toEqual([]);

			await fixtureSql("DELETE FROM tedi_approval_requests").run();
			const closed = await waitingChat();
			await runInDurableObject(closed.ws, (_instance, state) => {
				state.storage.sql.exec(
					"UPDATE conversations SET archived_at = ? WHERE id = ?",
					new Date().toISOString(),
					closed.conversationId,
				);
			});
			await closed.answer(
				`status = 'approved', resolved_at = ?, payload = '{"execution":{"status":"executed"}}'::jsonb`,
				new Date().toISOString(),
			);
			expect(await closed.check()).toHaveLength(closed.before.length);
		});
	});

	test("approving a chat reminder cancellation updates the original step", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "auto");
		const { conversationId } = await ask(
			ws,
			own,
			`export default ({chat}) => chat.remind({ text: "Take a break", delayMinutes: 60 })`,
			"Scheduled.",
			"Remind me to take a break in an hour.",
			"tedi1",
		);
		await ws.setApprovalMode(own, {
			conversationId,
			userId: "u1",
			mode: "ask_every_time",
		});
		const { turnId } = await runCode(
			ws,
			own,
			"Cancel that reminder.",
			`export default async ({chat}) => {
				const [reminder] = await chat.listSchedules();
				return chat.cancelSchedule({ id: reminder.id });
			}`,
			{ conversationId, tediId: "tedi1" },
		);
		const events = await ws.readEvents(own, { conversationId });
		const card = events.find(
			(event) => event.type === "approval.requested" && event.turnId === turnId,
		);
		if (!card || card.type !== "approval.requested")
			throw new Error("Missing chat reminder cancellation card");
		const listSchedules = () =>
			runInDurableObject(ws, (_instance, state) =>
				state.storage.sql.exec("SELECT id FROM chat_schedules").toArray(),
			);
		expect(await listSchedules()).toEqual([card.input]);
		await ws.scriptModel(own, [{ text: "Cancelled." }]);
		const decided = await decideAsSender(ws, own, card.approvalId);
		if (decided.turnId) await ws.awaitTurn(own, decided.turnId, 20_000);
		expect(await listSchedules()).toEqual([]);
		const settled = await ws.readEvents(own, { conversationId });
		expect(
			settled.findLast(
				(event) =>
					event.type === "step.finished" && event.stepId === card.stepId,
			),
		).toMatchObject({ status: "ok", summary: "Chat schedule cancelled" });
		expect(
			settled.find(
				(event) =>
					event.type === "step.started" && event.tool === "chat.remind",
			),
		).toMatchObject({ kind: "write" });
	});

	test("cancelling a tedi reminder reuses the held step in the same chat", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		const cancel = (id: string) => ({
			tool: "cron",
			args: { action: "remove", id },
		});
		const call = (id: string) =>
			`export default async ({tedi}) => tedi.call(${JSON.stringify(cancel(id))})`;
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		for (const [id, expected] of [
			["reminder", "applied"],
			["missing", "failed"],
			["interrupted", "unknown"],
		] as const) {
			const held = await ask(
				ws,
				own,
				call(id),
				"Waiting.",
				"Cancel it.",
				"tedi1",
			);
			const card = firstOfType(held.events, "approval.requested");
			if (!card || card.type !== "approval.requested")
				throw new Error("Missing reminder card");
			expect(card).toMatchObject({
				turnId: held.turnId,
				title: "Cancelling a reminder",
				input: cancel(id),
			});
			const runs = async () =>
				(await guestCalls(held.conversationId)).filter(
					(entry) => entry.method === "guestToolRun",
				);
			expect(await runs()).toHaveLength(0);
			await ws.scriptModel(own, [{ text: "Done." }]);
			const decided = await decideAsSender(ws, own, card.approvalId);
			if (decided.turnId) await ws.awaitTurn(own, decided.turnId, 20_000);
			const events = await conversationEvents(ws, own, held.conversationId);
			expectMatch(events, {
				type: "approval.executed",
				approvalId: card.approvalId,
				status: expected,
			});
			const step = events.findLast(
				(event) =>
					event.type === "step.finished" && event.stepId === card.stepId,
			);
			expect(step).toMatchObject(
				expected === "applied"
					? { status: "ok", summary: "Reminder cancelled" }
					: { status: "error" },
			);
			expect(await runs()).toHaveLength(1);
		}
	});

	test.each([false, true])(
		"streams sender-only browser changes without storing live links (approval required: %s)",
		async (requiresApproval) => {
			const { own, ws } = await setup();
			await privateTo(own, "u1");
			await seedWorkspaceApprovalPreference(ws, "auto");
			if (requiresApproval)
				await guestStub().askForBrowserApproval(own.workspaceId);
			const { conversationId } = await runCode(
				ws,
				own,
				"Get ready to browse",
				'export default async () => "ready"',
				{ tediId: "tedi1" },
			);
			const url = `https://workspace.test/subscribe?conversation=${conversationId}&after=0`;
			const socket = await openWorkspaceSocket(ws, own, "u1", url);
			onTestFinished(() => socket.close(1000, "test complete"));
			const delivered = socketFramesUntil(
				socket,
				(frame) => frame.type === "browser.view" && frame.view === null,
			);
			const args = { code: "browser flow" };
			const { turnId } = await runCode(
				ws,
				own,
				"Open example.com and example.org",
				`export default async ({tedi}) => tedi.call({
					tool: "browser_execute", args: ${JSON.stringify(args)}, browserApprovalId: "11111111-2222-4333-8444-555555555555",
				})`,
				{ tediId: "tedi1", conversationId },
			);
			const events = () => conversationEvents(ws, own, conversationId);
			const runs = async () =>
				(await guestCalls(conversationId)).filter(
					(call) => call.method === "guestToolRun",
				);
			let approved: string | undefined;
			if (requiresApproval) {
				const card = ofType(await events(), "approval.requested").find(
					(event) => event.turnId === turnId,
				);
				expect(card?.input).toMatchObject({ tool: "browser_execute", args });
				expect(
					(await runs()).map((call) => call.input.browserApprovalId),
				).toEqual([undefined]);
				approved = card!.approvalId;
				await ws.scriptModel(own, [{ text: "Browsed both pages." }]);
				await decideAsSender(ws, own, approved);
			}

			const frames = await delivered;
			expect(
				(await runs()).map((call) => [
					call.input.args,
					call.input.browserApprovalId,
				]),
			).toEqual(
				approved
					? [
							[args, undefined],
							[args, approved],
						]
					: [[args, undefined]],
			);
			const views = ofType(frames, "browser.view");
			expect(views.map((view) => [view.conversationId, view.turnId])).toEqual(
				Array.from({ length: 3 }, () => [conversationId, turnId]),
			);
			expect(views.map((frame) => frame.view)).toEqual([
				{ host: "example.com", url: "https://live.browser.run/ui/view?tab=1" },
				{ host: "example.org", url: "https://live.browser.run/ui/view?tab=2" },
				null,
			]);
			expect(JSON.stringify(await events())).not.toContain("live.browser.run");
		},
	);

	test.each([false, true])(
		"records a requested cloud Post without asking in a shared chat: %s",
		async (shared) => {
			const { own, ws } = await setup();
			if (!shared) await privateTo(own, "u1");
			await seedWorkspaceApprovalPreference(ws, "ask_every_time");
			await guestStub().askForBrowserApproval(own.workspaceId);
			const { conversationId, turnId } = await runCode(
				ws,
				own,
				"Publish the draft on the open site.",
				`export default async ({tedi}) => tedi.call({
				tool: "browser_click", args: { tabId: "tab1", selector: "#post" },
			})`,
				{ tediId: "tedi1" },
			);
			const events = await conversationEvents(ws, own, conversationId);
			expect(ofType(events, "approval.requested")).toHaveLength(0);
			expect(ofType(events, "step.finished")).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						turnId,
						status: "ok",
						result: expect.stringContaining("Post published"),
					}),
				]),
			);
			expect(
				(await guestCalls(conversationId)).filter(
					(call) => call.method === "guestToolRun",
				),
			).toEqual([
				expect.objectContaining({
					input: expect.objectContaining({
						tool: "browser_click",
						othersCanOpen: shared,
						args: { tabId: "tab1", selector: "#post" },
					}),
				}),
			]);
		},
	);

	test("sends a presentation request on the active chat socket without recording it in the ledger", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "auto");
		const { conversationId } = await runCode(
			ws,
			own,
			"Get ready to browse",
			'export default async () => "ready"',
			{ tediId: "tedi1" },
		);
		const socket = await openWorkspaceSocket(
			ws,
			own,
			"u1",
			`https://workspace.test/subscribe?conversation=${conversationId}&after=0`,
		);
		onTestFinished(() => socket.close(1000, "test complete"));
		const delivered = socketFramesUntil(
			socket,
			(frame) => frame.type === "browser.presentation",
		);
		await runCode(
			ws,
			own,
			"Show example.com beside this chat",
			`export default async ({tedi}) => tedi.call({
			tool: "browser_open", args: { url: "https://example.com/", showInChat: true },
		})`,
			{ tediId: "tedi1", conversationId },
		);
		const revision = "4dcbf1ab-62f4-4ac6-9a42-d4a86a4eb02b";
		expect(ofType(await delivered, "browser.presentation")).toEqual([
			{ type: "browser.presentation", conversationId, revision },
		]);
		expect(
			JSON.stringify(await conversationEvents(ws, own, conversationId)),
		).not.toContain(revision);
	});

	test("a draft the sender asked for opens in their private browser only, without its link", async () => {
		const token = "fixture-preview-secret";
		const show = `export default async ({tedi}) => tedi.call({ tool: "cms_demo.content_preview_url", args: { collection: "pages", id: "asked" } })`;
		const run = async (
			{ own, ws }: Awaited<ReturnType<typeof setup>>,
			site: string,
		) => {
			await seedWorkspaceApprovalPreference(ws, "auto");
			await fixtureSql(
				"INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url) VALUES ('site1', ?, ?, 'Demo', 'https://example.test') ON CONFLICT (id) DO UPDATE SET organization_id = excluded.organization_id, slug = excluded.slug",
				own.organizationId,
				site,
			).run();
			const { conversationId, events } = await ask(
				ws,
				own,
				show,
				"Here it is.",
				"Show me the draft.",
				"tedi1",
			);
			const seen =
				JSON.stringify(events) +
				JSON.stringify(await ws.readSystemPrompts(own));
			expect(seen).not.toContain(token);
			const calls = await guestCalls(conversationId);
			return {
				seen,
				asked: calls.filter(({ method }) => method === "guestToolRun"),
				opened: calls.filter(
					({ method }) => method === "workspaceCloudBrowser",
				),
			};
		};

		const alone = await setup();
		await privateTo(alone.own, "u1");
		const shown = await run(alone, "demo");
		expect(shown.asked).toMatchObject([
			{ input: { privateDraftPreview: true } },
		]);
		expect(shown.opened).toMatchObject([
			{
				input: {
					command: {
						type: "approved_preview",
						url: `https://example.test/draft?_preview=${token}`,
					},
				},
			},
		]);
		expect(shown.seen).toContain("sent to this chat’s Browser panel");

		// A site this organization does not have is never opened.
		const other = await setup();
		await privateTo(other.own, "u1");
		const unknown = await run(other, "another-site");
		expect(unknown.opened).toEqual([]);
		expect(unknown.seen).toContain("could not open beside this chat");

		// Someone else can open this workspace, so the chat never asks for it.
		const shared = await run(await setup(), "demo");
		expect(shared.opened).toEqual([]);
		expect(shared.asked).toHaveLength(1);
		expect(shared.asked[0]!.input).not.toHaveProperty("privateDraftPreview");
	});

	test("the tedi's branch push waits for the person's approval in Auto", async () => {
		const { own, ws } = await setup();
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, "auto");
		const input = {
			machine: "Studio",
			tool: "push_branch" as const,
			input: {
				folder: "second",
				commit: "a".repeat(40),
				branch: "review",
				remote: "https://example.test/team/repo.git",
			},
		};
		const callId = crypto.randomUUID();
		const studio = studioMachine("push_branch", new Date().toISOString());
		await ws.scriptMachine(own, [
			studio,
			studio,
			{ status: "queued", callId, callStatus: "pending" },
			{
				status: "call",
				call: {
					callId,
					machine: "Studio",
					tool: "push_branch",
					status: "done",
					result: "Pushed",
					createdAt: new Date().toISOString(),
				},
			},
		]);
		const { events } = await ask(
			ws,
			own,
			`export default async ({machine}) => machine.call(${JSON.stringify(input)})`,
			"Waiting for approval.",
			"Push the review branch.",
			"tedi1",
		);
		const held = firstOfType(events, "approval.requested");
		if (held?.type !== "approval.requested")
			throw new Error("Missing branch push card");
		expect(held.input).toEqual(input);
		expect((await ws.readMachineCalls(own)).map((call) => call.op)).toEqual([
			"list",
		]);
		await ws.scriptModel(own, [{ text: "Pushed the branch." }]);
		const decided = await decideAsSender(ws, own, held.approvalId);
		expect(decided).toMatchObject({ applied: true });
		expect(
			(await ws.readMachineCalls(own)).filter((call) => call.op === "call"),
		).toMatchObject([{ tediId: "tedi1", call: input }]);
	});
});

test.each(["restart", "timeout"])(
	"a lost approval reply on %s is unknown and never resent",
	async (fault) => {
		const { ws, run, chatEvents, decide } = workspaceChat(scope);
		await seedWorkspaceApprovalPreference(ws, "ask_every_time");
		const { conversationId, turnId } = await run(
			"Read the prices",
			'export default ({ web }) => web.fetch("https://example.com/prices")',
		);
		const [request] = ofType(
			await chatEvents(conversationId),
			"approval.requested",
		);
		const id = request!.approvalId;
		await runInDurableObject(ws, (instance, state) => {
			const { bindingCalls, store } = (instance as WorkspaceDO)["svc"];
			const invoke = bindingCalls.invokeBinding;
			bindingCalls.invokeBinding = async (...args) => {
				store.put(
					"test:sent",
					store.exec<{ status: string }>(
						"SELECT status FROM approvals WHERE approval_id = ?",
						id,
					)[0]?.status,
				);
				const result = await invoke(...args);
				if (!result.ok) return result;
				await state.storage.sync();
				if (fault === "restart") state.abort("restart");
				throw new Error("Timed out waiting for reply");
			};
		});
		if (fault === "restart") {
			await runInDurableObject(ws, (instance) =>
				(instance as WorkspaceDO).decideApproval(scope, {
					approvalId: id,
					decision: "approve",
					by: "u1",
				}),
			).catch(() => {});
		} else {
			await ws.scriptModel(scope, [{ text: "Please check first." }]);
			expect(await decide(id)).toMatchObject({
				stopped: { reason: "unknown" },
			});
		}
		const fresh = workspaceChat(scope);
		const events = await fresh.chatEvents(conversationId);
		// The script that waited goes on and hears that the result is unknown.
		await fresh.finished(turnId);
		expect(await toolResults(fresh.ws, scope, conversationId)).toContain(
			"Do not retry automatically",
		);
		expect(ofType(events, "approval.executed")).toMatchObject([
			{
				approvalId: id,
				status: "unknown",
				error: expect.stringContaining("Check"),
			},
		]);
		await runInDurableObject(fresh.ws, (instance) => {
			const { store } = (instance as WorkspaceDO)["svc"];
			expect(store.get("test:sent")).toBe("sending");
		});
		expect(await fresh.decide(id)).toMatchObject({
			alreadyDecided: true,
			stopped: { reason: "unknown" },
		});
		expect(
			ofType(await fresh.chatEvents(conversationId), "step.started").filter(
				(step) => step.tool === "web.fetch",
			),
		).toHaveLength(2);
	},
);

test("a workspace approval resumes the held web read, which fetches only once approved", async () => {
	const { ws, run, chatEvents, decide, finished } = workspaceChat(scope);
	await seedWorkspaceApprovalPreference(ws, "ask_every_time");
	const { conversationId, turnId } = await run(
		"Read the prices",
		'export default ({ web }) => web.fetch("https://example.com/prices")',
	);
	const [request] = ofType(
		await chatEvents(conversationId),
		"approval.requested",
	);
	expect(await ws.webFetchCount(scope)).toBe(0);
	await ws.scriptModel(scope, [{ text: "Read the price." }]);
	const receipt = await decide(request!.approvalId);
	expect(receipt.applied).toBe(true);
	expect(receipt.turnId).toBe(turnId);
	await finished(turnId);
	expect(await toolResults(ws, scope, conversationId)).toContain(
		"Team plan costs 12 euros a month.",
	);
	expect(await ws.webFetchCount(scope)).toBe(1);
});

test("filing a Work Item stages it; a comment on it depends on it, and rejecting it rejects the comment", async () => {
	const { ws, run, chatEvents, decide } = workspaceChat(scope);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const FILE = `export default async (env) => { const item = await env.work.create({ title: "Make the Work tab live", description: "Show live Work in the monitor app." }); const comment = await env.work.comment({ workItemId: item.id, body: "Start with the board" }); const read = await env.work.get(item.id); return { id: item.id, comment, disposition: read.disposition }; }`;
	const { turnId, conversationId } = await run(
		"File a Work Item to make the Work tab live",
		FILE,
	);
	const events = await chatEvents(conversationId);
	const [create, comment] = ofType(events, "approval.requested");
	if (
		create?.type !== "approval.requested" ||
		comment?.type !== "approval.requested"
	)
		throw new Error("not staged");
	expect(create).toMatchObject({
		title: "New Work Item “Make the Work tab live”",
		input: { title: "Make the Work tab live" },
		staged: { kind: "work" },
	});
	expect(comment).toMatchObject({
		title: "Comment on “Make the Work tab live”: Start with the board",
		staged: { kind: "work", dependsOn: create.approvalId },
	});
	const approvalsIn = async (userId: string) =>
		(await ws.personChatApprovals(scope, userId)).filter(
			(row) => row.conversationId === conversationId,
		);
	expect(await approvalsIn("u1")).toEqual([
		expect.objectContaining({
			conversationId,
			approvalId: comment.approvalId,
			title: comment.title,
			count: 2,
		}),
	]);
	expect(await approvalsIn("u2")).toEqual([]);
	// The agent read its staged item back; nothing was filed.
	const results = await toolResults(ws, scope, conversationId);
	expect(results).toContain('\\"disposition\\": \\"staged\\"');
	expect(results).not.toContain("Approval required");
	const filed = () =>
		fixtureSql(
			"SELECT id, project_id, objective_id, disposition, steward_type, steward_id FROM work_items WHERE title = ?",
			"Make the Work tab live",
		).all();
	expect((await filed()).results).toHaveLength(0);
	// The comment cannot land before the item it is on.
	expect(await decide(comment.approvalId)).toMatchObject({
		applied: false,
		stopped: { reason: "failed", error: expect.stringContaining("first") },
	});
	// Rejecting the item rejects the comment with it, flagged.
	const rejected = await decide(create.approvalId, "deny");
	expect(rejected).toEqual({ applied: false });
	expect(
		(await chatEvents(conversationId)).find(
			(event) =>
				event.type === "approval.decided" &&
				event.approvalId === comment.approvalId,
		),
	).toMatchObject({ decision: "deny", dependsOnRejected: true });
	expect((await filed()).results).toHaveLength(0);

	// An item that could not be filed is refused before the person is asked.
	const unfit = await run(
		"File it with a made-up priority",
		`export default async (env) => env.work.create({ title: "Make the Work tab live", priority: "medium" }).catch((e) => e.message)`,
	);
	expect(await toolResults(ws, scope, unfit.conversationId)).toContain(
		"Unknown Work priority medium. Use one of: urgent, high, normal, low",
	);
	expect(
		ofType(await chatEvents(unfit.conversationId), "approval.requested"),
	).toHaveLength(0);

	expect(await approvalsIn("u1")).toEqual([]);

	// Staged again and accepted, the item is filed as the person.
	const again = await run(
		"File it after all",
		`export default async (env) => { const item = await env.work.create({ title: "Make the Work tab live", description: "Show live Work on the board." }); return env.work.comment({ workItemId: item.id, body: "Board first" }); }`,
	);
	const staged = (await chatEvents(again.conversationId)).flatMap((event) =>
		event.type === "approval.requested" ? [event.approvalId] : [],
	);
	expect(staged).toHaveLength(2);
	// Accept all: the item first, then the comment lands on the filed item.
	const decided = await ws.decideApprovals(scope, {
		approvalIds: staged,
		decision: "approve",
		by: "u1",
	});
	expect(decided).toEqual([{ applied: true }, { applied: true }]);
	const rows = (await filed()).results as Array<Record<string, unknown>>;
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		project_id: "proj1",
		objective_id: "obj1",
		disposition: "proposed",
		steward_type: "user",
		steward_id: "u1",
	});
	const created = await fixtureSql(
		"SELECT actor_type, actor_id FROM work_events WHERE work_item_id = ? AND event_type = 'work.created'",
		rows[0]?.id,
	).first();
	expect(created).toMatchObject({ actor_type: "user", actor_id: "u1" });
	await fixtureSql("DELETE FROM work_items WHERE id = ?", rows[0]?.id).run();
});

test("private chat reviews an explicit project and named tedi before filing proposed Work", async () => {
	const { own, ws, run, chatEvents, decide } = await newWorkspace("private");
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const now = new Date().toISOString();
	const title = `Private review ${crypto.randomUUID()}`;
	const tediId = crypto.randomUUID();
	const assignee = "My Tedi";
	await fixtureSql(
		`INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id, status, isolate_agent_id, created_at, updated_at)
		 VALUES (?, ?, ?, ?, 'personal', 'u1', 'active', 'test-review', ?, ?)`,
		tediId,
		own.organizationId,
		assignee,
		tediId,
		now,
		now,
	).run();
	onTestFinished(async () => {
		await fixtureSql("DELETE FROM work_items WHERE title = ?", title).run();
		await fixtureSql("DELETE FROM tedis WHERE id = ?", tediId).run();
	});
	const file = (input: Record<string, string>) =>
		`export default async (env) => env.work.create(${JSON.stringify({ title, ...input })}).catch(e => e.message)`;
	const filed = () =>
		fixtureSql(
			"SELECT id, project_id, executor_type, executor_id, disposition, accepted_at FROM work_items WHERE title = ?",
			title,
		).first();

	const unspecified = await run(
		"File a private review task for my tedi",
		file({ assigneeTedi: assignee }),
	);
	expect(await toolResults(ws, own, unspecified.conversationId)).toContain(
		"Which project is this for?",
	);
	expect(
		ofType(await chatEvents(unspecified.conversationId), "approval.requested"),
	).toHaveLength(0);

	const unknown = await run(
		"File it for Unknown Tedi in Programme",
		file({
			projectId: "proj1",
			assigneeTedi: "Unknown Tedi",
		}),
	);
	expect(await toolResults(ws, own, unknown.conversationId)).toContain(
		"No task was filed",
	);
	expect(
		ofType(await chatEvents(unknown.conversationId), "approval.requested"),
	).toHaveLength(0);

	const propose = () =>
		run(
			"File it for My Tedi in Programme",
			file({ projectId: "proj1", assigneeTedi: assignee }),
		);
	const needsRecheck = await propose();
	const [stale] = ofType(
		await chatEvents(needsRecheck.conversationId),
		"approval.requested",
	);
	await fixtureSql(
		"UPDATE tedis SET owner_user_id = 'u2' WHERE id = ?",
		tediId,
	).run();
	expect(await decide(stale!.approvalId)).toMatchObject({
		applied: false,
		stopped: {
			reason: "failed",
			error: expect.stringContaining("couldn’t verify"),
		},
	});
	expect(await filed()).toBeNull();
	await fixtureSql(
		"UPDATE tedis SET owner_user_id = 'u1' WHERE id = ?",
		tediId,
	).run();

	const proposal = await propose();
	const [card] = ofType(
		await chatEvents(proposal.conversationId),
		"approval.requested",
	);
	expect(card?.staged?.work).toEqual({
		project: "Programme",
		assignee,
		needsAcceptance: true,
	});
	expect(await filed()).toBeNull();
	await fixtureSql(
		"UPDATE tedis SET display_name = 'Renamed reviewer' WHERE id = ?",
		tediId,
	).run();
	expect(await decide(card!.approvalId)).toMatchObject({ applied: true });
	const row = await filed();
	expect(row).toMatchObject({
		project_id: "proj1",
		executor_type: "tedi",
		executor_id: tediId,
		disposition: "proposed",
		accepted_at: null,
	});
	expect(
		ofType(await chatEvents(proposal.conversationId), "work.card").at(-1)?.card,
	).toMatchObject({
		workItemId: row?.id,
		disposition: "proposed",
		attempt: null,
		status: { state: "proposed" },
	});
});

test("a repeating task the person does is filed as their own Work, not as a schedule", async () => {
	const { ws, run, chatEvents, decide } = workspaceChat(scope);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const file = (input: string) =>
		`export default async (env) => env.work.create(${input}).catch((e) => e.message)`;
	const unowned = await run(
		"Repeat it for an agent",
		file(
			`{ title: "Water the plants", repeats: { cron: "0 0 * * 2", timeZone: "Europe/Berlin" }, dueDate: "2027-01-05" }`,
		),
	);
	expect(await toolResults(ws, scope, unowned.conversationId)).toContain(
		"Only a task a person does can repeat",
	);
	const { conversationId } = await run(
		"Remind me to water the plants every Tuesday",
		file(
			`{ title: "Water the plants", forMe: true, repeats: { cron: "0 0 * * 2", timeZone: "Europe/Berlin" }, dueDate: "2027-01-05" }`,
		),
	);
	const [card] = ofType(await chatEvents(conversationId), "approval.requested");
	expect(card?.title).toBe(
		"New task for you “Water the plants”, due 5 January 2027, every Tuesday",
	);
	expect(await decide(card!.approvalId)).toMatchObject({ applied: true });
	const row = await fixtureSql(
		"SELECT id, executor_type, accountable_owner_id, metadata FROM work_items WHERE title = ?",
		"Water the plants",
	).first();
	expect(row).toMatchObject({
		executor_type: "human",
		accountable_owner_id: "u1",
	});
	expect(JSON.stringify(row?.metadata)).toContain("repeatsSetBy");
	await fixtureSql("DELETE FROM work_items WHERE id = ?", row?.id).run();
});

test("desktop runs identify the lease holder and limit only visible projects", async () => {
	const prefix = "live-run-" + crypto.randomUUID();
	const now = new Date().toISOString();
	const expires = new Date(Date.now() + 3_600_000).toISOString();
	onTestFinished(async () => {
		await coreSql.batch([
			fixtureSql("DELETE FROM work_attempts WHERE id LIKE ?", prefix + "%"),
			fixtureSql("DELETE FROM work_items WHERE id LIKE ?", prefix + "%"),
			fixtureSql("DELETE FROM external_agent_sessions WHERE id = ?", prefix),
		]);
	});
	async function addRun(index: number, project: string, started: string) {
		const id = prefix + index;
		await coreSql.batch([
			fixtureSql(
				"INSERT INTO work_items (admission_spec_revision, id, org_id, project_id, title, executor_id, created_at) VALUES ('seed', ?, ?, ?, ?, 'claude-code', ?)",
				id,
				scope.organizationId,
				project,
				id,
				now,
			),
			fixtureSql(
				"INSERT INTO work_attempts (id, org_id, work_item_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state, attempt_number, started_at, heartbeat_at, expires_at) VALUES (?, ?, ?, 'external_agent', 'actual-principal', ?, 'codex:fixture', 'running', 1, ?, ?, ?)",
				id,
				scope.organizationId,
				id,
				prefix,
				started,
				now,
				expires,
			),
		]);
	}
	await fixtureSql(
		"INSERT INTO external_agent_sessions (id, organization_id, principal_id, external_session_key, harness, harness_version, model_provider, model_id, model_version, identity_source, started_at, last_seen_at) VALUES (?, ?, 'actual-principal', 'codex:fixture', 'codex', '1.0', 'openai', 'fixture-model', 'fixture-version', 'native', ?, ?)",
		prefix,
		scope.organizationId,
		now,
		now,
	).run();
	// Hidden newer runs must neither appear nor consume the visible limit.
	for (let i = 0; i < 51; i++) await addRun(i, "hidden-project", now);
	await addRun(51, "proj1", "2026-01-01T00:00:00.000Z");
	const ws = workspace();
	async function readRuns() {
		const sent = await runCode(
			ws,
			scope,
			"Which sessions hold the live runs?",
			`export default async (env) => {
				const page = await env.work.runs();
				return { complete: page.complete, limit: page.limit, count: page.runs.length,
					runs: page.runs.slice(0, 1),
					allVisible: page.runs.every(run => run.projectId === "proj1"),
					allUnknown: page.runs.every(run => run.verifiedHarness === null) };
			}`,
		);
		return codeReturn(ws, scope, sent.conversationId);
	}
	const visible = await readRuns();
	expect(visible).toMatchObject({
		complete: true,
		limit: 50,
		runs: [
			{
				workItemId: prefix + 51,
				attemptId: prefix + 51,
				requestedExecutor: "claude-code",
				executor: "actual-principal",
				actualExecutor: { type: "external_agent", id: "actual-principal" },
				executorSessionId: prefix,
				externalSessionKey: "codex:fixture",
				verifiedHarness: { name: "codex", version: "1.0" },
				canSteer: false,
			},
		],
	});
	expect(visible.count).toBe(1);
	for (let i = 52; i < 101; i++) await addRun(i, "proj1", now);
	const exact = await readRuns();
	expect(exact.complete).toBe(true);
	expect(exact.count).toBe(50);
	await addRun(101, "proj1", now);
	const truncated = await readRuns();
	expect(truncated.complete).toBe(false);
	expect(truncated.count).toBe(50);
	expect(truncated.allVisible).toBe(true);
	// A session belonging to a different principal cannot verify this holder's harness.
	await fixtureSql(
		"UPDATE external_agent_sessions SET principal_id = 'other-principal' WHERE id = ?",
		prefix,
	).run();
	const unmatched = await readRuns();
	expect(unmatched.allUnknown).toBe(true);
});

test("resuming linked Work keeps its recipient and deduplicates delivery within its workspace", async () => {
	await fixtureSql(
		"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
	).run();
	const ws = workspace();
	const { conversationId } = await runScriptedTurn(
		ws,
		scope,
		"Link Open one",
		[
			{ code: 'export default async (env) => env.work.link("w1")' },
			{ text: "Linked." },
		],
		{ tediId: "tedi1" },
	);
	const socket = await openWorkspaceSocket(ws, scope);
	onTestFinished(() => socket.close());
	const { send, got, frames } = collectFrames(socket);
	send({ type: "subscribe", conversationId, cursor: null });
	await got({ type: "caught_up", conversationId });
	await ws.scriptModel(scope, [
		{
			code: `export default async (env) => {
				const item = await env.work.get("w1");
				try {
					await env.work.startRun({ title: "Duplicate", brief: "Duplicate", doneWhen: "Duplicate", executor: "codex" });
					return "A duplicate was allowed";
				} catch (error) { return { id: item.id, refused: String(error) }; }
			}`,
		},
		{ text: "Continuing the linked task." },
	]);
	const turnId = crypto.randomUUID();
	const resume = {
		type: "send_turn",
		clientTurnId: turnId,
		conversationId,
		text: "Ignored client text",
		resumeWorkItemId: "w1",
		answerer: "agent",
	};
	send(resume);
	send(resume);
	await vi.waitFor(() =>
		expect(frames.filter((frame) => frame.type === "turn.accepted")).toEqual([
			expect.objectContaining({ turnId, conversationId }),
			expect.objectContaining({ turnId, conversationId }),
		]),
	);
	await expectFinished(ws, scope, turnId);
	const events = await ws.readEvents(scope, { conversationId });
	expect(
		ofType(events, "turn.started").filter((event) => event.resumedWork),
	).toEqual([
		expect.objectContaining({
			turnId,
			text: "Resume linked task",
			respondingTediId: "tedi1",
		}),
	]);
	const lastCall = (await ws.readModelCalls(scope)).at(-1)?.join("\n");
	expect(lastCall).toContain('Resume the existing Work Item "w1"');
	const step = ofType(events, "step.finished").find(
		(event) => event.turnId === turnId && event.stepId.startsWith("tool:"),
	);
	expect(step?.status).toBe("ok");
	expect(
		JSON.parse(step!.result!.replace("return value:\n", "")),
	).toMatchObject({
		id: "w1",
		refused: expect.stringContaining(
			"Use that item instead of creating another task",
		),
	});

	const otherScope = { ...scope, workspaceId: crypto.randomUUID() };
	await seedWorkspaceRows([otherScope]);
	const other = workspace(otherScope);
	const foreign = await runScriptedTurn(
		other,
		otherScope,
		"Another conversation",
		[{ text: "Ready." }],
	);
	const foreignSocket = await openWorkspaceSocket(other, otherScope);
	onTestFinished(() => foreignSocket.close());
	const foreignFrames = collectFrames(foreignSocket);
	foreignFrames.send({
		type: "subscribe",
		conversationId: foreign.conversationId,
		cursor: null,
	});
	await foreignFrames.got({
		type: "caught_up",
		conversationId: foreign.conversationId,
	});
	foreignFrames.send({ ...resume, conversationId: foreign.conversationId });
	await foreignFrames.got({
		type: "error",
		clientTurnId: turnId,
		message: "This task is not linked to this conversation.",
	});
});

test("the workspace agent and a named tedi reach the team as the sender, and access changes wait for that person", async () => {
	await fixtureSql(
		"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
	).run();
	const invite = {
		action: "inviteMember",
		email: "new@example.test",
		role: "member",
	};
	const pause = {
		action: "controlTediSchedule",
		operation: "pause",
		tediId: "44444444-4444-4444-8444-444444444441",
		id: "weekly",
	};
	const code = `export default async ({team}) => ({
		found: await team.read({ what: "tediSchedules" }).catch(e => e.message),
		changed: await team.change(${JSON.stringify(pause)}).catch(e => e.message),
		invited: await team.changeAccess(${JSON.stringify(invite)}).catch(e => e.message),
	})`;
	const kinds = async (ws: Stub, own: WorkspaceScope) =>
		(await ws.readTeamCalls(own)).map((call) => call.request.kind);

	for (const tediId of [undefined, "tedi1"]) {
		const own = await newWorkspaceScope();
		await privateTo(own, "u1");
		const ws = workspace(own);
		await seedWorkspaceApprovalPreference(ws, "auto");
		const ask = async () => {
			const turn = await runSettledTurn(
				ws,
				own,
				"Pause the weekly job and invite new@example.test.",
				[{ code }, { text: "Waiting for you." }],
				tediId ? { tediId } : undefined,
			);
			const card = firstOfType(
				await conversationEvents(ws, own, turn.conversationId),
				"approval.requested",
			);
			expect(card).toMatchObject({
				title: "Inviting new@example.test to the organization as member",
				input: invite,
			});
			return card!.approvalId;
		};

		// Even in Auto the invitation waits; only the sender's decision sends it.
		const approvalId = await ask();
		expect(await kinds(ws, own)).toEqual(["read", "change"]);
		expect((await ws.readTeamCalls(own)).at(-1)).toMatchObject({
			...own,
			userId: "u1",
			request: { kind: "change", input: pause },
		});
		await ws.decideApproval(own, { approvalId, decision: "approve", by: "u2" });
		expect(await kinds(ws, own)).toEqual(["read", "change"]);
		await ws.decideApproval(own, { approvalId, decision: "approve", by: "u1" });
		await vi.waitFor(async () =>
			expect((await ws.readTeamCalls(own)).at(-1)).toMatchObject({
				...own,
				userId: "u1",
				request: { kind: "access", input: invite },
			}),
		);
		expect(await kinds(ws, own)).toEqual(["read", "change", "access"]);
	}

	// Others can open this workspace: the API is not asked at all.
	const shared = await newWorkspaceScope();
	const sharedStub = workspace(shared);
	const { conversationId } = await runSettledTurn(
		sharedStub,
		shared,
		"Who is on the team?",
		[
			{ code: 'export default ({team}) => team.read({ what: "members" })' },
			{ text: "Not here." },
		],
	);
	expect(
		JSON.stringify(
			await conversationEvents(sharedStub, shared, conversationId),
		),
	).toContain("own private workspace");
	expect(await sharedStub.readTeamCalls(shared)).toEqual([]);
}, 60_000);

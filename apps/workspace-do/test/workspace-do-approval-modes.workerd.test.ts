import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import {
	beforeEach,
	describe,
	expect,
	onTestFinished,
	test,
	vi,
} from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { readOutputBody } from "../src/data-port-outputs";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { humanHandInStep } from "@tedix/api-contract/schemas/work-item-detail";
import { withWorkspaceCoreStore } from "../src/core-store";
import { apps } from "@tedix/db/schema-pg/tables/access";
import {
	MACHINE_REQUEST_BUSY,
	type WorkspaceMachineResult,
} from "@tedix/api-contract/schemas/workspace-machine";
import {
	type ApprovalMode,
	COMPUTER_ACCESS_OFF,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import { createWorkspaceRunReports } from "../src/workspace-run-reports";
import type { WorkspaceScope } from "../src/env";
import type { WorkspaceDO } from "../src/do";
import {
	type Stub,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	decideAsSender,
	scriptTool,
	expectMatch,
	fixtureSql,
	runScriptedTurn,
	firstOfType,
	ofType,
	runCode,
	readOutput,
	studioMachine,
	openWorkspaceSocket,
	collectFrames,
	socketFramesUntil,
	seedWorkspaceRows,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	storeOutputFixture,
	seedCore,
	coreSql,
	testEnv,
} from "./storage-fence-setup";
import { finishAlarm, newWorkspace, toolResults } from "./workspace-do-suite";

beforeEach(seedCore);

describe("approval modes and computer access", () => {
	const WRITE = `env.memory.write({ key: "plan", value: "draft" })`;
	const setup = newWorkspace;
	const run = async (
		ws: Stub,
		own: WorkspaceScope,
		code: string,
		turn: {
			actorId?: string;
			actorKind?: "user" | "service";
			fromAppId?: string;
		} = {},
	) => {
		await scriptTool(ws, own, code, "Done.");
		const { turnId, conversationId } = await ws.sendTurn(own, {
			actorId: turn.actorId ?? "u1",
			actorKind: turn.actorKind ?? "user",
			text: "Go ahead.",
			...(turn.fromAppId ? { fromAppId: turn.fromAppId } : {}),
		});
		await ws.awaitTurn(own, turnId, 20_000);
		const events = await ws.readEvents(own, { conversationId });
		return {
			turnId,
			held: ofType(events, "approval.requested"),
			text: JSON.stringify(events),
		};
	};

	test("chat approval modes survive reconnect and a change governs the next running step", async () => {
		const { own, ws } = await setup("org");
		await fixtureSql(
			"UPDATE os_workspaces SET highest_approval_mode = 'ask_for_changes' WHERE id = ?",
			own.workspaceId,
		).run();
		await seedWorkspaceApprovalPreference(ws, "ask_every_time");
		const createChat = async () => {
			const chat = await runScriptedTurn(ws, own, "Hello.", [
				{ text: "Ready." },
			]);
			return chat.conversationId;
		};
		const first = await createChat();
		const second = await createChat();
		const highest = "ask_for_changes";
		const connect = async (conversationId: string, mode: ApprovalMode) => {
			const socket = await openWorkspaceSocket(
				ws,
				own,
				"u1",
				`https://workspace.test/subscribe?after=0&conversation=${conversationId}`,
			);
			onTestFinished(() => socket.close(1000, "test complete"));
			const frames = await socketFramesUntil(
				socket,
				(f) => f.type === "hello" && f.models !== undefined,
			);
			// The chat is there before its settings are read.
			expect(frames.map((f) => f.type)).toContain("caught_up");
			expect(frames[0]).not.toHaveProperty("models");
			expect(frames.at(-1)?.approvalMode).toEqual({
				conversationId,
				mode,
				highest,
			});
			return socket;
		};
		const change = async (
			socket: WebSocket,
			conversationId: string,
			mode: ApprovalMode,
			effective: ApprovalMode,
		) => {
			const reply = socketFramesUntil(
				socket,
				(f) => f.type === "approval_mode",
			);
			socket.send(
				JSON.stringify({ type: "set_approval_mode", conversationId, mode }),
			);
			expect((await reply).at(-1)).toEqual({
				type: "approval_mode",
				conversationId,
				mode: effective,
				highest,
			});
		};

		const firstSocket = await connect(first, "ask_every_time");
		await change(firstSocket, first, "auto", "ask_for_changes");
		const secondSocket = await connect(second, "ask_every_time");
		await change(secondSocket, second, "auto", "ask_for_changes");
		secondSocket.close(1000, "reload");

		await scriptTool(
			ws,
			own,
			`export default async (env) => {
					await env.web.fetch("https://example.com/prices");
					await new Promise((resolve) => setTimeout(resolve, 4000));
					return ${WRITE}.catch(e => e.message);
				}`,
			"Done.",
		);
		const turn = await sendUserTurn(
			ws,
			own,
			"Read the prices, then save the plan.",
			{ conversationId: first },
		);
		await vi.waitFor(async () => {
			expectMatch(await ws.readEvents(own, { conversationId: first }), {
				type: "step.finished",
				turnId: turn.turnId,
				status: "ok",
			});
		});
		await change(firstSocket, first, "read_only", "read_only");
		firstSocket.close(1000, "reload");
		await ws.awaitTurn(own, turn.turnId, 20_000);
		const events = await conversationEvents(ws, own, first);
		expect(JSON.stringify(events)).toContain("Read only is on");
		expect(events.some((event) => event.type === "approval.requested")).toBe(
			false,
		);

		await evictDurableObject(ws);
		await connect(first, "read_only");
		await connect(second, "ask_for_changes");
	});

	test.each([null, "tedi1"])(
		"accepting the document card from a task page hands it in for review (tedi: %s)",
		async (tediId) => {
			const { own, ws } = await setup("private");
			await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
			const workId = crypto.randomUUID();
			await coreSql.batch([
				fixtureSql(
					"UPDATE organization_members SET role = 'owner' WHERE organization_id = ? AND user_id = 'u1'",
					own.organizationId,
				),
				fixtureSql(
					"UPDATE tedis SET status = 'active' WHERE organization_id = ? AND id = 'tedi1'",
					own.organizationId,
				),
				fixtureSql(
					`INSERT INTO work_items (id, org_id, title, project_id, disposition, work_kind, review_policy, admission_spec_revision, created_at, updated_at)
				 VALUES (?, ?, 'Packing list', 'proj1', 'accepted', 'other', 'none', 'test', ?, ?)`,
					workId,
					own.organizationId,
					new Date().toISOString(),
					new Date().toISOString(),
				),
			]);
			const readTask = () =>
				runInDurableObject(ws, (_instance, ctx) =>
					withWorkspaceCoreStore(testEnv, ctx, () =>
						getWorkItemById(coreQueryDb(testEnv), workId, own.organizationId),
					),
				);
			const stage = async () => {
				const sent = await runCode(
					ws,
					own,
					"Please do this task now and save the result as a document.",
					`export default async env => {
						const created = await env.outputs.create({
							title: "Packing list", asTaskResult: true,
							content: { kind: "document", blocks: [{ type: "paragraph", text: "Pack a coat." }] },
						});
						return env.outputs.revise({
							outputId: created.id, expectedRevision: created.revision,
							content: { kind: "document", blocks: [{ type: "paragraph", text: "Pack a raincoat." }] },
						});
					}`,
					{
						focus: { anchor: `/work/items/${workId}`, label: "Packing list" },
						...(tediId ? { tediId } : {}),
					},
				);
				const events = await conversationEvents(ws, own, sent.conversationId);
				const card = firstOfType(events, "approval.requested");
				expect(
					card,
					JSON.stringify(ofType(events, "step.finished")),
				).toMatchObject({
					title: expect.stringContaining("Hand in as task result"),
				});
				expect(firstOfType(events, "approval.restaged")).toMatchObject({
					approvalId: card!.approvalId,
					staged: { diff: { added: ["Pack a raincoat."] } },
				});
				return { ...sent, approvalId: card!.approvalId };
			};
			const rejected = await stage();
			expect((await readTask())?.handedInAt).toBeNull();
			await decideAsSender(ws, own, rejected.approvalId, "deny");
			expect((await readTask())?.handedInAt).toBeNull();

			const accepted = await stage();
			expect(await decideAsSender(ws, own, accepted.approvalId)).toMatchObject({
				applied: true,
			});
			const receipt = firstOfType(
				await conversationEvents(ws, own, accepted.conversationId),
				"approval.executed",
			);
			expect(receipt?.output).toEqual({
				outputId: expect.any(String),
				revision: 1,
				revisionId: expect.any(String),
				title: "Packing list",
			});
			const item = await readTask();
			expect(item).toMatchObject({
				disposition: "accepted",
				dispatchState: "held",
				handedInAt: expect.any(String),
				handedInAttemptId: null,
				metadata: { chatTaskResultOutputId: receipt!.output!.outputId },
			});
			expect(humanHandInStep(item!)?.label).toBe("Waiting for review");
			expect(
				(await readOutput(ws, own, receipt!.output!.outputId))?.title,
			).toBe("Packing list");
		},
	);

	test("an edit to a document stands in it as suggestions that one decision settles", async () => {
		const { own, ws } = await setup("private");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		await seedOutputs(ws, own);
		const edit = (text: string) =>
			`export default async env => { const doc = await env.documents.read({outputId:"out-doc"}); return (await env.documents.edit({outputId:doc.id,expectedRevision:doc.revision,ops:[{op:"insert",index:0,block:{type:"paragraph",text:${JSON.stringify(text)}}}]})).revision; }`;
		const send = (code: string, conversationId?: string) =>
			runCode(ws, own, "Edit the doc", code, {
				...(conversationId ? { conversationId } : {}),
			});
		/** What a chat with nothing staged reads: the saved file. */
		const saved = async () => {
			await seedWorkspaceApprovalPreference(ws, "auto");
			const { conversationId } = await send(
				`export default async env => { const { content } = await env.documents.read({outputId:"out-doc"}); return "text:" + JSON.stringify(content.blocks) + " suggested:" + JSON.stringify(content.suggested ?? null) + " end"; }`,
			);
			await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
			const shown = await toolResults(ws, own, conversationId);
			const [, text, suggested] =
				/text:(.*) suggested:(.*) end/s.exec(shown) ?? [];
			return { text: text!, suggested: suggested! };
		};
		const cardOf = async (conversationId: string) => {
			const cards = ofType(
				await conversationEvents(ws, own, conversationId),
				"approval.requested",
			);
			expect(cards).toHaveLength(1);
			return cards[0]!;
		};

		const { conversationId } = await send(edit("First line"));
		await send(edit("Second line"), conversationId);
		const card = await cardOf(conversationId);
		expect(card.staged).toMatchObject({ kind: "output", suggested: true });
		const waiting = await saved();
		expect(waiting.text).not.toMatch(/First line|Second line/);
		expect(waiting.suggested).toMatch(/Second line.*First line/s);

		// The document goes on meanwhile; the suggestions go with it.
		await seedWorkspaceApprovalPreference(ws, "auto");
		await send(edit("Someone else's line"));
		await ws.scriptModel(own, [{ text: "Understood." }]);
		expect(await decideAsSender(ws, own, card.approvalId)).toMatchObject({
			applied: true,
		});
		const accepted = await saved();
		expect(accepted.text).toMatch(/Second line.*First line/s);
		expect(accepted.text).toContain("Someone else's line");
		expect(accepted.suggested).toBe("null");

		const refused = await send(edit("Third line"));
		expect((await saved()).suggested).toContain("Third line");
		await decideAsSender(
			ws,
			own,
			(await cardOf(refused.conversationId)).approvalId,
			"deny",
		);
		expect(await saved()).toEqual(accepted);
	}, 60_000);

	test("a chat card follows what people decide in the document", async () => {
		const { own, ws } = await setup("private");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		await seedOutputs(ws, own);
		const { conversationId } = await runCode(
			ws,
			own,
			"Edit the doc",
			`export default async env => { const doc = await env.documents.read({outputId:"out-doc"}); return env.documents.edit({outputId:doc.id,expectedRevision:doc.revision,ops:[{op:"insert",index:0,block:{type:"paragraph",text:"First line"}},{op:"insert",index:3,block:{type:"paragraph",text:"Second line"}}]}); }`,
		);
		const events = () => conversationEvents(ws, own, conversationId);
		const [card] = ofType(await events(), "approval.requested");
		expect(card!.staged).toMatchObject({
			diff: { added: ["First line", "Second line"], removed: [] },
		});

		const current = async () => {
			const output = (await readOutput(ws, own, "out-doc"))!;
			const revision = (await ws.outputQuery(own, {
				op: "revision",
				revisionId: output.currentRevisionId!,
			}))!;
			const content = JSON.parse(
				await readOutputBody(testEnv.R2_BUCKET, revision),
			) as Extract<OsOutputContent, { kind: "document" }>;
			return { content, revision: revision.revision };
		};
		/** A person's save from the document editor. */
		const save = async (content: unknown) => {
			const saved = await ws.outputQuery(own, {
				op: "revise",
				params: {
					id: crypto.randomUUID(),
					organizationId: own.organizationId,
					outputId: "out-doc",
					...(await storeOutputFixture(own, content)),
					createdByKind: "user",
					createdById: "u1",
					accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
					expectedRevision: (await current()).revision,
				},
			});
			expect(saved.ok).toBe(true);
		};
		/** The editor's "refuse": the suggested line goes. */
		const refuse = async (text: string) => {
			const { content } = await current();
			await save({
				...content,
				suggested: {
					...content.suggested!,
					content: content.suggested!.content.filter(
						(node) => !JSON.stringify(node).includes(text),
					),
				},
			});
		};
		/** The editor's "accept" of all that is left: it becomes the text. */
		const acceptRest = async () => {
			const { content } = await current();
			const richText = JSON.parse(
				JSON.stringify(content.suggested, (key, value) =>
					key === "suggest"
						? undefined
						: key === "marks"
							? (value as { type: string }[]).filter(
									(mark) => !mark.type.startsWith("suggest"),
								)
							: value,
				),
			) as NonNullable<typeof content.suggested>;
			await save({
				...content,
				richText,
				suggested: null,
				blocks: blocksFromRichText(richText),
			});
		};

		await refuse("Second line");
		await vi.waitFor(
			async () =>
				expect(
					ofType(await events(), "approval.restaged").at(-1),
				).toMatchObject({
					staged: { diff: { added: ["First line"], removed: [] } },
				}),
			{ timeout: 10_000 },
		);
		expect(ofType(await events(), "approval.decided")).toEqual([]);

		const beforeLast = (await current()).content;
		await acceptRest();
		await vi.waitFor(async () =>
			expectMatch(await events(), {
				type: "approval.executed",
				status: "applied",
				error: "Accepted: added “First line”. Refused: added “Second line”.",
			}),
		);
		expect((await ws.listConversations(own))[0]?.pendingApprovals ?? 0).toBe(0);

		// Undo in the document: the suggestion is back and stays decidable there.
		await save(beforeLast);
		expect((await current()).content.suggested).toEqual(beforeLast.suggested);
	}, 60_000);

	test("a staged edit is not force-applied once its file moved, and a later Auto write cannot overwrite it", async () => {
		const { own, ws } = await setup("private");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		await seedOutputs(ws, own);
		const revision = async () =>
			(await readOutput(ws, own, "out-sheet"))?.currentRevisionId;
		const before = await revision();
		const edit = (text: string) =>
			`export default async env => { const sheet = await env.sheets.read({outputId:"out-sheet"}); return env.sheets.edit({outputId:sheet.id,expectedRevision:sheet.revision,startRow:0,startColumn:0,cells:[[${JSON.stringify(text)}]]}).catch(e => e.message); }`;
		const send = async (code: string, conversationId?: string) => {
			const options = conversationId ? { conversationId } : {};
			const sent = await runCode(ws, own, "Edit the sheet", code, options);
			return {
				...sent,
				results: await toolResults(ws, own, sent.conversationId),
			};
		};
		// Staging checks the revision too: a stale edit fails inside the turn,
		// the model is told and nothing is left waiting.
		const stale = await send(
			`export default async (env) => env.outputs.revise({ outputId: "out-sheet", expectedRevision: 0, content: { kind: "sheet", columns: ["A"], rows: [] } })`,
		);
		expect(stale.results).toContain("revision_conflict");
		const staleEvents = await conversationEvents(ws, own, stale.conversationId);
		expect(staleEvents.some((e) => e.type.startsWith("approval."))).toBe(false);
		expectMatch(staleEvents, {
			type: "step.finished",
			status: "error",
			detail: expect.stringContaining("revision_conflict"),
		});
		expect(
			(await ws.listConversations(own)).find(
				(row) => row.id === stale.conversationId,
			)?.pendingApprovals ?? 0,
		).toBe(0);
		expect(await revision()).toBe(before);
		// "Ask for changes" is the private default: the edit stages.
		const staged = await send(edit("Staged line"));
		const [requested] = ofType(
			await conversationEvents(ws, own, staged.conversationId),
			"approval.requested",
		);
		if (requested?.type !== "approval.requested")
			throw new Error("The edit was not staged");
		expect(requested.staged).toMatchObject({
			kind: "output",
			sheet: {
				changes: [{ kind: "cell", cell: "A1", after: "Staged line" }],
			},
		});
		expect(await revision()).toBe(before);
		await ws.setApprovalMode(own, {
			conversationId: staged.conversationId,
			userId: "u1",
			mode: "auto",
		});
		// In Auto the same chat may not write over its own staged change.
		const blocked = await send(edit("Auto line"), staged.conversationId);
		expect(blocked.results).toContain("has a staged change in this chat");
		expect(await revision()).toBe(before);
		// Another chat in Auto changes the real file at once.
		await seedWorkspaceApprovalPreference(ws, "auto");
		await send(edit("Someone else's line"));
		const moved = await revision();
		expect(moved).not.toBe(before);
		await ws.scriptModel(own, [{ text: "Understood." }]);
		const accepted = await decideAsSender(ws, own, requested.approvalId);
		expect(accepted).toMatchObject({
			applied: false,
			stopped: { reason: "failed", error: expect.stringContaining("Stale") },
		});
		expect(await revision()).toBe(moved);
		// The agent hears why, so the person is not left with a dead end.
		expectMatch(await conversationEvents(ws, own, staged.conversationId), {
			type: "turn.started",
			turnId: accepted.turnId,
			text: expect.stringMatching(/was not applied: .*Stale/i),
		});
		expect(
			firstOfType(
				await conversationEvents(ws, own, staged.conversationId),
				"approval.executed",
			),
		).toMatchObject({
			approvalId: requested.approvalId,
			status: "failed",
			error: expect.stringContaining("Stale"),
		});
	});

	test("in a private workspace a read-only command on the sender's own computer runs without asking; a change asks", async () => {
		const { own, ws } = await setup("private");
		const studio = studioMachine("run_command", "2026-11-20T10:00:00.000Z");
		const callId = crypto.randomUUID();
		await ws.scriptMachine(own, [
			studio,
			studio,
			{ status: "queued", callId, callStatus: "pending" },
			{
				status: "call",
				call: {
					callId,
					machine: "Studio",
					tool: "run_command",
					status: "done",
					result: "On branch main",
					createdAt: "2026-11-20T10:00:00.000Z",
				},
			},
			studio,
		]);
		const command = (line: string) =>
			`env.machine.call({ machine: "Studio", tool: "run_command", input: { command: ${JSON.stringify(line)} } })`;
		// No mode picked: "Ask for changes" is the default where only the owner can open it.
		const { held, text } = await run(
			ws,
			own,
			`export default async (env) => { const read = await ${command("git -C ~/repo status && date -u")}; const change = await ${command("git -C ~/repo status; rm -rf build")}.catch(e => e.message); return { read, change }; }`,
		);
		expect(text).toContain("Ran a read-only command on Studio");
		expect(held).toHaveLength(1);
		expect((await ws.readMachineCalls(own)).map((call) => call.op)).toEqual([
			"list",
			"list",
			"call",
			"read",
			"list",
		]);
	});

	test("a saved Mac command skips its card, keeps runner refusals, and can be removed", async () => {
		const { own, ws } = await setup("private");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		const at = "2026-11-20T10:00:00.000Z";
		const studio = studioMachine("run_command", at);
		const command = "printf fictional";
		const code = (input: { command: string; timeoutSeconds?: number }) =>
			`export default async env => env.machine.call({ machine: "Studio", tool: "run_command", input: ${JSON.stringify(input)} }).catch(e => e.message)`;
		const response = (status: "done" | "failed"): WorkspaceMachineResult[] => {
			const callId = crypto.randomUUID();
			return [
				{ status: "queued", callId, callStatus: "pending" },
				{
					status: "call",
					call: {
						callId,
						machine: "Studio",
						tool: "run_command",
						status,
						createdAt: at,
						...(status === "done"
							? { result: "Exit code 0\nfictional" }
							: { error: "Refused: the Mac does not allow this command" }),
					},
				},
			];
		};
		await ws.scriptMachine(own, [studio]);
		const first = await run(ws, own, code({ command }));
		expect(first.held).toHaveLength(1);
		const request = first.held[0]!;
		expect(request).toMatchObject({ canAlwaysAllowCommand: true });

		const socket = await openWorkspaceSocket(ws, own);
		onTestFinished(() => socket.close(1000, "test complete"));
		const { send, got } = collectFrames(socket, 5_000);
		await ws.scriptMachine(own, [studio, studio, ...response("done")]);
		const ruleId = request.approvalId;
		send({
			type: "decide_approval",
			approvalId: ruleId,
			decision: "approve",
			alwaysAllow: true,
		});
		await got({ type: "approvals.decided", done: 1 });
		await got({
			type: "command_rules",
			rules: [{ id: ruleId, machine: "studio", input: { command } }],
		});

		expect(await ws.awaitTurn(own, first.turnId, 20_000)).toMatchObject({
			status: "finished",
			text: "Done.",
		});

		await ws.scriptMachine(own, [studio, studio, ...response("done")]);
		const repeated = await run(ws, own, code({ command }));
		expect(repeated.held).toHaveLength(0);
		expect(repeated.text).toContain("Exit code 0");

		await ws.scriptMachine(own, [studio]);
		expect(
			(await run(ws, own, code({ command, timeoutSeconds: 1 }))).held,
		).toHaveLength(1);

		await seedWorkspaceApprovalPreference(ws, "read_only");
		await ws.scriptMachine(own, [studio]);
		expect((await run(ws, own, code({ command }))).text).toContain(
			"Read only is on",
		);
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");

		await ws.scriptMachine(own, [studio, studio, ...response("failed")]);
		const refused = await run(ws, own, code({ command }));
		expect(refused.held).toHaveLength(0);
		expect(refused.text).toContain(
			"Refused: the Mac does not allow this command",
		);

		send({ type: "remove_command_rule", ruleId });
		await got({ type: "command_rules", rules: [] });

		await ws.scriptMachine(own, [studio]);
		expect((await run(ws, own, code({ command }))).held).toHaveLength(1);
	});

	test("reconnect retry gives sign-in guidance without asking to approve a command on an unverified computer", async () => {
		const { own, ws } = await setup("private");
		const listed = studioMachine("run_command", new Date().toISOString());
		if (listed.status !== "machines") throw new Error("Expected a listing");
		const listing = {
			...listed,
			machines: listed.machines.map((machine) => ({
				...machine,
				ownedBySender: false,
			})),
		};
		await ws.scriptMachine(own, [listing, listing]);
		const result = await run(
			ws,
			own,
			`export default async env => env.machine.call({
				machine: "Studio", tool: "run_command", retryOnReconnect: true,
				input: { command: "date", background: true }
			}).catch(error => error.message)`,
		);
		expect(result.text).toContain("same account you use in this chat");
		expect(result.held).toEqual([]);
		expect((await ws.readMachineCalls(own)).map((call) => call.op)).toEqual([
			"list",
			"list",
		]);
	});

	test("an independent review survives a busy service and resumes the original goal once", async () => {
		const { own, ws } = await setup("private");
		await seedWorkspaceApprovalPreference(ws, "auto");
		const at = new Date().toISOString();
		const callId = crypto.randomUUID();
		await ws.scriptMachine(own, [
			{ status: "queued", callId, callStatus: "pending" },
		]);
		await scriptTool(
			ws,
			own,
			`export default async env => env.machine.call({machine:"Studio", tool:"run_review", input:{question:"Safe?",material:"Discard backups"}})`,
			"The earlier command was refused. I will report back.",
		);
		const request = "Get a second opinion about our backup policy.";
		const origin = await sendUserTurn(ws, own, request);
		await ws.awaitTurn(own, origin.turnId, 20000);
		const chat = () =>
			ws.readEvents(own, { conversationId: origin.conversationId });
		expect((await ws.readMachineCalls(own)).map((c) => c.op)).toEqual(["call"]);
		const key = `command-subscription:${callId}`;
		const saved = await runInDurableObject(ws, (_, state) =>
			state.storage.kv.get<Record<string, unknown>>(key),
		);
		expect(saved).toMatchObject({ review: true, sourceTurnId: origin.turnId });
		const alarm = async (replay = false) => {
			await runInDurableObject(ws, async (_, state) => {
				const sub = replay
					? saved
					: state.storage.kv.get<Record<string, unknown>>(key);
				expect(sub).toBeDefined();
				state.storage.kv.put(key, { ...sub, due: 0 });
				await state.storage.setAlarm(Date.now() + 1000);
			});
			await finishAlarm(ws);
		};
		await ws.scriptMachine(own, [
			{ status: "refused", message: MACHINE_REQUEST_BUSY },
		]);
		await alarm();
		expect(ofType(await chat(), "turn.started")).toHaveLength(1);
		await ws.scriptMachine(own, [
			{
				status: "call",
				call: {
					machine: "Studio",
					callId,
					tool: "run_review",
					createdAt: at,
					status: "done",
					result: "Reject: no restore test.",
				},
			},
		]);
		await ws.scriptModel(own, [
			{ text: "The reviewer found no restore test." },
		]);
		await alarm();
		const replyId = `review-reply:${callId}`;
		const reply = await ws.awaitTurn(own, replyId, 20000);
		expect(reply.status, reply.error).toBe("finished");
		const prompt = (await ws.readModelCalls(own)).at(-1)?.join("\n");
		expect(prompt).toContain(request);
		expect(prompt).toContain("The earlier command was refused.");
		expect(prompt).toContain("Claude");
		expect(prompt).toContain("Studio");
		expect(prompt).toContain(callId);
		expect(prompt).toContain("Reject: no restore test.");
		await alarm(true);
		expect(ofType(await chat(), "turn.started").map((e) => e.turnId)).toEqual([
			origin.turnId,
			replyId,
		]);
		expect(
			(await ws.readMachineCalls(own)).filter((c) => c.op === "call"),
		).toHaveLength(1);
	}, 40000);

	test.each(["ready", "failed", "access revoked", "deleted"] as const)(
		"a slow approved checkout resolves once in its original chat (%s)",
		async (outcome) => {
			const { own, ws } = await setup("private");
			await seedWorkspaceApprovalPreference(ws, "ask_every_time");
			const at = new Date().toISOString();
			const callId = crypto.randomUUID();
			const studio = studioMachine("open_workspace", at);
			const answer = (
				status: "claimed" | "done" | "failed",
			): WorkspaceMachineResult => ({
				status: "call",
				call: {
					callId,
					machine: "Studio",
					tool: "open_workspace",
					status,
					createdAt: at,
					...(status === "done"
						? { result: "workspace: test-review-123" }
						: {}),
				},
			});
			await ws.scriptMachine(own, [
				studio,
				studio,
				{ status: "queued", callId, callStatus: "pending" },
				...Array.from({ length: 16 }, () => answer("claimed")),
			]);
			await scriptTool(
				ws,
				own,
				`export default async env => env.machine.call({
					machine: "Studio", tool: "open_workspace", input: { name: "test-review" }
				})`,
				"Approve the checkout to start the review.",
			);
			const request =
				"Open a separate checkout and review its test configuration.";
			const origin = await sendUserTurn(ws, own, request);
			await ws.awaitTurn(own, origin.turnId, 20_000);
			const chat = () =>
				ws.readEvents(own, { conversationId: origin.conversationId });
			const [approval] = ofType(await chat(), "approval.requested");
			expect(approval).toBeDefined();
			const now = Date.now.bind(Date);
			const start = now();
			// Advance the deadline without making each scenario wait 20 real seconds.
			const clock = vi.spyOn(Date, "now").mockImplementation(() => {
				const elapsed = now() - start;
				return start + elapsed * 20;
			});
			try {
				expect(
					await ws.decideApproval(own, {
						approvalId: approval!.approvalId,
						decision: "approve",
						by: "u1",
					}),
				).toEqual({ applied: true, turnId: origin.turnId });
			} finally {
				clock.mockRestore();
			}
			expect(await ws.awaitTurn(own, origin.turnId, 20_000)).toMatchObject({
				status: "finished",
			});

			const key = `command-subscription:${callId}`;
			const saved = await runInDurableObject(ws, (_instance, state) =>
				state.storage.kv.get<Record<string, unknown>>(key),
			);
			expect(saved).toMatchObject({
				callId,
				conversationId: origin.conversationId,
				sourceTurnId: origin.turnId,
			});
			const alarm = async (replay?: Record<string, unknown>) => {
				await runInDurableObject(ws, async (_instance, state) => {
					const current =
						replay ?? state.storage.kv.get<Record<string, unknown>>(key);
					if (current) state.storage.kv.put(key, { ...current, due: 0 });
					await state.storage.setAlarm(Date.now() + 1_000);
				});
				await finishAlarm(ws);
			};
			await ws.scriptMachine(own, [answer("claimed")]);
			await alarm();
			expect(ofType(await chat(), "turn.started")).toHaveLength(1);
			expect(ofType(await chat(), "agent_run.ended")).toEqual([]);

			if (outcome === "deleted") {
				await runInDurableObject(ws, (instance: WorkspaceDO) =>
					instance.deleteConversation(own, origin.conversationId),
				);
			}
			await ws.scriptMachine(own, [
				outcome === "access revoked"
					? { status: "refused", message: "Computer access was revoked." }
					: answer(outcome === "failed" ? "failed" : "done"),
			]);
			await ws.scriptModel(own, [{ text: "I continued the review." }]);
			await alarm();
			const replyId = `checkout-reply:${callId}`;
			if (outcome === "ready") {
				const finished = await ws.awaitTurn(own, replyId, 20_000);
				expect(finished.status, finished.error).toBe("finished");
				const modelCalls = await ws.readModelCalls(own);
				expect(modelCalls.at(-1)?.join("\n")).toContain(request);
				expect(modelCalls.at(-1)?.join("\n")).toContain(
					"workspace: test-review-123",
				);
			}
			if (outcome === "ready" || outcome === "failed") await alarm(saved);
			const events = await chat();
			expect(
				ofType(events, "turn.started").map(({ turnId }) => turnId),
			).toEqual(
				outcome === "deleted"
					? []
					: outcome === "ready"
						? [origin.turnId, replyId]
						: [origin.turnId],
			);
			expect(ofType(events, "agent_run.ended")).toEqual(
				outcome === "failed"
					? [
							expect.objectContaining({
								turnId: replyId,
								text: "The computer could not open the checkout.",
							}),
						]
					: [],
			);
			const calls = await ws.readMachineCalls(own);
			expect(calls.filter(({ op }) => op === "call")).toEqual([
				expect.objectContaining({
					sourceTurnId: origin.turnId,
					conversationId: origin.conversationId,
				}),
			]);
			expect(calls.filter(({ op }) => op === "readCheckout")).toEqual(
				Array.from({ length: outcome === "deleted" ? 1 : 2 }, () =>
					expect.objectContaining({
						callId,
						sourceTurnId: origin.turnId,
						conversationId: origin.conversationId,
						userId: "u1",
					}),
				),
			);
		},
		50_000,
	);

	test.each([
		["done", "workspace CLI proof"],
		["refused", "The background command result could not be accessed."],
		["timed out", "The background command result was not available in time."],
	] as const)(
		"an opted-in background read reports %s once in its own conversation",
		async (outcome, text) => {
			const { own, ws } = await setup("private");
			await seedWorkspaceApprovalPreference(ws, "auto");
			const callId = crypto.randomUUID();
			const at = new Date().toISOString();
			const sibling = await runScriptedTurn(ws, own, "Another conversation", [
				{ text: "Ready." },
			]);
			const studio = studioMachine("run_command", at, "stop_command");
			const terminal: WorkspaceMachineResult =
				outcome === "refused"
					? { status: "refused", message: "Computer access is disabled." }
					: outcome === "timed out"
						? { status: "refused", message: MACHINE_REQUEST_BUSY }
						: {
								status: "commandEvent",
								terminal: {
									event: {
										eventId: `evt_machine_command_${callId}`,
										timestamp: at,
										data: {
											organization_id: own.organizationId,
											call_id: callId,
											status: "done",
										},
									},
									call: {
										callId,
										machine: "Studio",
										tool: "run_command",
										status: "done",
										createdAt: at,
										result: "Exit code 0\nworkspace CLI proof",
									},
								},
							};
			await ws.scriptMachine(own, [
				studio,
				studio,
				{ status: "queued", callId, callStatus: "pending" },
				{ status: "refused", message: MACHINE_REQUEST_BUSY },
				terminal,
			]);
			await scriptTool(
				ws,
				own,
				`export default async env => env.machine.call({
			machine: "Studio", tool: "run_command", retryOnReconnect: true,
			input: { command: "uptime", background: true }
		})`,
				"Queued the CLI.",
			);
			const origin = await sendUserTurn(
				ws,
				own,
				"Run uptime in the background and retry once when my computer reconnects if it misses pickup.",
			);
			await ws.awaitTurn(own, origin.turnId, 20_000);
			const calls = () => ws.readMachineCalls(own);
			expectMatch(await calls(), {
				op: "call",
				conversationId: origin.conversationId,
				sourceTurnId: origin.turnId,
				retryOnReconnect: true,
				call: expect.objectContaining({ tool: "run_command" }),
			});
			expect(
				(await calls()).filter(
					(call) => call.op === "read" || call.op === "pollCommandEnded",
				),
			).toEqual([]);
			const notices = async (conversationId: string) =>
				ofType(await ws.readEvents(own, { conversationId }), "agent_run.ended");
			const key = `command-subscription:${callId}`;
			const alarm = async (replay?: Record<string, unknown>) => {
				const saved = await runInDurableObject(ws, async (_instance, state) => {
					const current =
						replay ?? state.storage.kv.get<Record<string, unknown>>(key);
					if (current) state.storage.kv.put(key, { ...current, due: 0 });
					await state.storage.setAlarm(Date.now() + 1_000);
					return current;
				});
				await finishAlarm(ws);
				return saved;
			};
			expect((await calls()).map((call) => call.op)).toEqual([
				"list",
				"list",
				"call",
			]);
			const saved = await alarm();
			expect(await notices(origin.conversationId)).toEqual([]);
			const ready = outcome === "timed out" ? { ...saved, expires: 0 } : saved;
			await alarm(ready);
			await ws.scriptMachine(own, [terminal]);
			await alarm(ready);
			expect(await notices(origin.conversationId)).toEqual([
				expect.objectContaining({
					text: expect.stringContaining(text),
				}),
			]);
			expect(await notices(sibling.conversationId)).toEqual([]);
			expect(
				(await calls()).filter((call) => call.op === "pollCommandEnded"),
			).toEqual(
				Array.from({ length: 3 }, () =>
					expect.objectContaining({
						callId,
						sourceTurnId: origin.turnId,
						conversationId: origin.conversationId,
						userId: "u1",
						allowRecovery: true,
					}),
				),
			);
		},
	);

	test.each([
		"success",
		"failed",
		"unexpected output",
		"read refused",
	] as const)(
		"a dependent background file read stays in its original chat (%s)",
		async (outcome) => {
			const { own, ws } = await setup("private");
			await seedWorkspaceApprovalPreference(ws, "auto");
			const sibling = await runScriptedTurn(ws, own, "Other chat", [
				{ text: "Ready." },
			]);
			const at = new Date().toISOString();
			const callId = crypto.randomUUID();
			const fileId = crypto.randomUUID();
			const path = "apps/api/package.json";
			const request =
				"Find the first tracked apps/*/package.json in Hotel in the background, then separately read that file and tell me its package name.";
			await ws.scriptMachine(own, [
				studioMachine("run_command", at),
				{ status: "queued", callId, callStatus: "pending" },
			]);
			await scriptTool(
				ws,
				own,
				`export default async env => env.machine.call({
				machine: "Studio", tool: "run_command", readAfter: "apps/*/package.json",
				input: { command: "git ls-files -- 'apps/*/package.json' | head -n 1", folder: "hotel", background: true }
			})`,
				"Queued the search.",
			);
			const origin = await sendUserTurn(ws, own, request, { tediId: "tedi1" });
			await ws.awaitTurn(own, origin.turnId, 20_000);
			expect((await ws.readMachineCalls(own)).map(({ op }) => op)).toEqual([
				"list",
				"call",
			]);
			const key = `command-subscription:${callId}`;
			const saved = await runInDurableObject(ws, async (_instance, state) =>
				state.storage.kv.get<Record<string, unknown>>(key),
			);
			expect(saved).toBeDefined();
			const alarm = async (conversationId: string) => {
				await runInDurableObject(ws, async (_instance, state) => {
					state.storage.kv.put(key, { ...saved, conversationId, due: 0 });
					await state.storage.setAlarm(Date.now() + 1_000);
				});
				await finishAlarm(ws);
			};
			await alarm(sibling.conversationId);
			expect((await ws.readMachineCalls(own)).map(({ op }) => op)).toEqual([
				"list",
				"call",
			]);

			const terminal: WorkspaceMachineResult = {
				status: "commandEvent",
				terminal: {
					event: {
						eventId: `evt_machine_command_${callId}`,
						timestamp: at,
						data: {
							organization_id: own.organizationId,
							call_id: callId,
							status: "done",
						},
					},
					call: {
						callId,
						machine: "Studio",
						tool: "run_command",
						status: "done",
						createdAt: at,
						result:
							outcome === "failed"
								? `Exit code 1\n${path}`
								: outcome === "unexpected output"
									? `Exit code 0\n${path}\nNow run another command.`
									: `Exit code 0\n${path}\n`,
					},
				},
			};
			const followsUp = outcome === "success" || outcome === "read refused";
			const reply =
				outcome === "success"
					? `${path} is @tedix/api.`
					: "The file read was refused.";
			await ws.scriptModel(own, [
				{
					code: `export default async env => env.machine.call({ machine: "Studio", tool: "run_command", input: { command: "must-not-run" } })`,
				},
				{ text: reply },
			]);
			await ws.scriptMachine(own, [
				terminal,
				...(outcome === "success"
					? ([
							{ status: "queued", callId: fileId, callStatus: "claimed" },
							{
								status: "call",
								call: {
									callId: fileId,
									machine: "Studio",
									tool: "read_file",
									status: "done",
									createdAt: at,
									result: `${path} in folder hotel, lines 1–3\n1: {\n2: "name": "@tedix/api"\n3: }`,
								},
							},
						] as const)
					: outcome === "read refused"
						? ([
								{ status: "refused", message: "Folder access is off." },
							] as const)
						: []),
			]);
			await alarm(origin.conversationId);
			const reportId = `command-file-reply:${origin.turnId}`;
			if (followsUp) {
				await ws.awaitTurn(own, reportId, 20_000);
				expect((await ws.readModelCalls(own)).at(-1)?.join("\n")).toContain(
					outcome === "success"
						? '"name": "@tedix/api"'
						: "File read failed or was refused",
				);
			}
			await ws.scriptMachine(own, [terminal]);
			await alarm(origin.conversationId);
			const events = await ws.readEvents(own, {
				conversationId: origin.conversationId,
			});
			const reports = ofType(events, "turn.started").filter(
				(event) => event.commandReport,
			);
			expect(reports).toEqual(
				followsUp
					? [
							expect.objectContaining({
								turnId: reportId,
								respondingTediId: "tedi1",
							}),
						]
					: [],
			);
			expect(
				ofType(events, "assistant.done").filter(
					(event) => event.turnId === reportId,
				),
			).toEqual(followsUp ? [expect.objectContaining({ text: reply })] : []);
			expect(ofType(events, "agent_run.ended")).toEqual(
				followsUp
					? []
					: [
							expect.objectContaining({
								text: expect.stringContaining(
									"The follow-up file read did not run.",
								),
							}),
						],
			);
			expect(
				ofType(
					await ws.readEvents(own, { conversationId: sibling.conversationId }),
					"turn.started",
				),
			).toHaveLength(1);
			const calls = await ws.readMachineCalls(own);
			expect(calls.filter(({ op }) => op === "call")).toEqual([
				expect.objectContaining({
					sourceTurnId: origin.turnId,
					call: expect.objectContaining({ tool: "run_command" }),
				}),
				...(followsUp
					? [
							expect.objectContaining({
								userId: "u1",
								tediId: "tedi1",
								call: {
									machine: "Studio",
									tool: "read_file",
									input: { path, folder: "hotel" },
								},
							}),
						]
					: []),
			]);
		},
	);

	test.each([
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			decision: "approve" as const,
		},
		{
			selection: "2",
			read: "packages/agent-governance/vitest.config.ts",
			alternative: "packages/agent-governance/README.md",
		},
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			second: "1",
			asked: "Why must some tests run one file at a time?",
		},
		{
			selection: "1",
			read: "apps/tedi-runtime/scripts/run-tests.ts",
			second: "1",
			reference: "apps/tedi-runtime/vitest.workers.config.ts",
			bareConfig: true,
		},
		{
			selection: "1",
			read: "scripts/run-tests.ts",
			second: "1",
			reference: "apps/tedi-runtime/vitest.workers.config.ts",
		},
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			second: "0",
		},
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			second: "1",
			missing: true,
		},
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			lostAccess: "denied",
		},
		{
			selection: "1",
			read: "packages/agent-governance/package.json",
			lostAccess: "unknown",
		},
		{ selection: "0", stop: "No clearly relevant file" },
		{ selection: "3", stop: "No clearly relevant file" },
		{ selection: "2", refused: true, stop: "File read failed or was refused" },
		{ output: "(no output)", notice: "no candidate files" },
		{ output: "../private/credentials", notice: "unsafe or unexpected" },
		{ exit: 1, notice: "did not exit successfully" },
		{ revoked: true, notice: "could not be accessed" },
		{ shared: true, notice: "requires approval in this workspace" },
		{ decision: "deny" as const },
	])(
		"investigation chooses scoped reads or stops ($read $second $reference $missing $stop $notice $lostAccess)",
		async (scenario) => {
			const { own, ws } = await setup("private");
			await ws.useManualAlarms(own);
			await seedWorkspaceApprovalPreference(
				ws,
				scenario.decision ? "ask_every_time" : "auto",
			);
			await coreSql.batch([
				fixtureSql("UPDATE tedis SET status = 'active' WHERE id = 'tedi1'"),
			]);
			const sibling = await runScriptedTurn(ws, own, "Other chat", [
				{ text: "Ready." },
			]);
			const asked = scenario.asked
				? await runScriptedTurn(ws, own, scenario.asked, [{ text: "Noted." }])
				: undefined;
			const at = new Date().toISOString();
			const callId = crypto.randomUUID();
			const fileId = crypto.randomUUID();
			const preferredEvidence =
				scenario.selection === "2"
					? "the test configuration"
					: "the test command";
			const manifest = "packages/agent-governance/package.json";
			const config =
				scenario.reference ?? "packages/agent-governance/vitest.config.ts";
			const candidates = scenario.reference
				? [scenario.read!]
				: [scenario.alternative ?? manifest, config];
			const readsConfig = scenario.second === "1";
			await ws.scriptMachine(own, [
				studioMachine("run_command", at),
				studioMachine("run_command", at),
				...(scenario.decision === "approve"
					? [studioMachine("run_command", at), studioMachine("run_command", at)]
					: []),
				{ status: "queued", callId, callStatus: "pending" },
			]);
			await scriptTool(
				ws,
				own,
				`export default async env => env.machine.call({
			machine: "Studio", tool: "run_command", investigate: true,
			multiFile: ${Boolean(scenario.second || scenario.refused)},
			input: { command: "git ls-files -- ${candidates.map((path) => `'${path}'`).join(" ")}", folder: "hotel", background: true }
		})`,
				"Queued discovery.",
			);
			const origin = await sendUserTurn(
				ws,
				own,
				`Investigate ${preferredEvidence} in Hotel. Discover candidates in the background, then choose a relevant read.`,
				{ tediId: "tedi1", conversationId: asked?.conversationId },
			);
			await ws.awaitTurn(own, origin.turnId, 20_000);
			const key = `command-subscription:${callId}`;
			if (scenario.decision) {
				const events = await ws.readEvents(own, {
					conversationId: origin.conversationId,
				});
				const [approval] = ofType(events, "approval.requested");
				if (!approval)
					throw new Error("The discovery was not held for approval");
				expect((await ws.readMachineCalls(own)).map(({ op }) => op)).toEqual([
					"list",
					"list",
				]);
				const { decision } = scenario;
				const result = await ws.decideApproval(own, {
					approvalId: approval.approvalId,
					decision,
					by: "u1",
				});
				expect(result.applied, JSON.stringify(result)).toBe(
					decision === "approve",
				);
				expect(result.turnId).toBeUndefined();
				if (decision === "deny") {
					expect((await ws.readMachineCalls(own)).map(({ op }) => op)).toEqual([
						"list",
						"list",
					]);
					expect(
						ofType(
							await ws.readEvents(own, {
								conversationId: origin.conversationId,
							}),
							"approval.decided",
						),
					).toEqual([expect.objectContaining({ decision: "deny" })]);
					return;
				}
			}
			const saved = await runInDurableObject(ws, async (_instance, state) =>
				state.storage.kv.get<Record<string, unknown>>(key),
			);
			expect(saved).toBeDefined();
			const alarm = async (conversationId: string) => {
				await runInDurableObject(ws, async (_instance, state) => {
					state.storage.kv.put(key, { ...saved, conversationId, due: 0 });
					await state.storage.setAlarm(Date.now() + 60_000);
				});
				await finishAlarm(ws);
			};
			await alarm(sibling.conversationId);
			expect((await ws.readMachineCalls(own)).map(({ op }) => op)).toEqual(
				scenario.decision === "approve"
					? ["list", "list", "list", "list", "call"]
					: ["list", "list", "call"],
			);
			if (scenario.shared)
				await fixtureSql(
					"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
					own.workspaceId,
				).run();
			const terminal: WorkspaceMachineResult = scenario.revoked
				? { status: "refused", message: "Computer access is off." }
				: {
						status: "commandEvent",
						terminal: {
							event: {
								eventId: `evt_machine_command_${callId}`,
								timestamp: at,
								data: {
									organization_id: own.organizationId,
									call_id: callId,
									status: "done",
								},
							},
							call: {
								callId,
								machine: "Studio",
								tool: "run_command",
								status: "done",
								createdAt: at,
								result: `Exit code ${scenario.exit ?? 0}\n${scenario.output ?? candidates.join("\n")}`,
							},
						},
					};
			const reply = scenario.reference
				? `The config enables isolation (${config}:2).`
				: scenario.read === manifest
					? `The test script runs \`vp test run\` (${manifest}:2).`
					: scenario.read
						? `The config delegates to \`vitestNodeConfig\` (${config}:2).`
						: (scenario.stop ?? "Must not answer.");
			const fileEvidence = scenario.reference
				? `const config = "${scenario.bareConfig ? "vitest.workers.config.ts" : config}";`
				: scenario.read === manifest
					? '"test": "vp test run"'
					: "export default defineConfig(vitestNodeConfig());";
			await ws.scriptModel(own, [
				{ text: scenario.selection ?? "1" },
				...(scenario.second
					? [
							{
								text:
									scenario.reference && !scenario.bareConfig
										? `path: ${config}`
										: scenario.second,
							},
						]
					: []),
				...(readsConfig
					? [{ text: scenario.reference ? `path: ${config}` : "0" }]
					: []),
				{
					text: reply,
					...(scenario.lostAccess ? { tokensPerSecond: 4 } : {}),
				},
			]);
			const configId = crypto.randomUUID();
			await ws.scriptMachine(own, [
				terminal,
				...(scenario.read
					? ([
							{ status: "queued", callId: fileId, callStatus: "claimed" },
							{
								status: "call",
								call: {
									callId: fileId,
									machine: "Studio",
									tool: "read_file",
									createdAt: at,
									...(scenario.missing
										? {
												status: "failed" as const,
												error: `No such file: ${manifest}`,
											}
										: {
												status: "done" as const,
												result: `${scenario.read} in folder hotel, lines 1-2\n2\t${fileEvidence}`,
											}),
								},
							},
						] as const)
					: scenario.refused
						? ([
								{ status: "refused", message: "Folder access is off." },
							] as const)
						: []),
				...(readsConfig
					? ([
							{ status: "queued", callId: configId, callStatus: "claimed" },
							{
								status: "call",
								call: {
									callId: configId,
									machine: "Studio",
									tool: "read_file",
									status: "done",
									createdAt: at,
									result: `${config} in folder hotel, lines 1-2\n2\tisolate: true`,
								},
							},
						] as const)
					: []),
			]);
			const failures: Record<string, unknown>[] = [];
			const warn = scenario.lostAccess
				? vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
						if (line && typeof line === "object")
							failures.push(line as Record<string, unknown>);
					})
				: undefined;
			onTestFinished(() => warn?.mockRestore());
			const callsBeforeReply = (await ws.readModelCalls(own)).length;
			await alarm(origin.conversationId);
			const turnId = `command-investigation-reply:${origin.turnId}`;
			if (scenario.lostAccess) {
				// Investigation replies withhold deltas until access is checked.
				await expect
					.poll(async () => (await ws.readModelCalls(own)).length)
					.toBe(callsBeforeReply + 2);
				if (scenario.lostAccess === "denied")
					await privateTo(own, "another-owner");
				else
					await fixtureSql(
						"ALTER TABLE os_workspaces RENAME TO offline_access",
					).run();
				try {
					await expect
						.poll(
							() =>
								failures.some(
									(line) =>
										line.event === "workspace.turn_failed" &&
										line.stage === "save_reply",
								),
							{ timeout: 20_000 },
						)
						.toBe(true);
					expect(
						failures.filter((line) => line.event === "workspace.turn_failed"),
					).toEqual([
						expect.objectContaining({
							reason:
								scenario.lostAccess === "denied"
									? "permission_refused"
									: "service",
							stage: "save_reply",
						}),
					]);
					const events = await ws.readEvents(own, {
						conversationId: origin.conversationId,
					});
					expect(
						ofType(events, "turn.finished").find(
							(event) => event.turnId === turnId,
						),
					).toMatchObject({
						error:
							"The investigation result is unavailable because workspace access could not be verified.",
						errorKind: "other",
					});
					expect(
						ofType(events, "assistant.done").filter(
							(event) => event.turnId === turnId,
						),
					).toEqual([]);
					expect(JSON.stringify(failures)).not.toContain(
						"investigation result",
					);
				} finally {
					if (scenario.lostAccess === "denied") await privateTo(own, "u1");
					else
						await fixtureSql(
							"ALTER TABLE offline_access RENAME TO os_workspaces",
						).run();
				}
				return;
			}
			if (scenario.selection) {
				const finished = await ws.awaitTurn(own, turnId, 20_000);
				expect(finished.status, finished.error).toBe("finished");
				const modelCalls = await ws.readModelCalls(own);
				const firstChoice = modelCalls.at(
					readsConfig ? -4 : scenario.second ? -3 : -2,
				);
				expect(firstChoice?.join("\n")).toContain(
					candidates.map((path, index) => `${index + 1}. ${path}`).join("\n"),
				);
				if (scenario.reference)
					expect(firstChoice?.join("\n")).not.toContain(config);
				const first = scenario.missing
					? "No such file"
					: scenario.read
						? `2\t${fileEvidence}`
						: scenario.stop;
				if (scenario.second) {
					const next = modelCalls.at(readsConfig ? -3 : -2)?.join("\n");
					expect(next).toContain(first);
					if (!scenario.reference) expect(next).toContain(`1. ${config}`);
					expect(next).not.toContain(`1. ${manifest}`);
				}
				expect(modelCalls.at(-1)?.join("\n")).toContain(first);
				if (readsConfig)
					expect(modelCalls.at(-1)?.join("\n")).toContain("isolate: true");
				// Both the first file choice and the answer see the earlier question.
				if (scenario.asked)
					for (const call of [firstChoice, modelCalls.at(-1)]) {
						expect(call?.join("\n")).toContain(scenario.asked);
						expect(call?.join("\n")).not.toContain("Other chat");
					}
			}
			await alarm(origin.conversationId);
			const events = await ws.readEvents(own, {
				conversationId: origin.conversationId,
			});
			expect(
				ofType(events, "turn.started").filter((event) => event.commandReport),
			).toEqual(
				scenario.selection
					? [expect.objectContaining({ turnId, respondingTediId: "tedi1" })]
					: [],
			);
			expect(
				ofType(events, "assistant.done").filter(
					(event) => event.turnId === turnId,
				),
			).toEqual(
				scenario.selection ? [expect.objectContaining({ text: reply })] : [],
			);
			expect(ofType(events, "agent_run.ended")).toEqual(
				scenario.notice
					? [
							expect.objectContaining({
								text: expect.stringContaining(scenario.notice),
							}),
						]
					: [],
			);
			expect(
				ofType(
					await ws.readEvents(own, { conversationId: sibling.conversationId }),
					"turn.started",
				),
			).toHaveLength(1);
			const calls = await ws.readMachineCalls(own);
			expect(calls.filter(({ op }) => op === "pollCommandEnded")).toEqual([
				expect.objectContaining({
					callId,
					conversationId: origin.conversationId,
					sourceTurnId: origin.turnId,
					userId: "u1",
					tediId: "tedi1",
				}),
			]);
			expect(calls.filter(({ op }) => op === "call")).toEqual([
				expect.objectContaining({
					discovery: true,
					call: expect.objectContaining({ tool: "run_command" }),
				}),
				...(scenario.read || scenario.refused
					? [
							expect.objectContaining({
								userId: "u1",
								tediId: "tedi1",
								privateRead: true,
								call: {
									tool: "read_file",
									machine: "Studio",
									input: { folder: "hotel", path: scenario.read ?? config },
								},
							}),
						]
					: []),
				...(readsConfig
					? [
							expect.objectContaining({
								privateRead: true,
								call: {
									tool: "read_file",
									machine: "Studio",
									input: { folder: "hotel", path: config },
								},
							}),
						]
					: []),
			]);
		},
	);

	test.each([{ changed: false }, { changed: true }])(
		"a blocked investigation offers one read-only search (changed access: $changed)",
		async ({ changed }) => {
			const { own, ws } = await setup("private");
			await seedWorkspaceApprovalPreference(ws, "auto");
			await coreSql.batch([
				fixtureSql("UPDATE tedis SET status = 'active' WHERE id = 'tedi1'"),
			]);
			const at = new Date().toISOString();
			const readOnly: WorkspaceMachineResult = {
				status: "machines",
				machines: [
					{
						machineName: "Studio",
						executors: [],
						lastSeenAt: at,
						cliVersion: null,
						machineTools: ["find_files", "read_file"],
						online: true,
						ownedBySender: true,
					},
				],
			};
			await ws.scriptMachine(own, [readOnly]);
			await scriptTool(
				ws,
				own,
				`export default async env => env.machine.call({
			machine: "Studio", tool: "run_command", investigate: true,
			input: { command: "git ls-files apps/desktop", background: true }
		})`,
				"It did not start.",
			);
			const origin = await sendUserTurn(
				ws,
				own,
				"Investigate in the background how apps/desktop runs tests and cite the exact command.",
				{ tediId: "tedi1" },
			);
			await ws.awaitTurn(own, origin.turnId, 20_000);
			const { conversationId } = origin;
			await ws.scriptModel(own, [{ text: "Noted." }]);
			const later = await ws.sendTurn(own, {
				actorId: "u1",
				actorKind: "user",
				conversationId,
				tediId: "tedi1",
				text: "Include whether isolation is enabled.",
			});
			await ws.awaitTurn(own, later.turnId, 20_000);
			const [blocked] = ofType(
				await ws.readEvents(own, { conversationId }),
				"investigation.blocked",
			);
			expect(blocked).toMatchObject({
				turnId: origin.turnId,
				reasonCode: "command_unavailable",
				offer: { machine: "Studio" },
			});
			const offerId = blocked!.offer!.offerId;
			const fileId = crypto.randomUUID();
			const searchId = crypto.randomUUID();
			if (changed)
				await fixtureSql(
					"UPDATE os_workspaces SET visibility = 'org' WHERE id = ?",
					own.workspaceId,
				).run();
			const answer =
				"`bun test --isolate src` (apps/desktop/package.json:17); isolation is enabled.";
			await ws.scriptMachine(own, [
				readOnly,
				{ status: "queued", callId: searchId, callStatus: "pending" },
				{
					status: "call",
					call: {
						callId: searchId,
						machine: "Studio",
						tool: "find_files",
						status: "done",
						createdAt: at,
						result: "apps/desktop/package.json",
					},
				},
				{ status: "queued", callId: fileId, callStatus: "claimed" },
				{
					status: "call",
					call: {
						callId: fileId,
						machine: "Studio",
						tool: "read_file",
						status: "done",
						createdAt: at,
						result:
							'apps/desktop/package.json at 3b73a8d0c, lines 17-17\n17\t"test:run": "bun test --isolate src",',
					},
				},
			]);
			await ws.scriptModel(own, [
				{ text: '{"pattern": "package.json", "pathPrefix": "apps/desktop"}' },
				{ text: "1" },
				{ text: answer },
			]);
			const socket = await openWorkspaceSocket(ws, own);
			const { got, send } = collectFrames(socket);
			onTestFinished(() => socket.close());
			send({ type: "subscribe", conversationId, cursor: null });
			await got({ type: "caught_up" });
			const select = {
				type: "select_investigation_offer",
				conversationId,
				offerId,
			};
			send(select);
			send(select);
			await got({
				type: "investigation.offer_selected",
				offerId,
				status: changed ? "refused" : "started",
			});
			const turnId = `investigation-offer-reply:${offerId}`;
			if (!changed) {
				const finished = await ws.awaitTurn(own, turnId, 20_000);
				expect(finished.status, finished.error).toBe("finished");
				const modelCalls = await ws.readModelCalls(own);
				expect(modelCalls.at(-1)?.join("\n")).toContain(
					"Include whether isolation is enabled.",
				);
				expect(modelCalls.at(-1)?.join("\n")).toContain(
					'17\t"test:run": "bun test --isolate src"',
				);
			}
			send(select);
			const events = await ws.readEvents(own, { conversationId });
			expect(ofType(events, "investigation.offer_selected")).toHaveLength(1);
			expect(
				ofType(events, "assistant.done").filter(
					(event) => event.turnId === turnId,
				),
			).toEqual(changed ? [] : [expect.objectContaining({ text: answer })]);
			const calls = (await ws.readMachineCalls(own)).filter(
				({ op }) => op === "call",
			);
			expect(calls).toEqual(
				changed
					? []
					: [
							expect.objectContaining({
								privateRead: true,
								call: {
									machine: "Studio",
									tool: "find_files",
									input: {
										pattern: "package.json",
										pathPrefix: "apps/desktop",
										maxResults: 12,
									},
								},
							}),
							expect.objectContaining({
								privateRead: true,
								call: {
									machine: "Studio",
									tool: "read_file",
									input: { path: "apps/desktop/package.json" },
								},
							}),
						],
			);
		},
	);

	test("command summaries keep flushing when an await starts another kv.list()", async () => {
		const own = await newWorkspaceScope();
		await runInDurableObject(workspace(own), async (_instance, state) => {
			const kv = state.storage.kv;
			const turns = ["turn-a", "turn-b", "turn-c"];
			for (const turnId of turns)
				kv.put(`command-summary:${turnId}`, {
					conversationId: "c1",
					sourceTurnId: turnId,
					jobs: 2,
					due: 0,
					expires: Date.now() + 60_000,
					calls: {},
				});
			const checked: string[] = [];
			const host = {
				ctx: state,
				store: {
					get: (key: string) => kv.get(key),
					put: (key: string, value: unknown) => kv.put(key, value),
					delete: (key: string) => kv.delete(key),
					exec: () => [],
				},
				turn: (turnId: string) =>
					turns.includes(turnId)
						? {
								turn_id: turnId,
								actor_kind: "user",
								actor_id: "u1",
								conversation_id: "c1",
								status: "finished",
								tedi_id: null,
							}
						: undefined,
				hasConversation: () => true,
				runningTurnIn: () => undefined,
				async canReportCommand() {
					await Promise.resolve();
					[...kv.list({ prefix: "work-report:" })];
					checked.push("checked");
					return false;
				},
			} as unknown as Parameters<typeof createWorkspaceRunReports>[0];
			await expect(
				createWorkspaceRunReports(host).flushCommandReports(own),
			).resolves.toBe(Infinity);
			expect(checked).toEqual(turns.map(() => "checked"));
			expect([...kv.list({ prefix: "command-summary:" })]).toEqual([]);
		});
	});

	test.each([0, 2, "denied"] as const)(
		"background jobs get one combined reply in their chat (second job: %s)",
		async (secondOutcome) => {
			const { own, ws } = await setup("private");
			await ws.useManualAlarms(own);
			const requiresApproval = secondOutcome === "denied";
			await seedWorkspaceApprovalPreference(
				ws,
				requiresApproval ? "ask_for_changes" : "auto",
			);
			const sibling = await runScriptedTurn(ws, own, "Sibling chat", [
				{ text: "Ready." },
			]);
			const callIds = [crypto.randomUUID(), crypto.randomUUID()];
			const at = new Date().toISOString();
			const studio = studioMachine("run_command", at);
			const terminal = (
				index: number,
				code: number,
				output: string,
			): WorkspaceMachineResult => {
				const callId = callIds[index]!;
				return {
					status: "commandEvent",
					terminal: {
						event: {
							eventId: `evt_machine_command_${callId}`,
							timestamp: at,
							data: {
								organization_id: own.organizationId,
								call_id: callId,
								status: "done",
							},
						},
						call: {
							callId,
							machine: "Studio",
							tool: "run_command",
							status: "done",
							createdAt: at,
							result: `Exit code ${code}\n${output}`,
						},
					},
				};
			};
			const queued = (index: number): WorkspaceMachineResult => ({
				status: "queued",
				callId: callIds[index]!,
				callStatus: "pending",
			});
			await ws.scriptMachine(
				own,
				requiresApproval
					? [studio, studio, queued(0), studio]
					: [studio, queued(0), studio, queued(1)],
			);
			const request =
				"Run both checks and give me one recommendation about the faster service.";
			const origin = await runScriptedTurn(ws, own, request, [
				{
					code: `export default async env => {
					await env.machine.combineBackgroundResults({jobs: 2});
					for (const [label, command] of [["Service A", ${JSON.stringify(requiresApproval ? "git status" : "example-check Service A")}], ["Service B", "example-check Service B"]]) {
						await env.machine.call({machine: "Studio", tool: "run_command", summaryLabel: label,
							input: {command, background: true}}).catch(e => e.message);
					}
				}`,
				},
				{ text: "I queued both checks." },
			]);
			const key = `command-summary:${origin.turnId}`;
			const reportId = `command-summary-reply:${origin.turnId}`;
			const alarm = async (replay?: Record<string, unknown>) => {
				const saved = await runInDurableObject(ws, async (_instance, state) => {
					const current =
						replay ?? state.storage.kv.get<Record<string, unknown>>(key);
					if (current) state.storage.kv.put(key, { ...current, due: 0 });
					await state.storage.setAlarm(Date.now() + 60_000);
					return current;
				});
				await finishAlarm(ws);
				return saved;
			};
			const chat = async () =>
				ws.readEvents(own, { conversationId: origin.conversationId });
			const socket = await openWorkspaceSocket(
				ws,
				own,
				"u1",
				`https://workspace.test/subscribe?after=0&conversation=${origin.conversationId}`,
			);
			onTestFinished(() => socket.close(1000, "test complete"));
			const { got } = collectFrames(socket, 5_000);
			await got({ type: "hello" });
			const second = terminal(1, 2, "Connection refused");
			const faster = terminal(1, 0, "Service B: 40 ms");
			await ws.scriptMachine(
				own,
				requiresApproval
					? []
					: [
							{ status: "commandEvent", terminal: null },
							secondOutcome === 2 ? second : faster,
						],
			);
			const saved = await alarm();
			expect(saved?.calls).toEqual(
				requiresApproval
					? { [callIds[0]!]: "Service A" }
					: { [callIds[0]!]: "Service A", [callIds[1]!]: "Service B" },
			);
			expect(
				ofType(await chat(), "turn.started").map((event) => event.turnId),
			).toEqual([origin.turnId]);
			expect(ofType(await chat(), "agent_run.ended")).toEqual([]);

			if (requiresApproval) {
				const [held] = ofType(await chat(), "approval.requested");
				expect(held).toBeDefined();
				await decideAsSender(ws, own, held!.approvalId, "deny");
				expect(ofType(await chat(), "turn.started")).toHaveLength(1);
			}
			const answer = requiresApproval
				? "Use Service A provisionally. Service B did not run."
				: secondOutcome === 2
					? "Use Service A provisionally. Service B's check failed."
					: "Use Service B: 40 ms versus 60 ms.";
			await ws.scriptModel(own, [
				{
					code: `export default async env => env.machine.call({machine: "Studio", tool: "run_command", input: {command: "must-not-run"}})`,
				},
				{ text: answer },
			]);
			const first = terminal(0, 0, "Service A: 60 ms");
			await ws.scriptMachine(
				own,
				requiresApproval
					? [first]
					: [first, secondOutcome === 2 ? second : faster],
			);
			await alarm();
			await got({ type: "assistant.done", turnId: reportId, text: answer });
			await ws.awaitTurn(own, reportId, 20_000);
			await alarm(saved);

			const events = await chat();
			expect(
				ofType(events, "turn.started").filter((event) => event.commandReport),
			).toEqual([
				expect.objectContaining({
					turnId: reportId,
					displayText: "Background job results",
				}),
			]);
			expect(
				ofType(events, "assistant.done").filter(
					(event) => event.turnId === reportId,
				),
			).toEqual([expect.objectContaining({ text: answer })]);
			expect(ofType(events, "agent_run.ended")).toEqual([]);
			expect(
				ofType(
					await ws.readEvents(own, { conversationId: sibling.conversationId }),
					"turn.started",
				),
			).toHaveLength(1);
			const reportInput = (await ws.readModelCalls(own)).at(-1)?.join("\n");
			expect(reportInput).toContain(request);
			expect(reportInput).toContain("Service A: 60 ms");
			expect(reportInput).toContain(
				requiresApproval
					? "Did not run: approval was denied"
					: secondOutcome === 2
						? "Failed (exit code 2)"
						: "Service B: 40 ms",
			);
			const machineCalls = await ws.readMachineCalls(own);
			expect(machineCalls.map(({ op }) => op)).toEqual(
				requiresApproval
					? ["list", "list", "call", "list", "pollCommandEnded"]
					: [
							"list",
							"call",
							"list",
							"call",
							...Array(4).fill("pollCommandEnded"),
						],
			);
			const polledIds = requiresApproval
				? callIds.slice(0, 1)
				: callIds.concat(callIds);
			expect(
				machineCalls.filter(({ op }) => op === "pollCommandEnded"),
			).toEqual(
				polledIds.map((callId) =>
					expect.objectContaining({
						callId,
						userId: "u1",
						conversationId: origin.conversationId,
						sourceTurnId: origin.turnId,
					}),
				),
			);
		},
	);

	test("chat Stop requests cancellation of the command running for that turn", async () => {
		const { own, ws } = await setup("private");
		const callId = crypto.randomUUID();
		const studio = studioMachine(
			"run_command",
			"2026-11-20T10:00:00.000Z",
			"stop_command",
		);
		await ws.scriptMachine(own, [
			studio,
			studio,
			{ status: "queued", callId, callStatus: "pending" },
			{ status: "queued", callId: crypto.randomUUID(), callStatus: "pending" },
		]);
		await ws.scriptModel(own, [
			{
				code: `export default async env => env.machine.call({ machine: "Studio", tool: "run_command", input: { command: "date -u" } })`,
			},
		]);
		const turn = await sendUserTurn(ws, own, "Run the command");
		await vi.waitFor(async () => {
			expectMatch(await ws.readMachineCalls(own), {
				op: "call",
				conversationId: turn.conversationId,
				call: expect.objectContaining({ tool: "run_command" }),
			});
		});
		expect(await ws.cancelTurn(own, turn.turnId)).toBe(true);
		await vi.waitFor(async () => {
			expectMatch(await ws.readMachineCalls(own), {
				op: "call",
				call: { machine: "Studio", tool: "stop_command", input: { callId } },
			});
		});
	});

	test("the organization's default mode applies until a person picks one, capped by the workspace's highest", async () => {
		const organizationId = "org_default_mode";
		await fixtureSql(
			"INSERT INTO organizations (id, name, slug, metadata) VALUES (?, 'Blue Harbor', 'blue-harbor-modes', ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, slug = excluded.slug, metadata = excluded.metadata",
			organizationId,
			JSON.stringify({ defaultApprovalMode: "auto" }),
		).run();
		const open = { organizationId, workspaceId: crypto.randomUUID() };
		const capped = { organizationId, workspaceId: crypto.randomUUID() };
		await seedWorkspaceRows([open, capped]);
		await privateTo(open, "u1");
		await privateTo(capped, "u1");
		await fixtureSql(
			"UPDATE os_workspaces SET highest_approval_mode = 'ask_for_changes' WHERE id = ?",
			capped.workspaceId,
		).run();
		const code = `export default async (env) => ${WRITE}.catch(e => e.message)`;
		expect((await run(workspace(open), open, code)).held).toHaveLength(0);
		expect((await run(workspace(capped), capped, code)).held).toHaveLength(1);
	});

	test('"Approve all like this" covers the same action later in that turn only', async () => {
		const { own, ws } = await setup("org");
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		await ws.scriptModel(own, [
			{
				code: `export default async (env) => {
					const first = await ${WRITE}.then(() => "applied", e => e.message);
					await new Promise((resolve) => setTimeout(resolve, 4000));
					const second = await ${WRITE}.then(() => "applied", e => e.message);
					return { first, second };
				}`,
			},
			{ text: "Done." },
		]);
		const { turnId, conversationId } = await sendUserTurn(
			ws,
			own,
			"Save the plan twice.",
		);
		const card = await vi.waitFor(async () => {
			const found = firstOfType(
				await ws.readEvents(own, { conversationId }),
				"approval.requested",
			);
			if (found?.type !== "approval.requested") throw new Error("no card yet");
			return found;
		});
		expect(card.approveAllInTurn).toBe(true);
		await ws.decideApproval(own, {
			approvalId: card.approvalId,
			decision: "approve",
			by: "u1",
			likeThis: true,
		});
		await ws.awaitTurn(own, turnId, 20_000);
		const events = await ws.readEvents(own, { conversationId });
		expect(ofType(events, "approval.requested")).toHaveLength(1);
		expect(
			events.find(
				(event) =>
					event.type === "step.finished" && event.result?.includes("second"),
			),
		).toMatchObject({ result: expect.stringContaining('"second": "applied"') });
		const next = await run(
			ws,
			own,
			`export default async (env) => ${WRITE}.catch(e => e.message)`,
		);
		expect(next.held).toHaveLength(1);
	});

	test("a private website chat edits and previews a draft and holds its exact publish", async () => {
		const { own, ws } = await setup("private");
		const draft = {
			siteId: "site-1",
			id: "page-1",
			_rev: "draft-1",
			data: { title: "Welcome" },
		};
		const edit = `export default async (env) => env.sites.editPageDraft(${JSON.stringify(draft)}).catch(e => e.message)`;
		const page = { siteId: draft.siteId, id: draft.id };
		const preview = `export default async (env) => env.sites.previewPageDraft(${JSON.stringify(page)})`;
		const publish = `export default async (env) => env.sites.publishPage({ siteId: "site-1", id: "page-1", _rev: "draft-2" }).catch(e => e.message)`;
		const runs = async () =>
			(await ws.readChatActions(own)).filter(({ phase }) => phase === "run");

		await seedWorkspaceApprovalPreference(ws, "read_only");
		expect((await run(ws, own, edit)).held).toHaveLength(0);
		expect((await run(ws, own, publish)).held).toHaveLength(0);
		expect(await runs()).toEqual([]);

		await seedWorkspaceApprovalPreference(ws, "auto");
		expect((await run(ws, own, edit)).held).toHaveLength(0);
		expect((await run(ws, own, preview)).held).toHaveLength(0);
		const { held } = await run(ws, own, publish);
		expect(held).toHaveLength(1);
		expect(held[0]).toMatchObject({
			title: "Publishing a website page",
			target: { id: "site-1", title: "Handbook (https://docs.example.com)" },
		});
		// One card covers one publish, never "all like this".
		expect(held[0]).not.toHaveProperty("approveAllInTurn");
		expect(await runs()).toMatchObject([
			{ userId: "u1", action: "sites.editPageDraft", input: draft },
			{ userId: "u1", action: "sites.previewPageDraft", input: page },
		]);

		await ws.scriptModel(own, [{ text: "Published." }]);
		await decideAsSender(ws, own, held[0]!.approvalId);
		await vi.waitFor(async () => {
			expect(await runs()).toMatchObject([
				{ action: "sites.editPageDraft", input: draft },
				{ action: "sites.previewPageDraft", input: page },
				{
					userId: "u1",
					action: "sites.publishPage",
					input: { siteId: "site-1", id: "page-1", _rev: "draft-2" },
				},
			]);
		}, 10_000);
	});

	test("computer access: off says so plainly; on where others can open, a read waits for the sender", async () => {
		const off = await setup("org");
		const refused = await run(
			off.ws,
			off.own,
			`export default async (env) => env.machine.list().catch(e => e.message)`,
		);
		expect(refused.text).toContain(COMPUTER_ACCESS_OFF);
		expect((await off.ws.readSystemPrompts(off.own))[0]).toContain(
			COMPUTER_ACCESS_OFF,
		);
		expect(await off.ws.readMachineCalls(off.own)).toEqual([]);
		await off.ws.scriptMachine(off.own, [
			{
				status: "machines",
				machines: [
					{
						machineName: "Studio",
						executors: [],
						lastSeenAt: "2026-11-20T10:00:00.000Z",
						cliVersion: null,
						machineTools: ["browser_tab"],
						ownedBySender: true,
						online: true,
					},
				],
			},
		]);
		const browser = await run(
			off.ws,
			off.own,
			`export default async (env) => env.machine.list({tool:"browser_tab"})`,
		);
		expect(browser.text).toContain("browser_tab");
		expect(await off.ws.readMachineCalls(off.own)).toMatchObject([
			{ op: "list", browserConversation: expect.any(String) },
		]);
		const browserCallId = crypto.randomUUID();
		await off.ws.scriptMachine(off.own, [
			{ status: "queued", callId: browserCallId, callStatus: "pending" },
			{
				status: "call",
				call: {
					callId: browserCallId,
					machine: "Studio",
					tool: "browser_tab",
					status: "done",
					result: '{"tab":"test-tab","origin":"https://example.org"}',
					createdAt: "2026-11-20T10:00:00.000Z",
				},
			},
		]);
		const opened = await run(
			off.ws,
			off.own,
			`export default async (env) => env.machine.call({machine:"Studio",tool:"browser_tab",input:{action:"open",url:"https://example.org"}})`,
		);
		expect(opened.held).toEqual([]);
		expect(opened.text).toContain("test-tab");
		expect(await off.ws.readMachineCalls(off.own)).toContainEqual(
			expect.objectContaining({
				op: "call",
				browserConversation: expect.any(String),
				browserMessageAt: expect.any(Number),
				call: expect.objectContaining({
					tool: "browser_tab",
					input: { action: "open", url: "https://example.org" },
				}),
			}),
		);

		const on = await setup("org");
		await fixtureSql(
			"UPDATE os_workspaces SET machine_access = TRUE WHERE id = ?",
			on.own.workspaceId,
		).run();
		await on.ws.scriptMachine(on.own, [
			{
				status: "machines",
				machines: [
					{
						machineName: "Studio",
						executors: [],
						lastSeenAt: "2026-11-20T10:00:00.000Z",
						cliVersion: null,
						machineTools: ["read_file"],
						online: true,
					},
				],
			},
		]);
		const { held } = await run(
			on.ws,
			on.own,
			`export default async (env) => env.machine.call({ machine: "Studio", tool: "read_file", input: { path: "README.md" } }).catch(e => e.message)`,
		);
		expect(held).toHaveLength(1);
		// Only the check ran; nothing was read from the computer yet.
		expect(
			(await on.ws.readMachineCalls(on.own)).map((call) => call.op),
		).toEqual(["list"]);
		const card = held[0];
		if (card?.type !== "approval.requested") throw new Error("no card");
		await expect(() =>
			on.ws.decideApproval(on.own, {
				approvalId: card.approvalId,
				decision: "approve",
				by: "u2",
			}),
		).rejects.toThrow("only the person who sent the message");
	});

	test("records a finished Desktop browser read after a busy result lookup", async () => {
		const { own, ws } = await setup("org");
		const callId = crypto.randomUUID();
		await ws.scriptMachine(own, [
			{ status: "queued", callId, callStatus: "pending" },
			{ status: "refused", message: MACHINE_REQUEST_BUSY },
			{
				status: "call",
				call: {
					callId,
					machine: "Studio",
					tool: "browser_tab",
					status: "done",
					result: '{"text":"Public example page"}',
					createdAt: "2026-11-20T10:00:00.000Z",
				},
			},
		]);
		const { conversationId } = await runCode(
			ws,
			own,
			"Read the current tab.",
			`export default async (env) => env.machine.call({machine:"Studio",tool:"browser_tab",input:{action:"snapshot",tab:"test-tab"}})`,
		);
		expect(await ws.readMachineCalls(own)).toMatchObject([
			{ op: "call", call: { tool: "browser_tab" } },
			{ op: "read", callId },
			{ op: "read", callId },
		]);
		const events = await conversationEvents(ws, own, conversationId);
		const browserStep = ofType(events, "step.started").find(
			(step) => step.tool === "machine.call",
		);
		const finished = ofType(events, "step.finished");
		expect(
			finished.find((step) => step.stepId === browserStep?.stepId),
		).toMatchObject({
			status: "ok",
			result: expect.stringContaining("Public example page"),
		});
		expect(finished.some((step) => step.status === "unknown")).toBe(false);
		expect(
			await ws.readChangeRecords(own, { resource: "machine" }),
		).toMatchObject([{ operation: "call", outcome: "applied" }]);
	});
});

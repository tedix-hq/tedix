import { runInDurableObject } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { beforeEach, expect, onTestFinished, test } from "vite-plus/test";
import { apps } from "@tedix/db/schema-pg/tables/access";
import { osGadgets } from "@tedix/db/schema-pg/tables/os-apps";
import { osWorkspaceResources } from "@tedix/db/schema-pg/tables/workspaces";
import {
	WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
	workspaceRoomName,
} from "@tedix/api-contract/utils/workspace-room";
import { readOutputBody } from "../src/data-port-outputs";
import {
	getOsAppEditDraft,
	proposeOsAppFileEdits,
} from "@tedix/db/queries/os-workspaces/collaboration-app-edit";
import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { decideOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration-decision";
import { mergeOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import { createOsGadgetRevision } from "@tedix/db/queries/os-workspaces/gadget-revisions";
import {
	scope,
	testEnv,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	decideAsSender,
	scriptTool,
	expectMatch,
	expectFinished,
	fixtureSql,
	runScriptedTurn,
	ofType,
	runCode,
	workspaceChat,
	readOutput,
	appReadPort,
	storeOutputFixture,
	createOutputFixture,
	seedAppStorage,
	openWorkspaceSocket,
	collectFrames,
	adoptStoreDirectory,
	newWorkspaceScope,
	privateTo,
	seedOutputs,
	seedEditableApp,
	seedCore,
	coreSql,
	expectSettled,
} from "./storage-fence-setup";
import { newWorkspace, toolResults, expectParked } from "./workspace-do-suite";

beforeEach(seedCore);

test("chat file edits share one pinned draft, reject without publishing, merge once and preserve revision history", async () => {
	const { db, files } = await seedEditableApp();
	const data = appReadPort(db);
	const { ws, played, chatEvents } = workspaceChat(scope);

	const requestEdit = async (code: string) => {
		const started = await played("Edit the app", [{ code }]);
		const events = await chatEvents(started.conversationId);
		expect(ofType(events, "approval.requested")).toHaveLength(0);
		expect(
			events.filter((e) => e.type === "step.finished" && e.status === "error"),
		).toHaveLength(0);
		const draft = await getOsAppEditDraft(db, {
			...scope,
			gadgetId: "editable",
			sourceKind: "chat",
			sourceId: started.conversationId,
		});
		expect(draft).toBeDefined();
		return draft!;
	};
	const code = `export default async env => {
   const file = await env.apps.readFile({appId:"editable",path:"client.js"});
   const matches = await env.apps.grep({appId:"editable",query:"Before"});
   if (matches.matches.length !== 1) throw new Error("Search missed the source");
   await env.apps.editFile({appId:"editable",path:"client.js",expectedRevisionId:file.revisionId,before:"Before",after:"After"});
   const staged = await env.apps.readFile({appId:"editable",path:"server.js"});
   await env.apps.writeFile({appId:"editable",path:"server.js",expectedRevisionId:file.revisionId,proposalId:staged.proposalId,expectedSequence:staged.sequence,content:"export class App { add() {} }",operations:[{name:"add",description:"Add an entry",effect:"write",input:{type:"object"}}]});
   const changed = await env.apps.readFile({appId:"editable",path:"client.js"});
   if (!changed.content.includes("After")) throw new Error("Read did not see pending edits");
   if (changed.otherDraftCount !== 0) throw new Error("Own draft counted as elsewhere");
   return env.apps.writeFile({appId:"editable",path:"README.md",expectedRevisionId:file.revisionId,proposalId:changed.proposalId,expectedSequence:changed.sequence,content:"App notes"});
  }`;
	const rejected = await requestEdit(code);
	const elsewhere = await data.getAppCode({ appId: "editable" });
	expect(elsewhere.files).toEqual(files);
	expect(elsewhere.otherDraftCount).toBe(1);
	expect(elsewhere.proposalId).toBeUndefined();
	expect(elsewhere.sequence).toBeUndefined();
	const otherChat = await played("Publish the app draft", [
		{
			code: `export default async env => {
			const app = await env.apps.getCode({appId:"editable"});
			const file = await env.apps.readFile({appId:"editable",path:"client.js"});
			const search = await env.apps.grep({appId:"editable",query:"After"});
			for (const read of [app, file, search]) {
				if (read.otherDraftCount !== 1) throw new Error("Missing other-chat draft count");
				if (read.proposalId || read.sequence !== undefined) throw new Error("Other-chat proposal leaked");
			}
			if (file.content.includes("After") || search.matches.length) throw new Error("Other-chat code leaked");
			return app.otherDraftCount;
		}`,
		},
	]);
	const otherEvents = await chatEvents(otherChat.conversationId);
	const otherSteps = ofType(otherEvents, "step.finished");
	expect(otherSteps.length).toBeGreaterThan(0);
	expect(otherSteps.filter((event) => event.status === "error")).toHaveLength(
		0,
	);
	const approval = (
		{ id, sequence }: { id: string; sequence: number },
		decision: "accepted" | "rejected",
	) =>
		decideOsCollaborationProposal(db, {
			organizationId: scope.organizationId,
			proposalId: id,
			expectedSequence: sequence,
			decision,
			rationale: "Reviewed",
			evidenceRefs: "[]",
			decidedByKind: "user",
			decidedById: "u1",
		});

	await approval(rejected, "rejected");
	expect(await data.getAppCode({ appId: "editable" })).toMatchObject({
		revision: 1,
		otherDraftCount: 0,
	});
	const pending = await requestEdit(code);
	expect(pending.id).not.toBe(rejected.id);
	const content = JSON.parse(pending.content);
	expect(content.manifest.operations).toMatchObject([{ name: "add" }]);
	expect(content.files["README.md"]).toBe("App notes");
	await approval(pending, "accepted");
	const decision = {
		organizationId: scope.organizationId,
		proposalId: pending.id,
		expectedSequence: pending.sequence,
		revisionId: "app-after",
		rationale: "Accept",
		evidenceRefs: "[]",
		mergedByKind: "user" as const,
		mergedById: "u1",
	};
	expect((await mergeOsCollaborationProposal(db, decision)).ok).toBe(true);
	expect((await mergeOsCollaborationProposal(db, decision)).ok).toBe(false);
	expect(await data.getAppCode({ appId: "editable" })).toMatchObject({
		revision: 2,
		otherDraftCount: 0,
		files: { "client.js": expect.stringContaining("After") },
	});
	expect(
		(await data.getAppCode({ appId: "editable", revisionId: "app-before" }))
			.files,
	).toEqual(files);
	// Going back stages version 1's whole file set: the README and the
	// operation added in version 2 are gone, and accepting saves version 3.
	const restoring = await requestEdit(`export default async env => {
            const versions = await env.apps.versions({appId:"editable"});
            const expectedRevisionId = versions.find(version => version.current).revisionId;
            return env.apps.restoreVersion({appId:"editable", revisionId:"app-before", expectedRevisionId});
        }`);
	expect(JSON.parse(restoring.content).files).toEqual(files);
	expect(JSON.parse(restoring.content).manifest.operations).toBeUndefined();
	expect(restoring.summary).toBe("Restored from version 1.");
	const restore = {
		...decision,
		proposalId: restoring.id,
		expectedSequence: restoring.sequence,
		revisionId: "app-restored",
	};
	expect((await mergeOsCollaborationProposal(db, restore)).ok).toBe(false);
	await approval(restoring, "accepted");
	expect((await mergeOsCollaborationProposal(db, restore)).ok).toBe(true);
	const restored = await data.getAppCode({ appId: "editable" });
	expect(restored.revision).toBe(3);
	expect(restored.files).toEqual(files);
	await fixtureSql(
		"UPDATE os_gadgets SET workspace_id = 'another-workspace' WHERE id = 'editable'",
	).run();
	await expect(
		data.getAppCode({ appId: "editable", revisionId: "app-before" }),
	).rejects.toThrow("not found in this workspace");
});

test("two out-of-date changes that overlap each other and the app are finished from one chat, each published only from its card", async () => {
	// 14 Dec 2026: an ended coding agent's change and a hand edit in Code both
	// edited the same line, and the app moved on after both were made.
	const own = { ...scope, workspaceId: crypto.randomUUID() };
	const appId = crypto.randomUUID();
	const { db, files } = await seedEditableApp(own, appId);
	await privateTo(own, "u1");
	const ws = workspace(own);
	await seedWorkspaceApprovalPreference(ws, "auto");
	const currentCode = () =>
		fixtureSql(
			"SELECT g.current_revision_id AS id, r.revision AS revision FROM os_gadgets g JOIN os_gadget_revisions r ON r.id = g.current_revision_id WHERE g.id = ?",
			appId,
		).first<{ id: string; revision: number }>();
	const first = (await currentCode())!;
	const manifest = {
		entry: "tedix:runtime/v1",
		capabilities: [],
		config: { version: 1 },
	};
	const propose = (sourceKind: "agent_session" | "user", after: string) =>
		proposeOsAppFileEdits(
			db,
			{
				...own,
				gadgetId: appId,
				sourceKind,
				sourceId: sourceKind === "user" ? "u1" : "codex:ended",
				baseRevisionId: first.id,
				baseRevision: 1,
				content: { manifest, files } as never,
				edits: [{ path: "client.js", before: "Before", after }],
				createdByKind: sourceKind === "user" ? "user" : "external_agent",
				createdById: sourceKind === "user" ? "u1" : "ended-agent",
			},
			async () => {},
		);
	const agentChange = await propose("agent_session", "Agent");
	const handEdit = await propose("user", "Hand");
	expect(
		await createOsGadgetRevision(db, {
			id: crypto.randomUUID(),
			organizationId: own.organizationId,
			gadgetId: appId,
			expectedRevision: 1,
			createdByKind: "user",
			createdById: "u1",
			manifest: JSON.stringify(manifest),
			code: {
				files: JSON.stringify({
					...files,
					"client.js": files["client.js"].replace("Before", "Mainline"),
				}),
				codeLength: 1,
			},
		}),
	).toMatchObject({ ok: true });
	const publishes = () =>
		runInDurableObject(
			ws,
			async (_instance, state) =>
				(await state.storage.get<unknown[]>("test:appDraftPublishes")) ?? [],
		);
	// The person's Accept and publish on the card.
	const acceptOnCard = async (proposalId: string) => {
		const open = (await getOsCollaborationProposal(db, {
			organizationId: own.organizationId,
			proposalId,
		}))!;
		const accepted = await decideOsCollaborationProposal(db, {
			organizationId: own.organizationId,
			proposalId,
			expectedSequence: open.sequence,
			decision: "accepted",
			rationale: "Reviewed on the card",
			evidenceRefs: "[]",
			decidedByKind: "user",
			decidedById: "u1",
		});
		expect(accepted).toMatchObject({ status: "accepted" });
		expect(
			await mergeOsCollaborationProposal(db, {
				organizationId: own.organizationId,
				proposalId,
				expectedSequence: open.sequence,
				revisionId: crypto.randomUUID(),
				rationale: "Accept and publish",
				evidenceRefs: "[]",
				mergedByKind: "user",
				mergedById: "u1",
			}),
		).toMatchObject({ ok: true });
	};
	// One sentence per change: the chat lists, takes over, combines and
	// leaves the result on the card. The edit adds this change's word to
	// whatever the current version says.
	const combineNext = (conversationId?: string) =>
		runScriptedTurn(
			ws,
			own,
			conversationId ? "Now the other one" : "Publish the waiting changes",
			[
				{
					code: `export default async env => {
		const waiting = await env.apps.waitingChanges();
		const next = waiting.find(change => change.madeIn === ${conversationId ? '"Code"' : '"a coding agent"'});
		if (!next || !next.outOfDate || next.overlaps.join() !== "client.js") throw new Error("Unexpected list " + JSON.stringify(waiting));
		const taken = await env.apps.takeOver({appId:next.appId,proposalId:next.proposalId,expectedSequence:next.sequence});
		const conflict = taken.conflicts[0];
		if (taken.conflicts.length !== 1 || conflict.path !== "client.js") throw new Error("Unexpected conflicts " + JSON.stringify(taken.conflicts));
		const word = conflict.changed.includes("Agent") ? "Agent" : "Hand";
		const text = taken.files["client.js"].match(/'(.*)'/)[1];
		const combined = await env.apps.editFile({appId:next.appId,path:"client.js",expectedRevisionId:taken.revisionId,proposalId:taken.proposalId,expectedSequence:taken.sequence,before:text,after:text + " and " + word});
		return env.apps.publishDraft({appId:next.appId,proposalId:combined.proposalId,expectedSequence:combined.sequence,rationale:"Combined"});
	}`,
				},
			],
			conversationId ? { conversationId } : undefined,
		);

	const chat = await combineNext();
	expect(await publishes()).toHaveLength(0);
	await acceptOnCard(agentChange.id);
	// Publishing one change marks the other for combining instead of leaving
	// it to fail at publish time.
	const marked = (await getOsCollaborationProposal(db, {
		organizationId: own.organizationId,
		proposalId: handEdit.id,
	}))!;
	expect(marked).toMatchObject({ status: "open", sourceKind: "user" });
	expect(JSON.parse(marked.content).conflictingPaths).toEqual(["client.js"]);

	await combineNext(chat.conversationId);
	expect(await publishes()).toHaveLength(0);
	const handTaken = (await getOsCollaborationProposal(db, {
		organizationId: own.organizationId,
		proposalId: handEdit.id,
	}))!;
	expect(handTaken).toMatchObject({
		status: "open",
		createdByKind: "user",
		createdById: "u1",
	});
	expect(JSON.parse(handTaken.content).takenOver.fromSourceKind).toBe("user");
	await acceptOnCard(handEdit.id);

	const published = (await currentCode())!;
	expect(published.revision).toBe(4);
	const code = await fixtureSql(
		"SELECT b.files AS files FROM os_gadget_code c JOIN os_gadget_code_blobs b ON b.organization_id = c.organization_id AND b.sha256 = c.files_sha256 WHERE c.revision_id = ?",
		published.id,
	).first<{ files: string }>();
	expect(JSON.parse(code!.files)["client.js"]).toBe(
		"export default () => 'Mainline and Agent and Hand';",
	);
	for (const conflictMarker of ["<<<<<<<", "=======", ">>>>>>>"])
		expect(code!.files).not.toContain(conflictMarker);
});

test("app creation validates source before asking and registers schedules disabled", async () => {
	await seedAppStorage();
	const ws = workspace();
	const db = coreSql.db;
	const apps = () =>
		db
			.select()
			.from(osGadgets)
			.where(eq(osGadgets.workspaceId, scope.workspaceId));
	const files = {
		"server.js":
			"export class App { count() { const n = (this.ctx.storage.kv.get('n') ?? 0) + 1; this.ctx.storage.kv.put('n', n); return n; } }",
		"client.js":
			"const root = document.getElementById('app'); root.textContent = String(await tedix.call('app.call', { method: 'count', args: [] }));",
	};
	const ask = async (method: string, input: unknown) => {
		const { conversationId } = await runCode(
			ws,
			scope,
			"Build me an app",
			`export default env => env.apps.${method}(${JSON.stringify(input)})`,
		);
		return conversationEvents(ws, scope, conversationId);
	};
	const decide = async (
		id: string,
		decision: "approve" | "deny" = "approve",
	) => {
		await ws.scriptModel(scope, [{ text: "Done." }]);
		const result = await decideAsSender(ws, scope, id, decision);
		if (result.turnId) await ws.awaitTurn(scope, result.turnId, 20_000);
		return result.applied;
	};
	const broken = await ask("create", {
		name: "Broken",
		files: { ...files, "server.js": "export const App = 1;" },
	});
	expectMatch(broken, { type: "step.finished", status: "error" });
	expect(ofType(broken, "approval.requested")).toHaveLength(0);
	expect(await apps()).toEqual([]);

	// An app that saves says what people can change, so Runs can list it first.
	const undeclared = await ask("create", { name: "Undeclared", files });
	expectMatch(undeclared, { type: "step.finished", status: "error" });
	expect(ofType(undeclared, "approval.requested")).toHaveLength(0);

	const operations = [
		{
			name: "count",
			description: "Count a visit",
			effect: "write",
			input: { type: "object" },
		},
	];
	for (const decision of ["deny", "approve"] as const) {
		const name = decision === "deny" ? "Discarded counter" : "Visit counter";
		const events = await ask("create", { name, files, operations });
		const [card] = ofType(events, "approval.requested");
		expect(card).toBeDefined();
		expect(card!.automatic).toBeUndefined();
		expect(await apps()).toEqual([]);
		expect(await decide(card!.approvalId, decision)).toBe(
			decision === "approve",
		);
	}
	const rows = await apps();
	expect(rows).toHaveLength(1);
	const [row] = rows;
	expect(row).toMatchObject({
		name: "Visit counter",
		createdByKind: "user",
		createdById: "u1",
	});
	const data = appReadPort(db);
	const code = await data.getAppCode({ appId: row!.id });
	expect(code).toMatchObject({
		revision: 1,
		revisionId: row!.currentRevisionId,
		files,
	});
	expect(code.manifest.resourceGrants).toBeUndefined();
	expect(code.manifest.operations).toEqual(operations);

	const schedule = {
		id: "morning",
		kind: "schedule",
		cron: "0 9 * * *",
		method: "count",
	};
	const events = await ask("registerSchedule", {
		appId: row!.id,
		expectedRevisionId: code.revisionId,
		schedule,
	});
	const [card] = ofType(events, "approval.requested");
	expect(await decide(card!.approvalId)).toBe(true);
	const updated = await data.getAppCode({ appId: row!.id });
	expect(updated.manifest.config?.triggers).toEqual([schedule]);
	const [scheduled] = await apps();
	expect(scheduled!.triggerEnabled).toMatchObject({
		morning: { enabled: false },
	});
});

test("a new app may read a sheet of its workspace once the person approves the card that names it", async () => {
	await seedAppStorage();
	// Its own workspace, so no other test's files or apps are in the way.
	const own = await newWorkspaceScope();
	const { ws, run, chatEvents, decide } = workspaceChat(own);
	await ws.outputQuery(own, { op: "initialize" });
	const app = {
		name: "Budget tracker",
		files: {
			"server.js": "export class App {}",
			"client.js":
				"const { settings } = await tedix.call('context'); const sheet = await tedix.call('outputs.read', { slot: settings.reads.budget }); document.getElementById('app').textContent = String(sheet.rows.length);",
		},
	};
	const started = await run(
		"Build an app that shows the Trip budget sheet",
		`export default async env => {
				const sheet = await env.outputs.create({ title: "Trip budget", content: { kind: "sheet", columns: ["Item", "Cost"], rows: [["Flight", 300]] } });
				await env.sheets.read({ outputId: sheet.id });
				return env.apps.create({ ...${JSON.stringify(app)}, reads: { budget: sheet.id } }).catch(() => ({ sheetId: sheet.id }));
			}`,
		{ fromAppId: "notes", tediId: "tedi1" },
	);
	const events = await chatEvents(started.conversationId);
	// The person sees which file is read, not only that one is.
	expect(events).toContainEqual(
		expect.objectContaining({
			type: "step.started",
			tool: "sheets.read",
			label: "Reading Trip budget",
			file: "Trip budget",
		}),
	);
	const requested = events.find(
		(event) =>
			event.type === "approval.requested" &&
			event.title === "Creating a new app",
	);
	if (requested?.type !== "approval.requested")
		throw new Error("Creating the app did not ask for approval");
	expect(requested.input).toMatchObject({
		kind: "app.create",
		name: "Budget tracker",
		mayRead: ["Trip budget"],
	});
	expect(requested.input).toHaveProperty("previewFiles", {
		"client.js": app.files["client.js"],
	});

	await ws.scriptModel(own, [{ text: "Your app is ready." }]);
	const applied = await decide(requested.approvalId);
	expect(applied.applied).toBe(true);
	if (applied.turnId) await ws.awaitTurn(own, applied.turnId, 20000);

	// The sheet now has the connection apps read files through, and the
	// app's only grant is to read that one slot.
	const bound = await fixtureSql(
		"SELECT slot, provider_resource_id, status FROM os_workspace_resources WHERE workspace_id = ? AND provider_id = 'tedix' AND resource_type = 'output' AND name = 'Trip budget'",
		own.workspaceId,
	).first<{ slot: string; provider_resource_id: string; status: string }>();
	expect(bound?.status).toBe("active");
	const outputs = await ws.outputQuery(own, { op: "list" });
	expect(bound?.provider_resource_id).toBe(
		outputs.find((file) => file.title === "Trip budget")?.id,
	);
	const saved = await fixtureSql(
		"SELECT r.manifest, r.created_by_kind, r.created_by_id, g.created_by_kind AS app_author FROM os_gadget_revisions r JOIN os_gadgets g ON g.current_revision_id = r.id WHERE g.workspace_id = ? AND g.name = 'Budget tracker'",
		own.workspaceId,
	).first<{
		manifest: string;
		created_by_kind: string;
		created_by_id: string;
		app_author: string;
	}>();
	expect(saved).toMatchObject({
		created_by_kind: "tedi",
		created_by_id: "tedi1",
		app_author: "tedi",
	});
	expect(JSON.parse(saved!.manifest)).toMatchObject({
		resourceGrants: [{ slot: bound!.slot, operations: ["outputs.read"] }],
		config: { settings: { reads: { budget: bound!.slot } } },
	});
});

test("individual file approvals reuse creates in their continuations without duplicate cards", async () => {
	const own = await newWorkspaceScope();
	const { ws, run, chatEvents, decide } = workspaceChat(own);
	await ws.outputQuery(own, { op: "initialize" });
	const files = [
		{
			title: "Plan",
			content: {
				kind: "document",
				blocks: [{ type: "paragraph", text: "Original plan" }],
			},
		},
		{
			title: "Budget",
			content: { kind: "sheet", columns: ["Cost"], rows: [[12]] },
		},
		{
			title: "Deck",
			content: {
				kind: "presentation",
				slides: [{ title: "Original slide", bullets: [] }],
			},
		},
	];
	const create = (inputs: unknown[] = files) =>
		`export default async env => { const results = []; for (const file of ${JSON.stringify(inputs)}) results.push(await env.outputs.create(file)); return results; }`;
	const started = await run("Create a doc, sheet and deck", create());
	const cards = ofType(
		await chatEvents(started.conversationId),
		"approval.requested",
	);
	expect(cards).toHaveLength(3);
	// The model repeats every create, including files still waiting and files
	// already approved. Changed content must not replace them.
	const repeated = files.map((file) =>
		file.content.kind === "sheet"
			? { ...file, content: { ...file.content, rows: [[99]] } }
			: file,
	);
	for (const [index, card] of cards.entries()) {
		await ws.scriptModel(own, [
			{
				waitForApprovalId: card.approvalId,
				reply: "After approval I'll check that the files can be reopened.",
			},
			{ code: create(repeated) },
			{ text: "Checked." },
		]);
		const waited = await sendUserTurn(
			ws,
			own,
			"After this approval, check that the files can be reopened.",
			{ conversationId: started.conversationId },
		);
		await expectParked(ws, waited.turnId);
		expect(await decide(card.approvalId)).toMatchObject({ applied: true });
		await expectFinished(ws, own, waited.turnId, "Checked.");
		expect(await ws.outputQuery(own, { op: "list" })).toHaveLength(index + 1);
	}
	expect(
		ofType(await chatEvents(started.conversationId), "approval.requested"),
	).toHaveLength(3);
	const saved = await ws.outputQuery(own, { op: "list" });
	expect(saved.map((file) => file.title).sort()).toEqual([
		"Budget",
		"Deck",
		"Plan",
	]);
	const budget = await readOutput(
		ws,
		own,
		saved.find((file) => file.title === "Budget")!.id,
	);
	const revision = await ws.outputQuery(own, {
		op: "revision",
		revisionId: budget!.currentRevisionId!,
	});
	expect(
		JSON.parse(await readOutputBody(testEnv.R2_BUCKET, revision!)),
	).toMatchObject({ rows: [[12]] });
	// A later explicit request may intentionally create another copy.
	await run("Create another Plan doc", create([files[0]!]), {
		conversationId: started.conversationId,
	});
	expect(
		ofType(await chatEvents(started.conversationId), "approval.requested"),
	).toHaveLength(4);
});

test.each([
	["auto", undefined],
	["ask_for_changes", undefined],
	["ask_for_changes", "tedi1"],
	["read_only", undefined],
] as const)(
	"one workspace turn can rename two files and archive one in %s with %s",
	async (mode, tediId) => {
		const { own, ws, run } = await newWorkspace("private");
		for (const suffix of ["A", "B"]) {
			const body = await storeOutputFixture(own, {
				kind: "document",
				blocks: [{ type: "paragraph", text: suffix }],
			});
			await createOutputFixture(ws, own, {
				id: crypto.randomUUID(),
				revisionId: `initial-${suffix}`,
				title: `Letter of interest - ${suffix}`,
				kind: "document",
				body,
				status: "active",
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			});
		}
		const state = async () =>
			(await ws.outputQuery(own, { op: "list" }))
				.map(({ title, status }) => [title, status])
				.sort();
		const original = [
			["Letter of interest - A", "active"],
			["Letter of interest - B", "active"],
		];
		const applied = [
			["LOI - A", "archived"],
			["LOI - B", "active"],
		];
		expect(await state()).toEqual(original);

		await seedWorkspaceApprovalPreference(ws, mode);
		const turn = await run(
			"Rename both letters to LOI and archive A",
			`export default async env => {
			const files = await env.outputs.list({ status: "active" });
			const results = [];
			for (const file of files) results.push(await env.outputs.rename({
				outputId: file.id,
				title: file.title.replace("Letter of interest", "LOI"),
			}).catch(error => error.message));
			results.push(await env.outputs.archive({ outputId: files.find(file => file.title.endsWith("A")).id }).catch(error => error.message));
			return results;
		}`,
			{ tediId },
		);
		const events = async () => conversationEvents(ws, own, turn.conversationId);
		const requests = ofType(await events(), "approval.requested");
		if (mode === "read_only") {
			expect(requests).toHaveLength(0);
			expect(JSON.stringify(await events())).toContain("Read only is on");
			expect(await state()).toEqual(original);
			return;
		}
		expect(requests).toHaveLength(3);
		const approvalIds = requests.map((event) => event.approvalId);
		if (mode === "auto") {
			expect(requests.every((event) => event.automatic)).toBe(true);
		} else {
			expect(
				requests.every((event) => event.staged?.kind === "file_action"),
			).toBe(true);
			expect(await state()).toEqual(original);
			const results = await ws.decideApprovals(own, {
				approvalIds,
				decision: "approve",
				by: "u1",
			});
			expect(results).toEqual(approvalIds.map(() => ({ applied: true })));
		}
		expect(await state()).toEqual(applied);
		expect(ofType(await events(), "approval.executed")).toEqual(
			approvalIds.map((approvalId) =>
				expect.objectContaining({
					approvalId,
					status: "applied",
					undoFileAction: true,
				}),
			),
		);
		expect(await ws.readFileActionUndo(own, approvalIds.at(-1)!)).toMatchObject(
			{ action: { method: "restore" } },
		);
		// An undone action keeps no inverse to run again over a later change.
		expect(
			await ws.recordUndoneChanges(own, {
				changeIds: [approvalIds.at(-1)!],
			}),
		).toEqual({ recorded: true });
		expect(
			await ws.readFileActionUndo(own, approvalIds.at(-1)!),
		).toBeUndefined();
		expect(ofType(await events(), "changes.undone")).toEqual([
			expect.objectContaining({ changeIds: [approvalIds.at(-1)!] }),
		]);
		expect(
			(await ws.readChangeRecords(own, { resource: "output" })).filter(
				(record) => record.undo?.kind === "compensating_call",
			),
		).toHaveLength(3);
	},
);

test("a folder rename consumes its file approval once", async () => {
	const { own, ws, run } = await newWorkspace("private");
	await seedOutputs(ws, own);
	await ws.outputQuery(own, {
		op: "setFolders",
		outputIds: ["out-doc"],
		folderPath: "Reports",
	});
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const turn = await run(
		"Rename Reports to Letters",
		'export default async env => env.outputs.renameFolder({from:"Reports",to:"Letters"})',
	);
	const events = async () =>
		ofType(
			await conversationEvents(ws, own, turn.conversationId),
			"approval.requested",
		);
	const [card] = await events();
	expect(await ws.outputQuery(own, { op: "folders" })).toEqual(["Reports"]);
	expect(
		await ws.decideApprovals(own, {
			approvalIds: [card!.approvalId],
			decision: "approve",
			by: "u1",
		}),
	).toEqual([{ applied: true }]);
	expect(await ws.outputQuery(own, { op: "folders" })).toEqual(["Letters"]);
	expect(await events()).toHaveLength(1);
});

test.each([
	{ agent: "workspace agent", tediId: undefined },
	{ agent: "named tedi", tediId: "tedi1" },
])(
	"returns a folder ZIP link from a read-only $agent turn",
	async ({ tediId }) => {
		const { own, ws, run } = await newWorkspace("private");
		await seedWorkspaceApprovalPreference(ws, "read_only");
		const turn = await run(
			"Download the Reports folder",
			'export default async env => (await env.outputs.downloadZip({folderPath:"Reports"})).download',
			{ tediId },
		);
		expect(await toolResults(ws, own, turn.conversationId)).toContain(
			`/api/os-output-zip?workspaceId=${own.workspaceId}&folderPath=Reports`,
		);
		expect(
			ofType(
				await conversationEvents(ws, own, turn.conversationId),
				"approval.requested",
			),
		).toHaveLength(0);
	},
);

test("staged Doc edits stand in the Doc as suggestions and apply together", async () => {
	await fixtureSql(
		"INSERT INTO organizations (id, name, slug) VALUES (?, 'Blue Harbor', 'blueharbor') ON CONFLICT (id) DO UPDATE SET name = excluded.name, slug = excluded.slug",
		scope.organizationId,
	).run();
	const { ws, played, chatEvents, decide } = workspaceChat(scope);
	await seedOutputs(ws);
	const current = async () =>
		(await readOutput(ws, scope, "out-doc"))?.currentRevisionId;
	const read = 'const doc = await env.documents.read({ outputId: "out-doc" });';
	const edit = (operation: unknown) => `export default async env => {
		${read}
		await env.documents.edit({ outputId: doc.id, expectedRevision: doc.revision, ops: [${JSON.stringify(operation)}] });
		return (await env.documents.read({ outputId: doc.id })).content.blocks;
	}`;
	const results = (id: string) => toolResults(ws, scope, id);
	const readAsOther = async () => {
		await ws.scriptModel(scope, [
			{
				code: `export default async env => { ${read} return doc.content.blocks; }`,
			},
		]);
		const other = await ws.sendTurn(scope, {
			actorId: "u2",
			actorKind: "user",
			text: "Read the document",
		});
		await ws.awaitTurn(scope, other.turnId, 20_000);
		return results(other.conversationId);
	};
	const first = await played("Edit the document", [
		{
			code: edit({
				op: "replace",
				index: 0,
				block: { type: "heading", level: 1, text: "Agent Doc edit" },
			}),
		},
	]);
	const id = first.conversationId;
	const events = () => chatEvents(id);
	const approvals = async () => ofType(await events(), "approval.requested");
	const [card] = await approvals();
	expect(card).toMatchObject({
		staged: {
			kind: "output",
			diff: { added: ["Agent Doc edit"], removed: ["Priorities"] },
		},
	});
	expect(card?.automatic).toBeUndefined();
	expect(await results(id)).toContain("Agent Doc edit");
	const other = await readAsOther();
	expect(other).toContain("Priorities");
	expect(other).not.toContain("Agent Doc edit");

	await played(
		"Add a line",
		[
			{
				code: edit({
					op: "insert",
					index: 2,
					block: { type: "paragraph", text: "Second staged line" },
				}),
			},
		],
		{ conversationId: id },
	);
	expect(await approvals()).toHaveLength(1);
	const before = await events();
	expectMatch(before, {
		type: "approval.restaged",
		approvalId: card!.approvalId,
		stepId: expect.any(String),
	});
	const suggested = await current();
	expect(await readAsOther()).not.toContain("Second staged line");
	expect(await decide(card!.approvalId)).toEqual({ applied: true });
	const after = await ws.readEvents(scope, {
		conversationId: id,
		after: before.at(-1)!.seq,
	});
	expectMatch(after, {
		type: "approval.executed",
		status: "applied",
		approvalId: card!.approvalId,
	});
	expect(after.some((event) => event.type === "turn.started")).toBe(false);
	const saved = await current();
	expect(saved).not.toBe(suggested);
	const room = testEnv.COLLAB_ROOM.getByName(
		workspaceRoomName({
			tenantSlug: "blueharbor",
			workspaceId: scope.workspaceId,
		}),
	) as unknown as { notices(): Promise<unknown[]> };
	// An open editor hears of the suggestions, and then of the text.
	expect(await room.notices()).toMatchObject([
		{ body: { outputId: "out-doc", revision: 2 } },
		{ body: { revisionId: suggested, revision: 3 } },
		{
			path: WORKSPACE_ROOM_OUTPUT_REVISION_PATH,
			body: { outputId: "out-doc", revisionId: saved, revision: 4 },
		},
	]);
	const applied = await readAsOther();
	expect(applied).toContain("Agent Doc edit");
	expect(applied).toContain("Second staged line");
});

test("two people approving the same requests at once apply each change once", async () => {
	const ws = workspace();
	const CREATE_THEN_TRIM = `export default async (env) => {
		const docs = [];
		for (const title of ["Budget", "Forecast", "Plan"])
			docs.push(await env.outputs.create({ title, content: { kind: "document", blocks: [{ type: "paragraph", text: "Keep" }, { type: "paragraph", text: "Remove" }] } }));
		return Promise.allSettled(docs.map((doc) => env.documents.edit({ outputId: doc.id, expectedRevision: doc.revision, ops: [{ op: "delete", index: 1 }] })));
	}`;
	const { turnId, conversationId } = await runCode(
		ws,
		scope,
		"Create three documents and trim each",
		CREATE_THEN_TRIM,
		{ fromAppId: "notes" },
	);
	const events = await conversationEvents(ws, scope, conversationId);
	const ids = events.flatMap((event) =>
		event.type === "approval.requested" && !event.automatic
			? [event.approvalId]
			: [],
	);
	expect(ids).toHaveLength(3);
	const last = events.at(-1)!.seq;

	await ws.scriptModel(scope, [{ text: "All three are trimmed." }]);
	// The second person's batch overlaps the first and arrives while the
	// first is still applying its changes.
	const [first, second] = await Promise.all([
		ws.decideApprovals(scope, {
			approvalIds: ids,
			decision: "approve",
			by: "u1",
		}),
		ws.decideApprovals(scope, {
			approvalIds: [ids[1]!, ids[2]!, ids[0]!],
			decision: "approve",
			by: "u2",
		}),
	]);
	const turnIds = new Set(
		[...first, ...second].flatMap((result) =>
			result.turnId ? [result.turnId] : [],
		),
	);
	for (const id of turnIds) await ws.awaitTurn(scope, id, 20_000);
	const after = await ws.readEvents(scope, { conversationId, after: last });
	const executed = after.flatMap((event) =>
		event.type === "approval.executed" ? [event] : [],
	);
	expect(executed.map((event) => event.approvalId).sort()).toEqual(
		[...ids].sort(),
	);
	for (const { status, output } of executed)
		expect({ status, output }).toMatchObject({
			status: "applied",
			output: { revision: 2 },
		});
	expect(ofType(after, "approval.decided")).toHaveLength(3);
	// Every change is reported applied to both people; each was decided
	// by exactly one of them.
	expect([...first, ...second].map((result) => result.applied)).toEqual(
		Array.from({ length: 6 }, () => true),
	);
	for (const [index, result] of first.entries()) {
		const other = second[(index + 2) % 3]!;
		expect([result.alreadyDecided, other.alreadyDecided].sort()).toEqual([
			true,
			undefined,
		]);
	}
	// A denial sent after the approval landed is refused and changes nothing.
	expect(
		await ws.decideApproval(scope, {
			approvalId: ids[0]!,
			decision: "deny",
			by: "u2",
		}),
	).toMatchObject({ applied: true, alreadyDecided: true });
	expect(
		ofType(
			await ws.readEvents(scope, { conversationId, after: last }),
			"approval.decided",
		),
	).toHaveLength(3);
});

test("a chat sees approval requests across conversations without receiving their messages", async () => {
	const ws = workspace();
	const ask = async (title: string) => {
		const { conversationId } = await runCode(
			ws,
			scope,
			`Create and trim ${title}`,
			`export default async ({ outputs, documents }) => {
			const content = { kind: "document", blocks: [{ type: "paragraph", text: "Remove" }] };
			const doc = await outputs.create({ title: "${title}", content });
			return documents.edit({ outputId: doc.id, expectedRevision: doc.revision, ops: [{ op: "delete", index: 0 }] });
		}`,
			{ fromAppId: "notes" },
		);
		const requests = ofType(
			await conversationEvents(ws, scope, conversationId),
			"approval.requested",
		);
		const held = requests.find((card) => !card.automatic);
		if (!held) throw new Error("The removal did not wait");
		return { conversationId, approvalId: held.approvalId, seq: held.seq };
	};
	const here = await ask("Roadmap");
	const socket = await openWorkspaceSocket(ws, scope);
	const { frames, got, send } = collectFrames(socket, 20_000);
	const subscribe = () =>
		send({
			type: "subscribe",
			conversationId: here.conversationId,
			cursor: null,
		});
	const waiting = () =>
		frames.findLast((frame) => frame.type === "hello")?.waiting as Array<{
			conversationId: string;
			approvalId: string;
		}>;
	onTestFinished(() => socket.close(1000, "test complete"));
	subscribe();
	await got({ type: "caught_up" });
	expectMatch(waiting(), {
		conversationId: here.conversationId,
		approvalId: here.approvalId,
	});
	const other = await ask("Launch notes");
	await got({
		type: "approval.requested",
		approvalId: other.approvalId,
		conversationId: other.conversationId,
		requester: { id: "u1", kind: "person" },
	});
	expect(
		frames.filter(
			(frame) =>
				frame.conversationId === other.conversationId &&
				!String(frame.type).startsWith("approval."),
		),
	).toEqual([]);
	await ws.scriptModel(scope, [
		{ text: "Launch notes trimmed." },
		{ text: "Roadmap trimmed." },
	]);
	send({
		type: "decide_approvals",
		runId: "batch",
		decision: "approve",
		approvalIds: [other.approvalId, here.approvalId],
	});
	await got({
		type: "approvals.decided",
		runId: "batch",
		done: 2,
		alreadyDecided: 0,
	});
	for (const { approvalId, conversationId, seq } of [other, here]) {
		const events = await ws.readEvents(scope, { conversationId, after: seq });
		expectMatch(events, {
			type: "approval.executed",
			approvalId,
			status: "applied",
		});
		const continued = ofType(events, "turn.started");
		expect(continued).toHaveLength(1);
		await ws.awaitTurn(scope, continued[0]!.turnId!, 20_000);
	}
	frames.length = 0;
	subscribe();
	await got({ type: "caught_up" });
	expect(
		waiting().filter((row) =>
			[here.approvalId, other.approvalId].includes(row.approvalId),
		),
	).toEqual([]);
});

test("approving several stops at the first change that fails and leaves the rest waiting", async () => {
	const ws = workspace();
	// Two removals from one document both expect its first revision, so the
	// second cannot apply after the first; a third document waits behind.
	const PROPOSE = `export default async (env) => {
		const blocks = ["Keep", "Remove", "Also remove"].map((text) => ({ type: "paragraph", text }));
		const a = await env.outputs.create({ title: "Stops A", content: { kind: "document", blocks } });
		const b = await env.outputs.create({ title: "Stops B", content: { kind: "document", blocks } });
		return Promise.allSettled([
			env.documents.edit({ outputId: a.id, expectedRevision: a.revision, ops: [{ op: "delete", index: 2 }] }),
			env.documents.edit({ outputId: a.id, expectedRevision: a.revision, ops: [{ op: "delete", index: 1 }] }),
			env.documents.edit({ outputId: b.id, expectedRevision: b.revision, ops: [{ op: "delete", index: 1 }] }),
		]);
	}`;
	const { turnId, conversationId } = await runCode(
		ws,
		scope,
		"Create two documents and trim them",
		PROPOSE,
		{ fromAppId: "notes" },
	);
	const events = await conversationEvents(ws, scope, conversationId);
	const ids = events.flatMap((event) =>
		event.type === "approval.requested" && !event.automatic
			? [event.approvalId]
			: [],
	);
	expect(ids).toHaveLength(3);
	const last = events.at(-1)!.seq;

	await ws.scriptModel(scope, [{ text: "One was trimmed." }]);
	const results = await ws.decideApprovals(scope, {
		approvalIds: ids,
		decision: "approve",
		by: "u1",
	});
	expect(results).toMatchObject([
		{ applied: true },
		{ applied: false, stopped: { reason: "failed" } },
		{ applied: false, left: true },
	]);
	expect(results[1]?.stopped?.error).toBeTruthy();
	expect(results[0]?.turnId).toBeTruthy();
	await ws.awaitTurn(scope, results[0]!.turnId!, 20_000);
	const after = await ws.readEvents(scope, { conversationId, after: last });
	expect(
		after.flatMap((event) =>
			event.type === "approval.executed"
				? [[event.approvalId, event.status]]
				: [],
		),
	).toEqual([
		[ids[0], "applied"],
		[ids[1], "failed"],
	]);
	// The third was never decided: it can still be approved on its own.
	expect(ofType(after, "approval.decided")).toHaveLength(2);
	await ws.scriptModel(scope, [{ text: "The other is trimmed too." }]);
	const third = await decideAsSender(ws, scope, ids[2]!);
	expect(third).toMatchObject({ applied: true });
	expect(third.alreadyDecided).toBeUndefined();
	await ws.awaitTurn(scope, third.turnId!, 20_000);
});

test("sandbox views use their own gateway and stop at three per turn", async () => {
	await coreSql.db.insert(apps).values(
		[
			{
				id: "view-gateway-platform",
				organizationId: "platform-org",
				slug: "tedix-unified",
			},
			{
				id: "view-gateway-own",
				organizationId: scope.organizationId,
				slug: "acme-unified",
			},
		].map((app) => ({
			...app,
			name: app.slug,
			metadata: {
				mcpConfig: { authMode: "authenticated", codeMode: true },
			},
		})),
	);
	onTestFinished(async () => {
		await fixtureSql(
			"DELETE FROM apps WHERE id IN ('view-gateway-platform', 'view-gateway-own')",
		).run();
	});
	const ws = workspace();
	const { turnId, conversationId } = await runCode(
		ws,
		scope,
		"Show open work",
		`export default async ({ views }) => {
		for (let n = 0; n < 4; n++)
			await views.show({ title: "Open work", data: [{ title: "A" }] });
	}`,
	);
	const views = ofType(
		await conversationEvents(ws, scope, conversationId),
		"view.shown",
	);
	expect(views).toHaveLength(3);
	expect(views[0]).toMatchObject({ turnId, appSlug: "acme-unified" });
});

test("asking for a missing account puts one Connect event in the conversation and changes nothing", async () => {
	const sources = await newWorkspaceScope();
	const now = "2026-11-18T10:00:00.000Z";
	await coreSql.batch([
		fixtureSql(
			"INSERT INTO connection_providers (id, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES ('drive', 'Example Drive', '', '', 'storage', 'oauth', 'user', '[]', '[]') ON CONFLICT (id) DO UPDATE SET name = excluded.name, description = excluded.description, icon = excluded.icon, category = excluded.category, type = excluded.type, recommended_scope = excluded.recommended_scope, supported_scopes = excluded.supported_scopes, required_scopes = excluded.required_scopes",
		),
		// Only the colleague has an account.
		fixtureSql(
			`INSERT INTO connection_instances (id, owner_user_id, organization_id, provider_id, label, token_ids, token_sub, created_at, updated_at) VALUES ('colleague-drive', 'u2', NULL, 'drive', 'Drive', '["grant"]', 'subject', ?, ?) ON CONFLICT (id) DO UPDATE SET owner_user_id = excluded.owner_user_id, organization_id = excluded.organization_id, provider_id = excluded.provider_id, label = excluded.label, token_ids = excluded.token_ids, token_sub = excluded.token_sub, created_at = excluded.created_at, updated_at = excluded.updated_at`,
			now,
			now,
		),
		fixtureSql(
			"INSERT INTO os_workspace_resources (id, organization_id, workspace_id, provider_id, connection_scope, personal_owner_user_id, connection_instance_id, required_scopes, resource_type, provider_resource_id, name, metadata, status, created_by_kind, created_by_id, created_at, updated_at) VALUES (?, ?, ?, 'drive', 'user', 'u2', 'colleague-drive', '[]', 'folder', 'personal', 'Team personal', '{}', 'active', 'user', 'u2', ?, ?)",
			`${sources.workspaceId}-personal`,
			sources.organizationId,
			sources.workspaceId,
			now,
			now,
		),
	]);
	const ws = workspace(sources);
	const id = (name: string) => `${sources.workspaceId}-${name}`;
	// The store already holds the workspace's earlier sources.
	await adoptStoreDirectory(ws, sources);
	const code = `export default async ({ resources }) => {
            const resourceId = ${JSON.stringify(id("personal"))};
            await resources.requestConnection({ resourceId, reason: "  To read the planning folder.  " });
            return resources.requestConnection({ resourceId });
        }`;
	const { turnId, conversationId } = await runCode(
		ws,
		sources,
		"Read the planning folder",
		code,
	);
	const events = await ws.readEvents(sources, { conversationId });
	const asked = ofType(events, "connection.requested");
	// The repeat reuses the request id, so the chat shows one card.
	expect(new Set(asked.map((event) => event.requestId)).size).toBe(1);
	expect(asked[0]).toMatchObject({
		turnId,
		resourceId: id("personal"),
		providerId: "drive",
		connectionScope: "personal",
	});
	expect(JSON.stringify(asked)).not.toContain("u2");
	// A read: nothing waited for a person and no approval was recorded.
	expect(events.filter((event) => event.type.startsWith("approval."))).toEqual(
		[],
	);
});

test("linked account reads use the person who started the turn and replay a held read through the tray", async () => {
	const own = await newWorkspaceScope();
	const now = "2026-11-19T10:00:00.000Z";
	const db = coreSql.db;
	const resource = {
		...own,
		id: crypto.randomUUID(),
		name: "Planning folder",
		providerAccess: { canRead: true, canWrite: true },
		providerId: "fixture-storage",
		connectionScope: "user" as const,
		personalOwnerUserId: "u1",
		resourceType: "folder",
		providerResourceId: "provider-folder-42",
		createdByKind: "user" as const,
		createdById: "u1",
		createdAt: now,
		updatedAt: now,
	};
	const accountId = crypto.randomUUID();
	await coreSql.batch([
		fixtureSql(
			"INSERT INTO connection_providers (id, name, description, icon, category, type, recommended_scope, supported_scopes, required_scopes) VALUES (?, 'Fixture Storage', '', '', 'storage', 'oauth', 'user', '[]', '[]')",
			resource.providerId,
		),
		fixtureSql(
			"INSERT INTO connection_instances (id, owner_user_id, provider_id, label, token_ids, token_sub, created_at, updated_at) VALUES (?, 'u1', ?, 'Storage', '[\"grant\"]', 'subject', ?, ?)",
			accountId,
			resource.providerId,
			now,
			now,
		),
		// A paused turn checks its access again when it goes on.
		fixtureSql("UPDATE tedis SET status = 'active' WHERE id = 'tedi1'"),
	]);
	await db
		.insert(osWorkspaceResources)
		.values({ ...resource, connectionInstanceId: accountId });
	const { ws, toolScript, send, finished, decide } = workspaceChat(own);
	const approvalId = crypto.randomUUID();
	const denyId = crypto.randomUUID();
	await adoptStoreDirectory(ws, own);
	await ws.scriptAccountReads(own, [
		{ status: "approval_required", approvalId },
		{ status: "approval_required", approvalId },
		{ status: "approval_required", approvalId: denyId },
		{ status: "ok", result: { count: 43 } },
	]);
	await toolScript(
		`export default async ({accounts}) => {
			const list = await accounts.list();
			const read = (id, args) => accounts.read(id, "read_folder", args, "sandbox-cannot-supply-an-approval");
			const args = { folderKey: "provider-folder-42" };
			return {
				list,

				answers: await Promise.all([args, args, { ...args, limit: 2 }].map(
					(input) => read(list[0].resourceId, input).catch(e => e.message)
				)),
			};
		}`,
		"The rest of the turn still runs.",
	);
	const { turnId, conversationId } = await send("Read my planning folder.", {
		tediId: "tedi1",
	});
	await expectSettled(ws, own, turnId);
	const events = await ws.readEvents(own, { conversationId });
	expect(
		ofType(events, "approval.requested").map((event) => event.approvalId),
	).toEqual([approvalId, denyId]);
	const prompt = (await ws.readSystemPrompts(own))[0]!;
	expect(prompt).not.toContain("folderKey");
	expect(prompt).not.toContain("provider-folder-42");
	const initial = {
		...own,
		conversationId,
		actor: { kind: "user", id: "u1" },
		resourceId: resource.id,
		toolName: "read_folder",
		args: { folderKey: "provider-folder-42" },
	};
	expect((await ws.readAccountCalls(own))[0]).toEqual(initial);
	expect(await decide(approvalId)).toEqual({
		applied: false,
		stopped: { reason: "failed", error: "Only the approver can decide." },
	});
	const by = "approver";
	const apply = (approvalId: string, decision: "approve" | "deny") =>
		ws.decideApproval(own, { approvalId, decision, by });
	const receipt = (
		approvalRequestId: string,
		decision: "approve" | "deny",
	) => ({ ...own, conversationId, approvalRequestId, decision, by });
	const allowed = await apply(approvalId, "approve");
	expect(allowed.applied).toBe(true);
	expect(allowed.turnId).toBe(turnId);
	await expectParked(ws, turnId);
	expect(await apply(approvalId, "approve")).toMatchObject({
		alreadyDecided: true,
	});
	const denied = await apply(denyId, "deny");
	expect(denied.applied).toBe(false);
	await finished(turnId, "The rest of the turn still runs.");
	expect((await ws.readAccountCalls(own)).slice(-3)).toEqual([
		receipt(approvalId, "approve"),
		{ ...initial, approvalRequestId: approvalId },
		receipt(denyId, "deny"),
	]);
});

test("a connected account write waits with its full arguments and replays once after the person's decision", async () => {
	const own = await newWorkspaceScope();
	const ws = workspace(own);
	await adoptStoreDirectory(ws, own);
	const approvalId = crypto.randomUUID();
	const deniedId = crypto.randomUUID();
	const args = { folderKey: "folder-1", content: "review this ".repeat(220) };
	await ws.scriptAccountReads(own, [
		{ status: "approval_required", approvalId },
		{ status: "approval_required", approvalId: deniedId },
		{ status: "ok", result: { saved: true } },
	]);
	const started = await runCode(
		ws,
		own,
		"Update the folder.",
		`export default async ({accounts}) => {
			await Promise.allSettled([
				accounts.write("source-1", "write_folder", ${JSON.stringify(args)}),
				accounts.write("source-1", "write_folder", {folderKey:"folder-1",content:"deny"}),
			]);
		}`,
	);
	const requests = ofType(
		await conversationEvents(ws, own, started.conversationId),
		"approval.requested",
	);
	expect(requests).toHaveLength(2);
	expect(requests[0]).toMatchObject({
		approvalId,
		input: { resourceId: "source-1", toolName: "write_folder", args },
	});
	expect(await ws.readAccountCalls(own)).toHaveLength(2);
	const accepted = await ws.decideApproval(own, {
		approvalId,
		by: "approver",
		decision: "approve",
	});
	expect(accepted.applied).toBe(true);
	await expectParked(ws, started.turnId);
	expect((await ws.readAccountCalls(own)).at(-1)).toMatchObject({
		operation: "write",
		args,
		approvalRequestId: approvalId,
		actor: { kind: "user", id: "u1" },
	});
	expect(
		await ws.decideApproval(own, {
			approvalId,
			by: "approver",
			decision: "approve",
		}),
	).toMatchObject({ alreadyDecided: true });
	const rejected = await ws.decideApproval(own, {
		approvalId: deniedId,
		by: "approver",
		decision: "deny",
	});
	await expectFinished(ws, own, rejected.turnId!);
	const calls = await ws.readAccountCalls(own);
	expect(
		calls.filter((c) => "operation" in c && c.operation === "write"),
	).toHaveLength(3);
	expect(calls.at(-1)).toMatchObject({
		approvalRequestId: deniedId,
		decision: "deny",
	});
});

test.each(["tedi", "service"] as const)(
	"a %s-started turn cannot use connected accounts",
	async (actorKind) => {
		const own = await newWorkspaceScope();
		const ws = workspace(own);
		await scriptTool(
			ws,
			own,
			`export default async ({accounts}) => await Promise.all([
			accounts.list(), accounts.describe("any"), accounts.read("any", "read", {})
		].map(call => call.catch(e => e.message)))`,
			"Connected accounts are unavailable in this turn.",
		);
		const { turnId, conversationId } = await ws.sendTurn(own, {
			actorKind,
			actorId: actorKind === "tedi" ? "tedi1" : "schedule",
			text: "Read a linked account.",
		});
		await expectFinished(ws, own, turnId);
		const events = await ws.readEvents(own, { conversationId });
		const message =
			"Connected accounts are not available to tedi-started or scheduled turns yet.";
		expect(
			events.filter(
				(event) => event.type === "step.finished" && event.detail === message,
			),
		).toHaveLength(3);
		expect((await ws.readSystemPrompts(own))[0]).toContain(message);
		expect(await ws.readAccountCalls(own)).toEqual([]);
	},
);

test("a machine file read reaches the original turn as its addressed tedi after a transient refusal", async () => {
	const { own, ws } = await newWorkspace("private");
	const callId = crypto.randomUUID();
	await ws.scriptMachine(own, [
		{ status: "queued", callId, callStatus: "pending" },
		{
			status: "refused",
			message: "The machine request could not be completed. Try again.",
		},
		{
			status: "call",
			call: {
				callId,
				machine: "Studio",
				tool: "read_file",
				status: "done",
				result: "# Example",
				createdAt: "2026-11-20T10:00:00.000Z",
			},
		},
	]);
	await scriptTool(
		ws,
		own,
		`export default async ({machine}) => machine.call({ machine: "Studio", tool: "read_file", input: { path: "README.md" } })`,
		"Read it.",
	);
	const { turnId, conversationId } = await sendUserTurn(
		ws,
		own,
		"Read the README on Studio.",
		{ tediId: "tedi1" },
	);
	await expectFinished(ws, own, turnId, "Read it.");
	const events = await ws.readEvents(own, { conversationId });
	expectMatch(
		events.filter(
			(event) => event.type === "step.finished" && event.turnId === turnId,
		),
		{ result: expect.stringContaining("# Example") },
	);
	expect(ofType(events, "turn.started")).toHaveLength(1);
	expect(await ws.readMachineCalls(own)).toEqual([
		{
			...own,
			userId: "u1",
			tediId: "tedi1",
			op: "call",
			call: {
				machine: "Studio",
				tool: "read_file",
				input: { path: "README.md" },
			},
		},
		{ ...own, userId: "u1", tediId: "tedi1", op: "read", callId },
		{ ...own, userId: "u1", tediId: "tedi1", op: "read", callId },
	]);
});

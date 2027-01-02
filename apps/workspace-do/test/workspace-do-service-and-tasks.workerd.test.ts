import { privateMemoryKey } from "../src/workspace-private-memory";
import { listKvKeys } from "../src/workspace-do-storage";
import worker, { InternalEntrypoint } from "../src/index";
import {
	createExecutionContext,
	evictDurableObject,
	runInDurableObject,
} from "cloudflare:test";
import { exports as workerExports } from "cloudflare:workers";
import { beforeEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
	localClock,
	nextCalendarRun,
} from "@tedix/api-contract/utils/chat-schedule-time";
import type { NewChatSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	osShareSkillReadGrants,
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
} from "@tedix/db/schema-pg/tables/workspaces";
import {
	getWorkspaceOutputIndexCurrent,
	listWorkspaceActivity,
} from "@tedix/db/queries/workspace-feed/read";
import { withWorkspaceCoreStore } from "../src/core-store";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import type { WorkspaceDO } from "../src/do";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import { workspacePiFacet } from "../src/workspace-pi-alarm";
import {
	scope,
	testEnv,
	type Stub,
	workspace,
	seedWorkspaceApprovalPreference,
	sendUserTurn,
	conversationEvents,
	scriptTool,
	expectMatch,
	expectRpcFailure,
	expectFinished,
	fixtureSql,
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
	seedEditableApp,
	seedCore,
	coreSql,
} from "./storage-fence-setup";
import {
	codeReturn,
	newWorkspace,
	sharedPrivateWorkspace,
	toolResults,
	finishAlarm,
} from "./workspace-do-suite";

beforeEach(seedCore);

test("public health reports the Ship SHA under both release receipt keys", async () => {
	const sha = "cdaea38726b807324fdda38baab7d3557ec472fb";
	const bindings = { ...testEnv, GIT_SHA: sha };
	const internal = new InternalEntrypoint(createExecutionContext(), bindings);
	const request = new Request("https://workspace.example.test/health");
	for (const response of [
		await worker.fetch(request, bindings),
		await internal.fetch(request),
	]) {
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ deployedSha: sha, sha });
	}
});

test("the shipped workspace answers its first calls while its code loads", async () => {
	const own = await newWorkspaceScope();
	const ws = tenantStoreStub(
		(testEnv as unknown as { SHIPPED_WORKSPACE: typeof testEnv.WORKSPACE })
			.SHIPPED_WORKSPACE,
		testEnv,
		own,
	) as unknown as Stub;
	const [saved, conversations, socket] = await Promise.all([
		ws.savedTurnCounts(),
		ws.listConversations(own),
		openWorkspaceSocket(ws, own),
	]);
	expect(saved.counts.chats).toBe(0);
	expect(conversations).toEqual([]);
	const { send, got } = collectFrames(socket);
	await evictDurableObject(ws);
	send({
		type: "send_turn",
		clientTurnId: "bad",
		conversationId: null,
		text: "",
	});
	await got({ type: "error" });
	socket.close(1000, "test complete");
	// Another organization's call is still refused by the loaded object.
	await expectRpcFailure(
		() => ws.listConversations({ ...own, organizationId: "org_other" }),
		"scope",
	);
});

test("the named internal binding exposes inherited organization RPC methods", async () => {
	const { InternalEntrypoint: internal } = workerExports as unknown as {
		InternalEntrypoint: Pick<InternalEntrypoint, "organizationLogGet">;
	};
	await expect(
		internal.organizationLogGet(crypto.randomUUID(), "missing-record"),
	).resolves.toEqual({ status: "live", value: null });
});

test("serves skill collaboration from core and fences revoked replay after eviction", async () => {
	const own = { ...scope, workspaceId: "skill-collaboration" };
	await seedWorkspaceRows([own]);
	const db = coreSql.db;
	const grant = {
		...own,
		memberId: "contributor",
		resourceId: "research",
		skillId: "skill",
		enabled: true,
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		grantedBy: "owner",
		updatedAt: "2026-11-01T00:00:00.000Z",
	};
	const { resourceId, memberId, skillId } = grant;
	const ownership = { ...own, resourceId, memberId, skillId };
	const proposal = {
		...ownership,
		id: "saved-proposal",
		sourceRevision: 4,
		baseContent: "Original instructions",
		content: "Draft instructions",
		files: { "scripts/workflow.ts": "export default {}" },
		reason: "Improve the review instructions",
		payloadDigest: "saved-payload",
		status: "pending" as const,
		createdAt: grant.updatedAt,
	};
	const share = {
		...own,
		resourceId,
		id: "saved-share-approval",
		shareLinkId: "share",
		gadgetId: "gadget",
		revisionId: "app-revision",
		providerResourceId: skillId,
		slot: "research",
		approvedByUserId: "owner",
		approvedAt: grant.updatedAt,
	};
	await db.batch([
		db.insert(osWorkspaceSkillDraftGrants).values(grant),
		db.insert(osWorkspaceSkillDraftProposals).values(proposal),
		db.insert(osShareSkillReadGrants).values(share),
	]);
	const ws = workspace(own);
	const proposalTarget = { ...own, resourceId, proposalId: proposal.id };
	const shareTarget = {
		...own,
		gadgetId: share.gadgetId,
		shareLinkId: share.shareLinkId,
	};
	const submit = () =>
		ws.workspaceSkillCollaboration(own, {
			operation: "submitProposal",
			params: { ...ownership, proposalId: proposal.id },
		});
	const get = (memberId?: string) =>
		ws.workspaceSkillCollaboration(own, {
			operation: "getProposal",
			params: { ...proposalTarget, memberId },
		});
	const getShare = () =>
		ws.workspaceSkillCollaboration(own, {
			operation: "getShareGrant",
			params: { ...shareTarget, slot: share.slot },
		});
	expect(await submit()).toMatchObject({ allowed: true, proposal });
	expect(await get()).toMatchObject({ sourceRevision: 4, memberId });
	expect(await get("other-contributor")).toBeUndefined();
	await runInDurableObject(ws, async (instance) => {
		await expect(
			(instance as unknown as WorkspaceRpc).workspaceSkillCollaboration(own, {
				operation: "getProposal",
				params: { ...proposalTarget, workspaceId: scope.workspaceId },
			}),
		).rejects.toThrow("outside this workspace");
	});
	expect(await getShare()).toMatchObject({ revisionId: share.revisionId });

	await ws.workspaceSkillCollaboration(own, {
		operation: "setGrant",
		params: { ...grant, enabled: false },
	});
	await ws.workspaceSkillCollaboration(own, {
		operation: "setShareGrants",
		params: shareTarget,
		grants: [],
	});
	await evictDurableObject(ws);
	expect(await submit()).toEqual({ allowed: false });
	expect(await getShare()).toBeUndefined();
	expect(await get(memberId)).toMatchObject({
		id: proposal.id,
		sourceRevision: 4,
	});

	await ws.outputQuery(own, { op: "purge" });
	await runInDurableObject(ws, async (instance) => {
		await expect(
			(instance as unknown as WorkspaceRpc).workspaceSkillCollaboration(own, {
				operation: "setGrant",
				params: grant,
			}),
		).rejects.toThrow("permanently purged");
	});
});

test("notification alarms retry delivery after eviction", async () => {
	const ws = workspace();
	// Fail delivery before the turn, so a real alarm firing early cannot
	// drain the pending push before the test inspects it.
	await runInDurableObject(ws, (_instance, state) =>
		state.storage.put("test:pushFailure", true),
	);
	await runSettledTurn(ws, scope, "Hello", [{ text: "Ready." }]);
	await runInDurableObject(ws, async (instance) => {
		await expect((instance as WorkspaceDO).alarm()).rejects.toThrow(
			"Injected push outage",
		);
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, async (instance, state) => {
		await state.storage.delete("test:pushFailure");
		await (instance as WorkspaceDO).alarm();
		expect(await state.storage.get("test:pushedScope")).toEqual(scope);
	});
});

test.each([
	{ sender: "workspace agent", tediId: undefined },
	{ sender: "picked tedi", tediId: "tedi1" },
])(
	"a $sender reminder can be listed, survives eviction and posts once over the chat socket",
	async ({ tediId }) => {
		if (tediId)
			await fixtureSql(
				"UPDATE tedis SET status = 'active' WHERE id = ?",
				tediId,
			).run();
		await privateTo(scope, "u1");
		const ws = workspace();
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		await scriptTool(
			ws,
			scope,
			`export default async (env) => {
				const request = { text: "Time for your two-minute reminder.", delayMinutes: 2 };
				await env.chat.remind(request);
				return env.chat.remind(request);
			}`,
			"I’ll remind you in two minutes.",
		);
		const before = Date.now();
		const { turnId, conversationId } = await sendUserTurn(
			ws,
			scope,
			"remind me in 2 minutes",
			{ tediId },
		);
		await ws.awaitTurn(scope, turnId, 20_000);
		const schedules = await ws.listPersonSchedules(scope, "u1");
		expect(schedules).toHaveLength(1);
		const [schedule] = schedules;
		const dueAt = Date.parse(schedule!.nextRunAt);
		expect(dueAt).toBeGreaterThanOrEqual(before + 120_000);
		expect(dueAt).toBeLessThanOrEqual(Date.now() + 120_000);
		await runInDurableObject(ws, async (instance, state) => {
			expect(await state.storage.getAlarm()).toBeLessThanOrEqual(dueAt);
			await (instance as WorkspaceDO).alarm();
		});
		const listing = await runCode(
			ws,
			scope,
			"List my reminders here.",
			"export default (env) => env.chat.listSchedules()",
			{ conversationId, tediId },
		);
		expectMatch(await ws.readEvents(scope, { conversationId }), {
			type: "step.finished",
			turnId: listing.turnId,
			status: "ok",
			result: expect.stringContaining(schedule!.id),
		});
		expect(
			ofType(await ws.readEvents(scope, { conversationId }), "reminder.posted"),
		).toEqual([]);
		await evictDurableObject(ws);
		const socket = await openWorkspaceSocket(ws, scope);
		onTestFinished(() => socket.close(1000, "test complete"));
		const received = socketFramesUntil(
			socket,
			(frame) => frame.type === "reminder.posted",
		);
		await runInDurableObject(ws, (_instance, state) => {
			state.storage.sql.exec(
				"UPDATE chat_schedules SET due_at = ?",
				Date.now(),
			);
		});
		await finishAlarm(ws);
		expect((await received).at(-1)).toMatchObject({
			type: "reminder.posted",
			conversationId,
			text: "Time for your two-minute reminder.",
		});
		await runInDurableObject(ws, (instance) =>
			(instance as WorkspaceDO).alarm(),
		);
		expect(
			ofType(await ws.readEvents(scope, { conversationId }), "reminder.posted"),
		).toHaveLength(1);
	},
);

test.each([
	{ agent: "workspace agent", tediId: undefined },
	{ agent: "named tedi", tediId: "tedi1" },
])(
	"a person can save a task paused, try it, and turn it on in a chat with the $agent",
	async ({ tediId }) => {
		const { ws, privateScope } = await sharedPrivateWorkspace();
		if (tediId)
			await fixtureSql(
				"UPDATE tedis SET status = 'active' WHERE id = ?",
				tediId,
			).run();
		await ws.scriptModel(privateScope, [{ text: "Ready." }]);
		const { turnId, conversationId } = await sendUserTurn(
			ws,
			privateScope,
			"Hello",
			{ tediId },
		);
		await expectFinished(ws, privateScope, turnId, "Ready.");
		await runInDurableObject(ws, (instance) =>
			(instance as WorkspaceDO).renameConversation(privateScope, {
				conversationId,
				title: "Build notes",
			}),
		);

		expect(
			await ws.previewChatScheduleCost(
				privateScope,
				"fictional-user",
				conversationId,
			),
		).toBeNull();
		expect(
			await ws.previewChatScheduleCost(privateScope, "u1", "missing-chat"),
		).toBeNull();
		expect(
			await ws.previewChatScheduleCost(privateScope, "u1", conversationId),
		).not.toBeNull();
		expect(await ws.listPersonSchedules(privateScope, "u1")).toEqual([]);

		const reminder = {
			conversationId,
			kind: "reminder",
			text: "Take a break.",
			at: "2099-01-05T09:00",
			timeZone: "Asia/Tokyo",
			requestId: crypto.randomUUID(),
		} as const;
		const task: NewChatSchedule = {
			conversationId,
			kind: "task",
			text: "Check the build.",
			timeZone: reminder.timeZone,
			calendarRepeat: { frequency: "weekly", days: [1, 3], time: "10:00" },
			paused: true,
			requestId: crypto.randomUUID(),
		};

		expect(
			await ws.createPersonSchedule(privateScope, "fictional-user", reminder),
		).toMatchObject({ status: "forbidden" });
		const created = await ws.createPersonSchedule(privateScope, "u1", reminder);
		expect(created).toMatchObject({
			status: "created",
			schedule: { nextAt: "2099-01-05T00:00:00.000Z" },
		});
		expect(await ws.createPersonSchedule(privateScope, "u1", reminder)).toEqual(
			created,
		);
		const nextTaskRun = new Date(
			nextCalendarRun(task.calendarRepeat!, task.timeZone, Date.now()),
		).toISOString();
		const readAlarm = () =>
			runInDurableObject(ws, (_, state) => state.storage.getAlarm());
		const alarmBeforeSave = await readAlarm();
		const savedTask = await ws.createPersonSchedule(privateScope, "u1", task);
		expect(savedTask).toMatchObject({
			status: "created",
			schedule: { nextAt: null },
		});
		expect(await ws.createPersonSchedule(privateScope, "u1", task)).toEqual(
			savedTask,
		);
		expect(await readAlarm()).toBe(alarmBeforeSave);
		if (savedTask.status !== "created") throw new Error(savedTask.message);
		const { id } = savedTask.schedule;
		expect(await ws.listPersonSchedules(privateScope, "u1")).toMatchObject([
			{
				id,
				kind: "task",
				text: task.text,
				creator: { kind: "person" },
				conversationTitle: "Build notes",
				paused: true,
				nextRunAt: nextTaskRun,
				calendarRepeat: task.calendarRepeat,
			},
			{
				kind: "reminder",
				text: reminder.text,
				creator: { kind: "person" },
				conversationTitle: "Build notes",
				nextRunAt: "2099-01-05T00:00:00.000Z",
				repeatMinutes: null,
			},
		]);
		expect(
			await ws.listPersonSchedules(privateScope, "fictional-user"),
		).toEqual([]);
		const events = await ws.readEvents(privateScope, { conversationId });
		expect(ofType(events, "turn.started")).toHaveLength(1);
		expect(ofType(events, "reminder.posted")).toEqual([]);

		await ws.scriptModel(privateScope, [{ text: "The build passed." }]);
		expect(
			await ws.changePersonSchedule(privateScope, "u1", id, {
				action: "try_once",
				requestId: crypto.randomUUID(),
			}),
		).toEqual({ updated: true });
		const readTask = async () =>
			(await ws.listPersonSchedules(privateScope, "u1", conversationId)).find(
				(row) => row.id === id,
			);
		const trial = (await readTask())?.pastRuns?.[0];
		expect(trial).toMatchObject({ trial: true });
		await expectFinished(ws, privateScope, trial!.turnId, "The build passed.");
		expect(
			ofType(
				await ws.readEvents(privateScope, { conversationId }),
				"turn.started",
			),
		).toMatchObject([
			{ text: "Hello" },
			{ turnId: trial!.turnId, text: task.text },
		]);
		expect(await readTask()).toMatchObject({
			paused: true,
			nextRunAt: nextTaskRun,
			calendarRepeat: task.calendarRepeat,
		});
		expect(
			await ws.changePersonSchedule(privateScope, "u1", id, {
				action: "resume",
			}),
		).toEqual({ updated: true });
		expect(await readTask()).toMatchObject({
			paused: false,
			nextRunAt: nextTaskRun,
		});

		await runInDurableObject(ws, async (_instance, state) => {
			expect(await state.storage.getAlarm()).toBeLessThanOrEqual(
				Date.parse("2099-01-05T00:00:00.000Z"),
			);
			expect(
				state.storage.sql
					.exec("SELECT tedi_id FROM chat_schedules WHERE kind = 'task'")
					.one(),
			).toEqual({ tedi_id: tediId ?? null });
			// Old rows predate creator recording, even if they name a running tedi.
			state.storage.sql.exec(
				"UPDATE chat_schedules SET created_by = NULL WHERE kind = 'task'",
			);
			state.storage.sql.exec(
				"UPDATE chat_schedules SET due_at = ? WHERE kind = 'reminder'",
				Date.now(),
			);
		});
		await finishAlarm(ws);
		const posted = await ws.readEvents(privateScope, { conversationId });
		expect(ofType(posted, "reminder.posted")).toMatchObject([
			{ text: reminder.text },
		]);
		expect(ofType(posted, "turn.started")).toHaveLength(2);
		expect(await ws.listPersonSchedules(privateScope, "u1")).toMatchObject([
			{ kind: "task", creator: null },
		]);
	},
);

test("a card for a task a tedi schedules names the time on the asking person's clock", async () => {
	await fixtureSql(
		"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
	).run();
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	await scriptTool(
		ws,
		scope,
		`export default (env) => env.chat.scheduleTask({ text: "Check the count.", at: "2099-01-05T09:00" })`,
		"Scheduled.",
	);
	const { turnId, conversationId } = await sendUserTurn(
		ws,
		scope,
		"Check the count on 5 January 2099 at 9:00.",
		{ tediId: "tedi1", timeZone: "Asia/Tokyo" },
	);
	await ws.awaitTurn(scope, turnId, 20_000);
	const [card] = ofType(
		await ws.readEvents(scope, { conversationId }),
		"approval.requested",
	);
	expect(card?.reviewExplanation).toContain(
		"5 January 2099 at 9:00: “Check the count.”",
	);
	await ws.cancelTurn(scope, turnId);
});

test.each([undefined, "tedi1"])(
	"calendar tasks use the same card, saved rule and next run for chat agent %s",
	async (tediId) => {
		await fixtureSql(
			"UPDATE tedis SET status = 'active' WHERE id = 'tedi1'",
		).run();
		await privateTo(scope, "u1");
		const ws = workspace();
		const timeZone = "Asia/Tokyo";
		await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
		const { turnId, conversationId } = await runCode(
			ws,
			scope,
			"Check the count every weekday at 9.",
			`export default ({chat}) => chat.scheduleTask({
				text: "Check the count.", calendarRepeat: {frequency:"weekly", days:[1,2,3,4,5], time:"09:00"},
			})`,
			{ tediId, timeZone },
		);
		const [card] = ofType(
			await ws.readEvents(scope, { conversationId }),
			"approval.requested",
		);
		expect(card?.reviewExplanation).toContain(
			"Every weekday at 9:00 (Asia/Tokyo)",
		);
		expect(await ws.listPersonSchedules(scope, "u1")).toEqual([]);
		await ws.decideApproval(scope, {
			approvalId: card!.approvalId,
			decision: "approve",
			by: "u1",
		});
		await expectFinished(ws, scope, turnId, "Done.");
		const [created] = await ws.listPersonSchedules(scope, "u1");
		expect(created).toMatchObject({
			creator: { kind: "agent", tediId: tediId ?? null },
			calendarRepeat: {
				frequency: "weekly",
				days: [1, 2, 3, 4, 5],
				time: "09:00",
			},
			repeatMinutes: null,
			timeZone,
		});
		expect(localClock(Date.parse(created!.nextRunAt), timeZone)).toMatch(
			/T09:00$/,
		);
		expect(new Date(created!.nextRunAt).getUTCDay()).toBeGreaterThanOrEqual(1);
		expect(new Date(created!.nextRunAt).getUTCDay()).toBeLessThanOrEqual(5);
		await seedWorkspaceApprovalPreference(ws, "auto");
		const edited = await runCode(
			ws,
			scope,
			"Change it to Tuesdays and Fridays at 10:30.",
			`export default async ({chat}) => {
				await chat.updateSchedule({
					id: ${JSON.stringify(created!.id)},
					calendarRepeat: {frequency:"weekly", days:[2,5], time:"10:30"},
				});
				return chat.listSchedules();
			}`,
			{ conversationId, tediId, timeZone },
		);
		const [chosen] = await ws.listPersonSchedules(scope, "u1");
		expect([2, 5]).toContain(new Date(chosen!.nextRunAt).getUTCDay());
		expect(localClock(Date.parse(chosen!.nextRunAt), timeZone)).toMatch(
			/T10:30$/,
		);
		expect(
			await codeReturn(ws, scope, conversationId, edited.turnId),
		).toMatchObject([{ id: created!.id, nextAt: chosen!.nextRunAt, timeZone }]);
		const monthly = { frequency: "monthly", day: 1, time: "11:45" } as const;
		expect(
			await ws.changePersonSchedule(scope, "u1", created!.id, {
				action: "edit",
				calendarRepeat: monthly,
			}),
		).toEqual({ updated: true });
		const [changed] = await ws.listPersonSchedules(scope, "u1");
		expect(changed).toMatchObject({ calendarRepeat: monthly, timeZone });
		expect(localClock(Date.parse(changed!.nextRunAt), timeZone)).toMatch(
			/-01T11:45$/,
		);
		await ws.scriptModel(scope, [{ text: "Count checked." }]);
		await ws.changePersonSchedule(scope, "u1", created!.id, {
			action: "run_now",
		});
		await finishAlarm(ws);
		expect(
			await ws.listPersonSchedules(scope, "u1", conversationId),
		).toMatchObject([
			{
				calendarRepeat: monthly,
				nextRunAt: changed!.nextRunAt,
				pastRuns: [{ turnId: expect.stringMatching(/^chat-schedule:/) }],
			},
		]);
	},
);

test("the 51st reminder in a chat throws and leaves 50 stored reminders", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { turnId, conversationId } = await runCode(
		ws,
		scope,
		"Set 51 reminders.",
		`export default async ({ chat }) => {
			const first = { text: "Reminder 1", delayMinutes: 2 };
			const original = await chat.remind(first);
			for (let i = 2; i <= 50; i++) {
				await chat.remind({ text: "Reminder " + i, delayMinutes: 2 });
			}
			const retry = await chat.remind(first).catch(() => {
				throw new Error("An existing reminder should be reusable at capacity");
			});
			if (retry.id !== original.id) throw new Error("Retry created a new reminder");
			await chat.remind({ text: "Reminder 51", delayMinutes: 2 });
		}`,
	);
	expectMatch(await ws.readEvents(scope, { conversationId }), {
		type: "step.finished",
		turnId,
		status: "error",
		detail: expect.stringContaining("at most 50 active reminders and tasks"),
	});
	await runInDurableObject(ws, (_instance, state) => {
		const rows = state.storage.sql
			.exec<{ text: string }>(
				"SELECT text FROM chat_schedules WHERE conversation_id = ? AND actor_id = ?",
				conversationId,
				"u1",
			)
			.toArray();
		expect(rows).toHaveLength(50);
		expect(rows).not.toContainEqual({ text: "Reminder 51" });
	});
});

test("approval reuses evidence from its own request only", async () => {
	await privateTo(scope, "u1");
	const { ws, played, chatEvents, decide, finished } = workspaceChat(scope);
	await seedWorkspaceApprovalPreference(ws, "ask_for_changes");
	const outcomes = [
		{ task: "Read the count", status: "done", evidence: "count-proof-57" },
	];
	const { conversationId } = await played(
		"Read the count and check again later.",
		[
			{ code: "export default () => 'count-proof-57'" },
			{
				code: 'export default env => env.chat.scheduleTask({text:"Check again",delayMinutes:11})',
			},
			{ outcomes },
			{ text: "Scheduled." },
		],
	);
	const [card] = ofType(await chatEvents(conversationId), "approval.requested");
	const approval = await decide(card!.approvalId);
	await finished(approval.turnId!, "Scheduled.");
	const fresh = await played(
		"Read a new count.",
		[{ outcomes }, { text: "Done." }, { text: "No new count." }],
		{ conversationId },
	);
	expect((await ws.readTurn(scope, fresh.turnId))?.text).toMatch(
		/Still open:.*Read the count/s,
	);
	expect(await ws.listPersonSchedules(scope, "u1")).toHaveLength(1);
});

test("an unavailable tedi pauses a one-time task and notifies the chat once", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Check once in eleven minutes.",
		`export default env => env.chat.scheduleTask({text:"Check the count.",delayMinutes:11})`,
	);
	await runInDurableObject(ws, (_, state) => {
		state.storage.sql.exec(
			"UPDATE chat_schedules SET due_at = ?, tedi_id = ?",
			Date.now(),
			"missing-tedi",
		);
	});
	await finishAlarm(ws);
	expect(await ws.listPersonSchedules(scope, "u1")).toMatchObject([
		{ paused: true },
	]);
	await runInDurableObject(ws, async (_, state) => {
		await state.storage.setAlarm(Date.now() + 1000);
	});
	await finishAlarm(ws);
	const events = await ws.readEvents(scope, { conversationId });
	expect(ofType(events, "reminder.posted")).toHaveLength(1);
	expect(ofType(events, "turn.started")).toHaveLength(1);
});

test("a repeating task pauses once when the chat's own model is gone", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Check the count every day.",
		`export default env => env.chat.scheduleTask({text:"Check the count.",delayMinutes:11,repeatMinutes:1440})`,
	);
	await runInDurableObject(ws, (_, state) => {
		state.storage.sql.exec(
			"UPDATE events SET body = json_set(body, '$.requestedModelId', 'gateway/removed/example', '$.ownModel', json('true')) WHERE type = 'turn.started'",
		);
	});
	for (let run = 0; run < 2; run += 1) {
		await runInDurableObject(ws, async (_, state) => {
			state.storage.sql.exec(
				"UPDATE chat_schedules SET due_at = ?",
				Date.now(),
			);
			await state.storage.setAlarm(Date.now() + 1000);
		});
		await finishAlarm(ws);
	}
	expect(await ws.listPersonSchedules(scope, "u1")).toMatchObject([
		{ paused: true },
	]);
	const events = await ws.readEvents(scope, { conversationId });
	expect(ofType(events, "reminder.posted")).toMatchObject([
		{ text: expect.stringContaining("example is not available") },
	]);
	expect(ofType(events, "turn.started")).toHaveLength(1);
});

test("a reminder at a named time runs at that time, and a passed one-time is refused", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Remind me every Monday at 9:00.",
		`export default async env => {
			await env.chat.remind({text:"Plan the week.",at:"2020-01-06T09:00",repeatMinutes:10080});
			return env.chat.remind({text:"Too late.",at:"2020-01-06T09:00"}).catch(e => e.message);
		}`,
	);
	const schedules = await ws.listPersonSchedules(scope, "u1");
	expect(schedules).toHaveLength(1);
	const next = new Date(schedules[0]!.nextRunAt);
	expect(next.getTime()).toBeGreaterThan(Date.now());
	expect([next.getUTCDay(), next.getUTCHours(), next.getUTCMinutes()]).toEqual([
		1, 9, 0,
	]);
	expect(
		JSON.stringify(await ws.readEvents(scope, { conversationId })),
	).toContain("That time has passed");
});

test.each(["auto", "ask_every_time"] as const)(
	"a person's own task needs no project in their own chat (%s)",
	async (mode) => {
		const own = await newWorkspaceScope();
		await privateTo(own, "u1");
		const ws = workspace(own);
		await seedWorkspaceApprovalPreference(ws, mode);
		const { conversationId } = await runCode(
			ws,
			own,
			"Add a task for me: oil the hinges.",
			`export default async env => env.work.create({title:"Oil the hinges",forMe:true,dueDate:"2027-01-05"})`,
		);
		const events = await ws.readEvents(own, { conversationId });
		expect(JSON.stringify(events)).not.toContain("not linked to a project");
		if (mode === "ask_every_time") {
			const [card] = ofType(events, "approval.requested");
			await ws.decideApproval(own, {
				approvalId: card!.approvalId,
				decision: "approve",
				by: "u1",
			});
		}
		const row = await fixtureSql(
			"SELECT id, project_id, executor_type FROM work_items WHERE title = 'Oil the hinges'",
		).first();
		expect(row).toMatchObject({
			project_id: expect.any(String),
			executor_type: "human",
		});
		await fixtureSql("DELETE FROM work_items WHERE id = ?", row?.id).run();
	},
);

test("a one-time task starts a new turn and leaves no recurring schedule", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	await runCode(
		ws,
		scope,
		"Check once in eleven minutes.",
		`export default env => env.chat.scheduleTask({text:"Check the count.",delayMinutes:11})`,
	);
	const [task] = await ws.listPersonSchedules(scope, "u1");
	expect(task?.repeatMinutes).toBeNull();
	await ws.scriptModel(scope, [{ text: "Seven boxes." }]);
	const dueAt = Date.now();
	await runInDurableObject(ws, (_, state) => {
		state.storage.sql.exec(
			"UPDATE chat_schedules SET due_at = ? WHERE id = ?",
			dueAt,
			task!.id,
		);
	});
	await finishAlarm(ws);
	await expectFinished(
		ws,
		scope,
		`chat-schedule:${task!.id}:${dueAt}`,
		"Seven boxes.",
	);
	expect(await ws.listPersonSchedules(scope, "u1")).toEqual([]);
});

test("a turn the API runs in a person's chat answers there once, and stops when the chat is gone", async () => {
	const own = await newWorkspaceScope();
	await privateTo(own, "u1");
	const ws = workspace(own);
	const chat = {
		chatId: crypto.randomUUID(),
		personId: "u1",
		tediId: null,
		title: "News from Vendor",
		text: "Follow every run.ended event from Vendor.",
		reply: "News arrives in this chat.",
	};
	await runInDurableObject(ws, async (instance) => {
		await expect(
			(instance as WorkspaceDO).openPersonChat(own, {
				...chat,
				personId: "u2",
			}),
		).rejects.toThrow("cannot chat in this workspace");
	});
	await ws.openPersonChat(own, chat);
	await ws.openPersonChat(own, chat);
	const news = {
		chatId: chat.chatId,
		turnId: "provider-event:one",
		tediId: null,
		text: "run.ended arrived. Tell the person what happened.",
		displayText: "News: run.ended",
	};
	await ws.scriptModel(own, [{ text: "The run finished." }]);
	expect(await ws.runPersonChatTurn(own, news)).toEqual({ status: "started" });
	await expectFinished(ws, own, news.turnId, "The run finished.");
	expect(await ws.runPersonChatTurn(own, news)).toEqual({ status: "started" });
	const events = await ws.readEvents(own, { conversationId: chat.chatId });
	expect(ofType(events, "turn.started")).toMatchObject([
		{ text: chat.text, authorId: "u1" },
		{ displayText: news.displayText },
	]);
	expect((await ws.readTurn(own, news.turnId))?.usage).not.toBeNull();
	expect(await ws.listConversations(own)).toMatchObject([
		{ id: chat.chatId, title: chat.title },
	]);

	await runInDurableObject(ws, (instance) =>
		(instance as WorkspaceDO).deleteConversation(own, chat.chatId),
	);
	expect(
		await ws.runPersonChatTurn(own, { ...news, turnId: "provider-event:two" }),
	).toEqual({ status: "gone" });
});

test("a message asked outside the chat is listed once, continues there and stays deleted", async () => {
	const own = await newWorkspaceScope();
	await privateTo(own, "u1");
	const ws = workspace(own);
	const chatId = crypto.randomUUID();
	const asked = { chatId, personId: "u1", runId: "ask-one" };
	const question = { ...asked, text: "How many boxes are left?" };
	const reply = {
		...asked,
		reply: { messageId: "ask-one:assistant", text: "Seven boxes are left." },
	};
	expect(
		await ws.recordAskedMessage(own, { ...question, personId: "u2" }),
	).toEqual({ status: "gone" });
	expect(await ws.recordAskedMessage(own, reply)).toEqual({ status: "gone" });
	expect(await ws.listConversations(own)).toEqual([]);

	for (const message of [question, question, reply, reply])
		expect(await ws.recordAskedMessage(own, message)).toEqual({
			status: "saved",
		});
	expect(await ws.listConversations(own)).toMatchObject([
		{ id: chatId, title: question.text },
	]);
	const events = await ws.readEvents(own, { conversationId: chatId });
	expect(ofType(events, "turn.started")).toMatchObject([
		{ text: question.text, authorId: "u1", asked: "person" },
	]);
	expect(ofType(events, "assistant.done")).toHaveLength(1);

	await ws.scriptModel(own, [{ text: "Seven, as I said." }]);
	const next = await ws.sendTurn(own, {
		conversationId: chatId,
		actorId: "u1",
		actorKind: "user",
		text: "Are you sure?",
	});
	await expectFinished(ws, own, next.turnId, "Seven, as I said.");
	expect(JSON.stringify(await ws.readMessages(own, chatId))).toMatch(
		/How many boxes are left\?.*Seven boxes are left\..*Are you sure\?/,
	);

	expect(await ws.deletePersonChat(own, "u2", chatId)).toMatchObject({
		refused: expect.any(String),
	});
	expect(await ws.deletePersonChat(own, "u1", chatId)).toEqual({ id: chatId });
	expect(
		await ws.recordAskedMessage(own, {
			...asked,
			reply: { messageId: "ask-one:async-completion:assistant", text: "Late." },
		}),
	).toEqual({ status: "gone" });
	expect(await ws.listConversations(own)).toEqual([]);
});

test("a private schedule notice posts once on retry", async () => {
	const own = await newWorkspaceScope();
	await privateTo(own, "u1");
	const ws = workspace(own);
	const notice = {
		chatId: crypto.randomUUID(),
		personId: "u1",
		tediId: null,
		title: "Repeating job stops soon",
		notice: "Weekly check stops on 29 January.",
		links: [{ label: "Open Schedules", href: "/skills?section=schedules" }],
	};
	await ws.openPersonChat(own, notice);
	await ws.openPersonChat(own, notice);
	expect(
		ofType(
			await ws.readEvents(own, { conversationId: notice.chatId }),
			"reminder.posted",
		),
	).toMatchObject([{ text: notice.notice, links: notice.links }]);
});

test("a repeating chat task runs as the workspace service and only its owner can cancel it from Schedules", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	await runCode(
		ws,
		scope,
		"Summarize workspace changes every hour, starting in two minutes.",
		`export default (env) => env.chat.scheduleTask({
			text: "Summarize workspace changes.", delayMinutes: 2, repeatMinutes: 60,
		})`,
	);
	await ws.scriptModel(scope, [{ text: "No changes." }]);
	const dueAt = Date.now();
	await runInDurableObject(ws, (_instance, state) => {
		state.storage.sql.exec("UPDATE chat_schedules SET due_at = ?", dueAt);
		// The chat runs on the organization's own key, so its task does too.
		state.storage.kv.put("test:ownModel", true);
		state.storage.sql.exec(
			"UPDATE events SET body = json_set(body, '$.requestedModelId', 'faux', '$.ownModel', json('true')) WHERE type = 'turn.started'",
		);
	});
	await finishAlarm(ws);
	const [schedule] = await ws.listPersonSchedules(scope, "u1");
	expect(schedule).toMatchObject({
		text: "Summarize workspace changes.",
		nextRunAt: new Date(dueAt + 3_600_000).toISOString(),
	});
	const { id } = schedule!;
	const scheduledTurn = `chat-schedule:${id}:${dueAt}`;
	await expectFinished(ws, scope, scheduledTurn, "No changes.");
	expect(await ws.listPersonSchedules(scope, "u1")).toMatchObject([
		{ id, lastResult: { status: "completed", at: expect.any(String) } },
	]);
	await runInDurableObject(ws, (_instance, state) => {
		expect(
			state.storage.sql
				.exec("SELECT actor_kind FROM turns WHERE turn_id = ?", scheduledTurn)
				.one().actor_kind,
		).toBe("service");
		expect(
			state.storage.sql
				.exec(
					"SELECT json_extract(body, '$.requestedModelId') AS model FROM events WHERE type = 'turn.started' AND turn_id = ?",
					scheduledTurn,
				)
				.one().model,
		).toBe("faux");
	});
	// The reply after an approval names no model; it must not use credits.
	await ws.scriptModel(scope, [{ text: "Continued." }]);
	const continued = await ws.sendTurn(scope, {
		turnId: crypto.randomUUID(),
		conversationId: schedule!.conversationId,
		actorId: "u1",
		actorKind: "user",
		text: "The person approved the action.",
	});
	const events = await ws.readEvents(scope, {
		conversationId: schedule!.conversationId,
	});
	expect(
		ofType(events, "turn.started").find(
			({ turnId }) => turnId === continued.turnId,
		),
	).toMatchObject({ requestedModelId: "faux", ownModel: true });
	await expectFinished(ws, scope, continued.turnId, "Continued.");
	expect(await ws.listPersonSchedules(scope, "u2")).toEqual([]);
	expect(
		await ws.changePersonSchedule(scope, "u2", id, { action: "pause" }),
	).toEqual({ updated: false });
	expect(
		await ws.changePersonSchedule(scope, "u1", id, { action: "pause" }),
	).toEqual({ updated: true });
	expect(
		await ws.changePersonSchedule(scope, "u1", id, { action: "run_now" }),
	).toEqual({ updated: false });
	await ws.changePersonSchedule(scope, "u1", id, { action: "resume" });
	await ws.changePersonSchedule(scope, "u1", id, {
		action: "edit",
		text: "Summarize changes.",
		repeatMinutes: 30,
	});
	expect(await ws.listPersonSchedules(scope, "u1")).toMatchObject([
		{ id, text: "Summarize changes.", repeatMinutes: 30, paused: false },
	]);
	expect(await ws.cancelPersonSchedule(scope, "u2", id)).toEqual({
		removed: false,
	});
	expect(await ws.cancelPersonSchedule(scope, "u1", id)).toEqual({
		removed: true,
	});
	expect(await ws.listPersonSchedules(scope, "u1")).toEqual([]);
});

test.each([undefined, "tedi1"])(
	"a paused task tries saved edits once in its original chat (tedi: %s)",
	async (tediId) => {
		await privateTo(scope, "u1");
		if (tediId)
			await fixtureSql(
				"UPDATE tedis SET status = 'active' WHERE id = ?",
				tediId,
			).run();
		const ws = workspace();
		await seedWorkspaceApprovalPreference(ws, "auto");
		const { conversationId } = await runCode(
			ws,
			scope,
			"Check every hour.",
			`export default ({chat}) => chat.scheduleTask({text:"Original task.",delayMinutes:60,repeatMinutes:60})`,
			{ tediId },
		);
		const read = () => ws.listPersonSchedules(scope, "u1", conversationId);
		const [initial] = await read();
		const { id } = initial!;
		const change = {
			action: "try_once" as const,
			requestId: crypto.randomUUID(),
		};
		expect(await ws.changePersonSchedule(scope, "u1", id, change)).toEqual({
			updated: false,
		});
		await ws.changePersonSchedule(scope, "u1", id, { action: "pause" });
		await ws.changePersonSchedule(scope, "u1", id, {
			action: "edit",
			text: "Check the saved task.",
			repeatMinutes: 30,
		});
		const [saved] = await read();
		expect(await ws.changePersonSchedule(scope, "u2", id, change)).toEqual({
			updated: false,
		});
		await ws.scriptModel(scope, [{ text: "Saved task checked." }]);
		expect(await ws.changePersonSchedule(scope, "u1", id, change)).toEqual({
			updated: true,
		});
		const [started] = await read();
		const [trial] = started!.pastRuns!;
		await expectFinished(ws, scope, trial!.turnId, "Saved task checked.");
		await ws.changePersonSchedule(scope, "u1", id, change);
		const [completed] = await read();
		expect(completed).toEqual({
			...saved,
			pastRuns: [{ ...trial, trial: true, status: "completed" }],
		});
		expect(
			ofType(
				await conversationEvents(ws, scope, conversationId),
				"turn.started",
			),
		).toMatchObject([
			{ text: "Check every hour." },
			{ turnId: trial!.turnId, text: "Check the saved task." },
		]);
		// Even after the saved due time, the automatic alarm skips the trialed task.
		await runInDurableObject(ws, async (_, state) => {
			state.storage.sql.exec(
				"UPDATE chat_schedules SET due_at = ? WHERE id = ?",
				Date.now() - 1000,
				id,
			);
			await state.storage.setAlarm(Date.now() + 1000);
		});
		await finishAlarm(ws);
		expect(await read()).toMatchObject([
			{ paused: true, pastRuns: completed!.pastRuns },
		]);
	},
);

test("a paused one-time reminder posts once without consuming the schedule", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Remind me in an hour.",
		`export default ({chat}) => chat.remind({text:"Original reminder.",delayMinutes:60})`,
	);
	const [initial] = await ws.listPersonSchedules(scope, "u1", conversationId);
	const { id } = initial!;
	await ws.changePersonSchedule(scope, "u1", id, { action: "pause" });
	await ws.changePersonSchedule(scope, "u1", id, {
		action: "edit",
		text: "Saved reminder.",
	});
	const change = {
		action: "try_once" as const,
		requestId: crypto.randomUUID(),
	};
	await ws.changePersonSchedule(scope, "u1", id, change);
	await ws.changePersonSchedule(scope, "u1", id, change);
	expect(
		ofType(
			await conversationEvents(ws, scope, conversationId),
			"reminder.posted",
		),
	).toMatchObject([{ text: "Saved reminder." }]);
	expect(
		await ws.listPersonSchedules(scope, "u1", conversationId),
	).toMatchObject([
		{
			id,
			paused: true,
			nextRunAt: initial!.nextRunAt,
			lastResult: { status: "reminder_posted" },
		},
	]);
});

test("a task pauses once if the chat became private after scheduling", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Check once.",
		'export default ({chat}) => chat.scheduleTask({text:"Check once.",delayMinutes:60})',
	);
	await runInDurableObject(ws, (_instance, state) => {
		state.storage.kv.put(privateMemoryKey(conversationId), "u1");
		// Due only now: its own alarm must not find the chat still open.
		state.storage.sql.exec("UPDATE chat_schedules SET due_at = ?", Date.now());
	});
	await finishAlarm(ws);
	const [row] = await ws.listPersonSchedules(scope, "u1");
	expect(row?.paused).toBe(true);
	const events = await ws.readEvents(scope, { conversationId });
	expect(ofType(events, "reminder.posted")).toHaveLength(1);
	expect(ofType(events, "turn.started")).toHaveLength(1);
	await expectRpcFailure(
		() => ws.changePersonSchedule(scope, "u1", row!.id, { action: "resume" }),
		"new chat",
	);
	await expectRpcFailure(
		() =>
			ws.changePersonSchedule(scope, "u1", row!.id, {
				action: "try_once",
				requestId: crypto.randomUUID(),
			}),
		"new chat",
	);
	expect(await ws.cancelPersonSchedule(scope, "u1", row!.id)).toEqual({
		removed: true,
	});
});

test.each([undefined, "tedi1"])(
	"the browser and chat can read and retry repeating task runs (tedi: %s)",
	async (tediId) => {
		const own = await newWorkspaceScope();
		await privateTo(own, "u1");
		if (tediId)
			await fixtureSql(
				"UPDATE tedis SET status = 'active' WHERE id = ?",
				tediId,
			).run();
		const ws = workspace(own);
		await seedWorkspaceApprovalPreference(ws, "auto");
		const { conversationId } = await runCode(
			ws,
			own,
			"Check the count every hour.",
			'export default ({chat}) => chat.scheduleTask({text:"Check the count.",delayMinutes:60,repeatMinutes:60})',
			{ tediId },
		);
		const [schedule] = await ws.listPersonSchedules(own, "u1");
		const { id } = schedule!;
		const read = () => ws.listPersonSchedules(own, "u1", conversationId);
		const runNow = async () => {
			await finishAlarm(ws);
			return runInDurableObject(
				ws,
				(_, state) =>
					state.storage.sql
						.exec<{ last_turn_id: string }>(
							"SELECT last_turn_id FROM chat_schedules WHERE id = ?",
							id,
						)
						.one().last_turn_id,
			);
		};
		await ws.scriptModel(own, [{ text: "Seven boxes." }]);
		await ws.changePersonSchedule(own, "u1", id, { action: "run_now" });
		const completedTurnId = await runNow();
		await expectFinished(ws, own, completedTurnId, "Seven boxes.");

		await ws.scriptModel(own, [{ text: "", stopReason: "error" }]);
		await ws.changePersonSchedule(own, "u1", id, { action: "run_now" });
		const failedTurnId = await runNow();
		expect(await ws.awaitTurn(own, failedTurnId, 20_000)).toMatchObject({
			status: "failed",
		});
		const failure = ofType(
			await conversationEvents(ws, own, conversationId),
			"turn.finished",
		).find((event) => event.turnId === failedTurnId);
		expect(failure?.error).toBeTruthy();
		const pastRuns = [
			{
				turnId: failedTurnId,
				startedAt: expect.any(String),
				status: "failed",
				reason: failure?.error,
			},
			{
				turnId: completedTurnId,
				startedAt: expect.any(String),
				status: "completed",
			},
		];
		expect(await read()).toMatchObject([{ id, pastRuns }]);
		expect(await ws.listPersonSchedules(own, "u1")).toMatchObject([
			{ lastResult: { status: "failed", reason: failure?.error } },
		]);
		expect(await ws.listPersonSchedules(own, "u2", conversationId)).toEqual([]);
		expect(
			await ws.listPersonSchedules(own, "u1", crypto.randomUUID()),
		).toEqual([]);
		expect(
			await ws.changePersonSchedule(own, "u2", id, {
				action: "run_now",
				failedTurnId,
			}),
		).toEqual({ updated: false });
		await expectRpcFailure(
			() =>
				ws.changePersonSchedule(own, "u1", id, {
					action: "run_now",
					failedTurnId: completedTurnId,
				}),
			"No failed run",
		);

		await ws.changePersonSchedule(own, "u1", id, { action: "pause" });
		const agent = await runCode(
			ws,
			own,
			"Show the task’s past runs and run the failed one again.",
			`export default async ({chat}) => {
				const [schedule] = await chat.listSchedules();
				const failed = schedule.pastRuns.find(run => run.status === "failed");
				await chat.runScheduleNow({id: schedule.id, failedTurnId: failed.turnId});
				return schedule.pastRuns;
			}`,
			{ conversationId, tediId },
		);
		const agentRuns = await codeReturn(ws, own, conversationId, agent.turnId);
		expect(agentRuns).toMatchObject(pastRuns);
		for (const run of agentRuns)
			expect(
				new URL(run.answerHref, "https://example.test").searchParams.get(
					"message",
				),
			).toBe(run.turnId);

		await ws.scriptModel(own, [{ text: "Eight boxes." }]);
		const retriedTurnId = await runNow();
		expect(retriedTurnId).not.toBe(failedTurnId);
		await expectFinished(ws, own, retriedTurnId, "Eight boxes.");
		expect(await read()).toMatchObject([
			{
				paused: false,
				pastRuns: [{ turnId: retriedTurnId, status: "completed" }, ...pastRuns],
			},
		]);
	},
);

test("a tedi changes, pauses, resumes and runs its own task, and answers the run", async () => {
	await privateTo(scope, "u1");
	const tediId = "tedi1";
	await fixtureSql(
		"UPDATE tedis SET status = 'active' WHERE id = ?",
		tediId,
	).run();
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	const { conversationId } = await runCode(
		ws,
		scope,
		"Check the build every hour.",
		`export default async ({ chat }) => {
			const made = await chat.scheduleTask({
				text: "Check the build.", delayMinutes: 60, repeatMinutes: 60,
			});
			await chat.updateSchedule({ id: made.id, repeatMinutes: 30 });
			await chat.pauseSchedule({ id: made.id });
			await chat.resumeSchedule({ id: made.id });
			return chat.runScheduleNow({ id: made.id });
		}`,
		{ tediId },
	);
	await ws.scriptModel(scope, [{ text: "Build is green." }]);
	// The task is due at once, so the object's own alarm may already be running
	// it, even before this reply is scripted.
	await finishAlarm(ws);
	await vi.waitFor(async () => {
		const [ran] = await ws.listPersonSchedules(scope, "u1");
		expect(ran?.lastResult).not.toBeNull();
	});
	const [schedule] = await ws.listPersonSchedules(scope, "u1");
	expect(schedule).toMatchObject({ paused: false });
	const { turn, dueAt } = await runInDurableObject(ws, (_instance, state) => {
		const row = state.storage.sql
			.exec<{ turn_id: string; repeat_ms: number; due_at: number }>(
				"SELECT last_turn_id AS turn_id, repeat_ms, due_at FROM chat_schedules",
			)
			.one();
		expect(row.repeat_ms).toBe(30 * 60_000);
		return { turn: row.turn_id, dueAt: row.due_at };
	});
	expect(dueAt).toBeGreaterThan(Date.now() + 29 * 60_000);
	await expectFinished(ws, scope, turn);
	await runInDurableObject(ws, (_instance, state) => {
		expect(
			state.storage.sql
				.exec(
					"SELECT actor_kind, tedi_id, conversation_id FROM turns WHERE turn_id = ?",
					turn,
				)
				.one(),
		).toEqual({
			actor_kind: "service",
			tedi_id: tediId,
			conversation_id: conversationId,
		});
	});
});

test("a task that reports only changes marks an unchanged result quiet", async () => {
	await privateTo(scope, "u1");
	const ws = workspace();
	await seedWorkspaceApprovalPreference(ws, "auto");
	await runCode(
		ws,
		scope,
		"Check the price every hour and tell me about changes.",
		`export default ({chat}) => chat.scheduleTask({
			text: "Check the price.", delayMinutes: 60, repeatMinutes: 60,
			notifyOnlyOnChange: true,
		})`,
	);
	const table = "| Item | Price |\n| --- | --- |\n| Milk | 1.20 |";
	const results = [];
	for (const [index, reply] of [table, table].entries()) {
		await ws.scriptModel(scope, [{ text: reply }]);
		const dueAt = Date.now() - 1_000 + index;
		await runInDurableObject(ws, (_instance, state) => {
			state.storage.sql.exec("UPDATE chat_schedules SET due_at = ?", dueAt);
		});
		await finishAlarm(ws);
		const [schedule] = await ws.listPersonSchedules(scope, "u1");
		const { id, conversationId } = schedule!;
		const turnId = `chat-schedule:${id}:${dueAt}`;
		await expectFinished(ws, scope, turnId, reply);
		results.push(
			ofType(
				await ws.readEvents(scope, { conversationId }),
				"turn.finished",
			).find((event) => event.turnId === turnId)?.runChanges,
		);
	}
	expect(results).toEqual([
		{ status: "first" },
		{
			status: "unchanged",
			by: "row",
			since: expect.any(String),
			quiet: true,
		},
	]);
});

test("a verified browser session can read and remove only its own disposable chat", async () => {
	const ws = workspace();
	const sessionId = crypto.randomUUID();
	const otherSessionId = crypto.randomUUID();
	const turnId = crypto.randomUUID();
	const send = { type: "send", turnId, text: "Reply briefly." } as const;
	await ws.scriptModel(scope, [{ text: "Test reply." }]);
	const started = await ws.agentBrowserChat(scope, sessionId, send);
	expect(started).toMatchObject({ turnId, status: "running" });
	await ws.awaitTurn(scope, turnId, 20_000);
	const read = { type: "read", turnId } as const;
	const remove = { type: "delete", turnId } as const;
	expect(await ws.agentBrowserChat(scope, sessionId, read)).toMatchObject({
		turnId,
		status: "finished",
		reply: "Test reply.",
	});
	expect(await ws.agentBrowserChat(scope, otherSessionId, read)).toBeNull();
	expect(await ws.agentBrowserChat(scope, otherSessionId, remove)).toBeNull();
	expect(await ws.agentBrowserChat(scope, sessionId, remove)).toBe("deleted");
	expect(await ws.agentBrowserChat(scope, sessionId, read)).toBeNull();
	expect(await ws.agentBrowserChat(scope, sessionId, remove)).toBe("deleted");
	expect(await ws.agentBrowserChat(scope, sessionId, send)).toBeNull();
});

test("deleting a chat deletes its child store and leaves the other chat's store", async () => {
	const { own, ws } = await newWorkspace();
	const [gone, kept] = [
		await runSettledTurn(ws, own, "First chat", [{ text: "Ready." }]),
		await runSettledTurn(ws, own, "Second chat", [{ text: "Ready." }]),
	].map((turn) => turn.conversationId) as [string, string];
	const storeMark = (conversationId: string) =>
		runInDurableObject(ws, (_instance, state) =>
			(
				workspacePiFacet(state, conversationId) as unknown as {
					readStoreMark(): Promise<string | null>;
				}
			).readStoreMark(),
		);
	const keptMark = await storeMark(kept);
	expect(keptMark).toEqual(expect.any(String));
	expect(await storeMark(gone)).toEqual(expect.any(String));

	await runInDurableObject(ws, async (instance: WorkspaceDO, { storage }) => {
		const later = Date.now() + 60_000;
		await instance.scheduleWorkspacePiWake(own, gone, later);
		await instance.scheduleWorkspacePiWake(own, kept, later);
		instance.deleteConversation(own, gone);
		// A wake the child sent before it was deleted can still arrive.
		await instance.scheduleWorkspacePiWake(own, gone, later);
		// A due wake would open the deleted store again.
		expect(listKvKeys(storage.kv, "workspace-pi-deadline:")).toEqual([
			`workspace-pi-deadline:${kept}`,
		]);
		await instance.scheduleWorkspacePiWake(own, kept, null);
	});
	expect(await storeMark(gone)).toBeNull();
	expect(await storeMark(kept)).toBe(keptMark);
});

test("an agent test chat restarted during its script repeats no action and finishes its reply", async () => {
	const own = {
		organizationId: crypto.randomUUID(),
		workspaceId: crypto.randomUUID(),
	};
	await seedWorkspaceRows([own]);
	await fixtureSql(
		"INSERT INTO organizations (id, name, slug, type, metadata) VALUES (?, 'Test organization', ?, 'organization', ?) ON CONFLICT (id) DO UPDATE SET metadata = excluded.metadata",
		own.organizationId,
		own.organizationId,
		JSON.stringify({
			agentBrowserChat: {
				workspaceId: own.workspaceId,
				principalIds: [crypto.randomUUID()],
			},
		}),
	).run();
	const ws = workspace(own);
	const sessionId = crypto.randomUUID();
	const turnId = crypto.randomUUID();
	await ws.scriptModel(own, [
		// Neither the sender nor the model chooses code: the fixed script runs.
		{ code: "export default async (env) => env.outputs.list()" },
		{ text: "Second is unknown." },
	]);
	await ws.agentBrowserChat(own, sessionId, {
		type: "send",
		turnId,
		text: "Run the restart check.",
		interruptionCheck: true,
	});
	const read = async () => {
		const turn = await ws.agentBrowserChat(own, sessionId, {
			type: "read",
			turnId,
		});
		if (!turn || typeof turn !== "object") throw new Error("No test chat");
		return turn;
	};
	await expect
		.poll(async () => (await read()).status, { timeout: 25_000 })
		.not.toBe("running");
	expect(await read()).toMatchObject({
		status: "finished",
		reply: "Second is unknown.",
		interruptionCheck: {
			restartedAt: expect.any(String),
			actions: [
				{ name: "First", saved: 1, result: "finished" },
				{ name: "Second", saved: 1, result: "unknown" },
				{ name: "Third", saved: 1, result: "finished" },
			],
		},
	});
	expect(
		await ws.agentBrowserChat(own, sessionId, { type: "delete", turnId }),
	).toBe("deleted");
	await runInDurableObject(ws, (_instance, { storage }) =>
		expect(storage.sql.exec("SELECT id FROM chat_schedules").toArray()).toEqual(
			[],
		),
	);
	// The resume left an alarm. Resetting storage while it fires hangs workerd.
	await finishAlarm(ws);
});

test("agent reads browser revisions from the workspace owner and refuses unverified source content", async () => {
	const ws = workspace();
	const now = new Date().toISOString();
	const body = await storeOutputFixture(scope, {
		kind: "document",
		blocks: [{ type: "paragraph", text: "browser-marker" }],
	});
	const accessEnvelope = JSON.stringify({ version: 1, sources: [] });
	const create = (id: string, envelope: string | null = accessEnvelope) =>
		createOutputFixture(ws, scope, {
			id,
			revisionId: `${id}-r1`,
			kind: "document",
			title: "Browser document",
			body,
			at: now,
			accessEnvelope: envelope,
		});
	await create("legacy-browser");
	await ws.failNextProjection(scope);
	await create("object-browser");
	const db = coreSql.db;
	expect(
		await getWorkspaceOutputIndexCurrent(db, {
			organizationId: scope.organizationId,
			outputId: "object-browser",
		}),
	).toBeUndefined();
	await ws.retryProjections(scope);
	expect(
		(
			await getWorkspaceOutputIndexCurrent(db, {
				organizationId: scope.organizationId,
				outputId: "object-browser",
			})
		)?.revisionId,
	).toBe("object-browser-r1");
	await create("unverified", null);
	const revision = {
		organizationId: scope.organizationId,
		outputId: "object-browser",
		revision: 1,
		content: "",
		...body,
		accessEnvelope,
		createdByKind: "user" as const,
		createdById: "u1",
		createdAt: now,
	};
	const editedBody = await storeOutputFixture(scope, {
		kind: "document",
		blocks: [{ type: "paragraph", text: "browser-edit-marker" }],
	});
	expect(
		await ws.outputQuery(scope, {
			op: "revise",
			params: {
				...revision,
				...editedBody,
				id: "object-browser-r2",
				expectedRevision: 1,
			},
		}),
	).toMatchObject({ ok: true });
	const activity = (organizationId: string, userId: string) =>
		listWorkspaceActivity(
			db,
			{ organizationId, viewer: { userIds: [userId] } },
			{ workspaceId: scope.workspaceId, kinds: ["output"] },
		);
	await privateTo(scope, "u1");
	try {
		const rows = await activity(scope.organizationId, "u1");
		expect(
			rows
				.filter((row) => row.entityId === "object-browser")
				.map((row) => row.changeRecordId),
		).toEqual(["object-browser-r2", "object-browser-r1"]);
		expect(await activity("other-org", "u1")).toEqual([]);
		expect(await activity(scope.organizationId, "other")).toEqual([]);
	} finally {
		await fixtureSql(
			"UPDATE os_workspaces SET visibility = 'org', owner_user_id = NULL WHERE id = ?",
			scope.workspaceId,
		).run();
	}
	const turn = await runCode(
		ws,
		scope,
		"Read browser outputs",
		`export default async (env) => ({
		legacy: await env.outputs.get("legacy-browser"),
		object: await env.outputs.get("object-browser"),
		unverified: await env.outputs.get("unverified")
	})`,
	);
	const rendered = await toolResults(ws, scope, turn.conversationId);
	expect(rendered).toContain("browser-marker");
	expect(rendered).toContain('\\"revision\\": 2');
	expect(rendered).toContain('\\"unverified\\": null');
});

test.each(["sheets", "presentations"] as const)(
	"%s app edits apply immediately and the person's edits stage until approval",
	async (binding) => {
		const own = await newWorkspaceScope();
		const { ws, run, chatEvents, decide } = workspaceChat(own);
		const id = "typed-output";
		const revisionId = "typed-r1";
		const body = await storeOutputFixture(
			own,
			binding === "sheets"
				? { kind: "sheet", columns: ["A"], rows: [[1]] }
				: {
						kind: "presentation",
						slides: [{ title: "Before", bullets: [] }],
					},
		);
		await ws.outputQuery(own, { op: "initialize" });
		await createOutputFixture(ws, own, {
			id,
			revisionId,
			title: binding,
			kind: binding === "sheets" ? "sheet" : "presentation",
			body,
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		});
		const edit = (value: string) => {
			const slide = { title: value, bullets: [] };
			const input =
				binding === "sheets"
					? { startRow: 0, startColumn: 0, cells: [[value]] }
					: { ops: [{ op: "replace", index: 0, slide }] };
			return `export default async env => {
				const file = await env.${binding}.read({ outputId: "${id}" });
				await env.${binding}.edit({ outputId: file.id, expectedRevision: file.revision, ...${JSON.stringify(input)} });
				return env.${binding}.read({ outputId: file.id });
			}`;
		};
		const current = async () =>
			(await readOutput(ws, own, id))?.currentRevisionId;
		const app = await run(
			"Edit the gadget output",
			edit("Applied gadget edit"),
			{ fromAppId: "notes" },
		);
		const appEvents = await chatEvents(app.conversationId);
		expect(firstOfType(appEvents, "approval.requested")?.automatic).toBe(true);
		expectMatch(appEvents, { type: "approval.executed", status: "applied" });
		const saved = await current();
		expect(saved).not.toBe(revisionId);
		const records = (
			await ws.readChangeRecords(own, { resource: "output" })
		).filter((record) => record.operation === "edit");
		expect(records.at(-1)).toMatchObject({
			outcome: "applied",
			before: { revisionId },
			after: { revisionId: saved },
		});
		await ws.retryProjections(own);
		const { results } = await fixtureSql(
			"SELECT summary FROM workspace_feed_ledger WHERE workspace_id = ? AND change_record_id LIKE 'workspace-event:%'",
			own.workspaceId,
		).all<{ summary: string }>();
		const operations = results.map(
			(row) => JSON.parse(row.summary).action.operation,
		);
		expect(operations).toContain("approval.automatic");
		expect(operations).not.toContain("approval.requested");

		const person = await run("Edit it again", edit("Staged gadget edit"));
		const events = () => chatEvents(person.conversationId);
		const staged = firstOfType(await events(), "approval.requested");
		expect(staged?.staged).toMatchObject({
			kind: "output",
			...(binding === "sheets"
				? {
						sheet: {
							changes: [
								{
									kind: "cell",
									cell: "A1",
									before: "Applied gadget edit",
									after: "Staged gadget edit",
								},
							],
						},
					}
				: { diff: { added: ["Staged gadget edit"] } }),
		});
		expect(await toolResults(ws, own, person.conversationId)).toContain(
			"Staged gadget edit",
		);
		expect(await current()).toBe(saved);
		expect(await decide(staged!.approvalId)).toEqual({ applied: true });
		expectMatch(await events(), {
			type: "approval.executed",
			status: "applied",
			output: { outputId: id, revision: 3 },
		});
	},
);

test.each([
	{ mode: "auto", actorKind: "user", publish: true },
	{ mode: "ask_for_changes", actorKind: "user", publish: false },
	{ mode: "auto", actorKind: "user", fromAppId: "editable", publish: false },
	{ mode: "auto", actorKind: "service", publish: false },
	{ mode: "auto", actorKind: "tedi", publish: false },
	{ mode: "auto", actorKind: "user", shared: true, publish: true },
	{
		mode: "auto",
		actorKind: "user",
		shared: true,
		lowered: true,
		publish: false,
	},
	{ mode: "read_only", actorKind: "user", publish: false },
] as const)(
	"app draft publication follows the sender and approval mode: %j",
	async (scenario) => {
		const own = { ...scope, workspaceId: crypto.randomUUID() };
		const appId = crypto.randomUUID();
		await seedEditableApp(own, appId);
		if (!("shared" in scenario)) await privateTo(own, "u1");
		if ("lowered" in scenario)
			await fixtureSql(
				"UPDATE os_workspaces SET highest_approval_mode = 'ask_for_changes' WHERE id = ?",
				own.workspaceId,
			).run();
		const ws = workspace(own);
		await seedWorkspaceApprovalPreference(ws, scenario.mode);
		await ws.scriptModel(own, [
			{
				code: `export default async env => {
		if (${scenario.mode === "read_only"}) return env.apps.publishDraft({appId:"${appId}",proposalId:"${appId}",expectedSequence:0,rationale:"Publish the app"});
		const file = await env.apps.readFile({appId:"${appId}",path:"client.js"});
		const draft = await env.apps.writeFile({appId:"${appId}",path:"client.js",expectedRevisionId:file.revisionId,content:"export default () => 'After';"});
		return env.apps.publishDraft({appId:"${appId}",proposalId:draft.proposalId,expectedSequence:draft.sequence,rationale:"Updated the screen"});
	}`,
			},
		]);
		const started = await ws.sendTurn(own, {
			actorId: scenario.actorKind === "tedi" ? "tedi1" : "u1",
			actorKind: scenario.actorKind,
			text: "Update and publish the app",
			...("fromAppId" in scenario ? { fromAppId: appId } : {}),
		});
		await ws.awaitTurn(own, started.turnId, 20000);
		const events = await conversationEvents(ws, own, started.conversationId);
		if (scenario.actorKind === "service") {
			await runInDurableObject(ws, async (instance, ctx) => {
				// Check the recorded sender even when policy says a person sent it.
				const publish = withWorkspaceCoreStore(testEnv, ctx, () =>
					(instance as unknown as WorkspaceDO)["svc"].dataPorts
						.tenantDataPort(own, "service", started, {
							mode: "auto",
							personSent: true,
							shared: false,
						})
						.publishAppDraft({
							appId,
							proposalId: crypto.randomUUID(),
							expectedSequence: 0,
							rationale: "Update the screen",
						}),
				);
				await expect(publish).rejects.toThrow(
					"Only a person's own message can publish an app draft without asking.",
				);
			});
		}
		const publishes = await runInDurableObject(
			ws,
			async (_instance, state) =>
				(await state.storage.get<unknown[]>("test:appDraftPublishes")) ?? [],
		);
		expect(publishes).toHaveLength(scenario.publish ? 1 : 0);
		if (scenario.publish)
			expect(publishes[0]).toMatchObject({
				userId: "u1",
				conversationId: started.conversationId,
				turnId: started.turnId,
				expectedSequence: 0,
			});
		expect(ofType(events, "approval.requested")).toHaveLength(0);
		expect(ofType(events, "app_draft.staged")).toHaveLength(
			scenario.mode === "read_only" ? 0 : scenario.publish ? 1 : 2,
		);
		const failed = events.filter(
			(event) => event.type === "step.finished" && event.status === "error",
		);
		if (scenario.mode === "read_only")
			expect(JSON.stringify(events)).toContain("Read only");
		// A draft left waiting on its card is not a failed step.
		else expect(failed).toHaveLength(0);
		if (!scenario.publish && scenario.mode !== "read_only") {
			expect(JSON.stringify(events)).toContain(
				"Waiting for review on its card",
			);
			const staged = ofType(events, "app_draft.staged").at(-1)?.draft;
			expect(staged?.summary).toBe("Updated the screen");
			// The Code tab reads the same sentence from the draft itself.
			expect(
				await fixtureSql(
					"SELECT summary FROM os_collaboration_proposals WHERE id = ?",
					staged!.proposalId,
				).first(),
			).toEqual({ summary: "Updated the screen" });
		}
	},
);

test.each([
	{ mode: "auto", actorKind: "user", generated: true },
	{ mode: "ask_for_changes", actorKind: "user", generated: false },
	{ mode: "read_only", actorKind: "user", generated: false },
	{ mode: "auto", actorKind: "tedi", generated: false },
] as const)(
	"picture generation runs as the sender and follows the approval mode: %j",
	async (scenario) => {
		const own = { ...scope, workspaceId: crypto.randomUUID() };
		const ws = workspace(own);
		await seedOutputs(ws, own);
		await privateTo(own, "u1");
		await seedWorkspaceApprovalPreference(ws, scenario.mode);
		await ws.scriptModel(own, [
			{
				code: `export default env => env.outputs.generateImage({prompt:"A red bicycle by a canal",title:"Bicycle"})`,
			},
		]);
		const started = await ws.sendTurn(own, {
			actorId: scenario.actorKind === "tedi" ? "tedi1" : "u1",
			actorKind: scenario.actorKind,
			text: "Make a picture of a red bicycle",
		});
		await ws.awaitTurn(own, started.turnId, 20000);
		const events = await conversationEvents(ws, own, started.conversationId);
		const generations = await runInDurableObject(
			ws,
			async (_instance, state) =>
				(await state.storage.get<unknown[]>("test:imageGenerations")) ?? [],
		);
		expect(generations).toEqual(
			scenario.generated
				? [
						{
							organizationId: own.organizationId,
							workspaceId: own.workspaceId,
							conversationId: started.conversationId,
							turnId: started.turnId,
							userId: "u1",
							title: "Bicycle",
							prompt: "A red bicycle by a canal",
						},
					]
				: [],
		);
		// The asking mode, and a turn no person sent, wait for a person first.
		expect(ofType(events, "approval.requested")).toHaveLength(
			scenario.mode === "ask_for_changes" || scenario.actorKind === "tedi"
				? 1
				: 0,
		);
		if (scenario.mode === "read_only")
			expect(JSON.stringify(events)).toContain("Read only");
	},
);

test("picture generation refuses parallel calls and caps paid attempts across code runs", async () => {
	const own = { ...scope, workspaceId: crypto.randomUUID() };
	const ws = workspace(own);
	await seedOutputs(ws, own);
	await privateTo(own, "u1");
	await seedWorkspaceApprovalPreference(ws, "auto");
	const generate = (title: string) =>
		`env.outputs.generateImage({ prompt: "A picture for this record", title: ${JSON.stringify(title)} })`;
	await ws.scriptModel(own, [
		{
			code: `export default env => Promise.allSettled(Array.from({ length: 8 }, () => ${generate("Burst")}))`,
		},
		{ code: `export default env => ${generate("Provider failure")}` },
		{ code: `export default env => ${generate("Third attempt")}` },
		{ code: `export default env => ${generate("Over the limit")}` },
		{ text: "Two pictures are ready." },
	]);
	const sender = { actorId: "u1", actorKind: "user" } as const;
	const first = await ws.sendTurn(own, {
		...sender,
		text: "Make the pictures",
	});
	await expectFinished(ws, own, first.turnId);

	const events = await conversationEvents(ws, own, first.conversationId);
	const errors = ofType(events, "step.finished").map(
		(event) => event.detail ?? event.error,
	);
	expect(
		errors.filter((error) => error?.includes("already being generated")),
	).toHaveLength(7);
	expect(errors).toEqual(
		expect.arrayContaining([
			expect.stringContaining("Fixture image provider failed"),
			expect.stringContaining("limit of 3 picture generation attempts"),
		]),
	);

	await ws.scriptModel(own, [
		{ code: `export default env => ${generate("Next turn")}` },
		{ text: "The next picture is ready." },
	]);
	const next = await ws.sendTurn(own, {
		...sender,
		conversationId: first.conversationId,
		text: "Continue with the remaining pictures",
	});
	await expectFinished(ws, own, next.turnId);
	const calls = await runInDurableObject(ws, async (_instance, state) =>
		state.storage.get<Array<{ title: string; turnId: string }>>(
			"test:imageGenerations",
		),
	);
	expect(calls?.map(({ title, turnId }) => ({ title, turnId }))).toEqual([
		{ title: "Burst", turnId: first.turnId },
		{ title: "Provider failure", turnId: first.turnId },
		{ title: "Third attempt", turnId: first.turnId },
		{ title: "Next turn", turnId: next.turnId },
	]);
});

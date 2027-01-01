import * as coreStore from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { workspaceSessionAccess } from "../../services/os-workspace-session-access";
import {
	osWorkspaceAccessEdges,
	osWorkspaces,
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
	workspaceOutputIndex,
} from "@tedix/db/schema-pg/tables/workspaces";
import { savePushConfig } from "@tedix/db/queries/web-push";
import {
	getWorkspaceReadMarker,
	saveWorkspaceReadMarker,
} from "@tedix/db/queries/workspace-unread";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { apiKeyContext, userContext } from "../test-context";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import {
	inviteMember,
	acceptInvite,
} from "@tedix/db/queries/organization-members";
import { workspaceChatAttention } from "./workspace-chat-attention";
import { workspaceUnreadRouter } from "./workspace-unread";

const WS = "00000000-0000-4000-8000-0000000000a1";
const PRIVATE = "00000000-0000-4000-8000-0000000000a2";
const SECOND = "00000000-0000-4000-8000-0000000000a3";
const FILE = "00000000-0000-4000-8000-0000000000f1";
const reader = { organizationId: "org-a", userId: "person-a" };

async function setup(onQuery?: (sql: string) => void) {
	const { db, url } = await migratedCoreFixture(onQuery);
	const bindings = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as CloudflareEnv;
	await seedCoreOrganizations(db, reader.organizationId);
	if (onQuery) {
		const open = vi.spyOn(coreStore, "createCoreStore").mockResolvedValue({
			db,
			close: async () => {},
		});
		onTestFinished(() => open.mockRestore());
	}
	const addWorkspace = (id: string, name: string, ownerUserId?: string) =>
		db.insert(osWorkspaces).values({
			id,
			name,
			organizationId: reader.organizationId,
			...(ownerUserId && { visibility: "private", ownerUserId }),
			createdByKind: "user",
			createdById: ownerUserId ?? reader.userId,
			createdAt: "2026-11-12T09:00:00.000Z",
			updatedAt: "2026-11-12T09:00:00.000Z",
		});
	await addWorkspace(WS, "Launch");
	const addFile = (workspaceId: string, outputId: string) =>
		db.insert(workspaceOutputIndex).values({
			id: `${outputId}:1`,
			organizationId: "org-a",
			workspaceId,
			outputId,
			revision: 1,
			revisionId: `rev-${outputId}`,
			isCurrent: 1,
			outputKind: "document",
			title: "Launch plan",
			status: "active",
			outputCreatedByKind: "user",
			outputCreatedById: "person-b",
			outputCreatedAt: "t",
			revisionCreatedByKind: "user",
			revisionCreatedById: "person-b",
			revisionCreatedAt: "t",
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			updatedAt: "t",
		});
	const client = (
		userId = reader.userId,
		organizationId = reader.organizationId,
	) =>
		createRouterClient(workspaceUnreadRouter, {
			context: userContext({
				db,
				env: bindings,
				organizationId,
				userId,
				sub: userId,
				permissions: ["os:read"],
			}),
			interceptors: [workspaceTestRequest],
		});
	const seedMarker = (workspaceId = WS, seq = 0) =>
		saveWorkspaceReadMarker(db, reader, workspaceId, {
			floor: seq,
			chat: seq,
			chats: {},
			files: {},
		});
	let seq = 0;
	const event = async (
		workspaceId: string,
		row: {
			kind: "output" | "run";
			actorId: string;
			actorKind?: "user" | "tedi";
			entityId?: string;
			operation?: string;
			outcome?: "not_applied";
			conversationId?: string;
			quiet?: true;
		},
	) => {
		seq += 1;
		const shared = {
			id: `${workspaceId}:${seq}`,
			organizationId: "org-a",
			workspaceId,
			seq,
			kind: row.kind,
			entityId: row.entityId ?? `turn-${seq}`,
			revision: 1,
			actorKind: row.actorKind ?? ("user" as const),
			actorId: row.actorId,
			changeRecordId: `record-${seq}`,
		};
		const at = new Date(Date.UTC(2026, 10, 12, 10, 0, seq)).toISOString();
		await db.insert(workspaceFeedLedger).values({
			...shared,
			summary: JSON.stringify(
				row.kind === "run"
					? {
							conversationId: row.conversationId ?? "chat-1",
							quiet: row.quiet,
							action: {
								resource: "conversation",
								operation: row.operation ?? "turn.started",
								outcome: row.outcome ?? "applied",
								surface: "workspace_object",
								traceId: shared.entityId,
							},
						}
					: {},
			),
			at,
		});
		await db.insert(workspaceActivity).values({
			...shared,
			title: row.kind === "output" ? "Plan" : null,
			occurredAt: at,
			appliedAt: at,
		});
		await db
			.insert(workspaceFeedCursors)
			.values({
				workspaceId,
				organizationId: "org-a",
				lastSeq: seq,
				appliedAt: at,
				lastEventAt: at,
			})
			.onConflictDoUpdate({
				target: workspaceFeedCursors.workspaceId,
				set: { lastSeq: seq },
			});
	};
	const follow = () =>
		client().setChatNotifications({
			workspaceId: WS,
			conversationId: "chat-1",
			on: true,
		});
	return {
		addFile,
		addWorkspace,
		bindings,
		client,
		db,
		event,
		follow,
		seedMarker,
	};
}

describe("workspace unread API", () => {
	it("shows the named join only to the inviter until they mark Team as read", async () => {
		const { client, db } = await setup();
		const invite = await inviteMember(
			db,
			reader.organizationId,
			"sam@example.test",
			"viewer",
			reader.userId,
		);
		await acceptInvite(db, invite.id, "sam", { name: "Sam Lee" });
		const other = client("another-person");
		expect((await other.list({})).total).toBe(0);
		await other.markAllRead({ only: "team" });
		const inbox = client();
		expect(await inbox.list({})).toMatchObject({
			total: 1,
			memberJoins: [
				{ title: "Sam Lee", kind: "member_joined", path: "/team?tab=members" },
			],
		});
		await inbox.markAllRead({ only: "team" });
		expect((await inbox.summary({})).total).toBe(0);
	});
	it("marks all moved workspace read markers in one batch and skips a no-op retry", async () => {
		// Observe batching on the same real Postgres client used by the request.
		const { addFile, addWorkspace, client, db, event, seedMarker } =
			await setup(() => {});
		await addWorkspace(SECOND, "Second workspace");
		for (const id of [WS, SECOND, "no-activity"]) await seedMarker(id);
		for (const id of [WS, SECOND]) {
			await addFile(id, id);
			await event(id, { kind: "output", actorId: "person-b", entityId: id });
		}
		const caller = client();
		expect((await caller.summary({})).total).toBe(2);
		const batch = vi.spyOn(db, "batch");

		await caller.markAllRead({});
		expect(batch).toHaveBeenCalledTimes(1);
		expect(batch.mock.calls[0]?.[0]).toHaveLength(2);
		expect(await getWorkspaceReadMarker(db, reader, WS)).toMatchObject({
			floor: 1,
		});
		expect(await getWorkspaceReadMarker(db, reader, SECOND)).toMatchObject({
			floor: 2,
		});
		expect(
			await getWorkspaceReadMarker(db, reader, "no-activity"),
		).toMatchObject({ floor: 0 });
		await caller.markAllRead({});
		expect(batch).toHaveBeenCalledTimes(1);
		expect((await caller.summary({})).total).toBe(0);
	});

	it("marks only the routine updates from the Inbox click, even in a mixed chat", async () => {
		const { addFile, client, db, seedMarker, event, follow } = await setup();
		await seedMarker();
		await follow();
		await addFile(WS, FILE);
		const inbox = client();
		const message = () => event(WS, { kind: "run", actorId: "person-b" });
		const file = () =>
			event(WS, { kind: "output", actorId: "person-b", entityId: FILE });
		await file();
		await file();
		await message();
		await event(WS, {
			kind: "run",
			actorId: "tedi-1",
			actorKind: "tedi",
			operation: "turn.finished",
			outcome: "not_applied",
		});
		const {
			groups: [group],
		} = await inbox.list({});
		const updates = group!.items.map(({ id, kind, occurredAt }) => ({
			workspaceId: WS,
			id,
			kind,
			occurredAt,
		}));
		expect(updates.map(({ kind }) => kind)).toEqual([
			"agent_stopped",
			"message",
			"file",
		]);
		await message();
		await inbox.markInboxUpdatesRead({ updates });
		await inbox.markInboxUpdatesRead({ updates });
		expect((await getWorkspaceReadMarker(db, reader, WS))?.inboxReads).toEqual({
			"3": 3,
			[`file:${FILE}`]: 2,
		});
		expect((await inbox.list({})).groups[0]?.items).toMatchObject([
			{ id: "5", kind: "message" },
			{ id: "4", kind: "agent_stopped" },
		]);
		await file();
		expect((await inbox.list({})).groups[0]?.items).toMatchObject([
			{ id: "6", kind: "file" },
			{ id: "5", kind: "message" },
			{ id: "4", kind: "agent_stopped" },
		]);
	});

	it("lists 200 workspaces within five Postgres statements and denies revoked list and open access", async () => {
		let statements = 0;
		const { addWorkspace, bindings, db, client } = await setup(() => {
			statements++;
		});
		const ids = Array.from(
			{ length: 200 },
			(_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		);
		for (const id of ids) await addWorkspace(id, `Workspace ${id}`, "person-b");
		await db.insert(osWorkspaceAccessEdges).values(
			ids.map((id) => ({
				id: `edge-${id}`,
				organizationId: reader.organizationId,
				workspaceId: id,
				targetUserId: reader.userId,
				edgeKey: "user:person-b",
				kind: "user",
				sharerUserId: "person-b",
				role: "build",
			})),
		);
		const entries = ids.map((workspaceId, index) => ({
			workspaceId,
			conversationId: `chat-${workspaceId}`,
			title: "Current title",
			lastMessageAt: new Date(
				Date.UTC(2026, 10, 21, 10, 0, -index),
			).toISOString(),
		}));
		const listPersonChats = vi.fn(async () => entries);
		const workerBindings = env as unknown as { WORKSPACE_RUNTIME?: unknown };
		const previous = workerBindings.WORKSPACE_RUNTIME;
		onTestFinished(() => {
			workerBindings.WORKSPACE_RUNTIME = previous;
		});
		workerBindings.WORKSPACE_RUNTIME = {
			listPersonChats,
			forgetPersonChatWorkspace: async () => {},
		};
		const caller = client();
		const before = statements;
		const started = performance.now();
		const recent = () => caller.recentChats({ limit: 100 });
		const { chats } = await recent();
		expect(performance.now() - started).toBeLessThan(1000);
		expect(statements - before).toBeLessThanOrEqual(5);
		expect(listPersonChats).toHaveBeenCalledTimes(1);
		expect(chats).toHaveLength(100);
		expect(chats[0]?.workspaceId).toBe(ids[0]);
		const firstId = ids[0]!;
		const open = () =>
			withCoreStore(bindings, async () =>
				(
					await workspaceSessionAccess(
						new Request("https://api.test/internal/workspace-session-access", {
							method: "POST",
							body: JSON.stringify({
								workspaceId: firstId,
								userIds: ["person-a"],
							}),
						}),
						bindings,
					)
				).json(),
			);
		expect(await open()).toEqual({ roles: { "person-a": "build" } });
		await db
			.delete(osWorkspaceAccessEdges)
			.where(eq(osWorkspaceAccessEdges.workspaceId, firstId));
		expect((await recent()).chats.map((row) => row.workspaceId)).not.toContain(
			ids[0],
		);
		expect(await open()).toEqual({ roles: { "person-a": null } });
	});

	it("shows pending chat approvals after marking read and never reads an inaccessible workspace", async () => {
		const { addWorkspace, client, seedMarker, event } = await setup();
		await addWorkspace(SECOND, "Design", reader.userId);
		await addWorkspace(PRIVATE, "Private", "person-b");
		await seedMarker(SECOND);
		await event(SECOND, {
			kind: "run",
			actorId: "tedi-1",
			actorKind: "tedi",
			operation: "approval.requested",
		});
		const approval = {
			conversationId: "chat-1",
			conversationTitle: "Release checklist",
			approvalId: "approval-1",
			title: "New Work Item “Review onboarding”",
			at: "2026-11-12T10:00:01.000Z",
			count: 1,
		};
		const readApprovals = vi.fn(async () => [approval]);
		const workerBindings = env as unknown as { WORKSPACE_RUNTIME?: unknown };
		const previous = workerBindings.WORKSPACE_RUNTIME;
		onTestFinished(() => {
			workerBindings.WORKSPACE_RUNTIME = previous;
		});
		const workspaces = [SECOND, PRIVATE];
		workerBindings.WORKSPACE_RUNTIME = {
			listPersonChatWorkspaces: async () => workspaces,
			personChatApprovals: readApprovals,
		};
		const caller = client();
		await caller.markAllRead({});
		expect((await caller.list({})).groups).toEqual([]);
		expect(await caller.chatApprovals({})).toEqual({
			partial: false,
			chats: [{ ...approval, workspaceId: SECOND, workspaceName: "Design" }],
		});
		expect(readApprovals.mock.calls).toEqual([
			[
				{ workspaceId: SECOND, organizationId: reader.organizationId },
				reader.userId,
			],
		]);
		const unavailable = "00000000-0000-4000-8000-0000000000a4";
		await addWorkspace(unavailable, "Unavailable", reader.userId);
		workspaces.unshift(unavailable);
		readApprovals.mockRejectedValueOnce(new Error("Workspace unavailable"));
		expect(await caller.chatApprovals({})).toEqual({
			partial: true,
			chats: [{ ...approval, workspaceId: SECOND, workspaceName: "Design" }],
		});
	});

	it("counts later chat replies but not the synthetic task launch or a deleted chat", async () => {
		const { client, event, seedMarker } = await setup();
		await seedMarker();
		for (const conversationId of ["chat-1", "chat-gone"]) {
			await client().setChatNotifications({
				workspaceId: WS,
				conversationId,
				on: true,
			});
			await event(WS, {
				kind: "run",
				actorId: "tedi-1",
				actorKind: "tedi",
				operation: "turn.finished",
				conversationId,
			});
		}
		// An unchanged result of a task that reports only changes is not unread.
		await client().setChatNotifications({
			workspaceId: WS,
			conversationId: "chat-quiet",
			on: true,
		});
		await event(WS, {
			kind: "run",
			actorId: "tedi-1",
			actorKind: "tedi",
			operation: "turn.finished",
			conversationId: "chat-quiet",
			quiet: true,
		});
		for (const operation of ["turn.started", "turn.finished"]) {
			await event(WS, {
				kind: "run",
				actorId: "tedi-1",
				actorKind: "tedi",
				conversationId: "chat-1",
				entityId: "task-launch",
				operation,
			});
		}
		const workerBindings = env as unknown as { WORKSPACE_RUNTIME?: unknown };
		const previous = workerBindings.WORKSPACE_RUNTIME;
		onTestFinished(() => {
			workerBindings.WORKSPACE_RUNTIME = previous;
		});
		workerBindings.WORKSPACE_RUNTIME = {
			conversationTitles: async () => [
				{ id: "chat-1", title: "Launch day", taskLaunchTurnId: "task-launch" },
			],
		};
		const caller = client();
		expect((await caller.summary({})).total).toBe(1);
		expect((await caller.list({})).groups[0]?.items).toMatchObject([
			{ kind: "agent_reply", title: "Launch day" },
		]);
		const state = await caller.workspace({ workspaceId: WS });
		expect(state.conversations.map((chat) => chat.conversationId)).toEqual([
			"chat-1",
		]);
	});

	it("keeps decision events for toasts while muting unread notices until the mute ends", async () => {
		const { addFile, client, db, event, follow, seedMarker } = await setup();
		await seedMarker();
		const colleague = client("person-c");
		await colleague.markRead({ workspaceId: WS, target: { type: "visit" } });
		await follow();
		await event(WS, { kind: "run", actorId: "person-b" });
		await addFile(WS, FILE);
		await event(WS, { kind: "output", actorId: "person-b", entityId: FILE });

		const mute = (until?: string) =>
			savePushConfig(db, reader, "preferences", {
				mutedProjectIds: [],
				mutedWorkspaceIds: [WS],
				...(until ? { mutedWorkspaceUntil: { [WS]: until } } : {}),
			});
		const caller = client();
		await mute(new Date(Date.now() + 60 * 60_000).toISOString());
		expect((await caller.summary({})).total).toBe(0);

		await event(WS, {
			kind: "run",
			actorId: "tedi-1",
			actorKind: "tedi",
			operation: "approval.requested",
		});
		expect(await caller.summary({})).toMatchObject({
			total: 0,
			workspaces: [{ chat: 1, files: 0 }],
		});
		expect((await caller.list({})).groups[0]?.items).toMatchObject([
			{ kind: "needs_decision", conversationId: "chat-1" },
		]);
		expect((await colleague.summary({})).total).toBe(1);
		// The workspace itself still shows what is unread inside it.
		expect(await caller.workspace({ workspaceId: WS })).toMatchObject({
			chat: 2,
			files: 1,
		});

		await mute(new Date(Date.now() - 1_000).toISOString());
		expect((await caller.summary({})).total).toBe(2);
		await mute();
		expect((await caller.summary({})).total).toBe(0);
	});

	it("keeps unread totals aligned as a file is edited, hidden, archived and deleted", async () => {
		const { addFile, client, db, event, follow, seedMarker } = await setup();
		await seedMarker();
		await follow();
		await event(WS, { kind: "output", actorId: "person-b", entityId: FILE });
		await event(WS, { kind: "run", actorId: "person-b" });
		await event(WS, {
			kind: "run",
			actorId: "tedi-1",
			actorKind: "tedi",
			operation: "approval.requested",
		});
		const expectTotals = async (total: number) => {
			const caller = client();
			expect(await caller.summary({})).toMatchObject({ total });
			const list = await caller.list({});
			expect(list.total).toBe(total);
			return list;
		};
		// No current index row: the file cannot be verified, so it is left out.
		expect((await expectTotals(1)).groups[0]?.items).toMatchObject([
			{ kind: "needs_decision" },
			{ kind: "message" },
		]);
		await addFile(WS, FILE);
		await event(WS, { kind: "output", actorId: "person-b", entityId: FILE });
		expect((await expectTotals(2)).groups).toMatchObject([
			{
				workspaceId: WS,
				workspaceName: "Launch",
				items: [
					{ kind: "file", outputId: FILE, title: "Launch plan" },
					{ kind: "needs_decision", conversationId: "chat-1" },
					{ kind: "message", conversationId: "chat-1" },
				],
			},
		]);
		const disposableFile = eq(workspaceOutputIndex.outputId, FILE);
		await db
			.update(workspaceOutputIndex)
			.set({ accessEnvelope: null })
			.where(disposableFile);
		expect(JSON.stringify(await expectTotals(1))).not.toContain(FILE);
		expect(await client().workspace({ workspaceId: WS })).toMatchObject({
			files: 0,
			fileIds: [],
		});
		await db
			.update(workspaceOutputIndex)
			.set({
				status: "archived",
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			})
			.where(disposableFile);
		expect(JSON.stringify(await expectTotals(1))).not.toContain(FILE);
		await db.delete(workspaceOutputIndex).where(disposableFile);
		expect(JSON.stringify(await expectTotals(1))).not.toContain(FILE);
	});

	it("labels both reads partial when the file scan is capped, even with no readable notices", async () => {
		const { client, event, seedMarker } = await setup();
		await seedMarker();
		for (let i = 0; i < 31; i++)
			await event(WS, { kind: "output", actorId: "person-b" });
		expect(await client().summary({})).toEqual({
			total: 0,
			partial: true,
			workspaces: [],
		});
		expect(await client().list({})).toEqual({
			total: 0,
			partial: true,
			groups: [],
		});
	});

	it("follows one accessible file even while its workspace is muted", async () => {
		const { addFile, addWorkspace, bindings, client, db, event } =
			await setup();
		await addFile(WS, FILE);
		await event(WS, { kind: "output", actorId: "person-b", entityId: FILE });
		await db.insert(organizationMembers).values({
			id: "member-c",
			organizationId: reader.organizationId,
			userId: "person-c",
			email: "person-c@example.test",
			role: "member",
			status: "active",
			kind: "human",
		});
		const colleague = client("person-c");
		const target = { type: "file", id: FILE, workspaceId: WS } as const;
		const choice = (value: "follow" | "mute" | "default") =>
			colleague.setResourceNews({ target, choice: value });
		expect(await colleague.resourceNews(target)).toMatchObject({
			getsUpdates: false,
		});
		expect(await choice("follow")).toEqual({
			choice: "follow",
			getsUpdates: true,
		});
		expect((await colleague.summary({})).total).toBe(0);
		await event(WS, { kind: "output", actorId: "person-b", entityId: FILE });
		const otherFile = "00000000-0000-4000-8000-0000000000f2";
		await addFile(WS, otherFile);
		await event(WS, {
			kind: "output",
			actorId: "person-b",
			entityId: otherFile,
		});
		expect((await colleague.summary({})).total).toBe(1);
		await savePushConfig(db, { ...reader, userId: "person-c" }, "preferences", {
			mutedProjectIds: [],
			mutedWorkspaceIds: [WS],
		});
		expect((await colleague.list({})).groups[0]?.items).toMatchObject([
			{ outputId: FILE, title: "Launch plan" },
		]);
		await choice("mute");
		expect((await colleague.summary({})).total).toBe(0);
		expect(await choice("default")).toEqual({
			choice: "default",
			getsUpdates: false,
		});
		await expect(
			colleague.setResourceNews({
				target: { ...target, workspaceId: SECOND },
				choice: "follow",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await addWorkspace(PRIVATE, "Private chat", "person-c");
		const chat = (
			action: Parameters<typeof workspaceChatAttention>[1]["action"],
		) =>
			withCoreStore(bindings, () =>
				workspaceChatAttention(
					bindings,
					{
						organizationId: reader.organizationId,
						workspaceId: PRIVATE,
						senderSubject: "person-c",
						action,
					},
					() => {},
				),
			);
		await expect(
			chat({ type: "set_resource_news", target, choice: "follow" }),
		).resolves.toEqual({ choice: "follow", getsUpdates: true });
		expect(await colleague.resourceNews(target)).toEqual({
			choice: "follow",
			getsUpdates: true,
		});
		const kind = { type: "inbox_kind", kind: "task_comment" } as const;
		await chat({ type: "set_resource_news", target: kind, choice: "mute" });
		expect(await colleague.resourceNews(kind)).toEqual({
			choice: "mute",
			getsUpdates: false,
		});
	});

	it("starts chat notifications when a person takes part", async () => {
		const { client, event } = await setup();
		const caller = client();
		const visit = () =>
			caller.markRead({ workspaceId: WS, target: { type: "visit" } });
		await visit();
		const agent = (operation: string, conversationId = "chat-1") =>
			event(WS, {
				kind: "run",
				actorId: "tedi-1",
				actorKind: "tedi",
				operation,
				conversationId,
			});
		await event(WS, { kind: "run", actorId: "person-b" });
		await agent("turn.finished");
		await agent("approval.automatic");
		expect((await caller.summary({})).total).toBe(0);

		await event(WS, { kind: "run", actorId: "person-a" });
		expect(await visit()).toMatchObject({
			chat: 2,
			notifyingConversationIds: ["chat-1"],
		});
		await agent("turn.finished");
		await agent("turn.finished", "chat-2");
		expect((await caller.summary({})).total).toBe(3);
	});

	it("finds the first unread message in a previously joined chat and ignores stale reads", async () => {
		const { client, event, seedMarker } = await setup();
		await event(WS, { kind: "run", actorId: "person-a" });
		await seedMarker(WS, 1);
		await event(WS, {
			kind: "run",
			actorId: "person-b",
			entityId: "first-unread",
		});
		await event(WS, {
			kind: "run",
			actorId: "person-b",
			conversationId: "chat-2",
		});
		await event(WS, { kind: "run", actorId: "person-b" });
		const caller = client();
		expect(await caller.workspace({ workspaceId: WS })).toMatchObject({
			conversations: [
				{
					conversationId: "chat-1",
					count: 2,
					position: 4,
					firstUnread: { turnId: "first-unread", part: "message" },
				},
			],
			notifyingConversationIds: ["chat-1"],
		});
		const readChatThrough = (position: number) =>
			caller.markRead({
				workspaceId: WS,
				target: { type: "chat", conversationId: "chat-1", position },
			});
		await readChatThrough(4);
		await readChatThrough(2);
		expect((await caller.workspace({ workspaceId: WS })).chat).toBe(0);
	});

	it("rejects unread reads when the workspace lookup fails unexpectedly", async () => {
		const failure = new Error("Workspace lookup timed out");
		const { client, event, seedMarker } = await setup((sql) => {
			if (sql.includes('from "os_workspaces"')) throw failure;
		});
		await seedMarker();
		await event(WS, { kind: "output", actorId: "person-b" });

		await expect(client().summary({})).rejects.toBe(failure);
	});

	it("hides inaccessible unread state and refuses machine callers", async () => {
		const { addFile, addWorkspace, client, db, event, seedMarker } =
			await setup();
		await addWorkspace(PRIVATE, "Private notes", "person-b");
		await expect(
			client().markRead({ workspaceId: PRIVATE, target: { type: "all" } }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const id of [WS, PRIVATE]) {
			await seedMarker(id);
			await addFile(id, id);
			await event(id, { kind: "output", actorId: "person-b", entityId: id });
		}
		expect((await client().summary({})).workspaces).toMatchObject([
			{ workspaceId: WS },
		]);
		const share = {
			id: "edge-private",
			organizationId: reader.organizationId,
			workspaceId: PRIVATE,
			targetUserId: reader.userId,
			edgeKey: "user:person-b",
			kind: "user" as const,
			sharerUserId: "person-b",
		};
		await db.insert(osWorkspaceAccessEdges).values({ ...share, role: "build" });
		expect((await client().list({})).groups).toHaveLength(2);
		await db
			.update(osWorkspaceAccessEdges)
			.set({ role: "use" })
			.where(eq(osWorkspaceAccessEdges.id, share.id));
		expect((await client().list({})).groups).toHaveLength(1);
		await db
			.delete(osWorkspaceAccessEdges)
			.where(eq(osWorkspaceAccessEdges.id, share.id));
		expect((await client().list({})).groups).toHaveLength(1);
		const foreign = client(reader.userId, "org-b");
		expect((await foreign.summary({})).total).toBe(0);
		await expect(foreign.workspace({ workspaceId: WS })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const machine = createRouterClient(workspaceUnreadRouter, {
			context: apiKeyContext({ db, scopes: ["apps:read"] }),
		});
		await expect(machine.summary({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("lets only the person in their own private chat workspace change their read state and mutes", async () => {
		const { addWorkspace, bindings, client, db, event, seedMarker } =
			await setup();
		await addWorkspace(PRIVATE, "Mine", reader.userId);
		await addWorkspace(SECOND, "Theirs", "person-b");
		await db.insert(organizationMembers).values({
			id: "member-a",
			organizationId: reader.organizationId,
			userId: reader.userId,
			email: "person-a@example.test",
			role: "member",
			status: "active",
			kind: "human",
		});
		const call = (
			action: Parameters<typeof workspaceChatAttention>[1]["action"],
			from: { workspaceId?: string; senderSubject?: string } = {},
		) =>
			withCoreStore(bindings, () =>
				workspaceChatAttention(
					bindings,
					{
						organizationId: reader.organizationId,
						workspaceId: from.workspaceId ?? PRIVATE,
						senderSubject: from.senderSubject ?? reader.userId,
						action,
					},
					() => {},
				),
			);

		await expect(
			call({ type: "settings" }, { workspaceId: WS }),
		).rejects.toThrow("private workspace");
		await expect(
			call({ type: "settings" }, { senderSubject: "person-b" }),
		).rejects.toThrow("private workspace");
		for (const type of ["mute", "mark_read"] as const)
			await expect(
				call(
					type === "mute"
						? { type, workspaceId: SECOND, muted: true }
						: { type, workspaceId: SECOND },
				),
			).rejects.toThrow("not found");

		await expect(call({ type: "test_notification" })).resolves.toEqual({
			status: "push_disabled",
		});
		await call({ type: "mute", workspaceId: WS, muted: true, hours: 1 });
		await call({ type: "mute", muted: true });
		expect(await call({ type: "settings" })).toMatchObject({
			currentWorkspaceMuted: true,
		});
		await call({ type: "mute", muted: false });
		await expect(
			call({ type: "notifications" }, { workspaceId: WS }),
		).rejects.toThrow("private workspace");
		expect(await call({ type: "notifications" })).toMatchObject({
			groups: expect.any(Array),
			total: expect.any(Number),
		});
		expect(await call({ type: "settings" })).toMatchObject({
			preferences: {
				mutedWorkspaceIds: [WS],
				mutedWorkspaceUntil: { [WS]: expect.any(String) },
			},
		});
		await call({ type: "chat_notifications", chatId: "chat-1", on: true });
		expect(await call({ type: "unread", workspaceId: PRIVATE })).toMatchObject({
			notifyingConversationIds: ["chat-1"],
		});
		await seedMarker(PRIVATE);
		await event(PRIVATE, { kind: "run", actorId: "person-b" });
		const {
			groups: [group],
		} = await client().list({});
		const action = {
			type: "mark_updates_read" as const,
			updates: group!.items.map(({ id, kind, occurredAt }) => ({
				workspaceId: PRIVATE,
				id,
				kind,
				occurredAt,
			})),
		};
		await expect(call(action, { workspaceId: WS })).rejects.toThrow(
			"private workspace",
		);
		expect((await client().list({})).total).toBe(1);
		await expect(call(action)).resolves.toEqual({ ok: true });
		expect((await client().list({})).total).toBe(0);
	});
});

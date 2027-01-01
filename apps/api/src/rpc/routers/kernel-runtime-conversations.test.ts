import {
	kernelConversations,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelConversationGrants,
} from "@tedix/db/schema-pg/tables/kernel";
import "./__tests__/kernel-runtime-work-mocks";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { osWorkspaces } from "@tedix/db/schema-pg/tables/workspaces";
import { describe, expect, it, vi } from "vite-plus/test";
import { ErrorCodes } from "../orpc";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
import { kernelRuntimeTestHooks } from "./kernel-runtime/kernel-test-hooks";
import {
	ORG_ID,
	normalizeKernelConversationInsert,
	normalizeKernelRuntimeEventInsert,
	normalizeKernelRuntimeRunInsert,
	createKernelRuntimeDb,
	createMissingKernelRuntimeTableDb,
	createContext,
	createKernelRuntimeClient,
	grantRow,
} from "./__tests__/kernel-runtime-db";

type ConversationInsert = Parameters<
	typeof normalizeKernelConversationInsert
>[0];

function conversationRow(
	conversationId: string,
	fields: Omit<Partial<ConversationInsert>, "conversationId"> = {},
) {
	return normalizeKernelConversationInsert({
		organizationId: ORG_ID,
		conversationId,
		...fields,
	});
}

function completedMessage(conversationId: string, content: string) {
	const id = `${conversationId}:message`;
	return normalizeKernelRuntimeEventInsert({
		id,
		organizationId: ORG_ID,
		kind: "message.completed",
		conversationId,
		messageId: id,
		payload: { role: "assistant", content },
	});
}

describe("kernel runtime router: conversations", () => {
	it("points an old passage to a visible later message, not internal traffic", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		const conversationId = "home:price";
		const older = "2026-11-01T00:00:00.000Z";
		const newer = "2026-11-02T00:00:00.000Z";
		const internal = "2026-11-03T00:00:00.000Z";
		await db.seed(kernelConversations, [
			conversationRow(conversationId, { lastMessageAt: internal }),
		]);
		await db.seed(kernelRuntimeEvents, [
			{
				...completedMessage(conversationId, "The spring price was €49."),
				createdAt: older,
			},
			{
				...completedMessage(conversationId, "The quote expired."),
				id: "follow-up-event",
				messageId: "follow-up",
				createdAt: newer,
			},
			{
				...completedMessage(conversationId, "Internal assignment."),
				id: "internal-event",
				messageId: "internal-message",
				createdAt: internal,
				payload: {
					content: "Internal assignment.",
					metadata: { source: "kernelRuntime.planAssignmentCompletion" },
				},
			},
		]);
		const hit = await client.listConversations({ search: "spring price" });
		expect(hit.conversations).toMatchObject([
			{
				match: "The spring price was €49.",
				matchMessageId: `${conversationId}:message`,
				newerMessageId: "follow-up",
			},
		]);
		const latest = await client.listConversations({ search: "quote expired" });
		expect(latest.conversations[0]?.matchMessageId).toBe("follow-up");
		expect(latest.conversations[0]).not.toHaveProperty("newerMessageId");
	});

	it("reads an older archived conversation by exact id without paging through newer chats", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(kernelConversations, [
			conversationRow("home:new"),
			conversationRow("home:old-archived", {
				archivedAt: "2026-05-01T00:00:00.000Z",
				lastMessageAt: "2026-01-01T00:00:00.000Z",
			}),
		]);
		const input = {
			conversationId: "home:old-archived",
			limit: 1,
		};
		await expect(
			client.listConversations({ ...input, includeArchived: true }),
		).resolves.toMatchObject({
			conversations: [{ id: input.conversationId, status: "archived" }],
			nextCursor: null,
		});
		const hidden = await client.listConversations(input);
		expect(hidden.conversations).toEqual([]);
		const wrongWorkspace = await client.listConversations({
			...input,
			includeArchived: true,
			workspaceId: "workspace-2",
		});
		expect(wrongWorkspace.conversations).toEqual([]);
	});

	it("keeps exact reads within organization, deletion and conversation access boundaries", async () => {
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({
					access: "read",
					conversationId: "home:restricted",
					userId: "someone-else",
				}),
			],
		});
		await db.seed(kernelConversations, [
			conversationRow("home:foreign", {
				organizationId: "other-org",
			}),
			conversationRow("home:deleted", {
				deletedAt: "2026-05-01T00:00:00.000Z",
			}),
		]);
		const client = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		for (const conversationId of ["home:foreign", "home:deleted"]) {
			const page = await client.listConversations({
				conversationId,
				includeArchived: true,
			});
			expect(page.conversations, conversationId).toEqual([]);
		}
		await expect(
			client.listConversations({ conversationId: "home:restricted" }),
		).rejects.toMatchObject({ code: ErrorCodes.FORBIDDEN });
	});

	it("checks a page of workspace chats in the same number of statements however many there are", async () => {
		const statements: string[] = [];
		const { db, seed } = await createApiPostgresFixture({
			onQuery: (query) => statements.push(query),
		});
		await seed(
			organizations,
			[ORG_ID, "other-org"].map((id) => ({ id, name: id, slug: id })),
		);
		const workspace = (
			id: string,
			fields: Partial<typeof osWorkspaces.$inferInsert> = {},
		) => ({
			id,
			organizationId: ORG_ID,
			name: id,
			visibility: "private" as const,
			ownerUserId: "operator-1",
			createdByKind: "user" as const,
			createdById: "operator-1",
			...fields,
		});
		const open = Array.from({ length: 12 }, (_, index) => `open-${index}`);
		await seed(osWorkspaces, [
			...open.map((id) => workspace(id)),
			workspace("private-to-another", { ownerUserId: "someone-else" }),
			workspace("archived", { status: "archived" }),
			workspace("foreign", { organizationId: "other-org" }),
		]);
		const chat = (
			id: string,
			workspaceId: string | null,
			fields: Partial<ConversationInsert> = {},
		) => conversationRow(`home:${id}`, { workspaceId, ...fields });
		const chats = [
			...open.map((id) => chat(id, id)),
			chat("granted", "open-0"),
			chat("granted-to-another", "open-0"),
			chat("deleted", "open-0", { deletedAt: "2026-05-01T00:00:00.000Z" }),
			chat("private-to-another", "private-to-another"),
			chat("archived-workspace", "archived"),
			chat("missing-workspace", "missing"),
			chat("foreign-workspace", "foreign"),
			chat("other-organization", "open-0", { organizationId: "other-org" }),
			chat("no-workspace", null),
			chat("no-workspace-granted-to-another", null),
		];
		await seed(kernelConversations, chats);
		await seed(kernelConversationGrants, [
			grantRow({
				access: "read",
				conversationId: "home:granted",
				userId: "operator-1",
			}),
			...[
				"home:granted-to-another",
				"home:no-workspace-granted-to-another",
			].map((conversationId) =>
				grantRow({ access: "owner", conversationId, userId: "someone-else" }),
			),
		]);
		await seed(
			kernelRuntimeEvents,
			chats.map(({ conversationId, organizationId }) => ({
				...completedMessage(conversationId, "The lighthouse is open."),
				organizationId,
			})),
		);
		const context = createContext(db, { userSub: "operator-1" });
		const person = createKernelRuntimeClient({
			...context,
			apiKey: undefined,
			authType: "user",
			userRole: "owner",
		});
		const read = async (
			client: typeof person,
			input: Parameters<typeof person.listConversations>[0],
		) => {
			const before = statements.length;
			const { conversations } = await client.listConversations(input);
			return {
				ids: conversations.map(({ id }) => id).sort(),
				matchMessageIds: conversations
					.map(({ matchMessageId }) => matchMessageId)
					.sort(),
				statements: statements.length - before,
			};
		};
		const allowed = [
			...open.map((id) => `home:${id}`),
			"home:granted",
			"home:no-workspace",
		].sort();

		const search = await read(person, { search: "lighthouse" });
		expect(search.ids).toEqual(allowed);
		expect(search.matchMessageIds).toEqual(
			allowed.map((id) => `${id}:message`).sort(),
		);
		const dated = await read(person, {
			answerCreated: { createdFrom: "2026-01-01T00:00:00.000Z" },
		});
		expect(dated.ids).toEqual(allowed);
		expect(dated.matchMessageIds).toEqual(search.matchMessageIds);
		expect(
			(
				await read(person, {
					search: "lighthouse",
					answerCreated: { createdBefore: "2026-01-01T00:00:00.000Z" },
				})
			).ids,
		).toEqual([]);
		const page = await read(person, {});
		// Outside a search, a chat without a workspace is listed whatever its grants.
		expect(page.ids).toEqual(
			[...allowed, "home:no-workspace-granted-to-another"].sort(),
		);
		// An API key is no workspace participant.
		expect(
			(await read(createKernelRuntimeClient(context), { search: "lighthouse" }))
				.ids,
		).toEqual(["home:no-workspace"]);

		const one = { workspaceId: "open-1" };
		const single = await read(person, one);
		expect(single.ids).toEqual(["home:open-1"]);
		expect(page.statements).toBe(single.statements);
		expect(search.statements).toBe(
			(await read(person, { ...one, search: "lighthouse" })).statements,
		);
	});

	it("paginates index-only conversations without skipping a timestamp tie", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		// There are no ledger events for these conversations.
		await db.seed(kernelConversations, [
			conversationRow("home:new", {
				title: "Quarterly numbers",
				titleSource: "rename",
				lastMessageAt: "2026-06-06T09:00:00.000Z",
				messageCount: 4,
			}),
			conversationRow("home:b"),
			conversationRow("home:a"),
		]);

		const firstPage = await client.listConversations({ limit: 2 });
		expect(firstPage.conversations).toMatchObject([
			{
				id: "home:new",
				title: "Quarterly numbers",
				messageCount: 4,
				metadata: { titleSource: "rename" },
			},
			{ id: "home:b" },
		]);

		const secondPage = await client.listConversations({
			limit: 2,
			cursor: firstPage.nextCursor ?? undefined,
		});
		expect(secondPage.conversations).toMatchObject([
			{ id: "home:a", title: "home:a" },
		]);
		expect(secondPage.nextCursor).toBeNull();
	});

	it("keeps a person's message in their own chats and adds no Home chat", async () => {
		const db = await createKernelRuntimeDb();
		const workspaceId = await db.seedPersonChats("operator-1");
		const context = {
			...createContext(db, { userSub: "operator-1" }),
			apiKey: undefined,
			authType: "user" as const,
			userRole: "owner",
		};
		const client = createKernelRuntimeClient(context);
		kernelRuntimeTestHooks.setKernelForTest(async () => null);
		const ask = (conversationId: string, idempotencyKey: string) =>
			client.enqueueMessage({
				conversationId,
				content: `Question ${idempotencyKey}`,
				idempotencyKey,
			});

		const first = await ask("billing", "ask-1");
		expect(first.run.conversationId).toMatch(
			new RegExp(`^ws:${workspaceId}:[0-9a-f-]{36}$`),
		);
		// The name finds the same chat again, and so does the id it returned.
		expect((await ask("billing", "ask-2")).run.conversationId).toBe(
			first.run.conversationId,
		);
		expect((await ask("other", "ask-3")).run.conversationId).not.toBe(
			first.run.conversationId,
		);
		expect(await db.read(kernelConversations)).toEqual([]);
		await Promise.all(context.waitUntilPromises);
		const { recordAskedMessage } = context.env.WORKSPACE_RUNTIME as unknown as {
			recordAskedMessage: ReturnType<typeof vi.fn>;
		};
		expect(recordAskedMessage.mock.calls).toContainEqual([
			{ organizationId: ORG_ID, workspaceId },
			{
				chatId: first.run.conversationId.split(":").at(-1),
				personId: "operator-1",
				runId: "ask-1",
				text: "Question ask-1",
			},
		]);

		// An older Home chat goes on where it is until it is moved.
		await db.seed(kernelConversations, [conversationRow("home:older")]);
		expect((await ask("home:older", "ask-4")).run.conversationId).toBe(
			"home:older",
		);

		// No person is talking through an API key, so its run has no chat.
		const machine = createKernelRuntimeClient(createContext(db));
		await machine.enqueueMessage({
			conversationId: "home:probe",
			content: "Count tedis",
			idempotencyKey: "machine-1",
		});
		expect(
			(await db.read(kernelConversations)).map((row) => row.conversationId),
		).toEqual(["home:older"]);
	});

	it("lets a coding agent reach only the chats it asked in", async () => {
		const db = await createKernelRuntimeDb();
		await db.seedPersonChats("operator-1");
		const agent = (externalAgentPrincipalId: string) =>
			createKernelRuntimeClient({
				...createContext(db),
				apiKey: undefined,
				authType: "service-binding",
				headers: new Headers({ "X-Service-Binding": "true" }),
				tediScopes: ["*"],
				externalAgentPrincipalId,
				gatewayEndUserId: "operator-1",
			});
		kernelRuntimeTestHooks.setKernelForTest(async () => null);
		const { run } = await agent("agent-1").enqueueMessage({
			conversationId: "plan",
			content: "Check the plan",
			idempotencyKey: "agent-ask-1",
		});
		expect(run.conversationId).toMatch(/^ws:/);

		const own = await agent("agent-1").readMessages({ conversationId: "plan" });
		expect(own.messages[0]).toMatchObject({ role: "user" });
		const foreign = agent("agent-2");
		await expect(
			foreign.readMessages({ conversationId: run.conversationId }),
		).rejects.toMatchObject({ code: ErrorCodes.FORBIDDEN });
		await expect(
			foreign.enqueueMessage({
				conversationId: run.conversationId,
				content: "Let me in",
			}),
		).rejects.toMatchObject({ code: ErrorCodes.FORBIDDEN });
	});

	it("filters automated conversations before the page limit and keeps default-origin rows", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(kernelConversations, [
			conversationRow("home:automation", {
				lastMessageAt: "2026-06-07T08:00:00.000Z",
				origin: "agent",
			}),
			conversationRow("home:legacy"),
		]);
		const all = await client.listConversations({ limit: 1 });
		expect(all.conversations).toMatchObject([
			{ id: "home:automation", origin: "agent" },
		]);
		const page = await client.listConversations({
			limit: 1,
			excludeAutomated: true,
		});
		expect(page.conversations).toMatchObject([
			{ id: "home:legacy", origin: "human" },
		]);
	});

	it("deleteConversation purges only the target and keeps it hidden on retry", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		const input = { conversationId: "home:delete-me" };
		await db.seed(kernelConversations, [
			conversationRow("home:keep"),
			conversationRow(input.conversationId, {
				title: "Private title",
				messageCount: 1,
			}),
		]);
		const keptMessage = completedMessage("home:keep", "keep me");
		await db.seed(kernelRuntimeEvents, [
			keptMessage,
			completedMessage(input.conversationId, "delete me"),
		]);

		const result = await client.deleteConversation(input);
		expect((await db.read(kernelRuntimeEvents)).map(({ id }) => id)).toEqual([
			keptMessage.id,
		]);
		expect(await db.read(kernelConversations)).toContainEqual(
			expect.objectContaining({
				conversationId: input.conversationId,
				title: null,
				messageCount: 0,
				deletedAt: result.deletedAt,
			}),
		);

		await client.deleteConversation(input);
		const page = await client.listConversations({});
		expect(page.conversations).toMatchObject([{ id: "home:keep" }]);
	});

	it("deleteConversation cancels active parent and delegated child runs before purging them", async () => {
		const db = await createKernelRuntimeDb();
		await db.seed(kernelConversations, [conversationRow("home:active-delete")]);
		await db.seed(kernelRuntimeRuns, [
			normalizeKernelRuntimeRunInsert({
				id: "home-active-delete-run",
				organizationId: ORG_ID,
				conversationId: "home:active-delete",
				status: "running",
				delegatedTediId: "tedi-cto",
				childRunId: "child-active-delete-run",
				childConversationId: "child-active-delete-conversation",
				createdAt: "2026-06-06T08:00:00.000Z",
				updatedAt: "2026-06-06T08:01:00.000Z",
			}),
		]);
		await db.admitSubmissions(
			"home-active-delete-run",
			"child-active-delete-run",
		);
		const stopper = vi.fn(async () => ({
			attempted: true,
			outcome: "succeeded" as const,
		}));
		const canceler = vi.fn(async () => true);
		kernelRuntimeTestHooks.setChildStopperForTest(stopper);
		kernelRuntimeTestHooks.setDoTurnCancelerForTest(canceler);
		const client = createKernelRuntimeClient(createContext(db));

		const result = await client.deleteConversation({
			conversationId: "home:active-delete",
		});

		expect(result).toMatchObject({ hardDeleted: true, canceledRunCount: 1 });
		expect(stopper).toHaveBeenCalledWith(
			expect.objectContaining({ childRunId: "child-active-delete-run" }),
		);
		expect(canceler).toHaveBeenCalledWith(
			expect.objectContaining({ runId: "home-active-delete-run" }),
		);
		expect(
			(await db.submissionAbortStamps()).map((stamp) => stamp.submissionId),
		).toEqual(["sub:home-active-delete-run", "sub:child-active-delete-run"]);
		expect(await db.read(kernelRuntimeRuns)).toEqual([]);
		expect(await db.read(kernelRuntimeEvents)).toEqual([]);
	});

	it("deleteConversation refuses to delete the org's main Home thread", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await expect(
			client.deleteConversation({ conversationId: "home:main" }),
		).rejects.toThrow(/main Home thread/);
	});

	it("pinConversation writes through pinnedAt to the canonical projection; unpin clears it", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-06-06T08:05:00.000Z"));
			const db = await createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			const conversationId = "home:pin-me";
			await db.seed(kernelConversations, [conversationRow(conversationId)]);

			await client.pinConversation({ conversationId, pinned: true });
			const pinned = await client.listConversations({});
			expect(pinned.conversations).toMatchObject([
				{ id: conversationId, pinnedAt: expect.any(String) },
			]);

			vi.setSystemTime(new Date("2026-06-06T08:06:00.000Z"));
			await client.pinConversation({ conversationId, pinned: false });
			const unpinned = await client.listConversations({});
			expect(unpinned.conversations).toMatchObject([{ id: conversationId }]);
			expect(unpinned.conversations[0]?.pinnedAt ?? null).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("archiveConversation hides a thread by default and restore keeps its ledger", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2026-06-06T08:05:00.000Z"));
			const db = await createKernelRuntimeDb();
			const client = createKernelRuntimeClient(createContext(db));
			const conversationId = "home:archive-me";
			await db.seed(kernelConversations, [conversationRow(conversationId)]);
			const message = completedMessage(conversationId, "keep this ledger");
			await db.seed(kernelRuntimeEvents, [message]);

			await client.archiveConversation({ conversationId, archived: true });
			const hidden = await client.listConversations({});
			expect(hidden.conversations).toEqual([]);
			const archived = await client.listConversations({
				includeArchived: true,
			});
			expect(archived.conversations).toMatchObject([
				{ id: conversationId, status: "archived" },
			]);

			vi.setSystemTime(new Date("2026-06-06T08:06:00.000Z"));
			await client.archiveConversation({ conversationId, archived: false });
			const restored = await client.listConversations({});
			expect(restored.conversations).toMatchObject([
				{ id: conversationId, status: "active" },
			]);
			expect(await db.read(kernelRuntimeEvents)).toContainEqual(
				expect.objectContaining({ id: message.id, payload: message.payload }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("listConversations hides ephemeral CI-smoke conversations", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(kernelConversations, [
			conversationRow("home:real-chat"),
			conversationRow("home:mcp-tasks-live-smoke-1783486327344"),
		]);

		const page = await client.listConversations({});
		expect(page.conversations).toMatchObject([{ id: "home:real-chat" }]);
	});

	it("deleteConversation requires edit grants once a conversation opts into scoped access", async () => {
		const db = await createKernelRuntimeDb({
			grantRows: [
				grantRow({
					access: "read",
					conversationId: "home:locked-delete",
					userId: "operator-1",
				}),
			],
		});
		const reader = createKernelRuntimeClient(
			createContext(db, { userSub: "operator-1" }),
		);
		await expect(
			reader.deleteConversation({ conversationId: "home:locked-delete" }),
		).rejects.toThrow(/Access denied/);

		await db.pg.update(kernelConversationGrants).set({ access: "edit" });
		await expect(
			reader.deleteConversation({ conversationId: "home:locked-delete" }),
		).resolves.toMatchObject({ ok: true });
	});

	it("fails closed on conversation reads and writes before the shared Postgres tables are migrated", async () => {
		const client = createKernelRuntimeClient(
			createContext(await createMissingKernelRuntimeTableDb()),
		);

		await expect(client.listConversations({ limit: 10 })).rejects.toMatchObject(
			{
				cause: {
					code: "42P01",
					message: 'relation "kernel_conversations" does not exist',
				},
			},
		);
		await expect(
			client.readMessages({
				conversationId: "home:main",
				limit: 10,
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		await expect(
			client.enqueueMessage({
				conversationId: "home:main",
				content: "This must not bypass the unreadable ACL",
				idempotencyKey: "home-missing-table-1",
			}),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});

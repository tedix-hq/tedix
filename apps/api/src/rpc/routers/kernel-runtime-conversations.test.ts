import * as pgTables from "@tedix/db/schema-pg/core";
import "./__tests__/kernel-runtime-work-mocks";
import { describe, expect, it, vi } from "vite-plus/test";
import { createError, ErrorCodes } from "../orpc";
import * as homeConversationAccess from "./kernel/kernel-event-rows";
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
	it("reads an older archived conversation by exact id without paging through newer chats", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(pgTables.kernelConversations, [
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
		await db.seed(pgTables.kernelConversations, [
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

	it("returns the remaining message matches when a conversation disappears during search", async () => {
		const db = await createKernelRuntimeDb();
		const missing = conversationRow("home:missing");
		const visible = conversationRow("home:visible", {
			workspaceId: "workspace-1",
		});
		await db.seed(pgTables.kernelConversations, [missing, visible]);
		for (const { conversationId } of [missing, visible]) {
			await db.seed(pgTables.kernelRuntimeEvents, [
				normalizeKernelRuntimeEventInsert({
					id: `${conversationId}:message`,
					organizationId: ORG_ID,
					conversationId,
					kind: "message.received",
					delta: "The lighthouse is open.",
				}),
			]);
		}
		const access = vi
			.spyOn(homeConversationAccess, "ensureHomeConversationAccess")
			.mockImplementation(async (_context, { conversationId }) => {
				if (conversationId === missing.conversationId) {
					throw createError(ErrorCodes.NOT_FOUND, "Conversation not found");
				}
				return visible;
			});
		try {
			const client = createKernelRuntimeClient(createContext(db));
			const page = await client.listConversations({ search: "lighthouse" });

			expect(page.conversations).toMatchObject([
				{ id: visible.conversationId, match: "The lighthouse is open." },
			]);
		} finally {
			access.mockRestore();
		}
	});

	it("paginates index-only conversations without skipping a timestamp tie", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		// There are no ledger events for these conversations.
		await db.seed(pgTables.kernelConversations, [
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

	it("enqueueMessage stamps the conversation with the calling principal's origin", async () => {
		const db = await createKernelRuntimeDb();
		const machineClient = createKernelRuntimeClient(createContext(db));
		await machineClient.enqueueMessage({
			conversationId: "home:probe",
			content: "Count Tedis via MCP",
			idempotencyKey: "home-origin-agent-1",
		});
		expect(
			(await db.read(pgTables.kernelRuntimeEvents)).find(
				(event) =>
					event.kind === "message.received" &&
					event.conversationId === "home:probe",
			)?.payload,
		).toMatchObject({ origin: "agent" });

		const operatorClient = createKernelRuntimeClient({
			...createContext(db, { userSub: "operator-1" }),
			apiKey: undefined,
			authType: "user",
			userRole: "owner",
		});
		await operatorClient.enqueueMessage({
			conversationId: "home:operator",
			content: "What changed in billing yesterday?",
			idempotencyKey: "home-origin-human-1",
		});
		expect(
			Object.fromEntries(
				(await db.read(pgTables.kernelConversations)).map((row) => [
					row.conversationId,
					row.origin,
				]),
			),
		).toEqual({ "home:probe": "agent", "home:operator": "human" });
	});

	it("filters automated conversations before the page limit and keeps unstamped rows", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(pgTables.kernelConversations, [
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

	it("backfills origins on the list from authenticated opening turns", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		const createdAt = "2026-11-18T08:00:00.000Z";
		const later = "2026-12-02T08:00:00.000Z";
		for (const [conversationId, title] of [
			["home:probe", "Starting the Conversation"],
			["home:person", "Automated smoke test"],
			["home:unknown", "Automated smoke test"],
			["home:missing", "Automated smoke test"],
		]) {
			await db.seed(pgTables.kernelConversations, [
				conversationRow(conversationId, {
					title,
					createdAt,
					lastMessageAt: later,
					messageCount: 2,
				}),
			]);
		}
		const agent = { id: "agent-1", type: "external_agent" };
		const person = { id: "person-1", type: "user" };
		for (const event of [
			{ conversationId: "home:probe", createdAt, payload: { author: agent } },
			{
				conversationId: "home:person",
				createdAt,
				payload: { author: person, origin: "human" },
			},
			{
				conversationId: "home:unknown",
				createdAt,
				payload: { author: person },
			},
			{
				conversationId: "home:unknown",
				createdAt: later,
				payload: { author: agent, origin: "agent" },
			},
			{
				conversationId: "home:missing",
				createdAt: later,
				payload: { author: agent, origin: "agent" },
			},
		]) {
			await db.seed(pgTables.kernelRuntimeEvents, [
				normalizeKernelRuntimeEventInsert({
					...event,
					id: `${event.conversationId}:${event.createdAt}`,
					organizationId: ORG_ID,
					kind: "message.received",
					payload: { ...event.payload, role: "user" },
				}),
			]);
		}
		const page = await client.listConversations({
			limit: 10,
			excludeAutomated: true,
		});
		expect(
			Object.fromEntries(page.conversations.map((row) => [row.id, row.origin])),
		).toEqual({
			"home:person": "human",
			"home:unknown": "human",
			"home:missing": "human",
		});
		expect(
			Object.fromEntries(
				(await db.read(pgTables.kernelConversations)).map((row) => [
					row.conversationId,
					row.origin,
				]),
			),
		).toEqual({
			"home:probe": "agent",
			"home:person": "human",
			"home:unknown": null,
			"home:missing": null,
		});
	});

	it("deleteConversation purges only the target and keeps it hidden on retry", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		const input = { conversationId: "home:delete-me" };
		await db.seed(pgTables.kernelConversations, [
			conversationRow("home:keep"),
			conversationRow(input.conversationId, {
				title: "Private title",
				messageCount: 1,
			}),
		]);
		const keptMessage = completedMessage("home:keep", "keep me");
		await db.seed(pgTables.kernelRuntimeEvents, [
			keptMessage,
			completedMessage(input.conversationId, "delete me"),
		]);

		const result = await client.deleteConversation(input);
		expect(
			(await db.read(pgTables.kernelRuntimeEvents)).map(({ id }) => id),
		).toEqual([keptMessage.id]);
		expect(await db.read(pgTables.kernelConversations)).toContainEqual(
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
		await db.seed(pgTables.kernelConversations, [
			conversationRow("home:active-delete"),
		]);
		await db.seed(pgTables.kernelRuntimeRuns, [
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
		expect(await db.read(pgTables.kernelRuntimeRuns)).toEqual([]);
		expect(await db.read(pgTables.kernelRuntimeEvents)).toEqual([]);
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
			await db.seed(pgTables.kernelConversations, [
				conversationRow(conversationId),
			]);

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
			await db.seed(pgTables.kernelConversations, [
				conversationRow(conversationId),
			]);
			const message = completedMessage(conversationId, "keep this ledger");
			await db.seed(pgTables.kernelRuntimeEvents, [message]);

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
			expect(await db.read(pgTables.kernelRuntimeEvents)).toContainEqual(
				expect.objectContaining({ id: message.id, payload: message.payload }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("listConversations hides ephemeral CI-smoke conversations", async () => {
		const db = await createKernelRuntimeDb();
		const client = createKernelRuntimeClient(createContext(db));
		await db.seed(pgTables.kernelConversations, [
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

		await db.pg
			.update(pgTables.kernelConversationGrants)
			.set({ access: "edit" });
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

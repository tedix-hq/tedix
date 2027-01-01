import {
	kernelConversations,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelToolResults,
} from "../schema-pg/tables/kernel";
import { runtimeSubmissions } from "../schema-pg/tables/tedis";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { type KernelConversationOrigin } from "../schema/kernel-conversations";
import { createMigratedPostgres } from "../test/test-postgres";
import { purgeKernelConversation } from "./kernel-conversations/purge";
import {
	getKernelConversation,
	listKernelConversationPage,
} from "./kernel-conversations/reads";
import { kernelConversationRowId } from "./kernel-conversations/row-id";
import { recordKernelConversationMessage } from "./kernel-conversations/writes";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const FIRST_MESSAGE = "2026-07-01T00:00:00.000Z";
const NEXT_MESSAGE = "2026-07-01T00:01:00.000Z";

async function realDb(): Promise<DbClient> {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		`INSERT INTO organizations (id,name,slug) VALUES ($1,'First',$1), ($2,'Second',$2)`,
		[ORG, OTHER_ORG],
	);
	return db;
}

type ConversationFixture = Pick<
	typeof kernelConversations.$inferInsert,
	"title" | "workspaceId"
> & {
	organizationId?: string;
	lastMessageAt?: string;
};

function homeConversation(
	conversationId: string,
	{
		organizationId = ORG,
		lastMessageAt = FIRST_MESSAGE,
		...fields
	}: ConversationFixture = {},
): typeof kernelConversations.$inferInsert {
	return {
		id: kernelConversationRowId(organizationId, conversationId),
		organizationId,
		conversationId,
		channel: "home",
		lastMessageAt,
		messageCount: 1,
		...fields,
	};
}

describe("recordKernelConversationMessage", () => {
	const scope = { organizationId: ORG, conversationId: "home:chat" };
	const record = (
		db: DbClient,
		createdAt: string,
		origin?: KernelConversationOrigin,
	) =>
		recordKernelConversationMessage(db, {
			...scope,
			channel: "home",
			createdAt,
			origin,
		});

	it("updates a chat that exists and never adds one", async () => {
		const db = await realDb();
		await record(db, FIRST_MESSAGE, "agent");
		expect(await getKernelConversation(db, scope)).toBeUndefined();

		await db
			.insert(kernelConversations)
			.values({ ...homeConversation(scope.conversationId), origin: "agent" });
		await record(db, NEXT_MESSAGE, "agent");
		expect(await getKernelConversation(db, scope)).toMatchObject({
			messageCount: 2,
			lastMessageAt: NEXT_MESSAGE,
			origin: "agent",
		});
		await record(db, NEXT_MESSAGE, "human");
		await record(db, NEXT_MESSAGE, "agent");
		expect((await getKernelConversation(db, scope))?.origin).toBe("human");
	});
});

describe("Home conversation list", () => {
	it("lists the organization's Home chats and scopes to a Workspace when asked", async () => {
		const db = await realDb();
		const workspaceId = "workspace-1";
		await db.insert(kernelConversations).values([
			homeConversation("home:workspace", { workspaceId }),
			homeConversation("home:global", { lastMessageAt: NEXT_MESSAGE }),
			homeConversation("home:foreign", {
				organizationId: OTHER_ORG,
				workspaceId,
			}),
		]);
		const page = { organizationId: ORG, cursor: null, limit: 10 };
		const home = await listKernelConversationPage(db, page);
		expect(home.map((row) => row.conversationId)).toEqual([
			"home:global",
			"home:workspace",
		]);
		const workspace = await listKernelConversationPage(db, {
			...page,
			workspaceId,
		});
		expect(workspace.map((row) => row.conversationId)).toEqual([
			"home:workspace",
		]);
	});
});

describe("purgeKernelConversation", () => {
	it("removes conversation-owned runtime state and retains only a content-free tombstone", async () => {
		const db = await realDb();
		const conversationId = "home:purge-me";
		const otherConversationId = "home:keep";
		const createdAt = "2026-08-31T12:00:00.000Z";
		const scope = { organizationId: ORG, conversationId };
		await db.insert(kernelConversations).values([
			homeConversation(conversationId, {
				title: "Sensitive title",
				lastMessageAt: createdAt,
			}),
			homeConversation(otherConversationId),
		]);
		await db.insert(kernelRuntimeEvents).values([
			{
				id: "event-delete",
				organizationId: ORG,
				kind: "message.completed",
				conversationId,
				payload: { role: "user", content: "private" },
			},
			{
				id: "event-keep",
				organizationId: ORG,
				kind: "message.completed",
				conversationId: otherConversationId,
			},
			{
				id: "event-foreign",
				organizationId: OTHER_ORG,
				kind: "message.completed",
				conversationId,
			},
		]);
		await db.insert(kernelRuntimeRuns).values({
			id: "run-delete",
			organizationId: ORG,
			conversationId,
			status: "completed",
		});
		await db.insert(runtimeSubmissions).values({
			id: "submission-delete",
			organizationId: ORG,
			subjectKind: "kernel",
			subjectId: `kernel:${ORG}`,
			conversationId,
			sourceKind: "home",
			phase: "admitted",
		});
		await db.insert(kernelToolResults).values({
			id: "result-delete",
			organizationId: ORG,
			conversationId,
			sourceKind: "direct_read",
			sourceId: "read-delete",
			objectKey: "home-tool-results/org/result-delete",
			sha256: "a".repeat(64),
			byteSize: 10,
			createdAt,
			expiresAt: "2026-09-01T12:00:00.000Z",
		});

		const deletedAt = "2026-08-31T12:30:00.000Z";
		const purged = await purgeKernelConversation(db, {
			...scope,
			deletedAt,
		});
		expect(purged.evictedToolResults).toEqual([
			expect.objectContaining({
				id: "result-delete",
				objectKey: "home-tool-results/org/result-delete",
				evictedAt: deletedAt,
			}),
		]);

		const remainingEvents = await db
			.select({ id: kernelRuntimeEvents.id })
			.from(kernelRuntimeEvents);
		expect(remainingEvents.map((event) => event.id).sort()).toEqual([
			"event-foreign",
			"event-keep",
		]);
		expect(await db.select().from(kernelRuntimeRuns)).toEqual([]);
		expect(await db.select().from(runtimeSubmissions)).toEqual([]);
		const tombstone = await getKernelConversation(db, scope);
		expect(tombstone).toMatchObject({
			title: null,
			messageCount: 0,
			deletedAt,
		});
		await recordKernelConversationMessage(db, {
			...scope,
			channel: "home",
			createdAt: "2026-08-31T12:31:00.000Z",
		});
		expect(await getKernelConversation(db, scope)).toEqual(tombstone);
		expect(
			await listKernelConversationPage(db, {
				organizationId: ORG,
				cursor: null,
				limit: 10,
				includeArchived: true,
			}),
		).toEqual([
			expect.objectContaining({ conversationId: otherConversationId }),
		]);
	});
});

describe("listKernelConversationPage hiddenPrefixes", () => {
	it("fills the page with visible chats even when a newer chat is hidden", async () => {
		const db = await realDb();
		const smokePrefix = "home:mcp-tasks-live-smoke-";
		const smokeId = `${smokePrefix}run`;
		const visibleId = "home:operator";
		await db
			.insert(kernelConversations)
			.values([
				homeConversation(smokeId, { lastMessageAt: NEXT_MESSAGE }),
				homeConversation(visibleId),
			]);
		const page = { organizationId: ORG, cursor: null, limit: 1 };
		const unfiltered = await listKernelConversationPage(db, page);
		expect(unfiltered.map((row) => row.conversationId)).toEqual([smokeId]);
		const filtered = await listKernelConversationPage(db, {
			...page,
			hiddenPrefixes: [smokePrefix],
		});
		expect(filtered.map((row) => row.conversationId)).toEqual([visibleId]);
	});
});

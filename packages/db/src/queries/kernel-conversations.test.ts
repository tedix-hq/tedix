import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import {
	type KernelConversationOrigin,
	kernelConversations,
} from "../schema/kernel-conversations";
import { kernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelToolResults } from "../schema/kernel-tool-results";
import { runtimeSubmissions } from "../schema/runtime-submissions";
import { createMigratedPostgres } from "../test/test-postgres";
import { purgeKernelConversation } from "./kernel-conversations/purge";
import {
	getKernelConversation,
	listKernelConversationPage,
} from "./kernel-conversations/reads";
import { kernelConversationRowId } from "./kernel-conversations/row-id";
import { recordKernelConversationMessage } from "./kernel-conversations/writes";
import { countKernelConversationTitleGuardEvents } from "./kernel-runtime-events/reads";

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

describe("recordKernelConversationMessage origin", () => {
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
			provisionalTitle: null,
			origin,
		});
	const readOrigin = async (db: DbClient) =>
		(await getKernelConversation(db, scope))?.origin;

	it("preserves the agent stamp on unstamped turns and lets only a human take over", async () => {
		const db = await realDb();
		await record(db, FIRST_MESSAGE, "agent");
		expect(await readOrigin(db)).toBe("agent");
		await record(db, NEXT_MESSAGE);
		expect(await readOrigin(db)).toBe("agent");
		await record(db, "2026-07-01T00:02:00.000Z", "human");
		expect(await readOrigin(db)).toBe("human");
		await record(db, "2026-07-01T00:03:00.000Z", "agent");
		expect(await readOrigin(db)).toBe("human");
	});

	it("does not stamp agent onto a row that already has unstamped history", async () => {
		const db = await realDb();
		await record(db, FIRST_MESSAGE);
		expect(await readOrigin(db)).toBeNull();
		await record(db, NEXT_MESSAGE, "agent");
		expect(await readOrigin(db)).toBeNull();
	});
});

describe("Home conversation list", () => {
	it("lists the organization's Home chats and scopes to a Workspace when asked", async () => {
		const db = await realDb();
		const workspaceId = "workspace-1";
		await db
			.insert(kernelConversations)
			.values([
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
			provisionalTitle: "Late private message",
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

describe("countKernelConversationTitleGuardEvents", () => {
	it("ignores pin and archive updates but counts title updates", async () => {
		const db = await realDb();
		await db.insert(kernelRuntimeEvents).values([
			{
				id: "pinned",
				organizationId: ORG,
				conversationId: "home:chat",
				kind: "conversation.updated",
				payload: { conversation: { pinned: true } },
			},
			{
				id: "archived",
				organizationId: ORG,
				conversationId: "home:chat",
				kind: "conversation.updated",
				payload: { conversation: { archived: true } },
			},
			{
				id: "title",
				organizationId: ORG,
				conversationId: "home:chat",
				kind: "conversation.updated",
				payload: { conversation: { title: "User title" } },
			},
		]);

		const counts = await countKernelConversationTitleGuardEvents(db, {
			organizationId: ORG,
			conversationId: "home:chat",
		});

		expect(counts.get("conversation.updated")).toBe(1);
	});
});

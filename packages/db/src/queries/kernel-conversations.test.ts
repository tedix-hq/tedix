import { DatabaseSync } from "node:sqlite";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { chatDispatchIdempotency } from "../schema/chat-dispatch-idempotency";
import {
	type KernelConversationOrigin,
	kernelConversationGrants,
	kernelConversationOriginOrHuman,
	kernelConversations,
} from "../schema/kernel-conversations";
import {
	kernelHomeApprovalMirrors,
	kernelWakeQueue,
} from "../schema/kernel-child-run-coordination";
import { kernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelToolResults } from "../schema/kernel-tool-results";
import { kernelConversationArtifactPins } from "../schema/conversation-artifact-pins";
import { kernelConversationCapabilities } from "../schema/conversation-capabilities";
import { harnessSubjectTraceBundles } from "../schema/harness-trace-bundles";
import { runtimeSubmissions } from "../schema/runtime-submissions";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { purgeKernelConversation } from "./kernel-conversations/purge";
import { listKernelConversationPage } from "./kernel-conversations/reads";
import { recordKernelConversationMessage } from "./kernel-conversations/writes";
import { countKernelConversationTitleGuardEvents } from "./kernel-runtime-events/reads";

/**
 * The `origin` merge rule, against the strict D1 facade and DDL derived from
 * the production table.
 *
 * The rule is deliberately asymmetric and the SQL is a `CASE` the ORM cannot
 * typecheck, so it is proven behaviorally: `human` overwrites anything,
 * `agent` only lands where it cannot destroy information, and an unstamped
 * write touches nothing.
 */

const ORG = "org-1";
const DDL = `CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL);
${schemaDdl(kernelConversations)}`;

function realDb(): DbClient {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	// A second org exists so org-scoping can be proven, not assumed.
	sqlite.exec(`INSERT INTO organizations (id) VALUES ('${ORG}'), ('org-2');`);
	return createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
}

async function record(
	db: DbClient,
	input: { createdAt: string; origin?: KernelConversationOrigin | null },
): Promise<void> {
	await recordKernelConversationMessage(db, {
		organizationId: ORG,
		conversationId: "home:chat",
		channel: "home",
		createdAt: input.createdAt,
		provisionalTitle: null,
		origin: input.origin ?? null,
	});
}

async function readOrigin(db: DbClient): Promise<string | null> {
	const [row] = await listKernelConversationPage(db, {
		organizationId: ORG,
		cursor: null,
		limit: 10,
	});
	return row?.origin ?? null;
}

describe("recordKernelConversationMessage origin", () => {
	it("stamps the creating turn's origin", async () => {
		const db = realDb();
		await record(db, {
			createdAt: "2026-07-01T00:00:00.000Z",
			origin: "agent",
		});
		expect(await readOrigin(db)).toBe("agent");
	});

	it("writes nothing when the turn carries no stamp", async () => {
		const db = realDb();
		await record(db, { createdAt: "2026-07-01T00:00:00.000Z" });
		const origin = await readOrigin(db);
		expect(origin).toBeNull();
		// The whole point of leaving it NULL: it still reads as the operator's.
		expect(kernelConversationOriginOrHuman(origin)).toBe("human");
	});

	it("lets a human turn take over an agent-created conversation", async () => {
		const db = realDb();
		await record(db, {
			createdAt: "2026-07-01T00:00:00.000Z",
			origin: "agent",
		});
		await record(db, {
			createdAt: "2026-07-01T00:01:00.000Z",
			origin: "human",
		});
		expect(await readOrigin(db)).toBe("human");
	});

	it("does not let an agent turn take over a human conversation", async () => {
		const db = realDb();
		await record(db, {
			createdAt: "2026-07-01T00:00:00.000Z",
			origin: "human",
		});
		await record(db, {
			createdAt: "2026-07-01T00:01:00.000Z",
			origin: "agent",
		});
		expect(await readOrigin(db)).toBe("human");
	});

	it("does not stamp agent onto a row that already has unstamped history", async () => {
		const db = realDb();
		await record(db, { createdAt: "2026-07-01T00:00:00.000Z" });
		await record(db, {
			createdAt: "2026-07-01T00:01:00.000Z",
			origin: "agent",
		});
		expect(await readOrigin(db)).toBeNull();
	});

	it("leaves an existing stamp alone when a later turn carries none", async () => {
		const db = realDb();
		await record(db, {
			createdAt: "2026-07-01T00:00:00.000Z",
			origin: "agent",
		});
		await record(db, { createdAt: "2026-07-01T00:01:00.000Z" });
		expect(await readOrigin(db)).toBe("agent");
	});
});

describe("Home conversation list", () => {
	it("lists every Home chat and scopes to a Workspace when asked", async () => {
		const db = realDb();
		await recordKernelConversationMessage(db, {
			organizationId: ORG,
			conversationId: "home:workspace",
			channel: "home",
			createdAt: "2026-07-01T00:00:00.000Z",
			provisionalTitle: null,
		});
		await db
			.update(kernelConversations)
			.set({ workspaceId: "workspace-1" })
			.where(eq(kernelConversations.conversationId, "home:workspace"));
		await recordKernelConversationMessage(db, {
			organizationId: ORG,
			conversationId: "home:global",
			channel: "home",
			createdAt: "2026-07-01T00:01:00.000Z",
			provisionalTitle: null,
		});
		const home = await listKernelConversationPage(db, {
			organizationId: ORG,
			cursor: null,
			limit: 10,
		});
		// Home threads tagged with a Workspace (home:main among them) stay in Home.
		expect(home.map((row) => row.conversationId)).toEqual([
			"home:global",
			"home:workspace",
		]);
		const workspace = await listKernelConversationPage(db, {
			organizationId: ORG,
			cursor: null,
			limit: 10,
			workspaceId: "workspace-1",
		});
		expect(workspace.map((row) => row.conversationId)).toEqual([
			"home:workspace",
		]);
	});
});

describe("purgeKernelConversation", () => {
	it("removes conversation-owned runtime state and retains only a content-free tombstone", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`PRAGMA foreign_keys = OFF;
CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL);
${schemaDdl(
	kernelConversations,
	kernelConversationArtifactPins,
	kernelConversationCapabilities,
	kernelConversationGrants,
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	kernelToolResults,
	kernelHomeApprovalMirrors,
	kernelWakeQueue,
	chatDispatchIdempotency,
	runtimeSubmissions,
	harnessSubjectTraceBundles,
)}`);
		sqlite.exec(`INSERT INTO organizations (id) VALUES ('${ORG}'), ('org-2');`);
		const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
		const conversationId = "home:purge-me";
		const otherConversationId = "home:keep";
		const createdAt = "2026-08-31T12:00:00.000Z";
		await db.insert(kernelConversations).values([
			{
				id: `${ORG}:${conversationId}`,
				organizationId: ORG,
				conversationId,
				title: "Sensitive title",
				lastMessageAt: createdAt,
				messageCount: 1,
			},
			{
				id: `${ORG}:${otherConversationId}`,
				organizationId: ORG,
				conversationId: otherConversationId,
				lastMessageAt: createdAt,
				messageCount: 1,
			},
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
			organizationId: ORG,
			conversationId,
			deletedAt,
		});
		expect(purged.evictedToolResults).toEqual([
			expect.objectContaining({
				id: "result-delete",
				objectKey: "home-tool-results/org/result-delete",
				evictedAt: deletedAt,
			}),
		]);

		expect(
			await db
				.select()
				.from(kernelRuntimeEvents)
				.where(eq(kernelRuntimeEvents.organizationId, ORG)),
		).toEqual([expect.objectContaining({ id: "event-keep" })]);
		expect(await db.select().from(kernelRuntimeRuns)).toEqual([]);
		expect(await db.select().from(runtimeSubmissions)).toEqual([]);
		const [tombstone] = await db
			.select()
			.from(kernelConversations)
			.where(
				and(
					eq(kernelConversations.organizationId, ORG),
					eq(kernelConversations.conversationId, conversationId),
				),
			);
		expect(tombstone).toMatchObject({
			title: null,
			messageCount: 0,
			deletedAt,
		});
		await recordKernelConversationMessage(db, {
			organizationId: ORG,
			conversationId,
			channel: "home",
			createdAt: "2026-08-31T12:31:00.000Z",
			provisionalTitle: "Late private message",
		});
		const [afterLateFrame] = await db
			.select()
			.from(kernelConversations)
			.where(
				and(
					eq(kernelConversations.organizationId, ORG),
					eq(kernelConversations.conversationId, conversationId),
				),
			);
		expect(afterLateFrame).toMatchObject({
			title: null,
			messageCount: 0,
			deletedAt,
		});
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

/**
 * Sidebar hiding for CI marker-per-run smoke threads, which otherwise crowd out
 * operator conversations.
 */
describe("listKernelConversationPage hiddenPrefixes", () => {
	const SMOKE = "home:mcp-tasks-live-smoke-";

	async function seed(db: DbClient) {
		await db.insert(kernelConversations).values(
			Array.from({ length: 12 }, (_unused, index) => ({
				id: `${ORG}:conversation:${index}`,
				organizationId: ORG,
				conversationId:
					index % 2 === 0
						? `${SMOKE}${1000 + index}`
						: `home:real-${String(index).padStart(2, "0")}`,
				lastMessageAt: `2026-08-01T00:00:${String(index).padStart(2, "0")}.000Z`,
				messageCount: 2,
				createdAt: "2026-08-01T00:00:00.000Z",
				updatedAt: "2026-08-01T00:00:00.000Z",
			})),
		);
	}

	it("excludes hidden prefixes from the page", async () => {
		const db = realDb();
		await seed(db);
		const page = await listKernelConversationPage(db, {
			organizationId: ORG,
			cursor: null,
			limit: 50,
			hiddenPrefixes: [SMOKE],
		});
		expect(page).toHaveLength(6);
		expect(
			page.every((row) => row.conversationId.startsWith("home:real-")),
		).toBe(true);
	});

	it("still returns a FULL page when most rows are hidden", async () => {
		// The regression a JS-only post-filter would cause: SELECT LIMIT 4 takes 4
		// rows, drops the hidden ones, and hands back a short page.
		const db = realDb();
		await seed(db);
		const page = await listKernelConversationPage(db, {
			organizationId: ORG,
			cursor: null,
			limit: 4,
			hiddenPrefixes: [SMOKE],
		});
		expect(page).toHaveLength(4);
	});

	it("hides nothing when no prefixes are supplied", async () => {
		const db = realDb();
		await seed(db);
		const page = await listKernelConversationPage(db, {
			organizationId: ORG,
			cursor: null,
			limit: 50,
		});
		expect(page).toHaveLength(12);
	});
});

describe("countKernelConversationTitleGuardEvents", () => {
	it("ignores pin and archive updates but counts title updates", async () => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(
			`CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE tedis (id TEXT PRIMARY KEY NOT NULL);
${schemaDdl(kernelRuntimeEvents)}`,
		);
		sqlite.exec(`INSERT INTO organizations (id) VALUES ('${ORG}');`);
		const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
		await db.insert(kernelRuntimeEvents).values([
			{
				id: "completed",
				organizationId: ORG,
				conversationId: "home:chat",
				kind: "message.completed",
			},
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

		expect(counts.get("message.completed")).toBe(1);
		expect(counts.get("conversation.updated")).toBe(1);
	});
});

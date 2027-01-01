import type { DbClient } from "@tedix/db/client";
import { kernelConversations } from "@tedix/db/schema-pg/tables/kernel";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import {
	encodeKernelConversationCursor,
	parseKernelConversationCursor,
	selectKernelConversationIndexPage,
} from "./conversation-index-reads";
import { applyKernelConversationEvent } from "./conversation-index-writes";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const CHAT = "home:chat";
const START = "2026-07-01T00:00:00.000Z";
const FOLLOW_UP = "2026-07-01T00:01:00.000Z";
const LATEST = "2026-07-01T00:02:00.000Z";

async function realDb() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG, OTHER_ORG);
	return core;
}

function event(
	id: string,
	overrides: Partial<KernelRuntimeEvent> = {},
): KernelRuntimeEvent {
	return {
		id,
		organizationId: ORG,
		kind: "message.received",
		conversationId: CHAT,
		runId: null,
		messageId: null,
		delegatedTediId: null,
		childRunId: null,
		sequence: null,
		delta: null,
		payload: { channel: "home" },
		runtimeBackend: "custom",
		runtimeExternalId: null,
		runtimeExternalUrl: null,
		runtimeMetadata: null,
		traceId: null,
		createdAt: START,
		...overrides,
	};
}

function update(
	id: string,
	payload: KernelRuntimeEvent["payload"],
	createdAt: string,
): KernelRuntimeEvent {
	return event(id, { kind: "conversation.updated", payload, createdAt });
}

async function apply(db: DbClient, ...events: KernelRuntimeEvent[]) {
	for (const entry of events) {
		await applyKernelConversationEvent(db, entry);
	}
}

/** Older Home chats, as they were saved before new chats moved to workspaces. */
async function seedChats(
	db: DbClient,
	...chats: Partial<typeof kernelConversations.$inferInsert>[]
) {
	await db.insert(kernelConversations).values(
		(chats.length ? chats : [{}]).map((chat) => {
			const organizationId = chat.organizationId ?? ORG;
			const conversationId = chat.conversationId ?? CHAT;
			return {
				id: `${organizationId}:${conversationId}`,
				organizationId,
				conversationId,
				channel: "home",
				lastMessageAt: START,
				createdAt: START,
				messageCount: 1,
				...chat,
			};
		}),
	);
}

function page(
	db: DbClient,
	options: Partial<
		Parameters<typeof selectKernelConversationIndexPage>[1]
	> = {},
) {
	return selectKernelConversationIndexPage(db, {
		organizationId: ORG,
		cursor: null,
		limit: 10,
		...options,
	});
}

describe("conversation index write-through", () => {
	it("adds no chat for a message, a rename, a pin or an archive", async () => {
		const { db, pg } = await realDb();
		await apply(
			db,
			event("first"),
			update("rename", { title: "New" }, START),
			update("pin", { pinned: true }, START),
			update("archive", { archived: true }, START),
		);
		expect(await pg.select().from(kernelConversations)).toEqual([]);
	});

	it("counts messages and keeps the newest activity time when a late event arrives", async () => {
		const { db } = await realDb();
		await seedChats(db);
		await apply(
			db,
			event("completion", { kind: "message.completed", createdAt: LATEST }),
			event("late", { createdAt: FOLLOW_UP }),
		);

		expect(await page(db)).toEqual([
			expect.objectContaining({
				conversationId: CHAT,
				channel: "home",
				messageCount: 3,
				createdAt: START,
				lastMessageAt: LATEST,
			}),
		]);
	});

	it("keeps a deleted chat out of the list after a late message and a retry", async () => {
		const { db, pg } = await realDb();
		await seedChats(db, {}, { conversationId: "home:visible" });
		await apply(
			db,
			update("delete", { conversation: { deletedAt: FOLLOW_UP } }, FOLLOW_UP),
			event("late", { kind: "message.completed", createdAt: LATEST }),
			update("retry", { deletedAt: LATEST }, LATEST),
		);

		const rows = await pg.select().from(kernelConversations);
		expect(rows.find((row) => row.conversationId === CHAT)?.deletedAt).toBe(
			FOLLOW_UP,
		);
		expect(
			(await page(db, { includeArchived: true })).map(
				(row) => row.conversationId,
			),
		).toEqual(["home:visible"]);
	});

	it("lists an archived chat only on request until it is restored", async () => {
		const { db } = await realDb();
		await seedChats(db);
		await apply(
			db,
			update("archive", { conversation: { archived: true } }, FOLLOW_UP),
		);
		expect(await page(db)).toEqual([]);
		expect(await page(db, { includeArchived: true })).toEqual([
			expect.objectContaining({ conversationId: CHAT, archivedAt: FOLLOW_UP }),
		]);

		await apply(db, update("restore", { archived: false }, LATEST));
		expect(await page(db)).toEqual([
			expect.objectContaining({ conversationId: CHAT, archivedAt: null }),
		]);
	});

	it("lets event handling continue when the index table is unavailable", async () => {
		const { db, engine } = await migratedCoreFixture();
		await engine.exec("DROP TABLE kernel_conversations");
		await applyKernelConversationEvent(db, event("first"));
	});
});

it("keeps a rename when more messages arrive", async () => {
	const { db } = await realDb();
	await seedChats(db, { title: "Invoice Sync", titleSource: "autoTitle" });
	await apply(
		db,
		update("rename", { title: "Quarterly Invoicing" }, FOLLOW_UP),
		event("next", {
			payload: { role: "user", content: "Different topic" },
			createdAt: LATEST,
		}),
	);
	expect((await page(db))[0]).toMatchObject({
		title: "Quarterly Invoicing",
		titleSource: "rename",
	});
});

describe("conversation index pages", () => {
	it("continues across a timestamp tie even when the cursor ID contains a separator", async () => {
		const { db } = await realDb();
		await seedChats(
			db,
			{ conversationId: "home:z" },
			{ conversationId: "home:b", lastMessageAt: FOLLOW_UP },
			{ conversationId: "home:b|thread", lastMessageAt: FOLLOW_UP },
			{ conversationId: "home:c", lastMessageAt: LATEST },
		);

		const firstPage = await page(db, { limit: 2 });
		expect(firstPage.map((row) => row.conversationId)).toEqual([
			"home:c",
			"home:b|thread",
		]);
		const cursor = parseKernelConversationCursor(
			encodeKernelConversationCursor(firstPage[1]!),
		);
		const secondPage = await page(db, { cursor, limit: 2 });
		expect(secondPage.map((row) => row.conversationId)).toEqual([
			"home:b",
			"home:z",
		]);
	});

	it.each([FOLLOW_UP, `${FOLLOW_UP}|`])(
		"rejects an incomplete cursor: %s",
		(cursor) => {
			expect(() => parseKernelConversationCursor(cursor)).toThrow(
				expect.objectContaining({ code: "BAD_REQUEST" }),
			);
		},
	);

	it("keeps a newer conversation from another organization out of the page", async () => {
		const { db } = await realDb();
		await seedChats(
			db,
			{},
			{
				organizationId: OTHER_ORG,
				conversationId: "home:theirs",
				lastMessageAt: LATEST,
			},
		);

		expect(
			(await page(db, { limit: 1 })).map((row) => row.conversationId),
		).toEqual([CHAT]);
		expect(
			(await page(db, { organizationId: OTHER_ORG })).map(
				(row) => row.conversationId,
			),
		).toEqual(["home:theirs"]);
	});
});

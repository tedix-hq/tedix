import { DatabaseSync } from "node:sqlite";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it } from "vite-plus/test";
import {
	encodeKernelConversationCursor,
	parseKernelConversationCursor,
	selectKernelConversationIndexPage,
} from "./conversation-index-reads";
import { applyKernelConversationEvent } from "./conversation-index-writes";
import { KERNEL_AUTO_TITLE_SOURCE } from "./conversation-title-text";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const CHAT = "home:chat";
const START = "2026-07-01T00:00:00.000Z";
const FOLLOW_UP = "2026-07-01T00:01:00.000Z";
const LATEST = "2026-07-01T00:02:00.000Z";

function realDb(): DbClient {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
${schemaDdl(kernelConversations)}
INSERT INTO organizations (id) VALUES ('${ORG}'), ('${OTHER_ORG}');
`);
	return createDbClient(createD1Facade(sqlite));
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
	it("counts messages and keeps the newest activity time when a late event arrives", async () => {
		const db = realDb();
		await apply(
			db,
			event("first"),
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
		const db = realDb();
		await apply(
			db,
			event("visible", { conversationId: "home:visible" }),
			event("first"),
			update("delete", { conversation: { deletedAt: FOLLOW_UP } }, FOLLOW_UP),
			event("late", { kind: "message.completed", createdAt: LATEST }),
			update("retry", { deletedAt: LATEST }, LATEST),
		);

		const rows = await db.select().from(kernelConversations);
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
		const db = realDb();
		await apply(
			db,
			event("first"),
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
		const db = createDbClient(createD1Facade(new DatabaseSync(":memory:")));
		await applyKernelConversationEvent(db, event("first"));
	});
});

describe("conversation origin", () => {
	it("classifies a pinned empty chat and keeps its agent stamp until a human replies", async () => {
		const db = realDb();
		await apply(
			db,
			update("pin", { pinned: true }, START),
			event("agent", {
				payload: { role: "user", origin: "agent" },
				createdAt: FOLLOW_UP,
			}),
			event("completion", {
				kind: "message.completed",
				payload: { role: "assistant" },
				createdAt: LATEST,
			}),
		);
		expect((await page(db))[0]?.origin).toBe("agent");

		await apply(
			db,
			event("human", {
				payload: { role: "user", origin: "human" },
				createdAt: LATEST,
			}),
		);
		expect((await page(db))[0]?.origin).toBe("human");
	});

	it("does not reclassify a chat with unstamped history after an agent reply", async () => {
		const db = realDb();
		await apply(
			db,
			event("legacy", { payload: { role: "user" } }),
			event("agent", {
				payload: { role: "user", origin: "agent" },
				createdAt: FOLLOW_UP,
			}),
		);
		expect((await page(db))[0]?.origin).toBeNull();
	});
});

describe("conversation titles", () => {
	it.each([false, true])(
		"keeps the first message title (row already pinned: %s)",
		async (pinned) => {
			const db = realDb();
			if (pinned) {
				await apply(db, update("pin", { pinned: true }, START));
			}
			await apply(
				db,
				event("first", {
					payload: { role: "user", content: "Review invoice sync" },
					createdAt: FOLLOW_UP,
				}),
				event("second", {
					payload: { role: "user", content: "Different topic" },
					createdAt: LATEST,
				}),
			);
			expect((await page(db))[0]).toMatchObject({
				title: "Review invoice sync",
				titleSource: "provisional",
			});
		},
	);

	it("upgrades a first-message title and keeps a rename ahead of a late auto-title", async () => {
		const db = realDb();
		await apply(
			db,
			event("first", {
				payload: { role: "user", content: "Review invoice sync" },
			}),
			update(
				"auto",
				{
					conversation: { title: "Invoice Sync" },
					source: KERNEL_AUTO_TITLE_SOURCE,
				},
				FOLLOW_UP,
			),
		);
		expect((await page(db))[0]).toMatchObject({
			title: "Invoice Sync",
			titleSource: "autoTitle",
		});

		await apply(
			db,
			update("rename", { title: "Quarterly Invoicing" }, LATEST),
			update(
				"late-auto",
				{ title: "Stale Title", source: KERNEL_AUTO_TITLE_SOURCE },
				LATEST,
			),
		);
		expect((await page(db))[0]).toMatchObject({
			title: "Quarterly Invoicing",
			titleSource: "rename",
		});
	});

	it("keeps a rename made before the first message", async () => {
		const db = realDb();
		await apply(
			db,
			update("rename", { title: "Prepared thread" }, START),
			event("first", {
				payload: { role: "user", content: "Review invoice sync" },
				createdAt: FOLLOW_UP,
			}),
		);
		expect((await page(db))[0]?.title).toBe("Prepared thread");
	});

	it.each([
		[
			"assistant completion",
			event("completion", {
				kind: "message.completed",
				payload: { role: "assistant", content: "Assistant answer" },
			}),
		],
		[
			"message without a role",
			event("no-role", { payload: { content: "Unattributed message" } }),
		],
		[
			"main thread",
			event("main", {
				conversationId: "home:main",
				payload: { role: "user", content: "Main thread message" },
			}),
		],
		[
			"smoke thread",
			event("smoke", {
				conversationId: "home:kernel-steering:1751328000000",
				payload: { role: "user", content: "Smoke test message" },
			}),
		],
	] as const)("does not title a %s", async (_scenario, entry) => {
		const db = realDb();
		await apply(db, entry);
		const [row] = await db.select().from(kernelConversations);
		expect(row).toMatchObject({ title: null, titleSource: null });
	});
});

describe("conversation index pages", () => {
	it("continues across a timestamp tie even when the cursor ID contains a separator", async () => {
		const db = realDb();
		await apply(
			db,
			event("old", { conversationId: "home:z", createdAt: START }),
			event("tie-short", { conversationId: "home:b", createdAt: FOLLOW_UP }),
			event("tie-long", {
				conversationId: "home:b|thread",
				createdAt: FOLLOW_UP,
			}),
			event("new", { conversationId: "home:c", createdAt: LATEST }),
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
		const db = realDb();
		await apply(
			db,
			event("mine"),
			event("theirs", {
				organizationId: OTHER_ORG,
				conversationId: "home:theirs",
				createdAt: LATEST,
			}),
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

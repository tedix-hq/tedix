import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { orgCapabilities } from "../schema/capabilities";
import { kernelConversationCapabilities } from "../schema/conversation-capabilities";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	attachConversationCapability,
	ConversationCapabilityConflictError,
	detachConversationCapability,
	listConversationCapabilities,
} from "./conversation-capabilities";

describe.each(["d1", "postgres"] as const)(
	"conversation capability references (%s)",
	(store) => {
		let db: DbClient;
		let close: () => void | Promise<void>;

		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				}))
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			}
			await db.insert(coreTable(db, organizations)).values([
				{ id: "org-1", name: "Org 1", slug: "org-1" },
				{ id: "org-2", name: "Org 2", slug: "org-2" },
			]);
			await db.insert(coreTable(db, orgCapabilities)).values([
				{
					id: "cap-a",
					organizationId: "org-1",
					name: "Cap A",
					slug: "cap-a",
					paceLayer: "record",
					status: "active",
					createdAt: "2026-09-01T00:00:00.000Z",
				},
				{
					id: "cap-b",
					organizationId: "org-1",
					name: "Cap B",
					slug: "cap-b",
					paceLayer: "record",
					status: "active",
					createdAt: "2026-09-01T00:00:00.000Z",
				},
				{
					id: "cap-c",
					organizationId: "org-1",
					name: "Cap C",
					slug: "cap-c",
					paceLayer: "record",
					status: "active",
					createdAt: "2026-09-01T00:00:00.000Z",
				},
				{
					id: "cap-d",
					organizationId: "org-2",
					name: "Cap D",
					slug: "cap-d",
					paceLayer: "record",
					status: "active",
					createdAt: "2026-09-01T00:00:00.000Z",
				},
			]);
		}, 30_000);

		beforeEach(async () => {
			await db.delete(coreTable(db, kernelConversationCapabilities));
		});

		afterAll(async () => {
			await close?.();
		});

		it("lists only the exact tenant and conversation in replay-name order", async () => {
			for (const row of [
				["own-b", "org-1", "chat-1", "cap-b", "beta"],
				["own-a", "org-1", "chat-1", "cap-a", "alpha"],
				["other-chat", "org-1", "chat-2", "cap-c", "gamma"],
				["foreign", "org-2", "chat-1", "cap-d", "delta"],
			] as const) {
				await attachConversationCapability(db, {
					id: row[0],
					organizationId: row[1],
					conversationId: row[2],
					capabilityId: row[3],
					replayName: row[4],
					attachedByType: "user",
					attachedById: "user-1",
					createdAt: "2026-09-03T00:00:00.000Z",
				});
			}

			const rows = await listConversationCapabilities(db, {
				organizationId: "org-1",
				conversationId: "chat-1",
			});
			expect(rows.map((row) => row.id)).toEqual(["own-a", "own-b"]);
		});

		it("cannot detach a reference through another tenant or conversation", async () => {
			await attachConversationCapability(db, {
				id: "ref-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				capabilityId: "cap-a",
				replayName: "deploy_release",
				attachedByType: "tedi",
				attachedById: "tedi-1",
				createdAt: "2026-09-03T00:00:00.000Z",
			});
			expect(
				await detachConversationCapability(db, {
					organizationId: "org-2",
					conversationId: "chat-1",
					referenceId: "ref-1",
				}),
			).toBeNull();
			expect(
				await detachConversationCapability(db, {
					organizationId: "org-1",
					conversationId: "chat-2",
					referenceId: "ref-1",
				}),
			).toBeNull();
			const detached = await detachConversationCapability(db, {
				organizationId: "org-1",
				conversationId: "chat-1",
				referenceId: "ref-1",
			});
			expect(detached?.id).toBe("ref-1");
		});

		it("is idempotent for the same name and target but rejects ambiguous replay names", async () => {
			const input = {
				id: "ref-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				capabilityId: "cap-a",
				replayName: "deploy_release",
				attachedByType: "user" as const,
				attachedById: "user-1",
				createdAt: "2026-09-03T00:00:00.000Z",
			};
			expect((await attachConversationCapability(db, input)).id).toBe("ref-1");
			expect(
				(await attachConversationCapability(db, { ...input, id: "retry" })).id,
			).toBe("ref-1");
			await expect(
				attachConversationCapability(db, {
					...input,
					id: "conflict",
					capabilityId: "cap-b",
				}),
			).rejects.toBeInstanceOf(ConversationCapabilityConflictError);
		});
	},
);

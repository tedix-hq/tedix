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
import { tediArtifacts } from "../schema/cognitive-runtime";
import { kernelConversationArtifactPins } from "../schema/conversation-artifact-pins";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	attachConversationArtifactPin,
	ConversationArtifactPinConflictError,
	detachConversationArtifactPin,
	listConversationArtifactPins,
} from "./conversation-artifact-pins";

const row = {
	id: "pin-1",
	organizationId: "org-1",
	conversationId: "chat-1",
	artifactId: "artifact-1",
	replayName: "approved_report",
	revisionDigest: "a".repeat(64),
	artifactUri: "r2://bucket/report",
	artifactName: "Report",
	artifactKind: "file",
	mimeType: "text/plain",
	attachedByType: "user" as const,
	attachedById: "user-1",
	createdAt: "2026-09-03T00:00:00.000Z",
};

describe.each(["d1", "postgres"] as const)(
	"conversation artifact pins (%s)",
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
			await db.insert(coreTable(db, tedis)).values([
				{
					id: "tedi-1",
					organizationId: "org-1",
					name: "Tedi 1",
					slug: "tedi-1",
				},
			]);
			await db.insert(coreTable(db, tediArtifacts)).values([
				{
					id: "artifact-1",
					organizationId: "org-1",
					tediId: "tedi-1",
					kind: "file",
					name: "Report",
				},
				{
					id: "artifact-2",
					organizationId: "org-1",
					tediId: "tedi-1",
					kind: "file",
					name: "Report 2",
				},
			]);
		}, 30_000);

		beforeEach(async () => {
			await db.delete(coreTable(db, kernelConversationArtifactPins));
		});

		afterAll(async () => {
			await close?.();
		});

		it("scopes list and detach by tenant plus conversation", async () => {
			await attachConversationArtifactPin(db, row);
			expect(
				await listConversationArtifactPins(db, {
					organizationId: "org-2",
					conversationId: "chat-1",
				}),
			).toEqual([]);
			expect(
				await detachConversationArtifactPin(db, {
					organizationId: "org-1",
					conversationId: "chat-2",
					pinId: row.id,
				}),
			).toBeNull();
			expect(
				(
					await detachConversationArtifactPin(db, {
						organizationId: "org-1",
						conversationId: "chat-1",
						pinId: row.id,
					})
				)?.revisionDigest,
			).toBe(row.revisionDigest);
		});

		it("is idempotent for identical pin and rejects conflicting replay names", async () => {
			expect((await attachConversationArtifactPin(db, row)).id).toBe("pin-1");
			expect(
				(await attachConversationArtifactPin(db, { ...row, id: "pin-retry" }))
					.id,
			).toBe("pin-1");
			await expect(
				attachConversationArtifactPin(db, {
					...row,
					id: "pin-conflict",
					artifactId: "artifact-2",
				}),
			).rejects.toBeInstanceOf(ConversationArtifactPinConflictError);
		});
	},
);

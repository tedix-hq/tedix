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
import { kernelConversationSessionPolicies } from "../schema/conversation-session-policies";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	clearConversationSessionPolicies,
	conversationSessionPolicyId,
	grantConversationSessionPolicy,
	listConversationSessionPolicies,
} from "./conversation-session-policies";

const scope = { organizationId: "org-1", conversationId: "chat-1" };

describe.each(["d1", "postgres"] as const)(
	"conversation session policies (%s)",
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
		}, 30_000);

		beforeEach(async () => {
			await db.delete(coreTable(db, kernelConversationSessionPolicies));
		});

		afterAll(async () => {
			await close?.();
		});

		it("grants once per scope and refreshes a repeat grant", async () => {
			const first = await grantConversationSessionPolicy(db, {
				...scope,
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
				reason: "target not active",
				now: "2026-11-04T10:00:00.000Z",
			});
			expect(first.id).toBe(
				conversationSessionPolicyId({ ...scope, scopeKey: "delegate:tedi-a" }),
			);
			const second = await grantConversationSessionPolicy(db, {
				...scope,
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-2",
				now: "2026-11-04T11:00:00.000Z",
			});
			expect(second.grantedById).toBe("user-2");
			const rows = await listConversationSessionPolicies(db, scope);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				scopeKey: "delegate:tedi-a",
				effect: "allow",
				grantedById: "user-2",
				createdAt: "2026-11-04T11:00:00.000Z",
			});
		});

		it("lists only the exact conversation and drops expired rows", async () => {
			await grantConversationSessionPolicy(db, {
				...scope,
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
				now: "2026-11-04T10:00:00.000Z",
			});
			await grantConversationSessionPolicy(db, {
				...scope,
				scopeKey: "delegate:tedi-b",
				grantedByType: "user",
				grantedById: "user-1",
				now: "2026-11-04T10:01:00.000Z",
				expiresAt: "2026-11-04T10:30:00.000Z",
			});
			await grantConversationSessionPolicy(db, {
				organizationId: "org-1",
				conversationId: "chat-2",
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
			});
			await grantConversationSessionPolicy(db, {
				organizationId: "org-2",
				conversationId: "chat-1",
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
			});
			const live = await listConversationSessionPolicies(db, scope, {
				now: "2026-11-04T11:00:00.000Z",
			});
			expect(live.map((row) => row.scopeKey)).toEqual(["delegate:tedi-a"]);
			const earlier = await listConversationSessionPolicies(db, scope, {
				now: "2026-11-04T10:10:00.000Z",
			});
			expect(earlier.map((row) => row.scopeKey)).toEqual([
				"delegate:tedi-a",
				"delegate:tedi-b",
			]);
		});

		it("clears one conversation without touching another", async () => {
			await grantConversationSessionPolicy(db, {
				...scope,
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
			});
			await grantConversationSessionPolicy(db, {
				organizationId: "org-1",
				conversationId: "chat-2",
				scopeKey: "delegate:tedi-a",
				grantedByType: "user",
				grantedById: "user-1",
			});
			await clearConversationSessionPolicies(db, scope);
			expect(await listConversationSessionPolicies(db, scope)).toEqual([]);
			expect(
				await listConversationSessionPolicies(db, {
					organizationId: "org-1",
					conversationId: "chat-2",
				}),
			).toHaveLength(1);
		});
	},
);

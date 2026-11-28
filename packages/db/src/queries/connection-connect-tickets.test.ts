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
import { connectionConnectTickets } from "../schema/connection-connect-tickets";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	getConnectionConnectTicketByHash,
	redeemConnectionConnectTicket,
	stageConnectionConnectTicket,
} from "./connection-connect-tickets";

describe.each(["d1", "postgres"] as const)(
	"connection connect tickets (%s)",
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
		}, 30_000);

		beforeEach(async () => {
			await db.delete(coreTable(db, connectionConnectTickets));
		});

		afterAll(async () => {
			await close?.();
		});

		it("stages, looks up by hash, and redeems once within tenant/user/expiry bounds", async () => {
			const staged = await stageConnectionConnectTicket(db, {
				id: "ticket-1",
				organizationId: "org-1",
				userId: "user-1",
				providerId: "github",
				scope: "user",
				connectionInstanceId: null,
				ticketHash: "hash-1",
				status: "staged",
				expiresAt: "2026-11-28T20:00:00.000Z",
				createdAt: "2026-11-28T19:00:00.000Z",
				redeemedAt: null,
			});
			expect(staged.status).toBe("staged");

			const found = await getConnectionConnectTicketByHash(db, "hash-1");
			expect(found?.id).toBe("ticket-1");
			expect(
				await getConnectionConnectTicketByHash(db, "missing"),
			).toBeUndefined();

			// Wrong org or user or expired cannot redeem
			expect(
				await redeemConnectionConnectTicket(db, {
					id: "ticket-1",
					organizationId: "org-2",
					userId: "user-1",
					now: "2026-11-28T19:30:00.000Z",
				}),
			).toBeUndefined();
			expect(
				await redeemConnectionConnectTicket(db, {
					id: "ticket-1",
					organizationId: "org-1",
					userId: "user-2",
					now: "2026-11-28T19:30:00.000Z",
				}),
			).toBeUndefined();
			expect(
				await redeemConnectionConnectTicket(db, {
					id: "ticket-1",
					organizationId: "org-1",
					userId: "user-1",
					now: "2026-11-28T20:00:00.000Z",
				}),
			).toBeUndefined();

			// First valid redeem succeeds
			const redeemed = await redeemConnectionConnectTicket(db, {
				id: "ticket-1",
				organizationId: "org-1",
				userId: "user-1",
				now: "2026-11-28T19:30:00.000Z",
			});
			expect(redeemed).toMatchObject({
				id: "ticket-1",
				status: "redeemed",
				redeemedAt: "2026-11-28T19:30:00.000Z",
			});

			// Second redeem fails
			expect(
				await redeemConnectionConnectTicket(db, {
					id: "ticket-1",
					organizationId: "org-1",
					userId: "user-1",
					now: "2026-11-28T19:31:00.000Z",
				}),
			).toBeUndefined();
		});
	},
);

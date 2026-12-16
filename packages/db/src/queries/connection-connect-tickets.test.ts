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
	pruneExpiredConnectionConnectTickets,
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

			expect(
				await redeemConnectionConnectTicket(db, {
					id: "ticket-1",
					organizationId: "org-1",
					userId: "user-1",
					now: "2026-11-28T19:31:00.000Z",
				}),
			).toBeUndefined();
		});

		it("prunes expired staged and old redeemed tickets but keeps unexpired ones", async () => {
			const base = {
				organizationId: "org-1",
				userId: "user-1",
				providerId: "github",
				scope: "user" as const,
				connectionInstanceId: null,
				createdAt: "2026-12-10T00:00:00.000Z",
			};
			await stageConnectionConnectTicket(db, {
				...base,
				id: "expired-staged",
				ticketHash: "h-1",
				status: "staged",
				expiresAt: "2026-12-10T00:10:00.000Z",
				redeemedAt: null,
			});
			await stageConnectionConnectTicket(db, {
				...base,
				id: "old-redeemed",
				ticketHash: "h-2",
				status: "redeemed",
				expiresAt: "2026-12-10T00:10:00.000Z",
				redeemedAt: "2026-12-10T00:05:00.000Z",
			});
			await stageConnectionConnectTicket(db, {
				...base,
				id: "unexpired",
				ticketHash: "h-3",
				status: "staged",
				expiresAt: "2026-12-16T12:10:00.000Z",
				redeemedAt: null,
			});

			const result = await pruneExpiredConnectionConnectTickets(
				db,
				new Date("2026-12-16T12:00:00.000Z"),
			);
			expect(result).toEqual({
				deletedRows: 2,
				batches: 1,
				stoppedBy: "drained",
			});
			expect(await getConnectionConnectTicketByHash(db, "h-1")).toBeUndefined();
			expect(await getConnectionConnectTicketByHash(db, "h-2")).toBeUndefined();
			expect((await getConnectionConnectTicketByHash(db, "h-3"))?.id).toBe(
				"unexpired",
			);
		});
	},
);

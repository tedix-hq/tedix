import { fileURLToPath } from "node:url";
import type { SQLWrapper } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import type {
	NewMcpPaymentAccount,
	NewMcpPaymentEvent,
	NewMcpPaymentPolicy,
	NewMcpPaymentReservation,
} from "../schema/mcp-payments";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	listMcpPaymentAccounts,
	listMcpPaymentReservations,
	updateMcpPaymentReservationStatus,
	upsertMcpPaymentAccount,
	upsertMcpPaymentReservation,
} from "./mcp-payments";
import {
	insertSettledMcpPaymentEventWithinBudget,
	sumSettledMcpPaymentAmount,
} from "./mcp-payments-budget-guard";
import {
	getMcpPaymentSpendSummary,
	insertMcpPaymentEvent,
	listMcpPaymentEvents,
} from "./mcp-payments-events";
import {
	disableMcpPaymentPolicy,
	getEffectiveMcpPaymentPolicy,
	listMcpPaymentPolicies,
	upsertMcpPaymentPolicy,
} from "./mcp-payments-policies";

const ORG = "org-payments";
const TEDI = "tedi-payments";
const SINCE = "2026-08-01 00:00:00";
const GUARD = { maxAmount: "1.00", since: SINCE };

let seq = 0;
function settledEvent(
	overrides: Partial<NewMcpPaymentEvent> = {},
): NewMcpPaymentEvent {
	seq += 1;
	return {
		id: `evt-${seq}`,
		requirementId: `req-${seq}`,
		eventType: "payment_settled",
		status: "settled",
		protocol: "x402",
		mode: "mock",
		network: "solana:devnet",
		asset: "USDC",
		currency: "USDC",
		amount: "0.40",
		recipient: "recipient-1",
		appSlug: "paymesh-demo",
		organizationId: ORG,
		toolId: "premium_research_brief",
		tediId: TEDI,
		settled: true,
		...overrides,
	} as NewMcpPaymentEvent;
}

for (const store of ["d1", "postgres"] as const) {
	describe(`lane 11b mcp payments core store: ${store}`, () => {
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
				})) {
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				}
			}
			await db.insert(coreTable(db, organizations)).values({
				id: ORG,
				name: "Payments",
				slug: "payments",
			});
			await db.insert(coreTable(db, tedis)).values({
				id: TEDI,
				organizationId: ORG,
				name: "Tedi",
				slug: "tedi",
			});
		}, 30_000);
		afterAll(async () => {
			await close?.();
		});

		it("enforces the settlement budget on both stores", async () => {
			expect(
				await insertSettledMcpPaymentEventWithinBudget(
					db,
					settledEvent(),
					GUARD,
				),
			).toBe(true);
			expect(
				await insertSettledMcpPaymentEventWithinBudget(
					db,
					settledEvent(),
					GUARD,
				),
			).toBe(true);
			expect(
				await insertSettledMcpPaymentEventWithinBudget(
					db,
					settledEvent(),
					GUARD,
				),
			).toBe(false);
			expect(
				await sumSettledMcpPaymentAmount(db, {
					organizationId: ORG,
					appSlug: "paymesh-demo",
					currency: "USDC",
					network: "solana:devnet",
					since: SINCE,
					toolId: "premium_research_brief",
				}),
			).toBeCloseTo(0.8);
			expect(
				await getMcpPaymentSpendSummary(db, {
					organizationId: ORG,
					since: SINCE,
					limit: 10,
				}),
			).toEqual([
				expect.objectContaining({
					appSlug: "paymesh-demo",
					toolId: "premium_research_brief",
					settledCount: 2,
				}),
			]);
			const events = await listMcpPaymentEvents(db, {
				organizationId: ORG,
				limit: 10,
			});
			expect(events).toHaveLength(2);
			expect(events[0]).toMatchObject({ status: "settled", settled: true });
		});

		it("admits only one concurrent settlement at the limit with overlapping guards", async () => {
			const batch = vi.spyOn(db, "batch");
			try {
				const appSlug = "concurrent-budget";
				const results = await Promise.all([
					insertSettledMcpPaymentEventWithinBudget(
						db,
						settledEvent({ appSlug, amount: "1.00" }),
						GUARD,
					),
					insertSettledMcpPaymentEventWithinBudget(
						db,
						settledEvent({ appSlug, amount: "1.00" }),
						{
							...GUARD,
							since: "2026-09-01 00:00:00",
							toolId: "premium_research_brief",
							tediId: TEDI,
						},
					),
				]);
				expect(results.sort()).toEqual([false, true]);
				// PGlite serializes transactions itself; also verify the lock is first
				// in each atomic batch so this catches its removal on real Postgres.
				if (store === "postgres") {
					expect(batch).toHaveBeenCalledTimes(2);
					const locks = batch.mock.calls.map(([statements]) => {
						expect(statements).toHaveLength(2);
						const lock = statements[0] as unknown as SQLWrapper;
						return new PgDialect().sqlToQuery(lock.getSQL());
					});
					expect(locks[0]!.sql).toBe(
						"select pg_advisory_xact_lock(hashtextextended($1, 0)) from (select 1) as budget_lock",
					);
					expect(locks[1]).toEqual(locks[0]);
				}
				expect(
					await sumSettledMcpPaymentAmount(db, {
						organizationId: ORG,
						appSlug,
						currency: "USDC",
						network: "solana:devnet",
						since: SINCE,
					}),
				).toBe(1);
			} finally {
				batch.mockRestore();
			}
		});

		it("upserts policies, accounts and reservations", async () => {
			const policy: NewMcpPaymentPolicy = {
				id: "policy-1",
				organizationId: ORG,
				tediId: TEDI,
				appSlug: "paymesh-demo",
				toolId: "premium_research_brief",
				currency: "USDC",
				network: "solana:devnet",
				maxAmount: "5.00",
				windowSeconds: 3600,
				mode: "enforce",
				createdBy: "test",
			};
			const savedPolicy = await upsertMcpPaymentPolicy(db, policy);
			expect(savedPolicy).toMatchObject({ id: "policy-1", enabled: true });
			expect(
				await getEffectiveMcpPaymentPolicy(db, {
					organizationId: ORG,
					tediId: TEDI,
					appSlug: "paymesh-demo",
					toolId: "premium_research_brief",
					currency: "USDC",
					network: "solana:devnet",
				}),
			).toMatchObject({ id: "policy-1" });
			expect(
				(
					await listMcpPaymentPolicies(db, {
						organizationId: ORG,
						limit: 10,
					})
				).map((row) => row.id),
			).toEqual(["policy-1"]);

			const account: NewMcpPaymentAccount = {
				id: "account-1",
				organizationId: ORG,
				tediId: TEDI,
				appSlug: "paymesh-demo",
				label: "Ops wallet",
				network: "solana:devnet",
				asset: "USDC",
				publicAddress: "So11111111111111111111111111111111111111112",
				metadata: { note: "test" },
				createdBy: "test",
			};
			expect(await upsertMcpPaymentAccount(db, account)).toMatchObject({
				id: "account-1",
				status: "active",
			});
			expect(
				(
					await listMcpPaymentAccounts(db, {
						organizationId: ORG,
						limit: 10,
					})
				).map((row) => row.id),
			).toEqual(["account-1"]);

			const reservation: NewMcpPaymentReservation = {
				id: "reservation-1",
				requirementId: "req-res-1",
				organizationId: ORG,
				tediId: TEDI,
				appSlug: "paymesh-demo",
				toolId: "premium_research_brief",
				accountId: "account-1",
				policyId: "policy-1",
				network: "solana:devnet",
				asset: "USDC",
				currency: "USDC",
				amount: "0.25",
				recipient: "recipient-1",
				expiresAt: "2027-01-01 00:00:00",
				metadata: { source: "test" },
			};
			expect(await upsertMcpPaymentReservation(db, reservation)).toMatchObject({
				id: "reservation-1",
				status: "reserved",
			});
			expect(
				await updateMcpPaymentReservationStatus(db, {
					requirementId: "req-res-1",
					organizationId: ORG,
					status: "settled",
					settledEventId: "evt-settled",
				}),
			).toMatchObject({ status: "settled", settledEventId: "evt-settled" });
			expect(
				(
					await listMcpPaymentReservations(db, {
						organizationId: ORG,
						limit: 10,
					})
				).map((row) => row.id),
			).toEqual(["reservation-1"]);
			await upsertMcpPaymentReservation(db, {
				...reservation,
				id: "reservation-2",
				requirementId: "req-res-2",
			});
			expect(
				(
					await listMcpPaymentReservations(db, {
						organizationId: ORG,
						requirementId: "req-res-1",
						limit: 10,
					})
				).map((row) => row.id),
			).toEqual(["reservation-1"]);
			expect(
				await disableMcpPaymentPolicy(db, {
					id: "policy-1",
					organizationId: ORG,
				}),
			).toMatchObject({ enabled: false });
			expect(
				await getEffectiveMcpPaymentPolicy(db, {
					organizationId: ORG,
					tediId: TEDI,
					appSlug: "paymesh-demo",
					toolId: "premium_research_brief",
					currency: "USDC",
					network: "solana:devnet",
				}),
			).toBeNull();
		});

		it("lists plain payment events", async () => {
			await insertMcpPaymentEvent(db, settledEvent({ id: "evt-plain" }));
			const events = await listMcpPaymentEvents(db, {
				organizationId: ORG,
				appSlug: "paymesh-demo",
				limit: 10,
			});
			expect(events.map((row) => row.id)).toContain("evt-plain");
		});
	});
}

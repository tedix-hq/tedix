import { sql } from "drizzle-orm";
import { DatabaseSync } from "node:sqlite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { billingProviderUsage } from "../../schema/billing-usage";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { schemaDdl } from "../../test/schema-ddl";
import { getWorkstationCostCoverage } from "./workstation-cost-coverage";

const window = {
	organizationId: "fictional-org",
	periodStart: "2026-09-01T00:00:00.000Z",
	periodEnd: "2026-10-01T00:00:00.000Z",
};
const evidence = {
	pricingStatus: "allocated",
	allocation: {
		basis: "workstation_lease_wall_clock_share",
		chargeSourceRef: "fictional-bill",
		chargePeriod: "2026-08-28T00:00:00.000Z..2026-09-28T00:00:00.000Z",
		chargeTotalMicros: 1000,
		shareBasisPoints: 5000,
	},
};
/** Open a store whose `readOnly` fails the call if it writes anything. */
async function openStore(store: "d1" | "postgres") {
	if (store === "postgres") {
		const { db, engine, close } = await createMigratedPostgres();
		const readOnly = async <T>(read: () => Promise<T>) => {
			await engine.exec("SET default_transaction_read_only = on");
			try {
				return await read();
			} finally {
				await engine.exec("SET default_transaction_read_only = off");
			}
		};
		return { db, close, readOnly };
	}
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(schemaDdl(billingProviderUsage));
	const changes = () => sqlite.prepare("SELECT total_changes() AS n").get();
	const readOnly = async <T>(read: () => Promise<T>) => {
		const before = changes();
		const result = await read();
		expect(changes()).toEqual(before);
		return result;
	};
	return {
		db: createDbClient(createD1Facade(sqlite)),
		close: () => sqlite.close(),
		readOnly,
	};
}

for (const store of ["d1", "postgres"] as const)
	describe(`recorded workstation allocated coverage on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let readOnly: <T>(read: () => Promise<T>) => Promise<T>;
		let seq = 0;
		beforeAll(async () => {
			({ db, close, readOnly } = await openStore(store));
		}, 60_000);
		afterAll(() => close());
		beforeEach(async () => {
			await db.run(sql`DELETE FROM billing_provider_usage`);
		});
		async function insert(patch: Record<string, unknown> = {}) {
			const row: Record<string, unknown> = {
				id: `row-${++seq}`,
				organization_id: window.organizationId,
				created_at: "2026-09-20T00:00:00.000Z",
				provider: "cloudflare",
				model: "container:standard-1",
				usage_kind: "workstation_compute",
				unit: "compute_seconds",
				quantity: 10,
				provider_cost_micros: 500,
				provider_cost_quality: "provider_reconciled",
				occurred_at: "2026-09-20T00:00:00.000Z",
				metadata: JSON.stringify(evidence),
				...patch,
			};
			await db.run(
				sql`INSERT INTO billing_provider_usage (${sql.join(
					Object.keys(row).map((key) => sql.identifier(key)),
					sql`, `,
				)}) VALUES (${sql.join(
					Object.entries(row).map(([key, value]) =>
						key === "metadata" && store === "postgres"
							? sql`${value}::text::jsonb`
							: sql`${value}`,
					),
					sql`, `,
				)})`,
			);
		}

		it("scopes organization, provider units and lease-end half-open window without writes", async () => {
			await insert();
			await insert({
				provider_cost_quality: "estimated",
				provider_cost_micros: 0,
			});
			await insert({ provider_cost_quality: "unknown" });
			for (const patch of [
				{ organization_id: "another-org" },
				{ organization_id: null },
				{ provider: "cloudflare-containers" },
				{ unit: "seconds" },
				{ usage_kind: "voice_stt" },
				{ occurred_at: window.periodEnd },
				{ occurred_at: "2026-08-31T23:59:59.999Z" },
			])
				await insert(patch);
			await insert({
				occurred_at: window.periodStart,
				provider_cost_micros: 0,
			});
			const r = await readOnly(() => getWorkstationCostCoverage(db, window));
			expect(r.total).toEqual({ rowCount: 4, leaseSeconds: 40 });
			expect(r.reconciled.rowCount).toBe(2);
			expect(r.pending.rowCount).toBe(1);
			expect(r.unproven.rowCount).toBe(1);
			expect(r.knownAttributedCostMicros).toBe(500);
			expect(r.status).toBe("partial");
		});
		it("empty usage is unknown rather than free; allocated zero is evidenced", async () => {
			expect(
				(await getWorkstationCostCoverage(db, window))
					.knownAttributedCostMicros,
			).toBeNull();
			await insert({
				provider_cost_micros: 0,
				metadata: JSON.stringify({
					...evidence,
					allocation: { ...evidence.allocation, shareBasisPoints: 0 },
				}),
			});
			expect(await getWorkstationCostCoverage(db, window)).toMatchObject({
				knownAttributedCostMicros: 0,
				status: "recorded_rows_reconciled",
			});
		});
		const badMetadata = [
			"{",
			"null",
			"[]",
			"{}",
			JSON.stringify({ ...evidence, pricingStatus: "pending_allocation" }),
			...[
				{ basis: "other" },
				{ chargeSourceRef: " " },
				{ chargeSourceRef: "\t\n\u00a0\ufeff" },
				{ chargePeriod: "" },
				{ chargePeriod: "2026-09-01..2026-10-01" },
				{ chargePeriod: "2026-09-01T00:00:00Z..2026-09-01T00:00:00Z" },
				{ chargePeriod: "2026-10-01T00:00:00Z..2026-09-01T00:00:00Z" },
				{ chargePeriod: "2026-08-01T00:00:00Z..2026-09-01T00:00:00Z" },
				{ chargePeriod: "2026-09-01T00:00:00Z..2026-10-01T00:00:00Z..x" },
				{ chargeTotalMicros: -1 },
				{ chargeTotalMicros: 1.5 },
				{ chargeTotalMicros: "1000" },
				{ chargeTotalMicros: Number.MAX_SAFE_INTEGER + 1 },
				{ chargeTotalMicros: 499 },
				{ shareBasisPoints: -1 },
				{ shareBasisPoints: 10001 },
				{ shareBasisPoints: 0.1 },
				{ shareBasisPoints: null },
			].map((patch) =>
				JSON.stringify({
					...evidence,
					allocation: { ...evidence.allocation, ...patch },
				}),
			),
		];
		for (const metadata of badMetadata) {
			if (store === "postgres" && metadata === "{") {
				it("rejects malformed JSON at the storage boundary", async () => {
					await expect(insert({ metadata })).rejects.toMatchObject({
						code: "22P02",
					});
				});
				continue;
			}
			it(`keeps malformed allocation unproven: ${metadata}`, async () => {
				await insert({ metadata });
				expect(await getWorkstationCostCoverage(db, window)).toMatchObject({
					knownAttributedCostMicros: null,
					unproven: { rowCount: 1, leaseSeconds: 10 },
				});
			});
		}
		for (const patch of [
			{ quantity: -1 },
			{ quantity: 0.5 },
			{ quantity: Number.MAX_SAFE_INTEGER + 1 },
			{ provider_cost_micros: -1 },
			{ provider_cost_micros: 0.5 },
			{ provider_cost_micros: Number.MAX_SAFE_INTEGER + 1 },
		]) {
			if (store === "postgres" && Object.values(patch)[0] === 0.5) {
				it(`rejects fractional ${Object.keys(patch)[0]} at the storage boundary`, async () => {
					await expect(insert(patch)).rejects.toMatchObject({ code: "22P02" });
				});
				continue;
			}
			it(`refuses unsafe source numbers ${JSON.stringify(patch)}`, async () => {
				await insert(patch);
				await expect(getWorkstationCostCoverage(db, window)).rejects.toThrow();
			});
		}
		it("refuses unsafe aggregate quantity/cost, including individually safe rows", async () => {
			await insert({ quantity: Number.MAX_SAFE_INTEGER });
			await insert();
			await expect(getWorkstationCostCoverage(db, window)).rejects.toThrow();
		});
		it("compares ISO allocation instants across offsets", async () => {
			await insert({
				metadata: JSON.stringify({
					...evidence,
					allocation: {
						...evidence.allocation,
						chargePeriod:
							"2026-09-01T01:00:00+01:00..2026-10-01T01:00:00+01:00",
					},
				}),
			});
			expect(
				(await getWorkstationCostCoverage(db, window)).reconciled.rowCount,
			).toBe(1);
		});
		it("rejects reversed or invalid query windows", async () => {
			for (const patch of [
				{ periodEnd: window.periodStart },
				{ periodStart: "bad" },
				{ organizationId: " " },
			])
				await expect(
					getWorkstationCostCoverage(db, { ...window, ...patch }),
				).rejects.toThrow();
		});
		it("aggregates the full recorded window beyond allocator's 500-row batch", async () => {
			for (let n = 0; n < 501; n++)
				await insert({
					provider_cost_quality: "estimated",
					provider_cost_micros: 0,
				});
			expect(await getWorkstationCostCoverage(db, window)).toMatchObject({
				total: { rowCount: 501, leaseSeconds: 5010 },
				pending: { rowCount: 501, leaseSeconds: 5010 },
				knownAttributedCostMicros: null,
			});
		});
		it("refuses reconciled subtotal overflow without unsafe perrow evidence", async () => {
			const metadata = JSON.stringify({
				...evidence,
				allocation: {
					...evidence.allocation,
					chargeTotalMicros: Number.MAX_SAFE_INTEGER,
				},
			});
			await insert({ metadata, provider_cost_micros: Number.MAX_SAFE_INTEGER });
			await insert({ metadata, provider_cost_micros: 1 });
			await expect(getWorkstationCostCoverage(db, window)).rejects.toThrow();
		});
		for (const end of [
			"2026-09-31T00:00:00Z",
			"2026-09-28T24:00:00Z",
			"2026-09-28T00:60:00Z",
			"2026-09-28T00:00:60Z",
			"2026-09-28T00:00:00+24:00",
		])
			it(`invalid ISO allocation remains unproven: ${end}`, async () => {
				await insert({
					metadata: JSON.stringify({
						...evidence,
						allocation: {
							...evidence.allocation,
							chargePeriod: `2026-09-01T00:00:00Z..${end}`,
						},
					}),
				});
				expect(
					(await getWorkstationCostCoverage(db, window)).reconciled.rowCount,
				).toBe(0);
			});
	});

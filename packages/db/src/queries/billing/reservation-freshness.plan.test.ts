import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient, type DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { billingPlanVersions } from "../../schema/billing";
import { billingUsageReservations } from "../../schema/billing-usage";
import { organizations } from "../../schema/organizations";
import { tedis } from "../../schema/tedis";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getBillingReservationFreshness } from "./reservation-reads";

const NEWEST = "idx_billing_reservation_newest";
const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-17T12:00:00.000Z");

const LATEST = NOW - 2 * 60 * 60_000;

type Statistics =
	| "none"
	| "production-sized"
	| "analysed before the index"
	| "analysed";

const STATUSES = [
	"reserved",
	"settled",
	"released",
	"rejected",
	"expired",
] as const;

/**
 * Three months of admissions in four organizations, oldest 100 days ago and
 * newest two hours ago, in every status; a row written by the column default,
 * which has no "T" and no zone.
 */
function reservations() {
	const row = (id: string, createdAt: string, index = 0) => ({
		id,
		organizationId: `org-${index % 4}`,
		planVersionId: "plan-example",
		tediId: index % 3 ? `tedi-${index % 9}` : null,
		status: STATUSES[index % STATUSES.length]!,
		source: "kernel" as const,
		provider: "example",
		model: "example",
		periodStart: "2026-10-20T00:00:00.000Z",
		periodEnd: "2026-11-20T00:00:00.000Z",
		idempotencyKey: id,
		expiresAt: createdAt,
		createdAt,
	});
	return [
		...Array.from({ length: 3000 }, (_, i) =>
			row(
				`reservation-${i}`,
				new Date(LATEST - i * 48 * 60_000).toISOString(),
				i,
			),
		),
		row("default-clock", "2026-11-10 08:00:00", 1),
	];
}

function fixture(statistics: Statistics, withIndex = true) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insert = sqlite.prepare(
		"INSERT INTO billing_usage_reservations (id, organization_id, plan_version_id, tedi_id, status, source, provider, model, period_start, period_end, idempotency_key, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (const row of reservations()) insert.run(...Object.values(row));

	if (!withIndex) sqlite.exec(`DROP INDEX ${NEWEST}`);
	// The table held about 172,000 rows on 17 Nov 2026 (what the old read
	// walked per call). These statistics give the older indexes that size
	// and, like a database that has not been analysed since the migration,
	// hold no row for the new one. The per-key figures are estimates.
	if (statistics === "production-sized")
		sqlite.exec(`ANALYZE;
			DELETE FROM sqlite_stat1 WHERE tbl = 'billing_usage_reservations';
			INSERT INTO sqlite_stat1(tbl,idx,stat) VALUES
				('billing_usage_reservations','uniq_billing_reservation_idempotency','172142 1'),
				('billing_usage_reservations','idx_billing_reservation_org_status','172142 1700 600 1'),
				('billing_usage_reservations','idx_billing_reservation_status_expiry','172142 34000 1'),
				('billing_usage_reservations','idx_billing_reservation_plan','172142 21000'),
				('billing_usage_reservations','idx_billing_reservation_tedi_created','172142 400 1'),
				('billing_usage_reservations','idx_billing_reservation_org_created','172142 1700 1'),
				('billing_usage_reservations','idx_billing_reservation_trace','172142 2'),
				('billing_usage_reservations','idx_billing_reservation_org_run','172142 1700 3');
			ANALYZE sqlite_schema;`);
	else if (statistics !== "none") {
		sqlite.exec("ANALYZE");
		if (statistics === "analysed before the index")
			sqlite.exec(
				`DELETE FROM sqlite_stat1 WHERE idx = '${NEWEST}'; ANALYZE sqlite_schema;`,
			);
	}

	const plans: string[] = [];
	const explain = (query: string) =>
		sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
			.map((row) => String(row.detail))
			.join(" | ");
	const db = createDbClient(
		createD1Facade({
			prepare(query) {
				if (query.includes("billing_usage_reservations"))
					plans.push(explain(query));
				return sqlite.prepare(query);
			},
			exec: (query) => sqlite.exec(query),
		}),
	);
	return { sqlite, db, plans, explain };
}

async function expectFreshnessWindow(db: DbClient) {
	const newest = { maxCreatedAt: new Date(LATEST).toISOString() };
	const lastFreshMs = LATEST + 30 * DAY;
	expect(await getBillingReservationFreshness(db, NOW - DAY)).toEqual(newest);
	expect(await getBillingReservationFreshness(db, lastFreshMs)).toEqual(newest);
	expect(await getBillingReservationFreshness(db, lastFreshMs + 1)).toEqual({
		maxCreatedAt: null,
	});
}

describe.each<{ statistics: Statistics }>([
	{ statistics: "none" },
	{ statistics: "production-sized" },
	{ statistics: "analysed before the index" },
	{ statistics: "analysed" },
])("reservation freshness, statistics: $statistics", ({ statistics }) => {
	it("uses a bounded covering-index search for the newest reservation", async () => {
		const { db, plans } = fixture(statistics);
		expect(await getBillingReservationFreshness(db, NOW)).toEqual({
			maxCreatedAt: new Date(LATEST).toISOString(),
		});
		expect(plans).toEqual([
			`SEARCH billing_usage_reservations USING COVERING INDEX ${NEWEST} (created_at>?)`,
		]);
	});
});

it("indexes every reservation but excludes ordinary organization range reads", () => {
	const { sqlite, explain } = fixture("analysed");
	const count = (query: string) => Number(sqlite.prepare(query).get()?.total);
	expect(
		count(
			`SELECT COUNT(*) AS total FROM billing_usage_reservations INDEXED BY ${NEWEST} WHERE +created_at >= ''`,
		),
	).toBe(count("SELECT COUNT(*) AS total FROM billing_usage_reservations"));

	expect(() =>
		explain(
			`SELECT id FROM billing_usage_reservations INDEXED BY ${NEWEST} WHERE organization_id = ? AND created_at >= '' AND created_at >= ?`,
		),
	).toThrow(/no query solution/);
});

it.each([true, false])(
	"honors the 30-day cutoff on SQLite (index present: %s)",
	async (withIndex) => {
		await expectFreshnessWindow(fixture("analysed", withIndex).db);
	},
);

describe("reservation freshness on Postgres", () => {
	let pg: Awaited<ReturnType<typeof createMigratedPostgres>>;
	beforeAll(async () => {
		pg = await createMigratedPostgres();
		const { db } = pg;
		await db.insert(coreTable(db, organizations)).values(
			Array.from({ length: 4 }, (_, i) => ({
				id: `org-${i}`,
				name: `Org ${i}`,
				slug: `org-${i}`,
			})),
		);
		await db.insert(coreTable(db, tedis)).values(
			Array.from({ length: 9 }, (_, i) => ({
				id: `tedi-${i}`,
				organizationId: "org-0",
				name: `Tedi ${i}`,
				slug: `tedi-${i}`,
			})),
		);
		await db.insert(coreTable(db, billingPlanVersions)).values({
			id: "plan-example",
			planKey: "growth",
			version: 1,
			name: "Example",
			maxTedis: 1,
			maxCronJobsPerTedi: 1,
			maxIterationsPerTask: 1,
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		await db
			.insert(coreTable(db, billingUsageReservations))
			.values(reservations());
	}, 60_000);
	afterAll(() => pg?.close());

	it("honors the 30-day cutoff", async () => {
		await expectFreshnessWindow(pg.db);
	});
});

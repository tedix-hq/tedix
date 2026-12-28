import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { type DbClient } from "../../client";
import { organizations } from "../../schema-pg/tables/access";
import {
	billingPlanVersions,
	billingUsageReservations,
} from "../../schema-pg/tables/billing";
import { tedis } from "../../schema-pg/tables/tedis";
import { createMigratedPostgres } from "../../test/test-postgres";
import { getBillingReservationFreshness } from "./reservation-reads";

const DAY = 24 * 60 * 60_000;
const NOW = Date.parse("2026-11-17T12:00:00.000Z");

const LATEST = NOW - 2 * 60 * 60_000;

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

async function expectFreshnessWindow(db: DbClient) {
	const newest = { maxCreatedAt: new Date(LATEST).toISOString() };
	const lastFreshMs = LATEST + 30 * DAY;
	expect(await getBillingReservationFreshness(db, NOW - DAY)).toEqual(newest);
	expect(await getBillingReservationFreshness(db, lastFreshMs)).toEqual(newest);
	expect(await getBillingReservationFreshness(db, lastFreshMs + 1)).toEqual({
		maxCreatedAt: null,
	});
}

describe("reservation freshness on Postgres", () => {
	let pg: Awaited<ReturnType<typeof createMigratedPostgres>>;
	beforeAll(async () => {
		pg = await createMigratedPostgres();
		const { db } = pg;
		await db.insert(organizations).values(
			Array.from({ length: 4 }, (_, i) => ({
				id: `org-${i}`,
				name: `Org ${i}`,
				slug: `org-${i}`,
			})),
		);
		await db.insert(tedis).values(
			Array.from({ length: 9 }, (_, i) => ({
				runtimeProfileId: "fixture-runtime",
				id: `tedi-${i}`,
				organizationId: "org-0",
				name: `Tedi ${i}`,
				slug: `tedi-${i}`,
			})),
		);
		await db.insert(billingPlanVersions).values({
			id: "plan-example",
			planKey: "growth",
			version: 1,
			name: "Example",
			maxTedis: 1,
			maxCronJobsPerTedi: 1,
			maxIterationsPerTask: 1,
			effectiveAt: "2026-01-01T00:00:00.000Z",
		});
		await db.insert(billingUsageReservations).values(reservations());
	}, 60_000);
	afterAll(() => pg?.close());

	it("honors the 30-day cutoff", async () => {
		await expectFreshnessWindow(pg.db);
	});
});

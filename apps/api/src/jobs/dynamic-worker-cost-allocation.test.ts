import { expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { allocateDynamicWorkerCostForPeriod } from "./dynamic-worker-cost-allocation";

it("allocates a full day across organizations, retains missing identities, and replays exactly", async () => {
	const { db, engine } = await migratedCoreFixture();
	const period = {
		periodStart: "2026-11-01T00:00:00.000Z",
		periodEnd: "2026-11-02T00:00:00.000Z",
		totalCostMicros: 73_800_000,
		billedQuantity: 36900,
		evidenceRef: "fixture:daily-worker-charge",
	};
	const columns =
		"(id, organization_id, provider, model, usage_kind, unit, quantity, occurred_at, metadata, created_at)";
	await engine.query(
		`INSERT INTO billing_provider_usage ${columns}
  SELECT 'row-' || lpad(i::text, 5, '0'), CASE WHEN i % 2 = 1 THEN 'org-a' ELSE 'org-b' END,
   'cloudflare-dynamic-workers', 'dynamic-worker', 'other', 'units', 1, $1,
   '{"identity":"anonymous","surface":"gateway_model_code"}', '2026-11-01T00:00:00.000Z'
  FROM generate_series(0, 36592) AS i`,
		[period.periodStart],
	);
	const insert = (
		id: string,
		organizationId: string | null,
		occurredAt: string,
		metadata: string,
	) =>
		engine.query(
			`INSERT INTO billing_provider_usage ${columns}
  VALUES ($1, $2, 'cloudflare-dynamic-workers', 'dynamic-worker', 'other', 'units', 1, $3, $4, '2026-11-01T00:00:00.000Z')`,
			[id, organizationId, occurredAt, metadata],
		);
	await insert("named", "org-a", period.periodStart, '{"identity":"named"}');
	await insert(
		"unattributed",
		null,
		period.periodStart,
		'{"identity":"anonymous"}',
	);
	await insert(
		"next-day",
		"org-a",
		period.periodEnd,
		'{"identity":"anonymous"}',
	);
	const result = await allocateDynamicWorkerCostForPeriod(db, period);
	expect(result).toEqual({
		allocatedMicros: 73_186_000,
		unallocatedMicros: 614_000,
		rows: 36593,
	});
	expect(
		(
			await engine.query(
				"SELECT organization_id, SUM(provider_cost_micros)::int AS cost FROM billing_provider_usage WHERE provider_cost_quality = 'provider_reconciled' GROUP BY organization_id ORDER BY organization_id",
			)
		).rows,
	).toEqual([
		{ organization_id: "org-a", cost: 36_592_000 },
		{ organization_id: "org-b", cost: 36_594_000 },
	]);
	// Any rewritten row gets a new version, so equal versions mean no writes.
	const rowVersions = async () =>
		(
			await engine.query(
				"SELECT COUNT(*)::int AS n, md5(string_agg(id || ':' || xmin::text || ':' || ctid::text, ',' ORDER BY id)) AS versions FROM billing_provider_usage",
			)
		).rows[0];
	const before = await rowVersions();
	expect(before).toMatchObject({ n: 36596 });
	expect(await allocateDynamicWorkerCostForPeriod(db, period)).toEqual(result);
	expect(await rowVersions()).toEqual(before);
	expect(
		(
			await engine.query(
				"SELECT COUNT(*)::int AS n FROM billing_provider_usage WHERE provider_cost_quality = 'estimated'",
			)
		).rows[0],
	).toEqual({ n: 3 });
	// An absent provider quantity cannot be treated as full cost coverage.
	expect(
		await allocateDynamicWorkerCostForPeriod(db, {
			...period,
			billedQuantity: null,
		}),
	).toEqual({ allocatedMicros: 0, unallocatedMicros: 73_800_000, rows: 0 });
});

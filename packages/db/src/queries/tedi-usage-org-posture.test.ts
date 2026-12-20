import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
/**
 * The org-scoped compute-posture reads exist BECAUSE the platform-wide probe
 * next to them is not safe for a tenant surface: a busy platform would mask a
 * tenant whose rows stopped arriving, and another tenant's spend would appear
 * as this one's. Every test here is about the ownership predicate and about
 * keeping the raw discriminators intact so exactly one classifier decides
 * provenance.
 *
 * Fixture discipline: rows are inserted with the columns `ingestGatewayLogCosts`
 * writes (`apps/api/src/jobs/gateway-cost-ingestion.ts`), including the
 * `provider`/`data_quality`/`session_type` values it emits, and a NULL `org_id`
 * row for the one case the `require_org_id_for_attributed_calls` trigger
 * permits — an unattributed row with no organization.
 */

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { getOrgCallCostProvenanceGroups } from "./tedi-usage-reports";
import {
	getCostLedgerFreshness,
	getOrgCostLedgerFreshness,
} from "./tedi-usage-spend";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-08-13T12:00:00.000Z");
const WINDOW_FROM = new Date(NOW - 7 * 24 * 60 * 60 * 1000).toISOString();

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'One', 'one'), ('${OTHER_ORG}', 'Two', 'two');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', '${ORG}', 'One', 'one'), ('tedi-2', '${OTHER_ORG}', 'Two', 'two');
	`);
	return fixture;
}

let seq = 0;
async function insertCost(
	engine: PostgresTestEngine,
	input: {
		orgId: string | null;
		provider: string | null;
		dataQuality?: "ok" | "quarantined_no_pricing" | "quarantined_failed";
		sessionType?: "tedi" | "tedi_observer" | "kernel" | "unattributed";
		totalTokens?: number;
		estimatedCostUsd?: number | null;
		costBasis?:
			| "gateway_reported"
			| "governed_estimate"
			| "legacy_estimate"
			| "unknown";
		minutesAgo?: number;
	},
) {
	seq++;
	await engine.query(
		`INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model,
				provider, session_type, source, input_tokens, output_tokens,
				cache_read_tokens, cache_write_tokens, total_tokens,
				estimated_cost_usd, session_count, success, cached, data_quality,
				cost_basis
			) VALUES ($1, (SELECT id FROM tedis WHERE organization_id = $2), $2, $3, 'test-llm-gateway', $4, 'gpt-5.6-luna',
				$5, $6, 'ai-gateway-log', $7, 0, 0, 0, $8, $9, 1, true, false, $10, $11)`,
		[
			`cost-${seq}`,
			input.orgId,
			`log-${seq}`,
			new Date(NOW - (input.minutesAgo ?? 5) * 60_000).toISOString(),
			input.provider,
			input.sessionType ?? "tedi",
			input.totalTokens ?? 0,
			input.totalTokens ?? 0,
			input.estimatedCostUsd === undefined ? 0 : input.estimatedCostUsd,
			input.dataQuality ?? "ok",
			input.costBasis ?? "legacy_estimate",
		],
	);
}

describe("getOrgCostLedgerFreshness", () => {
	it("never lets another organization's rows make this one look fresh", async () => {
		const { db, engine } = await fixture();
		await insertCost(engine, {
			orgId: OTHER_ORG,
			provider: "azure-openai",
			minutesAgo: 1,
		});
		await insertCost(engine, {
			orgId: ORG,
			provider: "azure-openai",
			minutesAgo: 5 * 24 * 60,
		});

		const scoped = await getOrgCostLedgerFreshness(db, ORG, NOW);
		expect(scoped.count30d).toBe(1);
		expect(Date.parse(scoped.maxSnapshotAt as string)).toBe(
			NOW - 5 * 24 * 60 * 60_000,
		);

		// The platform probe deliberately sees both — that is exactly why it is
		// not the read a tenant surface may use.
		const platform = await getCostLedgerFreshness(db, NOW);
		expect(platform.count30d).toBe(2);
		expect(Date.parse(platform.maxSnapshotAt as string)).toBe(NOW - 60_000);
	});
});

describe("getOrgCallCostProvenanceGroups", () => {
	it("excludes other organizations and rows with no organization at all", async () => {
		const { db, engine } = await fixture();
		await insertCost(engine, {
			orgId: ORG,
			provider: "azure-openai",
			totalTokens: 100,
			estimatedCostUsd: 1,
		});
		await insertCost(engine, {
			orgId: OTHER_ORG,
			provider: "azure-openai",
			totalTokens: 999,
			estimatedCostUsd: 99,
		});
		// The one row shape the DB trigger permits without an organization. It is
		// genuinely orphaned spend, and it is INVISIBLE to every org-scoped read —
		// which is why the contract reports unattributed cost as a floor.
		await insertCost(engine, {
			orgId: null,
			provider: "azure-openai",
			sessionType: "unattributed",
			totalTokens: 500,
			estimatedCostUsd: 5,
		});

		const groups = await getOrgCallCostProvenanceGroups(db, ORG, WINDOW_FROM);
		expect(groups).toEqual([
			{
				costBasis: "legacy_estimate",
				provider: "azure-openai",
				dataQuality: "ok",
				sessionType: "tedi",
				hasCost: 1,
				hasTokens: 1,
				rowCount: 1,
				totalTokens: 100,
				costUsd: 1,
			},
		]);

		// Assert on the ROWS, not only the query result: all three persisted, so
		// the two absences above are the predicate working rather than a failed
		// insert.
		const { rows } = await engine.query(
			"SELECT COUNT(*)::int AS n FROM tedi_call_costs",
		);
		expect(rows[0]?.n).toBe(3);
	});
});

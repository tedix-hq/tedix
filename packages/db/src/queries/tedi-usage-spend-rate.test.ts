import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { getDailySpendRate } from "./tedi-usage-spend";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-1', 'org-1', 'One', 'one');
	`);
	return fixture;
}

let seq = 0;
async function insertCost(
	engine: PostgresTestEngine,
	input: {
		dataQuality?: "quarantined_no_pricing" | "quarantined_failed";
		estimatedCostUsd: number;
		hoursAgo?: number;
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
			) VALUES ($1, 'tedi-1', 'org-1', $2, 'test-llm-gateway', $3, 'fictional-model',
				'azure-openai', 'tedi', 'ai-gateway-log', 100, 0, 0, 0, 100,
				$4, 1, true, false, $5, 'legacy_estimate')`,
		[
			`cost-${seq}`,
			`log-${seq}`,
			new Date(
				Date.now() - (input.hoursAgo ?? 1) * 60 * 60 * 1000,
			).toISOString(),
			input.estimatedCostUsd,
			input.dataQuality ?? "ok",
		],
	);
}

describe("getDailySpendRate", () => {
	it("reports current quarantine separately and withholds the anomaly score", async () => {
		const { db, engine } = await fixture();
		await insertCost(engine, { estimatedCostUsd: 7, hoursAgo: 48 });
		await insertCost(engine, { estimatedCostUsd: 1 });
		await insertCost(engine, {
			estimatedCostUsd: 99,
			dataQuality: "quarantined_no_pricing",
		});

		const rate = await getDailySpendRate(db, null, 1);

		expect(rate.daily_usd).toBeNull();
		expect(rate.knownSubtotalUsd).toBe(1);
		expect(rate.quarantined_usd).toBe(99);
		expect(rate.daily_calls).toBe(2);
		expect(rate.quarantined_calls).toBe(1);
		expect(rate.anomaly_score).toBeNull();
	});

	it("withholds the comparison when the historical baseline is incomplete", async () => {
		const { db, engine } = await fixture();
		await insertCost(engine, { estimatedCostUsd: 7, hoursAgo: 48 });
		await insertCost(engine, {
			estimatedCostUsd: 100,
			dataQuality: "quarantined_failed",
			hoursAgo: 48,
		});
		await insertCost(engine, { estimatedCostUsd: 10 });

		const rate = await getDailySpendRate(db, null, 1);

		expect(rate.daily_usd).toBe(10);
		expect(rate.sevenDayAvgDailyUsd).toBeNull();
		expect(rate.anomaly_score).toBeNull();
	});

	it("scores a real spike when all spend is priced", async () => {
		const { db, engine } = await fixture();
		await insertCost(engine, { estimatedCostUsd: 7, hoursAgo: 48 });
		await insertCost(engine, { estimatedCostUsd: 10 });

		const rate = await getDailySpendRate(db, null, 1);

		expect(rate.anomaly_score).toBe(1);
	});
});

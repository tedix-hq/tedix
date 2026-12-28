import { postgresClientView } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { organizations } from "../schema-pg/tables/access";
import { tediCallCosts as pgCallCosts } from "../schema-pg/tables/tedis";
import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { configureLogStore } from "../log-stores";
import { logPartition } from "../schema/logs-db";
import { tediCallCosts } from "../schema/tedi-usage";
import { createD1Facade } from "../test/d1-facade";
import { tableDdl } from "../test/schema-ddl";
import { listOrgCallCostLedger } from "./usage-ledger";

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

async function fixture() {
	const { db, pg, close } = await createMigratedPostgres();
	onTestFinished(close);
	await pg.insert(organizations).values([
		{ id: "fictional-lighthouse", name: "Lighthouse", slug: "lighthouse" },
		{ id: "fictional-other", name: "Other", slug: "other" },
	]);
	const logs = new DatabaseSync(":memory:");
	const history = new DatabaseSync(":memory:");
	databases.push(logs, history);
	for (const sqlite of [logs, history]) {
		sqlite.exec(
			[tediCallCosts, logPartition]
				.flatMap((table) => tableDdl(table, { foreignKeys: false }))
				.join("\n"),
		);
		// Every logs database carries an open directory row (logs migration 0038).
		sqlite.exec(
			"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
		);
	}
	configureLogStore(
		db,
		{
			LOGS_DB: createD1Facade(logs),
			LOGS_DB_1: createD1Facade(history),
		},
		[],
		postgresClientView(db),
	);
	const seed = (
		sqlite: DatabaseSync,
		id: string,
		day: string,
		org = "fictional-lighthouse",
		tokens = 10,
	) => {
		sqlite
			.prepare(`INSERT INTO tedi_call_costs
			(id, org_id, gateway_log_id, gateway_id, snapshot_at, model, total_tokens, estimated_cost_usd, source)
			VALUES (?, ?, ?, 'gateway', ?, 'fictional-model', ?, 0.01, 'ai-gateway-log')`)
			.run(id, org, id, day, tokens);
	};
	const seedCore = (id: string, snapshotAt: string, totalTokens = 10) =>
		pg.insert(pgCallCosts).values({
			id,
			snapshotAt,
			totalTokens,
			gatewayLogId: id,
			gatewayId: "gateway",
			model: "fictional-model",
			orgId: "fictional-lighthouse",
			estimatedCostUsd: 0.01,
		});
	return { db, logs, history, seed, seedCore };
}

describe("organization cost ledger archives", () => {
	it("merges historical partitions, keeps main during overlap, scopes tenants, and pages by the merged cursor", async () => {
		const { db, logs, history, seed, seedCore } = await fixture();
		await seedCore("recent", "2026-10-20");
		await seedCore("overlap", "2024-09-02", 99);
		seed(logs, "overlap", "2024-09-02");
		seed(logs, "moved", "2024-09-01");
		seed(history, "oldest", "2024-08-01");
		seed(history, "other-tenant", "2026-10-21", "fictional-other");
		const first = await listOrgCallCostLedger(db, {
			organizationId: "fictional-lighthouse",
			limit: 2,
		});
		expect(first.map((row) => row.id)).toEqual(["recent", "overlap"]);
		expect(first[1]?.totalTokens).toBe(99);
		const last = first[1]!;
		const next = await listOrgCallCostLedger(db, {
			organizationId: "fictional-lighthouse",
			limit: 2,
			cursor: { id: last.id, snapshotAt: last.snapshotAt },
		});
		expect(next.map((row) => row.id)).toEqual(["moved", "oldest"]);
		expect(next[0]).toMatchObject({
			orgId: "fictional-lighthouse",
			estimatedCostUsd: 0.01,
			providerCostEvidence: null,
			sourceRetired: false,
		});
	});

	it("hydrates more than one archive batch and applies time filters in every partition", async () => {
		const { db, logs, history, seed } = await fixture();
		for (let i = 0; i < 105; i++)
			seed(logs, `moved-${String(i).padStart(3, "0")}`, "2024-09-01");
		seed(history, "too-old", "2023-01-01");
		const rows = await listOrgCallCostLedger(db, {
			organizationId: "fictional-lighthouse",
			from: "2024-01-01",
			to: "2025-01-01",
			limit: 105,
		});
		expect(rows).toHaveLength(105);
		expect(new Set(rows.map((row) => row.id)).size).toBe(105);
		expect(rows[0]?.id).toBe("moved-104");
	});
});

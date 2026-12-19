import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { tediCallCosts } from "@tedix/db/schema/tedi-usage";
import { tedis } from "@tedix/db/schema/tedis";
import { providerExecutionAttempts } from "@tedix/db/schema/provider-executions";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "../../../../../packages/db/src/test/d1-facade";
import { schemaDdl } from "../../../../../packages/db/src/test/schema-ddl";
import type { BaseContext } from "../orpc";
import { tediUsageContractRouter } from "./tedi-usage";

const ORG = "5eed0033-0000-4000-8000-000000000045";
const TEDI = "5eed0044-0000-4000-8000-000000000045";
const NOW = new Date("2026-10-10T12:00:00.000Z");

function migration(name: string) {
	return readFileSync(
		new URL(
			`../../../../../packages/db/drizzle/${name}/migration.sql`,
			import.meta.url,
		),
		"utf8",
	);
}

async function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(migration("20261007112224_provider_cost_evidence"));
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(organizations, tedis, tediCallCosts, providerExecutionAttempts),
	);
	const db = createDbClient(createD1Facade(sqlite));
	await db
		.insert(organizations)
		.values({ id: ORG, name: "Cache Org", slug: "cache-org" });
	await db.insert(tedis).values({
		id: TEDI,
		organizationId: ORG,
		name: "Cache",
		slug: "cache",
	});
	await db.insert(tediCallCosts).values({
		id: "call-1",
		orgId: ORG,
		tediId: TEDI,
		gatewayLogId: "log-call-1",
		gatewayId: "gateway",
		snapshotAt: NOW.toISOString(),
		model: "model-a",
		sessionType: "tedi",
		inputTokens: 1000,
		outputTokens: 20,
		cacheReadTokens: 900,
		cacheWriteTokens: 0,
		totalTokens: 1020,
		costBasis: "governed_estimate",
		sessionCount: 1,
	});
	return db;
}

function context(db: ReturnType<typeof createDbClient>): BaseContext {
	return {
		authType: "apikey",
		organizationId: ORG,
		userRole: "owner",
		apiKey: {
			id: "key",
			name: "fictional",
			organizationId: ORG,
			scopes: ["tedis:read"],
		},
		db,
		env: { ENVIRONMENT: "test", DB: {} },
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc/tedi-usage"),
	} as unknown as BaseContext;
}

describe("tedi usage cache hit rate", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("counts cache reads once against input tokens and gives no low-cache recommendation", async () => {
		const db = await fixture();
		const client = createRouterClient(tediUsageContractRouter, {
			context: context(db),
		});
		const result = await client.getTediUsage({
			tediId: TEDI,
			period: "30d",
			includeRecommendations: true,
		});

		expect(result.totals.inputTokens).toBe(1000);
		expect(result.totals.cacheReadTokens).toBe(900);
		expect(result.efficiency.cacheHitRate).toBe(0.9);
		expect(
			result.recommendations.some((text) =>
				text.startsWith("Low cache hit rate"),
			),
		).toBe(false);
	});

	it("caps the 30-day call list at 500 and summarises the full period", async () => {
		const db = await fixture();
		const extra = 600;
		const rows = Array.from({ length: extra }, (_, i) => ({
			id: `extra-${i}`,
			orgId: ORG,
			tediId: TEDI,
			gatewayLogId: `log-extra-${i}`,
			gatewayId: "gateway",
			snapshotAt: new Date(NOW.getTime() - (i + 1) * 600_000).toISOString(),
			model: i % 2 ? "model-a" : "model-b",
			sessionType: "tedi" as const,
			inputTokens: 10,
			outputTokens: 5,
			totalTokens: 15,
			costBasis: "governed_estimate" as const,
			sessionCount: 1,
		}));
		for (let i = 0; i < rows.length; i += 4)
			await db.insert(tediCallCosts).values(rows.slice(i, i + 4));
		const client = createRouterClient(tediUsageContractRouter, {
			context: context(db),
		});
		const result = await client.getCallCosts({ tediId: TEDI, period: "30d" });
		const usage = await client.getTediUsage({
			tediId: TEDI,
			period: "30d",
			includeRecommendations: false,
		});

		expect(result.costs).toHaveLength(500);
		expect(result.summary.reduce((n, m) => n + m.snapshotCount, 0)).toBe(
			extra + 1,
		);
		expect(result.summary.reduce((n, m) => n + m.totalTokens, 0)).toBe(
			1020 + extra * 15,
		);
		expect(result.sourceSummary.reduce((n, m) => n + m.rowCount, 0)).toBe(
			usage.totals.callCount,
		);
		const filtered = await client.getCallCosts({
			tediId: TEDI,
			period: "30d",
			model: "model-b",
		});
		expect(filtered.summary.map((m) => m.model)).toEqual(["model-b"]);
		expect(filtered.summary[0]?.snapshotCount).toBe(extra / 2);
	});
});

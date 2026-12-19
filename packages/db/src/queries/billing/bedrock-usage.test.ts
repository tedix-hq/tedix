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
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient } from "../../query-client";
import { organizations } from "../../schema/organizations";
import { providerExecutionAttempts } from "../../schema/provider-executions";
import {
	gatewayLogIngestionCursors,
	tediCallCosts,
} from "../../schema/tedi-usage";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPGlite } from "../../test/pglite-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	bedrockMeterCoverageId,
	listGatewayBedrockConverseUsage,
	readBedrockMeterSpend,
	sumBedrockAccountLedgerCost,
} from "./bedrock-usage";

import {
	lastProviderKeyCalls,
	listProviderKeyUsage,
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	readProviderKeyLedger,
	sumProviderKeySpend,
} from "./provider-key-spend";

const ACCOUNT = "111122223333";
const AT = "2026-12-09T11:20:00.000Z";

async function openStore(store: "d1" | "postgres") {
	if (store === "postgres") {
		const { db, close } = await createMigratedPGlite();
		await db.insert(coreTable(db, organizations)).values(
			["org-customer", "org-runner", "other-org"].map((id) => ({
				id,
				name: id,
				slug: id,
			})),
		);
		return { db, close };
	}
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	for (const table of [
		providerExecutionAttempts,
		tediCallCosts,
		gatewayLogIngestionCursors,
	])
		sqlite.exec(schemaDdl(table));
	const db = createDbQueryClient(createD1Facade(sqlite)) as unknown as DbClient;
	return { db, close: () => sqlite.close() };
}

async function seed(db: DbClient) {
	for (const table of [
		tediCallCosts,
		providerExecutionAttempts,
		gatewayLogIngestionCursors,
	])
		await db.delete(coreTable(db, table));
	const executions = [
		["converse", "bedrock-converse", ACCOUNT, "runtime", "us-east-1"],
		["mantle", "bedrock-messages", ACCOUNT, "mantle", "us-east-1"],
		[
			"other-account",
			"bedrock-converse",
			"999988887777",
			"runtime",
			"us-east-1",
		],
		["other-region", "bedrock-converse", ACCOUNT, "runtime", "eu-west-1"],
	] as const;
	await db.insert(coreTable(db, providerExecutionAttempts)).values(
		executions.map(([id, apiKind, account, endpoint, region]) => ({
			id,
			organizationId: "org-customer",
			source: "runtime",
			idempotencyKey: id,
			settlementMode: "external" as const,
			providerKeyId: id === "other-region" ? "key/aws-bedrock-europe" : null,
			provider: "aws-bedrock" as const,
			requestModel: "m",
			gatewayAccountId: "cf",
			gatewayId: "llm",
			transportKind: "gateway-https" as const,
			apiKind,
			providerResource: account,
			providerOrigin:
				endpoint === "runtime"
					? `https://bedrock-runtime.${region}.amazonaws.com`
					: `https://bedrock-mantle.${region}.api.aws`,
			deployment: "m",
			deploymentScope: "[]",
			authorizedAt: "2026-12-09T11:19:00.000Z",
			sendBefore: "2026-12-09T11:29:00.000Z",
		})),
	);
	const cost = (
		id: string,
		patch: Partial<typeof tediCallCosts.$inferInsert>,
	): typeof tediCallCosts.$inferInsert => ({
		id,
		gatewayLogId: id,
		gatewayId: "llm",
		snapshotAt: AT,
		model: "m",
		provider: "aws-bedrock",
		inputTokens: 100,
		estimatedCostUsd: 0.25,
		sessionType: "kernel",
		...patch,
	});
	for (const row of [
		...executions.map(([id]) =>
			cost(`gw-${id}`, { executionId: id, orgId: "org-customer" }),
		),
		cost("metered", {
			gatewayId: "aws-cloudwatch",
			orgId: "org-runner",
			providerResource: ACCOUNT,
			estimatedCostUsd: 2,
		}),
		cost("metered-unpriced", {
			gatewayId: "aws-cloudwatch",
			orgId: "org-runner",
			providerResource: ACCOUNT,
			estimatedCostUsd: null,
		}),
	])
		await db.insert(coreTable(db, tediCallCosts)).values(row);
}

const window = {
	from: "2026-12-09T11:15:00.000Z",
	to: "2026-12-09T11:30:00.000Z",
};

for (const store of ["d1", "postgres"] as const)
	describe(`Bedrock usage ledger reads on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			({ db, close } = await openStore(store));
		}, 60_000);
		afterAll(() => close());
		beforeEach(() => seed(db));

		it("reads account spend only through the meter's saved coverage", async () => {
			const params = {
				organizationId: "org-runner",
				accountId: ACCOUNT,
				since: window.from,
				windowStart: "2026-12-09T11:25:00.000Z",
			};
			expect(await readBedrockMeterSpend(db, params)).toBeNull();
			await db.insert(coreTable(db, gatewayLogIngestionCursors)).values({
				gatewayId: bedrockMeterCoverageId("org-runner", ACCOUNT),
				lastLogCreatedAt: window.to,
				lastLogId: "meter",
			});
			// Metered $2 plus the account's three gateway calls; the other account's is excluded.
			expect(await readBedrockMeterSpend(db, params)).toEqual({
				coveredThrough: window.to,
				sinceUsd: 2.75,
				inWindowUsd: 0,
				unpricedRows: 1,
			});
		});

		it("subtracts only gateway Converse calls from the same account and region", async () => {
			const rows = await listGatewayBedrockConverseUsage(db, {
				accountId: ACCOUNT,
				region: "us-east-1",
				...window,
			});
			expect(rows).toEqual([
				expect.objectContaining({
					model: "m",
					snapshotAt: AT,
					inputTokens: 100,
				}),
			]);
		});

		it("attributes two same-account Bedrock keys in different regions independently", async () => {
			const us = {
				vendor: "aws-bedrock" as const,
				accountId: ACCOUNT,
				region: "us-east-1",
				secretRef: "US",
			};
			const eu = { ...us, region: "eu-west-1", secretRef: "EU" };
			const params = { organizationId: "org-customer", since: window.from };
			const east = {
				...params,
				...providerKeySpendAttribution({}, "key/aws-bedrock", us),
			};
			const europe = {
				...params,
				...providerKeySpendAttribution({}, "key/aws-bedrock-europe", eu),
			};

			expect(await sumProviderKeySpend(db, east)).toEqual({
				costUsd: 0.5,
				calls: 2,
			});
			expect(await sumProviderKeySpend(db, europe)).toEqual({
				costUsd: 0.25,
				calls: 1,
			});
			expect(await listProviderKeyUsage(db, europe)).toEqual([
				expect.objectContaining({ model: "m", costUsd: 0.25, calls: 1 }),
			]);
		});

		it("attributes a month of ledger calls without counting other tenants, regions or missing prices as spend", async () => {
			const snapshotAt =
				store === "postgres"
					? sql`to_char(TIMESTAMP '2026-12-01' + i * 37 * INTERVAL '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
					: sql`strftime('%Y-%m-%dT%H:%M:%fZ', '2026-12-01', '+' || (i*37) || ' seconds')`;
			await db.run(sql`
			WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<29999)
			INSERT INTO tedi_call_costs
				(id, org_id, gateway_log_id, gateway_id, snapshot_at, model, provider, source,
				session_count, provider_execution_id, estimated_cost_usd, success)
			SELECT 'scale-' || i, CASE WHEN i % 4 = 3 THEN 'other-org' ELSE 'org-customer' END,
				'scale-' || i, CASE WHEN i % 4 = 1 THEN 'provider-key-attempt' ELSE 'llm' END,
				${snapshotAt},
				'model-' || (i % 60), 'aws-bedrock', 'key/aws-bedrock:runner', 1,
				CASE WHEN i % 4 = 0 THEN 'converse' WHEN i % 4 = 2 THEN 'other-region' END,
				CASE WHEN i % 4 = 0 THEN 0.125 ELSE NULL END, i % 4 = 0
			FROM seq
		`);
			const report = await readProviderKeyLedger(db, {
				organizationId: "org-customer",
				since: providerKeySpendMonthStart(new Date(AT)),
				...providerKeySpendAttribution({}, "key/aws-bedrock", {
					vendor: "aws-bedrock",
					accountId: ACCOUNT,
					region: "us-east-1",
					secretRef: "US",
				}),
			});
			expect(report.usage.reduce((total, row) => total + row.calls, 0)).toBe(
				15002,
			);
			expect(report.usage.reduce((total, row) => total + row.costUsd, 0)).toBe(
				938,
			);
			expect(report.unpricedCalls).toBe(7500);
			expect(report.lastErrorModel).toBe("model-57");
		});

		it("counts an admin test call toward only the key it tested", async () => {
			await db.insert(coreTable(db, tediCallCosts)).values({
				id: "test-call",
				gatewayLogId: "provider-test:1",
				gatewayId: "provider-test",
				source: "key/aws-bedrock-europe:test",
				orgId: "org-customer",
				snapshotAt: AT,
				model: "m",
				provider: "aws-bedrock",
				inputTokens: 10,
				estimatedCostUsd: 0.1,
				sessionType: "kernel",
				sessionCount: 1,
			});
			const key = {
				vendor: "aws-bedrock" as const,
				accountId: ACCOUNT,
				region: "eu-west-1",
				secretRef: "EU",
			};
			const params = { organizationId: "org-customer", since: window.from };
			expect(
				await sumProviderKeySpend(db, {
					...params,
					...providerKeySpendAttribution({}, "key/aws-bedrock-europe", key),
				}),
			).toEqual({ costUsd: 0.35, calls: 2 });
			expect(
				await sumProviderKeySpend(db, {
					...params,
					...providerKeySpendAttribution({}, "key/aws-bedrock", {
						...key,
						region: "us-east-1",
					}),
				}),
			).toEqual({ costUsd: 0.5, calls: 2 });
		});

		it("reports a key's last call from relayed Attempt rows within the spend window", async () => {
			const relayed = (
				id: string,
				snapshotAt: string,
				patch: Partial<typeof tediCallCosts.$inferInsert> = {},
			): typeof tediCallCosts.$inferInsert => ({
				id,
				gatewayLogId: `provider-key-attempt:attempt-1:${id}`,
				gatewayId: "provider-key-attempt",
				source: "key/anthropic:runner",
				orgId: "org-customer",
				snapshotAt,
				model: "claude",
				provider: "anthropic",
				sessionType: "kernel",
				sessionCount: 1,
				...patch,
			});
			await db.insert(coreTable(db, tediCallCosts)).values([
				relayed("before-month", "2026-11-30T23:00:00.000Z"),
				relayed("ok", "2026-12-09T10:00:00.000Z"),
				relayed("failed", "2026-12-09T09:00:00.000Z", {
					success: false,
					model: "claude-bad",
				}),
				relayed("old-failure", "2026-11-29T09:00:00.000Z", { success: false }),
			]);
			const key = {
				vendor: "anthropic" as const,
				secretRef: "ANTHROPIC",
			};
			const params = {
				organizationId: "org-customer",
				since: providerKeySpendMonthStart(new Date(AT)),
				...providerKeySpendAttribution({}, "key/anthropic", key),
			};
			expect(await lastProviderKeyCalls(db, params)).toEqual({
				lastSuccessAt: "2026-12-09T10:00:00.000Z",
				lastErrorAt: "2026-12-09T09:00:00.000Z",
				lastErrorModel: "claude-bad",
			});
			expect(
				await lastProviderKeyCalls(db, {
					...params,
					since: "2026-12-10T00:00:00.000Z",
				}),
			).toEqual({
				lastSuccessAt: null,
				lastErrorAt: null,
				lastErrorModel: null,
			});
		});

		it("totals metered rows and every gateway call the account served", async () => {
			expect(
				await sumBedrockAccountLedgerCost(db, {
					accountId: ACCOUNT,
					meteredOrganizationId: "org-runner",
					...window,
				}),
			).toEqual({
				// Metered 2 + gateway converse, mantle and other-region 0.25 each.
				costMicros: 2_750_000,
				rows: 5,
				unpricedRows: 1,
				meteredCostMicros: 2_000_000,
				gatewayCostMicros: 750_000,
			});
		});
	});

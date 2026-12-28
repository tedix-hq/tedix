import { DatabaseSync } from "node:sqlite";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { billingProviderCostEvidenceVersions as evidence } from "@tedix/db/schema-pg/tables/billing";
import { tedis, tediCallCosts } from "@tedix/db/schema-pg/tables/tedis";
import { createRouterClient } from "@orpc/server";
import { eq } from "drizzle-orm";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import type { DbClient } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import {
	configureLogStore,
	createLogPartitionClient,
} from "@tedix/db/log-stores";
import {
	buildProviderExecutionInsertStatement,
	getProviderExecutionsByIds,
} from "@tedix/db/queries/provider-executions";
import { listOrgCallCostLedger } from "@tedix/db/queries/usage-ledger";
import { logPartition } from "@tedix/db/schema/logs-db";
import { providerExecutionAttempts } from "@tedix/db/schema/provider-executions";
import {
	type NewTediCallCost,
	tediCallCosts as partitionCosts,
} from "@tedix/db/schema/tedi-usage";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "@tedix/db/utils/log-archive";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { rebuildClosedCostRollups } from "../../jobs/daily-billing-and-catalog-maintenance";
import { mapRowToCallCost } from "../../jobs/gateway-provider-call-cost";
import type { BaseContext } from "../orpc";
import { orgUsageContractRouter } from "./usage-ledger";

vi.mock("@tedix/db/queries/usage-ledger", { spy: true });
vi.mock("@tedix/db/queries/billing/credit-pool", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/billing/credit-pool")>()),
	getCreditPoolSnapshot: async () => ({
		planKey: "growth",
		status: "active",
		includedCredits: 15_000,
		usedCredits: 1_000,
	}),
}));
vi.mock("@tedix/db/queries/runtime-entitlements", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/runtime-entitlements")
	>()),
	getRuntimeEntitlement: async () => ({ limits: { maxTedis: 5 } }),
}));

const ORG = "5eed0033-0000-4000-8000-000000000044";
const OTHER_ORG = "5eed0033-0000-4000-8000-000000000045";
const NOW = new Date("2026-10-10T12:00:00.000Z");
const USAGE = { organizationId: ORG, period: "30d" } as const;

function clientFor(db: DbClient, scopes = ["billing:read"]) {
	return createRouterClient(orgUsageContractRouter, {
		context: {
			authType: "apikey",
			organizationId: ORG,
			userRole: "owner",
			apiKey: { id: "key", name: "fictional", organizationId: ORG, scopes },
			db,
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			url: new URL("https://api.example.test/rpc/org-usage"),
		} as unknown as BaseContext,
	});
}

async function fixture() {
	const { db } = await migratedCoreFixture();
	await db.insert(organizations).values([
		{ id: ORG, name: "Rollup Org", slug: "rollup-org" },
		{ id: OTHER_ORG, name: "Other Org", slug: "other-org" },
	]);
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "tedi-a",
		organizationId: ORG,
		name: "Ledger",
		slug: "ledger",
	});
	let seq = 0;
	function callRow(patch: Partial<NewTediCallCost>) {
		const id = patch.id ?? `call-${++seq}`;
		return {
			id,
			orgId: ORG,
			gatewayLogId: `log-${id}`,
			gatewayId: "gateway",
			snapshotAt: NOW.toISOString(),
			tediId: "tedi-a",
			model: "model-a",
			sessionType: "tedi",
			inputTokens: 40,
			outputTokens: 20,
			cacheReadTokens: 36,
			cacheWriteTokens: 4,
			totalTokens: 72,
			costBasis: "governed_estimate",
			estimatedCostUsd: 0.125,
			sessionCount: 1,
			...patch,
		} satisfies NewTediCallCost;
	}
	const call = (patch: Partial<NewTediCallCost>) =>
		db.insert(tediCallCosts).values(callRow(patch));
	return { db, call, callRow, client: clientFor(db) };
}

describe("organization usage from daily rollups", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps rolling-window boundaries and tenant isolation with or without stored days", async () => {
		const { db, call, client } = await fixture();
		for (let i = 0; i < 20; i++) {
			await call({ snapshotAt: "2026-09-20T09:00:00.000Z" });
		}
		await call({ snapshotAt: "2026-09-10T11:59:59.999Z" });
		await call({
			snapshotAt: "2026-09-10T12:00:00.000Z",
			estimatedCostUsd: 0.25,
		});
		await call({ snapshotAt: "2026-09-25T09:00:00.000Z" });
		await call({ estimatedCostUsd: 0.5 });
		await call({ snapshotAt: "2026-10-10T12:00:00.001Z" });
		await call({
			orgId: OTHER_ORG,
			tediId: null,
			snapshotAt: "2026-09-20T09:00:00.000Z",
		});
		await call({ orgId: OTHER_ORG, tediId: null });

		const expected = {
			window: { from: "2026-09-10T12:00:00.000Z", to: NOW.toISOString() },
			totals: { totalTokens: 1656, estimatedCostUsd: 3.375 },
			daily: [
				{ date: "2026-09-10", estimatedCostUsd: 0.25 },
				{ date: "2026-09-20", estimatedCostUsd: 2.5 },
				{ date: "2026-09-25", estimatedCostUsd: 0.125 },
				{ date: "2026-10-10", estimatedCostUsd: 0.5 },
			],
			tediBreakdown: [
				{ tediId: "tedi-a", totalTokens: 1656, cacheHitRate: 0.9 },
			],
		};
		expect(await client.getOrgUsage(USAGE)).toMatchObject(expected);

		await rebuildClosedCostRollups(db, NOW);
		const ledgerReads = vi.mocked(listOrgCallCostLedger);
		ledgerReads.mockClear();
		expect(await client.getOrgUsage(USAGE)).toMatchObject(expected);
		// A busy closed day must not be paged through the raw ledger.
		const pages = await Promise.all(
			ledgerReads.mock.results.map(({ value }) => value),
		);
		expect(pages.flat()).toHaveLength(2);

		await call({
			snapshotAt: "2026-09-20T10:00:00.000Z",
			estimatedCostUsd: 0.75,
		});
		await db
			.insert(evidence)
			.values(evidenceRow("retired-call", "2026-09-25T10:00:00.000Z"));
		expect((await client.getOrgUsage(USAGE)).totals).toMatchObject({
			totalTokens: 1800,
			estimatedCostUsd: 5.125,
			reviewedEstimateMicros: 1_000_000,
			sourceRetiredRowCount: 1,
		});
	});

	it("uses an explicit midnight billing window with fractional costs", async () => {
		const { db, call, client } = await fixture();
		const window = {
			from: "2026-09-15T00:00:00.000Z",
			to: "2026-10-05T00:00:00.000Z",
		};
		await call({ snapshotAt: "2026-09-14T23:59:59.999Z" });
		await call({ snapshotAt: window.from, estimatedCostUsd: 0.1 });
		await call({
			snapshotAt: "2026-09-20T09:00:00.000Z",
			estimatedCostUsd: 0.2,
		});
		await call({ snapshotAt: window.to, estimatedCostUsd: 0.3 });
		await call({ snapshotAt: "2026-10-05T00:00:00.001Z" });
		await rebuildClosedCostRollups(db, NOW);

		const result = await client.getOrgUsage({ ...USAGE, window });
		expect(result.window).toEqual(window);
		expect(result.totals.totalTokens).toBe(216);
		expect(result.totals.estimatedCostUsd).toBeCloseTo(0.6, 12);
	});

	it("counts calls that left Postgres on every day of a past window", async () => {
		const { db, call, callRow, client } = await fixture();
		using logs = new DatabaseSync(":memory:");
		logs.exec(
			[partitionCosts, logPartition]
				.flatMap((table) => tableDdl(table, { foreignKeys: false }))
				.join("\n"),
		);
		logs.exec(
			"INSERT INTO log_partition VALUES ('open', 'active', '1970-01-01T00:00:00.000Z', NULL, '2026-01-01T00:00:00.000Z')",
		);
		const binding = createD1Facade(logs);
		const moved = createLogPartitionClient(binding);
		const at = (day: number) => `2026-06-${day}T09:00:00.000Z`;
		// The archive alone holds the 21st.
		let archived: (typeof partitionCosts.$inferSelect)[] = [];
		const readPage = async ({ ownerId, from, to }: LogArchiveReadRequest) => ({
			rows: archived.filter(
				(row) =>
					row.orgId === ownerId &&
					row.snapshotAt >= from! &&
					row.snapshotAt <= to!,
			),
			hasMore: false,
		});
		configureLogStore(
			db,
			{ LOGS_DB: binding },
			[{ readPage } as Partial<LogArchiveSource> as LogArchiveSource],
			postgresClientView(db),
		);
		for (const row of [
			callRow({ snapshotAt: at(18) }),
			callRow({ id: "busy", snapshotAt: at(19) }),
			callRow({ snapshotAt: at(20), costBasis: "unknown" }),
			callRow({ id: "archived", snapshotAt: at(21) }),
			callRow({ id: "copied", snapshotAt: at(22) }),
			callRow({ id: "retired-call", snapshotAt: at(22) }),
			callRow({ orgId: OTHER_ORG, tediId: null, snapshotAt: at(20) }),
		])
			await moved.insert(partitionCosts).values(row);
		archived = await moved
			.delete(partitionCosts)
			.where(eq(partitionCosts.id, "archived"))
			.returning();
		// More calls at one instant than a page holds.
		const columns = logs
			.prepare("SELECT name FROM pragma_table_info('tedi_call_costs')")
			.all()
			.map(({ name }) => String(name));
		logs.exec(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
			INSERT INTO tedi_call_costs (${columns.join()})
			SELECT ${columns.map((name) => (name === "id" || name === "gateway_log_id" ? `${name} || '-' || i` : name)).join()}
			FROM tedi_call_costs, n WHERE id = 'busy'`,
		);
		await call({ id: "copied", snapshotAt: at(22) });
		await db.insert(evidence).values(evidenceRow("retired-call", at(22)));

		const read = (from: number, to: number) =>
			client.getOrgUsage({
				...USAGE,
				window: {
					from: `2026-06-${from}T00:00:00.000Z`,
					to: `2026-06-${to}T00:00:00.000Z`,
				},
			});
		const whole = await read(18, 24);
		const days = await Promise.all(
			[18, 19, 20, 21, 22, 23].map((day) => read(day, day + 1)),
		);
		expect(whole.daily).toEqual(days.flatMap(({ daily }) => daily));
		expect(
			whole.daily.map(({ date, knownSubtotalUsd }) => [date, knownSubtotalUsd]),
		).toEqual([
			["2026-06-18", 0.125],
			["2026-06-19", 5001 * 0.125],
			["2026-06-20", 0],
			["2026-06-21", 0.125],
			["2026-06-22", 1.125],
		]);
		expect(whole.totals).toMatchObject({
			totalTokens: 5006 * 72,
			knownSubtotalUsd: 626.5,
			unpricedRowCount: 1,
			sourceRetiredRowCount: 1,
		});
	});

	it("keeps a deployment-filtered ledger page separate from the full drilldown", async () => {
		const { db, call, client } = await fixture();
		const deployment = "deployment-x";
		await call({
			id: "old",
			deployment,
			snapshotAt: "2026-09-20T09:00:00.000Z",
		});
		await call({
			id: "previous",
			deployment,
			snapshotAt: "2026-10-09T09:00:00.000Z",
			estimatedCostUsd: 0.25,
		});
		await call({ id: "newest", deployment, estimatedCostUsd: 0.5 });
		await call({ id: "unmatched", estimatedCostUsd: 4 });
		await rebuildClosedCostRollups(db, NOW);

		const input = { ...USAGE, model: deployment };
		const ledger = await client.getBillingLedger({ ...input, limit: 2 });
		expect(ledger.rows.map(({ id }) => id)).toEqual(["newest", "previous"]);
		expect(ledger.pagination).toMatchObject({ totalRows: 3, hasMore: true });
		expect(ledger.totals.estimatedCostUsd).toBe(0.875);

		const drilldown = await client.getCostDrilldown(input);
		expect(drilldown.byModel).toMatchObject([
			{ model: "model-a", deployment, totalTokens: 216, totalCostUsd: 0.875 },
		]);
	});

	it.each(["getOrgUsage", "getBillingLedger", "getCostDrilldown"] as const)(
		"%s requires billing access and rejects another organization",
		async (procedure) => {
			const { db, client } = await fixture();
			await expect(
				clientFor(db, ["tedi:read"])[procedure](USAGE),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				client[procedure]({ ...USAGE, organizationId: OTHER_ORG }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("exports embedded attribution from the admitted execution", async () => {
		const { db, call, client } = await fixture();
		const embeddedAttribution = {
			appId: "33333333-3333-4333-8333-333333333333",
			appName: "Example app",
			userId: "opaque-user",
			conversationId: "tedi:ledger:embed:session",
		};
		const identity = {
			provider: "azure-openai",
			requestModel: "model-a",
			gatewayAccountId: "account",
			gatewayId: "gateway",
			transportKind: "gateway-https",
			apiKind: "azure-chat",
			providerResource: "example",
			providerOrigin: "https://example.openai.azure.com",
			deployment: "model-a",
		} as const;
		await buildProviderExecutionInsertStatement(db, {
			...identity,
			deploymentScope: providerDeploymentScope(identity),
			id: "embedded-execution",
			organizationId: ORG,
			tediId: "tedi-a",
			source: "operator",
			runId: "embedded-run",
			idempotencyKey: "embedded-execution",
			settlementMode: "managed",
			billingReservationId: "embedded-reservation",
			authorizedAt: NOW.toISOString(),
			sendBefore: new Date(NOW.getTime() + 60_000).toISOString(),
			embeddedAttribution,
		});
		const [execution] = await getProviderExecutionsByIds(db, [
			"embedded-execution",
		]);
		const usage = mapRowToCallCost(
			{
				id: "embedded-gateway-log",
				created_at: NOW.toISOString(),
				provider: "azure-openai",
				model: "model-a",
				success: true,
				cached: false,
				cost: 0.125,
				tokens_in: 100,
				tokens_out: 50,
				usage_metadata: null,
				metadata: null,
			},
			"gateway",
			{
				execution: execution!,
				costUsd: 0.125,
				rateVersionId: "example-rate",
				reason: null,
			},
		);
		await call(usage);
		await call({ id: "ordinary" });
		const ledger = await client.getBillingLedger({
			organizationId: ORG,
			period: "24h",
		});
		expect(ledger.rows.find((row) => row.id === usage.id)).toMatchObject({
			embeddedAttribution,
			executionId: "embedded-execution",
			runId: "embedded-run",
			estimatedCostUsd: 0.125,
		});
		expect(
			ledger.rows.find((row) => row.id === "ordinary")?.embeddedAttribution,
		).toBeNull();
	});
});

function evidenceRow(
	sourceCallId: string,
	snapshotAt: string,
): typeof evidence.$inferInsert {
	return {
		id: "00000000-0000-4000-8000-000000000001",
		originalOrgId: ORG,
		sourceGatewayId: "gateway",
		gatewayLogId: `log-${sourceCallId}`,
		sourceCallId,
		scopeDigest: "a".repeat(64),
		originalSourceDigest: "b".repeat(64),
		occurredAt: snapshotAt,
		recordedAt: NOW.toISOString(),
		provider: "provider-a",
		nativeModel: "model-a",
		nativeFactsReceiptDigest: "c".repeat(64),
		basisFactsDigest: "d".repeat(64),
		financialManifestDigest: "e".repeat(64),
		financialWorkId: "financial",
		financialSpecRevision: "spec",
		approvalProposalId: "approval",
		approvalDecisionId: "decision",
		attemptId: "attempt",
		admissionId: "admission",
		createdByActorType: "external_agent",
		createdByActorId: "actor",
		createdBySessionId: "session",
		idempotencyDigest: "f".repeat(64),
		payloadDigest: "1".repeat(64),
		originalTediId: "tedi-a",
		originalSourceSnapshot: {
			id: sourceCallId,
			orgId: ORG,
			gatewayId: "gateway",
			gatewayLogId: `log-${sourceCallId}`,
			tediId: "tedi-a",
			snapshotAt,
			model: "model-a",
			provider: "provider-a",
			inputTokens: 40,
			outputTokens: 20,
			totalTokens: 72,
			cacheReadTokens: 36,
			cacheWriteTokens: 4,
			costBasis: "unknown",
			estimatedCostUsd: null,
			dataQuality: "quarantined_no_pricing",
			sessionType: "tedi",
			source: "ai-gateway-log",
			sessionCount: 1,
			success: true,
			cached: false,
		},
		deploymentScope: {},
		financialManifestSnapshot: {},
		approvalDecisionSnapshot: {},
		originalSourceVersion: 1,
		inputTokens: 40,
		outputTokens: 20,
		cacheReadTokens: 36,
		cacheWriteTokens: 4,
		providerEstimatedCostMicros: 1_000_000,
		financialWorkVersion: 3,
		nativeUsageKnown: true,
		kind: "provider_estimate",
		currency: "USD",
		pricingBasis: "reported_estimate",
		reportedEstimateSnapshot: { original: true },
		reportedCostDecimal: "1",
		reportedReporter: "cloudflare_ai_gateway",
	};
}

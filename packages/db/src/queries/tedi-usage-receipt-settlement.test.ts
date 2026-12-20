import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import {
	providerDeploymentScope,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { expect, it, onTestFinished } from "vite-plus/test";
import { providerExecutionAttempts } from "../schema/provider-executions";
import { type NewTediCallCost, tediCallCosts } from "../schema/tedi-usage";
import {
	insertCallCosts,
	PROVIDER_KEY_USAGE_ESTIMATE,
	reconcileProviderKeyCallCostEstimate,
	settleGatewayReportedReceiptCosts,
} from "./tedi-usage";
import { sumProviderKeySpend } from "./billing/provider-key-spend";

const SOURCE = "provider-response:web-search";

it("writes Gateway pages in bounded batches with idempotent returned rows", async () => {
	const batches: number[] = [];
	const { db } = await fixture((size) => batches.push(size));
	const costs = Array.from({ length: 102 }, (_, index) =>
		receipt(`log-${index}`),
	);
	expect(
		(await insertCallCosts(db, costs)).map((row) => row.gatewayLogId),
	).toEqual(costs.map((row) => row.gatewayLogId));
	expect(batches).toEqual([25, 25, 1]);
	expect(await insertCallCosts(db, costs)).toEqual([]);
	expect(await db.select().from(coreTable(db, tediCallCosts))).toHaveLength(
		102,
	);
});

async function fixture(onBatch?: (size: number) => void) {
	const fixture = await createMigratedPostgres({
		onBatch: (statements) => onBatch?.(statements.length),
	});
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'Example', 'example');
		INSERT INTO tedis (id, organization_id, name, slug)
			VALUES ('tedi-example', 'org-example', 'Example', 'example');
	`);
	return fixture;
}

function receipt(
	gatewayLogId: string,
	overrides: Partial<NewTediCallCost> = {},
): NewTediCallCost {
	return {
		id: `id-${gatewayLogId}`,
		orgId: "org-example",
		tediId: "tedi-example",
		gatewayLogId,
		gatewayId: "gateway-example",
		snapshotAt: "2026-10-21T10:00:00.000Z",
		model: "web-search",
		provider: "ai-gateway",
		sessionType: "tedi",
		source: SOURCE,
		costBasis: "unknown",
		estimatedCostUsd: null,
		sessionCount: 1,
		dataQuality: "quarantined_no_pricing",
		...overrides,
	};
}

it("prices only unpriced receipts of the source on the same gateway", async () => {
	const { db } = await fixture();
	await insertCallCosts(db, [
		receipt("log-1"),
		receipt("log-2", { gatewayId: "other-gateway" }),
		receipt("log-3", { source: "ai-gateway-log" }),
		receipt("log-4", {
			costBasis: "gateway_reported",
			estimatedCostUsd: 0.5,
			dataQuality: "ok",
		}),
		receipt("log-5", {
			source: `${SOURCE}:tedix`,
			costReason: "awaiting_gateway_cost",
		}),
	]);
	await settleGatewayReportedReceiptCosts(db, {
		gatewayId: "gateway-example",
		source: SOURCE,
		receipts: ["log-1", "log-2", "log-3", "log-4", "log-5"].map(
			(gatewayLogId) => ({
				gatewayLogId,
				costUsd: 0.004,
				success: true,
			}),
		),
	});
	const rows = await db.select().from(coreTable(db, tediCallCosts));
	const byLog = new Map(rows.map((row) => [row.gatewayLogId, row]));
	expect(byLog.get("log-1")).toMatchObject({
		estimatedCostUsd: 0.004,
		rawReportedCostUsd: 0.004,
		costBasis: "gateway_reported",
		dataQuality: "ok",
		costReason: null,
	});
	expect(byLog.get("log-2")?.costBasis).toBe("unknown");
	expect(byLog.get("log-3")?.costBasis).toBe("unknown");
	expect(byLog.get("log-4")?.estimatedCostUsd).toBe(0.5);
	expect(byLog.get("log-5")).toMatchObject({
		source: `${SOURCE}:tedix`,
		estimatedCostUsd: 0.004,
		costBasis: "gateway_reported",
	});
	await settleGatewayReportedReceiptCosts(db, {
		gatewayId: "gateway-example",
		source: SOURCE,
		receipts: [],
	});
});

it("counts the provisional Workers AI cost against the key and reconciles it once", async () => {
	const { db } = await fixture();
	const identity = workersAiKeyExecutionIdentity({
		model: "@cf/openai/gpt-oss-120b",
		account: "tenantaccount",
	});
	const organizationId = "org-example";
	const executionId = "execution-1";
	const since = "2026-10-01T00:00:00.000Z";
	await db.insert(coreTable(db, providerExecutionAttempts)).values({
		...identity,
		id: executionId,
		organizationId,
		source: "system",
		idempotencyKey: executionId,
		settlementMode: "external",
		deploymentScope: providerDeploymentScope(identity),
		authorizedAt: since,
		sendBefore: "2026-10-01T00:01:00.000Z",
		providerKeyId: "key/workers-ai",
	});
	const provisional = receipt(`provider-key:${executionId}`, {
		gatewayId: "provider-key",
		provider: "workers-ai",
		executionId,
		costBasis: "governed_estimate",
		costReason: PROVIDER_KEY_USAGE_ESTIMATE,
		estimatedCostUsd: 0.004,
	});
	await insertCallCosts(db, [provisional]);
	const spend = () =>
		sumProviderKeySpend(db, {
			organizationId,
			provider: "workers-ai",
			providerResource: identity.providerResource,
			keyInstance: {
				id: "key/workers-ai",
				historical: false,
				includeBedrockMeter: false,
			},
			since,
		});
	expect(await spend()).toEqual({ costUsd: 0.004, calls: 1 });
	await reconcileProviderKeyCallCostEstimate(db, {
		organizationId,
		executionId,
	});
	expect(await spend()).toEqual({ costUsd: 0, calls: 0 });
	await insertCallCosts(db, [provisional]);
	const settlement = {
		organizationId,
		executionId,
		actual: {
			inputTokens: 9,
			outputTokens: 3,
			totalTokens: 12,
			estimatedCostUsd: 0.001,
		},
	};
	expect(
		await reconcileProviderKeyCallCostEstimate(db, settlement),
	).toMatchObject([{ totalTokens: 12, costReason: null }]);
	expect(await reconcileProviderKeyCallCostEstimate(db, settlement)).toEqual(
		[],
	);
	await reconcileProviderKeyCallCostEstimate(db, {
		organizationId,
		executionId,
	});
	expect(await spend()).toEqual({ costUsd: 0.001, calls: 1 });
});

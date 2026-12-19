import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { createDbClient } from "@tedix/db/client";
import {
	billingAccounts,
	billingCreditCaps,
	billingCreditTopUps,
	billingCreditUsageTotals,
	billingServiceCreditReservations,
	billingProviderCostEvidenceVersions,
	billingInferencePolicies,
	billingPlanVersions,
	billingUsageCharges,
	billingUsagePeriods,
	billingUsageReservations,
	opsAlertState,
	organizations,
	policyPacks,
	tediCallCosts,
	tedis,
} from "@tedix/db/schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { osComputeContractRouter } from "./os-compute";

let sqlite: DatabaseSync;

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const TEDI = "33333333-3333-4333-8333-333333333333";
const OTHER_TEDI = "44444444-4444-4444-8444-444444444444";
const FUTURE = "2100-01-01T00:00:00.000Z";
const PAST_START = "2026-01-01T00:00:00.000Z";

const FULL_ENV = {
	ENVIRONMENT: "test",
	AI: {},
	AI_GATEWAY_ACCOUNT_ID: "acct",
	AI_GATEWAY_LLM_ID: "gw",
	CF_AI_GATEWAY_TOKEN: "token",
	AZURE_OPENAI_RESOURCE: "tedix-resource",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-luna",
} as unknown as CloudflareEnv;

function client(organizationId?: string, permissions = ["os:read"]) {
	const context = {
		authType: "user",
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: FULL_ENV,
		headers: new Headers(),
		organizationId,
		url: new URL("https://api/rpc/osCompute/posture"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions,
			roles: [],
			sub: "user-1",
		},
	} as BaseContext;
	return createRouterClient(osComputeContractRouter, { context });
}

function seedOrganization(id: string) {
	sqlite
		.prepare(`INSERT INTO organizations (id, name, slug) VALUES (?, ?, ?)`)
		.run(id, id, id);
}

function seedTedi(id: string, organizationId: string) {
	sqlite
		.prepare(
			`INSERT INTO tedis (id, organization_id, name, slug) VALUES (?, ?, ?, ?)`,
		)
		.run(id, organizationId, id, id);
}

function seedBudget(organizationId: string) {
	sqlite
		.prepare(
			`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, included_monthly_credits,
				max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
				effective_at, created_at
			) VALUES ('plan-1', 'growth', 1, 'active', 'Growth', 15000, 5, 3, 25,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run();
	sqlite
		.prepare(
			`INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode, period_start,
				period_end, created_at, updated_at
			) VALUES (?, 'plan-1', 'active', 'stripe', ?, ?,
				'2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
		)
		.run(organizationId, PAST_START, FUTURE);
	sqlite
		.prepare(
			`INSERT INTO billing_credit_usage_totals (
				organization_id, period_start, period_end, subject_kind, subject_key,
				ai_credits, included_credits, updated_at
			) VALUES (?, ?, ?, 'organization', 'organization', 4000, 4000,
				'2026-01-01T00:00:00.000Z')`,
		)
		.run(organizationId, PAST_START, FUTURE);
}

function seedCallCost(input: {
	id: string;
	organizationId?: string;
	tediId?: string;
	provider?: string;
	costBasis?: "gateway_reported" | "governed_estimate" | "unknown";
	dataQuality?: "quarantined_no_pricing";
	sessionType?: "unattributed";
	totalTokens: number;
	estimatedCostUsd: number | null;
	snapshotAt?: string;
}) {
	sqlite
		.prepare(
			`INSERT INTO tedi_call_costs (
				id, tedi_id, org_id, gateway_log_id, gateway_id, snapshot_at, model,
				provider, session_type, source, input_tokens, output_tokens,
				cache_read_tokens, cache_write_tokens, total_tokens,
				estimated_cost_usd, cost_basis, session_count, success, cached, data_quality
			) VALUES (?, ?, ?, ?, 'test-llm-gateway', ?, 'gpt-5.6-luna',
				?, ?, 'ai-gateway-log', ?, 0, 0, 0, ?, ?, ?, 1, 1, 0, ?)`,
		)
		.run(
			input.id,
			input.tediId ?? TEDI,
			input.organizationId ?? ORG,
			`log-${input.id}`,
			input.snapshotAt ?? new Date().toISOString(),
			input.provider ?? "azure-openai",
			input.sessionType ?? "tedi",
			input.totalTokens,
			input.totalTokens,
			input.estimatedCostUsd,
			input.costBasis ?? "governed_estimate",
			input.dataQuality ?? "ok",
		);
}

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			organizations,
			tedis,
			tediCallCosts,
			billingProviderCostEvidenceVersions,
			billingAccounts,
			billingInferencePolicies,
			billingPlanVersions,
			billingUsageCharges,
			billingUsagePeriods,
			billingUsageReservations,
			billingServiceCreditReservations,
			billingCreditTopUps,
			billingCreditUsageTotals,
			billingCreditCaps,
			opsAlertState,
			policyPacks,
		),
	);
	sqlite
		.prepare(
			"INSERT INTO policy_packs(id,name,slug,scope,target,status,version,published_at,published_by,definition) VALUES ('registry','Registry','model-catalog','system','shared','active',1,'2026-01-01T00:00:00Z','operator',?)",
		)
		.run(
			JSON.stringify({
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry("cloudflare/auto"),
					modelCatalogEntry("azure-openai/gpt-5.6-luna"),
				]),
			}),
		);
	seedOrganization(ORG);
});

afterEach(() => sqlite.close());

describe("osCompute.posture", () => {
	it("requires organization scope and read permission", async () => {
		await expect(client().posture({ window: "7d" })).rejects.toMatchObject({
			code: "FORBIDDEN",
			data: { reason: "org_scope_missing" },
		});
		await expect(
			client(ORG, []).posture({ window: "7d" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("reports only the caller's usage and credit balance with os:read", async () => {
		seedOrganization(OTHER_ORG);
		seedTedi(TEDI, ORG);
		seedTedi(OTHER_TEDI, OTHER_ORG);
		seedBudget(ORG);
		seedCallCost({
			id: "estimate",
			sessionType: "unattributed",
			totalTokens: 100,
			estimatedCostUsd: 1,
		});
		seedCallCost({
			id: "zero-cost",
			provider: "workers-ai",
			costBasis: "gateway_reported",
			totalTokens: 40,
			estimatedCostUsd: 0,
		});
		seedCallCost({
			id: "unpriced",
			costBasis: "unknown",
			totalTokens: 5,
			estimatedCostUsd: null,
		});
		seedCallCost({
			id: "quarantined",
			costBasis: "unknown",
			dataQuality: "quarantined_no_pricing",
			sessionType: "unattributed",
			totalTokens: 20,
			estimatedCostUsd: null,
		});
		seedCallCost({
			id: "theirs",
			organizationId: OTHER_ORG,
			tediId: OTHER_TEDI,
			totalTokens: 999_999,
			estimatedCostUsd: 999,
		});
		const result = await client(ORG).posture({ window: "7d" });
		expect(result.spend).toMatchObject({
			rowCount: 4,
			totalTokens: 145,
			quarantinedRowCount: 1,
			quarantinedTokens: 20,
			provenanceFloor: "unknown",
		});
		expect(result.provenance).toContainEqual({
			provenance: "gateway_reported",
			rowCount: 1,
			totalTokens: 40,
		});
		expect(result.provenance).toContainEqual({
			provenance: "pricing_table_estimate",
			rowCount: 1,
			totalTokens: 100,
		});
		expect(result.attribution).toMatchObject({
			unattributedRowCount: 1,
			unattributedTokens: 100,
			unattributedQuarantinedRowCount: 1,
		});
		expect(result.budget).toMatchObject({
			configured: true,
			includedCredits: 15_000,
			usedCredits: 4_000,
			availableCredits: 11_000,
		});
		expect(JSON.stringify(result)).not.toMatch(/Usd/);

		const other = await client(OTHER_ORG).posture({ window: "7d" });
		expect(other.budget).toMatchObject({
			configured: false,
			includedCredits: null,
			usedCredits: null,
			availableCredits: null,
		});
	});

	it("reports that an empty ledger has never ingested usage", async () => {
		const result = await client(ORG).posture({ window: "7d" });
		expect(result.freshness.state).toBe("never_ingested");
	});

	it("marks a stale ledger dark and claims no spend provenance for quarantine-only usage", async () => {
		seedTedi(TEDI, ORG);
		seedCallCost({
			id: "stale",
			costBasis: "unknown",
			dataQuality: "quarantined_no_pricing",
			totalTokens: 10,
			estimatedCostUsd: null,
			snapshotAt: new Date(Date.now() - 7 * 24 * 3_600_000).toISOString(),
		});
		const result = await client(ORG).posture({ window: "30d" });
		expect(result.freshness.state).toBe("dark");
		expect(result.spend).toMatchObject({
			quarantinedRowCount: 1,
			costCompleteness: "unknown",
			provenanceFloor: null,
		});
	});

	it("reports an open credential-drift condition as firing", async () => {
		sqlite
			.prepare(
				`INSERT INTO ops_alert_state (
					condition_key, severity, metric_bucket, detail, status,
					first_seen_at, last_seen_at, notify_count, created_at, updated_at
				) VALUES (?, 'P1', '1', 'Cloudflare credential drift', 'open', ?, ?, 1,
					?, ?)`,
			)
			.run(
				"cloudflare-credential-drift:tedix-api:ai-gateway",
				PAST_START,
				PAST_START,
				PAST_START,
				PAST_START,
			);
		const result = await client(ORG).posture({ window: "7d" });
		expect(result.credentialHealth.status).toBe("firing");
	});
});

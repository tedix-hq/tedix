import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { VoiceRouteRequest } from "@tedix/voice/billing";
import { createVoiceBilling } from "./voice-billing";
import { VoiceCreditRefusal } from "./voice-credit-pricing";
import { admitVoiceRoute } from "./voice-routes";
import { finishVoiceUsage } from "./voice-usage";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	secret: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationRunnerPolicy: mocks.policy,
	getTedixCreditsOff: async (_db: unknown, organizationId: string) =>
		(await mocks.policy(_db, organizationId))?.tedixCredits === "off",
}));
vi.mock("@tedix/db/queries/organization-secrets", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", async (original) => ({
	...(await original<Record<string, unknown>>()),
	decryptSecret: async () => "fictional-azure-key",
}));

const ORG = "org-1";
const NOW = Date.parse("2026-07-27T12:00:00.000Z");
const AZURE_SCOPE =
	'["azure-openai","acct","gw","https://tedix-voice.openai.azure.com","gpt-transcribe"]';
const WORKERS_SCOPE = '["workers-ai","acct"]';

const request = (overrides: Partial<VoiceRouteRequest> = {}) =>
	({
		callId: "call-1",
		usageKind: "voice_stt",
		unit: "seconds",
		estimatedQuantity: 120,
		candidates: [
			{
				provider: "azure-openai",
				model: "gpt-transcribe",
				deploymentScope: AZURE_SCOPE,
			},
			{
				provider: "workers-ai",
				model: "@cf/openai/whisper",
				deploymentScope: WORKERS_SCOPE,
			},
		],
		...overrides,
	}) satisfies VoiceRouteRequest;

const ownAzure = (extra: Record<string, unknown> = {}) => ({
	"key/azure-openai": {
		name: "Team Azure",
		kind: "api_key",
		enabled: true,
		billing: "Your own Azure account",
		apiKey: {
			vendor: "azure-openai",
			endpoint: "https://fictional-team.openai.azure.com",
			secretRef: "PROVIDER_AZURE_OPENAI_KEY",
		},
		efforts: [],
		models: {},
		...extra,
	},
});

afterEach(() => vi.resetAllMocks());

function setup(policy: Record<string, unknown> = {}) {
	mocks.policy.mockResolvedValue(policy);
	mocks.secret.mockResolvedValue({ encryptedValue: "sealed" });
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const at = new Date(NOW).toISOString();
	sqlite.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Fictional team', 'fictional-team')`,
	);
	// 1 EUR = 1 USD: one credit is 5,000 USD micros of provider cost.
	sqlite
		.prepare(
			`INSERT INTO billing_plan_versions (
				id, plan_key, version, status, name, currency, monthly_price_micros,
				annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, allow_overage, included_monthly_credits,
				credit_fx, metadata, effective_at, created_at
			) VALUES ('plan-1','voice-test',1,'active','Voice test','eur',0,0,1,10,16,0,100,?,'{}',
				'2026-01-01T00:00:00.000Z',?)`,
		)
		.run(
			JSON.stringify({
				microUsdPerEur: 1_000_000,
				source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
				asOf: "2026-07-01",
			}),
			at,
		);
	sqlite
		.prepare(
			`INSERT INTO billing_accounts (
				organization_id, plan_version_id, status, billing_mode,
				stripe_environment, stripe_customer_id, overage_enabled,
				period_start, period_end, created_at, updated_at
			) VALUES (?,'plan-1','active','stripe','test','cus_1',0,
				'2026-07-01T00:00:00.000Z','2026-08-01T00:00:00.000Z',?,?)`,
		)
		.run(ORG, at, at);
	const env = {
		DB: createD1Facade(sqlite) as unknown as D1Database,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		TEDIX_STRIPE_MODE: "test",
		SECRETS_MASTER_KEY: "fictional-master-key",
	};
	const subject = { organizationId: ORG, source: "kernel" as const };
	return {
		sqlite,
		env,
		subject,
		billing: createVoiceBilling({ env, ...subject, nowMs: () => NOW }),
		/** USD 0.27 per audio hour = 75 USD micros per second. */
		publishRate(provider: string, model: string, scope: string) {
			sqlite
				.prepare(
					`INSERT INTO provider_model_rate_versions (
						id, provider, model_id, deployment_scope, effective_from,
						input_microusd_per_million, output_microusd_per_million,
						cache_read_microusd_per_million, cache_write_microusd_per_million,
						currency, evidence_uri, evidence_digest, verified_at, published_at,
						published_by, change_reason
					) VALUES (?,?,?,?,'2026-01-01T00:00:00.000Z',75000000,0,0,0,'USD',
						'https://example.test/voice','digest','2026-01-01T00:00:00.000Z',
						'2026-01-01T00:00:00.000Z','test','fixture')`,
				)
				.run(`rate-${provider}`, provider, model, scope);
		},
		transitions() {
			return (
				sqlite
					.prepare(
						`SELECT metadata FROM audit_delivery_outbox WHERE action = 'provider.transition' ORDER BY json_extract(metadata, '$.ordinal'), resource_id`,
					)
					.all() as Array<{ metadata: string }>
			).map((row) => JSON.parse(row.metadata) as Record<string, unknown>);
		},
		count(table: string) {
			return (
				sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
					n: number;
				}
			).n;
		},
	};
}

describe("voice Providers admission", () => {
	it("holds credits on Tedix's route and settles the measured seconds as Tedix-paid", async () => {
		const { sqlite, billing, publishRate } = setup();
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);

		const route = await billing.admit(request());
		expect(route).toMatchObject({
			providerId: "tedix/azure-openai",
			payer: "tedix",
		});
		expect(route?.tenant).toBeUndefined();
		const reservation = sqlite
			.prepare(
				`SELECT status, credits, estimated_input_tokens AS units, metadata
				FROM billing_usage_reservations`,
			)
			.get() as Record<string, unknown>;
		// 120 s x 75 = 9,000 micros, x2 = 1.8 credits, rounded up.
		expect(reservation).toMatchObject({
			status: "reserved",
			credits: 2,
			units: 120,
		});
		expect(JSON.parse(String(reservation.metadata))).toMatchObject({
			payer: "tedix",
			providerId: "tedix/azure-openai",
		});

		await route!.hold!.settle({ quantity: 60, measured: true });
		expect(
			sqlite
				.prepare(
					`SELECT provider_cost_micros AS cost, credits, usage_quality AS quality
					FROM billing_usage_charges`,
				)
				.get(),
		).toEqual({ cost: 4_500, credits: 1, quality: "provider_reported" });
	});

	it("moves past a Tedix model with no governed rate and records the move", async () => {
		const { billing, publishRate, transitions } = setup();
		publishRate("workers-ai", "@cf/openai/whisper", WORKERS_SCOPE);
		const route = await billing.admit(request());
		expect(route?.providerId).toBe("tedix/workers-ai");
		expect(transitions()).toEqual([
			expect.objectContaining({
				fromProvider: "tedix/azure-openai",
				toProvider: "tedix/workers-ai",
				fromPayer: "tedix",
				toPayer: "tedix",
				reason: "pricing_unavailable",
			}),
		]);
	});

	it("runs on the organization's own key, which pays and counts toward its spend", async () => {
		const { billing, publishRate, sqlite, count } = setup({
			providers: ownAzure({ monthlySpendLimitUsd: 50 }),
		});
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const route = await billing.admit(request());
		expect(route).toMatchObject({
			providerId: "key/azure-openai",
			provider: "azure-openai",
			model: "gpt-transcribe",
			payer: "tenant",
			tenant: { resource: "fictional-team", apiKey: "fictional-azure-key" },
		});
		// The organization's key pays: no credits are held.
		expect(count("billing_usage_reservations")).toBe(0);

		await route!.hold!.settle({ quantity: 60, measured: true });
		expect(
			sqlite
				.prepare(
					`SELECT gateway_id AS gateway, source, provider, provider_resource AS resource,
					provider_execution_id AS execution, estimated_cost_usd AS cost
					FROM tedi_call_costs`,
				)
				.get(),
		).toEqual({
			gateway: "provider-voice",
			source: "key/azure-openai:voice",
			provider: "azure-openai",
			resource: "fictional-team",
			execution: null,
			cost: 0.0045,
		});
		expect(count("billing_usage_charges")).toBe(0);
	});

	it("prices a capped key without a Tedix deployment and refuses it when no rate prices it", async () => {
		// This Worker has no Tedix Azure speech deployment; another one published the rate.
		const noTedixAzure = request({
			candidates: [
				{
					provider: "azure-openai",
					model: "gpt-transcribe",
					deploymentScope: null,
				},
			],
			estimatedQuantity: 10_000,
		});
		const priced = setup({ providers: ownAzure({ monthlySpendLimitUsd: 1 }) });
		priced.publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const first = await priced.billing.admit(noTedixAzure);
		expect(first?.payer).toBe("tenant");
		// 20,000 s x 75 micros = USD 1.50, over the USD 1 limit.
		await first!.hold!.settle({ quantity: 20_000, measured: true });
		expect(
			priced.sqlite
				.prepare(`SELECT estimated_cost_usd AS cost FROM tedi_call_costs`)
				.get(),
		).toEqual({ cost: 1.5 });
		await expect(priced.billing.admit(noTedixAzure)).rejects.toMatchObject({
			code: "provider_spend_limit_reached",
		});

		const unpriced = setup({
			providers: ownAzure({ monthlySpendLimitUsd: 1 }),
		});
		await expect(unpriced.billing.admit(noTedixAzure)).rejects.toMatchObject({
			code: "pricing_unavailable",
		});
	});

	it("records the admitted key's payer even when the key is removed before settlement", async () => {
		const { billing, publishRate, sqlite } = setup({ providers: ownAzure() });
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const route = await billing.admit(request());
		mocks.policy.mockResolvedValue({});
		await route!.hold!.settle({ quantity: 60, measured: true });
		expect(
			sqlite
				.prepare(
					`SELECT source, provider_resource AS resource, estimated_cost_usd AS cost
					FROM tedi_call_costs`,
				)
				.get(),
		).toEqual({
			source: "key/azure-openai:voice",
			resource: "fictional-team",
			cost: 0.0045,
		});
	});

	it("refuses a key at its spend limit, and moves to Tedix only when fallback is allowed", async () => {
		const own = setup({ providers: ownAzure({ monthlySpendLimitUsd: 0 }) });
		own.publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		await expect(own.billing.admit(request())).rejects.toMatchObject({
			code: "provider_spend_limit_reached",
		});
		expect(own.count("billing_usage_reservations")).toBe(0);

		const fallback = setup({
			providers: ownAzure({ monthlySpendLimitUsd: 0 }),
			providerFallback: "tedix_included",
		});
		fallback.publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const route = await fallback.billing.admit(request());
		expect(route).toMatchObject({
			providerId: "tedix/azure-openai",
			payer: "tedix",
		});
		expect(fallback.transitions()).toEqual([
			expect.objectContaining({
				fromProvider: "key/azure-openai",
				toProvider: "tedix/azure-openai",
				fromPayer: "tenant",
				toPayer: "tedix",
				reason: "provider_spend_limit_reached",
			}),
		]);
	});

	it("moves a failed own-key call to Tedix only when the organization allows it", async () => {
		const own = setup({ providers: ownAzure() });
		const after = { providerId: "key/azure-openai", reason: "provider_failed" };
		expect(await own.billing.admit(request({ after }))).toBeNull();
		expect(own.transitions()).toEqual([]);

		const fallback = setup({
			providers: ownAzure(),
			providerFallback: "tedix_included",
		});
		fallback.publishRate("workers-ai", "@cf/openai/whisper", WORKERS_SCOPE);
		const route = await fallback.billing.admit(request({ after }));
		expect(route?.providerId).toBe("tedix/workers-ai");
		expect(
			fallback.transitions().map((step) => [step.toProvider, step.reason]),
		).toEqual([
			["tedix/azure-openai", "provider_failed"],
			["tedix/workers-ai", "pricing_unavailable"],
		]);
	});

	it("refuses every speech route for an organization that requires EU processing", async () => {
		const { sqlite, billing, publishRate, count } = setup({
			providers: ownAzure(),
		});
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		sqlite.exec(
			`INSERT INTO organization_residency_policies (organization_id, mode, revision, updated_at, updated_by)
			VALUES ('${ORG}', 'eu', 1, '2026-07-01T00:00:00.000Z', 'owner')`,
		);
		await expect(billing.admit(request())).rejects.toMatchObject({
			code: "eu_provider_pool_required",
		});
		expect(mocks.secret).not.toHaveBeenCalled();
		expect(count("billing_usage_reservations")).toBe(0);
	});

	it("refuses Tedix's routes while Tedix credits are off", async () => {
		const { billing, publishRate } = setup({ tedixCredits: "off" });
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		await expect(billing.admit(request())).rejects.toBeInstanceOf(
			VoiceCreditRefusal,
		);
		await expect(billing.admit(request())).rejects.toMatchObject({
			code: "tedix_credits_off",
		});
	});

	it("admits runtime calls under the acting member's cap and settles a receipt once", async () => {
		const { sqlite, env, publishRate } = setup();
		publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const at = new Date(NOW).toISOString();
		sqlite
			.prepare(
				`INSERT INTO billing_credit_caps (
				organization_id, subject_kind, subject_key, monthly_cap_credits,
				updated_by, created_at, updated_at
			) VALUES (?, 'member', 'member-1', 1, 'owner', ?, ?)`,
			)
			.run(ORG, at, at);
		const subject = {
			organizationId: ORG,
			tediId: "tedi-1",
			userId: "member-1",
			source: "operator" as const,
		};
		await expect(
			admitVoiceRoute(env, subject, request(), NOW),
		).rejects.toMatchObject({ code: "member_monthly_credit_cap_reached" });
		const admitted = await admitVoiceRoute(
			env,
			subject,
			request({ estimatedQuantity: 60 }),
			NOW,
		);
		expect(admitted?.receipt).toMatchObject({
			payer: "tedix",
			providerId: "tedix/azure-openai",
		});
		const completion = {
			organizationId: ORG,
			receipt: admitted!.receipt,
			usage: { quantity: 30, measured: true },
		};
		await expect(
			finishVoiceUsage(env, { ...completion, organizationId: "org-2" }),
		).rejects.toThrow("Voice reservation not found");
		await finishVoiceUsage(env, completion);
		await finishVoiceUsage(env, completion);
		expect(
			sqlite
				.prepare(
					`SELECT COUNT(*) AS count, SUM(credits) AS credits FROM billing_usage_charges`,
				)
				.get(),
		).toEqual({ count: 1, credits: 1 });
	});

	it("admits a runtime own-key call and records its tenant-paid usage once", async () => {
		const { env, count } = setup({ providers: ownAzure() });
		const admitted = await admitVoiceRoute(
			env,
			{ organizationId: ORG, tediId: "tedi-1", source: "operator" },
			request(),
			NOW,
		);
		expect(admitted?.route.payer).toBe("tenant");
		const completion = {
			organizationId: ORG,
			tediId: "tedi-1",
			receipt: admitted!.receipt,
			usage: { quantity: 30, measured: true },
		};
		await finishVoiceUsage(env, completion);
		await finishVoiceUsage(env, completion);
		expect(count("tedi_call_costs")).toBe(1);
		expect(count("billing_usage_reservations")).toBe(0);
	});
});

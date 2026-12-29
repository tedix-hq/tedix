import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import type { VoiceBilling, VoiceRouteRequest } from "@tedix/voice/billing";
import { migratedCoreFixture, seedCoreTedi } from "../../test/core-postgres";
import { createVoiceBilling } from "./voice-billing";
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

async function setup(policy: Record<string, unknown> = {}) {
	mocks.policy.mockResolvedValue(policy);
	mocks.secret.mockResolvedValue({ encryptedValue: "sealed" });
	const { db, engine, url } = await migratedCoreFixture();
	const at = new Date(NOW).toISOString();
	await engine.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Fictional team', 'fictional-team')`,
	);
	// 1 EUR = 1 USD: one credit is 5,000 USD micros of provider cost.
	await engine.query(
		`INSERT INTO billing_plan_versions (
			id, plan_key, version, status, name, currency, monthly_price_micros,
			annual_price_micros, max_tedis, max_cron_jobs_per_tedi,
			max_iterations_per_task, allow_overage, included_monthly_credits,
			credit_fx, metadata, effective_at, created_at
		) VALUES ('plan-1','voice-test',1,'active','Voice test','eur',0,0,1,10,16,false,100,$1,'{}',
			'2026-01-01T00:00:00.000Z',$2)`,
		[
			JSON.stringify({
				microUsdPerEur: 1_000_000,
				source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
				asOf: "2026-07-01",
			}),
			at,
		],
	);
	await engine.query(
		`INSERT INTO billing_accounts (
			organization_id, plan_version_id, status, billing_mode,
			stripe_environment, stripe_customer_id, overage_enabled,
			period_start, period_end, created_at, updated_at
		) VALUES ($1,'plan-1','active','stripe','test','cus_1',false,
			'2026-07-01T00:00:00.000Z','2026-08-01T00:00:00.000Z',$2,$2)`,
		[ORG, at],
	);
	const env = {
		CORE_STORE: "postgres" as const,
		CORE_DATABASE_URL: url,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		TEDIX_STRIPE_MODE: "test",
		SECRETS_MASTER_KEY: "fictional-master-key",
	};
	// Each admission and settlement is its own request scope, as in the Worker.
	const scoped = <T>(run: () => Promise<T>) => withCoreStore(env, run);
	const subject = { organizationId: ORG, source: "kernel" as const };
	const voice = createVoiceBilling({ env, ...subject, nowMs: () => NOW });
	const billing: VoiceBilling = {
		async admit(request) {
			const route = await scoped(() => voice.admit(request));
			const hold = route?.hold;
			if (!hold) return route;
			return {
				...route,
				hold: {
					settle: (usage) => scoped(() => hold.settle(usage)),
					release: (reason) => scoped(() => hold.release(reason)),
				},
			};
		},
	};
	return {
		db,
		engine,
		env,
		scoped,
		subject,
		billing,
		/** USD 0.27 per audio hour = 75 USD micros per second. */
		async publishRate(
			provider: string,
			model: string,
			scope: string,
			inputMicrousdPerMillion = 75_000_000,
		) {
			await engine.query(
				`INSERT INTO provider_model_rate_versions (
					id, provider, model_id, deployment_scope, effective_from,
					input_microusd_per_million, output_microusd_per_million,
					cache_read_microusd_per_million, cache_write_microusd_per_million,
					currency, evidence_uri, evidence_digest, verified_at, published_at,
					published_by, change_reason
				) VALUES ($1,$2,$3,$4,'2026-01-01T00:00:00.000Z',$5,0,0,0,'USD',
					'https://example.test/voice','digest','2026-01-01T00:00:00.000Z',
					'2026-01-01T00:00:00.000Z','test','fixture')`,
				[`rate-${provider}`, provider, model, scope, inputMicrousdPerMillion],
			);
		},
		async transitions() {
			return (
				await engine.query<{ metadata: Record<string, unknown> }>(
					`SELECT metadata FROM audit_delivery_outbox WHERE action = 'provider.transition' ORDER BY metadata -> 'ordinal', resource_id`,
				)
			).rows.map((row) => row.metadata);
		},
		async count(table: string) {
			return (
				await engine.query<{ n: number }>(
					`SELECT COUNT(*)::int AS n FROM ${table}`,
				)
			).rows[0]!.n;
		},
		async first(sql: string) {
			return (await engine.query(sql)).rows[0];
		},
	};
}

describe("voice Providers admission", () => {
	it("holds credits on Tedix's route and settles the measured seconds as Tedix-paid", async () => {
		const { first, billing, publishRate } = await setup();
		await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);

		const route = await billing.admit(request());
		expect(route).toMatchObject({
			providerId: "tedix/azure-openai",
			payer: "tedix",
		});
		expect(route?.tenant).toBeUndefined();
		// 120 s x 75 = 9,000 micros, x2 = 1.8 credits, rounded up.
		expect(
			await first(
				`SELECT status, credits::int, estimated_input_tokens::int AS units
				FROM billing_usage_reservations`,
			),
		).toEqual({ status: "reserved", credits: 2, units: 120 });

		await route!.hold!.settle({ quantity: 60, measured: true });
		expect(
			await first(
				`SELECT provider_cost_micros::int AS cost, credits::int, usage_quality AS quality
				FROM billing_usage_charges`,
			),
		).toEqual({ cost: 4_500, credits: 1, quality: "provider_reported" });
	});

	it("charges only the used seconds of a live session once and refuses the next part without credits", async () => {
		const { env, scoped, subject, first, publishRate } = await setup();
		const scope =
			'["azure-openai","acct","gw","https://tedix-voice.openai.azure.com","gpt-live-1.2"]';
		// USD 3.00 per hour, so 300 s cost USD 0.25: 50 of the 100 credits.
		await publishRate("azure-openai", "gpt-live-1.2", scope, 833_333_333);
		const part = () =>
			scoped(() =>
				admitVoiceRoute(
					env,
					subject,
					request({
						callId: "live-1",
						usageKind: "voice_live",
						estimatedQuantity: 300,
						ownKeys: false,
						candidates: [
							{
								provider: "azure-openai",
								model: "gpt-live-1.2",
								deploymentScope: scope,
							},
						],
					}),
					NOW,
				),
			);
		// Three short sessions: were an unused rest still held, the fourth could not start.
		for (const quantity of [15, 15, 15, 300]) {
			const admitted = await part();
			// The session object can restart, so it finishes from the stored receipt.
			const completion = {
				organizationId: ORG,
				receipt: structuredClone(admitted!.receipt),
				usage: { quantity, measured: true },
			};
			await scoped(() => finishVoiceUsage(env, completion, NOW));
			await scoped(() => finishVoiceUsage(env, completion, NOW));
		}
		expect(
			await first(
				`SELECT COUNT(*)::int AS count, SUM(provider_cost_micros)::int AS cost, SUM(credits)::int AS credits
				FROM billing_usage_charges`,
			),
		).toEqual({ count: 4, cost: 287_500, credits: 59 });
		await expect(part()).rejects.toThrow("credit");
	});

	it.each([
		[
			"invalid_metadata",
			"UPDATE billing_usage_reservations SET metadata = 'null'",
			"Invalid voice reservation metadata",
		],
		[
			"settlement_unpriced",
			`UPDATE billing_usage_reservations SET metadata = jsonb_set(metadata, '{model}', '"unpriced-model"')`,
			"Voice rate no longer resolves",
		],
	])(
		"releases the hold without charging on %s",
		async (reason, change, error) => {
			const { billing, publishRate, engine, first, count } = await setup();
			await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
			const route = await billing.admit(request());
			expect((await engine.query(change)).affectedRows).toBe(1);
			await expect(
				route!.hold!.settle({ quantity: 60, measured: true }),
			).rejects.toThrow(error);
			expect(
				await first(
					"SELECT status, rejection_code FROM billing_usage_reservations",
				),
			).toEqual({ status: "released", rejection_code: reason });
			expect(await count("billing_usage_charges")).toBe(0);
		},
	);

	it("moves past a Tedix model with no governed rate and records the move", async () => {
		const { billing, publishRate, transitions } = await setup();
		await publishRate("workers-ai", "@cf/openai/whisper", WORKERS_SCOPE);
		const route = await billing.admit(request());
		expect(route?.providerId).toBe("tedix/workers-ai");
		expect(await transitions()).toEqual([
			expect.objectContaining({
				fromProvider: "tedix/azure-openai",
				toProvider: "tedix/workers-ai",
				fromPayer: "tedix",
				toPayer: "tedix",
				reason: "pricing_unavailable",
			}),
		]);
	});

	it("runs on the organization's own key, which pays once under the admitted key", async () => {
		const { billing, publishRate, engine, count } = await setup({
			providers: ownAzure({ monthlySpendLimitUsd: 50 }),
		});
		await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const route = await billing.admit(request());
		expect(route).toMatchObject({
			providerId: "key/azure-openai",
			payer: "tenant",
			tenant: { resource: "fictional-team", apiKey: "fictional-azure-key" },
		});
		// The organization's key pays: no credits are held.
		expect(await count("billing_usage_reservations")).toBe(0);

		// The key is removed before settlement; the row still names the key that paid.
		mocks.policy.mockResolvedValue({});
		await route!.hold!.settle({ quantity: 60, measured: true });
		await route!.hold!.settle({ quantity: 60, measured: true });
		expect(
			(
				await engine.query(
					`SELECT gateway_id AS gateway, source, provider, provider_resource AS resource,
					provider_execution_id AS execution, estimated_cost_usd AS cost
					FROM tedi_call_costs`,
				)
			).rows,
		).toEqual([
			{
				gateway: "provider-voice",
				source: "key/azure-openai:voice",
				provider: "azure-openai",
				resource: "fictional-team",
				execution: null,
				cost: 0.0045,
			},
		]);
		expect(await count("billing_usage_charges")).toBe(0);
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
		const priced = await setup({
			providers: ownAzure({ monthlySpendLimitUsd: 1 }),
		});
		await priced.publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const first = await priced.billing.admit(noTedixAzure);
		expect(first?.payer).toBe("tenant");
		// 20,000 s x 75 micros = USD 1.50, over the USD 1 limit.
		await first!.hold!.settle({ quantity: 20_000, measured: true });
		expect(
			await priced.first(
				`SELECT estimated_cost_usd AS cost FROM tedi_call_costs`,
			),
		).toEqual({ cost: 1.5 });
		await expect(priced.billing.admit(noTedixAzure)).rejects.toMatchObject({
			code: "provider_spend_limit_reached",
		});

		const unpriced = await setup({
			providers: ownAzure({ monthlySpendLimitUsd: 1 }),
		});
		await expect(unpriced.billing.admit(noTedixAzure)).rejects.toMatchObject({
			code: "pricing_unavailable",
		});
	});

	it("moves a key at its spend limit to Tedix when fallback is allowed", async () => {
		const fallback = await setup({
			providers: ownAzure({ monthlySpendLimitUsd: 0 }),
			providerFallback: "tedix_included",
		});
		await fallback.publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		const route = await fallback.billing.admit(request());
		expect(route).toMatchObject({
			providerId: "tedix/azure-openai",
			payer: "tedix",
		});
		expect(await fallback.transitions()).toEqual([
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
		const own = await setup({ providers: ownAzure() });
		const after = { providerId: "key/azure-openai", reason: "provider_failed" };
		expect(await own.billing.admit(request({ after }))).toBeNull();
		expect(await own.transitions()).toEqual([]);

		const fallback = await setup({
			providers: ownAzure(),
			providerFallback: "tedix_included",
		});
		await fallback.publishRate(
			"workers-ai",
			"@cf/openai/whisper",
			WORKERS_SCOPE,
		);
		const route = await fallback.billing.admit(request({ after }));
		expect(route?.providerId).toBe("tedix/workers-ai");
		expect(
			(await fallback.transitions()).map((step) => [
				step.toProvider,
				step.reason,
			]),
		).toEqual([
			["tedix/azure-openai", "provider_failed"],
			["tedix/workers-ai", "pricing_unavailable"],
		]);
	});

	it("refuses every speech route for an organization that requires EU processing", async () => {
		const { engine, billing, publishRate, count } = await setup({
			providers: ownAzure(),
		});
		await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		await engine.exec(
			`INSERT INTO organization_residency_policies (organization_id, mode, revision, updated_at, updated_by)
			VALUES ('${ORG}', 'eu', 1, '2026-07-01T00:00:00.000Z', 'owner')`,
		);
		await expect(billing.admit(request())).rejects.toMatchObject({
			code: "eu_provider_pool_required",
		});
		expect(mocks.secret).not.toHaveBeenCalled();
		expect(await count("billing_usage_reservations")).toBe(0);
	});

	it("refuses Tedix's routes while Tedix credits are off", async () => {
		const { billing, publishRate } = await setup({ tedixCredits: "off" });
		await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		await expect(billing.admit(request())).rejects.toMatchObject({
			code: "tedix_credits_off",
		});
	});

	it("admits runtime calls under the acting member's cap and settles a receipt once", async () => {
		const { db, engine, env, scoped, first, publishRate } = await setup();
		await publishRate("azure-openai", "gpt-transcribe", AZURE_SCOPE);
		await seedCoreTedi(db, ORG, "tedi-1");
		const at = new Date(NOW).toISOString();
		await engine.query(
			`INSERT INTO billing_credit_caps (
				organization_id, subject_kind, subject_key, monthly_cap_credits,
				updated_by, created_at, updated_at
			) VALUES ($1, 'member', 'member-1', 1, 'owner', $2, $2)`,
			[ORG, at],
		);
		const subject = {
			organizationId: ORG,
			tediId: "tedi-1",
			userId: "member-1",
			source: "operator" as const,
		};
		await expect(
			scoped(() => admitVoiceRoute(env, subject, request(), NOW)),
		).rejects.toMatchObject({ code: "member_monthly_credit_cap_reached" });
		const admitted = await scoped(() =>
			admitVoiceRoute(env, subject, request({ estimatedQuantity: 60 }), NOW),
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
			scoped(() =>
				finishVoiceUsage(env, { ...completion, organizationId: "org-2" }),
			),
		).rejects.toThrow("Voice reservation not found");
		await scoped(() => finishVoiceUsage(env, completion));
		await scoped(() => finishVoiceUsage(env, completion));
		expect(
			await first(
				`SELECT COUNT(*)::int AS count, SUM(credits)::int AS credits FROM billing_usage_charges`,
			),
		).toEqual({ count: 1, credits: 1 });
	});
});

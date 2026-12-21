import {
	providerDeploymentScope,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { publishProviderModelRate } from "@tedix/db/queries/billing/provider-model-rates";
import { expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import { runDistillModel } from "./lesson-distiller";
import { organizationModelEnv } from "./unrouted-model-egress";

const org = "318307c6-f132-44e1-a07a-8d21adb15550";
const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const modelWithoutRate = "@cf/openai/gpt-oss-120b";
const account = "tenantaccount";
const keyId = "key/workers-ai";

vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => ({
		...platformRunnerPolicy,
		tedixCredits: "off",
		sourceOrder: [keyId],
		providers: {
			[keyId]: {
				name: "Tenant Workers AI",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				apiKey: {
					vendor: "workers-ai",
					accountId: account,
					secretRef: "FIXTURE_KEY",
				},
				monthlySpendLimitUsd: 0.01,
				models: { [model]: {}, [modelWithoutRate]: {} },
			},
		},
	}),
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "fictional-tenant-token",
}));

it("requires a governed tenant rate, reconciles actual usage, and enforces the monthly key cap without a platform binding", async () => {
	const { db, engine, url: coreUrl } = await migratedCoreFixture();
	try {
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('${org}', 'Example', 'example');
			INSERT INTO billing_plan_versions (id, plan_key, version, status, name,
				included_monthly_credits, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, effective_at, created_at)
				VALUES ('plan','fixture',1,'active','Fixture',100,10,10,10,
				'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');
			INSERT INTO billing_accounts (organization_id, plan_version_id, status,
				billing_mode, period_start, period_end, created_at, updated_at)
				VALUES ('${org}','plan','active','internal',
				'2020-01-01T00:00:00Z','2100-01-01T00:00:00Z',
				'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z');
		`);
		await engine.query(
			`
			INSERT INTO policy_packs (id, name, slug, scope, target, status,
				version, published_at, published_by, definition)
			VALUES ('registry', 'Registry', 'model-catalog', 'system', 'shared',
				'active', 1, '2020-01-01T00:00:00Z', 'fixture-operator', $1)
		`,
			[
				JSON.stringify({
					modelCatalog: modelCatalogConfig([
						modelCatalogEntry("openai/fixture-text"),
					]),
				}),
			],
		);
		const env = {
			AI: undefined as
				| {
						run: (
							model: string,
							body: unknown,
							options: { surface: string },
						) => Promise<unknown>;
				  }
				| undefined,
			CORE_STORE: "postgres" as const,
			CORE_DATABASE_URL: coreUrl,
			TEDIX_BILLING_SETTLEMENT_MODE: "external",
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			SECRETS_MASTER_KEY: "fixture",
		};
		const scoped = organizationModelEnv(env, db, org, {
			billWorkersAiSurface: ["learning-feed-distill"],
		});
		const usage = async () =>
			(
				await engine.query(
					"SELECT estimated_cost_usd, input_tokens, output_tokens, provider_rate_version_id, provider_resource, gateway_id FROM tedi_call_costs",
				)
			).rows;
		const attempt = (requestedModel = model) =>
			withCoreStore(env, () =>
				scoped.AI!.run(
					requestedModel,
					{ messages: [{ role: "user", content: "fixture" }] },
					{ surface: "learning-feed-distill" },
				),
			);
		const wire = vi.fn(async (_url: string, _init: RequestInit) => {
			expect(await usage()).toEqual([
				expect.objectContaining({
					provider_resource: account,
					provider_rate_version_id: "fixture-rate",
					estimated_cost_usd: expect.any(Number),
					output_tokens: 500,
				}),
			]);
			return Response.json({
				result: { response: "tenant response" },
				usage: { input_tokens: 10, output_tokens: 5 },
			});
		});
		vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
			url === "https://cloudflare.com/cdn-cgi/trace"
				? Promise.resolve(new Response("colo=XXX"))
				: wire(url, init),
		);

		const identity = workersAiKeyExecutionIdentity({ account, model });
		expect(
			await publishProviderModelRate(db, {
				id: "fixture-rate",
				provider: "workers-ai",
				modelId: model,
				deploymentScope: providerDeploymentScope(identity),
				effectiveFrom: "2020-01-02T00:00:00.000Z",
				publishedAt: "2020-01-01T00:00:00.000Z",
				verifiedAt: "2020-01-01T00:00:00.000Z",
				inputMicrousdPerMillion: 1_000_000_000,
				outputMicrousdPerMillion: 1_000_000_000,
				cacheReadMicrousdPerMillion: 0,
				cacheWriteMicrousdPerMillion: 0,
				currency: "USD",
				evidenceUri: "https://example.com/rates",
				evidenceDigest: "fixture-digest",
				publishedBy: "fixture",
				changeReason: "Fixture rate",
			}),
		).toMatchObject({ id: "fixture-rate" });
		await expect(attempt(modelWithoutRate)).rejects.toThrow(
			"usage estimate could not be recorded",
		);
		expect(wire).not.toHaveBeenCalled();
		expect(await usage()).toEqual([]);
		expect(
			await withCoreStore(env, () =>
				runDistillModel(scoped as never, "fixture"),
			),
		).toBe("tenant response");
		const [url, init] = wire.mock.calls[0]!;
		expect(url).toBe(
			`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`,
		);
		expect(new Headers(init.headers).get("authorization")).toBe(
			"Bearer fictional-tenant-token",
		);
		expect(await usage()).toEqual([
			{
				estimated_cost_usd: 0.015,
				input_tokens: 10,
				output_tokens: 5,
				provider_rate_version_id: "fixture-rate",
				provider_resource: account,
				gateway_id: "provider-key",
			},
		]);

		await expect(attempt()).rejects.toThrow("provider_spend_limit_reached");
		expect(wire).toHaveBeenCalledOnce();
	} finally {
		vi.unstubAllGlobals();
	}
});

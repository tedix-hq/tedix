import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { coreDb } from "@tedix/db/core-store/scope";
import { setOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";
import { createOrgSecret } from "@tedix/db/queries/organization-secrets";
import {
	getOrganizationProviders,
	getOrganizationRunnerPolicy,
} from "@tedix/db/queries/runner-policy";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { encryptSecret } from "@tedix/db/utils/secrets-encryption";
import { generateMasterKey } from "@tedix/db/utils/secrets-key-derivation";
import { expect, it, vi } from "vite-plus/test";
import { generateCmsModel } from "./cms-generation";

// The Providers policy lives only in Postgres. Use a policy fixture while the
// SQLite database exercises the real admission, encrypted key and usage queries.
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationProviders: vi.fn(),
	getOrganizationRunnerPolicy: vi.fn(),
}));

vi.mock("@tedix/worker-kit/colo", () => ({ isolateColo: () => "TEST" }));

it("admits and meters tenant gateway text and image, enforcing residency and spend", async () => {
	const sqlite = createMigratedSqlite();
	const organizationId = "org-fixture";
	const orgSlug = "fictional-site";
	const env = {
		DB: createD1Facade(sqlite),
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		SECRETS_MASTER_KEY: generateMasterKey(),
	};
	const db = coreDb(env);
	const writeResidency = (
		mode: "eu" | "unrestricted",
		expectedRevision: number,
	) =>
		setOrganizationResidencyPolicy(db, {
			organizationId,
			mode,
			expectedRevision,
			actorId: "fixture-operator",
			now: new Date().toISOString(),
		});
	try {
		sqlite.exec(`
			INSERT INTO organizations (id, name, slug)
				VALUES ('org-fixture', 'Fixture', 'fictional-owner');
			INSERT INTO cms_sites (id, organization_id, slug, name, status,
				canonical_url, template_slug, created_at, updated_at)
				VALUES ('site-fixture', 'org-fixture', 'fictional-site', 'Fixture', 'active',
				'https://fictional.example', 'tedix', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
			INSERT INTO billing_plan_versions (id, plan_key, version, status, name,
				included_monthly_credits, max_tedis, max_cron_jobs_per_tedi,
				max_iterations_per_task, effective_at, created_at)
				VALUES ('plan-fixture','cms-fixture',1,'active','Fixture',100,10,10,10,
				'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
			INSERT INTO billing_accounts (organization_id, plan_version_id, status,
				billing_mode, period_start, period_end, created_at, updated_at)
				VALUES ('org-fixture','plan-fixture','active','internal',
				'2026-01-01T00:00:00Z','2100-01-01T00:00:00Z',
				'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
		`);
		sqlite
			.prepare(`
			INSERT INTO policy_packs (id, name, slug, scope, target, status,
				version, published_at, published_by, definition)
			VALUES ('registry', 'Registry', 'model-catalog', 'system', 'shared',
				'active', 1, '2026-01-01T00:00:00Z', 'fixture-operator', ?)
		`)
			.run(
				JSON.stringify({
					modelCatalog: modelCatalogConfig([
						modelCatalogEntry("openai/fixture-text"),
					]),
				}),
			);
		const secret = "fictional-gateway-credential";
		await createOrgSecret(db, {
			organizationId,
			name: "CMS_GATEWAY_KEY",
			encryptedValue: await encryptSecret(
				env.SECRETS_MASTER_KEY,
				organizationId,
				secret,
			),
		});
		const textRef = "gateway/editorial/tenant-writer";
		const imageRef = "gateway/editorial/tenant-image";
		const cost = { input: 100, output: 100 };
		const policy = {
			...platformRunnerPolicy,
			backgroundModelRef: textRef,
			tedixCredits: "off" as const,
			providers: {
				"gateway/editorial": {
					kind: "gateway" as const,
					name: "Editorial",
					enabled: true,
					billing: "Organization account",
					monthlySpendLimitUsd: 0.015,
					gateway: {
						type: "openai-compatible" as const,
						baseUrl: "https://gateway.fictional.example/api/v1",
						keySecretRef: "CMS_GATEWAY_KEY",
					},
					models: {
						"tenant-writer": { cost, limit: { input: 200, output: 512 } },
						"tenant-image": { cost },
					},
				},
			},
		};
		vi.mocked(getOrganizationRunnerPolicy).mockImplementation(async (_db, id) =>
			id === organizationId ? policy : undefined,
		);
		vi.mocked(getOrganizationProviders).mockImplementation(async (_db, id) =>
			id === organizationId ? policy.providers : {},
		);
		const fetch = vi.fn(async (url: string, init?: RequestInit) => {
			expect(url).toBe(
				"https://gateway.fictional.example/api/v1/chat/completions",
			);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				`Bearer ${secret}`,
			);
			const request = JSON.parse(String(init?.body));
			// A body past the 2 MB text cap must be refused while streaming.
			if (request.messages.at(-1).content === "Oversized")
				return new Response("x".repeat(2 * 1024 * 1024 + 1));
			const image = request.model === "tenant-image";
			if (image)
				expect(request).toMatchObject({
					modalities: ["image", "text"],
					image_config: { aspect_ratio: "16:9" },
				});
			else
				expect(request).toMatchObject({
					model: "tenant-writer",
					max_tokens: 512,
				});
			return Response.json({
				choices: [
					{
						message: image
							? {
									images: [
										{ image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
									],
								}
							: { content: '{"title":"Garden"}' },
					},
				],
				usage: { prompt_tokens: 40, completion_tokens: 60 },
			});
		});
		vi.stubGlobal("fetch", fetch);
		const text = {
			orgSlug,
			modality: "text" as const,
			system: "Write JSON",
			prompt: "Gardens",
		};
		const image = {
			orgSlug,
			modality: "image" as const,
			model: imageRef,
			jobId: "image-job",
			aspectRatio: "16:9",
			prompt: "A garden",
		};
		await writeResidency("eu", 0);
		await expect(generateCmsModel(env, image)).rejects.toThrow(/EU_PROVIDER_/);
		await writeResidency("unrestricted", 1);
		await expect(
			generateCmsModel(env, { ...text, prompt: "gardens ".repeat(100) }),
		).rejects.toThrow("configured model limits");
		expect(fetch).not.toHaveBeenCalled();
		await expect(
			generateCmsModel(env, { ...text, prompt: "Oversized" }),
		).rejects.toThrow("The organization gateway response is too large");
		await expect(generateCmsModel(env, text)).resolves.toMatchObject({
			model: "tenant-writer",
			text: '{"title":"Garden"}',
		});
		await expect(generateCmsModel(env, image)).resolves.toMatchObject({
			model: "tenant-image",
			dataBase64: "aW1hZ2U=",
		});
		await expect(generateCmsModel(env, text)).rejects.toThrow(
			"provider_spend_limit_reached",
		);
		expect(fetch).toHaveBeenCalledTimes(3);
		const ledger = sqlite
			.prepare(`
			SELECT costs.model, costs.usage_kind, costs.org_id, costs.estimated_cost_usd,
			       attempts.settlement_mode, attempts.provider_key_id, attempts.billing_reservation_id
			FROM tedi_call_costs costs
			INNER JOIN provider_execution_attempts attempts ON attempts.id = costs.provider_execution_id
			ORDER BY costs.usage_kind, costs.estimated_cost_usd
		`)
			.all();
		expect(ledger).toEqual([
			{
				model: imageRef,
				usage_kind: "image_generation",
				org_id: organizationId,
				estimated_cost_usd: 0.01,
				settlement_mode: "external",
				provider_key_id: "gateway/editorial",
				billing_reservation_id: null,
			},
			// The oversized reply is metered as a call with no reported usage.
			{
				model: textRef,
				usage_kind: "text_generation",
				org_id: organizationId,
				estimated_cost_usd: 0,
				settlement_mode: "external",
				provider_key_id: "gateway/editorial",
				billing_reservation_id: null,
			},
			{
				model: textRef,
				usage_kind: "text_generation",
				org_id: organizationId,
				estimated_cost_usd: 0.01,
				settlement_mode: "external",
				provider_key_id: "gateway/editorial",
				billing_reservation_id: null,
			},
		]);
	} finally {
		vi.unstubAllGlobals();
		sqlite.close();
	}
});

import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import * as publishedCatalog from "@tedix/db/queries/model-catalog";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import { describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../../../test/core-postgres";
import { configuredKernelPlanningModel } from "./llm";
import { kernelFallbackHooks } from "./model-fallback";

const catalog = modelCatalogConfig(
	[
		"cloudflare/auto",
		"azure-openai/gpt-6-luna",
		"azure-openai/gpt-6.1-sol",
	].map((ref) => modelCatalogEntry(ref)),
);
const step = {
	from: "cloudflare/auto",
	to: "azure-openai/gpt-6-luna",
	reason: "credits_exhausted" as const,
	ordinal: 1,
	policyVersion: 1 as const,
};
describe("kernel fallback ledger boundary", () => {
	it("reads org policy and records the exact run before returning; refuses missing, cross-org and canceled runs", async () => {
		const { db, pg, engine } = await migratedCoreFixture();
		for (const id of ["fictional-a", "fictional-b"])
			await pg.insert(organizations).values({
				id,
				name: id,
				slug: id,
				descopeTenantId: id,
				metadata:
					id === "fictional-b"
						? {
								modelFallback: {
									version: 1,
									maxTransitions: 0,
									ladder: {},
								},
							}
						: {},
			});
		await pg.insert(kernelRuntimeRuns).values({
			id: "fictional-run",
			organizationId: "fictional-a",
			conversationId: "fictional-conversation",
			status: "running",
		});
		const hooks = kernelFallbackHooks(
			db,
			{
				organizationId: "fictional-a",
				runId: "fictional-run",
			},
			catalog,
		);
		expect(await hooks.load()).toEqual(catalog.fallback);
		await hooks.record(step);
		const events = await pg.select().from(kernelRuntimeEvents);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			organizationId: "fictional-a",
			runId: "fictional-run",
			conversationId: "fictional-conversation",
			kind: "step.retry",
			payload: { operation: "model_fallback", ...step },
		});
		const other = kernelFallbackHooks(
			db,
			{
				organizationId: "fictional-b",
				runId: "fictional-run",
			},
			catalog,
		);
		expect((await other.load()).maxTransitions).toBe(0);
		await expect(other.record(step)).rejects.toThrow("unavailable");
		await expect(
			kernelFallbackHooks(
				db,
				{
					organizationId: "fictional-a",
					runId: "missing",
				},
				catalog,
			).record(step),
		).rejects.toThrow("unavailable");
		await pg.update(kernelRuntimeRuns).set({ status: "canceled" });
		await expect(hooks.record(step)).rejects.toThrow("unavailable");
		expect(await pg.select().from(kernelRuntimeEvents)).toHaveLength(1);
		await engine.query(
			"UPDATE organizations SET metadata=$1::jsonb WHERE id='fictional-a'",
			[
				JSON.stringify({
					modelFallback: {
						version: 1,
						maxTransitions: 1,
						ladder: { "cloudflare/auto": ["azure-openai/not-registered"] },
					},
				}),
			],
		);
		await expect(hooks.load()).rejects.toThrow("not configured");
	});
});

it.each(["platform", "tenant"] as const)(
	"selects the next %s route model and records it before inference",
	async (payer) => {
		const core = await migratedCoreFixture();
		const { pg } = core;
		const tenant = payer === "tenant";
		const primaryRef = tenant ? "azure-openai/gpt-6-luna" : "cloudflare/auto";
		const fallbackDeployment = tenant ? "custom-deployment" : "gpt-6.1-sol";
		const fallbackRef = `azure-openai/${fallbackDeployment}`;
		const loadCatalog = vi
			.spyOn(publishedCatalog, "getPublishedModelCatalog")
			.mockResolvedValue(catalog);
		const loadPolicy = vi
			.spyOn(runnerPolicy, "getOrganizationRunnerPolicy")
			.mockResolvedValue(
				tenant
					? {
							...platformRunnerPolicy,
							providers: {
								"key/azure-openai": {
									name: "Tenant Azure",
									kind: "api_key",
									enabled: true,
									billing: "Own key",
									models: { "gpt-6-luna": {}, "custom-deployment": {} },
									apiKey: {
										vendor: "azure-openai",
										endpoint: "https://fictional-tenant.openai.azure.com",
										secretRef: "AZURE_KEY",
									},
									chatProviders: ["azure-openai"],
								},
							},
						}
					: undefined,
			);
		try {
			await pg.insert(organizations).values({
				id: "fictional-org",
				name: "Fictional",
				slug: "fictional",
				descopeTenantId: "fictional",
				metadata: {
					modelFallback: {
						version: 1,
						maxTransitions: 1,
						ladder: { [primaryRef]: [fallbackRef] },
					},
				},
			});
			await pg.insert(kernelRuntimeRuns).values({
				id: "fictional-run",
				organizationId: "fictional-org",
				conversationId: "fictional-conversation",
				status: "running",
			});
			const env = {
				CORE_STORE: "postgres",
				CORE_DATABASE_URL: core.url,
				...(!tenant && {
					AZURE_OPENAI_RESOURCE: "fictional-resource",
					AI_GATEWAY_ACCOUNT_ID: "fictional-account",
					AI_GATEWAY_LLM_ID: "fictional-gateway",
					CF_AI_GATEWAY_TOKEN: "fictional-token",
				}),
			};
			const { route, next } = await withCoreStore(env, async () => {
				const selected = await configuredKernelPlanningModel(
					env,
					{ organizationId: "fictional-org", runId: "fictional-run" },
					primaryRef,
				);
				const route = selected?.forRouteOperation?.();
				return { route, next: await route?.retryModel?.() };
			});
			expect(route?.modelRef).toBe(primaryRef);
			expect(
				route?.ownProviderError?.(
					Object.assign(new Error("refused"), { statusCode: 401 }),
				)?.failure,
			).toBe(tenant ? "key_rejected" : undefined);
			expect(next?.modelRef).toBe(fallbackRef);
			expect(typeof next?.model === "object" && next.model.modelId).toBe(
				fallbackDeployment,
			);
			expect(next?.retryModel).toBeUndefined();
			expect(await pg.select().from(kernelRuntimeEvents)).toEqual([
				expect.objectContaining({
					kind: "step.retry",
					payload: expect.objectContaining({
						from: primaryRef,
						to: fallbackRef,
						toPayer: tenant ? "tenant" : "tedix",
						ordinal: 1,
					}),
				}),
			]);
		} finally {
			loadCatalog.mockRestore();
			loadPolicy.mockRestore();
		}
	},
);

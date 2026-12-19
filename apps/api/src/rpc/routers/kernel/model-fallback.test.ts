import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import * as publishedCatalog from "@tedix/db/queries/model-catalog";
import * as runnerPolicy from "@tedix/db/queries/runner-policy";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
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
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec(
				schemaDdl(organizations, tedis, kernelRuntimeRuns, kernelRuntimeEvents),
			);
			const binding = createD1Facade(sqlite);
			const db = createDbClient(binding);
			for (const id of ["fictional-a", "fictional-b"])
				await db.insert(organizations).values({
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
			await db.insert(kernelRuntimeRuns).values({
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
			const events = await db.select().from(kernelRuntimeEvents);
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
			await db.update(kernelRuntimeRuns).set({ status: "canceled" });
			await expect(hooks.record(step)).rejects.toThrow("unavailable");
			expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(1);
			sqlite
				.prepare("UPDATE organizations SET metadata=? WHERE id='fictional-a'")
				.run(
					JSON.stringify({
						modelFallback: {
							version: 1,
							maxTransitions: 1,
							ladder: { "cloudflare/auto": ["azure-openai/not-registered"] },
						},
					}),
				);
			await expect(hooks.load()).rejects.toThrow("not configured");
		} finally {
			sqlite.close();
		}
	});
});

it.each(["platform", "tenant"] as const)(
	"selects the next %s route model and records it before inference",
	async (payer) => {
		const sqlite = new DatabaseSync(":memory:");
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
			sqlite.exec(
				schemaDdl(organizations, tedis, kernelRuntimeRuns, kernelRuntimeEvents),
			);
			const binding = createD1Facade(sqlite);
			const db = createDbClient(binding);
			await db.insert(organizations).values({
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
			await db.insert(kernelRuntimeRuns).values({
				id: "fictional-run",
				organizationId: "fictional-org",
				conversationId: "fictional-conversation",
				status: "running",
			});
			const selected = await configuredKernelPlanningModel(
				{
					DB: binding,
					...(!tenant && {
						AZURE_OPENAI_RESOURCE: "fictional-resource",
						AI_GATEWAY_ACCOUNT_ID: "fictional-account",
						AI_GATEWAY_LLM_ID: "fictional-gateway",
						CF_AI_GATEWAY_TOKEN: "fictional-token",
					}),
				},
				{ organizationId: "fictional-org", runId: "fictional-run" },
				primaryRef,
			);
			const route = selected?.forRouteOperation?.();
			const next = await route?.retryModel?.();
			expect(route?.modelRef).toBe(primaryRef);
			expect(next?.modelRef).toBe(fallbackRef);
			expect(typeof next?.model === "object" && next.model.modelId).toBe(
				fallbackDeployment,
			);
			expect(next?.retryModel).toBeUndefined();
			expect(await db.select().from(kernelRuntimeEvents)).toEqual([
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
			sqlite.close();
		}
	},
);

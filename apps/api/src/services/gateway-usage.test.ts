import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { expect, it, vi } from "vite-plus/test";
import { recordGatewayUsage } from "./gateway-usage";

const { executions, providers, insert, catalogCost } = vi.hoisted(() => ({
	executions: vi.fn(),
	providers: vi.fn(),
	insert: vi.fn(),
	catalogCost: vi.fn(),
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => ({}),
	coreQueryDb: () => ({}),
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: executions,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: providers,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({ insertCallCosts: insert }));
vi.mock("./models-dev-catalog", () => ({ estimateModelsDevCost: catalogCost }));

it("prices a google-ai-studio gateway call at the Google models.dev row", async () => {
	executions.mockResolvedValue([
		{
			id: "execution",
			organizationId: "test-org",
			provider: "tenant",
			settlementMode: "external",
			requestModel: "gateway/test/google-ai-studio/gemini-2.5-flash",
			providerOrigin: "https://gateway.ai.cloudflare.com/v1/acct/gw/compat",
			deployment: "google-ai-studio/gemini-2.5-flash",
		},
	]);
	catalogCost.mockResolvedValue({
		costUsd: 0.001,
		rateVersionId: "models-dev:v1",
	});
	insert.mockResolvedValue([{}]);

	await recordGatewayUsage({} as CoreStoreEnv, {
		executionId: "execution",
		organizationId: "test-org",
		usage: { inputTokens: 1000, outputTokens: 200 },
		success: true,
		occurredAt: "2026-12-12T00:00:00Z",
		callDurationMs: 200,
	});

	expect(catalogCost).toHaveBeenLastCalledWith(
		expect.anything(),
		{
			providerOrigin: "https://generativelanguage.googleapis.com",
			modelId: "gemini-2.5-flash",
		},
		expect.anything(),
	);
	expect(insert).toHaveBeenLastCalledWith(expect.anything(), [
		expect.objectContaining({
			model: "gateway/test/google-ai-studio/gemini-2.5-flash",
			estimatedCostUsd: 0.001,
			costReason: "models_dev_estimate",
		}),
	]);
});

it("records the saved price on a custom gateway call missing from models.dev", async () => {
	executions.mockResolvedValue([
		{
			id: "execution",
			organizationId: "test-org",
			provider: "tenant",
			settlementMode: "external",
			requestModel: "gateway/test/vendor/custom",
			providerOrigin: "https://gateway.example.com",
			deployment: "vendor/custom",
		},
	]);
	catalogCost.mockResolvedValue(null);
	providers.mockResolvedValue({
		"gateway/test": {
			models: {
				"vendor/custom": { cost: { input: 2, output: 6 } },
			},
		},
	});
	insert.mockResolvedValue([{}]);

	const result = await recordGatewayUsage({} as CoreStoreEnv, {
		executionId: "execution",
		organizationId: "test-org",
		usage: {
			inputTokens: 1000,
			outputTokens: 200,
			cacheReadTokens: 400,
			cacheWriteTokens: 200,
		},
		success: true,
		occurredAt: "2026-12-12T00:00:00Z",
		callDurationMs: 200,
	});

	expect(result).toEqual({ recorded: true });
	expect(insert).toHaveBeenCalledWith(expect.anything(), [
		expect.objectContaining({
			model: "gateway/test/vendor/custom",
			estimatedCostUsd: 0.0032,
			costReason: "provider_model_estimate",
			billingReservationId: null,
		}),
	]);
});

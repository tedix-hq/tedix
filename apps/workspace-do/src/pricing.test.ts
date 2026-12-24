import type { DbQueryClient } from "@tedix/db/query-client";
import { DrizzleQueryError } from "drizzle-orm";
import { expect, spyOn, test } from "bun:test";
import { providerDeploymentScope } from "@tedix/api-contract/schemas/provider-execution";
import { priceTurn, turnPricingIdentity } from "./pricing";

const env = {
	AI_GATEWAY_ACCOUNT_ID: "acct-example",
	AI_GATEWAY_LLM_ID: "gateway-example",
	AZURE_OPENAI_RESOURCE: "Example-Resource",
	AZURE_CHAT_DEPLOYMENT: "chat-example",
	CF_AI_GATEWAY_TOKEN: "token",
};

test("prices with the same rate scope that billing records", () => {
	expect(turnPricingIdentity(env, "@cf/example/model")).toEqual({
		provider: "workers-ai",
		modelId: "@cf/example/model",
		deploymentScope: providerDeploymentScope({
			provider: "workers-ai",
			gatewayAccountId: "acct-example",
		} as Parameters<typeof providerDeploymentScope>[0]),
	});
	expect(turnPricingIdentity(env, "azure-openai/chat-example")).toEqual({
		provider: "azure-openai",
		modelId: "chat-example",
		deploymentScope: providerDeploymentScope({
			provider: "azure-openai",
			gatewayAccountId: "acct-example",
			gatewayId: "gateway-example",
			providerOrigin: "https://example-resource.openai.azure.com",
			deployment: "chat-example",
		} as Parameters<typeof providerDeploymentScope>[0]),
	});
});

function price(db?: DbQueryClient, partial = false) {
	return priceTurn(
		db,
		env,
		"@cf/example/model",
		{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, partial },
		"2026-11-09",
	);
}

test("distinguishes unavailable costs and logs only the failed lookup without tenant text", async () => {
	const failing = {
		select() {
			throw new DrizzleQueryError(
				"private query",
				[],
				new Error("tenant-secret rate query text"),
			);
		},
	} as unknown as DbQueryClient;
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await price()).toEqual({
			costUnavailable: expect.stringMatching(/model|config/i),
		});
		expect(await price(undefined, true)).toEqual({
			costUnavailable: expect.stringMatching(/usage/i),
		});
		const failed = await price(failing);
		expect(failed).toEqual({
			costUnavailable: expect.stringMatching(/lookup/i),
		});
		expect(failed.costUnavailable).not.toContain("tenant-secret");
		expect(warn).toHaveBeenCalledTimes(1);
		const [, fields] = warn.mock.calls[0]!;
		expect(fields).toMatchObject({
			provider: "workers-ai",
			modelId: "@cf/example/model",
			exception: { type: "DrizzleQueryError", cause: { type: "Error" } },
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain("tenant-secret");
	} finally {
		warn.mockRestore();
	}
});

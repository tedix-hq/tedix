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

test("states why a turn has no price instead of showing zero", async () => {
	const usage = {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		partial: false,
	};
	expect(
		await priceTurn(undefined, env, "@cf/example/model", usage, "2026-11-09"),
	).toEqual({ costUnavailable: "model not priced here" });
	expect(
		await priceTurn(
			undefined,
			env,
			"@cf/example/model",
			{ ...usage, partial: true },
			"2026-11-09",
		),
	).toEqual({ costUnavailable: "usage incomplete" });
});

test("logs which model's price lookup threw, without the thrown text", async () => {
	const failing = {
		prepare() {
			throw new Error("tenant-secret rate query text");
		},
		batch() {
			throw new Error("tenant-secret rate query text");
		},
	} as unknown as D1Database;
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(
			await priceTurn(
				failing,
				env,
				"@cf/example/model",
				{ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, partial: false },
				"2026-11-09",
			),
		).toEqual({ costUnavailable: "price lookup failed" });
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

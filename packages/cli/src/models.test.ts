import { expect, test } from "bun:test";
import { chatModelRows, renderRows, runModelsCommand } from "./models";

const check = (filter: string, detail: string) => ({
	filter,
	verdict: "deny",
	reason: filter,
	detail,
	input: { source: "s", configured: true, expected: null, observed: null },
});

const model = (ref: string, over: Record<string, unknown> = {}) => ({
	ref,
	label: ref,
	provider: ref.split("/")[0],
	modelId: ref.split("/")[1],
	selectable: true,
	allowed: true,
	deniedBy: null,
	...over,
});

function modelsClient(listProviderModels: () => unknown, partial = {}) {
	return {
		runCode: async (source: string) => ({
			...partial,
			result: await new Function("catalog", `return (${source})()`)({
				list_models: () => ({
					models: [model("openai/a")],
					routing: { modelRef: "openai/a" },
				}),
				list_provider_models: listProviderModels,
			}),
		}),
	};
}

test("models list warns when the pricing call fails and keeps the model rows", async () => {
	const client = modelsClient(
		async () => {
			throw new Error("Pricing request failed");
		},
		{ partial: true, failures: [{ tool: "catalog.list_provider_models" }] },
	);
	const output = await runModelsCommand(client, ["list"], { json: false });
	expect(output).toContain("openai/a");
	expect(output).toContain("—");
	expect(output).toContain("could not be loaded");

	const json = await runModelsCommand(client, ["list"], { json: true });
	expect(JSON.parse(json)).toMatchObject({
		pricingUnavailable: true,
		models: [
			{
				ref: "openai/a",
				contextTokens: null,
				inputUsdPerMillion: null,
				outputUsdPerMillion: null,
			},
		],
	});

	const filtered = await runModelsCommand(client, ["list"], {
		json: true,
		provider: "anthropic",
	});
	expect(JSON.parse(filtered)).toEqual({
		models: [],
		pricingUnavailable: true,
	});
});

test("models list keeps its usual output when pricing loads with no entries", async () => {
	const client = modelsClient(() => ({ models: [] }));
	const output = await runModelsCommand(client, ["list"], {
		json: false,
		provider: "anthropic",
	});
	expect(output).toContain("anthropic");
	expect(output).not.toContain("could not be loaded");

	const json = await runModelsCommand(client, ["list"], { json: true });
	expect(JSON.parse(json)).toMatchObject([
		{ ref: "openai/a", contextTokens: null },
	]);
});

test("chat model rows match the picker: hidden and plainly denied models are left out, spend-limited ones are listed as unavailable", () => {
	const rows = chatModelRows(
		{
			models: [
				model("openai/a"),
				model("azure-openai/paid", {
					tier: "frontier",
					imageInput: "supported",
					creditPrice: { inputPerMillion: 2000, outputPerMillion: 10000 },
				}),
				model("openai/hidden", { selectable: false }),
				model("openai/denied", {
					allowed: false,
					deniedBy: check("org_entitlement", "no plan"),
				}),
				model("anthropic/over", {
					allowed: false,
					deniedBy: check("provider_spend_limit", "Over $5 this month"),
				}),
			],
			routing: { modelRef: "openai/a" },
			personChatModelRef: "openai/a",
		} as never,
		[],
	);
	expect(rows).toMatchObject([
		{ ref: "openai/a", default: true, available: true },
		{ paidBy: "tedix_credits", inputCreditsPerMillion: 2000 },
		{
			ref: "anthropic/over",
			default: false,
			available: false,
			unavailableReason: "Over $5 this month",
		},
	]);
	const paid = renderRows(rows.slice(1, 2));
	expect(paid).toContain("for hard tasks");
	expect(paid).toContain("High cost: 2000 in / 10000 out credits");
});

test("chat model rows show Bedrock inference-profile prices and configured gateway context", () => {
	const bedrockModelId = "anthropic.claude-sonnet-4-20250514-v1:0";
	const bedrockRef = `aws-bedrock/us.${bedrockModelId}`;
	const gatewayRef = "gateway/team/custom-model";
	const rows = chatModelRows(
		{
			models: [
				model(bedrockRef, { payer: "tenant" }),
				model(gatewayRef, {
					modelId: "team/custom-model",
					contextTokens: 64000,
				}),
			],
			routing: { modelRef: bedrockRef },
		} as never,
		[
			{
				provider: "aws-bedrock",
				modelId: bedrockModelId,
				contextTokens: 200000,
				inputUsdPerMillion: 3,
				outputUsdPerMillion: 15,
			} as never,
		],
	);

	expect(rows).toMatchObject([
		{
			ref: bedrockRef,
			contextTokens: 200000,
			inputUsdPerMillion: 3,
			outputUsdPerMillion: 15,
		},
		{
			ref: gatewayRef,
			contextTokens: 64000,
			inputUsdPerMillion: null,
			outputUsdPerMillion: null,
		},
	]);
});

test("chat model rows price gateway routes and Azure deployments from their catalog identity, then the gateway price", () => {
	const rows = chatModelRows(
		{
			models: [
				model("gateway/team/sonnet", {
					modelId: "team/sonnet",
					modelsDev: { provider: "anthropic", modelId: "claude-sonnet-4" },
				}),
				model("gateway/team/custom", {
					modelId: "team/custom",
					gatewayPrice: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 1.5 },
				}),
				model("azure/prod-gpt", {
					payer: "tenant",
					modelsDev: { provider: "azure-openai", modelId: "gpt-4o" },
				}),
			],
			routing: { modelRef: "gateway/team/sonnet" },
		} as never,
		[
			{
				provider: "anthropic",
				modelId: "claude-sonnet-4",
				contextTokens: 200000,
				inputUsdPerMillion: 3,
				outputUsdPerMillion: 15,
			},
			{
				provider: "azure-openai",
				modelId: "gpt-4o",
				contextTokens: 128000,
				inputUsdPerMillion: 2.5,
				outputUsdPerMillion: 10,
			},
		] as never,
	);

	expect(rows).toMatchObject([
		{ contextTokens: 200000, inputUsdPerMillion: 3, outputUsdPerMillion: 15 },
		{ contextTokens: null, inputUsdPerMillion: 0.5, outputUsdPerMillion: 1.5 },
		{ contextTokens: 128000, inputUsdPerMillion: 2.5, outputUsdPerMillion: 10 },
	]);
});

test("the table prints refs, providers and reasons without terminal control characters", () => {
	const table = renderRows([
		{
			ref: "gateway/\u001b[2Jevil",
			label: "evil",
			provider: "gate\u001b[31mway",
			goodFor: "every\u001b[31mday",
			paidBy: "own_ai",
			inputCreditsPerMillion: null,
			outputCreditsPerMillion: null,
			contextTokens: 200000,
			inputUsdPerMillion: null,
			outputUsdPerMillion: null,
			default: false,
			available: false,
			unavailableReason: "over\u001b[2Jlimit",
		},
	]);
	expect(table).not.toContain("\u001b");
	expect(table).toContain("200K");
	expect(table).toContain("gateway/evil");
	expect(table).toContain("no: overlimit");
});

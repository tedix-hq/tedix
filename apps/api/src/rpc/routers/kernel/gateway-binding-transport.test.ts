import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { generateText, NoObjectGeneratedError, Output } from "ai";
import { z } from "zod";
import { planKernelRoute } from "./route-planner";
/**
 * End-to-end proof that kernel AI Gateway traffic rides the Workers AI binding
 * when `AI_GATEWAY_BINDING_PROVIDERS` says the gateway is in-account, and stays
 * on public HTTPS + `CF_AI_GATEWAY_TOKEN` when it does not.
 */
import { describe, expect, it, vi } from "vite-plus/test";

// Billing reservation needs D1 and is proven by its own suite; this one is about
// which wire the request leaves on.
vi.mock("./billing-reservation", async (original) => ({
	...(await original<typeof import("./billing-reservation")>()),
	reserveKernelBilling: async (
		_env: unknown,
		input: {
			context?: import("./gateway-attribution").KernelGatewayContext;
			execution: import("@tedix/api-contract/schemas/provider-execution").ProviderExecutionIdentity;
		},
	) => {
		const executionId = crypto.randomUUID();
		input.context?.executionAttempts?.push({
			identity: input.execution,
			executionId,
			occurredAt: new Date().toISOString(),
		});
		return { ...input.context, executionId };
	},
}));

import { callWorkersAi } from "@tedix/workers-ai/transport";
import type { WorkersAiTransportEnv } from "@tedix/workers-ai/transport-types";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import {
	kernelModel as selectKernelModel,
	kernelGatewayFetch,
	type KernelEnv,
} from "./llm";
import { kernelWorkersAiClient } from "./workers-ai-client";

function chatResponse(text = "ok", headers?: HeadersInit): Response {
	return Response.json(
		{
			choices: [{ message: { content: text } }],
			usage: { prompt_tokens: 3, completion_tokens: 4 },
		},
		{ headers },
	);
}

function bindingEnv(
	extra: Partial<KernelEnv & WorkersAiTransportEnv> = {},
	response = () => chatResponse(),
) {
	const bindingFetch = vi.fn(
		async (_input: RequestInfo | URL, _init?: RequestInit) => response(),
	);
	const env = {
		AI: { fetch: bindingFetch } as unknown as Ai,
		AI_GATEWAY_ACCOUNT_ID: "acct123",
		AI_GATEWAY_LLM_ID: "test-llm-gateway",
		AI_GATEWAY_BINDING_PROVIDERS: "workers-ai,azure-openai",
		...extra,
	} as KernelEnv;
	return { env, bindingFetch };
}

function kernelModel(env: KernelEnv, modelRef: string) {
	const model = selectKernelModel(
		env,
		{ modelRef },
		{ organizationId: "org_1" },
		modelCatalogConfig([modelCatalogEntry(modelRef)]),
	);
	if (!model) throw new Error(`Expected model ${modelRef}`);
	return model;
}

describe("Bedrock BYOK", () => {
	const opus = "anthropic.claude-opus-5-5";
	const haiku = "global.anthropic.claude-haiku-5-5";
	it.each([
		{
			model: opus,
			binding: false,
			path: "bedrock-mantle/us-east-1/anthropic/v1/messages",
			apiKind: "bedrock-messages",
			root: "https://gateway.ai.cloudflare.com/v1/acct123",
			gatewayAuthorization: "Bearer test-gateway-token",
			response: {
				id: "message-1",
				type: "message",
				role: "assistant",
				model: opus,
				content: [{ type: "text", text: "ok" }],
				stop_reason: "end_turn",
				stop_sequence: null,
				usage: { input_tokens: 3, output_tokens: 4 },
			},
		},
		{
			model: haiku,
			binding: true,
			path: `bedrock-runtime/us-east-1/model/${haiku}/converse`,
			apiKind: "bedrock-converse",
			root: "https://workers-binding.ai/ai-gateway/gateways",
			gatewayAuthorization: "Bearer cloudflare-gateway-binding",
			response: {
				output: { message: { role: "assistant", content: [{ text: "ok" }] } },
				stopReason: "end_turn",
				usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
				metrics: { latencyMs: 12 },
			},
		},
	])(
		"sends $apiKind via BYOK after recording execution",
		async ({
			model,
			path,
			apiKind,
			response,
			binding,
			root,
			gatewayAuthorization,
		}) => {
			using https = vi
				.spyOn(globalThis, "fetch")
				.mockImplementation(async () => Response.json(response));
			const { env, bindingFetch } = bindingEnv(
				{
					AI_GATEWAY_BINDING_PROVIDERS: binding ? "aws-bedrock" : "",
					CF_AI_GATEWAY_TOKEN: binding ? undefined : "test-gateway-token",
					AWS_BEDROCK_REGION: "us-east-1",
					AWS_BEDROCK_ACCOUNT_ID: "000000000000",
				},
				() => Response.json(response),
			);
			const selected = kernelModel(env, `aws-bedrock/${model}`);
			const result = await generateText({
				model: selected.model,
				prompt: "hello",
				headers: { Authorization: "Bearer dummy", "x-api-key": "dummy" },
				maxRetries: 0,
			});
			expect(result.text).toBe("ok");
			const sent = binding ? bindingFetch : https;
			expect(binding ? https : bindingFetch).not.toHaveBeenCalled();
			expect(sent).toHaveBeenCalledTimes(1);
			const [url, init] = sent.mock.calls[0]!;
			expect(url).toBe(`${root}/test-llm-gateway/aws-bedrock/${path}`);
			const headers = new Headers(init?.headers);
			expect(headers.get("cf-aig-authorization")).toBe(gatewayAuthorization);
			expect(headers.has("authorization")).toBe(false);
			expect(headers.has("x-api-key")).toBe(false);
			expect(selected.attempts).toEqual([
				expect.objectContaining({
					identity: expect.objectContaining({
						provider: "aws-bedrock",
						requestModel: model,
						apiKind,
					}),
				}),
			]);
			const metadata = JSON.parse(headers.get("cf-aig-metadata")!);
			expect(metadata).toMatchObject({
				orgId: "org_1",
				attribution: expect.any(String),
			});
		},
	);
});

describe("Workers AI over the AI Gateway binding transport", () => {
	const messages = [{ role: "user", content: "hello" }];
	const model = "@cf/openai/gpt-oss-120b";
	const call = (env: WorkersAiTransportEnv) =>
		callWorkersAi(
			kernelWorkersAiClient(env, { organizationId: "org_1" }),
			model,
			{
				messages,
			},
		);

	it("calls the binding fetch on the binding host with the body untouched", async () => {
		const { env, bindingFetch } = bindingEnv();
		await call(env);
		expect(bindingFetch).toHaveBeenCalledTimes(1);
		const [url, init] = bindingFetch.mock.calls[0]!;
		expect(url).toBe(
			"https://workers-binding.ai/ai-gateway/gateways/test-llm-gateway/workers-ai/v1/chat/completions",
		);
		// Provider-native passthrough: the chat body, not a universal-endpoint envelope.
		expect(JSON.parse(init?.body as string)).toEqual({ model, messages });
		const headers = new Headers(init?.headers);
		expect(headers.get("cf-aig-authorization")).toBe(
			"Bearer cloudflare-gateway-binding",
		);
		expect(headers.has("authorization")).toBe(false);
	});

	it("keeps an out-of-account gateway on HTTPS with both tokens", async () => {
		using https = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => chatResponse());
		const { env, bindingFetch } = bindingEnv({
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			CF_AI_GATEWAY_TOKEN: "aig-token",
			CF_WORKERS_AI_TOKEN: "byok-token",
		});
		await call(env);
		expect(bindingFetch).not.toHaveBeenCalled();
		const [url, init] = https.mock.calls[0]!;
		expect(url).toBe(
			"https://gateway.ai.cloudflare.com/v1/acct123/test-llm-gateway/workers-ai/v1/chat/completions",
		);
		const headers = new Headers(init?.headers);
		expect(headers.get("cf-aig-authorization")).toBe("Bearer aig-token");
		expect(headers.get("authorization")).toBe("Bearer byok-token");
	});

	it("falls back to env.AI.run when neither gateway transport is configured", async () => {
		const { env } = bindingEnv({
			AI: {
				run: async () => ({ response: "from-binding-run" }),
			} as unknown as Ai,
			AI_GATEWAY_BINDING_PROVIDERS: "",
		});
		expect((await call(env)).text).toBe("from-binding-run");
	});
});

describe("Azure Responses over the AI Gateway binding transport", () => {
	const AZURE_URL =
		"https://tedix-resource.openai.azure.com/openai/v1/responses";

	it("keeps azure-openai on HTTPS with its token when it is not allowlisted", async () => {
		using https = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({}));
		const { env, bindingFetch } = bindingEnv({
			AI_GATEWAY_BINDING_PROVIDERS: "workers-ai",
			CF_AI_GATEWAY_TOKEN: "aig-token",
		});
		await kernelGatewayFetch(env, { organizationId: "org_1" })!(AZURE_URL, {
			method: "POST",
			body: JSON.stringify({ model: "gpt-6-luna", input: "hi" }),
		});
		expect(bindingFetch).not.toHaveBeenCalled();
		const [url, init] = https.mock.calls[0]!;
		expect(url).toBe(
			"https://gateway.ai.cloudflare.com/v1/acct123/test-llm-gateway/azure-openai/tedix-resource/openai/v1/responses",
		);
		expect(new Headers(init?.headers).get("cf-aig-authorization")).toBe(
			"Bearer aig-token",
		);
	});

	it("reserves the replacement Request body and sends it through the Azure binding", async () => {
		const { env, bindingFetch } = bindingEnv();
		const attempts: KernelExecutionAttempt[] = [];
		const body = JSON.stringify({
			model: "gpt-6-luna",
			input: "hi",
			stream: true,
		});
		const request = new Request(AZURE_URL, {
			method: "POST",
			headers: { "api-key": "sdk-placeholder" },
			body: JSON.stringify({ model: "gpt-5.6-luna", input: "original" }),
		});
		await kernelGatewayFetch(env, {
			organizationId: "org_1",
			executionAttempts: attempts,
		})!(request, { body });
		expect(attempts[0]?.identity.requestModel).toBe("gpt-6-luna");
		expect(bindingFetch).toHaveBeenCalledTimes(1);
		const [sent, init] = bindingFetch.mock.calls[0]!;
		expect(sent).toBeInstanceOf(Request);
		expect((sent as Request).url).toBe(
			"https://workers-binding.ai/ai-gateway/gateways/test-llm-gateway/azure-openai/tedix-resource/openai/v1/responses",
		);
		expect(init?.body).toBe(body);
		const headers = new Headers(init?.headers);
		expect(headers.get("cf-aig-authorization")).toBe(
			"Bearer cloudflare-gateway-binding",
		);
		expect(headers.has("api-key")).toBe(false);
	});

	it("is unavailable when neither the allowlist nor a token is configured", () => {
		const { env } = bindingEnv({ AI_GATEWAY_BINDING_PROVIDERS: "" });
		expect(kernelGatewayFetch(env)).toBeUndefined();
	});
});

describe("operation-scoped attempt observations", () => {
	const outputSpec = Output.object({ schema: z.object({ ok: z.boolean() }) });
	const usage = { inputTokens: 3, outputTokens: 4 };

	it("retains Auto Router provider receipts on the admitted attempt", async () => {
		using https = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
			chatResponse('{"ok":true}', {
				"cf-aig-routed-model": "openai/gpt-5.6-luna",
				"cf-aig-routing-reason": "quality_match",
				"cf-aig-routing-decision-id": "decision-1",
				"cf-aig-request-id": "request-1",
			}),
		);
		const { env } = bindingEnv({ CF_AI_GATEWAY_TOKEN: "aig-token" });
		const operation = kernelModel(env, "cloudflare/auto").forOperation();
		await generateText({
			model: operation.model,
			output: outputSpec,
			prompt: "one",
			maxRetries: 0,
		});
		expect(operation.attempts[0]?.autoRouter).toEqual({
			routedModel: "openai/gpt-5.6-luna",
			routingReason: "quality_match",
			routingDecisionId: "decision-1",
			requestId: "request-1",
		});
	});

	function azureSelection(messages: { text: string; phase?: string }[]) {
		const output = messages.map(({ text, phase }, index) => ({
			type: "message",
			id: `msg_${index}`,
			role: "assistant",
			phase,
			content: [{ type: "output_text", text, annotations: [] }],
		}));
		const { env, bindingFetch } = bindingEnv(
			{
				AZURE_OPENAI_RESOURCE: "resource",
				AZURE_CHAT_DEPLOYMENT: "deployment",
			},
			() =>
				Response.json({
					id: "resp_test",
					object: "response",
					created_at: 1,
					model: "gpt-6-luna",
					status: "completed",
					output,
					usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
				}),
		);
		return {
			model: kernelModel(env, "azure-openai/gpt-5.6-luna"),
			env,
			bindingFetch,
			output,
		};
	}

	it("parses the last Azure final answer without losing earlier messages or usage", async () => {
		const { model, output } = azureSelection([
			{ phase: "commentary", text: '{"draft":"checking the request"}' },
			{ phase: "final_answer", text: '{"ok":false}' },
			{ phase: "final_answer", text: '{"ok":true}' },
		]);
		const operation = model.forOperation();
		const result = await generateText({
			model: operation.model,
			output: outputSpec,
			prompt: "Check the request and give the final result.",
			include: { responseBody: true },
			maxRetries: 0,
		});
		expect(result.output).toEqual({ ok: true });
		expect(result.response.body).toMatchObject({ output });
		expect(result.usage).toMatchObject(usage);
		expect(operation.attempts).toMatchObject([{ usage }]);
	});

	it("isolates sequential and concurrent operations sharing one selection", async () => {
		const { model } = azureSelection([{ text: "ok" }]);
		const call = (operation: typeof model) =>
			generateText({ model: operation.model, prompt: "hi", maxRetries: 0 });
		const first = model.forOperation();
		await call(first);
		const second = model.forOperation();
		const third = model.forOperation();
		await Promise.all([call(second), call(third)]);
		expect(model.attempts).toEqual([]);
		for (const operation of [first, second, third])
			expect(operation.attempts).toMatchObject([{ usage }]);
	});

	it("retains provider usage before a structured response fails parsing", async () => {
		const { model } = azureSelection([{ text: "invalid" }]);
		const operation = model.forOperation();
		await expect(
			generateText({
				model: operation.model,
				output: outputSpec,
				prompt: "one",
				maxRetries: 0,
			}),
		).rejects.toBeInstanceOf(NoObjectGeneratedError);
		expect(operation.attempts).toMatchObject([{ usage }]);
	});

	it("emits all failed output observations even when no route survives", async () => {
		const { model, env, bindingFetch } = azureSelection([{ text: "invalid" }]);
		const onExecutionAttempts =
			vi.fn<(attempts: KernelExecutionAttempt[]) => void>();
		const pending = planKernelRoute({
			content: "hello",
			context: {
				tedis: [],
				apps: [],
				workflows: [],
				workItems: [],
				facts: [],
				rationale: [],
				speaker: null,
				history: [],
			},
			model,
			env,
			organizationId: "org_1",
			onExecutionAttempts,
		});
		await expect(pending).rejects.toThrow();
		expect(onExecutionAttempts).toHaveBeenCalledTimes(1);
		const [observed] = onExecutionAttempts.mock.calls[0]!;
		expect(bindingFetch.mock.calls.length).toBeGreaterThan(1);
		expect(observed).toHaveLength(bindingFetch.mock.calls.length);
		expect(observed[0]?.usage).toMatchObject(usage);
	});
});

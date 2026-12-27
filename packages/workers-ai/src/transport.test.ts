import {
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WorkersAiAuthorize, WorkersAiClient } from "./key-authorization";
import { callWorkersAi } from "./transport";
import type { WorkersAiTransportEnv } from "./transport-types";

const BINDING_GATEWAY_ENV: WorkersAiTransportEnv = {
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "llm-gw",
	AI_GATEWAY_BINDING_PROVIDERS: "workers-ai",
};

it("reports an HTTP 200 HTML response as a Workers AI gateway error", async () => {
	const model = "@cf/openai/gpt-oss-120b";
	await expect(
		callWorkersAi(
			{
				env: {
					...BINDING_GATEWAY_ENV,
					AI: {
						fetch: async () => new Response("<html>", { statusText: "OK" }),
					} as unknown as Ai,
				},
				authorize: async () => ({}),
			},
			model,
			{ messages: [] },
		),
	).rejects.toMatchObject({
		name: "Error",
		message: `workers-ai gateway ${model}: 200 OK — Invalid JSON response`,
		statusCode: 200,
	});
});

describe("authorization", () => {
	it("propagates an authorizer refusal instead of sending the request", async () => {
		const fetchSpy = vi.fn(async () => Response.json({ choices: [] }));
		await expect(
			callWorkersAi(
				{
					env: {
						...BINDING_GATEWAY_ENV,
						AI: { fetch: fetchSpy } as unknown as Ai,
					},
					authorize: async () => {
						throw new Error("inference entitlement exhausted");
					},
				},
				"@cf/openai/gpt-oss-120b",
				{ messages: [] },
			),
		).rejects.toThrow("inference entitlement exhausted");
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

it.each([
	[500, 500],
	[9_000, 4_000],
])("sends at most %i output tokens as admitted", async (limit, sent) => {
	const fetchSpy = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ choices: [{ message: { content: "two" } }] }),
	);
	await callWorkersAi(
		{
			env: {
				...BINDING_GATEWAY_ENV,
				AI: { fetch: fetchSpy } as unknown as Ai,
			},
			authorize: async () => ({ maxOutputTokens: limit }),
		},
		"@cf/openai/gpt-oss-120b",
		{ messages: [], max_tokens: 4_000 },
	);
	expect(JSON.parse(String(fetchSpy.mock.calls[0]![1].body))).toMatchObject({
		max_tokens: sent,
	});
});

describe("own key from Providers", () => {
	// No Tedix `AI` binding, Workers AI gateway or Cloudflare account.
	const NO_TEDIX_ROUTE: WorkersAiTransportEnv = {};
	const MODEL = "@cf/openai/gpt-oss-120b";
	const tenantExecution = workersAiKeyExecutionIdentity({
		account: "tenantaccount1",
		model: MODEL,
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function client(authorize: WorkersAiAuthorize, ownKeyFromProviders = true) {
		const recordOwnKeyUsage = vi.fn<
			NonNullable<WorkersAiClient["recordOwnKeyUsage"]>
		>(async () => {});
		return {
			recordOwnKeyUsage,
			client: {
				env: NO_TEDIX_ROUTE,
				ownKeyFromProviders,
				authorize,
				recordOwnKeyUsage,
			} satisfies WorkersAiClient,
		};
	}

	it("runs on the tenant's account and key and records tenant-paid usage", async () => {
		const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
			Response.json({
				choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 7, completion_tokens: 3 },
			}),
		);
		vi.stubGlobal("fetch", fetchSpy);
		const authorize = vi.fn<WorkersAiAuthorize>(async () => ({
			ownKey: {
				execution: tenantExecution,
				executionId: "execution-1",
				organizationId: "org-1",
				applyCredential: (headers) =>
					headers.set("authorization", "Bearer tenant-token"),
			},
		}));
		const { client: own, recordOwnKeyUsage } = client(authorize);
		const result = await callWorkersAi(own, MODEL, {
			messages: [{ role: "user", content: "hello" }],
		});
		expect(result.text).toBe("hi");
		expect(authorize.mock.calls[0]![0].execution).toMatchObject({
			provider: "workers-ai",
			requestModel: MODEL,
			gatewayAccountId: WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
			transportKind: "workers-ai-binding",
		});
		expect(fetchSpy).toHaveBeenCalledOnce();
		const [url, init] = fetchSpy.mock.calls[0]!;
		expect(url).toBe(
			"https://api.cloudflare.com/client/v4/accounts/tenantaccount1/ai/v1/chat/completions",
		);
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer tenant-token");
		expect(headers.has("cf-aig-authorization")).toBe(false);
		expect(recordOwnKeyUsage).toHaveBeenCalledWith(
			expect.objectContaining({
				organizationId: "org-1",
				executionId: "execution-1",
				usage: { promptTokens: 7, completionTokens: 3 },
			}),
		);
	});

	it("reports truncated JSON as a Workers AI account error", async () => {
		vi.stubGlobal(
			"fetch",
			async () => new Response('{"choices":', { statusText: "OK" }),
		);
		const { client: own, recordOwnKeyUsage } = client(async () => ({
			ownKey: {
				execution: tenantExecution,
				executionId: "execution-1",
				organizationId: "org-1",
				applyCredential: (headers) =>
					headers.set("authorization", "Bearer tenant-token"),
			},
		}));
		await expect(
			callWorkersAi(own, MODEL, { messages: [] }),
		).rejects.toMatchObject({
			name: "Error",
			message: `workers-ai account ${MODEL}: 200 OK — Invalid JSON response`,
			statusCode: 200,
		});
		expect(recordOwnKeyUsage).not.toHaveBeenCalled();
	});

	it("stops unsent when admission keeps the call on Tedix's account", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const { client: tedix, recordOwnKeyUsage } = client(async () => ({}));
		await expect(callWorkersAi(tedix, MODEL, { messages: [] })).rejects.toThrow(
			"only on the organization's own key",
		);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(recordOwnKeyUsage).not.toHaveBeenCalled();
	});

	it("never reaches admission without a Tedix route or an own key", async () => {
		const authorize = vi.fn<WorkersAiAuthorize>(async () => ({}));
		await expect(
			callWorkersAi(client(authorize, false).client, MODEL, { messages: [] }),
		).rejects.toThrow("env.AI binding is missing");
		expect(authorize).not.toHaveBeenCalled();
	});
});

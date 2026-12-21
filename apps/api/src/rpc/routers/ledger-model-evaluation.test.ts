import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	catalog: vi.fn(),
	policy: vi.fn(),
	fetch: vi.fn(),
	reserve: vi.fn(),
	rate: vi.fn(),
}));
vi.mock("./kernel/billing-reservation", () => ({
	reserveKernelBilling: mocks.reserve,
}));
vi.mock("./kernel/billing-execution", () => ({
	kernelRegionalExecution: () => undefined,
	kernelProviderRate: mocks.rate,
	applyKernelProviderCredential: () => false,
}));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: mocks.catalog,
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: mocks.policy,
}));
vi.mock("@tedix/workers-ai/gateway-transport", async (original) => ({
	...(await original<typeof import("@tedix/workers-ai/gateway-transport")>()),
	resolveAiGatewayTransport: () => ({
		kind: "https",
		providerRoot:
			"https://gateway.ai.cloudflare.com/v1/example-account/example-gateway/azure-openai",
		authorization: "fictional-managed-token",
		fetch: mocks.fetch,
	}),
}));
import { workAgentSessionsContractRouter } from "./work-agent-sessions";
const input = {
	surface: "status",
	caseId: "trim-tabs",
	promptVariant: "production",
	modelRef: "azure-openai/gpt-6.1-sol",
	evaluationId: "10000000-0000-4000-8000-000000000001",
} as const;
function client(overrides: Partial<BaseContext> = {}) {
	return createRouterClient(workAgentSessionsContractRouter, {
		context: {
			authType: "user",
			db: {},
			env: {
				AI_GATEWAY_ACCOUNT_ID: "example-account",
				AI_GATEWAY_LLM_ID: "example-gateway",
				AZURE_OPENAI_RESOURCE: "fictional-resource",
			},
			headers: new Headers(),
			organizationId: "org-example",
			user: {
				sub: "admin",
				scope: "platform:admin",
				permissions: ["settings:manage"],
				roles: [],
			},
			...overrides,
		} as BaseContext,
	});
}
beforeEach(() => {
	vi.clearAllMocks();
	mocks.catalog.mockResolvedValue(
		modelCatalogConfig([modelCatalogEntry(input.modelRef)]),
	);
	mocks.policy.mockResolvedValue(null);
	mocks.reserve.mockImplementation(async (_env, admission) => ({
		...admission.context,
		executionId: "execution-example",
	}));
});
describe("managed fixed-corpus ledger qualification", () => {
	it("sends one governed evaluation for the authenticated organization", async () => {
		mocks.rate.mockReturnValue({
			rateVersionId: "rate-sol",
			inputMicrousdPerMillion: 1_750_000,
			outputMicrousdPerMillion: 14_000_000,
			cacheReadMicrousdPerMillion: 175_000,
			cacheWriteMicrousdPerMillion: 1_750_000,
		});
		mocks.fetch.mockResolvedValueOnce(
			Response.json(
				{
					status: "completed",
					output: [
						{
							type: "message",
							content: [{ type: "output_text", text: '{"updates":[]}' }],
						},
					],
					usage: {
						input_tokens_details: { cached_tokens: 12 },
						output_tokens_details: { reasoning_tokens: 2 },
					},
				},
				{ headers: { "x-request-id": "fictional-request" } },
			),
		);
		const result = await client().evaluateLedgerModel(input);
		expect(result).toMatchObject({
			status: "completed",
			output: '{"updates":[]}',
			providerRequestId: "fictional-request",
			systemHash: expect.stringMatching(/^[a-f0-9]{64}$/),
			inputHash: expect.stringMatching(/^[a-f0-9]{64}$/),
			usage: { cachedInputTokens: 12, reasoningTokens: 2 },
		});
		expect(JSON.stringify(result)).not.toContain("fictional-managed-token");
		expect(mocks.reserve).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				source: "evaluation",
				context: expect.objectContaining({ organizationId: "org-example" }),
			}),
		);
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
		const [, request] = mocks.fetch.mock.calls[0]!;
		expect(JSON.parse(request.body)).toMatchObject({ max_output_tokens: 6000 });
		const headers = new Headers(request.headers);
		const metadata = JSON.parse(headers.get("cf-aig-metadata")!);
		expect(metadata).toMatchObject({
			source: "ledger-qualification",
			orgId: "org-example",
		});
		expect(JSON.parse(metadata.attribution)).toMatchObject({
			e: "execution-example",
		});
		expect(JSON.parse(headers.get("cf-aig-custom-cost")!)).toMatchObject({
			per_token_in: 0.00000175,
			per_cache_write_token: 0,
		});
	});

	it.each([
		{ caseId: "missing" },
		{ prompt: "caller-controlled" },
		{ organizationId: "foreign" },
	])("rejects unknown or untrusted inputs: %j", async (patch) => {
		await expect(
			client().evaluateLedgerModel({ ...input, ...patch }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it.each([
		{
			state: "missing",
			entries: [modelCatalogEntry("azure-openai/gpt-6-astra")],
		},
		{
			state: "superseded",
			entries: [modelCatalogEntry(input.modelRef, { lifecycle: "superseded" })],
		},
	])("rejects a $state model before dispatch", async ({ entries }) => {
		mocks.catalog.mockResolvedValue(modelCatalogConfig(entries));
		await expect(client().evaluateLedgerModel(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("enforces the authenticated organization's egress policy before dispatch", async () => {
		mocks.policy.mockResolvedValue({ mode: "eu", revision: 1 });
		await expect(
			client({ organizationId: "org-restricted" }).evaluateLedgerModel(input),
		).rejects.toThrow("requires EU model processing");
		expect(mocks.policy).toHaveBeenCalledWith(
			expect.anything(),
			"org-restricted",
		);
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it.each<{ principal: string; context: Partial<BaseContext> }>([
		{
			principal: "non-admin user",
			context: {
				user: {
					sub: "user",
					scope: "mcp:work.write",
					permissions: [],
					roles: [],
				},
			},
		},
		{
			principal: "admin without an organization",
			context: { organizationId: undefined },
		},
		{
			principal: "API key without platform-admin scope",
			context: {
				authType: "apikey",
				apiKey: { id: "fictional-key", scopes: ["mcp:work.write"] } as never,
			},
		},
	])("denies a $principal before billing or dispatch", async ({ context }) => {
		await expect(
			client(context).evaluateLedgerModel(input),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.reserve).not.toHaveBeenCalled();
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("reports a provider failure without retrying or leaking its response", async () => {
		mocks.fetch.mockResolvedValue(
			new Response("private-provider-failure", { status: 503 }),
		);
		const result = await client().evaluateLedgerModel(input);
		expect(result).toMatchObject({ status: "http_error" });
		expect(JSON.stringify(result)).not.toContain("private-provider-failure");
		expect(mocks.fetch).toHaveBeenCalledTimes(1);
	});

	it("sends nothing when execution admission is denied", async () => {
		mocks.reserve.mockRejectedValue(new Error("fictional billing denial"));
		expect(await client().evaluateLedgerModel(input)).toMatchObject({
			status: "transport_error",
		});
		expect(mocks.fetch).not.toHaveBeenCalled();
	});

	it("honors the provider deadline without retrying or exposing the failure", async () => {
		const signal = AbortSignal.abort(
			new DOMException("private-transport-failure", "TimeoutError"),
		);
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
		try {
			mocks.fetch.mockImplementation(async (_url, request) => {
				request.signal?.throwIfAborted();
				return Response.json({ status: "completed" });
			});
			const result = await client().evaluateLedgerModel(input);
			expect(result).toMatchObject({ status: "transport_error" });
			expect(JSON.stringify(result)).not.toContain("private-transport-failure");
			expect(timeout).toHaveBeenCalledWith(24_000);
			expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
				expect.anything(),
				expect.objectContaining({ signal }),
			);
		} finally {
			timeout.mockRestore();
		}
	});
});

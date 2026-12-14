import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
const policy = vi.hoisted(() => vi.fn());
const reserve = vi.hoisted(() => vi.fn());
const routed = vi.hoisted(() => vi.fn());
const credential = vi.hoisted(() => vi.fn());
const creditsOff = vi.hoisted(() => vi.fn());
const primaryDb = vi.hoisted(() => ({}));
vi.mock("../rpc/routers/kernel/billing-reservation", () => ({
	reserveKernelBilling: reserve,
	kernelRegionalExecution: routed,
	applyKernelProviderCredential: credential,
	kernelProviderRate: () => undefined,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getTedixCreditsOff: creditsOff,
}));
vi.mock("./provider-key-usage", () => ({
	recordProviderKeyUsage: async () => ({ recorded: true }),
}));
vi.mock("@tedix/db/query-client", () => ({
	createDbQueryClient: () => primaryDb,
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: policy,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: async () => ({ organizationId: "org_lark" }),
}));
import {
	organizationModelEnv,
	assertModelEgressAllowed,
	requireUnrestrictedModelEgress,
} from "./unrouted-model-egress";
import { runDistillModel } from "./lesson-distiller";
import { fetchLedgerGatewayCompletion } from "./ledger-gateway-completion";
import { runClef } from "../lib/clef";
import { createVoiceGatewayAi } from "../kernel/voice-gateway-ai";
import { indexContentDocument } from "../integrations/ai-search/content-index";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
beforeEach(() => {
	vi.resetAllMocks();
	vi.unstubAllGlobals();
	policy.mockResolvedValue({ mode: "eu", revision: 1 });
	creditsOff.mockResolvedValue(false);
});
describe("auxiliary model egress under organization residency", () => {
	it("blocks direct learning and judging transports for EU without altering shared env or another organization", async () => {
		const send = vi.fn(async () => ({ response: "fictional response" }));
		const env = { AI: { run: send } };
		const scoped = organizationModelEnv(env, {} as never, "org_lark");
		expect(
			await runDistillModel(scoped as never, "fictional prompt"),
		).toBeNull();
		expect(
			(
				await runClef(scoped as never, {
					modelId: "@cf/cloudflare/clef",
					state: "fictional",
					questions: {},
					surface: "fixture",
				})
			).ok,
		).toBe(false);
		expect(send).not.toHaveBeenCalled();
		expect(scoped).not.toBe(env);
		expect(env.AI.run).toBe(send);
		policy.mockResolvedValue(null);
		const other = organizationModelEnv(env, {} as never, "org_elm");
		await other.AI.run();
		expect(send).toHaveBeenCalledOnce();
		expect(policy.mock.calls.at(-1)?.[1]).toBe("org_elm");
	});
	it("rechecks before a gateway helper or a new request in an existing scoped env", async () => {
		const send = vi.fn();
		const scoped = organizationModelEnv(
			{ AI: { run: send } },
			{} as never,
			"org_lark",
		);
		await expect(assertModelEgressAllowed(scoped)).rejects.toThrow(
			"EU_PROVIDER_ROUTE_REQUIRED",
		);
		expect(send).not.toHaveBeenCalled();
		policy.mockRejectedValue(Error("policy database unavailable"));
		await expect(scoped.AI.run()).rejects.toThrow(
			"RESIDENCY_POLICY_UNAVAILABLE",
		);
		expect(send).not.toHaveBeenCalled();
	});
	it("blocks live voice at the provider run boundary", async () => {
		const send = vi.fn();
		const runner = createVoiceGatewayAi({
			ai: () => ({ run: send }),
			gatewayId: () => "example-gateway",
			channel: "voice-stt",
			attribution: () => ({ organizationId: "org_lark" }),
			beforeRun: (org) =>
				requireUnrestrictedModelEgress({} as never, org, "Live voice"),
		});
		await expect(runner.run("fictional-voice-model", {})).rejects.toThrow(
			"EU_PROVIDER_ROUTE_REQUIRED",
		);
		expect(send).not.toHaveBeenCalled();
	});
	it("blocks image/OCR embeddings before object upload or search-index transmission", async () => {
		const put = vi.fn(),
			get = vi.fn();
		await expect(
			indexContentDocument(
				{} as never,
				{
					CONTENT_CMS_BUCKET: { put } as never,
					CONTENT_AI_SEARCH: { get } as never,
				},
				{
					appId: "example-app",
					appSlug: "guide",
					canonicalUrl: "https://example.test/image.png",
					title: "Fictional image",
					contentType: "docs",
					visibility: "private",
					nativeFile: {
						name: "image.png",
						mediaType: "image/png",
						content: new ArrayBuffer(4),
					},
				},
			),
		).rejects.toThrow("EU_PROVIDER_ROUTE_REQUIRED");
		expect(put).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});
	it("sends reservation and execution receipt only after managed credit admission", async () => {
		const surface = "activity-feed-outcome";
		policy.mockResolvedValue(null);
		const send = vi.fn(
			async (_model: string, _body: unknown, _options: AiOptions) => ({
				response: "summary",
			}),
		);
		const scoped = organizationModelEnv(
			{
				AI: { run: send },
				AI_GATEWAY_ACCOUNT_ID: "example-account",
				AI_GATEWAY_LLM_ID: "example-gateway",
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			},
			{} as never,
			"org_lark",
			{ billWorkersAiSurface: surface },
		);
		const summarize = () =>
			runDistillModel(scoped as never, "fixture", { surface });
		reserve.mockRejectedValueOnce(new Error("billing denied"));
		expect(await summarize()).toBeNull();
		expect(send).not.toHaveBeenCalled();
		reserve.mockResolvedValueOnce({
			organizationId: "org_lark",
			source: surface,
			billingReservationId: "reservation-1",
			executionId: "execution-1",
		});
		expect(await summarize()).toBe("summary");
		const gateway = send.mock.calls[0]?.[2].gateway;
		expect(gateway?.metadata).toMatchObject({
			orgId: "org_lark",
			source: surface,
		});
		expect(
			decodeAiGatewayAttribution(gateway?.metadata?.attribution),
		).toMatchObject({
			billingReservationId: "reservation-1",
			executionId: "execution-1",
		});
	});
});

describe("admitted provider routes for learning and ledger models", () => {
	const admitted = {
		organizationId: "org_lark",
		source: "learning-feed-distill",
		executionId: "execution-1",
	};
	const ownKeyHeader = (headers: Headers) => {
		headers.set("api-key", "fictional-tenant-key");
		headers.set("authorization", "Bearer fictional-tenant-key");
		return true;
	};
	const learningEnv = (send: ReturnType<typeof vi.fn>) =>
		organizationModelEnv(
			{
				AI: { run: send },
				AI_GATEWAY_ACCOUNT_ID: "example-account",
				AI_GATEWAY_LLM_ID: "example-gateway",
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			},
			{} as never,
			"org_lark",
			{ billWorkersAiSurface: ["learning-feed-distill"] },
		);
	beforeEach(() => policy.mockResolvedValue(null));

	it("runs a learning call on the organization's own Workers AI key, not Tedix's binding", async () => {
		const send = vi.fn();
		const wire = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(JSON.stringify({ result: { response: "tenant" } })),
		);
		vi.stubGlobal("fetch", wire);
		// Credits off: the organization's own key still pays.
		creditsOff.mockResolvedValue(true);
		reserve.mockResolvedValue(admitted);
		routed.mockReturnValue({
			provider: "workers-ai",
			transportKind: "direct-https",
			providerResource: "tenant-account",
		});
		credential.mockImplementation((_context, headers: Headers) =>
			ownKeyHeader(headers),
		);
		expect(await runDistillModel(learningEnv(send) as never, "fixture")).toBe(
			"tenant",
		);
		expect(send).not.toHaveBeenCalled();
		const [url, init] = wire.mock.calls[0]!;
		expect(url).toBe(
			"https://api.cloudflare.com/client/v4/accounts/tenant-account/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast",
		);
		expect(new Headers(init.headers).get("authorization")).toBe(
			"Bearer fictional-tenant-key",
		);
		expect(init.redirect).toBe("manual");
	});

	it("keeps a Tedix-paid learning call on the binding and refuses it while credits are off", async () => {
		const send = vi.fn(async () => ({ response: "tedix" }));
		reserve.mockResolvedValue(admitted);
		expect(await runDistillModel(learningEnv(send) as never, "fixture")).toBe(
			"tedix",
		);
		expect(send).toHaveBeenCalledOnce();
		// Admission refuses the Tedix-paid route: nothing is sent, no rule is learned.
		reserve.mockRejectedValueOnce(
			new Error("Inference blocked by billing policy: tedix_credits_off"),
		);
		expect(
			await runDistillModel(learningEnv(send) as never, "fixture"),
		).toBeNull();
		expect(send).toHaveBeenCalledOnce();
	});

	const ledgerEnv = {
		AI_GATEWAY_ACCOUNT_ID: "example-account",
		CF_AI_GATEWAY_TOKEN: "example-gateway-token",
		AI_GATEWAY_LLM_ID: "example-gateway",
		AZURE_OPENAI_RESOURCE: "tedix-platform",
	};
	const ledgerCall = () =>
		fetchLedgerGatewayCompletion(ledgerEnv, {
			organizationId: "org_lark",
			source: "agent-session-request-reflector",
			billingSource: "system",
			model: "example-deployment",
			system: "fixture",
			prompt: "fixture",
		});

	it("sends an Azure ledger call admitted to the organization's key to its resource with its key", async () => {
		const wire = vi.fn(
			async (_url: string, _init: RequestInit) => new Response("{}"),
		);
		vi.stubGlobal("fetch", wire);
		reserve.mockResolvedValue(admitted);
		routed.mockReturnValue({
			provider: "azure-openai",
			providerResource: "tenant-resource",
		});
		credential.mockImplementation((_context, headers: Headers) =>
			ownKeyHeader(headers),
		);
		await ledgerCall();
		const [url, init] = wire.mock.calls[0]!;
		expect(url).toBe(
			"https://gateway.ai.cloudflare.com/v1/example-account/example-gateway/azure-openai/tenant-resource/openai/v1/responses",
		);
		expect(new Headers(init.headers).get("api-key")).toBe(
			"fictional-tenant-key",
		);
		expect(init.redirect).toBe("manual");
	});

	it("keeps a Tedix-paid Azure ledger call on the platform resource and sends nothing when refused", async () => {
		const wire = vi.fn(
			async (_url: string, _init: RequestInit) => new Response("{}"),
		);
		vi.stubGlobal("fetch", wire);
		reserve.mockResolvedValue(admitted);
		credential.mockReturnValue(false);
		await ledgerCall();
		const [url, init] = wire.mock.calls[0]!;
		expect(url).toBe(
			"https://gateway.ai.cloudflare.com/v1/example-account/example-gateway/azure-openai/tedix-platform/openai/v1/responses",
		);
		expect(new Headers(init.headers).get("api-key")).toBeNull();
		// A key admitted without its credential, or for another provider, never sends.
		routed.mockReturnValue({
			provider: "azure-openai",
			providerResource: "tenant-resource",
		});
		await expect(ledgerCall()).rejects.toThrow("without its credential");
		routed.mockReturnValue({
			provider: "workers-ai",
			providerResource: "tenant-account",
		});
		await expect(ledgerCall()).rejects.toThrow("no route for this provider");
		reserve.mockRejectedValueOnce(new Error("billing denied"));
		await expect(ledgerCall()).rejects.toThrow("billing denied");
		expect(wire).toHaveBeenCalledOnce();
	});
});

import { azureDirectExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import "@tedix/db/test/register-mocked-d1-client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
const policy = vi.hoisted(() => vi.fn());
const reserve = vi.hoisted(() => vi.fn());
const routed = vi.hoisted(() => vi.fn());
const credential = vi.hoisted(() => vi.fn());
const creditsOff = vi.hoisted(() => vi.fn());
const recordUsage = vi.hoisted(() => vi.fn());
const clearUsageEstimate = vi.hoisted(() => vi.fn());
const primaryDb = vi.hoisted(() => ({}));
vi.mock("../rpc/routers/kernel/billing-reservation", async (original) => ({
	...(await original<
		typeof import("../rpc/routers/kernel/billing-reservation")
	>()),
	reserveKernelBilling: reserve,
}));
vi.mock("../rpc/routers/kernel/billing-execution", async (original) => ({
	...(await original<
		typeof import("../rpc/routers/kernel/billing-execution")
	>()),
	kernelRegionalExecution: routed,
	applyKernelProviderCredential: credential,
	kernelProviderRate: () => undefined,
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getTedixCreditsOff: creditsOff,
}));
vi.mock("./provider-key-usage", () => ({
	recordProviderKeyUsage: recordUsage,
	clearProviderKeyUsageEstimate: clearUsageEstimate,
}));
vi.mock("@tedix/db/client", () => ({
	createDbClient: () => primaryDb,
}));
vi.mock("@tedix/db/query-client", () => ({
	createDbQueryClient: () => primaryDb,
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: policy,
}));
import {
	organizationModelEnv,
	assertModelEgressAllowed,
	requireUnrestrictedModelEgress,
} from "./unrouted-model-egress";
import { runDistillModel } from "./lesson-distiller";
import {
	LEDGER_SUPPORT_SURFACE,
	verifyLedgerEvidence,
} from "./request-ledger-verifier";
import { fetchLedgerGatewayCompletion } from "./ledger-gateway-completion";
import { createVoiceGatewayAi } from "../kernel/voice-gateway-ai";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
beforeEach(() => {
	vi.resetAllMocks();
	policy.mockResolvedValue({ mode: "eu", revision: 1 });
	creditsOff.mockResolvedValue(false);
	recordUsage.mockResolvedValue({ recorded: true });
});
afterEach(() => vi.unstubAllGlobals());

const gateway = {
	AI_GATEWAY_ACCOUNT_ID: "example-account",
	AI_GATEWAY_LLM_ID: "example-gateway",
};
const managed = {
	...gateway,
	TEDIX_BILLING_SETTLEMENT_MODE: "managed",
};

describe("auxiliary model egress under organization residency", () => {
	it("blocks EU learning without blocking another organization sharing the binding", async () => {
		policy.mockImplementation(async (_db, org: string) =>
			org === "org_elm" ? null : { mode: "eu", revision: 1 },
		);
		const send = vi.fn(async () => ({ response: "fictional response" }));
		const env = { AI: { run: send } };
		const scoped = organizationModelEnv(env, {} as never, "org_lark");
		expect(
			await runDistillModel(scoped as never, "fictional prompt"),
		).toBeNull();
		expect(send).not.toHaveBeenCalled();
		expect(env.AI.run).toBe(send);
		const other = organizationModelEnv(env, {} as never, "org_elm");
		await other.AI.run();
		expect(send).toHaveBeenCalledOnce();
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
		policy.mockRejectedValue(Error("policy database unavailable"));
		await expect(scoped.AI.run()).rejects.toThrow(
			"RESIDENCY_POLICY_UNAVAILABLE",
		);
		expect(send).not.toHaveBeenCalled();
	});
	it("refuses a binding call from an env whose calls take their own hold", async () => {
		policy.mockResolvedValue(null);
		const send = vi.fn();
		const scoped = organizationModelEnv(
			{ AI: { run: send } },
			{} as never,
			"org_lark",
			{ admittedElsewhere: true },
		);
		await expect(scoped.AI.run()).rejects.toThrow("binding call was refused");
		expect(send).not.toHaveBeenCalled();
		await assertModelEgressAllowed(scoped, { admitted: true });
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
	it("sends reservation and execution receipt only after managed credit admission", async () => {
		const surface = "activity-feed-outcome";
		policy.mockResolvedValue(null);
		const send = vi.fn(
			async (_model: string, _body: unknown, _options: AiOptions) => ({
				response: "summary",
			}),
		);
		const scoped = organizationModelEnv(
			{ ...managed, AI: { run: send } },
			{} as never,
			"org_lark",
			{ billWorkersAiSurface: surface },
		);
		const summarize = () =>
			runDistillModel(scoped as never, "fixture", { surface });
		reserve.mockRejectedValueOnce(new Error("tedix_credits_off"));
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
	beforeEach(() => {
		policy.mockResolvedValue(null);
		reserve.mockResolvedValue(admitted);
	});

	it.each([
		{ status: 403, clear: true },
		{ status: 502, clear: false },
		{ status: "connection lost", clear: false },
	])(
		"settles the own-key estimate after $status (clear: $clear)",
		async ({ status, clear }) => {
			const send = vi.fn();
			const wire = vi.fn<typeof fetch>();
			if (typeof status === "number") {
				wire.mockResolvedValue(new Response("provider failure", { status }));
			} else {
				wire.mockRejectedValue(new TypeError(status));
			}
			vi.stubGlobal("fetch", wire);
			creditsOff.mockResolvedValue(true);
			routed.mockReturnValue({
				provider: "workers-ai",
				transportKind: "direct-https",
				providerResource: "tenantaccount",
				providerOrigin: "https://api.cloudflare.com",
			});
			credential.mockImplementation((_context, headers: Headers) => {
				headers.set("authorization", "Bearer fictional-tenant-key");
				return true;
			});
			const scoped = organizationModelEnv(
				{ ...managed, AI: { run: send } },
				{} as never,
				"org_lark",
				{ billWorkersAiSurface: "learning-feed-distill" },
			);

			expect(await runDistillModel(scoped as never, "fixture")).toBeNull();
			expect(wire).toHaveBeenCalledOnce();
			expect(wire.mock.calls[0]?.[1]?.redirect).toBe("manual");
			expect(send).not.toHaveBeenCalled();
			if (clear) {
				expect(clearUsageEstimate).toHaveBeenCalledExactlyOnceWith(primaryDb, {
					organizationId: admitted.organizationId,
					executionId: admitted.executionId,
				});
			} else {
				expect(clearUsageEstimate).not.toHaveBeenCalled();
			}
		},
	);

	it("uses deterministic learning and ledger fallback when the managed gateway is missing", async () => {
		const send = vi.fn();
		const scoped = organizationModelEnv(
			{
				AI: { run: send },
				AI_GATEWAY_ACCOUNT_ID: "example-account",
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			},
			{} as never,
			"org_lark",
			{
				billWorkersAiSurface: ["learning-feed-distill", LEDGER_SUPPORT_SURFACE],
			},
		);
		expect(await runDistillModel(scoped as never, "fixture")).toBeNull();
		expect(
			await verifyLedgerEvidence(
				scoped as never,
				[
					{
						ref: "r1",
						request: "File a report",
						status: "done",
						evidence: "I filed it.",
					},
				],
				"I filed it.",
			),
		).toEqual(new Set());
		expect(reserve).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
	});

	const ledgerEnv = {
		...gateway,
		CF_AI_GATEWAY_TOKEN: "example-gateway-token",
		AZURE_OPENAI_RESOURCE: "tedix-platform",
	};
	const ledgerCall = (
		env: Parameters<typeof fetchLedgerGatewayCompletion>[0] = ledgerEnv,
	) =>
		fetchLedgerGatewayCompletion(env, {
			organizationId: "org_lark",
			source: "agent-session-request-reflector",
			billingSource: "system",
			model: "example-deployment",
			system: "fixture",
			prompt: "fixture",
		});

	it("runs Azure ledger inference on the admitted tenant deployment and meters it without platform wiring", async () => {
		const wire = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({ usage: { input_tokens: 8, output_tokens: 2 } }),
		);
		vi.stubGlobal("fetch", wire);
		routed.mockReturnValue(
			azureDirectExecutionIdentity(
				"example-deployment",
				"azure-responses",
				"tenant-resource",
			),
		);
		credential.mockImplementation((_context, headers: Headers) => {
			headers.set("api-key", "fictional-tenant-key");
			return true;
		});
		const result = await ledgerCall({ DB: {} as D1Database });
		await result?.json();
		const [url, init] = wire.mock.calls[0]!;
		expect(url).toBe(
			"https://tenant-resource.openai.azure.com/openai/v1/responses",
		);
		expect(new Headers(init.headers).get("api-key")).toBe(
			"fictional-tenant-key",
		);
		expect(new Headers(init.headers).has("cf-aig-authorization")).toBe(false);
		expect(init.redirect).toBe("manual");
		expect(recordUsage).toHaveBeenCalledWith(
			expect.objectContaining({
				request: expect.objectContaining({
					executionId: "execution-1",
					inputTokens: 8,
					outputTokens: 2,
				}),
			}),
		);
	});

	it("keeps a Tedix-paid Azure ledger call on the platform resource and sends nothing when refused", async () => {
		const wire = vi.fn(
			async (_url: string, _init: RequestInit) => new Response("{}"),
		);
		vi.stubGlobal("fetch", wire);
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

	it("streams a screen plan without payload logs on either route and ends it with the person's request", async () => {
		const wire = vi.fn(
			async (_url: string, _init: RequestInit) => new Response("{}"),
		);
		vi.stubGlobal("fetch", wire);
		const stop = new AbortController();
		const screenCall = () =>
			fetchLedgerGatewayCompletion(ledgerEnv, {
				organizationId: "org_lark",
				userId: "member-1",
				source: "control-mac",
				billingSource: "kernel",
				screenModel: "gpt-6.1-terra",
				screen: {
					task: "fixture",
					frame: "data:image/jpeg;base64,/9j/AA==",
					history: [],
					width: 200,
					height: 100,
					teach: false,
					steps: true,
				},
				stream: true,
				signal: stop.signal,
			});
		credential.mockReturnValue(false);
		await screenCall();
		routed.mockReturnValue(
			azureDirectExecutionIdentity(
				"gpt-6.1-terra",
				"azure-responses",
				"tenant-resource",
			),
		);
		credential.mockImplementation((_context, headers: Headers) => {
			headers.set("api-key", "fictional-tenant-key");
			return true;
		});
		await screenCall();
		const [[gatewayUrl, gateway], [directUrl, direct]] = wire.mock.calls as [
			[string, RequestInit],
			[string, RequestInit],
		];
		expect(gatewayUrl).toContain("gateway.ai.cloudflare.com");
		const headers = new Headers(gateway.headers);
		expect(headers.get("cf-aig-collect-log-payload")).toBe("false");
		expect(headers.get("cf-aig-skip-cache")).toBe("true");
		// The organization's own resource gets the call directly: no Gateway log.
		expect(directUrl).toBe(
			"https://tenant-resource.openai.azure.com/openai/v1/responses",
		);
		for (const init of [gateway, direct]) {
			const body = JSON.parse(String(init.body));
			expect(body.stream).toBe(true);
			expect(body.store).toBe(false);
			expect(body.text.format.schema.required).toEqual(["step", "then"]);
			expect(init.signal?.aborted).toBe(false);
		}
		expect(reserve).toHaveBeenCalledTimes(2);
		stop.abort();
		expect(gateway.signal?.aborted).toBe(true);
		expect(direct.signal?.aborted).toBe(true);
	});
});

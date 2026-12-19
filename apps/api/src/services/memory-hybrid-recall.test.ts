import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import type { MemoryFact } from "@tedix/db/schema/memory-facts";
const mocks = vi.hoisted(() => ({
	lexical: vi.fn(),
	graph: vi.fn(),
	temporal: vi.fn(),
	hydrate: vi.fn(),
}));
vi.mock("@tedix/db/queries/memory-graph/hybrid-recall", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/memory-graph/hybrid-recall")
	>()),
	graphRecall: mocks.graph,
	temporalRecall: mocks.temporal,
	hydrateRecall: mocks.hydrate,
}));
vi.mock("@tedix/db/queries/memory-graph/lexical-recall", () => ({
	lexicalRecall: mocks.lexical,
}));
vi.mock("./runtime-entitlement-admission", () => ({
	authorizeRuntimeInference: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: vi.fn(async () => []),
}));
import { recallContextMemoryFacts } from "./memory-context-recall";
import { recallMemoryFacts } from "./memory-hybrid-recall";
import { DataResidencyError } from "./data-residency";
import { authorizeRuntimeInference } from "./runtime-entitlement-admission";
const db = {} as DbClient;
const fact = (id: string) =>
	({
		id,
		organizationId: "fictional-a",
		content: `knowledge ${id}`,
		confidence: 0.8,
		replacesFactIds: [],
	}) as unknown as MemoryFact;
const scope = {
	organizationId: "fictional-a",
	tediId: "tedi-a",
	query: "cobalt yesterday",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.lexical.mockResolvedValue([{ factId: "a", score: 3 }]);
	mocks.graph.mockResolvedValue([]);
	mocks.temporal.mockResolvedValue([]);
	mocks.hydrate.mockResolvedValue([fact("a"), fact("b")]);
});
afterEach(() => vi.useRealTimers());
describe("hybrid memory orchestration", () => {
	it("coalesces normalized context searches and rechecks eligibility", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-11-21T12:00:00Z"),
		});
		const params = { ...scope, query: "cached cobalt" };
		const results = await Promise.all([
			recallContextMemoryFacts(db, params),
			recallContextMemoryFacts(db, { ...params, query: "  CACHED   cobalt  " }),
		]);
		expect(results.map((rows) => rows.map((row) => row.factId))).toEqual([
			["a"],
			["a"],
		]);
		expect(mocks.lexical).toHaveBeenCalledTimes(1);
		// A fact restricted or removed since search must not enter the prompt.
		mocks.hydrate.mockResolvedValue([]);
		expect(await recallContextMemoryFacts(db, params)).toEqual([]);
		expect(mocks.lexical).toHaveBeenCalledTimes(1);
	});
	it("isolates context recall by organization, private owner and eligibility filters", async () => {
		const params = { ...scope, query: "isolated cobalt" };
		for (const change of [
			{},
			{ organizationId: "fictional-b" },
			{ tediId: "tedi-b" },
			{ domainIds: ["domain-b"] },
			{ factTypes: ["business"] },
			{ minConfidence: 0.9 },
			{ includeGraphAnchors: true },
		])
			await recallContextMemoryFacts(db, { ...params, ...change });
		expect(mocks.lexical).toHaveBeenCalledTimes(7);
	});
	it("keeps canonical lexical and graph candidates without managed recall", async () => {
		mocks.lexical.mockResolvedValue([{ factId: "a", score: 3 }]);
		mocks.graph.mockResolvedValue([{ factId: "b", score: 0.8 }]);
		mocks.hydrate.mockResolvedValue([fact("a"), fact("b")]);
		const rows = await recallContextMemoryFacts(db, scope);
		expect(rows.map((row) => row.factId)).toEqual(["a", "b"]);
		expect(mocks.lexical).toHaveBeenCalled();
		expect(mocks.graph).toHaveBeenCalled();
	});
});

describe("memory rerank admission", () => {
	const rerankScope = { ...scope, query: "rerank cobalt" };
	const allowed = (extra: Record<string, unknown> = {}) => ({
		allowed: true as const,
		settlementMode: "managed" as const,
		attributionVersion: 3 as const,
		executionId: "5eed0040-0000-4000-8000-0000000000e2",
		sendBefore: new Date(Date.now() + 60_000).toISOString(),
		reservationId: "hold-2",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		estimatedCredits: 1,
		...extra,
	});
	const environment = () => ({
		DB: {} as never,
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		AI_GATEWAY_ACCOUNT_ID: "tedix-account",
		AI: {
			run: vi.fn(async () => ({
				response: [
					{ id: 0, score: 0.1 },
					{ id: 1, score: 0.9 },
				],
			})),
		} as never as Ai,
	});
	beforeEach(() => {
		mocks.lexical.mockResolvedValue([
			{ factId: "a", score: 3 },
			{ factId: "b", score: 2 },
		]);
	});

	it("reranks on Tedix's account for an allowed organization", async () => {
		vi.mocked(authorizeRuntimeInference).mockResolvedValue(allowed());
		const env = environment();
		const rows = await recallMemoryFacts(db, { ...rerankScope, env });
		expect(rows.map((row) => row.factId)).toEqual(["b", "a"]);
		expect(env.AI.run).toHaveBeenCalledOnce();
		expect(
			vi.mocked(authorizeRuntimeInference).mock.calls[0]![0].request,
		).toMatchObject({
			organizationId: "fictional-a",
			metadata: { source: "memory_rerank" },
			execution: {
				provider: "workers-ai",
				requestModel: "@cf/baai/bge-reranker-base",
			},
		});
	});

	it("keeps the fused order and sends nothing for a restricted organization", async () => {
		vi.mocked(authorizeRuntimeInference).mockRejectedValue(
			new DataResidencyError(
				"EU_PROVIDER_ROUTE_REQUIRED",
				"Not verified for EU.",
			),
		);
		const env = environment();
		const rows = await recallMemoryFacts(db, { ...rerankScope, env });
		expect(rows.map((row) => row.factId)).toEqual(["a", "b"]);
		expect(env.AI.run).not.toHaveBeenCalled();
	});

	const allowOwnKeyRerank = () =>
		vi.mocked(authorizeRuntimeInference).mockResolvedValue(
			allowed({
				reservationId: null,
				expiresAt: null,
				estimatedCredits: null,
				tenantPaid: true,
				providerKeyId: "workers-ai-own",
				providerApiKey: "own-cloudflare-token",
				providerExecution: {
					provider: "workers-ai",
					requestModel: "@cf/baai/bge-reranker-base",
					gatewayAccountId: null,
					gatewayId: null,
					transportKind: "direct-https",
					apiKind: "workers-ai-chat",
					providerResource: "fictionalaccount",
					providerOrigin: "https://api.cloudflare.com",
					deployment: null,
				},
			}),
		);

	it("sends the rerank on the organization's own Workers AI key", async () => {
		allowOwnKeyRerank();
		const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({
				result: {
					response: [
						{ id: 0, score: 0.2 },
						{ id: 1, score: 0.7 },
					],
				},
			}),
		);
		try {
			const env = environment();
			const rows = await recallMemoryFacts(db, { ...rerankScope, env });
			expect(rows.map((row) => row.factId)).toEqual(["b", "a"]);
			expect(env.AI.run).not.toHaveBeenCalled();
			const [url, init] = fetch.mock.calls[0]!;
			expect(url).toBe(
				"https://api.cloudflare.com/client/v4/accounts/fictionalaccount/ai/run/@cf/baai/bge-reranker-base",
			);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer own-cloudflare-token",
			);
		} finally {
			fetch.mockRestore();
		}
	});

	it("aborts a stalled own-key rerank and keeps the fused order", async () => {
		allowOwnKeyRerank();
		const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
		const timeout = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => nativeTimeout(1));
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
			async (_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				}),
		);
		try {
			const env = environment();
			const rows = await recallMemoryFacts(db, { ...rerankScope, env });
			expect(rows.map((row) => row.factId)).toEqual(["a", "b"]);
			expect(env.AI.run).not.toHaveBeenCalled();
			expect(timeout).toHaveBeenCalledWith(10_000);
			await expect(fetch.mock.results[0]!.value).rejects.toMatchObject({
				name: "TimeoutError",
			});
		} finally {
			fetch.mockRestore();
			timeout.mockRestore();
		}
	});
});

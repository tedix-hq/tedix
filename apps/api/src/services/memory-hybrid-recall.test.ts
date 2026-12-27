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
	vectors: vi.fn(),
	save: vi.fn(),
	background: [] as Promise<unknown>[],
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
vi.mock("@tedix/db/queries/memory-graph/semantic-recall", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/memory-graph/semantic-recall")
	>()),
	readConfirmedMemoryVectors: mocks.vectors,
	saveMemoryVectors: mocks.save,
}));
vi.mock("@tedix/db/core-store/scope", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/scope")>()),
	coreDb: () => db,
	scopedCoreQueryDb: () => db,
	trackCoreStoreWork: (work: Promise<unknown>) => mocks.background.push(work),
}));
vi.mock("./runtime-entitlement-admission", () => ({
	authorizeRuntimeInference: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-executions", () => ({
	getProviderExecutionsByIds: vi.fn(async () => []),
}));
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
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
	mocks.vectors.mockResolvedValue([]);
	mocks.background.length = 0;
});
afterEach(() => vi.useRealTimers());
describe("hybrid memory orchestration", () => {
	it("shares lexical and graph results across normalized searches and rechecks eligibility", async () => {
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-11-21T12:00:00Z"),
		});
		mocks.graph.mockResolvedValue([{ factId: "b", score: 0.8 }]);
		const params = { ...scope, query: "cached cobalt" };
		const results = await Promise.all([
			recallContextMemoryFacts(db, params),
			recallContextMemoryFacts(db, { ...params, query: "  CACHED   cobalt  " }),
		]);
		expect(results.map((rows) => rows.map((row) => row.factId))).toEqual([
			["a", "b"],
			["a", "b"],
		]);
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
});

describe("memory recall by meaning", () => {
	const question = { ...scope, query: "Wie melden wir Ergebnisse?" };
	const stored = (factId: string, bytes: number[]) => ({
		factId,
		vector: Buffer.from(Int8Array.from(bytes).buffer).toString("base64"),
		text: null,
		contentHash: "hash",
	});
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
			run: vi.fn(async (_model: string, input: { text: string[] }) => ({
				data: input.text.map(() => [1, 0]),
			})),
		} as never as Ai,
	});
	const ids = (rows: { factId: string }[]) => rows.map((row) => row.factId);
	beforeEach(() => {
		mocks.vectors.mockResolvedValue([
			stored("a", [0, 127]),
			stored("b", [127, 10]),
		]);
		vi.mocked(authorizeRuntimeInference).mockResolvedValue(allowed());
	});

	it("finds a memory that shares no word with the question", async () => {
		const env = environment();
		const rows = await recallMemoryFacts(db, { ...question, env });
		expect(ids(rows).sort()).toEqual(["a", "b"]);
		expect(
			rows.find((row) => row.factId === "b")!.provenance.arms,
		).toMatchObject([{ arm: "semantic", rank: 1 }]);
		expect(env.AI.run).toHaveBeenCalledExactlyOnceWith("@cf/baai/bge-m3", {
			text: [question.query],
		});
		expect(
			vi.mocked(authorizeRuntimeInference).mock.calls[0]![0].request,
		).toMatchObject({
			organizationId: "fictional-a",
			metadata: { source: "memory_embedding" },
		});
	});

	it("embeds new memories after the search, without comparing or waiting", async () => {
		mocks.vectors.mockResolvedValue([
			{ factId: "b", vector: null, text: "Post results", contentHash: "new" },
		]);
		const env = environment();
		const rows = await recallMemoryFacts(db, { ...question, env });
		expect(ids(rows)).toEqual(["a"]);
		await Promise.all(mocks.background);
		expect(env.AI.run).toHaveBeenCalledExactlyOnceWith("@cf/baai/bge-m3", {
			text: ["Post results"],
		});
		expect(mocks.save.mock.calls[0]![2]).toMatchObject([
			{ factId: "b", contentHash: "new", vector: [1, 0] },
		]);
	});

	it("keeps the word search and sends nothing for a restricted organization", async () => {
		vi.mocked(authorizeRuntimeInference).mockRejectedValue(
			new DataResidencyError(
				"EU_PROVIDER_ROUTE_REQUIRED",
				"Not verified for EU.",
			),
		);
		const env = environment();
		const rows = await recallMemoryFacts(db, { ...question, env });
		expect(authorizeRuntimeInference).toHaveBeenCalledOnce();
		expect(ids(rows)).toEqual(["a"]);
		expect(env.AI.run).not.toHaveBeenCalled();
	});

	it("keeps the word search when the model is too slow", async () => {
		const env = environment();
		vi.mocked(env.AI.run).mockReturnValue(new Promise(() => {}) as never);
		expect(ids(await recallMemoryFacts(db, { ...question, env }))).toEqual([
			"a",
		]);
	});

	it("uses the answer without waiting for the usage row", async () => {
		vi.mocked(getProviderExecutionsByIds).mockReturnValueOnce(
			new Promise(() => {}),
		);
		const rows = await recallMemoryFacts(db, {
			...question,
			env: environment(),
		});
		expect(getProviderExecutionsByIds).toHaveBeenCalledOnce();
		expect(ids(rows)).toContain("b");
	});

	it("sends the question on the organization's own Workers AI key", async () => {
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
					requestModel: "@cf/baai/bge-m3",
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
		const fetch = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(Response.json({ result: { data: [[1, 0]] } }));
		try {
			// Neither Tedix's Cloudflare account nor its `AI` binding is set.
			const { DB, TEDIX_BILLING_SETTLEMENT_MODE } = environment();
			const rows = await recallMemoryFacts(db, {
				...question,
				env: { DB, TEDIX_BILLING_SETTLEMENT_MODE } as never,
			});
			expect(ids(rows)).toContain("b");
			const [url, init] = fetch.mock.calls[0]!;
			expect(url).toBe(
				"https://api.cloudflare.com/client/v4/accounts/fictionalaccount/ai/run/@cf/baai/bge-m3",
			);
			expect(new Headers(init?.headers).get("authorization")).toBe(
				"Bearer own-cloudflare-token",
			);
		} finally {
			fetch.mockRestore();
		}
	});
});

it("shows rewordings as one result, judged only on what the asker may read", async () => {
	const rule =
		"For a red Ship, inspect the failed step and logs before retrying the deployment";
	const texts: Record<string, string> = {
		hidden: rule,
		first: rule,
		again:
			"Inspect logs and the failed step of a red Ship before any deployment retry",
		other:
			"Operational plans and private runbooks live in the private ops repository",
		report: `${rule}, record 11111111-1111-4111-8111-111111111111`,
		another: `${rule}, record 22222222-2222-4222-8222-222222222222`,
		short: "Deploys need approval",
		negated: "Deploys need review",
	};
	mocks.lexical.mockResolvedValue(
		Object.keys(texts).map((factId, index) => ({ factId, score: 9 - index })),
	);
	// Hydration drops "hidden", another tedi's private copy of the same rule.
	mocks.hydrate.mockResolvedValue(
		Object.entries(texts)
			.filter(([id]) => id !== "hidden")
			.map(([id, content]) => ({ ...fact(id), content })),
	);
	const ids = async (topK: number) =>
		(await recallMemoryFacts(db, { ...scope, topK })).map((row) => row.factId);
	expect(await ids(2)).toEqual(["first", "other"]);
	// Short texts and reports naming different records stay apart.
	mocks.hydrate.mockResolvedValue(
		["report", "another", "short", "negated"].map((id) => ({
			...fact(id),
			content: texts[id]!,
		})),
	);
	expect(await ids(10)).toEqual(["report", "another", "short", "negated"]);
});

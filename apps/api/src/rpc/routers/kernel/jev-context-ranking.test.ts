import type { callJev } from "@tedix/workers-ai/jev";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { resetJevTimeoutCooldowns } from "../../../services/jev-timeout-cooldowns";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import {
	buildJevRankingRequest,
	createJevContextRanker,
	interpretJevRanking,
	rerankContextCandidates,
} from "./jev-context-ranking";

const mocks = vi.hoisted(() => ({
	org: vi.fn(),
	call: vi.fn<typeof callJev>(),
	reserve: vi.fn(),
	rate: vi.fn(),
	price: vi.fn(),
	insert: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: async () => undefined,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.org,
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.insert,
}));
vi.mock("@tedix/workers-ai/jev", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/workers-ai/jev")>()),
	callJev: mocks.call,
}));
vi.mock("./billing-reservation", async (importOriginal) => ({
	...(await importOriginal<typeof import("./billing-reservation")>()),
	reserveKernelBilling: mocks.reserve,
}));
vi.mock("../../../services/provider-model-pricing", () => ({
	resolveProviderModelRate: mocks.rate,
	priceProviderUsage: mocks.price,
}));

const identity = {
	provider: "typesafe",
	requestModel: "typesafe/jev",
	gatewayAccountId: null,
	gatewayId: null,
	providerOrigin: "https://api.typesafe.ai",
	providerResource: null,
	deployment: null,
	transportKind: "direct-https",
	apiKind: "typesafe-systemone",
} as const;
const candidates = [
	{ id: "a", description: "Accounting" },
	{ id: "b", description: "Engineering" },
];
const input = { kind: "workflow" as const, query: "Fix code", candidates };
const answers = {
	which: {
		type: "choice" as const,
		choice: "c1",
		probabilities: { c0: 0.1, c1: 0.9 },
		confidence: 0.2,
	},
	fits0: { type: "noul" as const, noul: 0.8 },
	fits1: { type: "noul" as const, noul: 0.7 },
};
const response = {
	model: "jev-1.13.0",
	usage: { input_tokens: 100, output_tokens: 10 },
	answers,
};

function ranker(
	onAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void,
) {
	return createJevContextRanker(
		{} as never,
		{ DB: {} as never },
		{ organizationId: "org-1" },
		undefined,
		onAttempts,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	resetJevTimeoutCooldowns();
	mocks.org.mockResolvedValue({ metadata: {} });
	mocks.rate.mockResolvedValue({
		status: "resolved",
		rate: {
			id: "rate-1",
			inputMicrousdPerMillion: 42000,
			outputMicrousdPerMillion: 0,
			cacheReadMicrousdPerMillion: 0,
			cacheWriteMicrousdPerMillion: 0,
		},
	});
	mocks.price.mockResolvedValue({
		costUsd: 0.00001,
		rateVersionId: "rate-1",
		reason: null,
	});
	mocks.insert.mockResolvedValue([]);
	mocks.reserve.mockImplementation(async (_env, { context, execution }) => {
		context.executionAttempts.push({
			identity: execution,
			occurredAt: "2026-09-23T00:00:00Z",
			executionId: "exec-1",
		});
		return {
			...context,
			executionId: "exec-1",
			billingReservationId: "reservation-1",
		};
	});
	mocks.call.mockImplementation(async (client) => {
		await client.authorize({ execution: identity, body: "{}" });
		return response;
	});
});

it.each([
	{ problem: "an unknown ID", ids: ["a", "foreign"] },
	{ problem: "a missing ID", ids: ["a"] },
	{ problem: "a repeated ID", ids: ["a", "a"] },
])("retains lexical order for a ranking with $problem", async ({ ids }) => {
	expect(
		await rerankContextCandidates(
			candidates,
			input.query,
			input.kind,
			(c) => c,
			async () => ids,
		),
	).toBe(candidates);
});

it("fails closed before provider dispatch when organization policy is unavailable or denies ranking", async () => {
	mocks.org.mockRejectedValueOnce(new Error("D1 unavailable"));
	expect(await ranker()(input)).toBeNull();
	for (const org of [
		null,
		{ metadata: { jev: { enabled: false } } },
		{ metadata: { jev: { purposes: { contextRanking: { enabled: false } } } } },
		{
			metadata: {
				jev: { purposes: { contextRanking: { minApplicability: 0 } } },
			},
		},
	]) {
		mocks.org.mockResolvedValueOnce(org);
		expect(await ranker()(input)).toBeNull();
	}
	expect(mocks.call).not.toHaveBeenCalled();
});

it("ranks by choice probability among applicable candidates and reuses the default Clef judgment", async () => {
	const rank = ranker();
	expect(await rank(input)).toEqual(["b", "a"]);
	expect(await rank(input)).toEqual(["b", "a"]);
	expect(mocks.call).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			env: expect.objectContaining({ JEV_TRANSPORT: "cloudflare" }),
		}),
		expect.objectContaining({ model: "@cf/cloudflare/clef-flash" }),
	);
});

it("caps the judged candidates without dropping the lexical tail", async () => {
	mocks.org.mockResolvedValueOnce({
		metadata: { jev: { purposes: { contextRanking: { maxCandidates: 2 } } } },
	});
	const shortlist = [...candidates, { id: "tail", description: "Unscored" }];
	expect(await ranker()({ ...input, candidates: shortlist })).toEqual([
		"b",
		"a",
		"tail",
	]);
});

it("uses the configured direct model and records the served model on the admitted receipt", async () => {
	mocks.org.mockResolvedValueOnce({
		metadata: { jev: { transport: "direct" } },
	});
	const body = '{"state":"汉字🧪"}';
	mocks.call.mockImplementationOnce(async (client) => {
		await client.authorize({ execution: identity, body });
		return response;
	});
	expect(await ranker()(input)).toEqual(["b", "a"]);
	expect(mocks.call).toHaveBeenCalledWith(
		expect.objectContaining({
			env: expect.objectContaining({ JEV_TRANSPORT: "direct" }),
		}),
		expect.objectContaining({ model: "typesafe/jev" }),
	);
	expect(mocks.reserve).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			execution: expect.objectContaining({ requestModel: "typesafe/jev" }),
			tokenEstimates: expect.objectContaining({
				input: Buffer.byteLength(body),
			}),
		}),
	);
	expect(mocks.insert).toHaveBeenCalledWith(expect.anything(), [
		expect.objectContaining({
			orgId: "org-1",
			executionId: "exec-1",
			billingReservationId: "reservation-1",
			inputTokens: 100,
			outputTokens: 10,
			model: "jev-1.13.0",
			rateVersionId: "rate-1",
			source: "provider-response:kernel:context-ranking",
		}),
	]);
});

it("keeps the failed attempt without fabricating usage and cools down new ranking requests after timeout", async () => {
	const attempts = vi.fn();
	mocks.call.mockImplementationOnce(async (client) => {
		await client.authorize({ execution: identity, body: "{}" });
		throw new Error("Jev request timed out");
	});
	// A new ranker and query cannot hit the per-ranker cache.
	expect(await ranker(attempts)(input)).toBeNull();
	expect(await ranker()({ ...input, query: "Another task" })).toBeNull();
	expect(mocks.call).toHaveBeenCalledOnce();
	expect(attempts).toHaveBeenCalledExactlyOnceWith([
		expect.objectContaining({ executionId: "exec-1" }),
	]);
	expect(mocks.insert).not.toHaveBeenCalled();
});

it("falls back on receipt exhaustion and keeps paid attempt evidence without replaying inference", async () => {
	mocks.insert.mockRejectedValue(
		new Error("D1 unavailable with sensitive diagnostics"),
	);
	using errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const attempts: KernelExecutionAttempt[] = [];
	const rank = ranker((delta) => attempts.push(...delta));
	expect(
		await rerankContextCandidates(
			candidates,
			input.query,
			input.kind,
			(c) => c,
			rank,
		),
	).toBe(candidates);
	await expect(rank(input)).rejects.toMatchObject({
		name: "JevUsagePersistenceError",
	});
	expect(mocks.call).toHaveBeenCalledOnce();
	expect(attempts).toEqual([
		expect.objectContaining({
			executionId: "exec-1",
			usage: expect.objectContaining({ inputTokens: 100, outputTokens: 10 }),
		}),
	]);
	expect(errors).toHaveBeenCalledWith(
		expect.stringContaining("reconciliation required"),
		expect.objectContaining({
			executionId: "exec-1",
			reservationId: "reservation-1",
		}),
	);
	expect(JSON.stringify(errors.mock.calls)).not.toMatch(
		/Accounting|sensitive diagnostics/,
	);
});

it("filters out the preferred candidate when it is inapplicable", () => {
	const judgments = { ...answers, fits1: { type: "noul" as const, noul: 0.3 } };
	expect(interpretJevRanking(candidates, candidates, judgments, 0.6)).toEqual([
		"a",
		"b",
	]);
});

it("records paid usage but abstains when no candidate meets the configured fit threshold", async () => {
	mocks.org.mockResolvedValueOnce({
		metadata: {
			jev: { purposes: { contextRanking: { minApplicability: 0.9 } } },
		},
	});
	expect(await ranker()(input)).toBeNull();
	expect(mocks.insert).toHaveBeenCalledOnce();
});

it("keeps lexical ties stable and rejects incomplete judgments", () => {
	const which = { ...answers.which, probabilities: { c0: 0.5, c1: 0.5 } };
	expect(
		interpretJevRanking(candidates, candidates, { ...answers, which }, 0.6),
	).toEqual(["a", "b"]);
	expect(
		interpretJevRanking(
			candidates,
			candidates,
			{ which, fits0: answers.fits0 },
			0.6,
		),
	).toBeNull();
});

it("bounds multilingual input and rejects missing descriptions or oversized escaped requests", () => {
	const longDescriptions = (description: string) =>
		Array.from({ length: 40 }, (_, i) => ({ id: String(i), description }));
	const multilingual = buildJevRankingRequest({
		...input,
		query: "🧪".repeat(5000),
		candidates: longDescriptions("🧪".repeat(3000)),
	});
	expect(multilingual?.state.query).toMatch(/^(?:🧪)+$/u);
	expect(Buffer.byteLength(multilingual!.state.query)).toBeLessThanOrEqual(
		2000,
	);
	expect(
		Buffer.byteLength(multilingual!.state.candidates.c0!),
	).toBeLessThanOrEqual(350);
	expect(
		buildJevRankingRequest({
			...input,
			candidates: [candidates[0]!, { id: "b", description: "" }],
		}),
	).toBeNull();
	expect(
		buildJevRankingRequest({
			...input,
			query: "\u0000".repeat(2000),
			candidates: longDescriptions("\u0000".repeat(350)),
		}),
	).toBeNull();
});

it("asks for memory relevance without treating memory as authority", () => {
	const request = buildJevRankingRequest({ ...input, kind: "memory" });
	expect(request?.questions.which?.instructions).toMatch(
		/relevance, not truth, authority/i,
	);
	expect(request?.questions.fits0?.instructions).toMatch(
		/do not assess truth/i,
	);
});

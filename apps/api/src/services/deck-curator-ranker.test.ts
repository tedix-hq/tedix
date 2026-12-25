import "@tedix/db/test/register-mocked-d1-client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { rankCurrentDeck } from "./deck-curator-ranker";

// The ranker, card-copy model and kernel route selection run for real; only
// storage reads and the per-call admission are replaced.
const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	projection: vi.fn(),
	config: vi.fn(),
	history: vi.fn(),
	reserve: vi.fn(),
	policy: vi.fn(),
	admit: vi.fn(),
}));
vi.mock("../rpc/routers/work-items-principal", () => ({
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("./attention-projection", () => ({
	loadDeckProjection: mocks.projection,
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningConfig: mocks.config,
}));
vi.mock("@tedix/db/queries/learning-interactions", () => ({
	listLearningInteractions: mocks.history,
}));
vi.mock("@tedix/db/queries/deck-curator-budget", () => ({
	reserveDeckRankingBudget: mocks.reserve,
}));
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	return {
		getPublishedModelCatalog: async () =>
			modelCatalogConfig([modelCatalogEntry("azure-openai/gpt-6-luna")]),
	};
});
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: async () => mocks.policy()?.providers ?? {},
	getOrganizationRunnerPolicy: async () => mocks.policy(),
}));
vi.mock("../rpc/routers/kernel/billing-reservation", async (original) => ({
	...(await original<object>()),
	reserveKernelBilling: mocks.admit,
}));
vi.mock("../rpc/routers/kernel/billing-execution", async (original) => ({
	...(await original<object>()),
	// Admission resolves the gateway key; this fake stands in for it.
	applyKernelGatewayCredential: (_context: unknown, headers: Headers) => {
		headers.set("authorization", "Bearer own-gateway-key");
		return true;
	},
}));

const MODEL = "gateway/own/own-qwen";
// No Workers AI binding and no platform AI Gateway: only the organization's gateway.
const context = {
	db: {},
	organizationId: "fictional-org",
	env: { DB: {}, SECRETS_MASTER_KEY: "test-placeholder" },
} as unknown as BaseContext;
const input = { limit: 100 };
const card = (id: string, kind = "decision") => ({
	id,
	kind,
	label: `Choose research topic ${id}?`,
	project: "fictional",
	urgency: "later",
	decision: null,
	source: `/work?tab=needs-you&type=decisions#card=${id}`,
	requestedAt: "2026-10-19T10:00:00.000Z",
	dueAt: null,
	score: 0,
});
const ownGatewayPolicy = {
	...platformRunnerPolicy,
	providers: {
		...platformRunnerPolicy.providers,
		"gateway/own": {
			name: "Own gateway",
			kind: "gateway",
			enabled: true,
			billing: "Own gateway",
			gateway: {
				type: "openai-compatible",
				baseUrl: "https://gateway.example.com/v1",
				keySecretRef: "ORG_LLM_KEY",
			},
			models: { "own-qwen": {} },
		},
	},
} satisfies OrganizationRunnerPolicy;
const fetchMock = vi.fn();

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("fetch", fetchMock);
	mocks.actor.mockResolvedValue({ type: "user", id: "recipient" });
	mocks.projection.mockResolvedValue({
		cards: [card("one"), card("two"), card("protected", "approval")],
		config: {},
		complete: true,
		observedAt: "2026-10-19T10:00:00.000Z",
	});
	mocks.config.mockResolvedValue(
		DecisionLearningConfigSchema.parse({
			deckCuratorRanker: {
				enabled: true,
				model: MODEL,
				perRunReservationMicros: 5000,
			},
		}),
	);
	mocks.history.mockResolvedValue(
		Array.from({ length: 8 }, (_, index) => ({
			id: `event-${index}`,
			targetId: `past-${index}`,
			actorType: "user",
			actorId: "recipient",
			occurredAt: "2026-10-18T10:00:00.000Z",
			metadata: {
				decisionChoice: index % 2 ? "useful" : "not_useful",
				cardTitle: `Prior topic ${index}`,
				cardSummary: "The owner chose its usefulness.",
			},
		})),
	);
	mocks.reserve.mockResolvedValue(true);
	mocks.policy.mockReturnValue(ownGatewayPolicy);
	// Admission resolves the gateway key; the fake echoes it as admitted.
	mocks.admit.mockImplementation(async (_env, { context }) => ({
		...context,
		executionId: "execution-1",
	}));
	fetchMock.mockResolvedValue(
		Response.json({
			choices: [
				{
					message: { role: "assistant", content: '{"label":"NOISE"}' },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 40, completion_tokens: 5 },
		}),
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

it("ranks through the organization's own gateway with no platform Workers AI transport", async () => {
	const result = await rankCurrentDeck(context, input);

	expect(result.signals.map((row) => row.reason)).toEqual([
		"ranked_lower",
		"budget_exhausted",
		"critical",
	]);
	expect(result.cards.map((row) => row.id)).toEqual([
		"protected",
		"two",
		"one",
	]);
	expect(result.reservedMicros).toBe(5000);
	expect(mocks.admit).toHaveBeenCalledOnce();
	expect(mocks.admit.mock.calls[0]![1]).toMatchObject({
		context: {
			organizationId: context.organizationId,
			source: "deck_curator_rank",
			providerSource: { id: "gateway/own" },
		},
		execution: {
			provider: "tenant",
			requestModel: MODEL,
			providerOrigin: "https://gateway.example.com",
		},
	});
	expect(fetchMock).toHaveBeenCalledOnce();
	const [url, init] = fetchMock.mock.calls[0]!;
	expect(String(url)).toBe("https://gateway.example.com/v1/chat/completions");
	expect(JSON.parse(init.body).model).toBe("own-qwen");
	expect(new Headers(init.headers).get("authorization")).toBe(
		"Bearer own-gateway-key",
	);
});

it("keeps the unranked deck when admission refuses the own-gateway call", async () => {
	mocks.admit.mockRejectedValue(new Error("Organization spend cap reached"));

	const result = await rankCurrentDeck(context, input);

	expect(result.signals[0]).toMatchObject({ label: null, penalty: 0 });
	expect(result.cards.map((row) => row.id)).toEqual([
		"protected",
		"one",
		"two",
	]);
	expect(fetchMock).not.toHaveBeenCalled();
});

it("reserves no budget when no Providers gateway serves the ranking model", async () => {
	mocks.policy.mockReturnValue(null);

	const result = await rankCurrentDeck(context, input);

	expect(result.signals.map((row) => row.reason)).toEqual([
		"model_failed",
		"model_failed",
		"critical",
	]);
	expect(result.reservedMicros).toBe(0);
	expect(mocks.reserve).not.toHaveBeenCalled();
	expect(fetchMock).not.toHaveBeenCalled();
});

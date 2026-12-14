import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { rankCurrentDeck } from "./deck-curator-ranker";

// The ranker, card-copy model and kernel route selection run for real; only
// storage reads and the per-call admission are replaced.
const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	projection: vi.fn(),
	config: vi.fn(),
	history: vi.fn(),
	reserve: vi.fn(),
	capability: vi.fn(),
	admit: vi.fn(),
}));
vi.mock("../rpc/routers/work-items-principal", () => ({
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("./attention-projection", () => ({
	loadDeckProjection: mocks.projection,
}));
vi.mock("@tedix/db/queries/decision-learning", () => ({
	getDecisionLearningConfig: mocks.config,
}));
vi.mock("@tedix/db/queries/learning-feedback", () => ({
	listLearningInteractions: mocks.history,
}));
vi.mock("@tedix/db/queries/deck-curator-budget", () => ({
	reserveDeckRankingBudget: mocks.reserve,
}));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getPublishedModelCatalog: async () => ({ version: 1, entries: [] }),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: async () => ({}),
	getOrganizationRunnerPolicy: async () => null,
}));
vi.mock("@tedix/db/queries/control-plane/capability", () => ({
	resolveCapability: mocks.capability,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "own-gateway-key",
}));
vi.mock("../rpc/routers/kernel/billing-reservation", async (original) => ({
	...(await original<object>()),
	reserveKernelBilling: mocks.admit,
}));

const MODEL = "@cf/qwen/qwen3.8-27b";
// No Workers AI binding and no platform AI Gateway: only the organization's route.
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
const ownGatewayRoute = {
	capability: "model-route",
	owner: "organization",
	revisionId: "route-rev-1",
	version: 1,
	publishedAt: null,
	definition: {
		modelRoutes: {
			version: 1,
			routes: [
				{
					id: "own-gateway",
					api: "openai-chat",
					baseUrl: "https://gateway.example.com/v1",
					auth: {
						kind: "bearer",
						header: "authorization",
						credentialRef: "ORG_LLM_KEY",
					},
					models: { [MODEL]: "own-qwen" },
				},
			],
			defaultRouteId: "own-gateway",
			backup: [],
			platformFallback: false,
		},
	},
};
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
			deckCuratorRanker: { enabled: true, perRunReservationMicros: 5000 },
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
	mocks.capability.mockResolvedValue(ownGatewayRoute);
	mocks.admit.mockImplementation(async (_env, { context }) => context);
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
			organizationId: "fictional-org",
			source: "deck_curator_rank",
			modelRouteRevisionId: "route-rev-1",
		},
		execution: {
			provider: "tenant",
			requestModel: MODEL,
			providerOrigin: "https://gateway.example.com",
			deployment: "own-qwen",
		},
	});
	const [url, init] = fetchMock.mock.calls[0]!;
	expect(String(url)).toBe("https://gateway.example.com/v1/chat/completions");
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

it("reserves no budget when no configured route serves the ranking model", async () => {
	mocks.capability.mockResolvedValue(null);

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

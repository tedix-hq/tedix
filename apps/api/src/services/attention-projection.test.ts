import { beforeEach, expect, it, vi } from "vite-plus/test";
import { learnDecisions } from "@tedix/api-contract/utils/decision-learning";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { DEFAULT_DECK_ROUTING } from "@tedix/api-contract/schemas/os-decision-deck";
import { CARD_REVIEW_ENTRY } from "@tedix/api-contract/schemas/os-card-review";
import type { BaseContext } from "../rpc/orpc";
import { loadDeckProjection } from "./attention-projection";
const mocks = vi.hoisted(() => ({
	call: vi.fn(),
	graph: vi.fn(),
	states: vi.fn(),
	sourceApps: vi.fn(),
}));
vi.mock("@tedix/db/queries/os-workspaces/work-apps", () => ({
	listCardSourceApps: mocks.sourceApps,
}));
vi.mock("./learning-interaction-recorder", async (original) => ({
	...(await original<Record<string, unknown>>()),
	recordObservedLearningInteraction: vi.fn(),
}));
vi.mock("@orpc/server", async (original) => ({
	...(await original<Record<string, unknown>>()),
	call: mocks.call,
}));
vi.mock("../rpc/routers/os-workspaces", () => ({
	osWorkspacesContractRouter: {
		gadgets: { workApps: "apps" },
		workspaces: { list: "spaces" },
		outputs: { list: "outputs", get: "output" },
		schedules: { list: "schedules", runNow: "runNow" },
	},
}));
vi.mock("../rpc/routers/os-output-sheet-visibility", () => ({
	listVisibleWorkspaceSheets: async (
		_context: unknown,
		workspaces: readonly { id: string }[],
		limit?: number,
	) =>
		new Map(
			await Promise.all(
				workspaces.map(async (workspace) => {
					const result = await mocks.call("outputs", {
						workspaceId: workspace.id,
						limit,
					});
					return [workspace.id, { ...result, revisions: new Map() }] as const;
				}),
			),
		),
}));
vi.mock("../rpc/routers/os-output-access", () => ({
	readVisibleOutputRevision: async () =>
		(await mocks.call("output")).currentRevision,
}));
vi.mock("../rpc/routers/work-interactions", () => ({
	workInteractionsContractRouter: { listInbox: "inbox" },
}));
vi.mock("../rpc/routers/work-approvals", () => ({
	workApprovalsContractRouter: { listInbox: "work" },
}));
vi.mock("../rpc/routers/tedi-approvals", () => ({
	tediApprovalsContractRouter: { list: "runtime" },
}));
vi.mock("../rpc/routers/learning-feedback", () => ({
	learningFeedbackContractRouter: {
		model: "model",
		listInteractions: "history",
	},
}));
vi.mock("../rpc/routers/learning-feedback-scope", () => ({
	resolveLearningActor: () => ({ actorType: "user", actorId: "river" }),
}));
vi.mock("../rpc/routers/user-settings", () => ({
	userSettingsContractRouter: { getPreferences: "preferences" },
}));
vi.mock("./internal-decision-feed", () => ({
	internalDecisionFeed: vi.fn(async () => []),
}));
vi.mock("./deck-pipeline-status", () => ({
	loadDeckPipelineStatus: vi.fn(async () => undefined),
}));
vi.mock("../rpc/routers/work-items", () => ({
	workItemsContractRouter: {
		listActivity: "activity",
		listAttemptProjection: "attempts",
	},
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningConfig: vi.fn(async () =>
		DecisionLearningConfigSchema.parse({}),
	),
	getDecisionLearningAndSweep: vi.fn(async () => ({
		config: DecisionLearningConfigSchema.parse({}),
		sweepReceipt: null,
	})),
}));
vi.mock("@tedix/db/queries/deck-decision-contexts", () => ({
	getDeckDecisionContexts: mocks.graph,
}));
vi.mock("./decision-graph-reads", () => ({
	createDecisionGraphReader: vi.fn(() => null),
	enrichDecisionContexts: vi.fn(async () => undefined),
	fetchDecisionGraphEnrichment: vi.fn(async () => null),
	applyDecisionGraphEnrichment: vi.fn(() => undefined),
}));
vi.mock("@tedix/db/queries/work-items/deck-sweep", () => ({
	listDeckSourceStates: mocks.states,
}));
const workspaceId = "11111111-1111-4111-8111-111111111111";
const outputId = "22222222-2222-4222-8222-222222222222";
const projectId = "33333333-3333-4333-8333-333333333333";
const source = {
	label: "Inbox",
	workspaceId,
	cardSheetPrefix: "Cards",
	maxRuns: 1,
	doIt: "approve",
	columns: {
		type: "Type",
		source: "Source",
		why: "Why",
		useful: "Useful",
		reason: "Reason",
		done: "Done",
		score: "Score",
	},
};
const context = { organizationId: "fictional-orchard" } as BaseContext;
function installReviewSources(sources: unknown[], deckSources: unknown[] = []) {
	const base = mocks.call.getMockImplementation()!;
	mocks.call.mockImplementation(
		async (procedure: string, ...rest: unknown[]) => {
			const result = await base(procedure, ...rest);
			if (procedure === "apps") {
				result.items[0].currentRevision.manifest.config.factorySources =
					deckSources;
				result.items.push({
					gadget: { id: "review" },
					currentRevision: {
						manifest: {
							entry: CARD_REVIEW_ENTRY,
							config: { version: 1, sources },
						},
					},
				});
			}
			return result;
		},
	);
}

it.each([true, false])(
	"respects app workspace visibility without board navigation: %s",
	async (visible) => {
		installReviewSources([]);
		mocks.sourceApps.mockResolvedValue([
			{
				gadget: {
					id: "standalone",
					workspaceId: visible ? workspaceId : projectId,
				},
				revision: {
					manifest: JSON.stringify({
						entry: CARD_REVIEW_ENTRY,
						config: { version: 1, sources: [source] },
					}),
				},
			},
		]);
		const deck = await loadDeckProjection(context, { limit: 100 });
		expect(deck.cards.map((card) => card.id)).toEqual(
			visible ? [`factory:${outputId}:0`] : [],
		);
	},
);

it("loads cards from other apps when a card-source manifest is malformed", async () => {
	installReviewSources([]);
	mocks.sourceApps.mockResolvedValue([
		{
			gadget: { id: "malformed", workspaceId },
			revision: { id: "malformed-revision", manifest: "{" },
		},
		{
			gadget: { id: "valid", workspaceId },
			revision: {
				manifest: JSON.stringify({
					entry: CARD_REVIEW_ENTRY,
					config: { version: 1, sources: [source] },
				}),
			},
		},
	]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const deck = await loadDeckProjection(context, { limit: 100 });
		expect(deck.cards.map((card) => card.id)).toEqual([
			`factory:${outputId}:0`,
		]);
		expect(warn).toHaveBeenCalledWith({
			event: "card_source_manifest_invalid_json",
			gadgetId: "malformed",
			revisionId: "malformed-revision",
			exception: { type: "SyntaxError" },
		});
	} finally {
		warn.mockRestore();
	}
});

it("does not read discovered sources from workspaces hidden from this viewer", async () => {
	installReviewSources([{ ...source, workspaceId: projectId }]);
	const deck = await loadDeckProjection(context, { limit: 100 });
	expect(deck.cards).toEqual([]);
	expect(
		mocks.call.mock.calls.some(([procedure]) => procedure === "outputs"),
	).toBe(false);
});

let model: ReturnType<typeof learnDecisions>;
let routing = DEFAULT_DECK_ROUTING;
beforeEach(() => {
	vi.clearAllMocks();
	mocks.sourceApps.mockResolvedValue([]);
	mocks.graph.mockResolvedValue(new Map());
	mocks.states.mockResolvedValue(new Map());
	routing = DEFAULT_DECK_ROUTING;
	model = learnDecisions({
		organizationId: "fictional-orchard",
		personId: "river",
		events: [],
		config: DecisionLearningConfigSchema.parse({ enabled: true }),
		now: new Date(),
	});
	model.weights.personal.push({
		key: "source:decision_capture",
		value: 2,
		examples: 3,
		evidenceIds: ["choice"],
	});
	mocks.call.mockImplementation(async (procedure: string) => {
		switch (procedure) {
			case "apps":
				return {
					truncated: false,
					items: [
						{
							gadget: { id: "deck" },
							currentRevision: {
								manifest: {
									navigation: { work: "deck" },
									config: { version: 1, factorySources: [source], routing },
								},
							},
						},
						{
							gadget: { id: "feed" },
							currentRevision: {
								manifest: {
									navigation: { work: "feed" },
									config: {
										version: 1,
										scope: "organization",
										projects: [],
										factorySources: [{ projectId, source }],
									},
								},
							},
						},
					],
				};
			case "spaces":
				return { items: [{ id: workspaceId }], truncated: false };
			case "outputs":
				return {
					items: [
						{
							id: outputId,
							title: "Cards today",
							kind: "sheet",
							status: "active",
							createdAt: new Date().toISOString(),
						},
					],
					truncated: false,
				};
			case "output":
				return {
					currentRevision: {
						revision: 1,
						content: {
							kind: "sheet",
							columns: ["Type", "Source", "Why", "Useful", "Reason", "Done"],
							rows: [
								[
									"opportunity",
									"An introduction",
									"Worth a conversation",
									"",
									"",
									"",
								],
								["routine", "Routine filing", "Routine cleanup", "", "", ""],
								["lead", "Finished lead", "Already handled", "yes", "", "yes"],
							],
						},
					},
				};
			case "preferences":
				return { preferences: { timezone: "UTC" } };
			case "model":
				return model;
			case "inbox":
			case "work":
				return { data: [], nextCursor: null, hasMore: false };
			case "runtime":
				return { data: [], pagination: { hasMore: false } };
			case "history":
				return { events: [] };
			case "activity":
				return { events: [], truncated: false };
			case "attempts":
				return { data: [], hasMore: false };
			default:
				throw new Error(`Unexpected ${procedure}`);
		}
	});
});

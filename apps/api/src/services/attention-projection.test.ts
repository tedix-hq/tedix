import { beforeEach, expect, it, vi } from "vite-plus/test";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { CARD_REVIEW_ENTRY } from "@tedix/api-contract/schemas/os-card-review";
import type { BaseContext } from "../rpc/orpc";
import { loadDeckProjection } from "./attention-projection";

const mocks = vi.hoisted(() => ({
	call: vi.fn(),
	workApps: vi.fn(),
	sourceApps: vi.fn(),
	visibleSheets: vi.fn(),
}));
vi.mock("@orpc/server", async (original) => ({
	...(await original<Record<string, unknown>>()),
	call: mocks.call,
}));
vi.mock("@tedix/db/queries/os-workspaces/work-apps", () => ({
	listCardSourceApps: mocks.sourceApps,
}));
vi.mock("../rpc/routers/os-workspaces", () => ({
	osWorkspacesContractRouter: {
		gadgets: { workApps: "apps" },
		workspaces: { list: "spaces" },
	},
}));
vi.mock("../rpc/routers/os-output-sheet-visibility", () => ({
	listVisibleWorkspaceSheets: mocks.visibleSheets,
}));
vi.mock("../rpc/routers/os-output-access", () => ({
	readVisibleOutputRevision: async () => ({
		revision: 1,
		content: {
			kind: "sheet",
			columns: ["Type", "Source", "Why", "Useful", "Reason", "Done", "Score"],
			rows: [
				["opportunity", "Introduction", "Follow up", "", "", "", "0.2"],
				["opportunity", "Referral", "Reply today", "", "", "", "0.9"],
				["lead", "Finished lead", "Already handled", "yes", "", "yes", "1"],
			],
		},
	}),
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
	learningFeedbackContractRouter: { model: "model" },
}));
vi.mock("../rpc/routers/learning-feedback-scope", () => ({
	resolveLearningActor: () => ({ actorType: "user", actorId: "river" }),
}));
vi.mock("../rpc/routers/user-settings", () => ({
	userSettingsContractRouter: { getPreferences: "preferences" },
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningAndSweep: async () => ({
		config: DecisionLearningConfigSchema.parse({
			deckPipeline: { qualification: { enabled: false } },
		}),
		sweepReceipt: null,
	}),
}));

const workspaceId = "11111111-1111-4111-8111-111111111111";
const outputId = "22222222-2222-4222-8222-222222222222";
const hiddenWorkspaceId = "33333333-3333-4333-8333-333333333333";
const context = { organizationId: "fictional-orchard" } as BaseContext;
const source = {
	label: "Inbox",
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
const reviewManifest = (sourceWorkspaceId: string) => ({
	entry: CARD_REVIEW_ENTRY,
	config: {
		version: 1,
		sources: [{ ...source, workspaceId: sourceWorkspaceId }],
	},
});
const deckApp = {
	gadget: { id: "deck" },
	currentRevision: {
		manifest: { navigation: { work: "deck" }, config: { version: 1 } },
	},
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.workApps.mockResolvedValue({ items: [deckApp], truncated: false });
	mocks.visibleSheets.mockResolvedValue(
		new Map([
			[
				workspaceId,
				{
					items: [
						{
							id: outputId,
							title: "Cards today",
							kind: "sheet",
							status: "active",
							createdAt: "2026-01-01T12:00:00Z",
						},
					],
					truncated: false,
				},
			],
		]),
	);
	mocks.call.mockImplementation(async (procedure: string) => {
		switch (procedure) {
			case "apps":
				return mocks.workApps();
			case "spaces":
				return { items: [{ id: workspaceId }], truncated: false };
			case "preferences":
				return { preferences: { timezone: "UTC" } };
			case "model":
				return undefined;
			case "inbox":
			case "work":
				return { data: [], nextCursor: null, hasMore: false };
			case "runtime":
				return { data: [], pagination: { hasMore: false } };
			default:
				throw new Error(`Unexpected ${procedure}`);
		}
	});
});

it("ranks open cards from a standalone app even when another manifest is malformed", async () => {
	mocks.sourceApps.mockResolvedValue([
		{ gadget: { id: "malformed", workspaceId }, revision: { manifest: "{" } },
		{
			gadget: { id: "standalone", workspaceId },
			revision: { manifest: JSON.stringify(reviewManifest(workspaceId)) },
		},
	]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const deck = await loadDeckProjection(context, { limit: 100 });
		expect(deck.cards.map((card) => card.id)).toEqual([
			`factory:${outputId}:1`,
			`factory:${outputId}:0`,
		]);
	} finally {
		warn.mockRestore();
	}
});

it("ignores hidden apps and does not read sheets from hidden source workspaces", async () => {
	mocks.sourceApps.mockResolvedValue([
		{
			gadget: { id: "hidden-app", workspaceId: hiddenWorkspaceId },
			revision: { manifest: JSON.stringify(reviewManifest(workspaceId)) },
		},
	]);
	mocks.workApps.mockResolvedValue({
		items: [
			deckApp,
			{
				gadget: { id: "visible-review" },
				currentRevision: { manifest: reviewManifest(hiddenWorkspaceId) },
			},
		],
		truncated: false,
	});
	const deck = await loadDeckProjection(context, { limit: 100 });
	expect(deck.cards).toEqual([]);
	expect(
		mocks.visibleSheets.mock.calls.flatMap(([, workspaces]) => workspaces),
	).toEqual([]);
	expect(mocks.sourceApps).toHaveBeenCalledWith(
		context.db,
		expect.objectContaining({ organizationId: context.organizationId }),
	);
});

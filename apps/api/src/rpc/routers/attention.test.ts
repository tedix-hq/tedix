import { createRouterClient } from "@orpc/server";
import {
	type DecisionEnvelope,
	DecisionEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { attentionContractRouter } from "./attention";
import { osWorkspacesContractRouter } from "./os-workspaces";
import { workInteractionsContractRouter } from "./work-interactions";
const mocks = vi.hoisted(() => ({
	loadDeckProjection: vi.fn(),
	loadForYouProjection: vi.fn(),
	prepareFaces: vi.fn(),
	explainAbsence: vi.fn(),
	call: vi.fn(),
	record: vi.fn(),
	getInteraction: vi.fn(),
	retireReviews: vi.fn(),
	actor: vi.fn(),
	organization: vi.fn(),
	domain: vi.fn(),
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationProfile: mocks.organization,
}));
vi.mock("@tedix/db/queries/organization-domains", () => ({
	getOrganizationDomain: mocks.domain,
}));
vi.mock("@tedix/db/queries/work-items/interaction-reads", () => ({
	getWorkInteraction: mocks.getInteraction,
}));
vi.mock("@tedix/db/queries/work-items/decision-review-retirement", () => ({
	retireDecisionReviews: mocks.retireReviews,
}));
vi.mock("./work-items-principal", () => ({
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("../../services/attention-projection", () => ({
	loadDeckProjection: mocks.loadDeckProjection,
}));
vi.mock("../../services/attention-for-you", () => ({
	loadForYouProjection: mocks.loadForYouProjection,
}));
vi.mock("../../services/deck-card-absence", () => ({
	explainDeckCardAbsence: mocks.explainAbsence,
}));
vi.mock("../../services/deck-card-face-batch", () => ({
	prepareDeckCardFaces: mocks.prepareFaces,
}));
vi.mock("@orpc/server", async (original) => ({
	...(await original<Record<string, unknown>>()),
	call: mocks.call,
}));
vi.mock("../../services/learning-interaction-recorder", async (original) => ({
	...(await original<Record<string, unknown>>()),
	recordObservedLearningInteraction: mocks.record,
}));
const requestId = "11111111-1111-4111-8111-111111111111";
const cardSource = `/work?tab=needs-you&type=decisions#card=${requestId}`;
const observedAt = "2026-10-19T12:00:00.000Z";
const orgId = "fictional-orchard";
function boundedCard(
	metadata: Record<string, unknown> = {},
	overrides: Record<string, unknown> = {},
) {
	return {
		id: requestId,
		kind: "question",
		label: "Which topic should we choose?",
		source: cardSource,
		interaction: {
			request: {
				id: requestId,
				version: 7,
				kind: "question",
				subject: "Which topic should we choose?",
				prompt: "Choose the next topic.",
				metadata: {
					decisionClass: "customer.preference",
					riskLevel: "medium",
					...metadata,
				},
				...overrides,
			},
		},
	};
}
function response(metadata: Record<string, unknown> = {}) {
	return {
		kind: "interaction" as const,
		decision: {
			requestId,
			expectedRequestVersion: 7,
			responseKind: "answer" as const,
			body: "Use the proposed topic",
			resolvesRequest: true,
			metadata,
		},
	};
}
const envelope = {
	version: 1,
	kind: "decision",
	classId: "customer.preference",
	proposal: "Choose the next topic",
	whyNow: "Review ready",
	recommendation: "Use the proposed topic",
	reversibility: "two_way",
	protectedEffects: [],
	blastRadius: "Stored preference only",
	confidence: 0.9,
	costOfWaiting: "Can wait",
	reasoning: "Matches context",
	lessons: [],
	options: [
		{
			id: "approve",
			label: "Use topic",
			intent: "approve",
			consequence: "Preference recorded",
			cost: "One note",
		},
		{
			id: "later",
			label: "Later",
			intent: "later",
			consequence: "No change",
			cost: "Wait",
		},
	],
};
function client({
	scopes = ["mcp:messaging.read", "mcp:messaging.write"],
	user = false,
	waitUntil,
	organizationId = orgId,
}: {
	scopes?: string[];
	user?: boolean;
	waitUntil?: BaseContext["waitUntil"];
	organizationId?: string;
} = {}) {
	return createRouterClient(attentionContractRouter, {
		context: {
			authType: user ? "user" : "apikey",
			user: user ? { sub: "fictional-owner" } : undefined,
			apiKey: { id: "key", scopes },
			organizationId,
			headers: new Headers(),
			env: { ENVIRONMENT: "test", OS_URL: "https://os.example.test" },
			db: {},
			waitUntil,
			url: new URL("https://api.tedix.test/rpc/attention"),
		} as BaseContext,
	});
}
function projectCards<Card extends { id: string }>(
	cards: Card[] = [],
	complete = true,
) {
	mocks.loadDeckProjection.mockResolvedValue({
		cards,
		count: cards.length,
		complete,
		observedAt,
		phases: {
			inventoryMs: 0,
			readsMs: 0,
			projectMs: 0,
			qualificationMs: 0,
			rankMs: 0,
		},
	});
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.organization.mockResolvedValue({ id: orgId, slug: "orchard" });
	mocks.domain.mockResolvedValue(null);
	mocks.prepareFaces.mockImplementation(async (_context, cards) => cards);
	projectCards();
});
it.each(["listDeckCards", "showDeck", "showFeed"] as const)(
	"refuses %s without messaging read scope before querying",
	async (procedure) => {
		await expect(client({ scopes: [] })[procedure]({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.loadDeckProjection).not.toHaveBeenCalled();
		expect(mocks.loadForYouProjection).not.toHaveBeenCalled();
	},
);
it("lists cards while face preparation is still waiting, retaining it as background work", async () => {
	const card = {
		id: requestId,
		kind: "question",
		label: "Choose the next topic",
		project: "Planning",
		urgency: "normal",
		decision: null,
		source: cardSource,
		requestedAt: observedAt,
		dueAt: null,
		score: 1,
	};
	projectCards([card, { ...card, id: "second-card" }]);
	const faces = Promise.withResolvers<unknown[]>();
	mocks.prepareFaces.mockReturnValue(faces.promise);
	const jobs: Promise<unknown>[] = [];
	try {
		expect(
			await client({ waitUntil: (job) => jobs.push(job) }).listDeckCards({
				limit: 1,
			}),
		).toMatchObject({ cards: [{ id: requestId }], count: 2, complete: true });
		expect(jobs).toHaveLength(1);
	} finally {
		faces.resolve([]);
		await Promise.all(jobs);
	}
	expect(mocks.prepareFaces).toHaveBeenCalled();
});
it.each([
	["lookup", () => client().getDeckCard({ cardId: requestId })],
	["decision", () => client().decideDeckCard({ decision: response() })],
] as const)(
	"distinguishes incomplete inventory from absence on %s",
	async (_name, run) => {
		projectCards([], false);
		await expect(run()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.explainAbsence).not.toHaveBeenCalled();

		projectCards();
		const message = "It routes to your Feed, not your Deck (routine)";
		mocks.explainAbsence.mockResolvedValue(message);
		await expect(run()).rejects.toMatchObject({ code: "NOT_FOUND", message });
		expect(mocks.call).not.toHaveBeenCalled();
	},
);

it("forwards reversible feedback and its expected version to the interaction owner", async () => {
	projectCards([
		boundedCard({ decisionDeck: DecisionEnvelopeSchema.parse(envelope) }),
	]);
	await expect(
		client().decideDeckCard({ decision: response() }),
	).resolves.toEqual({
		saved: true,
		cardId: requestId,
	});
	expect(mocks.call).toHaveBeenCalledTimes(1);
	expect(mocks.call).toHaveBeenCalledWith(
		workInteractionsContractRouter.respond,
		expect.objectContaining({ requestId, expectedRequestVersion: 7 }),
		expect.anything(),
	);
});

function withEnvelope(overrides: Partial<DecisionEnvelope> = {}) {
	return {
		decisionDeck: DecisionEnvelopeSchema.parse({ ...envelope, ...overrides }),
	};
}

it.each<[string, Record<string, unknown>, Record<string, unknown>?]>([
	[
		"executable option",
		withEnvelope({
			options: [
				{
					...envelope.options[0]!,
					intent: "approve",
					effect: {
						kind: "publish_docs",
						siteId: requestId,
						buildId: requestId,
					},
				},
				{ ...envelope.options[1]!, intent: "later" },
			],
		}),
	],
	["protected message", withEnvelope({ protectedEffects: ["message"] })],
	["unknown reversibility", withEnvelope({ reversibility: "unknown" })],
	["unknown risk", { riskLevel: "unknown" }],
	["consent import", { ...withEnvelope(), localImport: {} }],
	[
		"critical proposal",
		withEnvelope({ proposal: "Send this message to the customer" }),
	],
	["unknown effect", { cardPresentation: { effectStatus: "unknown" } }],
	["governed operation", { approvalOperation: "approve_work" }],
	["malformed envelope", { decisionDeck: { version: 1 } }],
	[
		"critical question labeled low risk",
		{ riskLevel: "low" },
		{ subject: "Grant these permissions?" },
	],
	["handoff labeled low risk", { riskLevel: "low" }, { kind: "handoff" }],
])(
	"refuses %s before any response or effect",
	async (_label, metadata, overrides) => {
		projectCards([boundedCard(metadata, overrides)]);
		await expect(
			client().decideDeckCard({ decision: response() }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.call).not.toHaveBeenCalled();
	},
);
it.each([
	[
		`approval:${requestId}`,
		{
			kind: "runtime_approval",
			decision: { id: requestId, status: "approved" },
		},
	],
	[
		`work-approval:${requestId}`,
		{
			kind: "work_approval",
			decision: {
				proposalId: requestId,
				expectedProposalVersion: 2,
				decision: "approved",
				rationale: "Within budget",
			},
		},
	],
] as const)(
	"refuses direct approval of %s before dispatch",
	async (id, decision) => {
		projectCards([{ id, source: cardSource }]);
		await expect(client().decideDeckCard({ decision })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.call).not.toHaveBeenCalled();
	},
);
it("detects changed interaction versions before writing", async () => {
	projectCards([boundedCard({}, { version: 8 })]);
	await expect(
		client().decideDeckCard({ decision: response() }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(mocks.call).not.toHaveBeenCalled();
});
it("records factory usefulness without executing its proposed action", async () => {
	const source = {
		label: "Inbox",
		columns: {
			source: "Source",
			why: "Why",
			draft: "Draft",
			useful: "Useful",
			reason: "Reason",
			done: "Done",
		},
	};
	mocks.loadDeckProjection.mockResolvedValue({
		cards: [
			{
				id: "factory:row",
				label: "Review this lead?",
				factory: { outputId: requestId, sourceIndex: 0, rowIndex: 0 },
			},
		],
		complete: true,
		config: { factorySources: [source] },
	});
	mocks.call
		.mockResolvedValueOnce({
			output: { title: "Cards", createdAt: observedAt },
			currentRevision: {
				revision: 3,
				content: {
					kind: "sheet",
					columns: ["Source", "Why", "Draft", "Useful", "Reason", "Done"],
					rows: [["A lead", "Relevant", "Send this message", "", "", ""]],
				},
			},
		})
		.mockResolvedValueOnce({ revision: { id: "revision4" } });
	await expect(
		client().decideDeckCard({
			decision: {
				kind: "factory",
				cardId: "factory:row",
				expectedRevision: 3,
				verdict: "useful",
				reason: "Relevant opportunity",
			},
		}),
	).resolves.toEqual({ saved: true, cardId: "factory:row" });
	expect(mocks.call).toHaveBeenCalledTimes(2);
	expect(mocks.call).toHaveBeenNthCalledWith(
		2,
		osWorkspacesContractRouter.outputs.setSheetRange,
		expect.objectContaining({ outputId: requestId, expectedRevision: 3 }),
		expect.anything(),
	);
	expect(mocks.record).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			eventKind: "accepted",
			metadata: expect.objectContaining({ decisionChoice: "useful" }),
		}),
	);
});

const sheetOutput = "22222222-2222-4222-8222-222222222222";
function prepareRowReview(revision = 3) {
	projectCards([
		boundedCard({
			schema: "tedix.row-review.v1",
			rowReview: {
				sheet: { outputId: sheetOutput, title: "Vouchers", revision: 3 },
				columns: { status: "Status", correction: "Note" },
				rows: [
					{ row: 0, label: "Rewe", proposal: "Food" },
					{ row: 2, label: "Vapiano", proposal: "One diner" },
				],
			},
		}),
	]);
	mocks.call.mockResolvedValueOnce({
		output: { title: "Vouchers" },
		currentRevision: {
			revision,
			content: {
				kind: "sheet",
				columns: ["Vendor", "Status", "Category", "Note"],
				rows: [
					["Rewe", "", "", ""],
					["Baker", "", "Food", ""],
					["Vapiano", "", "", ""],
				],
			},
		},
	});
	return {
		kind: "row_review",
		requestId,
		expectedRequestVersion: 7,
		verdicts: [
			{ row: 0, verdict: "confirmed" },
			{ row: 2, verdict: "corrected", correction: "Two diners" },
		],
	} as const satisfies Parameters<
		ReturnType<typeof client>["decideDeckCard"]
	>[0]["decision"];
}

it("writes row-review verdicts back to the sheet and resolves the ask", async () => {
	const decision = prepareRowReview();
	mocks.call
		.mockResolvedValueOnce({})
		.mockResolvedValueOnce({ revision: { id: "rev4", revision: 4 } });
	await client().decideDeckCard({ decision });
	expect(mocks.call).toHaveBeenNthCalledWith(
		3,
		osWorkspacesContractRouter.outputs.setSheetRange,
		expect.objectContaining({
			outputId: sheetOutput,
			startRow: 0,
			startColumn: 1,
			cells: [
				["confirmed", "", ""],
				["", "Food", ""],
				["corrected", "", "Two diners"],
			],
			expectedRevision: 3,
		}),
		expect.anything(),
	);
	expect(mocks.call).toHaveBeenNthCalledWith(
		4,
		workInteractionsContractRouter.respond,
		expect.objectContaining({
			requestId,
			expectedRequestVersion: 8,
			resolvesRequest: true,
			metadata: expect.objectContaining({
				sheet: expect.objectContaining({ outputId: sheetOutput, revision: 4 }),
			}),
		}),
		expect.anything(),
	);
});
it("refuses a row-review answer when the sheet moved", async () => {
	const decision = prepareRowReview(4);
	await expect(client().decideDeckCard({ decision })).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(mocks.call).toHaveBeenCalledTimes(1);
});
it("keeps a claimed row-review ask open when the sheet write fails", async () => {
	const decision = prepareRowReview();
	mocks.call
		.mockResolvedValueOnce({})
		.mockRejectedValueOnce(new Error("sheet write failed"));
	await expect(client().decideDeckCard({ decision })).rejects.toThrow(
		"sheet write failed",
	);
	const responses = mocks.call.mock.calls
		.filter(
			([procedure]) => procedure === workInteractionsContractRouter.respond,
		)
		.map(([, input]) => input);
	expect(responses).toEqual([
		expect.objectContaining({ requestId, resolvesRequest: false }),
	]);
});
it("directs even an owner to the card in OS for a critical decision", async () => {
	projectCards([boundedCard({ riskLevel: "critical" })]);
	await expect(
		client({ user: true }).decideDeckCard({ decision: response() }),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
		message: expect.stringContaining(`https://os.example.test${cardSource}`),
	});
	expect(mocks.call).not.toHaveBeenCalled();
});

it("routes change requests on protected cards without deciding or executing them", async () => {
	projectCards([boundedCard({}, { kind: "approval" })]);
	await expect(
		client().decideDeckCard({
			decision: {
				kind: "request_changes",
				cardId: requestId,
				expectedRequestVersion: 1,
				instruction: "Shorten the draft introduction.",
			},
		}),
	).resolves.toEqual({ saved: true, cardId: requestId });
	expect(mocks.call).toHaveBeenCalledTimes(1);
	expect(mocks.call).toHaveBeenCalledWith(
		workInteractionsContractRouter.requestCardChanges,
		expect.objectContaining({ requestId, expectedRequestVersion: 1 }),
		expect.anything(),
	);
});

it("refuses secret-like change instructions before loading or writing a Deck", async () => {
	await expect(
		client().decideDeckCard({
			decision: {
				kind: "request_changes",
				cardId: requestId,
				expectedRequestVersion: 1,
				instruction: "fc-" + "fictional".repeat(5),
			},
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.call).not.toHaveBeenCalled();
	expect(mocks.loadDeckProjection).not.toHaveBeenCalled();
});

it("reports incomplete inventory in the Deck's text fallback", async () => {
	projectCards([], false);
	const view = await client().showDeck({});
	expect(view).toMatchObject({
		complete: false,
		markdown: expect.stringContaining("inventory is incomplete"),
	});
});

function factsReview(
	protectedEffects: DecisionEnvelope["protectedEffects"] = [],
) {
	return boundedCard(
		{
			replacesDecisionId: "earlier",
			...withEnvelope({
				kind: "question",
				classId: "decision-facts-changed",
				proposal: "Review changed facts: Delete the database?",
				protectedEffects,
				options: [
					{ ...envelope.options[0]!, id: "dismiss", intent: "reject" },
					{ ...envelope.options[1]!, intent: "later" },
				],
			}),
		},
		{ creatorType: "system", creatorId: "tedix" },
	);
}

it("lets an agent dismiss a facts review only in its own organization, without answering it", async () => {
	const review = factsReview().interaction.request;
	mocks.getInteraction.mockImplementation(async (_db, lookup) =>
		lookup.orgId === orgId && lookup.interactionId === requestId
			? review
			: null,
	);
	mocks.actor.mockResolvedValue({ type: "external_agent", id: "executor" });
	mocks.retireReviews.mockResolvedValue(1);
	const decision = response({ cardAction: "dismiss" });
	await expect(
		client({ organizationId: "fictional-foreign" }).decideDeckCard({
			decision,
		}),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	expect(mocks.retireReviews).not.toHaveBeenCalled();

	expect(await client().decideDeckCard({ decision })).toEqual({
		saved: true,
		cardId: requestId,
	});
	expect(mocks.retireReviews).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining({
			orgId,
			dismiss: expect.objectContaining({
				id: requestId,
				version: 7,
				actorType: "external_agent",
				actorId: "executor",
			}),
		}),
	);
	expect(mocks.call).not.toHaveBeenCalled();
});

it("keeps effectful facts reviews behind the normal decision boundary", async () => {
	const card = factsReview(["money"]);
	mocks.getInteraction.mockResolvedValue(card.interaction.request);
	projectCards([card]);
	const decision = response({ cardAction: "dismiss" });
	await expect(client().decideDeckCard({ decision })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(mocks.retireReviews).not.toHaveBeenCalled();
	expect(mocks.call).not.toHaveBeenCalled();
});

import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import type { BaseContext } from "../rpc/orpc";
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	put: vi.fn(),
	generate: vi.fn(),
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.get,
	listUserConfigsByKeys: async () => [],
	putUserConfig: mocks.put,
}));
vi.mock("./decision-card-generator", () => ({
	generateDecisionCard: mocks.generate,
}));
vi.mock("./decision-card-reader-preferences", () => ({
	cardReaderPreferences: async () => ({ language: null, writingStyle: "" }),
}));
vi.mock("./decision-learning", () => ({
	readDraftPreferences: async () => "",
	loadDraftPreferenceBase: async () => null,
	formatDraftPreferences: () => "",
}));
import { prepareDeckCardFace } from "./deck-card-face";
import { prepareDeckCardFaces } from "./deck-card-face-batch";
const context = {
	organizationId: "fictional-org",
	userId: "fictional-person",
	descopeUserId: "fictional-person",
	db: {},
} as BaseContext;
const card: DeckCard = {
	id: "factory:fictional:0",
	kind: "decision",
	label: "Is this news summary useful?",
	project: "fictional-project",
	urgency: "later",
	source: "/work",
	requestedAt: "2026-10-19T00:00:00Z",
	dueAt: null,
	score: 0,
	decision: null,
	factory: {
		outputId: "10000000-0000-4000-8000-000000000001",
		sourceIndex: 0,
		rowIndex: 0,
		revision: 1,
		draft: "",
		why: "Your workshop news summary is ready for review.",
		sourceText: "Workshop notes",
	},
};
const copy = {
	version: 2,
	title: "Is this news summary useful?",
	context: "Your workshop news is ready for review.",
	body: "Records whether the suggestion helped; changes nothing outside Tedix.",
	story:
		"Your workshop news is ready. Your feedback records whether this helped.",
	whyMe: "Only you know your plans.",
	recommendation: "Review first: usefulness depends on your workshop plans.",
	actionLabels: { approve: "Useful", reject: "Not useful" },
};
const store = new Map<
	string,
	{ revision: number; value: Record<string, unknown> }
>();
const key = (input: { userId: string; namespace: string; key: string }) =>
	JSON.stringify([input.userId, input.namespace, input.key]);
beforeEach(() => {
	vi.clearAllMocks();
	store.clear();
	mocks.generate.mockResolvedValue(copy);
	mocks.get.mockImplementation(
		async (_db, input) => store.get(key(input)) ?? null,
	);
	mocks.put.mockImplementation(async (_db, input) => {
		const old = store.get(key(input));
		if ((old?.revision ?? 0) !== input.expectedRevision) return { ok: false };
		const row = { revision: (old?.revision ?? 0) + 1, value: input.value };
		store.set(key(input), row);
		return { ok: true, row };
	});
});
it("isolates cached faces between people and organizations", async () => {
	await prepareDeckCardFace(context, card);
	const cached = (viewer: BaseContext) =>
		prepareDeckCardFace(viewer, card, false);
	expect(await cached(context)).toEqual(copy);
	expect(await cached({ ...context, userId: "fictional-other" })).toBeNull();
	expect(
		await cached({ ...context, organizationId: "fictional-other-org" }),
	).toBeNull();
});

it("withholds source secrets before generation and secret-bearing cached output", async () => {
	const secret = "sk-" + "fictional".repeat(5);
	expect(
		await prepareDeckCardFace(context, {
			...card,
			factory: { ...card.factory!, draft: secret },
		}),
	).toBeNull();
	expect(mocks.generate).not.toHaveBeenCalled();
	mocks.generate.mockResolvedValue({ ...copy, context: secret });
	expect(await prepareDeckCardFace(context, card)).toBeNull();
	expect(await prepareDeckCardFace(context, card, false)).toBeNull();
});

const manualRetry = (input: DeckCard) =>
	prepareDeckCardFace(
		context,
		input,
		true,
		undefined,
		undefined,
		undefined,
		true,
	);

it("retries an exhausted face from the previous writer and respects the new backoff", async () => {
	await prepareDeckCardFace(context, card);
	const [row] = store.values();
	row!.value = {
		fingerprint: row!.value.fingerprint,
		attempts: 4,
		failed: true,
	};
	mocks.generate.mockReset().mockResolvedValue(null);

	expect(await prepareDeckCardFace(context, card)).toBeNull();
	expect(mocks.generate).toHaveBeenCalledTimes(1);

	mocks.generate.mockResolvedValue(copy);
	expect(await prepareDeckCardFace(context, card)).toBeNull();
	expect(await manualRetry(card)).toEqual(copy);
});

it("keeps a timeout's three-retry limit across manual retries and later provider failures", async () => {
	const question = { ...card, kind: "question" };
	const generate = () => prepareDeckCardFace(context, question);
	const now = vi.spyOn(Date, "now");
	let time = Date.now();
	now.mockImplementation(() => time);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		mocks.generate.mockImplementationOnce(
			async (_context, _source, reject, options) => {
				options.onModelInput({ model: "fixture/writer", promptChars: 4200 });
				reject("model_timeout");
				return null;
			},
		);
		mocks.generate.mockImplementation(async (_context, _source, reject) => {
			reject("model_provider_failed");
			return null;
		});
		await Promise.all([generate(), generate()]);
		expect(warn).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				reason: "model_timeout",
				model: "fixture/writer",
				promptChars: 4200,
			}),
		);
		await manualRetry(question);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		for (const delay of [60000, 300000, 1800000]) {
			time += delay;
			await generate();
		}
		await generate();
		await manualRetry(question);
		expect(mocks.generate).toHaveBeenCalledTimes(4);
		expect(
			mocks.generate.mock.calls.slice(1).every((call) => call[3].skipRepair),
		).toBe(true);

		mocks.generate.mockResolvedValue(copy);
		expect(
			await prepareDeckCardFace(context, {
				...question,
				label: "Is this workshop summary useful?",
			}),
		).toEqual(copy);
	} finally {
		now.mockRestore();
		warn.mockRestore();
	}
});

it("logs a repaired draft as recovered only after saving the usable face", async () => {
	mocks.generate.mockImplementationOnce(async (_context, _source, reject) => {
		reject("invalid_copy:vague_ask");
		return copy;
	});
	const info = vi.spyOn(console, "info").mockImplementation(() => {});
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		expect(await prepareDeckCardFace(context, card)).toEqual(copy);
		expect(await prepareDeckCardFace(context, card)).toEqual(copy);
		expect(info).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			expect.objectContaining({
				event: "decision_card_face.model_copy_recovered",
				checks: ["invalid_copy:vague_ask"],
				faceKey: expect.stringMatching(/^[a-f0-9]{64}$/),
			}),
		);
		expect(warn).not.toHaveBeenCalled();
	} finally {
		info.mockRestore();
		warn.mockRestore();
	}
});

it("renders a rejected decision face from its own fields, or the fallback face", async () => {
	const decided: DeckCard = {
		...card,
		id: "decision:fictional:1",
		factory: undefined,
		decision: {
			version: 1,
			kind: "decision",
			classId: "fictional.venue",
			proposal: "Book the planning room for the March offsite.",
			whyNow:
				"The venue releases the room on Friday. Later bookings cost more.",
			recommendation: "Book it because the team already chose this date.",
			reversibility: "two_way",
			tasteOrStrategy: false,
			protectedEffects: [],
			blastRadius: "Only the offsite booking.",
			confidence: null,
			costOfWaiting: "The room may be gone after Friday.",
			reasoning: "The team picked the date last week.",
			lessons: [],
			options: [
				{
					id: "book",
					label: "Book",
					intent: "approve",
					consequence: "The whole team can meet in person on one day.",
					cost: "No cost.",
				},
				{
					id: "skip",
					label: "Skip",
					intent: "reject",
					consequence: "Leaves the room unbooked.",
					cost: "No cost.",
				},
			],
		},
	};
	mocks.generate.mockResolvedValue(null);
	expect(await prepareDeckCardFace(context, decided)).toMatchObject({
		title: "Book the planning room for the March offsite?",
		context: "The venue releases the room on Friday.",
		body: "The whole team can meet in person on one day.",
		recommendation: "Book it because the team already chose this date.",
	});

	store.clear();
	const unclear = structuredClone(decided);
	unclear.decision!.recommendation = "The team already chose this date.";
	// "OAuth consent" names no affected person, so the fallback face can show.
	const subject = "Can you confirm the test account can sign in?";
	const consent: DeckCard = {
		...card,
		id: "question:fictional:3",
		kind: "question",
		factory: undefined,
		label: subject,
		interaction: {
			request: {
				id: "fictional-request",
				version: 1,
				subject,
				prompt:
					"Sign in once with the test mailbox. Do not grant OAuth consent.",
				requestedFromId: "someone-else",
				metadata: {},
			},
		} as unknown as DeckCard["interaction"],
	};
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const shown = await prepareDeckCardFaces(context, [unclear, consent]);
		expect(shown.map((face) => face.presentation)).toMatchObject(
			[unclear.label, consent.label].map((title) => ({
				title,
				recommendation: "Open Details first to see the full request.",
			})),
		);
		expect(warn.mock.calls.map(([, entry]) => entry.event)).toEqual([
			"decision_card_face.model_copy_rejected",
			"decision_card_face.model_copy_rejected",
		]);
	} finally {
		warn.mockRestore();
	}
});

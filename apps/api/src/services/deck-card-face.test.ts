import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import type { BaseContext } from "../rpc/orpc";
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	put: vi.fn(),
	save: vi.fn(),
	generate: vi.fn(),
	preferences: vi.fn(),
	readerPreferences: vi.fn(),
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.get,
	listUserConfigsByKeys: async (
		db: unknown,
		input: { userId: string; namespace: string; keys: readonly string[] },
	) => {
		const rows = await Promise.all(
			input.keys.map(async (key) => {
				const row = await mocks.get(db, {
					userId: input.userId,
					namespace: input.namespace,
					key,
				});
				return row ? { key, ...row } : null;
			}),
		);
		return rows.filter(Boolean);
	},
	putUserConfig: mocks.put,
}));
vi.mock("@tedix/db/queries/work-items/card-presentation", () => ({
	saveDecisionCardPresentation: mocks.save,
}));
vi.mock("./decision-card-generator", () => ({
	generateDecisionCard: mocks.generate,
}));
vi.mock("./decision-card-reader-preferences", () => ({
	cardReaderPreferences: mocks.readerPreferences,
}));
vi.mock("./decision-learning", () => ({
	readDraftPreferences: mocks.preferences,
	loadDraftPreferenceBase: async (
		db: unknown,
		orgId: string,
		personId: string | null,
	) => ({ db, orgId, personId }),
	formatDraftPreferences: (
		base: { db: unknown; orgId: string; personId: string | null } | null,
		classId?: string,
	) =>
		base ? mocks.preferences(base.db, base.orgId, base.personId, classId) : "",
	withDecisionLearningConfig: async (
		_db: unknown,
		_orgId: string,
		_config: unknown,
		fn: () => Promise<unknown>,
	) => fn(),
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
	mocks.preferences.mockResolvedValue("");
	mocks.readerPreferences.mockResolvedValue({
		language: null,
		writingStyle: "",
	});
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
	mocks.save.mockImplementation(async (_db, input) => ({
		presentation: input.presentation,
	}));
});
it("isolates cached faces between people and organizations", async () => {
	expect(await prepareDeckCardFace(context, card)).toEqual(copy);
	expect(
		await prepareDeckCardFace(
			{ ...context, userId: "fictional-other" },
			card,
			false,
		),
	).toBeNull();
	expect(
		await prepareDeckCardFace(
			{ ...context, organizationId: "fictional-other-org" },
			card,
			false,
		),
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
	expect(mocks.generate).toHaveBeenCalledTimes(1);
	expect(
		await prepareDeckCardFace(
			context,
			card,
			true,
			undefined,
			undefined,
			undefined,
			true,
		),
	).toEqual(copy);
});

it("keeps a timeout's three-retry limit across manual retries and later provider failures", async () => {
	const question = { ...card, kind: "question" };
	const generate = (retry = false, input = question) =>
		prepareDeckCardFace(
			context,
			input,
			true,
			undefined,
			undefined,
			undefined,
			retry,
		);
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
				fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
				generationAttempt: 1,
			}),
		);
		await generate(true);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		for (const delay of [60000, 300000, 1800000]) {
			time += delay;
			await generate();
		}
		await generate();
		await generate(true);
		expect(mocks.generate).toHaveBeenCalledTimes(4);
		expect(
			mocks.generate.mock.calls.slice(1).every((call) => call[3].skipRepair),
		).toBe(true);

		mocks.generate.mockResolvedValue(copy);
		expect(
			await generate(false, {
				...question,
				label: "Is this workshop summary useful?",
			}),
		).toEqual(copy);
		expect(mocks.generate).toHaveBeenCalledTimes(5);
	} finally {
		now.mockRestore();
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

	// A failed face, and a card with no decision fields, shows the fixed fallback
	// face and logs a rejection, never a generation failure.
	store.clear();
	const unclear = structuredClone(decided);
	unclear.decision!.recommendation = "The team already chose this date.";
	const approval = { ...decided, id: "approval:fictional:2", decision: null };
	// "OAuth consent" names no affected person, so the fallback face can show.
	const consent: DeckCard = {
		...approval,
		id: "question:fictional:3",
		kind: "question",
		factory: undefined,
		label: "Can you confirm the test account can sign in?",
	};
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const shown = await prepareDeckCardFaces(context, [
			unclear,
			approval,
			{
				...consent,
				interaction: {
					request: {
						id: "fictional-request",
						version: 1,
						subject: consent.label,
						prompt:
							"Sign in once with the test mailbox. Do not grant OAuth consent.",
						requestedFromId: "someone-else",
						metadata: {},
					},
				} as unknown as DeckCard["interaction"],
			},
		]);
		for (const face of shown.slice(0, 2))
			expect(face.presentation).toMatchObject({
				title: "Is this news summary useful?",
				recommendation: "Open Details first to see the full request.",
			});
		expect(shown[2]!.presentation).toMatchObject({
			title: "Can you confirm the test account can sign in?",
			recommendation: "Open Details first to see the full request.",
		});
		expect(warn.mock.calls.map(([, entry]) => entry.event)).toEqual([
			"decision_card_face.model_copy_rejected",
			"decision_card_face.model_copy_rejected",
			"decision_card_face.model_copy_rejected",
		]);
	} finally {
		warn.mockRestore();
	}
});

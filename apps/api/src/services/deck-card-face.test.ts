import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { DeckCard } from "@tedix/api-contract/schemas/attention";
import copySpec from "@tedix/api-contract/assets/decision-card-copy.v2.json";
import { checkDecisionCardCopy } from "@tedix/api-contract/utils/decision-card-copy";
import {
	laneHoldDecision,
	laneHoldFace,
} from "@tedix/api-contract/utils/lane-hold-decision";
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
vi.mock("./decision-card-generator", async (importOriginal) => ({
	...(await importOriginal()),
	generateDecisionCard: mocks.generate,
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
import {
	prepareDeckCardFace,
	prepareDeckCardFaces,
	deckCardWritingSource,
	displayDeckCard,
	storedDeckCardFaces,
} from "./deck-card-face";
import { bindCardPresentationSource } from "./card-presentation-source";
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
it("uses committed sample copy without model calls only in the offline demo", async () => {
	const presentation = {
		version: 1,
		title: "Review the sample reply",
		body: "A fictional buying question is ready. Nothing has been posted.",
		recommendation: "Review the reply because the question is still open.",
	};
	const sample = {
		...card,
		interaction: {
			request: {
				subject: card.label,
				prompt: "Fictional buying question",
				metadata: { sampleData: true, cardPresentation: presentation },
			},
		},
	} as DeckCard;
	const offline = {
		...context,
		env: {
			ENVIRONMENT: "development",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			TEDIX_DEMO_SENDING_OFF: "true",
		},
	} as BaseContext;
	expect(await prepareDeckCardFace(offline, sample)).toEqual(presentation);
	expect(mocks.generate).not.toHaveBeenCalled();
	expect(mocks.preferences).not.toHaveBeenCalled();
	await prepareDeckCardFace(
		{ ...context, env: { TEDIX_LOCAL_DEMO_ENABLED: "true" } } as BaseContext,
		sample,
	);
	expect(mocks.generate).toHaveBeenCalledOnce();
});
it.each([undefined, "0".repeat(64)])(
	"personalizes saved interaction copy despite an absent or old fingerprint: %s",
	async (sourceFingerprint) => {
		const presentation = {
			...copy,
			...(sourceFingerprint ? { sourceFingerprint } : {}),
		};
		const authored = {
			...card,
			interaction: {
				request: {
					subject: card.label,
					prompt: "Workshop notes",
					metadata: { cardPresentation: presentation },
				},
			},
		} as DeckCard;
		const [displayed] = await prepareDeckCardFaces(context, [authored]);
		expect(displayed?.presentation).toEqual(copy);
		expect(displayed?.faceText).toContain(copy.story);
		expect(mocks.generate).toHaveBeenCalledOnce();
	},
);

it("generates and returns a new face when the host cannot schedule background work", async () => {
	const [displayed] = await prepareDeckCardFaces(context, [card]);
	expect(displayed?.presentation).toEqual(copy);
	expect(displayed?.faceText).not.toContain("Summary pending");
});

it("refreshes legacy cached copy missing both story and why-you", async () => {
	await prepareDeckCardFace(context, card);
	const row = [...store.values()][0]!;
	const legacy = { ...copy } as Record<string, unknown>;
	delete legacy.story;
	delete legacy.whyMe;
	row.value.presentation = legacy;
	expect(await prepareDeckCardFace(context, card, false)).toBeNull();
	expect(await prepareDeckCardFace(context, card)).toEqual(copy);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
});

it("reads writing preferences once per class in a batch and refreshes them on the next read", async () => {
	const cards = [card, { ...card, id: "another-factory-card" }];
	await prepareDeckCardFaces(context, cards);
	expect(mocks.preferences).toHaveBeenCalledTimes(1);
	expect(mocks.readerPreferences).toHaveBeenCalledTimes(1);
	await prepareDeckCardFaces(context, cards);
	expect(mocks.preferences).toHaveBeenCalledTimes(2);
	expect(mocks.readerPreferences).toHaveBeenCalledTimes(2);
});

it("reuses checked display copy, isolates people and organizations, and invalidates changed writing preferences", async () => {
	expect(await prepareDeckCardFace(context, card)).toEqual(copy);
	expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
	expect(mocks.generate).toHaveBeenCalledTimes(1);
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
	mocks.preferences.mockResolvedValue("Say where we met.");
	expect(await prepareDeckCardFace(context, card, false)).toBeNull();
	await prepareDeckCardFace(context, card);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
});
it("uses the viewer's own wording and language instead of the request recipient's", async () => {
	const other = {
		...context,
		userId: "second-viewer",
		descopeUserId: "second-viewer",
	};
	const shared = {
		...card,
		interaction: {
			request: {
				id: "shared-card",
				version: 1,
				requestedFromId: context.userId,
				subject: card.label,
				prompt: "Workshop notes",
				metadata: { cardPresentation: copy },
			},
		},
	} as DeckCard;
	const secondCopy = { ...copy, title: "Is this workshop report helpful?" };
	mocks.generate.mockImplementation(async (_context, source) =>
		source.targetId === other.userId ? secondCopy : copy,
	);
	expect(await prepareDeckCardFace(context, shared)).toEqual(copy);
	expect(await prepareDeckCardFace(other, shared)).toEqual(secondCopy);
	expect(mocks.preferences).toHaveBeenCalledWith(
		context.db,
		context.organizationId,
		other.userId,
		undefined,
	);
	expect(mocks.save).toHaveBeenCalledTimes(1);
	expect(await prepareDeckCardFace(other, shared, false)).toEqual(secondCopy);
	mocks.readerPreferences.mockResolvedValue({
		language: null,
		writingStyle: "Give concrete context.",
	});
	expect(await prepareDeckCardFace(other, shared, false)).toBeNull();
	await prepareDeckCardFace(other, shared);
	expect(mocks.generate).toHaveBeenCalledTimes(3);
	mocks.readerPreferences.mockResolvedValue({
		language: "de",
		writingStyle: "Give concrete context.",
	});
	expect(await prepareDeckCardFace(other, shared, false)).toBeNull();
});

it("claims generation once when two tabs ask for the same card", async () => {
	const results = await Promise.all([
		prepareDeckCardFace(context, card),
		prepareDeckCardFace(context, card),
	]);
	expect(mocks.generate).toHaveBeenCalledTimes(1);
	expect(results.filter(Boolean)).toContainEqual(copy);
	expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
});

it("uses revised card text and invalidates the previous face", async () => {
	const original: DeckCard = {
		...card,
		interaction: {
			request: {
				id: "fictional-card",
				subject: "Review the draft?",
				prompt: "Original source",
				metadata: {},
			},
		} as DeckCard["interaction"],
	};
	await prepareDeckCardFace(context, original);
	const revised: DeckCard = {
		...original,
		interaction: {
			...original.interaction!,
			request: {
				...original.interaction!.request,
				metadata: { cardContent: "The recipient needs the revised story." },
			},
		},
	};
	expect(deckCardWritingSource(revised).prompt).toBe(
		"The recipient needs the revised story.",
	);
	expect(await prepareDeckCardFace(context, revised, false)).toBeNull();
	await prepareDeckCardFace(context, revised);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(deckCardWritingSource(original).prompt).toBe("Original source");
});
it("withholds failed readability output from every display and fallback", async () => {
	mocks.generate.mockResolvedValue({
		...copy,
		context: "The MCP gateway needs a credential.",
	});
	expect(await prepareDeckCardFace(context, card)).toBeNull();
	expect(await prepareDeckCardFace(context, card, false)).toBeNull();
	expect(displayDeckCard(card, null)).toMatchObject({
		label: card.label,
		faceText: "Summary pending. Open Details to review the source.",
	});
});

it("never uses the placeholder as the headline: falls back to the original request", async () => {
	for (const label of [
		"Review Northwind's invoice corrections by Tuesday 14:00?",
		"Summary unavailable",
		"Summary pending",
	]) {
		for (const unavailable of [false, true]) {
			const displayed = displayDeckCard({ ...card, label }, null, unavailable);
			expect(displayed.label).not.toBe("Summary unavailable");
			expect(displayed.label).not.toBe("Summary pending");
			if (label.startsWith("Review")) expect(displayed.label).toBe(label);
		}
	}
	const long = displayDeckCard(
		{ ...card, label: `Update the connect profile ${"consent ".repeat(20)}` },
		null,
		true,
	);
	expect(long.label.length).toBeLessThanOrEqual(80);
	expect(long.label.endsWith("…")).toBe(true);
	expect(long.faceText).toBe(
		"Summary unavailable. Open Details to review the source.",
	);
});

it("shows the original request as the headline for a card whose stored face failed, then regenerates after the retry window", async () => {
	mocks.generate.mockResolvedValueOnce(null);
	await prepareDeckCardFace(context, card);
	let [displayed] = await prepareDeckCardFaces(context, [card]);
	expect(displayed?.label).toBe(card.label);
	expect(displayed?.faceText).toContain("Summary unavailable");
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
	await prepareDeckCardFace(context, card);
	[displayed] = await prepareDeckCardFaces(context, [card]);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(displayed?.label).toBe(copy.title);
	expect(displayed?.presentation).toEqual(copy);
	vi.restoreAllMocks();
});
it.each([
	[
		"interaction",
		{
			...card,
			factory: undefined,
			interaction: {
				request: {
					subject: "Approve the invoice correction?",
					prompt: "The signed order includes delivery.",
					metadata: {},
				},
			},
		},
		copySpec.producerContext.interaction,
	],
	[
		"Codex interaction",
		{
			...card,
			factory: undefined,
			interaction: {
				request: {
					subject: "Let Codex sign in with a test account?",
					prompt: "The owner asked for sign-in proof.",
					metadata: {
						schema: "tedix.decision-capture.v1",
						source: "agent-turn-end",
						host: "codex",
					},
				},
			},
		},
		copySpec.producerContext.codex,
	],
	["factory", card, copySpec.producerContext.factory],
	[
		"Work approval",
		{
			...card,
			factory: undefined,
			workApproval: {
				proposal: {
					action: "Draft customer replies",
					requestRationale: "The pricing task needs draft access.",
				},
				workItem: { title: "Prepare pricing replies" },
			},
		},
		copySpec.producerContext.workApproval,
	],
	[
		"runtime approval",
		{
			...card,
			factory: undefined,
			runtimeApproval: {
				description: "Update the saved catalog price.",
				review: {
					operatorQuestion: "Approve the catalog update?",
					summary: "The current price is out of date.",
				},
			},
		},
		copySpec.producerContext.runtimeApproval,
	],
] as const)(
	"applies the v2 copy contract to the %s producer",
	(_name, producerCard, producerContext) => {
		const source = deckCardWritingSource(producerCard as unknown as DeckCard);
		expect(source.metadata.producerContext).toBe(producerContext);
		expect(producerContext).toContain("ASK");
		expect(producerContext).toContain("IF YES");
		expect(producerContext).toContain("WHY");
		expect(checkDecisionCardCopy(copy)).toEqual([]);
		expect(copy.title.length).toBeLessThanOrEqual(
			copySpec.fields.title.maxLength,
		);
		expect(copy.body.length).toBeLessThanOrEqual(
			copySpec.fields.body.maxLength,
		);
		expect(copy.recommendation.length).toBeLessThanOrEqual(
			copySpec.fields.recommendation.maxLength,
		);
	},
);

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

it("renders current stored copy without reads, hiding it after the request changes", async () => {
	const stored = {
		...card,
		interaction: {
			request: {
				id: card.id,
				version: 1,
				subject: card.label,
				prompt: "Workshop news is ready.",
				metadata: {},
			},
		},
	} as DeckCard;
	const request = stored.interaction!.request;
	request.metadata.cardPresentation = await bindCardPresentationSource(
		copy,
		request,
	);
	expect((await storedDeckCardFaces([stored]))[0]?.faceText).toContain(
		copy.story,
	);
	request.version++;
	expect((await storedDeckCardFaces([stored]))[0]?.presentation).toBeNull();
	expect(mocks.get).not.toHaveBeenCalled();
	expect(mocks.preferences).not.toHaveBeenCalled();
	expect(mocks.generate).not.toHaveBeenCalled();
});

it("renders the generated story on the next read without changing the source", async () => {
	const original = structuredClone(card);
	await prepareDeckCardFace(context, card);
	const presentation = await prepareDeckCardFace(context, card, false);
	const displayed = displayDeckCard(card, presentation);
	expect(displayed.label).toBe(copy.title);
	expect(displayed.faceText).toContain(copy.story);
	expect(displayed.faceText).toContain(`Why you: ${copy.whyMe}`);
	expect(displayed.faceText).not.toContain("Summary pending");
	expect(card).toEqual(original);
});

it("distinguishes failed generation from a pending job during the retry window", async () => {
	mocks.generate.mockResolvedValue(null);
	await prepareDeckCardFace(context, card);
	const [displayed] = await prepareDeckCardFaces(context, [card]);
	expect(displayed?.label).toBe(card.label);
	expect(displayed?.faceText).toContain("Summary unavailable");
	expect(displayed?.faceText).not.toContain("Summary pending");
	expect(mocks.generate).toHaveBeenCalledTimes(1);
});

it.each([true, false])(
	"does not let three deferred writers starve a later card (failed: %s)",
	async (failed) => {
		const earlier = [0, 1, 2].map((index) => ({
			...card,
			id: `factory:earlier:${index}`,
		}));
		mocks.generate.mockResolvedValue(null);
		await Promise.all(
			earlier.map((entry) => prepareDeckCardFace(context, entry)),
		);
		for (const row of store.values()) row.value.failed = failed;
		mocks.generate.mockClear();
		mocks.generate.mockResolvedValue(copy);
		const jobs: Promise<unknown>[] = [];
		const displayed = await prepareDeckCardFaces(
			{ ...context, waitUntil: (job) => jobs.push(job) },
			[...earlier, card],
		);
		await Promise.all(jobs);
		expect(mocks.generate).toHaveBeenCalledTimes(1);
		expect(displayed[0]?.label).toBe(card.label);
		expect(displayed[0]?.faceText).toContain(
			failed ? "Summary unavailable" : "Summary pending",
		);
		expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
		for (const entry of earlier)
			expect(await prepareDeckCardFace(context, entry, false)).toBeNull();
	},
);

it("returns pending copy while a registered background writer finishes and persists its result", async () => {
	let finish!: (value: typeof copy) => void;
	mocks.generate.mockReturnValue(
		new Promise<typeof copy>((resolve) => {
			finish = resolve;
		}),
	);
	const jobs: Promise<unknown>[] = [];
	const [displayed] = await prepareDeckCardFaces(
		{
			...context,
			waitUntil: (job) => {
				jobs.push(job);
			},
		},
		[card],
	);
	expect(displayed?.faceText).toContain("Summary pending");
	expect(jobs).toHaveLength(1);
	await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
	finish(copy);
	await Promise.all(jobs);
	expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
});

it("backs off automatic retries for one, five and thirty minutes, then stops until the source changes", async () => {
	const now = vi.spyOn(Date, "now").mockReturnValue(1000000);
	try {
		mocks.generate.mockResolvedValue(null);
		await prepareDeckCardFace(context, card);
		for (const [index, delay] of [60000, 300000, 1800000].entries()) {
			const start = Date.now();
			now.mockReturnValue(start + delay - 1);
			await prepareDeckCardFace(context, card);
			expect(mocks.generate).toHaveBeenCalledTimes(index + 1);
			now.mockReturnValue(start + delay);
			await prepareDeckCardFace(context, card);
			expect(mocks.generate).toHaveBeenCalledTimes(index + 2);
		}
		now.mockReturnValue(Date.now() + 86400000);
		const jobs: Promise<unknown>[] = [];
		const [failed] = await prepareDeckCardFaces(
			{ ...context, waitUntil: (job) => jobs.push(job) },
			[card],
		);
		await Promise.all(jobs);
		expect(failed?.label).toBe(card.label);
		expect(failed?.faceText).toContain("Summary unavailable");
		expect(failed?.presentation).toBeNull();
		expect(mocks.generate).toHaveBeenCalledTimes(4);
		await prepareDeckCardFace(context, { ...card, label: "Changed source" });
		expect(mocks.generate).toHaveBeenCalledTimes(5);
	} finally {
		now.mockRestore();
	}
});

it("lets an explicit Retry recover an exhausted face while concurrent retries share a claim", async () => {
	mocks.generate.mockResolvedValue(null);
	await prepareDeckCardFace(context, card);
	for (const row of store.values()) {
		row.value.attempts = 4;
		row.value.retryAt = 0;
	}
	mocks.generate.mockResolvedValue(copy);
	const jobs: Promise<unknown>[] = [];
	await Promise.all(
		[0, 1].map(() =>
			prepareDeckCardFaces(
				{ ...context, waitUntil: (job) => jobs.push(job) },
				[card],
				undefined,
				true,
			),
		),
	);
	await Promise.all(jobs);
	expect(mocks.generate).toHaveBeenCalledTimes(2);
	expect(await prepareDeckCardFace(context, card, false)).toEqual(copy);
});

it.each([undefined, "0".repeat(64)])(
	"refreshes a cached triage date and regenerates when preferences change: %s",
	async (sourceFingerprint) => {
		const stale = {
			...card,
			id: "fictional-triage-card",
			dueAt: null,
			interaction: {
				request: {
					id: "fictional-triage-card",
					version: 1,
					dueAt: null,
					requestedFromId: context.userId,
					subject: card.label,
					prompt: "Workshop news is ready.",
					metadata: {
						deadlineBasis: "Owner triage/review target; no source deadline.",
						cardPresentation: {
							...copy,
							context: "Review the workshop news by Oct 20, 2026.",
							...(sourceFingerprint ? { sourceFingerprint } : {}),
						},
					},
				},
			},
		} as DeckCard;
		const [fixed] = await prepareDeckCardFaces(context, [stale]);
		expect(fixed?.presentation).toMatchObject(copy);
		expect(fixed?.faceText).not.toContain("Oct 20");
		expect(mocks.generate).toHaveBeenCalledOnce();
		mocks.preferences.mockResolvedValue("Use shorter sentences.");
		const reread = {
			...stale,
			interaction: {
				...stale.interaction!,
				request: {
					...stale.interaction!.request,
					metadata: {
						...stale.interaction!.request.metadata,
						cardPresentation: fixed!.presentation!,
					},
				},
			},
		};
		expect(
			(await prepareDeckCardFaces(context, [reread]))[0]?.presentation,
		).toEqual(fixed?.presentation);
		expect(mocks.generate).toHaveBeenCalledTimes(2);
	},
);
it("regenerates a saved face that turns another account into the reader's own", async () => {
	const misnamed = {
		version: 2,
		title: "Return your access to member level?",
		context: "Your account still shows Admin with 22 permissions.",
		body: "Keeps only the update permission.",
		recommendation: "Member checks need member-level access.",
	};
	const fixed = {
		...misnamed,
		title: "Set Instinct back to Member?",
		context:
			"Affects Instinct, not you. Instinct still shows Admin with 22 permissions.",
	};
	mocks.generate.mockResolvedValue(fixed);
	const instinctCard = {
		...card,
		id: "interaction:fictional-instinct",
		factory: undefined,
		interaction: {
			request: {
				id: "10000000-0000-4000-8000-000000000002",
				subject: "Return Instinct membership to the intended Member role",
				prompt: "Current own-account View access shows Admin.",
				requestedFromId: "fictional-person",
				version: 1,
				metadata: { cardPresentation: misnamed },
			},
		},
	} as unknown as DeckCard;
	expect(await prepareDeckCardFace(context, instinctCard)).toMatchObject(fixed);
	expect(mocks.generate).toHaveBeenCalledTimes(1);
});

it("gives a runner's hold card its fixed summary without calling a model", async () => {
	const filed = {
		id: "10000000-0000-4000-8000-000000000003",
		workItemId: "10000000-0000-4000-8000-000000000004",
		subject: 'What should happen with "Port the landing page"?',
		prompt:
			'Claude Code stopped working on "Port the landing page". Three tries failed.\n\nThe task stays accepted and no agent starts it. To run it again, edit the task.',
		requestedFromId: "fictional-person",
		version: 1,
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker: {
				kind: "execution_hold",
				executor: "claude-code",
				workVersion: 7,
			},
		},
	};
	const decision = laneHoldDecision(filed)!;
	const holdCard = {
		...card,
		id: "interaction:fictional-hold",
		factory: undefined,
		decision,
		interaction: {
			request: {
				...filed,
				// What a read returns: the derived answers, and a summary a model
				// wrote earlier from the filed text alone.
				metadata: {
					...filed.metadata,
					decisionDeck: decision,
					cardPresentation: {
						...copy,
						recommendation: "Yes — edit the task to start it again.",
					},
				},
			},
		},
	} as unknown as DeckCard;
	const [displayed] = await prepareDeckCardFaces(context, [holdCard]);
	expect(displayed?.presentation).toEqual(laneHoldFace(filed));
	expect(displayed?.presentation?.recommendation).toMatch(/^Try again/);
	expect(displayed?.faceText).toContain("Try again");
	expect(displayed?.faceText).not.toContain("Summary");
	expect(mocks.generate).not.toHaveBeenCalled();
	expect(mocks.put).not.toHaveBeenCalled();
	expect(mocks.save).not.toHaveBeenCalled();
});

it("tells the writer what a task approval's Approve and Reject do", () => {
	const source = deckCardWritingSource({
		...card,
		factory: undefined,
		workApproval: {
			proposal: {
				action: "admission",
				proposal: {},
				requestRationale: "The shortlist is ready.",
			},
			workItem: { title: "Review supplier shortlist" },
		},
	} as unknown as DeckCard);
	expect(JSON.parse(source.prompt)).toEqual({
		action: "admission",
		rationale: "The shortlist is ready.",
		task: "Review supplier shortlist",
		request:
			'Allow work to start on "Review supplier shortlist" as the task is written now.',
		ifApproved:
			"Work on this task may start, as long as the task stays as it is written now.",
		ifRejected: "The task does not start and the requester sees your reason.",
	});
});

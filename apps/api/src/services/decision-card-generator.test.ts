import { beforeEach, expect, it, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	preferences: vi.fn(),
	model: vi.fn(),
	reader: vi.fn(),
	userConfig: vi.fn(),
}));
vi.mock("./decision-learning", () => ({
	readDraftPreferences: mocks.preferences,
}));
vi.mock("@tedix/db/queries/work-items/card-style-rules", () => ({
	resolveCardReaderUserId: mocks.reader,
}));
vi.mock("@tedix/db/queries/user-configs", () => ({
	getUserConfig: mocks.userConfig,
}));
vi.mock("./decision-card-copy-model", () => ({
	runDecisionCardCopyModel: mocks.model,
}));
import { generateDecisionCard } from "./decision-card-generator";
const request = {
	orgId: "fictional",
	targetId: "robin",
	kind: "question",
	subject: "Sign-in proof",
	prompt: "Review a fictional sign-in; no approval exists.",
	metadata: {},
};
const copy = {
	version: 2,
	title: "Let the assistant sign in with a test account?",
	context: "The owner is waiting on this review.",
	body: "Checks the sample profile page using a separate browser.",
	recommendation: "Yes — the owner needs proof that sign-in works.",
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.preferences.mockResolvedValue("Prefer shorter proposals.");
	mocks.model.mockResolvedValue(JSON.stringify(copy));
	mocks.reader.mockResolvedValue(null);
	mocks.userConfig.mockResolvedValue(null);
});
it("keeps secrets out of model inputs and never resubmits secret-bearing output for repair", async () => {
	const secret = "fc-" + "fictional".repeat(5);
	const context = { db: {}, env: {} } as never;
	expect(
		await generateDecisionCard(context, { ...request, prompt: secret }),
	).toBeNull();
	expect(mocks.model).not.toHaveBeenCalled();
	mocks.preferences.mockResolvedValue(secret);
	expect(await generateDecisionCard(context, request)).toBeNull();
	expect(mocks.model).not.toHaveBeenCalled();
	mocks.preferences.mockResolvedValue("");
	mocks.model.mockResolvedValue(JSON.stringify({ ...copy, body: secret }));
	expect(await generateDecisionCard(context, request)).toBeNull();
	expect(mocks.model).toHaveBeenCalledTimes(1);
});

// The writer names its alternatives "short" or, often in production, "shorter".
it.each(["short", "shorter"])(
	"assembles a %s face on the first answer without dropping either cost",
	async (shortKey) => {
		mocks.model.mockResolvedValue(
			JSON.stringify({
				title: "Book the annual planning room?",
				context:
					"Waiting until the team has discussed its schedules and picked a later date to make a decision about the planning room booking increases the charge by $20.",
				body: "The workflow for booking the venue for the annual planning meeting charges a flat fee of $300 regardless of how many people attend.",
				whyMe: "Only you control the budget.",
				recommendation: "Decline because everyone can meet online.",
				[shortKey]: {
					context: "Waiting adds $20.",
					body: "The workflow charges $300 for the venue.",
				},
			}),
		);
		const onFailure = vi.fn();
		const result = await generateDecisionCard(
			{ db: {}, env: {} } as never,
			{
				...request,
				prompt:
					"Planning can take place online. The venue charges $300. Waiting adds $20.",
				metadata: {
					decisionDeck: {
						costOfWaiting: "$20",
						options: [{ intent: "approve", cost: "$300" }],
					},
				},
			},
			onFailure,
			{ requireStory: true },
		);
		expect(result).toMatchObject({
			story: "Waiting adds $20. The process charges $300 for the venue.",
			recommendation: "Decline because everyone can meet online.",
		});
		expect(mocks.model).toHaveBeenCalledTimes(1);
		expect(onFailure).not.toHaveBeenCalled();
	},
);

// Production first drafts timed out above about 7,000 prompt characters.
it("bounds a long compact source and reads a draft wrapped in prose", async () => {
	mocks.model.mockResolvedValue(`Here is the card:\n${JSON.stringify(copy)}`);
	const onFailure = vi.fn();
	const background = "Background detail. ".repeat(200);
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			prompt: `The test session needs a sign-in. ${background}`,
			metadata: {
				decisionDeck: {
					proposal: "Sign in with the test account.",
					reasoning: background,
					preview: { body: background },
					options: [{ intent: "approve", cost: "None" }],
				},
			},
		},
		onFailure,
		{ compactPrompt: true },
	);
	expect(result).toMatchObject({ title: copy.title });
	expect(onFailure).not.toHaveBeenCalled();
	const [, source, { system }] = mocks.model.mock.calls[0]!;
	expect(source.length).toBeLessThan(2500);
	expect(system.length).toBeLessThan(3000);
	// The writer copies source words, so the source already uses everyday ones.
	expect(JSON.parse(source).prompt).toMatch(/^The test conversation needs/);
	expect(JSON.parse(source).plainWords).toBeUndefined();
});

// Production first drafts copied "tomorrow" from the source, and drafts that
// reached the output limit stopped inside their last field.
it("resolves relative and shortened dates and keeps the complete fields of a cut-off draft", async () => {
	const draft = JSON.stringify({
		...copy,
		context: "The owner asked today for proof by 12/20.",
		body: "Checks the sample profile page tomorrow in a separate browser.",
		effectStatus: "known",
	});
	mocks.model.mockResolvedValue(draft.slice(0, draft.lastIndexOf('"') - 2));
	const onFailure = vi.fn();
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			prompt: "Review a fictional sign-in today; proof is due tomorrow.",
			createdAt: "2026-12-19T09:00:00Z",
		},
		onFailure,
		{ compactPrompt: true },
	);
	expect(onFailure).not.toHaveBeenCalled();
	expect(JSON.parse(mocks.model.mock.calls[0]![1]).prompt).toBe(
		"Review a fictional sign-in on 2026-12-19; proof is due on 2026-12-20.",
	);
	expect(result).toMatchObject({
		context: "The owner asked on Dec 19, 2026 for proof by Dec 20, 2026.",
		body: "Checks the sample profile page on Dec 20, 2026 in a separate browser.",
	});
	expect(result).not.toHaveProperty("effectStatus");
});

// Production decision cards ended on banned_words after their repair too.
it("accepts a first draft that uses banned infrastructure words", async () => {
	mocks.model.mockResolvedValue(
		JSON.stringify({
			...copy,
			context: "The MCP gateway credentials expire on 2026-12-20.",
			body: "The lane would start the next run with new credentials.",
		}),
	);
	const onFailure = vi.fn();
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{ ...request, prompt: "The gateway credentials expire on 2026-12-20." },
		onFailure,
		{ compactPrompt: true },
	);
	expect(onFailure).not.toHaveBeenCalled();
	expect(result).toMatchObject({
		context: "The tool hub access keys expire on Dec 20, 2026.",
		body: "The agent would start the next task with new access keys.",
	});
	expect(mocks.model).toHaveBeenCalledTimes(1);
});

// Production faces still failed on "ran" and copied operation names.
it("accepts a first draft with other run forms and operation names", async () => {
	mocks.model.mockResolvedValue(
		JSON.stringify({
			...copy,
			context: "The nightly import ran out of space on 2026-12-20.",
			body: "The gmail_send step would send the summary again.",
			actionLabels: { approve: "Re-run it" },
		}),
	);
	const onFailure = vi.fn();
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			prompt: "The nightly import ran out of space on 2026-12-20.",
		},
		onFailure,
		{ compactPrompt: true },
	);
	expect(onFailure).not.toHaveBeenCalled();
	expect(result).toMatchObject({
		context: "The nightly import had no more space on Dec 20, 2026.",
		body: "The gmail send step would send the summary again.",
	});
	expect(JSON.parse(mocks.model.mock.calls[0]![1]).prompt).toBe(
		"The nightly import had no more space on 2026-12-20.",
	);
});

it("fits distinct story sentences and a long body on the first answer", async () => {
	const draft = {
		title: "Book the annual planning room?",
		context: "Waiting adds a $20 fee due to the fact that demand rose.",
		body: "The venue charges $300 for the full day due to the fact that the booking includes setup plus cleaning for every guest.",
		whyMe: "Only you control the budget.",
		recommendation:
			"Decline due to the fact that everyone can still meet online.",
	};
	// Cross the body limit without adding a separate claim.
	draft.body = draft.body.replace(
		"plus cleaning",
		"and also includes cleaning",
	);
	mocks.model.mockResolvedValue(JSON.stringify(draft));
	const onFailure = vi.fn();
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			prompt:
				"Planning can take place online. The venue charges $300 for the room, setup and cleaning. Waiting adds $20.",
			metadata: {
				decisionDeck: {
					costOfWaiting: "$20",
					options: [{ intent: "approve", cost: "$300" }],
				},
			},
		},
		onFailure,
		{ requireStory: true, compactPrompt: true },
	);
	expect(result).toMatchObject({
		story:
			"Waiting adds a $20 fee because demand rose. The venue charges $300 for the full day because the booking includes setup and also includes cleaning for every guest.",
		recommendation: "Decline because everyone can still meet online.",
	});
	expect(mocks.model).toHaveBeenCalledTimes(1);
	expect(onFailure).not.toHaveBeenCalled();
});

it("fits a wordy recommendation without changing the answer or losing either cost", async () => {
	const draft = {
		...copy,
		title: "Book the room for the annual team planning meeting?",
		context: "Waiting until Friday adds a $20 booking fee.",
		body: "Booking would cost $300 for the full day.",
		whyMe: "Only you control the budget.",
		recommendation: "I would decline because the team can still meet online.",
		recommendedIntent: "reject",
		actionLabels: {
			approve: "Book the meeting room",
			reject: "Leave the room free",
		},
	};
	mocks.model.mockResolvedValue(JSON.stringify(draft));
	const onFailure = vi.fn();
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			subject: draft.title,
			prompt: "The team can meet online. You control the budget.",
			metadata: {
				decisionDeck: {
					costOfWaiting: draft.context,
					options: [{ intent: "approve", cost: "$300" }, { intent: "reject" }],
				},
			},
		},
		onFailure,
		{ requireStory: true },
	);
	expect(result).toMatchObject({
		story: `${draft.context} ${draft.body}`,
		recommendation: "Decline because the team can still meet online.",
		recommendedIntent: "reject",
		actionLabels: draft.actionLabels,
	});
	expect(onFailure).not.toHaveBeenCalled();
});

it("keeps the affected person and actual click effect on a consent card", async () => {
	mocks.model.mockResolvedValue(
		JSON.stringify({
			title: "Review Morgan’s account access?",
			context: "Morgan needs help signing in.",
			body: "Grants access immediately. ".repeat(6),
			whyMe: "Only you can give consent.",
			recommendation: "Wait: the scope is unclear.",
		}),
	);
	const result = await generateDecisionCard(
		{ db: {}, env: {} } as never,
		{
			...request,
			subject: "Review access for Morgan",
			prompt:
				"Review Morgan’s account access and give consent. The scope is unclear.",
			metadata: {
				cardSubject: { name: "Morgan", isReader: false },
				protectedEffects: ["consent"],
			},
		},
		undefined,
		{ requireStory: true },
	);
	expect(result?.story).toContain("Affects Morgan, not you");
	expect(result?.story).toContain("This card gives no access.");
	expect(result?.body).not.toContain("Grants access");
});

// Production repairs started late in the face budget and all timed out.
it("keeps the first rejection instead of starting a repair that cannot finish", async () => {
	let now = 0;
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const invalid = JSON.stringify({ ...copy, recommendation: "Maybe." });
	mocks.model.mockImplementation(async () => {
		now += 8000;
		return invalid;
	});
	const onFailure = vi.fn();
	expect(
		await generateDecisionCard(
			{ db: {}, env: {} } as never,
			request,
			onFailure,
			{ timeoutMs: 20000 },
		),
	).toBeNull();
	expect(mocks.model).toHaveBeenCalledTimes(1);
	expect(onFailure.mock.calls.flat()).toEqual([
		expect.stringMatching(/^invalid_copy:/),
	]);
	now = 0;
	mocks.model.mockClear();
	mocks.model.mockImplementation(async () => {
		now += 4000;
		return invalid;
	});
	await generateDecisionCard({ db: {}, env: {} } as never, request, undefined, {
		timeoutMs: 20000,
	});
	expect(mocks.model).toHaveBeenCalledTimes(2);
	vi.restoreAllMocks();
});

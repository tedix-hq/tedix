import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { checkDecisionCardCopy } from "@tedix/api-contract/utils/decision-card-copy-validation";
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
const context = { db: {}, env: {} } as Parameters<
	typeof generateDecisionCard
>[0];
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
const roomRequest = {
	...request,
	subject: "Book the annual planning room?",
	prompt:
		"The team can meet online. The venue charges $300 for the room, setup and cleaning. Waiting adds $20.",
	metadata: {
		decisionDeck: {
			costOfWaiting: "$20",
			options: [{ intent: "approve", cost: "$300" }, { intent: "reject" }],
		},
	},
};
const roomDraft = {
	title: roomRequest.subject,
	context: "Waiting adds a $20 fee due to the fact that demand rose.",
	body: "The venue charges $300 for the full day due to the fact that the booking includes setup and also includes cleaning for every guest.",
	whyMe: "Only you control the budget.",
	recommendation: "I would decline because the team can still meet online.",
	recommendedIntent: "reject",
};
const secret = "fc-" + "fictional".repeat(5);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.preferences.mockResolvedValue("Prefer shorter proposals.");
	mocks.reader.mockResolvedValue(null);
	mocks.userConfig.mockResolvedValue(null);
});
afterEach(() => vi.restoreAllMocks());

it("keeps secrets in the request or preferences out of model inputs", async () => {
	expect(
		await generateDecisionCard(context, { ...request, prompt: secret }),
	).toBeNull();
	expect(mocks.model).not.toHaveBeenCalled();
	mocks.preferences.mockResolvedValue(secret);
	expect(await generateDecisionCard(context, request)).toBeNull();
	expect(mocks.model).not.toHaveBeenCalled();
});

it("discards secret-bearing copy without sending it back for repair", async () => {
	mocks.model.mockResolvedValue(JSON.stringify({ ...copy, body: secret }));
	expect(await generateDecisionCard(context, request)).toBeNull();
	expect(mocks.model).toHaveBeenCalledTimes(1);
});

it("uses the writer's shorter alternative without losing either cost", async () => {
	mocks.model.mockResolvedValue(
		JSON.stringify({
			...roomDraft,
			context:
				"Waiting until the team has discussed its schedules and picked a later date to make a decision about the planning room booking increases the charge by $20.",
			body: "The workflow for booking the venue for the annual planning meeting charges a flat fee of $300 regardless of how many people attend.",
			shorter: {
				context: "Waiting adds $20.",
				body: "The workflow charges $300 for the venue.",
			},
		}),
	);
	const result = await generateDecisionCard(context, roomRequest, undefined, {
		requireStory: true,
	});
	expect(result?.story).toBe(
		"Waiting adds $20. The process charges $300 for the venue.",
	);
	expect(mocks.model).toHaveBeenCalledTimes(1);
});

it("bounds the compact prompt and turns a prose-wrapped draft into readable copy", async () => {
	const draft = {
		...copy,
		context: "The MCP gateway ran out of space.",
		body: "The gmail_send step would send the summary again.",
	};
	mocks.model.mockResolvedValue(`Here is the card:\n${JSON.stringify(draft)}`);
	const background = "Background detail. ".repeat(200);
	const result = await generateDecisionCard(
		context,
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
		undefined,
		{ compactPrompt: true },
	);
	expect(result).toMatchObject({
		context: "The tool hub had no more space.",
		body: "The gmail send step would send the summary again.",
	});
	const [, source, { system }] = mocks.model.mock.calls[0]!;
	// Include JSON escaping, as in the provider input and promptChars logs.
	expect(JSON.stringify({ source }).length + system.length).toBeLessThan(4000);
	expect(JSON.parse(source).prompt).toMatch(/^The test conversation needs/);
});

it.each([
	{ effectStatus: " Known ", expected: "known" },
	{ effectStatus: "UNKNOWN", expected: "unknown" },
	{ effectStatus: "not known yet", expected: "unknown" },
	{ effectStatus: true, expected: "unknown" },
])(
	"accepts decision copy with effectStatus $effectStatus on the first draft",
	async ({ effectStatus, expected }) => {
		mocks.model.mockResolvedValue(
			JSON.stringify({ ...roomDraft, effectStatus }),
		);
		const onFailure = vi.fn();
		const result = await generateDecisionCard(context, roomRequest, onFailure, {
			compactPrompt: true,
			skipRepair: true,
		});
		expect(result?.effectStatus).toBe(expected);
		if (expected === "unknown") {
			expect(result?.body).toContain("unknown");
			expect(result?.recommendedIntent).toBeUndefined();
			expect(result?.recommendation).toMatch(/^Wait/);
		}
		expect(onFailure).not.toHaveBeenCalled();
	},
);

it("resolves relative and shortened dates and keeps the complete fields of a cut-off draft", async () => {
	const draft = JSON.stringify({
		...copy,
		context: "The owner asked today for proof by 12/20.",
		body: "Checks the sample profile page tomorrow in a separate browser.",
	});
	mocks.model.mockResolvedValue(`${draft.slice(0, -1)},"effectStatus":"kn`);
	const result = await generateDecisionCard(
		context,
		{
			...request,
			prompt: "Review a fictional sign-in today; proof is due tomorrow.",
			createdAt: "2026-12-19T09:00:00Z",
		},
		undefined,
		{ compactPrompt: true },
	);
	expect(JSON.parse(mocks.model.mock.calls[0]![1]).prompt).toBe(
		"Review a fictional sign-in on 2026-12-19; proof is due on 2026-12-20.",
	);
	expect(result).toMatchObject({
		context: "The owner asked on Dec 19, 2026 for proof by Dec 20, 2026.",
		body: "Checks the sample profile page on Dec 20, 2026 in a separate browser.",
	});
});

it("fits a wordy draft without losing either cost or changing the recommended action", async () => {
	mocks.model.mockResolvedValue(JSON.stringify(roomDraft));
	const result = await generateDecisionCard(context, roomRequest, undefined, {
		requireStory: true,
		compactPrompt: true,
	});
	expect(result).toMatchObject({
		story:
			"Waiting adds a $20 fee because demand rose. The venue charges $300 for the full day because the booking includes setup and also includes cleaning for every guest.",
		recommendation: "Decline because the team can still meet online.",
		recommendedIntent: "reject",
	});
	expect(mocks.model).toHaveBeenCalledTimes(1);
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
		context,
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

it.each(["known", "unknown"] as const)(
	"checks the complete reply face after applying the %s answer effect",
	async (effectStatus) => {
		const source = { ...request, subject: "Review this MCP workflow" };
		mocks.model.mockResolvedValue(
			JSON.stringify({
				...copy,
				effectStatus,
				whyMe: "You own the test account.",
				recommendedIntent: "approve",
			}),
		);
		const onFailure = vi.fn();
		const face = await generateDecisionCard(context, source, onFailure, {
			answerRequest: source,
			compactPrompt: true,
			requireStory: true,
		});
		expect(face).toMatchObject({
			title: copy.title,
			context: copy.context,
			story: expect.stringContaining(
				`${copy.context} Your answer goes to the requester.`,
			),
			whyMe: "You own the test account.",
		});
		expect(face?.story).not.toContain(copy.body);
		expect(face?.recommendedIntent).toBeUndefined();
		expect(checkDecisionCardCopy(face!)).toEqual([]);
		expect(onFailure).not.toHaveBeenCalled();
	},
);

it.each([
	{
		name: "returns repaired copy when time allows",
		elapsed: 4000,
		repairs: true,
	},
	{
		name: "falls back when the first draft leaves too little time",
		elapsed: 8000,
		repairs: false,
	},
])("$name", async ({ elapsed, repairs }) => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(0);
	mocks.model
		.mockImplementationOnce(async () => {
			clock.mockReturnValue(elapsed);
			return JSON.stringify({ ...copy, recommendation: "Maybe." });
		})
		.mockResolvedValue(JSON.stringify(copy));
	const onFailure = vi.fn();

	const result = await generateDecisionCard(context, request, onFailure, {
		timeoutMs: 20000,
	});

	expect(onFailure).toHaveBeenCalledExactlyOnceWith(
		expect.stringMatching(/^invalid_copy:/),
	);
	expect(result?.recommendation ?? null).toBe(
		repairs ? copy.recommendation : null,
	);
	expect(mocks.model).toHaveBeenCalledTimes(repairs ? 2 : 1);
});

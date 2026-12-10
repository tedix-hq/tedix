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

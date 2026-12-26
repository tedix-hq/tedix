import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { ask } from "./memory-graph/ask";

const { generateAdmittedObject, recallMemoryFacts } = vi.hoisted(() => ({
	generateAdmittedObject: vi.fn(),
	recallMemoryFacts: vi.fn(),
}));
vi.mock("../../services/memory-hybrid-recall", () => ({ recallMemoryFacts }));
vi.mock("../../services/structured-inference", () => ({
	generateAdmittedObject,
}));

const context = {
	authType: "user",
	db: {} as BaseContext["db"],
	env: { ENVIRONMENT: "test" } as CloudflareEnv,
	headers: new Headers(),
	organizationId: "org-brain-test",
	url: new URL("https://api.tedix.test/rpc/memoryGraph/ask"),
	user: {
		sub: "brain-test-reader",
		permissions: ["tedis:read"],
		roles: [],
	},
} as BaseContext;
const question = "Where should we validate a change?";
const fact = {
	id: "fact-staging",
	content: "Use staging to validate releases.",
};

beforeEach(() => {
	vi.resetAllMocks();
	recallMemoryFacts.mockResolvedValue([
		{ fact },
		{ fact: { id: "fact-unused", content: "Update the release notes." } },
	]);
});

it("returns the answer with only cited facts from the caller's organization recall", async () => {
	const answer = "Validate the change in staging.";
	generateAdmittedObject.mockResolvedValue({
		object: { answer, factIds: [fact.id] },
		modelRef: "workers-ai/test",
	});
	const client = createRouterClient(ask, { context });

	await expect(client({ question: `  ${question}  ` })).resolves.toEqual({
		answer,
		citations: [{ factId: fact.id, excerpt: fact.content }],
	});
	expect(recallMemoryFacts).toHaveBeenCalledWith(
		context.db,
		expect.objectContaining({
			organizationId: context.organizationId,
			query: question,
		}),
	);
	expect(recallMemoryFacts.mock.calls[0]?.[1]).not.toHaveProperty("tediId");
});

it("is unavailable, not guessed, when Providers admits no model", async () => {
	generateAdmittedObject.mockResolvedValue(null);
	const client = createRouterClient(ask, { context });

	await expect(client({ question })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
});

it("says that the credits are used up instead of asking to try again", async () => {
	generateAdmittedObject.mockImplementation(async (_env, _run, input) => {
		input.onDenied("monthly_credit_limit_reached");
		return null;
	});
	const client = createRouterClient(ask, { context });

	await expect(client({ question })).rejects.toMatchObject({
		data: { reason: "monthly_credit_limit_reached" },
		message: expect.stringContaining("credits are used up"),
	});
});

it("rejects a model answer that cites an ID outside the recalled facts", async () => {
	generateAdmittedObject.mockResolvedValue({
		object: { answer: "Use staging.", factIds: [fact.id, "not-recalled"] },
		modelRef: "workers-ai/test",
	});
	const client = createRouterClient(ask, { context });

	await expect(client({ question })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
});

it("requires memory read permission before retrieving facts or asking the model", async () => {
	const client = createRouterClient(ask, {
		context: { ...context, user: { ...context.user!, permissions: [] } },
	});
	await expect(client({ question })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(recallMemoryFacts).not.toHaveBeenCalled();
	expect(generateAdmittedObject).not.toHaveBeenCalled();
});

import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { ask } from "./memory-graph/ask";

const { generateObject, recallMemoryFacts } = vi.hoisted(() => ({
	generateObject: vi.fn(),
	recallMemoryFacts: vi.fn(),
}));
vi.mock("../../services/memory-hybrid-recall", () => ({ recallMemoryFacts }));
vi.mock("../routers/kernel/llm", () => ({
	configuredKernelModel: async () => ({ model: {} }),
}));
vi.mock("../../lib/traced-ai", () => ({
	tracedAi: { generateObject },
	objectSpanTelemetry: vi.fn(),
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
	generateObject.mockResolvedValue({ object: { answer, factIds: [fact.id] } });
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

it("rejects a model answer that cites an ID outside the recalled facts", async () => {
	generateObject.mockResolvedValue({
		object: { answer: "Use staging.", factIds: [fact.id, "not-recalled"] },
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
	expect(generateObject).not.toHaveBeenCalled();
});

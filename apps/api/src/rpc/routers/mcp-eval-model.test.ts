import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	admit: vi.fn(),
	app: vi.fn(),
	workflow: vi.fn(),
}));
vi.mock("./kernel/llm", () => ({ admitEvaluationModel: mocks.admit }));
vi.mock("@tedix/db/queries/apps", () => ({ getAppByUniqueSlug: mocks.app }));
import { mcpEvalContractRouter } from "./mcp-eval";
const context = {
	authType: "user",
	db: {},
	env: {
		DB: {},
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		CORE_HYPERDRIVE: { connectionString: "postgres://unused/tedix" },
		MCP_EVAL_WORKFLOW: { create: mocks.workflow },
	},
	headers: new Headers(),
	organizationId: "org-example",
	user: {
		sub: "operator",
		scope: "platform:admin",
		permissions: ["settings:manage"],
		roles: [],
	},
} as unknown as BaseContext;
const client = createRouterClient(mcpEvalContractRouter, { context });
beforeEach(() => {
	vi.clearAllMocks();
	mocks.admit.mockResolvedValue(null);
	mocks.app.mockResolvedValue({
		id: "sample-app",
		organizationId: "org-owner",
	});
	mocks.workflow.mockImplementation(async ({ id }: { id: string }) => ({ id }));
});

it("reports MCP evals as unavailable without the workflow binding", async () => {
	const clientWithoutWorkflow = createRouterClient(mcpEvalContractRouter, {
		context: {
			...context,
			env: { ...context.env, MCP_EVAL_WORKFLOW: undefined },
		},
	});

	await expect(
		clientWithoutWorkflow.run({ appSlug: "sample" }),
	).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message: "MCP evals are not available in this environment",
	});
	expect(mocks.app).not.toHaveBeenCalled();
});

describe("evaluation model boundary", () => {
	it("rejects a model the app owner's Providers do not admit before dispatch", async () => {
		await expect(
			client.run({ appSlug: "sample", model: "anthropic/unlisted" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.admit).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: "org-owner" },
			"anthropic/unlisted",
		);
		expect(mocks.workflow).not.toHaveBeenCalled();
	});
});

describe("custom evaluation tests", () => {
	const test = {
		title: "t".repeat(200),
		prompt: "p".repeat(4_000),
		expectedTools: Array<string>(20).fill("x".repeat(200)),
	};

	it.each([
		{ limit: "test count", customTests: Array(21).fill(test) },
		{
			limit: "title length",
			customTests: [{ ...test, title: "t".repeat(201) }],
		},
		{
			limit: "prompt length",
			customTests: [{ ...test, prompt: "p".repeat(4_001) }],
		},
		{
			limit: "expected tool count",
			customTests: [
				{ ...test, expectedTools: Array<string>(21).fill("example") },
			],
		},
		{
			limit: "expected tool name length",
			customTests: [{ ...test, expectedTools: ["x".repeat(201)] }],
		},
	])(
		"rejects input exceeding the $limit before dispatch",
		async ({ customTests }) => {
			await expect(
				client.run({ appSlug: "sample", customTests }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(mocks.app).not.toHaveBeenCalled();
			expect(mocks.workflow).not.toHaveBeenCalled();
		},
	);

	it("dispatches a suite at the limits", async () => {
		mocks.admit.mockResolvedValueOnce({ ref: "anthropic/example" });
		const customTests = Array(20).fill(test);

		await expect(
			client.run({ appSlug: "sample", customTests }),
		).resolves.toMatchObject({
			status: "pending",
		});
		expect(mocks.workflow).toHaveBeenCalledWith(
			expect.objectContaining({ params: { appSlug: "sample", customTests } }),
		);
	});
});

import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	admit: vi.fn(),
	app: vi.fn(),
	workflow: vi.fn(),
}));
vi.mock("./kernel/llm", () => ({ admitEvaluationModel: mocks.admit }));
vi.mock("@tedix/db/queries/apps", () => ({ getAppBySlug: mocks.app }));
import { mcpEvalContractRouter } from "./mcp-eval";
const context = {
	authType: "user",
	db: {},
	env: {
		DB: {},
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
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

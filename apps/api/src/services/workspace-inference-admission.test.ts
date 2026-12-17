import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	authorizeRuntimeInference: vi.fn(),
}));

vi.mock("./runtime-entitlement-admission", () => ({
	authorizeRuntimeInference: mocks.authorizeRuntimeInference,
}));

import { authorizeWorkspaceInference } from "./workspace-inference-admission";

const execution = {
	provider: "workers-ai" as const,
	requestModel: "@cf/fixture/model",
	gatewayAccountId: "fixture-account",
	gatewayId: "fixture-gateway",
	transportKind: "gateway-https" as const,
	apiKind: "workers-ai-chat" as const,
	providerResource: null,
	providerOrigin: null,
	deployment: null,
};

const request = {
	organizationId: "org-1",
	workspaceId: "workspace-1",
	turnId: "turn-1",
	execution,
	estimatedInputTokens: 120,
	estimatedOutputTokens: 16_000,
	idempotencyKey: "workspace-inference:fixture",
};

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.authorizeRuntimeInference.mockResolvedValue({
		allowed: false,
		code: "member_monthly_credit_cap_reached",
		entitlement: null,
	});
});

describe("workspace chat inference admission", () => {
	it("reserves a member's turn through the shared path", async () => {
		const result = await authorizeWorkspaceInference({
			db: {} as never,
			env: { TEDIX_BILLING_SETTLEMENT_MODE: "managed" },
			request: { ...request, userId: "user-1" },
		});
		expect(result).toEqual({
			allowed: false,
			code: "member_monthly_credit_cap_reached",
			entitlement: null,
		});
		expect(mocks.authorizeRuntimeInference).toHaveBeenCalledWith(
			expect.objectContaining({
				plane: "workspace_object",
				request: expect.objectContaining({
					organizationId: "org-1",
					tediId: null,
					userId: "user-1",
					settlementMode: "managed",
					source: "operator",
					execution,
					workItemId: null,
					runId: "turn-1",
					idempotencyKey: "workspace-inference:fixture",
				}),
			}),
		);
	});
});

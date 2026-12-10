import { describe, expect, it } from "vite-plus/test";
import { AuthorizeRuntimeInferenceInputSchema } from "./runtime-entitlements";
const request = {
	organizationId: "org",
	settlementMode: "external",
	source: "kernel",
	workItemId: null,
	execution: {
		provider: "workers-ai",
		requestModel: "@cf/model",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "workers-ai-binding",
		apiKind: "workers-ai-chat",
		providerResource: null,
		providerOrigin: null,
		deployment: null,
	},
	estimatedInputTokens: 1,
	estimatedOutputTokens: 1,
	idempotencyKey: "attempt-key",
};
describe("remote native inference contract", () => {
	it("rejects caller-selected authority fields", () => {
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse({
				...request,
				originToken: "assertion",
				plane: "organization_kernel",
			}).success,
		).toBe(false);
	});
});

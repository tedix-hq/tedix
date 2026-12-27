import { describe, expect, it } from "vite-plus/test";
import {
	AuthorizeRuntimeInferenceInputSchema,
	creditRenewalSentence,
} from "./runtime-entitlements";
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

it("promises renewed credits only where the plan includes them", () => {
	const end = "2027-01-10T00:00:00.000Z";
	expect(
		creditRenewalSentence(end, { status: "active", includedCredits: 500 }),
	).toBe("Credits and caps renew on January 10, 2027 (UTC).");
	expect(
		creditRenewalSentence(end, { status: "active", includedCredits: 0 }),
	).toBe(
		"The plan includes no monthly credits. Only caps renew on January 10, 2027 (UTC).",
	);
	expect(
		creditRenewalSentence(end, { status: "trial", includedCredits: 100 }),
	).toBe(
		"Trial credits do not renew. The trial ends on January 10, 2027 (UTC).",
	);
});

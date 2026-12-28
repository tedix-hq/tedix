import { describe, expect, it } from "vite-plus/test";
import {
	AuthorizeRuntimeInferenceInputSchema,
	creditLimitDetail,
	creditRenewalSentence,
	creditLimitMessage,
	runtimeInferenceDenialMessage,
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
		"The plan includes no monthly credits. Monthly limits start again on January 10, 2027 (UTC).",
	);
	expect(
		creditRenewalSentence(end, { status: "trial", includedCredits: 100 }),
	).toBe(
		"Trial credits do not renew. The trial ends on January 10, 2027 (UTC).",
	);
});

it("offers pay-as-you-go only with a paid plan in chat and service refusals", () => {
	const code = "monthly_credit_limit_reached";
	const trial = { status: "trial", payAsYouGoLimitMicros: 1_000_000 };
	for (const text of [
		runtimeInferenceDenialMessage(code),
		creditLimitMessage(code, trial),
		creditLimitDetail(trial),
		creditLimitDetail({}),
	]) {
		expect(text).toContain("credit pack");
		expect(text).not.toContain("pay-as-you-go");
	}
	expect(creditLimitMessage(code, { status: "active" })).toContain(
		"turn on pay-as-you-go",
	);
});

it("names the reached pay-as-you-go limit and its next start instead of offering to turn it on", () => {
	const facts = {
		periodEnd: "2027-01-27T00:00:00.000Z",
		status: "active",
		includedCredits: 0,
		payAsYouGoLimitMicros: 1_000_000,
	};
	expect(creditLimitDetail({ ...facts, leftCredits: 0 })).toBe(
		"The monthly pay-as-you-go limit of €1 is reached. An organization owner can raise the limit or buy a credit pack in Billing. The pay-as-you-go limit starts again on January 27, 2027 (UTC).",
	);
	expect(
		creditLimitDetail(
			{ ...facts, payAsYouGoLimitMicros: 12_500_000, leftCredits: 15 },
			{ neededCredits: 19 },
		),
	).toContain(
		"Only 15 credits are left under the monthly pay-as-you-go limit of €12.50, and this needs at least 19.",
	);
	const off = creditLimitDetail({ ...facts, payAsYouGoLimitMicros: null });
	expect(off).toContain("turn on pay-as-you-go");
	expect(off).not.toContain("2027");
});

import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	wallet: vi.fn(),
}));

vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.policy,
}));

import { checkTurnCredits } from "./turn-credit-check";

const check = () =>
	checkTurnCredits({
		db: {} as never,
		env: {
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			MCP_SERVICE: { wallet: mocks.wallet },
		},
		request: { organizationId: "org-1", tediId: "tedi-2" },
	});

beforeEach(() => {
	mocks.policy.mockReset();
	mocks.wallet.mockReset();
	// An own Bedrock key that pays only some calls of a turn.
	mocks.policy.mockResolvedValue({
		providers: {
			bedrock: {
				name: "Bedrock",
				kind: "api_key",
				enabled: true,
				vendor: "aws-bedrock",
				models: {},
			},
		},
	});
	mocks.wallet.mockResolvedValue({
		allowed: false,
		code: "monthly_credit_limit_reached",
		periodEnd: "2027-01-01T00:00:00.000Z",
	});
});

// Production: an organization with an own key and no credits left let every
// tedi's wakes open a facet, where admission then refused them.
it("refuses a background turn when monthly credits are used up, own key or not", async () => {
	expect(await check()).toMatchObject({
		allowed: false,
		code: "monthly_credit_limit_reached",
	});
	expect(mocks.wallet).toHaveBeenCalledWith("org-1", "turn-credits", {
		organizationId: "org-1",
		tediId: "tedi-2",
	});
});

it("lets the turn reach admission while Tedix credits are switched off", async () => {
	mocks.policy.mockResolvedValue({ tedixCredits: "off" });
	expect(await check()).toEqual({ allowed: true });
});

it("names the reached pay-as-you-go limit and the next billing period", async () => {
	mocks.wallet.mockResolvedValue({
		allowed: false,
		code: "monthly_credit_limit_reached",
		periodEnd: "2027-01-27T00:00:00.000Z",
		status: "active",
		includedCredits: 0,
		payAsYouGoLimitMicros: 1_000_000,
	});
	const result = await check();
	const message = result.allowed ? "" : result.message;
	expect(message).toContain("pay-as-you-go limit of €1");
	expect(message).toContain("starts again on January 27, 2027 (UTC)");
	expect(message).not.toContain("turn on pay-as-you-go");
});

import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	snapshot: vi.fn(),
}));

vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.policy,
}));
vi.mock("@tedix/db/queries/billing/credit-pool", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/billing/credit-pool")
	>()),
	getCreditPoolSnapshot: mocks.snapshot,
}));

import { checkTurnCredits } from "./turn-credit-check";

const nowMs = Date.parse("2026-12-15T17:48:00.000Z");
const check = () =>
	checkTurnCredits({
		db: {} as never,
		env: { TEDIX_BILLING_SETTLEMENT_MODE: "managed" },
		request: { organizationId: "org-1", tediId: "tedi-2" },
		nowMs,
	});

beforeEach(() => {
	mocks.policy.mockReset();
	mocks.snapshot.mockReset();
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
	mocks.snapshot.mockResolvedValue({
		status: "active",
		periodStart: "2026-12-01T00:00:00.000Z",
		periodEnd: "2027-01-01T00:00:00.000Z",
		availableCredits: 0,
		tediCap: null,
		tediUsedCredits: 0,
		memberCap: null,
		memberUsedCredits: 0,
	});
});

// Production: an organization with an own key and no credits left let every
// tedi's wakes open a facet, where admission then refused them.
it("refuses a background turn when monthly credits are used up, own key or not", async () => {
	expect(await check()).toMatchObject({
		allowed: false,
		code: "monthly_credit_limit_reached",
	});
});

it("lets the turn reach admission while Tedix credits are switched off", async () => {
	mocks.policy.mockResolvedValue({ tedixCredits: "off" });
	expect(await check()).toEqual({ allowed: true });
});

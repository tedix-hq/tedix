import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	wallet: vi.fn(),
	published: vi.fn(),
}));

vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationRunnerPolicy: mocks.policy,
}));

vi.mock("@tedix/db/queries/model-catalog", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/model-catalog")>()),
	getPublishedModelCatalog: mocks.published,
}));

import { checkTurnCredits } from "./turn-credit-check";

const check = (modelRef?: string) =>
	checkTurnCredits({
		db: {} as never,
		env: {
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			MCP_SERVICE: { wallet: mocks.wallet },
		},
		request: { organizationId: "org-1", tediId: "tedi-2", modelRef },
	});

beforeEach(() => {
	mocks.policy.mockReset();
	mocks.wallet.mockReset();
	mocks.published.mockResolvedValue({ entries: [], fallback: { ladder: {} } });
	mocks.policy.mockResolvedValue({
		providers: {
			"gateway/own-ai": {
				name: "Own AI",
				kind: "gateway",
				enabled: true,
				gateway: { baseUrl: "https://models.example.com", secretRef: "secret" },
				models: { model: {} },
			},
		},
	});
	mocks.wallet.mockResolvedValue({
		allowed: false,
		code: "monthly_credit_limit_reached",
		periodEnd: "2027-01-01T00:00:00.000Z",
	});
});

it("refuses a Tedix-paid background model even if another model has its own provider", async () => {
	expect(await check("azure-openai/terra")).toMatchObject({
		allowed: false,
		code: "monthly_credit_limit_reached",
	});
	expect(mocks.wallet).toHaveBeenCalledWith("org-1", "turn-credits", {
		organizationId: "org-1",
		tediId: "tedi-2",
	});
});

it("permits a reply only on the selected organization gateway model at the credit limit", async () => {
	expect(await check("gateway/own-ai/model")).toEqual({
		allowed: true,
		ownModelOnly: true,
	});
	expect(await check("gateway/own-ai/unlisted")).toMatchObject({
		allowed: false,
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
	expect(message).not.toContain("own API key");
});

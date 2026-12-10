import { describe, expect, it } from "vite-plus/test";
import { resolveBillingSettlementMode } from "./billing-settlement-mode";

describe("billing settlement deployment policy", () => {
	it("fails closed when mode is missing or invalid", () => {
		expect(() => resolveBillingSettlementMode({})).toThrow(
			/TEDIX_BILLING_SETTLEMENT_MODE/,
		);
		expect(() =>
			resolveBillingSettlementMode({ TEDIX_BILLING_SETTLEMENT_MODE: "" }),
		).toThrow(/explicitly set/);
		expect(() =>
			resolveBillingSettlementMode({ TEDIX_BILLING_SETTLEMENT_MODE: "stripe" }),
		).toThrow(/explicitly set/);
	});
});

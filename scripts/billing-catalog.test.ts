import { expect, test } from "bun:test";
import {
	CREDIT_TOP_UP_PACKS,
	StripeBillingCatalogSchema,
} from "../apps/api/scripts/billing/stripe-catalog";

const fixture = () => ({
	version: 1 as const,
	catalogVersion: 9,
	currency: "eur" as const,
	priceLabel: "Example",
	meter: { displayName: "Example credits" },
	payAsYouGo: {
		productName: "Example pay-as-you-go credits",
		nickname: "Example credit price",
	},
	plans: [
		{
			key: "starter",
			name: "Example Starter",
			monthlyAmount: 123,
			annualAmount: 1400,
		},
	],
	portal: {
		name: "Example portal",
		headline: "Manage Example",
		privacyPolicyUrl: "https://example.com/privacy",
		termsOfServiceUrl: "https://example.com/terms",
	},
});

test("invalid values and unknown keys cannot silently become provider prices", () => {
	expect(StripeBillingCatalogSchema.safeParse(fixture()).success).toBe(true);
	for (const patch of [
		{ currency: "usd" },
		{ catalogVersion: 0 },
		{ surprise: true },
	]) {
		expect(
			StripeBillingCatalogSchema.safeParse({ ...fixture(), ...patch }).success,
		).toBe(false);
	}
	const invalid = fixture();
	invalid.plans[0]!.monthlyAmount = -1;
	expect(StripeBillingCatalogSchema.safeParse(invalid).success).toBe(false);
	invalid.plans[0]!.monthlyAmount = 1.5;
	expect(StripeBillingCatalogSchema.safeParse(invalid).success).toBe(false);
	const insecure = fixture();
	insecure.portal.privacyPolicyUrl = "http://example.com/privacy";
	expect(StripeBillingCatalogSchema.safeParse(insecure).success).toBe(false);
});

test("top-up packs match the approved credit catalog and D1 lookup keys", () => {
	const sizes = CREDIT_TOP_UP_PACKS.map((pack) => pack.credits);
	expect(sizes.sort((a, b) => a - b)).toEqual([
		1000, 5000, 10000, 25000, 50000,
	]);
	for (const pack of CREDIT_TOP_UP_PACKS) {
		expect(pack.unitAmount).toBe(pack.credits);
		expect(pack.lookupKey).toBe(`tedix_credits_${pack.credits}_eur_v1`);
		expect(pack.validMonths).toBe(12);
	}
});

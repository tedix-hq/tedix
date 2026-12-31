import { describe, expect, it } from "vite-plus/test";
import {
	availableCredits,
	creditsLeft,
	creditsPaused,
	creditsTooLowForReply,
	type CreditUsage,
	spendableCredits,
	parseEuroCapMicros,
} from "./billing-credits";

function usage(overrides: Partial<CreditUsage> = {}): CreditUsage {
	return {
		periodStart: "2026-11-01T00:00:00.000Z",
		periodEnd: "2026-12-01T00:00:00.000Z",
		includedCredits: 500,
		usedCredits: 500,
		remainingIncludedCredits: 0,
		setAsideCredits: 0,
		replyCredits: null,
		topUpCredits: 0,
		defaultMemberCapCredits: null,
		breakdown: { ai: 450, toolRuns: 30, services: 20 },
		meters: [],
		notices: [],
		payAsYouGo: { enabled: false, monthlyCapMicros: null, spentMicros: 0 },
		tedis: [],
		members: [],
		...overrides,
	};
}

describe("Tedix credits", () => {
	it("counts plan credits, then top-ups, then pay-as-you-go room", () => {
		expect(availableCredits(usage())).toBe(0);
		expect(creditsPaused(usage())).toBe(true);
		const withRoom = usage({
			topUpCredits: 100,
			payAsYouGo: {
				enabled: true,
				monthlyCapMicros: 5_000_000,
				spentMicros: 1_000_000,
			},
		});
		expect(availableCredits(withRoom)).toBe(500);
		expect(creditsPaused(withRoom)).toBe(false);
	});

	it("offers only credits that new work can use now", () => {
		const busy = usage({
			remainingIncludedCredits: 10,
			topUpCredits: 20,
			setAsideCredits: 45,
			payAsYouGo: {
				enabled: true,
				monthlyCapMicros: 1_000_000,
				spentMicros: 0,
			},
		});
		expect(spendableCredits(busy)).toEqual({
			plan: 0,
			packs: 0,
			payAsYouGo: 85,
			total: 85,
		});
		expect(spendableCredits(busy, true).total).toBe(0);
	});

	it("makes used, set aside and left add up without calling held credits spent", () => {
		const busy = usage({
			usedCredits: 432,
			remainingIncludedCredits: 68,
			topUpCredits: 20,
			setAsideCredits: 75,
		});
		const left = creditsLeft(busy);
		expect(left).toEqual({ plan: 0, packs: 13 });
		expect(
			busy.usedCredits + busy.setAsideCredits + left.plan + left.packs,
		).toBe(busy.includedCredits + busy.topUpCredits);
		expect(creditsPaused(busy)).toBe(false);
	});

	it("says a balance is too low for a reply only while some credits are left", () => {
		const tooLow = (remainingIncludedCredits: number, replyCredits = 8) =>
			creditsTooLowForReply(usage({ remainingIncludedCredits, replyCredits }));
		expect([0, 7, 8].map((left) => tooLow(left))).toEqual([false, true, false]);
		// Before the first reply nothing is known.
		expect(creditsTooLowForReply(usage({ remainingIncludedCredits: 1 }))).toBe(
			false,
		);
	});

	it("parses a positive euro cap into micros", () => {
		expect(parseEuroCapMicros("50")).toBe(50_000_000);
		expect(parseEuroCapMicros("12.34")).toBe(12_340_000);
		expect(parseEuroCapMicros("")).toBeNull();
		expect(parseEuroCapMicros("0")).toBeNull();
		expect(parseEuroCapMicros("2000000")).toBeNull();
	});
});

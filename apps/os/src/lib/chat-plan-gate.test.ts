import { describe, expect, it } from "vite-plus/test";
import { chatPlanBlockReason } from "./chat-plan-gate";

const plan = (overrides: Record<string, unknown>) => ({
	entitlement: {
		planKey: "growth",
		planName: "Growth",
		status: "active",
		periodStart: "2026-11-01T00:00:00.000Z",
		periodEnd: "2027-01-01T00:00:00.000Z",
		active: true,
		settlementMode: "managed",
		source: "managed-plan",
		version: 1,
		...overrides,
	},
});

describe("chatPlanBlockReason", () => {
	it("keeps sends open while the plan is unknown or admits inference", () => {
		expect(chatPlanBlockReason(undefined)).toBeNull();
		expect(chatPlanBlockReason(plan({}) as never)).toBeNull();
		expect(chatPlanBlockReason(plan({ status: "trial" }) as never)).toBeNull();
	});

	it("names a lapsed billing period as a renewal, separate from provider health", () => {
		const reason = chatPlanBlockReason(
			plan({ active: false, status: "active" }) as never,
		);
		expect(reason).toContain("billing period has ended");
		expect(reason).toContain("renew it in Billing");
		expect(reason).toContain("connected provider does not change this");
	});

	it("names a past-due, cancelled or suspended plan", () => {
		expect(
			chatPlanBlockReason(plan({ active: false, status: "past_due" }) as never),
		).toContain("payment needs attention");
		expect(
			chatPlanBlockReason(
				plan({ active: false, status: "cancelled" }) as never,
			),
		).toContain("plan is cancelled");
	});

	it("says when the organization has no plan at all", () => {
		expect(chatPlanBlockReason({ entitlement: null })).toContain(
			"no plan, so chat can't use AI",
		);
	});
});

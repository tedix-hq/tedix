import { describe, expect, it } from "vite-plus/test";
import {
	resolveCallerTrustTier,
	stripMemberOnlyInjectFields,
} from "./caller-trust";

describe("caller trust tier", () => {
	it("tiers cross-org, unknown-org, and anonymous callers as foreign", () => {
		expect(
			resolveCallerTrustTier(
				{ authType: "user", userId: "user_1", organizationId: "org_2" },
				"org_1",
			),
		).toBe("foreign");
		expect(
			resolveCallerTrustTier({ authType: "user", userId: "user_1" }, "org_1"),
		).toBe("foreign");
		expect(
			resolveCallerTrustTier(
				{ authType: "user", userId: "user_1", organizationId: "org_1" },
				undefined,
			),
		).toBe("foreign");
		expect(
			resolveCallerTrustTier(
				{ authType: "anonymous", organizationId: "org_1" },
				"org_1",
			),
		).toBe("foreign");
		expect(resolveCallerTrustTier(undefined, "org_1")).toBe("foreign");
	});

	it("strips learning_mode and metadata unless the caller is a member", () => {
		const params = Object.freeze({
			text: "hi",
			learning_mode: "off",
			time_limit_minutes: 60,
			metadata: { a: 1 },
		});
		expect(stripMemberOnlyInjectFields(params, "member")).toEqual(params);
		expect(stripMemberOnlyInjectFields(params, "tedi")).toEqual({ text: "hi" });
		expect(stripMemberOnlyInjectFields(params, "foreign")).toEqual({
			text: "hi",
		});
	});
});

import { describe, expect, it } from "vite-plus/test";
import { delegationRecoveryFor } from "./child-tree-recovery";
import { MAX_DELEGATION_RETRIES } from "./policy-normalization";

const base = {
	workItemId: "w1",
	disposition: "accepted",
	workItemMetadata: {},
	attempts: [
		{ outcome: "failed", metadata: { failureReason: "dispatch_timeout" } },
	],
	canEdit: true,
};

describe("delegationRecoveryFor", () => {
	it("offers retry for an editor after a failed attempt", () => {
		expect(delegationRecoveryFor(base)).toMatchObject({
			canRetry: true,
			retryCount: 0,
			failureReason: "dispatch_timeout",
		});
	});
	it("withholds retry from non-editors, at the cap and when marked not retryable", () => {
		expect(delegationRecoveryFor({ ...base, canEdit: false })?.canRetry).toBe(
			false,
		);
		const capped = delegationRecoveryFor({
			...base,
			workItemMetadata: { retryCount: MAX_DELEGATION_RETRIES },
		});
		expect(capped).toMatchObject({ canRetry: false });
		expect(capped?.blockedReason).toContain("Repeated tries");
		expect(
			delegationRecoveryFor({
				...base,
				attempts: [{ outcome: "failed", metadata: { retryable: false } }],
			})?.canRetry,
		).toBe(false);
	});
	it("returns nothing when the Work is not accepted or the latest attempt did not fail", () => {
		expect(delegationRecoveryFor({ ...base, disposition: "completed" })).toBe(
			null,
		);
		expect(
			delegationRecoveryFor({
				...base,
				attempts: [{ outcome: "succeeded", metadata: {} }],
			}),
		).toBe(null);
	});
});

import { expect, it, vi } from "vite-plus/test";
import { probeReviewedProviderIdentity } from "./tenant-profile-probe";

const redeemProviderIdentityProbe = vi.hoisted(() => vi.fn());

vi.mock("../lib/api-client", () => ({
	getApiClient: () => ({ mcpGovernance: { redeemProviderIdentityProbe } }),
}));

it("logs one structured warning when receipt redemption throws", async () => {
	redeemProviderIdentityProbe.mockRejectedValueOnce(
		new TypeError("private redemption details"),
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const digest = await probeReviewedProviderIdentity({
			organizationId: "org-test",
			receiptId: "receipt-test",
			exampleArgs: { token: "private token" },
			env: {} as CloudflareEnv,
		});

		expect(digest).toBeNull();
		expect(warn).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				event: "reviewed_provider_identity_probe.failed",
				organizationId: "org-test",
				receiptId: "receipt-test",
				errorClass: "TypeError",
			}),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
	} finally {
		warn.mockRestore();
	}
});

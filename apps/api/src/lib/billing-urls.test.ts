import { describe, expect, it } from "vite-plus/test";
import { buildBillingSettingsUrl } from "./billing-urls";

describe("buildBillingSettingsUrl", () => {
	it("builds the canonical Tedix OS billing route with no slug segment", () => {
		// OS tenancy is hostname-based, so the path carries no organization slug.
		expect(buildBillingSettingsUrl({ osUrl: "https://os.tedix.dev" })).toBe(
			"https://os.tedix.dev/admin/billing",
		);
	});

	it("uses the provided return state as the checkout handshake param", () => {
		expect(
			buildBillingSettingsUrl({
				osUrl: "https://os.tedix.dev/",
				state: "topup-cancelled",
			}),
		).toBe("https://os.tedix.dev/admin/billing?checkout=topup-cancelled");
	});
});

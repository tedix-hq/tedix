import { expect, it } from "vite-plus/test";
import { formatBillingPrice } from "./billing-price";

it("does not round sub-dollar metered prices away", () => {
	expect(formatBillingPrice(50_000)).toBe("$0.05");
	expect(formatBillingPrice(50)).toBe("$0.00005");
});

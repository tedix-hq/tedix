import { expect, it } from "vite-plus/test";
import { formatBillingAmount } from "./billing-price";

it("displays billing amounts in dollars with at most cent precision", () => {
	expect(formatBillingAmount(50_000)).toBe("$0.05");
	expect(formatBillingAmount(50)).toBe("$0");
	expect(formatBillingAmount(25_000_000)).toBe("$25");
});

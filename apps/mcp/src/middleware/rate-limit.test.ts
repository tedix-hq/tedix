import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { checkRateLimit } from "./rate-limit";

afterEach(() => vi.restoreAllMocks());

describe("checkRateLimit logging", () => {
	it("keeps denied keys out of durable logs", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const key = "customer-private-rate-limit-key";
		const result = await checkRateLimit(
			{ limit: vi.fn().mockResolvedValue({ success: false }) },
			key,
		);

		expect(result).toEqual({ allowed: false, error: "Rate limit exceeded" });
		expect(warn).toHaveBeenCalledOnce();
		expect(warn.mock.calls[0]).toMatchObject([
			{
				component: "mcp.rate_limit",
				event: "rate_limit.denied",
				outcome: "denied",
			},
		]);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
	});
});

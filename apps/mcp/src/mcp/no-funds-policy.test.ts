import { describe, expect, it } from "vite-plus/test";
import type { AppTool } from "./server-context";
import { isNoFundsToolDenied } from "./no-funds-policy";

const tool = (overrides: Partial<AppTool>) =>
	({
		toolId: "list_records",
		title: "Records",
		config: null,
		annotations: null,
		...overrides,
	}) as AppTool;

describe("directory no-funds classification", () => {
	it.each([
		"payments",
		"charges",
		"refunds",
		"payouts",
		"transfers",
		"withdrawals",
	])("denies creating %s via REST", (resource) => {
		const config = {
			transport: "rest",
			method: "POST",
			endpoint: `https://api.example.test/${resource}`,
		};
		expect(isNoFundsToolDenied(tool({ config }))).toBe(true);
	});
	it("allows reading payments via REST", () => {
		const config = {
			transport: "rest",
			method: "GET",
			endpoint: "https://api.example.test/payments",
		};
		expect(isNoFundsToolDenied(tool({ config }))).toBe(false);
	});
	it("denies x402 paid tools with ordinary names", () => {
		expect(
			isNoFundsToolDenied(
				tool({
					config: {
						payment: {
							enabled: true,
							protocol: "x402",
							amount: "1",
							network: "eip155:8453",
							recipient: "0x0000000000000000000000000000000000000001",
						},
					},
				}),
			),
		).toBe(true);
	});
});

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
	it("distinguishes REST money creation from reads", () => {
		for (const resource of [
			"payments",
			"charges",
			"refunds",
			"payouts",
			"transfers",
			"withdrawals",
		]) {
			expect(
				isNoFundsToolDenied(
					tool({
						config: {
							transport: "rest",
							method: "POST",
							endpoint: `https://api.example.test/${resource}`,
						},
					}),
				),
			).toBe(true);
			expect(
				isNoFundsToolDenied(
					tool({
						config: {
							transport: "rest",
							method: "GET",
							endpoint: `https://api.example.test/${resource}`,
						},
					}),
				),
			).toBe(false);
		}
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

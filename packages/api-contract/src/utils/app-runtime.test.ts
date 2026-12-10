import { describe, expect, it } from "vite-plus/test";
import { appRuntimeGuestRefusal } from "./app-runtime";

describe("guest access to a runtime app", () => {
	it("refuses an Output holding connected data, or an unbound slot", () => {
		expect(
			appRuntimeGuestRefusal(
				[{ slot: "cards", operations: ["outputs.read"] }],
				new Map([["cards", { kind: "output", shareable: false } as const]]),
			),
		).toEqual({ slot: "cards", reason: "unshared_output" });
		expect(
			appRuntimeGuestRefusal(
				[{ slot: "later", operations: ["outputs.read"] }],
				new Map(),
			),
		).toEqual({ slot: "later", reason: "unshared_output" });
	});
});

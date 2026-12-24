import { describe, expect, it } from "vite-plus/test";
import {
	contentFreeMcpException,
	mcpErrorCode,
	mcpFailureClass,
	mcpThrowSite,
} from "./log";

describe("contentFreeMcpException", () => {
	it("keeps standard cause types without caught messages", () => {
		const error = new Error("outer bearer secret", {
			cause: new TypeError("inner bearer secret"),
		});
		const logged = contentFreeMcpException(error);
		expect(logged).toMatchObject({
			name: "Error",
			cause: { name: "TypeError" },
		});
		expect(JSON.stringify(logged)).not.toContain("bearer secret");
	});
});

describe("MCP failure classification", () => {
	it("finds the failure class and R2 code inside an aggregate error", () => {
		const error = new AggregateError([
			null,
			new Error("R2 write timed out", {
				cause: new Error("Write failed (10058)"),
			}),
		]);
		expect(mcpFailureClass(error)).toEqual({
			errorClass: "AggregateError",
			messageClass: "timed out",
		});
		expect(mcpErrorCode(error)).toBe("10058");
	});

	it("checks only the first four aggregate members", () => {
		const error = new AggregateError([
			...Array.from({ length: 4 }, () => new Error("failed")),
			new Error("x timed out (10058)"),
		]);
		expect(mcpFailureClass(error).messageClass).toBe("unclassified");
		expect(mcpErrorCode(error)).toBeUndefined();
	});
});

describe("mcpThrowSite", () => {
	it("names the throwing function without frame-shaped message lines", () => {
		function resolveGatewayStage() {
			return new Error("bearer secret\n    at leakedSecret (secret.js:1:1)");
		}
		const site = mcpThrowSite(resolveGatewayStage());
		expect(site?.[0]).toMatch(/^resolveGatewayStage@[\w.-]+:\d+:\d+$/);
		expect(JSON.stringify(site)).not.toMatch(/secret/i);
	});
});

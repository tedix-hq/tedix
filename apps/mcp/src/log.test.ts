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
		expect(contentFreeMcpException(error)).toEqual({
			name: "Error",
			message: "Content omitted",
			cause: { name: "TypeError", message: "Content omitted" },
		});
	});
});

describe("MCP failure classification", () => {
	it("classifies a timeout from an aggregate member", () => {
		expect(
			mcpFailureClass(new AggregateError([new Error("x timed out")])),
		).toEqual({ errorClass: "AggregateError", messageClass: "timed out" });
	});

	it("finds an R2 code in a later aggregate member's cause", () => {
		const error = new AggregateError([
			null,
			new Error("R2 write failed", {
				cause: new Error("Reduce your concurrent request rate. (10058)"),
			}),
		]);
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

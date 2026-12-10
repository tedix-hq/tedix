import { describe, expect, it } from "vite-plus/test";
import { exceptionTopology } from "./exception-topology";

describe("exceptionTopology", () => {
	it("does not retain custom names, messages, stacks or arbitrary fields", () => {
		expect(
			exceptionTopology({
				name: "secret",
				message: "secret",
				stack: "secret",
				token: "secret",
				cause: { name: "TypeError", message: "secret", stack: "secret" },
			}),
		).toEqual({ type: "UnknownThrown", cause: { type: "TypeError" } });
	});
});

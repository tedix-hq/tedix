import { describe, expect, it } from "vite-plus/test";
import { contentFreeMcpException } from "./log";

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

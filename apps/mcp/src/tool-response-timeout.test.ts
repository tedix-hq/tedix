import { expect, it } from "vite-plus/test";
import { toolResponseTimeoutMs } from "./tool-response-timeout";

it("sizes browser quick action response timeouts from the call's wait arguments", () => {
	const config = { endpoint: "browser/extractMarkdown" };
	expect(toolResponseTimeoutMs("t", config, null)).toBe(45_000);
	expect(
		toolResponseTimeoutMs("t", config, null, {
			timeoutMs: 60_000,
			waitForTimeoutMs: 60_000,
		}),
	).toBe(135_000);
});

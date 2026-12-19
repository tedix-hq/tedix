import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import { expect, it } from "vite-plus/test";
import { toolResponseTimeoutMs } from "./tool-response-timeout";

it.each([undefined, 0, -1, NaN, Infinity, "1000"])(
	"uses the default Code Mode response timeout for %s",
	(codeModeTimeout) => {
		expect(
			toolResponseTimeoutMs("code", null, { codeMode: true, codeModeTimeout }),
		).toBe(TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS);
	},
);

it("honors a positive finite Code Mode response timeout", () => {
	expect(
		toolResponseTimeoutMs("code", null, {
			codeMode: true,
			codeModeTimeout: 1000,
		}),
	).toBe(1000);
});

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

it.each([
	"kernelRuntime/readRunEvents",
	"kernelRuntime/readConversationEvents",
])("leaves %s room to finish a 30s long-poll wait", (endpoint) => {
	expect(
		toolResponseTimeoutMs("t", { endpoint }, null, { waitMs: 30_000 }),
	).toBeGreaterThan(30_000 + 10_000);
});

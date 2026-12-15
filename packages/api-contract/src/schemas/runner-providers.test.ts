import { describe, expect, it } from "vite-plus/test";
import { RunnerProviderGatewaySchema } from "./runner-providers";

const gateway = (baseUrl: string) =>
	RunnerProviderGatewaySchema.safeParse({
		type: "openai-compatible",
		baseUrl,
		keySecretRef: "GATEWAY_KEY",
	});

describe("RunnerProviderGatewaySchema", () => {
	it("keeps keys out of the stored gateway address", () => {
		expect(gateway("https://gateway.example.com/v1").success).toBe(true);
		for (const baseUrl of [
			"https://user@gateway.example.com/v1",
			"https://user:secret@gateway.example.com/v1",
			"https://gateway.example.com/v1?api_key=secret",
			"https://gateway.example.com/v1#secret",
		]) {
			const result = gateway(baseUrl);
			expect(result.success, baseUrl).toBe(false);
			expect(result.error?.issues[0]?.message).toBe(
				"Use an HTTPS address without credentials, query parameters or a fragment",
			);
		}
	});
});

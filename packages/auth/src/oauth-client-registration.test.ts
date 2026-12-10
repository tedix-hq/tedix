import { describe, expect, it } from "vite-plus/test";
import { classifyMcpClientRegistrationMethod } from "./oauth-client-registration";

describe("classifyMcpClientRegistrationMethod", () => {
	it("does not let a malformed metadata identity evade DCR policy", () => {
		expect(
			classifyMcpClientRegistrationMethod({
				authType: "oauth",
				clientId: "https://user:pass@client.example.test/client.json",
			}),
		).toBe("dcr");
	});
});
